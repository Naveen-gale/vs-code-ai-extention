'use strict';

/**
 * VerificationEngine for Laven Autonomous Execution Engine.
 * Runs targeted verification before full-suite checks, respects TerminalManager/PermissionManager
 * gates for every shell command, validates syntax deterministically on modified files,
 * and enforces strict truthful completion (no false-positive passes).
 */

const fs = require('fs');
const path = require('path');
const { validateProposedFileContent } = require('./tools/codeValidator');
const { detectTestCommand, parseTestSummary } = require('./tools/testRunner');
const { discoverTests, buildTestPlan } = require('./testing/testDiscovery');
const { readWorkspaceFile } = require('./tools/fileTools');
const { ErrorClassifier } = require('./errorClassifier');

const VerificationLevel = Object.freeze({
  SYNTAX: 'syntax',
  TARGETED_TEST: 'targeted_test',
  LINT: 'lint',
  TYPECHECK: 'typecheck',
  BUILD: 'build',
  FULL_TESTS: 'full_tests',
  RUNTIME: 'runtime'
});

class VerificationEngine {
  /**
   * @param {object} deps
   * @param {string} deps.workspaceRoot
   * @param {Function} deps.runCommandFn - Permission-gated command runner `(command, opts) => execResult`
   * @param {object} [deps.contextManager] - Optional WorkspaceContextManager
   */
  constructor({ workspaceRoot, runCommandFn = null, contextManager = null } = {}) {
    this.workspaceRoot = workspaceRoot;
    this.runCommandFn = runCommandFn;
    this.contextManager = contextManager;
  }

  /**
   * Discover available verification commands in the workspace without executing anything.
   * @param {Array<string>} [modifiedFiles=[]]
   * @returns {Array<{ level: string, command: string, reason: string }>}
   */
  discoverChecks(modifiedFiles = []) {
    const checks = [];
    if (!this.workspaceRoot || !fs.existsSync(this.workspaceRoot)) return checks;

    const arch = this.contextManager ? this.contextManager.getSnapshot() : null;
    const scripts = (arch && arch.scripts) || this._readRootScripts();
    const testFiles = (arch && arch.testFiles) || [];

    // 1. Targeted tests matching modified file basenames
    if (Array.isArray(modifiedFiles) && modifiedFiles.length > 0 && testFiles.length > 0) {
      const matchedTests = new Set();
      for (const file of modifiedFiles) {
        const base = path.basename(file, path.extname(file)).toLowerCase();
        for (const tf of testFiles) {
          if (tf.toLowerCase().includes(base)) {
            matchedTests.add(tf);
          }
        }
      }
      for (const tf of matchedTests) {
        const ext = path.extname(tf).toLowerCase();
        if (ext === '.py') {
          checks.push({ level: VerificationLevel.TARGETED_TEST, command: `pytest "${tf}"`, reason: `Targeted Python test for modified code` });
        } else if (ext === '.js' || ext === '.cjs' || ext === '.mjs') {
          checks.push({ level: VerificationLevel.TARGETED_TEST, command: `node "${tf}"`, reason: `Targeted JS test for modified code` });
        }
      }
    }

    // 2. Configured scripts in package.json (build, typecheck, lint, test)
    if (scripts.typecheck) {
      checks.push({ level: VerificationLevel.TYPECHECK, command: 'npm run typecheck', reason: 'Configured typecheck script' });
    }
    if (scripts.lint) {
      checks.push({ level: VerificationLevel.LINT, command: 'npm run lint', reason: 'Configured lint script' });
    }
    if (scripts.build) {
      checks.push({ level: VerificationLevel.BUILD, command: 'npm run build', reason: 'Configured build script' });
    }

    const detected = detectTestCommand(this.workspaceRoot);
    if (detected.hasTests && detected.command) {
      checks.push({ level: VerificationLevel.FULL_TESTS, command: detected.command, reason: `Detected test suite (${detected.source})` });
    }

    return checks;
  }

  _readRootScripts() {
    try {
      const text = readWorkspaceFile(this.workspaceRoot, 'package.json', { maxBytes: 64000 }).content;
      const pkg = JSON.parse(text);
      return (pkg && pkg.scripts) || {};
    } catch (_) {
      return {};
    }
  }

