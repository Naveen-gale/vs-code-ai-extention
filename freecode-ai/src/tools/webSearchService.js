'use strict';

/**
 * Web Search Command Parser, Reusable Tool Definition & Output Formatter.
 * Strictly requires verified server-side search evidence before reporting success.
 */

const { defineTool } = require('./stateGraph');
const { PROVIDERS } = require('../config/providers');
const {
  getSearchCapability,
  formatSourcesMarkdown,
  formatUnsupportedMessage
} = require('./searchCapabilities');
const { executeNativeWebSearch } = require('./searchAdapters');

const DEFAULT_FALLBACK_SEARCH_MODELS = Object.freeze({
  [PROVIDERS.OPENAI]: 'gpt-4o-mini',
  [PROVIDERS.GEMINI]: 'gemini-2.5-flash-lite',
  [PROVIDERS.GROQ]: 'openai/gpt-oss-120b'
});

const GEMINI_FREE_TIER_GROUNDING_MODEL = 'gemini-2.5-flash-lite';
const MAX_SEARCH_CANDIDATES = 4;

/**
 * Classify a native search error into a compact, actionable category.
 */
function classifySearchError(err) {
  const status = err && Number.isFinite(Number(err.status)) ? Number(err.status) : 0;
  const raw = String((err && err.message) || err || '').replace(/\s+/g, ' ').trim();
  if (status === 429 || /exceeded your current quota|resource_exhausted|\bquota\b|rate[- ]?limit|too many requests/i.test(raw)) {
    return { kind: 'quota', status, short: 'Quota / rate limit exceeded', retryable: true, raw };
  }
  if (status === 401 || status === 403 || /invalid api key|unauthorized|permission denied/i.test(raw)) {
    return { kind: 'auth', status, short: 'Invalid API key or permission denied', retryable: false, raw };
  }
  if (status === 404 || /model .* not found|is not found/i.test(raw)) {
    return { kind: 'not_found', status, short: 'Search model unavailable', retryable: true, raw };
  }
  if (status >= 500 || /timeout|timed out|network|econnreset|enotfound|fetch failed/i.test(raw)) {
    return { kind: 'transient', status, short: status >= 500 ? `Provider error (HTTP ${status})` : 'Request timed out or network error', retryable: true, raw };
  }
  const compact = raw
    .replace(/\s*For more information on this error[\s\S]*$/i, '')
    .replace(/\s*To monitor your current usage[\s\S]*$/i, '')
    .trim()
    .slice(0, 140);
  return { kind: 'other', status, short: compact || 'Search request failed', retryable: false, raw };
}

/**
 * Build a bounded, deduplicated list of search-capable candidates:
 * 1. Active provider/model (if supported)
 * 2. Gemini 2.5 Flash-Lite fallback when active Gemini model is a different (e.g. 3+) model
 * 3. Other configured search-capable providers with API keys
 */
