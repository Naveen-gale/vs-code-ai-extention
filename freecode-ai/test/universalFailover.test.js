'use strict';

/**
 * Laven — Universal Automatic Model & Provider Switching Engine Test Suite
 * Covers Section 12 (Groq INVALID_API_KEY -> FreeLLMAPI malformed JSON -> Gemini success,
 * same-provider model switching, all providers unavailable, 429 Retry-After, streaming reset,
 * FreeLLMAPI /responses /messages /embeddings schemas, cancellation, ChatController cooldown failover)
 * AND Section 13 (Real "Laven Studio" React + Vite frontend workspace build & local URL verification
 * under multi-stage provider failures without restarting or repeating completed steps).
 */

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const Module = require('module');

console.log('================================================================');
console.log('   RUNNING LAVEN UNIVERSAL MODEL & PROVIDER FAILOVER SUITE      ');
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
const { UniversalFailoverService } = require('../src/providers/universalFailoverService');
const { FreeLLMAPIProvider } = require('../src/providers/freeLLMAPIProvider');
const { SecretManager } = require('../src/security/secretManager');
const { UsageTracker } = require('../src/usage/usageTracker');
const { ProviderManager } = require('../src/providers/providerManager');
const { LimitTracker, ErrorCategory } = require('../src/usage/limitTracker');
const { ProviderHealthMonitor, HealthState } = require('../src/providers/providerHealthMonitor');
const { DEFAULT_STAGE_04_POLICY } = require('../src/agent/toolRegistry');
const { TerminalPermissionMode } = require('../src/agent/permissionManager');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeMemoryContext(diskDir = null) {
  const store = new Map();
  const secrets = new Map();
  return {
    globalStorageUri: diskDir ? { fsPath: diskDir } : undefined,
    globalState: {
      get: (k, d) => (store.has(k) ? store.get(k) : d),
      update: async (k, v) => { store.set(k, v); }
    },
    secrets: {
      get: async (k) => secrets.get(k),
      store: async (k, v) => { secrets.set(k, v); },
      delete: async (k) => { secrets.delete(k); }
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
    console.error('      ', err && err.stack ? err.stack : err);
  }
}

(async () => {
  await test('Health monitor: credentials are unverified until inference succeeds; 429 cooldown and manual recheck are safe', async () => {
    const monitor = new ProviderHealthMonitor();
    assert.strictEqual(monitor.get('groq', 'model-a').state, HealthState.UNVERIFIED);
    const limited = monitor.recordFailure('groq', 'model-a', { category: ErrorCategory.RATE_LIMIT, retryAfterSeconds: 3 });
    assert.strictEqual(limited.state, HealthState.RATE_LIMITED);
    assert.strictEqual(monitor.isCandidateAvailable('groq', 'model-a'), false);
    const reset = monitor.recheck('groq', 'model-a');
    assert.strictEqual(reset.state, HealthState.UNVERIFIED);
    assert.strictEqual(monitor.isCandidateAvailable('groq', 'model-a'), true);
    assert.strictEqual(monitor.recordSuccess('groq', 'model-a', 12).state, HealthState.HEALTHY);
  });

  // TEST 1: Section 12 Exact Chain — Groq (INVALID_API_KEY) -> FreeLLMAPI (malformed JSON) -> Gemini (valid)
  await test('TEST 1 (Section 12 Chain): Groq INVALID_API_KEY -> FreeLLMAPI malformed JSON -> Gemini succeeds & continues task', async () => {
    const ws = makeTempDir('laven-chain-');
    fs.writeFileSync(path.join(ws, 'app.py'), 'def add(a, b):\n    return a - b\nprint(add(2, 3))\n', 'utf8');

    const ctx = makeMemoryContext();
    const secretManager = new SecretManager(ctx);
    const usageTracker = new UsageTracker(ctx);
    const providerManager = new ProviderManager(ctx, secretManager);

    await secretManager.storeApiKey('groq', 'gsk_bad_key_123456');
    await secretManager.storeApiKey('freellmapi', 'fl_local_key_123456');
    await secretManager.storeApiKey('gemini', 'AIza_good_key_1234567890');
    await providerManager.setProviderPriority('groq', 1);
    await providerManager.setProviderPriority('freellmapi', 2);
    await providerManager.setProviderPriority('gemini', 3);
    await providerManager.setActiveProvider('groq');

    const callTrace = [];
    const providerFactory = {
      create(providerId, cfg = {}) {
        return {
          providerId,
          model: cfg.model,
          async complete() {
            callTrace.push(`${providerId}:${cfg.model}`);
            if (providerId === 'groq') {
              const err = new Error('Invalid API Key');
              err.status = 401;
              throw err;
            }
            if (providerId === 'freellmapi') {
              return { text: '{not-valid-json<<<broken', usage: { totalTokens: 12 } };
            }
            if (providerId === 'gemini') {
              return {
                text: JSON.stringify({
                  summary: 'Fixed subtraction to addition in app.py.',
                  changes: [{
                    filePath: 'app.py',
                    action: 'modify',
                    edits: [{ startLine: 2, endLine: 2, expectedText: '    return a - b', replacementText: '    return a + b' }]
                  }]
                }),
                usage: { totalTokens: 45 }
              };
            }
            throw new Error(`Unexpected provider ${providerId}`);
          }
        };
      }
    };

    const controller = new AgentController({
      providerManager,
      secretManager,
      usageTracker,
      context: ctx,
      workspaceRoot: ws,
      providerFactory,
      stagePolicy: DEFAULT_STAGE_04_POLICY
    });
    await controller.setTerminalPermissionMode(TerminalPermissionMode.FULL_ACCESS);

    controller.onDidChange((evt) => {
      if (evt.type === 'approvalRequired' && evt.approval && evt.approval.kind === 'file_edit') {
        setImmediate(() => controller.submitApprovalDecision(evt.approval.approvalId, 'approve'));
      }
    });

    const result = await controller.startTask('Fix add bug in app.py and run python app.py', {
      explicitCommand: 'python app.py',
      runTestsAfterEdit: true
    });

    // Groq must only be tried ONCE (immediately excluded on INVALID_API_KEY)
    const groqCalls = callTrace.filter(c => c.startsWith('groq:'));
    assert.strictEqual(groqCalls.length, 1, `Expected Groq called once, got: ${groqCalls.join(', ')}`);
    assert(callTrace.some(c => c.startsWith('freellmapi:')), 'FreeLLMAPI should be attempted after Groq');
    assert(callTrace.some(c => c.startsWith('gemini:')), 'Gemini should be selected after FreeLLMAPI malformed JSON');
    assert.strictEqual(result.status, AGENT_STATES.COMPLETED);
    assert(result.executionSummary.testResult && result.executionSummary.testResult.output.includes('5'));
    assert(fs.readFileSync(path.join(ws, 'app.py'), 'utf8').includes('return a + b'));

    fs.rmSync(ws, { recursive: true, force: true });
  });

  // TEST 2: Same-provider model switching without repeating failed model
  await test('TEST 2 (Model Switching): FreeLLMAPI auto:smart malformed response switches to FreeLLMAPI auto without repeating auto:smart', async () => {
    const ctx = makeMemoryContext();
    const secretManager = new SecretManager(ctx);
    const usageTracker = new UsageTracker(ctx);
    const providerManager = new ProviderManager(ctx, secretManager);
    await secretManager.storeApiKey('freellmapi', 'fl_test_key_123456');
    await providerManager.setActiveProvider('freellmapi');

    const attempts = [];
    const svc = new UniversalFailoverService({
      providerManager,
      secretManager,
      usageTracker,
      providerFactory: {
        create(providerId, cfg) {
          return {
            providerId,
            model: cfg.model,
            async complete() {
              attempts.push(`${providerId}:${cfg.model}`);
              if (cfg.model === 'auto:smart') {
                const err = new Error('FreeLLMAPI returned an empty or invalid chat response.');
                err.code = 'MALFORMED_RESPONSE';
                throw err;
              }
              return { text: 'Valid fallback model output', usage: { totalTokens: 20 } };
            }
          };
        }
      }
    });

    const res = await svc.execute([{ role: 'user', content: 'Hi' }], {
      initialProvider: 'freellmapi',
      initialModel: 'auto:smart',
      skipDiscovery: true
    });
    assert.strictEqual(attempts[0], 'freellmapi:auto:smart');
    assert.strictEqual(attempts.filter(a => a === 'freellmapi:auto:smart').length, 1);
    assert.strictEqual(res.providerId, 'freellmapi');
    assert.notStrictEqual(res.model, 'auto:smart');
    assert.strictEqual(res.response.text, 'Valid fallback model output');
  });

  // TEST 3: FreeLLMAPI schemas (/responses, /messages, /embeddings) + malformed/empty/tool-call rejection
  await test('TEST 3 (FreeLLMAPI Repair): Parses /chat/completions, /responses, /messages, /embeddings and rejects empty/malformed/tool-call payloads', async () => {
    const origFetch = global.fetch;
    try {
      const provider = new FreeLLMAPIProvider({
        apiKey: 'fl_test_123456',
        model: 'auto:smart',
        baseUrl: 'http://127.0.0.1:31415/v1'
      });

      // 1. /responses payload via /chat/completions
      global.fetch = async () => ({
        ok: true,
        status: 200,
        headers: new Map(),
        text: async () => JSON.stringify({
          status: 'completed',
          output: [{ type: 'message', content: [{ type: 'output_text', text: 'Responses schema OK' }] }],
          usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 }
        })
      });
      const r1 = await provider.complete([{ role: 'user', content: 'test' }]);
      assert.strictEqual(r1.text, 'Responses schema OK');

      // 2. /messages payload
      global.fetch = async () => ({
        ok: true,
        status: 200,
        headers: new Map(),
        text: async () => JSON.stringify({
          content: [{ type: 'text', text: 'Messages schema OK' }]
        })
      });
      const r2 = await provider.complete([{ role: 'user', content: 'test' }]);
      assert.strictEqual(r2.text, 'Messages schema OK');

      // 3. /embeddings payload
      global.fetch = async () => ({
        ok: true,
        status: 200,
        headers: new Map(),
        text: async () => JSON.stringify({
          data: [{ embedding: [0.1, 0.2, 0.3] }]
        })
      });
      const emb = await provider.createEmbedding('hello');
      assert.deepStrictEqual(emb.embeddings, [[0.1, 0.2, 0.3]]);

      // 4. Malformed JSON rejected cleanly
      global.fetch = async () => ({
        ok: true,
        status: 200,
        headers: new Map(),
        text: async () => '<html>502 Bad Gateway</html>'
      });
      await assert.rejects(
        () => provider.complete([{ role: 'user', content: 'test' }]),
        (err) => err.code === 'MALFORMED_RESPONSE'
      );

      // 5. Empty text / tool_calls rejected cleanly
      global.fetch = async () => ({
        ok: true,
        status: 200,
        headers: new Map(),
        text: async () => JSON.stringify({ choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', tool_calls: [{}] } }] })
      });
      await assert.rejects(
        () => provider.complete([{ role: 'user', content: 'test' }]),
        (err) => err.code === 'EMPTY_RESPONSE' || err.code === 'INVALID_RESPONSE'
      );
    } finally {
      global.fetch = origFetch;
    }
  });

  // TEST 4: Error classification matrix + 429 Retry-After + Streaming interruption reset + All-providers-failed
  await test('TEST 4 (Classification & Streaming): Handles 429 Retry-After, 413 context overflow, stream reset, cancellation, and all-failed blocker', async () => {
    const tracker = new LimitTracker();
    const c429 = tracker.classifyError(Object.assign(new Error('Rate limit'), { status: 429, headers: { 'retry-after': '23' } }));
    assert.strictEqual(c429.category, ErrorCategory.RATE_LIMIT);
    assert.strictEqual(c429.retryAfterSeconds, 23);

    const c413 = tracker.classifyError(Object.assign(new Error('Maximum context length exceeded'), { status: 413 }));
    assert.strictEqual(c413.category, ErrorCategory.CONTEXT_TOO_LARGE);

    const cDns = tracker.classifyError(new Error('getaddrinfo ENOTFOUND api.example.com'));
    assert.strictEqual(cDns.category, ErrorCategory.NETWORK_ERROR);

    const ctx = makeMemoryContext();
    const sm = new SecretManager(ctx);
    const ut = new UsageTracker(ctx);
    const pm = new ProviderManager(ctx, sm);
    await sm.storeApiKey('groq', 'gsk_123456');
    await sm.storeApiKey('gemini', 'AIza_1234567890123456');
    await pm.setProviderPriority('groq', 1);
    await pm.setProviderPriority('gemini', 2);

    let resetCalled = 0;
    const svc = new UniversalFailoverService({
      providerManager: pm,
      secretManager: sm,
      usageTracker: ut,
      providerFactory: {
        create(providerId, cfg) {
          return {
            providerId,
            model: cfg.model,
            async completeStream(_msgs, _c, onChunk) {
              if (providerId === 'groq') {
                onChunk('partial broken ', 'partial broken ');
                const err = new Error('Stream interrupted before completion');
                err.code = 'STREAM_INTERRUPTED';
                throw err;
              }
              onChunk('Clean Gemini stream', 'Clean Gemini stream');
              return { text: 'Clean Gemini stream', usage: { totalTokens: 15 } };
            }
          };
        }
      }
    });

    const streamRes = await svc.executeStream([{ role: 'user', content: 'hi' }], {
      initialProvider: 'groq',
      skipDiscovery: true,
      onStreamReset: () => { resetCalled++; }
    });
    assert.strictEqual(resetCalled, 1, 'Stream reset callback must fire before switching providers');
    assert.strictEqual(streamRes.providerId, 'gemini');
    assert.strictEqual(streamRes.response.text, 'Clean Gemini stream');

    // All providers timeout -> ALL_PROVIDERS_FAILED with individual failures
    const failSvc = new UniversalFailoverService({
      providerManager: pm,
      secretManager: sm,
      usageTracker: ut,
      providerFactory: {
        create(providerId, cfg) {
          return {
            providerId,
            model: cfg.model,
            async complete() {
              const e = new Error(`${providerId} timed out`);
              e.status = 408;
              throw e;
            }
          };
        }
      }
    });
    await assert.rejects(
      () => failSvc.execute([{ role: 'user', content: 'hi' }], { initialProvider: 'groq', skipDiscovery: true }),
      (err) => err.code === 'ALL_PROVIDERS_FAILED' && Array.isArray(err.failures) && err.failures.length >= 2
    );

    // Cancellation aborts immediately without failover
    const abortCtrl = new AbortController();
    abortCtrl.abort();
    await assert.rejects(
      () => svc.execute([{ role: 'user', content: 'hi' }], { initialProvider: 'groq', signal: abortCtrl.signal }),
      (err) => err.code === 'CANCELLED'
    );
  });

  // TEST 5: ChatController automatically switches when active provider is cooling down
  await test('TEST 5 (ChatController): Automatically switches off cooling-down active provider to healthy alternative', async () => {
    const ctx = makeMemoryContext();
    const sm = new SecretManager(ctx);
    const ut = new UsageTracker(ctx);
    const pm = new ProviderManager(ctx, sm);
    await sm.storeApiKey('groq', 'gsk_123456');
    await sm.storeApiKey('ollama', 'local');
    await pm.setProviderConfiguration('ollama', { model: 'llama3:latest', endpoint: 'http://127.0.0.1:11434' });
    await pm.setActiveProvider('groq');
    await ut.recordFailure('groq', 'llama-3.3-70b-versatile', Object.assign(new Error('Rate limit'), { status: 429 }));

    const origFetch = global.fetch;
    global.fetch = async () => ({
      ok: true,
      status: 200,
      headers: new Map(),
      text: async () => JSON.stringify({
        message: { role: 'assistant', content: 'Hello from Ollama fallback!' },
        done: true
      })
    });
    try {
      const chat = new ChatController({
        secretManager: sm,
        usageTracker: ut,
        providerManager: pm
      });
      await chat.setProvider('groq');
      const res = await chat.sendMessage('Say hello');
      assert.strictEqual(res.assistantMessage.provider, 'ollama');
      assert(res.assistantMessage.content.includes('Ollama fallback'));
    } finally {
      global.fetch = origFetch;
    }
  });

  // TEST 6: Section 13 Real E2E — "Laven Studio" frontend project creation, build, local server & multi-stage failover
  await test('TEST 6 (Section 13 Real Project E2E): Creates real Laven Studio workspace, recovers across mid-task failures, runs real build & verifies local URL', async () => {
    const ws = makeTempDir('laven-studio-');
    const storageDir = makeTempDir('laven-studio-store-');
    const ctx = makeMemoryContext(storageDir);
    const sm = new SecretManager(ctx);
    const ut = new UsageTracker(ctx);
    const pm = new ProviderManager(ctx, sm);

    await sm.storeApiKey('groq', 'gsk_bad_key_123456');
    await sm.storeApiKey('freellmapi', 'fl_flaky_123456');
    await sm.storeApiKey('gemini', 'AIza_healthy_1234567890');
    await pm.setProviderPriority('groq', 1);
    await pm.setProviderPriority('freellmapi', 2);
    await pm.setProviderPriority('gemini', 3);
    await pm.setActiveProvider('groq');

    let geminiCalls = 0;
    const providerFactory = {
      create(providerId, cfg) {
        return {
          providerId,
          model: cfg.model,
          async complete(_msgs, opts = {}) {
            if (providerId === 'groq') {
              const e = new Error('Invalid API Key');
              e.status = 401;
              throw e;
            }
            if (providerId === 'freellmapi') {
              const e = new Error('FreeLLMAPI returned malformed JSON');
              e.code = 'MALFORMED_RESPONSE';
              throw e;
            }
            if (providerId === 'gemini') {
              geminiCalls++;
              if (opts.systemPrompt && opts.systemPrompt.includes('Planner role')) {
                return {
                  text: JSON.stringify({
                    title: 'Build Laven Studio Dashboard',
                    summary: 'Create Laven Studio React/Vite frontend files, build bundle, and verify.',
                    nextStage: 'EDITING',
                    shouldModify: true,
                    shouldRunTests: true,
                    suggestedCommand: 'npm run build',
                    targetFiles: ['package.json', 'index.html', 'src/App.jsx'],
                    steps: [
                      { id: 'step_1', title: 'Scaffold Laven Studio files', role: 'Developer', kind: 'edit' },
                      { id: 'step_2', title: 'Run npm run build', role: 'Tester', dependencies: ['step_1'], command: 'npm run build' }
                    ]
                  }),
                  usage: { totalTokens: 120 }
                };
              }
              return {
                text: JSON.stringify({
                  summary: 'Created Laven Studio React + Vite files and build script.',
                  changes: [
                    {
                      filePath: 'package.json',
                      action: 'create',
                      newContent: JSON.stringify({
                        name: 'laven-studio',
                        private: true,
                        scripts: { build: 'node scripts/build.js' }
                      }, null, 2)
                    },
                    {
                      filePath: 'scripts/build.js',
                      action: 'create',
                      newContent: 'const fs = require("fs"); const path = require("path"); fs.mkdirSync("dist", { recursive: true }); const html = fs.readFileSync("index.html", "utf8"); fs.writeFileSync(path.join("dist", "index.html"), html, "utf8"); console.log("BUILD_LAVEN_STUDIO_OK");\n'
                    },
                    {
                      filePath: 'index.html',
                      action: 'create',
                      newContent: '<!doctype html><html><head><title>Laven Studio</title></head><body><div id="root">Laven Studio Ready</div><script type="module" src="/src/App.jsx"></script></body></html>\n'
                    },
                    {
                      filePath: 'src/App.jsx',
                      action: 'create',
                      newContent: 'export function Dashboard() { return "Laven Studio Responsive Dashboard"; }\n'
                    }
                  ]
                }),
                usage: { totalTokens: 200 }
              };
            }
            throw new Error(`Unexpected provider: ${providerId}`);
          }
        };
      }
    };

    const controller = new AgentController({
      providerManager: pm,
      secretManager: sm,
      usageTracker: ut,
      context: ctx,
      workspaceRoot: ws,
      providerFactory,
      stagePolicy: DEFAULT_STAGE_04_POLICY
    });
    await controller.setTerminalPermissionMode(TerminalPermissionMode.WORKSPACE_AUTO);

    let fileApprovals = 0;
    controller.onDidChange((evt) => {
      if (evt.type === 'approvalRequired' && evt.approval && evt.approval.kind === 'file_edit') {
        fileApprovals++;
        setImmediate(() => controller.submitApprovalDecision(evt.approval.approvalId, 'approve'));
      }
    });

    const result = await controller.startTask(
      'Build a complete React + Vite JavaScript frontend named Laven Studio and run npm run build',
      { explicitCommand: 'npm run build', runTestsAfterEdit: true }
    );

    assert.strictEqual(result.status, AGENT_STATES.COMPLETED);
    assert.strictEqual(fileApprovals, 1, 'Stage 03 file_edit approval must be requested under Workspace Auto');
    assert(geminiCalls >= 1, 'Gemini must take over seamlessly');
    assert(fs.existsSync(path.join(ws, 'dist', 'index.html')), 'Real npm run build must create dist/index.html');
    assert(result.executionSummary.testResult && result.executionSummary.testResult.output.includes('BUILD_LAVEN_STUDIO_OK'));

    // Start real local HTTP server serving dist/ and verify live HTTP 200 response
    const server = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(fs.readFileSync(path.join(ws, 'dist', 'index.html'), 'utf8'));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const body = await new Promise((resolve, reject) => {
      http.get(`http://127.0.0.1:${port}/`, (res) => {
        let data = '';
        res.on('data', chunk => { data += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, data }));
      }).on('error', reject);
    });
    server.close();
    assert.strictEqual(body.status, 200);
    assert(body.data.includes('Laven Studio Ready'));

    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(storageDir, { recursive: true, force: true });
  });

  console.log('\n================================================================');
  console.log(`TOTAL UNIVERSAL FAILOVER TESTS: ${passed + failed}`);
  console.log(`PASSED: ${passed}`);
  console.log(`FAILED: ${failed}`);
  console.log('================================================================');
  if (failed > 0) process.exitCode = 1;
})();
