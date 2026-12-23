'use strict';

/**
 * Unified Queryable Project Knowledge Graph for Laven Stage 07.
 * Integrates projects, folders, files, packages, frameworks, symbols,
 * endpoints, env var keys, imports, test links, and API/data-flow edges.
 */

const path = require('path');

class ProjectKnowledgeGraph {
  constructor() {
    this.nodes = new Map(); // nodeId -> { id, type, label, data }
    this.edges = []; // { from, to, type, evidence, inferred, confidence }
    this._adjByType = new Map(); // from -> Array<edge>
    this._revByType = new Map(); // to -> Array<edge>
  }

  addNode(id, type, label, data = {}) {
    if (!id) return;
    if (!this.nodes.has(id)) {
      this.nodes.set(id, { id, type, label: label || id, data });
    } else {
      const existing = this.nodes.get(id);
      existing.data = { ...existing.data, ...data };
    }
  }

  addEdge(from, to, type, meta = {}) {
    if (!from || !to || !type) return;
    const edge = {
      from,
      to,
      type,
      evidence: meta.evidence || null,
      line: meta.line || null,
      inferred: Boolean(meta.inferred),
      confidence: Number.isFinite(meta.confidence) ? meta.confidence : 0.9
    };
    this.edges.push(edge);
    if (!this._adjByType.has(from)) this._adjByType.set(from, []);
    if (!this._revByType.has(to)) this._revByType.set(to, []);
    this._adjByType.get(from).push(edge);
    this._revByType.get(to).push(edge);
  }

