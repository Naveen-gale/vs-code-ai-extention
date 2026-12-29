'use strict';

/**
 * Provider Native Web Search Capability Registry & Citation Helpers.
 *
 * Only providers/models with officially verified server-side web search APIs
 * are marked supported. OpenAI-compatible endpoints and `auto` aliases with
 * unknown backing models are intentionally marked unsupported so Laven never
 * pretends an ordinary LLM answer is a verified web search.
 */

const { PROVIDERS } = require('../config/providers');

const GROQ_BROWSER_SEARCH_MODELS = Object.freeze([
  'openai/gpt-oss-20b',
  'openai/gpt-oss-120b',
  'openai/gpt-oss-safeguard-20b'
]);

const OPENAI_NON_SEARCH_PATTERN = /(embedding|whisper|tts|dall-e|gpt-image|moderation|realtime|audio|transcribe|babbage|davinci|gpt-3\.5|codex-mini-latest$)/i;
const OPENAI_SEARCH_MODEL_PATTERN = /^(?:gpt-4o|gpt-4\.1|gpt-5|gpt-6|o3|o4)(?:$|[.\-])/i;

const GEMINI_NON_SEARCH_PATTERN = /(tts|embedding|imagen|veo|aqa|robotics|computer-use|live)/i;
const GEMINI_SEARCH_MODEL_PATTERN = /^gemini-(?:2(?:\.\d+)?|3(?:\.\d+)?|4(?:\.\d+)?)(?:$|-)/i;

const PROVIDER_CAPABILITIES = Object.freeze({
  [PROVIDERS.OPENAI]: Object.freeze({
    providerId: PROVIDERS.OPENAI,
    name: 'OpenAI',
    apiType: 'responses_api',
    endpointPath: '/responses',
    nativeSearch: true,
    searchToolConfig: Object.freeze({ type: 'web_search' }),
    citationExtraction: 'url_citation_and_sources',
    supportedModelHint: 'gpt-4o, gpt-4o-mini, gpt-4.1*, gpt-5*, o3*, o4*',
    limitations: 'Uses OpenAI Responses API (/responses), not /chat/completions. Requires an OpenAI key with Responses API access.',
    isModelSupported(modelId) {
      const m = String(modelId || '').trim();
      if (!m || /^auto\b/i.test(m)) return false;
      if (OPENAI_NON_SEARCH_PATTERN.test(m)) return false;
      return OPENAI_SEARCH_MODEL_PATTERN.test(m);
    }
  }),

  [PROVIDERS.GEMINI]: Object.freeze({
    providerId: PROVIDERS.GEMINI,
    name: 'Google Gemini',
    apiType: 'generate_content_grounding',
    endpointPath: '/v1beta/models/{model}:generateContent',
    nativeSearch: true,
    searchToolConfig: Object.freeze({ google_search: {} }),
    citationExtraction: 'groundingMetadata.groundingChunks',
    supportedModelHint: 'gemini-2.0-*, gemini-2.5-*, gemini-3*, gemini-4*',
    limitations: 'Cannot be combined with non-search function-calling tools in the same request. TTS/embedding/image models are excluded.',
    isModelSupported(modelId) {
      const clean = String(modelId || '').trim().replace(/^models\//i, '');
      if (!clean || /^auto\b/i.test(clean)) return false;
      if (GEMINI_NON_SEARCH_PATTERN.test(clean)) return false;
      return GEMINI_SEARCH_MODEL_PATTERN.test(clean);
    }
  }),

  [PROVIDERS.GROQ]: Object.freeze({
    providerId: PROVIDERS.GROQ,
    name: 'Groq',
    apiType: 'chat_completions_browser_search',
    endpointPath: '/chat/completions',
    nativeSearch: true,
    searchToolConfig: Object.freeze({ type: 'browser_search' }),
    citationExtraction: 'executed_tools.search_results',
    supportedModelHint: GROQ_BROWSER_SEARCH_MODELS.join(', '),
    limitations: 'Supported only on GPT-OSS models; incompatible with structured outputs and regional/sovereign endpoints.',
    isModelSupported(modelId) {
      const m = String(modelId || '').trim().toLowerCase();
      return GROQ_BROWSER_SEARCH_MODELS.includes(m);
    }
  })
});

const UNSUPPORTED_PROVIDER_REASONS = Object.freeze({
  [PROVIDERS.FREELLMAPI]: 'FreeLLMAPI is a local OpenAI-compatible router whose upstream model capabilities cannot be verified for native web search.',
  [PROVIDERS.OPENROUTER]: 'OpenRouter routes across third-party models without a single verified native search contract in Laven.',
  [PROVIDERS.OLLAMA]: 'Ollama runs locally offline and has no native internet search tool.',
  [PROVIDERS.COHERE]: 'Native web search is not verified or enabled for Laven’s Cohere adapter.',
  [PROVIDERS.CLOUDFLARE]: 'Cloudflare Workers AI does not expose a verified native web search tool in Laven.',
  [PROVIDERS.MISTRAL]: 'Mistral AI adapter does not expose a verified native web search tool in Laven.',
  [PROVIDERS.NVIDIA]: 'NVIDIA NIM adapter does not expose a verified native web search tool in Laven.',
  [PROVIDERS.DEEPSEEK]: 'DeepSeek adapter does not expose a verified native web search tool in Laven.',
  [PROVIDERS.HUGGINGFACE]: 'Hugging Face Inference adapter does not expose a verified native web search tool in Laven.'
});

/**
 * Inspect native web search capability for a provider/model pair.
 * @param {string|null} providerId
 * @param {string|null} modelId
 */
function getSearchCapability(providerId, modelId) {
  const pid = String(providerId || '').trim().toLowerCase();
  const model = String(modelId || '').trim();
  const entry = PROVIDER_CAPABILITIES[pid];

  if (!pid) {
    return {
      supported: false,
      providerId: null,
      model: model || null,
      reason: 'No active AI provider is configured.',
      supportedProviders: listSupportedSearchProviders()
    };
  }

  if (!entry) {
    return {
      supported: false,
      providerId: pid,
      model: model || null,
      apiType: null,
      nativeSearch: false,
      reason: UNSUPPORTED_PROVIDER_REASONS[pid] || `Provider "${pid}" does not have verified native web search support in Laven.`,
      supportedProviders: listSupportedSearchProviders()
    };
  }

  if (/^auto\b/i.test(model)) {
    return {
      supported: false,
      providerId: pid,
      model,
      apiType: entry.apiType,
      nativeSearch: true,
      reason: `Automatic alias "${model}" cannot be verified for native search. Select a specific supported model (${entry.supportedModelHint}).`,
      supportedModelHint: entry.supportedModelHint,
      supportedProviders: listSupportedSearchProviders()
    };
  }

  if (!entry.isModelSupported(model)) {
    return {
      supported: false,
      providerId: pid,
      model: model || null,
      apiType: entry.apiType,
      nativeSearch: true,
      reason: `Model "${model || 'default'}" on ${entry.name} is not verified for native web search. Supported models: ${entry.supportedModelHint}.`,
      supportedModelHint: entry.supportedModelHint,
      supportedProviders: listSupportedSearchProviders()
    };
  }

  return {
    supported: true,
    providerId: pid,
    providerName: entry.name,
    model,
    apiType: entry.apiType,
    endpointPath: entry.endpointPath,
    nativeSearch: true,
    searchToolConfig: entry.searchToolConfig,
    citationExtraction: entry.citationExtraction,
    supportedModelHint: entry.supportedModelHint,
    limitations: entry.limitations
  };
}

function listSupportedSearchProviders() {
  return Object.values(PROVIDER_CAPABILITIES).map(c => ({
    providerId: c.providerId,
    name: c.name,
    apiType: c.apiType,
    supportedModelHint: c.supportedModelHint,
    limitations: c.limitations
  }));
}

/**
 * Keep only safe http/https URLs. Reject javascript:, data:, file:, etc.
 */
function safeHttpUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.href;
  } catch (_) {
    return null;
  }
}

