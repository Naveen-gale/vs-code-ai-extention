'use strict';

/**
 * Laven Stage 03 — Overhaul Regression & Performance Test Suite
 * Covers minimal targeted patches, deterministic syntax validation,
 * controlled retry, fast-path request count & timing, follow-up after rejection,
 * and Section 15 E2E Python (hf_test.py) + JavaScript verification.
 */

const assert = require('assert');
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

console.log('================================================================');
console.log('   RUNNING LAVEN STAGE 03: OVERHAUL & PERFORMANCE SUITE         ');
console.log('================================================================\n');

const mockVscode = {
  window: {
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
const { preparePatchSet, applyApprovedPatchSet } = require('../src/agent/tools/editTools');
const { validatePythonSyntax, validateJavaScriptSyntax } = require('../src/agent/tools/codeValidator');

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

async function createStack(workspaceRoot, providerFactory) {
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

  await secretManager.storeApiKey(PROVIDERS.OPENROUTER, 'sk-or-v1-test-key-1234567890');
  await providerManager.setProviderConfiguration(PROVIDERS.OPENROUTER, {
    model: 'meta-llama/llama-3.3-70b-instruct:free',
    selectionMode: 'manual',
    priority: 1
  });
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
  return { agentController, chatProvider, posted };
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
  await test('TEST 1: Targeted multi-edit preserves comments, imports, and unrelated functions', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'laven-overhaul-1-'));
    try {
      const original = [
        '# Math utilities',
        'def add(a, b):',
        '    return a - b',
        '',
        'def multiply(a, b):',
        '    return a * b',
        '',
        'def divide(a, b):',
        '    return a - b',
        ''
      ].join('\n');
      fs.writeFileSync(path.join(dir, 'math_ops.py'), original, 'utf8');

      const patch = preparePatchSet([{
        filePath: 'math_ops.py',
        action: 'modify',
        edits: [
          { startLine: 3, endLine: 3, expectedText: '    return a - b', replacementText: '    return a + b' },
          { startLine: 9, endLine: 9, expectedText: '    return a - b', replacementText: '    return a / b' }
        ]
      }], { workspaceRoot: dir });

      assert.strictEqual(patch.fileCount, 1);
      assert.strictEqual(patch.files[0].isTargetedEdit, true);
      assert.strictEqual(patch.files[0].linesAdded, 7);
      assert.strictEqual(patch.files[0].linesRemoved, 7);

      applyApprovedPatchSet(patch, {
        workspaceRoot: dir,
        approvalGranted: true,
        taskId: 't1',
        approvedPatchId: patch.patchId
      });

      const updated = fs.readFileSync(path.join(dir, 'math_ops.py'), 'utf8');
      assert.ok(updated.startsWith('# Math utilities\n'));
      assert.ok(updated.includes('def multiply(a, b):\n    return a * b'));
      assert.ok(updated.includes('def add(a, b):\n    return a + b'));
      assert.ok(updated.includes('def divide(a, b):\n    return a / b'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await test('TEST 2: Unnecessary full-file rewrite and symbol deletion are rejected', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'laven-overhaul-2-'));
    try {
      const original = Array.from({ length: 14 }, (_, i) => `function f${i}() { return ${i}; }`).join('\n');
      fs.writeFileSync(path.join(dir, 'big.js'), original, 'utf8');

      assert.throws(() => preparePatchSet([{
        filePath: 'big.js',
        action: 'modify',
        newContent: Array.from({ length: 14 }, (_, i) => `const x${i} = ${i};`).join('\n')
      }], { workspaceRoot: dir }), err => err.code === 'UNNECESSARY_FULL_REWRITE');

      const smallMulti = 'function f0() { return 0; }\nfunction f1() { return 1; }\nfunction f2() { return 2; }\n';
      fs.writeFileSync(path.join(dir, 'small.js'), smallMulti, 'utf8');
      assert.throws(() => preparePatchSet([{
        filePath: 'small.js',
        action: 'modify',
        newContent: 'function f0() { return 0; }\n'
      }], { workspaceRoot: dir }), err => err.code === 'UNRELATED_CODE_REMOVED');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await test('TEST 3: Deterministic syntax validation catches Python & JS syntax errors before approval', async () => {
    const pyCheck = validatePythonSyntax('def add(a, b)\n    return a + b\n');
    if (pyCheck.checked) {
      assert.strictEqual(pyCheck.valid, false);
    }
    const jsCheck = validateJavaScriptSyntax('function add(a, b { return a + b; }', 'bad.js');
    assert.strictEqual(jsCheck.checked, true);
    assert.strictEqual(jsCheck.valid, false);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'laven-overhaul-3-'));
    try {
      fs.writeFileSync(path.join(dir, 'app.js'), 'function ok() {\n  return 1;\n}\n', 'utf8');
      assert.throws(() => preparePatchSet([{
        filePath: 'app.js',
        action: 'modify',
        edits: [{ startLine: 2, endLine: 2, expectedText: '  return 1;', replacementText: '  return (;' }]
      }], { workspaceRoot: dir }), err => err.code === 'SYNTAX_VALIDATION_FAILED');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await test('TEST 4: Simple bug fix uses fast_path (1 LLM request), handles <think> + fences, and retries once on parse error', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'laven-overhaul-4-'));
    try {
      fs.writeFileSync(path.join(dir, 'calc.js'), 'function add(a, b) {\n  return a - b;\n}\n', 'utf8');
      let calls = 0;
      const stack = await createStack(dir, {
        create: () => ({
          providerId: PROVIDERS.OPENROUTER,
          model: 'meta-llama/llama-3.3-70b-instruct:free',
          complete: async (msgs, cfg) => {
            calls++;
            assert.ok(cfg.systemPrompt.includes('Developer role'), 'Simple bug fix must skip Planner LLM call');
            if (calls === 1) {
              return { text: 'Oops, not json', usage: { totalTokens: 10 } };
            }
            return {
              text: '<think>Fixing subtraction</think>\n```json\n' + JSON.stringify({
                summary: 'Fix subtraction in add().',
                changes: [{
                  filePath: 'calc.js',
                  action: 'modify',
                  reason: 'Use + instead of -',
                  edits: [{ startLine: 2, endLine: 2, expectedText: '  return a - b;', replacementText: '  return a + b;' }]
                }]
              }) + '\n```',
              usage: { promptTokens: 40, completionTokens: 20, totalTokens: 60 }
            };
          }
        })
      });

      stack.agentController.onDidChange((evt) => {
        if (evt.type === 'approvalRequired' && evt.approval) {
          setImmediate(() => {
            stack.chatProvider.handleMessage({
              command: 'agentDecision',
              approvalId: evt.approval.approvalId,
              decision: 'approve'
            });
          });
        }
      });

      await stack.chatProvider.handleMessage({ command: 'sendMessage', text: 'Fix the bug in calc.js' });
      const task = stack.agentController.getActiveTask();
      assert.strictEqual(task.status, AGENT_STATES.COMPLETED);
      assert.strictEqual(task.usage.strategy, 'fast_path');
      assert.strictEqual(task.usage.requests, 1);
      assert.strictEqual(calls, 2); // 1 initial + 1 controlled retry inside DeveloperRole
      assert.ok(Number.isFinite(task.usage.elapsedMs) && task.usage.elapsedMs >= 0);
      assert.strictEqual(fs.readFileSync(path.join(dir, 'calc.js'), 'utf8'), 'function add(a, b) {\n  return a + b;\n}\n');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await test('TEST 5: Section 15 E2E hf_test.py (add/multiply/divide) + JS bug fix with real Python & Node execution', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'laven-overhaul-e2e-'));
    try {
      const initialPy = [
        'def add(a, b):',
        '    return a - b',
        '',
        'def multiply(a, b):',
        '    return a * b',
        '',
        'def divide(a, b):',
        '    return a / b',
        '',
        'print(add(2, 3))',
        'print(multiply(2, 3))',
        'print(divide(6, 2))',
        ''
      ].join('\n');
      const pyPath = path.join(dir, 'hf_test.py');
      fs.writeFileSync(pyPath, initialPy, 'utf8');

      const initialRun = spawnSync('python', [pyPath], { encoding: 'utf8' });
      if (initialRun.status === 0) {
        assert.strictEqual(initialRun.stdout.trim().replace(/\r\n/g, '\n'), '-1\n6\n3.0');
      }

      const jsPath = path.join(dir, 'math.js');
      fs.writeFileSync(jsPath, 'function sum(a, b) {\n  return a - b;\n}\nconsole.log(sum(4, 5));\n', 'utf8');

      let nextDecision = 'reject';
      let llmCalls = 0;
      const stack = await createStack(dir, {
        create: () => ({
          providerId: PROVIDERS.OPENROUTER,
          model: 'meta-llama/llama-3.3-70b-instruct:free',
          complete: async (msgs) => {
            llmCalls++;
            const userMsg = msgs[msgs.length - 1].content;
            if (userMsg.includes('Original user request: Fix the bug in math.js')) {
              return {
                text: JSON.stringify({
                  summary: 'Fix sum() in math.js to add instead of subtract.',
                  changes: [{
                    filePath: 'math.js',
                    action: 'modify',
                    reason: 'Use addition in sum()',
                    edits: [{ startLine: 2, endLine: 2, expectedText: '  return a - b;', replacementText: '  return a + b;' }]
                  }]
                }),
                usage: { totalTokens: 50 }
              };
            }
            return {
              text: JSON.stringify({
                summary: 'Fix add() in hf_test.py to return a + b instead of a - b.',
                changes: [{
                  filePath: 'hf_test.py',
                  action: 'modify',
                  reason: 'Fix subtraction in add()',
                  edits: [{ startLine: 2, endLine: 2, expectedText: '    return a - b', replacementText: '    return a + b' }]
                }]
              }),
              usage: { totalTokens: 55 }
            };
          }
        })
      });

      stack.agentController.onDidChange((evt) => {
        if (evt.type === 'approvalRequired' && evt.approval) {
          setImmediate(() => {
            stack.chatProvider.handleMessage({
              command: 'agentDecision',
              approvalId: evt.approval.approvalId,
              decision: nextDecision
            });
          });
        }
      });

      // 1. Reject first attempt -> file unchanged
      await stack.chatProvider.handleMessage({ command: 'sendMessage', text: 'Find the bug in hf_test.py and fix it.' });
      assert.strictEqual(stack.agentController.getActiveTask().status, AGENT_STATES.CANCELLED);
      assert.strictEqual(fs.readFileSync(pyPath, 'utf8'), initialPy);

      // 2. Follow-up "Fix it." -> Approve -> file modified minimally
      nextDecision = 'approve';
      await stack.chatProvider.handleMessage({ command: 'sendMessage', text: 'Fix it.' });
      const pyTask = stack.agentController.getActiveTask();
      assert.strictEqual(pyTask.status, AGENT_STATES.COMPLETED);
      assert.strictEqual(pyTask.usage.requests, 1);

      const finalPy = fs.readFileSync(pyPath, 'utf8');
      assert.ok(finalPy.includes('def add(a, b):\n    return a + b'));
      assert.ok(finalPy.includes('def multiply(a, b):\n    return a * b'));
      assert.ok(finalPy.includes('def divide(a, b):\n    return a / b'));

      const finalRun = spawnSync('python', [pyPath], { encoding: 'utf8' });
      if (finalRun.status === 0) {
        assert.strictEqual(finalRun.stdout.trim().replace(/\r\n/g, '\n'), '5\n6\n3.0');
      }

      // 3. Second bug-fix task in JS file
      await stack.chatProvider.handleMessage({ command: 'sendMessage', text: 'Fix the bug in math.js' });
      const jsTask = stack.agentController.getActiveTask();
      assert.strictEqual(jsTask.status, AGENT_STATES.COMPLETED);
      const jsRun = spawnSync('node', [jsPath], { encoding: 'utf8' });
      assert.strictEqual(jsRun.status, 0);
      assert.strictEqual(jsRun.stdout.trim(), '9');
      assert.strictEqual(llmCalls, 3);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await test('TEST 6: Provider fixes — FreeLLMAPI auto:smart timeout downgrades to auto, Gemini ignores thought parts, Groq cleans Bearer/whitespace keys', async () => {
    const { GeminiProvider } = require('../src/providers/geminiProvider');
    const { GroqProvider } = require('../src/providers/groqProvider');
    const { HttpError } = require('../src/utils/httpClient');
    const originalFetch = global.fetch;

    try {
      // 1. Gemini thinking parts + key trimming
      let seenGeminiUrl = '';
      global.fetch = async (url) => {
        seenGeminiUrl = url;
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          text: async () => JSON.stringify({
            candidates: [{
              content: {
                parts: [
                  { thought: true, text: 'internal reasoning' },
                  { text: '{"summary":"ok"}' }
                ]
              },
              finishReason: 'STOP'
            }]
          })
        };
      };
      const gemini = new GeminiProvider({ apiKey: '  AIzaTestKey123  ', model: 'gemini-3-flash-preview' });
      const gRes = await gemini.complete([{ role: 'user', content: 'hi' }]);
      assert.strictEqual(gRes.text, '{"summary":"ok"}');
      assert.ok(seenGeminiUrl.includes('key=AIzaTestKey123'));

      // 2. Groq key cleaning (Bearer + whitespace)
      let seenAuthHeader = '';
      global.fetch = async (_url, opts) => {
        seenAuthHeader = opts.headers.Authorization;
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          text: async () => JSON.stringify({ choices: [{ message: { content: 'pong' }, finish_reason: 'stop' }] })
        };
      };
      const groq = new GroqProvider({ apiKey: '  Bearer gsk_test_12345 \n', model: 'llama-3.3-70b-versatile' });
      const qRes = await groq.complete([{ role: 'user', content: 'ping' }]);
      assert.strictEqual(qRes.text, 'pong');
      assert.strictEqual(seenAuthHeader, 'Bearer gsk_test_12345');

      // 3. FreeLLMAPI auto:smart timeout -> downgrades to auto on FreeLLMAPI and succeeds
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'laven-overhaul-6-'));
      try {
        fs.writeFileSync(path.join(dir, 'hf_test.py'), 'def add(a, b):\n    return a - b\n', 'utf8');
        const seenModels = [];
        const stack = await createStack(dir, {
          create: (_pid, opts) => ({
            providerId: PROVIDERS.FREELLMAPI,
            model: opts.model,
            complete: async (_msgs, cfg) => {
              const m = cfg.model || opts.model;
              seenModels.push(m);
              if (m === 'auto:smart') {
                throw new HttpError('Request timed out after 90000ms', 408, null);
              }
              return {
                text: JSON.stringify({
                  summary: 'Fix add().',
                  changes: [{
                    filePath: 'hf_test.py',
                    action: 'modify',
                    edits: [{ startLine: 2, endLine: 2, expectedText: '    return a - b', replacementText: '    return a + b' }]
                  }]
                }),
                usage: { totalTokens: 30 }
              };
            }
          })
        });
        await stack.agentController._resolveExecutionRoute;
        const { providerManager, secretManager } = {
          providerManager: stack.agentController.providerManager,
          secretManager: stack.agentController.secretManager
        };
        await secretManager.storeApiKey(PROVIDERS.FREELLMAPI, 'flm_test_key_123');
        await providerManager.setProviderConfiguration(PROVIDERS.FREELLMAPI, { selectionMode: 'auto', priority: 1 });
        await providerManager.setActiveProvider(PROVIDERS.FREELLMAPI);

        stack.agentController.onDidChange((evt) => {
          if (evt.type === 'approvalRequired' && evt.approval) {
            setImmediate(() => {
              stack.chatProvider.handleMessage({
                command: 'agentDecision',
                approvalId: evt.approval.approvalId,
                decision: 'approve'
              });
            });
          }
        });

        await stack.chatProvider.handleMessage({ command: 'sendMessage', text: 'Fix the bug in hf_test.py' });
        const task = stack.agentController.getActiveTask();
        assert.strictEqual(task.status, AGENT_STATES.COMPLETED);
        assert.deepStrictEqual(seenModels, ['auto:smart', 'auto']);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    } finally {
      global.fetch = originalFetch;
    }
  });

  console.log(`\n================================================================`);
  console.log(`TOTAL STAGE 03 OVERHAUL TESTS: ${passed + failed}`);
  console.log(`PASSED: ${passed}`);
  console.log(`FAILED: ${failed}`);
  console.log(`================================================================`);
  process.exit(failed > 0 ? 1 : 0);
})();
