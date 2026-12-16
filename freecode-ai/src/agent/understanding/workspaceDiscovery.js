'use strict';

/**
 * Multi-Ecosystem Workspace Discovery Engine for Laven Stage 07.
 * Discovers workspace roots, monorepo projects, normalized folder trees,
 * .gitignore rules, language capability tiers, and skipped/inaccessible stats
 * without exposing secrets, following symlink loops, or reading binaries.
 */

const fs = require('fs');
const path = require('path');
const {
  isSensitivePath,
  IGNORED_DIRS,
  BINARY_EXT_RX
} = require('../tools/fileTools');

const DEFAULT_MAX_FILES = 3000;
const DEFAULT_MAX_FILE_BYTES = 256 * 1024;
const DEFAULT_MAX_TOTAL_BYTES = 32 * 1024 * 1024;
const DEFAULT_MAX_DEPTH = 14;

const MANIFEST_FILES = new Set([
  'package.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'yarn.lock',
  'requirements.txt',
  'pyproject.toml',
  'setup.py',
  'setup.cfg',
  'pipfile',
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
  'settings.gradle',
  'settings.gradle.kts',
  'cargo.toml',
  'cargo.lock',
  'go.mod',
  'go.sum',
  'composer.json',
  'composer.lock',
  'tsconfig.json',
  'jsconfig.json',
  'vite.config.js',
  'vite.config.ts',
  'next.config.js',
  'next.config.mjs',
  'next.config.ts',
  'webpack.config.js',
  'jest.config.js',
  'vitest.config.js',
  'dockerfile',
  'docker-compose.yml',
  'docker-compose.yaml',
  '.eslintrc.json',
  '.eslintrc.js'
]);

const PROJECT_BOUNDARY_MANIFESTS = new Set([
  'package.json',
  'pyproject.toml',
  'requirements.txt',
  'setup.py',
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
  'cargo.toml',
  'go.mod',
  'composer.json'
]);

const LANGUAGE_ADAPTERS = Object.freeze({
  javascript: { language: 'javascript', capability: 'full_static_graph', notes: 'Imports, require, dynamic import, exports, symbols, JSX, routes, HTTP/DB/env' },
  typescript: { language: 'typescript', capability: 'full_static_graph', notes: 'TS/TSX imports, exports, type/interface/function/class symbols, routes, HTTP/DB/env' },
  python: { language: 'python', capability: 'structured_static_graph', notes: 'import/from imports, classes/functions, Flask/FastAPI/Django routes, DB & env' },
  java: { language: 'java', capability: 'basic_symbol_and_import', notes: 'Package, import statements, classes/interfaces/methods, Spring endpoint annotations' },
  kotlin: { language: 'kotlin', capability: 'basic_symbol_and_import', notes: 'Package, imports, classes/functions' },
  go: { language: 'go', capability: 'basic_symbol_and_import', notes: 'Package, import blocks, funcs/structs/interfaces, HTTP handler registration' },
  rust: { language: 'rust', capability: 'basic_symbol_and_import', notes: 'mod/use declarations, fn/struct/enum/trait declarations' },
  c: { language: 'c', capability: 'basic_symbol_and_import', notes: '#include directives and function declarations (header-level inspection)' },
  cpp: { language: 'cpp', capability: 'basic_symbol_and_import', notes: '#include directives, namespaces, classes, and functions (basic inspection)' },
  csharp: { language: 'csharp', capability: 'basic_symbol_and_import', notes: 'using directives, namespaces, classes, ASP.NET controller routes' },
  php: { language: 'php', capability: 'basic_symbol_and_import', notes: 'namespace, use, require/include, classes, functions, Laravel routes' },
  ruby: { language: 'ruby', capability: 'basic_symbol_and_import', notes: 'require/require_relative, class/module/def declarations' },
  html: { language: 'html', capability: 'metadata_and_config', notes: 'HTML structure and script module references' },
  css: { language: 'css', capability: 'metadata_and_config', notes: 'Stylesheet metadata' },
  json: { language: 'json', capability: 'metadata_and_config', notes: 'Structured JSON manifest/config' },
  yaml: { language: 'yaml', capability: 'metadata_and_config', notes: 'YAML configuration' },
  toml: { language: 'toml', capability: 'metadata_and_config', notes: 'TOML manifest/configuration' },
  xml: { language: 'xml', capability: 'metadata_and_config', notes: 'XML project/build configuration' },
  markdown: { language: 'markdown', capability: 'metadata_and_config', notes: 'Documentation file' },
  sql: { language: 'sql', capability: 'metadata_and_config', notes: 'SQL schema/queries' },
  docker: { language: 'docker', capability: 'metadata_and_config', notes: 'Container build configuration' },
  text: { language: 'text', capability: 'metadata_only', notes: 'Plain text metadata' }
});

