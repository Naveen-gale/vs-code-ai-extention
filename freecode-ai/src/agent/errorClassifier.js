'use strict';

/**
 * Dedicated Structured ErrorClassifier for Laven Autonomous Execution Engine.
 * Unifies terminal output failures, provider/HTTP errors, validation failures,
 * and system/file errors into one canonical, secret-redacted structured format.
 */

const crypto = require('crypto');
const {
  TerminalErrorCategory,
  analyzeCommandFailure,
  boundErrorOutput
} = require('./tools/errorAnalyzer');
const { LimitTracker, ErrorCategory } = require('../usage/limitTracker');

const limitTrackerInstance = new LimitTracker();

const AgentErrorCategory = Object.freeze({
  SYNTAX_ERROR: 'SYNTAX_ERROR',
  RUNTIME_ERROR: 'RUNTIME_ERROR',
  TEST_FAILURE: 'TEST_FAILURE',
  BUILD_ERROR: 'BUILD_ERROR',
  MISSING_DEPENDENCY: 'MISSING_DEPENDENCY',
  MISSING_COMMAND: 'MISSING_COMMAND',
  IMPORT_MODULE_ERROR: 'IMPORT_MODULE_ERROR',
  PORT_CONFLICT: 'PORT_CONFLICT',
  ENV_CONFIG_ERROR: 'ENV_CONFIG_ERROR',
  FILE_PERMISSION_ERROR: 'FILE_PERMISSION_ERROR',
  NETWORK_FAILURE: 'NETWORK_FAILURE',
  PROVIDER_API_ERROR: 'PROVIDER_API_ERROR',
  RATE_LIMIT_ERROR: 'RATE_LIMIT_ERROR',
  AUTH_ERROR: 'AUTH_ERROR',
  TIMEOUT_ERROR: 'TIMEOUT_ERROR',
  GIT_CONFLICT: 'GIT_CONFLICT',
  DATABASE_ERROR: 'DATABASE_ERROR',
  UNEXPECTED_TERMINATION: 'UNEXPECTED_TERMINATION',
  UNKNOWN_ERROR: 'UNKNOWN_ERROR'
});

const TERMINAL_TO_AGENT_MAP = Object.freeze({
  [TerminalErrorCategory.SYNTAX_ERROR]: AgentErrorCategory.SYNTAX_ERROR,
  [TerminalErrorCategory.RUNTIME_ERROR]: AgentErrorCategory.RUNTIME_ERROR,
  [TerminalErrorCategory.TEST_FAILURE]: AgentErrorCategory.TEST_FAILURE,
  [TerminalErrorCategory.BUILD_ERROR]: AgentErrorCategory.BUILD_ERROR,
  [TerminalErrorCategory.MISSING_DEPENDENCY]: AgentErrorCategory.MISSING_DEPENDENCY,
  [TerminalErrorCategory.PACKAGE_INSTALL_FAILURE]: AgentErrorCategory.MISSING_DEPENDENCY,
  [TerminalErrorCategory.COMMAND_NOT_FOUND]: AgentErrorCategory.MISSING_COMMAND,
  [TerminalErrorCategory.PORT_IN_USE]: AgentErrorCategory.PORT_CONFLICT,
  [TerminalErrorCategory.MISSING_ENV_VAR]: AgentErrorCategory.ENV_CONFIG_ERROR,
  [TerminalErrorCategory.PERMISSION_DENIED]: AgentErrorCategory.FILE_PERMISSION_ERROR,
  [TerminalErrorCategory.NETWORK_FAILURE]: AgentErrorCategory.NETWORK_FAILURE,
  [TerminalErrorCategory.GIT_CONFLICT]: AgentErrorCategory.GIT_CONFLICT,
  [TerminalErrorCategory.PROCESS_TIMEOUT]: AgentErrorCategory.TIMEOUT_ERROR,
  [TerminalErrorCategory.UNKNOWN_ERROR]: AgentErrorCategory.UNKNOWN_ERROR
});

function computeFingerprint(category, message) {
  return crypto
    .createHash('sha256')
    .update(`${category}:${String(message || '').slice(0, 180)}`)
    .digest('hex')
    .slice(0, 16);
}

