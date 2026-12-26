'use strict';

/**
 * Multi-Language Static Import, Export, Symbol & Alias Graph Analyzer for Laven Stage 07.
 * Never invents relationships when static syntax cannot resolve them.
 */

const path = require('path');
const { getLanguageAdapter } = require('./workspaceDiscovery');

function lineNumberAt(text, index) {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) line++;
  }
  return line;
}

function parseJsTsSemantics(filePath, content) {
  const symbols = [];
  const exportsList = [];
  const importsList = [];
  const jsxComponents = new Set();
  const seenSymbols = new Set();
  const seenImports = new Set();

  const addSymbol = (name, kind, line) => {
    if (!name || seenSymbols.has(`${kind}:${name}:${line}`)) return;
    seenSymbols.add(`${kind}:${name}:${line}`);
    symbols.push({ name, kind, line });
  };
  const addImport = (specifier, line, kind, extra = {}) => {
    const clean = String(specifier || '').trim();
    const key = `${kind}:${clean}:${line}`;
    if (!clean || seenImports.has(key)) return;
    seenImports.add(key);
    importsList.push({ specifier: clean, line, kind, ...extra });
  };

  let m;

  // Multi-line ES module import with `from '...'`
  const esFromRx = /\b(import|export)\s+([\s\S]*?)\bfrom\s*['"]([^'"]+)['"]/g;
  while ((m = esFromRx.exec(content))) {
    const stmt = m[1];
    const clause = m[2] || '';
    const spec = m[3];
    const line = lineNumberAt(content, m.index);
    const names = [];
    const braced = clause.match(/\{([^}]+)\}/);
    if (braced) {
      for (const part of braced[1].split(',')) {
        const clean = part.trim().split(/\s+as\s+/i)[0].replace(/^type\s+/i, '').trim();
        if (clean) names.push(clean);
      }
    }
    addImport(spec, line, stmt === 'export' ? 'reexport' : 'es_import', {
      importedNames: names.slice(0, 20)
    });
    if (stmt === 'export') {
      exportsList.push({ name: names.join(', ') || '*', kind: 'reexport', line });
    }
  }

  // Side-effect ES import: import './styles.css';
  const sideEffectImpRx = /(?:^|[;\r\n])\s*import\s+['"]([^'"]+)['"]/g;
  while ((m = sideEffectImpRx.exec(content))) {
    addImport(m[1], lineNumberAt(content, m.index), 'es_import');
  }

  // CommonJS require('...')
  const requireRx = /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  while ((m = requireRx.exec(content))) {
    addImport(m[1], lineNumberAt(content, m.index), 'require');
  }

  // Dynamic import('...') vs computed import(expr)
  const dynImportRx = /\bimport\s*\(\s*([^)]+?)\s*\)/g;
  while ((m = dynImportRx.exec(content))) {
    const inner = m[1].trim();
    const line = lineNumberAt(content, m.index);
    const literalM = inner.match(/^['"]([^'"]+)['"]$/);
    if (literalM) {
      addImport(literalM[1], line, 'dynamic_import');
    } else if (inner) {
      addImport(inner, line, 'dynamic_import', { isDynamicExpr: true });
    }
  }

  // Function, Class, Arrow/Const declarations, TypeScript interface/type
  const lines = content.split(/\r?\n/);
  const maxLines = Math.min(lines.length, 3000);
  for (let i = 0; i < maxLines; i++) {
    const lineNum = i + 1;
    const line = lines[i];

    let lm;
    const fnRx = /(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/g;
    while ((lm = fnRx.exec(line))) {
      addSymbol(lm[1], /^[A-Z]/.test(lm[1]) && /\.(?:jsx|tsx)$/.test(filePath) ? 'component' : 'function', lineNum);
      if (/^\s*export\b/.test(line)) exportsList.push({ name: lm[1], kind: /\bdefault\b/.test(line) ? 'default' : 'named', line: lineNum });
    }

    const clsRx = /(?:export\s+(?:default\s+)?)?class\s+([A-Za-z_$][\w$]*)\b/g;
    while ((lm = clsRx.exec(line))) {
      addSymbol(lm[1], 'class', lineNum);
      if (/^\s*export\b/.test(line)) exportsList.push({ name: lm[1], kind: /\bdefault\b/.test(line) ? 'default' : 'named', line: lineNum });
    }

    const tsTypeRx = /(?:export\s+)?(?:interface|type|enum)\s+([A-Za-z_$][\w$]*)\b/g;
    while ((lm = tsTypeRx.exec(line))) {
      addSymbol(lm[1], 'type', lineNum);
      if (/^\s*export\b/.test(line)) exportsList.push({ name: lm[1], kind: 'named', line: lineNum });
    }

    const varFnRx = /^\s*(export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)/;
    const vfm = line.match(varFnRx);
    if (vfm) {
      const name = vfm[2];
      const isReactComp = /^[A-Z]/.test(name) && /\.(?:jsx|tsx|js)$/.test(filePath);
      addSymbol(name, isReactComp ? 'component' : 'function', lineNum);
      if (vfm[1]) exportsList.push({ name, kind: 'named', line: lineNum });
    }

    const expDefaultRx = /^\s*export\s+default\s+([A-Za-z_$][\w$]*|function\s+([A-Za-z_$][\w$]*)|class\s+([A-Za-z_$][\w$]*))?/;
    const edm = line.match(expDefaultRx);
    if (edm) {
      exportsList.push({ name: edm[2] || edm[3] || edm[1] || 'default', kind: 'default', line: lineNum });
    }

    const expNamedRx = /^\s*export\s+\{([^}]+)\}(?!\s*from\b)/;
    const enm = line.match(expNamedRx);
    if (enm) {
      enm[1].split(',').forEach(part => {
        const clean = part.trim().split(/\s+as\s+/i).pop().trim();
        if (clean) exportsList.push({ name: clean, kind: 'named', line: lineNum });
      });
    }

    const cjsPropRx = /^\s*(?:module\.)?exports\.([A-Za-z_$][\w$]*)\s*=/;
    const cpm = line.match(cjsPropRx);
    if (cpm) {
      addSymbol(cpm[1], 'export', lineNum);
      exportsList.push({ name: cpm[1], kind: 'commonjs', line: lineNum });
    }

    if (/^\s*module\.exports\s*=\s*\{/.test(line)) {
      exportsList.push({ name: 'module.exports', kind: 'commonjs', line: lineNum });
    } else {
      const cjsObjRx = /^\s*module\.exports\s*=\s*([A-Za-z_$][\w$]*)\b/;
      const com = line.match(cjsObjRx);
      if (com) exportsList.push({ name: com[1], kind: 'commonjs', line: lineNum });
    }

    // JSX component usages: <Sidebar ... /> or <Navbar>
    const jsxRx = /<([A-Z][A-Za-z0-9_]*)(?=[\s/>])/g;
    while ((lm = jsxRx.exec(line))) {
      jsxComponents.add(lm[1]);
    }
  }

  // Extract keys inside inline `module.exports = { a, b }` blocks
  const cjsBlockM = content.match(/module\.exports\s*=\s*\{([\s\S]{1,1200}?)\}/);
  if (cjsBlockM) {
    const line = lineNumberAt(content, cjsBlockM.index);
    for (const part of cjsBlockM[1].split(',')) {
      const k = part.trim().split(':')[0].trim();
      if (/^[A-Za-z_$][\w$]*$/.test(k)) {
        exportsList.push({ name: k, kind: 'commonjs', line });
      }
    }
  }

  return {
    filePath,
    language: /\.(?:ts|tsx|mts|cts)$/i.test(filePath) ? 'typescript' : 'javascript',
    capability: getLanguageAdapter(/\.(?:ts|tsx|mts|cts)$/i.test(filePath) ? 'typescript' : 'javascript').capability,
    symbols: symbols.slice(0, 120),
    exports: exportsList.slice(0, 80),
    imports: importsList.slice(0, 120),
    jsxComponents: Array.from(jsxComponents).slice(0, 60),
    parseWarnings: []
  };
}

