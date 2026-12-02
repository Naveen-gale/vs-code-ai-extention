'use strict';

/**
 * Permission Manager & Safety Policy for Laven Coding Agent.
 * Enforces explicit human-in-the-loop approval gates before:
 * - Modifying, creating, or deleting workspace files
 * - Executing terminal/shell/test commands
 * Destructive or sensitive commands are always flagged clearly and never cached/auto-approved.
 */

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
   */
  constructor(options = {}) {
    this.mode = options.mode || PermissionMode.ASK;
    this._taskGrants = new Map(); // taskId -> { files: Set, allowOnceCommands: Map<approvalId, cmd>, safeApprovedCommands: Set<string> }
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
  requiresCommandApproval(taskId, command, approvalId = null) {
    const info = this.classifyCommand(command);
    if (info.isDestructive || info.isSensitive) {
      return { required: true, reason: info.warnings[0] || 'Sensitive command requires explicit confirmation.', info };
    }
    const scope = this._getScope(taskId);
    if (approvalId && scope.allowOnceCommands.get(approvalId) === info.command) {
      return { required: false, reason: 'Approved once for this task', info };
    }
    if (scope.safeApprovedCommands.has(info.command)) {
      return { required: false, reason: 'Already approved safe command within this task', info };
    }
    return { required: true, reason: 'Terminal execution requires explicit confirmation.', info };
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
  assertCommandApproval(taskId, approvalId, command) {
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
  PermissionMode
};