function classifyTerminalResult(execResult, options = {}) {
  const base = analyzeCommandFailure(execResult, options);
  const rawCombined = [
    execResult && execResult.stdout,
    execResult && execResult.stderr,
    execResult && execResult.output
  ].filter(Boolean).join('\n');
  const lower = rawCombined.toLowerCase();

  let category = TERMINAL_TO_AGENT_MAP[base.category] || AgentErrorCategory.UNKNOWN_ERROR;
  let likelyCause = base.summaryLine || 'Command exited with a non-zero status.';
  let suggestedNextAction = base.suggestedRecovery || 'investigate_and_fix';
  let recoverable = Boolean(base.recoverable);
  let confidence = 0.8;

  if (execResult && execResult.commandNotFound && base.category !== TerminalErrorCategory.MISSING_DEPENDENCY) {
    category = AgentErrorCategory.MISSING_COMMAND;
    likelyCause = `Required executable not found in PATH for command: ${execResult.command || ''}`.trim();
    suggestedNextAction = 'stop_and_report';
    recoverable = false;
    confidence = 0.95;
  } else if (execResult && execResult.signal && !execResult.timedOut) {
    category = AgentErrorCategory.UNEXPECTED_TERMINATION;
    likelyCause = `Process terminated unexpectedly via signal ${execResult.signal}.`;
    suggestedNextAction = 'inspect_process_and_retry';
    recoverable = true;
    confidence = 0.85;
  } else if (/\b(?:sqlite_error|sqlite3\.|psycopg2|pymysql|sequelize|prisma.*error|econnrefused.*5432|econnrefused.*3306|econnrefused.*27017|database is locked|relation .* does not exist|no such table)\b/i.test(lower)) {
    category = AgentErrorCategory.DATABASE_ERROR;
    likelyCause = 'Database connection, schema, or query execution failure.';
    suggestedNextAction = 'inspect_database_or_migration';
    recoverable = false;
    confidence = 0.85;
  } else if (category === AgentErrorCategory.MISSING_DEPENDENCY && base.missingModule) {
    const isRelative = base.missingModule.startsWith('.') || base.missingModule.startsWith('/');
    if (isRelative) {
      category = AgentErrorCategory.IMPORT_MODULE_ERROR;
      likelyCause = `Broken local module import "${base.missingModule}".`;
      suggestedNextAction = 'fix_import_path';
      recoverable = true;
      confidence = 0.9;
    } else {
      likelyCause = `Missing external package or module "${base.missingModule}".`;
      suggestedNextAction = 'install_missing_dependency';
      recoverable = true;
      confidence = 0.88;
    }
  } else if (/\bimporterror\b/i.test(lower) && category === AgentErrorCategory.UNKNOWN_ERROR) {
    category = AgentErrorCategory.IMPORT_MODULE_ERROR;
    likelyCause = 'Python/JS import error in module resolution.';
    suggestedNextAction = 'fix_import_path';
    recoverable = true;
    confidence = 0.85;
  } else if (/\b(?:dotenv|invalid config|configuration error|missing required config|enoent.*\.env)\b/i.test(lower)) {
    category = AgentErrorCategory.ENV_CONFIG_ERROR;
    likelyCause = 'Missing or invalid environment/configuration setting.';
    suggestedNextAction = 'stop_and_report';
    recoverable = false;
    confidence = 0.82;
  }

  return {
    category,
    originalError: base.summaryLine || `Command failed (exitCode=${execResult && execResult.exitCode})`,
    relevantOutput: base.boundedOutput || boundErrorOutput(rawCombined, 2000),
    affectedTarget: (base.referencedFiles && base.referencedFiles[0]) || (execResult && execResult.command) || null,
    likelyCause,
    confidence,
    recoverable,
    suggestedNextAction,
    retryAfterSeconds: null,
    fingerprint: computeFingerprint(category, base.summaryLine || rawCombined),
    referencedFiles: base.referencedFiles || [],
    missingModule: base.missingModule || null
  };
}

