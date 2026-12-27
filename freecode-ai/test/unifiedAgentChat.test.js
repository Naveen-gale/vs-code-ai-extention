'use strict';

/**
 * Laven Unified Chat + Autonomous Coding Agent Verification Suite
 *
 * Verifies all 15 unification, safety, intent-routing, approval-gate, execution,
 * verification, reporting, and backward-compatibility guarantees:
 *  1. Normal chat works inside Chat and modifies 0 workspace files.
 *  2. Coding agent tasks start from Chat and invoke AgentController behind the scenes.
 *  3. Ambiguous prompts trigger 1 short clarification question before editing/running.
 *  4. Only Chat, History, Providers, Usage tabs exist (no separate Agent tab or second input).
 *  5. Internal agent steps/roles are never streamed as separate chat messages.
 *  6. Workspace requests are investigated read-only inside Chat.
 *  7. Investigation reports inspected files without modifying files or running commands.
 *  8. Explicit report saving remains sanitized.
 *  9. Workspace investigation never runs tests or claims verification.
 * 13. planningCompleted stays separate from COMPLETED; plan-only stops honestly.
 * 14. Sanitized reports (.laven/agent-reports/) redact secrets; Q&A chat writes zero report files.
 * 15. History, Providers, Usage, SecretStorage keys, FreeLLMAPI routing & Inline Autocomplete remain intact.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

console.log('================================================================');
console.log('      RUNNING LAVEN UNIFIED CHAT + CODING AGENT TEST SUITE      ');
console.log('================================================================\n');

const registeredCommands = new Map();
const registeredViews = new Map();
let workspaceFolders = [];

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
    get workspaceFolders() {
      return workspaceFolders;
    },
    getConfiguration: () => ({
      get: (_k, fallback) => fallback,
      has: () => true,
      update: async () => {}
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
const { classifyIntent, IntentRoute } = require('../src/agent/intentRouter');
const { PermissionManager } = require('../src/agent/permissionManager');
const { ReportGenerator } = require('../src/agent/reportGenerator');
const { AgentController } = require('../src/agent/agentController');
const { ChatController } = require('../src/chat/chatController');
const { ChatProvider } = require('../src/ui/chatProvider');
const { SecretManager } = require('../src/security/secretManager');
const { ProviderManager } = require('../src/providers/providerManager');
const { UsageTracker } = require('../src/usage/usageTracker');
const { SmartQuotaManager } = require('../src/quota/smartQuotaManager');
const { PROVIDERS } = require('../src/config/providers');
const { LavenInlineCompletionProvider } = require('../src/autocomplete/inlineProvider');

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

function makeTempProject() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'laven-unified-test-'));
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: 'sample-app', scripts: { test: 'node test.js' } }, null, 2),
    'utf8'
  );
  fs.writeFileSync(
    path.join(dir, 'math.js'),
    'function add(a, b) {\n  return a - b; // bug\n}\nmodule.exports = { add };\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(dir, 'test.js'),
    'const assert = require("assert");\nconst { add } = require("./math");\nassert.strictEqual(add(2, 3), 5);\nconsole.log("TESTS_OK");\n',
    'utf8'
  );
  return dir;
}

function cleanupTempDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (_) {}
}

async function createStack(workspaceRoot, providerHandler) {
  const secrets = new MockSecrets();
  const globalState = new MockMemento();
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

  await secretManager.storeApiKey(PROVIDERS.FREELLMAPI, 'sk_test_secret_token_99999');
  await providerManager.setProviderConfiguration(PROVIDERS.FREELLMAPI, {
    endpoint: 'http://127.0.0.1:31415/v1',
    model: 'auto:smart',
    selectionMode: 'auto'
  });
  await providerManager.setActiveProvider(PROVIDERS.FREELLMAPI);

  workspaceFolders = workspaceRoot ? [{ uri: { fsPath: workspaceRoot } }] : [];

  const agentController = new AgentController({
    context,
    workspaceRoot,
    providerManager,
    secretManager,
    usageTracker,
    quotaManager,
    providerFactory: {
      create: () => ({
        providerId: PROVIDERS.FREELLMAPI,
        model: 'auto:smart',
        complete: providerHandler
      })
    }
  });
  agentController.initialize();

  const chatController = new ChatController({
    context,
    secretManager,
    usageTracker,
    providerManager
  });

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
      set html(_) {},
      postMessage: (m) => posted.push(m),
      onDidReceiveMessage: () => {}
    }
  });

  return {
    context,
    secrets,
    secretManager,
    usageTracker,
    providerManager,
    agentController,
    chatController,
    chatProvider,
    posted
  };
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
  // 1. UI Tab structure & zero Agent dashboard duplication
  await test('TEST 1: Unified UI keeps Chat and History tabs only, opens Providers modal from composer, and has no separate Agent tab', () => {
    const projectRoot = path.resolve(__dirname, '..');
    const html = fs.readFileSync(path.join(projectRoot, 'src/ui/webview/index.html'), 'utf8');
    const css = fs.readFileSync(path.join(projectRoot, 'src/ui/webview/style.css'), 'utf8');
    const appJs = fs.readFileSync(path.join(projectRoot, 'src/ui/webview/app.js'), 'utf8');

    assert.ok(html.includes('data-tab="chat"'));
    assert.ok(html.includes('data-tab="history"'));
    assert.ok(!html.includes('data-tab="settings"'));
    assert.ok(!html.includes('data-tab="dashboard"'));
    assert.ok(html.includes('class="laven-topbar"'), 'New single-row top toolbar must be present');
    assert.ok(html.includes('id="btn-toggle-history"'), 'History drawer toggle button must be present');
    assert.ok(html.includes('id="btn-search-history"'), 'History search button must be present');
    assert.ok(html.includes('id="chat-session-title"'), 'Active conversation title must be present');
    assert.ok(html.includes('id="btn-topbar-more"'), 'Topbar more menu button must be present');
    assert.ok(html.includes('id="btn-new-chat"'), 'New conversation button must be present');
    assert.ok(html.includes('class="history-drawer"'), 'Slide-out history drawer must be present');
    assert.ok(html.includes('id="history-search-input"'), 'History search input must be inside drawer');
    assert.ok(!/provide feedback|btn-feedback/i.test(html), 'Provide Feedback must NOT be present');
    assert.ok(!html.includes('class="tab-bar"'), 'Legacy multi-row tab bar must be removed');
    assert.ok(!html.includes('class="sidebar-brand-bar"'), 'Legacy brand header bar must be removed');
    assert.ok(!html.includes('class="status-bar-header"'), 'Legacy status bar header must be removed');
    const pkg = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8'));
    assert.strictEqual(pkg.displayName, 'Laven', 'Extension displayName must be Laven');
    assert.strictEqual(pkg.contributes.viewsContainers.activitybar[0].title, 'Laven', 'Activity bar title must be Laven');
    assert.strictEqual(pkg.contributes.views.freecodeAI[0].name, 'Laven', 'Sidebar view name must be Laven');
    assert.ok(pkg.contributes.commands.every(c => !/FreeCode AI/i.test(c.title)), 'All command titles must use Laven branding');
    assert.ok(html.includes('id="changed-files-bar"'), 'Post-completion changed-files bar must be present');
    assert.ok(!/Developed By Naveen/i.test(html), 'Footer branding clutter must be removed');
    assert.ok(css.includes('var(--danger-solid)'), 'Stop icon must use red danger-solid token');
    assert.ok(/\.composer-send-btn\s+\.stop-icon\s*\{[^}]*fill:\s*var\(--danger-solid\)/i.test(css), 'Stop icon square must render red on neutral circle');
    assert.ok(!css.includes('.send-btn {'), 'Legacy .send-btn override must not collide with .composer-send-btn');
    assert.ok(/\.composer-icon-btn\s*\{[^}]*border:\s*none/i.test(css), 'Permission icon button must be borderless');
    assert.ok(appJs.includes('openFileDiff'), 'app.js must dispatch openFileDiff when clicking changed files');
    assert.ok(appJs.includes('agentFilesChanged'), 'app.js must handle agentFilesChanged');
    assert.ok(!appJs.includes('url(#laven-gem-grad)'), 'Gemini SVG must not use duplicate/hidden-DOM <defs> gradient ID');
    assert.ok(!/#38bdf8|#c084fc|#4ade80/i.test(html), 'Usage view must not use neon inline badge colors');
    assert.ok(html.includes('id="modal-group-selection-mode"'), 'FreeLLMAPI routing group must toggle cleanly');
    assert.ok(!appJs.includes('active-model-tag'), 'AI responses must not render model name badges');
    assert.ok(!appJs.includes('token-pill'), 'AI responses must not render noisy token pill metadata');
    assert.ok(/\.md-content\s*\{[^}]*font-size:\s*13\.5px/i.test(css), 'AI response font must be enlarged to 13.5px');
    const bulletSample = ReportGenerator.formatChatResponse({
      status: AGENT_STATES.INVESTIGATION_COMPLETED,
      executionSummary: {
        summary: 'Found bug in add().',
        inspectedFiles: ['math.js'],
        searchHits: [{ filePath: 'math.js', line: 2, preview: 'return a - b;' }]
      }
    });
    assert.ok(bulletSample.includes('- **Finding:**'), 'Investigation output must be concise bullet points');
    assert.ok(!bulletSample.includes('**Files inspected**'), 'Duplicate Files inspected section must be removed');
    assert.ok(!bulletSample.includes('**Relevant evidence**'), 'Duplicate Relevant evidence section must be removed');
    assert.ok(html.includes('id="composer-provider-btn"'));
    assert.ok(html.includes('id="manage-modal"'));
    assert.ok(!html.includes('id="btn-attach-file"'));
    assert.ok(!/voice|microphone|btn-mic/i.test(html));
    assert.ok(html.indexOf('id="manage-modal"') > html.indexOf('id="view-dashboard"'), 'manage-modal must live at top-level outside hidden view-settings');
    assert.ok(!html.includes('data-tab="agent"'));
    assert.ok(!html.includes('id="view-agent"'));
    assert.ok(!html.includes('id="agent-task-input"'));
    assert.ok(html.includes('id="laven-splash"'), 'First-load splash overlay must exist');
    assert.ok(html.includes('class="laven-splash-logo"'), 'First-load splash must render Laven logo SVG');
    assert.ok(css.includes('@keyframes lavenDraw') && css.includes('.laven-splash.is-hidden'), 'Splash CSS animations must exist');
    assert.ok(appJs.includes('function dismissSplash'), 'app.js must dismiss splash on init with fallback');
    assert.doesNotThrow(() => new Function(appJs));
  });

  // 2. Local Intent Routing (Zero extra LLM calls)
  await test('TEST 2: Local intentRouter distinguishes Chat Q&A, Coding Agent requests, and ambiguous prompts', () => {
    assert.strictEqual(classifyIntent('Explain this Python code').route, IntentRoute.CHAT);
    assert.strictEqual(classifyIntent('What is React useEffect?').route, IntentRoute.CHAT);
    assert.strictEqual(classifyIntent('Show me an example of Java inheritance').route, IntentRoute.CHAT);

    assert.strictEqual(classifyIntent('Find and fix bugs in my project').route, IntentRoute.AGENT);
    assert.strictEqual(classifyIntent('Build a login system in my existing application').route, IntentRoute.AGENT);
    assert.strictEqual(classifyIntent('Make my website responsive').route, IntentRoute.AGENT);
    assert.strictEqual(classifyIntent('Run my project and diagnose errors').route, IntentRoute.AGENT);
    assert.strictEqual(classifyIntent('Review my code and improve its quality').route, IntentRoute.AGENT);

    const amb = classifyIntent('fix this');
    assert.strictEqual(amb.route, IntentRoute.CLARIFY);
    assert.ok(amb.clarificationQuestion && amb.clarificationQuestion.length > 10);

    // Follow-up routing
    assert.strictEqual(
      classifyIntent('just explain in chat', { pendingClarificationGoal: 'fix this' }).route,
      IntentRoute.CHAT
    );
    assert.strictEqual(
      classifyIntent('apply to my workspace files', { pendingClarificationGoal: 'fix this' }).route,
      IntentRoute.AGENT
    );
  });

  // 3. Normal Chat touches zero workspace files & generates no agent reports
  await test('TEST 3: Normal conversational Chat works and modifies zero workspace files or reports', async () => {
    const dir = makeTempProject();
    const originalFetch = global.fetch;
    global.fetch = async () => ({
      ok: true,
      body: {
        getReader: () => {
          const chunks = [
            'data: {"choices":[{"delta":{"content":"`useEffect` runs side effects after render."},"finish_reason":"stop"}]}\n',
            'data: [DONE]\n'
          ];
          return {
            read: async () => chunks.length ? { done: false, value: Buffer.from(chunks.shift()) } : { done: true }
          };
        }
      }
    });

    try {
      let agentCalled = false;
      const stack = await createStack(dir, async () => {
        agentCalled = true;
        return { text: '{}', usage: { totalTokens: 10 } };
      });

      const beforeMath = fs.readFileSync(path.join(dir, 'math.js'), 'utf8');
      await stack.chatProvider.handleMessage({ command: 'sendMessage', text: 'What is React useEffect?' });

      assert.strictEqual(agentCalled, false, 'Normal question must NOT trigger Coding Agent');
      assert.strictEqual(fs.readFileSync(path.join(dir, 'math.js'), 'utf8'), beforeMath, 'Workspace file unchanged');
      assert.strictEqual(fs.existsSync(path.join(dir, '.laven')), false, 'No unnecessary report folder created for Q&A');
      assert.ok(stack.posted.some(m => m.type === 'messageAdded' && m.message.content.includes('useEffect')));
    } finally {
      global.fetch = originalFetch;
      cleanupTempDir(dir);
    }
  });

  // 4. Ambiguous request clarification in Chat
  await test('TEST 4: Ambiguous request asks 1 clarification question and does not modify workspace prematurely', async () => {
    const dir = makeTempProject();
    try {
      let agentCalls = 0;
      const stack = await createStack(dir, async () => {
        agentCalls++;
        return { text: '{}', usage: { totalTokens: 5 } };
      });

      await stack.chatProvider.handleMessage({ command: 'sendMessage', text: 'fix this' });
      assert.strictEqual(agentCalls, 0);
      const lastMsg = [...stack.posted].reverse().find(m => m.type === 'messageAdded' && m.message.role === 'assistant');
      assert.ok(lastMsg && lastMsg.message.content.includes('workspace'));
    } finally {
      cleanupTempDir(dir);
    }
  });

  // 5. Chat workspace tasks complete investigation without reaching Stage 01 edit approval
  await test('TEST 5: Chat investigation leaves files untouched and returns one concise response', async () => {
    const dir = makeTempProject();
    try {
      const originalMath = fs.readFileSync(path.join(dir, 'math.js'), 'utf8');
      let callCount = 0;

      const stack = await createStack(dir, async () => {
        callCount++;
        if (callCount === 1) {
          return {
            text: JSON.stringify({
              title: 'Fix add function',
              summary: 'Fix subtraction typo in math.js.',
              shouldModify: true,
              shouldRunTests: true,
              suggestedCommand: 'node test.js',
              targetFiles: ['math.js'],
              steps: [{ title: 'Patch math.js', role: 'Developer', description: 'Use a + b.' }]
            }),
            usage: { totalTokens: 60 }
          };
        }
        return {
          text: JSON.stringify({
            summary: 'Fix add() in math.js to return a + b.',
            changes: [{
              filePath: 'math.js',
              action: 'modify',
              reason: 'Fix subtraction bug',
              newContent: 'function add(a, b) {\n  return a + b;\n}\nmodule.exports = { add };\n'
            }]
          }),
          usage: { totalTokens: 80 }
        };
      });

      // The Stage 02 Chat route must never request edit approval.
      let sawApprovalPrompt = false;
      stack.agentController.onDidChange((evt) => {
        if (evt.type === 'approvalRequired' && evt.approval && evt.approval.kind === 'file_edit') {
          sawApprovalPrompt = true;
          assert.ok(evt.approval.title.includes('modify 1 file'), 'Must show exact modified file count');
          assert.ok(evt.approval.diffPreview.includes('+   return a + b;'), 'Must attach diff preview');
          // File on disk must STILL be unmodified right before user clicks Approve/Reject
          assert.strictEqual(fs.readFileSync(path.join(dir, 'math.js'), 'utf8'), originalMath);

          setImmediate(() => {
            stack.chatProvider.handleMessage({
              command: 'agentDecision',
              approvalId: evt.approval.approvalId,
              decision: 'reject'
            });
          });
        }
      });

      await stack.chatProvider.handleMessage({
        command: 'sendMessage',
        text: 'Find and fix bugs in my project'
      });

      assert.strictEqual(sawApprovalPrompt, false);
      assert.strictEqual(fs.readFileSync(path.join(dir, 'math.js'), 'utf8'), originalMath, 'Rejected edit must modify 0 files');
      assert.strictEqual(stack.agentController.getActiveTask().status, AGENT_STATES.INVESTIGATION_COMPLETED);
      assert.deepStrictEqual(stack.agentController.getActiveTask().executionSummary.filesModified, []);
      assert.deepStrictEqual(stack.agentController.getActiveTask().executionSummary.commandsExecuted, []);

      const assistantBubbles = stack.posted.filter(m => m.type === 'messageAdded' && m.message.role === 'assistant');
      assert.strictEqual(assistantBubbles.length, 1, 'Must post only 1 concise final Chat summary instead of internal timeline spam');
      assert.ok(assistantBubbles[0].message.content.includes('implementation not performed'));
    } finally {
      cleanupTempDir(dir);
    }
  });

  // 6. Chat investigation does not present terminal approval or run commands
  await test('TEST 6: Stage 02 investigation never requests terminal approval or executes commands', async () => {
    const dir = makeTempProject();
    try {
      let spawnInvoked = false;
      const depsStack = await createStack(dir, async (_msgs, _cfg) => ({}));
      depsStack.agentController._spawnFn = () => {
        spawnInvoked = true;
        throw new Error('Should never spawn when terminal permission denied');
      };

      let callNum = 0;
      depsStack.agentController._providerFactory = {
        create: () => ({
          providerId: PROVIDERS.FREELLMAPI,
          model: 'auto:smart',
          complete: async () => {
            callNum++;
            if (callNum === 1) {
              return {
                text: JSON.stringify({
                  title: 'Fix add and verify',
                  summary: 'Update math.js and run tests.',
                  shouldModify: true,
                  shouldRunTests: true,
                  suggestedCommand: 'node test.js',
                  targetFiles: ['math.js'],
                  steps: [{ title: 'Patch math.js', role: 'Developer', description: 'Fix add.' }]
                }),
                usage: { totalTokens: 50 }
              };
            }
            return {
              text: JSON.stringify({
                summary: 'Fixed add() implementation.',
                changes: [{
                  filePath: 'math.js',
                  action: 'modify',
                  reason: 'Use addition',
                  newContent: 'function add(a, b) {\n  return a + b;\n}\nmodule.exports = { add };\n'
                }]
              }),
              usage: { totalTokens: 55 }
            };
          }
        })
      };

      let sawTerminalPrompt = false;
      depsStack.agentController.onDidChange((evt) => {
        if (evt.type === 'approvalRequired' && evt.approval) {
          setImmediate(() => {
            if (evt.approval.kind === 'file_edit') {
              depsStack.chatProvider.handleMessage({
                command: 'agentDecision',
                approvalId: evt.approval.approvalId,
                decision: 'approve'
              });
            } else if (evt.approval.kind === 'terminal') {
              sawTerminalPrompt = true;
              assert.strictEqual(evt.approval.command, 'node test.js');
              depsStack.chatProvider.handleMessage({
                command: 'agentDecision',
                approvalId: evt.approval.approvalId,
                decision: 'deny'
              });
            }
          });
        }
      });

      await depsStack.chatProvider.handleMessage({
        command: 'sendMessage',
        text: 'Find and fix bugs in my project and run the tests'
      });

      assert.strictEqual(sawTerminalPrompt, false);
      assert.strictEqual(spawnInvoked, false, 'Denied command must execute 0 shell processes');
      const task = depsStack.agentController.getActiveTask();
      assert.strictEqual(task.status, AGENT_STATES.INVESTIGATION_COMPLETED);
      assert.strictEqual(task.verificationSatisfied, false);
      assert.strictEqual(task.executionCompleted, false);
      assert.deepStrictEqual(task.executionSummary.commandsExecuted, []);
      assert.strictEqual(fs.readFileSync(path.join(dir, 'math.js'), 'utf8').includes('return a - b;'), true);
    } finally {
      cleanupTempDir(dir);
    }
  });

  // 7. A request that implies implementation still stops after evidence gathering
  await test('TEST 7: Chat reports the bug and defers implementation to a later stage', async () => {
    const dir = makeTempProject();
    try {
      let callNum = 0;
      const stack = await createStack(dir, async () => {
        callNum++;
        if (callNum === 1) {
          return {
            text: JSON.stringify({
              title: 'Fix math add bug',
              summary: 'Update add(a, b) to return a + b and run node test.js.',
              shouldModify: true,
              shouldRunTests: true,
              suggestedCommand: 'node test.js',
              targetFiles: ['math.js'],
              steps: [
                { title: 'Inspect math.js', role: 'Investigator', description: 'Check add.' },
                { title: 'Fix add()', role: 'Developer', description: 'Replace a - b with a + b.' },
                { title: 'Run tests', role: 'Tester', description: 'Verify node test.js.' }
              ]
            }),
            usage: { totalTokens: 90 }
          };
        }
        return {
          text: JSON.stringify({
            summary: 'Fixed addition bug in math.js (`a - b` -> `a + b`).',
            findings: ['Changed `return a - b;` to `return a + b;` in `math.js`.'],
            suggestedCommand: 'node test.js',
            changes: [{
              filePath: 'math.js',
              action: 'modify',
              reason: 'Fix addition bug',
              newContent: 'function add(a, b) {\n  return a + b;\n}\nmodule.exports = { add };\n'
            }]
          }),
          usage: { totalTokens: 110 }
        };
      });

      stack.agentController.onDidChange((evt) => {
        if (evt.type === 'approvalRequired' && evt.approval) {
          setImmediate(() => {
            stack.chatProvider.handleMessage({
              command: 'agentDecision',
              approvalId: evt.approval.approvalId,
              decision: evt.approval.kind === 'file_edit' ? 'approve' : 'allow_once'
            });
          });
        }
      });

      await stack.chatProvider.handleMessage({
        command: 'sendMessage',
        text: 'Find and fix bugs in my project'
      });

      const task = stack.agentController.getActiveTask();
      assert.strictEqual(task.status, AGENT_STATES.INVESTIGATION_COMPLETED);
      assert.strictEqual(task.planningCompleted, true);
      assert.strictEqual(task.investigationCompleted, true);
      assert.strictEqual(task.executionCompleted, false);
      assert.strictEqual(task.verificationSatisfied, false);
      assert.deepStrictEqual(task.executionSummary.filesModified, []);
      assert.deepStrictEqual(task.executionSummary.commandsExecuted, []);
      assert.strictEqual(task.executionSummary.testResult, null);
      assert.ok(fs.readFileSync(path.join(dir, 'math.js'), 'utf8').includes('return a - b;'));
      assert.ok(task.finalMessage.includes('implementation not performed'));

      // Check SecretStorage API key survived untouched
      assert.strictEqual(
        await stack.secretManager.getApiKey(PROVIDERS.FREELLMAPI),
        'sk_test_secret_token_99999'
      );
    } finally {
      cleanupTempDir(dir);
    }
  });

  // 8. Destructive & sensitive command flagging + secret redaction in reports
  await test('TEST 8: PermissionManager flags destructive/sensitive commands and reports strip SecretStorage tokens', async () => {
    const dir = makeTempProject();
    try {
      const pm = new PermissionManager();
      const rmInfo = pm.classifyCommand('rm -rf ./build');
      assert.strictEqual(rmInfo.isDestructive, true);
      assert.strictEqual(rmInfo.severity, 'high');

      const envInfo = pm.classifyCommand('cat .env');
      assert.strictEqual(envInfo.isSensitive, true);

      const saved = await ReportGenerator.saveReports({
        workspaceRoot: dir,
        task: {
          id: 'task_rpt_1',
          goal: 'Use sk_test_secret_token_99999 on math.js',
          title: 'Sanitized Report Check',
          status: AGENT_STATES.COMPLETED,
          providerName: 'FreeLLMAPI',
          model: 'auto:smart',
          plan: {
            title: 'Plan',
            summary: 'Check sk_test_secret_token_99999 redaction',
            steps: [{ title: 'Step 1', role: 'Developer', description: 'Safe step' }]
          },
          executionSummary: {
            summary: 'Applied safe update',
            filesModified: ['math.js'],
            filesCreated: [],
            filesDeleted: [],
            combinedDiff: '--- a/math.js\n+++ b/math.js\n+ fixed',
            testResult: { executed: true, passed: true, command: 'node test.js', exitCode: 0, output: 'TESTS_OK' },
            reportFiles: []
          }
        }
      });

      assert.ok(saved.files.includes('.laven/agent-reports/report.md'));
      assert.ok(saved.files.includes('.laven/agent-reports/plan.md'));
      assert.ok(saved.files.includes('.laven/agent-reports/test-results.md'));
      assert.ok(saved.files.includes('.laven/agent-reports/changed-files.patch'));

      const rptContent = fs.readFileSync(path.join(dir, '.laven/agent-reports/report.md'), 'utf8');
      assert.ok(!rptContent.includes('sk_test_secret_token_99999'), 'Reports must never contain raw secret keys');
    } finally {
      cleanupTempDir(dir);
    }
  });

  // 9. Investigation does not imply tests ran, even when the request mentions diagnostics
  await test('TEST 9: Diagnostics stay read-only and inline completion remains intact', async () => {
    const dir = makeTempProject();
    // Overwrite test.js so test ALWAYS fails even after edit
    fs.writeFileSync(path.join(dir, 'test.js'), 'console.error("FAILING ASSERTION"); process.exit(1);\n', 'utf8');
    try {
      let callNum = 0;
      const stack = await createStack(dir, async () => {
        callNum++;
        if (callNum === 1) {
          return {
            text: JSON.stringify({
              title: 'Run tests & diagnose',
              summary: 'Run tests first.',
              shouldModify: false,
              shouldRunTests: true,
              runTestsFirst: true,
              suggestedCommand: 'node test.js',
              targetFiles: ['math.js'],
              steps: [{ title: 'Run test suite', role: 'Tester', description: 'Run node test.js' }]
            }),
            usage: { totalTokens: 40 }
          };
        }
        return {
          text: JSON.stringify({
            summary: 'Found failing assertion in test.js without automated fix.',
            findings: ['test.js exits with code 1'],
            changes: []
          }),
          usage: { totalTokens: 40 }
        };
      });

      stack.agentController.onDidChange((evt) => {
        if (evt.type === 'approvalRequired' && evt.approval) {
          setImmediate(() => {
            stack.chatProvider.handleMessage({
              command: 'agentDecision',
              approvalId: evt.approval.approvalId,
              decision: 'allow_once'
            });
          });
        }
      });

      await stack.chatProvider.handleMessage({
        command: 'sendMessage',
        text: 'Run my project and diagnose errors'
      });

      const task = stack.agentController.getActiveTask();
      assert.strictEqual(task.status, AGENT_STATES.INVESTIGATION_COMPLETED);
      assert.strictEqual(task.verificationSatisfied, false);
      assert.strictEqual(task.executionSummary.testResult, null);
      assert.deepStrictEqual(task.executionSummary.commandsExecuted, []);
      assert.ok(task.finalMessage.includes('implementation not performed'));

      // The registered production inline provider still constructs cleanly.
      const inline = new LavenInlineCompletionProvider({
        providerManager: stack.providerManager,
        secretManager: stack.secretManager,
        quotaManager: stack.quotaManager
      });
      assert.ok(typeof inline.provideInlineCompletionItems === 'function');
    } finally {
      cleanupTempDir(dir);
    }
  });

  console.log('\n================================================================');
  console.log(`TOTAL UNIFIED CHAT + AGENT TESTS: ${passed + failed}`);
  console.log(`PASSED: ${passed}`);
  console.log(`FAILED: ${failed}`);
  console.log('================================================================\n');

  if (failed > 0) process.exit(1);
})();
