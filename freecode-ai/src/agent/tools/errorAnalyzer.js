'use strict';

/**
 * Deterministic Terminal Output & Error Analyzer for Laven Stage 04.
 * Classifies stdout/stderr/exitCode into actionable error categories,
 * extracts referenced files, computes stable error fingerprints for loop safety,
 * and produces bounded, secret-redacted error summaries.
 */

const fs = require('fs');
const crypto = require('crypto');
const path = require('path');
const { redactTerminalOutput } = require('./commandPolicy');

const TerminalErrorCategory = Object.freeze({
  MISSING_DEPENDENCY: 'MISSING_DEPENDENCY',
  PACKAGE_INSTALL_FAILURE: 'PACKAGE_INSTALL_FAILURE',
  SYNTAX_ERROR: 'SYNTAX_ERROR',
  RUNTIME_ERROR: 'RUNTIME_ERROR',
  BUILD_ERROR: 'BUILD_ERROR',
  TEST_FAILURE: 'TEST_FAILURE',
  PORT_IN_USE: 'PORT_IN_USE',
  MISSING_ENV_VAR: 'MISSING_ENV_VAR',
  PERMISSION_DENIED: 'PERMISSION_DENIED',
  NETWORK_FAILURE: 'NETWORK_FAILURE',
  COMMAND_NOT_FOUND: 'COMMAND_NOT_FOUND',
  GIT_CONFLICT: 'GIT_CONFLICT',
  PROCESS_TIMEOUT: 'PROCESS_TIMEOUT',
  UNKNOWN_ERROR: 'UNKNOWN_ERROR'
});