  static buildFromAnalysis({
    rootPath,
    discovery,
    manifestAnalysis,
    parsedFilesMap,
    dependencyGraph,
    architecture
  }) {
    const graph = new ProjectKnowledgeGraph();

    // 1. Project & folder nodes
    for (const proj of (manifestAnalysis && manifestAnalysis.projects) || []) {
      const projId = `project:${proj.relDir}`;
      graph.addNode(projId, 'project', proj.name || proj.relDir, {
        relDir: proj.relDir,
        manifests: (proj.manifests || []).map(m => m.manifestFile).filter(Boolean)
      });
      for (const m of proj.manifests || []) {
        for (const fw of m.frameworks || []) {
          const fwId = `framework:${fw.name}`;
          graph.addNode(fwId, 'framework', fw.name, { package: fw.package, version: fw.version });
          graph.addEdge(projId, fwId, 'USES_FRAMEWORK', { evidence: m.manifestFile, confidence: 0.95 });
        }
        for (const dep of Object.keys(m.dependencies || {})) {
          const pkgId = `package:${dep}`;
          graph.addNode(pkgId, 'package', dep, { ecosystem: m.ecosystem, version: m.dependencies[dep] });
          graph.addEdge(projId, pkgId, 'DEPENDS_ON', { evidence: m.manifestFile, confidence: 0.98 });
        }
      }
    }

    for (const link of (manifestAnalysis && manifestAnalysis.workspaceLinks) || []) {
      graph.addEdge(`project:${link.fromProject}`, `project:${link.toProject}`, 'WORKSPACE_DEPENDS_ON', {
        evidence: `${link.packageName}@${link.versionSpec}`,
        confidence: 0.98
      });
    }

    for (const folder of (discovery && discovery.folders) || []) {
      graph.addNode(`folder:${folder.path}`, 'folder', folder.path, { role: folder.role });
    }

    // 2. File & symbol nodes
    for (const fileMeta of (discovery && discovery.files) || []) {
      const fileId = `file:${fileMeta.filePath}`;
      const roleInfo = architecture.fileRolesMap.get(fileMeta.filePath) || { roles: [] };
      const sem = parsedFilesMap.get(fileMeta.filePath);
      graph.addNode(fileId, 'file', fileMeta.filePath, {
        language: fileMeta.language,
        isTest: fileMeta.isTest,
        isManifest: fileMeta.isManifest,
        roles: roleInfo.roles,
        symbols: sem ? sem.symbols.map(s => s.name) : [],
        exports: sem ? sem.exports.map(e => e.name) : []
      });

      const parentDir = path.posix.dirname(fileMeta.filePath);
      if (parentDir && parentDir !== '.') {
        graph.addEdge(fileId, `folder:${parentDir}`, 'BELONGS_TO', { confidence: 1 });
      }
      if (roleInfo.roles.includes('entry_point')) {
        graph.addEdge('project:.', fileId, 'ENTRY_POINT', { evidence: roleInfo.evidence.join('; '), confidence: 0.95 });
      }
      if (sem) {
        for (const sym of (sem.symbols || []).slice(0, 40)) {
          const symId = `symbol:${fileMeta.filePath}#${sym.name}`;
          graph.addNode(symId, 'symbol', sym.name, { kind: sym.kind, filePath: fileMeta.filePath, line: sym.line });
          graph.addEdge(fileId, symId, 'DECLARES_SYMBOL', { line: sym.line, confidence: 0.95 });
        }
      }
    }

    // 3. Import edges & test links
    for (const edge of (dependencyGraph && dependencyGraph.edges) || []) {
      if (edge.to) {
        const fromMeta = parsedFilesMap.get(edge.from);
        const isFromTest = fromMeta && (discovery.files.find(f => f.filePath === edge.from)?.isTest);
        graph.addEdge(`file:${edge.from}`, `file:${edge.to}`, isFromTest ? 'TESTS' : 'IMPORTS', {
          evidence: edge.specifier,
          line: edge.line,
          confidence: edge.confidence
        });
        if (isFromTest) {
          graph.addEdge(`file:${edge.from}`, `file:${edge.to}`, 'IMPORTS', {
            evidence: edge.specifier,
            line: edge.line,
            confidence: edge.confidence
          });
        }
      } else if (edge.toPackage) {
        const pkgId = `package:${edge.toPackage}`;
        graph.addNode(pkgId, 'package', edge.toPackage);
        graph.addEdge(`file:${edge.from}`, pkgId, 'IMPORTS_PACKAGE', {
          evidence: edge.specifier,
          line: edge.line,
          confidence: edge.confidence
        });
      }
    }

    // 4. API endpoint, frontend caller, controller/service/DB edges
    for (const flow of (architecture && architecture.apiFlows) || []) {
      const epId = `endpoint:${flow.method} ${flow.endpoint}`;
      graph.addNode(epId, 'endpoint', `${flow.method} ${flow.endpoint}`, {
        method: flow.method,
        path: flow.endpoint,
        framework: flow.framework,
        routeFile: flow.routeFile,
        routeLine: flow.routeLine
      });
      graph.addEdge(`file:${flow.routeFile}`, epId, 'IMPLEMENTS_ENDPOINT', {
        evidence: `${flow.routeFile}:${flow.routeLine}`,
        line: flow.routeLine,
        confidence: 0.96
      });
      for (const caller of flow.callers || []) {
        graph.addEdge(`file:${caller.apiClientFile}`, epId, 'CALLS_API', {
          evidence: `${caller.apiClientFile}:${caller.line} -> ${caller.calledPath}`,
          line: caller.line,
          inferred: caller.inferred,
          confidence: caller.confidence
        });
        for (const comp of caller.frontendComponents || []) {
          graph.addEdge(`file:${comp}`, `file:${caller.apiClientFile}`, 'USES_COMPONENT', {
            evidence: 'Frontend component imports API client',
            confidence: 0.92
          });
          graph.addEdge(`file:${comp}`, epId, 'CALLS_API', {
            evidence: `${comp} -> ${caller.apiClientFile}:${caller.line}`,
            inferred: true,
            confidence: Math.min(0.9, caller.confidence)
          });
        }
      }
      for (const dbFile of flow.dataAccess || []) {
        graph.addEdge(epId, `file:${dbFile}`, 'READS_DB', {
          evidence: `Reachable from ${flow.routeFile}`,
          confidence: 0.85
        });
      }
    }

    // 5. Env var keys (name only)
    for (const envItem of (architecture && architecture.envVarKeys) || []) {
      const envId = `env:${envItem.name}`;
      graph.addNode(envId, 'env_var', envItem.name);
      graph.addEdge(`file:${envItem.filePath}`, envId, 'REFERENCES_ENV', {
        line: envItem.line,
        evidence: `${envItem.filePath}:${envItem.line}`,
        confidence: 0.98
      });
    }

    graph.rootPath = rootPath;
    return graph;
  }