async function buildSearchCandidates({
  activeProvider,
  activeModel,
  configuredProviders = [],
  getProviderConfig = null,
  getApiKey = null
}) {
  const candidates = [];
  const seen = new Set();

  const pushCandidate = async (providerId, model, opts = {}) => {
    if (candidates.length >= MAX_SEARCH_CANDIDATES) return;
    const pid = String(providerId || '').trim().toLowerCase();
    const mod = String(model || '').trim();
    if (!pid || !mod) return;
    const cap = getSearchCapability(pid, mod);
    if (!cap.supported) return;
    const key = `${pid}:${mod.replace(/^models\//i, '').toLowerCase()}`;
    if (seen.has(key)) return;

    const apiKey = opts.hasKey !== undefined
      ? opts.apiKey
      : (typeof getApiKey === 'function' ? await getApiKey(pid) : null);
    if (!apiKey) return;

    let baseUrl = opts.baseUrl;
    if (baseUrl === undefined && typeof getProviderConfig === 'function') {
      const cfg = await getProviderConfig(pid);
      if (cfg && cfg.endpoint) baseUrl = cfg.endpoint;
    }

    seen.add(key);
    candidates.push({
      providerId: pid,
      providerName: cap.providerName,
      model: mod,
      apiKey,
      baseUrl
    });
  };

  const activePid = String(activeProvider || '').trim().toLowerCase();
  const activeMod = String(activeModel || '').trim();

  if (activePid) {
    const activeApiKey = typeof getApiKey === 'function' ? await getApiKey(activePid) : null;
    let activeBaseUrl;
    if (typeof getProviderConfig === 'function') {
      const cfg = await getProviderConfig(activePid);
      if (cfg && cfg.endpoint) activeBaseUrl = cfg.endpoint;
    }
    if (activeMod) {
      await pushCandidate(activePid, activeMod, { apiKey: activeApiKey, hasKey: true, baseUrl: activeBaseUrl });
    }
    // Gemini 3+ models often hit free-tier search quota (limit 0); try non-deprecated 2.5 Flash-Lite once.
    if (activePid === PROVIDERS.GEMINI && activeApiKey && activeMod.replace(/^models\//i, '').toLowerCase() !== GEMINI_FREE_TIER_GROUNDING_MODEL) {
      await pushCandidate(PROVIDERS.GEMINI, GEMINI_FREE_TIER_GROUNDING_MODEL, {
        apiKey: activeApiKey,
        hasKey: true,
        baseUrl: activeBaseUrl
      });
    }
  }

  const orderedOthers = Array.isArray(configuredProviders) ? configuredProviders : [];
  for (const pidRaw of orderedOthers) {
    if (candidates.length >= MAX_SEARCH_CANDIDATES) break;
    const pid = String(pidRaw || '').trim().toLowerCase();
    if (!DEFAULT_FALLBACK_SEARCH_MODELS[pid]) continue;
    let savedModel = null;
    let baseUrl;
    if (typeof getProviderConfig === 'function') {
      const cfg = await getProviderConfig(pid);
      if (cfg && cfg.model) savedModel = cfg.model;
      if (cfg && cfg.endpoint) baseUrl = cfg.endpoint;
    }
    const chosenModel = (savedModel && getSearchCapability(pid, savedModel).supported)
      ? savedModel
      : DEFAULT_FALLBACK_SEARCH_MODELS[pid];
    await pushCandidate(pid, chosenModel, { baseUrl });
  }

  return candidates;
}

/**
 * Format a clean, concise search failure message without raw provider URL dumps.
 */
function formatSearchErrorMarkdown(err, { isDeep = false, attempts = [] } = {}) {
  const title = isDeep ? 'Deep Search' : 'Web Search';
  const list = Array.isArray(attempts) ? attempts : [];
  const primary = list.length > 0 ? list[list.length - 1] : null;
  const info = classifySearchError(err || (primary && primary.error));

  if (list.length > 1) {
    const lines = [`- **${title} failed** (${list.length} attempts):`];
    for (const a of list.slice(0, MAX_SEARCH_CANDIDATES)) {
      const c = classifySearchError(a.error);
      lines.push(`  - ${a.providerName || a.providerId} (\`${a.model}\`): ${c.short}`);
    }
    if (list.some(a => classifySearchError(a.error).kind === 'quota')) {
      lines.push('- Check [Google AI Studio limits](https://aistudio.google.com/rate-limit) or switch to another provider with search quota.');
    }
    return lines.join('\n');
  }

  const target = primary ? ` (${primary.providerName || primary.providerId} · \`${primary.model}\`)` : '';
  if (info.kind === 'quota') {
    const hint = (primary && primary.providerId === PROVIDERS.GEMINI)
      ? 'Check [AI Studio limits](https://aistudio.google.com/rate-limit) or add a Groq/OpenAI key.'
      : 'Wait for quota reset or switch providers.';
    return `- **${title} quota exceeded**${target}.\n- ${hint}`;
  }
  return `- **${title} failed**${target}: ${info.short}`;
}

const NON_PERSON_TERM_RX = /\b(docs?|documentation|api|sdk|error|bug|install|tutorial|guide|how|what|why|when|where|best|latest|recent|today|news|release|version|price|weather|vs\.?|versus|compare|framework|library|react|vue|angular|node(?:\.js)?|python|java|rust|golang|sql|docker|git|github|linux|windows|aws|vite|npm|http|css|html|javascript|typescript|code|benchmark|performance|comparison|architecture|difference|tutorial|example|overview|202\d)\b/i;

/**
 * Classify a search query so query broadening and Deep Search sub-queries
 * match the user's intent (person/entity vs comparison vs news vs general).
 */
function classifySearchQuery(rawQuery) {
  const clean = String(rawQuery || '').replace(/\s+/g, ' ').trim();
  const cmpMatch = clean.match(/\bcompare\s+(.+?)\s+(?:and|vs\.?|versus)\s+(.+?)(?:\s+for\s+(.+))?$/i) ||
    clean.match(/^(.+?)\s+(?:vs\.?|versus)\s+(.+?)(?:\s+for\s+(.+))?$/i);
  if (cmpMatch) {
    return {
      kind: 'compare',
      clean,
      subjectA: cmpMatch[1].trim(),
      subjectB: cmpMatch[2].trim(),
      context: cmpMatch[3] ? cmpMatch[3].trim() : ''
    };
  }

  const whoMatch = clean.match(/^who\s+(?:is|was|are)\s+(.+?)\??$/i);
  if (whoMatch) {
    return {
      kind: 'person',
      clean,
      entity: whoMatch[1].trim().replace(/^["']|["']$/g, '')
    };
  }

  const words = clean.split(' ').filter(Boolean);
  if (words.length >= 1 && words.length <= 4 && !NON_PERSON_TERM_RX.test(clean) && !/[?/:=]/.test(clean)) {
    return {
      kind: 'person',
      clean,
      entity: clean.replace(/^["']|["']$/g, '')
    };
  }

  if (/\b(latest|recent|today|news|release|update|version|price|202\d)\b/i.test(clean)) {
    return { kind: 'news', clean };
  }

  return { kind: 'general', clean };
}

/**
 * Build one broadened fallback query when an initial verified search returns
 * empty text or no source URLs.
 */
function buildBroadenedQuery(rawQuery) {
  const info = classifySearchQuery(rawQuery);
  if (info.kind === 'person' && info.entity) {
    return `${info.entity} linkedin OR github OR developer OR portfolio`;
  }
  if (info.kind === 'compare') {
    return `${info.subjectA} vs ${info.subjectB}${info.context ? ` ${info.context}` : ''} official comparison`;
  }
  return `${info.clean} official OR overview`;
}

/**
 * Detect `/web search <query>` or `/deep search <query>` chat commands.
 * @param {string} rawText
 * @returns {{ mode: 'web'|'deep', query: string, missingQuery: boolean } | null}
 */
function parseSearchCommand(rawText) {
  const text = String(rawText || '').trim();
  const webMatch = text.match(/^\/web\s+search(?:\s+([\s\S]*))?$/i);
  if (webMatch) {
    const query = (webMatch[1] || '').trim();
    return { mode: 'web', query, missingQuery: query.length === 0 };
  }
  const deepMatch = text.match(/^\/deep\s+search(?:\s+([\s\S]*))?$/i);
  if (deepMatch) {
    const query = (deepMatch[1] || '').trim();
    return { mode: 'deep', query, missingQuery: query.length === 0 };
  }
  return null;
}

/**
 * Reusable LangChain-style search tool definition.
 */
const webSearchTool = defineTool({
  name: 'native_web_search',
  description: 'Runs native server-side web search via OpenAI Responses API, Gemini Google Search grounding, or Groq Browser Search.',
  validate(input) {
    if (!input || typeof input.query !== 'string' || !input.query.trim()) {
      throw new Error('Search query must be a non-empty string.');
    }
    return {
      query: input.query.trim(),
      providerId: String(input.providerId || '').trim().toLowerCase(),
      model: String(input.model || '').trim(),
      apiKey: input.apiKey,
      baseUrl: input.baseUrl,
      timeoutMs: input.timeoutMs || 45000
    };
  },
  async func(input, runtime = {}) {
    return await executeNativeWebSearch(input.providerId, {
      query: input.query,
      apiKey: input.apiKey,
      model: input.model,
      baseUrl: input.baseUrl,
      signal: runtime.signal,
      timeoutMs: input.timeoutMs
    });
  }
});

/**
 * Format verified single-step web search response as concise Markdown.
 */
function formatWebSearchMarkdown(result) {
  const lines = [];
  const answer = String(result.text || '').trim();
  if (answer) {
    lines.push(answer);
  }
  if (Array.isArray(result.sources) && result.sources.length > 0) {
    lines.push('', '**Sources**', formatSourcesMarkdown(result.sources));
  } else {
    lines.push('', '- **Sources:** Search ran, but the provider returned no source URLs.');
  }
  return lines.join('\n').trim();
}

/**
 * Run a verified single-step `/web search` request.
 */
async function runWebSearch({
  query,
  providerId,
  model,
  apiKey,
  baseUrl,
  signal,
  timeoutMs = 45000,
  searchExecutor = null
}) {
  const trimmedQuery = String(query || '').trim();
  if (!trimmedQuery) {
    return {
      ok: false,
      error: 'MISSING_QUERY',
      markdown: '- Usage: `/web search <your question>`\n- Example: `/web search latest Node.js LTS release`'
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
      markdown: `- **Web Search failed:** No API key is configured for **${capability.providerName}**.`
    };
  }

  const invokeSearch = async (q) => (
    typeof searchExecutor === 'function'
      ? await searchExecutor({ query: q, providerId: capability.providerId, model: capability.model, apiKey, baseUrl, signal, timeoutMs })
      : await webSearchTool.invoke(
        { query: q, providerId: capability.providerId, model: capability.model, apiKey, baseUrl, timeoutMs },
        { signal }
      )
  );

  let result = await invokeSearch(trimmedQuery);

  if (!result || !result.searchVerified) {
    return {
      ok: false,
      unverified: true,
      error: 'SEARCH_NOT_VERIFIED',
      markdown: [
        `- **Web Search not verified:** ${capability.providerName} (${capability.model}) returned a response without verifiable web search execution or citations.`,
        '- Result was not shown as a web search to avoid unverified claims.'
      ].join('\n')
    };
  }

  // If the first verified search came back empty or without URLs, retry once with a broadened query.
  const firstText = String(result.text || '').trim();
  const firstSources = Array.isArray(result.sources) ? result.sources : [];
  if (!firstText || firstSources.length === 0) {
    const broadened = buildBroadenedQuery(trimmedQuery);
    if (broadened && broadened.toLowerCase() !== trimmedQuery.toLowerCase()) {
      try {
        const retryResult = await invokeSearch(broadened);
        const retryText = retryResult ? String(retryResult.text || '').trim() : '';
        const retrySources = retryResult && Array.isArray(retryResult.sources) ? retryResult.sources : [];
        if (retryResult && retryResult.searchVerified && (retryText.length > firstText.length || retrySources.length > firstSources.length)) {
          result = retryResult;
        }
      } catch (err) {
        if (signal?.aborted || err?.name === 'AbortError' || err?.code === 'CANCELLED') {
          throw err;
        }
      }
    }
  }

  const finalText = String(result.text || '').trim();
  const finalSources = Array.isArray(result.sources) ? result.sources : [];
  if (!finalText && finalSources.length === 0) {
    return {
      ok: false,
      error: 'NO_SEARCH_RESULTS',
      provider: result.provider || capability.providerId,
      model: result.model || capability.model,
      usage: result.usage || null,
      markdown: `- No web results found for \`${trimmedQuery}\` via ${capability.providerName} (\`${capability.model}\`).`
    };
  }

  return {
    ok: true,
    provider: result.provider || capability.providerId,
    model: result.model || capability.model,
    text: finalText,
    sources: finalSources,
    searchQueries: Array.isArray(result.searchQueries) ? result.searchQueries : [],
    usage: result.usage || null,
    markdown: formatWebSearchMarkdown({ ...result, text: finalText, sources: finalSources })
  };
}

module.exports = {
  DEFAULT_FALLBACK_SEARCH_MODELS,
  GEMINI_FREE_TIER_GROUNDING_MODEL,
  MAX_SEARCH_CANDIDATES,
  classifySearchQuery,
  buildBroadenedQuery,
  parseSearchCommand,
  webSearchTool,
  formatWebSearchMarkdown,
  classifySearchError,
  buildSearchCandidates,
  formatSearchErrorMarkdown,
  runWebSearch
};
