'use strict';

/**
 * Local Task Persistence for Laven Coding Agent.
 * Stores task metadata, generated plan, timeline, and usage in VS Code globalState (Memento)
 * with optional safe disk backup under globalStorageUri.
 * Strictly strips API keys, tokens, secrets, and workspace file contents before writing.
 */

const fs = require('fs');
const path = require('path');
const { AGENT_STATES, EXECUTING_STATES } = require('./agentStates');

const TASKS_STORAGE_KEY = 'laven.agent.tasks.v1';
const ACTIVE_TASK_STORAGE_KEY = 'laven.agent.activeTaskId.v1';
const DEFAULT_MAX_TASKS = 40;
const CHECKPOINT_VERSION = 1;

const FORBIDDEN_FIELDS = new Set([
  'apiKey',
  'secret',
  'secrets',
  'password',
  'authorization',
  'headers',
  'workspaceContent',
  'fileContent',
  'fileContents',
  'rawFiles'
]);

const SECRET_TEXT_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{12,}\b/g,
  /\bsk_test_[A-Za-z0-9_-]{8,}\b/g,
  /\bgsk_[A-Za-z0-9_-]{12,}\b/g,
  /\bAIza[0-9A-Za-z_-]{16,}\b/g,
  /\bhf_[A-Za-z0-9]{12,}\b/g,
  /\bnvapi-[A-Za-z0-9_-]{12,}\b/g,
  /\bBearer\s+[A-Za-z0-9._-]{12,}\b/gi
];

