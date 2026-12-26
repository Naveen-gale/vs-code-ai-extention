'use strict';

// Stage 09 policy tests.  These are intentionally provider-free: they exercise
// real patch preparation/application in isolated workspaces and the actual loop
// boundary, while network generation remains covered by the provider suites.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const originalRequire = Module.prototype.require;
Module.prototype.require = function (id) {
  if (id === 'vscode') {
    return { WorkspaceEdit: class {}, workspace: { applyEdit: async () => true } };
  }
  return originalRequire.apply(this, arguments);
};

const { editTools } = require('../src/agent/tools/editTools');
const { PermissionManager, TerminalPermissionMode } = require('../src/agent/permissionManager');
const { runExecutionLoop } = require('../src/agent/executionLoop');
const { detectTestCommand } = require('../src/agent/tools/testRunner');
const { ReportGenerator } = require('../src/agent/reportGenerator');
const { AGENT_STATES } = require('../src/agent/agentStates');

function tempWorkspace() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'laven-stage09-'));
}

(async () => {
  let passed = 0;
  let failed = 0;
  async function test(name, fn) {
    try { await fn(); passed++; console.log(`[PASS] ${name}`); }
    catch (error) { failed++; console.error(`[FAIL] ${name}\n`, error.stack || error); }
  }

  await test('creates nested project files only after approval', async () => {
    const ws = tempWorkspace();
    try {
      const patch = editTools.preparePatchSet([{ filePath: 'src/bank/account.js', action: 'create', newContent: 'module.exports = {};\n' }], { workspaceRoot: ws, taskId: 't1' });
      assert(!fs.existsSync(path.join(ws, 'src/bank/account.js')));
      assert.throws(() => editTools.applyApprovedPatchSet(patch, { workspaceRoot: ws, taskId: 't1' }), /approval/i);
      editTools.applyApprovedPatchSet(patch, { workspaceRoot: ws, taskId: 't1', approvedPatchId: patch.patchId, approvalGranted: true });
      assert(fs.existsSync(path.join(ws, 'src/bank/account.js')));
    } finally { fs.rmSync(ws, { recursive: true, force: true }); }
  });

  await test('detects real project test commands', async () => {
    const ws = tempWorkspace();
    try {
      fs.writeFileSync(path.join(ws, 'package.json'), JSON.stringify({ scripts: { test: 'node test.js' } }));
      assert.deepStrictEqual(detectTestCommand(ws), { hasTests: true, command: 'npm test', source: 'package.json' });
    } finally { fs.rmSync(ws, { recursive: true, force: true }); }
  });

  await test('full terminal access permits ordinary commands but not destructive commands', async () => {
    const manager = new PermissionManager({ terminalMode: TerminalPermissionMode.FULL_ACCESS });
    assert.strictEqual(manager.requiresCommandApproval('t2', 'npm test', 'a', { permissionMode: TerminalPermissionMode.FULL_ACCESS }).required, false);
    assert.strictEqual(manager.requiresCommandApproval('t2', 'rm -rf build', 'b', { permissionMode: TerminalPermissionMode.FULL_ACCESS }).required, true);
  });

  await test('repair loop stops at the configured five-attempt limit', async () => {
    const task = { executionSummary: { completedCommands: [], loopIterations: 0, filesModified: [] } };
    let attempts = 0;
    const result = await runExecutionLoop({
      task,
      commands: ['node broken.js'],
      maxIterations: 5,
      maxIdenticalErrorRetries: 99,
      executeApprovedCommand: async () => ({ exitCode: 1, output: `failure-${++attempts}` }),
      investigateAndFix: async () => ({ applied: true }),
      onStateChange: async () => {}
    });
    assert.strictEqual(result.outcome, 'blocked');
    assert.strictEqual(attempts, 5);
  });

  await test('completion report is concise and never includes raw terminal output', async () => {
    const report = ReportGenerator.formatChatResponse({
      status: AGENT_STATES.COMPLETED,
      title: 'Create bank demo',
      executionSummary: {
        summary: 'Created the bank management demo',
        filesCreated: ['src/bank.js'], filesModified: [], filesDeleted: [],
        testResult: { executed: true, passed: true, command: 'npm test', output: 'very long internal log' },
        limitations: []
      }
    });
    assert(report.includes('Verification passed'));
    assert(!report.includes('very long internal log'));
    assert(!report.includes('Commands Executed'));
  });

  console.log(`Stage 09: ${passed} passed, ${failed} failed`);
  if (failed) process.exitCode = 1;
})();
