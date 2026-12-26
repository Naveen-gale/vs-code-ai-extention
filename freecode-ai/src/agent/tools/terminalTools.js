'use strict';

/**
 * Approval-Gated Terminal Execution & Process Management Engine for Laven Stage 04.
 * - NEVER spawns a command unless `approvalGranted === true`.
 * - Enforces CommandPolicy (workspace containment, injection blocking, secret redaction).
 * - Tracks task-owned child processes, long-running dev servers, timeouts, and cancellation.
 * - Integrates safely with VS Code Terminal APIs without touching unrelated user terminals.
 */

const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const vscode = require('vscode');
const {
  evaluateCommandPolicy,
  redactTerminalOutput,
  isLongRunningServerCommand
} = require('./commandPolicy');

const MAX_OUTPUT_CHARS = 24000;
const SERVER_READY_RX = /(?:listening\s+on|started\s+server|running\s+(?:at|on)\s+https?:|local:\s*https?:|ready\s+in\s+\d+|compiled\s+successfully|serving\s+http)/i;

const activeProcesses = new Map(); // processId -> record
const taskTerminalSessions = new Map(); // taskId -> vscode.Terminal (if created)
const executableCache = new Map(); // requestedExe -> resolvedExe

function buildEnhancedEnv() {
  const env = { ...process.env };
  if (process.platform !== 'win32') return env;

  const currentPath = env.Path || env.PATH || '';
  const parts = currentPath.split(';').map(p => p.trim()).filter(Boolean);
  const lowerSet = new Set(parts.map(p => p.toLowerCase()));
  const candidates = [
    path.dirname(process.execPath),
    'C:\\Program Files\\nodejs',
    env.APPDATA ? path.join(env.APPDATA, 'npm') : null,
    env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, 'Programs', 'nodejs') : null
  ].filter(Boolean);

  for (const dir of candidates) {
    if (!lowerSet.has(dir.toLowerCase()) && fs.existsSync(dir)) {
      parts.push(dir);
      lowerSet.add(dir.toLowerCase());
    }
  }
  const joined = parts.join(';');
  env.PATH = joined;
  env.Path = joined;
  return env;
}

function isExecutableAvailable(bin) {
  try {
    const res = spawnSync(bin, ['--version'], {
      windowsHide: true,
      timeout: 1500,
      stdio: 'ignore',
      env: buildEnhancedEnv()
    });
    return !res.error && res.status === 0;
  } catch (_) {
    return false;
  }
}

function resolveTimeoutConfig(policy, options = {}) {
  if (Number.isFinite(options.timeoutMs)) {
    return {
      maxTimeoutMs: options.timeoutMs,
      idleTimeoutMs: options.idleTimeoutMs || options.timeoutMs
    };
  }
  const category = policy && policy.category ? policy.category : 'unknown';
  const exe = policy && policy.parsed ? policy.parsed.baseExecutable : '';
  const arg0 = (policy && policy.parsed && policy.parsed.args && policy.parsed.args[0]) ? policy.parsed.args[0].toLowerCase() : '';
  const arg1 = (policy && policy.parsed && policy.parsed.args && policy.parsed.args[1]) ? policy.parsed.args[1].toLowerCase() : '';

  if (category === 'package_install' || (exe === 'npx' && /^create-/.test(arg0))) {
    return { maxTimeoutMs: 300000, idleTimeoutMs: 120000 };
  }
  if (
    category === 'safe_test' ||
    /^(?:build|bundle|compile|typecheck)$/.test(arg1) ||
    /^(?:vite|webpack|tsc|esbuild|rollup|next)$/.test(exe)
  ) {
    return { maxTimeoutMs: 180000, idleTimeoutMs: 90000 };
  }
  return { maxTimeoutMs: 60000, idleTimeoutMs: 60000 };
}