function detectDetailedLanguage(filePath) {
  const base = path.basename(String(filePath || '')).toLowerCase();
  const ext = path.extname(base);
  if (base === 'dockerfile' || base.startsWith('dockerfile.')) return 'docker';
  if (ext === '.js' || ext === '.cjs' || ext === '.mjs' || ext === '.jsx') return 'javascript';
  if (ext === '.ts' || ext === '.tsx' || ext === '.mts' || ext === '.cts') return 'typescript';
  if (ext === '.py' || ext === '.pyw') return 'python';
  if (ext === '.java') return 'java';
  if (ext === '.kt' || ext === '.kts') return 'kotlin';
  if (ext === '.go') return 'go';
  if (ext === '.rs') return 'rust';
  if (ext === '.c' || ext === '.h') return 'c';
  if (ext === '.cc' || ext === '.cpp' || ext === '.cxx' || ext === '.hpp' || ext === '.hh') return 'cpp';
  if (ext === '.cs') return 'csharp';
  if (ext === '.php') return 'php';
  if (ext === '.rb') return 'ruby';
  if (ext === '.html' || ext === '.htm' || ext === '.vue' || ext === '.svelte') return 'html';
  if (ext === '.css' || ext === '.scss' || ext === '.sass' || ext === '.less') return 'css';
  if (ext === '.json' || ext === '.jsonc' || ext === '.json5') return 'json';
  if (ext === '.yml' || ext === '.yaml') return 'yaml';
  if (ext === '.toml') return 'toml';
  if (ext === '.xml' || ext === '.csproj' || ext === '.fsproj' || ext === '.vbproj' || ext === '.sln') return 'xml';
  if (ext === '.md' || ext === '.mdx') return 'markdown';
  if (ext === '.sql') return 'sql';
  return 'text';
}

function getLanguageAdapter(language) {
  return LANGUAGE_ADAPTERS[language] || {
    language: language || 'text',
    capability: 'metadata_only',
    notes: 'Basic file metadata only'
  };
}

function globToRegex(pattern, anchored) {
  let expr = '';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          expr += '(?:.*/)?';
          i += 2;
        } else {
          expr += '.*';
          i += 1;
        }
      } else {
        expr += '[^/]*';
      }
    } else if (ch === '?') {
      expr += '[^/]';
    } else if ('\\^$.|+()[]{}'.includes(ch)) {
      expr += `\\${ch}`;
    } else {
      expr += ch;
    }
  }
  const prefix = anchored ? '^' : '(?:^|.*/)';
  return new RegExp(`${prefix}${expr}(?:/.*)?$`, 'i');
}

function parseGitignoreContent(content, baseRelDir = '') {
  const rules = [];
  const lines = String(content || '').split(/\r?\n/);
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    let negated = false;
    let pattern = trimmed;
    if (pattern.startsWith('!')) {
      negated = true;
      pattern = pattern.slice(1).trim();
    }
    if (!pattern) continue;

    const dirOnly = pattern.endsWith('/');
    if (dirOnly) pattern = pattern.slice(0, -1);
    const anchored = pattern.startsWith('/') || pattern.includes('/');
    pattern = pattern.replace(/^\/+/, '');
    if (!pattern) continue;

    rules.push({
      baseRelDir: baseRelDir ? baseRelDir.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '') : '',
      negated,
      dirOnly,
      anchored,
      rx: globToRegex(pattern, anchored)
    });
  }
  return rules;
}

