'use strict';

/**
 * Laven Stage 08 — Deep Bug Investigation & Root Cause Analysis Test Suite.
 * Covers all 15 testing requirements from Stage 08 specification:
 *  1. Bug description parsing (expected/actual, stack traces, conditions, clarification)
 *  2. Cross-file execution path tracing (forward + backward)
 *  3. Cross-file API/component/service relationship discovery
 *  4. Root cause classification levels (confirmed, hypothesis, contributing, unverified, insufficient)
 *  5. Grounded source-code evidence collection (file, symbol, line range, excerpt)
 *  6. Impact analysis (direct, indirect, tests, missing test coverage)
 *  7. Confidence & honest uncertainty reporting + secret non-disclosure
 *  8. Strict read-only enforcement (zero disk writes or terminal runs)
 *  9. Missing-file handling
 * 10. Circular dependency handling
 * 11. Large-project bounded investigation limits
 * 12. Provider failover during Stage 08 investigation
 * 13. Interrupted / all-provider-failed investigation evidence preservation
 * 14. Existing Stage 03 approval workflow handoff (reject = unchanged, approve = fixed)
 * 15. Stage 01-07 intent routing & ProjectUnderstandingEngine reuse
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

console.log('================================================================');
console.log('   RUNNING LAVEN STAGE 08: DEEP BUG INVESTIGATION TEST SUITE    ');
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

const { parseBugReport } = require('../src/agent/investigation/bugParser');
const { traceBugExecutionPath } = require('../src/agent/investigation/executionTracer');
const { analyzeRootCause, ConfidenceLevel } = require('../src/agent/investigation/rootCauseAnalyzer');
const { BugInvestigationEngine } = require('../src/agent/investigation/bugInvestigationEngine');
const { ProjectUnderstandingEngine } = require('../src/agent/understanding/projectUnderstandingEngine');
const { classifyIntent, IntentRoute } = require('../src/agent/intentRouter');
const { AgentController } = require('../src/agent/agentController');
const { ChatController } = require('../src/chat/chatController');
const { ChatProvider } = require('../src/ui/chatProvider');
const { AGENT_STATES } = require('../src/agent/agentStates');
const { SecretManager } = require('../src/security/secretManager');
const { UsageTracker } = require('../src/usage/usageTracker');
const { ProviderManager } = require('../src/providers/providerManager');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFiles(root, map) {
  for (const [rel, content] of Object.entries(map)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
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
  // 1. Bug description parsing
  await test('1. Bug description parser extracts expected/actual behavior, stack frames, conditions, and missing-context flag', async () => {
    const parsed = parseBugReport(
      'Investigate login failure when user submits empty email.\nExpected: returns 400 validation error.\nActual: throws TypeError: Cannot read properties of undefined\n    at authenticate (backend/services/authService.js:12:18)'
    );
    assert(parsed.expectedBehavior && parsed.expectedBehavior.includes('400'));
    assert(parsed.actualBehavior && parsed.actualBehavior.includes('TypeError'));
    assert.strictEqual(parsed.errorMessages[0].type, 'TypeError');
    assert.strictEqual(parsed.stackFrames[0].file, 'backend/services/authService.js');
    assert.strictEqual(parsed.stackFrames[0].line, 12);
    assert(parsed.conditions.some(c => c.includes('empty email')));
    assert.strictEqual(parsed.missingEssentialInfo, false);

    const generic = parseBugReport('investigate bug', { requireContextOnGeneric: true });
    assert.strictEqual(generic.missingEssentialInfo, true);
    assert(generic.clarificationQuestion);
  });

  // 2, 3, 4, 5, 6, 7. Cross-file execution tracing, API chain discovery, RCA classification, evidence, impact & confidence
  await test('2, 3, 4, 5, 6, 7. Cross-file RCA traces frontend -> route -> controller -> service -> db, classifies root cause, collects line evidence, and maps impact', async () => {
    const ws = makeTempDir('laven-s8-trace-');
    try {
      writeFiles(ws, {
        '.env': 'JWT_SECRET=top_secret_value_never_reveal\n',
        'frontend/authClient.js': 'export function sendLogin(email) { return fetch("/api/auth/login"); }\n',
        'backend/repo/userRepo.js': 'exports.findUser = (email) => (email ? { id: 1, role: "user" } : null);\n',
        'backend/services/authService.js': [
          'const { findUser } = require("../repo/userRepo");',
          'exports.authenticate = function authenticate(email) {',
          '  const user = findUser(email);',
          '  return user.role;',
          '};'
        ].join('\n') + '\n',
        'backend/controllers/authController.js': 'const { authenticate } = require("../services/authService");\nexports.login = (req, res) => res.json({ role: authenticate(req.body.email) });\n',
        'backend/routes/authRoutes.js': 'const express = require("express");\nconst { login } = require("../controllers/authController");\nconst router = express.Router();\nrouter.post("/api/auth/login", login);\nmodule.exports = router;\n',
        'tests/authController.test.js': 'const { login } = require("../backend/controllers/authController");\nlogin({ body: {} }, { json: () => {} });\n'
      });

      const engine = new BugInvestigationEngine();
      const rca = await engine.investigate(
        'Find and investigate the root cause of TypeError: Cannot read properties of null when calling /api/auth/login at authenticate (backend/services/authService.js:4:15)',
        { workspaceRoot: ws, skipLlm: true }
      );

      assert.strictEqual(rca.confidenceLevel, ConfidenceLevel.CONFIRMED_ROOT_CAUSE);
      assert(rca.executionPath.some(s => s.filePath === 'backend/services/authService.js'));
      assert(rca.executionPath.some(s => s.filePath === 'backend/repo/userRepo.js' && s.direction === 'forward'));
      assert(rca.executionPath.some(s => s.filePath === 'backend/controllers/authController.js' && s.direction === 'backward'));
      assert(rca.evidenceItems.some(e => e.filePath === 'backend/services/authService.js' && e.startLine <= 4 && e.endLine >= 4));
      assert(rca.impact.directlyAffectedFiles.includes('backend/services/authService.js'));
      assert(rca.impact.indirectlyAffectedModules.includes('backend/controllers/authController.js'));
      assert(rca.impact.existingTests.some(t => t.filePath === 'tests/authController.test.js'));
      assert(rca.reportMarkdown.includes('### 6. Root Cause'));
      assert(rca.reportMarkdown.includes('### 11. Regression Test Plan'));
      assert(!rca.reportMarkdown.includes('top_secret_value_never_reveal'), 'Must never expose .env values');
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  // 8. Strict read-only enforcement (zero disk writes/modifications)
  await test('8. Stage 08 investigation is strictly read-only and leaves all files & timestamps unchanged', async () => {
    const ws = makeTempDir('laven-s8-ro-');
    try {
      writeFiles(ws, {
        'math.py': 'def add(a, b):\n    return a - b\nprint(add(2, 3))\n'
      });
      const before = fs.statSync(path.join(ws, 'math.py')).mtimeMs;
      const engine = new BugInvestigationEngine();
      const rca = await engine.investigate('Investigate wrong output bug in math.py add()', {
        workspaceRoot: ws,
        skipLlm: true
      });
      assert.strictEqual(rca.readOnly, true);
      assert(rca.evidenceItems.some(e => e.evidenceType === 'inverted_operator'));
      const after = fs.statSync(path.join(ws, 'math.py')).mtimeMs;
      assert.strictEqual(after, before);
      assert.strictEqual(fs.readdirSync(ws).length, 1, 'No extra files or .laven directories may be written during investigation');
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  // 9 & 10. Missing files + Circular dependency handling
  await test('9, 10. Handles missing files and circular dependencies cleanly without crashing or looping', async () => {
    const ws = makeTempDir('laven-s8-circ-');
    try {
      writeFiles(ws, {
        'a.js': 'const b = require("./b");\nexports.runA = () => b.runB();\n',
        'b.js': 'const a = require("./a");\nexports.runB = () => 1;\n'
      });
      const parsedBug = parseBugReport('Investigate failure in a.js and missing ghostFile.js');
      const trace = traceBugExecutionPath({ workspaceRoot: ws, parsedBug });
      assert(trace.missingFiles.includes('ghostFile.js'));
      assert(trace.circularDependencies.length >= 1);
      const rca = analyzeRootCause({ parsedBug, traceResult: trace });
      assert(rca.uncertainties.some(u => u.includes('ghostFile.js')));
      assert(rca.uncertainties.some(u => u.includes('Circular dependencies')));
      assert.strictEqual(rca.confidenceLevel, ConfidenceLevel.INSUFFICIENT_EVIDENCE);
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  // 11. Large project bounded investigation limits
  await test('11. Large project enforces bounded maxFiles & reports honest limitation when limit reached', async () => {
    const ws = makeTempDir('laven-s8-large-');
    try {
      const batch = {};
      for (let i = 0; i < 40; i++) {
        batch[`mod_${i}.js`] = i < 39
          ? `const next = require("./mod_${i + 1}");\nexports.step = () => next.step();\n`
          : 'exports.step = () => { throw new Error("boom"); };\n';
      }
      writeFiles(ws, batch);
      const trace = traceBugExecutionPath({
        workspaceRoot: ws,
        parsedBug: parseBugReport('Investigate boom error in mod_0.js'),
        maxFiles: 5,
        maxHops: 10
      });
      assert.strictEqual(trace.executionPath.length, 5);
      assert.strictEqual(trace.limitReached, true);
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  // 12. Provider failover during Stage 08 investigation
  await test('12. Stage 08 uses UniversalFailoverService when primary provider fails or returns malformed JSON', async () => {
    const ws = makeTempDir('laven-s8-fo-');
    try {
      writeFiles(ws, {
        'broken.py': 'def divide(a, b):\n    return a / b\nprint(divide(10, 0))\n'
      });
      const ctx = makeMemoryContext();
      const sm = new SecretManager(ctx);
      const ut = new UsageTracker(ctx);
      const pm = new ProviderManager(ctx, sm);
      await sm.storeApiKey('groq', 'gsk_invalid_test_123');
      await sm.storeApiKey('freellmapi', 'fl_bad_test_123');
      await sm.storeApiKey('gemini', 'AIza_valid_test_123456');
      await pm.setProviderPriority('groq', 1);
      await pm.setProviderPriority('freellmapi', 2);
      await pm.setProviderPriority('gemini', 3);

      const engine = new BugInvestigationEngine({
        providerManager: pm,
        secretManager: sm,
        usageTracker: ut,
        providerFactory: {
          create(pid, cfg) {
            return {
              providerId: pid,
              model: cfg.model,
              async complete() {
                if (pid === 'groq') {
                  const err = new Error('Invalid API Key');
                  err.status = 401;
                  throw err;
                }
                if (pid === 'freellmapi') {
                  return { text: '{broken non-json', usage: { totalTokens: 5 } };
                }
                return {
                  text: JSON.stringify({
                    rootCause: 'divide(10, 0) divides by b without checking b == 0 in broken.py line 2.',
                    why: 'Zero denominator raises ZeroDivisionError.',
                    confidence: ConfidenceLevel.CONFIRMED_ROOT_CAUSE,
                    affectedFiles: ['broken.py'],
                    proposedFix: 'Guard against b == 0 in divide() after confirming intended error behavior.',
                    regressionTestPlan: ['Run python broken.py with 0 divisor assertion'],
                    summary: 'ZeroDivisionError at broken.py:2 due to missing zero-divisor check.'
                  }),
                  usage: { totalTokens: 45 }
                };
              }
            };
          }
        }
      });

      const rca = await engine.investigate('Investigate ZeroDivisionError in broken.py', {
        workspaceRoot: ws,
        providerId: 'groq',
        skipDiscovery: true
      });
      assert.strictEqual(rca.confidenceLevel, ConfidenceLevel.CONFIRMED_ROOT_CAUSE);
      assert.strictEqual(rca.providerDiagnostics.selectedProvider, 'gemini');
      assert(rca.providerDiagnostics.failoverHistory.some(f => f.providerId === 'groq'));
      assert(rca.evidenceItems.some(e => e.filePath === 'broken.py'));
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  // 13. Interrupted / all-provider-failed investigation recovery
  await test('13. Interrupted or all-provider-failed investigation preserves static evidence and marks uncertainty honestly', async () => {
    const ws = makeTempDir('laven-s8-int-');
    try {
      writeFiles(ws, {
        'broken.py': 'def divide(a, b):\n    return a / b\nprint(divide(10, 0))\n'
      });
      const ctx = makeMemoryContext();
      const sm = new SecretManager(ctx);
      const ut = new UsageTracker(ctx);
      const pm = new ProviderManager(ctx, sm);
      await sm.storeApiKey('groq', 'gsk_fail_1');
      await pm.setProviderPriority('groq', 1);

      const abort = new AbortController();
      const engine = new BugInvestigationEngine({
        providerManager: pm,
        secretManager: sm,
        usageTracker: ut,
        providerFactory: {
          create(pid, cfg) {
            return {
              providerId: pid,
              model: cfg.model,
              async complete() {
                abort.abort();
                const err = new Error('Cancelled mid-investigation');
                err.code = 'CANCELLED';
                throw err;
              }
            };
          }
        }
      });

      const rca = await engine.investigate('Investigate ZeroDivisionError in broken.py', {
        workspaceRoot: ws,
        providerId: 'groq',
        signal: abort.signal,
        skipDiscovery: true
      });
      assert.strictEqual(rca.interrupted, true);
      assert.strictEqual(rca.partial, true);
      assert(rca.inspectedFiles.includes('broken.py'), 'Collected files must not be discarded on interruption');
      assert(rca.uncertainties.some(u => u.includes('interrupted')));
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  // 14 & 15. Approval workflow integration + Stage 01-07 router & ProjectUnderstandingEngine reuse
  await test('14, 15. Integrates Stage 08 investigation -> user approval -> Stage 03 fix without breaking Chat or Stage 07', async () => {
    // 15: IntentRouter checks
    assert.strictEqual(classifyIntent('What is recursion?').route, IntentRoute.CHAT);
    assert.strictEqual(classifyIntent('Find and investigate the root cause of this bug.').route, IntentRoute.INVESTIGATE);
    assert.strictEqual(classifyIntent('there is a bug').route, IntentRoute.CLARIFY);

    const ws = makeTempDir('laven-s8-e2e-');
    try {
      writeFiles(ws, {
        'calc.js': 'function add(a, b) {\n  return a - b;\n}\nmodule.exports = { add };\n'
      });

      const ctx = makeMemoryContext();
      const sm = new SecretManager(ctx);
      const ut = new UsageTracker(ctx);
      const pm = new ProviderManager(ctx, sm);
      await sm.storeApiKey('gemini', 'AIza_test_key_123456');
      await pm.setActiveProvider('gemini');

      const mockFactory = {
        create(pid, cfg) {
          return {
            providerId: pid,
            model: cfg.model,
            async complete(msgs, callOpts = {}) {
              const sys = String(callOpts.systemPrompt || '');
              if (sys.includes('Developer role')) {
                return {
                  text: JSON.stringify({
                    summary: 'Fix add() subtraction operator to addition in calc.js.',
                    changes: [{
                      filePath: 'calc.js',
                      action: 'modify',
                      edits: [{ startLine: 2, endLine: 2, expectedText: '  return a - b;', replacementText: '  return a + b;' }]
                    }]
                  }),
                  usage: { totalTokens: 35 }
                };
              }
              if (sys.includes('Workspace Investigator')) {
                const promptText = msgs[msgs.length - 1].content;
                assert(promptText.includes('Stage 08 Bug Investigation Evidence:'));
                return {
                  text: 'Found root cause in `calc.js:2` (`add` subtracts instead of adding). Propose changing `-` to `+` pending approval.',
                  usage: { totalTokens: 25 }
                };
              }
              return {
                text: JSON.stringify({
                  title: 'Investigate add bug in calc.js',
                  summary: 'Inspect calc.js',
                  shouldModify: false,
                  targetFiles: ['calc.js'],
                  steps: [{ id: 's1', stepNumber: 1, title: 'Inspect calc.js', role: 'Investigator', description: 'Inspect add()' }]
                }),
                usage: { totalTokens: 15 }
              };
            }
          };
        }
      };

      const agentController = new AgentController({
        providerManager: pm,
        secretManager: sm,
        usageTracker: ut,
        context: ctx,
        workspaceRoot: ws,
        providerFactory: mockFactory
      });
      const chatController = new ChatController({
        secretManager: sm,
        usageTracker: ut,
        providerManager: pm,
        initialProvider: 'gemini',
        context: ctx
      });
      const chatProvider = new ChatProvider({
        extensionUri: { fsPath: path.resolve(__dirname, '..') },
        chatController,
        agentController,
        secretManager: sm,
        usageTracker: ut,
        providerManager: pm
      });
      chatProvider._getWorkspaceRoot = () => ws;

      const approvals = [];
      let autoDecision = 'reject';
      agentController.onDidChange((evt) => {
        if (evt.type === 'approvalRequired' && evt.approval) {
          approvals.push(evt.approval);
          setImmediate(() => agentController.submitApprovalDecision(evt.approval.approvalId, autoDecision));
        }
      });

      // Phase 1: User asks to investigate -> STRICTLY READ-ONLY, no approval needed, returns Stage 08 RCA
      await chatProvider.handleMessage({ command: 'sendMessage', text: 'Find and investigate the root cause of this bug in calc.js' });
      const invTask = agentController.getActiveTask();
      assert.strictEqual(invTask.status, AGENT_STATES.INVESTIGATION_COMPLETED);
      assert(invTask.executionSummary.bugInvestigation, 'Stage 08 RCA must be attached to task executionSummary');
      assert(invTask.executionSummary.bugInvestigation.evidenceItems.some(e => e.evidenceType === 'inverted_operator'));
      assert(fs.readFileSync(path.join(ws, 'calc.js'), 'utf8').includes('return a - b;'), 'Investigation must leave calc.js unchanged');

      // Stage 07 index reuse check
      const pue = new ProjectUnderstandingEngine(ws);
      pue.analyze();
      assert.strictEqual(pue.analyze().indexStats.reparsedCount, 0);

      // Phase 2a: User requests fix -> rejects Stage 03 approval -> file stays unchanged
      autoDecision = 'reject';
      await chatProvider.handleMessage({ command: 'sendMessage', text: 'Apply the fix' });
      assert(approvals.length === 1 && approvals[0].kind === 'file_edit');
      assert(fs.readFileSync(path.join(ws, 'calc.js'), 'utf8').includes('return a - b;'), 'Rejection must keep calc.js unchanged');

      // Phase 2b: User approves fix -> Stage 03 applies patch cleanly
      autoDecision = 'approve';
      await chatProvider.handleMessage({ command: 'sendMessage', text: 'Please apply the fix now' });
      assert.strictEqual(agentController.getActiveTask().status, AGENT_STATES.COMPLETED);
      assert(fs.readFileSync(path.join(ws, 'calc.js'), 'utf8').includes('return a + b;'), 'Approved patch must fix calc.js');
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  // 16. Direct file development, typoed "pply this in app.py", and Chat-context code handoff for "can creat the test.py and in that wite the code"
  await test('16. Routes "Develop ... in app.py", "oky pply this in app.py", and "can creat the test.py and in that wite the code" to Stage 03 with Chat context', async () => {
    assert.strictEqual(classifyIntent('Develop a simple bank management system in this workspace in app.py', { hasWorkspace: true }).route, IntentRoute.IMPLEMENT);
    assert.strictEqual(classifyIntent('oky pply this in app.py', { hasWorkspace: true, hasRecentChatCode: true }).route, IntentRoute.IMPLEMENT);
    assert.strictEqual(classifyIntent('can creat the test.py and in that wite the code', { hasWorkspace: true }).route, IntentRoute.IMPLEMENT);

    const ws = makeTempDir('laven-s8-apply-');
    try {
      const ctx = makeMemoryContext();
      const sm = new SecretManager(ctx);
      const ut = new UsageTracker(ctx);
      const pm = new ProviderManager(ctx, sm);
      await sm.storeApiKey('gemini', 'AIza_test_apply_123456');
      await pm.setActiveProvider('gemini');

      const seenPrompts = [];
      const bankCode = 'class Account:\n    pass\n\nclass Bank:\n    pass\n';
      const mockFactory = {
        create() {
          return {
            providerId: 'gemini',
            model: 'gemini-3-flash-preview',
            async complete(msgs) {
              const prompt = msgs.map(m => m.content).join('\n');
              seenPrompts.push(prompt);
              if (prompt.includes('test.py')) {
                return {
                  text: JSON.stringify({
                    summary: 'Created test.py with the Bank Management System code from chat.',
                    changes: [{ filePath: 'test.py', action: 'create', reason: 'Write Bank Management System in test.py', newContent: bankCode }]
                  }),
                  usage: { totalTokens: 60 }
                };
              }
              return {
                text: JSON.stringify({
                  summary: 'Created app.py with Bank Management System.',
                  changes: [{ filePath: 'app.py', action: 'create', reason: 'Implement Bank Management System', newContent: bankCode }]
                }),
                usage: { totalTokens: 60 }
              };
            }
          };
        }
      };

      const agentController = new AgentController({
        providerManager: pm,
        secretManager: sm,
        usageTracker: ut,
        context: ctx,
        workspaceRoot: ws,
        providerFactory: mockFactory
      });
      const chatController = new ChatController({
        secretManager: sm,
        usageTracker: ut,
        providerManager: pm,
        initialProvider: 'gemini',
        context: ctx
      });
      const chatProvider = new ChatProvider({
        extensionUri: { fsPath: path.resolve(__dirname, '..') },
        chatController,
        agentController,
        secretManager: sm,
        usageTracker: ut,
        providerManager: pm
      });
      chatProvider._getWorkspaceRoot = () => ws;

      // Seed Chat history as if user previously saw Bank Management code in Chat
      await chatController.recordConversationMessage({ role: 'user', content: 'Develop a simple bank management system' });
      await chatController.recordConversationMessage({ role: 'assistant', content: `\`\`\`python\n${bankCode}\`\`\`` });

      agentController.onDidChange((evt) => {
        if (evt.type === 'approvalRequired' && evt.approval) {
          setImmediate(() => agentController.submitApprovalDecision(evt.approval.approvalId, 'approve'));
        }
      });

      // Case A: Typoed apply follow-up receives Chat code context & writes app.py
      await chatProvider.handleMessage({ command: 'sendMessage', text: 'oky pply this in app.py' });
      assert.strictEqual(agentController.getActiveTask().status, AGENT_STATES.COMPLETED);
      assert.strictEqual(fs.readFileSync(path.join(ws, 'app.py'), 'utf8'), bankCode);
      assert(seenPrompts.some(p => p.includes('Recent Chat conversation') && p.includes('class Bank')), 'Developer must receive prior Chat code context');

      // Case B: Creating test.py with typos passes Chat context and does NOT prematurely treat filename test.py as a test-run command
      await chatProvider.handleMessage({ command: 'sendMessage', text: 'can creat the test.py and in that wite the code' });
      const testPyTask = agentController.getActiveTask();
      assert.strictEqual(testPyTask.status, AGENT_STATES.COMPLETED);
      assert.strictEqual(fs.readFileSync(path.join(ws, 'test.py'), 'utf8'), bankCode);
      assert.strictEqual(testPyTask.executionSummary.commandsExecuted.length, 0, 'Creating test.py without "run" must not trigger test execution');
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  console.log('\n================================================================');
  console.log(`TOTAL STAGE 08 BUG INVESTIGATION TESTS: ${passed + failed}`);
  console.log(`PASSED: ${passed}`);
  console.log(`FAILED: ${failed}`);
  console.log('================================================================');
  if (failed > 0) process.exitCode = 1;
})();
