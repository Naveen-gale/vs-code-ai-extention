'use strict';

/**
 * Command Parsing, Security Classification & Permission Policy Engine for Stage 04.
 * Never trusts AI assertions that a command is safe.
 * Enforces workspace containment, injection prevention, secret redaction,
 * and 3-mode permission checks (manual, workspace_auto, full_access).
 */

const path = require('path');
const fs = require('fs');
const { redactSecretsFromString } = require('../taskPersistence');

const TerminalPermissionMode = Object.freeze({
  MANUAL: 'manual',
  WORKSPACE_AUTO: 'workspace_auto',
  FULL_ACCESS: 'full_access'
});

const HIGH_RISK_RULES = [
  { rx: /\brm\s+-[a-zA-Z]*[rf][a-zA-Z]*\b/i, code: 'RECURSIVE_DELETE', warning: 'Recursive or forced file deletion (rm -r / rm -f)' },
  { rx: /\b(?:del|erase|rmdir|rd)\b.*(?:\/[sqf])/i, code: 'RECURSIVE_DELETE', warning: 'Forced Windows directory/file deletion' },
  { rx: /\bRemove-Item\b.*-(?:Recurse|Force)\b/i, code: 'RECURSIVE_DELETE', warning: 'PowerShell recursive/forced deletion' },
  { rx: /\bgit\s+(?:reset\s+--hard|clean\s+-[a-z]*f|push\s+--force|push\s+-f|branch\s+-D)\b/i, code: 'DESTRUCTIVE_GIT', warning: 'Destructive Git operation (may discard commits or files)' },
  { rx: /\b(?:format|mkfs|dd\s+if=|shutdown|reboot|diskpart)\b/i, code: 'SYSTEM_DISK_OP', warning: 'System-level disk or power command' },
  { rx: /\b(?:DROP\s+(?:DATABASE|TABLE|SCHEMA)|TRUNCATE\s+TABLE)\b/i, code: 'DATABASE_DESTRUCTIVE', warning: 'Destructive database command' },
  { rx: /\bnpm\s+publish\b/i, code: 'REGISTRY_PUBLISH', warning: 'Package registry publish command' },
  { rx: /(?:curl|wget|iwr|Invoke-WebRequest)\b.*\|\s*(?:bash|sh|zsh|powershell|pwsh|iex|Invoke-Expression)/i, code: 'UNTRUSTED_REMOTE_SCRIPT', warning: 'Remote script piped directly into shell execution' },
  { rx: /\b(?:sudo|su\s+-|runas|doas)\b/i, code: 'PRIVILEGE_ESCALATION', warning: 'Requests elevated privileges' },
  { rx: /\b(?:printenv|Get-ChildItem\s+Env:|export\s+-p)\b/i, code: 'CREDENTIAL_EXPORT', warning: 'Exports or lists environment credentials' },
  { rx: /(?:^|\s)(?:cat|type|head|tail|more|less|Get-Content)\s+[^\s]*(?:\.env|\.ssh|id_rsa|\.pem|\.key|\.p12)\b/i, code: 'SECRET_FILE_READ', warning: 'Reads sensitive credential or key file' }
];

