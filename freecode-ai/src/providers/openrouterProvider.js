/**
 * OpenRouter Provider for multi-model access including free tiers.
 */

const { request, HttpError } = require('../utils/httpClient');

class OpenRouterProvider {
  constructor(options = {}) {
    this.apiKey = options.apiKey;
    this.model = options.model || 'meta-llama/llama-3.3-70b-instruct:free';
    this.baseUrl = options.baseUrl || 'https://openrouter.ai/api/v1';
    this.providerId = 'openrouter';
  }

  /**
   * Send chat completion request to OpenRouter.
   * @param {Array<{role: string, content: string}>} messages
   * @param {object} [config]
   */
  async complete(messages, config = {}) {
    const cleanKey = typeof this.apiKey === 'string'
      ? this.apiKey.trim().replace(/^Bearer\s+/i, '')
      : '';
    if (!cleanKey) {
      const err = new HttpError('OpenRouter API key is not configured. Please set your API key in Settings.', 401, {
        code: 'MISSING_API_KEY'
      });
      err.code = 'MISSING_API_KEY';
      throw err;
    }

    const modelName = config.model || this.model;
    const url = `${this.baseUrl}/chat/completions`;

    const formattedMessages = [];
    if (config.systemPrompt) {
      formattedMessages.push({ role: 'system', content: config.systemPrompt });
    }
    messages.forEach(m => {
      formattedMessages.push({
        role: m.role === 'model' ? 'assistant' : m.role,
        content: m.content || ''
      });
    });

    const body = {
      model: modelName,
      messages: formattedMessages,
      temperature: config.temperature !== undefined ? config.temperature : 0.7,
      max_tokens: config.maxTokens || 2048
    };

    const data = await request(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cleanKey}`,
        'HTTP-Referer': 'https://github.com/freecode-ai/freecode-ai',
        'X-Title': 'FreeCode AI VSCode Extension'
      },
      body: JSON.stringify(body),
      signal: config.signal,
      onResponseHeaders: config.onResponseHeaders,
      onResponseParsed: config.onResponseParsed,
      maxResponseBytes: config.maxResponseBytes
    }, config.timeoutMs || 50000);

    if (data && data.error) {
      const errMsg = typeof data.error === 'string'
        ? data.error
        : (data.error.message || JSON.stringify(data.error));
      const errCode = Number(data.error.code) || 400;
      throw new HttpError(errMsg, errCode, data);
    }

    const choice = data?.choices?.[0];
    const text = choice?.message?.content || '';
    if (!choice || (choice.finish_reason === 'error' && !text.trim())) {
      throw new HttpError('OpenRouter returned an empty or error completion payload.', 502, data);
    }

    const usage = data?.usage;
    const promptTokens = usage?.prompt_tokens || 0;
    const completionTokens = usage?.completion_tokens || 0;
    const totalTokens = usage?.total_tokens || (promptTokens + completionTokens);

    const isEstimated = !usage;
    const finalUsage = isEstimated ? {
      promptTokens: Math.ceil(JSON.stringify(formattedMessages).length / 4),
      completionTokens: Math.ceil(text.length / 4),
      totalTokens: Math.ceil((JSON.stringify(formattedMessages).length + text.length) / 4),
      isEstimated: true
    } : {
      promptTokens,
      completionTokens,
      totalTokens,
      isEstimated: false
    };

    return {
      text,
      usage: finalUsage,
      finishReason: choice?.finish_reason || 'stop',
      model: modelName,
      provider: this.providerId
    };
  }

  /**
   * Test connection using OpenRouter's key verification endpoint or models list.
   */
  async testConnection() {
    if (!this.apiKey) {
      return { success: false, message: 'API key is missing.' };
    }

    try {
      const url = `${this.baseUrl}/auth/key`;
      const data = await request(url, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${this.apiKey}`
        }
      }, 15000);

      if (data && data.data) {
        const label = data.data.label || 'Default Key';
        const limit = data.data.limit !== null ? `$${data.data.limit}` : 'Unlimited';
        return {
          success: true,
          message: `Connected to OpenRouter! Key: "${label}", Credit Limit: ${limit}.`
        };
      }
      return { success: true, message: 'OpenRouter connection verified.' };
    } catch (err) {
      return {
        success: false,
        message: err instanceof HttpError ? err.message : (err.message || 'Connection failed')
      };
    }
  }
}

module.exports = { OpenRouterProvider };
