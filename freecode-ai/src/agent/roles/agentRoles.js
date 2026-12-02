'use strict';

/**
 * Logical AI Roles & Role Registry for Laven Coding Agent.
 * Implements sequential backend roles:
 * Planner -> Investigator -> Developer -> Tester -> Reviewer -> Documentation.
 * All workspace edits and terminal executions pass strictly through approval gates.
 */

const { AGENT_STATES } = require('../agentStates');
const { PromptBuilder } = require('../../chat/promptBuilder');
const { fileTools } = require('../tools/fileTools');
const { searchTools } = require('../tools/searchTools');
const { editTools } = require('../tools/editTools');
const { testRunner } = require('../tools/testRunner');
const { ReportGenerator } = require('../reportGenerator');

const AGENT_ROLES = Object.freeze({
  PLANNER: 'Planner',
  INVESTIGATOR: 'Investigator',
  DEVELOPER: 'Developer',
  REVIEWER: 'Reviewer',
  TESTER: 'Tester',
  DOCUMENTATION: 'Documentation'
});

const DEVELOPER_SYSTEM_PROMPT = `You are Laven's backend Developer role.
Given the task goal, plan, and inspected workspace files, propose precise code changes.
Strict rules:
- Output ONLY valid JSON (no markdown outside JSON, no <think> blocks).
- Only include files that actually need changes to satisfy the task.
- Every item in "changes" must provide complete, clean replacement content in "newContent".
- If no file changes are needed (for instance, a pure code review/diagnostic with no edits required), return "changes": [] and populate "findings".

Schema:
{
  "summary": "Concise summary of proposed changes or findings",
  "findings": ["Optional review/bug findings"],
  "suggestedCommand": "Optional verification command such as npm test or null",
  "changes": [
    {
      "filePath": "relative/path/to/file.js",
      "action": "modify",
      "reason": "Why this edit is needed",
      "newContent": "complete updated file contents"
    }
  ]
}`;

function stripThinkingAndParseJson(rawText) {
  const cleaned = String(rawText || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<reasoning>[\s\S]*?<\/reasoning>/gi, '')
    .replace(/^```(?:json)?\s*\r?\n?/i, '')
    .replace(/\r?\n?```\s*$/i, '')
    .trim();

  if (!cleaned) {
    throw new Error('Provider returned an empty developer response.');
  }

  try {
    return JSON.parse(cleaned);
  } catch (_) {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start !== -1 && end > start) {
      try {
        return JSON.parse(cleaned.slice(start, end + 1));
      } catch (__) {}
    }
    return {
      summary: cleaned.slice(0, 600),
      findings: [],
      changes: [],
      suggestedCommand: null
    };
  }
}

class BaseAgentRole {
  constructor({ roleName, description, supportedStates = [], stageAvailable = true }) {
    this.roleName = roleName;
    this.description = description;
    this.supportedStates = supportedStates;
    this.stageAvailable = stageAvailable;
  }

  getMetadata() {
    return {
      roleName: this.roleName,
      description: this.description,
      supportedStates: [...this.supportedStates],
      stageAvailable: this.stageAvailable,
      implemented: Boolean(this.stageAvailable)
    };
  }

  async execute() {
    throw new Error(`Role "${this.roleName}" has no execute implementation.`);
  }
}

class PlannerRole extends BaseAgentRole {
  constructor(plannerModule = null) {
    super({
      roleName: AGENT_ROLES.PLANNER,
      description: 'Decomposes coding requests into structured execution plans.',
      supportedStates: [AGENT_STATES.PLANNING],
      stageAvailable: true
    });
    this._planner = plannerModule;
  }

  async execute(taskContext, deps = {}) {
    const planner = this._planner || require('../planner').Planner;
    return await planner.generatePlan({
      goal: taskContext.goal,
      workspaceScan: taskContext.workspaceScan || null,
      providerInstance: deps.providerInstance,
      model: deps.model,
      signal: deps.signal,
      taskType: 'agent'
    });
  }
}

class InvestigatorRole extends BaseAgentRole {
  constructor() {
    super({
      roleName: AGENT_ROLES.INVESTIGATOR,
      description: 'Scans workspace files and reads relevant context safely without modifying disk.',
      supportedStates: [AGENT_STATES.INVESTIGATING],
      stageAvailable: true
    });
  }

