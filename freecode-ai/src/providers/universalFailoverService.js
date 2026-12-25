'use strict';

/**
 * Universal Automatic Model & Provider Switching Engine for Laven.
 * Single shared failover service used across Chat, Coding Agent roles,
 * streaming, and recovery loops.
 */

const { PROVIDER_METADATA } = require('../config/providers');
const { getDefaultModels } = require('../config/modelRegistry');
const { ProviderFactory } = require('./providerFactory');
const { ModelDiscovery } = require('./modelDiscovery');
const { FallbackManager } = require('../router/fallbackManager');
const { LimitTracker, ErrorCategory } = require('../usage/limitTracker');
const { redactSecretsFromString } = require('../agent/taskPersistence');
const { getSharedHealthMonitor } = require('./providerHealthMonitor');

const sharedLimitTracker = new LimitTracker();

/**
 * Explicit recovery policy per classified error category.
 * - excludeProvider: true means skip all remaining models on that provider for this request.
 * - excludeModel: true means never retry that provider:model again on this request.
 */
const ERROR_RECOVERY_POLICY = Object.freeze({
  [ErrorCategory.INVALID_API_KEY]: { recoverable: true, excludeProvider: true, excludeModel: true },
  [ErrorCategory.PERMISSION_DENIED]: { recoverable: true, excludeProvider: true, excludeModel: true },
  [ErrorCategory.RATE_LIMIT]: { recoverable: true, excludeProvider: true, excludeModel: true },
  [ErrorCategory.QUOTA_EXHAUSTED]: { recoverable: true, excludeProvider: true, excludeModel: true },
  [ErrorCategory.TIMEOUT]: { recoverable: true, excludeProvider: true, excludeModel: true },
  [ErrorCategory.NETWORK_ERROR]: { recoverable: true, excludeProvider: true, excludeModel: true },
  [ErrorCategory.SERVER_ERROR]: { recoverable: true, excludeProvider: true, excludeModel: true },
  [ErrorCategory.PROVIDER_UNAVAILABLE]: { recoverable: true, excludeProvider: true, excludeModel: true },
  [ErrorCategory.MODEL_NOT_FOUND]: { recoverable: true, excludeProvider: false, excludeModel: true },
  [ErrorCategory.UNSUPPORTED_MODEL]: { recoverable: true, excludeProvider: false, excludeModel: true },
  [ErrorCategory.CONTEXT_TOO_LARGE]: { recoverable: true, excludeProvider: false, excludeModel: true },
  [ErrorCategory.EMPTY_RESPONSE]: { recoverable: true, excludeProvider: false, excludeModel: true },
  [ErrorCategory.MALFORMED_RESPONSE]: { recoverable: true, excludeProvider: false, excludeModel: true },
  [ErrorCategory.INVALID_RESPONSE]: { recoverable: true, excludeProvider: false, excludeModel: true },
  [ErrorCategory.STREAM_INTERRUPTED]: { recoverable: true, excludeProvider: true, excludeModel: true },
  [ErrorCategory.UNKNOWN]: { recoverable: true, excludeProvider: true, excludeModel: true }
});

function getRecoveryPolicy(category) {
  return ERROR_RECOVERY_POLICY[category] || ERROR_RECOVERY_POLICY[ErrorCategory.UNKNOWN];
}

function modelMatchesRequirements(modelObj, options = {}) {
  if (!modelObj || !modelObj.id) return false;
  const minContext = Number.isFinite(options.minContextTokens) ? options.minContextTokens : 0;
  if (minContext > 0 && Number.isFinite(modelObj.contextWindow) && modelObj.contextWindow > 0) {
    if (modelObj.contextWindow < minContext) return false;
  }
  if (options.taskType === 'inline' && modelObj.id === 'auto:smart') {
    return false;
  }
  return true;
}

function supportsGeminiChat(model) {
  return !/(?:^|[-_])(?:tts|embedding|image|live|transcribe)(?:$|[-_])/i.test(model);
}

