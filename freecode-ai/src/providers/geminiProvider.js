/**
 * Google Gemini Provider using Google Generative Language API.
 */

const { request, HttpError } = require('../utils/httpClient');

class GeminiProvider {
  constructor(options = {}) {
    this.apiKey = options.apiKey;
    this.model = options.model || 'gemini-3.5-flash-lite';
    this.baseUrl = options.baseUrl || 'https://generativelanguage.googleapis.com';
    this.providerId = 'gemini';
  }

  /**
   * Format standard chat messages into Gemini's format.
   * Ensures roles strictly alternate and merges consecutive turns with same role.
   * Excludes system messages (which are set on systemInstruction).
   * @param {Array<{role: string, content: string}>} messages
   */
  _formatContents(messages) {
    const formatted = [];
    for (const msg of messages) {
      if (msg.role === 'system') continue;
      const role = msg.role === 'assistant' || msg.role === 'model' ? 'model' : 'user';
      const text = msg.content || '';
      if (formatted.length > 0 && formatted[formatted.length - 1].role === role) {
        formatted[formatted.length - 1].parts.push({ text });
      } else {
        formatted.push({
          role,
          parts: [{ text }]
        });
      }
    }
    // Gemini requires the contents array to start with a 'user' turn
    if (formatted.length === 0) {
      formatted.push({ role: 'user', parts: [{ text: '' }] });
    } else if (formatted[0].role !== 'user') {
      formatted.unshift({ role: 'user', parts: [{ text: '' }] });
    }
    return formatted;
  }

  /**
   * Send chat completion request to Gemini.
   * @param {Array<{role: string, content: string}>} messages
   * @param {object} [config]
   */
  async complete(messages, config = {}) {
    const cleanKey = typeof this.apiKey === 'string' ? this.apiKey.trim() : '';
    if (!cleanKey) {
      throw new Error('Gemini API key is not configured. Please set your API key in Settings.');
    }

    const modelName = config.model || this.model;
    const cleanModel = modelName.startsWith('models/') ? modelName.replace('models/', '') : modelName;
    const url = `${this.baseUrl}/v1beta/models/${cleanModel}:generateContent?key=${encodeURIComponent(cleanKey)}`;

    // Extract any system prompt from config or messages array
    let systemText = config.systemPrompt || '';
    for (const m of messages) {
      if (m.role === 'system' && m.content) {
        systemText = systemText ? `${systemText}\n\n${m.content}` : m.content;
      }
    }

    const contents = this._formatContents(messages);

    const generationConfig = {
      temperature: config.temperature !== undefined ? config.temperature : 0.7,
      maxOutputTokens: config.maxTokens || 2048
    };

    const isGemini3OrNewer = /^gemini-(?:3|4)(?:[.\-]|$)/i.test(cleanModel);
    const isGemini25 = /^gemini-2\.5-/i.test(cleanModel);
    if (config.thinkingConfig && typeof config.thinkingConfig === 'object') {
      generationConfig.thinkingConfig = config.thinkingConfig;
    } else if (config.thinkingConfig !== null) {
      if (isGemini3OrNewer) {
        const supportsMinimal = /^gemini-3(?:\.\d+)?-flash/i.test(cleanModel);
        const defaultLevel = config.thinkingLevel ||
          ((supportsMinimal && config.taskType !== 'agent') ? 'MINIMAL' : 'LOW');
        generationConfig.thinkingConfig = {
          thinkingLevel: defaultLevel,
          includeThoughts: false
        };
      } else if (isGemini25) {
        const isPro = /pro/i.test(cleanModel);
        generationConfig.thinkingConfig = {
          thinkingBudget: isPro ? 128 : 0,
          includeThoughts: false
        };
      }
    }

    if (generationConfig.thinkingConfig && config.taskType !== 'inline' && generationConfig.maxOutputTokens < 1024) {
      generationConfig.maxOutputTokens = 1024;
    }

    const body = {
      contents,
      generationConfig
    };

    if (systemText) {
      body.systemInstruction = {
        parts: [{ text: systemText }]
      };
    }

    const reqOptions = () => ({
      method: 'POST',
      body: JSON.stringify(body),
      signal: config.signal,
      onResponseHeaders: config.onResponseHeaders,
      onResponseParsed: config.onResponseParsed,
      maxResponseBytes: config.maxResponseBytes
    });

    let data;
    try {
      data = await request(url, reqOptions(), config.timeoutMs || 45000);
    } catch (err) {
      const msg = String(err && err.message || '');
      const rejectedThinking = err instanceof HttpError &&
        err.status === 400 &&
        body.generationConfig.thinkingConfig &&
        /thinking|unknown name/i.test(msg);
      if (!rejectedThinking) {
        throw err;
      }
      delete body.generationConfig.thinkingConfig;
      data = await request(url, reqOptions(), config.timeoutMs || 45000);
    }

    const candidate = data?.candidates?.[0];
    const parts = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];
    const nonThoughtText = parts
      .filter(p => p && !p.thought && typeof p.text === 'string')
      .map(p => p.text)
      .join('');
    const nonThoughtPart = parts.find(p => p && !p.thought && typeof p.text === 'string');
    const text = nonThoughtText || (nonThoughtPart ? nonThoughtPart.text : '');

    const usageMetadata = data?.usageMetadata;
    const promptTokens = usageMetadata?.promptTokenCount || 0;
    const completionTokens = usageMetadata?.candidatesTokenCount || 0;
    const totalTokens = usageMetadata?.totalTokenCount || (promptTokens + completionTokens);

    const isEstimated = !usageMetadata;
    const finalUsage = isEstimated ? {
      promptTokens: Math.ceil(JSON.stringify(contents).length / 4),
      completionTokens: Math.ceil(text.length / 4),
      totalTokens: Math.ceil((JSON.stringify(contents).length + text.length) / 4),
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
      finishReason: candidate?.finishReason || 'STOP',
      model: cleanModel,
      provider: this.providerId
    };
  }

  /**
   * Test the connection using Gemini's models list endpoint.
   */
  async testConnection() {
    if (!this.apiKey) {
      return { success: false, message: 'API key is missing.' };
    }

    try {
      const url = `${this.baseUrl}/v1beta/models?key=${encodeURIComponent(this.apiKey)}&pageSize=5`;
      const data = await request(url, { method: 'GET' }, 15000);
      if (data && Array.isArray(data.models)) {
        return {
          success: true,
          message: `Connected successfully! Found ${data.models.length}+ Gemini models.`
        };
      }
      return { success: true, message: 'Gemini connection verified.' };
    } catch (err) {
      return {
        success: false,
        message: err instanceof HttpError ? err.message : (err.message || 'Connection failed')
      };
    }
  }
}

module.exports = { GeminiProvider };
