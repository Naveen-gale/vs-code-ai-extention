'use strict';

/**
 * Laven Stage 04 — Full Audit & Section 10 Mandatory End-to-End Test Suite
 * Tests:
 *  - Paths containing spaces (real Python execution)
 *  - Unrelated process isolation during cancellation
 *  - Mode persistence across newChat / loadSession & restart
 *  - Section 10 E2E Tests A (Full Access), B (Manual), C (Workspace Auto),
 *    D (broken.py ZeroDivisionError recovery), E (Workflow continuity),
 *    F (Provider failover), G (Cancellation).
 */

const assert = require('assert');
const { EventEmitter } = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

console.log('================================================================');
console.log('   RUNNING LAVEN STAGE 04: FULL AUDIT & MANDATORY E2E SUITE     ');
console.log('================================================================\n');

const mockVscode = {
  window: {
    activeTextEditor: null,
    showInformationMessage: async () => 'OK',
    showWarningMessage: async () => 'OK',
    showErrorMessage: async () => 'OK',
    showTextDocument: async () => {}
  },
  commands: {
    registerCommand: () => ({ dispose: () => {} }),
    executeCommand: async () => {}
  },
  workspace: {
    textDocuments: [],
    workspaceFolders: [],
    getConfiguration: () => ({ get: (_k, fallback) => fallback }),
    openTextDocument: async (uri) => ({ uri })
  },
  env: { clipboard: { writeText: async () => {} } },
  Uri: {
    file: (p) => ({ fsPath: p, scheme: 'file' }),
    joinPath: (base, ...segs) => ({ fsPath: path.join(base.fsPath || base, ...segs), scheme: 'file' })
  }
};

const origReq = Module.prototype.require;
Module.prototype.require = function (id) {
  if (id === 'vscode') return mockVscode;
  return origReq.apply(this, arguments);
};

const { AGENT_STATES } = require('../src/agent/agentStates');
const { AgentController } = require('../src/agent/agentController');
const { ChatController } = require('../src/chat/chatController');
const { ChatProvider } = require('../src/ui/chatProvider');
const { SecretManager } = require('../src/security/secretManager');
const { ProviderManager } = require('../src/providers/providerManager');
const { UsageTracker } = require('../src/usage/usageTracker');
const { SmartQuotaManager } = require('../src/quota/smartQuotaManager');
const { PROVIDERS } = require('../src/config/providers');
const { HttpError } = require('../src/utils/httpClient');
const { TerminalPermissionMode } = require('../src/agent/tools/commandPolicy');
const { executeCommand, stopTaskProcesses, getTaskProcesses } = require('../src/agent/tools/terminalTools');

class MockSecrets {
  constructor() { this.map = new Map(); }
  async store(k, v) { this.map.set(k, v); }
  async get(k) { return this.map.get(k) || null; }
  async delete(k) { this.map.delete(k); }
}

class MockMemento {
  constructor() { this.map = new Map(); }
  get(k, fallback) { return this.map.has(k) ? this.map.get(k) : fallback; }
  async update(k, v) {
    if (v === undefined) this.map.delete(k);
    else this.map.set(k, v);
  }
}

