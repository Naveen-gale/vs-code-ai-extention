'use strict';

/**
 * Dependency-aware ExecutionGraph (DAG) for Laven's Autonomous Execution Engine.
 * Manages subtasks, dependencies, cycle detection, state transitions,
 * selective retries, mid-execution replanning, and JSON checkpoint serialization.
 */

const SUBTASK_STATUS = Object.freeze({
  PENDING: 'PENDING',
  READY: 'READY',
  RUNNING: 'RUNNING',
  WAITING_APPROVAL: 'WAITING_APPROVAL',
  RETRYING: 'RETRYING',
  BLOCKED: 'BLOCKED',
  COMPLETED: 'COMPLETED',
  FAILED: 'FAILED',
  CANCELLED: 'CANCELLED'
});

const SUBTASK_KINDS = new Set([
  'investigate',
  'edit',
  'command',
  'install',
  'build',
  'test',
  'verify',
  'review',
  'documentation'
]);

const TERMINAL_SUBTASK_STATUSES = new Set([
  SUBTASK_STATUS.COMPLETED,
  SUBTASK_STATUS.FAILED,
  SUBTASK_STATUS.CANCELLED,
  SUBTASK_STATUS.BLOCKED
]);

function inferSubtaskKind(raw = {}) {
  const explicit = String(raw.kind || '').trim().toLowerCase();
  if (SUBTASK_KINDS.has(explicit)) return explicit;

  const role = String(raw.role || '').toLowerCase();
  const text = `${raw.title || ''} ${raw.description || ''} ${raw.command || ''}`.toLowerCase();
  if (role === 'investigator') return 'investigate';
  if (role === 'reviewer') return 'review';
  if (role === 'documentation') return 'documentation';
  if (role === 'tester' || /\b(test|pytest|vitest|jest|mocha|unittest|verify|verification|lint|typecheck)\b/.test(text)) {
    return role === 'tester' ? 'test' : 'verify';
  }
  if (/\b(npm\s+install|pip\s+install|pnpm\s+install|yarn\s+add|install\s+dependenc)\b/.test(text)) return 'install';
  if (/\b(build|compile|webpack|vite|tsc|bundle)\b/.test(text)) return 'build';
  if (raw.command) return 'command';
  return 'edit';
}

function normalizeNode(raw = {}, index = 0) {
  const id = String(raw.id || `subtask_${index + 1}`).trim();
  const title = String(raw.title || raw.name || `Subtask ${index + 1}`).trim();
  const description = String(raw.description || raw.details || title).trim();
  const dependencies = Array.isArray(raw.dependencies)
    ? Array.from(new Set(raw.dependencies.map(d => String(d || '').trim()).filter(d => d && d !== id)))
    : [];
  const targetFiles = Array.isArray(raw.targetFiles)
    ? Array.from(new Set(raw.targetFiles.map(f => String(f || '').trim()).filter(Boolean)))
    : [];
  const statusRaw = String(raw.status || SUBTASK_STATUS.PENDING).toUpperCase();
  const status = Object.values(SUBTASK_STATUS).includes(statusRaw) ? statusRaw : SUBTASK_STATUS.PENDING;

  return {
    id,
    stepNumber: Number.isFinite(raw.stepNumber) ? raw.stepNumber : index + 1,
    title,
    description,
    role: String(raw.role || 'Developer').trim(),
    kind: inferSubtaskKind(raw),
    dependencies,
    targetFiles,
    command: raw.command ? String(raw.command).trim() : null,
    verificationCriteria: Array.isArray(raw.verificationCriteria)
      ? raw.verificationCriteria.map(v => String(v || '').trim()).filter(Boolean)
      : (raw.verificationCriteria ? [String(raw.verificationCriteria).trim()] : []),
    priority: Number.isFinite(raw.priority) ? raw.priority : (index + 1) * 10,
    status,
    retryCount: Number.isFinite(raw.retryCount) ? raw.retryCount : 0,
    maxRetries: Number.isFinite(raw.maxRetries) ? raw.maxRetries : 2,
    lastError: raw.lastError || null,
    resultSummary: raw.resultSummary || null,
    startedAt: raw.startedAt || null,
    completedAt: raw.completedAt || null
  };
}

class ExecutionGraph {
  /**
   * @param {Array<object>} [nodes=[]]
   * @param {object} [options={}]
   */
  constructor(nodes = [], options = {}) {
    this.nodes = [];
    this._nodeMap = new Map();
    this.revision = Number.isFinite(options.revision) ? options.revision : 1;

    if (Array.isArray(nodes) && nodes.length > 0) {
      this.setNodes(nodes);
    }
  }

