'use strict';

/**
 * End-to-End Verification for:
 *  - Windows npm/node executable & PATH resolution in terminalTools (no 4294963238 / COMMAND_NOT_FOUND)
 *  - Subdirectory project detection (`frontend/package.json` -> `cd frontend && npm run build`)
 *  - `CREATE_TARGET_EXISTS` recovery & idempotent `create` skipping in DeveloperRole
 *  - Complete `frontend/` React + Vite project structure, build, error-fix loop, and local HTTP 200 verification
 */

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const Module = require('module');

console.log('================================================================');
console.log('   RUNNING LAVEN FRONTEND WORKFLOW & TERMINAL REPAIR SUITE      ');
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
const { ReportGenerator } = require('../src/agent/reportGenerator');
const { SecretManager } = require('../src/security/secretManager');
const { UsageTracker } = require('../src/usage/usageTracker');
const { ProviderManager } = require('../src/providers/providerManager');
const { DEFAULT_STAGE_04_POLICY } = require('../src/agent/toolRegistry');
const { TerminalPermissionMode } = require('../src/agent/permissionManager');
const { executeCommand, resolveTimeoutConfig } = require('../src/agent/tools/terminalTools');
const { evaluateCommandPolicy } = require('../src/agent/tools/commandPolicy');
const { analyzeCommandFailure, TerminalErrorCategory } = require('../src/agent/tools/errorAnalyzer');
const { planExecutionCommands } = require('../src/agent/executionLoop');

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
  // TEST 1: Windows node --version, npm --version, and missing cwd safety
  await test('TEST 1 (Windows Terminal): node --version & npm --version execute cleanly; missing cwd returns clean error', async () => {
    const ws = makeTempDir('laven-win-term-');
    const nodeRes = await executeCommand('node --version', { workspaceRoot: ws, approvalGranted: true });
    assert.strictEqual(nodeRes.exitCode, 0);
    assert(nodeRes.output.trim().startsWith('v'));

    const npmRes = await executeCommand('npm --version', { workspaceRoot: ws, approvalGranted: true });
    assert.strictEqual(npmRes.exitCode, 0);
    assert(/^\d+\.\d+\.\d+/.test(npmRes.output.trim()));

    const missingCwdRes = await executeCommand('npm run build', {
      workspaceRoot: ws,
      workingDirectory: path.join(ws, 'does-not-exist'),
      approvalGranted: true
    });
    assert.strictEqual(missingCwdRes.exitCode, 1);
    assert(missingCwdRes.output.includes('Working directory does not exist'));

    // Verify Windows spaced npm path + spaced script arg + missing local vite bin classification
    fs.mkdirSync(path.join(ws, 'frontend'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'frontend', 'package.json'), JSON.stringify({
      name: 'win-test',
      scripts: { 'hello world': 'node --version', build: 'vite build' },
      dependencies: { react: '^18.3.1' }
    }), 'utf8');
    const spacedScriptRes = await executeCommand('cd frontend && npm run "hello world"', {
      workspaceRoot: ws,
      approvalGranted: true
    });
    assert.strictEqual(spacedScriptRes.exitCode, 0);

    const plannedCmds = planExecutionCommands('Create frontend folder and run npm run build', {}, ws);
    assert.strictEqual(plannedCmds[0], 'cd frontend && npm install', 'npm install must precede npm run build when node_modules is missing');
    assert.strictEqual(plannedCmds[1], 'cd frontend && npm run build');

    const viteMissingRes = await executeCommand('cd frontend && npm run build', {
      workspaceRoot: ws,
      approvalGranted: true
    });
    const viteAnalysis = analyzeCommandFailure(viteMissingRes, { workspaceRoot: ws });
    assert.strictEqual(viteAnalysis.category, TerminalErrorCategory.MISSING_DEPENDENCY);
    assert.strictEqual(viteAnalysis.recoverable, true);

    // Verify smart timeout & activity watchdog for package_install / build vs regular commands
    const installPolicy = evaluateCommandPolicy('cd frontend && npm install', { workspaceRoot: ws });
    const installTimeout = resolveTimeoutConfig(installPolicy, {});
    assert.strictEqual(installTimeout.maxTimeoutMs, 300000, 'npm install must receive 300s max timeout');
    assert.strictEqual(installTimeout.idleTimeoutMs, 120000, 'npm install must receive 120s inactivity watchdog');

    // Verify slow process that keeps printing progress survives past idleTimeoutMs
    fs.writeFileSync(path.join(ws, 'progress.js'), 'let n=0; const t=setInterval(()=>{ console.log(++n); if(n===5){ clearInterval(t); } }, 250);\n', 'utf8');
    const activeProgress = await executeCommand(
      'node progress.js',
      { workspaceRoot: ws, approvalGranted: true, timeoutMs: 4000, idleTimeoutMs: 800 }
    );
    assert.strictEqual(activeProgress.exitCode, 0, `Expected exitCode 0, got ${activeProgress.exitCode}: ${activeProgress.output}`);
    assert.strictEqual(activeProgress.timedOut, false);

    fs.rmSync(ws, { recursive: true, force: true });
  });

  // TEST 2: ReportGenerator does not contradict earlier created files on later failure
  await test('TEST 2 (Report Honesty): Failed later step does not claim "File not changed" when earlier files were created', async () => {
    const msg = ReportGenerator.formatChatResponse({
      status: AGENT_STATES.FAILED,
      error: 'Build failed',
      executionSummary: {
        filesCreated: ['frontend/package.json'],
        filesModified: [],
        filesDeleted: []
      }
    });
    assert(!msg.includes('File not changed unless verified otherwise.'));
    assert(msg.includes('Earlier approved files were applied'));
  });

  // TEST 3: Complete frontend/ React+Vite folder creation, build inside frontend/, CREATE_TARGET_EXISTS recovery, and HTTP 200
  await test('TEST 3 (Frontend E2E): Creates frontend/ structure, runs npm run build in frontend/, recovers from CREATE_TARGET_EXISTS & serves HTTP 200', async () => {
    const ws = makeTempDir('laven-frontend-e2e-');
    const storeDir = makeTempDir('laven-frontend-store-');
    const ctx = makeMemoryContext(storeDir);
    const sm = new SecretManager(ctx);
    const ut = new UsageTracker(ctx);
    const pm = new ProviderManager(ctx, sm);
    await sm.storeApiKey('gemini', 'AIza_test_frontend_123456');
    await pm.setActiveProvider('gemini');

    const REQUIRED_FILES = [
      'frontend/package.json',
      'frontend/vite.config.js',
      'frontend/index.html',
      'frontend/public/robots.txt',
      'frontend/src/assets/theme.css',
      'frontend/src/main.jsx',
      'frontend/src/App.jsx',
      'frontend/src/styles/global.css',
      'frontend/src/hooks/useTheme.js',
      'frontend/src/layouts/DashboardLayout.jsx',
      'frontend/src/components/Sidebar.jsx',
      'frontend/src/components/Navbar.jsx',
      'frontend/src/components/StatCard.jsx',
      'frontend/src/components/ProjectCard.jsx',
      'frontend/src/components/ActivityFeed.jsx',
      'frontend/src/pages/Dashboard.jsx',
      'frontend/src/pages/Projects.jsx',
      'frontend/src/pages/Analytics.jsx',
      'frontend/src/pages/Team.jsx',
      'frontend/src/pages/Settings.jsx'
    ];

    const pkgJsonText = JSON.stringify({
      name: 'laven-studio-frontend',
      version: '1.0.0',
      private: true,
      type: 'module',
      scripts: { build: 'node scripts/build.js' },
      dependencies: {},
      devDependencies: {}
    }, null, 2);
    const viteCfgText = 'export default { root: ".", build: { outDir: "dist" } };\n';

    let devAttempt = 0;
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
            async complete(_msgs, opts = {}) {
              if (opts.systemPrompt && opts.systemPrompt.includes('Planner role')) {
                return {
                  text: JSON.stringify({
                    title: 'Create Laven Studio Frontend',
                    summary: 'Create React + Vite frontend inside frontend/ and run npm run build.',
                    nextStage: 'EDITING',
                    shouldModify: true,
                    shouldRunTests: true,
                    suggestedCommand: 'cd frontend && npm run build',
                    targetFiles: REQUIRED_FILES,
                    steps: [
                      { id: 's1', title: 'Scaffold frontend/', role: 'Developer', kind: 'edit' },
                      { id: 's2', title: 'Run npm run build', role: 'Tester', dependencies: ['s1'], command: 'cd frontend && npm run build' }
                    ]
                  }),
                  usage: { totalTokens: 100 }
                };
              }

              devAttempt++;
              if (devAttempt === 1) {
                // Multi-round scaffold pass 1: creates package.json + vite.config.js only (simulating real token-limited pass 1)
                return {
                  text: JSON.stringify({
                    summary: 'Initialized frontend/package.json and vite.config.js.',
                    hasMoreChanges: true,
                    changes: [
                      { filePath: 'frontend/package.json', action: 'create', newContent: pkgJsonText },
                      { filePath: 'frontend/vite.config.js', action: 'create', newContent: viteCfgText }
                    ]
                  }),
                  usage: { totalTokens: 120 }
                };
              }
              if (devAttempt === 2) {
                // Multi-round scaffold pass 2: automatically invoked to complete remaining files!
                const changes = REQUIRED_FILES
                  .filter(fp => fp !== 'frontend/package.json' && fp !== 'frontend/vite.config.js')
                  .map(fp => {
                    if (fp === 'frontend/index.html') return { filePath: fp, action: 'create', newContent: '<!doctype html><html><head><title>Laven Studio</title></head><body><div id="root">Laven Studio</div></body></html>\n' };
                    if (fp === 'frontend/src/pages/Dashboard.jsx') return { filePath: fp, action: 'create', newContent: 'export const DASHBOARD_READY = false;\nexport default function Dashboard() { return null; }\n' };
                    return { filePath: fp, action: 'create', newContent: `// ${fp}\nexport default {};\n` };
                  });
                changes.push({
                  filePath: 'frontend/scripts/build.js',
                  action: 'create',
                  newContent: [
                    'import fs from "fs";',
                    'import path from "path";',
                    'const dash = fs.readFileSync("src/pages/Dashboard.jsx", "utf8");',
                    'if (dash.includes("DASHBOARD_READY = false")) { console.error("BuildError: Dashboard.jsx not ready"); process.exit(1); }',
                    'fs.mkdirSync("dist", { recursive: true });',
                    'fs.writeFileSync(path.join("dist", "index.html"), fs.readFileSync("index.html", "utf8"), "utf8");',
                    'console.log("FRONTEND_BUILD_OK");'
                  ].join('\n')
                });
                return { text: JSON.stringify({ summary: 'Completed remaining frontend/ files.', changes }), usage: { totalTokens: 300 } };
              }

              if (devAttempt === 3) {
                // Attempt 1 of error-fix: emit stale expectedText on frontend/src/pages/Dashboard.jsx to prove fresh-content retry recovery!
                return {
                  text: JSON.stringify({
                    summary: 'Stale expectedText attempt',
                    changes: [{
                      filePath: 'frontend/src/pages/Dashboard.jsx',
                      action: 'modify',
                      edits: [{
                        startLine: 1,
                        endLine: 1,
                        expectedText: 'export const STALE_NONEXISTENT_LINE = false;',
                        replacementText: 'export const DASHBOARD_READY = true;'
                      }]
                    }]
                  }),
                  usage: { totalTokens: 60 }
                };
              }

              // Retry (devAttempt === 4) receives fresh 1-based lines in user prompt and emits exact fix + redundant creates!
              const userPromptRetry = _msgs[_msgs.length - 1] && _msgs[_msgs.length - 1].content ? _msgs[_msgs.length - 1].content : '';
              assert(userPromptRetry.includes('export const DASHBOARD_READY = false;'), 'Retry prompt must attach exact current disk contents');
              return {
                text: JSON.stringify({
                  summary: 'Fixed Dashboard.jsx build error.',
                  changes: [
                    { filePath: 'frontend/package.json', action: 'create', newContent: pkgJsonText },
                    { filePath: 'frontend/vite.config.js', action: 'create', newContent: viteCfgText },
                    {
                      filePath: 'frontend/src/pages/Dashboard.jsx',
                      action: 'modify',
                      edits: [{
                        startLine: 1,
                        endLine: 1,
                        expectedText: '  export const DASHBOARD_READY = false;  ',
                        replacementText: 'export const DASHBOARD_READY = true;'
                      }]
                    }
                  ]
                }),
                usage: { totalTokens: 120 }
              };
            }
          };
        }
      }
    });

    await controller.setTerminalPermissionMode(TerminalPermissionMode.FULL_ACCESS);
    controller.onDidChange((evt) => {
      if (evt.type === 'approvalRequired' && evt.approval && evt.approval.kind === 'file_edit') {
        setImmediate(() => controller.submitApprovalDecision(evt.approval.approvalId, 'approve'));
      }
    });

    const result = await controller.startTask(
      'Create a complete React frontend project inside a new folder named frontend and run npm run build',
      { runTestsAfterEdit: true }
    );

    assert.strictEqual(result.status, AGENT_STATES.COMPLETED, `Expected COMPLETED, got ${result.status}: ${result.error}`);
    for (const rel of REQUIRED_FILES) {
      assert(fs.existsSync(path.join(ws, rel)), `Missing required file: ${rel}`);
    }
    assert(fs.existsSync(path.join(ws, 'frontend', 'dist', 'index.html')), 'frontend/dist/index.html must exist');
    assert(result.executionSummary.testResult && result.executionSummary.testResult.output.includes('FRONTEND_BUILD_OK'));

    // Verify local HTTP 200 serving built frontend
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(fs.readFileSync(path.join(ws, 'frontend', 'dist', 'index.html'), 'utf8'));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const body = await new Promise((resolve, reject) => {
      http.get(`http://127.0.0.1:${port}/`, (res) => {
        let data = '';
        res.on('data', d => { data += d; });
        res.on('end', () => resolve({ status: res.statusCode, data }));
      }).on('error', reject);
    });
    server.close();
    assert.strictEqual(body.status, 200);
    assert(body.data.includes('Laven Studio'));

    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(storeDir, { recursive: true, force: true });
  });

  console.log('\n================================================================');
  console.log(`TOTAL FRONTEND WORKFLOW TESTS: ${passed + failed}`);
  console.log(`PASSED: ${passed}`);
  console.log(`FAILED: ${failed}`);
  console.log('================================================================');
  if (failed > 0) process.exitCode = 1;
})();
