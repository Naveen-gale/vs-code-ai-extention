'use strict';

/**
 * Stage 08 Deep Bug Investigation & Root Cause Analysis Engine.
 * Coordinates BugParser -> Stage 07 ProjectUnderstanding -> Cross-File ExecutionTracer ->
 * Optional UniversalFailover/Provider Synthesis -> RootCauseAnalyzer -> Honest Markdown Report.
 *
 * Strictly READ-ONLY: never writes/deletes files or executes shell commands.
 */

const { parseBugReport } = require('./bugParser');
const { traceBugExecutionPath } = require('./executionTracer');
const { analyzeRootCause, ConfidenceLevel } = require('./rootCauseAnalyzer');
const { UniversalFailoverService } = require('../../providers/universalFailoverService');
const { redactSecretsFromString } = require('../taskPersistence');

const BUG_RCA_SYSTEM_PROMPT = `You are Laven's Stage 08 Deep Bug Investigator & Root Cause Analyst.
Strictly read-only mode. Analyze ONLY the traced files, execution path, and static evidence provided.
Rules:
- NEVER invent file paths, symbols, line numbers, or test results not present in the provided trace.
- Output ONLY valid JSON:
{
  "rootCause": "Concise root cause statement backed by observed lines",
  "why": "Mechanism explaining how trigger leads to symptom",
  "confidence": "confirmed_root_cause | strongly_supported_hypothesis | possible_contributing_factor | unverified_suspicion | insufficient_evidence",
  "affectedFiles": ["relative/path/to/file.js"],
  "proposedFix": "Clear description of the minimal fix (do not apply; user approval required)",
  "regressionTestPlan": ["Targeted verification test step"],
  "summary": "Brief beginner-friendly synthesis referencing exact files and symbols"
}`;