class UniversalFailoverService {
  /**
   * @param {object} deps
   */
  constructor({
    providerManager,
    secretManager,
    usageTracker = null,
    quotaManager = null,
    fallbackManager = null,
    providerFactory = ProviderFactory,
    healthMonitor = null
  } = {}) {
    this.providerManager = providerManager;
    this.secretManager = secretManager;
    this.usageTracker = usageTracker;
    this.quotaManager = quotaManager;
    this.fallbackManager = fallbackManager || (providerManager ? new FallbackManager(providerManager, usageTracker) : null);
    this.providerFactory = providerFactory;
    this.healthMonitor = healthMonitor || getSharedHealthMonitor(providerManager);
  }

  classify(error, headers = null) {
    if (this.usageTracker && this.usageTracker.limitTracker && typeof this.usageTracker.limitTracker.classifyError === 'function') {
      return this.usageTracker.limitTracker.classifyError(error, headers);
    }
    return sharedLimitTracker.classifyError(error, headers);
  }

  _isProviderHealthy(providerId) {
    if (!providerId) return false;
    if (this.usageTracker) {
      const cd = this.usageTracker.getCooldownInfo(providerId);
      if (cd && cd.active) return false;
    }
    if (this.quotaManager && typeof this.quotaManager._getCircuitState === 'function') {
      if (this.quotaManager._getCircuitState(providerId) === 'OPEN') return false;
    }
    return true;
  }

  async _discoverModelsSafe(providerId, apiKey, cfg, meta, options = {}) {
    let models = getDefaultModels(providerId) || [];
    if (!options.skipDiscovery) {
      try {
        const discovered = await ModelDiscovery.fetchModels(providerId, {
          apiKey,
          endpoint: cfg.endpoint || meta.defaultEndpoint || meta.baseUrl
        });
        if (Array.isArray(discovered) && discovered.length > 0) {
          models = discovered;
        }
      } catch (_) {}
    }
    if (providerId === 'freellmapi' && models.length === 0 && (!cfg || cfg.selectionMode !== 'manual')) {
      models = [
        { id: 'auto', name: 'FreeLLMAPI Auto' },
        { id: 'auto:fast', name: 'FreeLLMAPI Auto Fast' },
        { id: 'auto:smart', name: 'FreeLLMAPI Auto Smart' }
      ];
    }
    return models;
  }

