'use strict';

/**
 * Stage 08 Cross-File Execution Path Tracer.
 * Reuses Stage 07 ProjectUnderstandingEngine & ProjectKnowledgeGraph to trace
 * forward (callees/imports/DB) and backward (callers/routes/UI) without
 * unbounded scanning, circular infinite loops, or secret leakage.
 */

const fs = require('fs');
const path = require('path');
const { fileTools, isSensitivePath } = require('../tools/fileTools');
const { searchTools } = require('../tools/searchTools');
const { ProjectUnderstandingEngine } = require('../understanding/projectUnderstandingEngine');

const DEFAULT_MAX_TRACE_FILES = 12;
const DEFAULT_MAX_FILE_BYTES = 8000;
const DEFAULT_MAX_TOTAL_BYTES = 48000;
const DEFAULT_MAX_HOPS = 3;

function checkAbort(signal) {
  if (signal && signal.aborted) {
    const err = new Error('Bug investigation trace was cancelled.');
    err.name = 'AbortError';
    err.code = 'INVESTIGATION_CANCELLED';
    throw err;
  }
}

function lineNumberAt(text, index) {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) line++;
  }
  return line;
}

function extractFileBehaviorSignals(filePath, content) {
  const lines = String(content || '').split(/\r?\n/);
  const functions = [];
  const asyncOps = [];
  const errorHandling = [];
  const stateMutations = [];
  const listeners = [];
  const configDeps = [];
  const throwSites = [];

  for (let i = 0; i < lines.length; i++) {
    const lineNum = i + 1;
    const line = lines[i];

    const fnM = line.match(/(?:async\s+)?(?:function\s+([A-Za-z_$][\w$]*)|def\s+([A-Za-z_][\w]*)|(?:const|let|var|exports\.)\s*([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function|\([^)]*\)\s*=>))/);
    if (fnM) {
      functions.push({ name: fnM[1] || fnM[2] || fnM[3], line: lineNum });
    }

    if (/\b(?:async|await|Promise|new\s+Promise|\.then\s*\()\b/.test(line)) {
      asyncOps.push({ line: lineNum, preview: line.trim().slice(0, 140) });
    }
    if (/\b(?:try\s*\{|catch\s*\(|except\b|\.catch\s*\(|throw\s+|raise\s+)\b/.test(line)) {
      errorHandling.push({ line: lineNum, preview: line.trim().slice(0, 140) });
    }
    if (/\b(?:throw\s+|raise\s+)/.test(line)) {
      throwSites.push({ line: lineNum, preview: line.trim().slice(0, 140) });
    }
    if (/\b(?:onDid[A-Z]\w*|addEventListener|\.on\s*\(|emit\s*\()/.test(line)) {
      listeners.push({ line: lineNum, preview: line.trim().slice(0, 140) });
    }
    if (/\b(?:this\.[A-Za-z_]\w*\s*=|state\[|\bstate\.[A-Za-z_]\w*\s*=|\bsetState\b)/.test(line)) {
      stateMutations.push({ line: lineNum, preview: line.trim().slice(0, 140) });
    }
    const envM = line.match(/process\.env\.([A-Z][A-Z0-9_]*)|os\.(?:getenv|environ\.get)\(\s*['"]([A-Z][A-Z0-9_]*)['"]/);
    if (envM) {
      configDeps.push({ key: envM[1] || envM[2], line: lineNum });
    }
  }

  return {
    filePath,
    lineCount: lines.length,
    functions: functions.slice(0, 30),
    asyncOps: asyncOps.slice(0, 15),
    errorHandling: errorHandling.slice(0, 15),
    throwSites: throwSites.slice(0, 10),
    stateMutations: stateMutations.slice(0, 15),
    listeners: listeners.slice(0, 10),
    configDeps: configDeps.slice(0, 10)
  };
}

function matchWorkspaceFile(candidate, allFiles) {
  const clean = String(candidate || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!clean) return null;
  if (allFiles.includes(clean)) return clean;
  const suffixMatches = allFiles.filter(f => f === clean || f.endsWith(`/${clean}`) || clean.endsWith(`/${f}`));
  if (suffixMatches.length === 1) return suffixMatches[0];
  const base = path.posix.basename(clean).toLowerCase();
  const baseMatches = allFiles.filter(f => path.posix.basename(f).toLowerCase() === base);
  return baseMatches.length === 1 ? baseMatches[0] : (suffixMatches[0] || null);
}

/**
 * Trace relevant cross-file execution paths forward and backward from parsed bug seeds.
 */
function traceBugExecutionPath({
  workspaceRoot,
  workspaceRoots = null,
  parsedBug,
  projectEngine = null,
  projectUnderstanding = null,
  signal = null,
  maxFiles = DEFAULT_MAX_TRACE_FILES,
  maxBytesPerFile = DEFAULT_MAX_FILE_BYTES,
  maxTotalBytes = DEFAULT_MAX_TOTAL_BYTES,
  maxHops = DEFAULT_MAX_HOPS
}) {
  checkAbort(signal);

  if (!workspaceRoot || !fs.existsSync(workspaceRoot)) {
    return {
      workspaceRoot: workspaceRoot || null,
      analysis: null,
      seedFiles: [],
      executionPath: [],
      inspectedFiles: [],
      fileSignals: new Map(),
      searchHits: [],
      missingFiles: parsedBug ? parsedBug.mentionedFiles.slice() : [],
      unreadableFiles: [],
      circularDependencies: [],
      unresolvedReferences: [],
      limitReached: false
    };
  }

  // Reuse Stage 07 ProjectUnderstandingEngine without unnecessary full rescans
  const engine = projectEngine || new ProjectUnderstandingEngine(
    Array.isArray(workspaceRoots) && workspaceRoots.length > 0 ? workspaceRoots : workspaceRoot
  );
  const analysis = projectUnderstanding || engine.ensureAnalyzed({ signal });
  const allFiles = analysis.files || [];
  const kg = analysis.knowledgeGraph;

  const missingFiles = [];
  const unreadableFiles = [];
  const seedScores = new Map();
  const addSeed = (file, score, reason) => {
    if (!file) return;
    const prev = seedScores.get(file);
    if (!prev || score > prev.score) {
      seedScores.set(file, { filePath: file, score, reason: prev ? `${prev.reason}; ${reason}` : reason });
    }
  };

  // 1. Seed from stack frames & explicitly mentioned files
  for (const frame of parsedBug.stackFrames || []) {
    const matched = matchWorkspaceFile(frame.file, allFiles);
    if (matched) {
      addSeed(matched, 120, `Stack frame line ${frame.line || '?'}`);
    } else if (frame.file && !isSensitivePath(frame.file)) {
      missingFiles.push(frame.file);
    }
  }
  for (const mf of parsedBug.mentionedFiles || []) {
    const matched = matchWorkspaceFile(mf, allFiles);
    if (matched) {
      addSeed(matched, 100, 'Explicitly mentioned in bug report');
    } else if (!missingFiles.includes(mf)) {
      missingFiles.push(mf);
    }
  }

  // 2. Seed from API endpoints
  for (const ep of parsedBug.mentionedEndpoints || []) {
    for (const impl of kg.findEndpointImplementation(ep)) {
      addSeed(impl.filePath, 95, `Implements endpoint ${impl.method} ${impl.path}`);
    }
    for (const caller of kg.findFrontendCallersForApi(ep)) {
      addSeed(caller.callerFile, 80, `Calls endpoint ${caller.endpoint}`);
    }
  }

  // 3. Seed from Knowledge Graph feature/symbol relevance
  const featureQuery = [
    ...(parsedBug.mentionedSymbols || []),
    ...(parsedBug.featureKeywords || []),
    ...(parsedBug.errorMessages || []).map(e => e.type)
  ].join(' ');
  if (featureQuery.trim()) {
    for (const hit of kg.getFeatureConnectedFiles(featureQuery, 8)) {
      addSeed(hit.filePath, Math.min(85, hit.score + 25), 'Knowledge graph symbol/feature match');
    }
  }

  // 4. Bounded text search for symbols & error message snippets
  const searchHits = [];
  const searchTerms = Array.from(new Set([
    ...(parsedBug.mentionedSymbols || []),
    ...(parsedBug.featureKeywords || []).filter(w => w.length >= 4)
  ])).slice(0, 5);

  for (const term of searchTerms) {
    checkAbort(signal);
    const hits = searchTools.searchWorkspaceText(workspaceRoot, term, {
      maxMatches: 6,
      maxFiles: 100,
      signal
    });
    for (const h of hits) {
      searchHits.push(h);
      addSeed(h.filePath, 65, `Matches "${term}" at line ${h.line}`);
    }
  }

  // 5. Also include entry points if seeds are sparse
  if (seedScores.size === 0) {
    for (const ep of (analysis.architecture && analysis.architecture.entryPoints) || []) {
      addSeed(ep.filePath, 50, 'Application entry point');
    }
  }

  // 6. Bidirectional BFS over Stage 07 dependency & API edges (circular-safe)
  const forwardAdj = new Map();
  const backwardAdj = new Map();
  const pushEdge = (map, from, to, meta) => {
    if (!map.has(from)) map.set(from, []);
    map.get(from).push({ target: to, ...meta });
  };
  for (const edge of (analysis.dependencyGraph && analysis.dependencyGraph.edges) || []) {
    if (edge.from && edge.to) {
      pushEdge(forwardAdj, edge.from, edge.to, { relation: edge.type || 'imports', line: edge.line });
      pushEdge(backwardAdj, edge.to, edge.from, { relation: `imported_by`, line: edge.line });
    }
  }
  for (const flow of (analysis.architecture && analysis.architecture.apiFlows) || []) {
    for (const caller of flow.callers || []) {
      pushEdge(forwardAdj, caller.apiClientFile, flow.routeFile, { relation: `calls_${flow.method}_${flow.endpoint}`, line: caller.line });
      pushEdge(backwardAdj, flow.routeFile, caller.apiClientFile, { relation: `called_by_${flow.method}_${flow.endpoint}`, line: caller.line });
      for (const comp of caller.frontendComponents || []) {
        pushEdge(backwardAdj, caller.apiClientFile, comp, { relation: 'ui_component', line: null });
      }
    }
  }

  const seedList = Array.from(seedScores.values()).sort((a, b) => b.score - a.score);
  const visited = new Map(); // filePath -> { filePath, hop, direction, via, relation }
  const executionPath = [];
  const primarySeeds = seedList.filter(s => s.score >= 100);
  const initialSeeds = (primarySeeds.length > 0 ? primarySeeds : seedList).slice(0, 5);
  const fallbackSeeds = primarySeeds.length > 0
    ? seedList.slice(0, 5).filter(s => !initialSeeds.some(p => p.filePath === s.filePath))
    : [];
  const queue = [];

  const seedBatchIntoQueue = (batch) => {
    for (const seed of batch) {
      if (!visited.has(seed.filePath) && visited.size < maxFiles) {
        const node = { filePath: seed.filePath, hop: 0, direction: 'seed', via: null, relation: seed.reason };
        visited.set(seed.filePath, node);
        executionPath.push(node);
        queue.push({ filePath: seed.filePath, hop: 0 });
      }
    }
  };

  seedBatchIntoQueue(initialSeeds);

  let limitReached = false;
  const runBfsQueue = () => {
    while (queue.length > 0) {
      checkAbort(signal);
      if (visited.size >= maxFiles) {
        limitReached = true;
        break;
      }
      const cur = queue.shift();
      if (cur.hop >= maxHops) continue;

      // Prioritize forward callees then backward callers
      const neighbors = [
        ...(forwardAdj.get(cur.filePath) || []).map(n => ({ ...n, direction: 'forward' })),
        ...(backwardAdj.get(cur.filePath) || []).map(n => ({ ...n, direction: 'backward' }))
      ];
      for (const nb of neighbors) {
        if (visited.size >= maxFiles) {
          limitReached = true;
          break;
        }
        if (visited.has(nb.target) || isSensitivePath(nb.target)) continue;
        const entry = {
          filePath: nb.target,
          hop: cur.hop + 1,
          direction: nb.direction,
          via: cur.filePath,
          relation: nb.relation,
          line: nb.line || null
        };
        visited.set(nb.target, entry);
        executionPath.push(entry);
        queue.push({ filePath: nb.target, hop: cur.hop + 1 });
      }
    }
  };

  runBfsQueue();
  if (!limitReached && fallbackSeeds.length > 0) {
    seedBatchIntoQueue(fallbackSeeds);
    runBfsQueue();
  }

  // 7. Bounded safe file reads + behavior extraction
  const inspectedFiles = [];
  const fileSignals = new Map();
  let totalReadBytes = 0;

  for (const node of executionPath) {
    checkAbort(signal);
    if (totalReadBytes >= maxTotalBytes) {
      limitReached = true;
      break;
    }
    try {
      const rd = fileTools.readWorkspaceFile(workspaceRoot, node.filePath, {
        maxBytes: Math.min(maxBytesPerFile, Math.max(512, maxTotalBytes - totalReadBytes)),
        signal
      });
      totalReadBytes += rd.content.length;
      inspectedFiles.push(rd);
      fileSignals.set(node.filePath, extractFileBehaviorSignals(node.filePath, rd.content));
    } catch (err) {
      unreadableFiles.push({ filePath: node.filePath, reason: err.code || err.message });
    }
  }

  return {
    workspaceRoot,
    analysis,
    seedFiles: seedList,
    executionPath,
    inspectedFiles,
    fileSignals,
    searchHits: searchHits.slice(0, 25),
    missingFiles: Array.from(new Set(missingFiles)),
    unreadableFiles,
    circularDependencies: (analysis.dependencyGraph && analysis.dependencyGraph.circularDependencies) || [],
    unresolvedReferences: (analysis.dependencyGraph && analysis.dependencyGraph.unresolvedReferences) || [],
    limitReached
  };
}

module.exports = {
  traceBugExecutionPath,
  extractFileBehaviorSignals,
  lineNumberAt
};