  _normalizeFileId(filePath) {
    const clean = String(filePath || '').replace(/\\/g, '/').replace(/^file:/, '').replace(/^\.\//, '');
    return `file:${clean}`;
  }

  /** Which files directly import / depend on this module? */
  getImporters(filePath) {
    const targetId = this._normalizeFileId(filePath);
    const rev = this._revByType.get(targetId) || [];
    const seen = new Set();
    const out = [];
    for (const e of rev) {
      if ((e.type === 'IMPORTS' || e.type === 'TESTS') && e.from.startsWith('file:')) {
        const f = e.from.slice(5);
        if (!seen.has(f)) {
          seen.add(f);
          out.push({ filePath: f, line: e.line, evidence: e.evidence });
        }
      }
    }
    return out;
  }

  /** Alias for transitive + direct dependents ("Which files depend on this module?") */
  getDependents(filePath, maxDepth = 4) {
    return this.getImpactRadius(filePath, maxDepth);
  }

  /** Which modules may be affected if this file changes? (BFS over reverse edges) */
  getImpactRadius(filePath, maxDepth = 4) {
    const startId = this._normalizeFileId(filePath);
    const visited = new Set([startId]);
    const queue = [{ id: startId, depth: 0 }];
    const impacted = [];

    while (queue.length > 0) {
      const cur = queue.shift();
      if (cur.depth >= maxDepth) continue;
      const rev = this._revByType.get(cur.id) || [];
      for (const e of rev) {
        if (!e.from.startsWith('file:') || visited.has(e.from)) continue;
        visited.add(e.from);
        impacted.push({
          filePath: e.from.slice(5),
          depth: cur.depth + 1,
          relation: e.type,
          evidence: e.evidence
        });
        queue.push({ id: e.from, depth: cur.depth + 1 });
      }
    }
    return impacted;
  }

  /** Where is this API endpoint implemented? */
  findEndpointImplementation(endpointQuery) {
    const q = String(endpointQuery || '').trim().toLowerCase();
    const matches = [];
    for (const node of this.nodes.values()) {
      if (node.type !== 'endpoint') continue;
      const pathLower = String(node.data.path || '').toLowerCase();
      const labelLower = String(node.label || '').toLowerCase();
      if (!q || pathLower.includes(q) || labelLower.includes(q)) {
        matches.push({
          endpoint: node.label,
          method: node.data.method,
          path: node.data.path,
          framework: node.data.framework,
          filePath: node.data.routeFile,
          line: node.data.routeLine
        });
      }
    }
    return matches;
  }

  /** Which tests cover this component/module? */
  findTestsForFile(filePath) {
    const clean = String(filePath || '').replace(/\\/g, '/').replace(/^\/+/, '');
    const targetId = this._normalizeFileId(clean);
    const baseName = path.posix.basename(clean).replace(/\.[^.]+$/, '').toLowerCase();
    const results = new Map();

    for (const e of this._revByType.get(targetId) || []) {
      if (e.from.startsWith('file:')) {
        const node = this.nodes.get(e.from);
        if (node && node.data && node.data.isTest) {
          results.set(node.label, { filePath: node.label, reason: 'Direct import from test', confidence: 0.96, line: e.line });
        }
      }
    }
    // Check 2-hop test imports + test naming conventions
    for (const imp of this.getImpactRadius(clean, 2)) {
      const node = this.nodes.get(`file:${imp.filePath}`);
      if (node && node.data && node.data.isTest && !results.has(imp.filePath)) {
        results.set(imp.filePath, { filePath: imp.filePath, reason: `Transitive test dependency (depth ${imp.depth})`, confidence: 0.85 });
      }
    }
    for (const node of this.nodes.values()) {
      if (node.type === 'file' && node.data && node.data.isTest && !results.has(node.label)) {
        const testBase = path.posix.basename(node.label, path.posix.extname(node.label)).toLowerCase();
        if (baseName.length >= 2) {
          const escapedBase = baseName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const tokenRx = new RegExp(`(?:^|[._-])${escapedBase}(?:[._-]|$)`, 'i');
          if (testBase === `${baseName}.test` || testBase === `${baseName}.spec` || testBase === `test_${baseName}` || testBase === `${baseName}_test` || tokenRx.test(testBase)) {
            results.set(node.label, { filePath: node.label, reason: 'Matching test filename convention (inferred)', confidence: 0.7 });
          }
        }
      }
    }
    return Array.from(results.values());
  }

  /** Which frontend component/client calls this backend API? */
  findFrontendCallersForApi(endpointQuery) {
    const q = String(endpointQuery || '').trim().toLowerCase();
    const results = [];
    for (const edge of this.edges) {
      if (edge.type !== 'CALLS_API') continue;
      const epNode = this.nodes.get(edge.to);
      if (!epNode) continue;
      const epPath = String(epNode.data.path || '').toLowerCase();
      if (!q || epPath.includes(q) || epNode.label.toLowerCase().includes(q)) {
        results.push({
          callerFile: edge.from.replace(/^file:/, ''),
          endpoint: epNode.label,
          line: edge.line,
          inferred: edge.inferred,
          evidence: edge.evidence
        });
      }
    }
    return results;
  }

  /** What files are connected to this feature/topic? */
  getFeatureConnectedFiles(topicOrQuery, limit = 15) {
    const tokens = String(topicOrQuery || '')
      .toLowerCase()
      .split(/[^a-z0-9_]+/)
      .filter(t => t.length >= 3);
    const seedScores = new Map();

    for (const node of this.nodes.values()) {
      if (node.type !== 'file') continue;
      const f = node.label;
      const lower = f.toLowerCase();
      let score = 0;
      for (const tok of tokens) {
        if (lower.includes(tok)) score += 30;
        if ((node.data.symbols || []).some(s => s.toLowerCase().includes(tok))) score += 25;
        if ((node.data.roles || []).some(r => r.toLowerCase().includes(tok))) score += 15;
      }
      if (score > 0) seedScores.set(f, score);
    }

    // Expand 1 hop across imports/importers/endpoints/tests for top seeds
    const topSeeds = Array.from(seedScores.entries()).sort((a, b) => b[1] - a[1]).slice(0, 6);
    for (const [seedFile, baseScore] of topSeeds) {
      const seedId = `file:${seedFile}`;
      for (const e of this._adjByType.get(seedId) || []) {
        if (e.to.startsWith('file:')) {
          const target = e.to.slice(5);
          seedScores.set(target, Math.max(seedScores.get(target) || 0, Math.round(baseScore * 0.6)));
        }
      }
      for (const e of this._revByType.get(seedId) || []) {
        if (e.from.startsWith('file:')) {
          const caller = e.from.slice(5);
          seedScores.set(caller, Math.max(seedScores.get(caller) || 0, Math.round(baseScore * 0.65)));
        }
      }
    }

    return Array.from(seedScores.entries())
      .map(([filePath, score]) => {
        const node = this.nodes.get(`file:${filePath}`);
        return {
          filePath,
          score,
          roles: (node && node.data && node.data.roles) || [],
          language: (node && node.data && node.data.language) || 'text'
        };
      })
      .sort((a, b) => (b.score - a.score) || a.filePath.localeCompare(b.filePath))
      .slice(0, limit);
  }

  getStats() {
    const nodeCounts = {};
    for (const n of this.nodes.values()) {
      nodeCounts[n.type] = (nodeCounts[n.type] || 0) + 1;
    }
    return {
      totalNodes: this.nodes.size,
      totalEdges: this.edges.length,
      nodeCounts
    };
  }
}

module.exports = {
  ProjectKnowledgeGraph
};
