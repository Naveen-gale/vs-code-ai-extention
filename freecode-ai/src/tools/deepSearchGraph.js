'use strict';

/**
 * Multi-step Deep Search Orchestrator built on the CommonJS StateGraph engine.
 *
 * Graph flow:
 *   plan -> search -> (evaluate -> search | synthesize | failed) -> END
 *
 * Guarantees:
 * - Only runs on providers/models verified for native web search.
 * - Executes up to 3 focused sub-queries, deduplicating queries and URLs.
 * - Requires real verified search evidence; never invents URLs or findings.
 * - Appends Sources programmatically from actual retrieved citations.
 * - Respects AbortSignal cancellation between every node.
 */

const { StateGraph, END } = require('./stateGraph');
const {
  getSearchCapability,
  normalizeSources,
  formatSourcesMarkdown,
  formatUnsupportedMessage
} = require('./searchCapabilities');
const { webSearchTool, classifySearchQuery } = require('./webSearchService');

const MAX_DEEP_SEARCH_QUERIES = 3;

function buildSubQueries(query) {
  const info = classifySearchQuery(query);
  if (info.kind === 'compare') {
    const ctx = info.context ? ` ${info.context}` : '';
    return [
      info.clean,
      `${info.subjectA}${ctx} official docs features`,
      `${info.subjectB}${ctx} official docs features`
    ].slice(0, MAX_DEEP_SEARCH_QUERIES);
  }
  if (info.kind === 'person' && info.entity) {
    return [
      info.entity,
      `${info.entity} linkedin OR github OR developer OR portfolio`,
      `${info.entity} projects OR profile`
    ].slice(0, MAX_DEEP_SEARCH_QUERIES);
  }
  if (info.kind === 'news') {
    return [
      info.clean,
      `${info.clean} official announcement`,
      `${info.clean} recent updates`
    ].slice(0, MAX_DEEP_SEARCH_QUERIES);
  }
  return [
    info.clean,
    `${info.clean} official docs`,
    `${info.clean} overview examples`
  ].slice(0, MAX_DEEP_SEARCH_QUERIES);
}

function buildDeepSearchMarkdown({ query, summaryText, findings, sources, searchCount, synthesisFailed }) {
  const lines = [];
  const cleanSummary = String(summaryText || '').trim();
  if (cleanSummary) {
    lines.push(cleanSummary);
  } else if (findings.length > 0) {
    lines.push(`- **Research summary** (${searchCount} verified web ${searchCount === 1 ? 'search' : 'searches'} for "${query}"):`);
    for (const f of findings) {
      if (f.text) lines.push('', `**${f.query}**`, f.text);
    }
  }
  if (synthesisFailed && findings.length > 0) {
    lines.push('', '- **Note:** Summary synthesis step failed; showing verified search findings directly.');
  }
  if (Array.isArray(sources) && sources.length > 0) {
    lines.push('', `**Sources (${sources.length})**`, formatSourcesMarkdown(sources));
  } else {
    lines.push('', '- **Sources:** Searches executed, but no source URLs were returned.');
  }
  return lines.join('\n').trim();
}

/**
 * Execute multi-step `/deep search <query>`.
 */
