'use strict';

/**
 * Multi-Ecosystem Dependency & Framework Manifest Analyzer for Laven Stage 07.
 * Passively reads project manifests without executing package installs or exposing secrets.
 */

const fs = require('fs');
const path = require('path');

const KNOWN_FRAMEWORK_DEPS = Object.freeze({
  react: 'React',
  'react-dom': 'React',
  'react-router-dom': 'React Router',
  next: 'Next.js',
  vue: 'Vue',
  nuxt: 'Nuxt',
  svelte: 'Svelte',
  vite: 'Vite',
  webpack: 'Webpack',
  express: 'Express',
  fastify: 'Fastify',
  koa: 'Koa',
  nestjs: 'NestJS',
  '@nestjs/core': 'NestJS',
  apollo: 'GraphQL/Apollo',
  'apollo-server': 'GraphQL/Apollo',
  graphql: 'GraphQL',
  'socket.io': 'Socket.IO',
  ws: 'WebSocket (ws)',
  prisma: 'Prisma',
  '@prisma/client': 'Prisma',
  mongoose: 'Mongoose',
  pg: 'PostgreSQL (pg)',
  mysql2: 'MySQL (mysql2)',
  sqlite3: 'SQLite',
  'better-sqlite3': 'SQLite',
  sequelize: 'Sequelize',
  typeorm: 'TypeORM',
  axios: 'Axios',
  jest: 'Jest',
  vitest: 'Vitest',
  mocha: 'Mocha',
  playwright: 'Playwright',
  cypress: 'Cypress',
  tailwindcss: 'Tailwind CSS',
  typescript: 'TypeScript',
  eslint: 'ESLint'
});

function safeReadManifest(absPath, maxBytes = 128 * 1024) {
  try {
    const stat = fs.statSync(absPath);
    if (!stat.isFile() || stat.size > maxBytes) return null;
    return fs.readFileSync(absPath, 'utf8');
  } catch (_) {
    return null;
  }
}