  /**
   * Replace all nodes, strip missing dependency refs (optional), validate DAG acyclicity,
   * and compute initial READY/PENDING/BLOCKED statuses.
   * @param {Array<object>} rawNodes
   * @param {{ allowMissingDependencies?: boolean }} [options]
   */
  setNodes(rawNodes, options = {}) {
    const normalized = (rawNodes || []).map((n, idx) => normalizeNode(n, idx));
    const ids = new Set();
    for (const node of normalized) {
      if (ids.has(node.id)) {
        const err = new Error(`Duplicate subtask ID in ExecutionGraph: "${node.id}".`);
        err.code = 'DUPLICATE_SUBTASK_ID';
        throw err;
      }
      ids.add(node.id);
    }

    for (const node of normalized) {
      const unknownDeps = node.dependencies.filter(dep => !ids.has(dep));
      if (unknownDeps.length > 0) {
        if (options.allowMissingDependencies) {
          node.dependencies = node.dependencies.filter(dep => ids.has(dep));
        } else {
          const err = new Error(`Subtask "${node.id}" references unknown dependency: ${unknownDeps.join(', ')}.`);
          err.code = 'UNKNOWN_SUBTASK_DEPENDENCY';
          throw err;
        }
      }
    }

    ExecutionGraph.assertAcyclic(normalized);

    this.nodes = normalized;
    this._nodeMap = new Map(normalized.map(n => [n.id, n]));
    this.recomputeStates();
    return this;
  }

  /**
   * Validate that nodes contain no dependency cycles using 3-color DFS.
   * @param {Array<object>} nodes
   */
  static assertAcyclic(nodes) {
    const map = new Map(nodes.map(n => [n.id, n]));
    const color = new Map(); // 0/undefined=unvisited, 1=visiting, 2=visited

    function dfs(id, stack) {
      const state = color.get(id) || 0;
      if (state === 1) {
        const cycle = [...stack.slice(stack.indexOf(id)), id].join(' -> ');
        const err = new Error(`ExecutionGraph contains a dependency cycle: ${cycle}`);
        err.code = 'EXECUTION_GRAPH_CYCLE';
        throw err;
      }
      if (state === 2) return;
      color.set(id, 1);
      stack.push(id);
      const node = map.get(id);
      if (node) {
        for (const depId of node.dependencies) {
          dfs(depId, stack);
        }
      }
      stack.pop();
      color.set(id, 2);
    }

    for (const node of nodes) {
      if ((color.get(node.id) || 0) === 0) {
        dfs(node.id, []);
      }
    }
  }

  /**
   * Build an ExecutionGraph from a Planner plan object.
   * Infers sequential dependencies for steps without explicit dependencies
   * while preserving explicit DAG edges when supplied.
   * @param {object} plan
   * @returns {ExecutionGraph}
   */
  static fromPlan(plan) {
    const rawSteps = Array.isArray(plan && plan.steps) ? plan.steps : [];
    const hasExplicitDeps = rawSteps.some(s => Array.isArray(s && s.dependencies) && s.dependencies.length > 0);
    const nodes = rawSteps.map((step, idx) => {
      const id = String((step && step.id) || `step_${idx + 1}`).trim();
      let dependencies = Array.isArray(step && step.dependencies) ? step.dependencies : [];
      if (!hasExplicitDeps && idx > 0) {
        const prevId = String((rawSteps[idx - 1] && rawSteps[idx - 1].id) || `step_${idx}`).trim();
        dependencies = [prevId];
      }
      return {
        ...step,
        id,
        dependencies
      };
    });
    return new ExecutionGraph(nodes);
  }

  getNode(id) {
    return this._nodeMap.get(id) || null;
  }

  /**
   * Recompute PENDING / READY / BLOCKED based on upstream dependency statuses.
   * Active/terminal states (RUNNING, WAITING_APPROVAL, RETRYING, COMPLETED, FAILED, CANCELLED)
   * are preserved.
   */
  recomputeStates() {
    let changed = true;
    while (changed) {
      changed = false;
      for (const node of this.nodes) {
        if (
          node.status === SUBTASK_STATUS.COMPLETED ||
          node.status === SUBTASK_STATUS.FAILED ||
          node.status === SUBTASK_STATUS.CANCELLED ||
          node.status === SUBTASK_STATUS.RUNNING ||
          node.status === SUBTASK_STATUS.WAITING_APPROVAL ||
          node.status === SUBTASK_STATUS.RETRYING
        ) {
          continue;
        }

        const deps = node.dependencies.map(depId => this._nodeMap.get(depId)).filter(Boolean);
        const hasBlockingDep = deps.some(d =>
          d.status === SUBTASK_STATUS.FAILED ||
          d.status === SUBTASK_STATUS.CANCELLED ||
          d.status === SUBTASK_STATUS.BLOCKED
        );
        if (hasBlockingDep) {
          if (node.status !== SUBTASK_STATUS.BLOCKED) {
            node.status = SUBTASK_STATUS.BLOCKED;
            changed = true;
          }
          continue;
        }

        const allCompleted = deps.every(d => d.status === SUBTASK_STATUS.COMPLETED);
        const nextStatus = allCompleted ? SUBTASK_STATUS.READY : SUBTASK_STATUS.PENDING;
        if (node.status !== nextStatus) {
          node.status = nextStatus;
          changed = true;
        }
      }
    }
    return this;
  }

