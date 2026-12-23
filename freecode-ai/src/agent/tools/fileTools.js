'use strict';

/**
 * Safe, bounded, read-only workspace inspection primitives.
 */

const fs = require('fs');
const path = require('path');
const vscode = require('vscode');
const { TextDecoder } = require('util');
const { redactSecretsFromString } = require('../taskPersistence');

const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  '.hg',
  '.svn',
  'dist',
  'build',
  'out',
  'target',
  'coverage',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.turbo',
  '.cache',
  '.parcel-cache',
  'generated',
  'vendor',
  '__pycache__',
  '.venv',
  'venv',
  '.laven'
]);

const SENSITIVE_FILE_RX = /^(?:\.env(?:$|[.-])|\.npmrc$|\.pypirc$|\.netrc$|\.secrets?(?:$|[._-])|\.credentials?(?:$|[._-])|credentials?(?:[._-].*)?$|secrets?(?:[._-].*)?$|(?:api[_-]?keys?|private[_-]?keys?)(?:[._-].*)?$|auth(?:entication)?(?:[._-].*)?\.(?:json|ya?ml|toml|ini|txt)$|tokens?(?:[._-].*)?\.(?:json|ya?ml|toml|ini|txt)$|(?:google-services|service[_-]?account|firebase-adminsdk|client[_-]?secret|oauth)(?:[._-].*)?\.json$|id_(?:rsa|dsa|ecdsa|ed25519)(?:$|[._-])|.*\.(?:pem|key|p8|ppk|asc|p12|pfx|crt|cer|der|keystore|jks|kdb|p7b|p7c|mobileprovision)$)/i;
const SENSITIVE_DIRS = new Set(['.ssh', '.aws', '.azure', '.gnupg', '.kube', '.docker', '.config', '.firebase']);
const BINARY_EXT_RX = /\.(?:png|jpe?g|gif|ico|webp|woff2?|ttf|otf|eot|pdf|zip|gz|tar|7z|rar|vsix|exe|dll|so|dylib|bin|class|jar|war|pyc|mp4|mp3|wav|sqlite|db)$/i;
const SUPPORTED_TEXT_EXTS = new Set([
  '.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts',
  '.py', '.pyw', '.java', '.kt', '.kts', '.gradle', '.go', '.rs',
  '.c', '.h', '.cc', '.cpp', '.hpp', '.cs', '.php', '.rb', '.swift',
  '.scala', '.html', '.htm', '.css', '.scss', '.sass', '.less', '.vue',
  '.svelte', '.json', '.jsonc', '.json5', '.md', '.mdx', '.txt', '.xml',
  '.yaml', '.yml', '.toml', '.ini', '.cfg', '.conf', '.properties',
  '.sql', '.sh', '.bash', '.zsh', '.ps1', '.bat', '.cmd', '.lock'
]);
const SUPPORTED_TEXT_NAMES = new Set([
  '.dockerignore', '.editorconfig', '.gitattributes', '.gitignore',
  '.gitmodules', '.ignore', '.npmignore', '.prettierignore', '.prettierrc',
  '.eslintrc', '.babelrc', 'dockerfile', 'makefile', 'gemfile',
  'procfile', 'rakefile', 'justfile', 'license'
]);
const MAX_FILE_BYTES = 256 * 1024;
const READ_CACHE_LIMIT = 128;
const readCache = new Map();
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

