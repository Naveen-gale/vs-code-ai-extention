'use strict';

/**
 * Stage 08 Root Cause Analysis, Evidence Collector, Impact Analyzer & Reporter.
 * Produces structured, beginner-friendly, source-evidence-backed RCA reports
 * and distinguishes confirmed root causes from hypotheses and unverified leads.
 */

const path = require('path');
const { redactSecretsFromString } = require('../taskPersistence');

const ConfidenceLevel = Object.freeze({
  CONFIRMED_ROOT_CAUSE: 'confirmed_root_cause',
  STRONGLY_SUPPORTED: 'strongly_supported_hypothesis',
  CONTRIBUTING_FACTOR: 'possible_contributing_factor',
  UNVERIFIED_SUSPICION: 'unverified_suspicion',
  INSUFFICIENT_EVIDENCE: 'insufficient_evidence'
});

function findEnclosingSymbol(lines, targetLine) {
  for (let i = Math.min(targetLine - 1, lines.length - 1); i >= 0; i--) {
    const line = lines[i];
    const m = line.match(/(?:async\s+)?(?:function\s+([A-Za-z_$][\w$]*)|def\s+([A-Za-z_][\w]*)|class\s+([A-Za-z_$][\w$]*)|(?:const|let|var|exports\.)\s*([A-Za-z_$][\w$]*)\s*=)/);
    if (m) return m[1] || m[2] || m[3] || m[4];
  }
  return 'module_scope';
}

function sliceExcerpt(lines, startLine, endLine) {
  const from = Math.max(1, startLine);
  const to = Math.min(lines.length, endLine);
  const out = [];
  for (let ln = from; ln <= to; ln++) {
    out.push(`${ln}: ${lines[ln - 1]}`);
  }
  return redactSecretsFromString(out.join('\n'));
}

