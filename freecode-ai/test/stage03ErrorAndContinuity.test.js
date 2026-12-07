'use strict';

/**
 * Laven Stage 03 — Developer Engine, File Editing, Diff Preview, Approval & Error Handling Suite
 *
 * Covers Sections 12 & 13:
 *  - Developer Engine: Python bug fix (hf_test.py), JavaScript bug fix, React component edit,
 *    multi-file change, missing target file, malformed generated JSON response.
 *  - Provider Integration (Mocked): Successful response, "User not found." (401), invalid credentials,
 *    unavailable model (404), timeout (408), malformed response, fallback succeeds, all providers fail.
 *  - Patch Engine: Metadata fields, invalid patch, missing target, path traversal, stale hash, multi-file.
 *  - Approval Security: Approve applies exact patch, Reject leaves unchanged, duplicate/stale/wrong-task rejected,
 *    Stage 03 never runs terminal commands even if package.json has test scripts.
 *  - Task Continuity: "Find the bug" -> "Fix it", "Also fix the second issue", text "Approve the changes".
 *  - Section 13 E2E hf_test.py: Reject leaves unchanged -> Approve applies -> verifies actual disk output === '5\n6'.
 */

const assert = require('assert');
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

console.log('================================================================');
console.log('   RUNNING LAVEN STAGE 03: DEVELOPER ENGINE & APPROVAL SUITE    ');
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
const { classifyIntent, IntentRoute } = require('../src/agent/intentRouter');
const { AgentController } = require('../src/agent/agentController');
const { ChatController } = require('../src/chat/chatController');
const { ChatProvider } = require('../src/ui/chatProvider');
const { SecretManager } = require('../src/security/secretManager');
const { ProviderManager } = require('../src/providers/providerManager');
const { UsageTracker } = require('../src/usage/usageTracker');
const { SmartQuotaManager } = require('../src/quota/smartQuotaManager');
const { PROVIDERS } = require('../src/config/providers');
const { HttpError } = require('../src/utils/httpClient');
const { preparePatchSet, applyApprovedPatchSet } = require('../src/agent/tools/editTools');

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

function makeTempDir(prefix = 'laven-s3-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeHfTempWorkspace() {
  const dir = makeTempDir('laven-hf-e2e-');
  const buggyPy = 'def add(a, b):\n    return a - b\n\nprint(add(2, 3))\nprint(add(4, 2))\n';
  fs.writeFileSync(path.join(dir, 'hf_test.py'), buggyPy, 'utf8');
  return { dir, buggyPy };
}

function cleanupDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (_) {}
}