function isWithinRoot(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function isCancelled(signal) {
  if (!signal || !signal.aborted) return;
  const err = new Error('Workspace investigation was cancelled.');
  err.name = 'AbortError';
  err.code = 'INVESTIGATION_CANCELLED';
  throw err;
}

function isSensitivePath(relativePath) {
  const parts = String(relativePath || '').split(/[\\/]+/).filter(Boolean);
  return parts.some((part) => {
    const lower = part.toLowerCase();
    return lower === '.git' || SENSITIVE_DIRS.has(lower) || SENSITIVE_FILE_RX.test(part);
  });
}

function validateWorkspaceRoot(rootPath) {
  const parts = path.resolve(rootPath).split(path.sep).filter(Boolean);
  const rootName = path.basename(rootPath).toLowerCase();
  const sensitiveRoot = parts.some((part) => part.toLowerCase() === '.git') ||
    SENSITIVE_DIRS.has(rootName) ||
    SENSITIVE_FILE_RX.test(rootName);
  if (sensitiveRoot) {
    const err = new Error('Workspace investigation is disabled for sensitive or version-control internals.');
    err.code = 'SENSITIVE_FILE_BLOCKED';
    throw err;
  }
}

function isSupportedTextFile(fileName) {
  const baseName = path.basename(fileName).toLowerCase();
  return SUPPORTED_TEXT_NAMES.has(baseName) || SUPPORTED_TEXT_EXTS.has(path.extname(baseName));
}

function assertNoSymlinkTraversal(root, target) {
  const relative = path.relative(root, target);
  let current = root;
  for (const part of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    let stat;
    try {
      stat = fs.lstatSync(current);
    } catch (err) {
      if (err.code === 'ENOENT') break;
      throw err;
    }
    if (stat.isSymbolicLink()) {
      const error = new Error(`Refusing to follow symbolic link "${path.relative(root, current)}".`);
      error.code = 'SYMLINK_BLOCKED';
      throw error;
    }
  }
}

function resolveSafeWorkspacePath(workspaceRoot, targetPath) {
  if (!workspaceRoot) {
    throw new Error('Workspace root is not available.');
  }
  if (typeof targetPath !== 'string' || !targetPath.trim()) {
    throw new Error('A workspace-relative file path is required.');
  }

  let rootResolved = path.resolve(workspaceRoot);
  if (fs.existsSync(rootResolved)) {
    rootResolved = fs.realpathSync(rootResolved);
  }
  validateWorkspaceRoot(rootResolved);
  const candidate = path.isAbsolute(targetPath)
    ? path.resolve(targetPath)
    : path.resolve(rootResolved, targetPath);
  if (!isWithinRoot(rootResolved, candidate)) {
    const err = new Error(`Path "${targetPath}" escapes the workspace root.`);
    err.code = 'PATH_OUTSIDE_WORKSPACE';
    throw err;
  }

  const relPath = path.relative(rootResolved, candidate).replace(/\\/g, '/');
  if (isSensitivePath(relPath)) {
    const err = new Error(`Refusing to access sensitive workspace path "${relPath}".`);
    err.code = 'SENSITIVE_FILE_BLOCKED';
    throw err;
  }

  if (fs.existsSync(rootResolved)) {
    assertNoSymlinkTraversal(rootResolved, candidate);

    let canonicalCandidate = candidate;
    try {
      canonicalCandidate = fs.realpathSync(candidate);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      let existingParent = path.dirname(candidate);
      while (!fs.existsSync(existingParent) && isWithinRoot(rootResolved, existingParent)) {
        const parent = path.dirname(existingParent);
        if (parent === existingParent) break;
        existingParent = parent;
      }
      if (fs.existsSync(existingParent)) {
        const realParent = fs.realpathSync(existingParent);
        if (!isWithinRoot(rootResolved, realParent)) {
          const escape = new Error(`Path "${targetPath}" resolves outside the workspace root.`);
          escape.code = 'PATH_OUTSIDE_WORKSPACE';
          throw escape;
        }
      }
    }
    if (canonicalCandidate !== candidate && !isWithinRoot(rootResolved, canonicalCandidate)) {
      const err = new Error(`Path "${targetPath}" resolves outside the workspace root.`);
      err.code = 'PATH_OUTSIDE_WORKSPACE';
      throw err;
    }
  }

  return { absPath: candidate, relPath };
}

function redactWorkspaceContent(text) {
  return redactSecretsFromString(String(text || ''));
}

function readWorkspaceFile(workspaceRoot, targetPath, options = {}) {
  isCancelled(options.signal);
  const { absPath, relPath } = resolveSafeWorkspacePath(workspaceRoot, targetPath);
  if (!relPath) {
    const err = new Error('A workspace file path is required; the workspace root is not a file.');
    err.code = 'NOT_A_FILE';
    throw err;
  }
  if (!fs.existsSync(absPath)) {
    const err = new Error(`File not found in workspace: "${relPath}".`);
    err.code = 'FILE_NOT_FOUND';
    throw err;
  }

  const stat = fs.statSync(absPath);
  if (!stat.isFile()) {
    const err = new Error(`Workspace path is not a file: "${relPath}".`);
    err.code = 'NOT_A_FILE';
    throw err;
  }
  if (BINARY_EXT_RX.test(path.basename(absPath))) {
    const err = new Error(`Refusing to read binary file "${relPath}".`);
    err.code = 'BINARY_FILE_BLOCKED';
    throw err;
  }
  if (!isSupportedTextFile(absPath)) {
    const err = new Error(`Refusing to read unsupported workspace file type "${relPath}".`);
    err.code = 'UNSUPPORTED_FILE_TYPE';
    throw err;
  }

  const requestedLimit = Number.isFinite(options.maxBytes) ? Math.floor(options.maxBytes) : 40000;
  const maxBytes = Math.max(1, Math.min(requestedLimit, MAX_FILE_BYTES));
  const canonicalFile = fs.realpathSync(absPath);
  const resolvedAbs = path.resolve(absPath).toLowerCase();
  const cacheKey = `${canonicalFile}|${maxBytes}`;
  const openDocument = vscode.workspace && Array.isArray(vscode.workspace.textDocuments)
    ? vscode.workspace.textDocuments.find((document) => {
      if (!document || !document.uri || !document.uri.fsPath) return false;
      if (path.resolve(document.uri.fsPath).toLowerCase() === resolvedAbs) return true;
      try {
        return fs.realpathSync(document.uri.fsPath) === canonicalFile;
      } catch (_) {
        return false;
      }
    })
    : null;
  const cacheVersion = openDocument
    ? `document:${openDocument.version}`
    : `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.ino}`;
  const cached = options.useCache !== false ? readCache.get(cacheKey) : null;
  if (cached && cached.version === cacheVersion) {
    return { ...cached.value };
  }
  if (cached) readCache.delete(cacheKey);

  let bytes;
  if (openDocument && typeof openDocument.getText === 'function') {
    const fullBuf = Buffer.from(openDocument.getText(), 'utf8');
    if (fullBuf.length > maxBytes + 1) {
      let end = maxBytes + 1;
      while (end > 0 && (fullBuf[end] & 0xC0) === 0x80) end -= 1;
      bytes = fullBuf.subarray(0, end);
    } else {
      bytes = fullBuf;
    }
  } else {
    const fd = fs.openSync(absPath, 'r');
    try {
      const byteCount = Math.min(stat.size, maxBytes + 1);
      bytes = Buffer.alloc(byteCount);
      const bytesRead = fs.readSync(fd, bytes, 0, byteCount, 0);
      bytes = bytes.subarray(0, bytesRead);
    } finally {
      fs.closeSync(fd);
    }
  }
  isCancelled(options.signal);

  if (bytes.includes(0)) {
    const err = new Error(`Refusing to read binary file "${relPath}".`);
    err.code = 'BINARY_FILE_BLOCKED';
    throw err;
  }

  let decoded;
  try {
    decoded = utf8Decoder.decode(bytes);
  } catch (_) {
    const err = new Error(`Refusing to read non-text file "${relPath}".`);
    err.code = 'BINARY_FILE_BLOCKED';
    throw err;
  }

  const truncated = (openDocument ? bytes.length : stat.size) > maxBytes || bytes.length > maxBytes;
  const rawText = truncated
    ? `${bytes.subarray(0, maxBytes).toString('utf8')}\n... [truncated]`
    : decoded;
  const content = redactWorkspaceContent(rawText);
  const result = { filePath: relPath, absPath, content, truncated };

  if (readCache.size >= READ_CACHE_LIMIT) {
    readCache.delete(readCache.keys().next().value);
  }
  readCache.set(cacheKey, { version: cacheVersion, value: result });
  return { ...result };
}

function globToRegExp(pattern) {
  let source = '';
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i];
    if (char === '*' && pattern[i + 1] === '*') {
      source += '.*';
      i++;
    } else if (char === '*') {
      source += '[^/]*';
    } else if (char === '?') {
      source += '[^/]';
    } else {
      source += char.replace(/[|\\{}()[\]^$+?.]/g, '\\$&');
    }
  }
  return new RegExp(`^${source}$`, 'i');
}

