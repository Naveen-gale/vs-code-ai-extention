'use strict';

/**
 * Stage 10 — Automated Testing, Repair, Retest & Bug Verification Engine.
 * Orchestrates:
 *   TEST -> ANALYSE -> FIX (Stage 03 approval-gated) -> RETEST -> REGRESSION TEST -> VERIFY
 *
 * Strictly honors existing PermissionManager, Stage 03 approval, RecoveryEngine budgets,
 * UniversalFailoverService provider errors, AbortSignal cancellation, and honest reporting.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { discoverTests, buildTestPlan } = require('./testDiscovery');
const { parseTestRunOutput } = require('./testResultParser');
const { analyzeTestFailures, FailureOrigin } = require('./testFailureAnalyzer');
const {
  VerificationStatus,
  createTaskVerificationRecord,
  evaluateOriginalTaskVerification,
  formatConciseVerificationReport
} = require('./taskVerificationRecord');
const { RecoveryEngine, RecoveryAction } = require('../recoveryEngine');
const { redactSecretsFromString } = require('../taskPersistence');

function hashWorkspaceFiles(workspaceRoot, relFiles = []) {
  if (!workspaceRoot || !Array.isArray(relFiles) || relFiles.length === 0) return null;
  const h = crypto.createHash('sha256');
  for (const rel of [...relFiles].sort()) {
    try {
      const abs = path.resolve(workspaceRoot, rel);
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
        h.update(rel);
        h.update(fs.readFileSync(abs));
      }
    } catch (_) {}
  }
  return h.digest('hex').slice(0, 16);
}

class TestVerificationEngine {
  /**
   * @param {object} deps
   * @param {string} deps.workspaceRoot
   * @param {Function} deps.runCommandFn - Permission-gated runner `(cmd, meta) => execResult`
   * @param {Function} [deps.applyFixFn] - Stage 03 approval-gated fix callback `(analysis, context) => { applied, rejected, interrupted, modifiedFiles }`
   * @param {object} [deps.recoveryEngine]
   * @param {object} [deps.projectEngine]
   * @param {object} [deps.providerManager]
   * @param {object} [deps.secretManager]
   * @param {object} [deps.usageTracker]
   * @param {object} [deps.quotaManager]
   * @param {object} [deps.providerFactory]
   */
  constructor(deps = {}) {
    this.workspaceRoot = deps.workspaceRoot || null;
    this.runCommandFn = deps.runCommandFn || null;
    this.applyFixFn = deps.applyFixFn || null;
    this.recoveryEngine = deps.recoveryEngine || new RecoveryEngine({ maxIterations: 3, maxConsecutiveIdenticalFailures: 2 });
    this.projectEngine = deps.projectEngine || null;
    this.providerManager = deps.providerManager || null;
    this.secretManager = deps.secretManager || null;
    this.usageTracker = deps.usageTracker || null;
    this.quotaManager = deps.quotaManager || null;
    this.providerFactory = deps.providerFactory || null;
    this._inFlight = false;
  }

  /**
   * Execute Stage 10 automated test/fix/retest/regression/verify workflow.
   */
  async run(options = {}) {
    if (this._inFlight) {
      throw new Error('A Stage 10 verification run is already in progress on this engine instance.');
    }
    this._inFlight = true;

    try {
      const originalGoal = options.originalGoal || '';
      const affectedFiles = Array.isArray(options.affectedFiles) ? [...options.affectedFiles] : [];
      const signal = options.signal || null;
      const maxRepairAttempts = Number.isFinite(options.maxRepairAttempts) ? Math.max(0, options.maxRepairAttempts) : 2;
      const allowRepair = options.allowRepair !== false && typeof this.applyFixFn === 'function' && maxRepairAttempts > 0;
      const useLlmAnalysis = options.useLlmAnalysis === true;

      const discovery = options.discovery || discoverTests(this.workspaceRoot, {
        affectedFiles,
        projectEngine: this.projectEngine,
        signal
      });
      const plan = options.plan || buildTestPlan(discovery, {
        explicitCommand: options.explicitCommand,
        includeRelated: options.includeRelated !== false,
        includeFullSuite: options.includeFullSuite !== false,
        includeBuildAndChecks: Boolean(options.includeBuildAndChecks),
        maxTargeted: options.maxTargeted || 3,
        maxRelated: options.maxRelated || 2
      });

      const record = createTaskVerificationRecord({
        originalRequest: originalGoal,
        expectedBehavior: options.expectedBehavior,
        originalFailureEvidence: options.originalFailureEvidence || null,
        relevantFiles: affectedFiles,
        implementedChanges: options.implementedChanges || affectedFiles
      });
      record.missingCoverage = [...(plan.missingCoverage || [])];

      if (plan.unsafeScripts && plan.unsafeScripts.length > 0) {
        for (const u of plan.unsafeScripts) {
          record.blockedItems.push(`Skipped potentially unsafe script "${u.name}" in ${u.source}.`);
        }
      }

      if (signal && signal.aborted) {
        evaluateOriginalTaskVerification(record, { cancelled: true });
        return this._buildResult(record, discovery, plan, null, false, true);
      }

      if (!plan.steps || plan.steps.length === 0) {
        evaluateOriginalTaskVerification(record, {});
        return this._buildResult(record, discovery, plan, null, false, false);
      }

      if (typeof this.runCommandFn !== 'function') {
        record.blockedItems.push('No permission-gated terminal runner is available.');
        evaluateOriginalTaskVerification(record, {});
        return this._buildResult(record, discovery, plan, null, false, false);
      }

      const executeStep = async (step, isRegression = false) => {
        if (signal && signal.aborted) {
          return parseTestRunOutput(step.command, { cancelled: true, exitCode: null }, { framework: step.framework, kind: step.kind });
        }
        const startedAt = new Date().toISOString();
        const t0 = Date.now();
        let execResult;
        try {
          execResult = await this.runCommandFn(step.command, {
            level: step.kind,
            framework: step.framework,
            reason: step.reason
          });
        } catch (err) {
          execResult = {
            exitCode: 127,
            commandNotFound: err && (err.code === 'ENOENT' || err.code === 'COMMAND_NOT_FOUND'),
            launchError: true,
            stderr: redactSecretsFromString((err && err.message) || 'Failed to launch test command.'),
            durationMs: Date.now() - t0
          };
        }

        if (!execResult) {
          const blockedRun = parseTestRunOutput(step.command, null, {
            framework: step.framework,
            kind: step.kind,
            blocked: true,
            startedAt
          });
          record.blockedItems.push(`Command "${step.command}" was not executed.`);
          (isRegression ? record.regressionResults : record.testsExecuted).push(blockedRun);
          return blockedRun;
        }
        if (execResult.interrupted || execResult.cancelled) {
          const cancelRun = parseTestRunOutput(step.command, { ...execResult, cancelled: true }, {
            framework: step.framework,
            kind: step.kind,
            startedAt
          });
          (isRegression ? record.regressionResults : record.testsExecuted).push(cancelRun);
          return cancelRun;
        }
        if (execResult.denied || execResult.blocked || execResult.requiresApproval) {
          const blockedRun = parseTestRunOutput(step.command, null, {
            framework: step.framework,
            kind: step.kind,
            blocked: true,
            startedAt
          });
          blockedRun.denied = Boolean(execResult.denied);
          blockedRun.requiresApproval = Boolean(execResult.requiresApproval);
          blockedRun.summaryText = execResult.reason || execResult.summaryText || `Permission required or denied for "${step.command}".`;
          record.blockedItems.push(blockedRun.summaryText);
          (isRegression ? record.regressionResults : record.testsExecuted).push(blockedRun);
          return blockedRun;
        }

        if (!Number.isFinite(execResult.durationMs)) {
          execResult = { ...execResult, durationMs: Date.now() - t0 };
        }
        const parsed = parseTestRunOutput(step.command, execResult, {
          framework: step.framework,
          kind: step.kind,
          startedAt
        });
        if (parsed.launchFailure) {
          record.blockedItems.push(`Runner launch failure for "${step.command}".`);
        }
        (isRegression ? record.regressionResults : record.testsExecuted).push(parsed);
        return parsed;
      };

      const executedPassSet = new Set();
      let lastAnalysis = null;
      let repairedFromFailure = false;
      let originalFailureResolved = true;
      let editsRejected = false;
      let interrupted = false;

      // Primary steps (targeted first, then related, then full regression suite)
      const queue = [...plan.steps];
      let qi = 0;

      while (qi < queue.length) {
        if (signal && signal.aborted) {
          interrupted = true;
          break;
        }
        const step = queue[qi];
        if (executedPassSet.has(step.command)) {
          qi++;
          continue;
        }
        const isRegression = step.kind === 'full_suite' || step.kind === 'related';
        const runRes = await executeStep(step, isRegression);
        if (runRes.cancelled) {
          interrupted = true;
          break;
        }
        if (runRes.blocked || runRes.launchFailure) {
          lastAnalysis = runRes.launchFailure
            ? await analyzeTestFailures(runRes, {
              workspaceRoot: this.workspaceRoot,
              originalGoal,
              modifiedFiles: record.implementedChanges,
              skipRca: true
            })
            : lastAnalysis;
          qi++;
          continue;
        }
        if (runRes.passed) {
          executedPassSet.add(step.command);
          qi++;
          continue;
        }

        // Failure encountered -> ANALYSE
        if (!record.originalFailureEvidence) {
          record.originalFailureEvidence = redactSecretsFromString(runRes.output || runRes.summaryText).slice(0, 1200);
        }
        originalFailureResolved = false;

        let failedStep = step;
        let currentRun = runRes;
        let stepFixed = false;

        while (!currentRun.passed && !currentRun.cancelled && !currentRun.blocked && !currentRun.launchFailure) {
          const analysis = await analyzeTestFailures(currentRun, {
            workspaceRoot: this.workspaceRoot,
            originalGoal,
            modifiedFiles: record.implementedChanges,
            projectEngine: this.projectEngine,
            useLlm: useLlmAnalysis,
            providerManager: this.providerManager,
            secretManager: this.secretManager,
            usageTracker: this.usageTracker,
            quotaManager: this.quotaManager,
            providerFactory: this.providerFactory,
            signal
          });
          lastAnalysis = analysis;
          if (analysis.providerError) {
            record.providerErrors.push(analysis.providerError);
          }

          if (!allowRepair || !analysis.fixableByCodeEdit) {
            break;
          }
          if (record.repairAttempts >= maxRepairAttempts) {
            record.blockedItems.push(`Stopped after reaching max repair attempts (${maxRepairAttempts}).`);
            break;
          }

          const wsHash = hashWorkspaceFiles(this.workspaceRoot, analysis.affectedFiles.length ? analysis.affectedFiles : record.implementedChanges);
          const decision = this.recoveryEngine.decide({
            errorRecord: analysis.errorRecord,
            workspaceHash: wsHash
          });
          if (decision.action === RecoveryAction.STOP_AND_REPORT) {
            record.blockedItems.push(decision.message);
            break;
          }

          this.recoveryEngine.recordIteration();
          record.repairAttempts += 1;

          // Stage 03 approval-gated FIX
          const fixOutcome = await this.applyFixFn(analysis, {
            testRun: currentRun,
            originalGoal,
            repairAttempt: record.repairAttempts,
            record
          });
          if (!fixOutcome || fixOutcome.interrupted) {
            interrupted = Boolean(fixOutcome && fixOutcome.interrupted);
            break;
          }
          if (fixOutcome.rejected) {
            editsRejected = true;
            record.blockedItems.push('Proposed fix was rejected by the user.');
            break;
          }
          if (!fixOutcome.applied) {
            record.blockedItems.push('No fix patch could be applied.');
            break;
          }

          repairedFromFailure = true;
          if (Array.isArray(fixOutcome.modifiedFiles)) {
            for (const mf of fixOutcome.modifiedFiles) {
              if (!record.implementedChanges.includes(mf)) record.implementedChanges.push(mf);
            }
          }

          // RETEST originally failing command first
          const retest = await executeStep(failedStep, false);
          if (retest.cancelled) {
            interrupted = true;
            break;
          }
          if (retest.passed) {
            stepFixed = true;
            originalFailureResolved = true;
            executedPassSet.add(failedStep.command);
            // Invalidate previously passed regression commands so regression runs after the fix
            executedPassSet.clear();
            executedPassSet.add(failedStep.command);
            break;
          }
          currentRun = retest;
        }

        if (interrupted || editsRejected) break;
        if (!stepFixed) {
          // Stop advancing blindly into unrelated full suites if targeted step remains failing
          if (failedStep.kind === 'targeted') break;
          qi++;
        } else {
          // Proceed to next step (related tests + regression suite)
          qi++;
        }
      }

      evaluateOriginalTaskVerification(record, {
        cancelled: interrupted,
        lastAnalysis,
        repairedFromFailure,
        originalFailureResolved
      });

      return this._buildResult(record, discovery, plan, lastAnalysis, editsRejected, interrupted);
    } finally {
      this._inFlight = false;
    }
  }

  _buildResult(record, discovery, plan, lastAnalysis, editsRejected, interrupted) {
    return {
      status: record.status,
      verified: record.status === VerificationStatus.VERIFIED,
      partiallyVerified: record.status === VerificationStatus.PARTIALLY_VERIFIED,
      blocked: record.status === VerificationStatus.BLOCKED,
      verificationRecord: record,
      discovery,
      plan,
      lastAnalysis,
      editsRejected,
      interrupted,
      reportText: formatConciseVerificationReport(record)
    };
  }
}

module.exports = {
  TestVerificationEngine,
  VerificationStatus,
  FailureOrigin
};
