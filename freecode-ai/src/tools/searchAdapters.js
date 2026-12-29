'use strict';

/**
 * Native Provider Web Search Adapters.
 * Uses the user's existing provider API key (no Tavily/Brave key required).
 * Enforces real search evidence verification: never treats an ungrounded LLM
 * answer as a successful web search.
 */

const { request, HttpError } = require('../utils/httpClient');
const { PROVIDERS } = require('../config/providers');
const { normalizeSources } = require('./searchCapabilities');

const SEARCH_SYSTEM_INSTRUCTION = [
  'Use your web search tool to answer accurately using current online sources.',
  'For a person, handle, or project name, also search with related terms like linkedin, github, portfolio, or developer if the plain query returns no matches.',
  'Do not substitute unrelated people who only share a first name.',
  'Always reply concisely in short bullet points with verified facts only.',
  'Do not invent URLs, titles, dates, or claims unsupported by search results.'
].join(' ');

function extractOpenAISources(data) {
  const rawSources = [];
  let searchCallCount = 0;
  const searchQueries = [];
  const output = Array.isArray(data && data.output) ? data.output : [];

  for (const item of output) {
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'web_search_call') {
      if (item.status !== 'failed') searchCallCount++;
      const action = item.action || {};
      if (typeof action.query === 'string' && action.query.trim()) {
        searchQueries.push(action.query.trim());
      }
      if (Array.isArray(action.queries)) {
        for (const q of action.queries) {
          if (typeof q === 'string' && q.trim()) searchQueries.push(q.trim());
        }
      }
      if (Array.isArray(action.sources)) {
        for (const s of action.sources) {
          if (typeof s === 'string') {
            rawSources.push({ url: s });
          } else if (s && typeof s === 'object') {
            rawSources.push({
              url: s.url || s.uri,
              title: s.title,
              publishedDate: s.published_date || s.publishedDate || s.date
            });
          }
        }
      }
    }
    if (Array.isArray(item.content)) {
      for (const part of item.content) {
        if (part && Array.isArray(part.annotations)) {
          for (const ann of part.annotations) {
            if (ann && (ann.type === 'url_citation' || ann.url)) {
              rawSources.push({
                url: ann.url || ann.uri,
                title: ann.title,
                publishedDate: ann.published_date || ann.publishedDate || ann.date
              });
            }
          }
        }
      }
    }
  }

  return {
    searchCallCount,
    searchQueries: [...new Set(searchQueries)],
    sources: normalizeSources(rawSources)
  };
}

function extractOpenAIText(data) {
  if (typeof data?.output_text === 'string' && data.output_text.trim()) {
    return data.output_text.trim();
  }
  const chunks = [];
  const output = Array.isArray(data && data.output) ? data.output : [];
  for (const item of output) {
    if (!item || !Array.isArray(item.content)) continue;
    for (const part of item.content) {
      if (part && typeof part.text === 'string') {
        chunks.push(part.text);
      }
    }
  }
  return chunks.join('\n').trim();
}

/**
 * OpenAI native web search via Responses API (/responses).
 */