function parseIgnoreRules(directory, root, inheritedRules) {
  const ignorePath = path.join(directory, '.gitignore');
  if (!fs.existsSync(ignorePath)) return inheritedRules;
  let contents;
  try {
    if (fs.lstatSync(ignorePath).isSymbolicLink()) return inheritedRules;
    const stat = fs.statSync(ignorePath);
    if (!stat.isFile() || stat.size > 32000) return inheritedRules;
    contents = fs.readFileSync(ignorePath, 'utf8');
  } catch (_) {
    return inheritedRules;
  }

  const base = path.relative(root, directory).replace(/\\/g, '/');
  const additions = contents.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
    .filter((line) => !line.startsWith('#'))
    .map((line) => {
      const negated = line.startsWith('!');
      let pattern = negated ? line.slice(1) : line;
      pattern = pattern.replace(/^\\([#!])/, '$1');
      const directoryOnly = pattern.endsWith('/');
      pattern = pattern.replace(/^\/+|\/+$/g, '');
      const hasSlash = pattern.includes('/');
      return {
        base,
        negated,
        directoryOnly,
        hasSlash,
        regex: globToRegExp(pattern)
      };
    });
  return inheritedRules.concat(additions);
}

function isIgnored(relativePath, isDirectory, rules) {
  let ignored = false;
  for (const rule of rules) {
    if (rule.directoryOnly && !isDirectory && !relativePath.includes('/')) continue;
    const withinBase = rule.base
      ? relativePath.startsWith(`${rule.base}/`) ? relativePath.slice(rule.base.length + 1) : null
      : relativePath;
    if (withinBase === null) continue;

    let matched = false;
    if (rule.hasSlash) {
      matched = rule.regex.test(withinBase) || (rule.directoryOnly && withinBase.startsWith(`${rule.regex.source.slice(1, -1)}/`));
    } else {
      matched = withinBase.split('/').some((part) => rule.regex.test(part));
    }
    if (matched) ignored = !rule.negated;
  }
  return ignored;
}

function scanWorkspace(workspaceRoot, options = {}) {
  if (!workspaceRoot || !fs.existsSync(workspaceRoot)) {
    return { workspaceRoot: workspaceRoot || null, files: [], directories: [], packageJson: null };
  }

  const root = fs.realpathSync(path.resolve(workspaceRoot));
  validateWorkspaceRoot(root);
  if (!fs.statSync(root).isDirectory()) {
    const err = new Error('Workspace root must be a directory.');
    err.code = 'INVALID_WORKSPACE_ROOT';
    throw err;
  }

  const requestedLimit = Number.isFinite(options.maxEntries) ? Math.floor(options.maxEntries) : 250;
  const maxEntries = Math.max(1, Math.min(requestedLimit, 1000));
  const files = [];
  const directories = [];
  const signal = options.signal;

  function walk(directory, depth, inheritedRules) {
    isCancelled(signal);
    if (depth > 8 || files.length + directories.length >= maxEntries) return;
    const rules = parseIgnoreRules(directory, root, inheritedRules);
    let entries;
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true })
        .sort((a, b) => a.name.localeCompare(b.name));
    } catch (err) {
      if (['EACCES', 'EPERM', 'ENOENT', 'ENOTDIR'].includes(err.code)) return;
      throw err;
    }

    for (const entry of entries) {
      isCancelled(signal);
      if (files.length + directories.length >= maxEntries) break;
      if (entry.isSymbolicLink()) continue;
      if (entry.name.toLowerCase() === '.laven') continue;

      const full = path.join(directory, entry.name);
      const rel = path.relative(root, full).replace(/\\/g, '/');
      if (isSensitivePath(rel) || IGNORED_DIRS.has(entry.name.toLowerCase())) continue;

      if (entry.isDirectory()) {
        if (isIgnored(rel, true, rules)) continue;
        directories.push(rel);
        walk(full, depth + 1, rules);
      } else if (entry.isFile() && isSupportedTextFile(entry.name) && !BINARY_EXT_RX.test(entry.name) && !isIgnored(rel, false, rules)) {
        files.push(rel);
      }
    }
  }

  walk(root, 0, []);

  let packageJson = null;
  if (files.includes('package.json')) {
    try {
      const text = readWorkspaceFile(root, 'package.json', { maxBytes: 64000 }).content;
      const raw = JSON.parse(text);
      packageJson = {
        name: raw.name || null,
        scripts: raw.scripts || {},
        dependencies: Object.keys(raw.dependencies || {}),
        devDependencies: Object.keys(raw.devDependencies || {})
      };
    } catch (err) {
      if (err.code !== 'FILE_NOT_FOUND' && err.code !== 'SENSITIVE_FILE_BLOCKED') {
        packageJson = null;
      }
    }
  }

  return { workspaceRoot: root, files, directories, packageJson };
}