  /**
   * Build ordered list of eligible (providerId, model) candidates.
   * Evaluates enabled state, credentials, cooldown, circuit breaker, priority,
   * context window, and exclusions.
   */
  async getCandidates(initialProvider, initialModel, options = {}) {
    if (!this.providerManager) return [];

    const excludedProviders = new Set(options.excludedProviders || []);
    const excludedModels = new Set(options.excludedModels || []);
    const candidates = [];
    const seen = new Set();

    const add = (providerId, model, metaObj, cfg, reason) => {
      if (!providerId || !model) return;
      if (providerId === 'gemini' && !supportsGeminiChat(model)) return;
      if (excludedProviders.has(providerId)) return;
      const key = `${providerId}:${model}`;
      if (excludedModels.has(key)) return;
      if (seen.has(key)) return;
      if (this.healthMonitor && !this.healthMonitor.isCandidateAvailable(providerId, model)) return;
      seen.add(key);
      candidates.push({
        providerId,
        providerName: (metaObj && metaObj.name) || providerId,
        model,
        endpoint: (cfg && cfg.endpoint) || (metaObj && (metaObj.defaultEndpoint || metaObj.baseUrl)) || null,
        selectionMode: (cfg && cfg.selectionMode) || 'auto',
        reason
      });
    };

    const configured = await this.providerManager.getConfiguredProviders();
    const chain = this.fallbackManager
      ? await this.fallbackManager.getPriorityChain()
      : configured.map((id, idx) => ({ id, priority: idx + 1 }));

    const orderedProviderIds = [];
    if (initialProvider && configured.includes(initialProvider)) {
      orderedProviderIds.push(initialProvider);
    }
    for (const item of chain) {
      if (item && item.id && !orderedProviderIds.includes(item.id) && configured.includes(item.id)) {
        orderedProviderIds.push(item.id);
      }
    }
    for (const id of configured) {
      if (!orderedProviderIds.includes(id)) orderedProviderIds.push(id);
    }

    for (const providerId of orderedProviderIds) {
      if (excludedProviders.has(providerId)) continue;
      if (!this._isProviderHealthy(providerId)) continue;

      const cfg = await this.providerManager.getProviderConfiguration(providerId);
      if (cfg && cfg.enabled === false) continue;

      const meta = PROVIDER_METADATA[providerId] || { id: providerId, name: providerId, requiresApiKey: false };
      let apiKey = null;
      if (meta.requiresApiKey) {
        apiKey = this.secretManager ? await this.secretManager.getApiKey(providerId) : null;
        if (!apiKey || !String(apiKey).trim()) continue;
      }

      const isPrimary = providerId === initialProvider;
      const preferredModel = isPrimary ? (initialModel || cfg.model || meta.defaultModel) : (cfg.model || meta.defaultModel);

      if (preferredModel) {
        add(providerId, preferredModel, meta, cfg, isPrimary ? 'active provider/model' : 'priority fallback provider');
      }

      const models = await this._discoverModelsSafe(providerId, apiKey, cfg, meta, options);
      const compatible = models.filter(m => modelMatchesRequirements(m, options));
      const pool = compatible.length > 0 ? compatible : models;

      for (const m of pool) {
        if (m && m.id) {
          add(
            providerId,
            m.id,
            meta,
            cfg,
            isPrimary ? 'same-provider model alternative' : 'fallback provider model'
          );
        }
      }
    }

    return candidates;
  }

  /**
   * Execute an AI completion (or custom role executor) with automatic model & provider switching.
   */
  async execute(messages, options = {}) {
    const totalTimeoutMs = Number.isFinite(options.totalTimeoutMs)
      ? Math.max(1, options.totalTimeoutMs)
      : 90000;
    const controller = new AbortController();
    const externalSignal = options.signal;
    let timedOut = false;
    let timeoutId = null;
    let onExternalAbort = null;

    const cancelError = () => {
      const error = new Error('Request was cancelled.');
      error.code = 'CANCELLED';
      error.status = 499;
      return error;
    };

    if (externalSignal && externalSignal.aborted) {
      throw cancelError();
    }

    const operation = this._executeWithCandidates(messages, {
      ...options,
      totalTimeoutMs,
      signal: controller.signal
    });
    operation.catch(() => {});

    const deadline = new Promise((_, reject) => {
      timeoutId = setTimeout(() => {
        timedOut = true;
        controller.abort();
        const error = new Error(`Request timed out after ${totalTimeoutMs}ms.`);
        error.code = 'TIMEOUT';
        error.status = 408;
        reject(error);
      }, totalTimeoutMs);
    });

    let cancelled;
    if (externalSignal) {
      cancelled = new Promise((_, reject) => {
        onExternalAbort = () => {
          controller.abort();
          reject(cancelError());
        };
        if (externalSignal.aborted) {
          onExternalAbort();
        } else {
          externalSignal.addEventListener('abort', onExternalAbort, { once: true });
        }
      });
    }

    try {
      return await Promise.race(cancelled ? [operation, deadline, cancelled] : [operation, deadline]);
    } catch (error) {
      if (timedOut) {
        const timeoutError = new Error(`Request timed out after ${totalTimeoutMs}ms.`);
        timeoutError.code = 'TIMEOUT';
        timeoutError.status = 408;
        throw timeoutError;
      }
      throw error;
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
      if (externalSignal && onExternalAbort) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    }
  }

