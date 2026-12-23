'use strict';

/**
 * Bounded, read-only filename, text, symbol, and reference search helpers.
 */

const vscode = require('vscode');
const {
  scanWorkspace,
  readWorkspaceFile,
  resolveSafeWorkspacePath,
  isSensitivePath,
  IGNORED_DIRS
} = require('./fileTools');

const MAX_SEARCH_FILES = 1000;
const MAX_SEARCH_MATCHES = 100;
const MAX_SEARCH_FILE_BYTES = 128 * 1024;
const SKIPPABLE_READ_CODES = new Set([
  'BINARY_FILE_BLOCKED',
  'UNSUPPORTED_FILE_TYPE',
  'SENSITIVE_FILE_BLOCKED',
  'FILE_NOT_FOUND',
  'SYMLINK_BLOCKED',
  'NOT_A_FILE',
  'EACCES',
  'EPERM',
  'ENOENT'
]);

function boundedInteger(value, fallback, maximum) {
  const parsed = Number.isFinite(value) ? Math.floor(value) : fallback;
  return Math.max(1, Math.min(parsed, maximum));
}

function filenameMatches(filePath, query) {
  const normalized = String(query || '').trim().replace(/\\/g, '/').toLowerCase();
  if (!normalized) return true;
  const candidate = filePath.toLowerCase();
  if (!normalized.includes('*') && !normalized.includes('?')) {
    return candidate.includes(normalized);
  }
  const escaped = normalized
    .replace(/[|\\{}()[\]^$+?.]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\\\?/g, '.');
  return new RegExp(escaped, 'i').test(candidate);
}

function listWorkspaceFiles(workspaceRoot, options = {}) {
  const scanned = scanWorkspace(workspaceRoot, {
    maxEntries: boundedInteger(options.maxFiles, 250, MAX_SEARCH_FILES),
    signal: options.signal
  });
  return scanned.files.filter((filePath) => filenameMatches(filePath, options.pattern));
}

function buildSearchRegex(query, mode, caseSensitive) {
  const flags = caseSensitive ? 'g' : 'gi';
  const escaped = String(query).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (mode === 'function' || mode === 'class') {
    const declaration = mode === 'function'
      ? `(?:function\\s*\\*?\\s+${escaped}\\b|(?:const|let|var)\\s+${escaped}\\s*=\\s*(?:async\\s*)?(?:function\\b|\\([^)]*\\)\\s*=>|[\\w$]+\\s*=>))`
      : `\\bclass\\s+${escaped}\\b`;
    return new RegExp(declaration, flags);
  }
  if (mode === 'variable') {
    return new RegExp(`\\b(?:const|let|var)\\s+${escaped}\\b`, flags);
  }
  return null;
}

function searchWorkspaceText(workspaceRoot, query, options = {}) {
  if (!workspaceRoot || typeof query !== 'string' || !query.trim()) return [];
  const mode = options.mode || 'text';
  const maxMatches = boundedInteger(options.maxMatches, 25, MAX_SEARCH_MATCHES);
  const maxFiles = boundedInteger(options.maxFiles, 250, MAX_SEARCH_FILES);
  const files = Array.isArray(options.files)
    ? options.files.slice(0, maxFiles)
    : listWorkspaceFiles(workspaceRoot, { maxFiles, signal: options.signal });
  const matches = [];
  const declarationRegex = buildSearchRegex(query.trim(), mode, options.caseSensitive === true);
  const textNeedle = options.caseSensitive === true ? query : query.toLowerCase();

  for (const relativePath of files) {
    if (options.signal && options.signal.aborted) {
      const err = new Error('Workspace search was cancelled.');
      err.name = 'AbortError';
      err.code = 'INVESTIGATION_CANCELLED';
      throw err;
    }

    let fileData;
    try {
      fileData = readWorkspaceFile(workspaceRoot, relativePath, {
        maxBytes: MAX_SEARCH_FILE_BYTES,
        signal: options.signal
      });
    } catch (err) {
      if (SKIPPABLE_READ_CODES.has(err.code)) continue;
      throw err;
    }

    const lines = fileData.content.split(/\r?\n/);
    for (let index = 0; index < lines.length; index++) {
      const line = lines[index];
      let found = false;
      if (declarationRegex) {
        declarationRegex.lastIndex = 0;
        found = declarationRegex.test(line);
      } else {
        const haystack = options.caseSensitive === true ? line : line.toLowerCase();
        found = haystack.includes(textNeedle);
      }

      if (found) {
        matches.push({
          filePath: relativePath,
          line: index + 1,
          preview: line.trim().slice(0, 180),
          matchType: mode
        });
        if (matches.length >= maxMatches) return matches;
      }
    }
  }
  return matches;
}

function searchWorkspaceByFilename(workspaceRoot, query, options = {}) {
  return listWorkspaceFiles(workspaceRoot, {
    pattern: query,
    maxFiles: options.maxFiles,
    signal: options.signal
  }).slice(0, boundedInteger(options.maxMatches, 50, MAX_SEARCH_MATCHES));
}

const searchTools = {
  listWorkspaceFiles,
  searchWorkspaceText,
  searchWorkspaceByFilename,
  searchWorkspace(workspaceRoot, query, options = {}) {
    if (options.mode === 'filename') {
      return searchWorkspaceByFilename(workspaceRoot, query, options);
    }
    return searchWorkspaceText(workspaceRoot, query, options);
  },
  async findFiles(pattern, options = {}) {
    if (vscode && vscode.workspace && typeof vscode.workspace.findFiles === 'function') {
      const excludes = '**/{node_modules,.git,dist,build,coverage,.next,vendor}/**';
      const found = await vscode.workspace.findFiles(pattern, excludes, boundedInteger(options.maxResults, 50, MAX_SEARCH_MATCHES), options.token);
      return found.filter((uri) => {
        const root = options.workspaceRoot || (
          vscode.workspace.getWorkspaceFolder && vscode.workspace.getWorkspaceFolder(uri)
            ? vscode.workspace.getWorkspaceFolder(uri).uri.fsPath
            : null
        );
        if (!root || !uri.fsPath) return false;
        try {
          const safePath = resolveSafeWorkspacePath(root, uri.fsPath);
          const parts = safePath.relPath.split('/');
          return !isSensitivePath(safePath.relPath) && !parts.some((part) => IGNORED_DIRS.has(part.toLowerCase()));
        } catch (err) {
          if (['PATH_OUTSIDE_WORKSPACE', 'SENSITIVE_FILE_BLOCKED', 'SYMLINK_BLOCKED'].includes(err.code)) return false;
          throw err;
        }
      });
    }
    return [];
  }
};

module.exports = {
  searchTools,
  listWorkspaceFiles,
  searchWorkspaceText,
  searchWorkspaceByFilename
};
