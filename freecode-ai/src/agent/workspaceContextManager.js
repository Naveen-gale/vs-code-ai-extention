'use strict';

/**
 * Incremental WorkspaceContextManager for Laven Autonomous Execution Engine.
 * Supports project-scale repositories without stuffing whole codebases into prompts:
 * - Incremental mtime/size-based indexing (ignores binaries, secrets, .git, node_modules, etc.)
 * - Language, symbol, import/require, and reverse-dependency graph extraction
 * - Entry-point, framework, test-suite, and config discovery
 * - File-change invalidation synced with fileTools readCache
 * - Bounded per-subtask context selection via relevance + dependency proximity
 */

const fs = require('fs');
const path = require('path');
const {
  readWorkspaceFile,
  invalidateWorkspaceCache,
  resolveSafeWorkspacePath,
  isSensitivePath,
  isSupportedTextFile,
  IGNORED_DIRS,
  BINARY_EXT_RX
} = require('./tools/fileTools');
const { ProjectUnderstandingEngine } = require('./understanding/projectUnderstandingEngine');

const DEFAULT_MAX_INDEX_FILES = 1500;
const MAX_PARSE_BYTES = 96 * 1024;
const SKIP_SCAN_PARSE_EXT = new Set(['.json', '.lock', '.md', '.txt', '.csv', '.log', '.yaml', '.yml', '.toml', '.ini']);

function detectLanguage(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const base = path.basename(filePath).toLowerCase();
  if (ext === '.js' || ext === '.cjs' || ext === '.mjs') return 'javascript';
  if (ext === '.ts' || ext === '.tsx' || ext === '.jsx') return ext === '.jsx' ? 'javascript' : 'typescript';
  if (ext === '.py') return 'python';
  if (ext === '.json') return 'json';
  if (ext === '.html' || ext === '.htm') return 'html';
  if (ext === '.css' || ext === '.scss') return 'css';
  if (ext === '.md') return 'markdown';
  if (ext === '.yml' || ext === '.yaml') return 'yaml';
  if (ext === '.toml') return 'toml';
  if (base === 'dockerfile') return 'docker';
  return ext.replace('.', '') || 'text';
}

function isTestFilePath(relPath) {
  const lower = String(relPath || '').toLowerCase();
  const base = path.basename(lower);
  return (
    /(?:^|\/)(?:test|tests|__tests__|spec|specs)\//.test(lower) ||
    /\.(?:test|spec)\.[a-z0-9]+$/.test(base) ||
    /^test_.*\.py$/.test(base) ||
    /_test\.py$/.test(base)
  );
}

function isConfigFilePath(relPath) {
  const base = path.basename(String(relPath || '')).toLowerCase();
  return new Set([
    'package.json',
    'package-lock.json',
    'pnpm-lock.yaml',
    'yarn.lock',
    'pyproject.toml',
    'requirements.txt',
    'setup.py',
    'setup.cfg',
    'tsconfig.json',
    'jsconfig.json',
    'vite.config.js',
    'vite.config.ts',
    'webpack.config.js',
    'jest.config.js',
    'vitest.config.js',
    'dockerfile',
    'docker-compose.yml',
    '.eslintrc.json',
    '.eslintrc.js'
  ]).has(base);
}

