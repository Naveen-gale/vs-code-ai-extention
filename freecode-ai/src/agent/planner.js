'use strict';

/**
 * Planner Workflow for Laven Coding Agent.
 * Produces structured backend execution plans with workspace awareness,
 * never leaking private internal reasoning (<think> blocks) to the user.
 */

const { AGENT_STATES } = require('./agentStates');
const { PromptBuilder } = require('../chat/promptBuilder');
const { ExecutionGraph, inferSubtaskKind } = require('./executionGraph');

const ALLOWED_STEP_ROLES = new Set([
  'Planner',
  'Investigator',
  'Developer',
  'Reviewer',
  'Tester',
  'Documentation'
]);

const ALLOWED_NEXT_STAGES = new Set([
  AGENT_STATES.INVESTIGATING,
  AGENT_STATES.WAITING_FOR_APPROVAL,
  AGENT_STATES.EDITING,
  AGENT_STATES.EXECUTING,
  AGENT_STATES.TESTING,
  AGENT_STATES.REVIEWING
]);

const PLANNER_SYSTEM_PROMPT = `You are Laven's backend Planner role inside VS Code.
Produce a concise engineering execution plan for the user's request.
Strict rules:
- Output ONLY valid JSON matching the schema below. No markdown prose outside JSON, no <think> blocks.
- Keep steps specific and concise.
- Choose shouldModify=true if the user asks to fix bugs, build features, improve/refactor code, or edit files.
- Choose shouldRunTests=true if the user asks to run/verify the project or tests, or after code fixes when tests exist.
- Only suggest files that likely exist or need creation based on the workspace summary.

Schema:
{
  "title": "Short 4-8 word task title",
  "summary": "1-2 sentence summary of the plan",
  "nextStage": "INVESTIGATING",
  "shouldModify": true,
  "shouldRunTests": true,
  "runTestsFirst": false,
  "suggestedCommand": "npm test",
  "targetFiles": ["path/to/relevant/file.js"],
  "requiredWork": ["Inspect relevant modules", "Prepare fix", "Verify tests"],
  "steps": [
    {
      "id": "step_1",
      "title": "Step title",
      "role": "Investigator",
      "kind": "investigate",
      "dependencies": [],
      "targetFiles": ["path/to/relevant/file.js"],
      "verificationCriteria": ["Relevant files and symbols identified"],
      "description": "Concise description"
    }
  ],
  "approvalNotes": "Concise approval note"
}`;

class Planner {
  /**
   * Build compact prompt for Planner.
   * @param {string} goal
   * @param {object} [options]
   */
  static buildPrompt(goal, options = {}) {
    const cleanGoal = PromptBuilder.compactText(String(goal || ''));
    let workspaceBlock = '';
    if (options.workspaceContext && options.workspaceContext.summaryText) {
      workspaceBlock = `\n${PromptBuilder.compactText(options.workspaceContext.summaryText)}`;
    } else if (options.workspaceScan) {
      const filesPreview = Array.isArray(options.workspaceScan.files)
        ? options.workspaceScan.files.slice(0, 40).join(', ')
        : '';
      const scriptsPreview = options.workspaceScan.packageJson && options.workspaceScan.packageJson.scripts
        ? JSON.stringify(options.workspaceScan.packageJson.scripts)
        : '';
      workspaceBlock = `\nWorkspace files: ${filesPreview || 'None detected'}${scriptsPreview ? `\npackage.json scripts: ${scriptsPreview}` : ''}`;
    } else if (options.contextSummary) {
      workspaceBlock = `\nContext:\n${PromptBuilder.compactText(options.contextSummary)}`;
    }

    const userContent = `Plan this task:\n\n${cleanGoal}${workspaceBlock}`;
    return {
      systemPrompt: PLANNER_SYSTEM_PROMPT,
      messages: [{ role: 'user', content: userContent }],
      estimatedInputTokens: PromptBuilder.estimateTokenCount(PLANNER_SYSTEM_PROMPT + userContent)
    };
  }

  static stripInternalReasoning(rawText) {
    if (typeof rawText !== 'string') return '';
    return rawText
      .replace(/<think>[\s\S]*?<\/think>/gi, '')
      .replace(/<reasoning>[\s\S]*?<\/reasoning>/gi, '')
      .trim();
  }

  static normalizeRole(rawRole) {
    const val = String(rawRole || '').trim().toLowerCase();
    for (const allowed of ALLOWED_STEP_ROLES) {
      if (allowed.toLowerCase() === val) return allowed;
    }
    if (val.includes('investigat') || val.includes('research') || val.includes('inspect')) return 'Investigator';
    if (val.includes('test') || val.includes('verif')) return 'Tester';
    if (val.includes('review') || val.includes('audit')) return 'Reviewer';
    if (val.includes('doc')) return 'Documentation';
    return 'Developer';
  }