const SENSITIVE_FILE_REF_RX = /(?:^|[\\/\s"'])(?:\.env(?:$|[.\s"'])|id_rsa|id_ed25519|.*\.(?:pem|key|crt|p12|pfx))(?:\s|$|["'])/i;
const SHELL_META_RX = /[;\n\r`|&><]|\$\(/;
const LONG_RUNNING_SERVER_RX = /\b(?:npm\s+run\s+(?:dev|start:dev|serve)|npm\s+start|yarn\s+(?:dev|start)|pnpm\s+(?:dev|start)|vite(?:\s|$)|next\s+dev|nodemon|uvicorn|flask\s+run|python3?\s+-m\s+http\.server)\b/i;

function tokenizeCommand(command) {
  const tokens = [];
  let current = '';
  let quote = null;
  let escaped = false;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      // Preserve Windows path separators when followed by non-space/non-quote unless escaping quote
      const next = command[i + 1];
      if (next === '"' || next === "'") {
        escaped = true;
        continue;
      }
      current += ch;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) {
    tokens.push(current);
  }
  return tokens;
}

function resolveRealOrAncestor(targetPath) {
  let current = path.resolve(targetPath);
  const tail = [];
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) return path.resolve(targetPath);
    tail.unshift(path.basename(current));
    current = parent;
  }
  const realBase = fs.realpathSync(current);
  return tail.length > 0 ? path.join(realBase, ...tail) : realBase;
}

function isWithinDirectory(rootDir, targetDir) {
  if (!rootDir || !targetDir) return false;
  const resolvedRoot = resolveRealOrAncestor(rootDir);
  const resolvedTarget = resolveRealOrAncestor(targetDir);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

function resolveWorkingDirectory(workspaceRoot, requestedCwd) {
  if (!workspaceRoot) {
    return { valid: false, cwd: process.cwd(), reason: 'No workspace root available.' };
  }
  const base = path.resolve(workspaceRoot);
  if (!requestedCwd) {
    return { valid: true, cwd: base, reason: null };
  }
  const candidate = path.isAbsolute(requestedCwd)
    ? path.resolve(requestedCwd)
    : path.resolve(base, requestedCwd);
  if (!isWithinDirectory(base, candidate)) {
    return {
      valid: false,
      cwd: candidate,
      reason: `Working directory "${requestedCwd}" is outside the authorized workspace.`
    };
  }
  return { valid: true, cwd: candidate, reason: null };
}

function hasUnquotedShellMeta(command) {
  let quote = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      if (ch === '\\' && quote !== "'" && i + 1 < command.length) {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/[;\n\r`|&><]/.test(ch)) return true;
    if (ch === '$' && command[i + 1] === '(') return true;
  }
  return false;
}

function hasUnclosedQuote(command) {
  let quote = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      if (ch === '\\' && quote !== "'" && i + 1 < command.length && (command[i + 1] === '"' || command[i + 1] === "'")) {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
  }
  return quote !== null;
}

const KNOWN_EXECUTABLES = new Set([
  'node', 'npm', 'npx', 'pnpm', 'yarn', 'python', 'python3', 'py', 'pip', 'pip3',
  'pytest', 'git', 'ls', 'dir', 'cat', 'type', 'pwd', 'echo', 'where', 'where.exe',
  'which', 'get-command', 'set-location', 'cd', 'mkdir', 'cp', 'mv', 'copy', 'move',
  'ren', 'rm', 'rmdir', 'del', 'touch', 'eslint', 'tsc', 'jest', 'vitest', 'mocha',
  'vite', 'webpack', 'curl', 'wget', 'iwr', 'ssh', 'scp', 'docker', 'cmd', 'powershell',
  'pwsh', 'uvicorn', 'gunicorn', 'flask', 'django-admin', 'make'
]);

const PROSE_START_VERBS_RX = /^(?:run|verify|check|inspect|update|create|fix|ensure|confirm|execute|analyze|debug|explain|please|first|next|then|validate)\b/i;
const PROSE_STOPWORDS_RX = /\b(?:the|a|an|this|that|these|those|my|our|your|their|to|for|with|and|or|verify|behavior|behaviour|updated|following|ensure|script|failover)\b/gi;

function isLikelyNaturalLanguageCommand(rawCommand, parsed = null) {
  const trimmed = String(rawCommand || '').trim();
  if (!trimmed) return true;
  const info = parsed || parseCommand(trimmed, null);
  const tokens = info.tokens || [];
  const exe = (info.baseExecutable || '').toLowerCase();
  if (!exe) return true;

  // Reject clear or ambiguous natural-language sentences (e.g., "Run the updated test script..." or "Verify the script")
  if (!KNOWN_EXECUTABLES.has(exe) && !/[./\\]/.test(info.executable || '')) {
    const proseMatches = trimmed.match(PROSE_STOPWORDS_RX) || [];
    if (PROSE_START_VERBS_RX.test(exe) && (tokens.length >= 2 || proseMatches.length >= 1 || /\.$/.test(trimmed))) {
      return true;
    }
    if (tokens.length >= 5 && proseMatches.length >= 3) {
      return true;
    }
  }
  return false;
}

function isValidExecutableCommand(rawCommand, workspaceRoot = null) {
  const trimmed = String(rawCommand || '').trim();
  if (!trimmed) return false;
  const parsed = parseCommand(trimmed, workspaceRoot);
  return !isLikelyNaturalLanguageCommand(trimmed, parsed);
}

