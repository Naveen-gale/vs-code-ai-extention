'use strict';

/**
 * Stage 10 — Automatic Test Discovery & Test Planning.
 * Discovers real test frameworks, scripts, and test files configured in the workspace
 * without inventing commands, installing packages, or reading sensitive/ignored files.
 */

const fs = require('fs');
const path = require('path');
const { isSensitivePath } = require('../tools/fileTools');
const { ProjectUnderstandingEngine } = require('../understanding/projectUnderstandingEngine');

const SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'out', 'coverage',
  '.next', '.nuxt', '.vite', '__pycache__', '.pytest_cache', '.venv', 'venv', 'target'
]);

const TEST_DIR_NAMES = new Set(['test', 'tests', '__tests__', 'spec', 'specs']);
const SUSPICIOUS_SCRIPT_RX = /\b(?:rm\s+-rf|del\s+\/[sfq]|curl\s+[^|]+\|\s*(?:sh|bash)|wget\s+[^|]+\|\s*(?:sh|bash)|powershell\s+.*-enc|format\s+[a-z]:)\b/i;

function normalizeRel(p) {
  return String(p || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function safeReadJson(absPath) {
  try {
    if (!fs.existsSync(absPath)) return null;
    const raw = fs.readFileSync(absPath, 'utf8');
    if (raw.length > 256 * 1024) return null;
    return JSON.parse(raw);
  } catch (_) {
    return null;
  }
}

function safeReadText(absPath, maxBytes = 64 * 1024) {
  try {
    if (!fs.existsSync(absPath)) return '';
    const stat = fs.statSync(absPath);
    if (!stat.isFile() || stat.size > maxBytes) return '';
    return fs.readFileSync(absPath, 'utf8');
  } catch (_) {
    return '';
  }
}

function isTestFilePath(relPath) {
  const norm = normalizeRel(relPath).toLowerCase();
  const base = path.posix.basename(norm);
  const segs = norm.split('/');
  if (segs.some(s => TEST_DIR_NAMES.has(s)) && /\.(?:js|cjs|mjs|ts|tsx|jsx|py)$/.test(base)) {
    return true;
  }
  return (
    /(?:^|[._-])(?:test|spec)\.(?:js|cjs|mjs|ts|tsx|jsx)$/.test(base) ||
    /^test_.+\.py$/.test(base) ||
    /_test\.py$/.test(base) ||
    base === 'tests.py'
  );
}

function isPythonFileWithTests(absPath, relPath) {
  const segs = normalizeRel(relPath).toLowerCase().split('/');
  if (segs.some(s => TEST_DIR_NAMES.has(s))) return true;
  const txt = safeReadText(absPath, 16 * 1024);
  return /\b(?:import\s+(?:unittest|pytest)|from\s+(?:unittest|pytest)\b|unittest\.TestCase)\b|(?:^|\r?\n)\s*(?:def\s+test_|class\s+Test[A-Z0-9_])/.test(txt);
}

function walkTestFiles(workspaceRoot, maxEntries = 600) {
  const testFiles = [];
  const sourceFiles = [];
  let visited = 0;

  function walk(dir) {
    if (visited >= maxEntries) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (_) {
      return;
    }
    for (const entry of entries) {
      if (visited >= maxEntries) break;
      if (entry.isSymbolicLink && entry.isSymbolicLink()) continue;
      const abs = path.join(dir, entry.name);
      const rel = normalizeRel(path.relative(workspaceRoot, abs));
      if (!rel || isSensitivePath(rel)) continue;
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        walk(abs);
      } else if (entry.isFile()) {
        visited++;
        const isPy = entry.name.toLowerCase().endsWith('.py');
        if (isTestFilePath(rel) && (!isPy || isPythonFileWithTests(abs, rel))) {
          testFiles.push(rel);
        } else if (/\.(?:js|cjs|mjs|ts|tsx|jsx|py|java|go|rs)$/.test(entry.name)) {
          sourceFiles.push(rel);
        }
      }
    }
  }

  walk(workspaceRoot);
  return { testFiles, sourceFiles };
}

function detectJsFramework(pkg, workspaceRoot, testScript = '') {
  const deps = {
    ...((pkg && pkg.dependencies) || {}),
    ...((pkg && pkg.devDependencies) || {})
  };
  const scriptLower = String(testScript || '').toLowerCase();

  if (scriptLower.includes('vitest') || deps.vitest || ['vitest.config.js', 'vitest.config.mjs', 'vitest.config.ts'].some(f => fs.existsSync(path.join(workspaceRoot, f)))) {
    return 'vitest';
  }
  if (scriptLower.includes('jest') || deps.jest || ['jest.config.js', 'jest.config.cjs', 'jest.config.json', 'jest.config.ts'].some(f => fs.existsSync(path.join(workspaceRoot, f)))) {
    return 'jest';
  }
  if (scriptLower.includes('mocha') || deps.mocha || ['.mocharc.json', '.mocharc.js', '.mocharc.cjs', '.mocharc.yml'].some(f => fs.existsSync(path.join(workspaceRoot, f)))) {
    return 'mocha';
  }
  if (/node\s+--test\b/i.test(testScript)) {
    return 'node_test';
  }
  if (scriptLower.includes('node ')) {
    return 'node_script';
  }
  return null;
}

function detectPythonFramework(workspaceRoot, testFiles = []) {
  const hasPytestConfig = ['pytest.ini', 'conftest.py', 'setup.cfg'].some(f => {
    const abs = path.join(workspaceRoot, f);
    if (!fs.existsSync(abs)) return false;
    if (f === 'setup.cfg') {
      return /\[tool:pytest\]/i.test(safeReadText(abs));
    }
    return true;
  });
  const pyproject = safeReadText(path.join(workspaceRoot, 'pyproject.toml'));
  const pyprojectPytest = /\[tool\.pytest/i.test(pyproject);
  const requirements = safeReadText(path.join(workspaceRoot, 'requirements.txt'));
  const reqPytest = /(?:^|\r?\n)\s*pytest(?:\b|[=<>~])/i.test(requirements);

  if (hasPytestConfig || pyprojectPytest || reqPytest) {
    return { framework: 'pytest', configured: true };
  }
  const pyTests = testFiles.filter(f => f.toLowerCase().endsWith('.py'));
  if (pyTests.length > 0) {
    const sample = pyTests.slice(0, 5).map(f => safeReadText(path.join(workspaceRoot, f), 16 * 1024)).join('\n');
    if (/\bimport\s+pytest\b|\bfrom\s+pytest\b/.test(sample)) {
      return { framework: 'pytest', configured: false };
    }
    if (/\bimport\s+unittest\b|\bfrom\s+unittest\b|\bunittest\.TestCase\b/.test(sample)) {
      return { framework: 'unittest', configured: true };
    }
    const inTestDir = pyTests.some(f => normalizeRel(f).toLowerCase().split('/').some(s => TEST_DIR_NAMES.has(s)));
    if (inTestDir) {
      return { framework: 'unittest', configured: false };
    }
    return null;
  }
  return null;
}

function buildTargetedCommand(testFile, framework, pkgRootPrefix = '') {
  const norm = normalizeRel(testFile);
  const quoted = norm.includes(' ') ? `"${norm}"` : norm;
  if (norm.toLowerCase().endsWith('.py')) {
    if (framework === 'pytest') return `${pkgRootPrefix}pytest ${quoted}`;
    const mod = norm.replace(/\.py$/i, '').replace(/\//g, '.');
    return `${pkgRootPrefix}python -m unittest ${mod}`;
  }
  if (framework === 'jest') return `${pkgRootPrefix}npx jest ${quoted}`;
  if (framework === 'vitest') return `${pkgRootPrefix}npx vitest run ${quoted}`;
  if (framework === 'mocha') return `${pkgRootPrefix}npx mocha ${quoted}`;
  if (framework === 'node_test') return `${pkgRootPrefix}node --test ${quoted}`;
  return `${pkgRootPrefix}node ${quoted}`;
}

function usesNodeTestRunner(workspaceRoot, testFile) {
  const text = safeReadText(path.join(workspaceRoot, testFile), 16 * 1024);
  return /require\(['"]node:test['"]\)|from\s+['"]node:test['"]/.test(text);
}

/**
 * Discover test frameworks, suites, test files, and relevant tests for modified files.
 * Never executes any commands or reads secrets.
 * @param {string} workspaceRoot
 * @param {object} [options]
 * @param {Array<string>} [options.affectedFiles=[]]
 * @param {object} [options.projectEngine=null]
 */
function discoverTests(workspaceRoot, options = {}) {
  if (!workspaceRoot || !fs.existsSync(workspaceRoot)) {
    return {
      hasTests: false,
      frameworks: [],
      testFiles: [],
      sourceFiles: [],
      scripts: {},
      suiteCommands: [],
      targetedTests: [],
      relatedTests: [],
      missingCoverage: [],
      unsafeScripts: [],
      primaryCommand: null,
      primaryFramework: null,
      source: null
    };
  }

  const affectedFiles = Array.isArray(options.affectedFiles)
    ? options.affectedFiles.map(normalizeRel).filter(Boolean)
    : [];

  const { testFiles, sourceFiles } = walkTestFiles(workspaceRoot, options.maxEntries || 600);
  const suiteCommands = [];
  const frameworks = [];
  const unsafeScripts = [];
  const scripts = {};
  let primaryCommand = null;
  let primaryFramework = null;
  let primarySource = null;

  const hasRootPkg = fs.existsSync(path.join(workspaceRoot, 'package.json'));
  const affectsFreecodeAi = affectedFiles.some(af => af.startsWith('freecode-ai/'));
  const pkgCandidates = [
    { rel: 'package.json', prefix: '', dir: workspaceRoot },
    ...((!hasRootPkg || affectsFreecodeAi || affectedFiles.length === 0)
      ? [{ rel: 'freecode-ai/package.json', prefix: 'cd freecode-ai && ', dir: path.join(workspaceRoot, 'freecode-ai') }]
      : [])
  ];

  for (const cand of pkgCandidates) {
    const absPkg = path.join(workspaceRoot, cand.rel);
    const pkg = safeReadJson(absPkg);
    if (!pkg || typeof pkg !== 'object') continue;
    const pkgScripts = pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};
    Object.assign(scripts, pkgScripts);

    const testScript = typeof pkgScripts.test === 'string' ? pkgScripts.test.trim() : '';
    const jsFw = detectJsFramework(pkg, cand.dir, testScript);
    if (jsFw && !frameworks.includes(jsFw)) frameworks.push(jsFw);

    if (testScript && !/no test specified/i.test(testScript)) {
      const suspicious = SUSPICIOUS_SCRIPT_RX.test(testScript);
      if (suspicious) {
        unsafeScripts.push({ name: 'test', source: cand.rel, script: testScript, reason: 'Contains potentially destructive or remote execution pattern.' });
      }
      const cmd = `${cand.prefix}npm test`;
      suiteCommands.push({
        command: cmd,
        framework: jsFw || 'npm_script',
        source: cand.rel,
        kind: 'full_suite',
        unsafe: suspicious,
        script: testScript
      });
      if (!primaryCommand) {
        primaryCommand = cmd;
        primaryFramework = jsFw || 'npm_script';
        primarySource = cand.rel;
      }
    }

    for (const key of ['typecheck', 'lint', 'build']) {
      const val = typeof pkgScripts[key] === 'string' ? pkgScripts[key].trim() : '';
      if (!val) continue;
      const suspicious = SUSPICIOUS_SCRIPT_RX.test(val);
      if (suspicious) {
        unsafeScripts.push({ name: key, source: cand.rel, script: val, reason: 'Contains potentially destructive or remote execution pattern.' });
      }
      suiteCommands.push({
        command: `${cand.prefix}npm run ${key}`,
        framework: 'npm_script',
        source: cand.rel,
        kind: key,
        unsafe: suspicious,
        script: val
      });
    }
  }

  // Python test discovery (pytest / unittest)
  const pyInfo = detectPythonFramework(workspaceRoot, testFiles);
  if (pyInfo) {
    if (!frameworks.includes(pyInfo.framework)) frameworks.push(pyInfo.framework);
    const pyCmd = pyInfo.framework === 'pytest' ? 'pytest' : 'python -m unittest discover';
    suiteCommands.push({
      command: pyCmd,
      framework: pyInfo.framework,
      source: 'python',
      kind: 'full_suite',
      unsafe: false
    });
    if (!primaryCommand) {
      primaryCommand = pyCmd;
      primaryFramework = pyInfo.framework;
      primarySource = 'python';
    }
  }

  // Node built-in test runner files without a package.json test script
  const jsTestFiles = testFiles.filter(f => /\.(?:js|cjs|mjs)$/.test(f));
  if (jsTestFiles.length > 0 && !frameworks.some(f => ['jest', 'vitest', 'mocha', 'node_test', 'node_script'].includes(f))) {
    const anyNodeTest = jsTestFiles.some(f => usesNodeTestRunner(workspaceRoot, f));
    const fw = anyNodeTest ? 'node_test' : 'node_script';
    frameworks.push(fw);
    if (!primaryCommand) {
      const first = jsTestFiles[0];
      primaryCommand = buildTargetedCommand(first, fw);
      primaryFramework = fw;
      primarySource = first;
    }
  }

  // Map affected files -> targeted & related tests (Stage 07 KnowledgeGraph + basename matching)
  const targetedSet = new Set();
  const relatedSet = new Set();
  const coveredAffected = new Set();
  let kg = null;
  if (affectedFiles.length > 0 && testFiles.length > 0) {
    try {
      const engine = options.projectEngine || new ProjectUnderstandingEngine(workspaceRoot);
      const analysis = engine.ensureAnalyzed({ signal: options.signal });
      kg = analysis && analysis.knowledgeGraph ? analysis.knowledgeGraph : null;
    } catch (_) {
      kg = null;
    }
  }

  for (const af of affectedFiles) {
    if (isTestFilePath(af) && testFiles.includes(af)) {
      targetedSet.add(af);
      coveredAffected.add(af);
      continue;
    }
    const base = path.posix.basename(af, path.posix.extname(af)).toLowerCase();
    let foundForFile = false;

    // 1. Direct vs transitive Stage 07 graph test linkage
    if (kg && typeof kg.findTestsForFile === 'function') {
      try {
        for (const hit of kg.findTestsForFile(af) || []) {
          const tf = normalizeRel(hit.filePath || hit);
          if (!testFiles.includes(tf)) continue;
          if (hit && /Transitive/i.test(hit.reason || '')) {
            if (!targetedSet.has(tf)) relatedSet.add(tf);
          } else {
            relatedSet.delete(tf);
            targetedSet.add(tf);
          }
          foundForFile = true;
        }
      } catch (_) {}
    }

    // 2. Direct basename match (delimited token match to prevent substring false positives)
    if (base.length >= 2) {
      const escapedBase = base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const tokenRx = new RegExp(`(?:^|[._-])${escapedBase}(?:[._-]|$)`, 'i');
      for (const tf of testFiles) {
        const tBase = path.posix.basename(tf, path.posix.extname(tf)).toLowerCase();
        if (tBase === `${base}.test` || tBase === `${base}.spec` || tBase === `test_${base}` || tBase === `${base}_test` || tokenRx.test(tBase)) {
          targetedSet.add(tf);
          foundForFile = true;
        }
      }
    }

    // 3. Stage 07 importer / dependent tests (related regression)
    if (kg && typeof kg.getImporters === 'function') {
      try {
        for (const imp of kg.getImporters(af) || []) {
          const impPath = normalizeRel(imp.filePath || imp);
          if (testFiles.includes(impPath) && !targetedSet.has(impPath)) {
            relatedSet.add(impPath);
            foundForFile = true;
          } else if (typeof kg.findTestsForFile === 'function') {
            for (const sub of kg.findTestsForFile(impPath) || []) {
              const subPath = normalizeRel(sub.filePath || sub);
              if (testFiles.includes(subPath) && !targetedSet.has(subPath)) {
                relatedSet.add(subPath);
                foundForFile = true;
              }
            }
          }
        }
      } catch (_) {}
    }

    // 4. Static content mention fallback when graph didn't match
    if (!foundForFile && base.length >= 3) {
      for (const tf of testFiles) {
        if (targetedSet.has(tf) || relatedSet.has(tf)) continue;
        const txt = safeReadText(path.join(workspaceRoot, tf), 32 * 1024);
        if (txt && (txt.includes(af) || txt.includes(path.posix.basename(af)))) {
          relatedSet.add(tf);
          foundForFile = true;
        }
      }
    }

    if (foundForFile) coveredAffected.add(af);
  }

  const pickFrameworkForFile = (tf) => {
    if (tf.toLowerCase().endsWith('.py')) {
      return pyInfo ? pyInfo.framework : 'unittest';
    }
    if (frameworks.includes('jest')) return 'jest';
    if (frameworks.includes('vitest')) return 'vitest';
    if (frameworks.includes('mocha')) return 'mocha';
    if (usesNodeTestRunner(workspaceRoot, tf)) return 'node_test';
    return 'node_script';
  };

  const targetedTests = Array.from(targetedSet).map(tf => {
    const fw = pickFrameworkForFile(tf);
    return {
      filePath: tf,
      framework: fw,
      command: buildTargetedCommand(tf, fw),
      kind: 'targeted',
      reason: 'Directly covers affected file(s)'
    };
  });

  const relatedTests = Array.from(relatedSet).map(tf => {
    const fw = pickFrameworkForFile(tf);
    return {
      filePath: tf,
      framework: fw,
      command: buildTargetedCommand(tf, fw),
      kind: 'related',
      reason: 'Imports or references affected module(s)'
    };
  });

  const missingCoverage = affectedFiles.filter(af => !isTestFilePath(af) && !coveredAffected.has(af));
  const hasTests = suiteCommands.some(s => s.kind === 'full_suite') || testFiles.length > 0;

  return {
    hasTests,
    frameworks,
    testFiles,
    sourceFiles,
    scripts,
    suiteCommands,
    targetedTests,
    relatedTests,
    missingCoverage,
    unsafeScripts,
    primaryCommand,
    primaryFramework,
    source: primarySource
  };
}

/**
 * Build an ordered test execution plan preferring targeted tests before related and full suites.
 * Never fabricates commands when no automated tests exist.
 */
function buildTestPlan(discovery, options = {}) {
  const steps = [];
  const seen = new Set();
  const addStep = (step) => {
    if (!step || !step.command || seen.has(step.command)) return;
    seen.add(step.command);
    steps.push(step);
  };

  if (options.explicitCommand) {
    addStep({
      command: String(options.explicitCommand).trim(),
      framework: discovery && discovery.primaryFramework ? discovery.primaryFramework : 'explicit',
      kind: 'targeted',
      reason: 'Explicit verification command',
      unsafe: false
    });
  }

  if (discovery) {
    for (const t of (discovery.targetedTests || []).slice(0, options.maxTargeted || 3)) {
      addStep(t);
    }
    if (options.includeRelated !== false) {
      for (const r of (discovery.relatedTests || []).slice(0, options.maxRelated || 2)) {
        addStep(r);
      }
    }
    if (options.includeBuildAndChecks) {
      for (const s of (discovery.suiteCommands || [])) {
        if (['typecheck', 'lint', 'build'].includes(s.kind) && !s.unsafe) {
          addStep({ ...s, reason: `Configured ${s.kind} script (${s.source})` });
        }
      }
    }
    if (options.includeFullSuite !== false) {
      for (const s of (discovery.suiteCommands || [])) {
        if (s.kind === 'full_suite' && !s.unsafe) {
          addStep({ ...s, reason: `Regression suite (${s.source})` });
        }
      }
    }
  }

  return {
    hasTests: Boolean((discovery && discovery.hasTests) || steps.length > 0),
    steps,
    missingCoverage: (discovery && discovery.missingCoverage) || [],
    unsafeScripts: (discovery && discovery.unsafeScripts) || [],
    frameworks: (discovery && discovery.frameworks) || []
  };
}

module.exports = {
  discoverTests,
  buildTestPlan,
  isTestFilePath,
  detectJsFramework,
  detectPythonFramework,
  buildTargetedCommand
};