function isIgnoredByGitignore(relPath, isDirectory, rules) {
  if (!rules || rules.length === 0) return false;
  const norm = String(relPath || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  let ignored = false;
  for (const rule of rules) {
    let target = norm;
    if (rule.baseRelDir) {
      if (norm === rule.baseRelDir) continue;
      if (!norm.startsWith(`${rule.baseRelDir}/`)) continue;
      target = norm.slice(rule.baseRelDir.length + 1);
    }
    if (rule.dirOnly && !isDirectory) {
      // Also ignore files residing inside an ignored directory segment
      const parts = target.split('/');
      let matchedDir = false;
      for (let i = 1; i < parts.length; i++) {
        const subDir = parts.slice(0, i).join('/');
        if (rule.rx.test(subDir)) {
          matchedDir = true;
          break;
        }
      }
      if (!matchedDir) continue;
      ignored = !rule.negated;
      continue;
    }
    if (rule.rx.test(target)) {
      ignored = !rule.negated;
    }
  }
  return ignored;
}

function isBinaryBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return false;
  const checkLen = Math.min(buf.length, 1024);
  let controlCount = 0;
  for (let i = 0; i < checkLen; i++) {
    const b = buf[i];
    if (b === 0) return true;
    if (b < 7 || (b > 14 && b < 32)) controlCount++;
  }
  return (controlCount / checkLen) > 0.25;
}

function isProjectManifestFile(fileName) {
  const base = path.basename(String(fileName || '')).toLowerCase();
  if (MANIFEST_FILES.has(base)) return true;
  return /\.(?:csproj|sln|fsproj)$/i.test(base);
}

function isProjectBoundaryManifest(fileName) {
  const base = path.basename(String(fileName || '')).toLowerCase();
  return PROJECT_BOUNDARY_MANIFESTS.has(base) || /\.(?:csproj|sln)$/i.test(base);
}

function isTestPath(relPath) {
  const lower = String(relPath || '').toLowerCase();
  const base = path.basename(lower);
  return (
    /(?:^|\/)(?:test|tests|__tests__|spec|specs|e2e)\//.test(lower) ||
    /\.(?:test|spec)\.[a-z0-9]+$/.test(base) ||
    /^test_.*\.py$/.test(base) ||
    /_test\.(?:py|go)$/.test(base) ||
    /Test\.java$/.test(path.basename(String(relPath || '')))
  );
}

function classifyFolderRole(relDir) {
  const norm = String(relDir || '').toLowerCase();
  const base = path.basename(norm);
  if (!norm) return 'workspace_root';
  if (/^(?:test|tests|__tests__|spec|specs|e2e)$/.test(base)) return 'test';
  if (/^(?:docs?|documentation)$/.test(base)) return 'docs';
  if (/^(?:config|configs|\.github|\.vscode|deploy|infra|k8s)$/.test(base)) return 'config';
  if (IGNORED_DIRS.has(base)) return 'generated';
  if (/^(?:src|app|lib|server|backend|client|frontend|web|api|routes|controllers|services|models|repositories|components|pages|hooks|middleware|utils|core|pkg|cmd|internal)$/.test(base)) {
    return 'source';
  }
  return 'directory';
}

function isReadableSourceExt(fileName) {
  const base = path.basename(String(fileName || '')).toLowerCase();
  const ext = path.extname(base);
  if (BINARY_EXT_RX.test(base)) return false;
  if (isProjectManifestFile(base)) return true;
  const knownTextNames = new Set([
    '.gitignore', '.gitattributes', '.dockerignore', '.editorconfig', '.eslintrc',
    '.prettierrc', '.babelrc', 'dockerfile', 'makefile', 'rakefile', 'gemfile', 'procfile'
  ]);
  if (knownTextNames.has(base) || base.startsWith('dockerfile.')) return true;
  if (!ext) return false;
  const allowedExts = new Set([
    '.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts',
    '.py', '.pyw', '.java', '.kt', '.kts', '.gradle', '.go', '.rs',
    '.c', '.h', '.cc', '.cpp', '.cxx', '.hpp', '.hh', '.cs', '.php', '.rb',
    '.html', '.htm', '.css', '.scss', '.sass', '.less', '.vue', '.svelte',
    '.json', '.jsonc', '.json5', '.md', '.mdx', '.txt', '.xml', '.yaml', '.yml',
    '.toml', '.ini', '.cfg', '.conf', '.properties', '.sql', '.sh', '.bash', '.zsh',
    '.ps1', '.lock', '.csproj', '.sln', '.graphql', '.gql', '.prisma'
  ]);
  return allowedExts.has(ext);
}

function checkAbort(signal) {
  if (signal && signal.aborted) {
    const err = new Error('Project discovery was cancelled.');
    err.name = 'AbortError';
    err.code = 'DISCOVERY_CANCELLED';
    throw err;
  }
}

