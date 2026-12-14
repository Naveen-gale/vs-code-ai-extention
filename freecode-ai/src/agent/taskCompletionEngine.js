'use strict';

const { ExecutionGraph, SUBTASK_STATUS } = require('./executionGraph');

const GENERATED_PATCH_ERROR_CODES = new Set([
  'SYNTAX_VALIDATION_FAILED',
  'UNRELATED_CODE_REMOVED',
  'UNNECESSARY_FULL_REWRITE',
  'PATCH_VALIDATION_FAILED',
  'INVALID_PATCH_JSON',
  'RESPONSE_PARSE_ERROR',
  'MALFORMED_RESPONSE',
  'INVALID_RESPONSE'
]);

function isGeneratedPatchErrorRecoverable(error) {
  return Boolean(
    error &&
    (error.stage === 'patch_generation' || GENERATED_PATCH_ERROR_CODES.has(error.code)) &&
    GENERATED_PATCH_ERROR_CODES.has(error.code)
  );
}

class TaskCompletionEngine {
  constructor(options = {}) {
    this.maxAttempts = Number.isInteger(options.maxAttempts) ? options.maxAttempts : 2;
  }

  static canExecuteNode(graph, nodeId) {
    const node = graph instanceof ExecutionGraph ? graph.getNode(nodeId) : null;
    if (!node) return false;
    if (node.status === SUBTASK_STATUS.COMPLETED) return false;
    return (node.dependencies || []).every(depId => {
      const dep = graph.getNode(depId);
      return dep && dep.status === SUBTASK_STATUS.COMPLETED;
    });
  }

  static verifyDependencyBlocking(graph) {
    const failed = graph.nodes.filter(n =>
      n.status === SUBTASK_STATUS.FAILED ||
      n.status === SUBTASK_STATUS.BLOCKED ||
      n.status === SUBTASK_STATUS.CANCELLED
    );
    for (const blocker of failed) {
      for (const node of graph.nodes) {
        if (node.dependencies && node.dependencies.includes(blocker.id)) {
          if (node.status !== SUBTASK_STATUS.COMPLETED) {
            graph.markFailed(node.id, {
              category: 'DEPENDENCY_BLOCKED',
              message: `Blocked by dependency "${blocker.id}".`
            });
          }
        }
      }
    }
    graph.recomputeStates();
    return graph;
  }

  getRemainingAttempts(node) {
    const retryCount = Number.isFinite(node.retryCount) ? node.retryCount : 0;
    const maxRetries = Number.isFinite(node.maxRetries) ? node.maxRetries : this.maxAttempts;
    return Math.max(0, maxRetries - retryCount);
  }

  recordRetry(graph, nodeId, errorRecord) {
    const node = graph.getNode(nodeId);
    if (!node) return { retried: false, reason: 'Unknown subtask.' };
    if (this.getRemainingAttempts(node) <= 0) {
      graph.markFailed(nodeId, errorRecord);
      return { retried: false, reason: 'Retry limit reached.' };
    }
    graph.markRetrying(nodeId, errorRecord);
    graph.markReadyForRetry(nodeId, errorRecord);
    return { retried: true, remaining: this.getRemainingAttempts(node) };
  }
}

module.exports = { TaskCompletionEngine, isGeneratedPatchErrorRecoverable };