function redactSecretsFromString(value) {
  if (typeof value !== 'string') return value;
  let clean = value;
  for (const rx of SECRET_TEXT_PATTERNS) {
    clean = clean.replace(rx, '[REDACTED]');
  }
  clean = clean.replace(
    /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/gi,
    '[REDACTED PRIVATE KEY]'
  );
  clean = clean.replace(
    /(["']?[a-z0-9_-]*(?:api[_-]?key|client[_-]?(?:secret|token|key)|consumer[_-]?(?:secret|token|key)|access[_-]?(?:secret|token|key)|refresh[_-]?(?:secret|token|key)|auth[_-]?(?:secret|token|key)|(?:github|gitlab|aws|stripe|slack)[_-]?(?:secret|token|key)|password|passwd|token|secret|credential|private[_-]?key|database[_-]?url|connection[_-]?string)[a-z0-9_-]*["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
    '$1[REDACTED]'
  );
  clean = clean.replace(
    /\b((?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?):\/\/[^:/@\s]+:)[^@\s]+(@)/gi,
    '$1[REDACTED]$2'
  );
  return clean;
}

function sanitizeValue(input, depth = 0) {
  if (depth > 8 || input === null || input === undefined) {
    return input;
  }
  if (typeof input === 'string') {
    return redactSecretsFromString(input);
  }
  if (typeof input !== 'object') {
    return input;
  }
  if (Array.isArray(input)) {
    return input.map(item => sanitizeValue(item, depth + 1));
  }
  const clean = {};
  for (const [key, val] of Object.entries(input)) {
    if (FORBIDDEN_FIELDS.has(key)) continue;
    clean[key] = sanitizeValue(val, depth + 1);
  }
  return clean;
}

class TaskPersistence {
  /**
   * @param {import('vscode').ExtensionContext|object} [contextOrMemento]
   * @param {object} [options]
   */
  constructor(contextOrMemento = null, options = {}) {
    if (contextOrMemento && contextOrMemento.globalState) {
      this._globalState = contextOrMemento.globalState;
      this._context = contextOrMemento;
    } else {
      this._globalState = contextOrMemento;
      this._context = null;
    }

    this.maxTasks = options.maxTasks || DEFAULT_MAX_TASKS;
  }

  _getStorageFilePath() {
    try {
      let storageDir = null;
      if (this._context && this._context.globalStorageUri && this._context.globalStorageUri.fsPath) {
        storageDir = this._context.globalStorageUri.fsPath;
      } else if (this._context && this._context.globalStoragePath) {
        storageDir = this._context.globalStoragePath;
      }
      if (!storageDir) return null;
      if (!fs.existsSync(storageDir)) {
        fs.mkdirSync(storageDir, { recursive: true });
      }
      return path.join(storageDir, 'agent-tasks.json');
    } catch (_) {
      return null;
    }
  }

  _readDiskData() {
    const filePath = this._getStorageFilePath();
    if (!filePath) return null;
    for (const candidate of [filePath, `${filePath}.bak`]) {
      try {
        if (fs.existsSync(candidate)) {
          const parsed = JSON.parse(fs.readFileSync(candidate, 'utf8'));
          if (parsed && Array.isArray(parsed.tasks)) {
            return parsed;
          }
        }
      } catch (_) {}
    }
    return null;
  }

  _writeDiskData(payload) {
    try {
      const filePath = this._getStorageFilePath();
      if (!filePath) return;
      const serialized = JSON.stringify(payload, null, 2);
      const tmpPath = `${filePath}.tmp`;
      const bakPath = `${filePath}.bak`;
      fs.writeFileSync(tmpPath, serialized, 'utf8');
      if (fs.existsSync(filePath)) {
        try {
          fs.copyFileSync(filePath, bakPath);
        } catch (_) {}
      }
      fs.renameSync(tmpPath, filePath);
    } catch (_) {}
  }

  /**
   * Load persisted tasks, normalizing any interrupted executing task safely to PAUSED.
   * @returns {Array<object>}
   */
  loadTasks() {
    let tasks = [];
    if (this._globalState && typeof this._globalState.get === 'function') {
      const raw = this._globalState.get(TASKS_STORAGE_KEY, []);
      if (Array.isArray(raw)) {
        tasks = raw.map(t => sanitizeValue(t));
      }
    }

    if (tasks.length === 0) {
      const disk = this._readDiskData();
      if (disk && Array.isArray(disk.tasks)) {
        tasks = disk.tasks.map(t => sanitizeValue(t));
      }
    }

    // Safely normalize any task interrupted during an active AI turn before reload
    let changed = false;
    const normalized = tasks.map(task => {
      if (!task || typeof task !== 'object') return task;
      if (EXECUTING_STATES.has(task.status)) {
        changed = true;
        const previous = task.status;
        const timeline = Array.isArray(task.timeline) ? [...task.timeline] : [];
        timeline.push({
          id: `evt_recover_${Date.now()}`,
          timestamp: new Date().toISOString(),
          stage: AGENT_STATES.PAUSED,
          role: task.activeRole || 'Planner',
          eventType: 'paused_recovery',
          message: `Task safely paused across session reload (was ${previous}). Ready to resume.`
        });
        return {
          ...task,
          pausedFromState: previous,
          status: AGENT_STATES.PAUSED,
          updatedAt: new Date().toISOString(),
          timeline
        };
      }
      return task;
    });

    if (changed) {
      this._persistAll(normalized, this.getActiveTaskId()).catch(() => {});
    }

    return normalized;
  }

  async _persistAll(tasks, activeTaskId) {
    const cleanTasks = (tasks || []).slice(0, this.maxTasks).map(t => sanitizeValue(t));
    if (this._globalState && typeof this._globalState.update === 'function') {
      await this._globalState.update(TASKS_STORAGE_KEY, cleanTasks);
      if (activeTaskId !== undefined) {
        await this._globalState.update(ACTIVE_TASK_STORAGE_KEY, activeTaskId);
      }
    }
    this._writeDiskData({
      activeTaskId: activeTaskId !== undefined ? activeTaskId : this.getActiveTaskId(),
      tasks: cleanTasks
    });
  }

  /**
   * Persist or update a single task.
   * @param {object} task
   * @param {boolean} [setAsActive=true]
   * @returns {Promise<object>}
   */
  async saveTask(task, setAsActive = true) {
    if (!task || !task.id) {
      throw new Error('Cannot save agent task without an id.');
    }

    const sanitizedTask = sanitizeValue(task);
    const existing = this.loadTasks();
    const filtered = existing.filter(t => t && t.id !== sanitizedTask.id);
    const updated = [sanitizedTask, ...filtered].slice(0, this.maxTasks);

    const activeId = setAsActive ? sanitizedTask.id : this.getActiveTaskId();
    await this._persistAll(updated, activeId);
    return sanitizedTask;
  }

  /**
   * Retrieve a persisted task by ID.
   * @param {string} taskId
   * @returns {object|null}
   */
  getTask(taskId) {
    if (!taskId) return null;
    const tasks = this.loadTasks();
    return tasks.find(t => t && t.id === taskId) || null;
  }

  /**
   * Get the persisted active task ID.
   * @returns {string|null}
   */
  getActiveTaskId() {
    if (this._globalState && typeof this._globalState.get === 'function') {
      const id = this._globalState.get(ACTIVE_TASK_STORAGE_KEY, null);
      if (id) return id;
    }
    const disk = this._readDiskData();
    return (disk && disk.activeTaskId) || null;
  }

  async setActiveTaskId(taskId) {
    const tasks = this.loadTasks();
    await this._persistAll(tasks, taskId || null);
  }

  async deleteTask(taskId) {
    if (!taskId) return;
    const tasks = this.loadTasks().filter(t => t && t.id !== taskId);
    const activeId = this.getActiveTaskId() === taskId ? null : this.getActiveTaskId();
    await this._persistAll(tasks, activeId);
  }

  async clearAllTasks() {
    await this._persistAll([], null);
  }
}

class CheckpointManager {
  /**
   * Build a secret-free versioned checkpoint snapshot from task state.
   * @param {object} task
   * @param {object} [extras]
   * @returns {object}
   */
  static buildSnapshot(task, extras = {}) {
    const graph = extras.executionGraph || task.executionGraph || (task.plan && task.plan.executionGraph) || null;
    const nodes = graph && Array.isArray(graph.nodes) ? graph.nodes : [];
    const completedSubtaskIds = nodes.filter(n => n.status === 'COMPLETED').map(n => n.id);
    const pendingSubtaskIds = nodes.filter(n => n.status !== 'COMPLETED' && n.status !== 'CANCELLED').map(n => n.id);
    const failedSubtaskIds = nodes.filter(n => n.status === 'FAILED' || n.status === 'BLOCKED').map(n => n.id);

    return sanitizeValue({
      version: CHECKPOINT_VERSION,
      savedAt: new Date().toISOString(),
      taskId: task.id,
      goal: task.goal,
      originalRequest: task.originalGoal || task.goal,
      taskUnderstanding: task.taskUnderstanding || null,
      currentPlan: task.plan || null,
      status: task.status,
      activeRole: task.activeRole || null,
      cancellationState: task.cancellationState || { cancelled: task.status === 'CANCELLED', reason: null },
      workspaceRoot: task.workspaceRoot || extras.workspaceRoot || null,
      executionGraph: graph,
      completedSubtaskIds,
      failedSubtaskIds,
      pendingSubtaskIds,
      relevantInvestigationFindings: task.investigationContext || task.investigationSummary || null,
      pendingApproval: task.pendingApproval || null,
      approvalStatus: task.approvalStatus || 'NONE',
      testResults: task.executionSummary && task.executionSummary.testResult
        ? task.executionSummary.testResult
        : null,
      verificationStatus: task.verificationSatisfied === true
        ? 'VERIFIED'
        : task.verificationSatisfied === false
          ? 'NOT_VERIFIED'
          : 'UNKNOWN',
      executedCommands: Array.isArray(task.executedCommands) ? task.executedCommands.slice(-30) : [],
      proposedEdits: Array.isArray(task.proposedEdits)
        ? task.proposedEdits.map(e => ({ filePath: e.filePath, action: e.action || 'modify', status: e.status || 'pending' }))
        : [],
      appliedEdits: Array.isArray(task.appliedEdits) ? task.appliedEdits.slice(-30) : [],
      providerFailures: Array.isArray(task.providerFailures) ? task.providerFailures.slice(-20) : [],
      providerHistory: Array.isArray(task.providerHistory) ? task.providerHistory.slice(-20) : [],
      recoveryState: extras.recoveryState || task.recoveryState || null,
      lastErrorRecord: extras.lastErrorRecord || task.lastErrorRecord || null
    });
  }

  static attachCheckpoint(task, extras = {}) {
    if (!task) return null;
    task.checkpoint = CheckpointManager.buildSnapshot(task, extras);
    if (extras.executionGraph) {
      task.executionGraph = sanitizeValue(extras.executionGraph);
    }
    if (extras.recoveryState) {
      task.recoveryState = sanitizeValue(extras.recoveryState);
    }
    if (extras.lastErrorRecord) {
      task.lastErrorRecord = sanitizeValue(extras.lastErrorRecord);
    }
    return task.checkpoint;
  }

  static recordCommand(task, commandRecord) {
    if (!task || !commandRecord) return;
    if (!Array.isArray(task.executedCommands)) task.executedCommands = [];
    task.executedCommands.push(sanitizeValue({
      command: commandRecord.command,
      exitCode: commandRecord.exitCode,
      timedOut: Boolean(commandRecord.timedOut),
      runningInBackground: Boolean(commandRecord.runningInBackground),
      output: typeof commandRecord.output === 'string' ? commandRecord.output.slice(0, 1000) : '',
      idempotencyKey: commandRecord.idempotencyKey || `${commandRecord.command}`,
      timestamp: new Date().toISOString()
    }));
    if (task.executedCommands.length > 30) {
      task.executedCommands = task.executedCommands.slice(-30);
    }
  }

  static wasCommandSucceeded(task, command, idempotencyKey = null) {
    if (!task || !Array.isArray(task.executedCommands)) return false;
    const key = idempotencyKey || String(command || '').trim();
    return task.executedCommands.some(c =>
      c && (c.idempotencyKey === key || c.command === command) && c.exitCode === 0 && !c.timedOut
    );
  }

  static recordProviderFailure(task, failureRecord) {
    if (!task || !failureRecord) return;
    if (!Array.isArray(task.providerFailures)) task.providerFailures = [];
    task.providerFailures.push(sanitizeValue({
      providerId: failureRecord.providerId || null,
      model: failureRecord.model || null,
      category: failureRecord.category || 'UNKNOWN_ERROR',
      retryAfterSeconds: failureRecord.retryAfterSeconds || null,
      message: failureRecord.message || '',
      timestamp: new Date().toISOString()
    }));
    if (task.providerFailures.length > 20) {
      task.providerFailures = task.providerFailures.slice(-20);
    }
  }

  static canResume(task) {
    if (!task || typeof task !== 'object') return false;
    return Boolean(task.checkpoint || task.executionGraph || task.plan);
  }
}

module.exports = {
  TaskPersistence,
  CheckpointManager,
  CHECKPOINT_VERSION,
  TASKS_STORAGE_KEY,
  ACTIVE_TASK_STORAGE_KEY,
  sanitizeValue,
  redactSecretsFromString
};