function discoverSingleRoot(workspaceRoot, options = {}) {
  const rootAbs = path.resolve(workspaceRoot);
  if (isSensitivePath(rootAbs)) {
    const err = new Error('Workspace discovery is disabled for sensitive or version-control internals.');
    err.code = 'SENSITIVE_FILE_BLOCKED';
    throw err;
  }
  if (!fs.existsSync(rootAbs)) {
    return {
      rootPath: rootAbs,
      exists: false,
      files: [],
      folders: [],
      projects: [],
      tree: null,
      skipped: { sensitive: 0, gitignored: 0, ignoredDirs: 0, binary: 0, symlinks: 0, oversized: 0, unreadable: 0, limitReached: false }
    };
  }

  const realRoot = fs.realpathSync(rootAbs);
  const maxFiles = Number.isFinite(options.maxFiles) ? options.maxFiles : DEFAULT_MAX_FILES;
  const maxFileBytes = Number.isFinite(options.maxFileBytes) ? options.maxFileBytes : DEFAULT_MAX_FILE_BYTES;
  const maxTotalBytes = Number.isFinite(options.maxTotalBytes) ? options.maxTotalBytes : DEFAULT_MAX_TOTAL_BYTES;
  const maxDepth = Number.isFinite(options.maxDepth) ? options.maxDepth : DEFAULT_MAX_DEPTH;
  const signal = options.signal || null;

  const files = [];
  const folders = [];
  const projectRootsMap = new Map(); // relDir -> { relDir, absDir, manifests: [] }
  const seenRealDirs = new Set();
  const gitignoreRules = [];
  const skipped = {
    sensitive: 0,
    gitignored: 0,
    ignoredDirs: 0,
    binary: 0,
    symlinks: 0,
    oversized: 0,
    unreadable: 0,
    limitReached: false
  };
  let totalObservedBytes = 0;

  const treeRoot = {
    name: path.basename(realRoot) || realRoot,
    path: '',
    role: 'workspace_root',
    children: []
  };

  const loadGitignoreInDir = (dirAbs, dirRel) => {
    const giPath = path.join(dirAbs, '.gitignore');
    try {
      const lst = fs.lstatSync(giPath);
      if (lst.isSymbolicLink() || !lst.isFile() || lst.size > 64 * 1024) return;
      const raw = fs.readFileSync(giPath, 'utf8');
      const parsed = parseGitignoreContent(raw, dirRel);
      if (parsed.length > 0) gitignoreRules.push(...parsed);
    } catch (_) {}
  };

  const walk = (dirAbs, dirRel, depth, treeNode) => {
    checkAbort(signal);
    if (depth > maxDepth) return;
    if (files.length >= maxFiles || totalObservedBytes >= maxTotalBytes) {
      skipped.limitReached = true;
      return;
    }

    let realDir;
    try {
      realDir = fs.realpathSync(dirAbs);
    } catch (_) {
      skipped.unreadable += 1;
      return;
    }
    if (seenRealDirs.has(realDir)) {
      skipped.symlinks += 1;
      return;
    }
    seenRealDirs.add(realDir);

    loadGitignoreInDir(dirAbs, dirRel);

    let entries;
    try {
      entries = fs.readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch (_) {
      skipped.unreadable += 1;
      return;
    }

    for (const entry of entries) {
      checkAbort(signal);
      if (files.length >= maxFiles || totalObservedBytes >= maxTotalBytes) {
        skipped.limitReached = true;
        break;
      }

      const name = entry.name;
      const lower = name.toLowerCase();
      const childAbs = path.join(dirAbs, name);
      const childRel = dirRel ? `${dirRel}/${name}` : name;

      if (entry.isSymbolicLink()) {
        skipped.symlinks += 1;
        continue;
      }
      if (isSensitivePath(childRel)) {
        skipped.sensitive += 1;
        continue;
      }
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(lower)) {
          skipped.ignoredDirs += 1;
          continue;
        }
        if (isIgnoredByGitignore(childRel, true, gitignoreRules)) {
          skipped.gitignored += 1;
          continue;
        }
        const role = classifyFolderRole(childRel);
        folders.push({ path: childRel, name, role, depth: depth + 1 });
        const childNode = { name, path: childRel, role, children: [] };
        if (treeNode && treeNode.children.length < 200) {
          treeNode.children.push(childNode);
        }
        walk(childAbs, childRel, depth + 1, childNode);
        continue;
      }

      if (!entry.isFile()) continue;

      if (isIgnoredByGitignore(childRel, false, gitignoreRules)) {
        skipped.gitignored += 1;
        continue;
      }
      if (BINARY_EXT_RX.test(name) || !isReadableSourceExt(name)) {
        skipped.binary += 1;
        continue;
      }

      let stat;
      try {
        stat = fs.statSync(childAbs);
      } catch (_) {
        skipped.unreadable += 1;
        continue;
      }

      if (stat.size > maxFileBytes) {
        skipped.oversized += 1;
        files.push({
          filePath: childRel,
          absPath: childAbs,
          size: stat.size,
          mtimeMs: stat.mtimeMs,
          language: detectDetailedLanguage(childRel),
          isTest: isTestPath(childRel),
          isManifest: isProjectManifestFile(name),
          skippedReason: 'oversized',
          readable: false
        });
        continue;
      }

      totalObservedBytes += stat.size;
      const language = detectDetailedLanguage(childRel);
      const manifestFlag = isProjectManifestFile(name);
      files.push({
        filePath: childRel,
        absPath: childAbs,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        language,
        adapterCapability: getLanguageAdapter(language).capability,
        isTest: isTestPath(childRel),
        isManifest: manifestFlag,
        readable: true,
        skippedReason: null
      });

      if (isProjectBoundaryManifest(name)) {
        const projRel = dirRel || '.';
        if (!projectRootsMap.has(projRel)) {
          projectRootsMap.set(projRel, {
            relDir: projRel,
            absDir: dirAbs,
            name: projRel === '.' ? path.basename(realRoot) : path.basename(dirAbs),
            manifests: []
          });
        }
        projectRootsMap.get(projRel).manifests.push(childRel);
      }
    }
  };

  walk(realRoot, '', 0, treeRoot);

  // If no explicit manifest existed but readable source files were discovered, record single root fallback project
  const projects = Array.from(projectRootsMap.values());
  if (projects.length === 0 && files.length > 0) {
    projects.push({
      relDir: '.',
      absDir: realRoot,
      name: path.basename(realRoot),
      manifests: [],
      inferredWithoutManifest: true
    });
  }

  return {
    rootPath: realRoot,
    exists: true,
    files,
    folders,
    projects,
    tree: treeRoot,
    totalObservedBytes,
    skipped
  };
}

