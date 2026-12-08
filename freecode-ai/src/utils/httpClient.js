/**
 * Lightweight HTTP client with timeout, error extraction, and streaming support.
 */

class HttpError extends Error {
  constructor(message, status, data, headers = null) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.data = data;
    this.headers = headers;
  }
}

const DEFAULT_MAX_RESPONSE_BYTES = 1024 * 1024;

async function readResponseText(response, maxResponseBytes) {
  const contentLength = response.headers && typeof response.headers.get === 'function'
    ? Number(response.headers.get('content-length'))
    : 0;
  if (Number.isFinite(contentLength) && contentLength > maxResponseBytes) {
    throw new HttpError(`Provider response exceeded the ${maxResponseBytes}-byte limit.`, 413, null, response.headers);
  }

  const reader = response.body && typeof response.body.getReader === 'function'
    ? response.body.getReader()
    : null;
  if (!reader) {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxResponseBytes) {
      throw new HttpError(`Provider response exceeded the ${maxResponseBytes}-byte limit.`, 413, null, response.headers);
    }
    return text;
  }

  const chunks = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxResponseBytes) {
        try {
          await reader.cancel();
        } catch (_) {}
        throw new HttpError(`Provider response exceeded the ${maxResponseBytes}-byte limit.`, 413, null, response.headers);
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    if (typeof reader.releaseLock === 'function') reader.releaseLock();
  }

  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Perform a JSON request with timeout and abort signal support.
 * @param {string} url
 * @param {object} options
 * @param {number} [timeoutMs=30000]
 * @returns {Promise<any>}
 */
async function request(url, options = {}, timeoutMs = 30000) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  const requestStartedAt = process.hrtime.bigint();
  let onExternalAbort = null;

  // Link external signal to controller for immediate keystroke cancellation
  if (options.signal) {
    if (options.signal.aborted) {
      clearTimeout(timeoutId);
      controller.abort();
    } else {
      onExternalAbort = () => {
        clearTimeout(timeoutId);
        controller.abort();
      };
      options.signal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  try {
    const headers = {
      'Accept': 'application/json, text/plain, */*',
      'Content-Type': 'application/json',
      ...(options.headers || {})
    };
    const {
      onResponseHeaders,
      onResponseParsed,
      maxResponseBytes: configuredMaxResponseBytes,
      ...fetchOptions
    } = options;
    const maxResponseBytes = Number.isFinite(configuredMaxResponseBytes) && configuredMaxResponseBytes > 0
      ? Math.floor(configuredMaxResponseBytes)
      : DEFAULT_MAX_RESPONSE_BYTES;

    const response = await fetch(url, {
      ...fetchOptions,
      headers,
      signal: controller.signal
    });
    if (typeof onResponseHeaders === 'function') {
      onResponseHeaders(Number(process.hrtime.bigint() - requestStartedAt) / 1e6);
    }

    const rawText = await readResponseText(response, maxResponseBytes);
    let data;
    const parsingStartedAt = process.hrtime.bigint();
    try {
      if (!rawText || rawText.trim().length === 0) {
        throw new HttpError('Provider returned an empty response.', 502, null, response.headers);
      }
      data = JSON.parse(rawText);
    } catch (parseError) {
      if (parseError instanceof HttpError) throw parseError;
      const malformed = new HttpError('Provider returned malformed JSON.', 502, rawText, response.headers);
      malformed.code = 'MALFORMED_RESPONSE';
      throw malformed;
    } finally {
      if (typeof onResponseParsed === 'function') {
        onResponseParsed(Number(process.hrtime.bigint() - parsingStartedAt) / 1e6);
      }
    }

    if (!response.ok) {
      let errorMessage = `HTTP ${response.status}: ${response.statusText}`;
      if (typeof data === 'object' && data !== null) {
        if (typeof data.detail === 'string') {
          errorMessage = data.detail;
        } else if (data.error) {
          errorMessage = typeof data.error === 'string' 
            ? data.error 
            : data.error.message || JSON.stringify(data.error);
        } else if (data.message) {
          errorMessage = data.message;
        } else if (data.title) {
          errorMessage = data.title;
        } else if (data.detail) {
          errorMessage = JSON.stringify(data.detail);
        }
      } else if (typeof data === 'string' && data.length < 500) {
        errorMessage = data;
      }

      throw new HttpError(errorMessage, response.status, data, response.headers);
    }

    return data;
  } catch (error) {
    clearTimeout(timeoutId);
    if (error.name === 'AbortError') {
      if (options.signal && options.signal.aborted) {
        throw new HttpError('Request was aborted by user keystroke', 499, null);
      }
      throw new HttpError(`Request timed out after ${timeoutMs}ms`, 408, null);
    }
    throw error;
  } finally {
    clearTimeout(timeoutId);
    if (options.signal && onExternalAbort) {
      options.signal.removeEventListener('abort', onExternalAbort);
    }
  }
}

module.exports = {
  request,
  HttpError
};