function classifyProviderOrRuntimeError(error, context = {}) {
  const message = error && error.message ? String(error.message) : String(error || 'Unknown error');
  const status = error && (error.status || error.statusCode);
  const code = error && error.code ? String(error.code) : '';
  const headers = (error && error.headers) || context.headers || null;
  const apiClassified = limitTrackerInstance.classifyError(error, headers);

  let category = AgentErrorCategory.UNKNOWN_ERROR;
  let likelyCause = apiClassified.message || message;
  let suggestedNextAction = 'stop_and_report';
  let recoverable = false;
  let confidence = 0.85;
  let retryAfterSeconds = apiClassified.retryAfterSeconds || null;

  if (apiClassified.category === ErrorCategory.RATE_LIMIT || status === 429) {
    category = AgentErrorCategory.RATE_LIMIT_ERROR;
    likelyCause = retryAfterSeconds
      ? `Provider rate limit reached (Retry-After: ${retryAfterSeconds}s).`
      : 'Provider rate limit exceeded.';
    suggestedNextAction = 'failover_or_wait';
    recoverable = true;
    confidence = 0.96;
  } else if (apiClassified.category === ErrorCategory.QUOTA_EXHAUSTED) {
    category = AgentErrorCategory.RATE_LIMIT_ERROR;
    likelyCause = 'Provider quota exhausted.';
    suggestedNextAction = 'failover_provider';
    recoverable = true;
    confidence = 0.95;
  } else if (
    apiClassified.category === ErrorCategory.INVALID_API_KEY ||
    apiClassified.category === ErrorCategory.PERMISSION_DENIED ||
    status === 401 ||
    status === 403
  ) {
    category = AgentErrorCategory.AUTH_ERROR;
    likelyCause = 'Provider authentication failed or API key lacks permission.';
    suggestedNextAction = 'failover_provider_or_reauth';
    recoverable = true;
    confidence = 0.95;
  } else if (apiClassified.category === ErrorCategory.TIMEOUT || code === 'ETIMEDOUT' || /timed out|timeout/i.test(message)) {
    category = AgentErrorCategory.TIMEOUT_ERROR;
    likelyCause = 'Request or operation timed out.';
    suggestedNextAction = 'retry_or_failover';
    recoverable = true;
    confidence = 0.9;
  } else if (apiClassified.category === ErrorCategory.NETWORK_ERROR || /fetch failed|econnrefused|enotfound|econnreset/i.test(message)) {
    category = AgentErrorCategory.NETWORK_FAILURE;
    likelyCause = 'Network connection failure reaching remote endpoint.';
    suggestedNextAction = 'failover_or_report_network';
    recoverable = true;
    confidence = 0.88;
  } else if (
    apiClassified.category === ErrorCategory.SERVER_ERROR ||
    apiClassified.category === ErrorCategory.MODEL_NOT_FOUND ||
    (status >= 500 && status < 600) ||
    context.source === 'provider'
  ) {
    category = AgentErrorCategory.PROVIDER_API_ERROR;
    likelyCause = message;
    suggestedNextAction = 'failover_provider';
    recoverable = true;
    confidence = 0.85;
  } else if (/EACCES|EPERM|APPROVAL_REQUIRED|SENSITIVE_FILE_BLOCKED|PATH_OUTSIDE_WORKSPACE/i.test(`${code} ${message}`)) {
    category = AgentErrorCategory.FILE_PERMISSION_ERROR;
    likelyCause = message;
    suggestedNextAction = 'request_approval_or_abort';
    recoverable = false;
    confidence = 0.92;
  } else if (/SYNTAX|parse error|JSON/i.test(`${code} ${message}`)) {
    category = AgentErrorCategory.SYNTAX_ERROR;
    likelyCause = message;
    suggestedNextAction = 'fix_code';
    recoverable = true;
    confidence = 0.8;
  }

  return {
    category,
    originalError: boundErrorOutput(message, 400),
    relevantOutput: boundErrorOutput(message, 1200),
    affectedTarget: context.target || context.providerId || null,
    likelyCause: boundErrorOutput(likelyCause, 400),
    confidence,
    recoverable,
    suggestedNextAction,
    retryAfterSeconds,
    fingerprint: computeFingerprint(category, message),
    referencedFiles: context.filePath ? [context.filePath] : [],
    missingModule: null
  };
}

class ErrorClassifier {
  /**
   * Classify any failure (terminal execResult, Error instance, validation failure)
   * into a structured failure record.
   */
  static classify(input, context = {}) {
    if (input && typeof input === 'object' && ('exitCode' in input || 'commandNotFound' in input || 'timedOut' in input)) {
      return classifyTerminalResult(input, context);
    }
    if (input && input.execResult) {
      return classifyTerminalResult(input.execResult, context);
    }
    const err = input && input.error ? input.error : input;
    return classifyProviderOrRuntimeError(err, context);
  }
}

module.exports = {
  ErrorClassifier,
  AgentErrorCategory,
  classifyTerminalResult,
  classifyProviderOrRuntimeError
};