/**
 * Discover one or multiple workspace roots and aggregate monorepo/multi-root structure.
 * @param {string|string[]} workspaceRoots
 * @param {object} [options]
 */
function discoverWorkspaces(workspaceRoots, options = {}) {
  const rawRoots = Array.isArray(workspaceRoots)
    ? workspaceRoots
    : (workspaceRoots ? [workspaceRoots] : []);
  const uniqueRoots = [];
  const seenCanon = new Set();
  for (const r of rawRoots) {
    if (!r || typeof r !== 'string') continue;
    try {
      const resolved = path.resolve(r);
      const canon = fs.existsSync(resolved) ? fs.realpathSync(resolved) : resolved;
      if (!seenCanon.has(canon.toLowerCase())) {
        seenCanon.add(canon.toLowerCase());
        uniqueRoots.push(canon);
      }
    } catch (_) {}
  }

  const rootResults = uniqueRoots.map(root => discoverSingleRoot(root, options));
  const languageCounts = {};
  const languageCapabilities = {};
  for (const rootRes of rootResults) {
    for (const file of rootRes.files) {
      languageCounts[file.language] = (languageCounts[file.language] || 0) + 1;
      if (!languageCapabilities[file.language]) {
        languageCapabilities[file.language] = getLanguageAdapter(file.language);
      }
    }
  }

  return {
    multiRoot: rootResults.length > 1,
    roots: rootResults,
    languageCounts,
    languageCapabilities
  };
}

module.exports = {
  LANGUAGE_ADAPTERS,
  detectDetailedLanguage,
  getLanguageAdapter,
  parseGitignoreContent,
  isIgnoredByGitignore,
  isBinaryBuffer,
  isProjectManifestFile,
  isTestPath,
  classifyFolderRole,
  discoverSingleRoot,
  discoverWorkspaces
};
