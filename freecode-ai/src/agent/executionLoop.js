'use strict';

/**
 * Autonomous Stage 04 Execution Loop Engine for Laven.
 * Runs command sequences, inspects real stdout/stderr/exit codes,
 * diagnoses failures, invokes Stage 03 (approval-gated) for source fixes,
 * and retries only the failed command until verified or safely stopped.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { analyzeCommandFailure } = require('./tools/errorAnalyzer');
const { fileTools } = require('./tools/fileTools');
const { isValidExecutableCommand } = require('./tools/commandPolicy');
const { testRunner } = require('./tools/testRunner');

const LOOP_STATES = Object.freeze({
  PLANNING: 'PLANNING',
  WAITING_FOR_PERMISSION: 'WAITING_FOR_PERMISSION',
  EXECUTING: 'EXECUTING',
  READING_OUTPUT: 'READING_OUTPUT',
  ANALYZING_ERROR: 'ANALYZING_ERROR',
  INVESTIGATING: 'INVESTIGATING',
  GENERATING_FIX: 'GENERATING_FIX',
  WAITING_FOR_APPROVAL: 'WAITING_FOR_APPROVAL',
  APPLYING_FIX: 'APPLYING_FIX',
  RETRYING: 'RETRYING',
  VERIFYING: 'VERIFYING',
  COMPLETED: 'COMPLETED',
  FAILED: 'FAILED',
  CANCELLED: 'CANCELLED',
  BLOCKED: 'BLOCKED'
});

function hashFiles(workspaceRoot, filePaths = []) {
  const map = {};
  if (!workspaceRoot) return map;
  for (const rel of filePaths) {
    try {
      const abs = path.resolve(workspaceRoot, rel);
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
        map[rel] = crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex');
      }
    } catch (_) {}
  }
  return map;
}

function detectPackageManager(workspaceRoot) {
  if (!workspaceRoot) return null;
  if (fs.existsSync(path.join(workspaceRoot, 'pnpm-lock.yaml'))) return 'pnpm';
  if (fs.existsSync(path.join(workspaceRoot, 'yarn.lock'))) return 'yarn';
  if (fs.existsSync(path.join(workspaceRoot, 'package.json'))) return 'npm';
  if (fs.existsSync(path.join(workspaceRoot, 'requirements.txt')) || fs.existsSync(path.join(workspaceRoot, 'pyproject.toml'))) {
    return 'pip';
  }
  return null;
}

function planExecutionCommands(goal, investigation = {}, workspaceRoot = null, options = {}) {
  if (Array.isArray(options.explicitCommands) && options.explicitCommands.length > 0) {
    return [...options.explicitCommands];
  }
  if (options.explicitCommand) {
    return [options.explicitCommand];
  }

  const rawGoal = String(goal || '').replace(/@((?:[\w.-]+[\\/])*[\w.-]+)/g, '$1');
  const lower = rawGoal.toLowerCase();
  const commands = [];
  const pushUnique = (cmd) => {
    const c = String(cmd || '').trim();
    if (c && !commands.includes(c)) commands.push(c);
  };

  // 1. Explicit backticked or direct shell command: e.g., `python test.py`, `node -v`, `npm install`, `git status`
  const explicitShellMatch = rawGoal.match(/\b((?:npm|pnpm|yarn|npx)\s+(?:install|ci|i|test|start|run\s+[\w:-]+|-[vV]|--version)|(?:python3?|py)\s+(?:"[^"]+\.py"|'[^']+\.py'|[\w./-]+\.py|--version|-[vV])|node\s+(?:"[^"]+\.(?:js|cjs|mjs)"|'[^']+\.(?:js|cjs|mjs)'|[\w./-]+\.(?:js|cjs|mjs)|--version|-[vV])|pytest(?:\s+(?:"[^"]+"|'[^']+'|[\w./-]+))?|pip3?\s+(?:install(?:\s+-r\s+(?:"[^"]+"|'[^']+'|[\w./-]+)|\s+[A-Za-z0-9_.-]+)?|list)|git\s+(?:status|diff|log|branch|add\s+\S+|commit(?:\s+-[^\n]+)?|init|checkout\s+\S+|--version)|echo\s+[^\r\n;&|><]+)\b/i);
  if (explicitShellMatch) {
    pushUnique(explicitShellMatch[1]);
  }
  const simpleCmdMatch = rawGoal.match(/^\s*(?:please\s+)?(?:run|execute)\s+(?:the\s+)?(?:terminal\s+command\s+)?(dir|ls|pwd)\s*$/i);
  if (simpleCmdMatch) {
    pushUnique(simpleCmdMatch[1].toLowerCase());
  }
  const pkgInstallMatch = rawGoal.match(/^\s*(?:please\s+)?install\s+([a-z0-9@._/-]{2,50})\s*$/i);
  if (pkgInstallMatch && !/^(?:dependencies|packages?|requirements|it|them|all)$/i.test(pkgInstallMatch[1])) {
    const pkgMgrForInstall = workspaceRoot ? detectPackageManager(workspaceRoot) : null;
    if (pkgMgrForInstall === 'pip') pushUnique(`pip install ${pkgInstallMatch[1]}`);
    else pushUnique(`${pkgMgrForInstall || 'npm'} install ${pkgInstallMatch[1]}`);
  }

  // File referenced with "run <file.py|file.js>" (quoted or unquoted)
  const pyRunMatch = rawGoal.match(/\b(?:run|execute|test)\s+(?:the\s+)?("[^"]+\.py"|'[^']+\.py'|[\w./-]+\.py)(?=[\s.,!?]|$)/i);
  if (pyRunMatch) {
    pushUnique(`python ${pyRunMatch[1]}`);
  }
  const jsRunMatch = rawGoal.match(/\b(?:run|execute|test)\s+(?:the\s+)?("[^"]+\.(?:js|cjs|mjs)"|'[^']+\.(?:js|cjs|mjs)'|[\w./-]+\.(?:js|cjs|mjs))(?=[\s.,!?]|$)/i);
  if (jsRunMatch) {
    pushUnique(`node ${jsRunMatch[1]}`);
  }
  if (commands.length === 0 && /\brun\s+it\b/i.test(rawGoal)) {
    const mentionedPy = rawGoal.match(/("[^"]+\.py"|'[^']+\.py'|\b[\w./-]+\.py\b)/i);
    const mentionedJs = rawGoal.match(/("[^"]+\.(?:js|cjs|mjs)"|'[^']+\.(?:js|cjs|mjs)'|\b[\w./-]+\.(?:js|cjs|mjs)\b)/i);
    if (mentionedPy) pushUnique(`python ${mentionedPy[1]}`);
    else if (mentionedJs) pushUnique(`node ${mentionedJs[1]}`);
  }

  if (!workspaceRoot) return commands;

  let projectDir = workspaceRoot;
  let cdPrefix = '';
  let pkgPath = path.join(workspaceRoot, 'package.json');
  if (!fs.existsSync(pkgPath)) {
    const dirHintMatch = rawGoal.match(/\b(?:folder\s+named|directory\s+named|inside|in)\s+[`'"]?([A-Za-z0-9_.-]+)[`'"]?/i);
    const candidateDirs = [
      dirHintMatch ? dirHintMatch[1] : null,
      'frontend',
      'client',
      'web',
      'app'
    ].filter(Boolean);
    for (const sub of candidateDirs) {
      const subPkg = path.join(workspaceRoot, sub, 'package.json');
      if (fs.existsSync(subPkg)) {
        projectDir = path.join(workspaceRoot, sub);
        cdPrefix = `cd ${sub} && `;
        pkgPath = subPkg;
        // Rewrite bare npm/pnpm/yarn/npx commands extracted from the prompt to run inside the detected project subdir
        for (let i = 0; i < commands.length; i++) {
          if (/^(?:npm|pnpm|yarn|npx)\b/i.test(commands[i])) {
            commands[i] = `${cdPrefix}${commands[i]}`;
          }
        }
        break;
      }
    }
  }

  let pkg = null;
  if (fs.existsSync(pkgPath)) {
    try {
      pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    } catch (_) {}
  }

  const pkgMgr = detectPackageManager(projectDir);
  const lowerWithoutFiles = lower.replace(/\b[\w./-]+\.(?:py|js|cjs|mjs|ts|tsx|jsx|json|html|css|md)\b/gi, ' __file__ ');
  const wantsInstall = /\b(?:install\s+(?:the\s+)?dependencies|install\s+packages|npm\s+install|pip\s+install)\b/i.test(lower);
  const wantsBuild = /\b(?:build|compile|bundle|typecheck)\b/i.test(lowerWithoutFiles);
  const wantsTest = /\b(?:test|tests|unit\s+tests?|pytest|jest|vitest)\b/i.test(lowerWithoutFiles);
  const wantsStartOrRun = /\b(?:run\s+(?:my\s+|the\s+)?(?:project|app|server)|start\s+(?:the\s+)?(?:project|app|server|dev)|startup\s+errors?)\b/i.test(lowerWithoutFiles);

  const hasDeclaredDeps = Boolean(
    pkg &&
    ((pkg.dependencies && Object.keys(pkg.dependencies).length > 0) ||
     (pkg.devDependencies && Object.keys(pkg.devDependencies).length > 0))
  );
  const needsJsCommand = wantsInstall || wantsBuild || wantsTest || wantsStartOrRun ||
    commands.some(c => /^(?:cd\s+\S+\s+&&\s+)?(?:npm|pnpm|yarn|npx)\b/i.test(c));
  if ((wantsInstall || (hasDeclaredDeps && needsJsCommand)) && pkg) {
    if (pkgMgr === 'pnpm' || pkgMgr === 'yarn' || pkgMgr === 'npm') {
      if (!fs.existsSync(path.join(projectDir, 'node_modules'))) {
        const installCmd = `${cdPrefix}${pkgMgr} install`;
        if (!commands.includes(installCmd)) {
          commands.unshift(installCmd);
        }
      }
    }
  } else if (wantsInstall && pkgMgr === 'pip' && fs.existsSync(path.join(projectDir, 'requirements.txt'))) {
    const pipCmd = `${cdPrefix}pip install -r requirements.txt`;
    if (!commands.includes(pipCmd)) {
      commands.unshift(pipCmd);
    }
  }

  if (wantsBuild && pkg && pkg.scripts && pkg.scripts.build) {
    pushUnique(`${cdPrefix}${pkgMgr === 'pnpm' || pkgMgr === 'yarn' ? pkgMgr : 'npm'} run build`);
  }

  if (wantsTest) {
    const detected = testRunner.detectTestCommand(projectDir);
    if (detected && detected.command) {
      pushUnique(cdPrefix && !detected.command.startsWith('cd ') ? `${cdPrefix}${detected.command}` : detected.command);
    }
  }

  if (wantsStartOrRun && commands.length === 0) {
    if (pkg && pkg.scripts) {
      if (pkg.scripts.start) pushUnique(`${cdPrefix}npm start`);
      else if (pkg.scripts.dev) pushUnique(`${cdPrefix}npm run dev`);
      else if (pkg.scripts.test && !pkg.scripts.test.includes('no test specified')) pushUnique(`${cdPrefix}npm test`);
    } else if (pkg && pkg.main && fs.existsSync(path.join(projectDir, pkg.main))) {
      pushUnique(`${cdPrefix}node ${pkg.main}`);
    } else if (fs.existsSync(path.join(workspaceRoot, 'index.js'))) {
      pushUnique('node index.js');
    } else if (fs.existsSync(path.join(workspaceRoot, 'app.py'))) {
      pushUnique('python app.py');
    } else if (fs.existsSync(path.join(workspaceRoot, 'main.py'))) {
      pushUnique('python main.py');
    }
  }

  // Fallback to suggestedCommand from Planner/Developer ONLY if it is a valid executable command (never English prose)
  if (commands.length === 0 && options.suggestedCommand && isValidExecutableCommand(options.suggestedCommand, workspaceRoot)) {
    pushUnique(options.suggestedCommand);
  } else if (commands.length === 0 && wantsStartOrRun) {
    const fallbackDetected = testRunner.detectTestCommand(projectDir || workspaceRoot);
    if (fallbackDetected && fallbackDetected.command) {
      pushUnique(cdPrefix && !fallbackDetected.command.startsWith('cd ') ? `${cdPrefix}${fallbackDetected.command}` : fallbackDetected.command);
    }
  }

  return commands;
}

async function runExecutionLoop({
  task,
  workspaceRoot,
  commands = [],
  maxIterations = 5,
  taskTimeoutMs = 300000,
  maxIdenticalErrorRetries = 2,
  onStateChange = async () => {},
  executeApprovedCommand,
  investigateAndFix,
  isCancelled = () => false
}) {
  const queue = [...commands];
  const completedCommands = new Set(task.executionSummary?.completedCommands || []);
  const errorCounts = new Map();
  const commandAttempts = new Map();
  const loopStartedAt = Date.now();
  let installRecoveryTried = false;
  let iteration = 0;
  let lastExecResult = null;
  let lastAnalysis = null;

  const setLoopState = async (state, details = null) => {
    task.loopState = state;
    await onStateChange(state, details);
  };

  while (queue.length > 0) {
    if (isCancelled()) {
      await setLoopState(LOOP_STATES.CANCELLED);
      return { outcome: 'cancelled', lastExecResult, lastAnalysis };
    }
    if (Date.now() - loopStartedAt >= taskTimeoutMs) {
      await setLoopState(LOOP_STATES.FAILED, 'Task timeout exceeded.');
      return {
        outcome: 'failed',
        reason: `Autonomous execution loop reached the ${Math.round(taskTimeoutMs / 1000)}s task timeout.`,
        lastExecResult,
        lastAnalysis
      };
    }

    const cmd = queue[0];
    if (completedCommands.has(cmd)) {
      queue.shift();
      continue;
    }

    if (iteration >= maxIterations) {
      await setLoopState(LOOP_STATES.BLOCKED, 'Maximum iteration limit reached.');
      return {
        outcome: 'blocked',
        reason: `Stopped after reaching the maximum iteration limit (${maxIterations}) without resolving all errors.`,
        lastExecResult,
        lastAnalysis
      };
    }

    iteration += 1;
    task.executionSummary.loopIterations = iteration;
    const prevAttempts = (commandAttempts.get(cmd) || 0) + 1;
    commandAttempts.set(cmd, prevAttempts);

    await setLoopState(LOOP_STATES.EXECUTING, cmd);
    const execResult = await executeApprovedCommand(cmd);
    lastExecResult = execResult;

    if (!execResult || execResult.interrupted || execResult.cancelled || isCancelled()) {
      await setLoopState(LOOP_STATES.CANCELLED);
      return { outcome: 'cancelled', lastExecResult, lastAnalysis };
    }

    if (execResult.denied) {
      await setLoopState(LOOP_STATES.CANCELLED);
      return {
        outcome: 'cancelled',
        denied: true,
        reason: execResult.summaryText || `Permission to run "${cmd}" was denied.`,
        lastExecResult,
        lastAnalysis
      };
    }

    if (execResult.blocked) {
      await setLoopState(LOOP_STATES.BLOCKED, execResult.reason);
      return {
        outcome: 'blocked',
        reason: execResult.reason || `Command "${cmd}" was blocked by security policy.`,
        lastExecResult,
        lastAnalysis
      };
    }

    await setLoopState(LOOP_STATES.READING_OUTPUT, cmd);
    const succeeded = execResult.exitCode === 0 && !execResult.timedOut;
    if (succeeded) {
      completedCommands.add(cmd);
      task.executionSummary.completedCommands = [...completedCommands];
      queue.shift();
      continue;
    }

    // Command failed -> analyze output
    await setLoopState(LOOP_STATES.ANALYZING_ERROR, cmd);
    const analysis = analyzeCommandFailure(execResult, { workspaceRoot });
    lastAnalysis = analysis;

    const errCount = (errorCounts.get(analysis.fingerprint) || 0) + 1;
    errorCounts.set(analysis.fingerprint, errCount);

    if (!analysis.recoverable) {
      await setLoopState(LOOP_STATES.BLOCKED, analysis.summaryLine);
      return {
        outcome: 'blocked',
        reason: `Unrecoverable error (${analysis.category}): ${analysis.summaryLine}`,
        lastExecResult,
        lastAnalysis: analysis
      };
    }

    if (errCount >= maxIdenticalErrorRetries) {
      await setLoopState(LOOP_STATES.BLOCKED, 'Repeated identical failure without progress.');
      return {
        outcome: 'blocked',
        reason: `Stopped retrying "${cmd}" after repeated identical failure (${analysis.category}): ${analysis.summaryLine}`,
        lastExecResult,
        lastAnalysis: analysis
      };
    }

    // Missing dependency recovery if manifest exists and install hasn't been tried yet
    if (analysis.category === 'MISSING_DEPENDENCY' && !installRecoveryTried && workspaceRoot) {
      const failDir = (execResult && execResult.workingDirectory && fs.existsSync(execResult.workingDirectory))
        ? execResult.workingDirectory
        : workspaceRoot;
      const relFailDir = path.relative(workspaceRoot, failDir).replace(/\\/g, '/');
      const subdirPrefix = (relFailDir && relFailDir !== '.' && !relFailDir.startsWith('..'))
        ? `cd ${relFailDir} && `
        : '';
      const pkgMgr = detectPackageManager(failDir);
      if ((pkgMgr === 'npm' || pkgMgr === 'pnpm' || pkgMgr === 'yarn') && fs.existsSync(path.join(failDir, 'package.json'))) {
        installRecoveryTried = true;
        queue.unshift(`${subdirPrefix}${pkgMgr} install`);
        continue;
      }
      if (pkgMgr === 'pip' && fs.existsSync(path.join(failDir, 'requirements.txt'))) {
        installRecoveryTried = true;
        queue.unshift(`${subdirPrefix}pip install -r requirements.txt`);
        continue;
      }
    }

    // Read referenced error files & invoke Stage 03 Developer + approval + apply
    await setLoopState(LOOP_STATES.INVESTIGATING, analysis.referencedFiles.join(', '));
    const watchedFiles = analysis.referencedFiles.length > 0
      ? analysis.referencedFiles
      : (task.executionSummary.inspectedFiles || []).slice(0, 4);
    const hashesBefore = hashFiles(workspaceRoot, watchedFiles);

    // Ensure referenced files are read into workspace context
    const extraInspected = [];
    for (const rel of analysis.referencedFiles.slice(0, 4)) {
      try {
        extraInspected.push(fileTools.readWorkspaceFile(workspaceRoot, rel, { maxBytes: 8000 }));
      } catch (_) {}
    }

    await setLoopState(LOOP_STATES.GENERATING_FIX, cmd);
    const fixOutcome = await investigateAndFix({
      failedCommand: cmd,
      execResult,
      analysis,
      extraInspected
    });

    if (fixOutcome.interrupted) {
      await setLoopState(LOOP_STATES.CANCELLED);
      return { outcome: 'cancelled', lastExecResult, lastAnalysis: analysis };
    }
    if (fixOutcome.rejected) {
      await setLoopState(LOOP_STATES.CANCELLED);
      return { outcome: 'cancelled', rejected: true, lastExecResult, lastAnalysis: analysis };
    }
    if (!fixOutcome.applied) {
      await setLoopState(LOOP_STATES.BLOCKED, 'No code modification could be applied to fix the failure.');
      return {
        outcome: 'blocked',
        reason: `Command "${cmd}" failed (${analysis.category}: ${analysis.summaryLine}) and no patch was applied.`,
        lastExecResult,
        lastAnalysis: analysis
      };
    }

    const hashesAfter = hashFiles(workspaceRoot, watchedFiles);
    const anyChanged = Object.keys(hashesAfter).some(k => hashesAfter[k] !== hashesBefore[k]) ||
      (task.executionSummary.filesModified && task.executionSummary.filesModified.length > 0);
    if (!anyChanged && prevAttempts >= maxIdenticalErrorRetries) {
      await setLoopState(LOOP_STATES.BLOCKED, 'Files unchanged after fix attempt.');
      return {
        outcome: 'blocked',
        reason: `Workspace files remained unchanged while "${cmd}" kept failing with ${analysis.category}.`,
        lastExecResult,
        lastAnalysis: analysis
      };
    }

    await setLoopState(LOOP_STATES.RETRYING, cmd);
    // Keep `cmd` at queue[0] so only the failed command is retried
  }

  await setLoopState(LOOP_STATES.VERIFYING);
  return {
    outcome: 'completed',
    lastExecResult,
    lastAnalysis
  };
}

module.exports = {
  LOOP_STATES,
  planExecutionCommands,
  detectPackageManager,
  runExecutionLoop,
  hashFiles
};