function parseCommand(rawCommand, workspaceRoot = null) {
  const trimmed = String(rawCommand || '').trim();
  let effectiveCommand = trimmed;
  let effectiveCwd = workspaceRoot ? path.resolve(workspaceRoot) : process.cwd();
  let hasUnsafeShellSyntax = false;

  // Support benign `cd <subdir> && <single-cmd>` produced by workspace test detection
  const cdPrefixMatch = trimmed.match(/^cd\s+(?:"([^"]+)"|'([^']+)'|([^\s&;]+))\s*&&\s*(.+)$/i);
  if (cdPrefixMatch) {
    const subDir = cdPrefixMatch[1] || cdPrefixMatch[2] || cdPrefixMatch[3];
    const innerCmd = cdPrefixMatch[4].trim();
    const cwdCheck = resolveWorkingDirectory(workspaceRoot, subDir);
    if (!cwdCheck.valid) {
      hasUnsafeShellSyntax = true;
    } else {
      effectiveCwd = cwdCheck.cwd;
      effectiveCommand = innerCmd;
    }
  }

  if (hasUnquotedShellMeta(effectiveCommand)) {
    hasUnsafeShellSyntax = true;
  }

  const hasOpenQuoteFlag = hasUnclosedQuote(effectiveCommand);
  const tokens = tokenizeCommand(effectiveCommand);
  const executable = (tokens[0] || '').toLowerCase();
  const args = tokens.slice(1);

  // Check path traversal in arguments
  let pathEscapeReason = null;
  if (workspaceRoot) {
    for (const arg of args) {
      if (!arg) continue;
      let pathCandidate = arg;
      if (arg.startsWith('-')) {
        const eqIdx = arg.indexOf('=');
        if (eqIdx === -1) continue;
        pathCandidate = arg.slice(eqIdx + 1);
        if (!pathCandidate) continue;
      }
      if (pathCandidate.includes('..')) {
        const resolvedArg = path.resolve(effectiveCwd, pathCandidate);
        if (!isWithinDirectory(workspaceRoot, resolvedArg)) {
          pathEscapeReason = `Argument "${arg}" traverses outside workspace root.`;
          break;
        }
      } else if (path.isAbsolute(pathCandidate) && !isWithinDirectory(workspaceRoot, pathCandidate)) {
        // Allow standard runtime paths only if not referencing sensitive system/external files
        if (!/^\/dev\/null$/i.test(pathCandidate)) {
          pathEscapeReason = `Absolute path "${arg}" is outside workspace root.`;
          break;
        }
      }
    }
  }

  return {
    rawCommand: trimmed,
    effectiveCommand,
    effectiveCwd,
    executable,
    baseExecutable: path.basename(executable).replace(/\.(?:exe|cmd|bat)$/i, ''),
    args,
    tokens,
    hasUnclosedQuote: hasOpenQuoteFlag,
    hasUnsafeShellSyntax,
    pathEscapeReason
  };
}

