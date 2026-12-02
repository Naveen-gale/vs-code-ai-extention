'use strict';

/**
 * Approval-Gated Terminal Execution Tool for Laven Coding Agent.
 * NEVER spawns a shell command unless `approvalGranted === true`.
 * Supports AbortSignal cancellation and bounded stdout/stderr capture.
 */

const { spawn } = require('child_process');

const MAX_OUTPUT_CHARS = 24000;

/**
 * Execute a shell command inside `workspaceRoot` ONLY when explicitly approved.
 * @param {string} command
 * @param {object} options
 * @param {string} options.workspaceRoot
 * @param {boolean} options.approvalGranted
 * @param {AbortSignal} [options.signal]
 * @param {number} [options.timeoutMs=45000]
 * @param {Function} [options.spawnFn]
 * @returns {Promise<{ command: string, exitCode: number|null, stdout: string, stderr: string, output: string, timedOut: boolean, cancelled: boolean, durationMs: number }>}
 */
function executeCommand(command, options = {}) {
  if (options.approvalGranted !== true) {
    const err = new Error('Cannot execute terminal command without explicit user approval.');
    err.code = 'APPROVAL_REQUIRED';
    return Promise.reject(err);
  }

  const trimmed = String(command || '').trim();
  if (!trimmed) {
    return Promise.reject(new Error('Terminal command cannot be empty.'));
  }

  const cwd = options.workspaceRoot || process.cwd();
  const timeoutMs = options.timeoutMs || 45000;
  const runSpawn = options.spawnFn || spawn;
  const startedAt = Date.now();

  return new Promise((resolve, reject) => {
    if (options.signal && options.signal.aborted) {
      resolve({
        command: trimmed,
        exitCode: null,
        stdout: '',
        stderr: '',
        output: 'Command cancelled before execution.',
        timedOut: false,
        cancelled: true,
        durationMs: 0
      });
      return;
    }

    let child;
    try {
      child = runSpawn(trimmed, {
        cwd,
        shell: true,
        env: { ...process.env }
      });
    } catch (err) {
      reject(err);
      return;
    }

    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let cancelled = false;

    const appendBounded = (buf, chunk) => {
      const next = buf + chunk.toString('utf8');
      return next.length > MAX_OUTPUT_CHARS ? next.slice(-MAX_OUTPUT_CHARS) : next;
    };

    if (child.stdout) {
      child.stdout.on('data', (chunk) => { stdout = appendBounded(stdout, chunk); });
    }
    if (child.stderr) {
      child.stderr.on('data', (chunk) => { stderr = appendBounded(stderr, chunk); });
    }

    const cleanup = () => {
      clearTimeout(timer);
      if (options.signal && onAbort) {
        options.signal.removeEventListener('abort', onAbort);
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill(); } catch (_) {}
    }, timeoutMs);

    const onAbort = () => {
      cancelled = true;
      try { child.kill(); } catch (_) {}
    };

    if (options.signal) {
      options.signal.addEventListener('abort', onAbort, { once: true });
    }

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      const combined = [stdout.trim(), stderr.trim()].filter(Boolean).join('\n');
      resolve({
        command: trimmed,
        exitCode: code !== undefined && code !== null ? code : (cancelled ? 130 : 1),
        stdout,
        stderr,
        output: combined,
        timedOut,
        cancelled,
        durationMs: Date.now() - startedAt
      });
    });
  });
}

const terminalTools = {
  executeCommand
};

module.exports = {
  terminalTools,
  executeCommand
};
