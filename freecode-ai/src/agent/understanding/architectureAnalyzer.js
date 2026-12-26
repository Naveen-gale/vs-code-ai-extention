'use strict';

/**
 * Evidence-Based Architecture, Auth, DB & Frontend-to-Backend API Flow Discovery
 * for Laven Stage 07. Never performs live HTTP calls or executes application code.
 */

const path = require('path');

function lineAt(content, index) {
  let line = 1;
  for (let i = 0; i < index && i < content.length; i++) {
    if (content.charCodeAt(i) === 10) line++;
  }
  return line;
}

function normalizeRoutePath(rawPath) {
  const clean = String(rawPath || '').trim().split('?')[0];
  if (!clean) return '/';
  return clean.startsWith('/') ? clean : `/${clean}`;
}

function routesMatch(clientPath, backendPath) {
  const c = normalizeRoutePath(clientPath).toLowerCase().replace(/\/+$/, '') || '/';
  const b = normalizeRoutePath(backendPath).toLowerCase().replace(/\/+$/, '') || '/';
  if (c === b) return { matched: true, inferred: false, confidence: 0.98 };
  // Parameterized route segment match (e.g. /api/users/123 matches /api/users/:id or /api/users/${id})
  const cSegs = c.split('/').filter(Boolean);
  const bSegs = b.split('/').filter(Boolean);
  if (cSegs.length === bSegs.length && cSegs.length > 0) {
    let segMatch = true;
    for (let i = 0; i < cSegs.length; i++) {
      const bs = bSegs[i];
      const cs = cSegs[i];
      if (bs === cs) continue;
      if (bs.startsWith(':') || /^\{.+\}$/.test(bs) || cs.includes('${')) continue;
      segMatch = false;
      break;
    }
    if (segMatch) return { matched: true, inferred: true, confidence: 0.86 };
  }
  // Suffix path match when router is mounted under a prefix (e.g. client /api/auth/login -> router /login)
  if (b !== '/' && bSegs.length >= 1 && c.endsWith(b)) {
    return { matched: true, inferred: true, confidence: 0.72 };
  }
  return { matched: false, inferred: false, confidence: 0 };
}

