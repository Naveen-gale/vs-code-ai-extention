'use strict';

/**
 * Laven Stage 05 — Failover Test Execution, Natural-Language Command Blocking,
 * and Objective File-Scope Guard Suite (12 test cases covering Task 6 items 1–12).
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

console.log('================================================================');
console.log('   RUNNING LAVEN STAGE 05: FAILOVER & GUARD VERIFICATION SUITE  ');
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
const { UniversalFailoverService } = require('../src/providers/universalFailoverService');
const { evaluateCommandPolicy, isLikelyNaturalLanguageCommand } = require('../src/agent/tools/commandPolicy');
const { executeCommand } = require('../src/agent/tools/terminalTools');
const { planExecutionCommands } = require('../src/agent/executionLoop');
const { preparePatchSet } = require('../src/agent/tools/editTools');
const { LimitTracker, ErrorCategory } = require('../src/usage/limitTracker');
const { SecretManager } = require('../src/security/secretManager');
const { UsageTracker } = require('../src/usage/usageTracker');
const { ProviderManager } = require('../src/providers/providerManager');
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
  // 1. Invalid executable handling
  await test('1. Invalid executable returns commandNotFound=true and exitCode=127 without crashing', async () => {
    const ws = makeTempDir('laven-s5-1-');
    const res = await executeCommand('nonexistent_stage05_bin --version', { workspaceRoot: ws, approvalGranted: true });
    assert.strictEqual(res.commandNotFound, true);
    assert.strictEqual(res.exitCode, 127);
    fs.rmSync(ws, { recursive: true, force: true });
  });

  // 2. Windows terminal executable resolution & executable/args/stdout/stderr capture
  await test('2. Windows node and npm executables resolve and capture executable, args, exitCode, stdout, and stderr', async () => {
    const ws = makeTempDir('laven-s5-2-');
    const n = await executeCommand('node -e "console.log(\'STDOUT_OK\'); console.error(\'STDERR_OK\');"', { workspaceRoot: ws, approvalGranted: true });
    const npm = await executeCommand('npm --version', { workspaceRoot: ws, approvalGranted: true });
    assert.strictEqual(n.exitCode, 0);
    assert(n.executable && n.executable.toLowerCase().includes('node'));
    assert(Array.isArray(n.args) && n.args[0] === '-e');
    assert(n.stdout.includes('STDOUT_OK'));
    assert(n.stderr.includes('STDERR_OK'));
    assert.strictEqual(npm.exitCode, 0);
    assert(Array.isArray(npm.args) && npm.args[0] === '--version');
    fs.rmSync(ws, { recursive: true, force: true });
  });

  // 3. Natural-language and ambiguous instruction rejection (blocks spawn run ENOENT!)
  await test('3. Natural-language and ambiguous commands are rejected before spawn and replaced by valid test command', async () => {
    const ws = makeTempDir('laven-s5-3-');
    fs.writeFileSync(path.join(ws, 'package.json'), JSON.stringify({ name: 't', scripts: { test: 'node -v' } }), 'utf8');
    const ambiguousInputs = [
      'Run the updated test script to verify the failover behavior.',
      'Run failover test',
      'Verify the script',
      'node "unclosed.js'
    ];
    for (const bad of ambiguousInputs) {
      const policy = evaluateCommandPolicy(bad, { workspaceRoot: ws, permissionMode: 'full_access' });
      assert.strictEqual(policy.blocked, true, `Must block invalid/ambiguous command: ${bad}`);
      assert.strictEqual(policy.blockCode, 'INVALID_COMMAND_SYNTAX');
      await assert.rejects(
        () => executeCommand(bad, { workspaceRoot: ws, approvalGranted: true }),
        (err) => err.code === 'SECURITY_POLICY_BLOCKED' && err.blockCode === 'INVALID_COMMAND_SYNTAX'
      );
    }

    assert.strictEqual(isLikelyNaturalLanguageCommand(ambiguousInputs[0]), true);
    const cmds = planExecutionCommands('Run the tests cleanly', {}, ws, { suggestedCommand: ambiguousInputs[0] });
    assert(!cmds.includes(ambiguousInputs[0]), 'Natural-language suggestedCommand must never enter command queue');
    assert.strictEqual(cmds[0], 'npm test');
    fs.rmSync(ws, { recursive: true, force: true });
  });

  // 4. Correct controlled provider failover: A=INVALID_CREDENTIALS, B=MALFORMED_RESPONSE, C=SUCCESS
  await test('4. Controlled failover: Provider A (INVALID_CREDENTIALS) -> Provider B (MALFORMED_RESPONSE) -> Provider C (SUCCESS)', async () => {
    const ws = makeTempDir('laven-s5-4-');
    fs.writeFileSync(path.join(ws, 'providerCheck.js'), 'exports.status = "broken";\n', 'utf8');
    fs.writeFileSync(path.join(ws, 'providerCheck.test.js'), 'const assert = require("assert"); const { status } = require("./providerCheck"); assert.strictEqual(status, "ok"); console.log("FAILOVER_TEST_OK");\n', 'utf8');
    fs.writeFileSync(path.join(ws, 'package.json'), JSON.stringify({ name: 'fcheck', scripts: { test: 'node providerCheck.test.js' } }), 'utf8');

    const ctx = makeMemoryContext();
    const sm = new SecretManager(ctx);
    const ut = new UsageTracker(ctx);
    const pm = new ProviderManager(ctx, sm);
    await sm.storeApiKey('groq', 'gsk_invalid_123456');
    await sm.storeApiKey('freellmapi', 'fl_badjson_123456');
    await sm.storeApiKey('gemini', 'AIza_valid_1234567890');
    await pm.setProviderPriority('groq', 1);
    await pm.setProviderPriority('freellmapi', 2);
    await pm.setProviderPriority('gemini', 3);
    await pm.setActiveProvider('groq');

    let taskIdSeen = null;
    const providerTrace = [];
    const controller = new AgentController({
      providerManager: pm,
      secretManager: sm,
      usageTracker: ut,
      context: ctx,
      workspaceRoot: ws,
      stagePolicy: DEFAULT_STAGE_04_POLICY,
      providerFactory: {
        create(providerId, cfg) {
          return {
            providerId,
            model: cfg.model,
            async complete() {
              providerTrace.push(`${providerId}:${cfg.model}`);
              if (providerId === 'groq') {
                const e = new Error('Invalid API Key');
                e.status = 401;
                throw e;
              }
              if (providerId === 'freellmapi') {
                return { text: '{broken malformed json', usage: { totalTokens: 5 } };
              }
              return {
                text: JSON.stringify({
                  summary: 'Updated providerCheck.js status to ok.',
                  suggestedCommand: 'npm test',
                  changes: [{
                    filePath: 'providerCheck.js',
                    action: 'modify',
                    edits: [{ startLine: 1, endLine: 1, expectedText: 'exports.status = "broken";', replacementText: 'exports.status = "ok";' }]
                  }]
                }),
                usage: { totalTokens: 40 }
              };
            }
          };
        }
      }
    });
    await controller.setTerminalPermissionMode(TerminalPermissionMode.FULL_ACCESS);
    controller.onDidChange((evt) => {
      if (evt.task && !taskIdSeen) taskIdSeen = evt.task.id;
      if (evt.type === 'approvalRequired' && evt.approval && evt.approval.kind === 'file_edit') {
        setImmediate(() => controller.submitApprovalDecision(evt.approval.approvalId, 'approve'));
      }
    });

    const res = await controller.startTask('Fix providerCheck.js and run npm test', { runTestsAfterEdit: true });
    assert.strictEqual(res.id, taskIdSeen);
    assert.strictEqual(res.originalGoal, 'Fix providerCheck.js and run npm test');
    assert.strictEqual(res.status, AGENT_STATES.COMPLETED);
    assert.strictEqual(new Set(providerTrace).size, providerTrace.length, 'No duplicate provider:model candidate may execute');
    assert.strictEqual(providerTrace.filter(t => t.startsWith('groq:')).length, 1, 'INVALID_CREDENTIALS provider must not be retried');
    assert(providerTrace.some(t => t.startsWith('freellmapi:')));
    assert(providerTrace.some(t => t.startsWith('gemini:')));
    assert(res.checkpoint && Array.isArray(res.checkpoint.providerFailures));
    assert(res.checkpoint.providerFailures.some(f => f.providerId === 'groq' && f.category === 'AUTH_ERROR'), 'Checkpoint must record AUTH_ERROR for groq 401');
    assert(res.checkpoint.providerFailures.some(f => f.providerId === 'freellmapi'), 'Checkpoint must record freellmapi malformed failure');
    assert(res.executionSummary.testResult && res.executionSummary.testResult.output.includes('FAILOVER_TEST_OK'));
    assert(Array.isArray(res.executionSummary.providerFailovers) && res.executionSummary.providerFailovers.length >= 2);
    fs.rmSync(ws, { recursive: true, force: true });
  });

  // 5. Same-provider model exhaustion (bounded to maxSameProviderModels=2) & 6. Cross-provider fallback & 7. Duplicate candidate prevention
  await test('5, 6, 7. Bounded same-provider exhaustion (HTTP 400 decommissioned -> UNSUPPORTED_MODEL), cross-provider fallback, zero duplicate candidates', async () => {
    const tracker = new LimitTracker();
    const dep = tracker.classifyError(Object.assign(new Error('The model `mixtral-8x7b-32768` has been decommissioned'), { status: 400 }));
    assert.strictEqual(dep.category, ErrorCategory.UNSUPPORTED_MODEL);

    const ctx = makeMemoryContext();
    const sm = new SecretManager(ctx);
    const ut = new UsageTracker(ctx);
    const pm = new ProviderManager(ctx, sm);
    await sm.storeApiKey('gemini', 'AIza_1234567890');
    await sm.storeApiKey('groq', 'gsk_123456');
    await sm.storeApiKey('openrouter', 'sk-or-123456');
    await pm.setProviderPriority('gemini', 1);
    await pm.setProviderPriority('groq', 2);
    await pm.setProviderPriority('openrouter', 3);

    const tried = [];
    const svc = new UniversalFailoverService({
      providerManager: pm,
      secretManager: sm,
      usageTracker: ut,
      providerFactory: {
        create(providerId, cfg) {
          return {
            providerId,
            model: cfg.model,
            async complete() {
              tried.push(`${providerId}:${cfg.model}`);
              if (providerId === 'gemini') {
                const e = new Error('Model returned malformed JSON');
                e.code = 'MALFORMED_RESPONSE';
                throw e;
              }
              if (providerId === 'groq') {
                const e = new Error('Model decommissioned and no longer supported');
                e.status = 400;
                throw e;
              }
              return { text: 'OpenRouter final answer', usage: { totalTokens: 20 } };
            }
          };
        }
      }
    });

    const res = await svc.execute([{ role: 'user', content: 'Hi' }], {
      initialProvider: 'gemini',
      skipDiscovery: true,
      maxSameProviderModels: 2
    });
    assert.strictEqual(res.providerId, 'openrouter');
    assert.strictEqual(new Set(tried).size, tried.length, `Duplicate candidate attempted: ${tried.join(', ')}`);
    assert(tried.filter(x => x.startsWith('gemini:')).length <= 2, 'Gemini same-provider retries must be bounded to 2');
    assert(tried.filter(x => x.startsWith('groq:')).length <= 2, 'Groq same-provider retries must be bounded to 2');
  });

  // 8. Wrong-file patch rejection (frontend/src/hooks/useTheme.js blocked on provider failover task)
  await test('8. Rejects unrelated frontend/src/hooks/useTheme.js patch during provider failover task', async () => {
    const ws = makeTempDir('laven-s5-8-');
    fs.mkdirSync(path.join(ws, 'frontend', 'src', 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'frontend', 'src', 'hooks', 'useTheme.js'), 'export function useTheme() { return "light"; }\n', 'utf8');

    assert.throws(
      () => preparePatchSet([{
        filePath: 'frontend/src/hooks/useTheme.js',
        action: 'modify',
        edits: [{ startLine: 1, endLine: 1, expectedText: 'export function useTheme() { return "light"; }', replacementText: 'export function useTheme() { return "dark"; }' }]
      }], {
        workspaceRoot: ws,
        goal: 'Fix UniversalFailoverService provider failover bug and run tests'
      }),
      (err) => err.code === 'UNRELATED_FILE_TARGET'
    );
    assert(fs.readFileSync(path.join(ws, 'frontend', 'src', 'hooks', 'useTheme.js'), 'utf8').includes('"light"'));
    fs.rmSync(ws, { recursive: true, force: true });
  });

  // 9. Stage 03 approval preservation & 10. Terminal result preserved when post-command LLM fails -> failover
  await test('9, 10. Preserves Stage 03 approval under Full Access and does not repeat terminal command on later provider failure', async () => {
    const ws = makeTempDir('laven-s5-9-');
    fs.writeFileSync(path.join(ws, 'count.txt'), '0', 'utf8');
    fs.writeFileSync(path.join(ws, 'run_once.js'), 'const fs = require("fs"); const n = Number(fs.readFileSync("count.txt", "utf8")) + 1; fs.writeFileSync("count.txt", String(n)); console.log("COUNT=" + n);\n', 'utf8');

    const ctx = makeMemoryContext();
    const sm = new SecretManager(ctx);
    const ut = new UsageTracker(ctx);
    const pm = new ProviderManager(ctx, sm);
    await sm.storeApiKey('groq', 'gsk_123456');
    await sm.storeApiKey('gemini', 'AIza_1234567890');
    await pm.setProviderPriority('groq', 1);
    await pm.setProviderPriority('gemini', 2);

    let fileApprovalCount = 0;
    const controller = new AgentController({
      providerManager: pm,
      secretManager: sm,
      usageTracker: ut,
      context: ctx,
      workspaceRoot: ws,
      stagePolicy: DEFAULT_STAGE_04_POLICY,
      providerFactory: {
        create(providerId, cfg) {
          return {
            providerId,
            model: cfg.model,
            async complete() {
              if (providerId === 'groq') {
                const e = new Error('Server overloaded');
                e.status = 503;
                throw e;
              }
              return {
                text: JSON.stringify({
                  summary: 'Verified run_once.js execution cleanly.',
                  changes: [{
                    filePath: 'note.txt',
                    action: 'create',
                    newContent: 'verified\n'
                  }]
                }),
                usage: { totalTokens: 30 }
              };
            }
          };
        }
      }
    });
    await controller.setTerminalPermissionMode(TerminalPermissionMode.WORKSPACE_AUTO);
    controller.onDidChange((evt) => {
      if (evt.type === 'approvalRequired' && evt.approval && evt.approval.kind === 'file_edit') {
        fileApprovalCount++;
        setImmediate(() => controller.submitApprovalDecision(evt.approval.approvalId, 'approve'));
      }
    });

    const res = await controller.startTask('Run node run_once.js and fix missing note.txt', {
      explicitCommand: 'node run_once.js'
    });
    assert.strictEqual(res.status, AGENT_STATES.COMPLETED);
    assert.strictEqual(fileApprovalCount, 1, 'Workspace Auto must preserve Stage 03 approval');
    assert.strictEqual(fs.readFileSync(path.join(ws, 'count.txt'), 'utf8').trim(), '1', 'run_once.js must run exactly once even when Groq fails post-command');
    fs.rmSync(ws, { recursive: true, force: true });
  });

  // 11. All-provider failure preserves recoverable checkpoint & 12. Cancellation stops retries immediately
  await test('11, 12. All-provider failure preserves checkpoint and AbortController cancellation stops retries', async () => {
    const ws11 = makeTempDir('laven-s5-11-');
    const ctx11 = makeMemoryContext();
    const sm11 = new SecretManager(ctx11);
    const ut11 = new UsageTracker(ctx11);
    const pm11 = new ProviderManager(ctx11, sm11);
    await sm11.storeApiKey('groq', 'gsk_123456');
    await sm11.storeApiKey('gemini', 'AIza_1234567890');
    await pm11.setProviderPriority('groq', 1);
    await pm11.setProviderPriority('gemini', 2);

    const failController = new AgentController({
      providerManager: pm11,
      secretManager: sm11,
      usageTracker: ut11,
      context: ctx11,
      workspaceRoot: ws11,
      providerFactory: {
        create(providerId, cfg) {
          return {
            providerId,
            model: cfg.model,
            async complete() {
              const e = new Error(`${providerId} service down`);
              e.status = 503;
              throw e;
            }
          };
        }
      }
    });
    const failedRes = await failController.startTask('Implement provider health check');
    assert.strictEqual(failedRes.status, AGENT_STATES.FAILED);
    assert(failedRes.checkpoint && failedRes.checkpoint.goal === 'Implement provider health check', 'All-provider failure must preserve checkpoint goal');
    assert(failedRes.checkpoint.taskId === failedRes.id, 'Checkpoint must preserve taskId');
    assert(Array.isArray(failedRes.checkpoint.providerFailures) && failedRes.checkpoint.providerFailures.length >= 2, 'Checkpoint must record provider failure history');
    fs.rmSync(ws11, { recursive: true, force: true });

    const ctx = makeMemoryContext();
    const sm = new SecretManager(ctx);
    const ut = new UsageTracker(ctx);
    const pm = new ProviderManager(ctx, sm);
    await sm.storeApiKey('groq', 'gsk_123456');
    await sm.storeApiKey('gemini', 'AIza_1234567890');
    await pm.setProviderPriority('groq', 1);
    await pm.setProviderPriority('gemini', 2);

    const abortController = new AbortController();
    let calls = 0;
    const svc = new UniversalFailoverService({
      providerManager: pm,
      secretManager: sm,
      usageTracker: ut,
      providerFactory: {
        create(providerId, cfg) {
          return {
            providerId,
            model: cfg.model,
            async complete() {
              calls++;
              abortController.abort();
              const e = new Error('Cancelled mid-request');
              e.status = 499;
              throw e;
            }
          };
        }
      }
    });

    await assert.rejects(
      () => svc.execute([{ role: 'user', content: 'Cancel test' }], {
        initialProvider: 'groq',
        signal: abortController.signal,
        skipDiscovery: true
      }),
      (err) => err.code === 'CANCELLED'
    );
    assert.strictEqual(calls, 1, 'Cancellation must abort immediately without retrying fallback providers');
  });

  // 13. Partial streaming responses are not duplicated or mixed across provider failover
  await test('13. Partial streaming response resets cleanly and never mixes with fallback provider output', async () => {
    const ctx = makeMemoryContext();
    const sm = new SecretManager(ctx);
    const ut = new UsageTracker(ctx);
    const pm = new ProviderManager(ctx, sm);
    await sm.storeApiKey('groq', 'gsk_stream_fail');
    await sm.storeApiKey('gemini', 'AIza_stream_ok_123456');
    await pm.setProviderPriority('groq', 1);
    await pm.setProviderPriority('gemini', 2);

    let buffer = '';
    let resetCount = 0;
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
                onChunk('PARTIAL_A_', 'PARTIAL_A_');
                const err = new Error('Mid-stream disconnect');
                err.code = 'STREAM_INTERRUPTED';
                throw err;
              }
              onChunk('CLEAN_B_', 'CLEAN_B_');
              onChunk('FINAL', 'CLEAN_B_FINAL');
              return { text: 'CLEAN_B_FINAL', usage: { totalTokens: 12 } };
            }
          };
        }
      }
    });

    const res = await svc.executeStream([{ role: 'user', content: 'stream failover' }], {
      initialProvider: 'groq',
      skipDiscovery: true,
      onStreamReset: () => {
        resetCount++;
        buffer = '';
      }
    }, (_chunk, accumulated) => {
      buffer = accumulated;
    });

    assert.strictEqual(resetCount, 1);
    assert.strictEqual(res.providerId, 'gemini');
    assert.strictEqual(res.response.text, 'CLEAN_B_FINAL');
    assert.strictEqual(buffer, 'CLEAN_B_FINAL');
    assert(!buffer.includes('PARTIAL_A_'), 'Partial output from failed provider must never mix into fallback stream');
  });

  console.log('\n================================================================');
  console.log(`TOTAL STAGE 05 FAILOVER & GUARD TESTS: ${passed + failed}`);
  console.log(`PASSED: ${passed}`);
  console.log(`FAILED: ${failed}`);
  console.log('================================================================');
  if (failed > 0) process.exitCode = 1;
})();
