'use strict';

/**
 * Stage 08 Bug Understanding & Symptom Parser.
 * Extracts structured problem descriptions, expected vs actual behavior,
 * error messages, stack frames, reproduction steps, conditions, mentioned
 * files/symbols/endpoints, and essential missing-context clarification flags.
 */

const { redactSecretsFromString } = require('../taskPersistence');

const FILE_PATH_RX = /\b((?:[\w.-]+[\\/])*[\w.-]+\.(?:js|cjs|mjs|jsx|ts|tsx|py|java|go|rs|php|cs|c|cpp|h|json|html|css|sql))\b/gi;
const ENDPOINT_RX = /(?:^|[\s`"'(])(\/(?:api|v\d+|auth|users|orders|items|health|graphql)[\w/:.-]*)/gi;
const ERROR_LINE_RX = /\b([A-Za-z]*(?:Error|Exception|Failure|Fault))\s*:\s*([^\r\n]+)/g;
const NODE_STACK_RX = /^\s*at\s+(?:([A-Za-z0-9_$.<>]+)\s+\()?((?:[A-Za-z]:)?[^():\r\n]+?\.(?:js|cjs|mjs|jsx|ts|tsx)):(\d+)(?::(\d+))?\)?/gm;
const PY_STACK_RX = /^\s*File\s+"([^"]+\.py)",\s+line\s+(\d+)(?:,\s+in\s+([A-Za-z0-9_<>]+))?/gm;
const GENERIC_LOC_RX = /\b((?:[\w.-]+[\\/])*[\w.-]+\.(?:js|cjs|mjs|jsx|ts|tsx|py|java|go|rs|php)):(\d+)\b/g;

function normalizeRelCandidate(rawPath) {
  return String(rawPath || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '');
}

function parseStackFrames(text) {
  const frames = [];
  const seen = new Set();
  const add = (file, line, column, fnName, runtime) => {
    const cleanFile = normalizeRelCandidate(file);
    const key = `${cleanFile}:${line}:${fnName || ''}`;
    if (!cleanFile || seen.has(key)) return;
    seen.add(key);
    frames.push({
      file: cleanFile,
      line: Number(line) || null,
      column: column ? Number(column) : null,
      functionName: fnName || null,
      runtime
    });
  };

  let m;
  while ((m = NODE_STACK_RX.exec(text))) {
    add(m[2], m[3], m[4], m[1], 'node');
  }
  while ((m = PY_STACK_RX.exec(text))) {
    add(m[1], m[2], null, m[3], 'python');
  }
  while ((m = GENERIC_LOC_RX.exec(text))) {
    add(m[1], m[2], null, null, 'generic');
  }
  return frames;
}

function extractClause(text, patterns) {
  for (const rx of patterns) {
    const m = text.match(rx);
    if (m && m[1] && m[1].trim().length >= 3) {
      return m[1].trim();
    }
  }
  return null;
}

function extractConditions(text) {
  const conditions = [];
  const condRx = /\b(?:when|if|whenever|after|before|during|under|with)\s+([^.,;\r\n]{4,80})/gi;
  let m;
  while ((m = condRx.exec(text))) {
    const cand = m[1].trim();
    if (!conditions.includes(cand)) conditions.push(cand);
    if (conditions.length >= 6) break;
  }
  return conditions;
}

function extractReproductionSteps(text) {
  const steps = [];
  const lines = String(text || '').split(/\r?\n/);
  for (const line of lines) {
    const numbered = line.match(/^\s*(?:\d+[.)]|[-*])\s+(.+)/);
    if (numbered && numbered[1].trim().length >= 4) {
      steps.push(numbered[1].trim());
    }
  }
  if (steps.length === 0) {
    const reproM = text.match(/(?:steps?\s+to\s+reproduce|repro(?:duction)?)\s*:\s*([^\r\n]+(?:\r?\n[^\r\n]+){0,3})/i);
    if (reproM && reproM[1]) {
      reproM[1]
        .split(/\s*(?:->|;|then|\r?\n)\s*/i)
        .map(s => s.trim())
        .filter(Boolean)
        .forEach(s => steps.push(s));
    }
  }
  return steps.slice(0, 8);
}

/**
 * Parse natural-language bug report, optional stack trace, or command failure context.
 * @param {string} userInput
 * @param {object} [options]
 */
function parseBugReport(userInput, options = {}) {
  const raw = redactSecretsFromString(String(userInput || '').trim());
  const failureOutput = redactSecretsFromString(String(options.failureOutput || '').trim());
  const combined = [raw, failureOutput].filter(Boolean).join('\n');

  const stackFrames = parseStackFrames(combined);
  const errorMessages = [];
  let em;
  while ((em = ERROR_LINE_RX.exec(combined))) {
    errorMessages.push({
      type: em[1],
      message: em[2].trim(),
      raw: `${em[1]}: ${em[2].trim()}`
    });
    if (errorMessages.length >= 8) break;
  }

  const httpErrM = combined.match(/\bHTTP\s+(4\d{2}|5\d{2})\b[^\r\n]*/i);
  if (httpErrM) {
    errorMessages.push({ type: 'HTTPError', message: httpErrM[0].trim(), raw: httpErrM[0].trim() });
  }

  const expectedBehavior = extractClause(raw, [
    /\bexpected(?:\s+behavior)?\s*[:=-]\s*([^\r\n]+)/i,
    /\bshould\s+([^.,;\r\n]{4,100})/i,
    /\bsupposed\s+to\s+([^.,;\r\n]{4,100})/i
  ]);

  const actualBehavior = extractClause(combined, [
    /\bactual(?:\s+behavior)?\s*[:=-]\s*([^\r\n]+)/i,
    /\binstead(?:\s+of\s+[^,]+)?[,]?\s*(?:it\s+)?([^\r\n.;]{4,120})/i,
    /\bactually\s+([^\r\n.;]{4,120})/i,
    /\b(?:returns?|throws?|fails?\s+with|crashes?\s+with|outputs?)\s+([^\r\n;]{4,120})/i
  ]) || (errorMessages[0] ? errorMessages[0].raw : null);

  const mentionedFiles = [];
  const seenFiles = new Set();
  let fm;
  while ((fm = FILE_PATH_RX.exec(combined))) {
    const clean = normalizeRelCandidate(fm[1]);
    if (clean && !seenFiles.has(clean)) {
      seenFiles.add(clean);
      mentionedFiles.push(clean);
    }
  }
  const atFileRx = /@((?:[\w.-]+[\\/])*[\w.-]+)/g;
  let am;
  while ((am = atFileRx.exec(combined))) {
    const clean = normalizeRelCandidate(am[1]);
    if (clean && !seenFiles.has(clean)) {
      seenFiles.add(clean);
      mentionedFiles.push(clean);
    }
  }
  for (const fr of stackFrames) {
    if (fr.file && !seenFiles.has(fr.file)) {
      seenFiles.add(fr.file);
      mentionedFiles.push(fr.file);
    }
  }

  const mentionedEndpoints = [];
  let ep;
  while ((ep = ENDPOINT_RX.exec(combined))) {
    const val = ep[1].trim();
    if (val && !mentionedEndpoints.includes(val)) mentionedEndpoints.push(val);
  }

  // Extract backticked or camelCase/snake_case symbols (excluding filenames/stopwords)
  const stopWords = new Set([
    'find', 'investigate', 'root', 'cause', 'this', 'that', 'with', 'from',
    'error', 'errors', 'bug', 'bugs', 'issue', 'issues', 'why', 'what', 'when',
    'expected', 'actual', 'behavior', 'please', 'explain', 'trace', 'project', 'code'
  ]);
  const mentionedSymbols = [];
  const seenSyms = new Set();
  const btRx = /`([A-Za-z_$][\w$.]{1,60})`/g;
  let bm;
  while ((bm = btRx.exec(combined))) {
    const sym = bm[1].trim();
    if (sym && !seenFiles.has(sym) && !seenSyms.has(sym)) {
      seenSyms.add(sym);
      mentionedSymbols.push(sym);
    }
  }
  for (const fr of stackFrames) {
    if (fr.functionName && !seenSyms.has(fr.functionName) && !/^Object\./.test(fr.functionName)) {
      seenSyms.add(fr.functionName);
      mentionedSymbols.push(fr.functionName);
    }
  }

  const featureKeywords = raw
    .toLowerCase()
    .split(/[^a-z0-9_]+/)
    .filter(w => w.length >= 3 && !stopWords.has(w))
    .slice(0, 12);

  const conditions = extractConditions(combined);
  const reproductionSteps = extractReproductionSteps(combined);

  // Ask clarification ONLY when user gave essentially zero concrete target, symptom, error, or feature
  const genericBugOnly = /^(?:please\s+)?(?:find|investigate|debug|check|fix)\s+(?:and\s+(?:investigate|fix)\s+)?(?:the\s+|this\s+|a\s+)?(?:root\s+cause\s+of\s+)?(?:this\s+)?bugs?[.!?]*$/i.test(raw);
  const missingEssentialInfo = (
    errorMessages.length === 0 &&
    stackFrames.length === 0 &&
    mentionedFiles.length === 0 &&
    mentionedSymbols.length === 0 &&
    mentionedEndpoints.length === 0 &&
    conditions.length === 0 &&
    reproductionSteps.length === 0 &&
    featureKeywords.length === 0
  ) || (genericBugOnly && !failureOutput && options.requireContextOnGeneric === true);

  return {
    problemDescription: raw.split(/\r?\n/)[0] || raw,
    rawPrompt: raw,
    expectedBehavior,
    actualBehavior,
    errorMessages,
    stackFrames,
    reproductionSteps,
    conditions,
    mentionedFiles,
    mentionedSymbols,
    mentionedEndpoints,
    featureKeywords,
    missingEssentialInfo,
    clarificationQuestion: missingEssentialInfo
      ? 'Which feature, file, error message, or unexpected behavior would you like me to investigate?'
      : null
  };
}

module.exports = {
  parseBugReport,
  parseStackFrames
};