function resolveExecutableAlias(exe, searchDirs = []) {
  const base = String(exe || '').trim();
  const lower = base.toLowerCase().replace(/\.(?:exe|cmd|bat)$/, '');
  const winCmdShims = new Set(['npm', 'npx', 'pnpm', 'yarn', 'pytest', 'vite', 'jest', 'vitest', 'mocha', 'eslint', 'tsc', 'prettier', 'nodemon']);
  if (process.platform === 'win32' && (winCmdShims.has(lower) || lower === 'node')) {
    const ext = lower === 'node' ? '.exe' : '.cmd';
    for (const dir of searchDirs) {
      if (!dir) continue;
      const localShim = path.join(dir, 'node_modules', '.bin', `${lower}${ext}`);
      if (fs.existsSync(localShim)) return localShim;
    }
    if (executableCache.has(lower)) {
      return executableCache.get(lower);
    }
    const env = buildEnhancedEnv();
    const pathDirs = (env.PATH || '').split(';').filter(Boolean);
    for (const dir of pathDirs) {
      const candidate = path.join(dir, `${lower}${ext}`);
      if (fs.existsSync(candidate)) {
        executableCache.set(lower, candidate);
        return candidate;
      }
    }
    return base;
  }
  if (!['python', 'python3', 'py'].includes(lower)) {
    return base;
  }
  if (executableCache.has(lower)) {
    return executableCache.get(lower);
  }
  const pyCacheKey = '__python__';
  if (executableCache.has(pyCacheKey)) {
    const cachedPy = executableCache.get(pyCacheKey);
    return cachedPy || base;
  }
  const candidates = process.platform === 'win32'
    ? (lower === 'python3' ? ['python', 'py', 'python3'] : [lower, 'python', 'py', 'python3'])
    : (lower === 'python' ? ['python', 'python3'] : [lower, 'python3', 'python']);

  for (const cand of candidates) {
    if (isExecutableAvailable(cand)) {
      executableCache.set(lower, cand);
      executableCache.set(pyCacheKey, cand);
      return cand;
    }
  }
  executableCache.set(pyCacheKey, null);
  return base;
}

function killChildTree(child) {
  if (!child) return;
  if (child.pid && process.platform === 'win32') {
    try {
      const res = spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        timeout: 3000
      });
      if (res && res.status === 0) {
        try { if (typeof child.kill === 'function') child.kill(); } catch (_) {}
        return;
      }
    } catch (_) {}
  }
  try {
    if (typeof child.kill === 'function') child.kill('SIGTERM');
  } catch (_) {}
}

function getOrCreateTerminalSession(taskId, options = {}) {
  if (!taskId) return null;
  if (taskTerminalSessions.has(taskId)) {
    return taskTerminalSessions.get(taskId);
  }
  if (
    options.useVscodeTerminal !== false &&
    vscode &&
    vscode.window &&
    typeof vscode.window.createTerminal === 'function' &&
    typeof vscode.EventEmitter === 'function'
  ) {
    const writeEmitter = new vscode.EventEmitter();
    const pty = {
      onDidWrite: writeEmitter.event,
      open: () => {},
      close: () => {}
    };
    const term = vscode.window.createTerminal({
      name: 'Laven Terminal',
      pty
    });
    const session = {
      term,
      write: (text) => {
        try {
          const normalized = String(text || '').replace(/\r?\n/g, '\r\n');
          writeEmitter.fire(normalized);
        } catch (_) {}
      }
    };
    taskTerminalSessions.set(taskId, session);
    return session;
  }
  return null;
}

function getTaskProcesses(taskId) {
  const list = [];
  for (const proc of activeProcesses.values()) {
    if (!taskId || proc.taskId === taskId) {
      list.push({
        processId: proc.processId,
        taskId: proc.taskId,
        command: proc.command,
        workingDirectory: proc.workingDirectory,
        startedAt: proc.startedAt,
        isServer: proc.isServer,
        running: !proc.exited,
        exitCode: proc.exitCode
      });
    }
  }
  return list;
}

function stopProcess(processId) {
  const proc = activeProcesses.get(processId);
  if (!proc) return false;
  if (!proc.exited) {
    proc.stoppedByUser = true;
    killChildTree(proc.child);
    proc.exited = true;
  }
  activeProcesses.delete(processId);
  return true;
}

function stopTaskProcesses(taskId) {
  if (!taskId) return 0;
  let stopped = 0;
  for (const [procId, proc] of activeProcesses.entries()) {
    if (proc.taskId === taskId) {
      if (!proc.exited) {
        proc.stoppedByUser = true;
        killChildTree(proc.child);
        proc.exited = true;
      }
      activeProcesses.delete(procId);
      stopped++;
    }
  }
  if (taskTerminalSessions.has(taskId)) {
    // Only release our reference; do not destroy if user might inspect terminal
    taskTerminalSessions.delete(taskId);
  }
  return stopped;
}

