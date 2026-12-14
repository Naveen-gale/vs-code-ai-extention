'use strict';

/**
 * Deterministic task-understanding layer for Laven.
 * It adds structured intent metadata without making an extra provider call.
 */

const RISKY_RX = /\b(delete|remove|drop|truncate|reset\s+hard|force\s+push|publish|deploy|production|sudo|chmod|chown|rm\s+-rf|kill\s+process|uninstall|wipe|format)\b/i;
const FILE_RX = /\b[\w./-]+\.(?:js|jsx|cjs|mjs|ts|tsx|py|json|html|css|scss|md|java|go|rs|cpp|c|cs|php|rb|yml|yaml)\b/g;

class TaskUnderstandingEngine {
  static understand(goal, options = {}) {
    const originalRequest = String(goal || '').trim();
    const lower = originalRequest.toLowerCase();
    const types = [];

    if (/\b(find|locate|search|inspect|investigate|understand|explain|summarize|map)\b/i.test(originalRequest)) types.push('investigation');
    if (/\b(fix|repair|bug|debug|diagnose|root\s+cause|broken|error)\b/i.test(originalRequest)) types.push('debugging');
    if (/\b(edit|modify|update|patch|implement|add|create|refactor|change)\b/i.test(originalRequest)) types.push('coding');
    if (/\b(test|tests|pytest|jest|vitest|verify|validation|build|lint)\b/i.test(originalRequest)) types.push('testing');
    if (types.length > 1 || /\b(?:and|then|after)\b/i.test(originalRequest) && types.length > 0) types.push('multi_step');
    if (types.length === 0) types.push('chat');

    const relevantFiles = Array.isArray(options.relevantFiles)
      ? options.relevantFiles.map(String)
      : [];
    for (const match of originalRequest.match(FILE_RX) || []) {
      relevantFiles.push(match.replace(/^\.\/+/, '').replace(/\\/g, '/'));
    }

    const constraints = [];
    if (/^never\s+|must\s+not|do\s+not|don't/i.test(originalRequest)) constraints.push('Do not perform explicitly forbidden operations.');
    if (/\b(no\s+api\s*keys?|no\s+secrets?|without\s+dependencies?|minimal|targeted)\b/i.test(originalRequest)) {
      constraints.push('Keep changes scoped and avoid exposing credentials or adding unnecessary dependencies.');
    }
    if (/\bapproval|approve|ask\s+before|do\s+not\s+(edit|modify)\b/i.test(originalRequest)) {
      constraints.push('Respect existing approval gates.');
    }

    const acceptanceCriteria = [];
    if (types.includes('coding')) acceptanceCriteria.push('Only task-related files are modified.');
    if (types.includes('testing')) acceptanceCriteria.push('Relevant verification commands execute and report their real exit codes.');
    if (types.includes('debugging')) acceptanceCriteria.push('The root cause is supported by workspace evidence.');
    acceptanceCriteria.push('The final result distinguishes completed, partial, blocked, and failed work.');

    const missingEssentialInformation = [];
    if (RISKY_RX.test(originalRequest) && !/\b(confirm|approved|authorization|permission)\b/i.test(lower)) {
      missingEssentialInformation.push('Confirmation may be required before a risky or destructive operation.');
    }
    if (/\bfix|implement|create|add\b/i.test(originalRequest) && relevantFiles.length === 0 && !options.hasWorkspace) {
      missingEssentialInformation.push('The target project or files could not be identified.');
    }

    return {
      originalRequest,
      intendedOutcome: types.includes('debugging')
        ? 'Identify and safely correct the reported defect.'
        : types.includes('coding')
          ? 'Implement the requested workspace change.'
          : types.includes('testing')
            ? 'Execute relevant verification and report evidence.'
            : types.includes('investigation')
              ? 'Investigate the project and provide evidence-based findings.'
              : 'Answer the request without unnecessary workspace execution.',
      taskType: types.length === 1 ? types[0] : 'multi_step',
      taskTypes: types.filter((v, i, a) => a.indexOf(v) === i),
      project: options.projectName || (options.workspaceRoot ? 'Current VS Code workspace' : 'No workspace selected'),
      relevantFiles: Array.from(new Set(relevantFiles)),
      constraints,
      acceptanceCriteria,
      missingEssentialInformation,
      riskyOperations: RISKY_RX.test(originalRequest)
        ? (originalRequest.match(RISKY_RX) || []).map(v => String(v).toLowerCase())
        : [],
      preserveOriginalRequest: true
    };
  }

  static augmentPlan(plan, understanding) {
    const source = plan && typeof plan === 'object' ? plan : {};
    const rawSteps = Array.isArray(source.steps) ? source.steps : [];
    const steps = rawSteps.map((step, index) => {
      const previousId = index > 0
        ? (rawSteps[index - 1].id || `step_${index}`)
        : null;
      const explicitDependencies = Array.isArray(step.dependencies) ? step.dependencies : [];
      return {
        ...step,
        id: String(step.id || `step_${index + 1}`),
        stepNumber: Number.isFinite(step.stepNumber) ? step.stepNumber : index + 1,
        role: step.role || 'Developer',
        dependencies: explicitDependencies.length > 0
          ? explicitDependencies
          : (previousId ? [previousId] : []),
        targetFiles: Array.isArray(step.targetFiles)
          ? step.targetFiles
          : (Array.isArray(source.targetFiles) ? source.targetFiles : []),
        expectedOutput: step.expectedOutput || step.description || step.title || 'Verified step output',
        acceptanceCriteria: Array.isArray(step.verificationCriteria)
          ? step.verificationCriteria
          : (Array.isArray(step.acceptanceCriteria) ? step.acceptanceCriteria : (understanding.acceptanceCriteria || [])),
        completionStatus: step.status || 'PENDING',
        retryStatus: step.retryStatus || 'NONE',
        failureReason: step.failureReason || step.lastError || null
      };
    });

    return {
      ...source,
      understanding,
      acceptanceCriteria: Array.isArray(source.acceptanceCriteria)
        ? source.acceptanceCriteria
        : understanding.acceptanceCriteria,
      constraints: Array.isArray(source.constraints)
        ? source.constraints
        : understanding.constraints,
      steps
    };
  }
}

module.exports = { TaskUnderstandingEngine };
