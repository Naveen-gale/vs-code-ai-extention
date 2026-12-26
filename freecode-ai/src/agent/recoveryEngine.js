'use strict';

/**
 * RecoveryEngine & ExecutionBudget for Laven Autonomous Execution Engine.
 * Enforces hard iteration/time/request/token/command limits, detects repeated
 * identical failures or no-op edits, and computes targeted recovery actions.
 */

const { AgentErrorCategory } = require('./errorClassifier');

const DEFAULT_BUDGET = Object.freeze({
  // Keep autonomous repair finite by default.  Stage 09 uses five attempts
  // unless an explicit per-task budget asks for fewer or more.
  maxIterations: 5,
  maxTimeMs: 5 * 60 * 1000,
  maxRequests: 24,
  maxTokens: 120000,
  maxCommandExecutions: 16,
  maxConsecutiveIdenticalFailures: 2,
  maxSubtaskRetries: 2
});

const RecoveryAction = Object.freeze({
  RETRY_SUBTASK: 'RETRY_SUBTASK',
  REPLAN_AND_FIX: 'REPLAN_AND_FIX',
  INSTALL_DEPENDENCY: 'INSTALL_DEPENDENCY',
  FAILOVER_PROVIDER: 'FAILOVER_PROVIDER',
  WAIT_AND_RETRY: 'WAIT_AND_RETRY',
  STOP_AND_REPORT: 'STOP_AND_REPORT'
});

class RecoveryEngine {
  /**
   * @param {object} [budgetOptions]
   */
  constructor(budgetOptions = {}) {
    this.budget = { ...DEFAULT_BUDGET, ...(budgetOptions || {}) };
    this.startedAt = Date.now();
    this.iterations = 0;
    this.requests = 0;
    this.tokens = 0;
    this.commandExecutions = 0;
    this.consecutiveIdenticalFailures = 0;
    this.lastFingerprint = null;
    this.lastWorkspaceHash = null;
    this.history = [];
  }

  recordIteration() {
    this.iterations += 1;
  }

  recordRequest(usage = null) {
    this.requests += 1;
    if (usage && Number.isFinite(usage.totalTokens)) {
      this.tokens += usage.totalTokens;
    }
  }

  recordCommandExecution() {
    this.commandExecutions += 1;
  }

  checkBudget() {
    const elapsedMs = Date.now() - this.startedAt;
    if (this.iterations > this.budget.maxIterations) {
      return { ok: false, reason: 'ITERATION_BUDGET_EXCEEDED', message: `Max iteration budget (${this.budget.maxIterations}) reached.` };
    }
    if (elapsedMs > this.budget.maxTimeMs) {
      return { ok: false, reason: 'TIME_BUDGET_EXCEEDED', message: `Max execution time budget (${Math.round(this.budget.maxTimeMs / 1000)}s) exceeded.` };
    }
    if (this.requests > this.budget.maxRequests) {
      return { ok: false, reason: 'REQUEST_BUDGET_EXCEEDED', message: `Max LLM request budget (${this.budget.maxRequests}) reached.` };
    }
    if (this.tokens > this.budget.maxTokens) {
      return { ok: false, reason: 'TOKEN_BUDGET_EXCEEDED', message: `Max token budget (${this.budget.maxTokens}) reached.` };
    }
    if (this.commandExecutions > this.budget.maxCommandExecutions) {
      return { ok: false, reason: 'COMMAND_BUDGET_EXCEEDED', message: `Max terminal command budget (${this.budget.maxCommandExecutions}) reached.` };
    }
    return { ok: true };
  }

