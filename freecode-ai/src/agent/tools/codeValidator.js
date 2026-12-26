'use strict';

/**
 * Deterministic pre-approval syntax & structural safety validator.
 * Never executes workspace code; only parses syntax and checks patch safety.
 */

const { spawnSync } = require('child_process');
const Module = require('module');
const path = require('path');
const vm = require('vm');

const SECRET_INJECTION_PATTERNS = [
  /-----BEGIN (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----/,
  /\bsk-[A-Za-z0-9]{24,}\b/,
  /\bAIza[0-9A-Za-z\-_]{35}\b/,
  /\bghp_[A-Za-z0-9]{36}\b/
];

function extractTopLevelSymbols(content, ext) {
  const symbols = new Set();
  const lines = String(content || '').split(/\r?\n/);
  for (const line of lines) {
    if (ext === '.py' || ext === '.pyw') {
      const m = line.match(/^(?:async\s+)?(?:def|class)\s+([A-Za-z_][A-Za-z0-9_]*)\b/);
      if (m) symbols.add(m[1]);
    } else if (['.js', '.cjs', '.mjs', '.jsx', '.ts', '.tsx'].includes(ext)) {
      const m = line.match(/^(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:function|class)\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/);
      if (m) symbols.add(m[1]);
    }
  }
  return symbols;
}

let _cachedPythonBin = undefined;

function validatePythonSyntax(code) {
  const candidates = _cachedPythonBin !== undefined
    ? (_cachedPythonBin ? [_cachedPythonBin] : [])
    : (process.platform === 'win32'
      ? ['python', 'py', 'python3']
      : ['python3', 'python']);

  for (const bin of candidates) {
    try {
      const res = spawnSync(
        bin,
        ['-c', 'import ast, sys; ast.parse(sys.stdin.read())'],
        {
          input: String(code || ''),
          encoding: 'utf8',
          timeout: 5000,
          windowsHide: true
        }
      );
      if (res.error && (res.error.code === 'ENOENT' || res.error.code === 'EACCES')) {
        continue;
      }
      const stderr = String(res.stderr || res.stdout || '').trim();
      // Skip Windows Microsoft Store python.exe alias stub (exits 9009 with "Python was not found")
      if (res.status === 9009 || /python was not found|app execution alias/i.test(stderr)) {
        continue;
      }
      _cachedPythonBin = bin;
      if (res.status === 0) {
        return {
          checked: true,
          valid: true,
          language: 'python',
          validator: `${bin}-ast`,
          error: null,
          limitation: null
        };
      }
      const lastLine = stderr.split(/\r?\n/).filter(Boolean).slice(-3).join(' | ');
      return {
        checked: true,
        valid: false,
        language: 'python',
        validator: `${bin}-ast`,
        error: lastLine || 'Python syntax or indentation error.',
        limitation: null
      };
    } catch (_) {
      continue;
    }
  }
  if (_cachedPythonBin === undefined) {
    _cachedPythonBin = null;
  }

  return {
    checked: false,
    valid: true,
    language: 'python',
    validator: null,
    error: null,
    limitation: 'Python interpreter unavailable on PATH; Python syntax validation skipped.'
  };
}

function validateJavaScriptSyntax(code, filePath) {
  const source = String(code || '');
  try {
    // Wrap as CommonJS module so top-level return/module/exports are valid,
    // while still catching real syntax errors.
    new vm.Script(Module.wrap(source), { filename: filePath || 'proposed.js' });
    return {
      checked: true,
      valid: true,
      language: 'javascript',
      validator: 'vm.Script',
      error: null,
      limitation: null
    };
  } catch (err) {
    const msg = String(err && err.message ? err.message : err);
    if (/\b(?:Cannot use import statement outside a module|Unexpected token ['"]?export['"]?)/i.test(msg)) {
      return {
        checked: false,
        valid: true,
        language: 'javascript',
        validator: null,
        error: null,
        limitation: 'ESM module syntax detected; full ESM parser not invoked.'
      };
    }
    return {
      checked: true,
      valid: false,
      language: 'javascript',
      validator: 'vm.Script',
      error: msg,
      limitation: null
    };
  }
}

function validateJsonSyntax(code) {
  try {
    JSON.parse(String(code || ''));
    return {
      checked: true,
      valid: true,
      language: 'json',
      validator: 'JSON.parse',
      error: null,
      limitation: null
    };
  } catch (err) {
    return {
      checked: true,
      valid: false,
      language: 'json',
      validator: 'JSON.parse',
      error: String(err && err.message ? err.message : err),
      limitation: null
    };
  }
}

function validateProposedFileContent(filePath, newContent, oldContent = '', options = {}) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  const action = options.action || 'modify';

  for (const rx of SECRET_INJECTION_PATTERNS) {
    if (rx.test(newContent) && !rx.test(oldContent)) {
      return {
        checked: true,
        valid: false,
        code: 'SECRET_EXPOSURE_BLOCKED',
        error: `Proposed change for "${filePath}" introduces a hardcoded secret or private key.`
      };
    }
  }

  if (action === 'delete') {
    return { checked: true, valid: true, language: ext || 'text', validator: 'structural' };
  }

  let syntaxResult;
  if (ext === '.py' || ext === '.pyw') {
    syntaxResult = validatePythonSyntax(newContent);
  } else if (ext === '.js' || ext === '.cjs') {
    syntaxResult = validateJavaScriptSyntax(newContent, filePath);
  } else if (ext === '.json') {
    syntaxResult = validateJsonSyntax(newContent);
  } else {
    syntaxResult = {
      checked: false,
      valid: true,
      language: ext.replace(/^\./, '') || 'text',
      validator: null,
      error: null,
      limitation: `No built-in syntax parser for ${ext || 'this'} file; structural patch checks passed.`
    };
  }

  if (!syntaxResult.valid) {
    return {
      ...syntaxResult,
      code: 'SYNTAX_VALIDATION_FAILED',
      error: `Syntax check failed for "${filePath}": ${syntaxResult.error}`
    };
  }

  // Structural preservation check for existing files
  if (action === 'modify' && oldContent && !options.allowRewrite) {
    const oldSymbols = extractTopLevelSymbols(oldContent, ext);
    const newSymbols = extractTopLevelSymbols(newContent, ext);
    const missingSymbols = [...oldSymbols].filter(sym => !newSymbols.has(sym));
    if (oldSymbols.size >= 2 && missingSymbols.length > 0 && !options.fullRewriteReason) {
      return {
        ...syntaxResult,
        valid: false,
        code: 'UNRELATED_CODE_REMOVED',
        error: `Proposed change for "${filePath}" unexpectedly removed existing symbol(s): ${missingSymbols.join(', ')}. Use a minimal targeted patch instead of rewriting the file.`
      };
    }
  }

  return syntaxResult;
}

module.exports = {
  validatePythonSyntax,
  validateJavaScriptSyntax,
  validateJsonSyntax,
  validateProposedFileContent,
  extractTopLevelSymbols
};