async function runDeepSearch({
  query,
  providerId,
  model,
  apiKey,
  baseUrl,
  signal,
  onProgress,
  timeoutMs = 45000,
  searchExecutor = null,
  synthesizeFn = null
}) {
  const trimmedQuery = String(query || '').trim();
  if (!trimmedQuery) {
    return {
      ok: false,
      error: 'MISSING_QUERY',
      markdown: '- Usage: `/deep search <topic>`\n- Example: `/deep search compare React and Vue for modern frontend development`'
    };
  }

  const capability = getSearchCapability(providerId, model);
  if (!capability.supported) {
    return {
      ok: false,
      unsupported: true,
      error: 'SEARCH_UNSUPPORTED',
      capability,
      markdown: formatUnsupportedMessage(capability)
    };
  }

  if (!apiKey) {
    return {
      ok: false,
      error: 'MISSING_API_KEY',
      markdown: `- **Deep Search failed:** No API key is configured for **${capability.providerName}**.`
    };
  }

  const emitProgress = (msg) => {
    if (typeof onProgress === 'function') {
      try { onProgress(msg); } catch (_) {}
    }
  };

  const graph = new StateGraph()
    .addNode('plan', async (state) => {
      const seen = new Set();
      const planned = [];
      for (const q of buildSubQueries(state.query)) {
        const key = q.toLowerCase().replace(/\s+/g, ' ').trim();
        if (!key || seen.has(key)) continue;
        seen.add(key);
        planned.push(q.trim());
      }
      emitProgress(`Deep Search: planned ${planned.length} queries...`);
      return {
        plannedQueries: planned,
        cursor: 0,
        findings: [],
        sources: [],
        errors: [],
        totalUsage: { promptTokens: 0, completionTokens: 0, totalTokens: 0, isEstimated: false }
      };
    })
    .addNode('search', async (state, runtime) => {
      const idx = state.cursor;
      const subQuery = state.plannedQueries[idx];
      emitProgress(`Deep Search (${idx + 1}/${state.plannedQueries.length}): searching "${subQuery.slice(0, 48)}"...`);

      try {
        const result = typeof searchExecutor === 'function'
          ? await searchExecutor({
            query: subQuery,
            providerId: capability.providerId,
            model: capability.model,
            apiKey,
            baseUrl,
            signal: runtime.signal,
            timeoutMs
          })
          : await webSearchTool.invoke({
            query: subQuery,
            providerId: capability.providerId,
            model: capability.model,
            apiKey,
            baseUrl,
            timeoutMs
          }, { signal: runtime.signal });

        if (!result || !result.searchVerified) {
          return {
            cursor: idx + 1,
            errors: [...state.errors, { query: subQuery, reason: 'No verified search evidence returned.' }]
          };
        }

        const findingText = String(result.text || '').trim();
        const findingSources = Array.isArray(result.sources) ? result.sources : [];
        if (!findingText && findingSources.length === 0) {
          return {
            cursor: idx + 1,
            errors: [...state.errors, { query: subQuery, reason: 'Search returned no text or source URLs.' }]
          };
        }

        const mergedSources = normalizeSources([...state.sources, ...findingSources]);
        const nextUsage = {
          promptTokens: state.totalUsage.promptTokens + (result.usage?.promptTokens || 0),
          completionTokens: state.totalUsage.completionTokens + (result.usage?.completionTokens || 0),
          totalTokens: state.totalUsage.totalTokens + (result.usage?.totalTokens || 0),
          isEstimated: state.totalUsage.isEstimated || Boolean(result.usage?.isEstimated)
        };

        return {
          cursor: idx + 1,
          findings: [
            ...state.findings,
            {
              query: subQuery,
              text: findingText,
              sourceCount: findingSources.length
            }
          ],
          sources: mergedSources,
          totalUsage: nextUsage
        };
      } catch (err) {
        if (runtime.signal?.aborted || err.name === 'AbortError' || err.code === 'CANCELLED') {
          throw err;
        }
        return {
          cursor: idx + 1,
          errors: [...state.errors, { query: subQuery, reason: err.message || String(err) }]
        };
      }
    })
    .addNode('synthesize', async (state, runtime) => {
      if (state.findings.length === 1 || typeof synthesizeFn !== 'function') {
        return {
          summaryText: state.findings.length === 1 ? state.findings[0].text : '',
          synthesisFailed: false
        };
      }

      emitProgress(`Deep Search: synthesizing ${state.findings.length} verified findings...`);
      const digest = state.findings
        .map((f, i) => `### Finding ${i + 1}: ${f.query}\n${f.text}`)
        .join('\n\n')
        .slice(0, 9000);
      const sourceHints = state.sources
        .slice(0, 12)
        .map((s, i) => `[${i + 1}] ${s.title} (${s.domain})`)
        .join('\n');

      const queryInfo = classifySearchQuery(state.query);
      const synthGuidance = queryInfo.kind === 'compare'
        ? 'Write a concise synthesis in short bullet points comparing key facts, differences, and a clear recommendation if supported by the findings. Do not write a Sources URL list — Laven appends verified URLs automatically.'
        : 'Write a concise, accurate summary in short bullet points focused strictly on the target subject using only verified findings that match it. Ignore unrelated people or topics that only share part of the name. Do not ask for a comparison or recommendation unless requested. Do not write a Sources URL list — Laven appends verified URLs automatically.';

      try {
        const res = await synthesizeFn({
          prompt: [
            `Original question: ${state.query}`,
            '',
            'Verified web findings:',
            digest,
            sourceHints ? `\nVerified source list (do not invent any other URLs):\n${sourceHints}` : '',
            '',
            synthGuidance
          ].join('\n'),
          signal: runtime.signal
        });
        const text = res && typeof res.text === 'string' ? res.text.trim() : '';
        const nextUsage = res && res.usage ? {
          promptTokens: state.totalUsage.promptTokens + (res.usage.promptTokens || 0),
          completionTokens: state.totalUsage.completionTokens + (res.usage.completionTokens || 0),
          totalTokens: state.totalUsage.totalTokens + (res.usage.totalTokens || 0),
          isEstimated: state.totalUsage.isEstimated || Boolean(res.usage.isEstimated)
        } : state.totalUsage;
        return {
          summaryText: text,
          synthesisFailed: !text,
          totalUsage: nextUsage
        };
      } catch (err) {
        if (runtime.signal?.aborted || err.name === 'AbortError' || err.code === 'CANCELLED') {
          throw err;
        }
        return { summaryText: '', synthesisFailed: true };
      }
    })
    .addNode('failed', async (state) => {
      const reasons = state.errors.slice(0, 3).map(e => `- \`${e.query}\`: ${e.reason}`).join('\n');
      return {
        failedMarkdown: [
          `- **Deep Search could not verify any live web results** using **${capability.providerName}** (\`${capability.model}\`).`,
          reasons || '- No search evidence or citations were returned.'
        ].join('\n')
      };
    })
    .setEntryPoint('plan')
    .addEdge('plan', 'search')
    .addConditionalEdges('search', (state) => {
      if (state.cursor < state.plannedQueries.length && state.cursor < MAX_DEEP_SEARCH_QUERIES) {
        return 'search';
      }
      return state.findings.length > 0 ? 'synthesize' : 'failed';
    })
    .addEdge('synthesize', END)
    .addEdge('failed', END);

  const finalState = await graph.compile({ maxSteps: 10 }).invoke({ query: trimmedQuery }, { signal });

  if (finalState.failedMarkdown) {
    return {
      ok: false,
      unverified: true,
      error: 'DEEP_SEARCH_NO_VERIFIED_RESULTS',
      errors: finalState.errors,
      markdown: finalState.failedMarkdown
    };
  }

  return {
    ok: true,
    provider: capability.providerId,
    model: capability.model,
    searchCount: finalState.findings.length,
    findings: finalState.findings,
    sources: finalState.sources,
    errors: finalState.errors,
    usage: finalState.totalUsage.totalTokens > 0 ? finalState.totalUsage : null,
    markdown: buildDeepSearchMarkdown({
      query: trimmedQuery,
      summaryText: finalState.summaryText,
      findings: finalState.findings,
      sources: finalState.sources,
      searchCount: finalState.findings.length,
      synthesisFailed: finalState.synthesisFailed
    })
  };
}

module.exports = {
  MAX_DEEP_SEARCH_QUERIES,
  buildSubQueries,
  runDeepSearch
};