  /**
   * Pure local bounded workspace inspection (0 LLM calls).
   */
  async execute(taskContext) {
    const workspaceRoot = taskContext.workspaceRoot;
    if (!workspaceRoot) {
      return {
        workspaceRoot: null,
        files: [],
        packageJson: null,
        inspectedFiles: [],
        testDiscovery: { hasTests: false, command: null, source: null }
      };
    }

    const scan = fileTools.scanWorkspace(workspaceRoot, { maxEntries: 80 });
    const allFiles = scan.files || [];
    const targetCandidates = [];
    const seen = new Set();

    const addCandidate = (rel) => {
      const normalized = String(rel || '').replace(/\\/g, '/').replace(/^\.\//, '');
      if (normalized && !seen.has(normalized) && allFiles.includes(normalized)) {
        seen.add(normalized);
        targetCandidates.push(normalized);
      }
    };

    // 1. Add targetFiles predicted by Planner
    if (taskContext.plan && Array.isArray(taskContext.plan.targetFiles)) {
      taskContext.plan.targetFiles.forEach(addCandidate);
    }

    // 2. Match any filenames/keywords mentioned in goal
    const goalWords = String(taskContext.goal || '')
      .toLowerCase()
      .split(/[^a-z0-9_./-]+/)
      .filter(w => w.length >= 3);

    for (const file of allFiles) {
      const lower = file.toLowerCase();
      if (goalWords.some(w => lower.includes(w))) {
        addCandidate(file);
      }
    }

    // 3. Fallback to key source/entry files up to cap of 6 bounded files
    for (const file of allFiles) {
      if (targetCandidates.length >= 6) break;
      if (/\.(js|jsx|ts|tsx|py|html|css|json)$/i.test(file)) {
        addCandidate(file);
      }
    }

    const inspectedFiles = [];
    let totalContextChars = 0;
    const maxContextChars = 16000;

    for (const rel of targetCandidates.slice(0, 6)) {
      if (totalContextChars >= maxContextChars) break;
      try {
        const readRes = fileTools.readWorkspaceFile(workspaceRoot, rel, { maxBytes: 4500 });
        inspectedFiles.push(readRes);
        totalContextChars += readRes.content.length;
      } catch (_) {}
    }

    const searchHits = [];
    const bugTerms = ['error', 'todo', 'fixme', 'bug'];
    for (const term of bugTerms) {
      if (String(taskContext.goal || '').toLowerCase().includes(term)) {
        searchHits.push(...searchTools.searchWorkspaceText(workspaceRoot, term, { maxMatches: 8 }));
        break;
      }
    }

    const testDiscovery = testRunner.detectTestCommand(workspaceRoot);

    return {
      workspaceRoot,
      files: allFiles,
      packageJson: scan.packageJson,
      inspectedFiles,
      searchHits,
      testDiscovery
    };
  }
}

class DeveloperRole extends BaseAgentRole {
  constructor() {
    super({
      roleName: AGENT_ROLES.DEVELOPER,
      description: 'Prepares concise file patches for explicit user approval without touching disk prematurely.',
      supportedStates: [AGENT_STATES.EDITING],
      stageAvailable: true
    });
  }

  async execute(taskContext, deps = {}) {
    const providerInstance = deps.providerInstance;
    if (!providerInstance || typeof providerInstance.complete !== 'function') {
      throw new Error('A valid AI provider is required for the Developer role.');
    }

    const investigation = taskContext.investigation || {};
    const inspectedText = (investigation.inspectedFiles || [])
      .map(f => `--- FILE: ${f.filePath} ---\n${PromptBuilder.compactText(f.content)}`)
      .join('\n\n');

    const errorContext = taskContext.lastFailureOutput
      ? `\n\nLatest command/test failure output:\n${taskContext.lastFailureOutput.slice(-2500)}`
      : '';

    const prompt = [
      `Goal: ${taskContext.goal}`,
      taskContext.plan ? `Plan summary: ${taskContext.plan.summary}` : '',
      `Workspace files available: ${(investigation.files || []).slice(0, 40).join(', ')}`,
      inspectedText ? `\nInspected File Contents:\n${inspectedText}` : '',
      errorContext
    ].filter(Boolean).join('\n');

    const estInput = PromptBuilder.estimateTokenCount(DEVELOPER_SYSTEM_PROMPT + prompt);
    const response = await providerInstance.complete(
      [{ role: 'user', content: prompt }],
      {
        systemPrompt: DEVELOPER_SYSTEM_PROMPT,
        model: deps.model || providerInstance.model,
        maxTokens: 2048,
        temperature: 0.2,
        signal: deps.signal,
        taskType: 'agent'
      }
    );

    const parsed = stripThinkingAndParseJson(response.text);
    const changes = Array.isArray(parsed.changes) ? parsed.changes : [];
    const patchSet = changes.length > 0 && taskContext.workspaceRoot
      ? editTools.preparePatchSet(changes, { workspaceRoot: taskContext.workspaceRoot })
      : { patchId: null, fileCount: 0, files: [], combinedDiff: '' };

    const completionEst = PromptBuilder.estimateTokenCount(response.text || '');
    const usage = response.usage && response.usage.totalTokens > 0
      ? response.usage
      : {
        promptTokens: estInput,
        completionTokens: completionEst,
        totalTokens: estInput + completionEst,
        isEstimated: true
      };

    return {
      summary: String(parsed.summary || '').trim(),
      findings: Array.isArray(parsed.findings) ? parsed.findings : [],
      suggestedCommand: parsed.suggestedCommand ? String(parsed.suggestedCommand).trim() : null,
      patchSet,
      usage
    };
  }
}

class TesterRole extends BaseAgentRole {
  constructor() {
    super({
      roleName: AGENT_ROLES.TESTER,
      description: 'Proposes verification commands and interprets executed test results honestly.',
      supportedStates: [AGENT_STATES.TESTING],
      stageAvailable: true
    });
  }

