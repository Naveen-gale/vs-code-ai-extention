'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

let activeWorkspaceFolders = [];
const mockVscode = {
  workspace: {
    get workspaceFolders() { return activeWorkspaceFolders; },
    textDocuments: [],
    getWorkspaceFolder: () => null,
    getConfiguration: () => ({ get: (_key, fallback) => fallback })
  },
  Uri: { file: (fsPath) => ({ fsPath, scheme: 'file' }) },
  window: {
    showInformationMessage: async () => {},
    showWarningMessage: async () => {},
    showErrorMessage: async () => {}
  }
};

const originalRequire = Module.prototype.require;
Module.prototype.require = function (id) {
  if (id === 'vscode') return mockVscode;
  return originalRequire.apply(this, arguments);
};

const { scanWorkspace, readWorkspaceFile, invalidateWorkspaceCache } = require('../src/agent/tools/fileTools');
const { searchTools } = require('../src/agent/tools/searchTools');
const { AgentController } = require('../src/agent/agentController');
const { AGENT_STATES } = require('../src/agent/agentStates');
const { AgentToolRegistry, DEFAULT_STAGE_02_POLICY } = require('../src/agent/toolRegistry');
const { ChatProvider } = require('../src/ui/chatProvider');
const { PROVIDERS } = require('../src/config/providers');

const passed = [];
const failed = [];

async function test(name, fn) {
  try {
    await fn();
    passed.push(name);
    console.log(`[PASS] ${name}`);
  } catch (err) {
    failed.push({ name, error: err });
    console.error(`[FAIL] ${name}\n       ${err.stack || err.message}`);
  }
}

function makeTempWorkspace() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'laven-investigator-'));
}

function writeFile(root, relativePath, content) {
  const filePath = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
  return filePath;
}

function cleanup(root) {
  if (root && fs.existsSync(root)) fs.rmSync(root, { recursive: true, force: true });
}

function expectCode(fn, code) {
  assert.throws(fn, (err) => err && err.code === code);
}

class MockMemento {
  constructor() { this.values = new Map(); }
  get(key, fallback) { return this.values.has(key) ? this.values.get(key) : fallback; }
  async update(key, value) {
    if (value === undefined) this.values.delete(key);
    else this.values.set(key, value);
  }
}