function extractReferencedFiles(output, workspaceRoot = null) {
  const candidates = new Set();
  const text = String(output || '');

  // Python tracebacks: File "path/to/file.py", line 12
  for (const m of text.matchAll(/File\s+"([^"]+)"\s*,\s*line\s+\d+/gi)) {
    candidates.add(m[1]);
  }
  // Node / JS stack traces or tsc/eslint: path/to/file.js:12:5 or (path/to/file.js:12:5)
  for (const m of text.matchAll(/(?:^|[\s(])([A-Za-z0-9_./\\-]+\.(?:js|jsx|ts|tsx|mjs|cjs|py|json|css|html)):(\d+)(?::\d+)?/gm)) {
    candidates.add(m[1]);
  }
  // TypeScript parens format: src/app.ts(10,3)
  for (const m of text.matchAll(/([A-Za-z0-9_./\\-]+\.(?:ts|tsx|js|jsx))\(\d+,\d+\)/gm)) {
    candidates.add(m[1]);
  }

  const normalized = [];
  for (const raw of candidates) {
    let rel = raw;
    if (workspaceRoot && path.isAbsolute(raw)) {
      const r = path.relative(workspaceRoot, raw);
      if (!r.startsWith('..') && !path.isAbsolute(r)) {
        rel = r;
      } else {
        continue;
      }
    }
    rel = rel.replace(/\\/g, '/').replace(/^\.\//, '');
    if (!rel.includes('node_modules/') && !normalized.includes(rel)) {
      normalized.push(rel);
    }
  }
  return normalized.slice(0, 8);
}

function extractMissingModule(output) {
  const m1 = output.match(/Cannot find module ['"]([^'"]+)['"]/i);
  if (m1) return m1[1];
  const m2 = output.match(/ModuleNotFoundError:\s*No module named ['"]([^'"]+)['"]/i);
  if (m2) return m2[1];
  const m3 = output.match(/No module named ['"]?([A-Za-z0-9_.-]+)['"]?/i);
  if (m3) return m3[1];
  return null;
}

function boundErrorOutput(output, maxChars = 2000) {
  const redacted = redactTerminalOutput(String(output || '')).trim();
  if (redacted.length <= maxChars) return redacted;
  const head = redacted.slice(0, Math.floor(maxChars * 0.35));
  const tail = redacted.slice(-Math.floor(maxChars * 0.6));
  return `${head}\n... (truncated ${redacted.length - head.length - tail.length} chars) ...\n${tail}`;
}

function analyzeCommandFailure(execResult, options = {}) {
  const rawOutput = [
    execResult && execResult.stdout ? execResult.stdout : '',
    execResult && execResult.stderr ? execResult.stderr : '',
    execResult && execResult.output ? execResult.output : ''
  ].filter(Boolean).join('\n');
  const output = redactTerminalOutput(rawOutput);
  const lower = output.toLowerCase();

  let category = TerminalErrorCategory.UNKNOWN_ERROR;
  let recoverable = true;
  let suggestedRecovery = 'investigate_and_fix';

  if (execResult && execResult.timedOut) {
    category = TerminalErrorCategory.PROCESS_TIMEOUT;
    recoverable = false;
    suggestedRecovery = 'stop_and_report';
  } else if (/\b(?:eaddrinuse|address already in use)\b/i.test(lower)) {
    category = TerminalErrorCategory.PORT_IN_USE;
    recoverable = false;
    suggestedRecovery = 'report_port_conflict';
  } else if (/\bconflict\s*\(|merge conflict|automatic merge failed/i.test(lower)) {
    category = TerminalErrorCategory.GIT_CONFLICT;
    recoverable = false;
    suggestedRecovery = 'stop_and_report';
  } else if (/\b(?:eacces|eperm|permission denied)\b/i.test(lower)) {
    category = TerminalErrorCategory.PERMISSION_DENIED;
    recoverable = false;
    suggestedRecovery = 'stop_and_report';
  } else if (/\b(?:command not found|is not recognized as an internal or external command|operable program or batch file)\b/i.test(lower)) {
    const workDir = (execResult && execResult.workingDirectory) || options.workspaceRoot || null;
    const hasPkgWithoutNodeModules = Boolean(
      workDir &&
      fs.existsSync(path.join(workDir, 'package.json')) &&
      !fs.existsSync(path.join(workDir, 'node_modules'))
    );
    const isCoreRuntimeCmd = /\b'(?:node|npm|npx|pnpm|yarn|python|python3|py|git)'\s+is\s+not\s+recognized/i.test(lower);
    if (hasPkgWithoutNodeModules && !isCoreRuntimeCmd) {
      category = TerminalErrorCategory.MISSING_DEPENDENCY;
      recoverable = true;
      suggestedRecovery = 'install_or_fix_import';
    } else {
      category = TerminalErrorCategory.COMMAND_NOT_FOUND;
      recoverable = false;
      suggestedRecovery = 'stop_and_report';
    }
  } else if (/cannot find module|modulenotfounderror|err_module_not_found|no module named/i.test(lower)) {
    category = TerminalErrorCategory.MISSING_DEPENDENCY;
    recoverable = true;
    suggestedRecovery = 'install_or_fix_import';
  } else if (/npm err!|eresolve|could not find a version that satisfies/i.test(lower)) {
    category = TerminalErrorCategory.PACKAGE_INSTALL_FAILURE;
    recoverable = false;
    suggestedRecovery = 'investigate_and_fix';
  } else if (/\b(?:syntaxerror|indentationerror|taberror|unexpected token|parse error)\b/i.test(lower)) {
    category = TerminalErrorCategory.SYNTAX_ERROR;
    recoverable = true;
    suggestedRecovery = 'fix_code';
  } else if (/\b(?:error ts\d+|build failed|compilation failed|module build failed)\b/i.test(lower)) {
    category = TerminalErrorCategory.BUILD_ERROR;
    recoverable = true;
    suggestedRecovery = 'fix_code';
  } else if (/\b(?:assertionerror|failed|tests?:.*\bfailed\b|err_assertion)\b/i.test(lower)) {
    category = TerminalErrorCategory.TEST_FAILURE;
    recoverable = true;
    suggestedRecovery = 'fix_code';
  } else if (/\b(?:typeerror|referenceerror|nameerror|attributeerror|zerodivisionerror|valueerror|keyerror|traceback|uncaught)\b/i.test(lower)) {
    category = TerminalErrorCategory.RUNTIME_ERROR;
    recoverable = true;
    suggestedRecovery = 'fix_code';
  } else if (/\b(?:missing.*env|environment variable.*not set)\b/i.test(lower)) {
    category = TerminalErrorCategory.MISSING_ENV_VAR;
    recoverable = false;
    suggestedRecovery = 'stop_and_report';
  } else if (/\b(?:enotfound|econnrefused|network error|etimedout)\b/i.test(lower)) {
    category = TerminalErrorCategory.NETWORK_FAILURE;
    recoverable = false;
    suggestedRecovery = 'stop_and_report';
  }

  const referencedFiles = extractReferencedFiles(output, options.workspaceRoot || null);
  const missingModule = category === TerminalErrorCategory.MISSING_DEPENDENCY ? extractMissingModule(output) : null;
  const boundedOutput = boundErrorOutput(output, 2000);

  const errorLines = boundedOutput
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => /error|exception|failed|cannot find|traceback|syntax|assert/i.test(l));
  const summaryLine = (execResult && execResult.timedOut)
    ? `Command "${execResult.command || ''}" timed out after ${Math.round((execResult.durationMs || 0) / 1000)}s.`
    : (errorLines[0] || boundedOutput.split(/\r?\n/).filter(Boolean).slice(-1)[0] || `Command exited with code ${execResult?.exitCode}`);
  const fingerprint = crypto
    .createHash('sha256')
    .update(`${category}:${summaryLine.slice(0, 160)}`)
    .digest('hex')
    .slice(0, 16);

  return {
    category,
    recoverable,
    suggestedRecovery,
    summaryLine,
    referencedFiles,
    missingModule,
    boundedOutput,
    fingerprint
  };
}

module.exports = {
  TerminalErrorCategory,
  analyzeCommandFailure,
  extractReferencedFiles,
  extractMissingModule,
  boundErrorOutput
};
