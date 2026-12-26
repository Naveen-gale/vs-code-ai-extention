'use strict';

/**
 * Laven Stage 07 — Complete Project Understanding Engine Test Suite.
 * Covers workspace discovery, monorepo/multi-root, dependency manifests,
 * multi-language import/export graph, circular/missing/alias resolution,
 * architecture & API data flows, knowledge graph queries, incremental indexing,
 * cancellation/security/large-repo performance, and agent/chat integration.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

console.log('================================================================');
console.log('   RUNNING LAVEN STAGE 07: PROJECT UNDERSTANDING TEST SUITE     ');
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

const { ProjectUnderstandingEngine } = require('../src/agent/understanding/projectUnderstandingEngine');
const { WorkspaceContextManager } = require('../src/agent/workspaceContextManager');
const { classifyIntent, IntentRoute } = require('../src/agent/intentRouter');
const { AgentController } = require('../src/agent/agentController');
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
    if (Buffer.isBuffer(content)) fs.writeFileSync(abs, content);
    else fs.writeFileSync(abs, content, 'utf8');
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
  // 1. Empty workspace
  await test('1. Empty workspace returns clean bounded empty analysis without errors', async () => {
    const ws = makeTempDir('laven-s7-empty-');
    try {
      const engine = new ProjectUnderstandingEngine(ws);
      const res = engine.analyze();
      assert.strictEqual(res.files.length, 0);
      assert.strictEqual(res.projects.length, 0);
      assert.strictEqual(res.dependencyGraph.edgeCount, 0);
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  // 2. Single-file project
  await test('2. Single-file project identifies file, language, symbol, and entry signal', async () => {
    const ws = makeTempDir('laven-s7-single-');
    try {
      writeFiles(ws, {
        'app.py': 'def greet(name):\n    return f"hi {name}"\n\nif __name__ == "__main__":\n    print(greet("Laven"))\n'
      });
      const engine = new ProjectUnderstandingEngine(ws);
      const res = engine.analyze();
      assert.strictEqual(res.files.length, 1);
      assert.strictEqual(res.languages.python, 1);
      assert(res.architecture.entryPoints.some(e => e.filePath === 'app.py'));
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  // 3. Nested project structure & folder classification
  await test('3. Nested project structure builds folder tree and classifies source/test/docs roles', async () => {
    const ws = makeTempDir('laven-s7-nested-');
    try {
      writeFiles(ws, {
        'src/core/calc.js': 'exports.add = (a, b) => a + b;\n',
        'tests/calc.test.js': 'const { add } = require("../src/core/calc");\n',
        'docs/arch.md': '# Architecture\n'
      });
      const res = new ProjectUnderstandingEngine(ws).analyze();
      assert(res.folders.some(f => f.path === 'src' && f.role === 'source'));
      assert(res.folders.some(f => f.path === 'tests' && f.role === 'test'));
      assert(res.folders.some(f => f.path === 'docs' && f.role === 'docs'));
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  // 4. Multiple project roots
  await test('4. Multiple project roots are analyzed concurrently under one unified graph', async () => {
    const wsA = makeTempDir('laven-s7-rootA-');
    const wsB = makeTempDir('laven-s7-rootB-');
    try {
      writeFiles(wsA, {
        'package.json': JSON.stringify({ name: 'service-a', main: 'index.js', dependencies: { express: '^4.18.0' } }),
        'index.js': 'const express = require("express");\nconst app = express();\napp.listen(3000);\n'
      });
      writeFiles(wsB, {
        'requirements.txt': 'fastapi==0.110.0\npytest==8.0.0\n',
        'main.py': 'from fastapi import FastAPI\napp = FastAPI()\n@app.get("/health")\ndef health():\n    return {"ok": True}\n'
      });
      const res = new ProjectUnderstandingEngine([wsA, wsB]).analyze();
      assert.strictEqual(res.multiRoot, true);
      assert.strictEqual(res.projects.length, 2);
      assert(res.frameworks.some(f => f.name === 'Express'));
      assert(res.frameworks.some(f => f.name === 'FastAPI'));
      assert(res.architecture.routes.some(r => r.path === '/health'));
    } finally {
      fs.rmSync(wsA, { recursive: true, force: true });
      fs.rmSync(wsB, { recursive: true, force: true });
    }
  });

  // 5. Monorepo discovery & internal workspace package linking
  await test('5. Monorepo discovers workspace packages and links internal package dependencies', async () => {
    const ws = makeTempDir('laven-s7-mono-');
    try {
      writeFiles(ws, {
        'package.json': JSON.stringify({ name: 'root-mono', private: true, workspaces: ['packages/*'] }),
        'packages/shared/package.json': JSON.stringify({ name: '@acme/shared', main: 'index.js' }),
        'packages/shared/index.js': 'exports.formatId = (x) => String(x);\n',
        'packages/api/package.json': JSON.stringify({ name: '@acme/api', main: 'server.js', dependencies: { '@acme/shared': '*' } }),
        'packages/api/server.js': 'const { formatId } = require("@acme/shared");\nexports.run = () => formatId(1);\n'
      });
      const res = new ProjectUnderstandingEngine(ws).analyze();
      assert.strictEqual(res.isMonorepo, true);
      assert(res.workspaceLinks.some(l => l.packageName === '@acme/shared'));
      assert(res.dependencyGraph.edges.some(e => e.from === 'packages/api/server.js' && e.to === 'packages/shared/index.js'));
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  // 6 & 13. JavaScript/CommonJS imports & import graph generation
  await test('6, 13. CommonJS require & ES imports build complete directed import graph', async () => {
    const ws = makeTempDir('laven-s7-cjs-');
    try {
      writeFiles(ws, {
        'src/util.js': 'exports.helper = () => 42;\n',
        'src/index.js': 'const { helper } = require("./util");\nexport function main() { return helper(); }\n'
      });
      const res = new ProjectUnderstandingEngine(ws).analyze();
      assert(res.dependencyGraph.edges.some(e => e.from === 'src/index.js' && e.to === 'src/util.js'));
      const importers = res.knowledgeGraph.getImporters('src/util.js');
      assert.strictEqual(importers[0].filePath, 'src/index.js');
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  // 7, 8, 9, 17, 18. React components, Node API routes, Frontend/Backend flows, Entry points & Architecture evidence
  await test('7, 8, 9, 17, 18. Full-stack React + Express + Controller + Service + DB traces complete API flows and architecture evidence', async () => {
    const ws = makeTempDir('laven-s7-fullstack-');
    try {
      writeFiles(ws, {
        'frontend/package.json': JSON.stringify({ name: 'web', main: 'src/main.jsx', dependencies: { react: '^18.2.0', axios: '^1.6.0' } }),
        'frontend/src/api/authApi.js': 'import axios from "axios";\nexport function loginUser(creds) { return axios.post("/api/auth/login", creds); }\n',
        'frontend/src/components/LoginPanel.jsx': 'import { loginUser } from "../api/authApi";\nexport function LoginPanel() { return loginUser({}); }\n',
        'frontend/src/main.jsx': 'import { LoginPanel } from "./components/LoginPanel";\ncreateRoot(null).render(LoginPanel);\n',
        'backend/package.json': JSON.stringify({ name: 'api', main: 'server.js', dependencies: { express: '^4.18.0', pg: '^8.11.0', jsonwebtoken: '^9.0.0' }, scripts: { test: 'node tests/auth.test.js' } }),
        'backend/db/userRepo.js': 'const { Pool } = require("pg");\nconst pool = new Pool({ connectionString: process.env.DATABASE_URL });\nexports.findUser = (email) => pool.query("SELECT * FROM users WHERE email=$1", [email]);\n',
        'backend/services/authService.js': 'const jwt = require("jsonwebtoken");\nconst { findUser } = require("../db/userRepo");\nexports.authenticate = (email) => ({ user: findUser(email), token: jwt.sign({ email }, process.env.JWT_SECRET) });\n',
        'backend/controllers/authController.js': 'const { authenticate } = require("../services/authService");\nexports.login = (req, res) => res.json(authenticate(req.body.email));\n',
        'backend/routes/authRoutes.js': 'const express = require("express");\nconst authController = require("../controllers/authController");\nconst router = express.Router();\nrouter.post("/login", authController.login);\nmodule.exports = router;\n',
        'backend/server.js': 'const express = require("express");\nconst authRouter = require("./routes/authRoutes");\nconst app = express();\napp.use("/api/auth", authRouter);\napp.listen(4000);\n',
        'backend/tests/auth.test.js': 'const { authenticate } = require("../services/authService");\nauthenticate("a@b.c");\n'
      });

      const res = new ProjectUnderstandingEngine(ws).analyze();
      const loginFlow = res.architecture.apiFlows.find(f => f.endpoint === '/api/auth/login');
      assert(loginFlow, 'Must discover mounted /api/auth/login route');
      assert.strictEqual(loginFlow.status, 'complete_flow');
      assert(loginFlow.callers.some(c => c.apiClientFile === 'frontend/src/api/authApi.js'));
      assert(loginFlow.callers.some(c => c.frontendComponents.includes('frontend/src/components/LoginPanel.jsx')));
      assert(loginFlow.controllers.includes('backend/controllers/authController.js'));
      assert(loginFlow.services.includes('backend/services/authService.js'));
      assert(loginFlow.dataAccess.includes('backend/db/userRepo.js'));

      assert(res.architecture.entryPoints.some(e => e.filePath === 'backend/server.js'));
      assert(res.architecture.entryPoints.some(e => e.filePath === 'frontend/src/main.jsx'));
      assert(res.architecture.patterns.some(p => p.status === 'confirmed' && p.name.includes('Full-Stack')));
      assert(res.architecture.patterns.some(p => p.status === 'confirmed' && p.name.includes('Layered')));
      assert(res.architecture.envVarKeys.some(e => e.name === 'DATABASE_URL'));
      assert(res.architecture.envVarKeys.some(e => e.name === 'JWT_SECRET'));
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  // 10 & 11. Python and Java project discovery with honest capability reporting
  await test('10, 11. Python & Java ecosystems are discovered with honest capability metadata', async () => {
    const ws = makeTempDir('laven-s7-pyjava-');
    try {
      writeFiles(ws, {
        'py-svc/requirements.txt': 'flask==3.0.0\npytest==8.0.0\n',
        'py-svc/utils.py': 'def helper():\n    return 1\n',
        'py-svc/app.py': 'from .utils import helper\nfrom flask import Flask\napp = Flask(__name__)\n@app.get("/ping")\ndef ping():\n    return str(helper())\n',
        'java-svc/pom.xml': '<project><groupId>com.example</groupId><artifactId>demo</artifactId><dependencies><dependency><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-web</artifactId><version>3.2.0</version></dependency></dependencies></project>',
        'java-svc/src/main/java/App.java': 'import org.springframework.boot.SpringApplication;\npublic class App { @GetMapping("/hello") public String hi() { return "ok"; } public static void main(String[] args) {} }\n'
      });
      const res = new ProjectUnderstandingEngine(ws).analyze();
      assert.strictEqual(res.languageCapabilities.python.capability, 'structured_static_graph');
      assert.strictEqual(res.languageCapabilities.java.capability, 'basic_symbol_and_import');
      assert(res.limitations.some(l => l.includes('java:') && l.includes('basic static inspection only')));
      assert(res.dependencyGraph.edges.some(e => e.from === 'py-svc/app.py' && e.to === 'py-svc/utils.py'));
      assert(res.architecture.routes.some(r => r.framework === 'spring-mvc' && r.path === '/hello'));
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  // 12. Dependency manifest analysis & inconsistent manifest issue detection
  await test('12. Manifest analyzer parses scripts, deps, packageManager, and detects missing main target', async () => {
    const ws = makeTempDir('laven-s7-manifest-');
    try {
      writeFiles(ws, {
        'package.json': JSON.stringify({
          name: 'broken-entry',
          main: 'dist/missing.js',
          scripts: { test: 'node test.js', build: 'vite build' },
          dependencies: { react: '^18.0.0' },
          devDependencies: { vite: '^5.0.0' }
        }),
        'pnpm-lock.yaml': 'lockfileVersion: 6.0\n',
        'src/index.js': 'export const ok = true;\n'
      });
      const res = new ProjectUnderstandingEngine(ws).analyze();
      const pkg = res.projects[0].manifests[0];
      assert.strictEqual(pkg.packageManager, 'pnpm');
      assert.strictEqual(pkg.testCommand, 'pnpm test');
      assert(res.configurationIssues.some(i => i.issue.includes('dist/missing.js')));
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  // 14, 15, 16. Circular dependencies, missing imports, dynamic exprs, and tsconfig alias resolution
  await test('14, 15, 16. Detects cycles cleanly, tracks missing/dynamic imports without inventing edges, resolves @ aliases', async () => {
    const ws = makeTempDir('laven-s7-graph-');
    try {
      writeFiles(ws, {
        'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@/*': ['src/*'] } } }),
        'src/a.js': 'const b = require("./b");\nconst ghost = require("./doesNotExist");\nconst dyn = import(dynamicVar);\n',
        'src/b.js': 'const a = require("./a");\n',
        'src/target.ts': 'export const val = 99;\n',
        'src/consumer.ts': 'import { val } from "@/target";\n'
      });
      const res = new ProjectUnderstandingEngine(ws).analyze();
      assert(res.dependencyGraph.circularDependencies.length >= 1, 'Circular dependency A<->B must be detected');
      assert(res.dependencyGraph.unresolvedReferences.some(u => u.specifier === './doesNotExist' && u.reason === 'missing_local_target'));
      assert(res.dependencyGraph.unresolvedReferences.some(u => u.reason === 'dynamic_expression'));
      assert(res.dependencyGraph.edges.some(e => e.from === 'src/consumer.ts' && e.to === 'src/target.ts' && e.method === 'tsconfig_alias'));
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  // 19 & 20. Test-file discovery & Knowledge Graph queries
  await test('19, 20. Knowledge Graph answers dependents, importers, endpoints, tests, callers, feature, and impact queries', async () => {
    const ws = makeTempDir('laven-s7-kg-');
    try {
      writeFiles(ws, {
        'src/services/payService.js': 'exports.charge = () => true;\n',
        'src/routes/payRoutes.js': 'const express = require("express");\nconst { charge } = require("../services/payService");\nconst router = express.Router();\nrouter.post("/api/pay", (req, res) => res.json(charge()));\n',
        'client/checkout.js': 'export async function submitOrder() { return fetch("/api/pay"); }\n',
        'tests/payService.test.js': 'const { charge } = require("../src/services/payService");\ncharge();\n'
      });
      const kg = new ProjectUnderstandingEngine(ws).analyze().knowledgeGraph;
      assert(kg.getImporters('src/services/payService.js').some(i => i.filePath === 'src/routes/payRoutes.js'));
      assert(kg.getImpactRadius('src/services/payService.js', 3).some(i => i.filePath === 'tests/payService.test.js'));
      assert(kg.findEndpointImplementation('/api/pay').some(e => e.filePath === 'src/routes/payRoutes.js'));
      assert(kg.findTestsForFile('src/services/payService.js').some(t => t.filePath === 'tests/payService.test.js'));
      assert(kg.findFrontendCallersForApi('/api/pay').some(c => c.callerFile === 'client/checkout.js'));
      assert(kg.getFeatureConnectedFiles('checkout payment').some(f => f.filePath === 'client/checkout.js'));
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  // 21 & 22. Incremental reindexing, content modification, deleted-file & rename cleanup, disk cache round-trip
  await test('21, 22. Incremental engine reuses unchanged cache, reindexes changed file, and cleans up deleted/renamed files', async () => {
    const ws = makeTempDir('laven-s7-inc-');
    const cacheDir = makeTempDir('laven-s7-cache-');
    const cacheFile = path.join(cacheDir, 'idx.json');
    try {
      writeFiles(ws, {
        'a.js': 'exports.x = 1;\n',
        'b.js': 'exports.y = 2;\n'
      });
      const engine1 = new ProjectUnderstandingEngine(ws, { cacheFile });
      const r1 = engine1.analyze();
      assert.strictEqual(r1.indexStats.reparsedCount, 2);
      assert.strictEqual(r1.indexStats.cachedReuseCount, 0);

      // Second run without changes reuses cache (0 reparses)
      const r2 = engine1.analyze();
      assert.strictEqual(r2.indexStats.reparsedCount, 0);
      assert.strictEqual(r2.indexStats.cachedReuseCount, 2);

      // Reload from disk cache in fresh instance -> still 0 reparses!
      const engineReloaded = new ProjectUnderstandingEngine(ws, { cacheFile });
      const rReload = engineReloaded.analyze();
      assert.strictEqual(rReload.indexStats.reparsedCount, 0);
      assert.strictEqual(rReload.indexStats.cachedReuseCount, 2);

      // Modify a.js cleanly & invalidate
      writeFiles(ws, { 'a.js': 'exports.x = 100;\nexports.z = 3;\n' });
      engineReloaded.onFileChanged('a.js');
      const r3 = engineReloaded.analyze();
      assert.strictEqual(r3.indexStats.reparsedCount, 1);
      assert.strictEqual(r3.indexStats.cachedReuseCount, 1);

      // Rename b.js -> c.js cleanly
      fs.renameSync(path.join(ws, 'b.js'), path.join(ws, 'c.js'));
      engineReloaded.onFileRenamed('b.js', 'c.js');
      const r4 = engineReloaded.analyze();
      assert(!r4.files.includes('b.js'));
      assert(r4.files.includes('c.js'));
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
      fs.rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  // 23, 24, 25. .gitignore, sensitive (.env/keys) exclusion, binary/oversized guards & symlink loop handling
  await test('23, 24, 25. Respects .gitignore, excludes .env secrets, skips binary/oversized files safely', async () => {
    const ws = makeTempDir('laven-s7-sec-');
    try {
      writeFiles(ws, {
        '.gitignore': 'ignored_dir/\n*.log\n',
        'ignored_dir/secret_gen.js': 'exports.skip = true;\n',
        'debug.log': 'noise\n',
        '.env': 'JWT_SECRET=super_secret_do_not_expose_12345\n',
        'src/main.js': 'const s = process.env.JWT_SECRET;\nexports.ok = true;\n',
        'assets/bin.js': Buffer.from([0x00, 0x01, 0x02, 0x03]),
        'src/huge.js': 'x'.repeat(300 * 1024)
      });
      const res = new ProjectUnderstandingEngine(ws).analyze({ maxFileBytes: 64 * 1024 });
      assert(!res.files.includes('ignored_dir/secret_gen.js'));
      assert(!res.files.includes('debug.log'));
      assert(!res.files.includes('.env'));
      assert(res.skipped.sensitive >= 1);
      assert(res.skipped.oversized >= 1);
      const ans = new ProjectUnderstandingEngine(ws).answerQuestion('Explain project env vars');
      assert(!JSON.stringify(ans).includes('super_secret_do_not_expose_12345'));
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  // 26. Large project concurrency/scan budget & cancellation
  await test('26. Handles large project scan with bounded limits and immediate AbortController cancellation', async () => {
    const ws = makeTempDir('laven-s7-large-');
    try {
      const batch = {};
      for (let i = 0; i < 120; i++) {
        batch[`src/mod_${i}.js`] = `exports.fn${i} = () => ${i};\n`;
      }
      writeFiles(ws, batch);

      const abort = new AbortController();
      abort.abort();
      const engine = new ProjectUnderstandingEngine(ws);
      assert.throws(() => engine.analyze({ signal: abort.signal }), err => err.code === 'DISCOVERY_CANCELLED');

      const start = Date.now();
      const bounded = await engine.analyzeAsync({ maxFiles: 50 });
      assert.strictEqual(bounded.files.length, 50);
      assert.strictEqual(bounded.skipped.limitReached, true);
      assert(bounded.limitations.some(l => l.includes('limit reached')));
      assert(Date.now() - start < 5000);
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  // 27 & 28. Agent / IntentRouter / Investigator / Stage 03 index sync integration without triggering scans on plain chat
  await test('27, 28. IntentRouter, InvestigatorRole, AgentController & Stage 03 sync integrate end-to-end safely', async () => {
    // IntentRouter separation
    assert.strictEqual(classifyIntent('What is React useEffect?').route, IntentRoute.CHAT);
    assert.strictEqual(classifyIntent('Understand this entire project and explain its architecture.', { hasWorkspace: true }).route, IntentRoute.INVESTIGATE);
    assert.strictEqual(classifyIntent('Where does the application start?', { hasWorkspace: true }).route, IntentRoute.INVESTIGATE);
    assert.strictEqual(classifyIntent('Which modules depend on authService?', { hasWorkspace: true }).route, IntentRoute.INVESTIGATE);
    assert.strictEqual(classifyIntent('How does the frontend communicate with the backend?', { hasWorkspace: true }).route, IntentRoute.INVESTIGATE);

    const ws = makeTempDir('laven-s7-agent-');
    try {
      writeFiles(ws, {
        'package.json': JSON.stringify({ name: 'demo-app', main: 'server.js', dependencies: { express: '^4.18.0' } }),
        'authService.js': 'exports.verify = () => true;\n',
        'server.js': 'const express = require("express");\nconst { verify } = require("./authService");\nconst app = express();\napp.get("/api/me", (req, res) => res.json({ ok: verify() }));\napp.listen(3000);\n'
      });

      const ctx = makeMemoryContext();
      const sm = new SecretManager(ctx);
      const ut = new UsageTracker(ctx);
      const pm = new ProviderManager(ctx, sm);
      await sm.storeApiKey('gemini', 'AIza_test_key_123456');
      await pm.setActiveProvider('gemini');

      const controller = new AgentController({
        providerManager: pm,
        secretManager: sm,
        usageTracker: ut,
        context: ctx,
        workspaceRoot: ws,
        providerFactory: {
          create(pid, cfg) {
            return {
              providerId: pid,
              model: cfg.model,
              async complete(msgs, callOpts = {}) {
                const promptText = msgs[msgs.length - 1].content;
                const sys = String(callOpts.systemPrompt || '');
                if (sys.includes("read-only Workspace Investigator")) {
                  assert(promptText.includes('Project understanding evidence:'), 'Investigator LLM prompt must include Stage 07 project evidence');
                  return {
                    text: '## Architecture Report\n- Entry: `server.js` calls `authService.js` (`GET /api/me`).\n- No files modified.',
                    usage: { totalTokens: 30 }
                  };
                }
                return {
                  text: JSON.stringify({
                    title: 'Understand demo-app project',
                    summary: 'Inspect entry point and API routes.',
                    shouldModify: false,
                    targetFiles: ['server.js', 'authService.js'],
                    steps: [{ id: 's1', stepNumber: 1, title: 'Inspect architecture', role: 'Investigator', description: 'Inspect server and auth' }]
                  }),
                  usage: { totalTokens: 20 }
                };
              }
            };
          }
        }
      });

      const task = await controller.startTask('Understand this entire project and explain its architecture.', {
        investigationOnly: true
      });
      assert.strictEqual(task.status, AGENT_STATES.INVESTIGATION_COMPLETED);
      assert(task.executionSummary.projectUnderstanding, 'Task must attach structured ProjectUnderstanding report');
      assert.strictEqual(fs.existsSync(path.join(ws, '.laven')), false, 'Read-only analysis must not leave .laven directory in workspace');

      // Stage 03 invalidation sync keeps WorkspaceContextManager & ProjectUnderstandingEngine fresh
      const wcm = new WorkspaceContextManager(ws);
      const u1 = wcm.getProjectUnderstanding();
      assert.strictEqual(u1.files.length, 3);
      writeFiles(ws, { 'extra.js': 'exports.e = 1;\n' });
      wcm.invalidateFile('extra.js');
      const u2 = wcm.getProjectUnderstanding();
      assert(u2.files.includes('extra.js'));
      assert.strictEqual(u2.indexStats.reparsedCount, 1);
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  console.log('\n================================================================');
  console.log(`TOTAL STAGE 07 PROJECT UNDERSTANDING TESTS: ${passed + failed}`);
  console.log(`PASSED: ${passed}`);
  console.log(`FAILED: ${failed}`);
  console.log('================================================================');
  if (failed > 0) process.exitCode = 1;
})();