(async () => {
  await test('workspace listing includes nested source and skips generated, ignored, and secret paths', () => {
    const root = makeTempWorkspace();
    try {
    writeFile(root, 'src/auth/login.js', 'function login() {}');
    writeFile(root, 'tests/login.test.js', 'test("login", () => {});');
    writeFile(root, 'node_modules/lib/index.js', 'not included');
    writeFile(root, 'dist/app.js', 'not included');
    writeFile(root, 'secrets.json', '{"token":"secret"}');
    writeFile(root, '.env.local', 'API_KEY=private');
    writeFile(root, '.git/config', '[core]');
    writeFile(root, '.gitignore', 'private/\n*.log\n');
    writeFile(root, 'private/hidden.py', 'hidden');
    writeFile(root, 'debug.log', 'hidden');

    const result = scanWorkspace(root, { maxEntries: 100 });
    assert.ok(result.files.includes('src/auth/login.js'));
    assert.ok(result.files.includes('tests/login.test.js'));
    assert.ok(result.directories.includes('src/auth'));
    assert.ok(!result.files.some((file) => /node_modules|(?:^|\/)dist\/|(?:^|\/)\.git\/|secrets|\.env|private|\.log/.test(file)));
    } finally {
      cleanup(root);
    }
  });

  await test('supported source and configuration files are readable with byte-based truncation', () => {
    const root = makeTempWorkspace();
    try {
      const supported = {
        'sample.js': 'const ready = true;',
        'sample.ts': 'export const answer: number = 42;',
        'sample.py': 'def ready():\n    return True',
        'sample.java': 'class Ready {}',
        'sample.html': '<main>Ready</main>',
        'sample.css': 'main { display: block; }',
        'sample.json': '{"ready":true}',
        'README.md': '# Ready',
        'settings.toml': 'enabled = true'
      };
      for (const [file, contents] of Object.entries(supported)) {
        writeFile(root, file, contents);
        assert.ok(readWorkspaceFile(root, file).content.includes(contents.split('\n')[0]));
      }

      writeFile(root, 'large.js', 'a'.repeat(5000));
      const limited = readWorkspaceFile(root, 'large.js', { maxBytes: 128 });
      assert.strictEqual(Buffer.byteLength(limited.content.split('\n... [truncated]')[0], 'utf8'), 128);
      assert.strictEqual(limited.truncated, true);
    } finally {
      cleanup(root);
    }
  });

  await test('binary, missing, sensitive, and outside-workspace reads are blocked', () => {
    const root = makeTempWorkspace();
    const outside = makeTempWorkspace();
    try {
      writeFile(root, 'image.png', Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      writeFile(root, 'opaque.bin', Buffer.from([0x00, 0x01, 0x02]));
      writeFile(root, '.env.production', 'TOKEN=private');
      writeFile(root, 'credentials.json', '{"password":"private"}');
      writeFile(root, 'api_key.txt', 'private-key-value');
      writeFile(root, 'service-account.json', '{"private_key":"private"}');
      writeFile(outside, 'outside.js', 'private');
      expectCode(() => readWorkspaceFile(root, 'image.png'), 'BINARY_FILE_BLOCKED');
      expectCode(() => readWorkspaceFile(root, 'opaque.bin'), 'BINARY_FILE_BLOCKED');
      expectCode(() => readWorkspaceFile(root, 'missing.js'), 'FILE_NOT_FOUND');
      expectCode(() => readWorkspaceFile(root, '.env.production'), 'SENSITIVE_FILE_BLOCKED');
      expectCode(() => readWorkspaceFile(root, 'credentials.json'), 'SENSITIVE_FILE_BLOCKED');
      expectCode(() => readWorkspaceFile(root, 'api_key.txt'), 'SENSITIVE_FILE_BLOCKED');
      expectCode(() => readWorkspaceFile(root, 'service-account.json'), 'SENSITIVE_FILE_BLOCKED');
      expectCode(() => readWorkspaceFile(root, path.join('..', path.basename(outside), 'outside.js')), 'PATH_OUTSIDE_WORKSPACE');
    } finally {
      cleanup(root);
      cleanup(outside);
    }
  });

  await test('private keys and inline credentials are redacted before workspace content is returned', () => {
    const root = makeTempWorkspace();
    try {
      const contents = [
        'const apiKey = "sk-abcdefghijklmnopqrstuvwxyz123456";',
        'password: "do-not-share-this"',
        'SECRET_KEY=hidden-env-value',
        'database_url="postgres://user:db-password@localhost/app"',
        '-----BEGIN PRIVATE KEY-----',
        'private-key-material',
        '-----END PRIVATE KEY-----'
      ].join('\n');
      writeFile(root, 'settings.js', contents);
      const redacted = readWorkspaceFile(root, 'settings.js').content;
      assert.ok(!redacted.includes('sk-abcdefghijklmnopqrstuvwxyz123456'));
      assert.ok(!redacted.includes('do-not-share-this'));
      assert.ok(!redacted.includes('hidden-env-value'));
      assert.ok(!redacted.includes('db-password'));
      assert.ok(!redacted.includes('private-key-material'));
      assert.ok(redacted.includes('[REDACTED PRIVATE KEY]'));
    } finally {
      cleanup(root);
    }
  });

  await test('filename, text, function, class, variable, and reference searches are bounded', () => {
    const root = makeTempWorkspace();
    try {
      writeFile(root, 'src/auth/login.js', [
        'function loginUser() { return true; }',
        'class SessionManager {}',
        'const accessToken = getToken();',
        'loginUser();'
      ].join('\n'));
      writeFile(root, 'src/auth/register.js', 'function registerUser() {}');
      writeFile(root, 'src/other.js', 'const loginEnabled = true;');

      assert.deepStrictEqual(searchTools.searchWorkspaceByFilename(root, '*login.js'), ['src/auth/login.js']);
      assert.ok(searchTools.searchWorkspaceText(root, 'loginEnabled').some((hit) => hit.filePath === 'src/other.js'));
      assert.ok(searchTools.searchWorkspaceText(root, 'loginUser', { mode: 'function' }).some((hit) => hit.line === 1));
      assert.ok(searchTools.searchWorkspaceText(root, 'SessionManager', { mode: 'class' }).length === 1);
      assert.ok(searchTools.searchWorkspaceText(root, 'accessToken', { mode: 'variable' }).length === 1);
      assert.ok(searchTools.searchWorkspaceText(root, 'loginUser', { mode: 'references' }).length >= 2);
      assert.strictEqual(searchTools.searchWorkspaceText(root, 'login', { maxMatches: 1 }).length, 1);
    } finally {
      cleanup(root);
    }
  });

  await test('empty workspace, cancellation, and stale cached reads behave safely', () => {
    const empty = makeTempWorkspace();
    const root = makeTempWorkspace();
    try {
      assert.deepStrictEqual(scanWorkspace(empty).files, []);
      assert.deepStrictEqual(scanWorkspace(path.join(empty, 'missing')).files, []);
      const controller = new AbortController();
      controller.abort();
      expectCode(() => scanWorkspace(root, { signal: controller.signal }), 'INVESTIGATION_CANCELLED');
      expectCode(() => searchTools.searchWorkspaceText(root, 'needle', { signal: controller.signal }), 'INVESTIGATION_CANCELLED');

      const filePath = writeFile(root, 'change.js', 'before');
      assert.strictEqual(readWorkspaceFile(root, 'change.js').content, 'before');
      fs.writeFileSync(filePath, 'after with different size', 'utf8');
      assert.strictEqual(readWorkspaceFile(root, 'change.js').content, 'after with different size');
      invalidateWorkspaceCache(filePath);
      assert.strictEqual(readWorkspaceFile(root, 'change.js').content, 'after with different size');
    } finally {
      cleanup(empty);
      cleanup(root);
    }
  });

  await test('symlinked files are not listed or followed outside the workspace', () => {
    const root = makeTempWorkspace();
    const outside = makeTempWorkspace();
    try {
      writeFile(outside, 'private.js', 'outside content');
      const linkPath = path.join(root, 'outside-link');
      fs.symlinkSync(outside, linkPath, 'junction');
      assert.ok(!scanWorkspace(root).files.some((file) => file.startsWith('outside-link')));
      expectCode(() => readWorkspaceFile(root, path.join('outside-link', 'private.js')), 'SYMLINK_BLOCKED');
    } finally {
      cleanup(root);
      cleanup(outside);
    }
  });

  await test('Stage 02 tool policy blocks file modification and terminal execution even if approved', async () => {
    const registry = AgentToolRegistry.createDefault({ stagePolicy: DEFAULT_STAGE_02_POLICY });
    assert.ok(registry.hasTool('searchFilename'));
    assert.ok(registry.hasTool('searchSymbol'));
    await assert.rejects(
      () => registry.executeTool('applyPatch', { workspaceRoot: 'unused', patchSet: { files: [] } }, { approvalGranted: true }),
      (err) => err.code === 'STAGE_BOUNDARY_VIOLATION'
    );
    await assert.rejects(
      () => registry.executeTool('runCommand', { workspaceRoot: 'unused', command: 'echo forbidden' }, { approvalGranted: true }),
      (err) => err.code === 'STAGE_BOUNDARY_VIOLATION'
    );
  });

  await test('unified Chat investigates relevant files without patching or running commands', async () => {
    const root = makeTempWorkspace();
    const sourcePath = writeFile(root, 'src/auth/login.js', 'function login() { return false; }\n');
    writeFile(root, 'src/config.js', 'const SECRET_KEY = "must-not-reach-provider";');
    writeFile(root, 'package.json', JSON.stringify({ name: 'sample', scripts: { test: 'node test.js' } }));
    writeFile(root, 'test.js', 'throw new Error("not executed");');
    const originalSource = fs.readFileSync(sourcePath, 'utf8');
    const posted = [];
    const modelCalls = [];
    const globalState = new MockMemento();
    let shellExecutions = 0;
    activeWorkspaceFolders = [{ uri: { fsPath: root } }];

    const providerManager = {
      getActiveProvider: () => PROVIDERS.OLLAMA,
      getValidatedActiveProvider: async () => PROVIDERS.OLLAMA,
      getConfiguredProviders: async () => [PROVIDERS.OLLAMA],
      getProviderConfiguration: async () => ({
        model: 'qwen2.5-coder:1.5b',
        selectionMode: 'manual',
        endpoint: 'http://127.0.0.1:11434'
      }),
      setConnectionState: () => {}
    };
    const providerFactory = {
      create: () => ({
        providerId: PROVIDERS.OLLAMA,
        model: 'qwen2.5-coder:1.5b',
        complete: async (messages, options) => {
          modelCalls.push({ messages, options });
          if (options.systemPrompt.includes('Planner')) {
            return {
              text: JSON.stringify({
                title: 'Find login bug',
                summary: 'Inspect login implementation and tests.',
                shouldModify: true,
                shouldRunTests: true,
                suggestedCommand: 'node test.js',
                targetFiles: ['src/auth/login.js'],
                steps: [{ title: 'Inspect login', role: 'Investigator' }]
              }),
              usage: { promptTokens: 20, completionTokens: 20, totalTokens: 40 }
            };
          }
          assert.ok(options.systemPrompt.includes('read-only Workspace Investigator'));
          return {
            text: 'The inspected login function always returns false. This is a likely login failure; no test command was run.',
            usage: { promptTokens: 80, completionTokens: 20, totalTokens: 100 }
          };
        }
      })
    };
    const agentController = new AgentController({
      context: { globalState },
      workspaceRoot: root,
      providerManager,
      providerFactory,
      modelRouter: { route: async () => ({ model: 'qwen2.5-coder:1.5b', mode: 'manual' }) },
      spawnFn: () => { shellExecutions++; throw new Error('Shell must not run.'); }
    });
    agentController.initialize();

    const chatController = {
      activeProvider: PROVIDERS.OLLAMA,
      recordConversationMessage: async (message) => message,
      getHistorySummary: () => [],
      sendMessage: async () => {
        throw new Error('Workspace request should route to Investigator.');
      }
    };
    const chatProvider = new ChatProvider({
      extensionUri: { fsPath: root },
      chatController,
      agentController,
      providerManager,
      secretManager: null,
      usageTracker: null
    });
    chatProvider._view = { webview: { postMessage: (message) => posted.push(message) } };

    try {
      await chatProvider.handleMessage({
        command: 'sendMessage',
        text: 'Find the login bug in my project'
      });

      const task = agentController.getActiveTask();
      assert.strictEqual(task.status, AGENT_STATES.INVESTIGATION_COMPLETED);
      assert.strictEqual(task.investigationCompleted, true);
      assert.strictEqual(task.executionCompleted, false);
      assert.strictEqual(task.verificationSatisfied, false);
      assert.deepStrictEqual(task.executionSummary.filesModified, []);
      assert.deepStrictEqual(task.executionSummary.commandsExecuted, []);
      assert.strictEqual(modelCalls.length, 2, 'One plan request and one bounded investigation summary request.');
      assert.ok(!JSON.stringify(modelCalls).includes('must-not-reach-provider'));
      assert.strictEqual(shellExecutions, 0);
      assert.strictEqual(fs.readFileSync(sourcePath, 'utf8'), originalSource);
      assert.strictEqual(fs.existsSync(path.join(root, '.laven')), false);
      assert.ok(task.finalMessage.includes('implementation not performed'));
      assert.ok(task.finalMessage.includes('src/auth/login.js'), JSON.stringify(task.executionSummary));
      assert.ok(task.finalMessage.includes('always returns false'));
      assert.ok(posted.some((message) => message.type === 'status' && message.message === 'Laven is working...'));
      assert.ok(posted.some((message) => message.type === 'messageAdded' &&
        message.message.role === 'assistant' &&
        message.message.content.includes('implementation not performed')));
      assert.ok(!posted.some((message) => message.type === 'agentApprovalRequired'));
    } finally {
      activeWorkspaceFolders = [];
      cleanup(root);
    }
  });

  Module.prototype.require = originalRequire;
  console.log(`\nWorkspace Investigator tests: ${passed.length} passed, ${failed.length} failed.`);
  if (failed.length > 0) process.exitCode = 1;
})().catch((err) => {
  Module.prototype.require = originalRequire;
  console.error(err);
  process.exitCode = 1;
});