/**
 * Execute a command inside the authorized workspace ONLY when explicitly approved.
 * @param {string} command
 * @param {object} options
 * @returns {Promise<object>}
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

  const policy = evaluateCommandPolicy(trimmed, {
    workspaceRoot: options.workspaceRoot || null,
    workingDirectory: options.workingDirectory || null,
    permissionMode: options.permissionMode || 'manual'
  });

  if (policy.blocked) {
    const err = new Error(policy.blockReason || 'Command blocked by Stage 04 security policy.');
    err.code = 'SECURITY_POLICY_BLOCKED';
    err.blockCode = policy.blockCode;
    return Promise.reject(err);
  }

  const segments = Array.isArray(policy.parsed.segments) ? policy.parsed.segments : [policy.parsed];
  if (segments.length > 1 && !options.spawnFn) {
    return (async () => {
      let allStdout = '';
      let allStderr = '';
      let totalDurationMs = 0;
      let lastRes = null;
      for (const seg of segments) {
        if (options.signal && options.signal.aborted) {
          return {
            command: trimmed,
            executable: seg.executable,
            args: seg.args,
            workingDirectory: seg.effectiveCwd,
            exitCode: 130,
            stdout: allStdout,
            stderr: allStderr,
            output: redactTerminalOutput([allStdout.trim(), allStderr.trim()].filter(Boolean).join('\n')),
            timedOut: false,
            cancelled: true,
            commandNotFound: false,
            runningInBackground: false,
            durationMs: totalDurationMs
          };
        }
        lastRes = await executeCommand(seg.rawCommand, {
          ...options,
          workingDirectory: seg.effectiveCwd
        });
        totalDurationMs += lastRes.durationMs || 0;
        if (lastRes.stdout) allStdout += (allStdout ? '\n' : '') + lastRes.stdout;
        if (lastRes.stderr) allStderr += (allStderr ? '\n' : '') + lastRes.stderr;
        if (lastRes.cancelled || lastRes.timedOut || lastRes.exitCode !== 0 || lastRes.runningInBackground) {
          break;
        }
      }
      const combinedOut = redactTerminalOutput([allStdout.trim(), allStderr.trim()].filter(Boolean).join('\n'));
      return {
        ...(lastRes || {}),
        command: trimmed,
        stdout: redactTerminalOutput(allStdout),
        stderr: redactTerminalOutput(allStderr),
        output: combinedOut,
        durationMs: totalDurationMs
      };
    })();
  }

  const cwd = options.workspaceRoot ? policy.workingDirectory : (options.workingDirectory || process.cwd());
  const resolvedExecutable = resolveExecutableAlias(policy.parsed.executable, [cwd, options.workspaceRoot]);
  const parsedArgs = Array.isArray(policy.parsed.args) ? policy.parsed.args.slice() : [];
  if (!options.spawnFn && (!cwd || !fs.existsSync(cwd))) {
    const missingCwdMsg = `Working directory does not exist: ${cwd}`;
    return Promise.resolve({
      command: trimmed,
      executable: resolvedExecutable,
      args: parsedArgs,
      workingDirectory: cwd,
      exitCode: 1,
      stdout: '',
      stderr: missingCwdMsg,
      output: missingCwdMsg,
      timedOut: false,
      cancelled: false,
      commandNotFound: false,
      runningInBackground: false,
      processId: `proc_${Date.now()}`,
      durationMs: 0
    });
  }
  const taskId = options.taskId || null;
  const isServer = Boolean(options.isServer || policy.isLongRunning || isLongRunningServerCommand(policy.parsed.effectiveCommand));

  // Prevent duplicate server processes for the same task & command
  if (isServer && taskId) {
    for (const existing of activeProcesses.values()) {
      if (existing.taskId === taskId && existing.isServer && !existing.exited && existing.command === trimmed) {
        return Promise.resolve({
          command: trimmed,
          workingDirectory: cwd,
          exitCode: 0,
          stdout: existing.stdout,
          stderr: existing.stderr,
          output: redactTerminalOutput(existing.stdout || existing.stderr || 'Development server is already running.'),
          timedOut: false,
          cancelled: false,
          runningInBackground: true,
          alreadyRunning: true,
          processId: existing.processId,
          durationMs: 0
        });
      }
    }
  }

  const timeoutCfg = resolveTimeoutConfig(policy, options);
  const timeoutMs = timeoutCfg.maxTimeoutMs;
  const idleTimeoutMs = timeoutCfg.idleTimeoutMs;
  const serverStartupWaitMs = Number.isFinite(options.serverStartupWaitMs) ? options.serverStartupWaitMs : 2500;
  const runSpawn = options.spawnFn || spawn;
  const startedAt = Date.now();
  const processId = `proc_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

  return new Promise((resolve, reject) => {
    if (options.signal && options.signal.aborted) {
      resolve({
        command: trimmed,
        workingDirectory: cwd,
        exitCode: null,
        stdout: '',
        stderr: '',
        output: 'Command cancelled before execution.',
        timedOut: false,
        cancelled: true,
        runningInBackground: false,
        processId,
        durationMs: 0
      });
      return;
    }

    let child;
    try {
      if (options.spawnFn) {
        child = runSpawn(trimmed, {
          cwd,
          shell: true,
          env: buildEnhancedEnv()
        });
      } else {
        const exe = resolvedExecutable;
        const args = parsedArgs;
        const env = buildEnhancedEnv();
        const isWinBuiltinOrShim = process.platform === 'win32' && (
          /^(?:npm|npx|pnpm|yarn|pytest|dir|echo|type|copy|move|ren|del|mkdir|rmdir|ver|where|vite|jest|vitest|mocha|eslint|tsc|pip|pip3)$/i.test(policy.parsed.baseExecutable) ||
          /\.(?:cmd|bat)$/i.test(exe)
        );
        if (isWinBuiltinOrShim) {
          const quotedExe = exe.includes(' ') ? `"${exe}"` : exe;
          const cmdBody = exe !== policy.parsed.executable
            ? `${quotedExe} ${args.map(a => (a.includes(' ') ? `"${a}"` : a)).join(' ')}`.trim()
            : policy.parsed.effectiveCommand;
          child = runSpawn('cmd.exe', ['/d', '/s', '/c', `"${cmdBody}"`], {
            cwd,
            shell: false,
            windowsVerbatimArguments: true,
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe'],
            env
          });
        } else {
          // Argument-based process execution without shell interpolation
          child = runSpawn(exe, args, {
            cwd,
            shell: false,
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe'],
            env
          });
        }
      }
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        const msg = redactTerminalOutput(err.message || `Command not found: ${trimmed}`);
        resolve({
          command: trimmed,
          executable: resolvedExecutable,
          args: parsedArgs,
          workingDirectory: cwd,
          exitCode: 127,
          stdout: '',
          stderr: msg,
          output: msg,
          timedOut: false,
          cancelled: false,
          commandNotFound: true,
          runningInBackground: false,
          processId,
          durationMs: Date.now() - startedAt
        });
        return;
      }
      reject(err);
      return;
    }

    const procRecord = {
      processId,
      taskId,
      command: trimmed,
      workingDirectory: cwd,
      child,
      startedAt,
      isServer,
      stdout: '',
      stderr: '',
      exited: false,
      exitCode: null,
      stoppedByUser: false
    };
    activeProcesses.set(processId, procRecord);

    const vsSession = taskId ? getOrCreateTerminalSession(taskId, { workspaceRoot: options.workspaceRoot }) : null;
    if (vsSession && typeof vsSession.write === 'function') {
      vsSession.write(`\r\n$ ${trimmed}\r\n`);
    }

    let settled = false;
    let timedOut = false;
    let cancelled = false;
    let serverReadyTimer = null;

    const appendBounded = (buf, chunk) => {
      const next = buf + chunk.toString('utf8');
      return next.length > MAX_OUTPUT_CHARS ? next.slice(-MAX_OUTPUT_CHARS) : next;
    };

    const cleanupTimersAndListeners = () => {
      clearTimeout(timer);
      if (idleTimer) clearTimeout(idleTimer);
      if (serverReadyTimer) clearTimeout(serverReadyTimer);
      if (options.signal && onAbort) {
        options.signal.removeEventListener('abort', onAbort);
      }
    };

    const settleAsRunningServer = () => {
      if (settled || procRecord.exited) return;
      settled = true;
      cleanupTimersAndListeners();
      const combined = redactTerminalOutput([procRecord.stdout.trim(), procRecord.stderr.trim()].filter(Boolean).join('\n'));
      resolve({
        command: trimmed,
        executable: resolvedExecutable,
        args: parsedArgs,
        workingDirectory: cwd,
        exitCode: 0,
        stdout: redactTerminalOutput(procRecord.stdout),
        stderr: redactTerminalOutput(procRecord.stderr),
        output: combined || 'Development server started and is running.',
        timedOut: false,
        cancelled: false,
        runningInBackground: true,
        processId,
        durationMs: Date.now() - startedAt
      });
    };

    let idleTimer = null;
    const resetIdleTimer = () => {
      if (settled || !Number.isFinite(idleTimeoutMs) || idleTimeoutMs >= timeoutMs) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        killChildTree(child);
      }, idleTimeoutMs);
    };
    resetIdleTimer();

    if (child.stdout) {
      child.stdout.on('data', (chunk) => {
        resetIdleTimer();
        procRecord.stdout = appendBounded(procRecord.stdout, chunk);
        if (vsSession && typeof vsSession.write === 'function') {
          vsSession.write(redactTerminalOutput(chunk.toString('utf8')));
        }
        if (typeof options.onOutput === 'function') {
          try { options.onOutput('stdout', redactTerminalOutput(chunk.toString('utf8'))); } catch (_) {}
        }
        if (isServer && SERVER_READY_RX.test(procRecord.stdout)) {
          settleAsRunningServer();
        }
      });
    }
    if (child.stderr) {
      child.stderr.on('data', (chunk) => {
        resetIdleTimer();
        procRecord.stderr = appendBounded(procRecord.stderr, chunk);
        if (vsSession && typeof vsSession.write === 'function') {
          vsSession.write(redactTerminalOutput(chunk.toString('utf8')));
        }
        if (typeof options.onOutput === 'function') {
          try { options.onOutput('stderr', redactTerminalOutput(chunk.toString('utf8'))); } catch (_) {}
        }
        if (isServer && SERVER_READY_RX.test(procRecord.stderr)) {
          settleAsRunningServer();
        }
      });
    }

    if (isServer) {
      serverReadyTimer = setTimeout(() => {
        settleAsRunningServer();
      }, serverStartupWaitMs);
    }

    const timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      killChildTree(child);
    }, timeoutMs);

    const onAbort = () => {
      cancelled = true;
      procRecord.stoppedByUser = true;
      killChildTree(child);
    };

    if (options.signal) {
      options.signal.addEventListener('abort', onAbort, { once: true });
    }

    child.on('error', (err) => {
      procRecord.exited = true;
      activeProcesses.delete(processId);
      if (settled) return;
      settled = true;
      cleanupTimersAndListeners();
      if (err && err.code === 'ENOENT') {
        const msg = redactTerminalOutput(err.message || `Command not found: ${trimmed}`);
        resolve({
          command: trimmed,
          executable: resolvedExecutable,
          args: parsedArgs,
          workingDirectory: cwd,
          exitCode: 127,
          stdout: '',
          stderr: msg,
          output: msg,
          timedOut: false,
          cancelled: false,
          commandNotFound: true,
          runningInBackground: false,
          processId,
          durationMs: Date.now() - startedAt
        });
        return;
      }
      reject(err);
    });

    child.on('close', (code) => {
      procRecord.exited = true;
      procRecord.exitCode = code !== undefined && code !== null ? code : (cancelled ? 130 : 1);
      activeProcesses.delete(processId);
      if (settled) return;
      settled = true;
      cleanupTimersAndListeners();
      const stdoutRedacted = redactTerminalOutput(procRecord.stdout);
      let stderrRedacted = redactTerminalOutput(procRecord.stderr);
      if (timedOut) {
        const timeoutNote = `Command "${trimmed}" timed out after ${Math.round((Date.now() - startedAt) / 1000)}s.`;
        stderrRedacted = stderrRedacted ? `${timeoutNote}\n${stderrRedacted}` : timeoutNote;
      }
      const combined = [stdoutRedacted.trim(), stderrRedacted.trim()].filter(Boolean).join('\n');
      const commandNotFound = Boolean(
        procRecord.exitCode !== 0 &&
        /\b(?:is not recognized as an internal or external command|operable program or batch file|command not found)\b/i.test(stderrRedacted)
      );
      resolve({
        command: trimmed,
        executable: resolvedExecutable,
        args: parsedArgs,
        workingDirectory: cwd,
        exitCode: commandNotFound ? 127 : procRecord.exitCode,
        stdout: stdoutRedacted,
        stderr: stderrRedacted,
        output: combined,
        timedOut,
        cancelled,
        commandNotFound,
        runningInBackground: false,
        processId,
        durationMs: Date.now() - startedAt
      });
    });
  });
}

const terminalTools = {
  executeCommand,
  stopProcess,
  stopTaskProcesses,
  getTaskProcesses,
  getOrCreateTerminalSession
};

module.exports = {
  terminalTools,
  executeCommand,
  stopProcess,
  stopTaskProcesses,
  getTaskProcesses,
  getOrCreateTerminalSession,
  resolveTimeoutConfig
};
