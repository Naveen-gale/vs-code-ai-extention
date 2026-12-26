'use strict';

/**
 * Permission Manager & Safety Policy for Laven Coding Agent.
 * Enforces explicit human-in-the-loop approval gates before:
 * - Modifying, creating, or deleting workspace files
 * - Executing terminal/shell/test commands
 * Destructive or sensitive commands are always flagged clearly and never cached/auto-approved.
 */

const {
  TerminalPermissionMode,
  evaluateCommandPolicy
} = require('./tools/commandPolicy');

const TERMINAL_PERMISSION_STORAGE_KEY = 'laven.terminalPermissionMode';

const PermissionMode = Object.freeze({
  ASK: 'ask',
  AUTO_READ: 'auto_read'
});

const DESTRUCTIVE_PATTERNS = [
  { rx: /\brm\s+-[a-zA-Z]*[rf][a-zA-Z]*\b/i, warning: 'Recursive or forced file deletion (rm -r / rm -f)' },
  { rx: /\b(?:del|erase|rmdir|rd)\s+(?:\/[sqf]\s*)+/i, warning: 'Forced Windows directory/file deletion' },
  { rx: /\bRemove-Item\b.*-(?:Recurse|Force)\b/i, warning: 'PowerShell recursive/forced deletion' },
  { rx: /\bgit\s+(?:reset\s+--hard|clean\s+-[a-z]*f|push\s+--force|push\s+-f)\b/i, warning: 'Destructive git operation (may discard commits or untracked files)' },
  { rx: /\b(?:format|mkfs|dd\s+if=|shutdown|reboot)\b/i, warning: 'System-level disk or power command' },
  { rx: /\bDROP\s+(?:DATABASE|TABLE|SCHEMA)\b/i, warning: 'Destructive database schema command' },
  { rx: /\bnpm\s+publish\b/i, warning: 'Package registry publish command' },
  { rx: /(?:curl|wget|iwr)\b.*\|\s*(?:bash|sh|powershell|pwsh|iex)/i, warning: 'Remote script piped directly into shell execution' }
];

const SENSITIVE_PATTERNS = [
  { rx: /\.(?:env|pem|key|crt|p12)\b/i, warning: 'References sensitive environment or key files' },
  { rx: /\b(?:printenv|Get-ChildItem\s+Env:|cat\s+.*\.ssh|cat\s+.*\.env)\b/i, warning: 'Inspects environment variables or local secrets' },
  { rx: /\bsudo\b/i, warning: 'Requests elevated privileges (sudo)' }
];

class PermissionManager {
  /**
   * @param {object} [options]
   * @param {string} [options.mode]
   * @param {string} [options.terminalMode]
   * @param {object} [options.storage]
   */
  constructor(options = {}) {
    this.mode = options.mode || PermissionMode.ASK;
    this._storage = options.storage || null;
    const storedMode = this._storage && typeof this._storage.get === 'function'
      ? this._storage.get(TERMINAL_PERMISSION_STORAGE_KEY, null)
      : null;
    const initialTerminalMode = options.terminalMode || storedMode || TerminalPermissionMode.MANUAL;
    this.terminalMode = Object.values(TerminalPermissionMode).includes(initialTerminalMode)
      ? initialTerminalMode
      : TerminalPermissionMode.MANUAL;
    this._taskGrants = new Map(); // taskId -> { files: Set, allowOnceCommands: Map<approvalId, cmd>, safeApprovedCommands: Set<string> }
  }

  getTerminalPermissionMode() {
    return this.terminalMode;
  }

  async setTerminalPermissionMode(mode) {
    if (!Object.values(TerminalPermissionMode).includes(mode)) {
      const err = new Error(`Invalid terminal permission mode: "${mode}".`);
      err.code = 'INVALID_PERMISSION_MODE';
      throw err;
    }
    this.terminalMode = mode;
    if (this._storage && typeof this._storage.update === 'function') {
      await this._storage.update(TERMINAL_PERMISSION_STORAGE_KEY, mode);
    }
    return this.terminalMode;
  }

  _getScope(taskId) {
    if (!taskId) {
      throw new Error('Permission check requires a valid taskId.');
    }
    if (!this._taskGrants.has(taskId)) {
      this._taskGrants.set(taskId, {
        files: new Set(),
        rejectedFiles: new Set(),
        allowOnceCommands: new Map(),
        deniedCommands: new Set(),
        safeApprovedCommands: new Set()
      });
    }
    return this._taskGrants.get(taskId);
  }

  /**
   * Analyze a shell command for destructive or sensitive behaviors.
   * @param {string} command
   * @returns {{ command: string, isDestructive: boolean, isSensitive: boolean, severity: 'low'|'medium'|'high', warnings: string[] }}
   */
  classifyCommand(command) {
    const cmd = String(command || '').trim();
    const warnings = [];
    let isDestructive = false;
    let isSensitive = false;

    for (const rule of DESTRUCTIVE_PATTERNS) {
      if (rule.rx.test(cmd)) {
        isDestructive = true;
        warnings.push(rule.warning);
      }
    }
    for (const rule of SENSITIVE_PATTERNS) {
      if (rule.rx.test(cmd)) {
        isSensitive = true;
        warnings.push(rule.warning);
      }
    }

    const severity = isDestructive ? 'high' : (isSensitive ? 'medium' : 'low');
    return {
      command: cmd,
      isDestructive,
      isSensitive,
      severity,
      warnings
    };
  }

