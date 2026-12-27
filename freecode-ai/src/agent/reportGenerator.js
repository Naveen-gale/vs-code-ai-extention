'use strict';

/**
 * Clean Final Chat Report Formatter & Optional Disk Report Writer (.laven/agent-reports/).
 * Ensures:
 * - Honest reporting: never claims tests passed/executed when they did not run.
 * - Zero secrets, API keys, or raw private reasoning persisted into report files.
 * - No unnecessary report files written for ordinary Q&A chat.
 */

const fs = require('fs');
const path = require('path');
const { AGENT_STATES } = require('./agentStates');
const { redactSecretsFromString } = require('./taskPersistence');

class ReportGenerator {
  /**
   * Build the final user-facing markdown response for Chat.
   * Contains only real facts observed on task execution.
   * @param {object} task
   * @returns {string}
   */
  static formatChatResponse(task) {
    if (!task) return '';

    const lines = [];
    const results = task.executionSummary || {};
    const modified = results.filesModified || [];
    const created = results.filesCreated || [];
    const deleted = results.filesDeleted || [];
    const executedCmds = results.commandsExecuted || [];
    const testResult = results.testResult || null;
    const plan = task.plan || null;

    // 1. Completed — concise point-wise handoff (zero model names, zero raw logs)
    if (task.status === AGENT_STATES.COMPLETED) {
      const summary = redactSecretsFromString(results.summary || (plan && plan.summary) || task.title || 'Task completed.')
        .replace(/\r?\n+/g, ' ')
        .replace(/[.\s]*$/, '.');
      lines.push(`- **Done:** ${summary || 'Task completed.'}`);

      const touched = [
        ...created.map(f => `Created \`${redactSecretsFromString(f)}\``),
        ...modified.map(f => `Updated \`${redactSecretsFromString(f)}\``),
        ...deleted.map(f => `Removed \`${redactSecretsFromString(f)}\``)
      ];
      if (touched.length > 0) {
        lines.push(`- **Files:** ${touched.slice(0, 8).join(', ')}${touched.length > 8 ? ` (+${touched.length - 8} more)` : ''}`);
      }

      if (testResult && testResult.executed) {
        const vr = results.verificationRecord;
        const countSuffix = vr && vr.totals && (vr.totals.passed > 0 || vr.totals.failed > 0)
          ? ` — ${vr.totals.passed} passed, ${vr.totals.failed} failed${vr.totals.skipped ? `, ${vr.totals.skipped} skipped` : ''}`
          : '';
        lines.push(testResult.passed
          ? `- **Verification:** Verification passed (${redactSecretsFromString(testResult.command || 'checks')}${countSuffix}).`
          : `- **Verification:** Verification failed (${redactSecretsFromString(testResult.command || 'checks')}${countSuffix}).`);
      } else if (testResult && testResult.denied) {
        lines.push('- **Verification:** Skipped (terminal permission denied).');
      }

      if (results.verificationRecord && results.verificationRecord.status) {
        const statusMap = {
          VERIFIED: 'verified',
          PARTIALLY_VERIFIED: 'partially verified',
          NOT_VERIFIED: 'not verified',
          BLOCKED: 'blocked'
        };
        const label = statusMap[results.verificationRecord.status] || String(results.verificationRecord.status).toLowerCase();
        lines.push(`- Original issue: ${label}.`);
      }

      const limitations = Array.isArray(results.limitations) ? results.limitations : [];
      if (limitations.length > 0) {
        lines.push(`- **Note:** ${redactSecretsFromString(limitations[0])}`);
      }
      return lines.join('\n').trim();
    }

    // 2. Read-only investigation — single deduplicated bullet list
    if (task.status === AGENT_STATES.INVESTIGATION_COMPLETED) {
      lines.push(`- **Finding:** ${redactSecretsFromString(results.summary || 'Inspected relevant workspace files.')}`);
      if (results.bugInvestigation && results.bugInvestigation.reportMarkdown && !(results.summary || '').includes('## Stage 08 Bug Investigation & Root Cause Report')) {
        lines.push('', results.bugInvestigation.reportMarkdown);
      }
      if (Array.isArray(results.inspectedFiles) && results.inspectedFiles.length > 0) {
        lines.push(`- **Files:** ${results.inspectedFiles.slice(0, 6).map(f => `\`${redactSecretsFromString(f)}\``).join(', ')}${results.inspectedFiles.length > 6 ? ` (+${results.inspectedFiles.length - 6} more)` : ''}`);
      }
      if (Array.isArray(results.searchHits) && results.searchHits.length > 0) {
        lines.push(`- **Evidence:** ${results.searchHits.slice(0, 3).map(h => `\`${redactSecretsFromString(h.filePath)}:${h.line}\``).join(', ')}`);
      }
      lines.push('- **Status:** No files modified. implementation not performed.');
      return lines.join('\n').trim();
    }

    // 3. Cancelled / Blocked / Failed / Waiting
    if (task.status === AGENT_STATES.CANCELLED) {
      if (results.rejectionNote) {
        lines.push(`- **Status:** Rejected — ${redactSecretsFromString(results.rejectionNote)}`);
      } else {
        lines.push('- **Status:** Cancelled. No files modified.');
      }
      return lines.join('\n').trim();
    }

    if (task.status === AGENT_STATES.BLOCKED) {
      lines.push(`- **Blocked:** ${redactSecretsFromString(task.error || 'Execution stopped by loop safety limit.')}`);
      const allTouched = [
        ...created.map(f => `Created \`${redactSecretsFromString(f)}\``),
        ...modified.map(f => `Modified \`${redactSecretsFromString(f)}\``),
        ...deleted.map(f => `Deleted \`${redactSecretsFromString(f)}\``)
      ];
      if (allTouched.length > 0) {
        lines.push(`- **Files:** ${allTouched.slice(0, 8).join(', ')}`);
      }
      if (executedCmds.length > 0) {
        const last = executedCmds[executedCmds.length - 1];
        lines.push(`- **Last command:** \`${redactSecretsFromString(last.command)}\` (exit ${last.exitCode})`);
      }
      return lines.join('\n').trim();
    }

    if (task.status === AGENT_STATES.FAILED) {
      lines.push(`- **Failed:** ${task.applicationStatus === 'PATCH_FAILED' ? 'Could not apply patch safely.' : 'Task could not be completed.'}`);
      if (task.error) {
        lines.push(`- **Reason:** ${redactSecretsFromString(task.error)}`);
      }
      if (Array.isArray(results.proposedFiles) && results.proposedFiles.length > 0) {
        lines.push(`- **Files:** ${results.proposedFiles.slice(0, 8).map(f => `\`${redactSecretsFromString(f)}\``).join(', ')}`);
      }
      if (created.length > 0 || modified.length > 0 || deleted.length > 0) {
        lines.push('- **Status:** Earlier approved files were applied before the later step failed.');
      } else {
        lines.push('- **Status:** File not changed unless verified otherwise.');
      }
      return lines.join('\n').trim();
    }

    if (task.status === AGENT_STATES.WAITING_FOR_APPROVAL || task.status === AGENT_STATES.PAUSED || (task.planningCompleted && !task.executionCompleted)) {
      if (task.pendingApproval && task.pendingApproval.kind === 'file_edit') {
        lines.push(`- **Proposed:** ${redactSecretsFromString(results.summary || (plan && plan.summary) || task.title)}`);
        lines.push('- **Status:** Waiting for approval.');
      } else {
        lines.push('- **Status:** Plan prepared. Workspace investigation and implementation are not yet completed.');
        if (plan && Array.isArray(plan.steps) && plan.steps.length > 0) {
          plan.steps.slice(0, 6).forEach((step, idx) => {
            lines.push(`${idx + 1}. **${redactSecretsFromString(step.title)}**${step.description ? ` — ${redactSecretsFromString(step.description)}` : ''}`);
          });
        }
      }
      return lines.join('\n').trim();
    }

    lines.push(`- ${redactSecretsFromString(results.summary || task.title || 'Done.')}`);
    const touched = [
      ...created.map(f => `Created \`${redactSecretsFromString(f)}\``),
      ...modified.map(f => `Updated \`${redactSecretsFromString(f)}\``),
      ...deleted.map(f => `Removed \`${redactSecretsFromString(f)}\``)
    ];
    if (touched.length > 0) {
      lines.push(`- **Files:** ${touched.slice(0, 8).join(', ')}`);
    }
    return lines.join('\n').trim();
  }

  /**
   * Persist sanitized agent reports inside `<workspaceRoot>/.laven/agent-reports/`.
   * Never invoked automatically for ordinary Q&A chat.
   * @param {object} options
   * @param {string} options.workspaceRoot
   * @param {object} options.task
   * @returns {Promise<{ directory: string, files: string[] }>}
   */
  static async saveReports({ workspaceRoot, task }) {
    if (!workspaceRoot || !task) {
      throw new Error('workspaceRoot and task are required to write agent reports.');
    }

    const reportDir = path.join(workspaceRoot, '.laven', 'agent-reports');
    fs.mkdirSync(reportDir, { recursive: true });

    const writtenFiles = [];
    const results = task.executionSummary || {};

    // 1. report.md
    const reportBody = [
      `# Laven Task Report: ${redactSecretsFromString(task.title || task.goal)}`,
      '',
      `- **Status:** ${task.status}`,
      `- **Created:** ${task.createdAt || new Date().toISOString()}`,
      `- **Provider:** ${task.providerName || task.provider || 'Configured AI'}`,
      `- **Model:** ${task.model || 'Default'}`,
      '',
      ReportGenerator.formatChatResponse(task),
      ''
    ].join('\n');
    const reportPath = path.join(reportDir, 'report.md');
    fs.writeFileSync(reportPath, redactSecretsFromString(reportBody), 'utf8');
    writtenFiles.push('.laven/agent-reports/report.md');

    // 2. plan.md (if plan exists)
    if (task.plan) {
      const planLines = [
        `# Execution Plan: ${redactSecretsFromString(task.plan.title || task.title)}`,
        '',
        redactSecretsFromString(task.plan.summary || ''),
        '',
        '## Steps',
        ...(task.plan.steps || []).map((s, idx) => `${idx + 1}. **${redactSecretsFromString(s.title)}** (${s.role}): ${redactSecretsFromString(s.description || '')}`),
        ''
      ];
      fs.writeFileSync(path.join(reportDir, 'plan.md'), redactSecretsFromString(planLines.join('\n')), 'utf8');
      writtenFiles.push('.laven/agent-reports/plan.md');
    }

    // 3. test-results.md (ONLY if terminal/test execution ran or was recorded)
    if (results.testResult) {
      const tr = results.testResult;
      const testMd = [
        '# Test & Verification Results',
        '',
        `- **Executed:** ${Boolean(tr.executed)}`,
        `- **Command:** \`${redactSecretsFromString(tr.command || 'N/A')}\``,
        `- **Outcome:** ${tr.executed ? (tr.passed ? `Passed (exit code ${tr.exitCode})` : `Failed (exit code ${tr.exitCode})`) : (tr.denied ? 'Denied by user' : 'Not executed')}`,
        '',
        tr.output ? `\`\`\`text\n${redactSecretsFromString(tr.output).slice(-4000)}\n\`\`\`` : ''
      ].join('\n');
      fs.writeFileSync(path.join(reportDir, 'test-results.md'), testMd, 'utf8');
      writtenFiles.push('.laven/agent-reports/test-results.md');
    }

    // 4. changed-files.patch (if patch diff exists)
    if (results.combinedDiff) {
      fs.writeFileSync(
        path.join(reportDir, 'changed-files.patch'),
        redactSecretsFromString(results.combinedDiff),
        'utf8'
      );
      writtenFiles.push('.laven/agent-reports/changed-files.patch');
    }

    results.reportFiles = writtenFiles;
    task.executionSummary = results;

    return {
      directory: reportDir,
      files: writtenFiles
    };
  }
}

module.exports = { ReportGenerator };
