const httpClient = require('../utils/httpClient');

function textContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter(part => part && (part.type === 'text' || part.type === 'output_text' || part.type === 'input_text') && typeof part.text === 'string')
    .map(part => part.text)
    .join('');
}

function withHardTimeout(operation, timeoutMs, signal, controller) {
  let timeoutId;
  let onAbort;
  const request = Promise.resolve().then(operation).catch(error => {
    if (error.name !== 'AbortError') throw error;
    const timeoutError = new Error(signal && signal.aborted ? 'Request was aborted by user' : 'FreeLLMAPI request timed out');
    timeoutError.status = signal && signal.aborted ? 499 : 408;
    timeoutError.code = signal && signal.aborted ? 'CANCELLED' : 'TIMEOUT';
    throw timeoutError;
  });
  request.catch(() => {});

  const deadline = new Promise((_, reject) => {
    timeoutId = setTimeout(() => {
      controller.abort();
      const error = new Error(`FreeLLMAPI request timed out after ${timeoutMs}ms.`);
      error.status = 408;
      error.code = 'TIMEOUT';
      reject(error);
    }, timeoutMs + 250);

    if (signal) {
      onAbort = () => {
        controller.abort();
        const error = new Error('Request was cancelled.');
        error.status = 499;
        error.code = 'CANCELLED';
        reject(error);
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
  });

  return Promise.race([request, deadline]).finally(() => {
    clearTimeout(timeoutId);
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
  });
}

/**
 * Normalize text extraction across /chat/completions, /responses, and /messages schemas.
 * Rejects empty, malformed, tool-call-only, or error payloads.
 */
function extractFreeLLMResponse(rawData) {
  let data = rawData;
  if (typeof data === 'string') {
    const trimmed = data.trim();
    if (!trimmed) {
      const empty = new Error('FreeLLMAPI returned an empty response body.');
      empty.code = 'EMPTY_RESPONSE';
      throw empty;
    }
    try {
      data = JSON.parse(trimmed);
    } catch (_) {
      const malformed = new Error('FreeLLMAPI returned malformed JSON response.');
      malformed.code = 'MALFORMED_RESPONSE';
      throw malformed;
    }
  }

  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    const invalid = new Error('FreeLLMAPI returned an invalid response structure.');
    invalid.code = 'INVALID_RESPONSE';
    throw invalid;
  }

  if (data.error) {
    const msg = typeof data.error === 'string' ? data.error : (data.error.message || JSON.stringify(data.error));
    const err = new Error(msg || 'FreeLLMAPI returned an error payload.');
    err.code = data.error.code || 'INVALID_RESPONSE';
    err.status = data.error.status || 502;
    err.data = data;
    throw err;
  }

  // 1. /chat/completions schema
  const choice = Array.isArray(data.choices) ? data.choices[0] : null;
  let finishReason = choice?.finish_reason || data.stop_reason || data.status || 'stop';
  let text = '';

  if (choice) {
    if (choice.tool_calls || choice.function_call || choice.message?.tool_calls || choice.message?.function_call) {
      text = '';
    } else if (typeof choice.message?.content === 'string') {
      text = choice.message.content;
    } else if (Array.isArray(choice.message?.content)) {
      text = textContent(choice.message.content);
    } else if (typeof choice.text === 'string') {
      text = choice.text;
    }
  }

  // 2. /responses schema (output_text or output[].content[])
  if (!text && typeof data.output_text === 'string') {
    text = data.output_text;
  }
  if (!text && Array.isArray(data.output)) {
    const parts = [];
    for (const item of data.output) {
      if (!item) continue;
      if (typeof item.text === 'string') parts.push(item.text);
      else if (Array.isArray(item.content)) parts.push(textContent(item.content));
      else if (typeof item.content === 'string') parts.push(item.content);
    }
    text = parts.join('');
    if (!choice && data.status && data.status !== 'completed') {
      finishReason = data.status;
    }
  }

  // 3. /messages schema (content[] or completion)
  if (!text && Array.isArray(data.content)) {
    text = textContent(data.content);
  }
  if (!text && typeof data.completion === 'string') {
    text = data.completion;
  }

  if (unusableFinishReason(finishReason) || !text || !text.trim()) {
    const error = new Error('FreeLLMAPI returned an empty or invalid chat response.');
    error.code = text && text.trim() ? 'INVALID_RESPONSE' : 'EMPTY_RESPONSE';
    throw error;
  }

  return { text, finishReason, usage: data.usage || null };
}

function assistantChoiceText(choice) {
  if (!choice || choice.tool_calls || choice.function_call || choice.message?.tool_calls || choice.message?.function_call) return '';
  if (typeof choice.text === 'string' && choice.text.length > 0) return choice.text;
  const message = choice.message;
  if (message && (!message.role || message.role === 'assistant')) {
    return textContent(message.content);
  }
  return '';
}

function unusableFinishReason(reason) {
  return /^(?:tool_calls?|function_call|content_filter|safety|error)$/i.test(reason || '');
}

class FreeLLMAPIProvider {
  constructor(options = {}) {
    this.apiKey = options.apiKey;
    this.model = options.model || '';
    this.baseUrl = (options.baseUrl || options.endpoint || 'http://127.0.0.1:31415/v1').replace(/\/+$/, '');
    this.providerId = 'freellmapi';
  }

  _validateBaseUrl() {
    let parsed;
    try {
      parsed = new URL(this.baseUrl);
    } catch (_) {
      throw new Error('FreeLLMAPI base URL is invalid. Use an http(s) URL ending in /v1.');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('FreeLLMAPI base URL must use http or https.');
    }
  }

  _headers(extraHeaders = {}) {
    const cleanKey = typeof this.apiKey === 'string'
      ? this.apiKey.trim().replace(/^Bearer\s+/i, '')
      : '';
    return {
      'Authorization': `Bearer ${cleanKey}`,
      'Accept': 'application/json',
      'Content-Type': 'application/json',
      ...extraHeaders
    };
  }

  async testConnection() {
    if (!this.apiKey) return { success: false, message: 'FreeLLMAPI unified API token is not configured.' };
    try {
      this._validateBaseUrl();
      const data = await httpClient.request(`${this.baseUrl}/models`, {
        method: 'GET',
        headers: this._headers()
      }, 15000);
      const count = Array.isArray(data?.data) ? data.data.length : 0;
      if (count === 0) return { success: true, message: 'Connected to FreeLLMAPI, but no models are available.' };
      return { success: true, message: `Connected to FreeLLMAPI (${count} model${count === 1 ? '' : 's'} available).` };
    } catch (err) {
      return { success: false, message: `FreeLLMAPI connection failed: ${err.message}` };
    }
  }

  async getModels() {
    if (!this.apiKey) throw new Error('FreeLLMAPI unified API token is not configured.');
    this._validateBaseUrl();
    const data = await httpClient.request(`${this.baseUrl}/models`, {
      method: 'GET',
      headers: this._headers()
    }, 15000);
    return Array.isArray(data?.data) ? data.data.filter(m => m && typeof m.id === 'string').map(m => m.id) : [];
  }

  async getUsage() {
    if (!this.apiKey) throw new Error('FreeLLMAPI unified API token is not configured.');
    this._validateBaseUrl();
    return await httpClient.request(`${this.baseUrl}/usage`, {
      method: 'GET',
      headers: this._headers()
    }, 4000);
  }

  async complete(messages, config = {}) {
    if (!this.apiKey) throw new Error('FreeLLMAPI unified API token is not configured.');
    this._validateBaseUrl();
    if (!config.model && !this.model) throw new Error('No FreeLLMAPI model is selected.');

    const modelName = config.model || this.model;
    const formattedMessages = [];
    if (config.systemPrompt) formattedMessages.push({ role: 'system', content: config.systemPrompt });
    for (const message of messages || []) {
      formattedMessages.push({
        role: message.role === 'model' ? 'assistant' : message.role,
        content: message.content || ''
      });
    }

    const data = await httpClient.request(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: this._headers({ 'X-FreeLLM-Task-Type': config.taskType || 'chat' }),
      body: JSON.stringify({
        model: modelName,
        messages: formattedMessages,
        stream: false,
        temperature: config.temperature !== undefined ? config.temperature : 0.7,
        max_tokens: config.maxTokens || 2048
      }),
      signal: config.signal,
      onResponseHeaders: config.onResponseHeaders,
      onResponseParsed: config.onResponseParsed,
      maxResponseBytes: config.maxResponseBytes
    }, config.timeoutMs || 45000);

    const { text, finishReason, usage } = extractFreeLLMResponse(data);
    const promptTokens = usage?.prompt_tokens || usage?.input_tokens || 0;
    const completionTokens = usage?.completion_tokens || usage?.output_tokens || 0;
    const totalTokens = usage?.total_tokens || promptTokens + completionTokens;
    const isEstimated = totalTokens === 0;
    const finalUsage = isEstimated ? {
      promptTokens: Math.ceil(JSON.stringify(formattedMessages).length / 4),
      completionTokens: Math.ceil(text.length / 4),
      totalTokens: Math.ceil((JSON.stringify(formattedMessages).length + text.length) / 4),
      isEstimated: true
    } : { promptTokens, completionTokens, totalTokens, isEstimated: false };

    return {
      text,
      usage: finalUsage,
      finishReason,
      model: modelName,
      provider: this.providerId
    };
  }

  async completeResponses(messages, config = {}) {
    if (!this.apiKey) throw new Error('FreeLLMAPI unified API token is not configured.');
    this._validateBaseUrl();
    const modelName = config.model || this.model;
    if (!modelName) throw new Error('No FreeLLMAPI model is selected.');

    const input = [];
    if (config.systemPrompt) input.push({ role: 'system', content: config.systemPrompt });
    for (const message of messages || []) {
      input.push({
        role: message.role === 'model' ? 'assistant' : message.role,
        content: message.content || ''
      });
    }

    const data = await httpClient.request(`${this.baseUrl}/responses`, {
      method: 'POST',
      headers: this._headers({ 'X-FreeLLM-Task-Type': config.taskType || 'chat' }),
      body: JSON.stringify({
        model: modelName,
        input,
        temperature: config.temperature !== undefined ? config.temperature : 0.7,
        max_output_tokens: config.maxTokens || 2048
      }),
      signal: config.signal
    }, config.timeoutMs || 90000);

    const { text, finishReason, usage } = extractFreeLLMResponse(data);
    return {
      text,
      usage: usage ? {
        promptTokens: usage.input_tokens || usage.prompt_tokens || 0,
        completionTokens: usage.output_tokens || usage.completion_tokens || 0,
        totalTokens: usage.total_tokens || 0,
        isEstimated: !usage.total_tokens
      } : { promptTokens: 0, completionTokens: 0, totalTokens: 0, isEstimated: true },
      finishReason,
      model: modelName,
      provider: this.providerId
    };
  }

  async createEmbedding(input, config = {}) {
    if (!this.apiKey) throw new Error('FreeLLMAPI unified API token is not configured.');
    this._validateBaseUrl();
    const modelName = config.model || this.model || 'text-embedding-3-small';
    const data = await httpClient.request(`${this.baseUrl}/embeddings`, {
      method: 'POST',
      headers: this._headers(),
      body: JSON.stringify({ model: modelName, input }),
      signal: config.signal
    }, config.timeoutMs || 30000);
    if (!data || !Array.isArray(data.data) || data.data.length === 0 || !Array.isArray(data.data[0]?.embedding)) {
      const err = new Error('FreeLLMAPI returned an invalid embeddings response.');
      err.code = 'INVALID_RESPONSE';
      throw err;
    }
    return {
      embeddings: data.data.map(item => item.embedding),
      usage: data.usage || { promptTokens: 0, totalTokens: 0, isEstimated: true },
      model: modelName,
      provider: this.providerId
    };
  }

  async completeLegacy(prompt, config = {}) {
    if (!this.apiKey) throw new Error('FreeLLMAPI unified API token is not configured.');
    this._validateBaseUrl();
    const modelName = config.model || this.model;
    if (!modelName) throw new Error('No FreeLLMAPI model is selected.');
    const data = await httpClient.request(`${this.baseUrl}/completions`, {
      method: 'POST',
      headers: this._headers({ 'X-FreeLLM-Task-Type': 'code' }),
      body: JSON.stringify({
        model: modelName,
        prompt,
        stream: false,
        temperature: config.temperature !== undefined ? config.temperature : 0.1,
        max_tokens: config.maxTokens || 96
      }),
      signal: config.signal,
      onResponseHeaders: config.onResponseHeaders,
      onResponseParsed: config.onResponseParsed,
      maxResponseBytes: config.maxResponseBytes
    }, config.timeoutMs || 15000);
    const choice = Array.isArray(data?.choices) ? data.choices[0] : null;
    const finishReason = choice?.finish_reason || 'stop';
    return {
      text: unusableFinishReason(finishReason) ? '' : assistantChoiceText(choice),
      usage: data?.usage ? {
        promptTokens: data.usage.prompt_tokens || 0,
        completionTokens: data.usage.completion_tokens || 0,
        totalTokens: data.usage.total_tokens || 0,
        isEstimated: !data.usage.total_tokens
      } : { promptTokens: 0, completionTokens: 0, totalTokens: 0, isEstimated: true },
      finishReason,
      model: modelName,
      provider: this.providerId
    };
  }

  async completeInline(prefix, suffix, config = {}) {
    const boundedPrefix = String(prefix || '').slice(-1200);
    const boundedSuffix = String(suffix || '').slice(0, 300);
    const prompt = config.inlinePrompt ||
      `You are a code-completion engine for ${config.language || 'the detected programming language'}.\n` +
      `Return only the exact source code text to insert at <CURSOR>.\n` +
      `Never explain, describe the task, reveal reasoning, repeat the prefix, return the whole file, or include Markdown or conversational text.\n` +
      `Preserve indentation, continue incomplete statements, and do not duplicate the suffix.\n\n` +
      `${boundedPrefix}<CURSOR>${boundedSuffix}\n\nBEGIN RAW CODE:`;
    return await this.completeLegacy(prompt, {
      ...config,
      maxTokens: config.maxTokens || 64,
      temperature: 0.1,
      timeoutMs: config.timeoutMs || 6000,
      maxResponseBytes: config.maxResponseBytes || 64 * 1024
    });
  }

  async completeStream(messages, config = {}, onChunk) {
    if (!this.apiKey) throw new Error('FreeLLMAPI unified API token is not configured.');
    this._validateBaseUrl();
    const modelName = config.model || this.model;
    if (!modelName) throw new Error('No FreeLLMAPI model is selected.');
    if (config.signal && config.signal.aborted) {
      const error = new Error('Request was cancelled.');
      error.status = 499;
      error.code = 'CANCELLED';
      throw error;
    }

    const formattedMessages = [];
    if (config.systemPrompt) formattedMessages.push({ role: 'system', content: config.systemPrompt });
    for (const message of messages || []) {
      formattedMessages.push({ role: message.role === 'model' ? 'assistant' : message.role, content: message.content || '' });
    }

    const controller = new AbortController();
    const timeoutMs = Number.isFinite(config.timeoutMs) && config.timeoutMs > 0 ? config.timeoutMs : 30000;
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    const requestStartedAt = process.hrtime.bigint();

    return withHardTimeout(async () => {
      const targetUrl = `${this.baseUrl}/chat/completions`;
      const fetchFn = typeof httpClient.getFetchForUrl === 'function'
        ? httpClient.getFetchForUrl(targetUrl)
        : fetch;
      const response = await fetchFn(targetUrl, {
        method: 'POST',
        headers: this._headers({ 'X-FreeLLM-Task-Type': config.taskType || 'chat' }),
        body: JSON.stringify({
          model: modelName,
          messages: formattedMessages,
          stream: true,
          temperature: config.temperature !== undefined ? config.temperature : 0.7,
          max_tokens: config.maxTokens || 2048
        }),
        signal: controller.signal
      });
      if (typeof config.onResponseHeaders === 'function') {
        config.onResponseHeaders(Number(process.hrtime.bigint() - requestStartedAt) / 1e6);
      }
      if (!response.ok) {
        let data = null;
        try { data = await response.json(); } catch (_) {}
        const error = new Error(data?.error?.message || data?.detail || `HTTP ${response.status}: ${response.statusText}`);
        error.status = response.status;
        error.data = data;
        error.headers = response.headers;
        throw error;
      }

      const contentType = response.headers && typeof response.headers.get === 'function'
        ? String(response.headers.get('content-type') || '').toLowerCase()
        : '';
      if (contentType.includes('application/json')) {
        const rawJson = await response.text();
        const extracted = extractFreeLLMResponse(rawJson);
        if (typeof config.onFirstToken === 'function') {
          config.onFirstToken(Number(process.hrtime.bigint() - requestStartedAt) / 1e6);
        }
        if (typeof onChunk === 'function') onChunk(extracted.text, extracted.text);
        const u = extracted.usage;
        const promptTokens = u?.prompt_tokens || u?.input_tokens || 0;
        const completionTokens = u?.completion_tokens || u?.output_tokens || 0;
        const totalTokens = u?.total_tokens || promptTokens + completionTokens;
        return {
          text: extracted.text,
          usage: totalTokens > 0
            ? { promptTokens, completionTokens, totalTokens, isEstimated: false }
            : { promptTokens: 0, completionTokens: 0, totalTokens: 0, isEstimated: true },
          finishReason: extracted.finishReason || 'stop',
          model: modelName,
          provider: this.providerId
        };
      }

      const reader = response.body?.getReader();
      if (!reader) throw new Error('Streaming response is not supported by this runtime.');
      const decoder = new TextDecoder();
      let buffer = '';
      let text = '';
      let finishReason = 'stop';
      let hasToolCalls = false;
      let responseBytes = 0;
      let firstTokenReported = false;
      let sawDone = false;
      let sawFinishReason = false;
      const maxResponseBytes = Number.isFinite(config.maxResponseBytes) && config.maxResponseBytes > 0
        ? Math.floor(config.maxResponseBytes)
        : 1024 * 1024;

      const consumeLine = line => {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) return;
        const payload = trimmed.slice(5).trim();
        if (!payload) return;
        if (payload === '[DONE]') {
          sawDone = true;
          return;
        }

        let event;
        try {
          event = JSON.parse(payload);
        } catch (_) {
          const malformed = new Error('FreeLLMAPI returned malformed streaming JSON.');
          malformed.code = 'MALFORMED_RESPONSE';
          throw malformed;
        }
        if (event?.error) {
          const message = typeof event.error === 'string' ? event.error : event.error.message;
          throw new Error(message || 'FreeLLMAPI streaming request failed.');
        }
        const choice = Array.isArray(event?.choices) ? event.choices[0] : null;
        if (!choice) return;
        if (choice.finish_reason) {
          finishReason = choice.finish_reason;
          sawFinishReason = true;
        }
        if (choice.tool_calls || choice.delta?.tool_calls || choice.delta?.function_call) hasToolCalls = true;

        const chunk = typeof choice.delta?.content === 'string'
          ? choice.delta.content
          : typeof choice.text === 'string'
            ? choice.text
            : textContent(choice.delta?.content || choice.message?.content);
        if (chunk) {
          text += chunk;
          if (!firstTokenReported && typeof config.onFirstToken === 'function') {
            firstTokenReported = true;
            config.onFirstToken(Number(process.hrtime.bigint() - requestStartedAt) / 1e6);
          }
          if (typeof onChunk === 'function') onChunk(chunk, text);
        }
      };

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        responseBytes += value.byteLength;
        if (responseBytes > maxResponseBytes) {
          try {
            await reader.cancel();
          } catch (_) {}
          const error = new Error(`FreeLLMAPI response exceeded the ${maxResponseBytes}-byte limit.`);
          error.status = 413;
          throw error;
        }
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';
        for (const line of lines) {
          consumeLine(line);
        }
      }
      if (buffer.trim()) consumeLine(buffer);
      if (hasToolCalls || unusableFinishReason(finishReason)) text = '';
      if (!text.trim()) {
        const empty = new Error('FreeLLMAPI returned an empty or invalid streaming response.');
        empty.code = 'EMPTY_RESPONSE';
        throw empty;
      }
      if (!sawDone && !sawFinishReason) {
        const interrupted = new Error('FreeLLMAPI streaming response ended before completion.');
        interrupted.code = 'STREAM_INTERRUPTED';
        throw interrupted;
      }
      return { text, usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0, isEstimated: true }, finishReason, model: modelName, provider: this.providerId };
    }, timeoutMs, config.signal, controller).finally(() => clearTimeout(timeoutId));
  }
}

module.exports = { FreeLLMAPIProvider };