function extractSymbolsAndImports(content, lang) {
  const symbols = new Set();
  const imports = new Set();
  if (!content || typeof content !== 'string') {
    return { symbols: [], imports: [] };
  }

  const lines = content.split(/\r?\n/);
  const maxLines = Math.min(lines.length, 2500);

  for (let i = 0; i < maxLines; i++) {
    const line = lines[i];
    if (lang === 'javascript' || lang === 'typescript') {
      let m;
      const fnRx = /(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/g;
      while ((m = fnRx.exec(line))) symbols.add(m[1]);

      const classRx = /(?:export\s+(?:default\s+)?)?class\s+([A-Za-z_$][\w$]*)\b/g;
      while ((m = classRx.exec(line))) symbols.add(m[1]);

      const constFnRx = /(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*=>|[\w$]+\s*=>|Object\.freeze\()/g;
      while ((m = constFnRx.exec(line))) symbols.add(m[1]);

      const expPropRx = /(?:module\.)?exports\.([A-Za-z_$][\w$]*)\s*=/g;
      while ((m = expPropRx.exec(line))) symbols.add(m[1]);

      const reqRx = /require\(\s*['"]([^'"]+)['"]\s*\)/g;
      while ((m = reqRx.exec(line))) imports.add(m[1]);

      const impRx = /\bfrom\s+['"]([^'"]+)['"]|^\s*import\s+['"]([^'"]+)['"]/g;
      while ((m = impRx.exec(line))) imports.add(m[1] || m[2]);
    } else if (lang === 'python') {
      let m;
      const defRx = /^\s*(?:async\s+)?def\s+([A-Za-z_][\w]*)\s*\(/g;
      while ((m = defRx.exec(line))) symbols.add(m[1]);

      const clsRx = /^\s*class\s+([A-Za-z_][\w]*)\b/g;
      while ((m = clsRx.exec(line))) symbols.add(m[1]);

      const fromRx = /^\s*from\s+([.\w]+)\s+import\b/g;
      while ((m = fromRx.exec(line))) imports.add(m[1]);

      const impPyRx = /^\s*import\s+([A-Za-z0-9_.,\s]+)/g;
      while ((m = impPyRx.exec(line))) {
        m[1].split(',').forEach(part => {
          const clean = part.trim().split(/\s+as\s+/i)[0].trim();
          if (clean) imports.add(clean);
        });
      }
    }
  }

  return {
    symbols: Array.from(symbols).slice(0, 60),
    imports: Array.from(imports).slice(0, 60)
  };
}

function resolveRelativeImport(fromFile, specifier, allFilesSet) {
  if (!specifier || !specifier.startsWith('.')) return null;
  const fromDir = path.posix.dirname(fromFile.replace(/\\/g, '/'));
  const normalizedBase = path.posix.normalize(path.posix.join(fromDir, specifier));
  const candidates = [
    normalizedBase,
    `${normalizedBase}.js`,
    `${normalizedBase}.cjs`,
    `${normalizedBase}.mjs`,
    `${normalizedBase}.ts`,
    `${normalizedBase}.tsx`,
    `${normalizedBase}.jsx`,
    `${normalizedBase}.py`,
    `${normalizedBase}/index.js`,
    `${normalizedBase}/index.ts`,
    `${normalizedBase}/__init__.py`
  ];
  for (const candidate of candidates) {
    if (allFilesSet.has(candidate)) return candidate;
  }
  return null;
}

class WorkspaceContextManager {
  /**
   * @param {string} workspaceRoot
   * @param {object} [options]
   */
  constructor(workspaceRoot, options = {}) {
    this.workspaceRoot = workspaceRoot ? path.resolve(workspaceRoot) : null;
    this.maxFiles = Number.isFinite(options.maxFiles) ? options.maxFiles : DEFAULT_MAX_INDEX_FILES;
    this._files = new Map(); // relPath -> { filePath, size, mtimeMs, language, isTest, isConfig, symbols, imports, internalDeps }
    this._reverseDeps = new Map(); // relPath -> Set<relPath>
    this._packageJson = null;
    this._pyprojectText = '';
    this._requirementsText = '';
    this._lastIndexedAt = 0;
    this._dirtyFiles = new Set();
    this._understandingEngine = null;
    this._understandingOptions = {
      cacheFile: options.cacheFile || null
    };
  }

  getUnderstandingEngine() {
    if (!this._understandingEngine) {
      this._understandingEngine = new ProjectUnderstandingEngine(this.workspaceRoot, this._understandingOptions);
    }
    return this._understandingEngine;
  }

  getProjectUnderstanding(options = {}) {
    if (!this.workspaceRoot) return null;
    return this.getUnderstandingEngine().ensureAnalyzed(options);
  }

  answerProjectQuestion(question, options = {}) {
    if (!this.workspaceRoot) return null;
    return this.getUnderstandingEngine().answerQuestion(question, options);
  }

  /**
   * Mark a file dirty after edit/create/delete and clear fileTools readCache.
   * @param {string} filePath
   */
  invalidateFile(filePath) {
    if (!filePath || !this.workspaceRoot) return;
    if (this._understandingEngine) {
      this._understandingEngine.invalidateFile(filePath);
    }
    try {
      const safe = resolveSafeWorkspacePath(this.workspaceRoot, filePath);
      this._dirtyFiles.add(safe.relPath);
      invalidateWorkspaceCache(safe.absPath);
    } catch (_) {
      const normalized = String(filePath).replace(/\\/g, '/').replace(/^\/+/, '');
      this._dirtyFiles.add(normalized);
      invalidateWorkspaceCache(path.resolve(this.workspaceRoot, filePath));
    }
  }

  onFileDeleted(filePath) {
    if (!filePath || !this.workspaceRoot) return;
    if (this._understandingEngine) {
      this._understandingEngine.onFileDeleted(filePath);
    }
    this.invalidateFile(filePath);
  }

  onFileRenamed(oldPath, newPath) {
    if (this._understandingEngine) {
      this._understandingEngine.onFileRenamed(oldPath, newPath);
    }
    if (oldPath) this.invalidateFile(oldPath);
    if (newPath) this.invalidateFile(newPath);
  }

  /**
   * Walk workspace skipping ignored/sensitive/binary/symlink entries,
   * incrementally re-parsing only modified, new, or explicitly invalidated files.
   * @param {object} [options]
   * @returns {object} Workspace index summary
   */
  refresh(options = {}) {
    if (!this.workspaceRoot || !fs.existsSync(this.workspaceRoot)) {
      this._files.clear();
      this._reverseDeps.clear();
      return this.getSnapshot();
    }

    const root = fs.realpathSync(this.workspaceRoot);
    const maxFiles = Number.isFinite(options.maxFiles) ? options.maxFiles : this.maxFiles;
    const discovered = new Map(); // relPath -> { absPath, size, mtimeMs }

    const walk = (dir, depth) => {
      if (depth > 9 || discovered.size >= maxFiles) return;
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      } catch (_) {
        return;
      }

      for (const entry of entries) {
        if (discovered.size >= maxFiles) break;
        if (entry.isSymbolicLink()) continue;
        const nameLower = entry.name.toLowerCase();
        if (nameLower === '.laven' || IGNORED_DIRS.has(nameLower)) continue;

        const full = path.join(dir, entry.name);
        const rel = path.relative(root, full).replace(/\\/g, '/');
        if (isSensitivePath(rel)) continue;

        if (entry.isDirectory()) {
          walk(full, depth + 1);
        } else if (entry.isFile() && isSupportedTextFile(entry.name) && !BINARY_EXT_RX.test(entry.name)) {
          try {
            const stat = fs.statSync(full);
            discovered.set(rel, { absPath: full, size: stat.size, mtimeMs: stat.mtimeMs });
          } catch (_) {}
        }
      }
    };

    walk(root, 0);

    // Drop deleted files
    for (const existingPath of Array.from(this._files.keys())) {
      if (!discovered.has(existingPath)) {
        this._files.delete(existingPath);
      }
    }

    // Incrementally index new / changed / dirty files
    for (const [rel, meta] of discovered.entries()) {
      const prev = this._files.get(rel);
      const isDirty = this._dirtyFiles.has(rel);
      if (prev && !isDirty && prev.mtimeMs === meta.mtimeMs && prev.size === meta.size) {
        continue;
      }

      const ext = path.extname(rel).toLowerCase();
      const language = detectLanguage(rel);
      let symbols = [];
      let imports = [];

      if (!SKIP_SCAN_PARSE_EXT.has(ext) && meta.size <= MAX_PARSE_BYTES) {
        try {
          const read = readWorkspaceFile(root, rel, { maxBytes: MAX_PARSE_BYTES, useCache: !isDirty });
          const extracted = extractSymbolsAndImports(read.content, language);
          symbols = extracted.symbols;
          imports = extracted.imports;
        } catch (_) {}
      }

      this._files.set(rel, {
        filePath: rel,
        size: meta.size,
        mtimeMs: meta.mtimeMs,
        language,
        isTest: isTestFilePath(rel),
        isConfig: isConfigFilePath(rel),
        symbols,
        imports,
        internalDeps: []
      });
    }

    this._dirtyFiles.clear();

    // Recompute internal file dependency graph
    const allFilesSet = new Set(this._files.keys());
    this._reverseDeps = new Map();
    for (const rel of allFilesSet) {
      this._reverseDeps.set(rel, new Set());
    }
    for (const entry of this._files.values()) {
      const internalDeps = [];
      for (const imp of entry.imports) {
        const resolved = resolveRelativeImport(entry.filePath, imp, allFilesSet);
        if (resolved && resolved !== entry.filePath) {
          internalDeps.push(resolved);
          const revSet = this._reverseDeps.get(resolved);
          if (revSet) revSet.add(entry.filePath);
        }
      }
      entry.internalDeps = Array.from(new Set(internalDeps));
    }

    // Refresh manifest metadata
    this._packageJson = null;
    if (this._files.has('package.json')) {
      try {
        const pkgText = readWorkspaceFile(root, 'package.json', { maxBytes: 64000 }).content;
        this._packageJson = JSON.parse(pkgText);
      } catch (_) {}
    }
    this._requirementsText = '';
    if (this._files.has('requirements.txt')) {
      try {
        this._requirementsText = readWorkspaceFile(root, 'requirements.txt', { maxBytes: 32000 }).content;
      } catch (_) {}
    }
    this._pyprojectText = '';
    if (this._files.has('pyproject.toml')) {
      try {
        this._pyprojectText = readWorkspaceFile(root, 'pyproject.toml', { maxBytes: 32000 }).content;
      } catch (_) {}
    }

    this._lastIndexedAt = Date.now();
    return this.getSnapshot();
  }

  /**
   * Detect languages, frameworks, entry points, config files, and test suites.
   */
  getArchitectureSummary() {
    const files = Array.from(this._files.values());
    const languageCounts = {};
    const entryPoints = [];
    const testFiles = [];
    const configFiles = [];
    const frameworks = new Set();

    for (const f of files) {
      languageCounts[f.language] = (languageCounts[f.language] || 0) + 1;
      if (f.isTest) testFiles.push(f.filePath);
      if (f.isConfig) configFiles.push(f.filePath);

      const lower = f.filePath.toLowerCase();
      if (/(?:^|\/)(?:index|main|app|server|extension)\.(?:js|ts|mjs|cjs|py)$/.test(lower)) {
        entryPoints.push(f.filePath);
      }
      for (const imp of f.imports) {
        const impLower = imp.toLowerCase();
        if (impLower === 'express' || impLower === 'fastify' || impLower === 'koa') frameworks.add(impLower);
        if (impLower === 'react' || impLower === 'next' || impLower === 'vue') frameworks.add(impLower);
        if (impLower === 'pytest' || impLower === 'fastapi' || impLower === 'flask' || impLower === 'django') frameworks.add(impLower);
        if (impLower === 'vscode') frameworks.add('vscode-extension');
      }
    }

    if (this._packageJson) {
      if (this._packageJson.main) entryPoints.unshift(this._packageJson.main.replace(/^\.\//, ''));
      const allDeps = {
        ...(this._packageJson.dependencies || {}),
        ...(this._packageJson.devDependencies || {})
      };
      for (const dep of Object.keys(allDeps)) {
        if (['express', 'fastify', 'react', 'next', 'vue', 'jest', 'vitest', 'mocha', 'typescript', 'eslint', 'vite'].includes(dep)) {
          frameworks.add(dep);
        }
      }
      if (this._packageJson.engines && this._packageJson.engines.vscode) {
        frameworks.add('vscode-extension');
      }
    }
    const pyManifest = `${this._requirementsText}\n${this._pyprojectText}`.toLowerCase();
    for (const pkg of ['pytest', 'fastapi', 'flask', 'django', 'uvicorn', 'pydantic']) {
      if (pyManifest.includes(pkg)) frameworks.add(pkg);
    }

    const dedupEntries = Array.from(new Set(entryPoints));
    const scripts = (this._packageJson && this._packageJson.scripts) ? { ...this._packageJson.scripts } : {};

    return {
      totalFiles: files.length,
      languages: languageCounts,
      frameworks: Array.from(frameworks),
      entryPoints: dedupEntries.slice(0, 15),
      testFiles: testFiles.slice(0, 40),
      configFiles: configFiles.slice(0, 20),
      scripts,
      summaryText: [
        `Indexed files: ${files.length}`,
        frameworks.length > 0 || frameworks.size > 0 ? `Frameworks: ${Array.from(frameworks).join(', ')}` : null,
        dedupEntries.length > 0 ? `Entry points: ${dedupEntries.slice(0, 8).join(', ')}` : null,
        testFiles.length > 0 ? `Tests (${testFiles.length}): ${testFiles.slice(0, 8).join(', ')}` : null,
        Object.keys(scripts).length > 0 ? `Scripts: ${JSON.stringify(scripts)}` : null
      ].filter(Boolean).join('\n')
    };
  }

  getSnapshot() {
    const arch = this.getArchitectureSummary();
    return {
      workspaceRoot: this.workspaceRoot,
      indexedAt: this._lastIndexedAt,
      files: Array.from(this._files.keys()),
      packageJson: this._packageJson
        ? {
          name: this._packageJson.name || null,
          scripts: this._packageJson.scripts || {},
          dependencies: Object.keys(this._packageJson.dependencies || {}),
          devDependencies: Object.keys(this._packageJson.devDependencies || {})
        }
        : null,
      ...arch
    };
  }

  /**
   * Select bounded relevant files and snippets for a specific subtask/query
   * using targetFiles, errorFiles, dependency graph neighbors, symbol matches,
   * and filename/keyword scoring.
   * @param {object} [params]
   */
  buildTaskContext({
    query = '',
    targetFiles = [],
    errorFiles = [],
    maxFiles = 8,
    maxChars = 10000
  } = {}) {
    if (this._files.size === 0) {
      this.refresh();
    }

    const tokens = String(query || '')
      .toLowerCase()
      .split(/[^a-z0-9_]+/)
      .filter(t => t.length >= 3);

    const directTargets = new Set(
      [...(targetFiles || []), ...(errorFiles || [])]
        .map(f => String(f || '').replace(/\\/g, '/').replace(/^\.\//, ''))
        .filter(Boolean)
    );

    // Collect 1-hop neighbors of targetFiles / errorFiles
    const neighborBoost = new Set();
    for (const target of directTargets) {
      const entry = this._files.get(target);
      if (entry) {
        for (const dep of entry.internalDeps) neighborBoost.add(dep);
      }
      const rev = this._reverseDeps.get(target);
      if (rev) {
        for (const caller of rev) neighborBoost.add(caller);
      }
    }

    const scored = [];
    for (const entry of this._files.values()) {
      let score = 0;
      const lowerPath = entry.filePath.toLowerCase();

      if (directTargets.has(entry.filePath)) score += 100;
      if (neighborBoost.has(entry.filePath)) score += 45;
      if (entry.isConfig) score += 8;

      for (const token of tokens) {
        if (lowerPath.includes(token)) score += 20;
        if (entry.symbols.some(s => s.toLowerCase().includes(token))) score += 25;
        if (entry.imports.some(imp => imp.toLowerCase().includes(token))) score += 10;
      }

      if (score > 0 || directTargets.size === 0) {
        scored.push({ entry, score });
      }
    }

    scored.sort((a, b) => (b.score - a.score) || a.entry.filePath.localeCompare(b.entry.filePath));
    const chosen = scored.slice(0, maxFiles);

    const files = [];
    let usedChars = 0;
    for (const item of chosen) {
      if (usedChars >= maxChars) break;
      const remaining = Math.max(400, maxChars - usedChars);
      let excerpt = '';
      try {
        const read = readWorkspaceFile(this.workspaceRoot, item.entry.filePath, {
          maxBytes: Math.min(remaining, 6000)
        });
        excerpt = read.content;
      } catch (_) {
        continue;
      }
      usedChars += excerpt.length;
      files.push({
        filePath: item.entry.filePath,
        language: item.entry.language,
        symbols: item.entry.symbols,
        internalDeps: item.entry.internalDeps,
        dependents: Array.from(this._reverseDeps.get(item.entry.filePath) || []),
        score: item.score,
        content: excerpt
      });
    }

    const architecture = this.getArchitectureSummary();
    return {
      architecture,
      selectedFiles: files,
      totalIndexedFiles: this._files.size,
      totalContextChars: usedChars
    };
  }
}

module.exports = {
  WorkspaceContextManager,
  detectLanguage,
  extractSymbolsAndImports,
  isTestFilePath,
  isConfigFilePath
};
