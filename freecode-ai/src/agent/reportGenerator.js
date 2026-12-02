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

    // 1. Honest top-level status / completion summary
    if (task.status === AGENT_STATES.INVESTIGATION_COMPLETED) {
      lines.push('**Investigation complete — implementation not performed.**');
      if (results.summary) lines.push(`\n${redactSecretsFromString(results.summary)}`);
    } else if (task.status === AGENT_STATES.CANCELLED) {
      lines.push(`Task stopped: **${task.title || 'Coding Task'}**`);
      if (results.rejectionNote) {
        lines.push(`\n${results.rejectionNote}`);
      } else {
        lines.push('\nThe task was cancelled before completion.');
      }
    } else if (task.status === AGENT_STATES.FAILED) {
      lines.push(`Unable to complete **${task.title || 'task'}**.`);
      if (task.error) {
        lines.push(`\n**Error:** ${redactSecretsFromString(task.error)}`);
      }
    } else if (task.status === AGENT_STATES.WAITING_FOR_APPROVAL || task.status === AGENT_STATES.PAUSED || (task.planningCompleted && !task.executionCompleted)) {
      lines.push('Plan prepared. Workspace investigation and implementation are not yet completed.');
      if (plan && plan.summary) {
        lines.push(`\n${redactSecretsFromString(plan.summary)}`);
      }
    } else if (task.status === AGENT_STATES.COMPLETED) {
      lines.push(`**Completed:** ${redactSecretsFromString(results.summary || (plan && plan.summary) || task.title)}`);
    } else {
      lines.push(redactSecretsFromString(results.summary || task.title || 'Update from Laven.'));
    }

    // 2. Important changes made (when edits or review findings exist)
    if (Array.isArray(results.changesSummary) && results.changesSummary.length > 0) {
      lines.push('\n**Changes & Findings**');
      for (const item of results.changesSummary) {
        lines.push(`- ${redactSecretsFromString(item)}`);
      }

    } else if (task.status !== AGENT_STATES.INVESTIGATION_COMPLETED && task.planningCompleted && !task.executionCompleted && plan && Array.isArray(plan.steps) && plan.steps.length > 0) {
      lines.push('\n**Planned Steps**');
      plan.steps.forEach((step, idx) => {
        lines.push(`${idx + 1}. **${redactSecretsFromString(step.title)}** — ${redactSecretsFromString(step.description || '')}`);
      });
    }

    if (task.status === AGENT_STATES.INVESTIGATION_COMPLETED && Array.isArray(results.inspectedFiles)) {
      lines.push('\n**Files inspected**');
      if (results.inspectedFiles.length > 0) {
        results.inspectedFiles.forEach((file) => lines.push(`- \`${redactSecretsFromString(file)}\``));
      } else {
        lines.push('- No eligible files were inspected.');
      }
    }

    if (task.status === AGENT_STATES.INVESTIGATION_COMPLETED && Array.isArray(results.searchHits) && results.searchHits.length > 0) {
      lines.push('\n**Relevant evidence**');
      results.searchHits.slice(0, 12).forEach((hit) => {
        lines.push(`- \`${redactSecretsFromString(hit.filePath)}:${hit.line}\`: ${redactSecretsFromString(hit.preview)}`);
      });
    }

    // 3. Files created or modified (only real file operations)
    const allTouched = [
      ...created.map(f => `Created \`${f}\``),
      ...modified.map(f => `Modified \`${f}\``),
      ...deleted.map(f => `Deleted \`${f}\``)
    ];
    if (allTouched.length > 0) {
      lines.push('\n**Files Changed**');
      for (const f of allTouched) {
        lines.push(`- ${f}`);
      }
    } else if (results.rejectionNote && results.proposedFiles && results.proposedFiles.length > 0) {
      lines.push('\n**Files Changed**');
      lines.push('- None (proposed changes were rejected; no workspace files were modified).');
    }

    // 4. Commands actually executed & honest test status
    if (executedCmds.length > 0) {
      lines.push('\n**Commands Executed**');
      for (const cmd of executedCmds) {
        lines.push(`- \`${redactSecretsFromString(cmd.command)}\` (exit code ${cmd.exitCode})`);
      }
    }

    if (testResult) {
      lines.push('\n**Verification & Tests**');
      if (testResult.executed) {
        lines.push(`- Status: **${testResult.passed ? 'Passed' : 'Failed'}** (\`${redactSecretsFromString(testResult.command)}\`, exit code ${testResult.exitCode})`);
        if (testResult.summaryText) {
          lines.push(`- Details: ${redactSecretsFromString(testResult.summaryText)}`);
        }
        if (!testResult.passed && testResult.output) {
          const tail = redactSecretsFromString(testResult.output).slice(-1200).trim();
          if (tail) {
            lines.push(`\n\`\`\`text\n${tail}\n\`\`\``);
          }
        }
      } else if (testResult.denied) {
        lines.push(`- Not executed: permission to run \`${redactSecretsFromString(testResult.command)}\` was denied.`);
      } else {
        lines.push(`- ${redactSecretsFromString(testResult.summaryText || 'Tests were not executed.')}`);
      }
    }

    // 5. Remaining errors or limitations
    const limitations = Array.isArray(results.limitations) ? [...results.limitations] : [];
    if (limitations.length > 0) {
      lines.push('\n**Limitations & Remaining Items**');
      for (const lim of limitations) {
        lines.push(`- ${redactSecretsFromString(lim)}`);
      }
    }

    // 6. Report files link info if generated
    if (Array.isArray(results.reportFiles) && results.reportFiles.length > 0) {
      lines.push('\n**Generated Reports**');
      for (const rf of results.reportFiles) {
        lines.push(`- \`${rf}\``);
      }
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
