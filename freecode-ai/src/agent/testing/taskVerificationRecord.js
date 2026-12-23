'use strict';

/**
 * Stage 10 — Original-Task Verification Record & Concise Reporter.
 * Never claims VERIFIED from exit code 0 alone without real supporting evidence.
 * Distinguishes VERIFIED, PARTIALLY_VERIFIED, NOT_VERIFIED, and BLOCKED.
 */

const { redactSecretsFromString } = require('../taskPersistence');
const { FailureOrigin } = require('./testFailureAnalyzer');

const VerificationStatus = Object.freeze({
  VERIFIED: 'VERIFIED',
  PARTIALLY_VERIFIED: 'PARTIALLY_VERIFIED',
  NOT_VERIFIED: 'NOT_VERIFIED',
  BLOCKED: 'BLOCKED'
});

function createTaskVerificationRecord({
  originalRequest = '',
  expectedBehavior = '',
  originalFailureEvidence = null,
  relevantFiles = [],
  implementedChanges = []
} = {}) {
  return {
    originalRequest: redactSecretsFromString(originalRequest),
    expectedBehavior: redactSecretsFromString(expectedBehavior || 'Satisfy the requested behavior with passing verification checks.'),
    originalFailureEvidence: originalFailureEvidence ? redactSecretsFromString(String(originalFailureEvidence).slice(0, 1200)) : null,
    relevantFiles: Array.from(new Set(relevantFiles || [])),
    implementedChanges: Array.from(new Set(implementedChanges || [])),
    testsExecuted: [],
    regressionResults: [],
    blockedItems: [],
    missingCoverage: [],
    providerErrors: [],
    repairAttempts: 0,
    status: VerificationStatus.NOT_VERIFIED,
    reasons: [],
    totals: { passed: 0, failed: 0, skipped: 0, blocked: 0 },
    updatedAt: new Date().toISOString()
  };
}

function aggregateTotals(runs = []) {
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  let blocked = 0;
  for (const r of runs) {
    if (!r) continue;
    if (r.blocked || r.launchFailure) {
      blocked += 1;
      continue;
    }
    if (r.counts && r.counts.parsed) {
      passed += r.counts.passed || 0;
      failed += r.counts.failed || 0;
      skipped += r.counts.skipped || 0;
    } else if (r.executed) {
      if (r.passed) passed += 1;
      else failed += 1;
    }
  }
  return { passed, failed, skipped, blocked };
}

/**
 * Compute honest Stage 10 original-task verification status from real evidence.
 */
