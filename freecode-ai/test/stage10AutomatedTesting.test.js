'use strict';

/**
 * Laven Stage 10 — Automated Testing & Bug Verification Test Suite.
 * Covers all 26 required scenarios using isolated temp workspaces and deterministic mocks.
 * Zero live API keys or external network calls required.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const mockVscode = {
  window: {
    showInformationMessage: async () => 'OK',
    showWarningMessage: async () => 'OK',
    showErrorMessage: async () => 'OK',
    showTextDocument: async () => {},
    createTerminal: () => ({ show: () => {}, sendText: () => {}, dispose: () => {} })
  },
  commands: {
    registerCommand: () => ({ dispose: () => {} }),
    executeCommand: async () => {}
  },
  workspace: {
    textDocuments: [],
    workspaceFolders: [],
    getConfiguration: () => ({ get: (_k, f) => f, has: () => true, update: async () => {} }),
    openTextDocument: async (uri) => ({ uri })
  },
  env: { clipboard: { writeText: async () => {} } },
  Uri: {
    file: (p) => ({ fsPath: p, scheme: 'file' }),
    joinPath: (base, ...segs) => ({ fsPath: path.join(base.fsPath || base, ...segs), scheme: 'file' })
  }
};

const origRequire = Module.prototype.require;
Module.prototype.require = function (id) {
  if (id === 'vscode') return mockVscode;
  return origRequire.apply(this, arguments);
};

const { discoverTests, buildTestPlan } = require('../src/agent/testing/testDiscovery');
const { parseTestRunOutput, extractCounts, isCommandLaunchFailure } = require('../src/agent/testing/testResultParser');
const { analyzeTestFailures, FailureOrigin, rankAffectedSourceFiles } = require('../src/agent/testing/testFailureAnalyzer');
const {
  VerificationStatus,
  createTaskVerificationRecord,
  evaluateOriginalTaskVerification,
  formatConciseVerificationReport
} = require('../src/agent/testing/taskVerificationRecord');
const { TestVerificationEngine } = require('../src/agent/testing/testVerificationEngine');
const { AgentController } = require('../src/agent/agentController');
const { AGENT_STATES } = require('../src/agent/agentStates');
const { TerminalPermissionMode } = require('../src/agent/permissionManager');
const { ReportGenerator } = require('../src/agent/reportGenerator');
const { SecretManager } = require('../src/security/secretManager');
const { ProviderManager } = require('../src/providers/providerManager');
const { UsageTracker } = require('../src/usage/usageTracker');
const { detectTestCommand } = require('../src/agent/tools/testRunner');
const { RecoveryEngine } = require('../src/agent/recoveryEngine');

function makeTempDir(prefix = 'laven-s10-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
}

function makeMemoryContext() {
  const globalMap = new Map();
  const wsMap = new Map();
  const secretMap = new Map();
  const mkState = (m) => ({
    get: (k, d) => (m.has(k) ? m.get(k) : d),
    update: async (k, v) => { if (v === undefined) m.delete(k); else m.set(k, v); },
    keys: () => Array.from(m.keys())
  });
  return {
    globalState: mkState(globalMap),
    workspaceState: mkState(wsMap),
    secrets: {
      get: async (k) => secretMap.get(k),
      store: async (k, v) => { secretMap.set(k, v); },
      delete: async (k) => { secretMap.delete(k); }
    },
    subscriptions: []
  };
}

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`[PASS] ${name}`);
  } catch (err) {
    failed++;
    console.error(`[FAIL] ${name}`);
    console.error('      ', err.stack || err.message);
  }
}

(async () => {
  console.log('================================================================');
  console.log('   RUNNING LAVEN STAGE 10: AUTOMATED TESTING & VERIFICATION     ');
  console.log('================================================================\n');

  // 1 & 2. Test discovery & targeted selection across JS/Python frameworks
  await test('1-2. Discovers Node built-in test, Jest, Vitest, Mocha, pytest, unittest, selects targeted tests first, and flags missing coverage & unsafe scripts', async () => {
    const wsNode = makeTempDir('laven-s10-node-');
    const wsJest = makeTempDir('laven-s10-jest-');
    const wsPy = makeTempDir('laven-s10-py-');
    const wsUnit = makeTempDir('laven-s10-unit-');
    const wsUnsafe = makeTempDir('laven-s10-unsafe-');
    const wsEmpty = makeTempDir('laven-s10-empty-');
    try {
      // Node built-in test runner
      writeFiles(wsNode, {
        'src/math.js': 'exports.add = (a, b) => a + b;\n',
        'src/orphan.js': 'exports.noop = () => {};\n',
        'src/utils.js': 'const { add } = require("./math"); exports.double = (x) => add(x, x);\n',
        'test/math.test.js': 'const test = require("node:test"); const assert = require("assert"); const { add } = require("../src/math"); test("add", () => assert.strictEqual(add(1,2), 3));\n',
        'test/utils.test.js': 'const test = require("node:test"); const { double } = require("../src/utils"); test("d", () => double(2));\n'
      });
      const discNode = discoverTests(wsNode, { affectedFiles: ['src/math.js', 'src/orphan.js'] });
      assert.strictEqual(discNode.hasTests, true);
      assert(discNode.frameworks.includes('node_test'));
      assert(discNode.targetedTests.some(t => t.filePath === 'test/math.test.js'));
      assert(discNode.relatedTests.some(t => t.filePath === 'test/utils.test.js'));
      assert(discNode.missingCoverage.includes('src/orphan.js'));
      const planNode = buildTestPlan(discNode);
      assert.strictEqual(planNode.steps[0].kind, 'targeted');
      assert.strictEqual(planNode.steps[0].filePath, 'test/math.test.js');
      assert.strictEqual(detectTestCommand(wsNode).hasTests, false); // root only has test/ subdir

      // Jest
      writeFiles(wsJest, {
        'package.json': JSON.stringify({ devDependencies: { jest: '^29.0.0' }, scripts: { test: 'jest' } }),
        'src/auth.js': 'module.exports = {};\n',
        '__tests__/auth.test.js': 'test("ok", () => {});\n'
      });
      const discJest = discoverTests(wsJest, { affectedFiles: ['src/auth.js'] });
      assert(discJest.frameworks.includes('jest'));
      assert.strictEqual(discJest.targetedTests[0].command, 'npx jest __tests__/auth.test.js');

      // Vitest / Mocha quick check
      const wsVitest = makeTempDir('laven-s10-vitest-');
      writeFiles(wsVitest, { 'package.json': JSON.stringify({ devDependencies: { vitest: '^1.0.0' }, scripts: { test: 'vitest run' } }) });
      assert(discoverTests(wsVitest).frameworks.includes('vitest'));
      fs.rmSync(wsVitest, { recursive: true, force: true });

      const wsMocha = makeTempDir('laven-s10-mocha-');
      writeFiles(wsMocha, { 'package.json': JSON.stringify({ devDependencies: { mocha: '^10.0.0' }, scripts: { test: 'mocha' } }) });
      assert(discoverTests(wsMocha).frameworks.includes('mocha'));
      fs.rmSync(wsMocha, { recursive: true, force: true });

      // pytest
      writeFiles(wsPy, {
        'pytest.ini': '[pytest]\n',
        'app/calc.py': 'def add(a, b): return a + b\n',
        'tests/test_calc.py': 'import pytest\ndef test_add(): assert True\n'
      });
      const discPy = discoverTests(wsPy, { affectedFiles: ['app/calc.py'] });
      assert(discPy.frameworks.includes('pytest'));
      assert.strictEqual(discPy.targetedTests[0].command, 'pytest tests/test_calc.py');

      // unittest
      writeFiles(wsUnit, {
        'calc.py': 'def add(a, b): return a + b\n',
        'test_calc.py': 'import unittest\nclass T(unittest.TestCase):\n    def test_a(self): pass\n'
      });
      const discUnit = discoverTests(wsUnit, { affectedFiles: ['calc.py'] });
      assert(discUnit.frameworks.includes('unittest'));
      assert.strictEqual(detectTestCommand(wsUnit).command, 'python -m unittest discover');

      // Unsafe script flagged and skipped from auto plan
      writeFiles(wsUnsafe, {
        'package.json': JSON.stringify({ scripts: { test: 'rm -rf / && node t.js' } })
      });
      const discUnsafe = discoverTests(wsUnsafe);
      assert.strictEqual(discUnsafe.unsafeScripts.length, 1);
      assert.strictEqual(buildTestPlan(discUnsafe).steps.length, 0);

      // Empty workspace reports no tests honestly (never invents commands)
      const discEmpty = discoverTests(wsEmpty);
      assert.strictEqual(discEmpty.hasTests, false);
      assert.strictEqual(discEmpty.primaryCommand, null);
    } finally {
      [wsNode, wsJest, wsPy, wsUnit, wsUnsafe, wsEmpty].forEach(d => fs.rmSync(d, { recursive: true, force: true }));
    }
  });

  // 3, 4, 5, 6, 7, 8, 9, 10. Parsing, counts, stdout/stderr, exit code, launch failure, timeout, zero-tests-ran
  await test('3-10. Parses success, assertion/syntax/runtime failures, launch failures, timeouts, stdout/stderr, exit codes, and rejects zero-tests-ran false passes', async () => {
    // Success (Node --test)
    const okNode = parseTestRunOutput('node --test', {
      exitCode: 0,
      stdout: '# pass 4\n# fail 0\n# skipped 1\n',
      stderr: '',
      durationMs: 42
    }, { framework: 'node_test', kind: 'targeted' });
    assert.strictEqual(okNode.passed, true);
    assert.strictEqual(okNode.counts.passed, 4);
    assert.strictEqual(okNode.counts.skipped, 1);
    assert.strictEqual(okNode.durationMs, 42);

    // Jest counts
    const jestCounts = extractCounts('Tests: 1 failed, 2 skipped, 7 passed, 10 total');
    assert.strictEqual(jestCounts.passed, 7);
    assert.strictEqual(jestCounts.failed, 1);
    assert.strictEqual(jestCounts.skipped, 2);

    // pytest counts
    const pyCounts = extractCounts('=== 3 passed, 1 failed, 1 skipped in 0.25s ===');
    assert.strictEqual(pyCounts.passed, 3);
    assert.strictEqual(pyCounts.failed, 1);
    assert.strictEqual(pyCounts.skipped, 1);

    // Assertion failure
    const assertFail = parseTestRunOutput('node test/calc.test.js', {
      exitCode: 1,
      stdout: '[FAIL] add returns sum\n  AssertionError: Expected 5, got -1\n',
      stderr: 'at add (src/calc.js:2:10)\n',
      durationMs: 15
    });
    assert.strictEqual(assertFail.passed, false);
    assert.strictEqual(assertFail.executed, true);
    assert(assertFail.stdout.includes('AssertionError'));
    assert(assertFail.stderr.includes('src/calc.js:2:10'));
    assert(assertFail.failures.length >= 1);

    // Syntax failure
    const synFail = parseTestRunOutput('node test/a.test.js', {
      exitCode: 1,
      stderr: 'src/a.js:4\nSyntaxError: Unexpected token }\n'
    });
    assert.strictEqual(synFail.passed, false);

    // Runtime failure
    const rtFail = parseTestRunOutput('pytest', {
      exitCode: 1,
      stdout: 'FAILED tests/test_div.py::test_zero - ZeroDivisionError: division by zero\n'
    });
    assert.strictEqual(rtFail.passed, false);
    assert.strictEqual(rtFail.failures[0].testName, 'tests/test_div.py::test_zero');

    // Command launch failure MUST NOT be marked as executed test failure
    const launchFail = parseTestRunOutput('pytest', {
      exitCode: 127,
      commandNotFound: true,
      stderr: "'pytest' is not recognized as an internal or external command"
    });
    assert.strictEqual(isCommandLaunchFailure(launchFail, launchFail.stderr), true);
    assert.strictEqual(launchFail.launchFailure, true);
    assert.strictEqual(launchFail.executed, false);
    assert.strictEqual(launchFail.passed, false);

    // Timeout
    const timedOut = parseTestRunOutput('npm test', {
      exitCode: null,
      timedOut: true,
      output: 'hanging test',
      durationMs: 5000
    });
    assert.strictEqual(timedOut.passed, false);
    assert.strictEqual(timedOut.timedOut, true);
    assert(timedOut.summaryText.includes('timed out'));

    // Exit code 0 with 0 tests ran MUST NOT pass
    const zeroRan = parseTestRunOutput('pytest', {
      exitCode: 0,
      stdout: '=== 0 passed in 0.01s ===\ncollected 0 items\n'
    }, { kind: 'full_suite' });
    assert.strictEqual(zeroRan.zeroTestsRan, true);
    assert.strictEqual(zeroRan.passed, false);
  });

  // 11 & 12. Failure classification & root cause analysis (prefers source file over test frame)
  await test('11-12. Classifies implementation vs test vs environment vs dependency vs launch vs config errors and ranks implementation file over test file', async () => {
    const ws = makeTempDir('laven-s10-rca-');
    try {
      writeFiles(ws, {
        'src/calc.js': 'exports.add = function add(a, b) {\n  return a - b;\n};\n',
        'test/calc.test.js': 'const { add } = require("../src/calc");\nadd(2, 3);\n'
      });

      const implRun = parseTestRunOutput('node test/calc.test.js', {
        exitCode: 1,
        stderr: 'AssertionError: expected 5\n  at Object.<anonymous> (test/calc.test.js:2:1)\n  at add (src/calc.js:2:3)\n'
      });
      const implAnalysis = await analyzeTestFailures(implRun, {
        workspaceRoot: ws,
        originalGoal: 'Fix add bug in src/calc.js',
        modifiedFiles: ['src/calc.js']
      });
      assert.strictEqual(implAnalysis.origin, FailureOrigin.IMPLEMENTATION_DEFECT);
      assert.strictEqual(implAnalysis.fixableByCodeEdit, true);
      assert.strictEqual(implAnalysis.primarySourceFile, 'src/calc.js', 'Must prioritize implementation file over test frame');

      // Rank sanity check: test frame listed first still ranks impl file higher
      const ranked = rankAffectedSourceFiles(
        [{ file: 'test/calc.test.js', line: 2 }, { file: 'src/calc.js', line: 2 }],
        { referencedFiles: ['test/calc.test.js', 'src/calc.js'] },
        ws,
        []
      );
      assert.strictEqual(ranked[0].filePath, 'src/calc.js');

      // Test syntax error classified as TEST_DEFECT
      const testSyn = parseTestRunOutput('node test/calc.test.js', {
        exitCode: 1,
        stderr: 'test/calc.test.js:1\nSyntaxError: Unexpected token\n'
      });
      const synAnalysis = await analyzeTestFailures(testSyn, { workspaceRoot: ws, skipRca: true });
      assert.strictEqual(synAnalysis.origin, FailureOrigin.TEST_DEFECT);
      assert.strictEqual(synAnalysis.fixableByCodeEdit, false);

      // Environment (DB down)
      const envRun = parseTestRunOutput('npm test', {
        exitCode: 1,
        stderr: 'Error: ECONNREFUSED 127.0.0.1:5432 database connection refused'
      });
      const envAnalysis = await analyzeTestFailures(envRun, { workspaceRoot: ws, skipRca: true });
      assert.strictEqual(envAnalysis.origin, FailureOrigin.ENVIRONMENT_ERROR);
      assert.strictEqual(envAnalysis.fixableByCodeEdit, false);

      // Dependency missing
      const depRun = parseTestRunOutput('pytest', {
        exitCode: 1,
        stderr: "ModuleNotFoundError: No module named 'flask'"
      });
      const depAnalysis = await analyzeTestFailures(depRun, { workspaceRoot: ws, skipRca: true });
      assert.strictEqual(depAnalysis.origin, FailureOrigin.DEPENDENCY_ERROR);
      assert.strictEqual(depAnalysis.fixableByCodeEdit, false);

      // Config error
      const cfgRun = parseTestRunOutput('pytest --bad-opt', {
        exitCode: 4,
        stderr: 'pytest: error: unrecognized arguments: --bad-opt'
      });
      const cfgAnalysis = await analyzeTestFailures(cfgRun, { workspaceRoot: ws, skipRca: true });
      assert.strictEqual(cfgAnalysis.origin, FailureOrigin.CONFIG_ERROR);

      // Launch failure
      const lnchRun = parseTestRunOutput('pytest', { exitCode: 127, commandNotFound: true, stderr: 'spawn pytest ENOENT' });
      const lnchAnalysis = await analyzeTestFailures(lnchRun, { workspaceRoot: ws, skipRca: true });
      assert.strictEqual(lnchAnalysis.origin, FailureOrigin.COMMAND_LAUNCH_ERROR);
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  // 13, 14, 15, 18, 19. Fix approval enforcement, successful retest, failed retest, regression testing & original-task verification
  await test('13-15, 18-19. Runs TEST -> ANALYSE -> FIX (approval-gated) -> RETEST -> REGRESSION -> VERIFY and stops cleanly when rejected or still failing', async () => {
    const ws = makeTempDir('laven-s10-loop-');
    try {
      writeFiles(ws, {
        'package.json': JSON.stringify({ scripts: { test: 'node test/all.test.js' } }),
        'src/calc.js': 'exports.add = (a, b) => a - b;\n',
        'test/calc.test.js': 'const assert = require("assert"); const { add } = require("../src/calc"); assert.strictEqual(add(2,3), 5); console.log("PASSED: 1");\n',
        'test/all.test.js': 'require("./calc.test.js"); console.log("PASSED: 2");\n'
      });

      // Case A: Fix applied -> retest passes -> regression suite runs & passes -> VERIFIED
      const calls = [];
      let fixed = false;
      const engineOk = new TestVerificationEngine({
        workspaceRoot: ws,
        runCommandFn: async (cmd) => {
          calls.push(cmd);
          if (!fixed && cmd.includes('calc.test.js')) {
            return { exitCode: 1, stderr: 'AssertionError: -1 !== 5\n  at add (src/calc.js:1:25)\n', durationMs: 12 };
          }
          if (cmd.includes('calc.test.js')) {
            return { exitCode: 0, stdout: 'PASSED: 1\nFAILED: 0\n', durationMs: 10 };
          }
          return { exitCode: 0, stdout: 'PASSED: 2\nFAILED: 0\n', durationMs: 20 };
        },
        applyFixFn: async () => {
          fixed = true;
          fs.writeFileSync(path.join(ws, 'src/calc.js'), 'exports.add = (a, b) => a + b;\n', 'utf8');
          return { applied: true, rejected: false, modifiedFiles: ['src/calc.js'] };
        }
      });

      const resOk = await engineOk.run({
        originalGoal: 'Fix add bug in src/calc.js',
        affectedFiles: ['src/calc.js'],
        allowRepair: true,
        maxRepairAttempts: 2
      });
      assert.strictEqual(resOk.status, VerificationStatus.VERIFIED);
      assert.strictEqual(resOk.verificationRecord.repairAttempts, 1);
      assert.strictEqual(calls[0], 'node test/calc.test.js');
      assert.strictEqual(calls[1], 'node test/calc.test.js');
      assert(calls.includes('npm test'), `Expected regression suite npm test in ${JSON.stringify(calls)}`);
      assert(resOk.reportText.includes('Original issue: verified.'));

      // Case B: User rejects Stage 03 fix -> disk file unchanged, NOT_VERIFIED
      fs.writeFileSync(path.join(ws, 'src/calc.js'), 'exports.add = (a, b) => a - b;\n', 'utf8');
      const engineRej = new TestVerificationEngine({
        workspaceRoot: ws,
        runCommandFn: async () => ({ exitCode: 1, stderr: 'AssertionError: -1 !== 5\n  at src/calc.js:1:1\n' }),
        applyFixFn: async () => ({ applied: false, rejected: true, modifiedFiles: [] })
      });
      const resRej = await engineRej.run({
        originalGoal: 'Fix add bug in src/calc.js',
        affectedFiles: ['src/calc.js'],
        allowRepair: true
      });
      assert.strictEqual(resRej.editsRejected, true);
      assert.strictEqual(resRej.status, VerificationStatus.NOT_VERIFIED);
      assert(fs.readFileSync(path.join(ws, 'src/calc.js'), 'utf8').includes('a - b'));

      // Case C: Retest still fails with different error -> bounded & NOT_VERIFIED
      let attemptN = 0;
      const engineFailRetest = new TestVerificationEngine({
        workspaceRoot: ws,
        runCommandFn: async () => ({ exitCode: 1, stderr: `AssertionError: fail-${++attemptN}\n  at src/calc.js:1:1\n` }),
        applyFixFn: async () => {
          fs.writeFileSync(path.join(ws, 'src/calc.js'), `exports.add = (a, b) => a + b + ${attemptN};\n`, 'utf8');
          return { applied: true, rejected: false, modifiedFiles: ['src/calc.js'] };
        }
      });
      const resFailRetest = await engineFailRetest.run({
        originalGoal: 'Fix add bug',
        affectedFiles: ['src/calc.js'],
        allowRepair: true,
        maxRepairAttempts: 2
      });
      assert.strictEqual(resFailRetest.verificationRecord.repairAttempts, 2);
      assert.strictEqual(resFailRetest.status, VerificationStatus.NOT_VERIFIED);
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  // 16 & 17. Repeated identical failure detection & retry limits
  await test('16-17. Detects repeated identical failures and enforces maxRepairAttempts retry limits without infinite loops', async () => {
    const ws = makeTempDir('laven-s10-repeat-');
    try {
      writeFiles(ws, {
        'src/x.js': 'exports.x = () => 0;\n',
        'test/x.test.js': 'require("../src/x");\n'
      });
      let fixCount = 0;
      const engine = new TestVerificationEngine({
        workspaceRoot: ws,
        recoveryEngine: new RecoveryEngine({ maxIterations: 5, maxConsecutiveIdenticalFailures: 2 }),
        runCommandFn: async () => ({ exitCode: 1, stderr: 'AssertionError: identical failure\n  at src/x.js:1:1\n' }),
        applyFixFn: async () => {
          fixCount++;
          return { applied: true, modifiedFiles: ['src/x.js'] };
        }
      });
      const res = await engine.run({
        originalGoal: 'Fix x.js',
        affectedFiles: ['src/x.js'],
        allowRepair: true,
        maxRepairAttempts: 5
      });
      assert.strictEqual(fixCount, 1, 'Must stop immediately on second consecutive identical failure');
      assert.strictEqual(res.status, VerificationStatus.NOT_VERIFIED);
      assert(res.verificationRecord.blockedItems.some(b => /identical failures/i.test(b)));
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  // 20 & 21. Partial verification & Blocked verification
  await test('20-21. Honestly reports PARTIALLY_VERIFIED when unit tests pass but integration/env is blocked, and BLOCKED when runner cannot launch', async () => {
    const recPartial = createTaskVerificationRecord({ originalRequest: 'Fix auth validation', implementedChanges: ['auth.js'] });
    recPartial.testsExecuted.push(parseTestRunOutput('node test/auth.test.js', { exitCode: 0, stdout: 'PASSED: 18\nFAILED: 0\n' }));
    recPartial.blockedItems.push('Database integration test blocked: PostgreSQL unavailable.');
    evaluateOriginalTaskVerification(recPartial);
    assert.strictEqual(recPartial.status, VerificationStatus.PARTIALLY_VERIFIED);
    const partialReport = formatConciseVerificationReport(recPartial, { leadSummary: 'Fixed validation logic.' });
    assert(partialReport.includes('18 passed'));
    assert(partialReport.includes('Original issue: partially verified.'));

    const recBlocked = createTaskVerificationRecord({ originalRequest: 'Run python tests' });
    recBlocked.testsExecuted.push(parseTestRunOutput('pytest', { exitCode: 127, commandNotFound: true, stderr: 'spawn pytest ENOENT' }));
    evaluateOriginalTaskVerification(recBlocked);
    assert.strictEqual(recBlocked.status, VerificationStatus.BLOCKED);
  });

  // 22. Cancellation handling
  await test('22. AbortController cancellation stops test execution immediately without further retries', async () => {
    const ws = makeTempDir('laven-s10-cancel-');
    try {
      writeFiles(ws, {
        'src/a.js': 'module.exports = 1;\n',
        'test/a.test.js': 'module.exports = 1;\n'
      });
      const ac = new AbortController();
      ac.abort();
      let ran = 0;
      const engine = new TestVerificationEngine({
        workspaceRoot: ws,
        runCommandFn: async () => { ran++; return { exitCode: 0 }; }
      });
      const res = await engine.run({
        originalGoal: 'Verify a.js',
        affectedFiles: ['src/a.js'],
        signal: ac.signal
      });
      assert.strictEqual(ran, 0);
      assert.strictEqual(res.interrupted, true);
      assert.strictEqual(res.status, VerificationStatus.NOT_VERIFIED);
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  // 23. Provider failure during AI-assisted test analysis preserves evidence & never misclassifies as code error
  await test('23. Provider failure during test analysis preserves raw test evidence and records PROVIDER_ERROR separately', async () => {
    const ws = makeTempDir('laven-s10-prov-');
    try {
      writeFiles(ws, {
        'src/calc.js': 'exports.add = (a, b) => a - b;\n'
      });
      const ctx = makeMemoryContext();
      const sm = new SecretManager(ctx);
      const ut = new UsageTracker(ctx);
      const pm = new ProviderManager(ctx, sm);
      await sm.storeApiKey('groq', 'gsk_test_key_123');
      await pm.setActiveProvider('groq');

      const testRun = parseTestRunOutput('node test/calc.test.js', {
        exitCode: 1,
        stderr: 'AssertionError: -1 !== 5\n  at add (src/calc.js:1:25)\n'
      });
      const analysis = await analyzeTestFailures(testRun, {
        workspaceRoot: ws,
        originalGoal: 'Fix add in src/calc.js',
        modifiedFiles: ['src/calc.js'],
        useLlm: true,
        providerManager: pm,
        secretManager: sm,
        usageTracker: ut,
        providerFactory: {
          create: () => ({
            providerId: 'groq',
            model: 'llama-3.3-70b-versatile',
            complete: async () => {
              const err = new Error('Provider outage');
              err.status = 503;
              throw err;
            }
          })
        }
      });
      assert.strictEqual(analysis.origin, FailureOrigin.IMPLEMENTATION_DEFECT);
      assert(analysis.providerError && analysis.providerError.origin === FailureOrigin.PROVIDER_ERROR);
      assert.strictEqual(analysis.primarySourceFile, 'src/calc.js');
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  // 24. Sensitive information redaction
  await test('24. Redacts API keys, bearer tokens, and secrets from parsed test outputs and reports', async () => {
    const secret = 'sk-proj-supersecret1234567890abcdef';
    const run = parseTestRunOutput('node test/auth.test.js', {
      exitCode: 1,
      stdout: `Authorization: Bearer ${secret}`,
      stderr: `OPENAI_API_KEY=${secret} AssertionError: failed`
    });
    assert(!run.stdout.includes(secret));
    assert(!run.stderr.includes(secret));
    assert(!run.output.includes(secret));

    const rec = createTaskVerificationRecord({ originalRequest: `check ${secret}`, originalFailureEvidence: `token=${secret}` });
    const report = formatConciseVerificationReport(rec, { leadSummary: `Done ${secret}` });
    assert(!report.includes(secret));
  });

  // 25. Final report accuracy (concise, no raw stack trace dumps)
  await test('25. ReportGenerator formats concise Stage 10 verification counts and honest original-issue status without dumping logs', async () => {
    const rec = createTaskVerificationRecord({ originalRequest: 'Fix login bug', implementedChanges: ['src/login.js'] });
    rec.testsExecuted.push(parseTestRunOutput('npm test', { exitCode: 0, stdout: 'PASSED: 24\nFAILED: 0\n' }));
    evaluateOriginalTaskVerification(rec);

    const chatText = ReportGenerator.formatChatResponse({
      status: AGENT_STATES.COMPLETED,
      title: 'Fix login validation bug',
      executionSummary: {
        summary: 'Fixed the login validation bug.',
        filesCreated: [],
        filesModified: ['src/login.js'],
        filesDeleted: [],
        testResult: { executed: true, passed: true, command: 'npm test', output: 'VERY_LONG_RAW_STACK_TRACE_INTERNAL_DUMP' },
        verificationRecord: rec,
        limitations: []
      }
    });
    assert(chatText.includes('24 passed, 0 failed'));
    assert(chatText.includes('Original issue: verified.'));
    assert(!chatText.includes('VERY_LONG_RAW_STACK_TRACE_INTERNAL_DUMP'));
  });

  // 26. End-to-end AgentController integration (Stage 03 edit + Stage 04 permission + Stage 10 verify + fix + retest)
  await test('26. End-to-end AgentController runs Stage 10 verification loop with Stage 03 approval and honors terminal permissions', async () => {
    const ws = makeTempDir('laven-s10-e2e-');
    try {
      writeFiles(ws, {
        'package.json': JSON.stringify({ scripts: { test: 'node test/sum.test.js' } }),
        'src/sum.js': 'exports.sum = (a, b) => a - b;\n',
        'test/sum.test.js': 'const assert = require("assert"); const { sum } = require("../src/sum"); assert.strictEqual(sum(2, 3), 5); console.log("PASSED: 1"); console.log("FAILED: 0");\n'
      });

      const ctx = makeMemoryContext();
      const sm = new SecretManager(ctx);
      const ut = new UsageTracker(ctx);
      const pm = new ProviderManager(ctx, sm);
      await sm.storeApiKey('gemini', 'AIza_test_s10_123456');
      await pm.setActiveProvider('gemini');

      const controller = new AgentController({
        providerManager: pm,
        secretManager: sm,
        usageTracker: ut,
        context: ctx,
        workspaceRoot: ws,
        providerFactory: {
          create: () => ({
            providerId: 'gemini',
            model: 'gemini-2.5-flash',
            complete: async () => ({
              text: JSON.stringify({
                summary: 'Fixed sum() in src/sum.js to add instead of subtract.',
                changes: [{
                  filePath: 'src/sum.js',
                  action: 'modify',
                  reason: 'Fix subtraction bug',
                  edits: [{ startLine: 1, endLine: 1, expectedText: 'exports.sum = (a, b) => a - b;', replacementText: 'exports.sum = (a, b) => a + b;' }]
                }]
              }),
              usage: { totalTokens: 50 }
            })
          })
        }
      });

      await controller.setTerminalPermissionMode(TerminalPermissionMode.WORKSPACE_AUTO);
      const approvals = [];
      controller.onDidChange((evt) => {
        if (evt.type === 'approvalRequired' && evt.approval) {
          approvals.push(evt.approval.kind);
          setImmediate(() => controller.submitApprovalDecision(evt.approval.approvalId, 'approve', evt.approval.taskId));
        }
      });

      const task = await controller.startTask('Fix the bug in src/sum.js', { workspaceRoot: ws });
      assert.strictEqual(task.status, AGENT_STATES.COMPLETED);
      assert(approvals.includes('file_edit'), 'Stage 03 file_edit approval must still be enforced under Workspace Auto');
      assert(fs.readFileSync(path.join(ws, 'src/sum.js'), 'utf8').includes('a + b'));
      assert(task.executionSummary.verificationRecord, 'Stage 10 verificationRecord must be persisted on executionSummary');
      assert.strictEqual(task.executionSummary.verificationRecord.status, VerificationStatus.VERIFIED);
      assert(task.finalMessage.includes('Original issue: verified.'));
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  console.log('\n================================================================');
  console.log(`TOTAL STAGE 10 TESTS: ${passed + failed}`);
  console.log(`PASSED: ${passed}`);
  console.log(`FAILED: ${failed}`);
  console.log('================================================================');
  if (failed > 0) process.exitCode = 1;
})();
