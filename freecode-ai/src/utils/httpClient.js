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

const INITIAL_VSCODE_FETCH = (
  typeof globalThis !== 'undefined' &&
  typeof globalThis.__vscodeOriginalFetch === 'function' &&
  typeof globalThis.__vscodePatchedFetch === 'function' &&
  typeof globalThis.fetch === 'function'
) ? globalThis.fetch : null;

function isLoopbackUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || ''));
    const host = String(parsed.hostname || '').toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch (_) {
    return false;
  }
}

function hasProxyEnv() {
  if (typeof process === 'undefined' || !process.env) return false;
  return Boolean(
    process.env.HTTP_PROXY ||
    process.env.http_proxy ||
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.ALL_PROXY ||
    process.env.all_proxy
  );
}

/**
 * Select Node's unpatched fetch inside VS Code Extension Host when no explicit
 * proxy environment variable is configured, so loopback and remote provider calls
 * bypass Renderer resolveProxy IPC stalls, while preserving mocked fetch in tests.
 */
function getFetchForUrl(url) {
  if (
    INITIAL_VSCODE_FETCH &&
    typeof globalThis !== 'undefined' &&
    globalThis.fetch === INITIAL_VSCODE_FETCH &&
    typeof globalThis.__vscodeOriginalFetch === 'function' &&
    (isLoopbackUrl(url) || !hasProxyEnv())
  ) {
    return globalThis.__vscodeOriginalFetch;
  }
  return fetch;
}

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
  let hardDeadlineId = null;
  let onExternalAbort = null;
  let onRaceAbort = null;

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

  const runFetchAndParse = async () => {
    const requestStartedAt = process.hrtime.bigint();
    const method = String(options.method || 'GET').toUpperCase();
    const headers = {
      'Accept': 'application/json, text/plain, */*',
      ...(method !== 'GET' && method !== 'HEAD' ? { 'Content-Type': 'application/json' } : {}),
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

    const fetchFn = getFetchForUrl(url);
    const response = await fetchFn(url, {
      ...fetchOptions,
      headers,
      signal: controller.signal
    });
    if (typeof onResponseHeaders === 'function') {
      onResponseHeaders(Number(process.hrtime.bigint() - requestStartedAt) / 1e6);
    }

    const rawText = await readResponseText(response, maxResponseBytes);
    let data = null;
    const parsingStartedAt = process.hrtime.bigint();

    if (!response.ok) {
      let errorMessage = `HTTP ${response.status}: ${response.statusText || 'Request failed'}`;
      if (rawText && rawText.trim().length > 0) {
        try {
          data = JSON.parse(rawText);
        } catch (_) {
          data = rawText;
        }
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
        } else if (typeof data === 'string') {
          const compact = data.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
          if (compact.length > 0) errorMessage = compact.slice(0, 300);
        }
      }
      if (typeof onResponseParsed === 'function') {
        onResponseParsed(Number(process.hrtime.bigint() - parsingStartedAt) / 1e6);
      }
      throw new HttpError(errorMessage, response.status, data, response.headers);
    }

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

    return data;
  };

  try {
    const fetchPromise = runFetchAndParse();
    // Prevent unhandled rejection if the deadline/cancel guard settles first
    fetchPromise.catch(() => {});

    const deadlinePromise = new Promise((_, reject) => {
      const hardMs = Math.max(50, Number(timeoutMs) || 30000) + 250;
      hardDeadlineId = setTimeout(() => {
        try { controller.abort(); } catch (_) {}
        reject(new HttpError(`Request timed out after ${timeoutMs}ms`, 408, null));
      }, hardMs);

      if (options.signal) {
        if (options.signal.aborted) {
          const abortErr = new HttpError('Request was cancelled.', 499, null);
          abortErr.code = 'CANCELLED';
          reject(abortErr);
        } else {
          onRaceAbort = () => {
            const abortErr = new HttpError('Request was cancelled.', 499, null);
            abortErr.code = 'CANCELLED';
            reject(abortErr);
          };
          options.signal.addEventListener('abort', onRaceAbort, { once: true });
        }
      }
    });

    return await Promise.race([fetchPromise, deadlinePromise]);
  } catch (error) {
    clearTimeout(timeoutId);
    if (hardDeadlineId) clearTimeout(hardDeadlineId);
    if (error.name === 'AbortError') {
      if (options.signal && options.signal.aborted) {
        const abortErr = new HttpError('Request was cancelled.', 499, null);
        abortErr.code = 'CANCELLED';
        throw abortErr;
      }
      throw new HttpError(`Request timed out after ${timeoutMs}ms`, 408, null);
    }
    throw error;
  } finally {
    clearTimeout(timeoutId);
    if (hardDeadlineId) clearTimeout(hardDeadlineId);
    if (options.signal && onExternalAbort) {
      options.signal.removeEventListener('abort', onExternalAbort);
    }
    if (options.signal && onRaceAbort) {
      options.signal.removeEventListener('abort', onRaceAbort);
    }
  }
}

module.exports = {
  request,
  HttpError,
  getFetchForUrl,
  isLoopbackUrl,
  hasProxyEnv
};
