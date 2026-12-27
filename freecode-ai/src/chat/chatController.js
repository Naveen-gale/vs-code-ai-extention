/**
 * Chat Controller for FreeCode AI.
 * Handles chat orchestration, credentials retrieval, API calls,
 * per-provider model memory, and usage logging while never exposing keys to the webview.
 */

const { PROVIDERS, PROVIDER_METADATA } = require('../config/providers');
const { getDefaultModelId } = require('../config/modelRegistry');
const { ProviderFactory } = require('../providers/providerFactory');
const { PromptBuilder } = require('./promptBuilder');
const { MessageManager } = require('./messageManager');
const { ChatHistoryManager } = require('./chatHistoryManager');
const { FallbackManager } = require('../router/fallbackManager');
const { ModelRouter } = require('../router/modelRouter');
const { getDefaultModels } = require('../config/modelRegistry');
const { UniversalFailoverService } = require('../providers/universalFailoverService');

function isSimpleChatMessage(text) {
  const normalized = String(text || '').trim().toLowerCase().replace(/[.!?]+$/, '');
  return /^(?:hi|hello|hey|hi there|hello there|good morning|good afternoon|good evening|how are you|what's up|who are you|what can you do|thanks|thank you)$/.test(normalized);
}

const SIMPLE_CHAT_SYSTEM_PROMPT = 'You are Laven. Reply to the greeting in one short, friendly sentence.';
const SIMPLE_CHAT_MAX_TOKENS = 64;
const SIMPLE_CHAT_TIMEOUT_MS = 10000;

class ChatController {
  /**
   * @param {object} options
   * @param {import('../security/secretManager').SecretManager} options.secretManager
   * @param {import('../usage/usageTracker').UsageTracker} options.usageTracker
   * @param {import('../providers/providerManager').ProviderManager} [options.providerManager]
   * @param {MessageManager} [options.messageManager]
   * @param {string} [options.initialProvider]
   * @param {string} [options.initialModel]
   * @param {string} [options.ollamaEndpoint]
   * @param {ChatHistoryManager} [options.historyManager]
   * @param {object} [options.storage]
   * @param {object} [options.context]
   */
  constructor({
    secretManager,
    usageTracker,
    providerManager = null,
    messageManager = new MessageManager(),
    initialProvider = null,
    initialModel = null,
    ollamaEndpoint = 'http://127.0.0.1:11434',
    historyManager = null,
    storage = null,
    context = null
  }) {
    this.secretManager = secretManager;
    this.usageTracker = usageTracker;
    this.providerManager = providerManager;
    this.messageManager = messageManager;

    const effectiveStorage = storage ||
      (context && (context.globalState || context.workspaceState)) ||
      (providerManager && (providerManager._globalState || providerManager._context?.globalState)) ||
      (usageTracker && usageTracker.storage?.memento) ||
      null;

    this.historyManager = historyManager || new ChatHistoryManager(effectiveStorage);

    const savedProvider = providerManager ? providerManager.getActiveProvider() : null;
    this.activeProvider = initialProvider !== undefined ? initialProvider : savedProvider;
    this.activeModel = initialModel || (this.activeProvider ? getDefaultModelId(this.activeProvider) : null);
    this.ollamaEndpoint = ollamaEndpoint;

    // Restore active conversation from history if messageManager is empty
    if (this.messageManager.getMessages().length === 0) {
      const activeId = this.historyManager.getActiveSessionId();
      if (activeId) {
        const activeSession = this.historyManager.getSession(activeId);
        if (activeSession && Array.isArray(activeSession.messages) && activeSession.messages.length > 0) {
          this.messageManager.deserialize(activeSession.messages);
        }
      }
    }

    // Load initial stored model asynchronously if providerManager exists
    if (this.providerManager && this.activeProvider) {
      this.providerManager.getProviderConfiguration(this.activeProvider).then(cfg => {
        if (cfg && cfg.model) {
          this.activeModel = cfg.model;
        }
        if (cfg && cfg.endpoint) {
          this.ollamaEndpoint = cfg.endpoint;
        }
      }).catch(() => {});
    }
  }

  async _resolveChatModel(userText) {
    if (!this.providerManager || this.activeProvider !== PROVIDERS.FREELLMAPI) {
      return this.activeModel;
    }

    const cfg = await this.providerManager.getProviderConfiguration(this.activeProvider);
    const selectedModel = cfg.model || this.activeModel;
    const isAutomaticModel = typeof selectedModel === 'string' &&
      /^auto(?::(?:fast|smart))?$/i.test(selectedModel);
    if (cfg.selectionMode === 'manual' && selectedModel && !isAutomaticModel) {
      return selectedModel;
    }

    const isSimplePrompt = isSimpleChatMessage(userText);
    const router = new ModelRouter({
      providerManager: this.providerManager,
      secretManager: this.secretManager,
      usageTracker: this.usageTracker
    });
    const route = await router.route({
      providerId: this.activeProvider,
      taskType: 'chat',
      complexity: isSimplePrompt ? 'simple' : 'normal'
    });
    return route && route.model ? route.model : 'auto';
  }

  /**
   * Switch the active provider, restore that provider's saved model,
   * and persist the active provider choice.
   * @param {string|null} providerId
   * @returns {Promise<void>}
   */
  async setProvider(providerId) {
    if (!providerId) {
      this.activeProvider = null;
      this.activeModel = null;
      if (this.providerManager) {
        await this.providerManager.setActiveProvider(null);
      }
      return;
    }

    this.activeProvider = providerId;

    if (this.providerManager) {
      await this.providerManager.setActiveProvider(providerId);
      const cfg = await this.providerManager.getProviderConfiguration(providerId);
      this.activeModel = cfg.model || getDefaultModelId(providerId);
      if (providerId === PROVIDERS.OLLAMA && cfg.endpoint) {
        this.ollamaEndpoint = cfg.endpoint;
      }
    } else {
      this.activeModel = getDefaultModelId(providerId);
    }
  }

  /**
   * Set and persist the model selection for the active provider.
   * @param {string} modelId
   * @returns {Promise<void>}
   */
  async setModel(modelId) {
    if (!modelId || !this.activeProvider) return;
    this.activeModel = modelId;
    if (this.providerManager) {
      await this.providerManager.setProviderConfiguration(this.activeProvider, {
        model: modelId
      });
    }
  }

  /**
   * Set and persist Ollama endpoint.
   * @param {string} endpoint
   * @returns {Promise<void>}
   */
  async setOllamaEndpoint(endpoint) {
    if (!endpoint) return;
    this.ollamaEndpoint = endpoint;
    if (this.providerManager) {
      await this.providerManager.setProviderConfiguration(PROVIDERS.OLLAMA, {
        endpoint
      });
    }
  }

  /**
   * Get active state summary (safe to send to webview).
   * @returns {Promise<object>}
   */
  async getState() {
    if (this.providerManager && this.activeProvider) {
      const isConfigured = await this.providerManager.isProviderConfigured(this.activeProvider);
      if (!isConfigured) {
        this.activeProvider = null;
        this.activeModel = null;
        await this.providerManager.setActiveProvider(null);
      }
    }

    if (!this.activeProvider) {
      return {
        provider: null,
        providerName: 'No Provider Configured',
        model: 'None',
        requiresApiKey: false,
        hasKey: false,
        ollamaEndpoint: this.ollamaEndpoint,
        cooldown: { active: false, remainingSeconds: 0 }
      };
    }

    const meta = PROVIDER_METADATA[this.activeProvider] || {};
    const hasKey = meta.requiresApiKey
      ? (this.secretManager ? await this.secretManager.hasApiKey(this.activeProvider) : false)
      : true;

    const cooldownInfo = this.usageTracker
      ? this.usageTracker.getCooldownInfo(this.activeProvider)
      : { active: false, remainingSeconds: 0 };

    return {
      provider: this.activeProvider,
      providerName: meta.name || this.activeProvider,
      model: this.activeModel,
      requiresApiKey: Boolean(meta.requiresApiKey),
      hasKey,
      ollamaEndpoint: this.ollamaEndpoint,
      cooldown: cooldownInfo
    };
  }

  async _sendWithFailover(preparedMessages, options = {}) {
    if (!this.providerManager) return null;
    const service = new UniversalFailoverService({
      providerManager: this.providerManager,
      secretManager: this.secretManager,
      usageTracker: this.usageTracker
    });
    try {
      const result = await service.execute(preparedMessages, {
        initialProvider: options.initialProvider || this.activeProvider,
        initialModel: options.initialModel || this.activeModel,
        systemPrompt: options.systemPrompt,
        taskType: options.taskType || 'chat',
        maxAttempts: options.maxAttempts || 4,
        totalTimeoutMs: options.totalTimeoutMs || 35000,
        timeoutMs: options.timeoutMs || 15000,
        excludedProviders: options.excludedProviders,
        excludedModels: options.excludedModels,
        skipDiscovery: true,
        persistSwitch: options.persistSwitch !== false,
        onAttempt: options.onAttempt,
        onFailover: options.onFailover,
        signal: options.signal
      });
      if (options.persistSwitch !== false) {
        await this.setProvider(result.providerId);
        await this.setModel(result.model);
      }
      return result;
    } catch (error) {
      error.failoverAttempts = error.failures || [];
      error.allProvidersFailed = true;
      throw error;
    }
  }

  /**
   * Process and send a user message.
   * Uses the currently active provider and its saved API key/endpoint.
   * @param {string} userText
   * @returns {Promise<{ userMessage: object, assistantMessage: object }>}
   */
  async sendMessage(userText, options = {}) {
    const trimmed = (userText || '').trim();
    if (!trimmed) {
      throw new Error('Message cannot be empty.');
    }

    if (!this.activeProvider) {
      throw new Error('No AI provider configured. Please click "+ Add / Set Up Provider" in the Providers tab to configure one.');
    }

    const requestTimeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 15000;
    const simpleChat = isSimpleChatMessage(trimmed);
    const effectiveTimeoutMs = simpleChat
      ? Math.min(requestTimeoutMs, SIMPLE_CHAT_TIMEOUT_MS)
      : requestTimeoutMs;

    // 1. Check Cooldown — automatically fail over if another healthy provider is available
    if (this.usageTracker) {
      const cooldownInfo = this.usageTracker.getCooldownInfo(this.activeProvider);
      if (cooldownInfo && cooldownInfo.active) {
        const failoverService = this.providerManager
          ? new UniversalFailoverService({ providerManager: this.providerManager, secretManager: this.secretManager, usageTracker: this.usageTracker })
          : null;
        const altCandidates = failoverService
          ? await failoverService.getCandidates(this.activeProvider, this.activeModel, { excludedProviders: [this.activeProvider], skipDiscovery: true })
          : [];
        if (altCandidates.length === 0) {
          throw new Error(
            `Provider "${this.activeProvider}" is temporarily cooling down (${cooldownInfo.remainingSeconds}s remaining) due to: ${cooldownInfo.reason}.`
          );
        }
        const userMsgCooldown = this.messageManager.addMessage({
          role: 'user',
          content: trimmed,
          provider: this.activeProvider,
          model: this.activeModel
        });
        const preparedCooldown = PromptBuilder.prepareMessages(this.messageManager.getMessages());
        const fallback = await this._sendWithFailover(preparedCooldown, {
          initialProvider: altCandidates[0].providerId,
          initialModel: altCandidates[0].model,
          systemPrompt: PromptBuilder.getSystemPrompt(),
          excludedProviders: [this.activeProvider],
          timeoutMs: requestTimeoutMs,
          totalTimeoutMs: 35000,
          onAttempt: options.onAttempt,
          onFailover: options.onFailover,
          signal: options.signal
        });
        const assistantMsgCooldown = this.messageManager.addMessage({
          role: 'assistant',
          content: fallback.response.text,
          provider: fallback.providerId,
          model: fallback.model,
          usage: fallback.response.usage
        });
        if (this.historyManager) {
          await this.historyManager.saveCurrentSession(this.messageManager.getMessages(), fallback.providerId, fallback.model);
          if (typeof this.historyManager.flush === 'function') await this.historyManager.flush();
        }
        return { userMessage: userMsgCooldown, assistantMessage: assistantMsgCooldown };
      }
    }

    // 2. Retrieve API Key if required
    const meta = PROVIDER_METADATA[this.activeProvider] || {};
    let apiKey = null;

    if (meta.requiresApiKey) {
      if (!this.secretManager) {
        throw new Error('SecretManager is not available.');
      }
      apiKey = await this.secretManager.getApiKey(this.activeProvider);
      if (!apiKey) {
        throw new Error(
          `API key for ${meta.name || this.activeProvider} is not configured. Please open Provider Management to configure it.`
        );
      }
    }

    // Determine endpoint for Ollama or Cloudflare
    let endpoint = this.ollamaEndpoint;
    let effectiveModel = await this._resolveChatModel(trimmed);
    if (this.providerManager) {
      const cfg = await this.providerManager.getProviderConfiguration(this.activeProvider);
      if (cfg && cfg.endpoint) {
        endpoint = cfg.endpoint;
      }
    }

    // 3. Add User Message to History
    const userMsg = this.messageManager.addMessage({
      role: 'user',
      content: trimmed,
      provider: this.activeProvider,
      model: this.activeModel
    });

    // 4. Prepare conversation context with intelligent token compaction
    const rawHistory = this.messageManager.getMessages();
    const preparedMessages = simpleChat
      ? [{ role: 'user', content: trimmed }]
      : PromptBuilder.prepareMessages(rawHistory);
    if (options.mentionedFilesContext && !simpleChat && preparedMessages.length > 0) {
      const lastIdx = preparedMessages.length - 1;
      preparedMessages[lastIdx] = {
        ...preparedMessages[lastIdx],
        content: `${preparedMessages[lastIdx].content}\n\n${options.mentionedFilesContext}`
      };
    }
    const tokensSaved = preparedMessages.tokensSaved || 0;
    const systemPrompt = simpleChat ? SIMPLE_CHAT_SYSTEM_PROMPT : PromptBuilder.getSystemPrompt();

    // 5. Create Provider Instance
    const providerInstance = ProviderFactory.create(this.activeProvider, {
      apiKey,
      model: effectiveModel,
      endpoint
    });

    // 6. Record Request Start with velocity tracking & proactive pacing
    if (this.usageTracker) {
      const estPromptTokens = PromptBuilder.estimateTokenCount(trimmed);
      await this.usageTracker.recordRequestStart(this.activeProvider, this.activeModel, {
        estimatedTokens: estPromptTokens
      });

      // Proactive rate-limit pacing: if nearing rate limit (>80% capacity in 60s window), pace briefly
      if (typeof this.usageTracker.isNearingRateLimit === 'function' && this.usageTracker.isNearingRateLimit(this.activeProvider)) {
        await new Promise(r => setTimeout(r, 500));
      }
    }

    // 7. Execute Request with error tracking
    try {
      if (typeof options.onAttempt === 'function') {
        options.onAttempt({
          candidate: {
            providerId: this.activeProvider,
            providerName: meta.name || this.activeProvider,
            model: effectiveModel
          }
        });
      }
      const response = await providerInstance.complete(preparedMessages, {
        systemPrompt,
        model: effectiveModel,
        maxTokens: simpleChat ? SIMPLE_CHAT_MAX_TOKENS : 2048,
        timeoutMs: effectiveTimeoutMs,
        signal: options.signal
      });

      if (!response || typeof response.text !== 'string' || response.text.trim().length === 0) {
        throw new Error(
          `Provider "${this.activeProvider}" returned an empty response for model "${this.activeModel}". Please try another model or switch providers.`
        );
      }

      // 8. Record Success & mark provider connected
      if (this.usageTracker) {
        await this.usageTracker.recordSuccess(
          this.activeProvider,
          this.activeModel,
          response.usage,
          { tokensSaved }
        );
      }
      if (this.providerManager) {
        this.providerManager.setConnectionState(this.activeProvider, 'connected');
      }

      // 9. Add Assistant Message
      const assistantMsg = this.messageManager.addMessage({
        role: 'assistant',
        content: response.text,
        provider: this.activeProvider,
        model: this.activeModel,
        usage: response.usage
      });

      // 10. Persist to Chat History
      if (this.historyManager) {
        await this.historyManager.saveCurrentSession(
          this.messageManager.getMessages(),
          this.activeProvider,
          this.activeModel
        );
        if (typeof this.historyManager.flush === 'function') await this.historyManager.flush();
      }

      return {
        userMessage: userMsg,
        assistantMessage: assistantMsg
      };
    } catch (err) {
      if (options.signal && options.signal.aborted) {
        const cancelled = new Error('Request was cancelled.');
        cancelled.code = 'CANCELLED';
        throw cancelled;
      }
      // 10. Record Failure & Classify
      let classification = { category: 'UNKNOWN', retryAfterSeconds: 0 };
      if (this.usageTracker) {
        classification = await this.usageTracker.recordFailure(
          this.activeProvider,
          this.activeModel,
          err
        );
      }
      if (this.providerManager) {
        this.providerManager.setConnectionState(this.activeProvider, 'error');
      }

      let fallback = null;
      let failoverError = null;
      const failoverExcluded = new Set([`${this.activeProvider}:${effectiveModel}`, effectiveModel]);
      const excludeProviderOnFailure = [
        'INVALID_API_KEY',
        'PERMISSION_DENIED',
        'RATE_LIMIT',
        'QUOTA_EXHAUSTED',
        'TIMEOUT',
        'NETWORK_ERROR',
        'SERVER_ERROR',
        'PROVIDER_UNAVAILABLE'
      ].includes(classification.category);
      try {
        fallback = await this._sendWithFailover(preparedMessages, {
          initialProvider: this.activeProvider,
          initialModel: effectiveModel,
          systemPrompt,
          tokensSaved,
          maxAttempts: simpleChat ? 2 : 4,
          timeoutMs: effectiveTimeoutMs,
          totalTimeoutMs: simpleChat ? effectiveTimeoutMs * 2 + 1000 : 35000,
          excludedModels: Array.from(failoverExcluded),
          excludedProviders: excludeProviderOnFailure ? [this.activeProvider] : [],
          onAttempt: options.onAttempt,
          onFailover: options.onFailover,
          signal: options.signal
        });
      } catch (fallbackErr) {
        failoverError = fallbackErr;
      }
      if (fallback) {
        const assistantMsg = this.messageManager.addMessage({
          role: 'assistant',
          content: fallback.response.text,
          provider: fallback.providerId,
          model: fallback.model,
          usage: fallback.response.usage
        });
        if (this.historyManager) {
          await this.historyManager.saveCurrentSession(
            this.messageManager.getMessages(),
            fallback.providerId,
            fallback.model
          );
        }
        return { userMessage: userMsg, assistantMessage: assistantMsg };
      }

      let friendlyError = err.message;
      if (classification.category === 'INVALID_API_KEY') {
        friendlyError = `Invalid API key for ${meta.name}. Please check or re-enter your API key in Provider Management.`;
      } else if (classification.category === 'RATE_LIMIT') {
        friendlyError = `Rate limit reached for ${meta.name}. Provider will cool down for ${classification.retryAfterSeconds || 60} seconds.`;
      } else if (classification.category === 'QUOTA_EXHAUSTED') {
        friendlyError = `Account quota exhausted for ${meta.name}. Please check your plan or billing on the provider's portal.`;
      }
      if (err.message && /empty|malformed|invalid response|stream interrupted/i.test(err.message)) {
        friendlyError = err.message;
      } else if (failoverError && Array.isArray(failoverError.failures) && failoverError.failures.length > 1) {
        const reasons = failoverError.failures
          .map(item => `${item.providerName || item.providerId}:${item.model} (${item.category})`)
          .join('; ');
        friendlyError = `All eligible AI providers failed. ${reasons}`;
      }

      const errorMsg = this.messageManager.addMessage({
        role: 'assistant',
        content: `⚠️ Error: ${friendlyError}`,
        provider: this.activeProvider,
        model: this.activeModel,
        error: true
      });

      const wrappedError = new Error(friendlyError);
      wrappedError.classification = classification;
      wrappedError.errorMessageObject = errorMsg;
      if (failoverError) {
        wrappedError.allProvidersFailed = true;
        wrappedError.failoverAttempts = failoverError.failoverAttempts || failoverError.failures || [];
      }
      throw wrappedError;
    }
  }

  async sendMessageStream(userText, onChunk, options = {}) {
    const trimmed = (userText || '').trim();
    if (!trimmed) throw new Error('Message cannot be empty.');
    if (!this.activeProvider) throw new Error('No AI provider configured.');
    const simpleChat = isSimpleChatMessage(trimmed);

    const meta = PROVIDER_METADATA[this.activeProvider] || {};
    let apiKey = null;
    if (meta.requiresApiKey) {
      if (!this.secretManager) throw new Error('SecretManager is not available.');
      apiKey = await this.secretManager.getApiKey(this.activeProvider);
      if (!apiKey) throw new Error(`API key for ${meta.name || this.activeProvider} is not configured.`);
    }

    let endpoint = this.ollamaEndpoint;
    let effectiveModel = await this._resolveChatModel(trimmed);
    if (this.providerManager) {
      const cfg = await this.providerManager.getProviderConfiguration(this.activeProvider);
      if (cfg && cfg.endpoint) endpoint = cfg.endpoint;
    }
    const providerInstance = ProviderFactory.create(this.activeProvider, {
      apiKey,
      model: effectiveModel,
      endpoint
    });
    if (typeof providerInstance.completeStream !== 'function') {
      return await this.sendMessage(trimmed, options);
    }

    const userMsg = this.messageManager.addMessage({
      role: 'user',
      content: trimmed,
      provider: this.activeProvider,
      model: this.activeModel
    });
    const rawHistory = this.messageManager.getMessages();
    const preparedMessages = simpleChat
      ? [{ role: 'user', content: trimmed }]
      : PromptBuilder.prepareMessages(rawHistory);
    if (options.mentionedFilesContext && !simpleChat && preparedMessages.length > 0) {
      const lastIdx = preparedMessages.length - 1;
      preparedMessages[lastIdx] = {
        ...preparedMessages[lastIdx],
        content: `${preparedMessages[lastIdx].content}\n\n${options.mentionedFilesContext}`
      };
    }
    const systemPrompt = simpleChat ? SIMPLE_CHAT_SYSTEM_PROMPT : PromptBuilder.getSystemPrompt();

    if (this.usageTracker) {
      await this.usageTracker.recordRequestStart(this.activeProvider, this.activeModel, {
        estimatedTokens: PromptBuilder.estimateTokenCount(trimmed)
      });
    }

    let streamedTextDelivered = false;
    const guardedChunkHandler = (chunk, fullText) => {
      if (chunk && String(chunk).trim()) streamedTextDelivered = true;
      if (typeof onChunk === 'function') onChunk(chunk, fullText);
    };

    const requestedStreamTimeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 15000;
    const streamTimeoutMs = simpleChat
      ? Math.min(requestedStreamTimeoutMs, SIMPLE_CHAT_TIMEOUT_MS)
      : requestedStreamTimeoutMs;
    try {
      if (typeof options.onAttempt === 'function') {
        options.onAttempt({
          candidate: {
            providerId: this.activeProvider,
            providerName: meta.name || this.activeProvider,
            model: effectiveModel
          }
        });
      }
      const response = await providerInstance.completeStream(preparedMessages, {
        systemPrompt,
        model: effectiveModel,
        maxTokens: simpleChat ? SIMPLE_CHAT_MAX_TOKENS : 2048,
        timeoutMs: streamTimeoutMs,
        signal: options.signal
      }, guardedChunkHandler);
      if (!response || typeof response.text !== 'string') {
        throw new Error(`Provider "${this.activeProvider}" returned an empty streaming response.`);
      }
      if (this.usageTracker) {
        await this.usageTracker.recordSuccess(this.activeProvider, this.activeModel, response.usage);
      }
      if (this.providerManager) this.providerManager.setConnectionState(this.activeProvider, 'connected');
      const assistantMsg = this.messageManager.addMessage({
        role: 'assistant',
        content: response.text,
        provider: this.activeProvider,
        model: this.activeModel,
        usage: response.usage
      });
      if (this.historyManager) {
        await this.historyManager.saveCurrentSession(
          this.messageManager.getMessages(),
          this.activeProvider,
          this.activeModel
        );
        if (typeof this.historyManager.flush === 'function') await this.historyManager.flush();
      }
      return { userMessage: userMsg, assistantMessage: assistantMsg };
    } catch (err) {
      if (options.signal && options.signal.aborted) {
        const cancelled = new Error('Request was cancelled.');
        cancelled.code = 'CANCELLED';
        throw cancelled;
      }
      let classification = { category: 'UNKNOWN', retryAfterSeconds: 0 };
      if (this.usageTracker) {
        classification = await this.usageTracker.recordFailure(this.activeProvider, this.activeModel, err);
      }
      if (this.providerManager) {
        this.providerManager.setConnectionState(this.activeProvider, 'error');
      }
      let failoverError = null;
      if (!streamedTextDelivered) {
        let fallback = null;
        const excludeProviderOnFailure = [
          'INVALID_API_KEY',
          'PERMISSION_DENIED',
          'RATE_LIMIT',
          'QUOTA_EXHAUSTED',
          'TIMEOUT',
          'NETWORK_ERROR',
          'SERVER_ERROR',
          'PROVIDER_UNAVAILABLE'
        ].includes(classification.category);
        try {
          fallback = await this._sendWithFailover(preparedMessages, {
            initialProvider: this.activeProvider,
            initialModel: effectiveModel,
            systemPrompt,
            maxAttempts: simpleChat ? 2 : 4,
            timeoutMs: streamTimeoutMs,
            totalTimeoutMs: simpleChat ? streamTimeoutMs * 2 + 1000 : 35000,
            excludedModels: [`${this.activeProvider}:${effectiveModel}`, effectiveModel],
            excludedProviders: excludeProviderOnFailure ? [this.activeProvider] : [],
            onAttempt: options.onAttempt,
            onFailover: options.onFailover,
            signal: options.signal
          });
        } catch (fErr) {
          failoverError = fErr;
        }
        if (fallback) {
          const assistantMsg = this.messageManager.addMessage({
            role: 'assistant',
            content: fallback.response.text,
            provider: fallback.providerId,
            model: fallback.model,
            usage: fallback.response.usage
          });
          if (typeof onChunk === 'function') onChunk(fallback.response.text, fallback.response.text);
          if (this.historyManager) {
            await this.historyManager.saveCurrentSession(
              this.messageManager.getMessages(),
              fallback.providerId,
              fallback.model
            );
            if (typeof this.historyManager.flush === 'function') await this.historyManager.flush();
          }
          return { userMessage: userMsg, assistantMessage: assistantMsg };
        }
      }
      const failures = failoverError && (failoverError.failures || failoverError.failoverAttempts);
      let friendlyError = err.message;
      if (Array.isArray(failures) && failures.length > 0) {
        const reasons = failures
          .map(item => `${item.providerName || item.providerId}:${item.model} (${item.category})`)
          .join('; ');
        friendlyError = `All eligible AI providers failed. ${reasons}`;
      }
      const wrappedError = new Error(friendlyError);
      wrappedError.classification = classification;
      if (failoverError) {
        wrappedError.allProvidersFailed = true;
        wrappedError.failoverAttempts = failoverError.failoverAttempts || failoverError.failures || [];
      }
      throw wrappedError;
    }
  }

  /**
   * Persist an arbitrary message into active conversation history (e.g., Agent final answer or clarification).
   * @param {object} messageData
   */
  async recordConversationMessage(messageData) {
    const msg = this.messageManager.addMessage(messageData);
    if (this.historyManager) {
      await this.historyManager.saveCurrentSession(
        this.messageManager.getMessages(),
        messageData.provider || this.activeProvider,
        messageData.model || this.activeModel
      );
      if (typeof this.historyManager.flush === 'function') {
        await this.historyManager.flush();
      }
    }
    return msg;
  }

  /**
   * Reset the current conversation and create a new session,
   * automatically preserving the previous session in local history.
   */
  newChat() {
    const currentMsgs = this.messageManager.getMessages();
    if (this.historyManager) {
      if (currentMsgs.length > 0) {
        this.historyManager.saveCurrentSession(currentMsgs, this.activeProvider, this.activeModel);
      }
      this.historyManager.createSession({
        provider: this.activeProvider,
        model: this.activeModel
      });
    }
    this.messageManager.clear();
  }

  /**
   * Get all messages.
   */
  getMessages() {
    return this.messageManager.getMessages();
  }

  /**
   * Get summaries of all saved sessions.
   * @returns {Array<object>}
   */
  getHistorySummary() {
    return this.historyManager ? this.historyManager.getSessionsSummary() : [];
  }

  /**
   * Load and activate a past chat session by ID.
   * @param {string} sessionId
   * @returns {Promise<object|null>}
   */
  async loadSession(sessionId) {
    if (!this.historyManager) return null;
    const currentMsgs = this.messageManager.getMessages();
    if (currentMsgs.length > 0) {
      await this.historyManager.saveCurrentSession(currentMsgs, this.activeProvider, this.activeModel);
    }
    const session = await this.historyManager.loadSession(sessionId);
    if (session && Array.isArray(session.messages)) {
      this.messageManager.deserialize(session.messages);
      if (session.provider) {
        const canRestore = this.providerManager
          ? await this.providerManager.isProviderConfigured(session.provider)
          : true;
        if (canRestore) {
          this.activeProvider = session.provider;
          if (session.model) this.activeModel = session.model;
          if (this.providerManager && typeof this.providerManager.setActiveProvider === 'function') {
            await this.providerManager.setActiveProvider(session.provider);
          }
        }
      }
    }
    return session;
  }

  /**
   * Delete a past chat session by ID.
   * @param {string} sessionId
   * @returns {Promise<{ deleted: boolean, wasActive: boolean, nextActiveId: string|null }>}
   */
  async deleteSession(sessionId) {
    if (!this.historyManager) return { deleted: false, wasActive: false, nextActiveId: null };
    const res = await this.historyManager.deleteSession(sessionId);
    if (res.wasActive) {
      this.messageManager.clear();
      if (res.nextActiveId) {
        const nextSession = this.historyManager.getSession(res.nextActiveId);
        if (nextSession && Array.isArray(nextSession.messages)) {
          this.messageManager.deserialize(nextSession.messages);
        }
      }
    }
    return res;
  }

  /**
   * Clear all saved chat history.
   * @returns {Promise<void>}
   */
  async clearAllHistory() {
    if (this.historyManager) {
      await this.historyManager.clearAllSessions();
      if (typeof this.historyManager.flush === 'function') {
        await this.historyManager.flush();
      }
    }
    this.messageManager.clear();
  }
}

module.exports = { ChatController };
