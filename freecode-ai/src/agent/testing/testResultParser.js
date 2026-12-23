'use strict';

/**
 * Stage 10 — Test Result & Failure Output Parser.
 * Parses stdout, stderr, exit codes, durations, timeouts, launch failures,
 * passed/failed/skipped/blocked counts, and individual failing tests across
 * Node built-in test runner, Jest, Vitest, Mocha, pytest, unittest, and Laven suites.
 */

const { redactTerminalOutput } = require('../tools/commandPolicy');

function extractCounts(output) {
  const text = String(output || '');
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  let blocked = 0;
  let parsed = false;

  // 1. Laven custom suite summary: PASSED: X / FAILED: Y
  const lavenPassed = [...text.matchAll(/\bPASSED:\s*(\d+)/gi)];
  const lavenFailed = [...text.matchAll(/\bFAILED:\s*(\d+)/gi)];
  if (lavenPassed.length > 0 || lavenFailed.length > 0) {
    parsed = true;
    passed += lavenPassed.reduce((s, m) => s + Number(m[1]), 0);
    failed += lavenFailed.reduce((s, m) => s + Number(m[1]), 0);
  }

  // 2. Node built-in test runner (TAP or spec): # pass X / # fail Y / # skipped Z / ℹ pass X
  const nodePass = text.match(/(?:#|ℹ)\s+pass\s+(\d+)/i);
  const nodeFail = text.match(/(?:#|ℹ)\s+fail\s+(\d+)/i);
  const nodeSkip = text.match(/(?:#|ℹ)\s+skipped\s+(\d+)/i);
  if (nodePass || nodeFail || nodeSkip) {
    parsed = true;
    if (nodePass) passed = Math.max(passed, Number(nodePass[1]));
    if (nodeFail) failed = Math.max(failed, Number(nodeFail[1]));
    if (nodeSkip) skipped = Math.max(skipped, Number(nodeSkip[1]));
  }

  // 3. Jest / Vitest: Tests: 2 failed, 1 skipped, 5 passed, 8 total
  const jestLine = text.match(/Tests:\s*([^\r\n]+)/i);
  if (jestLine) {
    const seg = jestLine[1];
    const jp = seg.match(/(\d+)\s+passed/i);
    const jf = seg.match(/(\d+)\s+failed/i);
    const js = seg.match(/(\d+)\s+skipped/i);
    if (jp || jf || js) {
      parsed = true;
      if (jp) passed = Math.max(passed, Number(jp[1]));
      if (jf) failed = Math.max(failed, Number(jf[1]));
      if (js) skipped = Math.max(skipped, Number(js[1]));
    }
  }

  // 4. Mocha: 5 passing / 2 failing / 1 pending
  const mochaPass = text.match(/(\d+)\s+passing\b/i);
  const mochaFail = text.match(/(\d+)\s+failing\b/i);
  const mochaPend = text.match(/(\d+)\s+pending\b/i);
  if (mochaPass || mochaFail || mochaPend) {
    parsed = true;
    if (mochaPass) passed = Math.max(passed, Number(mochaPass[1]));
    if (mochaFail) failed = Math.max(failed, Number(mochaFail[1]));
    if (mochaPend) skipped = Math.max(skipped, Number(mochaPend[1]));
  }

  // 5. pytest: 4 passed, 1 failed, 2 skipped in 0.12s
  const pySummaryLine = text.match(/=+([^\r\n]*(?:passed|failed|skipped|error)[^\r\n]*)=+/i);
  if (pySummaryLine) {
    const s = pySummaryLine[1];
    const pp = s.match(/(\d+)\s+passed/i);
    const pf = s.match(/(\d+)\s+(?:failed|errors?)/i);
    const ps = s.match(/(\d+)\s+skipped/i);
    if (pp || pf || ps) {
      parsed = true;
      if (pp) passed = Math.max(passed, Number(pp[1]));
      if (pf) failed = Math.max(failed, Number(pf[1]));
      if (ps) skipped = Math.max(skipped, Number(ps[1]));
    }
  }

  // 6. Python unittest: Ran 5 tests in 0.002s ... FAILED (failures=1, errors=1, skipped=1)
  const utRan = text.match(/Ran\s+(\d+)\s+tests?\s+in/i);
  if (utRan) {
    parsed = true;
    const totalRan = Number(utRan[1]);
    const utFail = text.match(/failures=(\d+)/i);
    const utErr = text.match(/errors=(\d+)/i);
    const utSkip = text.match(/skipped=(\d+)/i);
    const fCount = (utFail ? Number(utFail[1]) : 0) + (utErr ? Number(utErr[1]) : 0);
    const sCount = utSkip ? Number(utSkip[1]) : 0;
    failed = Math.max(failed, fCount);
    skipped = Math.max(skipped, sCount);
    if (/^OK\b/m.test(text) || fCount === 0) {
      passed = Math.max(passed, Math.max(0, totalRan - fCount - sCount));
    } else {
      passed = Math.max(passed, Math.max(0, totalRan - fCount - sCount));
    }
  }

  // 7. Fallback [PASS] / [FAIL] tags if no summary footer was printed
  if (!parsed) {
    const passTags = (text.match(/^\[PASS\]/gm) || []).length;
    const failTags = (text.match(/^\[FAIL\]/gm) || []).length;
    const skipTags = (text.match(/^\[SKIP\]/gm) || []).length;
    if (passTags > 0 || failTags > 0 || skipTags > 0) {
      parsed = true;
      passed = passTags;
      failed = failTags;
      skipped = skipTags;
    }
  }

  const total = passed + failed + skipped + blocked;
  return { passed, failed, skipped, blocked, total, parsed };
}

function extractTestFailures(output) {
  const text = redactTerminalOutput(String(output || ''));
  const failures = [];
  const seen = new Set();
  const add = (testName, message, rawBlock) => {
    const key = `${testName}:${String(message || '').slice(0, 80)}`;
    if (seen.has(key)) return;
    seen.add(key);
    failures.push({
      testName: String(testName || 'Unnamed test').trim().slice(0, 180),
      message: String(message || '').trim().slice(0, 600),
      rawBlock: String(rawBlock || '').trim().slice(0, 1800)
    });
  };

  // Laven [FAIL] format
  for (const m of text.matchAll(/^\[FAIL\]\s+([^\r\n]+)(?:\r?\n\s*(?:Error:\s*)?([^\r\n]+))?/gm)) {
    add(m[1], m[2] || m[1], m[0]);
  }

  // Jest / Vitest: ● suite › test name
  for (const m of text.matchAll(/^[●×]\s+([^\r\n]+)(?:\r?\n\s*([^\r\n]+))?/gm)) {
    add(m[1], m[2] || m[1], m[0]);
  }

  // Node --test: not ok 1 - name / ✖ name
  for (const m of text.matchAll(/^(?:not ok\s+\d+\s*-\s*|✖\s+)([^\r\n]+)(?:\r?\n\s*([^\r\n]+))?/gm)) {
    add(m[1], m[2] || m[1], m[0]);
  }

  // pytest: FAILED tests/test_x.py::test_fn - AssertionError: ...
  for (const m of text.matchAll(/^FAILED\s+([^\s]+)(?:\s+-\s+([^\r\n]+))?/gm)) {
    add(m[1], m[2] || 'pytest assertion failed', m[0]);
  }

  // Python unittest: FAIL: test_foo (test_mod.TestCls) / ERROR: ...
  for (const m of text.matchAll(/^(?:FAIL|ERROR):\s+([^\r\n]+)\r?\n=+\r?\n([\s\S]{1,800}?)(?=\r?\n(?:FAIL|ERROR):|\r?\n-{5,}|$)/gm)) {
    const firstErr = m[2].split(/\r?\n/).filter(Boolean).slice(-1)[0] || m[1];
    add(m[1], firstErr, m[0]);
  }

  // Mocha: 1) test title:
  for (const m of text.matchAll(/^\s*\d+\)\s+([^\r\n]+):\r?\n\s*([^\r\n]+)/gm)) {
    add(m[1], m[2], m[0]);
  }

  return failures.slice(0, 15);
}

function isCommandLaunchFailure(execResult, combinedOutput) {
  if (!execResult) return false;
  if (execResult.commandNotFound === true) return true;
  if (execResult.launchError === true) return true;
  if (execResult.code === 'ENOENT' && execResult.exitCode !== 0) return true;
  const lower = String(combinedOutput || '').toLowerCase();
  if (
    execResult.exitCode === 127 &&
    /(?:command not found|is not recognized|spawn\s+\S+\s+enoent|operable program or batch file)/i.test(lower)
  ) {
    return true;
  }
  if (/no such file or directory.*(?:pytest|jest|vitest|mocha|python)/i.test(lower) && execResult.exitCode !== 0) {
    return true;
  }
  return false;
}

/**
 * Normalize any command execution result into a complete Stage 10 test run record.
 * @param {string} command
 * @param {object} execResult
 * @param {object} [meta]
 */
function parseTestRunOutput(command, execResult, meta = {}) {
  const startedAt = meta.startedAt || null;
  if (!execResult) {
    return {
      command,
      framework: meta.framework || 'unknown',
      kind: meta.kind || 'targeted',
      executed: false,
      blocked: Boolean(meta.blocked),
      passed: false,
      launchFailure: false,
      timedOut: false,
      cancelled: false,
      exitCode: null,
      durationMs: 0,
      stdout: '',
      stderr: '',
      output: '',
      counts: { passed: 0, failed: 0, skipped: 0, blocked: meta.blocked ? 1 : 0, total: meta.blocked ? 1 : 0, parsed: false },
      failures: [],
      zeroTestsRan: false,
      startedAt,
      summaryText: meta.blocked ? `Test "${command}" was blocked.` : `Test "${command}" was not executed.`
    };
  }

  const stdout = redactTerminalOutput(String(execResult.stdout || ''));
  const stderr = redactTerminalOutput(String(execResult.stderr || ''));
  const combined = redactTerminalOutput(
    String(execResult.output || [stdout, stderr].filter(Boolean).join('\n') || '')
  );

  const timedOut = Boolean(execResult.timedOut);
  const cancelled = Boolean(execResult.cancelled);
  const launchFailure = isCommandLaunchFailure(execResult, combined);
  const counts = extractCounts(combined);
  const failures = launchFailure ? [] : extractTestFailures(combined);

  const zeroTestsRan = Boolean(
    !launchFailure &&
    !timedOut &&
    !cancelled &&
    counts.parsed &&
    counts.passed === 0 &&
    counts.failed === 0 &&
    counts.skipped >= 0 &&
    meta.kind !== 'build' &&
    meta.kind !== 'lint' &&
    meta.kind !== 'typecheck' &&
    /(?:collected 0 items|no tests found|ran 0 tests|0 passing|0 passed)/i.test(combined)
  );

  const passed = Boolean(
    execResult.exitCode === 0 &&
    !timedOut &&
    !cancelled &&
    !launchFailure &&
    counts.failed === 0 &&
    !zeroTestsRan
  );

  let summaryText;
  if (cancelled) {
    summaryText = `Test execution "${command}" was cancelled.`;
  } else if (timedOut) {
    summaryText = `Test execution "${command}" timed out after ${Math.round((execResult.durationMs || 0) / 1000)}s.`;
  } else if (launchFailure) {
    summaryText = `Test runner failed to launch for "${command}" (not an application test failure).`;
  } else if (zeroTestsRan) {
    summaryText = `No tests actually ran for "${command}".`;
  } else if (passed) {
    summaryText = counts.parsed
      ? `${counts.passed} passed, ${counts.failed} failed${counts.skipped ? `, ${counts.skipped} skipped` : ''}.`
      : `Command "${command}" exited cleanly (exit code 0).`;
  } else {
    summaryText = counts.parsed && counts.failed > 0
      ? `${counts.passed} passed, ${counts.failed} failed${counts.skipped ? `, ${counts.skipped} skipped` : ''}.`
      : `Command "${command}" failed (exit code ${execResult.exitCode}).`;
  }

  return {
    command,
    framework: meta.framework || 'unknown',
    kind: meta.kind || 'targeted',
    executed: !launchFailure,
    blocked: false,
    passed,
    launchFailure,
    timedOut,
    cancelled,
    exitCode: execResult.exitCode,
    durationMs: Number.isFinite(execResult.durationMs) ? execResult.durationMs : 0,
    stdout: stdout.slice(0, 12000),
    stderr: stderr.slice(0, 12000),
    output: combined.slice(0, 16000),
    counts,
    failures,
    zeroTestsRan,
    startedAt,
    summaryText
  };
}

module.exports = {
  parseTestRunOutput,
  extractCounts,
  extractTestFailures,
  isCommandLaunchFailure
};