  async _executeWithCandidates(messages, options = {}) {
    if (!this.providerManager) throw new Error('ProviderManager is not initialized.');
    if (options.signal && options.signal.aborted) {
      const cancelled = new Error('Request was cancelled.');
      cancelled.code = 'CANCELLED';
      cancelled.status = 499;
      throw cancelled;
    }

    const initialProvider = options.initialProvider || await this.providerManager.getValidatedActiveProvider() || this.providerManager.getActiveProvider();
    const initialModel = options.initialModel;
    const excludedProviders = new Set(options.excludedProviders || []);
    const excludedModels = new Set(options.excludedModels || []);
    const maxAttempts = Math.max(1, Number(options.maxAttempts) || 8);
    const maxSameProviderModels = Number.isFinite(options.maxSameProviderModels) ? options.maxSameProviderModels : 2;
    const totalDeadlineMs = Number.isFinite(options.totalTimeoutMs) ? options.totalTimeoutMs : 90000;
    const executionStartedAt = Date.now();
    const sameProviderAttempts = new Map();
    const failures = [];

    const effectiveSkipDiscovery = options.skipDiscovery !== false;
    const candidates = await this.getCandidates(initialProvider, initialModel, {
      ...options,
      skipDiscovery: effectiveSkipDiscovery,
      excludedProviders,
      excludedModels
    });

    if (candidates.length === 0) {
      const noProvider = new Error('No eligible AI provider is configured and healthy.');
      noProvider.code = initialProvider ? 'PROVIDER_UNAVAILABLE' : 'NO_PROVIDER_CONFIGURED';
      noProvider.failures = failures;
      throw noProvider;
    }

    let attempts = 0;
    let previousCandidate = null;

    for (const candidate of candidates) {
      if (attempts >= maxAttempts) break;
      if (Date.now() - executionStartedAt >= totalDeadlineMs) break;
      if (options.signal && options.signal.aborted) break;
      if (excludedProviders.has(candidate.providerId)) continue;
      const modelKey = `${candidate.providerId}:${candidate.model}`;
      if (excludedModels.has(modelKey)) continue;
      if (!this._isProviderHealthy(candidate.providerId)) continue;
      if (this.healthMonitor && !this.healthMonitor.isCandidateAvailable(candidate.providerId, candidate.model)) continue;
      if ((sameProviderAttempts.get(candidate.providerId) || 0) >= maxSameProviderModels) {
        excludedProviders.add(candidate.providerId);
        continue;
      }
      sameProviderAttempts.set(candidate.providerId, (sameProviderAttempts.get(candidate.providerId) || 0) + 1);

      const meta = PROVIDER_METADATA[candidate.providerId] || { name: candidate.providerId, requiresApiKey: false };
      let apiKey = null;
      if (meta.requiresApiKey) {
        apiKey = this.secretManager ? await this.secretManager.getApiKey(candidate.providerId) : null;
        if (!apiKey || !String(apiKey).trim()) {
          excludedProviders.add(candidate.providerId);
          failures.push({
            providerId: candidate.providerId,
            providerName: meta.name || candidate.providerId,
            model: candidate.model,
            category: ErrorCategory.INVALID_API_KEY,
            retryAfterSeconds: null,
            message: `API key for ${meta.name || candidate.providerId} is missing.`
          });
          continue;
        }
      }

      attempts += 1;
      if (previousCandidate && typeof options.onFailover === 'function') {
        try {
          options.onFailover({
            fromProvider: previousCandidate.providerId,
            fromProviderName: previousCandidate.providerName,
            fromModel: previousCandidate.model,
            toProvider: candidate.providerId,
            toProviderName: candidate.providerName,
            toModel: candidate.model,
            reason: failures[failures.length - 1]?.category || 'FAILOVER'
          });
        } catch (_) {}
      }

      if (typeof options.onAttempt === 'function') {
        try {
          options.onAttempt({ candidate, attempt: attempts, maxAttempts });
        } catch (_) {}
      }

      let providerInstance;
      const startedAt = Date.now();
      try {
        providerInstance = this.providerFactory.create(candidate.providerId, {
          apiKey,
          model: candidate.model,
          endpoint: candidate.endpoint
        });
      } catch (createErr) {
        excludedProviders.add(candidate.providerId);
        failures.push({
          providerId: candidate.providerId,
          providerName: candidate.providerName,
          model: candidate.model,
          category: ErrorCategory.PROVIDER_UNAVAILABLE,
          retryAfterSeconds: null,
          message: redactSecretsFromString(createErr.message || '')
        });
        previousCandidate = candidate;
        continue;
      }

      if (this.usageTracker) {
        await this.usageTracker.recordRequestStart(candidate.providerId, candidate.model, {
          estimatedTokens: options.estimatedTokens || 100
        });
      }

      const remainingBudgetMs = totalDeadlineMs - (Date.now() - executionStartedAt);
      if (remainingBudgetMs <= 500) break;
      const candidateTimeoutMs = Number.isFinite(options.timeoutMs)
        ? Math.max(1000, Math.min(options.timeoutMs, remainingBudgetMs))
        : Math.min(25000, remainingBudgetMs);

      try {
        let resultPayload;
        if (typeof options.executor === 'function') {
          resultPayload = await options.executor(candidate, providerInstance);
        } else if (options.stream && typeof providerInstance.completeStream === 'function') {
          let emittedChunks = false;
          resultPayload = await providerInstance.completeStream(messages, {
            systemPrompt: options.systemPrompt,
            model: candidate.model,
            maxTokens: options.maxTokens || 2048,
            temperature: options.temperature,
            taskType: options.taskType || 'chat',
            signal: options.signal,
            timeoutMs: candidateTimeoutMs,
            maxResponseBytes: options.maxResponseBytes
          }, (chunk, accumulated) => {
            emittedChunks = true;
            if (typeof options.onChunk === 'function') options.onChunk(chunk, accumulated, candidate);
          });
          if (emittedChunks && (!resultPayload || !resultPayload.text)) {
            const broken = new Error('Streaming response ended without valid output.');
            broken.code = 'STREAM_INTERRUPTED';
            throw broken;
          }
        } else {
          if (typeof providerInstance.complete !== 'function') {
            throw new Error(`Provider "${candidate.providerId}" does not support completion.`);
          }
          resultPayload = await providerInstance.complete(messages, {
            systemPrompt: options.systemPrompt,
            model: candidate.model,
            maxTokens: options.maxTokens || 2048,
            temperature: options.temperature,
            taskType: options.taskType || 'chat',
            signal: options.signal,
            timeoutMs: candidateTimeoutMs,
            maxResponseBytes: options.maxResponseBytes
          });
        }

        const responseObj = resultPayload && resultPayload.response ? resultPayload.response : resultPayload;
        if (typeof options.validateResult === 'function') {
          await options.validateResult(resultPayload, candidate);
        } else if (!options.executor) {
          if (!responseObj || typeof responseObj.text !== 'string' || !responseObj.text.trim()) {
            const err = new Error(`Provider "${candidate.providerId}" returned an empty or invalid response.`);
            err.code = 'EMPTY_RESPONSE';
            throw err;
          }
        }

        const usage = (resultPayload && resultPayload.usage) || (responseObj && responseObj.usage) || null;
        if (this.quotaManager && typeof this.quotaManager.recordSuccess === 'function') {
          await this.quotaManager.recordSuccess(candidate.providerId, candidate.model, usage);
        } else if (this.usageTracker) {
          await this.usageTracker.recordSuccess(candidate.providerId, candidate.model, usage, options);
        }
        this.providerManager.setConnectionState(candidate.providerId, 'connected');
        if (this.healthMonitor) this.healthMonitor.recordSuccess(candidate.providerId, candidate.model, Date.now() - startedAt);

        if (options.persistSwitch === true) {
          await this.providerManager.setActiveProvider(candidate.providerId);
          await this.providerManager.setProviderConfiguration(candidate.providerId, { model: candidate.model });
        }

        return {
          response: responseObj,
          result: resultPayload,
          providerId: candidate.providerId,
          providerName: candidate.providerName,
          model: candidate.model,
          endpoint: candidate.endpoint,
          selectionMode: candidate.selectionMode,
          failures,
          attempts,
          excludedProviders: Array.from(excludedProviders),
          excludedModels: Array.from(excludedModels)
        };
      } catch (error) {
        if (options.signal && options.signal.aborted) {
          const cancelled = new Error('Request was cancelled.');
          cancelled.code = 'CANCELLED';
          cancelled.status = 499;
          throw cancelled;
        }

        if (options.stream && typeof options.onStreamReset === 'function') {
          try { options.onStreamReset(candidate, error); } catch (_) {}
        }

        let classification;
        if (this.quotaManager && typeof this.quotaManager.recordFailure === 'function') {
          classification = await this.quotaManager.recordFailure(candidate.providerId, candidate.model, error, error.headers || null);
        } else if (this.usageTracker) {
          classification = await this.usageTracker.recordFailure(candidate.providerId, candidate.model, error, error.headers || null);
        } else {
          classification = this.classify(error, error.headers || null);
        }

        if (
          classification.category === ErrorCategory.INVALID_API_KEY ||
          classification.category === ErrorCategory.PERMISSION_DENIED ||
          classification.category === ErrorCategory.NETWORK_ERROR ||
          classification.category === ErrorCategory.SERVER_ERROR
        ) {
          this.providerManager.setConnectionState(candidate.providerId, 'error');
        }

        const policy = getRecoveryPolicy(classification.category);
        if (this.healthMonitor) this.healthMonitor.recordFailure(candidate.providerId, candidate.model, classification);
        excludedModels.add(modelKey);
        if (policy.excludeProvider) {
          excludedProviders.add(candidate.providerId);
        }

        failures.push({
          providerId: candidate.providerId,
          providerName: candidate.providerName,
          model: candidate.model,
          category: classification.category,
          retryAfterSeconds: classification.retryAfterSeconds || null,
          message: redactSecretsFromString(error.message || '')
        });
        // Callers that wrap a side-effecting action must opt in to replay.
        // This protects tool calls/terminal actions from being run twice by a
        // provider switch while still recording a recoverable checkpoint.
        if (options.nonIdempotent === true) {
          error.code = error.code || 'NON_IDEMPOTENT_REQUEST_FAILED';
          error.failures = failures;
          throw error;
        }
        previousCandidate = candidate;
      }
    }

    if (options.signal && options.signal.aborted) {
      const cancelled = new Error('Request was cancelled.');
      cancelled.code = 'CANCELLED';
      cancelled.status = 499;
      throw cancelled;
    }

    const exhausted = new Error('All eligible AI providers failed.');
    exhausted.code = 'ALL_PROVIDERS_FAILED';
    exhausted.failures = failures;
    exhausted.attemptFailures = failures;
    throw exhausted;
  }

  async executeStream(messages, options = {}, onChunk = null) {
    return await this.execute(messages, {
      ...options,
      stream: true,
      onChunk
    });
  }

  /** Reset a cooldown after a credential/config change. This sends no request. */
  recheckHealth(providerId, modelId) {
    return this.healthMonitor.recheck(providerId, modelId);
  }

  /**
   * Opt-in inference diagnostic. Normal routing never invokes this probe.
   * It is intentionally limited to one candidate so it cannot create hidden
   * traffic against fallback providers.
   */
  async diagnose(providerId, modelId, options = {}) {
    this.recheckHealth(providerId, modelId);
    const result = await this.execute([{ role: 'user', content: options.prompt || 'Reply with OK.' }], {
      initialProvider: providerId,
      initialModel: modelId,
      systemPrompt: 'Health diagnostic. Reply with a short plain-text response only.',
      maxAttempts: 1,
      skipDiscovery: true,
      timeoutMs: options.timeoutMs,
      signal: options.signal
    });
    return { ...this.healthMonitor.get(providerId, modelId), result };
  }
}

module.exports = {
  UniversalFailoverService,
  ERROR_RECOVERY_POLICY,
  getRecoveryPolicy
};