async function createStack(workspaceRoot, providerFactory, opts = {}) {
  const secrets = opts.secrets || new MockSecrets();
  const globalState = opts.globalState || new MockMemento();
  const projectRoot = path.resolve(__dirname, '..');
  const context = {
    secrets,
    globalState,
    subscriptions: [],
    extensionUri: { fsPath: projectRoot }
  };
  const secretManager = new SecretManager(secrets);
  const usageTracker = new UsageTracker(globalState);
  const providerManager = new ProviderManager(context, secretManager);
  const quotaManager = new SmartQuotaManager({ providerManager, secretManager, usageTracker, context });

  await secretManager.storeApiKey(PROVIDERS.OPENROUTER, 'sk-or-v1-test-key-1234567890');
  await providerManager.setProviderConfiguration(PROVIDERS.OPENROUTER, {
    model: 'meta-llama/llama-3.3-70b-instruct:free',
    selectionMode: 'manual',
    priority: 1
  });
  if (opts.withFallbackGroq) {
    await secretManager.storeApiKey(PROVIDERS.GROQ, 'gsk_test_fallback_key_1234567890');
    await providerManager.setProviderConfiguration(PROVIDERS.GROQ, {
      model: 'llama-3.3-70b-versatile',
      selectionMode: 'manual',
      priority: 2
    });
  }
  await providerManager.setActiveProvider(PROVIDERS.OPENROUTER);

  const chatController = new ChatController({ secretManager, usageTracker, providerManager, context });
  const agentController = new AgentController({
    providerManager,
    secretManager,
    usageTracker,
    quotaManager,
    context,
    workspaceRoot,
    providerFactory
  });
  agentController.initialize();
  const chatProvider = new ChatProvider({
    extensionUri: context.extensionUri,
    chatController,
    agentController,
    secretManager,
    usageTracker,
    providerManager,
    quotaManager
  });
  const posted = [];
  chatProvider.attachWebview({
    webview: {
      options: {},
      html: '',
      onDidReceiveMessage: () => {},
      postMessage: (m) => posted.push(m)
    }
  });
  return { agentController, chatProvider, posted, globalState, secrets };
}

function makeMandatoryWorkspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'laven-s4-e2e-'));
  fs.writeFileSync(path.join(dir, 'test.py'), 'print("Laven Stage 04 works")\n', 'utf8');
  fs.writeFileSync(
    path.join(dir, 'broken.py'),
    'def divide(a, b):\n    return a / b\n\nprint(divide(10, 0))\n',
    'utf8'
  );
  return dir;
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
    console.error(`[FAIL] ${name}\n       ${err.stack || err.message}`);
  }
}

