'use strict';

/**
 * Targeted regression tests verifying the final pre-UI-redesign bug fixes
 * and latency optimizations across security, HTTP, providers, router, UI, and Stage 01-10 agent.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const mockVscode = {
  workspace: {
    workspaceFolders: [],
    textDocuments: [],
    getWorkspaceFolder: () => null,
    getConfiguration: () => ({ get: (_k, d) => d })
  },
  Uri: { file: (fsPath) => ({ fsPath, scheme: 'file' }) },
  window: {
    showInformationMessage: async () => {},
    showWarningMessage: async () => {},
    showErrorMessage: async () => {}
  }
};

const origRequire = Module.prototype.require;
Module.prototype.require = function (id) {
  if (id === 'vscode') return mockVscode;
  return origRequire.apply(this, arguments);
};

const { SecretManager } = require('../src/security/secretManager');
const httpClient = require('../src/utils/httpClient');
const { OllamaProvider } = require('../src/providers/ollamaProvider');
const { LimitTracker } = require('../src/usage/limitTracker');
const { ModelRouter } = require('../src/router/modelRouter');
const { ModelDiscovery } = require('../src/providers/modelDiscovery');
const { VerificationEngine } = require('../src/agent/verificationEngine');
const { ReviewerRole } = require('../src/agent/roles/agentRoles');
const { classifyIntent, IntentRoute } = require('../src/agent/intentRouter');
const { discoverTests } = require('../src/agent/testing/testDiscovery');
const { TaskPersistence } = require('../src/agent/taskPersistence');
const { PROVIDERS } = require('../src/config/providers');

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
  await test('1. SecretManager.deleteApiKey deletes all 3 legacy and modern prefixes', async () => {
    const store = new Map([
      ['freecode-ai.apiKey.groq', 'k1'],
      ['freecodeAI.apiKey.groq', 'k2'],
      ['laven.apiKey.groq', 'k3'],
      ['freecode-ai.apiKey.gemini', 'keep']
    ]);
    const sm = new SecretManager({
      get: async (k) => store.get(k),
      store: async (k, v) => store.set(k, v),
      delete: async (k) => store.delete(k)
    });
    await sm.deleteApiKey('groq');
    assert.strictEqual(store.has('freecode-ai.apiKey.groq'), false);
    assert.strictEqual(store.has('freecodeAI.apiKey.groq'), false);
    assert.strictEqual(store.has('laven.apiKey.groq'), false);
    assert.strictEqual(store.get('freecode-ai.apiKey.gemini'), 'keep');
  });

  await test('2. httpClient preserves HTTP status/headers on non-JSON errors and omits Content-Type on GET', async () => {
    const origFetch = global.fetch;
    let seenHeaders = null;
    try {
      global.fetch = async (_url, opts) => {
        seenHeaders = opts.headers;
        return {
          ok: false,
          status: 429,
          statusText: 'Too Many Requests',
          headers: { get: (h) => (String(h).toLowerCase() === 'retry-after' ? '12' : null) },
          text: async () => 'plain text rate limited',
          body: null
        };
      };
      await assert.rejects(
        () => httpClient.request('https://example.invalid/test', { method: 'GET' }, 5000),
        (err) => err.status === 429 && err.headers && err.headers.get('retry-after') === '12'
      );
      assert.strictEqual(seenHeaders['Content-Type'], undefined);
    } finally {
      global.fetch = origFetch;
    }
  });

  await test('3. OllamaProvider maps ECONNREFUSED to status 503 NETWORK_ERROR with cooldown', async () => {
    const origFetch = global.fetch;
    try {
      global.fetch = async () => {
        const e = new Error('fetch failed');
        e.cause = { code: 'ECONNREFUSED' };
        throw e;
      };
      const ollama = new OllamaProvider({ endpoint: 'http://127.0.0.1:11434' });
      let caught = null;
      try {
        await ollama.complete([{ role: 'user', content: 'hi' }]);
      } catch (err) {
        caught = err;
      }
      assert.ok(caught);
      assert.strictEqual(caught.status, 503);
      assert.strictEqual(caught.code, 'ECONNREFUSED');
      const tracker = new LimitTracker();
      const cls = tracker.classifyError(caught);
      assert.strictEqual(cls.category, 'NETWORK_ERROR');
    } finally {
      global.fetch = origFetch;
    }
  });

  await test('4. ModelRouter skips live discovery in FreeLLMAPI auto mode and routes by complexity', async () => {
    const origFetch = ModelDiscovery.fetchModels;
    let fetchCalls = 0;
    ModelDiscovery.fetchModels = async () => {
      fetchCalls++;
      return [];
    };
    try {
      const pm = {
        getValidatedActiveProvider: async () => PROVIDERS.FREELLMAPI,
        getActiveProvider: () => PROVIDERS.FREELLMAPI,
        getProviderConfiguration: async () => ({ selectionMode: 'auto', model: 'auto' })
      };
      const router = new ModelRouter({ providerManager: pm });
      assert.strictEqual((await router.route({ taskType: 'inline' })).model, 'auto:fast');
      assert.strictEqual((await router.route({ taskType: 'chat', complexity: 'simple' })).model, 'auto:fast');
      assert.strictEqual((await router.route({ taskType: 'chat' })).model, 'auto');
      assert.strictEqual((await router.route({ taskType: 'agent' })).model, 'auto:smart');
      assert.strictEqual((await router.route({ taskType: 'chat', complexity: 'complex' })).model, 'auto:smart');
      assert.strictEqual(fetchCalls, 0);

      pm.getProviderConfiguration = async () => ({ selectionMode: 'manual', model: 'auto' });
      assert.strictEqual((await router.route({ taskType: 'chat', complexity: 'simple' })).model, 'auto:fast');
      pm.getProviderConfiguration = async () => ({ selectionMode: 'manual', model: 'auto:smart' });
      assert.strictEqual((await router.route({ taskType: 'chat' })).model, 'auto');
      pm.getProviderConfiguration = async () => ({ selectionMode: 'manual', model: 'custom-model' });
      assert.strictEqual((await router.route({ taskType: 'chat', complexity: 'simple' })).model, 'custom-model');
    } finally {
      ModelDiscovery.fetchModels = origFetch;
    }
  });

  await test('4a. Gemini fallback uses supported chat models and skips saved TTS models', async () => {
    const { UniversalFailoverService } = require('../src/providers/universalFailoverService');
    const { getDefaultModelId } = require('../src/config/modelRegistry');
    const providerManager = {
      getConfiguredProviders: async () => ['gemini'],
      getProviderConfiguration: async () => ({
        model: 'gemini-2.5-flash-preview-tts',
        selectionMode: 'manual'
      })
    };
    const service = new UniversalFailoverService({
      providerManager,
      secretManager: { getApiKey: async () => 'test-key' },
      fallbackManager: { getPriorityChain: async () => [{ id: 'gemini' }] }
    });

    assert.strictEqual(getDefaultModelId('gemini'), 'gemini-3.5-flash-lite');
    const candidates = await service.getCandidates('gemini', null, { skipDiscovery: true });
    assert.deepStrictEqual(
      candidates.map(candidate => candidate.model),
      ['gemini-3.5-flash-lite', 'gemini-3-flash-preview']
    );

    const originalFetch = global.fetch;
    try {
      global.fetch = async () => ({
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: { get: () => null },
        text: async () => JSON.stringify({
          models: [
            { name: 'models/gemini-2.5-flash-preview-tts', supportedGenerationMethods: ['generateContent'] },
            { name: 'models/gemini-3.5-flash-lite', supportedGenerationMethods: ['generateContent'] }
          ]
        })
      });
      const discovered = await ModelDiscovery._fetchGeminiModels('test-key', []);
      assert.deepStrictEqual(discovered.map(model => model.id), ['gemini-3.5-flash-lite']);
    } finally {
      global.fetch = originalFetch;
    }
  });

  await test('5. VerificationEngine.verifySyntax catches real JS syntax errors', () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'laven-vsyn-'));
    try {
      fs.writeFileSync(path.join(ws, 'bad.js'), 'function broken( {\n', 'utf8');
      fs.writeFileSync(path.join(ws, 'good.js'), 'function ok() { return 1; }\n', 'utf8');
      const ve = new VerificationEngine({ workspaceRoot: ws });
      const res = ve.verifySyntax(['bad.js', 'good.js']);
      assert.strictEqual(res[0].executed, true);
      assert.strictEqual(res[0].passed, false);
      assert.ok(res[0].errors.length > 0);
      assert.strictEqual(res[1].executed, true);
      assert.strictEqual(res[1].passed, true);
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  await test('6. ReviewerRole blocks false COMPLETED when Stage 10 verificationRecord is NOT_VERIFIED or BLOCKED', async () => {
    const reviewer = new ReviewerRole();
    const out = await reviewer.execute({
      goal: 'Update calc.js',
      originalGoal: 'Update calc.js',
      filesModified: ['calc.js'],
      verificationRecord: {
        status: 'BLOCKED',
        blockedItems: ['Permission denied for npm test'],
        testsExecuted: [{ command: 'npm test', executed: false, passed: false, denied: true }],
        regressionResults: []
      },
      terminalEnabled: true,
      appliedVerification: true
    });
    assert.strictEqual(out.verificationSatisfied, false);
    assert.ok(out.limitations.some((l) => /Permission denied/i.test(l)));
  });

  await test('7. intentRouter keeps conversational explain in CHAT and avoids stale COMPLETED hijack', () => {
    assert.strictEqual(classifyIntent('explain how to fix calc.js', { hasWorkspace: true }).route, IntentRoute.CHAT);
    const prevCompleted = { status: 'COMPLETED', investigationCompleted: true };
    const unrelated = classifyIntent('create dashboard.py with charts', { hasWorkspace: true, previousTask: prevCompleted });
    assert.notStrictEqual(unrelated.reason, 'Implementation follow-up reuses the previous investigation, pending patch, or recent Chat code');
    const anaphoric = classifyIntent('apply this', { hasWorkspace: true, previousTask: prevCompleted });
    assert.strictEqual(anaphoric.route, IntentRoute.IMPLEMENT);
  });

  await test('8. testDiscovery uses delimited basename token matching (app.js != happy.test.js)', () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'laven-disc-'));
    try {
      fs.mkdirSync(path.join(ws, 'test'), { recursive: true });
      fs.writeFileSync(path.join(ws, 'app.js'), 'module.exports = 1;\n', 'utf8');
      fs.writeFileSync(path.join(ws, 'test', 'happy.test.js'), 'console.log("ok");\n', 'utf8');
      fs.writeFileSync(path.join(ws, 'test', 'app.test.js'), 'console.log("ok");\n', 'utf8');
      const d = discoverTests(ws, { affectedFiles: ['app.js'] });
      const targeted = d.targetedTests.map((t) => t.filePath);
      assert.ok(targeted.includes('test/app.test.js'));
      assert.strictEqual(targeted.includes('test/happy.test.js'), false);
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  await test('9. TaskPersistence strips relevantFiles/content and writes compact JSON', async () => {
    const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'laven-persist-'));
    try {
      const store = new Map();
      const ctx = {
        globalStorageUri: { fsPath: storageDir },
        globalState: {
          get: (k, d) => (store.has(k) ? store.get(k) : d),
          update: async (k, v) => store.set(k, v)
        }
      };
      const tp = new TaskPersistence(ctx);
      await tp.saveTask({
        id: 't1',
        status: 'COMPLETED',
        executionSummary: {
          projectUnderstanding: {
            analysisSummary: 'ok',
            relevantFiles: [{ filePath: 'secret.js', content: 'RAW_SOURCE_LEAK' }]
          }
        }
      });
      const rawDisk = fs.readFileSync(path.join(storageDir, 'agent-tasks.json'), 'utf8');
      assert.strictEqual(rawDisk.includes('RAW_SOURCE_LEAK'), false);
      assert.strictEqual(rawDisk.includes('\n  '), false, 'Expected compact JSON without indentation');
    } finally {
      fs.rmSync(storageDir, { recursive: true, force: true });
    }
  });

  await test('10. index.html includes Priority 12 and places global-provider-alert outside view-settings', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'src', 'ui', 'webview', 'index.html'), 'utf8');
    assert.ok(html.includes('<option value="12">Priority 12 (Lowest)</option>'));
    const alertIdx = html.indexOf('id="global-provider-alert"');
    const settingsIdx = html.indexOf('id="view-settings"');
    assert.ok(alertIdx > 0 && settingsIdx > alertIdx, 'global-provider-alert must appear before #view-settings');
  });

  await test('11. extension.js uses retainContextWhenHidden, initializes agentController before listeners, and tracks folder changes', () => {
    const extSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'extension.js'), 'utf8');
    assert.ok(extSrc.includes('retainContextWhenHidden: true'));
    const initIdx = extSrc.indexOf('const agentController = new AgentController(');
    const firstListenerIdx = extSrc.indexOf('onDidChangeTextDocument(');
    assert.ok(initIdx > 0 && firstListenerIdx > initIdx, 'agentController must initialize before workspace listeners');
    assert.ok(extSrc.includes('onDidChangeWorkspaceFolders'));
    assert.ok(extSrc.includes('agentController.setWorkspaceRoot('));
  });

  await test('12. SidebarProvider reuses ChatProvider across resolveWebviewView cycles', () => {
    const { FreeCodeSidebarProvider } = require('../src/ui/sidebarProvider');
    const sp = new FreeCodeSidebarProvider({ fsPath: path.resolve(__dirname, '..') }, {});
    const mkView = () => ({
      webview: {
        options: {},
        html: '',
        asWebviewUri: (u) => u,
        onDidReceiveMessage: () => {},
        postMessage: () => {}
      }
    });
    sp.resolveWebviewView(mkView());
    const firstCp = sp.chatProvider;
    sp.resolveWebviewView(mkView());
    assert.strictEqual(sp.chatProvider, firstCp);
  });

  await test('13. ChatProvider.sendInitialState restores messages/permission/executing state without calling ModelDiscovery', async () => {
    const { ChatProvider } = require('../src/ui/chatProvider');
    const origFetch = ModelDiscovery.fetchModels;
    let fetchCalls = 0;
    ModelDiscovery.fetchModels = async () => {
      fetchCalls++;
      throw new Error('Should not block init on network model discovery');
    };
    try {
      const posted = [];
      const cp = new ChatProvider({
        extensionUri: { fsPath: path.resolve(__dirname, '..') },
        chatController: {
          getState: async () => ({ provider: PROVIDERS.GEMINI, providerName: 'Google Gemini', model: 'gemini-1.5-flash', hasKey: true }),
          getMessages: () => [{ role: 'user', content: 'saved prompt' }],
          getHistorySummary: () => [{ id: 's1', title: 'saved prompt' }]
        },
        agentController: {
          _isExecuting: true,
          _lastStatusMessage: 'Preparing patch...',
          getTerminalPermissionMode: () => 'full_access',
          getActiveTask: () => ({ id: 't1', pendingApproval: { approvalId: 'a1', kind: 'file_edit' } })
        },
        providerManager: {
          getValidatedActiveProvider: async () => PROVIDERS.GEMINI
        }
      });
      cp._view = { webview: { postMessage: (m) => posted.push(m) } };
      await cp.sendInitialState();
      assert.strictEqual(fetchCalls, 0);
      assert.strictEqual(posted.length, 1);
      assert.strictEqual(posted[0].type, 'init');
      assert.strictEqual(posted[0].state.terminalPermissionMode, 'full_access');
      assert.strictEqual(posted[0].state.isExecuting, true);
      assert.strictEqual(posted[0].state.activeTaskStatus, 'Preparing patch...');
      assert.strictEqual(posted[0].state.messages.length, 1);
      assert.strictEqual(posted[0].state.pendingApproval.approvalId, 'a1');
    } finally {
      ModelDiscovery.fetchModels = origFetch;
    }
  });

  await test('14. app.js guards terminalPermissionMode with permissionModeSynced and restores running indicator', () => {
    const appSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'ui', 'webview', 'app.js'), 'utf8');
    assert.ok(appSrc.includes('let permissionModeSynced = false;'));
    assert.ok(appSrc.includes('if (permissionModeSynced)'));
    assert.ok(appSrc.includes('msg.state.isExecuting || msg.state.pendingApproval'));
  });

  await test('15. ChatProvider._handleAgentTaskInChat clears stale PAUSED task instead of locking out user', async () => {
    const { ChatProvider } = require('../src/ui/chatProvider');
    const cancelled = [];
    let startedGoal = null;
    const cp = new ChatProvider({
      extensionUri: { fsPath: path.resolve(__dirname, '..') },
      chatController: {
        messageManager: { getMessages: () => [] },
        recordConversationMessage: async (m) => m,
        getHistorySummary: () => []
      },
      agentController: {
        _isExecuting: false,
        getActiveTask: () => ({ id: 'stale_paused', status: 'PAUSED', pendingApproval: null }),
        cancelTask: async (id) => { cancelled.push(id); },
        hasBlockingActiveTask: () => false,
        startTask: async (goal) => {
          startedGoal = goal;
          return { id: 'new_task', status: 'COMPLETED', finalMessage: 'done', usage: { requests: 1 } };
        }
      }
    });
    cp._view = { webview: { postMessage: () => {} } };
    await cp._handleAgentTaskInChat('Fix app.py', 'Fix app.py', { workspaceRoot: os.tmpdir() });
    assert.deepStrictEqual(cancelled, ['stale_paused']);
    assert.strictEqual(startedGoal, 'Fix app.py');
  });

  await test('16. ChatController.sendMessageStream excludes provider:model on failover and stops duplicate retries', async () => {
    const { ChatController } = require('../src/chat/chatController');
    const { ProviderManager } = require('../src/providers/providerManager');
    const { UsageTracker } = require('../src/usage/usageTracker');
    const { ProviderFactory } = require('../src/providers/providerFactory');

    const secrets = new Map([['freellmapi', 'flm-key'], ['gemini', 'gem-key']]);
    const stateMap = new Map();
    const state = {
      get: (k, d) => (stateMap.has(k) ? stateMap.get(k) : d),
      update: async (k, v) => stateMap.set(k, v)
    };
    const sm = {
      getApiKey: async (id) => secrets.get(id) || null,
      hasApiKey: async (id) => secrets.has(id),
      storeApiKey: async (id, k) => secrets.set(id, k),
      deleteApiKey: async (id) => secrets.delete(id)
    };
    const pm = new ProviderManager(state, sm);
    await pm.setProviderConfiguration('freellmapi', { priority: 1, model: 'auto', selectionMode: 'manual', endpoint: 'http://127.0.0.1:31415/v1' });
    await pm.setProviderConfiguration('gemini', { priority: 2, model: 'gemini-3.5-flash-lite' });
    await pm.setActiveProvider('freellmapi');
    const ut = new UsageTracker(state);
    const cc = new ChatController({ secretManager: sm, usageTracker: ut, providerManager: pm, initialProvider: 'freellmapi' });

    const calls = [];
    const streamRequests = [];
    const origCreate = ProviderFactory.create;
    ProviderFactory.create = (providerId, opts = {}) => ({
      completeStream: async (messages, config) => {
        calls.push(`stream:${providerId}:${opts.model}`);
        streamRequests.push({ messages, config });
        const err = new Error('FreeLLMAPI request timed out');
        err.status = 408;
        throw err;
      },
      complete: async () => {
        calls.push(`complete:${providerId}:${opts.model}`);
        if (providerId === 'gemini') {
          return { text: 'Hello!', usage: { promptTokens: 2, completionTokens: 2, totalTokens: 4, isEstimated: false }, model: opts.model, provider: 'gemini' };
        }
        throw new Error(`Unexpected retry on ${providerId}:${opts.model}`);
      }
    });
    try {
      const attemptedModels = [];
      const res = await cc.sendMessageStream('hi', () => {}, {
        timeoutMs: 5000,
        onAttempt: ({ candidate }) => attemptedModels.push(candidate.model)
      });
      assert.strictEqual(res.assistantMessage.content, 'Hello!');
      assert.strictEqual(attemptedModels[0], 'auto:fast', 'A short greeting must use the fast FreeLLMAPI route');
      assert.deepStrictEqual(streamRequests[0].messages, [{ role: 'user', content: 'hi' }], 'Greeting request must omit old chat history');
      assert.strictEqual(streamRequests[0].config.systemPrompt, 'You are Laven. Reply to the greeting in one short, friendly sentence.');
      assert.strictEqual(streamRequests[0].config.maxTokens, 64, 'Greeting must use a small response limit');
      assert.strictEqual(streamRequests[0].config.timeoutMs, 5000, 'Greeting timeout must honor the shorter caller deadline');
      assert.deepStrictEqual(calls, ['stream:freellmapi:auto:fast', 'complete:gemini:gemini-3.5-flash-lite']);

      await pm.setActiveProvider('freellmapi');
      const failedChat = new ChatController({
        secretManager: sm,
        usageTracker: ut,
        providerManager: pm,
        initialProvider: 'freellmapi'
      });
      let simpleFailoverOptions = null;
      failedChat._sendWithFailover = async (_messages, options) => {
        simpleFailoverOptions = options;
        const error = new Error('All eligible AI providers failed.');
        error.failures = [
          { providerName: 'Google Gemini', model: 'gemini-3.5-flash-lite', category: 'INVALID_API_KEY' },
          { providerName: 'Groq', model: 'llama-3.3-70b-versatile', category: 'MODEL_NOT_FOUND' }
        ];
        throw error;
      };
      await assert.rejects(
        failedChat.sendMessageStream('hello', () => {}, { timeoutMs: 5000 }),
        /All eligible AI providers failed\. Google Gemini:gemini-3\.5-flash-lite \(INVALID_API_KEY\); Groq:llama-3\.3-70b-versatile \(MODEL_NOT_FOUND\)/
      );
      assert.strictEqual(simpleFailoverOptions.maxAttempts, 2, 'Simple chat must try no more than one fallback provider');
      assert.strictEqual(simpleFailoverOptions.totalTimeoutMs, 11000, 'Simple chat failover must have a bounded total deadline');
    } finally {
      ProviderFactory.create = origCreate;
    }
  });

  await test('17. FreeLLMAPIProvider.completeStream handles non-streaming application/json response', async () => {
    const { FreeLLMAPIProvider } = require('../src/providers/freeLLMAPIProvider');
    const origFetch = global.fetch;
    try {
      global.fetch = async () => ({
        ok: true,
        status: 200,
        headers: { get: (h) => (String(h).toLowerCase() === 'content-type' ? 'application/json' : null) },
        text: async () => JSON.stringify({
          choices: [{ message: { role: 'assistant', content: 'Hi there!' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 3, completion_tokens: 3, total_tokens: 6 }
        })
      });
      const chunks = [];
      const p = new FreeLLMAPIProvider({ apiKey: 'flm-test', model: 'auto', endpoint: 'http://127.0.0.1:31415/v1' });
      const res = await p.completeStream([{ role: 'user', content: 'hi' }], {}, (c) => chunks.push(c));
      assert.strictEqual(res.text, 'Hi there!');
      assert.deepStrictEqual(chunks, ['Hi there!']);
      assert.strictEqual(res.usage.totalTokens, 6);
    } finally {
      global.fetch = origFetch;
    }
  });

  await test('17a. FreeLLMAPI streaming enforces a hard deadline when fetch ignores abort', async () => {
    const { FreeLLMAPIProvider } = require('../src/providers/freeLLMAPIProvider');
    const origFetch = global.fetch;
    let requestSignal = null;
    try {
      global.fetch = (_url, options) => {
        requestSignal = options.signal;
        return new Promise(() => {});
      };
      const provider = new FreeLLMAPIProvider({
        apiKey: 'flm-test',
        model: 'auto:fast',
        endpoint: 'http://127.0.0.1:31415/v1'
      });
      const started = Date.now();
      let caught = null;
      try {
        await provider.completeStream([{ role: 'user', content: 'hi' }], { timeoutMs: 100 });
      } catch (error) {
        caught = error;
      }

      assert(caught, 'A stalled stream must reject instead of leaving chat pending');
      assert.strictEqual(caught.code, 'TIMEOUT');
      assert.strictEqual(caught.status, 408);
      assert(requestSignal && requestSignal.aborted, 'The timed-out stream must abort its fetch');
      assert(Date.now() - started < 1000, 'The stream must settle near its configured deadline');
    } finally {
      global.fetch = origFetch;
    }
  });

  await test('18. Launch configs enable the development extension cleanly and chat/agent avoid blind delays', async () => {
    const rootLaunch = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', '.vscode', 'launch.json'), 'utf8'));
    const extLaunch = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '.vscode', 'launch.json'), 'utf8'));
    for (const cfg of [rootLaunch, extLaunch]) {
      const firstConfig = cfg.configurations && cfg.configurations[0];
      const args = Array.isArray(firstConfig && firstConfig.args)
        ? cfg.configurations[0].args
        : [];
      assert(args.some(arg => arg.startsWith('--extensionDevelopmentPath=')), 'launch.json must launch the development extension');
      assert(!args.includes('--disable-extension=naveen.laven'), 'launch.json must not disable the extension being debugged');
      assert(args.includes('--disable-extensions'), 'launch.json must disable heavy third-party extensions during F5 local dev');
      assert.strictEqual(firstConfig.experimentalNetworking, 'off', 'F5 launch config should disable experimental network inspection overhead');
      assert.strictEqual(firstConfig.sourceMaps, false, 'CommonJS launch config must disable sourceMaps scanning');
      const isolated = cfg.configurations.find(item => item.name === 'Run Laven Extension (Isolated Test Profile)');
      assert(isolated, 'launch.json must provide an isolated test-profile configuration');
      assert(isolated.args.some(arg => arg.startsWith('--extensionDevelopmentPath=')));
      assert(!isolated.args.includes('--disable-extension=naveen.laven'));
      assert(isolated.args.includes('--disable-extensions'), 'Isolated F5 launch config must disable third-party extensions');
      assert(isolated.args.includes('--profile-temp'), 'F5 isolated config must use --profile-temp instead of ignored --user-data-dir');
      assert(!isolated.args.some(arg => arg.startsWith('--user-data-dir=')), 'F5 extensionHost ignores --user-data-dir');
      assert(!isolated.args.some(arg => arg.startsWith('--extensions-dir=')), 'F5 extensionHost must not point --extensions-dir to missing temp folder');
      assert.strictEqual(isolated.experimentalNetworking, 'off', 'Isolated F5 launch config must disable experimental network inspection');
      assert.strictEqual(isolated.sourceMaps, false, 'Isolated F5 launch config must disable sourceMaps scanning');
    }

    const chatProviderSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'ui', 'chatProvider.js'), 'utf8');
    assert(chatProviderSrc.includes('Asking ${activeProvName}'), 'chatProvider must show active provider name immediately');
    assert(chatProviderSrc.includes('Trying ${candName}'), 'chatProvider must forward onAttempt progress');
    assert(!chatProviderSrc.includes("message: 'Laven is analyzing & generating...'"), 'chatProvider must not use static placeholder message');
    assert(chatProviderSrc.includes('timeoutMs: 15000'), 'chatProvider must cap Chat request timeout at 15s');

    const chatCtrlSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'chat', 'chatController.js'), 'utf8');
    assert(chatCtrlSrc.includes('totalTimeoutMs: 35000') || chatCtrlSrc.includes('options.totalTimeoutMs || 35000'), 'chatController must cap total failover timeout at 35s');
    assert(chatCtrlSrc.includes('onAttempt: options.onAttempt'), 'chatController must forward onAttempt to failover');

    const agentCtrlSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'agent', 'agentController.js'), 'utf8');
    assert(agentCtrlSrc.includes('if (contextManager && (needsPlannerLlm || investigationOnly))'), 'agentController must skip full repo refresh on fast-path tasks');
  });

  await test('23. Local dev fixes: inline selector scheme, webview CSP, fast switchProvider, and bounded SecretStorage reads', async () => {
    const inlineSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'autocomplete', 'inlineProvider.js'), 'utf8');
    assert(!inlineSrc.includes("{ pattern: '**' }"), 'Inline selector must include scheme to avoid VS Code host warnings');
    assert(inlineSrc.includes("{ scheme: 'file', pattern: '**' }"), 'Inline selector should specify file scheme');

    const { ChatProvider } = require('../src/ui/chatProvider');
    const cp = new ChatProvider({
      extensionUri: { fsPath: path.join(__dirname, '..') },
      chatController: null,
      secretManager: null,
      usageTracker: null,
      providerManager: null
    });
    const fakeWebview = {
      cspSource: 'https://test.vscode-cdn.net',
      asWebviewUri: (u) => `vscode-webview://host/${path.basename(u.fsPath)}`
    };
    const renderedHtml = cp.getHtml(fakeWebview);
    assert(renderedHtml.includes('http-equiv="Content-Security-Policy"'), 'Rendered webview HTML must include CSP meta tag');
    assert(renderedHtml.includes('https://test.vscode-cdn.net'), 'CSP meta tag must reference webview.cspSource');
    assert(!renderedHtml.includes('<!-- LAVEN_CSP_META -->'), 'CSP placeholder must be replaced');

    let secretGets = 0;
    const { ProviderManager } = require('../src/providers/providerManager');
    const mem = new Map();
    const pm = new ProviderManager(
      { globalState: { get: (k, d) => (mem.has(k) ? mem.get(k) : d), update: async (k, v) => { mem.set(k, v); } } },
      {
        getApiKey: async (id) => { secretGets += 1; return id === 'gemini' ? 'AIzaMock1234567890' : null; },
        hasApiKey: async (id) => id === 'gemini',
        getMaskedKey: async () => 'AIza...7890',
        _maskKey: () => 'AIza...7890'
      }
    );
    await pm.setActiveProvider('gemini');
    secretGets = 0;
    const statuses = await pm.getAllProviderStatuses();
    assert.strictEqual(statuses.length, 12);
    assert(secretGets <= 12, `Expected <= 12 SecretStorage reads during getAllProviderStatuses, got ${secretGets}`);
  });

  await test('19. GeminiProvider bounds thinkingConfig on Gemini 3/2.5 and falls back on HTTP 400 rejection', async () => {
    const { GeminiProvider } = require('../src/providers/geminiProvider');
    const origFetch = global.fetch;
    const seenBodies = [];
    let attempt = 0;
    try {
      global.fetch = async (_url, opts) => {
        attempt += 1;
        seenBodies.push(JSON.parse(opts.body));
        if (attempt === 1) {
          return {
            ok: false,
            status: 400,
            statusText: 'Bad Request',
            headers: { get: () => 'application/json' },
            text: async () => JSON.stringify({ error: { message: 'Unknown name "thinkingConfig" at generation_config' } })
          };
        }
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          text: async () => JSON.stringify({
            candidates: [{ content: { parts: [{ text: 'Hello!' }] }, finishReason: 'STOP' }],
            usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2, totalTokenCount: 7 }
          })
        };
      };

      const g = new GeminiProvider({ apiKey: 'AIzaTestKey123', model: 'gemini-3-flash-preview' });
      const res = await g.complete([{ role: 'user', content: 'hi' }], { taskType: 'chat' });
      assert.strictEqual(res.text, 'Hello!');
      assert.strictEqual(seenBodies.length, 2);
      assert.deepStrictEqual(seenBodies[0].generationConfig.thinkingConfig, {
        thinkingLevel: 'MINIMAL',
        includeThoughts: false
      });
      assert.strictEqual(seenBodies[1].generationConfig.thinkingConfig, undefined);
    } finally {
      global.fetch = origFetch;
    }
  });

  await test('20. httpClient hard deadline rejects even if fetch ignores AbortController', async () => {
    const origFetch = global.fetch;
    try {
      global.fetch = () => new Promise(() => {}); // Never resolves and ignores AbortSignal
      const started = Date.now();
      let caught = null;
      try {
        await httpClient.request('https://example.invalid/hang', { method: 'POST', body: '{}' }, 120);
      } catch (err) {
        caught = err;
      }
      assert(caught, 'Expected hard deadline timeout error');
      assert.strictEqual(caught.status, 408);
      assert(Date.now() - started < 1500, 'Expected fast settlement around timeoutMs + 250ms');
    } finally {
      global.fetch = origFetch;
    }
  });

  await test('20a. Universal failover hard deadline settles even if provider ignores AbortSignal', async () => {
    const { UniversalFailoverService } = require('../src/providers/universalFailoverService');
    let providerSignal = null;
    const providerManager = {
      getConfiguredProviders: async () => ['groq'],
      getProviderConfiguration: async () => ({ model: 'llama-3.3-70b-versatile' }),
      setConnectionState: () => {}
    };
    const service = new UniversalFailoverService({
      providerManager,
      secretManager: { getApiKey: async () => 'gsk-test' },
      fallbackManager: { getPriorityChain: async () => [] },
      providerFactory: {
        create: () => ({
          complete: (_messages, config) => {
            providerSignal = config.signal;
            return new Promise(() => {});
          }
        })
      },
      healthMonitor: {
        isCandidateAvailable: () => true,
        recordFailure: () => {},
        recordSuccess: () => {}
      }
    });

    const started = Date.now();
    let caught = null;
    try {
      await service.execute([{ role: 'user', content: 'hi' }], {
        initialProvider: 'groq',
        initialModel: 'llama-3.3-70b-versatile',
        maxAttempts: 1,
        timeoutMs: 10000,
        totalTimeoutMs: 900
      });
    } catch (error) {
      caught = error;
    }

    assert(caught, 'Expected the failover hard deadline to reject');
    assert.strictEqual(caught.code, 'TIMEOUT');
    assert.strictEqual(caught.status, 408);
    assert(providerSignal && providerSignal.aborted, 'Deadline must abort the active provider request');
    assert(Date.now() - started < 1500, 'Request must settle near totalTimeoutMs, not the provider timeout');
  });

  await test('21. ChatProvider unwraps onAttempt candidate, forwards Agent progress, and always clears spinner', async () => {
    const { ChatProvider } = require('../src/ui/chatProvider');
    const { ProviderManager } = require('../src/providers/providerManager');
    const { UsageTracker } = require('../src/usage/usageTracker');
    const { ChatController } = require('../src/chat/chatController');
    const { UniversalFailoverService } = require('../src/providers/universalFailoverService');

    const store = new Map();
    const memento = {
      get: (k, d) => (store.has(k) ? store.get(k) : d),
      update: async (k, v) => { store.set(k, v); }
    };
    const secrets = new Map([
      ['freecode-ai.apiKey.gemini', 'AIza_mock_gemini_123456'],
      ['freecode-ai.apiKey.groq', 'gsk_mock_groq_123456']
    ]);
    const sm = {
      getApiKey: async (id) => secrets.get(`freecode-ai.apiKey.${id}`) || null,
      hasApiKey: async (id) => Boolean(secrets.get(`freecode-ai.apiKey.${id}`)),
      getMaskedKey: async () => 'AIz...456',
      storeApiKey: async () => {},
      deleteApiKey: async () => {}
    };
    const ctx = { globalState: memento };
    const pm = new ProviderManager(ctx, sm);
    await pm.setActiveProvider('gemini');
    await pm.setProviderConfiguration('gemini', { model: 'gemini-3-flash-preview', priority: 1 });
    await pm.setProviderConfiguration('groq', { model: 'llama-3.3-70b-versatile', priority: 2 });
    const ut = new UsageTracker(memento);
    const cc = new ChatController({ secretManager: sm, usageTracker: ut, providerManager: pm, initialProvider: 'gemini', context: ctx });

    let progressListener = null;
    const mockAgent = {
      onDidChange: (fn) => { progressListener = fn; return { dispose: () => {} }; },
      getActiveTask: () => null,
      hasBlockingActiveTask: () => false,
      getTerminalPermissionMode: () => 'manual'
    };
    const posted = [];
    const cp = new ChatProvider({
      extensionUri: { fsPath: path.resolve(__dirname, '..') },
      chatController: cc,
      agentController: mockAgent,
      secretManager: sm,
      usageTracker: ut,
      providerManager: pm
    });
    cp.attachWebview({
      webview: {
        options: {},
        html: '',
        asWebviewUri: (u) => u,
        onDidReceiveMessage: () => {},
        postMessage: (m) => posted.push(m)
      }
    });

    // Verify AgentController progress forwarding
    assert(typeof progressListener === 'function', 'ChatProvider must subscribe to AgentController changes');
    progressListener({ type: 'progress', statusMessage: 'Asking Groq (llama-3.3-70b-versatile)...' });
    assert(
      posted.some(m => m.type === 'status' && m.status === 'thinking' && m.isAgent === true && m.cancellable === true && m.message === 'Asking Groq (llama-3.3-70b-versatile)...'),
      'ChatProvider must forward live Agent progress events to webview'
    );

    // Verify onAttempt unwrapping & guaranteed ready status when primary fails then failover succeeds
    const { ProviderFactory } = require('../src/providers/providerFactory');
    const origCreate = ProviderFactory.create;
    ProviderFactory.create = (providerId, opts) => ({
      providerId,
      model: opts.model,
      complete: async () => {
        if (providerId === 'gemini') {
          const e = new Error('Request timed out after 15000ms');
          e.status = 408;
          throw e;
        }
        return { text: 'Hi from Groq!', usage: { totalTokens: 10 }, model: opts.model, provider: providerId };
      }
    });
    try {
      await cp.handleUserMessage('hi');
      assert(
        posted.some(m => m.type === 'status' && m.status === 'thinking' && m.message.includes('Trying Groq (llama-3.3-70b-versatile)')),
        'ChatProvider must unwrap payload.candidate in onAttempt and show provider + model name'
      );
      assert(
        posted.some(m => m.type === 'messageAdded' && m.message && m.message.role === 'assistant' && m.message.content === 'Hi from Groq!'),
        'ChatProvider must deliver fallback response'
      );
      assert.strictEqual(posted[posted.length - 1].status, 'ready', 'ChatProvider must end with ready status');
    } finally {
      ProviderFactory.create = origCreate;
    }

    // Verify UniversalFailoverService respects totalTimeoutMs remaining budget
    const seenTimeouts = [];
    const uf = new UniversalFailoverService({
      providerManager: pm,
      secretManager: sm,
      usageTracker: ut,
      providerFactory: {
        create: (providerId, opts) => ({
          providerId,
          model: opts.model,
          complete: async (_msgs, cfg) => {
            seenTimeouts.push(cfg.timeoutMs);
            await new Promise(r => setTimeout(r, 40));
            if (providerId === 'gemini') {
              const e = new Error('fail 1');
              e.code = 'EMPTY_RESPONSE';
              throw e;
            }
            return { text: 'OK', usage: { totalTokens: 4 } };
          }
        })
      }
    });
    const ufRes = await uf.execute([{ role: 'user', content: 'hi' }], {
      initialProvider: 'gemini',
      initialModel: 'gemini-3-flash-preview',
      timeoutMs: 15000,
      totalTimeoutMs: 1200,
      maxSameProviderModels: 1
    });
    assert.strictEqual(ufRes.response.text, 'OK');
    assert(seenTimeouts.length >= 2 && seenTimeouts[1] <= 1200, 'Failover candidate timeout must clamp to remaining budget');
  });

  await test('22. AgentController bounds role timeoutMs and emits Asking <Provider> progress updates', async () => {
    const { AgentController } = require('../src/agent/agentController');
    const { ProviderManager } = require('../src/providers/providerManager');
    const { UsageTracker } = require('../src/usage/usageTracker');

    const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'laven-agent-timeout-'));
    try {
      fs.writeFileSync(path.join(tmpWs, 'app.py'), 'print(1)\n', 'utf8');
      const store = new Map();
      const memento = {
        get: (k, d) => (store.has(k) ? store.get(k) : d),
        update: async (k, v) => { store.set(k, v); }
      };
      const sm = {
        getApiKey: async () => null,
        hasApiKey: async () => false,
        getMaskedKey: async () => 'Local',
        storeApiKey: async () => {},
        deleteApiKey: async () => {}
      };
      const ctx = { globalState: memento };
      const pm = new ProviderManager(ctx, sm);
      await pm.setProviderConfiguration('ollama', {
        endpoint: 'http://127.0.0.1:11434',
        model: 'qwen2.5-coder:latest',
        configured: true,
        priority: 1
      });
      await pm.setActiveProvider('ollama');
      const ut = new UsageTracker(memento);

      const seenRoleTimeouts = [];
      const progressMsgs = [];
      const ac = new AgentController({
        providerManager: pm,
        secretManager: sm,
        usageTracker: ut,
        context: ctx,
        workspaceRoot: tmpWs,
        providerFactory: {
          create: (providerId, opts) => ({
            providerId,
            model: opts.model,
            complete: async (_msgs, cfg) => {
              seenRoleTimeouts.push(cfg.timeoutMs);
              const err = new Error('Simulated timeout');
              err.status = 408;
              throw err;
            }
          })
        }
      });
      ac.onDidChange((ev) => {
        if (ev && ev.type === 'progress' && ev.statusMessage) {
          progressMsgs.push(ev.statusMessage);
        }
      });

      const task = await ac.startTask('fix app.py', {
        workspaceRoot: tmpWs,
        roleBudgetMs: 1200,
        maxSameProviderModels: 1
      });
      assert.strictEqual(task.status, 'FAILED');
      assert(seenRoleTimeouts.length >= 1, 'Expected at least one role provider invocation');
      assert(seenRoleTimeouts.every(t => Number.isFinite(t) && t <= 30000), `Expected bounded agent timeout <=30000ms, got ${JSON.stringify(seenRoleTimeouts)}`);
      assert(
        progressMsgs.some(m => m.includes('Asking Ollama (Local) (qwen2.5-coder:latest)')),
        `Expected live Asking progress event, got ${JSON.stringify(progressMsgs)}`
      );
    } finally {
      fs.rmSync(tmpWs, { recursive: true, force: true });
    }
  });

  await test('24. Loopback fetch bypasses VS Code proxy wrapper cleanly and saveAndTestConnection persists model & reports saved credentials on failure', async () => {
    const httpClientModulePath = require.resolve('../src/utils/httpClient');
    const origModule = require.cache[httpClientModulePath];
    const origFetch = globalThis.fetch;
    const origVsOrig = globalThis.__vscodeOriginalFetch;
    const origVsPatched = globalThis.__vscodePatchedFetch;
    try {
      const vsOrigMock = async () => ({ ok: true });
      const vsPatchedWrapper = async () => ({ ok: true });
      globalThis.__vscodeOriginalFetch = vsOrigMock;
      globalThis.__vscodePatchedFetch = vsPatchedWrapper;
      globalThis.fetch = vsPatchedWrapper;
      delete require.cache[httpClientModulePath];
      const freshHttp = require('../src/utils/httpClient');
      assert.strictEqual(freshHttp.isLoopbackUrl('http://127.0.0.1:31415/v1/models'), true);
      assert.strictEqual(freshHttp.isLoopbackUrl('http://localhost:11434/api/tags'), true);
      assert.strictEqual(freshHttp.isLoopbackUrl('https://generativelanguage.googleapis.com/v1beta/models'), false);
      const origHttpsProxy = process.env.HTTPS_PROXY;
      delete process.env.HTTPS_PROXY;
      delete process.env.https_proxy;
      delete process.env.HTTP_PROXY;
      delete process.env.http_proxy;
      delete process.env.ALL_PROXY;
      delete process.env.all_proxy;
      try {
        assert.strictEqual(freshHttp.getFetchForUrl('http://127.0.0.1:31415/v1/models'), vsOrigMock);
        assert.strictEqual(freshHttp.getFetchForUrl('https://generativelanguage.googleapis.com/v1beta/models'), vsOrigMock, 'Remote HTTPS should bypass VS Code IPC wrapper when no proxy env is configured');

        process.env.HTTPS_PROXY = 'http://proxy.internal:8080';
        assert.strictEqual(freshHttp.getFetchForUrl('http://127.0.0.1:31415/v1/models'), vsOrigMock, 'Loopback must still bypass proxy when HTTPS_PROXY is set');
        assert.strictEqual(freshHttp.getFetchForUrl('https://generativelanguage.googleapis.com/v1beta/models'), vsPatchedWrapper, 'Remote HTTPS should honor VS Code fetch wrapper when HTTPS_PROXY is set');
      } finally {
        if (origHttpsProxy === undefined) delete process.env.HTTPS_PROXY;
        else process.env.HTTPS_PROXY = origHttpsProxy;
      }

      const unitTestMock = async () => ({ ok: true });
      globalThis.fetch = unitTestMock;
      assert.strictEqual(freshHttp.getFetchForUrl('http://127.0.0.1:31415/v1/models'), unitTestMock, 'Mocked global.fetch must take precedence in tests');
    } finally {
      globalThis.fetch = origFetch;
      if (origVsOrig === undefined) delete globalThis.__vscodeOriginalFetch;
      else globalThis.__vscodeOriginalFetch = origVsOrig;
      if (origVsPatched === undefined) delete globalThis.__vscodePatchedFetch;
      else globalThis.__vscodePatchedFetch = origVsPatched;
      delete require.cache[httpClientModulePath];
      if (origModule) require.cache[httpClientModulePath] = origModule;
    }

    const { ChatProvider } = require('../src/ui/chatProvider');
    const { ProviderManager } = require('../src/providers/providerManager');
    const { SecretManager } = require('../src/security/secretManager');
    const { UsageTracker } = require('../src/usage/usageTracker');

    const secretMap = new Map();
    const sm = new SecretManager({
      get: async (k) => secretMap.get(k),
      store: async (k, v) => secretMap.set(k, v),
      delete: async (k) => secretMap.delete(k)
    });
    const mem = new Map();
    const memento = {
      get: (k, d) => (mem.has(k) ? mem.get(k) : d),
      update: async (k, v) => { mem.set(k, v); }
    };
    const pm = new ProviderManager({ globalState: memento }, sm);
    const ut = new UsageTracker(memento);
    const cp = new ChatProvider({
      extensionUri: { fsPath: path.join(__dirname, '..') },
      chatController: null,
      secretManager: sm,
      usageTracker: ut,
      providerManager: pm
    });
    const posted = [];
    cp._view = { webview: { postMessage: (m) => posted.push(m) } };

    const prevFetch = global.fetch;
    global.fetch = async () => {
      const err = new Error('Simulated timeout');
      err.name = 'AbortError';
      throw err;
    };
    try {
      await cp.handleMessage({
        command: 'saveAndTestConnection',
        provider: 'gemini',
        apiKey: 'AIzaTestKey99999',
        model: 'gemini-3.5-flash-lite',
        priority: 2,
        selectionMode: 'auto'
      });
    } finally {
      global.fetch = prevFetch;
    }

    assert.strictEqual(await sm.getApiKey('gemini'), 'AIzaTestKey99999');
    const cfg = await pm.getProviderConfiguration('gemini');
    assert.strictEqual(cfg.model, 'gemini-3.5-flash-lite', 'saveAndTestConnection must persist selected model');
    const conn = posted.find(m => m.type === 'connectionResult');
    assert(conn, 'saveAndTestConnection must emit connectionResult');
    assert.strictEqual(conn.success, false);
    assert.strictEqual(conn.credentialsSaved, true);
    assert(conn.message.includes('API key saved'), `Expected confirmation that key was saved, got: ${conn.message}`);
    assert(conn.message.includes('timed out'), `Expected mocked timeout reason in message, got: ${conn.message}`);

    const appJsSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'ui', 'webview', 'app.js'), 'utf8');
    assert.strictEqual(appJsSrc.includes('saveTestConnResetTimer'), true, 'app.js should protect Save & Test button with timeout fallback');
    assert.strictEqual(appJsSrc.includes('model: selectedModel'), true, 'app.js should forward selectedModel in saveAndTestConnection');
  });

  await test('25. Full Access auto-runs chained && commands, git ops, and Windows flags without false prompts while keeping safety blocks', async () => {
    const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'laven-fullaccess-'));
    try {
      fs.mkdirSync(path.join(tmpWs, 'sub'), { recursive: true });
      fs.writeFileSync(path.join(tmpWs, 'sub', 'one.js'), 'console.log("SEG_ONE");\n');
      fs.writeFileSync(path.join(tmpWs, 'two.js'), 'console.log("SEG_TWO");\n');
      fs.writeFileSync(path.join(tmpWs, '.env'), 'SECRET_KEY=topsecret\n');

      const { PermissionManager, TerminalPermissionMode } = require('../src/agent/permissionManager');
      const { evaluateCommandPolicy } = require('../src/agent/tools/commandPolicy');
      const { executeCommand } = require('../src/agent/tools/terminalTools');

      const pm = new PermissionManager({ terminalMode: TerminalPermissionMode.FULL_ACCESS });

      for (const cmd of [
        'git status',
        'git add .',
        'git commit -m "msg"',
        'git --version',
        'curl http://localhost:3000',
        'npm install && npm run build',
        'cd sub && node one.js',
        'python test.env.py',
        'node config.key.js',
        'cmd /c dir'
      ]) {
        const res = pm.requiresCommandApproval('task_fa', cmd, 'ap1', { workspaceRoot: tmpWs });
        assert.strictEqual(res.blocked, false, `Command should not be blocked in Full Access: ${cmd} (${res.reason})`);
        assert.strictEqual(res.required, false, `Command should NOT ask permission in Full Access: ${cmd} (${res.reason})`);
      }

      // Critical/high-risk and security-blocked commands still require confirmation or block
      assert.strictEqual(pm.requiresCommandApproval('task_fa', 'rm -rf sub', 'ap2', { workspaceRoot: tmpWs }).required, true);
      assert.strictEqual(pm.requiresCommandApproval('task_fa', 'git reset --hard', 'ap3', { workspaceRoot: tmpWs }).required, true);
      assert.strictEqual(pm.requiresCommandApproval('task_fa', 'cat .env', 'ap4', { workspaceRoot: tmpWs }).required, true);
      assert.strictEqual(pm.requiresCommandApproval('task_fa', 'echo ok && rm -rf sub', 'ap5', { workspaceRoot: tmpWs }).required, true);
      assert.strictEqual(evaluateCommandPolicy('node two.js; rm -rf sub', { workspaceRoot: tmpWs, permissionMode: 'full_access' }).blocked, true);

      // Real execution of safe chained `cd sub && node one.js && cd .. && node two.js`
      const chainedRes = await executeCommand('cd sub && node one.js && cd .. && node two.js', {
        workspaceRoot: tmpWs,
        approvalGranted: true,
        permissionMode: TerminalPermissionMode.FULL_ACCESS
      });
      assert.strictEqual(chainedRes.exitCode, 0);
      assert.ok(chainedRes.output.includes('SEG_ONE'));
      assert.ok(chainedRes.output.includes('SEG_TWO'));

      // E2E ChatProvider -> AgentController: set Full Access -> chained command runs with 0 terminal prompts
      const { ChatProvider } = require('../src/ui/chatProvider');
      const { AgentController } = require('../src/agent/agentController');
      const mem = new Map();
      const memento = { get: (k, d) => (mem.has(k) ? mem.get(k) : d), update: async (k, v) => { mem.set(k, v); } };
      const ac = new AgentController({
        workspaceRoot: tmpWs,
        context: { globalState: memento, secrets: { get: async () => null, store: async () => {}, delete: async () => {} }, storageUri: null },
        providerFactory: { create: () => ({ complete: async () => ({ text: '{}' }) }) }
      });
      ac.initialize();
      const cp = new ChatProvider({ extensionUri: { fsPath: path.join(__dirname, '..') }, chatController: null, agentController: ac });
      let termPrompts = 0;
      ac.onDidChange((evt) => {
        if (evt.type === 'approvalRequired' && evt.approval && evt.approval.kind === 'terminal') termPrompts++;
      });
      await cp.handleMessage({ command: 'setTerminalPermissionMode', mode: TerminalPermissionMode.FULL_ACCESS });
      const taskRes = await ac.startTask('Run chained scripts', {
        workspaceRoot: tmpWs,
        explicitCommands: ['cd sub && node one.js && cd .. && node two.js']
      });
      assert.strictEqual(termPrompts, 0, 'Full Access via ChatProvider must not prompt on ordinary chained commands');
      assert.strictEqual(taskRes.status, 'COMPLETED');
      assert.ok(taskRes.executionSummary.testResult.output.includes('SEG_ONE'));
      assert.ok(taskRes.executionSummary.testResult.output.includes('SEG_TWO'));
    } finally {
      fs.rmSync(tmpWs, { recursive: true, force: true });
    }
  });

  await test('26. @ file mention UI, getWorkspaceFiles filtering, button removal, and intent/context resolution work cleanly', async () => {
    const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'laven-mention-'));
    try {
      fs.mkdirSync(path.join(tmpWs, 'src'), { recursive: true });
      fs.writeFileSync(path.join(tmpWs, 'app.py'), 'print("APP_MENTION_OK")\n');
      fs.writeFileSync(path.join(tmpWs, 'src', 'helper.js'), 'exports.help = () => 42;\n');
      fs.writeFileSync(path.join(tmpWs, '.env'), 'SECRET_TOKEN=hidden123\n');

      const { ChatProvider } = require('../src/ui/chatProvider');
      const { classifyIntent, IntentRoute } = require('../src/agent/intentRouter');
      const { planExecutionCommands } = require('../src/agent/executionLoop');

      // UI checks
      const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'src', 'ui', 'webview', 'index.html'), 'utf8');
      const appJsSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'ui', 'webview', 'app.js'), 'utf8');
      assert.strictEqual(indexHtml.includes('id="btn-attach-file"'), false, 'Mention file button must be removed');
      assert.strictEqual(indexHtml.includes('id="at-mention-menu"'), true, '@ mention dropdown must be present');
      assert.ok(indexHtml.toLowerCase().includes('type @ to mention a file'), 'Input placeholder should inform user about @ file mention');
      assert.doesNotThrow(() => new Function(appJsSrc), 'app.js must remain syntactically valid');

      // ChatProvider getWorkspaceFiles excludes .env and returns workspace files
      const posted = [];
      const cp = new ChatProvider({
        extensionUri: { fsPath: path.join(__dirname, '..') },
        chatController: null,
        agentController: { workspaceRoot: tmpWs }
      });
      cp._view = { webview: { postMessage: (m) => posted.push(m) } };
      await cp.handleMessage({ command: 'getWorkspaceFiles', query: '' });
      const wsMsg = posted.find(m => m.type === 'workspaceFilesList');
      assert(wsMsg, 'getWorkspaceFiles must post workspaceFilesList');
      assert(wsMsg.files.includes('app.py'));
      assert(wsMsg.files.includes('src/helper.js'));
      assert(!wsMsg.files.includes('.env'), '.env must stay excluded from @ mention list');

      // Chat @mention context resolution reads mentioned file safely
      const ctxText = cp._resolveMentionedFilesContext('Explain @src/helper.js please');
      assert.ok(ctxText.includes('exports.help = () => 42'));

      // Agent intent routing & command planning strip @ cleanly
      assert.strictEqual(classifyIntent('run @app.py', { hasWorkspace: true }).route, IntentRoute.AGENT);
      assert.strictEqual(classifyIntent('run git status', { hasWorkspace: true }).route, IntentRoute.AGENT);
      assert.deepStrictEqual(planExecutionCommands('run @app.py', {}, tmpWs), ['python app.py']);
    } finally {
      fs.rmSync(tmpWs, { recursive: true, force: true });
    }
  });

  await test('27. Full Access auto-approves safe workspace create/modify patches while still confirming delete patches & non-Full-Access modes', async () => {
    const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'laven-fa-file-'));
    try {
      const { PermissionManager, TerminalPermissionMode } = require('../src/agent/permissionManager');
      const pm = new PermissionManager({ terminalMode: TerminalPermissionMode.FULL_ACCESS });

      const createPatch = {
        patchId: 'p_create',
        files: [{ filePath: 'src/app.py', action: 'create' }]
      };
      const modifyPatch = {
        patchId: 'p_modify',
        files: [{ filePath: 'src/app.py', action: 'modify' }]
      };
      const deletePatch = {
        patchId: 'p_delete',
        files: [{ filePath: 'src/app.py', action: 'delete' }]
      };
      const envPatch = {
        patchId: 'p_env',
        files: [{ filePath: '.env', action: 'modify' }]
      };

      // Full Access auto-allows create/modify, confirms delete & sensitive files
      assert.strictEqual(pm.evaluateFileApproval('t1', createPatch).required, false);
      assert.strictEqual(pm.evaluateFileApproval('t1', createPatch).autoAllowed, true);
      assert.strictEqual(pm.evaluateFileApproval('t1', modifyPatch).required, false);
      assert.strictEqual(pm.evaluateFileApproval('t1', deletePatch).required, true);
      assert.strictEqual(pm.evaluateFileApproval('t1', envPatch).required, true);
      assert.strictEqual(pm.assertFileApproval('t1', 'p_create', { autoAllowed: true, patchSet: createPatch }), true);
      assert.throws(() => pm.assertFileApproval('t1', 'p_delete', { autoAllowed: true, patchSet: deletePatch }), /not approved/i);

      // Workspace Auto & Manual ALWAYS require file confirmation
      await pm.setTerminalPermissionMode(TerminalPermissionMode.WORKSPACE_AUTO);
      assert.strictEqual(pm.evaluateFileApproval('t1', createPatch).required, true);
      assert.throws(() => pm.assertFileApproval('t1', 'p_create', { autoAllowed: true, patchSet: createPatch }), /not approved/i);

      await pm.setTerminalPermissionMode(TerminalPermissionMode.MANUAL);
      assert.strictEqual(pm.evaluateFileApproval('t1', createPatch).required, true);

      // UI labels accurately describe Full Access file + command auto-execution
      const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'src', 'ui', 'webview', 'index.html'), 'utf8');
      const appJsSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'ui', 'webview', 'app.js'), 'utf8');
      assert.ok(indexHtml.includes('file edits (deletes/high-risk confirmed)'));
      assert.ok(appJsSrc.includes('Auto-run commands & file edits'));
    } finally {
      fs.rmSync(tmpWs, { recursive: true, force: true });
    }
  });

  Module.prototype.require = origRequire;
  console.log(`\nFinal Bug Fixes & Latency tests: ${passed} passed, ${failed} failed.`);
  if (failed > 0) process.exitCode = 1;
})().catch((err) => {
  Module.prototype.require = origRequire;
  console.error(err);
  process.exitCode = 1;
});