  /**
   * Decide deterministic recovery action from a classified error record and current node state.
   * @param {object} params
   * @param {object} params.errorRecord - Output of ErrorClassifier.classify()
   * @param {object} [params.node] - Current ExecutionGraph node
   * @param {string} [params.workspaceHash] - Snapshot hash of workspace state to detect unchanged retries
   * @param {boolean} [params.hasFallbackProvider=false]
   */
  decide({ errorRecord, node = null, workspaceHash = null, hasFallbackProvider = false }) {
    const budgetCheck = this.checkBudget();
    if (!budgetCheck.ok) {
      return {
        action: RecoveryAction.STOP_AND_REPORT,
        reason: budgetCheck.reason,
        message: budgetCheck.message
      };
    }

    const fp = errorRecord && errorRecord.fingerprint ? errorRecord.fingerprint : 'unknown';
    if (this.lastFingerprint === fp) {
      this.consecutiveIdenticalFailures += 1;
    } else {
      this.lastFingerprint = fp;
      this.consecutiveIdenticalFailures = 1;
    }

    const unchangedCodeRetry = Boolean(
      workspaceHash &&
      this.lastWorkspaceHash &&
      workspaceHash === this.lastWorkspaceHash &&
      this.consecutiveIdenticalFailures > 1 &&
      [
        AgentErrorCategory.SYNTAX_ERROR,
        AgentErrorCategory.RUNTIME_ERROR,
        AgentErrorCategory.TEST_FAILURE,
        AgentErrorCategory.BUILD_ERROR,
        AgentErrorCategory.IMPORT_MODULE_ERROR
      ].includes(errorRecord.category)
    );
    if (workspaceHash) {
      this.lastWorkspaceHash = workspaceHash;
    }

    this.history.push({
      timestamp: new Date().toISOString(),
      nodeId: node ? node.id : null,
      category: errorRecord.category,
      fingerprint: fp,
      target: errorRecord.affectedTarget
    });
    if (this.history.length > 40) this.history = this.history.slice(-40);

    if (this.consecutiveIdenticalFailures >= this.budget.maxConsecutiveIdenticalFailures) {
      return {
        action: RecoveryAction.STOP_AND_REPORT,
        reason: 'REPEATED_IDENTICAL_FAILURE',
        message: `Stopped after ${this.consecutiveIdenticalFailures} identical failures (${errorRecord.category}): ${errorRecord.originalError}`
      };
    }

    if (unchangedCodeRetry) {
      return {
        action: RecoveryAction.STOP_AND_REPORT,
        reason: 'NO_PROGRESS_UNCHANGED_WORKSPACE',
        message: `Workspace files did not change after retry for ${errorRecord.category}; stopping to prevent an infinite loop.`
      };
    }

    if (node && node.retryCount >= (node.maxRetries || this.budget.maxSubtaskRetries)) {
      return {
        action: RecoveryAction.STOP_AND_REPORT,
        reason: 'SUBTASK_RETRY_LIMIT_REACHED',
        message: `Subtask "${node.title}" reached retry limit (${node.retryCount}).`
      };
    }

    switch (errorRecord.category) {
      case AgentErrorCategory.RATE_LIMIT_ERROR:
        if (hasFallbackProvider) {
          return { action: RecoveryAction.FAILOVER_PROVIDER, reason: 'RATE_LIMIT_FAILOVER', message: errorRecord.likelyCause };
        }
        return {
          action: RecoveryAction.WAIT_AND_RETRY,
          waitMs: Math.min((errorRecord.retryAfterSeconds || 5) * 1000, 30000),
          reason: 'RATE_LIMIT_BACKOFF',
          message: errorRecord.likelyCause
        };

      case AgentErrorCategory.AUTH_ERROR:
        if (hasFallbackProvider) {
          return { action: RecoveryAction.FAILOVER_PROVIDER, reason: 'AUTH_FAILOVER', message: errorRecord.likelyCause };
        }
        return { action: RecoveryAction.STOP_AND_REPORT, reason: 'AUTH_FAILURE', message: errorRecord.likelyCause };

      case AgentErrorCategory.PROVIDER_API_ERROR:
      case AgentErrorCategory.NETWORK_FAILURE:
        if (hasFallbackProvider) {
          return { action: RecoveryAction.FAILOVER_PROVIDER, reason: 'PROVIDER_FAILOVER', message: errorRecord.likelyCause };
        }
        return { action: RecoveryAction.STOP_AND_REPORT, reason: errorRecord.category, message: errorRecord.likelyCause };

      case AgentErrorCategory.MISSING_DEPENDENCY:
        if (errorRecord.missingModule) {
          return {
            action: RecoveryAction.INSTALL_DEPENDENCY,
            missingModule: errorRecord.missingModule,
            reason: 'INSTALL_MISSING_MODULE',
            message: `Install missing dependency "${errorRecord.missingModule}" before retrying.`
          };
        }
        return { action: RecoveryAction.STOP_AND_REPORT, reason: 'MISSING_DEPENDENCY', message: errorRecord.likelyCause };

      case AgentErrorCategory.SYNTAX_ERROR:
      case AgentErrorCategory.IMPORT_MODULE_ERROR:
      case AgentErrorCategory.RUNTIME_ERROR:
      case AgentErrorCategory.TEST_FAILURE:
      case AgentErrorCategory.BUILD_ERROR:
        return {
          action: RecoveryAction.REPLAN_AND_FIX,
          reason: errorRecord.category,
          targetFiles: errorRecord.referencedFiles || [],
          message: `Inspect and repair ${errorRecord.category} in ${(errorRecord.referencedFiles || []).join(', ') || 'target module'}.`
        };

      case AgentErrorCategory.UNEXPECTED_TERMINATION:
        return { action: RecoveryAction.RETRY_SUBTASK, reason: 'UNEXPECTED_TERMINATION', message: errorRecord.likelyCause };

      default:
        return {
          action: RecoveryAction.STOP_AND_REPORT,
          reason: errorRecord.category,
          message: errorRecord.likelyCause || errorRecord.originalError
        };
    }
  }

  getStats() {
    return {
      iterations: this.iterations,
      elapsedMs: Date.now() - this.startedAt,
      requests: this.requests,
      tokens: this.tokens,
      commandExecutions: this.commandExecutions,
      consecutiveIdenticalFailures: this.consecutiveIdenticalFailures,
      budget: { ...this.budget }
    };
  }

  toJSON() {
    return {
      ...this.getStats(),
      lastFingerprint: this.lastFingerprint,
      lastWorkspaceHash: this.lastWorkspaceHash,
      history: [...this.history]
    };
  }
}

module.exports = {
  RecoveryEngine,
  RecoveryAction,
  DEFAULT_BUDGET
};