  /**
   * Return all READY nodes ordered by priority ascending, then stepNumber ascending.
   * @returns {Array<object>}
   */
  getReadyNodes() {
    this.recomputeStates();
    return this.nodes
      .filter(n => n.status === SUBTASK_STATUS.READY)
      .sort((a, b) => (a.priority - b.priority) || (a.stepNumber - b.stepNumber));
  }

  getNextReadyNode() {
    const ready = this.getReadyNodes();
    return ready.length > 0 ? ready[0] : null;
  }

  markRunning(id) {
    const node = this._requireNode(id);
    node.status = SUBTASK_STATUS.RUNNING;
    if (!node.startedAt) node.startedAt = new Date().toISOString();
    return node;
  }

  markWaitingApproval(id) {
    const node = this._requireNode(id);
    node.status = SUBTASK_STATUS.WAITING_APPROVAL;
    return node;
  }

  markRetrying(id, errorRecord = null) {
    const node = this._requireNode(id);
    node.retryCount += 1;
    node.lastError = errorRecord || node.lastError;
    node.status = SUBTASK_STATUS.RETRYING;
    return node;
  }

  markReadyForRetry(id, errorRecord = null) {
    const node = this._requireNode(id);
    node.retryCount += 1;
    if (errorRecord) node.lastError = errorRecord;
    node.status = SUBTASK_STATUS.PENDING;
    this.recomputeStates();
    return node;
  }

  markCompleted(id, resultSummary = null) {
    const node = this._requireNode(id);
    node.status = SUBTASK_STATUS.COMPLETED;
    node.completedAt = new Date().toISOString();
    if (resultSummary !== null && resultSummary !== undefined) {
      node.resultSummary = resultSummary;
    }
    this.recomputeStates();
    return node;
  }

  markFailed(id, errorRecord = null) {
    const node = this._requireNode(id);
    node.status = SUBTASK_STATUS.FAILED;
    node.completedAt = new Date().toISOString();
    if (errorRecord) node.lastError = errorRecord;
    this.recomputeStates();
    return node;
  }

  cancelRemaining(reason = 'Task cancelled by user.') {
    for (const node of this.nodes) {
      if (
        node.status !== SUBTASK_STATUS.COMPLETED &&
        node.status !== SUBTASK_STATUS.FAILED &&
        node.status !== SUBTASK_STATUS.CANCELLED
      ) {
        node.status = SUBTASK_STATUS.CANCELLED;
        node.lastError = node.lastError || { category: 'CANCELLED', originalError: reason };
      }
    }
    return this;
  }

  /**
   * Replan dynamically during execution while preserving completed nodes.
   * Replaces target node (and/or inserts recovery nodes before dependent nodes)
   * and guarantees DAG validity.
   * @param {object} params
   * @param {string} [params.failedNodeId]
   * @param {Array<object>} [params.recoveryNodes=[]]
   * @returns {ExecutionGraph}
   */
  replan({ failedNodeId = null, recoveryNodes = [] } = {}) {
    const existing = this.nodes.map(n => ({ ...n, dependencies: [...n.dependencies] }));
    const failedNode = failedNodeId ? existing.find(n => n.id === failedNodeId) : null;

    if (!Array.isArray(recoveryNodes) || recoveryNodes.length === 0) {
      if (failedNode) {
        failedNode.status = SUBTASK_STATUS.PENDING;
        this.setNodes(existing, { allowMissingDependencies: true });
      }
      return this;
    }

    const existingIds = new Set(existing.map(n => n.id));
    const createdNodes = [];
    let prevRecoveryId = null;

    for (let i = 0; i < recoveryNodes.length; i++) {
      const candidate = normalizeNode(recoveryNodes[i], existing.length + i);
      let uniqueId = candidate.id;
      let suffix = 1;
      while (existingIds.has(uniqueId)) {
        uniqueId = `${candidate.id}_r${this.revision}_${suffix++}`;
      }
      existingIds.add(uniqueId);
      candidate.id = uniqueId;
      candidate.status = SUBTASK_STATUS.PENDING;

      if (candidate.dependencies.length === 0) {
        if (prevRecoveryId) {
          candidate.dependencies = [prevRecoveryId];
        } else if (failedNode) {
          candidate.dependencies = [...failedNode.dependencies];
        }
      }
      prevRecoveryId = candidate.id;
      createdNodes.push(candidate);
    }

    if (failedNode && prevRecoveryId) {
      // Allow the retried target node to depend on the recovery chain
      if (failedNode.status === SUBTASK_STATUS.FAILED || failedNode.status === SUBTASK_STATUS.RETRYING || failedNode.status === SUBTASK_STATUS.BLOCKED) {
        failedNode.status = SUBTASK_STATUS.PENDING;
        failedNode.dependencies = Array.from(new Set([...failedNode.dependencies, prevRecoveryId]));
      }
      // Unblock downstream nodes that became BLOCKED because failedNode had failed
      for (const node of existing) {
        if (node.id !== failedNode.id && node.status === SUBTASK_STATUS.BLOCKED) {
          node.status = SUBTASK_STATUS.PENDING;
        }
      }
    }

    this.revision += 1;
    const insertIndex = failedNode ? existing.indexOf(failedNode) : existing.length;
    const merged = [
      ...existing.slice(0, insertIndex),
      ...createdNodes,
      ...existing.slice(insertIndex)
    ].map((n, idx) => ({ ...n, stepNumber: idx + 1 }));

    this.setNodes(merged, { allowMissingDependencies: true });
    return this;
  }