function classifyCommand(parsed) {
  const cmd = parsed.rawCommand;
  const warnings = [];
  const riskCodes = [];

  for (const rule of HIGH_RISK_RULES) {
    if (rule.rx.test(cmd)) {
      riskCodes.push(rule.code);
      warnings.push(rule.warning);
    }
  }
  if (SENSITIVE_FILE_REF_RX.test(cmd)) {
    riskCodes.push('SENSITIVE_FILE');
    warnings.push('References sensitive environment or key files');
  }
  if (parsed.hasUnsafeShellSyntax) {
    riskCodes.push('SHELL_INJECTION_RISK');
    warnings.push('Contains shell chaining, piping, redirection, or command substitution');
  }
  if (parsed.pathEscapeReason) {
    riskCodes.push('PATH_TRAVERSAL');
    warnings.push(parsed.pathEscapeReason);
  }

  const isHighRisk = riskCodes.length > 0;
  const exe = parsed.baseExecutable;
  const arg0 = (parsed.args[0] || '').toLowerCase();
  const arg1 = (parsed.args[1] || '').toLowerCase();

  let category = 'unknown';
  if (isHighRisk) {
    category = 'high_risk';
  } else if (
    (exe === 'npm' && (arg0 === 'install' || arg0 === 'ci' || arg0 === 'i' || arg0 === 'add' || arg0 === 'uninstall' || arg0 === 'update')) ||
    ((exe === 'pnpm' || exe === 'yarn') && (arg0 === 'install' || arg0 === 'add' || arg0 === 'remove' || arg0 === 'up')) ||
    ((exe === 'pip' || exe === 'pip3') && (arg0 === 'install' || arg0 === 'uninstall')) ||
    ((exe === 'python' || exe === 'python3' || exe === 'py') && arg0 === '-m' && arg1 === 'pip')
  ) {
    category = 'package_install';
  } else if (
    (exe === 'npm' && (arg0 === 'test' || arg0 === 't' || (arg0 === 'run' && /^(?:test|lint|check|typecheck)$/.test(arg1)))) ||
    ((exe === 'pnpm' || exe === 'yarn') && (arg0 === 'test' || arg0 === 'lint' || arg0 === 'check')) ||
    exe === 'pytest' ||
    (exe === 'npx' && /^(?:jest|vitest|mocha|eslint|tsc|prettier)$/.test(arg0)) ||
    ((exe === 'python' || exe === 'python3' || exe === 'py') && arg0 === '-m' && /^(?:pytest|unittest|py_compile)$/.test(arg1))
  ) {
    category = 'safe_test';
  } else if (
    (exe === 'npm' && arg0 === 'run' && /^(?:build|compile)$/.test(arg1)) ||
    ((exe === 'pnpm' || exe === 'yarn') && arg0 === 'build')
  ) {
    category = 'safe_build';
  } else if (LONG_RUNNING_SERVER_RX.test(parsed.effectiveCommand)) {
    category = 'server';
  } else if (
    exe === 'git' && /^(?:status|diff|log|branch|show|rev-parse)$/.test(arg0)
  ) {
    category = 'git_safe';
  } else if (exe === 'git') {
    category = 'git_mutating';
  } else if (
    (exe === 'node' && arg0 !== '-e' && arg0 !== '--eval') ||
    ((exe === 'python' || exe === 'python3' || exe === 'py') && arg0 !== '-c')
  ) {
    category = 'workspace_runtime';
  } else if (/^(?:ls|dir|pwd|echo|which|where)$/.test(exe) || parsed.args.includes('--version')) {
    category = 'safe_read';
  } else if (/^(?:curl|wget|iwr|ssh|scp)$/.test(exe)) {
    category = 'network';
  } else if (/^(?:mkdir|touch|cp|mv|copy|move|ren)$/.test(exe)) {
    category = 'file_mutating';
  }

  const isDestructive = riskCodes.some(c =>
    ['RECURSIVE_DELETE', 'DESTRUCTIVE_GIT', 'SYSTEM_DISK_OP', 'DATABASE_DESTRUCTIVE', 'UNTRUSTED_REMOTE_SCRIPT', 'SHELL_INJECTION_RISK', 'PATH_TRAVERSAL', 'PRIVILEGE_ESCALATION'].includes(c)
  );
  const isSensitive = riskCodes.some(c => ['CREDENTIAL_EXPORT', 'SECRET_FILE_READ', 'SENSITIVE_FILE'].includes(c));
  const severity = isDestructive ? 'high' : (isSensitive || isHighRisk ? 'medium' : 'low');

  return {
    category,
    riskCodes,
    warnings,
    isDestructive,
    isSensitive,
    severity
  };
}