  /**
   * Check whether a proposed file modification batch requires explicit user approval.
   * Always true before applying patches.
   */
  requiresFileApproval(taskId, patchId) {
    if (!taskId || !patchId) return true;
    const scope = this._getScope(taskId);
    return !scope.files.has(patchId);
  }

  /**
   * Grant approval for a specific prepared file patch batch.
   */
  grantFileApproval(taskId, patchId) {
    const scope = this._getScope(taskId);
    scope.rejectedFiles.delete(patchId);
    scope.files.add(patchId);
  }

  /**
   * Reject a prepared file patch batch so it can never be applied.
   */
  rejectFileApproval(taskId, patchId) {
    const scope = this._getScope(taskId);
    scope.files.delete(patchId);
    scope.rejectedFiles.add(patchId);
  }

  /**
   * Assert and consume approval before touching workspace files.
   */
  assertFileApproval(taskId, patchId) {
    const scope = this._getScope(taskId);
    if (!patchId || scope.rejectedFiles.has(patchId) || !scope.files.has(patchId)) {
      const err = new Error('File modification was not approved by user.');
      err.code = 'APPROVAL_REQUIRED';
      throw err;
    }
    scope.files.delete(patchId);
    return true;
  }

  /**
   * Check whether a terminal command requires prompting the user.
   */
  requiresCommandApproval(taskId, command, approvalId = null, options = {}) {
    const legacyInfo = this.classifyCommand(command);
    const effectiveMode = options.permissionMode || this.terminalMode;
    const policy = evaluateCommandPolicy(command, {
      workspaceRoot: options.workspaceRoot || null,
      workingDirectory: options.workingDirectory || null,
      permissionMode: effectiveMode
    });
    const info = {
      ...legacyInfo,
      ...policy,
      isDestructive: legacyInfo.isDestructive || policy.isDestructive,
      isSensitive: legacyInfo.isSensitive || policy.isSensitive,
      warnings: [...new Set([...(legacyInfo.warnings || []), ...(policy.warnings || [])])]
    };

    if (policy.blocked) {
      return {
        required: true,
        blocked: true,
        autoAllowed: false,
        reason: policy.blockReason || 'Command is blocked by security policy.',
        info
      };
    }

    if (info.isDestructive || info.isSensitive) {
      return {
        required: true,
        blocked: false,
        autoAllowed: false,
        reason: info.warnings[0] || 'Sensitive command requires explicit confirmation.',
        info
      };
    }

    const scope = this._getScope(taskId);
    if (approvalId && scope.allowOnceCommands.get(approvalId) === legacyInfo.command) {
      return { required: false, blocked: false, autoAllowed: false, reason: 'Approved once for this task', info };
    }
    if (scope.safeApprovedCommands.has(legacyInfo.command)) {
      return { required: false, blocked: false, autoAllowed: false, reason: 'Already approved safe command within this task', info };
    }

    if (policy.allowedAutomatically) {
      return {
        required: false,
        blocked: false,
        autoAllowed: true,
        reason: `Permitted automatically under ${effectiveMode} mode.`,
        info
      };
    }

    return {
      required: true,
      blocked: false,
      autoAllowed: false,
      reason: 'Terminal execution requires explicit confirmation.',
      info
    };
  }

  /**
   * Record user decision for a terminal approval prompt.
   * @param {string} taskId
   * @param {string} approvalId
   * @param {string} command
   * @param {'allow_once'|'allow_task'|'deny'} decision
   */
  recordCommandDecision(taskId, approvalId, command, decision) {
    const scope = this._getScope(taskId);
    const normalized = String(command || '').trim();
    const info = this.classifyCommand(normalized);

    if (decision === 'allow_once') {
      scope.allowOnceCommands.set(approvalId, normalized);
      return;
    }
    if (decision === 'allow_task' && !info.isDestructive && !info.isSensitive) {
      scope.allowOnceCommands.set(approvalId, normalized);
      scope.safeApprovedCommands.add(normalized);
      return;
    }
    scope.allowOnceCommands.delete(approvalId);
    scope.deniedCommands.add(approvalId);
  }

  /**
   * Assert and consume terminal approval right before spawning command.
   */
  assertCommandApproval(taskId, approvalId, command, options = {}) {
    const scope = this._getScope(taskId);
    const normalized = String(command || '').trim();
    const info = this.classifyCommand(normalized);

    if (approvalId && scope.deniedCommands.has(approvalId)) {
      const err = new Error('Terminal command execution was denied by user.');
      err.code = 'APPROVAL_REQUIRED';
      throw err;
    }

    if (approvalId && scope.allowOnceCommands.get(approvalId) === normalized) {
      scope.allowOnceCommands.delete(approvalId);
      return true;
    }

    if (!info.isDestructive && !info.isSensitive && scope.safeApprovedCommands.has(normalized)) {
      return true;
    }

    if (options.autoAllowed === true && !info.isDestructive && !info.isSensitive) {
      const policy = evaluateCommandPolicy(normalized, {
        workspaceRoot: options.workspaceRoot || null,
        workingDirectory: options.workingDirectory || null,
        permissionMode: options.permissionMode || this.terminalMode
      });
      if (!policy.blocked && policy.allowedAutomatically) {
        return true;
      }
    }

    const err = new Error(`Terminal command "${normalized}" was not approved by user.`);
    err.code = 'APPROVAL_REQUIRED';
    throw err;
  }

  clearTask(taskId) {
    if (taskId) {
      this._taskGrants.delete(taskId);
    }
  }
}

module.exports = {
  PermissionManager,
  PermissionMode,
  TerminalPermissionMode,
  TERMINAL_PERMISSION_STORAGE_KEY
};
