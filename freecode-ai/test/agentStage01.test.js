'use strict';

/**
 * Laven Stage 01 — Coding Agent UI Integration & Task Orchestrator Test Suite
 *
 * Covers:
 * 1. Agent tab integration inside existing Webview & SidebarProvider (no separate sidebar/icon).
 * 2. Existing Chat workflow remains functional alongside Agent.
 * 3. Task creation & Stage 01 Planner execution with FreeLLMAPI (http://127.0.0.1:31415/v1) & ModelRouter.
 * 4. Valid state transitions across orchestrator pipeline.
 * 5. Invalid state transition rejection.
 * 6. Logical roles & Stage 01 tool boundary enforcement (no file writes / no shell commands).
 * 7. Pause and resume (in-flight abort recovery & persisted restoration).
 * 8. Cancellation (mid-flight and from paused/waiting).
 * 9. Provider failure & API key survival & honest non-zero usage reporting.
 * 10. Quota failure (daily budget / HTTP 429 cooldown) & priority fallback routing.
 * 11. Duplicate task execution prevention.
 * 12. Task persistence & secret/workspace sanitization across simulated restart.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Module = require('module');

console.log('================================================================');
console.log('   RUNNING LAVEN STAGE 01: AGENT UI & ORCHESTRATOR TEST SUITE   ');
console.log('================================================================\n');

// In-memory VS Code mock environment
const configStore = new Map([
  ['laven.inline.enabled', true],
  ['laven.inline.completionMode', 'hybrid'],
  ['laven.inline.dailyRequestBudget', 500]
]);

const registeredCommands = new Map();
const registeredViews = new Map();

const mockVscode = {
  window: {
    showInformationMessage: async () => 'OK',
    showWarningMessage: async () => 'OK',
    showErrorMessage: async () => 'OK',
    showQuickPick: async (items) => (Array.isArray(items) ? items[0] : undefined),
    showInputBox: async () => 'mock-input',
    registerWebviewViewProvider: (id, provider) => {
      registeredViews.set(id, provider);
      return { dispose: () => registeredViews.delete(id) };
    },
    createStatusBarItem: () => ({
      text: '',
      tooltip: '',
      command: '',
      show: () => {},
      dispose: () => {}
    })
  },
  commands: {
    registerCommand: (id, handler) => {
      registeredCommands.set(id, handler);
      return { dispose: () => registeredCommands.delete(id) };
    },
    executeCommand: async (id, ...args) => {
      if (registeredCommands.has(id)) {
        return await registeredCommands.get(id)(...args);
      }
    }
  },
  workspace: {
    getConfiguration: (section) => ({
      get: (key, fallback) => {
        const k = `${section}.${key}`;
        return configStore.has(k) ? configStore.get(k) : fallback;
      },
      has: (key) => configStore.has(`${section}.${key}`),
      update: async (key, val) => {
        configStore.set(`${section}.${key}`, val);
      }
    })
  },
  languages: {
    registerInlineCompletionItemProvider: () => ({ dispose: () => {} })
  },
  ConfigurationTarget: { Global: 1 },
  StatusBarAlignment: { Right: 2 },
  MarkdownString: class {
    constructor(val = '') { this.value = val; this.isTrusted = false; }
  },
  Range: class { constructor(s, e) { this.start = s; this.end = e; } },
  Position: class { constructor(l, c) { this.line = l; this.character = c; } },
  InlineCompletionItem: class { constructor(t, r) { this.insertText = t; this.range = r; } },
  env: {
    clipboard: { writeText: async () => {} }
  },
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

const { AGENT_STATES, isValidTransition, validateTransition } = require('../src/agent/agentStates');
const { AgentToolRegistry, ToolCategory } = require('../src/agent/toolRegistry');
const { AGENT_ROLES, RoleRegistry } = require('../src/agent/roles/agentRoles');
const { Planner } = require('../src/agent/planner');
const { TaskPersistence } = require('../src/agent/taskPersistence');
const { AgentController } = require('../src/agent/agentController');
const { SecretManager } = require('../src/security/secretManager');
const { ProviderManager } = require('../src/providers/providerManager');
const { UsageTracker } = require('../src/usage/usageTracker');
const { SmartQuotaManager } = require('../src/quota/smartQuotaManager');
const { ChatController } = require('../src/chat/chatController');
const { ChatProvider } = require('../src/ui/chatProvider');
const { PROVIDERS } = require('../src/config/providers');
const httpClient = require('../src/utils/httpClient');
const extension = require('../src/extension');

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

function createDeps() {
  const secrets = new MockSecrets();
  const globalState = new MockMemento();
  const context = {
    secrets,
    globalState,
    subscriptions: [],
    extensionUri: { fsPath: path.resolve(__dirname, '..') }
  };
  const secretManager = new SecretManager(secrets);
  const usageTracker = new UsageTracker(globalState);
  const providerManager = new ProviderManager(context, secretManager);
  const quotaManager = new SmartQuotaManager({
    providerManager,
    secretManager,
    usageTracker,
    context
  });
  return { context, secrets, globalState, secretManager, usageTracker, providerManager, quotaManager };
}

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`[PASS] ${name}`);
    passed++;
  } catch (err) {
    console.error(`[FAIL] ${name}`);
    console.error(`       Error: ${err.message}`);
    failed++;
  }
}

(async () => {
  const projectRoot = path.resolve(__dirname, '..');

  // TEST 1: Existing Webview UI & Single Sidebar Integration
  await test('TEST 1: Unified Chat & History UI stays in single sidebar without separate Agent tab', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8'));
    assert.strictEqual(pkg.contributes.viewsContainers.activitybar.length, 1, 'Must keep single Activity Bar container');
    assert.strictEqual(pkg.contributes.views.freecodeAI.length, 1, 'Must keep single Sidebar webview');
    assert.strictEqual(pkg.contributes.views.freecodeAI[0].id, 'freecodeAI.sidebar');

    const html = fs.readFileSync(path.join(projectRoot, 'src/ui/webview/index.html'), 'utf8');
    const css = fs.readFileSync(path.join(projectRoot, 'src/ui/webview/style.css'), 'utf8');
    const appJs = fs.readFileSync(path.join(projectRoot, 'src/ui/webview/app.js'), 'utf8');

    // Simplified final nav bar: Chat and History only; Providers & Usage tabs removed from top bar
    assert.ok(html.includes('data-tab="chat"'), 'Chat tab must remain present');
    assert.ok(html.includes('data-tab="history"'), 'History tab must remain present');
    assert.ok(!html.includes('data-tab="settings"'), 'Providers tab must be removed from top nav');
    assert.ok(!html.includes('data-tab="dashboard"'), 'Usage tab must be removed from top nav');
    assert.ok(!html.includes('data-tab="agent"'), 'Separate Agent tab must NOT exist');
    assert.ok(!html.includes('id="view-agent"'), 'Separate Agent view must NOT exist');

    // Unified Chat composer controls present (provider selector pill + combined Send/Stop button, no attach/voice)
    const requiredIds = [
      'id="prompt-input"',
      'id="btn-send"',
      'id="btn-stop-agent"',
      'id="composer-provider-btn"',
      'id="composer-provider-icon"',
      'id="manage-modal"',
      'id="chat-approval-bar"',
      'id="approval-diff-preview"',
      'id="approval-command-box"',
      'id="view-history"'
    ];
    for (const marker of requiredIds) {
      assert.ok(html.includes(marker), `index.html missing ${marker}`);
    }

    assert.ok(css.includes('.chat-approval-bar'), 'style.css must style chat approval bar');
    assert.ok(css.includes('.stop-agent-btn'), 'style.css must style stop button');
    assert.ok(appJs.includes('agentApprovalRequired'), 'app.js must handle agentApprovalRequired');
    assert.ok(appJs.includes('agentDecision'), 'app.js must dispatch agentDecision');
    assert.ok(appJs.includes('stopAgentTask'), 'app.js must dispatch stopAgentTask');

    // Extension activation registers single view provider cleanly
    registeredViews.clear();
    const { context } = createDeps();
    extension.activate(context);
    assert.strictEqual(registeredViews.size, 1, 'Extension must register only 1 WebviewViewProvider');
    assert.ok(registeredViews.has('freecodeAI.sidebar'));
  });

  // TEST 2: Existing Chat Still Works Alongside Agent
  await test('TEST 2: Existing Chat workflow continues to work cleanly with Agent integration', async () => {
    const deps = createDeps();
    await deps.secretManager.storeApiKey(PROVIDERS.FREELLMAPI, 'free-key-chat');
    await deps.providerManager.setProviderConfiguration(PROVIDERS.FREELLMAPI, {
      endpoint: 'http://127.0.0.1:31415/v1',
      model: 'mock-coder',
      selectionMode: 'manual'
    });
    await deps.providerManager.setActiveProvider(PROVIDERS.FREELLMAPI);

    const chatController = new ChatController({
      secretManager: deps.secretManager,
      usageTracker: deps.usageTracker,
      providerManager: deps.providerManager
    });
    const agentController = new AgentController(deps);
    agentController.initialize();

    const chatProvider = new ChatProvider({
      extensionUri: deps.context.extensionUri,
      chatController,
      agentController,
      secretManager: deps.secretManager,
      usageTracker: deps.usageTracker,
      providerManager: deps.providerManager,
      quotaManager: deps.quotaManager
    });

    const posted = [];
    chatProvider.attachWebview({
      webview: {
        options: {},
        set html(_) {},
        postMessage: (m) => posted.push(m),
        onDidReceiveMessage: () => {}
      }
    });

    const originalFetch = global.fetch;
    global.fetch = async (url, opts) => {
      assert.ok(url.startsWith('http://127.0.0.1:31415/v1'), 'Must use configured FreeLLMAPI endpoint');
      return {
        ok: true,
        body: {
          getReader: () => {
            const chunks = [
              'data: {"choices":[{"delta":{"content":"function ok() { return true; }"},"finish_reason":"stop"}]}\n',
              'data: [DONE]\n'
            ];
            return {
              read: async () => chunks.length
                ? { done: false, value: Buffer.from(chunks.shift()) }
                : { done: true }
            };
          }
        }
      };
    };

    try {
      await chatProvider.handleMessage({ command: 'webviewReady' });
      assert.ok(posted.some(m => m.type === 'init'), 'webviewReady should emit init');
      assert.ok(posted.some(m => m.type === 'chatHistoryUpdated'), 'webviewReady should emit chatHistoryUpdated');
      assert.ok(!posted.some(m => m.type === 'agentStateUpdated'), 'Separate agent dashboard events must not emit in unified Chat');

      await chatProvider.handleMessage({ command: 'sendMessage', text: 'Write an ok function' });
      const added = posted.filter(m => m.type === 'messageAdded');
      assert.ok(added.some(m => m.message.role === 'assistant' && m.message.content.includes('ok()')), 'Chat reply must work');
    } finally {
      global.fetch = originalFetch;
    }
  });

  // TEST 3: Task Creation & Stage 01 Task Planning with FreeLLMAPI & ModelRouter
  await test('TEST 3: Task creation and Stage 01 planning execute via FreeLLMAPI (http://127.0.0.1:31415/v1) & ModelRouter', async () => {
    const deps = createDeps();
    await deps.secretManager.storeApiKey(PROVIDERS.FREELLMAPI, 'test-free-token');
    await deps.providerManager.setProviderConfiguration(PROVIDERS.FREELLMAPI, {
      endpoint: 'http://127.0.0.1:31415/v1',
      selectionMode: 'auto'
    });
    await deps.providerManager.setActiveProvider(PROVIDERS.FREELLMAPI);

    const originalReq = httpClient.request;
    let capturedUrl = null;
    let capturedBody = null;
    httpClient.request = async (url, opts) => {
      if (url.endsWith('/models')) {
        return { data: [{ id: 'auto:smart' }, { id: 'qwen-coder' }] };
      }
      capturedUrl = url;
      capturedBody = JSON.parse(opts.body);
      return {
        choices: [{
          message: {
            content: '<think>private chain of thought must be stripped</think>\n```json\n' + JSON.stringify({
              title: 'Add health check endpoint',
              summary: 'Add a read-only /health endpoint returning service status.',
              nextStage: 'INVESTIGATING',
              requiredWork: ['Inspect HTTP router setup', 'Define /health response schema'],
              steps: [
                { title: 'Locate HTTP server module', role: 'Investigator', description: 'Find where routes are registered.' },
                { title: 'Add /health handler', role: 'Developer', description: 'Return HTTP 200 JSON payload.' },
                { title: 'Add unit test', role: 'Tester', description: 'Verify status 200 payload.' }
              ],
              approvalNotes: 'Confirm endpoint path before Stage 02 editing.'
            }) + '\n```'
          },
          finish_reason: 'stop'
        }],
        usage: { prompt_tokens: 120, completion_tokens: 85, total_tokens: 205 }
      };
    };

    try {
      const controller = new AgentController(deps);
      controller.initialize();

      const liveEvents = [];
      controller.onDidChange((evt) => {
        if (evt.type === 'taskEvent' && evt.event) {
          liveEvents.push(evt.event.message);
        }
      });

      const task = await controller.startTask('Create a /health API endpoint and unit tests', { planOnly: true });
      assert.strictEqual(capturedUrl, 'http://127.0.0.1:31415/v1/chat/completions');
      assert.strictEqual(capturedBody.model, 'auto:smart', 'ModelRouter must route agent taskType to auto:smart');
      assert.strictEqual(task.planningCompleted, true, 'planningCompleted must be tracked distinctly');
      assert.strictEqual(task.executionCompleted, false, 'Plan-only run must not claim executionCompleted');
      assert.strictEqual(task.verificationSatisfied, false, 'Plan-only run must not claim verificationSatisfied');
      assert.strictEqual(task.status, AGENT_STATES.WAITING_FOR_APPROVAL);
      assert.strictEqual(task.activeRole, AGENT_ROLES.PLANNER);
      assert.strictEqual(task.title, 'Add health check endpoint');
      assert.strictEqual(task.plan.steps.length, 3);
      assert.ok(task.finalMessage.includes('Plan prepared. Workspace investigation and implementation are not yet completed.'));
      assert.ok(!JSON.stringify(task).includes('private chain of thought'), 'Raw internal reasoning must never be displayed');

      // Observable progress events in backend timeline
      for (const expectedMsg of [
        'Understanding the task.',
        'Plan prepared.',
        'Plan prepared. Workspace investigation and implementation are not yet completed.'
      ]) {
        assert.ok(liveEvents.includes(expectedMsg), `Missing expected live event: ${expectedMsg}`);
      }

      // Usage recorded accurately and never zero
      assert.strictEqual(task.usage.requests, 1);
      assert.strictEqual(task.usage.totalTokens, 205);
      const provStats = deps.usageTracker.storage.getProviderStats(PROVIDERS.FREELLMAPI);
      assert.strictEqual(provStats.totalRequests, 1);
      assert.strictEqual(provStats.tokens.total, 205);
    } finally {
      httpClient.request = originalReq;
    }
  });

  // TEST 4: Valid State Transitions
  await test('TEST 4: Orchestrator validates all valid structured state transitions', () => {
    const validPairs = [
      [AGENT_STATES.IDLE, AGENT_STATES.PLANNING],
      [AGENT_STATES.PLANNING, AGENT_STATES.INVESTIGATING],
      [AGENT_STATES.PLANNING, AGENT_STATES.WAITING_FOR_APPROVAL],
      [AGENT_STATES.PLANNING, AGENT_STATES.PAUSED],
      [AGENT_STATES.PLANNING, AGENT_STATES.FAILED],
      [AGENT_STATES.PLANNING, AGENT_STATES.CANCELLED],
      [AGENT_STATES.INVESTIGATING, AGENT_STATES.WAITING_FOR_APPROVAL],
      [AGENT_STATES.INVESTIGATING, AGENT_STATES.EDITING],
      [AGENT_STATES.WAITING_FOR_APPROVAL, AGENT_STATES.EDITING],
      [AGENT_STATES.WAITING_FOR_APPROVAL, AGENT_STATES.EXECUTING],
      [AGENT_STATES.WAITING_FOR_APPROVAL, AGENT_STATES.REVIEWING],
      [AGENT_STATES.EDITING, AGENT_STATES.TESTING],
      [AGENT_STATES.EXECUTING, AGENT_STATES.TESTING],
      [AGENT_STATES.TESTING, AGENT_STATES.REVIEWING],
      [AGENT_STATES.REVIEWING, AGENT_STATES.COMPLETED],
      [AGENT_STATES.PAUSED, AGENT_STATES.PLANNING],
      [AGENT_STATES.PAUSED, AGENT_STATES.WAITING_FOR_APPROVAL],
      [AGENT_STATES.PAUSED, AGENT_STATES.CANCELLED]
    ];

    for (const [from, to] of validPairs) {
      assert.strictEqual(isValidTransition(from, to), true, `Expected valid transition: ${from} -> ${to}`);
      assert.doesNotThrow(() => validateTransition(from, to));
    }
  });

  // TEST 5: Invalid State Transitions
  await test('TEST 5: Orchestrator rejects invalid state transitions explicitly', () => {
    const invalidPairs = [
      [AGENT_STATES.IDLE, AGENT_STATES.EDITING],
      [AGENT_STATES.IDLE, AGENT_STATES.TESTING],
      [AGENT_STATES.IDLE, AGENT_STATES.COMPLETED],
      [AGENT_STATES.IDLE, AGENT_STATES.PAUSED],
      [AGENT_STATES.PLANNING, AGENT_STATES.EDITING],
      [AGENT_STATES.PLANNING, AGENT_STATES.TESTING],
      [AGENT_STATES.PLANNING, AGENT_STATES.PLANNING],
      [AGENT_STATES.WAITING_FOR_APPROVAL, AGENT_STATES.COMPLETED],
      [AGENT_STATES.COMPLETED, AGENT_STATES.PLANNING],
      [AGENT_STATES.COMPLETED, AGENT_STATES.CANCELLED],
      [AGENT_STATES.FAILED, AGENT_STATES.PAUSED],
      [AGENT_STATES.CANCELLED, AGENT_STATES.WAITING_FOR_APPROVAL]
    ];

    for (const [from, to] of invalidPairs) {
      assert.strictEqual(isValidTransition(from, to), false, `Expected invalid transition: ${from} -> ${to}`);
      assert.throws(() => validateTransition(from, to), (err) => err.code === 'INVALID_STATE_TRANSITION');
    }
  });

  // TEST 6: Logical AI Roles & Approval-Gated Tool Registry Boundaries
  await test('TEST 6: Logical AI roles exist and default ToolRegistry blocks unapproved workspace edits & shell execution', async () => {
    const roleRegistry = RoleRegistry.createDefault();
    const roles = roleRegistry.list();
    const roleNames = roles.map(r => r.roleName);
    for (const expected of [
      AGENT_ROLES.PLANNER,
      AGENT_ROLES.INVESTIGATOR,
      AGENT_ROLES.DEVELOPER,
      AGENT_ROLES.REVIEWER,
      AGENT_ROLES.TESTER,
      AGENT_ROLES.DOCUMENTATION
    ]) {
      assert.ok(roleNames.includes(expected), `Missing logical role: ${expected}`);
    }
    assert.ok(roles.every(r => r.implemented === true), 'All 6 logical roles must be implemented in backend');

    // Default tool registry requires explicit approval for applyPatch & runCommand
    const defaultRegistry = AgentToolRegistry.createDefault();
    await assert.rejects(
      () => defaultRegistry.executeTool('applyPatch', { workspaceRoot: projectRoot, patchSet: { files: [] } }),
      (err) => err.code === 'APPROVAL_REQUIRED'
    );
    await assert.rejects(
      () => defaultRegistry.executeTool('runCommand', { workspaceRoot: projectRoot, command: 'echo hi' }),
      (err) => err.code === 'APPROVAL_REQUIRED'
    );

    // Optional Stage 01 strict policy still enforces STAGE_BOUNDARY_VIOLATION
    const restrictedRegistry = new AgentToolRegistry({
      stagePolicy: { stage: 1, allowWorkspaceModification: false, allowTerminalExecution: false }
    });
    restrictedRegistry.registerTool({
      name: 'writeFile',
      category: ToolCategory.EDIT,
      mutatesWorkspace: true,
      execute: async () => 'should-never-run'
    });
    restrictedRegistry.registerTool({
      name: 'runTerminalCommand',
      category: ToolCategory.TERMINAL,
      executesShell: true,
      execute: async () => 'should-never-run'
    });

    await assert.rejects(
      () => restrictedRegistry.executeTool('writeFile', {}),
      (err) => err.code === 'STAGE_BOUNDARY_VIOLATION'
    );
    await assert.rejects(
      () => restrictedRegistry.executeTool('runTerminalCommand', {}),
      (err) => err.code === 'STAGE_BOUNDARY_VIOLATION'
    );
  });

  // TEST 7: Pause and Resume (Mid-Flight & Waiting)
  await test('TEST 7: Pause aborts active planning cleanly without failure and Resume completes planning', async () => {
    const deps = createDeps();
    await deps.secretManager.storeApiKey(PROVIDERS.FREELLMAPI, 'free-token');
    await deps.providerManager.setProviderConfiguration(PROVIDERS.FREELLMAPI, {
      endpoint: 'http://127.0.0.1:31415/v1',
      model: 'coder-pro',
      selectionMode: 'manual'
    });
    await deps.providerManager.setActiveProvider(PROVIDERS.FREELLMAPI);

    let callNum = 0;
    let notifyFirstStarted = null;
    const firstCallStarted = new Promise(r => { notifyFirstStarted = r; });

    const controller = new AgentController({
      ...deps,
      providerFactory: {
        create: () => ({
          providerId: PROVIDERS.FREELLMAPI,
          model: 'coder-pro',
          complete: (msgs, cfg) => {
            callNum++;
            if (callNum === 1) {
              notifyFirstStarted();
              return new Promise((_, reject) => {
                if (cfg.signal && cfg.signal.aborted) {
                  const err = new Error('Aborted');
                  err.name = 'AbortError';
                  reject(err);
                  return;
                }
                cfg.signal.addEventListener('abort', () => {
                  const err = new Error('Aborted');
                  err.name = 'AbortError';
                  reject(err);
                });
              });
            }
            return Promise.resolve({
              text: JSON.stringify({
                title: 'Resumed Task Plan',
                summary: 'Plan generated cleanly after resume.',
                nextStage: 'INVESTIGATING',
                requiredWork: ['Check target files'],
                steps: [{ title: 'Inspect target', role: 'Investigator', description: 'Inspect modules.' }]
              }),
              usage: { promptTokens: 40, completionTokens: 30, totalTokens: 70, isEstimated: false }
            });
          }
        })
      }
    });

    const startPromise = controller.startTask('Build caching layer');
    await firstCallStarted;
    const paused = await controller.pauseTask();
    assert.strictEqual(paused.status, AGENT_STATES.PAUSED);
    assert.strictEqual(paused.pausedFromState, AGENT_STATES.PLANNING);

    const startResult = await startPromise;
    assert.strictEqual(startResult.status, AGENT_STATES.PAUSED, 'Aborted start due to pause must remain PAUSED');
    assert.strictEqual(deps.usageTracker.isCoolingDown(PROVIDERS.FREELLMAPI), false, 'Pause must NOT trigger cooldown');

    const resumed = await controller.resumeTask(paused.id);
    assert.strictEqual(resumed.status, AGENT_STATES.WAITING_FOR_APPROVAL);
    assert.strictEqual(resumed.title, 'Resumed Task Plan');
    assert.strictEqual(resumed.usage.requests, 2, 'Honest request count includes both sent requests');

    // Pause while WAITING_FOR_APPROVAL and resume back to WAITING_FOR_APPROVAL
    const pausedWaiting = await controller.pauseTask(resumed.id);
    assert.strictEqual(pausedWaiting.status, AGENT_STATES.PAUSED);
    assert.strictEqual(pausedWaiting.pausedFromState, AGENT_STATES.WAITING_FOR_APPROVAL);
    const resumedWaiting = await controller.resumeTask(resumed.id);
    assert.strictEqual(resumedWaiting.status, AGENT_STATES.WAITING_FOR_APPROVAL);
  });

  // TEST 8: Cancellation
  await test('TEST 8: Cancellation aborts active request and transitions cleanly to CANCELLED', async () => {
    const deps = createDeps();
    await deps.secretManager.storeApiKey(PROVIDERS.GEMINI, 'gem-key-cancel');
    await deps.providerManager.setActiveProvider(PROVIDERS.GEMINI);

    let abortedSignal = false;
    let notifyCancelStarted = null;
    const cancelStarted = new Promise(r => { notifyCancelStarted = r; });

    const controller = new AgentController({
      ...deps,
      providerFactory: {
        create: () => ({
          providerId: PROVIDERS.GEMINI,
          model: 'gemini-1.5-flash',
          complete: (_, cfg) => {
            notifyCancelStarted();
            return new Promise((_, reject) => {
              if (cfg.signal && cfg.signal.aborted) {
                abortedSignal = true;
                const err = new Error('Aborted');
                err.name = 'AbortError';
                reject(err);
                return;
              }
              cfg.signal.addEventListener('abort', () => {
                abortedSignal = true;
                const err = new Error('Aborted');
                err.name = 'AbortError';
                reject(err);
              });
            });
          }
        })
      }
    });

    const startPromise = controller.startTask('Generate authentication tests');
    await cancelStarted;
    const cancelled = await controller.cancelTask();
    assert.strictEqual(abortedSignal, true, 'AbortController must cancel in-flight provider request');
    assert.strictEqual(cancelled.status, AGENT_STATES.CANCELLED);
    assert.strictEqual(cancelled.activeRole, null);

    const settled = await startPromise;
    assert.strictEqual(settled.status, AGENT_STATES.CANCELLED);
  });

  // TEST 9: Provider Failure
  await test('TEST 9: Provider failure transitions to FAILED, preserves SecretStorage key, and records request usage', async () => {
    const deps = createDeps();
    await deps.secretManager.storeApiKey(PROVIDERS.GEMINI, 'secret-must-stay-123');
    await deps.providerManager.setActiveProvider(PROVIDERS.GEMINI);

    const controller = new AgentController({
      ...deps,
      providerFactory: {
        create: () => ({
          providerId: PROVIDERS.GEMINI,
          model: 'gemini-1.5-flash',
          complete: async () => {
            const err = new Error('Invalid API key provided');
            err.status = 401;
            throw err;
          }
        })
      }
    });

    const failedTask = await controller.startTask('Audit security checks');
    assert.strictEqual(failedTask.status, AGENT_STATES.FAILED);
    assert.strictEqual(failedTask.errorCategory, 'INVALID_API_KEY');
    assert.strictEqual(failedTask.usage.requests, 1, 'Must never report 0 usage after provider request was sent');
    assert.strictEqual(
      await deps.secretManager.getApiKey(PROVIDERS.GEMINI),
      'secret-must-stay-123',
      'SecretStorage API key must NEVER be deleted or overwritten on provider failure'
    );
  });

  // TEST 10: Quota Failure & Priority Fallback
  await test('TEST 10: Quota failure (budget & 429 cooldown) is enforced cleanly and FallbackManager respects priority', async () => {
    const deps = createDeps();
    await deps.secretManager.storeApiKey(PROVIDERS.FREELLMAPI, 'free-key-quota');
    await deps.providerManager.setProviderConfiguration(PROVIDERS.FREELLMAPI, { priority: 1 });
    await deps.providerManager.setActiveProvider(PROVIDERS.FREELLMAPI);

    // 10A: Daily request budget exceeded -> blocked cleanly without calling provider
    deps.quotaManager.stats.dailyRequestsCount = 500;
    let calls = 0;
    const budgetController = new AgentController({
      ...deps,
      providerFactory: {
        create: () => ({
          complete: async () => {
            calls++;
            return { text: '{}', usage: { totalTokens: 10 } };
          }
        })
      }
    });

    const budgetFailed = await budgetController.startTask('Run task past budget');
    assert.strictEqual(calls, 0, 'Over-budget request must be blocked before calling provider');
    assert.strictEqual(budgetFailed.status, AGENT_STATES.FAILED);
    assert.strictEqual(budgetFailed.errorCategory, 'QUOTA_EXHAUSTED');

    // 10B: HTTP 429 cooldown with priority #2 fallback configured routes sequentially to priority #2
    deps.quotaManager.stats.dailyRequestsCount = 0;
    await deps.secretManager.storeApiKey(PROVIDERS.GROQ, 'groq-fallback-key');
    await deps.providerManager.setProviderConfiguration(PROVIDERS.GROQ, {
      priority: 2,
      model: 'llama-3.3-70b-versatile'
    });

    const invokedProviders = [];
    const fallbackController = new AgentController({
      ...deps,
      providerFactory: {
        create: (provId) => ({
          providerId: provId,
          model: provId === PROVIDERS.GROQ ? 'llama-3.3-70b-versatile' : 'auto:smart',
          complete: async () => {
            invokedProviders.push(provId);
            if (provId === PROVIDERS.FREELLMAPI) {
              const err = new Error('HTTP 429: Too Many Requests');
              err.status = 429;
              err.headers = { 'retry-after': '45' };
              throw err;
            }
            return {
              text: JSON.stringify({
                title: 'Fallback Plan',
                summary: 'Succeeded via priority #2 Groq fallback.',
                nextStage: 'INVESTIGATING',
                steps: [{ title: 'Inspect files', role: 'Investigator', description: 'Analyze files.' }]
              }),
              usage: { promptTokens: 30, completionTokens: 20, totalTokens: 50, isEstimated: false }
            };
          }
        })
      }
    });

    const recoveredTask = await fallbackController.startTask('Verify rate limit fallback');
    assert.deepStrictEqual(invokedProviders, [PROVIDERS.FREELLMAPI, PROVIDERS.GROQ]);
    assert.strictEqual(recoveredTask.status, AGENT_STATES.WAITING_FOR_APPROVAL);
    assert.strictEqual(recoveredTask.provider, PROVIDERS.GROQ);
    assert.strictEqual(recoveredTask.usage.requests, 2);

    // 10C: Single provider 429 with no eligible fallback -> transitions cleanly to FAILED
    const singleDeps = createDeps();
    await singleDeps.secretManager.storeApiKey(PROVIDERS.GROQ, 'groq-only-key');
    await singleDeps.providerManager.setActiveProvider(PROVIDERS.GROQ);
    const single429Controller = new AgentController({
      ...singleDeps,
      providerFactory: {
        create: () => ({
          providerId: PROVIDERS.GROQ,
          model: 'llama-3.3-70b-versatile',
          complete: async () => {
            const err = new Error('HTTP 429: Rate limit exceeded');
            err.status = 429;
            throw err;
          }
        })
      }
    });
    const failed429 = await single429Controller.startTask('Trigger single provider 429');
    assert.strictEqual(failed429.status, AGENT_STATES.FAILED);
    assert.strictEqual(failed429.errorCategory, 'RATE_LIMIT');
    assert.strictEqual(singleDeps.usageTracker.isCoolingDown(PROVIDERS.GROQ), true);
  });

  // TEST 11: Duplicate Task Prevention
  await test('TEST 11: Orchestrator prevents duplicate concurrent or unresolved active task execution', async () => {
    const deps = createDeps();
    await deps.secretManager.storeApiKey(PROVIDERS.GEMINI, 'gem-dup-key');
    await deps.providerManager.setActiveProvider(PROVIDERS.GEMINI);

    let executionCount = 0;
    const controller = new AgentController({
      ...deps,
      providerFactory: {
        create: () => ({
          providerId: PROVIDERS.GEMINI,
          model: 'gemini-1.5-flash',
          complete: () => new Promise((resolve) => {
            executionCount++;
            setTimeout(() => {
              resolve({
                text: JSON.stringify({
                  title: 'Task One',
                  summary: 'Completed plan',
                  nextStage: 'INVESTIGATING',
                  steps: [{ title: 'Step 1', role: 'Investigator', description: 'Inspect' }]
                }),
                usage: { totalTokens: 45 }
              });
            }, 35);
          })
        })
      }
    });

    const p1 = controller.startTask('First concurrent task');
    await assert.rejects(
      () => controller.startTask('Second duplicate task'),
      (err) => err.code === 'DUPLICATE_TASK'
    );
    const t1 = await p1;
    assert.strictEqual(executionCount, 1, 'Second concurrent call must never trigger an AI request');
    assert.strictEqual(t1.status, AGENT_STATES.WAITING_FOR_APPROVAL);

    // Starting another task while WAITING_FOR_APPROVAL must also be rejected cleanly
    await assert.rejects(
      () => controller.startTask('Third task before resolution'),
      (err) => err.code === 'DUPLICATE_TASK'
    );
  });

  // TEST 12: Task Persistence, Restart Recovery & Secret Sanitization
  await test('TEST 12: Task persistence restores paused tasks across restart and strips secrets', async () => {
    const sharedSecrets = new MockSecrets();
    const sharedGlobalState = new MockMemento();

    const makeStack = () => {
      const context = { secrets: sharedSecrets, globalState: sharedGlobalState };
      const secretManager = new SecretManager(sharedSecrets);
      const usageTracker = new UsageTracker(sharedGlobalState);
      const providerManager = new ProviderManager(context, secretManager);
      const quotaManager = new SmartQuotaManager({ providerManager, secretManager, usageTracker, context });
      return { context, secretManager, usageTracker, providerManager, quotaManager };
    };

    const stack1 = makeStack();
    await stack1.secretManager.storeApiKey(PROVIDERS.GROQ, 'gsk_supersecretkey99999999');
    await stack1.providerManager.setProviderConfiguration(PROVIDERS.GROQ, { model: 'llama-3.3-70b-versatile' });
    await stack1.providerManager.setActiveProvider(PROVIDERS.GROQ);

    const persistence1 = new TaskPersistence(stack1.context);
    // Simulate a task interrupted mid-PLANNING before extension host restart
    await persistence1.saveTask({
      id: 'task_interrupted_1',
      goal: 'Use key gsk_supersecretkey99999999 to plan modular parser',
      title: 'Plan modular parser',
      status: AGENT_STATES.PLANNING,
      pausedFromState: null,
      activeRole: AGENT_ROLES.PLANNER,
      provider: PROVIDERS.GROQ,
      providerName: 'Groq',
      model: 'llama-3.3-70b-versatile',
      apiKey: 'gsk_supersecretkey99999999',
      workspaceContent: 'PRIVATE SOURCE CODE',
      timeline: [{ id: 'e1', stage: AGENT_STATES.PLANNING, message: 'Preparing the plan.', timestamp: new Date().toISOString() }],
      usage: { requests: 1, successfulRequests: 0, failedRequests: 0, promptTokens: 20, completionTokens: 0, totalTokens: 20, isEstimated: true, byProvider: {} }
    });

    // Ensure raw storage never persisted secret fields or raw API key strings
    const rawStored = JSON.stringify(sharedGlobalState.get('laven.agent.tasks.v1'));
    assert.ok(!rawStored.includes('gsk_supersecretkey99999999'), 'API keys must never persist in task storage');
    assert.ok(!rawStored.includes('PRIVATE SOURCE CODE'), 'Workspace contents must never persist in task storage');
    assert.ok(!rawStored.includes('"apiKey"'), 'Forbidden apiKey field must be stripped');

    // Simulate Extension Host Restart with new AgentController instance
    const stack2 = makeStack();
    const restartedController = new AgentController({
      ...stack2,
      providerFactory: {
        create: () => ({
          providerId: PROVIDERS.GROQ,
          model: 'llama-3.3-70b-versatile',
          complete: async () => ({
            text: JSON.stringify({
              title: 'Modular Parser Plan',
              summary: 'Recovered and completed plan after restart.',
              nextStage: 'INVESTIGATING',
              steps: [{ title: 'Inspect parser', role: 'Investigator', description: 'Review tokens.' }]
            }),
            usage: { promptTokens: 35, completionTokens: 25, totalTokens: 60, isEstimated: false }
          })
        })
      }
    });

    const snap = restartedController.initialize();
    assert.ok(snap.activeTask, 'Active task must be restored across restart');
    assert.strictEqual(snap.activeTask.status, AGENT_STATES.PAUSED, 'Interrupted running task must safely recover to PAUSED');
    assert.strictEqual(snap.activeTask.pausedFromState, AGENT_STATES.PLANNING);

    const resumedAfterRestart = await restartedController.resumeTask(snap.activeTask.id);
    assert.strictEqual(resumedAfterRestart.status, AGENT_STATES.WAITING_FOR_APPROVAL);
    assert.strictEqual(resumedAfterRestart.title, 'Modular Parser Plan');
    assert.strictEqual(resumedAfterRestart.usage.requests, 2);
  });

  // TEST 13: Unified ChatProvider Webview Bridge & app.js Syntax Verification
  await test('TEST 13: ChatProvider handles unified agent messages and stop cancellation with valid app.js syntax', async () => {
    const appJs = fs.readFileSync(path.join(projectRoot, 'src/ui/webview/app.js'), 'utf8');
    // Parse app.js body via Function constructor (throws SyntaxError on any browser syntax typo)
    assert.doesNotThrow(() => new Function(appJs), 'webview app.js must parse cleanly without SyntaxError');

    const deps = createDeps();
    await deps.secretManager.storeApiKey(PROVIDERS.FREELLMAPI, 'free-ui-token');
    await deps.providerManager.setProviderConfiguration(PROVIDERS.FREELLMAPI, {
      endpoint: 'http://127.0.0.1:31415/v1',
      model: 'auto:smart',
      selectionMode: 'auto'
    });
    await deps.providerManager.setActiveProvider(PROVIDERS.FREELLMAPI);

    const agentController = new AgentController({
      ...deps,
      providerFactory: {
        create: () => ({
          providerId: PROVIDERS.FREELLMAPI,
          model: 'auto:smart',
          complete: async () => ({
            text: JSON.stringify({
              title: 'Webview Agent Flow',
              summary: 'Verified end-to-end unified Chat bridge.',
              nextStage: 'INVESTIGATING',
              requiredWork: ['Review webview messages'],
              steps: [{ title: 'Inspect handler', role: 'Investigator', description: 'Verify handler.' }]
            }),
            usage: { promptTokens: 25, completionTokens: 20, totalTokens: 45, isEstimated: false }
          })
        })
      }
    });
    const chatController = new ChatController({
      context: deps.context,
      secretManager: deps.secretManager,
      usageTracker: deps.usageTracker,
      providerManager: deps.providerManager
    });
    const chatProvider = new ChatProvider({
      extensionUri: deps.context.extensionUri,
      chatController,
      agentController,
      secretManager: deps.secretManager,
      usageTracker: deps.usageTracker,
      providerManager: deps.providerManager,
      quotaManager: deps.quotaManager
    });

    const messages = [];
    chatProvider.attachWebview({
      webview: {
        options: {},
        set html(_) {},
        postMessage: (m) => messages.push(m),
        onDidReceiveMessage: () => {}
      }
    });

    await chatProvider.handleMessage({ command: 'webviewReady' });
    await chatProvider.handleMessage({
      command: 'sendMessage',
      text: 'Inspect and plan a fix in my project',
      forceRoute: 'agent',
      planOnly: true
    });

    const thinkingStatus = messages.find(m => m.type === 'status' && m.status === 'thinking' && m.isAgent === true);
    assert.ok(thinkingStatus, 'Unified Chat must emit subtle agent thinking indicator');
    const addedAssistant = [...messages].reverse().find(m => m.type === 'messageAdded' && m.message.role === 'assistant');
    assert.ok(addedAssistant, 'Unified Chat must emit final concise assistant summary');
    assert.ok(addedAssistant.message.content.includes('Plan prepared. Workspace investigation and implementation are not yet completed.'));

    await chatProvider.handleMessage({ command: 'stopAgentTask' });
    const cancelledTask = agentController.getActiveTask();
    assert.strictEqual(cancelledTask.status, AGENT_STATES.CANCELLED, 'stopAgentTask must cancel unresolved task');
  });

  console.log('\n================================================================');
  console.log(`TOTAL STAGE 01 AGENT TESTS: ${passed + failed}`);
  console.log(`PASSED: ${passed}`);
  console.log(`FAILED: ${failed}`);
  console.log('================================================================\n');

  if (failed > 0) process.exit(1);
})();