function parseSafeLlmRcaJson(rawText) {
  const cleaned = String(rawText || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<reasoning>[\s\S]*?<\/reasoning>/gi, '')
    .trim();
  const fence = cleaned.match(/```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```/i);
  const candidate = fence && fence[1] ? fence[1].trim() : cleaned;
  try {
    const parsed = JSON.parse(candidate);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (_) {
    const s = candidate.indexOf('{');
    const e = candidate.lastIndexOf('}');
    if (s !== -1 && e > s) {
      try {
        const parsed = JSON.parse(candidate.slice(s, e + 1));
        return parsed && typeof parsed === 'object' ? parsed : null;
      } catch (__) {}
    }
    return null;
  }
}

class BugInvestigationEngine {
  /**
   * @param {object} [deps]
   */
  constructor(deps = {}) {
    this.projectEngine = deps.projectEngine || null;
    this.providerManager = deps.providerManager || null;
    this.secretManager = deps.secretManager || null;
    this.usageTracker = deps.usageTracker || null;
    this.quotaManager = deps.quotaManager || null;
    this.providerFactory = deps.providerFactory || null;
  }

  /**
   * Investigate a reported bug across files and return evidence-backed RCA without modifying workspace.
   * @param {string} bugDescription
   * @param {object} [options]
   */
  async investigate(bugDescription, options = {}) {
    const signal = options.signal || null;
    const parsedBug = parseBugReport(bugDescription, {
      failureOutput: options.failureOutput,
      requireContextOnGeneric: options.requireContextOnGeneric === true
    });

    const traceResult = traceBugExecutionPath({
      workspaceRoot: options.workspaceRoot,
      workspaceRoots: options.workspaceRoots,
      parsedBug,
      projectEngine: options.projectEngine || this.projectEngine,
      projectUnderstanding: options.projectUnderstanding || null,
      signal,
      maxFiles: Number.isFinite(options.maxFiles) ? options.maxFiles : 12,
      maxBytesPerFile: Number.isFinite(options.maxBytesPerFile) ? options.maxBytesPerFile : 8000,
      maxTotalBytes: Number.isFinite(options.maxTotalBytes) ? options.maxTotalBytes : 48000,
      maxHops: Number.isFinite(options.maxHops) ? options.maxHops : 3
    });

    let llmFindings = null;
    let llmUsage = null;
    let failoverHistory = [];
    let selectedProvider = null;
    let selectedModel = null;
    let interrupted = Boolean(signal && signal.aborted);
    let providerError = null;

    // Static analysis pre-pass so evidence is never lost even if LLM fails/times out
    const staticPreAnalysis = analyzeRootCause({ parsedBug, traceResult });

    if (!interrupted && options.skipLlm !== true && traceResult.inspectedFiles.length > 0) {
      const prompt = this._buildBoundedLlmPrompt(parsedBug, traceResult, staticPreAnalysis);
      try {
        if (options.providerInstance && typeof options.providerInstance.complete === 'function') {
          const resp = await options.providerInstance.complete([{ role: 'user', content: prompt }], {
            systemPrompt: BUG_RCA_SYSTEM_PROMPT,
            model: options.model || options.providerInstance.model,
            maxTokens: 600,
            temperature: 0.1,
            signal,
            taskType: 'agent'
          });
          llmUsage = resp && resp.usage ? resp.usage : null;
          llmFindings = parseSafeLlmRcaJson(resp && resp.text);
          if (!llmFindings && resp && resp.text) {
            llmFindings = { rootCause: staticPreAnalysis.rootCause.summary, summary: redactSecretsFromString(resp.text).slice(0, 800) };
          }
        } else if (this.providerManager) {
          const failoverSvc = new UniversalFailoverService({
            providerManager: this.providerManager,
            secretManager: this.secretManager,
            usageTracker: this.usageTracker,
            quotaManager: this.quotaManager,
            providerFactory: this.providerFactory
          });
          const res = await failoverSvc.execute([{ role: 'user', content: prompt }], {
            initialProvider: options.providerId || null,
            systemPrompt: BUG_RCA_SYSTEM_PROMPT,
            maxTokens: 600,
            temperature: 0.1,
            signal,
            skipDiscovery: options.skipDiscovery !== false,
            taskType: 'agent',
            validateResult(resultPayload) {
              const respObj = resultPayload && resultPayload.response ? resultPayload.response : resultPayload;
              const rawText = respObj && typeof respObj.text === 'string' ? respObj.text : '';
              if (!rawText.trim()) {
                const err = new Error('Empty bug investigation response.');
                err.code = 'EMPTY_RESPONSE';
                throw err;
              }
              if (!parseSafeLlmRcaJson(rawText)) {
                const err = new Error('Malformed JSON in bug investigation response.');
                err.code = 'MALFORMED_RESPONSE';
                throw err;
              }
            }
          });
          selectedProvider = res.providerId;
          selectedModel = res.model;
          failoverHistory = res.failures || [];
          llmUsage = res.response && res.response.usage ? res.response.usage : null;
          llmFindings = parseSafeLlmRcaJson(res.response && res.response.text);
          if (!llmFindings && res.response && res.response.text) {
            llmFindings = { rootCause: staticPreAnalysis.rootCause.summary, summary: redactSecretsFromString(res.response.text).slice(0, 800) };
          }
        }
      } catch (err) {
        if (err && (err.code === 'CANCELLED' || err.name === 'AbortError' || (signal && signal.aborted))) {
          interrupted = true;
          providerError = 'Investigation cancelled during provider synthesis';
        } else {
          // Graceful degradation: preserve collected source evidence instead of failing blank
          failoverHistory = Array.isArray(err && err.failures) ? err.failures : [];
          providerError = redactSecretsFromString((err && err.message) || 'Provider synthesis unavailable');
        }
      }
    }

    const rca = analyzeRootCause({
      parsedBug,
      traceResult,
      llmFindings,
      interrupted,
      providerError
    });

    if (selectedProvider || failoverHistory.length > 0 || providerError) {
      rca.providerDiagnostics = {
        selectedProvider,
        selectedModel,
        failoverHistory,
        providerError
      };
    }

    rca.parsedBug = parsedBug;
    rca.usage = llmUsage;
    rca.readOnly = true;
    rca.inspectedFiles = traceResult.inspectedFiles.map(f => f.filePath);
    rca.searchHits = traceResult.searchHits;
    rca.partial = Boolean(interrupted || providerError || traceResult.limitReached || traceResult.missingFiles.length > 0);
    return rca;
  }

  _buildBoundedLlmPrompt(parsedBug, traceResult, staticPreAnalysis) {
    const fileSnippets = (traceResult.inspectedFiles || []).slice(0, 5).map(f => {
      const numbered = f.content
        .split(/\r?\n/)
        .slice(0, 80)
        .map((ln, idx) => `${idx + 1}: ${ln}`)
        .join('\n');
      return `--- ${f.filePath} ---\n${redactSecretsFromString(numbered)}`;
    }).join('\n\n');

    const pathLines = (traceResult.executionPath || [])
      .map(p => `${p.direction}[${p.hop}]: ${p.filePath} (${p.relation})`)
      .join('\n');

    return [
      `Bug Report: ${parsedBug.problemDescription}`,
      parsedBug.expectedBehavior ? `Expected: ${parsedBug.expectedBehavior}` : null,
      parsedBug.actualBehavior ? `Actual: ${parsedBug.actualBehavior}` : null,
      parsedBug.errorMessages.length > 0 ? `Errors: ${parsedBug.errorMessages.map(e => e.raw).join(' | ')}` : null,
      `Traced Execution Path:\n${pathLines || 'None'}`,
      `Static Pre-Analysis Evidence:\n${staticPreAnalysis.evidenceItems.slice(0, 4).map(e => `${e.filePath}:${e.startLine} (${e.symbolName}): ${e.explanation}`).join('\n') || 'None confirmed statically'}`,
      `Source Files (bounded, line-numbered):\n${fileSnippets}`
    ].filter(Boolean).join('\n\n');
  }
}

module.exports = {
  BugInvestigationEngine,
  ConfidenceLevel,
  parseBugReport
};