(async () => {
  await test('E2E Test A (Full Access): Runs test.py without ordinary approval popup & captures real output', async () => {
    const dir = makeMandatoryWorkspace();
    try {
      const stack = await createStack(dir, { create: () => ({ complete: async () => ({ text: '{}' }) }) });
      await stack.chatProvider.handleMessage({ command: 'setTerminalPermissionMode', mode: TerminalPermissionMode.FULL_ACCESS });

      let terminalPromptCount = 0;
      stack.agentController.onDidChange((evt) => {
        if (evt.type === 'approvalRequired' && evt.approval && evt.approval.kind === 'terminal') {
          terminalPromptCount++;
        }
      });

      // Ensure newChat does not reset Full Access
      await stack.chatProvider.handleMessage({ command: 'newChat' });
      assert.strictEqual(stack.agentController.getTerminalPermissionMode(), TerminalPermissionMode.FULL_ACCESS);

      await stack.chatProvider.handleMessage({ command: 'sendMessage', text: 'Run test.py' });
      const task = stack.agentController.getActiveTask();
      assert.strictEqual(terminalPromptCount, 0);
      assert.strictEqual(task.status, AGENT_STATES.COMPLETED);
      assert.ok(task.executionSummary.testResult.output.includes('Laven Stage 04 works'));
      assert.ok(task.finalMessage.includes('Verification passed'));
      assert.ok(!task.finalMessage.includes('Laven Stage 04 works'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await test('E2E Test B (Manual): Requests approval before executing test.py', async () => {
    const dir = makeMandatoryWorkspace();
    try {
      const stack = await createStack(dir, { create: () => ({ complete: async () => ({ text: '{}' }) }) });
      await stack.chatProvider.handleMessage({ command: 'setTerminalPermissionMode', mode: TerminalPermissionMode.MANUAL });

      let sawApproval = false;
      stack.agentController.onDidChange((evt) => {
        if (evt.type === 'approvalRequired' && evt.approval && evt.approval.kind === 'terminal') {
          sawApproval = true;
          assert.ok(evt.approval.command.includes('test.py'));
          setImmediate(() => {
            stack.chatProvider.handleMessage({
              command: 'agentDecision',
              approvalId: evt.approval.approvalId,
              taskId: evt.approval.taskId,
              decision: 'allow_once'
            });
          });
        }
      });

      await stack.chatProvider.handleMessage({ command: 'sendMessage', text: 'Run test.py' });
      const task = stack.agentController.getActiveTask();
      assert.strictEqual(sawApproval, true);
      assert.strictEqual(task.status, AGENT_STATES.COMPLETED);
      assert.ok(task.executionSummary.testResult.output.includes('Laven Stage 04 works'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await test('E2E Test C (Workspace Auto): Safe command runs automatically; unsafe command requests approval without executing', async () => {
    const dir = makeMandatoryWorkspace();
    try {
      const stack = await createStack(dir, { create: () => ({ complete: async () => ({ text: '{}' }) }) });
      await stack.chatProvider.handleMessage({ command: 'setTerminalPermissionMode', mode: TerminalPermissionMode.WORKSPACE_AUTO });

      let safePrompted = false;
      stack.agentController.onDidChange((evt) => {
        if (evt.type === 'approvalRequired' && evt.approval && evt.approval.kind === 'terminal') {
          safePrompted = true;
        }
      });

      await stack.chatProvider.handleMessage({ command: 'sendMessage', text: 'Run test.py' });
      assert.strictEqual(safePrompted, false);
      assert.strictEqual(stack.agentController.getActiveTask().status, AGENT_STATES.COMPLETED);

      // Unsafe command must request approval and remain unexecuted on deny
      const stack2 = await createStack(dir, { create: () => ({ complete: async () => ({ text: '{}' }) }) });
      await stack2.chatProvider.handleMessage({ command: 'setTerminalPermissionMode', mode: TerminalPermissionMode.WORKSPACE_AUTO });
      let unsafePrompted = false;
      let unsafeSpawned = false;
      stack2.agentController._spawnFn = () => {
        unsafeSpawned = true;
        throw new Error('Must not execute denied unsafe command');
      };
      stack2.agentController.onDidChange((evt) => {
        if (evt.type === 'approvalRequired' && evt.approval && evt.approval.kind === 'terminal') {
          unsafePrompted = true;
          assert.strictEqual(evt.approval.isDestructive, true);
          setImmediate(() => {
            stack2.chatProvider.handleMessage({
              command: 'agentDecision',
              approvalId: evt.approval.approvalId,
              taskId: evt.approval.taskId,
              decision: 'deny'
            });
          });
        }
      });

      const unsafeTask = await stack2.agentController.startTask('Delete build output', {
        workspaceRoot: dir,
        explicitCommands: ['rm -rf build']
      });
      assert.strictEqual(unsafePrompted, true);
      assert.strictEqual(unsafeSpawned, false);
      assert.strictEqual(unsafeTask.status, AGENT_STATES.CANCELLED);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await test('E2E Test D (broken.py recovery): Detects ZeroDivisionError, waits for Stage 03 approval, applies fix, reruns and verifies', async () => {
    const dir = makeMandatoryWorkspace();
    try {
      const brokenPath = path.join(dir, 'broken.py');
      const originalBroken = fs.readFileSync(brokenPath, 'utf8');
      let seenStderrInPrompt = false;

      const stack = await createStack(dir, {
        create: () => ({
          providerId: PROVIDERS.OPENROUTER,
          complete: async (msgs, cfg) => {
            if (cfg && cfg.systemPrompt && cfg.systemPrompt.includes('Developer role')) {
              const promptContent = msgs.map(m => m.content).join('\n');
              if (promptContent.includes('ZeroDivisionError')) {
                seenStderrInPrompt = true;
              }
              return {
                text: JSON.stringify({
                  summary: 'Guard against b == 0 in divide() and return None with explicit assumption.',
                  assumptions: ['Returning None when b == 0 avoids ZeroDivisionError; callers may adjust if exception or 0 is preferred.'],
                  changes: [{
                    filePath: 'broken.py',
                    action: 'modify',
                    reason: 'Handle division by zero safely',
                    edits: [{
                      startLine: 1,
                      endLine: 2,
                      expectedText: 'def divide(a, b):\n    return a / b',
                      replacementText: 'def divide(a, b):\n    if b == 0:\n        return None\n    return a / b'
                    }]
                  }]
                }),
                usage: { totalTokens: 65 }
              };
            }
            return { text: '{}', usage: { totalTokens: 10 } };
          }
        })
      });

      await stack.chatProvider.handleMessage({ command: 'setTerminalPermissionMode', mode: TerminalPermissionMode.WORKSPACE_AUTO });

      let fileApprovalPrompted = false;
      let fileUnchangedAtPromptTime = false;
      let terminalApprovalPrompted = false;
      stack.agentController.onDidChange((evt) => {
        if (evt.type === 'approvalRequired' && evt.approval) {
          if (evt.approval.kind === 'terminal') terminalApprovalPrompted = true;
          if (evt.approval.kind === 'file_edit') {
            fileApprovalPrompted = true;
            fileUnchangedAtPromptTime = fs.readFileSync(brokenPath, 'utf8') === originalBroken;
            setImmediate(() => {
              stack.chatProvider.handleMessage({
                command: 'agentDecision',
                approvalId: evt.approval.approvalId,
                taskId: evt.approval.taskId,
                decision: 'approve'
              });
            });
          }
        }
      });

      await stack.chatProvider.handleMessage({ command: 'sendMessage', text: 'Run broken.py and fix errors' });
      const task = stack.agentController.getActiveTask();
      assert.strictEqual(terminalApprovalPrompted, false, 'Workspace Auto must run safe python broken.py without terminal prompt');
      assert.strictEqual(seenStderrInPrompt, true, 'Real ZeroDivisionError must be passed to Developer');
      assert.strictEqual(fileApprovalPrompted, true, 'Workspace Auto must STILL demand Stage 03 file_edit approval');
      assert.strictEqual(fileUnchangedAtPromptTime, true, 'File must remain untouched until approved');
      assert.strictEqual(task.status, AGENT_STATES.COMPLETED);
      assert.strictEqual(task.executionSummary.commandsExecuted.length, 2);
      assert.strictEqual(task.executionSummary.commandsExecuted[0].exitCode, 1);
      assert.strictEqual(task.executionSummary.commandsExecuted[1].exitCode, 0);
      assert.ok(task.finalMessage.includes('None'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await test('E2E Test E & F (Workflow continuity + Provider failover): Preserves original task & completed commands across timeout failover', async () => {
    const dir = makeMandatoryWorkspace();
    try {
      fs.writeFileSync(path.join(dir, 'step_a.py'), 'print("STEP_A_DONE")\n', 'utf8');
      let seenOriginalGoal = false;

      const stack = await createStack(dir, {
        create: (providerId) => ({
          providerId,
          complete: async (msgs, cfg) => {
            if (providerId === PROVIDERS.OPENROUTER) {
              throw new HttpError('Request timed out after 45000ms', 408, null);
            }
            const joined = msgs.map(m => m.content).join('\n');
            if (joined.includes('Original user request: Run step_a.py and broken.py')) {
              seenOriginalGoal = true;
            }
            if (cfg && cfg.systemPrompt && cfg.systemPrompt.includes('Developer role')) {
              return {
                text: JSON.stringify({
                  summary: 'Guard division by zero in broken.py.',
                  changes: [{
                    filePath: 'broken.py',
                    action: 'modify',
                    edits: [{
                      startLine: 1,
                      endLine: 2,
                      expectedText: 'def divide(a, b):\n    return a / b',
                      replacementText: 'def divide(a, b):\n    return None if b == 0 else a / b'
                    }]
                  }]
                }),
                usage: { totalTokens: 50 }
              };
            }
            return { text: '{}', usage: { totalTokens: 10 } };
          }
        })
      }, { withFallbackGroq: true });

      await stack.chatProvider.handleMessage({ command: 'setTerminalPermissionMode', mode: TerminalPermissionMode.FULL_ACCESS });
      stack.agentController.onDidChange((evt) => {
        if (evt.type === 'approvalRequired' && evt.approval && evt.approval.kind === 'file_edit') {
          setImmediate(() => {
            stack.chatProvider.handleMessage({
              command: 'agentDecision',
              approvalId: evt.approval.approvalId,
              taskId: evt.approval.taskId,
              decision: 'approve'
            });
          });
        }
      });

      const task = await stack.agentController.startTask('Run step_a.py and broken.py and fix errors', {
        workspaceRoot: dir,
        explicitCommands: ['python step_a.py', 'python broken.py']
      });

      const stepARuns = task.executionSummary.commandsExecuted.filter(c => c.command === 'python step_a.py').length;
      assert.strictEqual(task.status, AGENT_STATES.COMPLETED);
      assert.strictEqual(seenOriginalGoal, true);
      assert.strictEqual(stepARuns, 1, 'Completed step_a.py must NOT repeat after provider failover');
      assert.strictEqual(task.provider, PROVIDERS.GROQ);
      assert.ok(task.executionSummary.providerFailovers.length >= 1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await test('E2E Test G + Paths with Spaces + Unrelated Process Isolation: Cancellation stops only task-owned process', async () => {
    const dir = makeMandatoryWorkspace();
    try {
      // 1. Real Python script inside folder with spaces
      const spacedDir = path.join(dir, 'dir with spaces');
      fs.mkdirSync(spacedDir, { recursive: true });
      fs.writeFileSync(path.join(spacedDir, 'hello space.py'), 'print("SPACE_PATH_OK")\n', 'utf8');

      const stackSpace = await createStack(dir, { create: () => ({ complete: async () => ({ text: '{}' }) }) });
      await stackSpace.chatProvider.handleMessage({ command: 'setTerminalPermissionMode', mode: TerminalPermissionMode.FULL_ACCESS });
      await stackSpace.chatProvider.handleMessage({ command: 'sendMessage', text: 'Run "dir with spaces/hello space.py"' });
      const spaceTask = stackSpace.agentController.getActiveTask();
      assert.strictEqual(spaceTask.status, AGENT_STATES.COMPLETED);
      assert.ok(spaceTask.executionSummary.testResult.output.includes('SPACE_PATH_OK'));

      // 2. Unrelated process isolation during cancellation
      let unrelatedKilled = false;
      const unrelatedPromise = executeCommand('node unrelated.js', {
        workspaceRoot: dir,
        approvalGranted: true,
        taskId: 'unrelated_task_99',
        isServer: true,
        serverStartupWaitMs: 30,
        spawnFn: () => {
          const child = new EventEmitter();
          child.pid = 88881;
          child.stdout = new EventEmitter();
          child.stderr = new EventEmitter();
          child.kill = () => { unrelatedKilled = true; };
          setTimeout(() => child.stdout.emit('data', Buffer.from('Listening on 3001\n')), 10);
          return child;
        }
      });
      await unrelatedPromise;
      assert.strictEqual(getTaskProcesses('unrelated_task_99').length, 1);

      let targetKilled = false;
      const stackCancel = await createStack(dir, { create: () => ({ complete: async () => ({ text: '{}' }) }) });
      await stackCancel.chatProvider.handleMessage({ command: 'setTerminalPermissionMode', mode: TerminalPermissionMode.FULL_ACCESS });
      stackCancel.agentController._spawnFn = () => {
        const child = new EventEmitter();
        child.pid = 88882;
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.kill = () => {
          targetKilled = true;
          setTimeout(() => child.emit('close', 130), 10);
        };
        return child;
      };

      const runPromise = stackCancel.agentController.startTask('Run sleeper.py', {
        workspaceRoot: dir,
        explicitCommands: ['python sleeper.py']
      });
      setTimeout(async () => {
        await stackCancel.agentController.cancelTask();
      }, 60);

      const cancelledTask = await runPromise;
      assert.strictEqual(targetKilled, true);
      assert.strictEqual(unrelatedKilled, false, 'Cancellation must NOT terminate unrelated processes');
      assert.strictEqual(cancelledTask.status, AGENT_STATES.CANCELLED);
      assert.strictEqual(getTaskProcesses('unrelated_task_99').length, 1);
      stopTaskProcesses('unrelated_task_99');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await test('E2E Test H (Create new file with typo/find): "creat app.py ... find even and odd nmbers" & "oky creat it now" create real app.py on disk', async () => {
    const dir = makeMandatoryWorkspace();
    try {
      const { classifyIntent, IntentRoute } = require('../src/agent/intentRouter');
      assert.strictEqual(
        classifyIntent('creat app.py in root in that write code find even and odd nmbers', { hasWorkspace: true }).route,
        IntentRoute.IMPLEMENT
      );
      assert.strictEqual(
        classifyIntent('oky creat it now', {
          hasWorkspace: true,
          previousTask: { status: 'INVESTIGATION_COMPLETED', investigationCompleted: true }
        }).route,
        IntentRoute.IMPLEMENT
      );
      assert.strictEqual(
        classifyIntent('creat file and add this code in that file', { hasWorkspace: true }).route,
        IntentRoute.IMPLEMENT
      );

      const stack = await createStack(dir, {
        create: () => ({
          providerId: PROVIDERS.OPENROUTER,
          complete: async (_msgs, cfg) => {
            if (cfg && cfg.systemPrompt && cfg.systemPrompt.includes('Developer role')) {
              return {
                text: JSON.stringify({
                  summary: 'Create app.py with even/odd number finder.',
                  changes: [{
                    filePath: 'app.py',
                    action: 'create',
                    reason: 'Create app.py as requested',
                    newContent: 'def separate_even_odd(nums):\n    return [n for n in nums if n % 2 == 0], [n for n in nums if n % 2 != 0]\n\nprint(separate_even_odd([1, 2, 3, 4]))\n'
                  }]
                }),
                usage: { totalTokens: 45 }
              };
            }
            return { text: '{}', usage: { totalTokens: 10 } };
          }
        })
      });

      let approvalSeen = false;
      stack.agentController.onDidChange((evt) => {
        if (evt.type === 'approvalRequired' && evt.approval && evt.approval.kind === 'file_edit') {
          approvalSeen = true;
          setImmediate(() => {
            stack.chatProvider.handleMessage({
              command: 'agentDecision',
              approvalId: evt.approval.approvalId,
              taskId: evt.approval.taskId,
              decision: 'approve'
            });
          });
        }
      });

      await stack.chatProvider.handleMessage({
        command: 'sendMessage',
        text: 'creat app.py in root in that write code find even and odd nmbers'
      });
      const task = stack.agentController.getActiveTask();
      assert.strictEqual(approvalSeen, true);
      assert.strictEqual(task.status, AGENT_STATES.COMPLETED);
      assert.ok(fs.existsSync(path.join(dir, 'app.py')), 'app.py must actually exist on disk');
      assert.ok(task.executionSummary.filesCreated.includes('app.py'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  console.log(`\n================================================================`);
  console.log(`TOTAL STAGE 04 AUDIT & E2E TESTS: ${passed + failed}`);
  console.log(`PASSED: ${passed}`);
  console.log(`FAILED: ${failed}`);
  console.log(`================================================================`);
  process.exit(failed > 0 ? 1 : 0);
})();