function parsePythonSemantics(filePath, content) {
  const symbols = [];
  const exportsList = [];
  const importsList = [];
  const lines = content.split(/\r?\n/);
  const maxLines = Math.min(lines.length, 3000);

  for (let i = 0; i < maxLines; i++) {
    const lineNum = i + 1;
    const line = lines[i];

    const defM = line.match(/^(\s*)(?:async\s+)?def\s+([A-Za-z_][\w]*)\s*\(/);
    if (defM) {
      const isTop = defM[1].length === 0;
      symbols.push({ name: defM[2], kind: isTop ? 'function' : 'method', line: lineNum });
      if (isTop && !defM[2].startsWith('_')) {
        exportsList.push({ name: defM[2], kind: 'python_module_member', line: lineNum });
      }
    }

    const clsM = line.match(/^class\s+([A-Za-z_][\w]*)\b/);
    if (clsM) {
      symbols.push({ name: clsM[1], kind: 'class', line: lineNum });
      exportsList.push({ name: clsM[1], kind: 'python_module_member', line: lineNum });
    }

    const fromM = line.match(/^\s*from\s+([.\w]+)\s+import\s+(.+)/);
    if (fromM) {
      const names = fromM[2].split(',').map(s => s.trim().split(/\s+as\s+/i)[0].trim()).filter(Boolean);
      importsList.push({ specifier: fromM[1], line: lineNum, kind: 'py_from', importedNames: names.slice(0, 20) });
      continue;
    }

    const impM = line.match(/^\s*import\s+([A-Za-z0-9_.,\s]+)/);
    if (impM) {
      for (const part of impM[1].split(',')) {
        const clean = part.trim().split(/\s+as\s+/i)[0].trim();
        if (clean) importsList.push({ specifier: clean, line: lineNum, kind: 'py_import' });
      }
    }
  }

  return {
    filePath,
    language: 'python',
    capability: getLanguageAdapter('python').capability,
    symbols: symbols.slice(0, 120),
    exports: exportsList.slice(0, 80),
    imports: importsList.slice(0, 120),
    jsxComponents: [],
    parseWarnings: []
  };
}

function parseBasicEcosystemSemantics(filePath, content, language) {
  const symbols = [];
  const exportsList = [];
  const importsList = [];
  const lines = content.split(/\r?\n/);
  const maxLines = Math.min(lines.length, 2500);

  for (let i = 0; i < maxLines; i++) {
    const lineNum = i + 1;
    const line = lines[i];

    if (language === 'java' || language === 'kotlin') {
      const imp = line.match(/^\s*import\s+(?:static\s+)?([A-Za-z0-9_.*]+)\s*;?/);
      if (imp) importsList.push({ specifier: imp[1], line: lineNum, kind: 'java_import' });
      const cls = line.match(/\b(public\s+)?(?:abstract\s+|final\s+)?(?:class|interface|enum|record)\s+([A-Za-z_][\w]*)/);
      if (cls) {
        symbols.push({ name: cls[2], kind: 'class', line: lineNum });
        if (cls[1]) exportsList.push({ name: cls[2], kind: 'public_type', line: lineNum });
      }
    } else if (language === 'go') {
      const singleImp = line.match(/^\s*import\s+"([^"]+)"/);
      if (singleImp) importsList.push({ specifier: singleImp[1], line: lineNum, kind: 'go_import' });
      else if (/^\s*"([^"]+)"/.test(line) && i > 0) {
        const qm = line.match(/^\s*(?:[A-Za-z0-9_.]+\s+)?"([^"]+)"/);
        if (qm) importsList.push({ specifier: qm[1], line: lineNum, kind: 'go_import' });
      }
      const fnM = line.match(/^\s*func\s+(?:\([^)]+\)\s*)?([A-Za-z_][\w]*)\s*\(/);
      if (fnM) {
        symbols.push({ name: fnM[1], kind: 'function', line: lineNum });
        if (/^[A-Z]/.test(fnM[1])) exportsList.push({ name: fnM[1], kind: 'go_exported', line: lineNum });
      }
      const stM = line.match(/^\s*type\s+([A-Za-z_][\w]*)\s+(?:struct|interface)\b/);
      if (stM) symbols.push({ name: stM[1], kind: 'type', line: lineNum });
    } else if (language === 'rust') {
      const useM = line.match(/^\s*(?:pub\s+)?use\s+([A-Za-z0-9_:{}*,\s]+);/);
      if (useM) importsList.push({ specifier: useM[1].trim(), line: lineNum, kind: 'rust_use' });
      const modM = line.match(/^\s*(?:pub\s+)?mod\s+([A-Za-z_][\w]*)\s*;/);
      if (modM) importsList.push({ specifier: `./${modM[1]}`, line: lineNum, kind: 'rust_mod' });
      const fnM = line.match(/^\s*(?:pub\s+)?(?:async\s+)?fn\s+([A-Za-z_][\w]*)\s*\(/);
      if (fnM) symbols.push({ name: fnM[1], kind: 'function', line: lineNum });
      const stM = line.match(/^\s*(?:pub\s+)?(?:struct|enum|trait)\s+([A-Za-z_][\w]*)/);
      if (stM) symbols.push({ name: stM[1], kind: 'type', line: lineNum });
    } else if (language === 'c' || language === 'cpp') {
      const incM = line.match(/^\s*#include\s+([<"'][^>"']+[>"'])/);
      if (incM) {
        const raw = incM[1];
        const clean = raw.slice(1, -1);
        importsList.push({ specifier: clean, line: lineNum, kind: raw.startsWith('"') ? 'c_local_include' : 'c_sys_include' });
      }
      const clsM = line.match(/^\s*(?:class|struct)\s+([A-Za-z_][\w]*)\s*[{:]/);
      if (clsM) symbols.push({ name: clsM[1], kind: 'class', line: lineNum });
    } else if (language === 'csharp') {
      const usingM = line.match(/^\s*using\s+([A-Za-z0-9_.]+)\s*;/);
      if (usingM) importsList.push({ specifier: usingM[1], line: lineNum, kind: 'csharp_using' });
      const clsM = line.match(/\b(?:public|internal|private)?\s*(?:class|interface|record|struct)\s+([A-Za-z_][\w]*)/);
      if (clsM) symbols.push({ name: clsM[1], kind: 'class', line: lineNum });
    } else if (language === 'php') {
      const useM = line.match(/^\s*use\s+([A-Za-z0-9_\\]+)(?:\s+as\s+[A-Za-z_][\w]*)?\s*;/);
      if (useM) importsList.push({ specifier: useM[1], line: lineNum, kind: 'php_use' });
      const reqM = line.match(/\b(?:require|require_once|include|include_once)\s*\(?\s*['"]([^'"]+)['"]/);
      if (reqM) importsList.push({ specifier: reqM[1], line: lineNum, kind: 'php_require' });
      const clsM = line.match(/\b(?:class|interface|trait)\s+([A-Za-z_][\w]*)/);
      if (clsM) symbols.push({ name: clsM[1], kind: 'class', line: lineNum });
      const fnM = line.match(/\bfunction\s+([A-Za-z_][\w]*)\s*\(/);
      if (fnM) symbols.push({ name: fnM[1], kind: 'function', line: lineNum });
    } else if (language === 'ruby') {
      const reqM = line.match(/^\s*require(?:_relative)?\s+['"]([^'"]+)['"]/);
      if (reqM) importsList.push({ specifier: reqM[1], line: lineNum, kind: 'ruby_require' });
      const clsM = line.match(/^\s*(?:class|module)\s+([A-Za-z_:][\w:]*)/);
      if (clsM) symbols.push({ name: clsM[1], kind: 'class', line: lineNum });
    }
  }

  return {
    filePath,
    language,
    capability: getLanguageAdapter(language).capability,
    symbols: symbols.slice(0, 100),
    exports: exportsList.slice(0, 60),
    imports: importsList.slice(0, 100),
    jsxComponents: [],
    parseWarnings: []
  };
}

function parseFileSemantics(filePath, content, language) {
  if (!content || typeof content !== 'string') {
    return {
      filePath,
      language,
      capability: getLanguageAdapter(language).capability,
      symbols: [],
      exports: [],
      imports: [],
      jsxComponents: [],
      parseWarnings: []
    };
  }
  if (language === 'javascript' || language === 'typescript') {
    return parseJsTsSemantics(filePath, content);
  }
  if (language === 'python') {
    return parsePythonSemantics(filePath, content);
  }
  if (['java', 'kotlin', 'go', 'rust', 'c', 'cpp', 'csharp', 'php', 'ruby'].includes(language)) {
    return parseBasicEcosystemSemantics(filePath, content, language);
  }
  return {
    filePath,
    language,
    capability: getLanguageAdapter(language).capability,
    symbols: [],
    exports: [],
    imports: [],
    jsxComponents: [],
    parseWarnings: []
  };
}

function tryResolveCandidate(normalizedBase, allFilesSet) {
  const clean = normalizedBase.replace(/\\/g, '/').replace(/^\/+/, '');
  const candidates = [
    clean,
    `${clean}.js`, `${clean}.cjs`, `${clean}.mjs`, `${clean}.jsx`,
    `${clean}.ts`, `${clean}.tsx`, `${clean}.mts`, `${clean}.cts`,
    `${clean}.py`, `${clean}.go`, `${clean}.rs`, `${clean}.php`, `${clean}.rb`,
    `${clean}/index.js`, `${clean}/index.jsx`, `${clean}/index.ts`, `${clean}/index.tsx`,
    `${clean}/__init__.py`, `${clean}/mod.rs`
  ];
  for (const cand of candidates) {
    if (allFilesSet.has(cand)) return cand;
  }
  return null;
}

function resolveImportTarget(fromFile, impObj, manifestAnalysis, allFilesSet) {
  const spec = impObj.specifier;
  if (!spec || impObj.isDynamicExpr) {
    return { resolvedFile: null, externalPackage: null, unresolvedReason: impObj.isDynamicExpr ? 'dynamic_expression' : 'empty_specifier' };
  }

  const fromNorm = fromFile.replace(/\\/g, '/');
  const fromDir = path.posix.dirname(fromNorm);

  // 1. JS/TS/C/Rust relative imports
  if (spec.startsWith('./') || spec.startsWith('../') || spec === '.' || spec === '..') {
    const joined = path.posix.normalize(path.posix.join(fromDir, spec));
    const hit = tryResolveCandidate(joined, allFilesSet);
    if (hit) return { resolvedFile: hit, method: 'relative_path', confidence: 0.98 };
    return { resolvedFile: null, unresolvedReason: 'missing_local_target' };
  }

  // 2. Python relative imports (.utils, ..core.db)
  if (impObj.kind === 'py_from' && spec.startsWith('.')) {
    const dotsMatch = spec.match(/^(\.+)(.*)$/);
    if (dotsMatch) {
      const upLevels = dotsMatch[1].length - 1;
      let baseDir = fromDir;
      for (let i = 0; i < upLevels; i++) baseDir = path.posix.dirname(baseDir);
      const restPath = dotsMatch[2].replace(/\./g, '/');
      const target = restPath ? path.posix.join(baseDir, restPath) : baseDir;
      const hit = tryResolveCandidate(target === '.' ? '__init__.py' : target, allFilesSet);
      if (hit) return { resolvedFile: hit, method: 'python_relative_import', confidence: 0.95 };
      return { resolvedFile: null, unresolvedReason: 'missing_python_module' };
    }
  }

  // 3. C/C++ local #include "foo.h"
  if (impObj.kind === 'c_local_include') {
    const joined = path.posix.normalize(path.posix.join(fromDir, spec));
    const hit = allFilesSet.has(joined) ? joined : (allFilesSet.has(spec) ? spec : null);
    if (hit) return { resolvedFile: hit, method: 'c_local_include', confidence: 0.95 };
    return { resolvedFile: null, unresolvedReason: 'missing_header' };
  }

  // 4. tsconfig.json / jsconfig.json alias paths
  for (const proj of (manifestAnalysis && manifestAnalysis.projects) || []) {
    const projPrefix = proj.relDir === '.' ? '' : `${proj.relDir}/`;
    if (projPrefix && !fromNorm.startsWith(projPrefix)) continue;

    for (const [aliasPattern, targets] of Object.entries(proj.tsconfigAliases || {})) {
      if (!Array.isArray(targets) || targets.length === 0) continue;
      const starIdx = aliasPattern.indexOf('*');
      if (starIdx !== -1) {
        const prefix = aliasPattern.slice(0, starIdx);
        const suffix = aliasPattern.slice(starIdx + 1);
        if (spec.startsWith(prefix) && spec.endsWith(suffix)) {
          const captured = spec.slice(prefix.length, spec.length - suffix.length);
          for (const tgt of targets) {
            const replaced = String(tgt).replace('*', captured).replace(/^\.\//, '');
            const fullRel = proj.tsconfigBaseUrl
              ? path.posix.normalize(path.posix.join(projPrefix, proj.tsconfigBaseUrl, replaced))
              : path.posix.normalize(path.posix.join(projPrefix, replaced));
            const hit = tryResolveCandidate(fullRel, allFilesSet);
            if (hit) return { resolvedFile: hit, method: 'tsconfig_alias', confidence: 0.95 };
          }
          return { resolvedFile: null, unresolvedReason: 'missing_aliased_target' };
        }
      } else if (spec === aliasPattern) {
        for (const tgt of targets) {
          const replaced = String(tgt).replace(/^\.\//, '');
          const fullRel = path.posix.normalize(path.posix.join(projPrefix, replaced));
          const hit = tryResolveCandidate(fullRel, allFilesSet);
          if (hit) return { resolvedFile: hit, method: 'tsconfig_alias', confidence: 0.95 };
        }
      }
    }

    // baseUrl bare import fallback if configured
    if (proj.tsconfigBaseUrl) {
      const cand = path.posix.normalize(path.posix.join(projPrefix, proj.tsconfigBaseUrl, spec));
      const hit = tryResolveCandidate(cand, allFilesSet);
      if (hit) return { resolvedFile: hit, method: 'tsconfig_baseurl', confidence: 0.9 };
    }
  }

  // 5. Monorepo workspace package reference
  if (manifestAnalysis && manifestAnalysis.internalPackageMap) {
    for (const [pkgName, pkgMeta] of manifestAnalysis.internalPackageMap.entries()) {
      if (spec === pkgName || spec.startsWith(`${pkgName}/`)) {
        const sub = spec === pkgName ? (pkgMeta.main || 'index.js').replace(/^\.\//, '') : spec.slice(pkgName.length + 1);
        const base = pkgMeta.relDir === '.' ? sub : path.posix.join(pkgMeta.relDir, sub);
        const hit = tryResolveCandidate(base, allFilesSet) ||
          tryResolveCandidate(pkgMeta.relDir === '.' ? 'src/index' : path.posix.join(pkgMeta.relDir, 'src/index'), allFilesSet);
        if (hit) return { resolvedFile: hit, method: 'workspace_package', confidence: 0.92 };
        return { resolvedFile: null, externalPackage: pkgName, unresolvedReason: 'workspace_package_entry_not_found' };
      }
    }
  }

  // 6. Same-workspace Python absolute module reference (e.g. `from app.services import auth`)
  if ((impObj.kind === 'py_from' || impObj.kind === 'py_import') && !spec.startsWith('.')) {
    const asPath = spec.replace(/\./g, '/');
    const hit = tryResolveCandidate(asPath, allFilesSet);
    if (hit) return { resolvedFile: hit, method: 'python_module_path', confidence: 0.88 };
  }

  // 7. External package / stdlib reference
  const rootPkgName = spec.startsWith('@')
    ? spec.split('/').slice(0, 2).join('/')
    : spec.split(/[/:]/)[0];
  return { resolvedFile: null, externalPackage: rootPkgName, method: 'external_package', confidence: 0.9 };
}

function findCircularDependencies(adjMap) {
  const visited = new Set();
  const stack = new Set();
  const trail = [];
  const cycles = [];
  const seenSignatures = new Set();

  const dfs = (node) => {
    if (cycles.length >= 25) return;
    visited.add(node);
    stack.add(node);
    trail.push(node);

    const neighbors = adjMap.get(node) || [];
    for (const next of neighbors) {
      if (!visited.has(next)) {
        dfs(next);
      } else if (stack.has(next)) {
        const startIdx = trail.indexOf(next);
        if (startIdx !== -1) {
          const cycle = trail.slice(startIdx).concat(next);
          const minNode = cycle.slice(0, -1).slice().sort()[0];
          const minIdx = cycle.indexOf(minNode);
          const canonical = cycle.slice(minIdx, -1).concat(cycle.slice(0, minIdx)).join('->');
          if (!seenSignatures.has(canonical)) {
            seenSignatures.add(canonical);
            cycles.push(cycle);
          }
        }
      }
    }

    trail.pop();
    stack.delete(node);
  };

  for (const node of Array.from(adjMap.keys()).sort()) {
    if (!visited.has(node)) {
      dfs(node);
    }
  }
  return cycles;
}

/**
 * Build complete import, export, package-usage, circular, and unresolved dependency graph.
 */
function buildImportExportGraph(parsedFilesMap, manifestAnalysis, allFilesSet) {
  const edges = [];
  const unresolvedReferences = [];
  const adjacency = new Map(); // file -> Set<file>
  const reverseAdjacency = new Map(); // file -> Set<file>
  const packageUsages = new Map(); // pkgName -> Set<file>

  for (const filePath of allFilesSet) {
    adjacency.set(filePath, new Set());
    reverseAdjacency.set(filePath, new Set());
  }

  for (const sem of parsedFilesMap.values()) {
    const fromFile = sem.filePath;
    for (const imp of sem.imports || []) {
      const res = resolveImportTarget(fromFile, imp, manifestAnalysis, allFilesSet);
      if (res.resolvedFile) {
        const target = res.resolvedFile;
        edges.push({
          from: fromFile,
          to: target,
          type: imp.kind === 'reexport' ? 'reexport' : (imp.kind === 'dynamic_import' ? 'dynamic_import' : 'import'),
          specifier: imp.specifier,
          line: imp.line,
          method: res.method,
          confidence: res.confidence
        });
        if (target !== fromFile) {
          if (!adjacency.has(fromFile)) adjacency.set(fromFile, new Set());
          if (!reverseAdjacency.has(target)) reverseAdjacency.set(target, new Set());
          adjacency.get(fromFile).add(target);
          reverseAdjacency.get(target).add(fromFile);
        }
      } else if (res.externalPackage) {
        if (!packageUsages.has(res.externalPackage)) {
          packageUsages.set(res.externalPackage, new Set());
        }
        packageUsages.get(res.externalPackage).add(fromFile);
        edges.push({
          from: fromFile,
          toPackage: res.externalPackage,
          type: 'package_import',
          specifier: imp.specifier,
          line: imp.line,
          method: res.method || 'external_package',
          confidence: res.confidence || 0.9
        });
      } else if (res.unresolvedReason) {
        unresolvedReferences.push({
          fromFile,
          specifier: imp.specifier,
          line: imp.line,
          kind: imp.kind,
          reason: res.unresolvedReason
        });
      }
    }
  }

  const adjArrayMap = new Map();
  for (const [k, setVal] of adjacency.entries()) {
    adjArrayMap.set(k, Array.from(setVal).sort());
  }
  const circularDependencies = findCircularDependencies(adjArrayMap);

  return {
    edges,
    adjacency,
    reverseAdjacency,
    packageUsages,
    unresolvedReferences,
    circularDependencies
  };
}

module.exports = {
  parseFileSemantics,
  buildImportExportGraph,
  resolveImportTarget,
  findCircularDependencies
};