function extractFileApiAndSignals(filePath, content, language) {
  const signals = {
    filePath,
    entrySignals: [],
    routes: [],
    routerMounts: [],
    httpCalls: [],
    dbAccess: [],
    authSignals: [],
    websocketSignals: [],
    graphqlSignals: [],
    envVarKeys: []
  };

  if (!content || typeof content !== 'string') return signals;
  let m;

  // 1. Entry point evidence
  const entryPatterns = [
    { rx: /\b(?:app|server)\.listen\s*\(/g, reason: 'HTTP server listen()' },
    { rx: /\bcreateRoot\s*\(|ReactDOM\.render\s*\(/g, reason: 'React DOM mount' },
    { rx: /if\s+__name__\s*==\s*['"]__main__['"]\s*:/g, reason: 'Python __main__ block' },
    { rx: /\b(?:FastAPI|Flask)\s*\(/g, reason: 'Python web app initialization' },
    { rx: /@SpringBootApplication\b/g, reason: 'Spring Boot entry annotation' },
    { rx: /\bpublic\s+static\s+void\s+main\s*\(/g, reason: 'Java main()' },
    { rx: /^\s*func\s+main\s*\(\s*\)/gm, reason: 'Go main()' },
    { rx: /^\s*fn\s+main\s*\(\s*\)/gm, reason: 'Rust main()' },
    { rx: /\bfunction\s+activate\s*\(/g, reason: 'VS Code extension activate()' }
  ];
  for (const pat of entryPatterns) {
    if ((m = pat.rx.exec(content))) {
      signals.entrySignals.push({ line: lineAt(content, m.index), reason: pat.reason });
    }
  }
  if (path.basename(filePath).toLowerCase() === 'index.html') {
    const srcM = content.match(/<script[^>]+src=["']([^"']+)["']/i);
    if (srcM) signals.entrySignals.push({ line: lineAt(content, srcM.index), reason: `HTML module script ${srcM[1]}` });
  }

  // 2. Backend HTTP routes (Express/Fastify/Koa, Next.js API routes, Python FastAPI/Flask, Spring, Laravel)
  if (language === 'javascript' || language === 'typescript') {
    const expressRx = /\b([A-Za-z_$][\w$]*)\.(get|post|put|patch|delete|all)\s*\(\s*['"`]([^'"`]+)['"`]\s*(?:,\s*([^)]*))?/g;
    while ((m = expressRx.exec(content))) {
      const targetVar = m[1].toLowerCase();
      // Distinguish route registration from axios/http client get/post calls
      if (['axios', 'http', 'https', 'client', 'apiclient', 'request'].includes(targetVar)) continue;
      if (/\b(?:app|router|fastify|server|api|v1|v2)\b/i.test(targetVar) || m[3].startsWith('/')) {
        const handlerArgs = (m[4] || '').trim();
        if (handlerArgs || m[3].startsWith('/')) {
          const line = lineAt(content, m.index);
          signals.routes.push({
            method: m[2].toUpperCase(),
            path: normalizeRoutePath(m[3]),
            handler: handlerArgs.split(',')[0].trim() || null,
            framework: 'express/router',
            filePath,
            line
          });
        }
      }
    }

    const mountRx = /\b(?:app|router)\.use\s*\(\s*['"`]([^'"`]+)['"`]\s*,\s*([A-Za-z_$][\w$]*)/g;
    while ((m = mountRx.exec(content))) {
      signals.routerMounts.push({
        prefix: normalizeRoutePath(m[1]),
        routerIdentifier: m[2],
        filePath,
        line: lineAt(content, m.index)
      });
    }

    // Next.js App Router (`export async function GET/POST...`) or Pages API (`pages/api/...`)
    const norm = filePath.replace(/\\/g, '/');
    const nextAppM = norm.match(/(?:^|\/)app(\/api\/.*)\/route\.[jt]sx?$/i);
    if (nextAppM) {
      const methodRx = /export\s+(?:async\s+)?function\s+(GET|POST|PUT|PATCH|DELETE)\b/g;
      while ((m = methodRx.exec(content))) {
        signals.routes.push({
          method: m[1],
          path: normalizeRoutePath(nextAppM[1]),
          handler: m[1],
          framework: 'nextjs-app-router',
          filePath,
          line: lineAt(content, m.index)
        });
      }
    } else {
      const nextPagesM = norm.match(/(?:^|\/)pages(\/api\/.*)\.[jt]sx?$/i);
      if (nextPagesM) {
        signals.routes.push({
          method: 'ALL',
          path: normalizeRoutePath(nextPagesM[1].replace(/\/index$/i, '')),
          handler: 'default',
          framework: 'nextjs-pages-api',
          filePath,
          line: 1
        });
      }
    }

    // Frontend HTTP calls (fetch / axios / apiClient)
    const fetchRx = /\bfetch\s*\(\s*(?:['"`]([^'"`]+)['"`]|`([^`]+)`)/g;
    while ((m = fetchRx.exec(content))) {
      const url = (m[1] || m[2] || '').trim();
      if (url) {
        signals.httpCalls.push({
          client: 'fetch',
          method: 'FETCH',
          path: url,
          filePath,
          line: lineAt(content, m.index)
        });
      }
    }

    const axiosRx = /\b(axios|api|apiClient|httpClient)\.(get|post|put|patch|delete|request)\s*\(\s*(?:['"`]([^'"`]+)['"`]|`([^`]+)`)/g;
    while ((m = axiosRx.exec(content))) {
      const url = (m[3] || m[4] || '').trim();
      if (url) {
        signals.httpCalls.push({
          client: m[1],
          method: m[2].toUpperCase(),
          path: url,
          filePath,
          line: lineAt(content, m.index)
        });
      }
    }
  } else if (language === 'python') {
    const pyRouteRx = /@(?:[A-Za-z_][\w]*)\.(get|post|put|patch|delete|route)\s*\(\s*['"]([^'"]+)['"]/g;
    while ((m = pyRouteRx.exec(content))) {
      signals.routes.push({
        method: m[1].toUpperCase(),
        path: normalizeRoutePath(m[2]),
        handler: null,
        framework: 'python-web',
        filePath,
        line: lineAt(content, m.index)
      });
    }
  } else if (language === 'java') {
    const springRx = /@(GetMapping|PostMapping|PutMapping|DeleteMapping|PatchMapping|RequestMapping)\s*\(\s*(?:value\s*=\s*)?['"]([^'"]+)['"]/g;
    while ((m = springRx.exec(content))) {
      const meth = m[1].replace('Mapping', '').toUpperCase();
      signals.routes.push({
        method: meth === 'REQUEST' ? 'ANY' : meth,
        path: normalizeRoutePath(m[2]),
        handler: null,
        framework: 'spring-mvc',
        filePath,
        line: lineAt(content, m.index)
      });
    }
  }

  // 3. Database / ORM signals
  const dbRx = /\b(mongoose\.model|mongoose\.connect|new\s+PrismaClient|prisma\.[A-Za-z_]\w*|sequelize\.define|createConnection|createPool|new\s+Pool|sqlite3\.Database|Database\(|create_engine|SQLAlchemy|session\.query|\.findOne\(|\.findMany\(|\.findById\(|SELECT\s+[\w*,.\s]+\s+FROM\b|INSERT\s+INTO\b)/g;
  while ((m = dbRx.exec(content))) {
    signals.dbAccess.push({
      pattern: m[1],
      filePath,
      line: lineAt(content, m.index)
    });
    if (signals.dbAccess.length >= 20) break;
  }

  // 4. Authentication & Authorization signals
  const authRx = /\b(jsonwebtoken|jwt\.verify|jwt\.sign|passport\.authenticate|bcrypt|argon2|oauth|verifyToken|requireAuth|authMiddleware|req\.headers\.authorization|login_required|get_current_user|AuthProvider|useAuth)\b/gi;
  while ((m = authRx.exec(content))) {
    signals.authSignals.push({
      indicator: m[1],
      filePath,
      line: lineAt(content, m.index)
    });
    if (signals.authSignals.length >= 15) break;
  }

  // 5. WebSocket & GraphQL
  const wsRx = /\b(WebSocketServer|new\s+WebSocket|socket\.io|io\.on\(\s*['"]connection['"]|ws\.on\()/g;
  while ((m = wsRx.exec(content))) {
    signals.websocketSignals.push({ indicator: m[1], filePath, line: lineAt(content, m.index) });
  }
  const gqlRx = /\b(ApolloServer|gql`|type\s+Query\b|type\s+Mutation\b|buildSchema\()/g;
  while ((m = gqlRx.exec(content))) {
    signals.graphqlSignals.push({ indicator: m[1], filePath, line: lineAt(content, m.index) });
  }

  // 6. Environment variable key names only (NEVER values)
  const envKeySet = new Set();
  const envPatterns = [
    /process\.env\.([A-Z][A-Z0-9_]*)/g,
    /import\.meta\.env\.([A-Z][A-Z0-9_]*)/g,
    /os\.(?:environ\.get|getenv)\(\s*['"]([A-Z][A-Z0-9_]*)['"]/g
  ];
  for (const erx of envPatterns) {
    while ((m = erx.exec(content))) {
      const keyName = m[1];
      if (!envKeySet.has(keyName)) {
        envKeySet.add(keyName);
        signals.envVarKeys.push({ name: keyName, filePath, line: lineAt(content, m.index) });
      }
    }
  }

  return signals;
}

function classifyFileRoles(fileMeta, sem, sig, manifestAnalysis) {
  const roles = new Set();
  const evidence = [];
  const lower = fileMeta.filePath.toLowerCase();

  if (fileMeta.isTest) {
    roles.add('test');
    evidence.push('Matches test file path/naming');
  }
  if (fileMeta.isManifest) {
    roles.add('configuration');
    evidence.push('Project/build manifest file');
  }

  const isManifestEntry = (manifestAnalysis && manifestAnalysis.projects || []).some(p =>
    (p.manifests || []).some(m => {
      const mainClean = m.main ? m.main.replace(/^\.\//, '') : '';
      return mainClean && (fileMeta.filePath === mainClean || fileMeta.filePath === `${p.relDir}/${mainClean}`);
    })
  );
  if (isManifestEntry || (sig && sig.entrySignals.length > 0)) {
    roles.add('entry_point');
    if (isManifestEntry) evidence.push('Declared as manifest entry point');
    if (sig && sig.entrySignals.length > 0) evidence.push(sig.entrySignals[0].reason);
  }

  if (sig && sig.routes.length > 0) {
    roles.add('backend_route');
    evidence.push(`Defines ${sig.routes.length} HTTP endpoint(s)`);
  }
  if (sig && sig.httpCalls.length > 0) {
    roles.add('api_client');
    evidence.push(`Issues ${sig.httpCalls.length} HTTP call(s)`);
  }
  if (sem && sem.symbols.some(s => s.kind === 'component')) {
    roles.add('frontend_component');
    evidence.push('Defines React/UI component(s)');
  }
  if (sig && sig.dbAccess.length > 0) {
    roles.add('data_access');
    evidence.push(`Database/ORM pattern (${sig.dbAccess[0].pattern})`);
  }
  if (sig && sig.authSignals.length > 0) {
    roles.add('authentication');
    evidence.push(`Authentication logic (${sig.authSignals[0].indicator})`);
  }
  if (/\b(?:req|request)\b[\s\S]{0,60}\b(?:res|response)\b[\s\S]{0,80}\bnext\s*\(/i.test(sem ? '' : '') ||
      (sem && sem.symbols.some(s => /middleware/i.test(s.name))) ||
      (sig && sig.routerMounts.length > 0)) {
    roles.add('middleware_or_router');
  }
  if ((sem && sem.symbols.some(s => /service/i.test(s.name))) ||
      (/services?\//i.test(lower) && sem && sem.exports.length > 0)) {
    roles.add('service');
    evidence.push('Exports domain service logic');
  }
  if ((sem && sem.symbols.some(s => /controller/i.test(s.name))) ||
      (/controllers?\//i.test(lower) && sem && sem.exports.length > 0)) {
    roles.add('controller');
    evidence.push('Exports request controller handlers');
  }

  if (roles.size === 0 && sem && sem.exports.length > 0) {
    roles.add('module');
  }

  return {
    roles: Array.from(roles),
    evidence
  };
}

function collectReachableFiles(startFile, adjacency, maxHops = 3) {
  const visited = new Set([startFile]);
  const queue = [{ file: startFile, depth: 0 }];
  const ordered = [];
  while (queue.length > 0) {
    const cur = queue.shift();
    if (cur.depth > 0) ordered.push(cur.file);
    if (cur.depth >= maxHops) continue;
    const nexts = adjacency.get(cur.file);
    if (!nexts) continue;
    for (const nxt of nexts) {
      if (!visited.has(nxt)) {
        visited.add(nxt);
        queue.push({ file: nxt, depth: cur.depth + 1 });
      }
    }
  }
  return ordered;
}

function analyzeArchitectureAndFlows({
  discoveredFiles,
  parsedFilesMap,
  fileSignalsMap,
  dependencyGraph,
  manifestAnalysis
}) {
  const entryPoints = [];
  const layers = {
    entryPoints: [],
    frontendComponents: [],
    apiClients: [],
    backendRoutes: [],
    controllers: [],
    services: [],
    dataAccess: [],
    authModules: [],
    middlewareOrRouters: [],
    tests: [],
    configs: []
  };

  const fileRolesMap = new Map();
  for (const fileMeta of discoveredFiles) {
    const sem = parsedFilesMap.get(fileMeta.filePath) || null;
    const sig = fileSignalsMap.get(fileMeta.filePath) || null;
    const roleInfo = classifyFileRoles(fileMeta, sem, sig, manifestAnalysis);
    fileRolesMap.set(fileMeta.filePath, roleInfo);

    if (roleInfo.roles.includes('entry_point')) {
      entryPoints.push({ filePath: fileMeta.filePath, evidence: roleInfo.evidence });
      layers.entryPoints.push(fileMeta.filePath);
    }
    if (roleInfo.roles.includes('frontend_component')) layers.frontendComponents.push(fileMeta.filePath);
    if (roleInfo.roles.includes('api_client')) layers.apiClients.push(fileMeta.filePath);
    if (roleInfo.roles.includes('backend_route')) layers.backendRoutes.push(fileMeta.filePath);
    if (roleInfo.roles.includes('controller')) layers.controllers.push(fileMeta.filePath);
    if (roleInfo.roles.includes('service')) layers.services.push(fileMeta.filePath);
    if (roleInfo.roles.includes('data_access')) layers.dataAccess.push(fileMeta.filePath);
    if (roleInfo.roles.includes('authentication')) layers.authModules.push(fileMeta.filePath);
    if (roleInfo.roles.includes('middleware_or_router')) layers.middlewareOrRouters.push(fileMeta.filePath);
    if (roleInfo.roles.includes('test')) layers.tests.push(fileMeta.filePath);
    if (roleInfo.roles.includes('configuration')) layers.configs.push(fileMeta.filePath);
  }

  // Collect all backend routes, HTTP client calls, env vars, DB accesses, GraphQL & WebSocket
  const allRoutes = [];
  const allHttpCalls = [];
  const allEnvVars = [];
  const allDbAccess = [];
  const allAuthSignals = [];
  const routerMounts = [];

  for (const sig of fileSignalsMap.values()) {
    allRoutes.push(...sig.routes);
    allHttpCalls.push(...sig.httpCalls);
    allEnvVars.push(...sig.envVarKeys);
    allDbAccess.push(...sig.dbAccess);
    allAuthSignals.push(...sig.authSignals);
    routerMounts.push(...sig.routerMounts);
  }

  // Build effective mounted prefixes if an entry/app file mounts a route file via import + router.use('/api/...', routerVar)
  const mountedPrefixByFile = new Map();
  for (const mount of routerMounts) {
    const appEdges = dependencyGraph.edges.filter(e => e.from === mount.filePath && e.to);
    for (const edge of appEdges) {
      const targetLower = edge.to.toLowerCase();
      const idLower = mount.routerIdentifier.toLowerCase().replace(/router|routes/gi, '');
      if (idLower && targetLower.includes(idLower)) {
        mountedPrefixByFile.set(edge.to, mount.prefix);
      }
    }
  }

  // Build Frontend -> API Client -> Backend Route -> Controller -> Service -> Database chains
  const apiFlows = [];
  for (const route of allRoutes) {
    const mountedPrefix = mountedPrefixByFile.get(route.filePath) || '';
    const effectiveRoutePath = mountedPrefix && !route.path.startsWith(mountedPrefix)
      ? normalizeRoutePath(`${mountedPrefix.replace(/\/$/, '')}${route.path}`)
      : route.path;

    const matchingCallers = [];
    for (const call of allHttpCalls) {
      const m1 = routesMatch(call.path, effectiveRoutePath);
      const m2 = !m1.matched && mountedPrefix ? routesMatch(call.path, route.path) : { matched: false };
      const best = m1.matched ? m1 : m2;
      if (best.matched) {
        const clientComponents = Array.from(dependencyGraph.reverseAdjacency.get(call.filePath) || [])
          .filter(caller => (fileRolesMap.get(caller)?.roles || []).includes('frontend_component'));
        matchingCallers.push({
          apiClientFile: call.filePath,
          line: call.line,
          method: call.method,
          calledPath: call.path,
          frontendComponents: clientComponents,
          inferred: best.inferred,
          confidence: best.confidence
        });
      }
    }

    // Trace static downstream dependencies from the route file to controller -> service -> data_access
    const downstream = collectReachableFiles(route.filePath, dependencyGraph.adjacency, 3);
    const downstreamControllers = downstream.filter(f => (fileRolesMap.get(f)?.roles || []).includes('controller'));
    const downstreamServices = downstream.filter(f => (fileRolesMap.get(f)?.roles || []).includes('service'));
    const downstreamDb = downstream.filter(f => (fileRolesMap.get(f)?.roles || []).includes('data_access'));

    apiFlows.push({
      endpoint: effectiveRoutePath,
      rawRoutePath: route.path,
      method: route.method,
      framework: route.framework,
      routeFile: route.filePath,
      routeLine: route.line,
      handler: route.handler,
      mountedPrefix: mountedPrefix || null,
      callers: matchingCallers,
      controllers: downstreamControllers,
      services: downstreamServices,
      dataAccess: downstreamDb,
      status: matchingCallers.length > 0 && (downstreamServices.length > 0 || downstreamDb.length > 0)
        ? 'complete_flow'
        : (matchingCallers.length > 0 || downstreamControllers.length > 0 || downstreamServices.length > 0 || downstreamDb.length > 0
          ? 'partial_flow'
          : 'backend_only')
    });
  }

  // Evidence-backed Architecture Patterns (NEVER inferred solely from folder names)
  const patterns = [];
  if (manifestAnalysis.isMonorepo && manifestAnalysis.workspaceLinks.length > 0) {
    patterns.push({
      name: 'Monorepo Modular Workspace',
      confidence: 0.95,
      status: 'confirmed',
      evidence: manifestAnalysis.workspaceLinks.map(l => `${l.fromProject} depends on internal package ${l.packageName} (${l.toProject})`)
    });
  }
  if (layers.backendRoutes.length > 0 && (layers.frontendComponents.length > 0 || layers.apiClients.length > 0)) {
    patterns.push({
      name: 'Full-Stack Client-Server Architecture',
      confidence: apiFlows.some(f => f.callers.length > 0) ? 0.94 : 0.78,
      status: apiFlows.some(f => f.callers.length > 0) ? 'confirmed' : 'inferred',
      evidence: [
        `Backend routes in ${layers.backendRoutes.slice(0, 3).join(', ')}`,
        `Frontend modules in ${(layers.frontendComponents.length > 0 ? layers.frontendComponents : layers.apiClients).slice(0, 3).join(', ')}`
      ]
    });
  }
  if ((layers.controllers.length > 0 && layers.services.length > 0) ||
      apiFlows.some(f => f.controllers.length > 0 && (f.services.length > 0 || f.dataAccess.length > 0))) {
    patterns.push({
      name: 'Layered Architecture (Routes/Controllers -> Services -> Data)',
      confidence: 0.9,
      status: 'confirmed',
      evidence: [
        layers.controllers[0] ? `Controller: ${layers.controllers[0]}` : null,
        layers.services[0] ? `Service: ${layers.services[0]}` : null,
        layers.dataAccess[0] ? `Data access: ${layers.dataAccess[0]}` : null
      ].filter(Boolean)
    });
  }
  if (manifestAnalysis.frameworks.some(f => f.name === 'VS Code Extension')) {
    patterns.push({
      name: 'VS Code Extension Architecture',
      confidence: 0.96,
      status: 'confirmed',
      evidence: ['package.json engines.vscode & activate() entry point']
    });
  }

  return {
    entryPoints,
    layers,
    patterns,
    routes: allRoutes,
    httpCalls: allHttpCalls,
    apiFlows,
    dbAccess: allDbAccess,
    authSignals: allAuthSignals,
    envVarKeys: allEnvVars,
    fileRolesMap
  };
}

module.exports = {
  extractFileApiAndSignals,
  analyzeArchitectureAndFlows,
  routesMatch
};
