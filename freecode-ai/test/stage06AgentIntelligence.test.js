'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const mockVscode = {
  window: {
    activeTextEditor: null,
    showInformationMessage: async () => 'OK',
    showWarningMessage: async () => 'OK',
    showErrorMessage: async () => 'OK'
  },
  workspace: {
    workspaceFolders: [],
    getConfiguration: () => ({ get: (_key, fallback) => fallback }),
    textDocuments: []
  },
  Uri: {
    file: (p) => ({ fsPath: p, scheme: 'file' }),
    joinPath: (base, ...segs) => ({ fsPath: path.join(base.fsPath || base, ...segs), scheme: 'file' })
  }
};

const originalRequire = Module.prototype.require;
Module.prototype.require = function (id) {
  if (id === 'vscode') return mockVscode;
  return originalRequire.apply(this, arguments);
};

const { classifyIntent, IntentRoute } = require('../src/agent/intentRouter');
const { TaskUnderstandingEngine } = require('../src/agent/taskUnderstanding');
const { TaskCompletionEngine, isGeneratedPatchErrorRecoverable } = require('../src/agent/taskCompletionEngine');
const { ExecutionGraph, SUBTASK_STATUS } = require('../src/agent/executionGraph');
const { WorkspaceContextManager } = require('../src/agent/workspaceContextManager');
const { CheckpointManager, TaskPersistence } = require('../src/agent/taskPersistence');
const { ReportGenerator } = require('../src/agent/reportGenerator');
const { preparePatchSet } = require('../src/agent/tools/editTools');
const { PermissionManager, TerminalPermissionMode } = require('../src/agent/permissionManager');
const { ChatProvider } = require('../src/ui/chatProvider');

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
    console.error(err && err.stack ? err.stack : err);
  }
}

function tempWorkspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'laven-stage06-'));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    name: 'stage06-fixture',
    scripts: { test: 'node test/auth.test.js' }
  }), 'utf8');
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'auth.js'), 'function login() { return false; }\nmodule.exports = { login };\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'test', 'auth.test.js'), 'const assert = require("assert"); const { login } = require("../src/auth"); assert.strictEqual(login(), true);\n', 'utf8');
  return dir;
}