  static deriveTitle(goal) {
    const clean = String(goal || '').replace(/\s+/g, ' ').trim();
    if (!clean) return 'Untitled Coding Task';
    const firstSentence = clean.split(/[.!?\n]/)[0].trim();
    if (firstSentence.length <= 64) return firstSentence;
    return `${firstSentence.slice(0, 61).trim()}...`;
  }

  static parsePlanResponse(rawText, goal) {
    const sanitized = Planner.stripInternalReasoning(rawText);
    if (!sanitized) {
      const err = new Error('Planner received an empty response from the AI provider.');
      err.code = 'EMPTY_PLAN_RESPONSE';
      err.stage = 'response_parsing';
      throw err;
    }

    let parsedJson = null;
    const unfenced = sanitized
      .replace(/^```(?:json)?\s*\r?\n?/i, '')
      .replace(/\r?\n?```\s*$/i, '')
      .trim();

    try {
      parsedJson = JSON.parse(unfenced);
    } catch (_) {
      const start = unfenced.indexOf('{');
      const end = unfenced.lastIndexOf('}');
      if (start !== -1 && end > start) {
        try {
          parsedJson = JSON.parse(unfenced.slice(start, end + 1));
        } catch (__) {
          parsedJson = null;
        }
      }
    }

    if (parsedJson && typeof parsedJson === 'object' && !Array.isArray(parsedJson)) {
      const title = String(parsedJson.title || '').trim() || Planner.deriveTitle(goal);
      const summary = String(parsedJson.summary || '').trim() || `Execution plan for: ${title}`;
      const rawNextStage = String(parsedJson.nextStage || AGENT_STATES.INVESTIGATING).toUpperCase().trim();
      const nextStage = ALLOWED_NEXT_STAGES.has(rawNextStage) ? rawNextStage : AGENT_STATES.INVESTIGATING;

      const rawSteps = Array.isArray(parsedJson.steps) ? parsedJson.steps : [];
      const steps = rawSteps
        .map((step, idx) => {
          if (typeof step === 'string') {
            const stepText = step.trim();
            return {
              id: `step_${idx + 1}`,
              stepNumber: idx + 1,
              title: stepText.slice(0, 80),
              role: 'Developer',
              kind: inferSubtaskKind({ title: stepText, role: 'Developer' }),
              dependencies: idx > 0 ? [`step_${idx}`] : [],
              targetFiles: [],
              verificationCriteria: [],
              description: stepText,
              status: 'pending'
            };
          }
          if (!step || typeof step !== 'object') return null;
          const stepId = String(step.id || `step_${idx + 1}`).trim();
          const stepTitle = String(step.title || step.name || `Step ${idx + 1}`).trim();
          const stepDesc = String(step.description || step.details || stepTitle).trim();
          const stepRole = Planner.normalizeRole(step.role);
          const stepDeps = Array.isArray(step.dependencies)
            ? step.dependencies.map(d => String(d || '').trim()).filter(Boolean)
            : [];
          const stepFiles = Array.isArray(step.targetFiles)
            ? step.targetFiles.map(f => String(f || '').trim()).filter(Boolean)
            : [];
          const verificationCriteria = Array.isArray(step.verificationCriteria)
            ? step.verificationCriteria.map(v => String(v || '').trim()).filter(Boolean)
            : (step.verificationCriteria ? [String(step.verificationCriteria).trim()] : []);
          return {
            id: stepId,
            stepNumber: idx + 1,
            title: stepTitle,
            role: stepRole,
            kind: inferSubtaskKind({ title: stepTitle, description: stepDesc, role: stepRole, kind: step.kind, command: step.command }),
            dependencies: stepDeps,
            targetFiles: stepFiles,
            command: step.command ? String(step.command).trim() : null,
            verificationCriteria,
            description: stepDesc,
            status: 'pending'
          };
        })
        .filter(Boolean);

      if (steps.length === 0) {
        steps.push({
          id: 'step_1',
          stepNumber: 1,
          title: 'Inspect relevant modules',
          role: 'Investigator',
          kind: 'investigate',
          dependencies: [],
          targetFiles: [],
          verificationCriteria: ['Inspect target modules'],
          description: `Review workspace files related to "${title}".`,
          status: 'pending'
        });
      }

      const requiredWork = Array.isArray(parsedJson.requiredWork)
        ? parsedJson.requiredWork.map(item => String(item || '').trim()).filter(Boolean)
        : steps.map(s => `[${s.role}] ${s.title}`);

      const targetFiles = Array.isArray(parsedJson.targetFiles)
        ? parsedJson.targetFiles.map(f => String(f || '').trim()).filter(Boolean)
        : [];

      const planResult = {
        title,
        summary,
        nextStage,
        shouldModify: parsedJson.shouldModify !== false,
        shouldRunTests: Boolean(parsedJson.shouldRunTests),
        runTestsFirst: Boolean(parsedJson.runTestsFirst),
        suggestedCommand: parsedJson.suggestedCommand ? String(parsedJson.suggestedCommand).trim() : null,
        targetFiles,
        requiredWork,
        steps,
        approvalNotes: String(parsedJson.approvalNotes || '').trim() || 'User approval required before workspace edits or command execution.'
      };
      planResult.executionGraph = ExecutionGraph.fromPlan(planResult).toJSON();
      return planResult;
    }

    // Fallback plain-text step parser
    const lines = unfenced.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    const extractedSteps = [];
    const nonStepLines = [];

    for (const line of lines) {
      const m = line.match(/^(?:\d+[.)]|[-*•])\s+(.+)$/);
      if (m) {
        const text = m[1].replace(/\*\*/g, '').trim();
        extractedSteps.push({
          id: `step_${extractedSteps.length + 1}`,
          stepNumber: extractedSteps.length + 1,
          title: text.slice(0, 72),
          role: Planner.normalizeRole(text),
          description: text,
          status: 'pending'
        });
      } else {
        nonStepLines.push(line.replace(/\*\*/g, ''));
      }
    }