async function searchOpenAI({ query, apiKey, model, baseUrl = 'https://api.openai.com/v1', signal, timeoutMs = 45000 }) {
  const cleanKey = String(apiKey || '').trim();
  if (!cleanKey) throw new Error('OpenAI API key is not configured.');

  const url = `${String(baseUrl).replace(/\/+$/, '')}/responses`;
  const body = {
    model,
    instructions: SEARCH_SYSTEM_INSTRUCTION,
    input: query,
    tools: [{ type: 'web_search' }],
    include: ['web_search_call.action.sources']
  };

  const data = await request(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${cleanKey}`,
      Accept: 'application/json',
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(body),
    signal,
    maxResponseBytes: 2 * 1024 * 1024
  }, timeoutMs);

  const text = extractOpenAIText(data);
  const { searchCallCount, searchQueries, sources } = extractOpenAISources(data);
  const searchVerified = searchCallCount > 0 || sources.length > 0;
  const usage = data?.usage;

  return {
    provider: PROVIDERS.OPENAI,
    model,
    text,
    sources,
    searchQueries,
    searchVerified,
    usage: usage ? {
      promptTokens: usage.input_tokens || 0,
      completionTokens: usage.output_tokens || 0,
      totalTokens: usage.total_tokens || ((usage.input_tokens || 0) + (usage.output_tokens || 0)),
      isEstimated: false
    } : null
  };
}

/**
 * Google Gemini native search grounding via generateContent (tools: [{ google_search: {} }]).
 */
async function searchGemini({ query, apiKey, model, baseUrl = 'https://generativelanguage.googleapis.com', signal, timeoutMs = 45000 }) {
  const cleanKey = String(apiKey || '').trim();
  if (!cleanKey) throw new Error('Gemini API key is not configured.');

  const cleanModel = String(model || '').trim().replace(/^models\//i, '');
  const url = `${String(baseUrl).replace(/\/+$/, '')}/v1beta/models/${cleanModel}:generateContent?key=${encodeURIComponent(cleanKey)}`;

  const body = {
    systemInstruction: { parts: [{ text: SEARCH_SYSTEM_INSTRUCTION }] },
    contents: [{ role: 'user', parts: [{ text: query }] }],
    tools: [{ google_search: {} }],
    generationConfig: {
      temperature: 0.2,
      maxOutputTokens: 1200
    }
  };

  let data;
  try {
    data = await request(url, {
      method: 'POST',
      body: JSON.stringify(body),
      signal,
      maxResponseBytes: 2 * 1024 * 1024
    }, timeoutMs);
  } catch (err) {
    // Some API revisions accept camelCase `googleSearch` instead of `google_search`
    const rejectedToolName = err instanceof HttpError &&
      err.status === 400 &&
      /google_search|unknown name/i.test(String(err.message || ''));
    if (!rejectedToolName) throw err;
    body.tools = [{ googleSearch: {} }];
    data = await request(url, {
      method: 'POST',
      body: JSON.stringify(body),
      signal,
      maxResponseBytes: 2 * 1024 * 1024
    }, timeoutMs);
  }

  const candidate = data?.candidates?.[0] || {};
  const parts = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];
  const text = parts
    .filter(p => p && !p.thought && typeof p.text === 'string')
    .map(p => p.text)
    .join('')
    .trim();

  const grounding = candidate.groundingMetadata || {};
  const searchQueries = Array.isArray(grounding.webSearchQueries)
    ? grounding.webSearchQueries.filter(q => typeof q === 'string' && q.trim()).map(q => q.trim())
    : [];
  const chunks = Array.isArray(grounding.groundingChunks) ? grounding.groundingChunks : [];
  const rawSources = chunks
    .filter(c => c && c.web && (c.web.uri || c.web.url))
    .map(c => ({
      url: c.web.uri || c.web.url,
      title: c.web.title,
      publishedDate: c.web.publishedDate || c.web.date || null
    }));
  const sources = normalizeSources(rawSources);
  const searchVerified = searchQueries.length > 0 || sources.length > 0;
  const usageMeta = data?.usageMetadata;

  return {
    provider: PROVIDERS.GEMINI,
    model: cleanModel,
    text,
    sources,
    searchQueries,
    searchVerified,
    usage: usageMeta ? {
      promptTokens: usageMeta.promptTokenCount || 0,
      completionTokens: usageMeta.candidatesTokenCount || 0,
      totalTokens: usageMeta.totalTokenCount || ((usageMeta.promptTokenCount || 0) + (usageMeta.candidatesTokenCount || 0)),
      isEstimated: false
    } : null
  };
}

function extractGroqSources(message) {
  const rawSources = [];
  const searchQueries = [];
  let browserToolExecuted = false;

  const executedTools = Array.isArray(message && message.executed_tools) ? message.executed_tools : [];
  for (const tool of executedTools) {
    if (!tool || typeof tool !== 'object') continue;
    if (tool.type === 'browser_search' || /search/i.test(String(tool.type || ''))) {
      browserToolExecuted = true;
    }
    if (tool.arguments) {
      try {
        const parsed = typeof tool.arguments === 'string' ? JSON.parse(tool.arguments) : tool.arguments;
        if (parsed && typeof parsed.query === 'string' && parsed.query.trim()) {
          searchQueries.push(parsed.query.trim());
        }
      } catch (_) {}
    }
    const results = tool.search_results && Array.isArray(tool.search_results.results)
      ? tool.search_results.results
      : [];
    for (const r of results) {
      if (r && (r.url || r.uri)) {
        rawSources.push({
          url: r.url || r.uri,
          title: r.title,
          snippet: r.content || r.snippet,
          publishedDate: r.published_date || r.publishedDate || r.date || null
        });
      }
    }
  }

  if (Array.isArray(message && message.annotations)) {
    for (const ann of message.annotations) {
      if (ann && (ann.url || ann.url_citation?.url)) {
        const cite = ann.url_citation || ann;
        rawSources.push({
          url: cite.url,
          title: cite.title,
          publishedDate: cite.published_date || cite.date || null
        });
      }
    }
  }

  return {
    browserToolExecuted,
    searchQueries: [...new Set(searchQueries)],
    sources: normalizeSources(rawSources)
  };
}

/**
 * Groq native browser_search on supported GPT-OSS models only.
 * Never combines browser_search with structured response_format output.
 */
async function searchGroq({ query, apiKey, model, baseUrl = 'https://api.groq.com/openai/v1', signal, timeoutMs = 45000 }) {
  const cleanKey = String(apiKey || '').trim().replace(/^Bearer\s+/i, '');
  if (!cleanKey) throw new Error('Groq API key is not configured.');

  const url = `${String(baseUrl).replace(/\/+$/, '')}/chat/completions`;
  const body = {
    model,
    messages: [
      { role: 'system', content: SEARCH_SYSTEM_INSTRUCTION },
      { role: 'user', content: query }
    ],
    tools: [{ type: 'browser_search' }],
    tool_choice: 'required',
    temperature: 0.2,
    max_tokens: 1200
  };

  const data = await request(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${cleanKey}`
    },
    body: JSON.stringify(body),
    signal,
    maxResponseBytes: 2 * 1024 * 1024
  }, timeoutMs);

  const message = data?.choices?.[0]?.message || {};
  const text = typeof message.content === 'string' ? message.content.trim() : '';
  const { browserToolExecuted, searchQueries, sources } = extractGroqSources(message);
  const searchVerified = browserToolExecuted || sources.length > 0;
  const usage = data?.usage;

  return {
    provider: PROVIDERS.GROQ,
    model,
    text,
    sources,
    searchQueries,
    searchVerified,
    usage: usage ? {
      promptTokens: usage.prompt_tokens || 0,
      completionTokens: usage.completion_tokens || 0,
      totalTokens: usage.total_tokens || ((usage.prompt_tokens || 0) + (usage.completion_tokens || 0)),
      isEstimated: false
    } : null
  };
}

async function executeNativeWebSearch(providerId, params) {
  switch (String(providerId || '').toLowerCase()) {
    case PROVIDERS.OPENAI:
      return await searchOpenAI(params);
    case PROVIDERS.GEMINI:
      return await searchGemini(params);
    case PROVIDERS.GROQ:
      return await searchGroq(params);
    default: {
      const err = new Error(`Native web search is not implemented for provider "${providerId}".`);
      err.code = 'SEARCH_UNSUPPORTED';
      throw err;
    }
  }
}

module.exports = {
  SEARCH_SYSTEM_INSTRUCTION,
  searchOpenAI,
  searchGemini,
  searchGroq,
  executeNativeWebSearch,
  extractOpenAISources,
  extractGroqSources
};
