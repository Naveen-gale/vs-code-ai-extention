'use strict';

/**
 * Safe Workspace File Tools for Laven Coding Agent.
 * Reads bounded workspace context while redacting secret patterns and blocking path escapes.
 */

const fs = require('fs');
const path = require('path');
const vscode = require('vscode');
const { redactSecretsFromString } = require('../taskPersistence');

const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  '.hg',
  '.svn',
  'dist',
  'build',
  'out',
  '.next',
  '__pycache__',
  '.venv',
  'venv'
]);

const SENSITIVE_FILE_RX = /(?:^\.env(?:\.|$)|id_rsa|id_ed25519|\.(?:pem|key|p12|pfx|crt|keystore)$)/i;
const BINARY_EXT_RX = /\.(?:png|jpg|jpeg|gif|ico|webp|svg|woff2?|ttf|eot|pdf|zip|gz|tar|vsix|exe|dll|so|dylib|bin)$/i;

/**
 * Resolve a relative or child path strictly inside workspaceRoot.
 * @param {string} workspaceRoot
 * @param {string} targetPath
 * @returns {{ absPath: string, relPath: string }}
 */
function resolveSafeWorkspacePath(workspaceRoot, targetPath) {
  if (!workspaceRoot) {
    throw new Error('Workspace root is not available.');
  }
  const rootResolved = path.resolve(workspaceRoot);
  const candidate = path.isAbsolute(targetPath)
    ? path.resolve(targetPath)
    : path.resolve(rootResolved, targetPath);

  const rel = path.relative(rootResolved, candidate);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    if (candidate !== rootResolved) {
      const err = new Error(`Path "${targetPath}" escapes the workspace root.`);
      err.code = 'PATH_OUTSIDE_WORKSPACE';
      throw err;
    }
  }
  return {
    absPath: candidate,
    relPath: rel.replace(/\\/g, '/')
  };
}

/**
 * Scan workspace directory tree cleanly for backend investigation context.
 * @param {string} workspaceRoot
 * @param {object} [options]
 */
function scanWorkspace(workspaceRoot, options = {}) {
  if (!workspaceRoot || !fs.existsSync(workspaceRoot)) {
    return { workspaceRoot: workspaceRoot || null, files: [], packageJson: null };
  }
  const maxEntries = options.maxEntries || 80;
  const files = [];

  function walk(dir, depth) {
    if (depth > 5 || files.length >= maxEntries) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (_) {
      return;
    }
    for (const entry of entries) {
      if (files.length >= maxEntries) break;
      if (IGNORED_DIRS.has(entry.name)) continue;
      if (SENSITIVE_FILE_RX.test(entry.name)) continue;

      const full = path.join(dir, entry.name);
      const rel = path.relative(workspaceRoot, full).replace(/\\/g, '/');

      if (entry.isDirectory()) {
        if (rel === '.laven') continue;
        walk(full, depth + 1);
      } else if (entry.isFile() && !BINARY_EXT_RX.test(entry.name)) {
        files.push(rel);
      }
    }
  }

  walk(path.resolve(workspaceRoot), 0);

  let packageJson = null;
  const pkgPath = path.join(workspaceRoot, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const raw = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      packageJson = {
        name: raw.name || null,
        scripts: raw.scripts || {},
        dependencies: Object.keys(raw.dependencies || {}),
        devDependencies: Object.keys(raw.devDependencies || {})
      };
    } catch (_) {}
  }

  return {
    workspaceRoot,
    files,
    packageJson
  };
}

/**
 * Read a workspace file safely with byte cap and secret redaction.
 * @param {string} workspaceRoot
 * @param {string} targetPath
 * @param {object} [options]
 */
function readWorkspaceFile(workspaceRoot, targetPath, options = {}) {
  const { absPath, relPath } = resolveSafeWorkspacePath(workspaceRoot, targetPath);
  if (SENSITIVE_FILE_RX.test(path.basename(absPath))) {
    const err = new Error(`Refusing to read sensitive file "${relPath}".`);
    err.code = 'SENSITIVE_FILE_BLOCKED';
    throw err;
  }
  if (!fs.existsSync(absPath)) {
    const err = new Error(`File not found in workspace: "${relPath}".`);
    err.code = 'FILE_NOT_FOUND';
    throw err;
  }

  const maxBytes = options.maxBytes || 40000;
  const raw = fs.readFileSync(absPath, 'utf8');
  const sliced = raw.length > maxBytes ? `${raw.slice(0, maxBytes)}\n... [truncated]` : raw;
  const content = options.redactSecrets === false ? sliced : redactSecretsFromString(sliced);

  return {
    filePath: relPath,
    absPath,
    content,
    truncated: raw.length > maxBytes
  };
}

const fileTools = {
  resolveSafeWorkspacePath,
  scanWorkspace,
  readWorkspaceFile,
  async readFile(uri) {
    const bytes = await vscode.workspace.fs.readFile(uri);
    return Buffer.from(bytes).toString('utf8');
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
  IGNORED_DIRS,
  SENSITIVE_FILE_RX
};