    if (extractedSteps.length === 0) {
      extractedSteps.push({
        id: 'step_1',
        stepNumber: 1,
        title: 'Investigate workspace request',
        role: 'Investigator',
        description: nonStepLines.join(' ').slice(0, 280),
        status: 'pending'
      });
    }

    const title = Planner.deriveTitle(goal);
    const goalLower = String(goal || '').toLowerCase();
    const fallbackPlan = {
      title,
      summary: nonStepLines[0] || `Structured plan prepared for: ${title}`,
      nextStage: AGENT_STATES.INVESTIGATING,
      shouldModify: /\b(fix|build|create|implement|make|improve|refactor|update|edit)\b/.test(goalLower),
      shouldRunTests: /\b(test|run|diagnose|verify)\b/.test(goalLower),
      runTestsFirst: /\b(run\s+my\s+project|diagnose\s+errors?|run\s+(?:the\s+)?tests?)\b/.test(goalLower),
      suggestedCommand: null,
      targetFiles: [],
      requiredWork: extractedSteps.map(s => `[${s.role}] ${s.title}`),
      steps: extractedSteps,
      approvalNotes: 'User approval required before workspace edits or command execution.'
    };
    fallbackPlan.executionGraph = ExecutionGraph.fromPlan(fallbackPlan).toJSON();
    return fallbackPlan;
  }

  static async generatePlan({
    goal,
    providerInstance,
    model = null,
    signal = null,
    taskType = 'agent',
    workspaceScan = null,
    workspaceContext = null,
    contextSummary = '',
    maxTokens = 650,
    timeoutMs = 20000
  }) {
    if (!goal || typeof goal !== 'string' || !goal.trim()) {
      throw new Error('Task goal cannot be empty.');
    }
    if (!providerInstance || typeof providerInstance.complete !== 'function') {
      throw new Error('A valid provider instance with complete() is required for planning.');
    }

    const { systemPrompt, messages, estimatedInputTokens } = Planner.buildPrompt(goal, {
      workspaceScan,
      workspaceContext,
      contextSummary
    });

    const response = await providerInstance.complete(messages, {
      systemPrompt,
      model: model || providerInstance.model,
      maxTokens: Number.isFinite(maxTokens) ? maxTokens : 650,
      temperature: 0.2,
      signal,
      taskType,
      timeoutMs
    });

    if (!response || typeof response.text !== 'string' || response.text.trim().length === 0) {
      const err = new Error('Provider returned an empty response during task planning.');
      err.code = 'EMPTY_PLAN_RESPONSE';
      err.stage = 'response_parsing';
      throw err;
    }

    const plan = Planner.parsePlanResponse(response.text, goal);
    const completionEst = PromptBuilder.estimateTokenCount(response.text);
    const usage = response.usage && response.usage.totalTokens > 0
      ? {
        promptTokens: response.usage.promptTokens || estimatedInputTokens,
        completionTokens: response.usage.completionTokens || completionEst,
        totalTokens: response.usage.totalTokens,
        isEstimated: Boolean(response.usage.isEstimated)
      }
      : {
        promptTokens: estimatedInputTokens,
        completionTokens: completionEst,
        totalTokens: estimatedInputTokens + completionEst,
        isEstimated: true
      };

    return {
      plan,
      usage,
      model: response.model || model || providerInstance.model,
      provider: response.provider || providerInstance.providerId,
      estimatedInputTokens
    };
  }

  static async plan(goal, options = {}) {
    if (options && options.providerInstance) {
      return await Planner.generatePlan({ goal, ...options });
    }
    throw new Error('Planner.plan requires configured provider options.');
  }
}

module.exports = {
  Planner,
  PLANNER_SYSTEM_PROMPT,
  ALLOWED_STEP_ROLES,
  ALLOWED_NEXT_STAGES
};