async function createStack(workspaceRoot, providerFactory, options = {}) {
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

  const primaryProvider = options.primaryProvider || PROVIDERS.OPENROUTER;
  const primaryModel = options.primaryModel || 'liquid/lfm-3-1.7b:free';
  await secretManager.storeApiKey(primaryProvider, 'sk-or-v1-test-key-1234567890');
  await providerManager.setProviderConfiguration(primaryProvider, {
    model: primaryModel,
    priority: 1,
    selectionMode: 'manual'
  });
  await providerManager.setActiveProvider(primaryProvider);

  mockVscode.workspace.workspaceFolders = workspaceRoot ? [{ uri: { fsPath: workspaceRoot } }] : [];

  const agentController = new AgentController({
    context,
    workspaceRoot,
    providerManager,
    secretManager,
    usageTracker,
    quotaManager,
    providerFactory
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
    secretManager,
    usageTracker,
    providerManager,
    agentController,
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
    console.error(`       Error: ${err.stack || err.message}`);
    failed++;
  }
}

(async () => {
  // TEST 1: OpenRouter returns HTTP 401 "User not found." for liquid/lfm-3-1.7b:free
  await test('TEST 1: Provider "User not found." error is diagnosed cleanly without exposing raw error alone', async () => {
    const { dir, buggyPy } = makeHfTempWorkspace();
    const originalFetch = global.fetch;
    global.fetch = async (url) => {
      assert.ok(url.includes('openrouter.ai/api/v1/chat/completions'), 'Must hit OpenRouter endpoint');
      return {
        ok: false,
        status: 401,
        statusText: 'Unauthorized',
        headers: { get: () => null },
        text: async () => JSON.stringify({ error: { message: 'User not found.', code: 401 } })
      };
    };

    try {
      const stack = await createStack(dir, require('../src/providers/providerFactory').ProviderFactory);
      await stack.chatProvider.handleMessage({
        command: 'sendMessage',
        text: 'Find the bug in the hf_test.py and fix it.'
      });

      const task = stack.agentController.getActiveTask();
      assert.strictEqual(task.status, AGENT_STATES.FAILED);
      assert.strictEqual(task.errorCategory, 'INVALID_API_KEY');
      assert.ok(['planning', 'provider_request'].includes(task.failureStage));
      assert.strictEqual(task.diagnosticError, 'User not found.');
      assert.notStrictEqual(task.error.trim(), 'User not found.');
      assert.ok(task.error.includes('OpenRouter') && task.error.includes('liquid/lfm-3-1.7b:free'));
      assert.strictEqual(fs.readFileSync(path.join(dir, 'hf_test.py'), 'utf8'), buggyPy);
      assert.strictEqual(await stack.secretManager.getApiKey(PROVIDERS.OPENROUTER), 'sk-or-v1-test-key-1234567890');
    } finally {
      global.fetch = originalFetch;
      cleanupDir(dir);
    }
  });

  // TEST 2: Invalid credentials -> no endless retries, redacted diagnostic log
  await test('TEST 2: Invalid API credentials fail once without endless retries and redact keys', async () => {
    const { dir } = makeHfTempWorkspace();
    let callCount = 0;
    try {
      const stack = await createStack(dir, {
        create: () => ({
          providerId: PROVIDERS.OPENROUTER,
          model: 'liquid/lfm-3-1.7b:free',
          complete: async () => {
            callCount++;
            throw new HttpError('Invalid API key: sk-or-v1-test-key-1234567890', 401, {});
          }
        })
      });

      await stack.chatProvider.handleMessage({
        command: 'sendMessage',
        text: 'Find the bug in the hf_test.py and fix it.'
      });

      assert.strictEqual(callCount, 1);
      const task = stack.agentController.getActiveTask();
      assert.strictEqual(task.status, AGENT_STATES.FAILED);
      assert.strictEqual(task.errorCategory, 'INVALID_API_KEY');
      assert.ok(!task.diagnosticError.includes('sk-or-v1-test-key-1234567890'));
    } finally {
      cleanupDir(dir);
    }
  });

  // TEST 3: Model unavailable & Timeout
  await test('TEST 3: Model unavailable (404) and provider timeout (408) classify accurately', async () => {
    const { dir } = makeHfTempWorkspace();
    try {
      const stack404 = await createStack(dir, {
        create: () => ({
          providerId: PROVIDERS.OPENROUTER,
          model: 'liquid/lfm-3-1.7b:free',
          complete: async () => { throw new HttpError('No endpoints found for liquid/lfm-3-1.7b:free', 404, {}); }
        })
      });
      await stack404.chatProvider.handleMessage({ command: 'sendMessage', text: 'Find the bug in the hf_test.py and fix it.' });
      assert.strictEqual(stack404.agentController.getActiveTask().errorCategory, 'MODEL_NOT_FOUND');

      const stack408 = await createStack(dir, {
        create: () => ({
          providerId: PROVIDERS.OPENROUTER,
          model: 'liquid/lfm-3-1.7b:free',
          complete: async () => { throw new HttpError('Request timed out after 50000ms', 408, null); }
        })
      });
      await stack408.chatProvider.handleMessage({ command: 'sendMessage', text: 'Find the bug in the hf_test.py and fix it.' });
      assert.strictEqual(stack408.agentController.getActiveTask().errorCategory, 'TIMEOUT');
    } finally {
      cleanupDir(dir);
    }
  });

  // TEST 4: Malformed Developer response & Missing target file in patch generation
  await test('TEST 4: Malformed response fails at response_parsing and missing target file fails at patch_generation', async () => {
    const { dir, buggyPy } = makeHfTempWorkspace();
    try {
      const stackMalformed = await createStack(dir, {
        create: () => ({
          providerId: PROVIDERS.OPENROUTER,
          model: 'liquid/lfm-3-1.7b:free',
          complete: async (_m, cfg) => {
            if (cfg && cfg.systemPrompt && cfg.systemPrompt.includes('Developer role')) {
              return { text: 'Not valid JSON at all', usage: { totalTokens: 15 } };
            }
            return {
              text: JSON.stringify({ title: 'Fix hf_test.py', summary: 'Fix.', shouldModify: true, targetFiles: ['hf_test.py'], steps: [] }),
              usage: { totalTokens: 30 }
            };
          }
        })
      });
      await stackMalformed.chatProvider.handleMessage({ command: 'sendMessage', text: 'Find the bug in the hf_test.py and fix it.' });
      const t1 = stackMalformed.agentController.getActiveTask();
      assert.strictEqual(t1.status, AGENT_STATES.FAILED);
      assert.strictEqual(t1.failureStage, 'response_parsing');
      assert.strictEqual(t1.errorCategory, 'RESPONSE_PARSE_ERROR');
      assert.strictEqual(fs.readFileSync(path.join(dir, 'hf_test.py'), 'utf8'), buggyPy);

      const stackMissing = await createStack(dir, {
        create: () => ({
          providerId: PROVIDERS.OPENROUTER,
          model: 'liquid/lfm-3-1.7b:free',
          complete: async (_m, cfg) => {
            if (cfg && cfg.systemPrompt && cfg.systemPrompt.includes('Developer role')) {
              return {
                text: JSON.stringify({
                  summary: 'Edit missing file',
                  changes: [{ filePath: 'missing.py', action: 'modify', newContent: 'x = 1' }]
                }),
                usage: { totalTokens: 20 }
              };
            }
            return {
              text: JSON.stringify({ title: 'Fix missing.py', summary: 'Fix.', shouldModify: true, targetFiles: ['missing.py'], steps: [] }),
              usage: { totalTokens: 30 }
            };
          }
        })
      });
      await stackMissing.chatProvider.handleMessage({ command: 'sendMessage', text: 'Fix the bug in missing.py' });
      const t2 = stackMissing.agentController.getActiveTask();
      assert.strictEqual(t2.status, AGENT_STATES.FAILED);
      assert.strictEqual(t2.failureStage, 'patch_generation');
    } finally {
      cleanupDir(dir);
    }
  });

  // TEST 5: Fallback succeeds & All providers fail
  await test('TEST 5: Fallback succeeds after primary fails, and all-providers-failed reports every attempted provider', async () => {
    const { dir, buggyPy } = makeHfTempWorkspace();
    const fixedPy = 'def add(a, b):\n    return a + b\n\nprint(add(2, 3))\n';
    try {
      const stackFailAll = await createStack(dir, {
        create: (pid) => ({
          providerId: pid,
          model: pid === PROVIDERS.GROQ ? 'llama-3.3-70b-versatile' : 'liquid/lfm-3-1.7b:free',
          complete: async () => {
            if (pid === PROVIDERS.OPENROUTER) throw new HttpError('User not found.', 401, {});
            throw new HttpError('Too many requests', 429, {});
          }
        })
      });
      await stackFailAll.secretManager.storeApiKey(PROVIDERS.GROQ, 'gsk_key_1');
      await stackFailAll.providerManager.setProviderConfiguration(PROVIDERS.GROQ, { priority: 2, model: 'llama-3.3-70b-versatile' });

      await stackFailAll.chatProvider.handleMessage({ command: 'sendMessage', text: 'Find the bug in the hf_test.py and fix it.' });
      const failTask = stackFailAll.agentController.getActiveTask();
      assert.strictEqual(failTask.status, AGENT_STATES.FAILED);
      assert.ok(failTask.error.includes('OpenRouter') && failTask.error.includes('Groq'));
      assert.strictEqual(fs.readFileSync(path.join(dir, 'hf_test.py'), 'utf8'), buggyPy);

      // Now fallback succeeds
      const stackOk = await createStack(dir, {
        create: (pid) => ({
          providerId: pid,
          model: pid === PROVIDERS.GROQ ? 'llama-3.3-70b-versatile' : 'liquid/lfm-3-1.7b:free',
          complete: async (_m, cfg) => {
            if (pid === PROVIDERS.OPENROUTER) throw new HttpError('User not found.', 401, {});
            if (cfg.systemPrompt && cfg.systemPrompt.includes('Developer role')) {
              return {
                text: JSON.stringify({
                  summary: 'Use a + b in add().',
                  changes: [{ filePath: 'hf_test.py', action: 'modify', reason: 'Fix operator', newContent: fixedPy }]
                }),
                usage: { totalTokens: 60 }
              };
            }
            return {
              text: JSON.stringify({ title: 'Fix hf_test.py', summary: 'Fix.', shouldModify: true, targetFiles: ['hf_test.py'], steps: [] }),
              usage: { totalTokens: 40 }
            };
          }
        })
      });
      await stackOk.secretManager.storeApiKey(PROVIDERS.GROQ, 'gsk_key_2');
      await stackOk.providerManager.setProviderConfiguration(PROVIDERS.GROQ, { priority: 2, model: 'llama-3.3-70b-versatile' });
      stackOk.agentController.onDidChange((evt) => {
        if (evt.type === 'approvalRequired' && evt.approval) {
          setImmediate(() => stackOk.chatProvider.handleMessage({ command: 'agentDecision', approvalId: evt.approval.approvalId, taskId: evt.approval.taskId, decision: 'approve' }));
        }
      });

      await stackOk.chatProvider.handleMessage({ command: 'sendMessage', text: 'Find the bug in the hf_test.py and fix it.' });
      assert.strictEqual(stackOk.agentController.getActiveTask().status, AGENT_STATES.COMPLETED);
      assert.strictEqual(fs.readFileSync(path.join(dir, 'hf_test.py'), 'utf8'), fixedPy);
    } finally {
      cleanupDir(dir);
    }
  });

  // TEST 6: JS, React component, and multi-file modifications + Stage 03 terminal safety (even with package.json test script)
  await test('TEST 6: Developer handles JS, React TSX/JSX, and multi-file edits cleanly without Stage 04 terminal runs', async () => {
    const dir = makeTempDir('laven-multi-');
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'web', scripts: { test: 'node fail.js' } }), 'utf8');
    fs.writeFileSync(path.join(dir, 'auth.js'), 'function validate(pw) { return pw.length > 2; }\nmodule.exports = { validate };\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'Button.jsx'), 'export function Button({ label }) { return <button>{label}</button>; }\n', 'utf8');

    try {
      const stack = await createStack(dir, {
        create: () => ({
          providerId: PROVIDERS.FREELLMAPI,
          model: 'auto:smart',
          complete: async (_m, cfg) => {
            if (cfg.systemPrompt && cfg.systemPrompt.includes('Developer role')) {
              return {
                text: JSON.stringify({
                  summary: 'Enforce 8-char password in auth.js and add type="button" to Button.jsx.',
                  suggestedCommand: 'npm test',
                  changes: [
                    { filePath: 'auth.js', action: 'modify', reason: 'Enforce 8-char minimum', newContent: 'function validate(pw) { return pw.length >= 8; }\nmodule.exports = { validate };\n' },
                    { filePath: 'Button.jsx', action: 'modify', reason: 'Add explicit button type', newContent: 'export function Button({ label }) { return <button type="button">{label}</button>; }\n' }
                  ]
                }),
                usage: { totalTokens: 110 }
              };
            }
            return {
              text: JSON.stringify({ title: 'Update auth and Button', summary: 'Multi-file update.', shouldModify: true, shouldRunTests: true, targetFiles: ['auth.js', 'Button.jsx'], steps: [] }),
              usage: { totalTokens: 60 }
            };
          }
        })
      }, { primaryProvider: PROVIDERS.FREELLMAPI, primaryModel: 'auto:smart' });

      let terminalRequested = false;
      let patchApprovalSeen = false;
      stack.agentController.onDidChange((evt) => {
        if (evt.type === 'approvalRequired' && evt.approval) {
          if (evt.approval.kind === 'terminal') terminalRequested = true;
          if (evt.approval.kind === 'file_edit') {
            patchApprovalSeen = true;
            assert.strictEqual(evt.approval.fileCount, 2);
            setImmediate(() => stack.chatProvider.handleMessage({ command: 'agentDecision', approvalId: evt.approval.approvalId, taskId: evt.approval.taskId, decision: 'approve' }));
          }
        }
      });

      await stack.chatProvider.handleMessage({ command: 'sendMessage', text: 'Update auth.js and Button.jsx in my project' });
      const task = stack.agentController.getActiveTask();
      assert.strictEqual(patchApprovalSeen, true);
      assert.strictEqual(terminalRequested, false, 'Stage 03 must NOT invoke Stage 04 terminal execution');
      assert.strictEqual(task.status, AGENT_STATES.COMPLETED);
      assert.deepStrictEqual(task.executionSummary.filesModified, ['auth.js', 'Button.jsx']);
      assert.ok(fs.readFileSync(path.join(dir, 'auth.js'), 'utf8').includes('pw.length >= 8'));
      assert.ok(fs.readFileSync(path.join(dir, 'Button.jsx'), 'utf8').includes('type="button"'));
    } finally {
      cleanupDir(dir);
    }
  });

  // TEST 7: Patch engine validation + duplicate/stale/wrong-task approval rejection
  await test('TEST 7: Patch metadata & approval bindings reject duplicate, stale, traversal, and wrong-task approvals', async () => {
    const dir = makeTempDir('laven-sec-');
    fs.writeFileSync(path.join(dir, 'app.js'), 'const x = 1;\n', 'utf8');
    try {
      const p = preparePatchSet([{ filePath: 'app.js', action: 'modify', reason: 'Update x', newContent: 'const x = 2;\n' }], {
        workspaceRoot: dir,
        taskId: 'task_exact_1'
      });
      assert.strictEqual(p.taskId, 'task_exact_1');
      assert.strictEqual(p.validationStatus, 'VALID');
      assert.strictEqual(p.files[0].validationStatus, 'VALID');
      assert.strictEqual(p.files[0].description, 'Update x');

      assert.throws(() => preparePatchSet([{ filePath: '../outside.js', action: 'create', newContent: 'x' }], { workspaceRoot: dir }), e => e.code === 'PATH_OUTSIDE_WORKSPACE');
      assert.throws(() => applyApprovedPatchSet(p, { workspaceRoot: dir, approvalGranted: true, taskId: 'task_exact_1', approvedPatchId: 'stale_id' }), e => e.code === 'APPROVAL_MISMATCH');

      // Duplicate/wrong-task approval in AgentController
      const stack = await createStack(dir, {
        create: () => ({
          providerId: PROVIDERS.FREELLMAPI,
          model: 'auto:smart',
          complete: async (_m, cfg) => cfg.systemPrompt && cfg.systemPrompt.includes('Developer role')
            ? { text: JSON.stringify({ summary: 'Fix x', changes: [{ filePath: 'app.js', action: 'modify', newContent: 'const x = 2;\n' }] }), usage: { totalTokens: 40 } }
            : { text: JSON.stringify({ title: 'Update app.js', summary: 'Update.', shouldModify: true, targetFiles: ['app.js'], steps: [] }), usage: { totalTokens: 30 } }
        })
      }, { primaryProvider: PROVIDERS.FREELLMAPI, primaryModel: 'auto:smart' });

      let capturedApproval = null;
      stack.agentController.onDidChange((evt) => {
        if (evt.type === 'approvalRequired' && evt.approval) {
          capturedApproval = evt.approval;
          setImmediate(async () => {
            await assert.rejects(
              () => stack.agentController.submitApprovalDecision(capturedApproval.approvalId, 'approve', 'wrong_task_id'),
              e => e.code === 'APPROVAL_TASK_MISMATCH'
            );
            await assert.rejects(
              () => stack.agentController.submitApprovalDecision('wrong_approval_id', 'approve', capturedApproval.taskId),
              e => e.code === 'APPROVAL_MISMATCH'
            );
            await stack.agentController.submitApprovalDecision(capturedApproval.approvalId, 'approve', capturedApproval.taskId);
            await assert.rejects(
              () => stack.agentController.submitApprovalDecision(capturedApproval.approvalId, 'approve', capturedApproval.taskId),
              e => e.code === 'NO_PENDING_APPROVAL'
            );
          });
        }
      });

      await stack.chatProvider.handleMessage({ command: 'sendMessage', text: 'Update app.js to set x = 2' });
      assert.strictEqual(fs.readFileSync(path.join(dir, 'app.js'), 'utf8'), 'const x = 2;\n');
    } finally {
      cleanupDir(dir);
    }
  });

  // TEST 8: Task continuity ("Find the bug" -> "Fix it" -> "Also fix the second issue") & text Approve/Reject
  await test('TEST 8: Follow-up continuity ("Find the bug" -> "Fix it" -> "Also fix the second issue") preserves context', async () => {
    const dir = makeTempDir('laven-cont-');
    const initial = 'function a() { return 1 - 1; }\nfunction b() { return 2 - 2; }\n';
    fs.writeFileSync(path.join(dir, 'calc.js'), initial, 'utf8');
    const devGoals = [];
    try {
      const stack = await createStack(dir, {
        create: () => ({
          providerId: PROVIDERS.FREELLMAPI,
          model: 'auto:smart',
          complete: async (msgs, cfg) => {
            if (cfg.systemPrompt && cfg.systemPrompt.includes('Workspace Investigator')) {
              return { text: 'calc.js line 1 returns 1-1 instead of 1+1, line 2 returns 2-2.', usage: { totalTokens: 40 } };
            }
            if (cfg.systemPrompt && cfg.systemPrompt.includes('Developer role')) {
              devGoals.push(msgs[0].content);
              return {
                text: JSON.stringify({
                  summary: 'Fixed calculation bug in calc.js.',
                  changes: [{ filePath: 'calc.js', action: 'modify', reason: 'Fix subtraction', newContent: 'function a() { return 1 + 1; }\nfunction b() { return 2 + 2; }\n' }]
                }),
                usage: { totalTokens: 50 }
              };
            }
            return { text: JSON.stringify({ title: 'calc.js task', summary: 'Inspect/fix calc.js.', shouldModify: true, targetFiles: ['calc.js'], steps: [] }), usage: { totalTokens: 30 } };
          }
        })
      }, { primaryProvider: PROVIDERS.FREELLMAPI, primaryModel: 'auto:smart' });

      // Step 1: Investigate
      await stack.chatProvider.handleMessage({ command: 'sendMessage', text: 'Find the bug in calc.js' });
      assert.strictEqual(stack.agentController.getActiveTask().status, AGENT_STATES.INVESTIGATION_COMPLETED);
      assert.strictEqual(fs.readFileSync(path.join(dir, 'calc.js'), 'utf8'), initial);

      // Step 2: Follow-up "Fix it." -> approves via text
      const sub = stack.agentController.onDidChange((evt) => {
        if (evt.type === 'approvalRequired' && evt.approval) {
          setImmediate(() => stack.chatProvider.handleMessage({ command: 'sendMessage', text: 'Approve the changes' }));
        }
      });
      await stack.chatProvider.handleMessage({ command: 'sendMessage', text: 'Fix it.' });
      sub.dispose();

      assert.strictEqual(stack.agentController.getActiveTask().status, AGENT_STATES.COMPLETED);
      assert.ok(devGoals[0].includes('calc.js'), 'Developer must receive calc.js findings from Stage 02');
      assert.strictEqual(
        classifyIntent('Also fix the second issue', { hasWorkspace: true, previousTask: stack.agentController.getActiveTask() }).route,
        IntentRoute.IMPLEMENT
      );
    } finally {
      cleanupDir(dir);
    }
  });

  // TEST 9: Section 13 End-to-End hf_test.py flow (Reject -> unchanged, Approve -> modified & Python outputs 5 and 6)
  await test('TEST 9: End-to-end hf_test.py: Reject leaves unchanged, Approve modifies file and outputs 5 and 6', async () => {
    const { dir, buggyPy } = makeHfTempWorkspace();
    const expectedFixedPy = 'def add(a, b):\n    return a + b\n\nprint(add(2, 3))\nprint(add(4, 2))\n';

    try {
      const devPrompts = [];
      const stack = await createStack(dir, {
        create: () => ({
          providerId: PROVIDERS.FREELLMAPI,
          model: 'auto:smart',
          complete: async (msgs, cfg) => {
            if (cfg.systemPrompt && cfg.systemPrompt.includes('Developer role')) {
              devPrompts.push(msgs[0].content);
              return {
                text: JSON.stringify({
                  summary: 'Fixed add(a, b) in hf_test.py to use addition (`a + b`) instead of subtraction (`a - b`).',
                  changes: [{
                    filePath: 'hf_test.py',
                    action: 'modify',
                    reason: 'Replace subtraction with addition',
                    newContent: expectedFixedPy
                  }]
                }),
                usage: { totalTokens: 80 }
              };
            }
            return {
              text: JSON.stringify({
                title: 'Fix add() in hf_test.py',
                summary: 'Inspect hf_test.py and replace a - b with a + b.',
                shouldModify: true,
                shouldRunTests: false,
                targetFiles: ['hf_test.py'],
                steps: [{ title: 'Fix hf_test.py', role: 'Developer', description: 'Fix add().' }]
              }),
              usage: { totalTokens: 50 }
            };
          }
        })
      }, { primaryProvider: PROVIDERS.FREELLMAPI, primaryModel: 'auto:smart' });

      // Pass 1: Reject -> file must remain untouched
      let sawDiff = '';
      const subReject = stack.agentController.onDidChange((evt) => {
        if (evt.type === 'approvalRequired' && evt.approval) {
          sawDiff = evt.approval.diffPreview || '';
          setImmediate(() => stack.chatProvider.handleMessage({
            command: 'agentDecision',
            approvalId: evt.approval.approvalId,
            taskId: evt.approval.taskId,
            decision: 'reject'
          }));
        }
      });

      await stack.chatProvider.handleMessage({ command: 'sendMessage', text: 'Find the bug in the hf_test.py and fix it.' });
      subReject.dispose();

      assert.ok(sawDiff.includes('-     return a - b') && sawDiff.includes('+     return a + b'), 'Must display real unified diff');
      assert.strictEqual(fs.readFileSync(path.join(dir, 'hf_test.py'), 'utf8'), buggyPy, 'Reject must leave hf_test.py unchanged');
      assert.strictEqual(stack.agentController.getActiveTask().status, AGENT_STATES.CANCELLED);

      // Pass 2: Request again and Approve -> file modified on disk & verified
      const subApprove = stack.agentController.onDidChange((evt) => {
        if (evt.type === 'approvalRequired' && evt.approval) {
          setImmediate(() => stack.chatProvider.handleMessage({
            command: 'agentDecision',
            approvalId: evt.approval.approvalId,
            taskId: evt.approval.taskId,
            decision: 'approve'
          }));
        }
      });

      await stack.chatProvider.handleMessage({ command: 'sendMessage', text: 'Find the bug in the hf_test.py and fix it.' });
      subApprove.dispose();

      const completed = stack.agentController.getActiveTask();
      assert.strictEqual(completed.status, AGENT_STATES.COMPLETED);
      assert.strictEqual(fs.readFileSync(path.join(dir, 'hf_test.py'), 'utf8'), expectedFixedPy);
      assert.ok(devPrompts[0].includes('return a - b'), 'Developer received real hf_test.py file content');

      // Verify resulting Python output in test harness if Python is available on PATH
      const pyBin = ['python', 'python3', 'py'].find((cmd) => {
        const probe = spawnSync(cmd, ['--version'], { encoding: 'utf8' });
        return probe.status === 0;
      });
      if (pyBin) {
        const res = spawnSync(pyBin, [path.join(dir, 'hf_test.py')], { encoding: 'utf8' });
        assert.strictEqual(res.status, 0);
        assert.strictEqual(
          res.stdout.trim().replace(/\r\n/g, '\n'),
          '5\n6',
          'Fixed hf_test.py must output 5 and 6'
        );
      } else {
        console.log('       [INFO] Python binary not found on PATH; verified file contents match exact expected fix.');
      }
    } finally {
      cleanupDir(dir);
    }
  });

  console.log('\n================================================================');
  console.log(`TOTAL STAGE 03 SUITE TESTS: ${passed + failed}`);
  console.log(`PASSED: ${passed}`);
  console.log(`FAILED: ${failed}`);
  console.log('================================================================\n');

  if (failed > 0) process.exit(1);
})();
