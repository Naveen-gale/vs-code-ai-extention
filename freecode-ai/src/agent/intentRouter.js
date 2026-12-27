'use strict';

/**
 * Lightweight Local Intent Router for Laven Unified Chat.
 * Zero extra LLM API calls: deterministically separates normal conversational Q&A,
 * workspace Coding Agent requests, and genuinely ambiguous prompts requiring short clarification.
 */

const IntentRoute = Object.freeze({
  CHAT: 'chat',
  AGENT: 'agent',
  INVESTIGATE: 'investigate',
  IMPLEMENT: 'implement',
  CLARIFY: 'clarify'
});

const CONVERSATIONAL_PREFIX = /^\s*(what\s+is|what\s+are|what's|explain|how\s+does|how\s+do|how\s+to|why\s+does|why\s+is|show\s+me\s+(?:an?\s+)?example|give\s+me\s+(?:an?\s+)?example|example\s+of|difference\s+between|compare|define|describe|tell\s+me\s+about|write\s+(?:a|an)\s+(?:simple\s+)?(?:function|snippet|example|program)\b)/i;

const WORKSPACE_NOUN_RX = /\b(my\s+project|this\s+project|the\s+project|our\s+project|my\s+app|this\s+app|existing\s+application|my\s+application|my\s+website|my\s+site|my\s+codebase|the\s+codebase|this\s+repo|my\s+repo|repository|workspace|directory|folder|package\.json|source\s+files?|all\s+files)\b/i;

const FILE_EXT_RX = /\b[\w./-]+\.(?:js|jsx|ts|tsx|py|html|css|scss|json|md|java|go|rs|cpp|c|cs|php|rb)\b/i;

const AGENT_ACTION_VERBS_RX = /\b(find\s+and\s+fix|find|search|locate|inspect|investigate|understand|map|summari[sz]e|fix\s+bugs?|debug|diagnose|refactor|implement|build|develop|develope|program|create|creat|modify|edit|update|patch|write(?:\s+file)?|wite|wright|apply|pply|aply|save|put|paste|insert|place|add\s+(?:feature|code|file)|make\s+.*\s+responsive|run\s+my\s+project|run\s+(?:the\s+)?tests?|run\s+it|test\s+suite|review\s+my\s+code|improve\s+its\s+quality|scan\s+files?|check\s+errors?)\b/i;

const INVESTIGATION_TARGET_RX = /\b(project|app|application|code|codebase|repo|repository|workspace|files?|folders?|directory|architecture|structure|function|class|login|auth|authentication|api|endpoint|route|routes|database|db|frontend|backend|service|component|module|test|tests|dependencies|entry\s*points?|bug|bugs|error|errors|exception|crash|failure|failures|root\s+cause|issue|issues|symptom|stack\s*trace)\b/i;

const PROJECT_QUESTION_RX = /^(?:where\s+(?:does|is|are)\b.*\b(?:start|entry|database|db|auth|authentication|route|api|endpoint|implemented|handled|defined)|which\s+(?:files?|modules?|tests?|components?|services?|endpoints?|routes?)\b.*\b(?:implement|depend|cover|related|call|affected|connected|import|handle)|how\s+does\b.*\b(?:authentication|auth|frontend|backend|api|routing|project|app|application|system|service)\b.*\b(?:work|communicate|connect|flow|interact)|what\s+files\s+are\s+(?:likely\s+)?affected|why\s+(?:does|is|are)\b.*\b(?:fail|failing|crash|crashing|throw|throwing|broken|wrong|returning))\b/i;

const AMBIGUOUS_SHORT_RX = /^\s*(?:fix\s+(?:this|it|bugs?)|improve\s+(?:this|it)|refactor\s+(?:this|it)|update\s+(?:this|it)|make\s+it\s+responsive|run\s+it|there\s+is\s+(?:a\s+)?bug|build\s+(?:a|an)\s+\w+(?:\s+\w+)?|add\s+\w+(?:\s+\w+)?)\s*[.!?]?\s*$/i;

/**
 * Determine whether a message should run in normal Chat, Coding Agent, or ask 1 clarification.
 * @param {string} text
 * @param {object} [options]
 * @param {string|null} [options.pendingClarificationGoal]
 * @param {boolean} [options.hasWorkspace]
 * @returns {{ route: 'chat'|'agent'|'clarify', reason: string, effectiveGoal: string, clarificationQuestion?: string }}
 */
function classifyIntent(text, options = {}) {
  const raw = String(text || '').trim();
  const lower = raw.toLowerCase();
  const previousTask = options.previousTask && typeof options.previousTask === 'object'
    ? options.previousTask
    : null;

  if (/^find\s+and\s+fix\b/i.test(raw) || /\bfind\s+and\s+fix\s+bugs?\b/i.test(raw)) {
    return {
      route: IntentRoute.AGENT,
      reason: 'Combined find-and-fix request remains in the read-only investigation Stage 03 boundary',
      effectiveGoal: raw
    };
  }

  const hasAnaphoricTarget = /\b(?:this|that|it|the\s+(?:file|code|fix|patch|suggested\s+changes?))\b/i.test(raw);
  const contextualImplementation = /^(?:(?:ok(?:ay|y)?|yes|please|also|now|then)\s+)*(?:fix|apply|pply|aply|do|change|update|implement|correct|patch|modify|edit|create|creat|add|write|wite|wright|save|put|paste|insert|place)\b/i.test(raw) ||
    /^(?:fix\s+(?:this|it)|(?:apply|pply|aply)\s+(?:that|this|it|the\s+suggested\s+changes?)|do\s+(?:it|that)|change\s+(?:this|it)|update\s+(?:this|it)|implement\s+(?:it|that)|correct\s+(?:it|this)|patch\s+(?:it|this)|(?:create|creat|write|wite|wright|add|save|put|paste)\s+(?:it|that|this|the\s+(?:file|code)))\b/i.test(raw);
  if (contextualImplementation && (
    options.hasRecentChatCode ||
    (previousTask && (
      previousTask.status === 'INVESTIGATION_COMPLETED' ||
      previousTask.status === 'WAITING_FOR_APPROVAL' ||
      previousTask.pendingApproval ||
      (hasAnaphoricTarget && (
        previousTask.investigationCompleted ||
        previousTask.status === 'COMPLETED' ||
        previousTask.status === 'CANCELLED' ||
        (previousTask.executionSummary && (
          previousTask.executionSummary.inspectedFiles?.length ||
          previousTask.executionSummary.proposedFiles?.length
        ))
      ))
    ))
  )) {
    return {
      route: IntentRoute.IMPLEMENT,
      reason: 'Implementation follow-up reuses the previous investigation, pending patch, or recent Chat code',
      effectiveGoal: raw
    };
  }

  const approvalTextMatch = raw.match(/^(approve|reject)\s+(?:the\s+|that\s+|this\s+)?(?:proposed\s+|suggested\s+)?(?:changes?|patch)[\s!.?]*$/i);
  if (approvalTextMatch) {
    const decisionVerb = approvalTextMatch[1].toLowerCase();
    return previousTask?.pendingApproval
      ? {
        route: IntentRoute.CHAT,
        approvalDecision: decisionVerb,
        reason: 'Approval command handled against the active pending approval request',
        effectiveGoal: raw
      }
      : {
        route: IntentRoute.CLARIFY,
        reason: 'No pending patch to approve or reject',
        effectiveGoal: raw,
        clarificationQuestion: 'There is no pending file change to approve or reject.'
      };
  }

  // Handle reply to a previous clarification prompt
  if (options.pendingClarificationGoal) {
    const wantsChat = /\b(just\s+explain|explain\s+only|example\s+only|chat\s+only|in\s+chat|don'?t\s+(?:edit|modify|touch)|conceptual)\b/i.test(lower);
    const wantsAgent = /\b(workspace|project|files?|apply|edit|modify|yes|please\s+do|go\s+ahead|run\s+in\s+project|fix\s+files)\b/i.test(lower);
    if (wantsChat && !wantsAgent) {
      return {
        route: IntentRoute.CHAT,
        reason: 'Follow-up clarified conversational chat',
        effectiveGoal: `${options.pendingClarificationGoal} (${raw})`
      };
    }
    if (wantsAgent) {
      return {
        route: IntentRoute.AGENT,
        reason: 'Follow-up confirmed workspace coding task',
        effectiveGoal: `${options.pendingClarificationGoal} — ${raw}`
      };
    }
  }

  // 1. Explicit code-execution or workspace action requests (strip `@` prefix so `@file.py` matches cleanly)
  const normalizedForMatch = raw.replace(/@((?:[\w.-]+[\\/])*[\w.-]+)/g, '$1');
  const hasWorkspaceRef = WORKSPACE_NOUN_RX.test(raw);
  const hasFileRef = FILE_EXT_RX.test(normalizedForMatch);
  const hasAgentVerb = AGENT_ACTION_VERBS_RX.test(raw);
  const hasInvestigationTarget = INVESTIGATION_TARGET_RX.test(raw);
  const hasCodeFence = raw.includes('```');

  if (AMBIGUOUS_SHORT_RX.test(raw) && !hasCodeFence && !hasWorkspaceRef && !previousTask) {
    return {
      route: IntentRoute.CLARIFY,
      reason: 'Ambiguous short request without explicit workspace vs chat scope',
      effectiveGoal: raw,
      clarificationQuestion: 'Would you like me to investigate and update files in your workspace, or just show an example in Chat?'
    };
  }

  const fileCreateTarget = hasFileRef || /\b(?:in\s+root|in\s+that\s+file|this\s+file|the\s+file|new\s+file|creat\s+file|create\s+file)\b/i.test(raw);
  const explicitFileCreateOrAdd = (fileCreateTarget && /\b(?:create|creat|write|wite|wright|add|make|generate|genrate|develop|develope|build|implement|code|program|save|put|paste|insert|place|apply|pply|aply)\b/i.test(raw)) ||
    /\b(?:create|creat|write|wite|wright|add|develop|develope)\s+(?:a\s+|the\s+|new\s+)?(?:file|script|module)\b/i.test(raw) ||
    (hasWorkspaceRef && /\b(?:develop|develope|create|creat)\b/i.test(raw));
  const explicitImplementation = /\b(?:fix|repair|implement|modify|edit|update|patch|correct|change|apply|pply|aply|develop|develope|propose\s+(?:a\s+)?fix)\b/i.test(raw) || explicitFileCreateOrAdd;
  const explicitInvestigation = /\b(?:find|locate|search|inspect|investigate|understand|scan|check|trace|debug|diagnose)\b/i.test(raw);
  const explicitFindAndModify = /\band\s+(?:fix|repair|patch|correct|update|modify|implement|write|propose\s+(?:a\s+)?fix)\b/i.test(raw);
  const explicitProjectUnderstanding =
    !hasCodeFence &&
    !explicitFileCreateOrAdd &&
    !explicitFindAndModify &&
    !explicitImplementation &&
    (
      (
        /\b(?:understand|map|architecture|entry\s*points?|dependencies|knowledge\s+graph)\b/i.test(raw) &&
        (hasWorkspaceRef || hasInvestigationTarget || options.hasWorkspace)
      ) ||
      (Boolean(options.hasWorkspace || hasWorkspaceRef) && PROJECT_QUESTION_RX.test(raw))
    );
  const explicitCommandRequest = /\b(?:run\s+(?:the\s+(?:terminal\s+)?command\s+|my\s+|the\s+)?(?:project|app|server|tests?|test\s+suite|build|npm\s+(?:test|install|run\s+[\w:-]+|-[vV]|--version)|(?:python3?|py)\s+(?:-[vV]|--version)|node\s+(?:-[vV]|--version)|git\s+(?:status|diff|log|branch|add|commit|init|checkout)|dir|ls|pwd|echo|pytest|pip\s+install|(?:(?:python3?|py|node)\s+)?(?:"[^"]+\.(?:py|js|cjs|mjs)"|'[^']+\.(?:py|js|cjs|mjs)'|[\w./-]+\.(?:py|js|cjs|mjs)\b))|install\s+(?:the\s+)?(?:dependencies|packages?|[a-z0-9@._/-]+)\b|npm\s+(?:install|test|run\s+[\w:-]+)\b|pip\s+install\b|pytest\b|start\s+(?:the\s+)?(?:dev\s+)?server\b|build\s+(?:the\s+)?project\b)/i.test(normalizedForMatch) || (hasFileRef && /\brun\s+it\b/i.test(normalizedForMatch));

  if (
    explicitProjectUnderstanding ||
    (
      explicitInvestigation &&
      (hasFileRef || hasWorkspaceRef || hasInvestigationTarget) &&
      !explicitFindAndModify &&
      !explicitCommandRequest &&
      !explicitFileCreateOrAdd &&
      !/\bpropose\s+(?:a\s+)?fix\b/i.test(raw) &&
      !/\bfind\s+and\s+fix\b/i.test(raw) &&
      !/^(?:please\s+|can\s+(?:you\s+)?)?(?:fix|implement|modify|edit|update|patch|apply|pply|aply|create|creat|write|wite|wright|develop|develope)\b/i.test(raw)
    )
  ) {
    return {
      route: IntentRoute.INVESTIGATE,
      reason: 'Explicit workspace investigation request',
      effectiveGoal: raw
    };
  }

  // Explicit run project / tests / scripts / build / install is an agent task
  if (
    !CONVERSATIONAL_PREFIX.test(raw) &&
    (
      (explicitCommandRequest && !explicitFileCreateOrAdd && !explicitImplementation) ||
      /\b(?:run\s+(?:my\s+|the\s+)?(?:project|app|server|tests?|test\s+suite|build|npm\s+test|(?:(?:python3?|py|node)\s+)?(?:"[^"]+\.(?:py|js|cjs|mjs)"|'[^']+\.(?:py|js|cjs|mjs)'|[\w./-]+\.(?:py|js|cjs|mjs)\b))|install\s+(?:the\s+)?dependencies\b|npm\s+(?:install|test|run\s+[\w:-]+)\b|pip\s+install\b|pytest\b|diagnose\s+errors?\b|start\s+(?:the\s+)?(?:dev\s+)?server\b|build\s+(?:the\s+)?project\b)/i.test(normalizedForMatch)
    )
  ) {
    return {
      route: IntentRoute.AGENT,
      reason: 'Workspace command execution / diagnostic request',
      effectiveGoal: raw
    };
  }

  // Pure conversational questions like "explain how to fix calc.js" should stay in Chat
  if (CONVERSATIONAL_PREFIX.test(raw) && !explicitFileCreateOrAdd && !hasWorkspaceRef && !/\b(?:apply|pply|aply|patch|modify|edit)\b/i.test(raw)) {
    return {
      route: IntentRoute.CHAT,
      reason: 'Conversational question or code explanation',
      effectiveGoal: raw
    };
  }

  if (explicitImplementation && (!explicitInvestigation || explicitFindAndModify || explicitFileCreateOrAdd) && !hasCodeFence) {
    return {
      route: IntentRoute.IMPLEMENT,
      reason: 'Explicit implementation request',
      effectiveGoal: raw
    };
  }

  if (hasCodeFence && /\b(explain|what\s+does|what\s+is|why)\b/i.test(raw) && !hasWorkspaceRef) {
    return {
      route: IntentRoute.CHAT,
      reason: 'Pasted code snippet explanation request',
      effectiveGoal: raw
    };
  }

  // Requests explicitly targeting project, existing app, website, codebase, or workspace files
  if ((hasWorkspaceRef && hasAgentVerb) || (hasFileRef && hasAgentVerb) || /\b(?:my\s+code|my\s+website|existing\s+application|my\s+project)\b/i.test(raw)) {
    return {
      route: IntentRoute.AGENT,
      reason: 'Workspace investigation, editing, or verification task',
      effectiveGoal: raw
    };
  }

  if (options.hasWorkspace && hasAgentVerb && hasInvestigationTarget) {
    return {
      route: IntentRoute.AGENT,
      reason: 'Workspace investigation request',
      effectiveGoal: raw
    };
  }

  // Ambiguous short action prompts that could mean either quick Chat example or workspace edit
  if (AMBIGUOUS_SHORT_RX.test(raw) && !hasCodeFence && !hasWorkspaceRef) {
    return {
      route: IntentRoute.CLARIFY,
      reason: 'Ambiguous short request without explicit workspace vs chat scope',
      effectiveGoal: raw,
      clarificationQuestion: 'Would you like me to investigate and update files in your workspace, or just show an example in Chat?'
    };
  }

  // Remaining agent action phrases with concrete multi-file or fix/review target -> clarify if no workspace mention, else chat
  if (hasAgentVerb && !hasWorkspaceRef && !hasFileRef && options.hasWorkspace && /\b(bugs?|project|files?|app|tests?|codebase)\b/i.test(raw)) {
    return {
      route: IntentRoute.AGENT,
      reason: 'Explicit project bugfix/test task',
      effectiveGoal: raw
    };
  }

  return {
    route: IntentRoute.CHAT,
    reason: 'Default conversational chat request',
    effectiveGoal: raw
  };
}

module.exports = {
  IntentRoute,
  classifyIntent
};