  /**
   * Reset any RUNNING / WAITING_APPROVAL / RETRYING node cleanly to PENDING/READY
   * when resuming after a crash or reload.
   */
  normalizeForResume() {
    for (const node of this.nodes) {
      if (
        node.status === SUBTASK_STATUS.RUNNING ||
        node.status === SUBTASK_STATUS.WAITING_APPROVAL ||
        node.status === SUBTASK_STATUS.RETRYING
      ) {
        node.status = SUBTASK_STATUS.PENDING;
      }
    }
    this.recomputeStates();
    return this;
  }

  getSummary() {
    const counts = {
      total: this.nodes.length,
      pending: 0,
      ready: 0,
      running: 0,
      waitingApproval: 0,
      retrying: 0,
      blocked: 0,
      completed: 0,
      failed: 0,
      cancelled: 0
    };

    for (const node of this.nodes) {
      switch (node.status) {
        case SUBTASK_STATUS.PENDING: counts.pending++; break;
        case SUBTASK_STATUS.READY: counts.ready++; break;
        case SUBTASK_STATUS.RUNNING: counts.running++; break;
        case SUBTASK_STATUS.WAITING_APPROVAL: counts.waitingApproval++; break;
        case SUBTASK_STATUS.RETRYING: counts.retrying++; break;
        case SUBTASK_STATUS.BLOCKED: counts.blocked++; break;
        case SUBTASK_STATUS.COMPLETED: counts.completed++; break;
        case SUBTASK_STATUS.FAILED: counts.failed++; break;
        case SUBTASK_STATUS.CANCELLED: counts.cancelled++; break;
        default: break;
      }
    }

    const activeOrQueued = counts.pending + counts.ready + counts.running + counts.waitingApproval + counts.retrying;
    return {
      ...counts,
      revision: this.revision,
      isDone: activeOrQueued === 0,
      allSucceeded: counts.total > 0 && counts.completed === counts.total,
      hasFailures: counts.failed > 0 || counts.blocked > 0
    };
  }

  /**
   * Topologically sorted execution order.
   * @returns {Array<object>}
   */
  getTopologicalOrder() {
    const visited = new Set();
    const result = [];
    const visit = (node) => {
      if (!node || visited.has(node.id)) return;
      visited.add(node.id);
      for (const depId of node.dependencies) {
        visit(this._nodeMap.get(depId));
      }
      result.push(node);
    };
    for (const node of this.nodes) {
      visit(node);
    }
    return result;
  }

  toJSON() {
    return {
      revision: this.revision,
      nodes: this.nodes.map(n => ({
        ...n,
        dependencies: [...n.dependencies],
        targetFiles: [...n.targetFiles],
        verificationCriteria: [...n.verificationCriteria]
      }))
    };
  }

  static fromJSON(data) {
    if (!data || !Array.isArray(data.nodes)) return new ExecutionGraph([]);
    return new ExecutionGraph(data.nodes, { revision: data.revision || 1 });
  }

  _requireNode(id) {
    const node = this._nodeMap.get(id);
    if (!node) {
      const err = new Error(`Subtask "${id}" does not exist in ExecutionGraph.`);
      err.code = 'SUBTASK_NOT_FOUND';
      throw err;
    }
    return node;
  }
}

module.exports = {
  ExecutionGraph,
  SUBTASK_STATUS,
  SUBTASK_KINDS,
  TERMINAL_SUBTASK_STATUSES,
  inferSubtaskKind,
  normalizeNode
};
