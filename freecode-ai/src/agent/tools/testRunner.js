'use strict';

/**
 * Test Detection & Result Interpretation for Laven Coding Agent.
 * Never executes tests directly; always inspects workspace configuration and delegates
 * approved command execution to terminalTools through the orchestrator's approval gate.
 */

const fs = require('fs');
const path = require('path');
const { readWorkspaceFile } = require('./fileTools');
const { extractCounts } = require('../testing/testResultParser');

/**
 * Detect available test or diagnostic command for the workspace without running anything.
 * @param {string} workspaceRoot
 * @returns {{ hasTests: boolean, command: string|null, source: string|null }}
 */
function detectTestCommand(workspaceRoot) {
  if (!workspaceRoot || !fs.existsSync(workspaceRoot)) {
    return { hasTests: false, command: null, source: null };
  }

  // Check root package.json or immediate freecode-ai subfolder package.json
  const pkgCandidates = [
    { pkgPath: path.join(workspaceRoot, 'package.json'), prefix: '' },
    { pkgPath: path.join(workspaceRoot, 'freecode-ai', 'package.json'), prefix: 'cd freecode-ai && ' }
  ];

  for (const cand of pkgCandidates) {
    const relative = path.relative(workspaceRoot, cand.pkgPath);
    let pkgText;
    try {
      pkgText = readWorkspaceFile(workspaceRoot, relative, { maxBytes: 64000 }).content;
    } catch (err) {
      if (!['BINARY_FILE_BLOCKED', 'UNSUPPORTED_FILE_TYPE', 'SENSITIVE_FILE_BLOCKED', 'FILE_NOT_FOUND', 'SYMLINK_BLOCKED', 'NOT_A_FILE', 'EACCES', 'EPERM', 'ENOENT'].includes(err.code)) {
        throw err;
      }
      continue;
    }

    try {
        const pkg = JSON.parse(pkgText);
        const testScript = pkg.scripts && pkg.scripts.test;
        if (testScript && !testScript.includes('no test specified')) {
          return {
            hasTests: true,
            command: `${cand.prefix}npm test`,
            source: path.relative(workspaceRoot, cand.pkgPath).replace(/\\/g, '/')
          };
        }
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err;
    }
  }

  const hasPythonTestConfig = ['pytest.ini', 'pyproject.toml'].some((relative) => {
    try {
      readWorkspaceFile(workspaceRoot, relative, { maxBytes: 1 });
      return true;
    } catch (err) {
      if (['FILE_NOT_FOUND', 'SYMLINK_BLOCKED', 'SENSITIVE_FILE_BLOCKED', 'NOT_A_FILE', 'UNSUPPORTED_FILE_TYPE', 'EACCES', 'EPERM', 'ENOENT'].includes(err.code)) {
        return false;
      }
      throw err;
    }
  });
  if (hasPythonTestConfig) {
    return {
      hasTests: true,
      command: 'pytest',
      source: 'python'
    };
  }

  // Fallback: detect standalone python unittest or node:test files only without fabricating scripts
  try {
    const entries = fs.readdirSync(workspaceRoot, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (/^test_.+\.py$|_test\.py$/i.test(entry.name)) {
        const content = readWorkspaceFile(workspaceRoot, entry.name, { maxBytes: 8000 }).content || '';
        if (/\bimport\s+pytest\b|\bfrom\s+pytest\b/.test(content)) {
          return { hasTests: true, command: 'pytest', source: entry.name };
        }
        if (/\bimport\s+unittest\b|\bfrom\s+unittest\b/.test(content)) {
          return { hasTests: true, command: 'python -m unittest discover', source: entry.name };
        }
      }
      if (/(?:^|[._-])(?:test|spec)\.(?:js|cjs|mjs)$/i.test(entry.name)) {
        const content = readWorkspaceFile(workspaceRoot, entry.name, { maxBytes: 8000 }).content || '';
        if (/node:test/.test(content)) {
          return { hasTests: true, command: `node --test ${entry.name}`, source: entry.name };
        }
      }
    }
  } catch (_) {}

  return { hasTests: false, command: null, source: null };
}

/**
 * Build an honest, verified summary from a real command execution result.
 * @param {string} command
 * @param {object} execResult
 */
function parseTestSummary(command, execResult) {
  if (!execResult) {
    return {
      executed: false,
      passed: false,
      exitCode: null,
      command,
      summaryText: 'Tests were not executed.',
      output: ''
    };
  }

  const out = String(execResult.output || execResult.stdout || execResult.stderr || '');
  const counts = extractCounts(out);
  const passed = execResult.exitCode === 0 && !execResult.cancelled && !execResult.timedOut && counts.failed === 0;

  let summaryText;
  if (execResult.cancelled) {
    summaryText = `Test execution "${command}" was cancelled.`;
  } else if (execResult.timedOut) {
    summaryText = `Test execution "${command}" timed out.`;
  } else if (passed) {
    summaryText = counts.parsed
      ? `Tests passed (${counts.passed} passed, ${counts.failed} failed${counts.skipped ? `, ${counts.skipped} skipped` : ''}).`
      : `Command exited cleanly with status 0.`;
  } else {
    summaryText = counts.parsed && counts.failed > 0
      ? `Tests failed (${counts.passed} passed, ${counts.failed} failed${counts.skipped ? `, ${counts.skipped} skipped` : ''}).`
      : `Command exited with failure code ${execResult.exitCode}.`;
  }

  return {
    executed: true,
    passed,
    exitCode: execResult.exitCode,
    command,
    summaryText,
    counts,
    output: out
  };
}

const testRunner = {
  detectTestCommand,
  parseTestSummary
};

module.exports = {
  testRunner,
  detectTestCommand,
  parseTestSummary
};