function extractDomain(rawUrl) {
  try {
    return new URL(rawUrl).hostname.replace(/^www\./i, '');
  } catch (_) {
    return '';
  }
}

/**
 * Deduplicate and normalize real returned citations. Never invents fields.
 * @param {Array<{title?: string, url?: string, publishedDate?: string, snippet?: string}>} items
 */
function normalizeSources(items = []) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    if (!item) continue;
    const url = safeHttpUrl(item.url || item.uri);
    if (!url) continue;
    const key = url.replace(/#.*$/, '');
    if (seen.has(key)) continue;
    seen.add(key);

    const domain = extractDomain(url);
    const rawTitle = String(item.title || '').replace(/\s+/g, ' ').trim();
    const title = rawTitle || domain || url;
    const publishedDate = item.publishedDate || item.date || item.published_at || null;
    const snippet = item.snippet ? String(item.snippet).replace(/\s+/g, ' ').trim().slice(0, 260) : null;

    out.push({
      title,
      url,
      domain,
      publishedDate: publishedDate ? String(publishedDate).trim() : null,
      snippet
    });
  }
  return out;
}

function isRedirectProxyDomain(domain) {
  return /^(?:vertexaisearch\.cloud\.google\.com|grounding\.googleapis\.com)$/i.test(String(domain || '').trim());
}

/**
 * Format verified sources cleanly as clickable Markdown bullets.
 */
function formatSourcesMarkdown(sources = []) {
  if (!Array.isArray(sources) || sources.length === 0) return '';
  return sources.map((s) => {
    const safeTitle = String(s.title || s.domain || s.url).replace(/[\[\]]/g, '');
    const metaParts = [];
    if (s.domain && !isRedirectProxyDomain(s.domain) && s.domain.toLowerCase() !== safeTitle.toLowerCase()) {
      metaParts.push(s.domain);
    }
    if (s.publishedDate) {
      metaParts.push(s.publishedDate);
    }
    const suffix = metaParts.length > 0 ? ` — ${metaParts.join(' · ')}` : '';
    return `- [${safeTitle}](${s.url})${suffix}`;
  }).join('\n');
}

function formatUnsupportedMessage(capability) {
  if (capability.nativeSearch && capability.supportedModelHint) {
    return `- **Web Search unavailable** for \`${capability.model || 'default'}\`. Use: ${capability.supportedModelHint}.`;
  }
  return `- **Web Search unavailable** on \`${capability.providerId || 'current provider'}\`. Use OpenAI, Gemini, or Groq (\`openai/gpt-oss-120b\`).`;
}

module.exports = {
  GROQ_BROWSER_SEARCH_MODELS,
  PROVIDER_CAPABILITIES,
  getSearchCapability,
  listSupportedSearchProviders,
  safeHttpUrl,
  extractDomain,
  normalizeSources,
  formatSourcesMarkdown,
  formatUnsupportedMessage
};