function detectStaticDefects(parsedBug, traceResult) {
  const evidence = [];
  const hypotheses = [];
  const fileByPath = new Map((traceResult.inspectedFiles || []).map(f => [f.filePath, f]));
  const combinedBugText = `${parsedBug.rawPrompt || ''} ${parsedBug.actualBehavior || ''} ${(parsedBug.errorMessages || []).map(e => e.raw).join(' ')}`.toLowerCase();

  // 1. Direct stack-frame localization against inspected source lines
  for (const frame of parsedBug.stackFrames || []) {
    const matched = (traceResult.inspectedFiles || []).find(f => f.filePath === frame.file || f.filePath.endsWith(`/${frame.file}`) || frame.file.endsWith(`/${f.filePath}`));
    if (!matched || !frame.line) continue;
    const lines = matched.content.split(/\r?\n/);
    if (frame.line <= lines.length) {
      const sym = frame.functionName || findEnclosingSymbol(lines, frame.line);
      evidence.push({
        filePath: matched.filePath,
        symbolName: sym,
        startLine: Math.max(1, frame.line - 1),
        endLine: Math.min(lines.length, frame.line + 1),
        excerpt: sliceExcerpt(lines, frame.line - 1, frame.line + 1),
        explanation: `Stack trace points directly to ${sym} at line ${frame.line}: "${lines[frame.line - 1].trim()}".`,
        contribution: 'Direct runtime failure site reported by stack trace.',
        evidenceType: 'stack_frame',
        confidence: ConfidenceLevel.CONFIRMED_ROOT_CAUSE
      });
    }
  }

  // 2. Scan each inspected file for concrete defect mechanisms correlated with symptoms
  for (const file of traceResult.inspectedFiles || []) {
    const lines = String(file.content || '').split(/\r?\n/);
    const signals = traceResult.fileSignals && traceResult.fileSignals.get(file.filePath);

    for (let i = 0; i < lines.length; i++) {
      const lineNum = i + 1;
      const line = lines[i];

      // 2a. Division by zero or unguarded denominator
      if (/\breturn\s+[\w.]+\s*\/\s*([A-Za-z_][\w.]*)/.test(line) && !/===\s*0|!==\s*0|==\s*0|!=\s*0/.test(lines.slice(Math.max(0, i - 3), i + 1).join('\n'))) {
        if (/zero|divide|zerodivision|infinity|nan/i.test(combinedBugText) || evidence.some(e => e.filePath === file.filePath)) {
          const denom = line.match(/\/\s*([A-Za-z_][\w.]*)/)[1];
          const sym = findEnclosingSymbol(lines, lineNum);
          evidence.push({
            filePath: file.filePath,
            symbolName: sym,
            startLine: Math.max(1, lineNum - 1),
            endLine: Math.min(lines.length, lineNum + 1),
            excerpt: sliceExcerpt(lines, lineNum - 1, lineNum + 1),
            explanation: `Function \`${sym}\` divides by \`${denom}\` on line ${lineNum} without validating whether \`${denom}\` is zero.`,
            contribution: `Passing \`0\` for \`${denom}\` triggers runtime failure (e.g. ZeroDivisionError / Infinity).`,
            evidenceType: 'unguarded_division',
            confidence: /zerodivision|divide/i.test(combinedBugText) ? ConfidenceLevel.CONFIRMED_ROOT_CAUSE : ConfidenceLevel.STRONGLY_SUPPORTED
          });
        }
      }

      // 2b. Semantic operator bug (e.g. add() doing subtraction)
      const addSigM = line.match(/(?:function|def)\s+(add|sum|total)\s*\(\s*([A-Za-z_]\w*)\s*,\s*([A-Za-z_]\w*)/);
      if (addSigM && i + 1 < lines.length && lines[i + 1].includes(`return ${addSigM[2]} - ${addSigM[3]}`)) {
        evidence.push({
          filePath: file.filePath,
          symbolName: addSigM[1],
          startLine: lineNum,
          endLine: lineNum + 1,
          excerpt: sliceExcerpt(lines, lineNum, lineNum + 1),
          explanation: `Function \`${addSigM[1]}\` subtracts \`${addSigM[3]}\` from \`${addSigM[2]}\` (\`-\`) instead of adding (\`+\`).`,
          contribution: 'Directly produces wrong arithmetic output matching unexpected addition behavior.',
          evidenceType: 'inverted_operator',
          confidence: ConfidenceLevel.CONFIRMED_ROOT_CAUSE
        });
      }

      // 2c. Nullable property / TypeError dereference (e.g. return user.role / res.data.id when null/undefined possible)
      if (/cannot\s+read\s+propert|undefined|null|none|attributeerror/i.test(combinedBugText)) {
        const derefM = line.match(/\b([A-Za-z_]\w*)\.([A-Za-z_]\w+)/);
        const contextPrev = lines.slice(Math.max(0, i - 3), i + 1).join('\n');
        if (
          derefM &&
          !/^(?:console|Math|Object|Array|JSON|Promise|process|path|fs|exports|module|req|res|this)$/.test(derefM[1]) &&
          /\breturn\b|\bconst\b|\blet\b/.test(line) &&
          !/if\s*\(\s*!?\s*\w+|\?\./.test(contextPrev) &&
          /find|get|lookup|fetch|load|parse|user|auth|token|session|data|item|result/i.test(derefM[1] + line)
        ) {
          const sym = findEnclosingSymbol(lines, lineNum);
          hypotheses.push({
            filePath: file.filePath,
            symbolName: sym,
            startLine: Math.max(1, lineNum - 1),
            endLine: Math.min(lines.length, lineNum + 1),
            excerpt: sliceExcerpt(lines, lineNum - 1, lineNum + 1),
            explanation: `Reads \`${derefM[1]}.${derefM[2]}\` inside \`${sym}\` without a null/undefined check on \`${derefM[1]}\`.`,
            contribution: `If \`${derefM[1]}\` resolves to null/undefined, line ${lineNum} throws a TypeError/AttributeError.`,
            evidenceType: 'unguarded_null_deref',
            confidence: ConfidenceLevel.STRONGLY_SUPPORTED
          });
        }
      }

      // 2d. Async call missing await on service/repo inside async function
      const asyncBody = lines.slice(Math.max(0, i - 5), i + 1).join('\n');
      if (/\basync\b/.test(asyncBody) && /\b(?:const|let|return)\s+[A-Za-z_]\w*\s*=?\s*(?:find|get|fetch|load|verify|save|create|update|query|authenticate)\w*\(/.test(line) && !/\bawait\b/.test(line) && !/function\s+|def\s+/.test(line)) {
        const sym = findEnclosingSymbol(lines, lineNum);
        hypotheses.push({
          filePath: file.filePath,
          symbolName: sym,
          startLine: Math.max(1, lineNum - 1),
          endLine: Math.min(lines.length, lineNum + 1),
          excerpt: sliceExcerpt(lines, lineNum - 1, lineNum + 1),
          explanation: `Inside async \`${sym}\`, asynchronous/data call on line ${lineNum} lacks \`await\`.`,
          contribution: 'Assigns a pending Promise instead of the resolved value, causing downstream property/truthiness bugs.',
          evidenceType: 'missing_await',
          confidence: ConfidenceLevel.STRONGLY_SUPPORTED
        });
      }

      // 2e. Silent empty catch or ignored error
      if (/catch\s*\([^)]*\)\s*\{\s*\}/.test(line) || (/catch\s*\([^)]*\)\s*\{\s*$/.test(line) && i + 1 < lines.length && /^\s*\}\s*$/.test(lines[i + 1]))) {
        const sym = findEnclosingSymbol(lines, lineNum);
        hypotheses.push({
          filePath: file.filePath,
          symbolName: sym,
          startLine: lineNum,
          endLine: Math.min(lines.length, lineNum + 1),
          excerpt: sliceExcerpt(lines, lineNum, lineNum + 1),
          explanation: `Empty \`catch\` block in \`${sym}\` silently swallows thrown exceptions.`,
          contribution: 'Masks underlying failure and allows execution to continue with invalid state.',
          evidenceType: 'swallowed_exception',
          confidence: ConfidenceLevel.CONTRIBUTING_FACTOR
        });
      }
    }

    // Also attach structural signal count from executionTracer if relevant
    if (signals && signals.configDeps.length > 0 && /env|config|secret|url|undefined|missing/i.test(combinedBugText)) {
      const dep = signals.configDeps[0];
      hypotheses.push({
        filePath: file.filePath,
        symbolName: dep.key,
        startLine: dep.line,
        endLine: dep.line,
        excerpt: sliceExcerpt(lines, dep.line, dep.line),
        explanation: `Reads environment configuration \`${dep.key}\` without revealing any value.`,
        contribution: `If \`${dep.key}\` is unset in runtime environment, dependent behavior fails unless a safe fallback exists.`,
        evidenceType: 'env_dependency',
        confidence: ConfidenceLevel.CONTRIBUTING_FACTOR
      });
    }
  }

  // 3. Unresolved local imports from Stage 07 graph
  for (const unres of traceResult.unresolvedReferences || []) {
    if (unres.reason === 'missing_local_target' && fileByPath.has(unres.fromFile)) {
      const lines = fileByPath.get(unres.fromFile).content.split(/\r?\n/);
      evidence.push({
        filePath: unres.fromFile,
        symbolName: findEnclosingSymbol(lines, unres.line || 1),
        startLine: unres.line || 1,
        endLine: unres.line || 1,
        excerpt: sliceExcerpt(lines, unres.line || 1, unres.line || 1),
        explanation: `Imports missing local module \`${unres.specifier}\` at line ${unres.line || 1}.`,
        contribution: 'Module resolution fails at startup/runtime (MODULE_NOT_FOUND).',
        evidenceType: 'missing_local_import',
        confidence: /cannot find module|module_not_found|import/i.test(combinedBugText)
          ? ConfidenceLevel.CONFIRMED_ROOT_CAUSE
          : ConfidenceLevel.STRONGLY_SUPPORTED
      });
    }
  }

  // 4. API endpoint caller vs backend route mismatch from Stage 07
  if (traceResult.analysis && traceResult.analysis.architecture) {
    const arch = traceResult.analysis.architecture;
    const unmatchedCalls = (arch.httpCalls || []).filter(call =>
      !(arch.apiFlows || []).some(flow => flow.callers.some(c => c.apiClientFile === call.filePath && c.line === call.line))
    );
    for (const call of unmatchedCalls) {
      if (fileByPath.has(call.filePath) && (/404|endpoint|api|route|fetch|axios|request|fail/i.test(combinedBugText) || call.path.startsWith('/api'))) {
        const lines = fileByPath.get(call.filePath).content.split(/\r?\n/);
        hypotheses.push({
          filePath: call.filePath,
          symbolName: findEnclosingSymbol(lines, call.line),
          startLine: call.line,
          endLine: call.line,
          excerpt: sliceExcerpt(lines, call.line, call.line),
          explanation: `Frontend HTTP caller requests \`${call.method} ${call.path}\`, which has no matching backend route handler in indexed API routes.`,
          contribution: 'Causes HTTP 404 / failed API integration across frontend-backend boundary.',
          evidenceType: 'unmatched_api_route',
          confidence: ConfidenceLevel.STRONGLY_SUPPORTED
        });
      }
    }
  }

  return {
    evidence,
    hypotheses
  };
}

function buildImpactAnalysis(traceResult, rootFiles) {
  const analysis = traceResult.analysis;
  const kg = analysis && analysis.knowledgeGraph;
  const directlyAffected = Array.from(new Set(rootFiles));
  const indirectSet = new Set();
  const testsSet = new Map();

  if (kg) {
    for (const f of directlyAffected) {
      for (const dep of kg.getImpactRadius(f, 3)) {
        if (!directlyAffected.includes(dep.filePath)) {
          indirectSet.add(dep.filePath);
        }
      }
      for (const t of kg.findTestsForFile(f)) {
        testsSet.set(t.filePath, t);
      }
    }
  }

  const allInspectedPaths = (traceResult.inspectedFiles || []).map(f => f.filePath);
  const existingTests = Array.from(testsSet.values());
  const missingTests = [];
  for (const f of directlyAffected) {
    const covered = existingTests.some(t => t.filePath.toLowerCase().includes(path.posix.basename(f, path.posix.extname(f)).toLowerCase()) || t.confidence >= 0.85);
    if (!covered && !/\.test\.|\.spec\./i.test(f)) {
      missingTests.push(`No automated test directly imports or covers \`${f}\`.`);
    }
  }

  const regressions = [];
  if (indirectSet.size > 0) {
    regressions.push(`Changing ${directlyAffected.join(', ')} affects ${indirectSet.size} dependent module(s): ${Array.from(indirectSet).slice(0, 6).join(', ')}.`);
  }
  if ((traceResult.circularDependencies || []).length > 0) {
    regressions.push(`Circular module dependencies present (${traceResult.circularDependencies.length} cycle(s)) — initialization order changes can break callers.`);
  }

  return {
    directlyAffectedFiles: directlyAffected.length > 0 ? directlyAffected : allInspectedPaths.slice(0, 3),
    indirectlyAffectedModules: Array.from(indirectSet).slice(0, 15),
    relatedFeatures: (analysis && analysis.architecture && analysis.architecture.patterns || []).map(p => p.name),
    existingTests,
    missingTests,
    potentialRegressions: regressions
  };
}

function buildInvestigationReport(reportData) {
  const {
    bugSummary,
    expectedVsActual,
    reproductionConditions,
    executionPath,
    affectedFiles,
    rootCause,
    evidenceItems,
    confidenceLevel,
    uncertainties,
    impact,
    proposedFix,
    regressionTestPlan,
    interrupted,
    llmSynthesis
  } = reportData;

  const lines = [
    '## Stage 08 Bug Investigation & Root Cause Report',
    '',
    '### 1. Bug Summary',
    `- ${redactSecretsFromString(bugSummary)}`,
    '',
    '### 2. Expected vs Actual Behavior',
    `- **Expected:** ${redactSecretsFromString(expectedVsActual.expected || 'Not specified in bug report (assumed normal error-free execution).')}`,
    `- **Actual:** ${redactSecretsFromString(expectedVsActual.actual || 'Unexpected failure or incorrect result observed.')}`,
    '',
    '### 3. Reproduction Conditions',
    ...(reproductionConditions.length > 0
      ? reproductionConditions.map(c => `- ${redactSecretsFromString(c)}`)
      : ['- Explicit reproduction steps were not supplied; analysis is based on source inspection.']),
    '',
    '### 4. Execution Path',
    ...(executionPath.length > 0
      ? executionPath.map(step => `- **${step.direction}** (\`hop ${step.hop}\`): \`${step.filePath}\` — ${redactSecretsFromString(step.relation || '')}${step.via ? ` (via \`${step.via}\`${step.line ? `:${step.line}` : ''})` : ''}`)
      : ['- Execution path could not be traced because no matching workspace files were readable.']),
    '',
    '### 5. Affected Files & Functions',
    ...(affectedFiles.length > 0
      ? affectedFiles.map(af => `- \`${af.filePath}\`${af.symbols && af.symbols.length ? ` (${af.symbols.join(', ')})` : ''}`)
      : ['- No eligible source files confirmed.']),
    '',
    '### 6. Root Cause',
    `- **Classification:** \`${confidenceLevel}\``,
    `- **Root Cause:** ${redactSecretsFromString(rootCause.summary)}`,
    rootCause.mechanism ? `- **Why it happens:** ${redactSecretsFromString(rootCause.mechanism)}` : null,
    '',
    '### 7. Source-Code Evidence',
    ...(evidenceItems.length > 0
      ? evidenceItems.slice(0, 6).flatMap(ev => [
        `- \`${ev.filePath}:${ev.startLine}-${ev.endLine}\` (\`${ev.symbolName}\`) — ${redactSecretsFromString(ev.explanation)}`,
        '```',
        ev.excerpt,
        '```'
      ])
      : ['- No concrete source-line defect could be confirmed from inspected files.']),
    '',
    '### 8. Confidence & Remaining Uncertainties',
    `- **Confidence Level:** \`${confidenceLevel}\`${interrupted ? ' (**Partial / Interrupted** — report reflects evidence collected before interruption)' : ''}`,
    ...(uncertainties.length > 0
      ? uncertainties.map(u => `- ${redactSecretsFromString(u)}`)
      : ['- Direct source inspection aligns with the reported symptom.']),
    '',
    '### 9. Related Impact',
    `- **Directly affected files:** ${impact.directlyAffectedFiles.join(', ') || 'None confirmed'}`,
    `- **Indirectly affected modules:** ${impact.indirectlyAffectedModules.join(', ') || 'None identified'}`,
    `- **Existing tests:** ${impact.existingTests.map(t => `\`${t.filePath}\``).join(', ') || 'None matched'}`,
    ...(impact.missingTests.length > 0 ? [`- **Missing test coverage:** ${impact.missingTests.join(' ')}`] : []),
    '',
    '### 10. Proposed Fix (Requires Approval Before Applying)',
    `- ${redactSecretsFromString(proposedFix.description)}`,
    proposedFix.filesToChange && proposedFix.filesToChange.length > 0
      ? `- **Files that would change:** ${proposedFix.filesToChange.map(f => `\`${f}\``).join(', ')}`
      : '- **Files that would change:** To be confirmed after user approval / additional evidence.',
    '- *No files have been modified. Reply "Apply fix" or "Fix it" (or use Stage 03 approval when prompted) to generate and review the exact patch.*',
    '',
    '### 11. Regression Test Plan',
    ...(regressionTestPlan.length > 0 ? regressionTestPlan.map(t => `- ${redactSecretsFromString(t)}`) : ['- Add a targeted reproduction test covering the failure input and re-run the affected suite.'])
  ].filter(line => line !== null);

  if (llmSynthesis && llmSynthesis.summary && !llmSynthesis.summary.includes('### 6. Root Cause')) {
    lines.push('', '### Model Analysis Notes (Grounded Summary)', redactSecretsFromString(llmSynthesis.summary));
  }

  return lines.join('\n');
}

/**
 * Synthesize structured Root Cause Analysis from parsed bug, execution trace,
 * and optional validated LLM findings.
 */
function analyzeRootCause({ parsedBug, traceResult, llmFindings = null, interrupted = false, providerError = null }) {
  const { evidence, hypotheses } = detectStaticDefects(parsedBug, traceResult);
  const allFindings = [...evidence, ...hypotheses];

  // Validate optional LLM claims against actually inspected files so we never hallucinate paths/lines
  const inspectedSet = new Set((traceResult.inspectedFiles || []).map(f => f.filePath));
  let validLlmRootCause = null;
  if (llmFindings && typeof llmFindings === 'object' && llmFindings.rootCause) {
    const claimedFiles = Array.isArray(llmFindings.affectedFiles) ? llmFindings.affectedFiles : [];
    const groundedFiles = claimedFiles.filter(f => inspectedSet.has(String(f).replace(/\\/g, '/').replace(/^\.\//, '')));
    if (claimedFiles.length === 0 || groundedFiles.length > 0) {
      validLlmRootCause = { ...llmFindings, affectedFiles: groundedFiles };
    }
  }

  const primary = allFindings[0] || null;
  let confidenceLevel = ConfidenceLevel.INSUFFICIENT_EVIDENCE;
  if (interrupted && allFindings.length === 0) {
    confidenceLevel = ConfidenceLevel.INSUFFICIENT_EVIDENCE;
  } else if (evidence.some(e => e.confidence === ConfidenceLevel.CONFIRMED_ROOT_CAUSE) && !interrupted) {
    confidenceLevel = ConfidenceLevel.CONFIRMED_ROOT_CAUSE;
  } else if (primary && (evidence.length > 0 || hypotheses.some(h => h.confidence === ConfidenceLevel.STRONGLY_SUPPORTED))) {
    confidenceLevel = ConfidenceLevel.STRONGLY_SUPPORTED;
  } else if (allFindings.length > 0) {
    confidenceLevel = ConfidenceLevel.CONTRIBUTING_FACTOR;
  } else if (validLlmRootCause && inspectedSet.size > 0) {
    confidenceLevel = ConfidenceLevel.UNVERIFIED_SUSPICION;
  }

  const affectedFileMap = new Map();
  for (const item of allFindings) {
    if (!affectedFileMap.has(item.filePath)) affectedFileMap.set(item.filePath, new Set());
    if (item.symbolName) affectedFileMap.get(item.filePath).add(item.symbolName);
  }
  for (const f of traceResult.seedFiles.slice(0, 3)) {
    if (inspectedSet.has(f.filePath) && !affectedFileMap.has(f.filePath)) {
      affectedFileMap.set(f.filePath, new Set());
    }
  }

  const affectedFiles = Array.from(affectedFileMap.entries()).map(([filePath, syms]) => ({
    filePath,
    symbols: Array.from(syms)
  }));

  const rootCauseSummary = primary
    ? primary.explanation
    : (validLlmRootCause
      ? validLlmRootCause.rootCause
      : (traceResult.inspectedFiles.length === 0
        ? 'Insufficient evidence: no matching readable workspace files were found for the reported bug.'
        : 'No single confirmed defect pattern matched statically across the inspected files; see traced files and uncertainties.'));

  const rootCauseMechanism = primary
    ? primary.contribution
    : (validLlmRootCause && validLlmRootCause.why ? validLlmRootCause.why : null);

  const uncertainties = [];
  if (interrupted) {
    uncertainties.push(`Investigation was interrupted before full completion${providerError ? ` (${providerError})` : ''}; partial traced evidence was preserved.`);
  }
  if ((traceResult.missingFiles || []).length > 0) {
    uncertainties.push(`Referenced file(s) not found in workspace: ${traceResult.missingFiles.join(', ')}.`);
  }
  if ((traceResult.unreadableFiles || []).length > 0) {
    uncertainties.push(`Unreadable/excluded file(s): ${traceResult.unreadableFiles.map(u => `${u.filePath} (${u.reason})`).join(', ')}.`);
  }
  if (traceResult.limitReached) {
    uncertainties.push('Bounded trace file/size limit reached on this workspace; deeper transitive callers were omitted.');
  }
  if ((traceResult.circularDependencies || []).length > 0) {
    uncertainties.push(`Circular dependencies handled during trace: ${traceResult.circularDependencies.map(c => c.join(' -> ')).join(' | ')}.`);
  }
  if (!parsedBug.stackFrames || parsedBug.stackFrames.length === 0) {
    uncertainties.push('No runtime stack trace was supplied; runtime execution was not triggered during read-only investigation.');
  }

  const rootPaths = affectedFiles.map(a => a.filePath);
  const impact = buildImpactAnalysis(traceResult, rootPaths);

  const proposedFixDescription = validLlmRootCause && validLlmRootCause.proposedFix
    ? validLlmRootCause.proposedFix
    : (primary && primary.evidenceType === 'unguarded_division'
      ? `Add an explicit zero-divisor guard before dividing in \`${primary.filePath}:${primary.startLine}\` according to intended domain behavior.`
      : (primary && primary.evidenceType === 'inverted_operator'
        ? `Update the operator in \`${primary.filePath}:${primary.startLine}\` (\`${primary.symbolName}\`) after confirming expected arithmetic behavior.`
        : (primary
          ? `Address \`${primary.evidenceType}\` at \`${primary.filePath}:${primary.startLine}\` (\`${primary.symbolName}\`) using the Stage 03 approval workflow.`
          : 'Gather missing reproduction details or run targeted diagnostics with user approval before proposing a code change.')));

  const regressionTestPlan = [];
  if (parsedBug.expectedBehavior || parsedBug.actualBehavior) {
    regressionTestPlan.push(`Add a unit test reproducing trigger (${(parsedBug.conditions || []).join(', ') || 'failing input'}) and asserting expected behavior.`);
  }
  for (const t of impact.existingTests.slice(0, 4)) {
    regressionTestPlan.push(`Re-run existing test \`${t.filePath}\` after applying approved fix.`);
  }
  if (regressionTestPlan.length === 0) {
    regressionTestPlan.push('Create a targeted regression test covering the fixed symbol and its direct callers.');
  }

  const reportObj = {
    bugSummary: parsedBug.problemDescription,
    expectedVsActual: {
      expected: parsedBug.expectedBehavior,
      actual: parsedBug.actualBehavior
    },
    reproductionConditions: [
      ...(parsedBug.reproductionSteps || []),
      ...(parsedBug.conditions || []).map(c => `Condition: ${c}`)
    ],
    executionPath: traceResult.executionPath || [],
    affectedFiles,
    rootCause: {
      summary: rootCauseSummary,
      mechanism: rootCauseMechanism,
      classification: confidenceLevel
    },
    evidenceItems: allFindings,
    confidenceLevel,
    uncertainties,
    impact,
    proposedFix: {
      description: proposedFixDescription,
      filesToChange: impact.directlyAffectedFiles,
      requiresApproval: true
    },
    regressionTestPlan,
    interrupted: Boolean(interrupted),
    llmSynthesis: validLlmRootCause ? { summary: validLlmRootCause.summary || validLlmRootCause.rootCause } : null
  };

  reportObj.reportMarkdown = buildInvestigationReport(reportObj);
  return reportObj;
}

module.exports = {
  ConfidenceLevel,
  detectStaticDefects,
  buildImpactAnalysis,
  buildInvestigationReport,
  analyzeRootCause
};
