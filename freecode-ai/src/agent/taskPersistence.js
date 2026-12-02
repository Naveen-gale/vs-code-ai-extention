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
    try {
      const filePath = this._getStorageFilePath();
      if (filePath && fs.existsSync(filePath)) {
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        if (parsed && Array.isArray(parsed.tasks)) {
          return parsed;
        }
      }
    } catch (_) {}
    return null;
  }

  _writeDiskData(payload) {
    try {
      const filePath = this._getStorageFilePath();
      if (filePath) {
        fs.writeFileSync(filePath, JSON.stringify(payload, null, 2), 'utf8');
      }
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

module.exports = {
  TaskPersistence,
  TASKS_STORAGE_KEY,
  ACTIVE_TASK_STORAGE_KEY,
  sanitizeValue,
  redactSecretsFromString
};
