'use strict';

/**
 * Stage 10 — Test Failure Analysis & Root Cause Detection.
 * Reuses ErrorClassifier, Stage 08 parseStackFrames & BugInvestigationEngine,
 * and optional UniversalFailoverService without treating environment/launch/provider
 * errors as implementation bugs or blindly blaming the first frame in a stack trace.
 */

const path = require('path');
const { ErrorClassifier, AgentErrorCategory } = require('../errorClassifier');
const { parseStackFrames } = require('../investigation/bugParser');
const { BugInvestigationEngine } = require('../investigation/bugInvestigationEngine');
const { isTestFilePath } = require('./testDiscovery');
const { redactSecretsFromString } = require('../taskPersistence');
const { UniversalFailoverService } = require('../../providers/universalFailoverService');

const FailureOrigin = Object.freeze({
  IMPLEMENTATION_DEFECT: 'IMPLEMENTATION_DEFECT',
  TEST_DEFECT: 'TEST_DEFECT',
  ENVIRONMENT_ERROR: 'ENVIRONMENT_ERROR',
  CONFIG_ERROR: 'CONFIG_ERROR',
  DEPENDENCY_ERROR: 'DEPENDENCY_ERROR',
  COMMAND_LAUNCH_ERROR: 'COMMAND_LAUNCH_ERROR',
  TIMEOUT: 'TIMEOUT',
  PROVIDER_ERROR: 'PROVIDER_ERROR',
  CANCELLED: 'CANCELLED',
  UNKNOWN: 'UNKNOWN'
});