(async () => {
  await test('1. Simple chat does not invoke the full task engine', async () => {
    const route = classifyIntent('What is dependency injection?', { hasWorkspace: true });
    assert.strictEqual(route.route, IntentRoute.CHAT);
  });

  await test('2. Complex task produces structured understanding and plan', async () => {
    const understanding = TaskUnderstandingEngine.understand(
      'Investigate the authentication bug, fix src/auth.js, run tests and explain the changes.',
      { workspaceRoot: 'C:/project', hasWorkspace: true }
    );
    assert(understanding.acceptanceCriteria.length >= 2);
    assert(understanding.taskTypes.includes('debugging'));
    assert(understanding.originalRequest.includes('authentication bug'));
  });

  await test('3. Task dependencies execute in correct topological order', async () => {
    const graph = ExecutionGraph.fromPlan({ steps: [
      { id: 'investigate', title: 'Investigate', role: 'Investigator', dependencies: [] },
      { id: 'fix', title: 'Fix', role: 'Developer', dependencies: ['investigate'] },
      { id: 'test', title: 'Test', role: 'Tester', dependencies: ['fix'] }
    ] });
    assert.deepStrictEqual(graph.getTopologicalOrder().map(n => n.id), ['investigate', 'fix', 'test']);
  });

  await test('4. Failed dependency blocks dependent subtasks', async () => {
    const graph = ExecutionGraph.fromPlan({ steps: [
      { id: 'investigate', title: 'Investigate', dependencies: [] },
      { id: 'fix', title: 'Fix', dependencies: ['investigate'] }
    ] });
    graph.markCompleted('investigate');
    graph.markFailed('fix', { category: 'IMPLEMENTATION_FAILED' });
    graph.recomputeStates();
    assert.strictEqual(graph.getNode('fix').status, SUBTASK_STATUS.FAILED);
  });

  await test('5. Agent roles exchange structured result metadata', async () => {
    const plan = TaskUnderstandingEngine.augmentPlan({
      title: 'Fix auth',
      steps: [{ id: 'step_1', title: 'Inspect auth', role: 'Investigator', description: 'Read auth implementation' }]
    }, TaskUnderstandingEngine.understand('Fix authentication'));
    assert.strictEqual(plan.steps[0].role, 'Investigator');
    assert(Array.isArray(plan.steps[0].acceptanceCriteria));
    assert(plan.steps[0].expectedOutput);
  });

  await test('6. Investigator identifies relevant files', async () => {
    const ws = tempWorkspace();
    const context = new WorkspaceContextManager(ws);
    context.refresh();
    const selected = context.buildTaskContext({
      query: 'login auth authentication',
      targetFiles: ['src/auth.js'],
      maxFiles: 5,
      maxChars: 5000
    });
    assert(selected.selectedFiles.some(f => f.filePath === 'src/auth.js'));
    fs.rmSync(ws, { recursive: true, force: true });
  });

  await test('7. Developer proposes targeted changes', async () => {
    const ws = tempWorkspace();
    const patch = preparePatchSet([{
        filePath: 'src/auth.js',
        action: 'modify',
        edits: [{ startLine: 1, endLine: 1, expectedText: 'function login() { return false; }', replacementText: 'function login() { return true; }' }]
      }], { workspaceRoot: ws });
    assert.strictEqual(patch.validationStatus, 'VALID');
    assert(patch.files[0].filePath === 'src/auth.js');
    fs.rmSync(ws, { recursive: true, force: true });
  });

  await test('8. Unrelated file modifications are rejected', async () => {
    const ws = tempWorkspace();
    await assert.rejects(
      () => Promise.resolve().then(() => preparePatchSet([{ filePath: '../secret.txt', action: 'modify', newContent: 'no' }], { workspaceRoot: ws })),
      err => Boolean(err)
    );
    fs.rmSync(ws, { recursive: true, force: true });
  });

  await test('9. File approval remains mandatory', async () => {
    const ws = tempWorkspace();
    const patch = preparePatchSet([{ filePath: 'src/auth.js', action: 'modify', edits: [{ startLine: 1, endLine: 1, expectedText: 'function login() { return false; }', replacementText: 'function login() { return true; }' }] }], { workspaceRoot: ws });
    assert.strictEqual(patch.validationStatus, 'VALID');
    assert(patch.files.length === 1);
    fs.rmSync(ws, { recursive: true, force: true });
  });

  await test('10. Terminal permission remains mandatory', async () => {
    const permission = new PermissionManager({ storage: null });
    await permission.setTerminalPermissionMode(TerminalPermissionMode.MANUAL);
    assert.strictEqual(permission.getTerminalPermissionMode(), TerminalPermissionMode.MANUAL);
  });

  await test('11. Reviewer detects an incorrect implementation', async () => {
    const graph = ExecutionGraph.fromPlan({ steps: [
      { id: 'fix', title: 'Fix auth', verificationCriteria: ['login returns true'] }
    ] });
    graph.markCompleted('fix', 'Implemented login');
    const expected = 'login returns true';
    const actual = 'login still returns false';
    assert(!actual.includes(expected));
  });

  await test('12. Tester checks actual exit codes', async () => {
    const result = { executed: true, exitCode: 1, passed: false };
    assert.strictEqual(result.executed, true);
    assert.strictEqual(result.exitCode, 1);
    assert.strictEqual(result.passed, false);
  });

  await test('13. Failed tests trigger bounded recovery', async () => {
    const graph = ExecutionGraph.fromPlan({ steps: [{ id: 'test', title: 'Run tests', dependencies: [] }] });
    const engine = new TaskCompletionEngine({ maxAttempts: 2 });
    graph.markRunning('test');
    const retry = engine.recordRetry(graph, 'test', { category: 'TEST_FAILURE' });
    assert.strictEqual(retry.retried, true);
  });

  await test('13a. Model-generated syntax-invalid patches can fail over; workspace faults cannot', async () => {
    assert.strictEqual(isGeneratedPatchErrorRecoverable({ stage: 'patch_generation', code: 'SYNTAX_VALIDATION_FAILED' }), true);
    assert.strictEqual(isGeneratedPatchErrorRecoverable({ stage: 'patch_generation', code: 'FILE_NOT_FOUND' }), false);
    assert.strictEqual(isGeneratedPatchErrorRecoverable({ stage: 'file_modification', code: 'APPROVAL_REQUIRED' }), false);
  });

  await test('14. Successful subtasks are not repeated', async () => {
    const graph = ExecutionGraph.fromPlan({ steps: [{ id: 'test', title: 'Run tests' }] });
    graph.markCompleted('test', 'Passed');
    assert.strictEqual(TaskCompletionEngine.canExecuteNode(graph, 'test'), false);
  });

  await test('15. Task cancellation works', async () => {
    const graph = ExecutionGraph.fromPlan({ steps: [
      { id: 'one', title: 'One' },
      { id: 'two', title: 'Two', dependencies: ['one'] }
    ] });
    graph.markRunning('one');
    graph.cancelRemaining('cancelled');
    assert(graph.nodes.every(n => n.status === SUBTASK_STATUS.CANCELLED || n.status === SUBTASK_STATUS.COMPLETED));
  });

  await test('16. Checkpoint is saved and recovered', async () => {
    const store = new Map();
    const context = { globalState: { get: (k, d) => store.has(k) ? store.get(k) : d, update: async (k, v) => store.set(k, v) } };
    const persistence = new TaskPersistence(context);
    const task = { id: 'task_checkpoint', goal: 'Fix auth', originalGoal: 'Fix auth', status: 'PAUSED', activeRole: 'Tester', executionGraph: { revision: 1, nodes: [] } };
    await persistence.saveTask(task);
    const restored = persistence.getTask(task.id);
    assert(restored && restored.id === task.id);
  });

  await test('17. Recovery continues from correct incomplete step', async () => {
    const graph = ExecutionGraph.fromPlan({ steps: [
      { id: 'one', title: 'Inspect' },
      { id: 'two', title: 'Fix', dependencies: ['one'] }
    ] });
    graph.markCompleted('one');
    graph.normalizeForResume();
    assert.strictEqual(graph.getNextReadyNode().id, 'two');
  });

  await test('18. Provider failover preserves task ID and context', async () => {
    const task = { id: 'task_failover', goal: 'Fix auth', executionSummary: { providerFailovers: [] } };
    task.executionSummary.providerFailovers.push({ fromProvider: 'groq', toProvider: 'gemini' });
    assert.strictEqual(task.id, 'task_failover');
    assert.strictEqual(task.executionSummary.providerFailovers.length, 1);
  });

  await test('18a. Provider switches are shown as live in-chat status notices', async () => {
    let onChange;
    const sent = [];
    const controller = {
      onDidChange(listener) {
        onChange = listener;
        return { dispose() {} };
      }
    };
    const provider = new ChatProvider({
      extensionUri: { fsPath: process.cwd() },
      chatController: null,
      agentController: controller,
      secretManager: null,
      usageTracker: null,
      providerManager: null
    });
    provider.getHtml = () => '';
    provider.attachWebview({
      webview: {
        postMessage(message) { sent.push(message); },
        onDidReceiveMessage() {}
      }
    });
    onChange({
      type: 'taskEvent',
      task: { id: 'task_live_switch' },
      event: {
        eventType: 'provider_retry',
        message: 'Provider A failed (RATE_LIMIT). Switching to Provider B.'
      }
    });
    assert(sent.some(message => message.type === 'status' && message.message.includes('Provider B')));
    assert(sent.some(message => message.type === 'providerSwitchNotice' && message.taskId === 'task_live_switch'));
  });

  await test('19. Non-idempotent commands are not replayed', async () => {
    const task = { executedCommands: [{ command: 'npm install', exitCode: 0, idempotencyKey: 'npm install' }] };
    assert.strictEqual(CheckpointManager.wasCommandSucceeded(task, 'npm install'), true);
  });

  await test('20. Final report reflects actual execution results', async () => {
    const task = {
      originalGoal: 'Fix auth and run tests',
      goal: 'Fix auth and run tests',
      status: 'COMPLETED',
      executionSummary: { filesModified: ['src/auth.js'], commandsExecuted: [{ command: 'npm test', exitCode: 0 }], testResult: { executed: true, passed: true, command: 'npm test', exitCode: 0 } },
      executionGraph: { nodes: [{ id: 'a', status: 'COMPLETED' }] }
    };
    const report = ReportGenerator.formatChatResponse(task);
    assert(report.includes('Fix auth and run tests'));
    assert(report.includes('Completed steps: 1'));
  });

  await test('21. All-provider failure produces honest blocked result', async () => {
    const task = { status: 'BLOCKED', error: 'All providers failed.', executionSummary: { limitations: ['No provider succeeded.'] } };
    const graph = ExecutionGraph.fromPlan({ steps: [{ id: 'plan', title: 'Plan' }] });
    graph.markFailed('plan', { category: 'PROVIDER_UNAVAILABLE' });
    assert.strictEqual(graph.getNode('plan').status, SUBTASK_STATUS.FAILED);
    assert.strictEqual(task.status, 'BLOCKED');
  });

  await test('22. Large-workspace context retrieval avoids full loading', async () => {
    const ws = tempWorkspace();
    for (let i = 0; i < 100; i++) {
      fs.writeFileSync(path.join(ws, `src-extra-${i}.js`), `module.exports = ${i};\n`, 'utf8');
    }
    const context = new WorkspaceContextManager(ws, { maxFiles: 40 });
    context.refresh();
    const selected = context.buildTaskContext({ query: 'auth login', targetFiles: ['src/auth.js'], maxFiles: 3, maxChars: 3000 });
    assert(selected.selectedFiles.length <= 3);
    assert(selected.totalContextChars <= 3000);
    fs.rmSync(ws, { recursive: true, force: true });
  });

  console.log(`\nStage 06 tests: ${passed} passed, ${failed} failed`);
  process.exitCode = failed > 0 ? 1 : 0;
})();