function evaluateOriginalTaskVerification(record, context = {}) {
  const runs = [...(record.testsExecuted || []), ...(record.regressionResults || [])];
  const deduped = [];
  const seenCmds = new Set();
  // Keep latest result per command so a fixed-and-retested run supersedes its earlier failed attempt
  for (let i = runs.length - 1; i >= 0; i--) {
    const r = runs[i];
    if (!r || !r.command) continue;
    if (seenCmds.has(r.command)) continue;
    seenCmds.add(r.command);
    deduped.unshift(r);
  }

  const totals = aggregateTotals(deduped);
  record.totals = totals;
  const reasons = [];

  const anyExecuted = deduped.some(r => r.executed && !r.launchFailure && !r.zeroTestsRan);
  const anyPassed = deduped.some(r => r.executed && r.passed && !r.zeroTestsRan);
  const anyFailed = deduped.some(r => r.executed && !r.passed && !r.cancelled);
  const anyBlocked = (record.blockedItems && record.blockedItems.length > 0) ||
    deduped.some(r => r.blocked || r.launchFailure || r.timedOut);
  const anyCancelled = deduped.some(r => r.cancelled) || Boolean(context.cancelled);
  const syntaxFailed = Boolean(context.syntaxFailed);
  const hasMissingCoverage = Array.isArray(record.missingCoverage) && record.missingCoverage.length > 0;
  const envBlocked = Boolean(
    context.lastAnalysis &&
    [
      FailureOrigin.ENVIRONMENT_ERROR,
      FailureOrigin.DEPENDENCY_ERROR,
      FailureOrigin.COMMAND_LAUNCH_ERROR,
      FailureOrigin.CONFIG_ERROR,
      FailureOrigin.TIMEOUT
    ].includes(context.lastAnalysis.origin)
  );

  let status;
  if (anyCancelled) {
    status = VerificationStatus.NOT_VERIFIED;
    reasons.push('Verification was cancelled before completion.');
  } else if (syntaxFailed) {
    status = VerificationStatus.NOT_VERIFIED;
    reasons.push('Syntax validation failed.');
  } else if (anyFailed && !envBlocked) {
    status = VerificationStatus.NOT_VERIFIED;
    reasons.push(`Tests still failing (${totals.failed} failed).`);
  } else if (!anyExecuted && anyBlocked) {
    status = VerificationStatus.BLOCKED;
    reasons.push(record.blockedItems[0] || (context.lastAnalysis && context.lastAnalysis.rootCauseSummary) || 'Verification blocked by environment or permissions.');
  } else if (!anyExecuted) {
    status = VerificationStatus.NOT_VERIFIED;
    reasons.push(record.missingCoverage.length > 0
      ? 'No automated tests were found for the modified files.'
      : 'No automated tests were executed.');
  } else if (anyPassed && (anyBlocked || hasMissingCoverage || envBlocked || anyFailed)) {
    status = VerificationStatus.PARTIALLY_VERIFIED;
    if (anyBlocked || envBlocked) reasons.push('Some checks were blocked or unavailable.');
    if (hasMissingCoverage) reasons.push(`Missing test coverage for: ${record.missingCoverage.slice(0, 3).join(', ')}.`);
    if (anyFailed) reasons.push(`Some checks failed (${totals.failed} failed).`);
  } else if (anyPassed && !anyFailed && !anyBlocked && totals.failed === 0) {
    if (context.repairedFromFailure && !context.originalFailureResolved) {
      status = VerificationStatus.PARTIALLY_VERIFIED;
      reasons.push('Some tests passed, but the originally failing check was not confirmed passing.');
    } else {
      status = VerificationStatus.VERIFIED;
      reasons.push('All executed checks passed and original issue criteria are verified.');
    }
  } else {
    status = VerificationStatus.NOT_VERIFIED;
    reasons.push('Insufficient verification evidence.');
  }

  record.status = status;
  record.reasons = reasons;
  record.updatedAt = new Date().toISOString();
  return record;
}

/**
 * Format a short, conversational user-facing verification summary (no huge raw logs).
 */
function formatConciseVerificationReport(record, options = {}) {
  if (!record) return '';
  const lead = redactSecretsFromString(options.leadSummary || '').trim();
  const bullets = [];
  const t = record.totals || { passed: 0, failed: 0, skipped: 0, blocked: 0 };

  if (record.implementedChanges && record.implementedChanges.length > 0) {
    bullets.push(`Updated: ${record.implementedChanges.slice(0, 5).join(', ')}.`);
  }

  if (t.passed > 0 || t.failed > 0 || t.skipped > 0 || t.blocked > 0) {
    const parts = [];
    if (t.passed > 0) parts.push(`${t.passed} passed`);
    if (t.failed > 0) parts.push(`${t.failed} failed`);
    if (t.skipped > 0) parts.push(`${t.skipped} skipped`);
    if (t.blocked > 0) parts.push(`${t.blocked} blocked`);
    bullets.push(`Tests: ${parts.join(', ')}.`);
  }

  if (record.reasons && record.reasons.length > 0 && record.status !== VerificationStatus.VERIFIED) {
    bullets.push(`Cause: ${redactSecretsFromString(record.reasons[0])}`);
  }

  const statusLabel = {
    [VerificationStatus.VERIFIED]: 'verified',
    [VerificationStatus.PARTIALLY_VERIFIED]: 'partially verified',
    [VerificationStatus.NOT_VERIFIED]: 'not verified',
    [VerificationStatus.BLOCKED]: 'blocked'
  }[record.status] || 'not verified';

  bullets.push(`Original issue: ${statusLabel}.`);

  const lines = [];
  if (lead) lines.push(lead.replace(/[.\s]*$/, '.'));
  for (const b of bullets) lines.push(`- ${b}`);
  return lines.join('\n').trim();
}

module.exports = {
  VerificationStatus,
  createTaskVerificationRecord,
  evaluateOriginalTaskVerification,
  formatConciseVerificationReport,
  aggregateTotals
};