function normalizeRel(filePath, workspaceRoot = null) {
  let raw = String(filePath || '').trim();
  if (!raw) return '';
  if (workspaceRoot && path.isAbsolute(raw)) {
    const r = path.relative(workspaceRoot, raw);
    if (!r.startsWith('..') && !path.isAbsolute(r)) raw = r;
  }
  return raw.replace(/\\/g, '/').replace(/^\.\//, '');
}

function classifyFailureOrigin(testRun, errorRecord) {
  if (!testRun) return FailureOrigin.UNKNOWN;
  if (testRun.cancelled) return FailureOrigin.CANCELLED;
  if (testRun.timedOut) return FailureOrigin.TIMEOUT;
  if (testRun.launchFailure) return FailureOrigin.COMMAND_LAUNCH_ERROR;

  const output = String(testRun.output || '').toLowerCase();
  const cat = errorRecord ? errorRecord.category : AgentErrorCategory.UNKNOWN_ERROR;

  if (cat === AgentErrorCategory.MISSING_COMMAND) return FailureOrigin.COMMAND_LAUNCH_ERROR;
  if (cat === AgentErrorCategory.TIMEOUT_ERROR) return FailureOrigin.TIMEOUT;
  if (cat === AgentErrorCategory.MISSING_DEPENDENCY) return FailureOrigin.DEPENDENCY_ERROR;
  if (
    cat === AgentErrorCategory.ENV_CONFIG_ERROR ||
    cat === AgentErrorCategory.PORT_CONFLICT ||
    cat === AgentErrorCategory.DATABASE_ERROR ||
    cat === AgentErrorCategory.NETWORK_FAILURE ||
    cat === AgentErrorCategory.FILE_PERMISSION_ERROR
  ) {
    return FailureOrigin.ENVIRONMENT_ERROR;
  }
  if (
    /(?:invalid option|unknown option|cannot find config|config file .* invalid|no test script|configuration error|jest\.config|vitest\.config|pytest: error: unrecognized arguments)/i.test(output)
  ) {
    return FailureOrigin.CONFIG_ERROR;
  }
  if (cat === AgentErrorCategory.SYNTAX_ERROR) {
    const refs = (errorRecord && errorRecord.referencedFiles) || [];
    if (refs.length > 0 && refs.every(f => isTestFilePath(f))) {
      return FailureOrigin.TEST_DEFECT;
    }
    return FailureOrigin.IMPLEMENTATION_DEFECT;
  }
  if (cat === AgentErrorCategory.IMPORT_MODULE_ERROR) {
    return FailureOrigin.IMPLEMENTATION_DEFECT;
  }
  if (
    cat === AgentErrorCategory.TEST_FAILURE ||
    cat === AgentErrorCategory.RUNTIME_ERROR ||
    cat === AgentErrorCategory.BUILD_ERROR
  ) {
    // Check if failure clearly indicates bad test setup/syntax vs implementation bug
    if (/\b(?:mock.*not configured|jest\.fn is not a function|fixture .* not found)\b/i.test(output)) {
      return FailureOrigin.TEST_DEFECT;
    }
    return FailureOrigin.IMPLEMENTATION_DEFECT;
  }
  return FailureOrigin.UNKNOWN;
}

/**
 * Choose the likely source file(s) responsible for a failure without blindly picking frame 0.
 * Prefers non-test workspace implementation files over test runner / test harness frames.
 */
function rankAffectedSourceFiles(stackFrames, errorRecord, workspaceRoot, modifiedFiles = []) {
  const scored = new Map();
  const add = (raw, weight, reason) => {
    const rel = normalizeRel(raw, workspaceRoot);
    if (!rel || rel.includes('node_modules/') || rel.startsWith('node:')) return;
    const prev = scored.get(rel);
    scored.set(rel, {
      filePath: rel,
      score: (prev ? prev.score : 0) + weight,
      isTest: isTestFilePath(rel),
      reasons: prev ? Array.from(new Set([...prev.reasons, reason])) : [reason]
    });
  };

  for (const frame of stackFrames || []) {
    const rel = normalizeRel(frame.file, workspaceRoot);
    if (!rel || rel.includes('node_modules/') || rel.startsWith('node:')) continue;
    const isTest = isTestFilePath(rel);
    add(rel, isTest ? 10 : 50, isTest ? 'Referenced in test stack frame' : 'Implementation stack frame');
  }
  for (const ref of (errorRecord && errorRecord.referencedFiles) || []) {
    const isTest = isTestFilePath(ref);
    add(ref, isTest ? 8 : 35, 'Referenced in failure output');
  }
  for (const mod of modifiedFiles || []) {
    const rel = normalizeRel(mod, workspaceRoot);
    if (rel && scored.has(rel)) {
      add(rel, 25, 'Recently modified for this task');
    }
  }

  return Array.from(scored.values()).sort((a, b) => {
    if (a.isTest !== b.isTest) return a.isTest ? 1 : -1;
    return b.score - a.score;
  });
}

/**
 * Analyze a failed Stage 10 test run using deterministic parsing + Stage 08 RCA
 * and optional UniversalFailoverService synthesis.
 */
async function analyzeTestFailures(testRun, options = {}) {
  const workspaceRoot = options.workspaceRoot || null;
  const originalGoal = options.originalGoal || '';
  const modifiedFiles = Array.isArray(options.modifiedFiles) ? options.modifiedFiles : [];

  const errorRecord = ErrorClassifier.classify({
    command: testRun.command,
    exitCode: testRun.exitCode,
    stdout: testRun.stdout,
    stderr: testRun.stderr,
    output: testRun.output,
    timedOut: testRun.timedOut,
    commandNotFound: testRun.launchFailure,
    workingDirectory: workspaceRoot
  }, { workspaceRoot });

  const origin = classifyFailureOrigin(testRun, errorRecord);
  const stackFrames = parseStackFrames(testRun.output || '');
  const rankedFiles = rankAffectedSourceFiles(stackFrames, errorRecord, workspaceRoot, modifiedFiles);
  const primarySourceFile = rankedFiles.find(f => !f.isTest)?.filePath || rankedFiles[0]?.filePath || null;

  // Read-only Stage 08 RCA enrichment for implementation defects when workspace exists
  let rca = null;
  if (workspaceRoot && origin === FailureOrigin.IMPLEMENTATION_DEFECT && !options.skipRca) {
    try {
      const bugEngine = new BugInvestigationEngine({ projectEngine: options.projectEngine || null });
      const query = [
        originalGoal ? `Task: ${originalGoal}` : '',
        testRun.failures && testRun.failures[0] ? `Failure: ${testRun.failures[0].testName} - ${testRun.failures[0].message}` : '',
        primarySourceFile ? `File: ${primarySourceFile}` : '',
        errorRecord.originalError ? `Error: ${errorRecord.originalError}` : ''
      ].filter(Boolean).join('\n');
      rca = await bugEngine.investigate(query, {
        workspaceRoot,
        failureOutput: testRun.output,
        skipLlm: true,
        signal: options.signal
      });
    } catch (_) {
      rca = null;
    }
  }

  let aiSummary = null;
  let providerError = null;
  let failoverHistory = [];
  if (options.useLlm && options.providerManager && origin === FailureOrigin.IMPLEMENTATION_DEFECT && !(options.signal && options.signal.aborted)) {
    try {
      const failoverSvc = new UniversalFailoverService({
        providerManager: options.providerManager,
        secretManager: options.secretManager,
        usageTracker: options.usageTracker,
        quotaManager: options.quotaManager,
        providerFactory: options.providerFactory
      });
      const prompt = [
        `Original user task: ${redactSecretsFromString(originalGoal || 'N/A')}`,
        `Failed command: ${testRun.command}`,
        `Primary candidate file: ${primarySourceFile || 'unknown'}`,
        `Failure summary: ${redactSecretsFromString(errorRecord.originalError || testRun.summaryText)}`,
        `Output tail:\n${redactSecretsFromString(String(testRun.output || '').slice(-2000))}`,
        'Give a concise 2-sentence root cause explanation citing only files/lines shown above. Do NOT suggest weakening or deleting tests.'
      ].join('\n');
      const res = await failoverSvc.execute([{ role: 'user', content: prompt }], {
        systemPrompt: 'You are Laven Stage 10 Test Failure Analyst. Return concise root cause guidance only.',
        maxTokens: 250,
        temperature: 0.1,
        signal: options.signal,
        skipDiscovery: true,
        taskType: 'agent'
      });
      aiSummary = redactSecretsFromString((res.response && res.response.text) || '').trim() || null;
      failoverHistory = res.failures || [];
    } catch (err) {
      // Provider failure MUST NOT be misclassified as a code defect or wipe out test evidence
      failoverHistory = Array.isArray(err && err.failures) ? err.failures : [];
      providerError = {
        origin: FailureOrigin.PROVIDER_ERROR,
        message: redactSecretsFromString((err && err.message) || 'Provider unavailable during test analysis.')
      };
    }
  }

  const fixableByCodeEdit = origin === FailureOrigin.IMPLEMENTATION_DEFECT;
  const affectedFiles = rankedFiles.slice(0, 6).map(f => f.filePath);

  return {
    origin,
    category: errorRecord.category,
    errorRecord,
    fixableByCodeEdit,
    failingTests: testRun.failures || [],
    stackFrames: stackFrames.slice(0, 12),
    primarySourceFile,
    affectedFiles,
    rankedFiles: rankedFiles.slice(0, 8),
    rootCauseSummary: redactSecretsFromString(
      aiSummary ||
      (rca && rca.rootCause && rca.rootCause.summary && rca.confidenceLevel !== 'insufficient_evidence'
        ? rca.rootCause.summary
        : errorRecord.likelyCause || testRun.summaryText)
    ),
    rca,
    providerError,
    failoverHistory,
    connectedToOriginalTask: Boolean(
      originalGoal &&
      (modifiedFiles.some(m => affectedFiles.includes(normalizeRel(m, workspaceRoot))) ||
       (primarySourceFile && originalGoal.toLowerCase().includes(path.posix.basename(primarySourceFile).toLowerCase())))
    ),
    recommendation: fixableByCodeEdit
      ? `Investigate and apply a minimal fix in ${primarySourceFile || 'the failing implementation module'} (preserve existing valid tests).`
      : origin === FailureOrigin.COMMAND_LAUNCH_ERROR
        ? `Verify test runner availability for "${testRun.command}". This is a launch error, not an application test failure.`
        : origin === FailureOrigin.ENVIRONMENT_ERROR
          ? `Report environment blocker honestly: ${errorRecord.likelyCause}`
          : origin === FailureOrigin.DEPENDENCY_ERROR
            ? `Missing dependency (${errorRecord.missingModule || 'package'}). Requires explicit authorization before installing.`
            : origin === FailureOrigin.TEST_DEFECT
              ? `Inspect the test failure itself (${primarySourceFile || affectedFiles[0] || 'test file'}); do not weaken valid assertions.`
              : `Review failure output and report honestly.`
  };
}

module.exports = {
  FailureOrigin,
  classifyFailureOrigin,
  rankAffectedSourceFiles,
  analyzeTestFailures
};