function invalidateWorkspaceCache(filePath = null) {
  if (!filePath) {
    readCache.clear();
    return;
  }
  const resolved = path.resolve(filePath);
  for (const key of readCache.keys()) {
    if (key.startsWith(`${resolved}|`)) readCache.delete(key);
  }
}

const fileTools = {
  resolveSafeWorkspacePath,
  scanWorkspace,
  readWorkspaceFile,
  invalidateWorkspaceCache,
  async readFile(uri, options = {}) {
    const workspaceFolder = uri && uri.scheme === 'file' &&
      vscode.workspace && typeof vscode.workspace.getWorkspaceFolder === 'function'
      ? vscode.workspace.getWorkspaceFolder(uri)
      : null;
    if (!workspaceFolder || !uri.fsPath) {
      const err = new Error('File is not inside an active workspace.');
      err.code = 'PATH_OUTSIDE_WORKSPACE';
      throw err;
    }
    return readWorkspaceFile(workspaceFolder.uri.fsPath, uri.fsPath, options).content;
  },
  async writeFile(uri, content, options = {}) {
    if (options.approvalGranted !== true) {
      const err = new Error('Direct workspace file write requires explicit user approval.');
      err.code = 'APPROVAL_REQUIRED';
      throw err;
    }
    await vscode.workspace.fs.writeFile(uri, Buffer.from(content, 'utf8'));
  }
};

module.exports = {
  fileTools,
  resolveSafeWorkspacePath,
  scanWorkspace,
  readWorkspaceFile,
  invalidateWorkspaceCache,
  redactWorkspaceContent,
  isSensitivePath,
  IGNORED_DIRS,
  SENSITIVE_FILE_RX,
  BINARY_EXT_RX,
  isSupportedTextFile,
  MAX_FILE_BYTES
};