  /**
   * Run deterministic syntax validation across modified/created workspace files.
   * Does not require shell execution unless optional compiler verification is requested.
   * @param {Array<string>} modifiedFiles
   */
  verifySyntax(modifiedFiles = []) {
    const results = [];
    for (const relPath of modifiedFiles) {
      if (!relPath) continue;
      let fileData;
      try {
        fileData = readWorkspaceFile(this.workspaceRoot, relPath, { maxBytes: 256 * 1024, useCache: false });
      } catch (err) {
        results.push({
          level: VerificationLevel.SYNTAX,
          target: relPath,
          executed: false,
          passed: false,
          summary: err.message
        });
        continue;
      }

      const validation = validateProposedFileContent(
        relPath,
        fileData.content,
        fileData.content,
        { action: 'modify' }
      );

      results.push({
        level: VerificationLevel.SYNTAX,
        target: relPath,
        executed: Boolean(validation.checked),
        passed: Boolean(validation.valid),
        validator: validation.validator,
        errors: validation.error ? [validation.error] : [],
        summary: validation.valid
          ? (validation.checked
            ? `${relPath}: Syntax passed (${validation.validator})`
            : `${relPath}: Syntax check skipped (${validation.limitation || 'no parser'})`)
          : `${relPath}: Syntax error (${validation.error || 'validation failed'})`
      });
    }
    return results;
  }

  /**
   * Execute verification checks in priority order using the permission-gated runner.
   * Returns honest per-check records and overall verified boolean.
   * @param {object} options
   * @param {Array<string>} [options.modifiedFiles=[]]
   * @param {Array<{level?: string, command: string, reason?: string}>} [options.explicitChecks=[]]
   * @param {boolean} [options.includeCommandChecks=true]
   * @param {number} [options.maxCommandChecks=3]
   * @param {object} [options.signal=null]
   */
  async verify({
    modifiedFiles = [],
    explicitChecks = [],
    includeCommandChecks = true,
    maxCommandChecks = 3,
    signal = null
  } = {}) {
    const checks = [];
    const syntaxResults = this.verifySyntax(modifiedFiles);
    checks.push(...syntaxResults);

    const syntaxFailed = syntaxResults.find(r => r.executed && !r.passed);
    if (syntaxFailed) {
      return {
        verified: false,
        allExecutedPassed: false,
        checks,
        failedCheck: syntaxFailed,
        errorRecord: ErrorClassifier.classify(new Error(syntaxFailed.summary), {
          filePath: syntaxFailed.target
        }),
        summaryText: `Verification failed at syntax check: ${syntaxFailed.summary}`
      };
    }

    if (includeCommandChecks && typeof this.runCommandFn === 'function') {
      const discovered = explicitChecks.length > 0 ? explicitChecks : this.discoverChecks(modifiedFiles);
      const selected = discovered.slice(0, maxCommandChecks);

      for (const spec of selected) {
        if (signal && signal.aborted) break;
        const execResult = await this.runCommandFn(spec.command, { level: spec.level, reason: spec.reason });
        if (!execResult) {
          checks.push({
            level: spec.level || VerificationLevel.RUNTIME,
            command: spec.command,
            executed: false,
            passed: false,
            skipped: true,
            summary: `${spec.command}: Not executed (awaiting approval or blocked).`
          });
          continue;
        }

        if (execResult.requiresApproval) {
          checks.push({
            level: spec.level || VerificationLevel.RUNTIME,
            command: spec.command,
            executed: false,
            passed: false,
            requiresApproval: true,
            approvalReason: execResult.reason || null,
            summary: `${spec.command}: Requires terminal approval.`
          });
          return {
            verified: false,
            requiresApproval: true,
            pendingCheck: spec,
            allExecutedPassed: checks.filter(c => c.executed).every(c => c.passed),
            checks,
            summaryText: `Verification waiting for approval on: ${spec.command}`
          };
        }

        const passed = execResult.exitCode === 0 && !execResult.timedOut && !execResult.cancelled;
        const testSummary = parseTestSummary(spec.command, execResult);
        const record = {
          level: spec.level || VerificationLevel.RUNTIME,
          command: spec.command,
          executed: true,
          passed,
          exitCode: execResult.exitCode,
          outputSummary: testSummary.summaryText,
          summary: passed
            ? `${spec.command}: Passed (exitCode 0)`
            : `${spec.command}: Failed (exitCode ${execResult.exitCode})`
        };
        checks.push(record);

        if (!passed) {
          const errorRecord = ErrorClassifier.classify(execResult, { workspaceRoot: this.workspaceRoot });
          return {
            verified: false,
            allExecutedPassed: false,
            checks,
            failedCheck: record,
            errorRecord,
            summaryText: `Verification failed on "${spec.command}" (${errorRecord.category}): ${errorRecord.originalError}`
          };
        }
      }
    }

    const executedChecks = checks.filter(c => c.executed);
    const allExecutedPassed = executedChecks.length > 0 && executedChecks.every(c => c.passed);
    const hasPending = checks.some(c => !c.executed);

    return {
      verified: allExecutedPassed && !hasPending,
      allExecutedPassed,
      checks,
      failedCheck: null,
      errorRecord: null,
      summaryText: allExecutedPassed
        ? (hasPending ? 'Executed checks passed; some checks were skipped or pending.' : 'All verification checks passed after final edits.')
        : 'No verification checks were executed.'
    };
  }
}

module.exports = {
  VerificationEngine,
  VerificationLevel,
  discoverTests,
  buildTestPlan
};