function parsePackageJson(absPath, rootPath) {
  const raw = safeReadManifest(absPath);
  if (!raw) return null;
  let data;
  try {
    data = JSON.parse(raw);
  } catch (_) {
    return {
      ecosystem: 'node',
      manifestFile: path.relative(rootPath, absPath).replace(/\\/g, '/'),
      parseError: 'Invalid JSON syntax in package.json'
    };
  }

  const deps = data.dependencies && typeof data.dependencies === 'object' ? { ...data.dependencies } : {};
  const devDeps = data.devDependencies && typeof data.devDependencies === 'object' ? { ...data.devDependencies } : {};
  const scripts = data.scripts && typeof data.scripts === 'object' ? { ...data.scripts } : {};
  const frameworks = [];
  const allDeps = { ...deps, ...devDeps };
  for (const [depName, version] of Object.entries(allDeps)) {
    if (KNOWN_FRAMEWORK_DEPS[depName]) {
      frameworks.push({ name: KNOWN_FRAMEWORK_DEPS[depName], package: depName, version: String(version || '') });
    }
  }
  if (data.engines && data.engines.vscode) {
    frameworks.push({ name: 'VS Code Extension', package: 'engines.vscode', version: String(data.engines.vscode) });
  }

  let workspacePatterns = [];
  if (Array.isArray(data.workspaces)) {
    workspacePatterns = data.workspaces.map(String);
  } else if (data.workspaces && Array.isArray(data.workspaces.packages)) {
    workspacePatterns = data.workspaces.packages.map(String);
  }

  const projectDir = path.dirname(absPath);
  let packageManager = 'npm';
  if (fs.existsSync(path.join(projectDir, 'pnpm-lock.yaml')) || fs.existsSync(path.join(projectDir, 'pnpm-workspace.yaml'))) {
    packageManager = 'pnpm';
  } else if (fs.existsSync(path.join(projectDir, 'yarn.lock'))) {
    packageManager = 'yarn';
  }

  const issues = [];
  if (data.main && typeof data.main === 'string') {
    const cleanMain = data.main.replace(/^\.\//, '');
    if (!fs.existsSync(path.join(projectDir, cleanMain))) {
      issues.push(`Manifest "main" target "${data.main}" was not found on disk.`);
    }
  }

  return {
    ecosystem: 'node',
    packageManager,
    name: data.name || null,
    version: data.version || null,
    manifestFile: path.relative(rootPath, absPath).replace(/\\/g, '/'),
    main: data.main || null,
    moduleEntry: data.module || null,
    engines: data.engines || {},
    dependencies: deps,
    devDependencies: devDeps,
    scripts,
    testCommand: scripts.test ? `${packageManager} test` : null,
    buildCommand: scripts.build ? `${packageManager} run build` : null,
    frameworks,
    workspacePatterns,
    issues
  };
}

function parsePythonManifests(projectDir, rootPath) {
  const result = {
    ecosystem: 'python',
    packageManager: 'pip',
    name: null,
    version: null,
    manifestFiles: [],
    dependencies: {},
    devDependencies: {},
    frameworks: [],
    testCommand: null,
    scripts: {},
    issues: []
  };

  const reqPath = path.join(projectDir, 'requirements.txt');
  const reqRaw = safeReadManifest(reqPath);
  if (reqRaw !== null) {
    result.manifestFiles.push(path.relative(rootPath, reqPath).replace(/\\/g, '/'));
    for (const line of reqRaw.split(/\r?\n/)) {
      const clean = line.split('#')[0].trim();
      if (!clean || clean.startsWith('-')) continue;
      const m = clean.match(/^([A-Za-z0-9_.-]+)(.*)$/);
      if (m) {
        result.dependencies[m[1]] = (m[2] || '').trim() || '*';
      }
    }
  }

  const pyPath = path.join(projectDir, 'pyproject.toml');
  const pyRaw = safeReadManifest(pyPath);
  if (pyRaw !== null) {
    result.manifestFiles.push(path.relative(rootPath, pyPath).replace(/\\/g, '/'));
    if (/\[tool\.poetry\]/i.test(pyRaw)) result.packageManager = 'poetry';
    else if (/\[tool\.uv\]/i.test(pyRaw)) result.packageManager = 'uv';

    const nameM = pyRaw.match(/^\s*name\s*=\s*["']([^"']+)["']/m);
    if (nameM) result.name = nameM[1];
    const verM = pyRaw.match(/^\s*version\s*=\s*["']([^"']+)["']/m);
    if (verM) result.version = verM[1];

    const depsArrM = pyRaw.match(/dependencies\s*=\s*\[([\s\S]*?)\]/m);
    if (depsArrM) {
      for (const line of depsArrM[1].split(/\r?\n/)) {
        const m = line.match(/["']([A-Za-z0-9_.-]+)([^"']*)["']/);
        if (m) result.dependencies[m[1]] = (m[2] || '').trim() || '*';
      }
    }
  }

  if (result.manifestFiles.length === 0) return null;

  const pyFrameworks = {
    fastapi: 'FastAPI',
    flask: 'Flask',
    django: 'Django',
    pytest: 'Pytest',
    sqlalchemy: 'SQLAlchemy',
    pydantic: 'Pydantic',
    uvicorn: 'Uvicorn',
    pymongo: 'PyMongo'
  };
  for (const [dep, ver] of Object.entries(result.dependencies)) {
    const key = dep.toLowerCase();
    if (pyFrameworks[key]) {
      result.frameworks.push({ name: pyFrameworks[key], package: dep, version: ver });
    }
    if (key === 'pytest') {
      result.testCommand = 'pytest';
    }
  }

  return result;
}

function parsePomXml(absPath, rootPath) {
  const raw = safeReadManifest(absPath);
  if (!raw) return null;
  const groupM = raw.match(/<groupId>\s*([^<\s]+)\s*<\/groupId>/);
  const artifactM = raw.match(/<artifactId>\s*([^<\s]+)\s*<\/artifactId>/);
  const deps = {};
  const depBlockRx = /<dependency>([\s\S]*?)<\/dependency>/g;
  let m;
  while ((m = depBlockRx.exec(raw))) {
    const g = (m[1].match(/<groupId>\s*([^<\s]+)\s*<\/groupId>/) || [])[1];
    const a = (m[1].match(/<artifactId>\s*([^<\s]+)\s*<\/artifactId>/) || [])[1];
    const v = (m[1].match(/<version>\s*([^<\s]+)\s*<\/version>/) || [])[1] || '*';
    if (a) deps[g ? `${g}:${a}` : a] = v;
  }
  const frameworks = [];
  if (Object.keys(deps).some(k => /spring-boot/i.test(k))) {
    frameworks.push({ name: 'Spring Boot', package: 'spring-boot', version: '' });
  }
  if (Object.keys(deps).some(k => /junit/i.test(k))) {
    frameworks.push({ name: 'JUnit', package: 'junit', version: '' });
  }
  return {
    ecosystem: 'java',
    packageManager: 'maven',
    name: artifactM ? (groupM ? `${groupM[1]}:${artifactM[1]}` : artifactM[1]) : null,
    manifestFile: path.relative(rootPath, absPath).replace(/\\/g, '/'),
    dependencies: deps,
    devDependencies: {},
    frameworks,
    testCommand: 'mvn test',
    buildCommand: 'mvn package',
    issues: []
  };
}

function parseGradleManifest(absPath, rootPath) {
  const raw = safeReadManifest(absPath);
  if (!raw) return null;
  const deps = {};
  const rx = /(?:implementation|api|testImplementation|compileOnly)\s*(?:\(|\s)['"]([^'"()]+)['"]\)?/g;
  let m;
  while ((m = rx.exec(raw))) {
    const parts = m[1].split(':');
    const key = parts.length >= 2 ? `${parts[0]}:${parts[1]}` : m[1];
    deps[key] = parts[2] || '*';
  }
  const frameworks = [];
  if (/org\.springframework\.boot/i.test(raw)) frameworks.push({ name: 'Spring Boot', package: 'spring-boot', version: '' });
  return {
    ecosystem: 'java',
    packageManager: 'gradle',
    name: path.basename(path.dirname(absPath)),
    manifestFile: path.relative(rootPath, absPath).replace(/\\/g, '/'),
    dependencies: deps,
    devDependencies: {},
    frameworks,
    testCommand: 'gradle test',
    buildCommand: 'gradle build',
    issues: []
  };
}

function parseCargoToml(absPath, rootPath) {
  const raw = safeReadManifest(absPath);
  if (!raw) return null;
  const nameM = raw.match(/^\s*name\s*=\s*["']([^"']+)["']/m);
  const verM = raw.match(/^\s*version\s*=\s*["']([^"']+)["']/m);
  const deps = {};
  const depSection = raw.match(/\[dependencies\]([\s\S]*?)(?:\n\[|$)/);
  if (depSection) {
    for (const line of depSection[1].split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z0-9_-]+)\s*=\s*["']?([^"'\s{]+)/);
      if (m) deps[m[1]] = m[2];
    }
  }
  return {
    ecosystem: 'rust',
    packageManager: 'cargo',
    name: nameM ? nameM[1] : null,
    version: verM ? verM[1] : null,
    manifestFile: path.relative(rootPath, absPath).replace(/\\/g, '/'),
    dependencies: deps,
    devDependencies: {},
    frameworks: deps.actix_web || deps['actix-web'] ? [{ name: 'Actix Web', package: 'actix-web', version: '' }] : (deps.axum ? [{ name: 'Axum', package: 'axum', version: '' }] : []),
    testCommand: 'cargo test',
    buildCommand: 'cargo build',
    issues: []
  };
}

function parseGoMod(absPath, rootPath) {
  const raw = safeReadManifest(absPath);
  if (!raw) return null;
  const modM = raw.match(/^\s*module\s+([^\s]+)/m);
  const goVerM = raw.match(/^\s*go\s+([0-9.]+)/m);
  const deps = {};
  const singleRx = /^\s*(?:require\s+)?([a-z0-9._-]+\/[a-z0-9._/-]+)\s+(v[0-9.][^\s]*)/gm;
  let m;
  while ((m = singleRx.exec(raw))) {
    deps[m[1]] = m[2];
  }
  return {
    ecosystem: 'go',
    packageManager: 'go',
    name: modM ? modM[1] : null,
    runtimeVersion: goVerM ? `go ${goVerM[1]}` : null,
    manifestFile: path.relative(rootPath, absPath).replace(/\\/g, '/'),
    dependencies: deps,
    devDependencies: {},
    frameworks: Object.keys(deps).some(k => k.includes('gin-gonic/gin')) ? [{ name: 'Gin', package: 'gin-gonic/gin', version: '' }] : [],
    testCommand: 'go test ./...',
    buildCommand: 'go build ./...',
    issues: []
  };
}

function parseComposerJson(absPath, rootPath) {
  const raw = safeReadManifest(absPath);
  if (!raw) return null;
  try {
    const data = JSON.parse(raw);
    const deps = data.require && typeof data.require === 'object' ? { ...data.require } : {};
    const frameworks = [];
    if (deps['laravel/framework']) frameworks.push({ name: 'Laravel', package: 'laravel/framework', version: deps['laravel/framework'] });
    return {
      ecosystem: 'php',
      packageManager: 'composer',
      name: data.name || null,
      manifestFile: path.relative(rootPath, absPath).replace(/\\/g, '/'),
      dependencies: deps,
      devDependencies: data['require-dev'] || {},
      frameworks,
      testCommand: 'composer test',
      issues: []
    };
  } catch (_) {
    return null;
  }
}

function parseCsproj(absPath, rootPath) {
  const raw = safeReadManifest(absPath);
  if (!raw) return null;
  const tfM = raw.match(/<TargetFramework>\s*([^<\s]+)\s*<\/TargetFramework>/);
  const deps = {};
  const pkgRx = /<PackageReference\s+Include=["']([^"']+)["'](?:\s+Version=["']([^"']+)["'])?/gi;
  let m;
  while ((m = pkgRx.exec(raw))) {
    deps[m[1]] = m[2] || '*';
  }
  const frameworks = [];
  if (/Microsoft\.NET\.Sdk\.Web/i.test(raw)) frameworks.push({ name: 'ASP.NET Core', package: 'Microsoft.NET.Sdk.Web', version: '' });
  return {
    ecosystem: 'dotnet',
    packageManager: 'dotnet/nuget',
    name: path.basename(absPath, path.extname(absPath)),
    runtimeVersion: tfM ? tfM[1] : null,
    manifestFile: path.relative(rootPath, absPath).replace(/\\/g, '/'),
    dependencies: deps,
    devDependencies: {},
    frameworks,
    testCommand: 'dotnet test',
    buildCommand: 'dotnet build',
    issues: []
  };
}

/**
 * Analyze all project manifests discovered in a workspace root result.
 * @param {object} rootDiscovery
 */
function analyzeProjectManifests(rootDiscovery) {
  const rootPath = rootDiscovery.rootPath;
  const analyzedProjects = [];
  const internalPackageMap = new Map(); // packageName -> relDir
  const allFrameworks = new Map();
  const configurationIssues = [];

  for (const proj of rootDiscovery.projects || []) {
    const projectDir = proj.absDir;
    const manifests = [];

    const pkgPath = path.join(projectDir, 'package.json');
    if (fs.existsSync(pkgPath)) {
      const parsedPkg = parsePackageJson(pkgPath, rootPath);
      if (parsedPkg) {
        manifests.push(parsedPkg);
        if (parsedPkg.name) {
          internalPackageMap.set(parsedPkg.name, { relDir: proj.relDir, main: parsedPkg.main || 'index.js' });
        }
      }
    }

    const py = parsePythonManifests(projectDir, rootPath);
    if (py) manifests.push(py);

    for (const fileName of ['pom.xml', 'build.gradle', 'build.gradle.kts', 'Cargo.toml', 'go.mod', 'composer.json']) {
      const cand = path.join(projectDir, fileName);
      if (!fs.existsSync(cand)) continue;
      let parsed = null;
      if (fileName === 'pom.xml') parsed = parsePomXml(cand, rootPath);
      else if (fileName.startsWith('build.gradle')) parsed = parseGradleManifest(cand, rootPath);
      else if (fileName === 'Cargo.toml') parsed = parseCargoToml(cand, rootPath);
      else if (fileName === 'go.mod') parsed = parseGoMod(cand, rootPath);
      else if (fileName === 'composer.json') parsed = parseComposerJson(cand, rootPath);
      if (parsed) manifests.push(parsed);
    }

    for (const mRel of proj.manifests || []) {
      if (/\.csproj$/i.test(mRel)) {
        const parsedCs = parseCsproj(path.join(rootPath, mRel), rootPath);
        if (parsedCs) manifests.push(parsedCs);
      }
    }

    // Collect tsconfig / config metadata passively
    const tsconfigPath = path.join(projectDir, 'tsconfig.json');
    const jsconfigPath = path.join(projectDir, 'jsconfig.json');
    let tsconfigAliases = {};
    let tsconfigBaseUrl = null;
    for (const cfgFile of [tsconfigPath, jsconfigPath]) {
      const cfgRaw = safeReadManifest(cfgFile);
      if (cfgRaw) {
        try {
          const stripped = cfgRaw.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
          const cfgJson = JSON.parse(stripped);
          const co = cfgJson.compilerOptions || {};
          if (co.baseUrl) tsconfigBaseUrl = co.baseUrl;
          if (co.paths && typeof co.paths === 'object') {
            tsconfigAliases = { ...tsconfigAliases, ...co.paths };
          }
        } catch (_) {}
      }
    }

    for (const m of manifests) {
      for (const fw of m.frameworks || []) {
        allFrameworks.set(fw.name.toLowerCase(), fw);
      }
      if (Array.isArray(m.issues)) {
        configurationIssues.push(...m.issues.map(issue => ({ project: proj.relDir, issue })));
      }
    }

    // Detect missing test script when test files exist in this project
    const projFiles = (rootDiscovery.files || []).filter(f =>
      proj.relDir === '.' ? true : f.filePath.startsWith(`${proj.relDir}/`)
    );
    const hasTests = projFiles.some(f => f.isTest);
    const hasTestCmd = manifests.some(m => Boolean(m.testCommand));
    if (hasTests && manifests.length > 0 && !hasTestCmd) {
      configurationIssues.push({
        project: proj.relDir,
        issue: 'Test files were detected, but no test script/command is configured in the manifest.'
      });
    }

    analyzedProjects.push({
      relDir: proj.relDir,
      name: (manifests.find(m => m.name) || {}).name || proj.name,
      manifests,
      tsconfigBaseUrl,
      tsconfigAliases
    });
  }

  // Link workspace internal dependencies between packages
  const workspaceLinks = [];
  for (const p of analyzedProjects) {
    for (const m of p.manifests) {
      const combinedDeps = { ...(m.dependencies || {}), ...(m.devDependencies || {}) };
      for (const [depName, ver] of Object.entries(combinedDeps)) {
        if (internalPackageMap.has(depName) && internalPackageMap.get(depName).relDir !== p.relDir) {
          workspaceLinks.push({
            fromProject: p.relDir,
            toProject: internalPackageMap.get(depName).relDir,
            packageName: depName,
            versionSpec: ver
          });
        }
      }
    }
  }

  return {
    isMonorepo: analyzedProjects.length > 1 || analyzedProjects.some(p => p.manifests.some(m => m.workspacePatterns && m.workspacePatterns.length > 0)),
    projects: analyzedProjects,
    internalPackageMap,
    workspaceLinks,
    frameworks: Array.from(allFrameworks.values()),
    configurationIssues
  };
}

module.exports = {
  analyzeProjectManifests,
  KNOWN_FRAMEWORK_DEPS
};