function evaluateCommandPolicy(command, options = {}) {
  const mode = Object.values(TerminalPermissionMode).includes(options.permissionMode)
    ? options.permissionMode
    : TerminalPermissionMode.MANUAL;
  const workspaceRoot = options.workspaceRoot || null;
  const parsed = parseCommand(command, workspaceRoot);
  const cwdCheck = workspaceRoot
    ? resolveWorkingDirectory(workspaceRoot, options.workingDirectory || parsed.effectiveCwd)
    : { valid: true, cwd: process.cwd(), reason: null };

  const classification = classifyCommand(parsed);
  if (parsed.hasUnclosedQuote || isLikelyNaturalLanguageCommand(command, parsed)) {
    classification.riskCodes.push('INVALID_COMMAND_SYNTAX');
    classification.warnings.push(
      parsed.hasUnclosedQuote
        ? 'Refused to execute ambiguous command with unclosed quotes.'
        : 'Refused to execute a natural-language instruction as a shell command. Specify a valid executable command (for example `npm test` or `node path/to/test.js`).'
    );
    classification.isDestructive = true;
    classification.severity = 'high';
  }
  if (!cwdCheck.valid) {
    classification.riskCodes.push('UNAUTHORIZED_CWD');
    classification.warnings.push(cwdCheck.reason);
    classification.isDestructive = true;
    classification.severity = 'high';
  }

  const isLongRunning = LONG_RUNNING_SERVER_RX.test(parsed.effectiveCommand);

  // Hard security blocks: invalid prose syntax, path traversal, unauthorized cwd, shell injection, untrusted remote scripts
  const hardBlockedCodes = new Set(['INVALID_COMMAND_SYNTAX', 'PATH_TRAVERSAL', 'UNAUTHORIZED_CWD', 'SHELL_INJECTION_RISK', 'UNTRUSTED_REMOTE_SCRIPT']);
  const blockedCode = classification.riskCodes.find(c => hardBlockedCodes.has(c));
  if (blockedCode) {
    return {
      allowedAutomatically: false,
      requiresApproval: true,
      blocked: true,
      blockCode: blockedCode,
      blockReason: classification.warnings[0] || 'Command violates Stage 04 security policy.',
      permissionMode: mode,
      workingDirectory: cwdCheck.cwd,
      isLongRunning,
      parsed,
      ...classification
    };
  }

  // High-risk operations ALWAYS require explicit confirmation in EVERY mode (including Full Access)
  if (classification.isDestructive || classification.isSensitive || classification.category === 'high_risk') {
    return {
      allowedAutomatically: false,
      requiresApproval: true,
      blocked: false,
      blockReason: null,
      permissionMode: mode,
      workingDirectory: cwdCheck.cwd,
      isLongRunning,
      parsed,
      ...classification
    };
  }

  if (mode === TerminalPermissionMode.MANUAL) {
    return {
      allowedAutomatically: false,
      requiresApproval: true,
      blocked: false,
      blockReason: null,
      permissionMode: mode,
      workingDirectory: cwdCheck.cwd,
      isLongRunning,
      parsed,
      ...classification
    };
  }

  if (mode === TerminalPermissionMode.WORKSPACE_AUTO) {
    const autoAllowCategories = new Set(['safe_read', 'safe_test', 'safe_build', 'git_safe', 'workspace_runtime', 'server']);
    const allowedAutomatically = autoAllowCategories.has(classification.category);
    return {
      allowedAutomatically,
      requiresApproval: !allowedAutomatically,
      blocked: false,
      blockReason: null,
      permissionMode: mode,
      workingDirectory: cwdCheck.cwd,
      isLongRunning,
      parsed,
      ...classification
    };
  }

  // FULL_ACCESS: allows broader safe/dev operations within OS & workspace scope,
  // while high-risk ops already forced requiresApproval: true above.
  const fullAccessConfirmCategories = new Set(['network', 'git_mutating']);
  const allowedAutomatically = !fullAccessConfirmCategories.has(classification.category);
  return {
    allowedAutomatically,
    requiresApproval: !allowedAutomatically,
    blocked: false,
    blockReason: null,
    permissionMode: mode,
    workingDirectory: cwdCheck.cwd,
    isLongRunning,
    parsed,
    ...classification
  };
}

function redactTerminalOutput(text) {
  let out = redactSecretsFromString(String(text || ''));
  // Redact common .env KEY=VALUE pairs if printed
  out = out.replace(/^([A-Z0-9_]*(?:KEY|SECRET|TOKEN|PASSWORD|PASS|CREDENTIAL|AUTH)[A-Z0-9_]*)\s*=\s*(.+)$/gim, '$1=[REDACTED]');
  return out;
}

module.exports = {
  TerminalPermissionMode,
  parseCommand,
  tokenizeCommand,
  classifyCommand,
  evaluateCommandPolicy,
  isLikelyNaturalLanguageCommand,
  isValidExecutableCommand,
  resolveWorkingDirectory,
  isWithinDirectory,
  redactTerminalOutput,
  isLongRunningServerCommand: (cmd) => LONG_RUNNING_SERVER_RX.test(String(cmd || ''))
};
