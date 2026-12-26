'use strict';

/**
 * Laven Stage 07 — Complete Project Understanding Engine.
 * Coordinates multi-root/monorepo discovery, manifest intelligence,
 * static import/export graph, architecture & API data-flow discovery,
 * queryable ProjectKnowledgeGraph, incremental indexing, and honest Q&A.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { readWorkspaceFile, redactWorkspaceContent, invalidateWorkspaceCache, isSensitivePath } = require('../tools/fileTools');
const { discoverWorkspaces, isBinaryBuffer, detectDetailedLanguage, getLanguageAdapter } = require('./workspaceDiscovery');
const { analyzeProjectManifests } = require('./manifestAnalyzer');
const { parseFileSemantics, buildImportExportGraph } = require('./dependencyGraph');
const { extractFileApiAndSignals, analyzeArchitectureAndFlows } = require('./architectureAnalyzer');
const { ProjectKnowledgeGraph } = require('./projectKnowledgeGraph');

const INDEX_SCHEMA_VERSION = 1;

function sha256Text(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex').slice(0, 24);
}

class ProjectUnderstandingEngine {
  /**
   * @param {string|string[]} workspaceRoots
   * @param {object} [options]
   */
  constructor(workspaceRoots, options = {}) {
    this.workspaceRoots = Array.isArray(workspaceRoots)
      ? workspaceRoots.filter(Boolean).map(r => path.resolve(r))
      : (workspaceRoots ? [path.resolve(workspaceRoots)] : []);
    this.primaryRoot = this.workspaceRoots[0] || null;
    this.options = options;
    this.cacheFile = options.cacheFile || null;

    // Incremental per-file semantic + signal cache: key = `${rootIndex}:${relPath}`
    this._fileEntries = new Map();
    this._dirtyPaths = new Set();
    this._inFlightPromise = null;
    this._latestAnalysis = null;
    this._lastIndexStats = null;

    if (this.cacheFile) {
      this._loadPersistentCache();
    }
  }

  _cacheKey(rootPath, relPath) {
    const cleanRel = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (this.workspaceRoots.length <= 1) return cleanRel;
    return `${path.basename(rootPath)}/${cleanRel}`;
  }

  _toRelativeFromAnyRoot(filePath) {
    if (!filePath) return null;
    const raw = String(filePath);
    for (const root of this.workspaceRoots) {
      const resolved = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(root, raw);
      const rel = path.relative(root, resolved).replace(/\\/g, '/');
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
        return { root, relPath: rel, key: this._cacheKey(root, rel) };
      }
    }
    return { root: this.primaryRoot, relPath: raw.replace(/\\/g, '/').replace(/^\/+/, ''), key: raw.replace(/\\/g, '/').replace(/^\/+/, '') };
  }

  invalidateFile(filePath) {
    const resolved = this._toRelativeFromAnyRoot(filePath);
    if (!resolved) return;
    this._dirtyPaths.add(resolved.key);
    this._dirtyPaths.add(resolved.relPath);
    if (resolved.root) {
      invalidateWorkspaceCache(path.resolve(resolved.root, resolved.relPath));
    }
  }

  onFileCreated(filePath) {
    this.invalidateFile(filePath);
  }

  onFileChanged(filePath) {
    this.invalidateFile(filePath);
  }

  onFileDeleted(filePath) {
    const resolved = this._toRelativeFromAnyRoot(filePath);
    if (!resolved) return;
    this._fileEntries.delete(resolved.key);
    this._dirtyPaths.delete(resolved.key);
    if (resolved.root) {
      invalidateWorkspaceCache(path.resolve(resolved.root, resolved.relPath));
    }
  }

  onFileRenamed(oldPath, newPath) {
    this.onFileDeleted(oldPath);
    this.onFileCreated(newPath);
  }

  _loadPersistentCache() {
    try {
      if (!this.cacheFile || !fs.existsSync(this.cacheFile)) return;
      const raw = JSON.parse(fs.readFileSync(this.cacheFile, 'utf8'));
      if (!raw || raw.version !== INDEX_SCHEMA_VERSION || !raw.entries) return;
      for (const [k, v] of Object.entries(raw.entries)) {
        if (k && v && !isSensitivePath(v.filePath || k)) {
          this._fileEntries.set(k, v);
        }
      }
    } catch (_) {}
  }

  _savePersistentCache() {
    if (!this.cacheFile) return;
    try {
      const dir = path.dirname(this.cacheFile);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const serializable = {};
      for (const [k, v] of this._fileEntries.entries()) {
        if (isSensitivePath(v.filePath || k)) continue;
        serializable[k] = {
          filePath: v.filePath,
          size: v.size,
          mtimeMs: v.mtimeMs,
          contentHash: v.contentHash,
          language: v.language,
          isTest: v.isTest,
          isManifest: v.isManifest,
          semantics: v.semantics,
          signals: v.signals
        };
      }
      const tmp = `${this.cacheFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({
        version: INDEX_SCHEMA_VERSION,
        savedAt: new Date().toISOString(),
        entries: serializable
      }), 'utf8');
      fs.renameSync(tmp, this.cacheFile);
    } catch (_) {}
  }

  /**
   * Perform full or incremental workspace analysis synchronously with cancellation support.
   */
  analyze(options = {}) {
    const startedAt = Date.now();
    const signal = options.signal || null;
    const force = options.force === true;

    if (this.workspaceRoots.length === 0) {
      return this._emptyAnalysis(startedAt);
    }

    const discovery = discoverWorkspaces(this.workspaceRoots, {
      maxFiles: options.maxFiles,
      maxFileBytes: options.maxFileBytes,
      maxTotalBytes: options.maxTotalBytes,
      maxDepth: options.maxDepth,
      signal
    });

    const combinedFiles = [];
    const combinedProjects = [];
    const combinedFolders = [];
    const skippedAggregate = {
      sensitive: 0,
      gitignored: 0,
      ignoredDirs: 0,
      binary: 0,
      symlinks: 0,
      oversized: 0,
      unreadable: 0,
      limitReached: false
    };

    const currentKeys = new Set();
    let reparsedCount = 0;
    let cachedReuseCount = 0;

    for (const rootRes of discovery.roots) {
      if (!rootRes.exists) continue;
      for (const k of Object.keys(skippedAggregate)) {
        if (typeof skippedAggregate[k] === 'boolean') {
          skippedAggregate[k] = skippedAggregate[k] || Boolean(rootRes.skipped[k]);
        } else {
          skippedAggregate[k] += rootRes.skipped[k] || 0;
        }
      }

      const prefix = discovery.roots.length > 1 ? `${path.basename(rootRes.rootPath)}/` : '';
      for (const folder of rootRes.folders) {
        combinedFolders.push({ ...folder, path: `${prefix}${folder.path}` });
      }
      for (const proj of rootRes.projects) {
        combinedProjects.push({
          ...proj,
          relDir: proj.relDir === '.' ? (prefix ? prefix.slice(0, -1) : '.') : `${prefix}${proj.relDir}`,
          manifests: (proj.manifests || []).map(m => `${prefix}${m}`),
          rootPath: rootRes.rootPath
        });
      }

      for (const fileMeta of rootRes.files) {
        if (signal && signal.aborted) {
          const err = new Error('Project analysis cancelled.');
          err.name = 'AbortError';
          err.code = 'ANALYSIS_CANCELLED';
          throw err;
        }
        const key = `${prefix}${fileMeta.filePath}`;
        currentKeys.add(key);
        const normalizedMeta = { ...fileMeta, filePath: key, origRelPath: fileMeta.filePath, rootPath: rootRes.rootPath };
        combinedFiles.push(normalizedMeta);

        if (!fileMeta.readable) continue;

        const prev = !force ? this._fileEntries.get(key) : null;
        const isDirty = force || this._dirtyPaths.has(key) || this._dirtyPaths.has(fileMeta.filePath);

        if (prev && !isDirty && prev.mtimeMs === fileMeta.mtimeMs && prev.size === fileMeta.size) {
          cachedReuseCount++;
          continue;
        }

        // Read bounded content once (binary buffer guard + sensitive guard)
        let content = '';
        let rawUtf8ForEnvKeys = '';
        let contentHash = null;
        if (isSensitivePath(fileMeta.filePath)) continue;
        try {
          const maxBytes = options.maxFileBytes || 256 * 1024;
          const fd = fs.openSync(fileMeta.absPath, 'r');
          let rawBuf;
          try {
            const readLen = Math.min(fileMeta.size || maxBytes, maxBytes);
            const buf = Buffer.allocUnsafe(Math.max(0, readLen));
            const bytesRead = readLen > 0 ? fs.readSync(fd, buf, 0, readLen, 0) : 0;
            rawBuf = buf.subarray(0, bytesRead);
          } finally {
            fs.closeSync(fd);
          }
          if (isBinaryBuffer(rawBuf)) {
            skippedAggregate.binary += 1;
            continue;
          }
          rawUtf8ForEnvKeys = rawBuf.toString('utf8');
          content = redactWorkspaceContent(rawUtf8ForEnvKeys);
          contentHash = sha256Text(content);
        } catch (_) {
          skippedAggregate.unreadable += 1;
          continue;
        }

        if (prev && prev.contentHash && prev.contentHash === contentHash && !force) {
          prev.mtimeMs = fileMeta.mtimeMs;
          prev.size = fileMeta.size;
          cachedReuseCount++;
          continue;
        }

        const language = fileMeta.language || detectDetailedLanguage(key);
        const semantics = parseFileSemantics(key, content, language);
        const signals = extractFileApiAndSignals(key, content, language);
        // Preserve `process.env.KEY` references only when redaction modified the source text
        if (content !== rawUtf8ForEnvKeys) {
          const rawEnvSignals = extractFileApiAndSignals(key, rawUtf8ForEnvKeys, language);
          if (rawEnvSignals.envVarKeys.length > signals.envVarKeys.length) {
            signals.envVarKeys = rawEnvSignals.envVarKeys;
          }
        }

        this._fileEntries.set(key, {
          filePath: key,
          size: fileMeta.size,
          mtimeMs: fileMeta.mtimeMs,
          contentHash,
          language,
          isTest: fileMeta.isTest,
          isManifest: fileMeta.isManifest,
          semantics,
          signals
        });
        reparsedCount++;
      }
    }

    // Cleanup deleted / renamed files
    let deletedCount = 0;
    for (const existingKey of Array.from(this._fileEntries.keys())) {
      if (!currentKeys.has(existingKey)) {
        this._fileEntries.delete(existingKey);
        deletedCount++;
      }
    }
    this._dirtyPaths.clear();

    // Manifest analysis per root
    const manifestResults = discovery.roots
      .filter(r => r.exists)
      .map(r => analyzeProjectManifests(r));
    const mergedManifests = this._mergeManifestResults(discovery.roots, manifestResults);

    const parsedFilesMap = new Map();
    const fileSignalsMap = new Map();
    const allFilesSet = new Set();
    for (const fm of combinedFiles) {
      allFilesSet.add(fm.filePath);
      const entry = this._fileEntries.get(fm.filePath);
      if (entry) {
        parsedFilesMap.set(fm.filePath, entry.semantics);
        fileSignalsMap.set(fm.filePath, entry.signals);
      }
    }

    const dependencyGraph = buildImportExportGraph(parsedFilesMap, mergedManifests, allFilesSet);
    const architecture = analyzeArchitectureAndFlows({
      discoveredFiles: combinedFiles,
      parsedFilesMap,
      fileSignalsMap,
      dependencyGraph,
      manifestAnalysis: mergedManifests
    });

    const knowledgeGraph = ProjectKnowledgeGraph.buildFromAnalysis({
      rootPath: this.primaryRoot,
      discovery: { files: combinedFiles, folders: combinedFolders, projects: combinedProjects },
      manifestAnalysis: mergedManifests,
      parsedFilesMap,
      dependencyGraph,
      architecture
    });

    const languageCapabilities = {};
    for (const lang of Object.keys(discovery.languageCounts)) {
      languageCapabilities[lang] = getLanguageAdapter(lang);
    }

    const limitations = [];
    if (skippedAggregate.oversized > 0) limitations.push(`${skippedAggregate.oversized} oversized file(s) skipped.`);
    if (skippedAggregate.binary > 0) limitations.push(`${skippedAggregate.binary} binary/non-source file(s) skipped.`);
    if (skippedAggregate.sensitive > 0) limitations.push(`${skippedAggregate.sensitive} sensitive file(s) (such as .env/credentials) excluded for security.`);
    if (skippedAggregate.symlinks > 0) limitations.push(`${skippedAggregate.symlinks} symbolic link entry/loop(s) skipped.`);
    if (skippedAggregate.unreadable > 0) limitations.push(`${skippedAggregate.unreadable} file(s)/directory(ies) could not be read.`);
    if (skippedAggregate.limitReached) limitations.push('Configured workspace file/size scan limit reached; some files were omitted.');
    for (const [lang, adapter] of Object.entries(languageCapabilities)) {
      if (adapter.capability === 'basic_symbol_and_import') {
        limitations.push(`${lang}: ${adapter.notes} (basic static inspection only).`);
      }
    }
    if (dependencyGraph.unresolvedReferences.length > 0) {
      limitations.push(`${dependencyGraph.unresolvedReferences.length} import/reference(s) could not be resolved statically.`);
    }

    const durationMs = Date.now() - startedAt;
    this._lastIndexStats = {
      totalDiscoveredFiles: combinedFiles.length,
      indexedFiles: this._fileEntries.size,
      reparsedCount,
      cachedReuseCount,
      deletedCount,
      durationMs
    };

    const analysis = {
      schemaVersion: INDEX_SCHEMA_VERSION,
      workspaceRoots: this.workspaceRoots.slice(),
      primaryRoot: this.primaryRoot,
      multiRoot: discovery.multiRoot,
      analyzedAt: new Date().toISOString(),
      indexStats: this._lastIndexStats,
      tree: discovery.roots.map(r => r.tree).filter(Boolean),
      files: combinedFiles.map(f => f.filePath),
      folders: combinedFolders,
      projects: mergedManifests.projects,
      isMonorepo: mergedManifests.isMonorepo,
      workspaceLinks: mergedManifests.workspaceLinks,
      languages: discovery.languageCounts,
      languageCapabilities,
      frameworks: mergedManifests.frameworks,
      configurationIssues: mergedManifests.configurationIssues,
      dependencyGraph: {
        edgeCount: dependencyGraph.edges.filter(e => e.to).length,
        packageEdgeCount: dependencyGraph.edges.filter(e => e.toPackage).length,
        edges: dependencyGraph.edges,
        circularDependencies: dependencyGraph.circularDependencies,
        unresolvedReferences: dependencyGraph.unresolvedReferences
      },
      architecture: {
        entryPoints: architecture.entryPoints,
        layers: architecture.layers,
        patterns: architecture.patterns,
        routes: architecture.routes,
        httpCalls: architecture.httpCalls,
        apiFlows: architecture.apiFlows,
        dbAccess: architecture.dbAccess,
        authSignals: architecture.authSignals,
        envVarKeys: architecture.envVarKeys
      },
      skipped: skippedAggregate,
      limitations,
      knowledgeGraph
    };

    this._latestAnalysis = analysis;
    if (this.cacheFile) {
      this._savePersistentCache();
    }
    return analysis;
  }

  /**
   * Async wrapper with duplicate-job coalescing and bounded yielding for large workspaces.
   */
  async analyzeAsync(options = {}) {
    if (this._inFlightPromise && !options.force) {
      return await this._inFlightPromise;
    }
    const run = Promise.resolve().then(() => this.analyze(options));
    this._inFlightPromise = run;
    try {
      return await run;
    } finally {
      if (this._inFlightPromise === run) {
        this._inFlightPromise = null;
      }
    }
  }

  _emptyAnalysis(startedAt) {
    const emptyGraph = new ProjectKnowledgeGraph();
    return {
      schemaVersion: INDEX_SCHEMA_VERSION,
      workspaceRoots: [],
      primaryRoot: null,
      multiRoot: false,
      analyzedAt: new Date().toISOString(),
      indexStats: { totalDiscoveredFiles: 0, indexedFiles: 0, reparsedCount: 0, cachedReuseCount: 0, deletedCount: 0, durationMs: Date.now() - startedAt },
      tree: [],
      files: [],
      folders: [],
      projects: [],
      isMonorepo: false,
      workspaceLinks: [],
      languages: {},
      languageCapabilities: {},
      frameworks: [],
      configurationIssues: [],
      dependencyGraph: { edgeCount: 0, packageEdgeCount: 0, edges: [], circularDependencies: [], unresolvedReferences: [] },
      architecture: { entryPoints: [], layers: {}, patterns: [], routes: [], httpCalls: [], apiFlows: [], dbAccess: [], authSignals: [], envVarKeys: [] },
      skipped: { sensitive: 0, gitignored: 0, ignoredDirs: 0, binary: 0, symlinks: 0, oversized: 0, unreadable: 0, limitReached: false },
      limitations: ['No workspace folder is currently open.'],
      knowledgeGraph: emptyGraph
    };
  }

  _mergeManifestResults(roots, results) {
    const projects = [];
    const internalPackageMap = new Map();
    const workspaceLinks = [];
    const frameworksMap = new Map();
    const configurationIssues = [];
    const multi = roots.filter(r => r.exists).length > 1;

    let idx = 0;
    for (const rootRes of roots) {
      if (!rootRes.exists) continue;
      const res = results[idx++];
      if (!res) continue;
      const prefix = multi ? `${path.basename(rootRes.rootPath)}/` : '';
      for (const p of res.projects || []) {
        const relDir = p.relDir === '.' ? (prefix ? prefix.slice(0, -1) : '.') : `${prefix}${p.relDir}`;
        projects.push({ ...p, relDir });
      }
      for (const [pkg, meta] of (res.internalPackageMap || new Map()).entries()) {
        internalPackageMap.set(pkg, {
          ...meta,
          relDir: meta.relDir === '.' ? (prefix ? prefix.slice(0, -1) : '.') : `${prefix}${meta.relDir}`
        });
      }
      for (const l of res.workspaceLinks || []) workspaceLinks.push(l);
      for (const fw of res.frameworks || []) frameworksMap.set(fw.name.toLowerCase(), fw);
      for (const iss of res.configurationIssues || []) configurationIssues.push(iss);
    }

    return {
      isMonorepo: projects.length > 1 || results.some(r => r.isMonorepo),
      projects,
      internalPackageMap,
      workspaceLinks,
      frameworks: Array.from(frameworksMap.values()),
      configurationIssues
    };
  }

  ensureAnalyzed(options = {}) {
    if (!this._latestAnalysis || this._dirtyPaths.size > 0 || options.force) {
      return this.analyze(options);
    }
    return this._latestAnalysis;
  }

  /**
   * Targeted evidence-based query responder + bounded context retrieval.
   * Distinguishes Observed Facts, Static Analysis, Inferences, and Unknowns/Limitations.
   */
  answerQuestion(question, options = {}) {
    const analysis = this.ensureAnalyzed(options);
    const graph = analysis.knowledgeGraph;
    const q = String(question || '').trim();
    const qLower = q.toLowerCase();

    const observedFacts = [
      `Indexed ${analysis.files.length} eligible file(s) across ${analysis.projects.length} project unit(s) (reparsed: ${analysis.indexStats.reparsedCount}, reused cache: ${analysis.indexStats.cachedReuseCount}).`
    ];
    if (analysis.frameworks.length > 0) {
      observedFacts.push(`Frameworks/libraries detected from manifests: ${analysis.frameworks.map(f => f.version ? `${f.name} (${f.version})` : f.name).join(', ')}.`);
    }
    if (Object.keys(analysis.languages).length > 0) {
      observedFacts.push(`Languages: ${Object.entries(analysis.languages).map(([k, v]) => `${k} (${v})`).join(', ')}.`);
    }

    const staticAnalysis = [];
    if (analysis.architecture.entryPoints.length > 0) {
      staticAnalysis.push(`Entry points: ${analysis.architecture.entryPoints.map(e => `${e.filePath} [${e.evidence.join(', ')}]`).join('; ')}.`);
    }
    if (analysis.dependencyGraph.edgeCount > 0) {
      staticAnalysis.push(`Import/export graph: ${analysis.dependencyGraph.edgeCount} internal module edges, ${analysis.dependencyGraph.packageEdgeCount} package references.`);
    }
    if (analysis.dependencyGraph.circularDependencies.length > 0) {
      staticAnalysis.push(`Circular dependencies detected: ${analysis.dependencyGraph.circularDependencies.map(c => c.join(' -> ')).join(' | ')}.`);
    }

    // Targeted matches from Knowledge Graph
    const connected = graph.getFeatureConnectedFiles(q, options.maxFiles || 8);
    const targetedFiles = new Set(connected.map(c => c.filePath));

    if (/\b(?:endpoint|route|api)\b/i.test(qLower) || /\/api\//i.test(qLower)) {
      const epTerm = (q.match(/(\/[A-Za-z0-9_/:.-]+)/) || [])[1] || '';
      const impls = graph.findEndpointImplementation(epTerm);
      if (impls.length > 0) {
        staticAnalysis.push(`API endpoints matched: ${impls.slice(0, 8).map(e => `${e.method} ${e.path} -> ${e.filePath}:${e.line}`).join('; ')}.`);
        impls.forEach(e => targetedFiles.add(e.filePath));
      }
      const callers = graph.findFrontendCallersForApi(epTerm);
      if (callers.length > 0) {
        staticAnalysis.push(`Frontend/API callers: ${callers.slice(0, 8).map(c => `${c.callerFile}:${c.line} -> ${c.endpoint}${c.inferred ? ' (inferred)' : ''}`).join('; ')}.`);
        callers.forEach(c => targetedFiles.add(c.callerFile));
      }
    }

    if (/\b(?:depend|import|affect|impact|use|using)\b/i.test(qLower)) {
      const explicitFile = (q.match(/\b[\w./-]+\.(?:js|jsx|ts|tsx|py|java|go|rs|cs|php|c|cpp)\b/i) || [])[0] || (connected[0] && connected[0].filePath);
      if (explicitFile) {
        const matchedKey = analysis.files.find(f => f === explicitFile || f.endsWith(`/${explicitFile}`)) || explicitFile;
        const deps = graph.getDependents(matchedKey, 3);
        if (deps.length > 0) {
          staticAnalysis.push(`Modules depending on/affected by ${matchedKey}: ${deps.slice(0, 10).map(d => `${d.filePath} (depth ${d.depth})`).join(', ')}.`);
          deps.slice(0, 6).forEach(d => targetedFiles.add(d.filePath));
        }
        const tests = graph.findTestsForFile(matchedKey);
        if (tests.length > 0) {
          staticAnalysis.push(`Related tests for ${matchedKey}: ${tests.map(t => `${t.filePath} (${t.reason})`).join(', ')}.`);
          tests.forEach(t => targetedFiles.add(t.filePath));
        }
      }
    }

    if (/\b(?:db|database|sql|model|schema|prisma|mongoose)\b/i.test(qLower) && analysis.architecture.dbAccess.length > 0) {
      staticAnalysis.push(`Database access detected at: ${analysis.architecture.dbAccess.slice(0, 8).map(d => `${d.filePath}:${d.line} (${d.pattern})`).join('; ')}.`);
      analysis.architecture.dbAccess.forEach(d => targetedFiles.add(d.filePath));
    }

    if (/\b(?:auth|login|jwt|token|oauth|session)\b/i.test(qLower) && analysis.architecture.authSignals.length > 0) {
      staticAnalysis.push(`Authentication indicators: ${analysis.architecture.authSignals.slice(0, 8).map(a => `${a.filePath}:${a.line} (${a.indicator})`).join('; ')}.`);
      analysis.architecture.authSignals.forEach(a => targetedFiles.add(a.filePath));
    }

    if (analysis.architecture.apiFlows.length > 0) {
      for (const flow of analysis.architecture.apiFlows.slice(0, 6)) {
        const callerText = flow.callers.length > 0
          ? `${flow.callers.map(c => c.apiClientFile).join(', ')} -> `
          : '';
        const backendChain = [flow.routeFile, ...flow.controllers, ...flow.services, ...flow.dataAccess].filter(Boolean).join(' -> ');
        staticAnalysis.push(`Flow [${flow.status}]: ${callerText}${flow.method} ${flow.endpoint} (${backendChain}).`);
      }
    }

    const inferences = [];
    for (const pat of analysis.architecture.patterns) {
      inferences.push(`${pat.name} [${pat.status}, confidence ${pat.confidence}]: ${pat.evidence.join('; ')}`);
    }
    if (analysis.configurationIssues.length > 0) {
      inferences.push(...analysis.configurationIssues.map(c => `Configuration note (${c.project}): ${c.issue}`));
    }

    // Bounded targeted excerpts
    const maxChars = Number.isFinite(options.maxContextChars) ? options.maxContextChars : 8000;
    const relevantExcerpts = [];
    let usedChars = 0;
    const candidateList = Array.from(targetedFiles).slice(0, options.maxFiles || 8);
    if (candidateList.length === 0) {
      for (const ep of analysis.architecture.entryPoints.slice(0, 3)) candidateList.push(ep.filePath);
    }

    for (const rel of candidateList) {
      if (usedChars >= maxChars) break;
      const entry = this._fileEntries.get(rel);
      const rootForEntry = analysis.files.length > 0 ? this._findRootForKey(rel) : this.primaryRoot;
      const relInsideRoot = this.workspaceRoots.length > 1 && rootForEntry
        ? rel.replace(new RegExp(`^${path.basename(rootForEntry).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/`), '')
        : rel;
      if (!rootForEntry) continue;
      try {
        const rd = readWorkspaceFile(rootForEntry, relInsideRoot, { maxBytes: Math.min(2500, maxChars - usedChars) });
        usedChars += rd.content.length;
        relevantExcerpts.push({
          filePath: rel,
          language: entry ? entry.language : detectDetailedLanguage(rel),
          symbols: entry && entry.semantics ? entry.semantics.symbols.slice(0, 20) : [],
          content: rd.content,
          truncated: rd.truncated
        });
      } catch (_) {}
    }

    const reportMarkdown = [
      '## Project Understanding Report',
      '',
      '### Observed Facts',
      ...observedFacts.map(x => `- ${x}`),
      '',
      '### Static Analysis Results',
      ...(staticAnalysis.length > 0 ? staticAnalysis.map(x => `- ${x}`) : ['- No static code relationships matched this workspace/query.']),
      '',
      '### Inferences & Architecture Patterns',
      ...(inferences.length > 0 ? inferences.map(x => `- ${x}`) : ['- Insufficient evidence to classify an architectural pattern confidently.']),
      '',
      '### Unknowns & Analysis Limitations',
      ...(analysis.limitations.length > 0 ? analysis.limitations.map(x => `- ${x}`) : ['- All eligible text files within scan limits were analyzed cleanly.'])
    ].join('\n');

    return {
      question: q,
      observedFacts,
      staticAnalysis,
      inferences,
      limitations: analysis.limitations,
      relevantFiles: relevantExcerpts,
      analysisSummary: {
        totalFiles: analysis.files.length,
        projects: analysis.projects.length,
        frameworks: analysis.frameworks,
        entryPoints: analysis.architecture.entryPoints,
        apiFlowsCount: analysis.architecture.apiFlows.length
      },
      reportMarkdown
    };
  }

  _findRootForKey(key) {
    if (this.workspaceRoots.length <= 1) return this.primaryRoot;
    const prefix = key.split('/')[0];
    return this.workspaceRoots.find(r => path.basename(r) === prefix) || this.primaryRoot;
  }
}

module.exports = {
  ProjectUnderstandingEngine
};