  async execute(taskContext) {
    const detected = taskContext.workspaceRoot
      ? testRunner.detectTestCommand(taskContext.workspaceRoot)
      : { hasTests: false, command: null, source: null };
    return {
      recommendedCommand: taskContext.explicitCommand || detected.command,
      hasTests: Boolean(taskContext.explicitCommand || detected.hasTests),
      source: detected.source
    };
  }
}

class ReviewerRole extends BaseAgentRole {
  constructor() {
    super({
      roleName: AGENT_ROLES.REVIEWER,
      description: 'Validates completion criteria and compiles factual verification results.',
      supportedStates: [AGENT_STATES.REVIEWING],
      stageAvailable: true
    });
  }

  async execute(taskContext) {
    const editsRequested = Boolean(taskContext.plan && taskContext.plan.shouldModify);
    const testsRequested = Boolean(
      (taskContext.plan && taskContext.plan.shouldRunTests) ||
      /\b(run\s+.*(?:tests?|project)|diagnose\s+errors?)\b/i.test(taskContext.goal || '')
    );

    const filesModified = taskContext.filesModified || [];
    const filesCreated = taskContext.filesCreated || [];
    const filesDeleted = taskContext.filesDeleted || [];
    const testResult = taskContext.testResult || null;
    const editsRejected = Boolean(taskContext.editsRejected);
    const findings = taskContext.findings || [];

    const limitations = [];
    let verificationSatisfied = true;

    if (editsRejected) {
      verificationSatisfied = false;
      limitations.push('Proposed file modifications were rejected by the user.');
    }

    if (testsRequested) {
      if (!testResult || !testResult.executed) {
        if (testResult && testResult.denied) {
          verificationSatisfied = false;
          limitations.push(`Verification command (${testResult.command}) was denied by the user and did not execute.`);
        } else {
          verificationSatisfied = false;
          limitations.push('Verification tests were not executed.');
        }
      } else if (!testResult.passed) {
        verificationSatisfied = false;
        limitations.push(`Verification command "${testResult.command}" failed with exit code ${testResult.exitCode}.`);
      }
    } else if (testResult && testResult.executed && !testResult.passed) {
      verificationSatisfied = false;
      limitations.push(`Command "${testResult.command}" exited with code ${testResult.exitCode}.`);
    }

    if (editsRequested && filesModified.length === 0 && filesCreated.length === 0 && filesDeleted.length === 0 && findings.length === 0 && !editsRejected) {
      limitations.push('No code modifications were applied.');
    }

    return {
      executionCompleted: !editsRejected,
      verificationSatisfied,
      limitations
    };
  }
}

class DocumentationRole extends BaseAgentRole {
  constructor() {
    super({
      roleName: AGENT_ROLES.DOCUMENTATION,
      description: 'Formats the final user-facing response and optional sanitized reports.',
      supportedStates: [AGENT_STATES.REVIEWING, AGENT_STATES.COMPLETED],
      stageAvailable: true
    });
  }

  async execute(taskContext) {
    const formatted = ReportGenerator.formatChatResponse(taskContext.task);
    return { formatted };
  }
}

class RoleRegistry {
  constructor() {
    this._roles = new Map();
  }

  register(roleInstance) {
    if (!roleInstance || !roleInstance.roleName) {
      throw new Error('Role registration requires a valid roleName.');
    }
    this._roles.set(roleInstance.roleName, roleInstance);
    return roleInstance;
  }

  get(roleName) {
    return this._roles.get(roleName) || null;
  }

  has(roleName) {
    return this._roles.has(roleName);
  }

  list() {
    return Array.from(this._roles.values()).map(r => r.getMetadata());
  }

  static createDefault(plannerModule = null) {
    const registry = new RoleRegistry();
    registry.register(new PlannerRole(plannerModule));
    registry.register(new InvestigatorRole());
    registry.register(new DeveloperRole());
    registry.register(new ReviewerRole());
    registry.register(new TesterRole());
    registry.register(new DocumentationRole());
    return registry;
  }
}

module.exports = {
  AGENT_ROLES,
  BaseAgentRole,
  PlannerRole,
  InvestigatorRole,
  DeveloperRole,
  ReviewerRole,
  TesterRole,
  DocumentationRole,
  RoleRegistry
};
