/**
 * Chat Webview Provider & Message Bridge.
 * Connects the Webview UI to ChatController, ProviderManager, SecretManager,
 * ModelDiscovery, and UsageTracker.
 */

const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const { PROVIDERS, PROVIDER_METADATA } = require('../config/providers');
const { ModelDiscovery } = require('../providers/modelDiscovery');
const { FallbackManager } = require('../router/fallbackManager');
const { classifyIntent, IntentRoute } = require('../agent/intentRouter');
const { AGENT_STATES } = require('../agent/agentStates');
const { ReportGenerator } = require('../agent/reportGenerator');

class ChatProvider {
  /**
   * @param {object} options
   * @param {vscode.Uri} options.extensionUri
   * @param {import('../chat/chatController').ChatController} options.chatController
   * @param {import('../security/secretManager').SecretManager} options.secretManager
   * @param {import('../usage/usageTracker').UsageTracker} options.usageTracker
   * @param {import('../providers/providerManager').ProviderManager} [options.providerManager]
   */
  constructor({ extensionUri, chatController, agentController = null, secretManager, usageTracker, providerManager = null, quotaManager = null }) {
    this.extensionUri = extensionUri;
    this.chatController = chatController;
    this.agentController = agentController;
    this.secretManager = secretManager;
    this.usageTracker = usageTracker;
    this.providerManager = providerManager;
    this.quotaManager = quotaManager;
    this.fallbackManager = new FallbackManager(providerManager, usageTracker);
    this._view = null;
    this._agentSub = null;
    this._pendingClarificationGoal = null;
  }

  /**
   * Bind a WebviewView instance and setup message listeners.
   * @param {vscode.WebviewView} webviewView
   */
  attachWebview(webviewView) {
    this._view = webviewView;

    if (this._agentSub && typeof this._agentSub.dispose === 'function') {
      this._agentSub.dispose();
      this._agentSub = null;
    }
    if (this.agentController && typeof this.agentController.onDidChange === 'function') {
      this._agentSub = this.agentController.onDidChange((payload) => {
        if (!payload) return;
        if (payload.type === 'approvalRequired' && payload.approval) {
          this.postMessage({
            type: 'agentApprovalRequired',
            approval: payload.approval
          });
          this.postMessage({
            type: 'status',
            status: 'thinking',
            isAgent: true,
            message: payload.approval.title || 'Waiting for your approval...'
          });
        } else if (payload.type === 'approvalCleared') {
          this.postMessage({
            type: 'agentApprovalCleared',
            approvalId: payload.approvalId
          });
          this.postMessage({
            type: 'status',
            status: 'thinking',
            isAgent: true,
            message: 'Laven is working...'
          });
        } else if (payload.type === 'terminalRunning' && payload.command) {
          this.postMessage({
            type: 'status',
            status: 'thinking',
            isAgent: true,
            message: `Running: ${payload.command}`
          });
        }
      });
    }

    const webviewPath = path.join(this.extensionUri.fsPath, 'src', 'ui', 'webview');
    const mediaPath = path.join(this.extensionUri.fsPath, 'media');

    const resourceRoots = [
      vscode.Uri.file(webviewPath),
      vscode.Uri.file(mediaPath)
    ];

    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: resourceRoots
    };

    webviewView.webview.html = this.getHtml(webviewView.webview);

    webviewView.webview.onDidReceiveMessage(async (message) => {
      try {
        await this.handleMessage(message);
      } catch (err) {
        console.error('FreeCode AI: Unhandled webview message error:', err);
        this.postMessage({
          type: 'status',
          status: 'error',
          message: err.message
        });
      }
    });
  }

  /**
   * Post message to webview safely.
   */
  postMessage(message) {
    if (this._view && this._view.webview && typeof this._view.webview.postMessage === 'function') {
      this._view.webview.postMessage(message);
    }
  }

  /**
   * Handle incoming messages from the Webview.
   */
  async handleMessage(message) {
    if (!message || !message.command) return;

    switch (message.command) {
      case 'webviewReady':
        await this.sendInitialState();
        await this.sendProvidersList();
        await this.sendChatHistory();
        if (this.agentController) {
          const activeTask = this.agentController.getActiveTask();
          if (activeTask && activeTask.pendingApproval) {
            this.postMessage({
              type: 'agentApprovalRequired',
              approval: activeTask.pendingApproval
            });
          }
        }
        break;

      case 'agentDecision':
        if (this.agentController) {
          try {
            await this.agentController.submitApprovalDecision(
              message.approvalId,
              message.decision,
              message.taskId || null
            );
          } catch (err) {
            this.postMessage({ type: 'agentApprovalCleared' });
            this.postMessage({ type: 'status', status: 'error', message: err.message });
          }
        }
        break;

      case 'setTerminalPermissionMode':
        if (this.agentController && typeof this.agentController.setTerminalPermissionMode === 'function') {
          const mode = await this.agentController.setTerminalPermissionMode(message.mode);
          this.postMessage({ type: 'terminalPermissionModeUpdated', mode });
        }
        break;

      case 'attachActiveFile': {
        const wsRoot = this._getWorkspaceRoot();
        const activeDoc = vscode && vscode.window && vscode.window.activeTextEditor
          ? vscode.window.activeTextEditor.document
          : null;
        if (activeDoc && activeDoc.uri && activeDoc.uri.fsPath) {
          const rel = wsRoot ? path.relative(wsRoot, activeDoc.uri.fsPath).replace(/\\/g, '/') : path.basename(activeDoc.uri.fsPath);
          this.postMessage({ type: 'attachFileReference', filePath: rel });
        }
        break;
      }

      case 'stopAgentTask':
      case 'cancelAgentTask':
        if (this.agentController) {
          try {
            await this.agentController.cancelTask(message.taskId || null);
          } catch (_) {}
        }
        this.postMessage({ type: 'agentApprovalCleared' });
        this.postMessage({ type: 'status', status: 'ready' });
        break;

      case 'saveAgentReport':
        if (this.agentController) {
          try {
            const saved = await this.agentController.saveTaskReports(message.taskId || null, this._getWorkspaceRoot());
            this.postMessage({
              type: 'reportSaved',
              taskId: message.taskId || null,
              files: saved.files,
              reportPath: path.join(saved.directory, 'report.md')
            });
            vscode.window.showInformationMessage(`Laven: Saved report to .laven/agent-reports/report.md`);
          } catch (err) {
            vscode.window.showWarningMessage(`Laven: ${err.message}`);
          }
        }
        break;

      case 'openReportFile': {
        const wsRoot = this._getWorkspaceRoot();
        if (wsRoot && message.relativePath && vscode.workspace && vscode.window && vscode.window.showTextDocument) {
          try {
            const target = path.resolve(wsRoot, String(message.relativePath));
            if (target.startsWith(path.resolve(wsRoot))) {
              const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(target));
              await vscode.window.showTextDocument(doc);
            }
          } catch (_) {}
        }
        break;
      }

      case 'sendMessage':
        await this.handleUserMessage(message.text, {
          forceRoute: message.forceRoute,
          planOnly: message.planOnly,
          saveReport: message.saveReport,
          terminalPermissionMode: message.terminalPermissionMode
        });
        break;

      case 'newChat':
      case 'clearChat':
        this._pendingClarificationGoal = null;
        if (this.agentController && this.agentController.hasBlockingActiveTask()) {
          try { await this.agentController.cancelTask(); } catch (_) {}
        }
        if (this.chatController) this.chatController.newChat();
        this.postMessage({ type: 'agentApprovalCleared' });
        this.postMessage({ type: 'chatCleared' });
        await this.sendChatHistory();
        break;

      case 'getChatHistory':
        await this.sendChatHistory();
        break;

      case 'loadSession': {
        this._pendingClarificationGoal = null;
        if (this.chatController && message.sessionId) {
          const session = await this.chatController.loadSession(message.sessionId);
          if (session) {
            this.postMessage({
              type: 'sessionLoaded',
              session,
              messages: this.chatController.getMessages()
            });
            await this.sendStateUpdate();
            await this.sendChatHistory();
          }
        }
        break;
      }

      case 'deleteSession': {
        if (this.chatController && message.sessionId) {
          const res = await this.chatController.deleteSession(message.sessionId);
          await this.sendChatHistory();
          if (res.wasActive) {
            if (res.nextActiveId) {
              this.postMessage({
                type: 'sessionLoaded',
                messages: this.chatController.getMessages()
              });
            } else {
              this.postMessage({ type: 'chatCleared' });
            }
          }
        }
        break;
      }

      case 'clearAllHistory': {
        this._pendingClarificationGoal = null;
        if (this.chatController) {
          await this.chatController.clearAllHistory();
          this.postMessage({ type: 'chatCleared' });
          await this.sendChatHistory();
        }
        break;
      }

      case 'getProvidersList':
        await this.sendProvidersList();
        break;

      case 'switchProvider':
        await this.handleSwitchProvider(message.provider);
        break;

      // Legacy trigger
      case 'providerSelected':
        await this.handleSwitchProvider(message.provider);
        break;

      case 'saveApiKey':
        await this.handleSaveApiKey(message.provider, message.apiKey, {
          activate: message.activate,
          model: message.model,
          priority: message.priority,
          endpoint: message.endpoint,
          selectionMode: message.selectionMode
        });
        break;

      case 'saveEndpoint':
        await this.handleSaveEndpoint(message.endpoint, {
          activate: message.activate,
          model: message.model,
          priority: message.priority
        });
        break;

      case 'testConnection': {
        let key = message.apiKey;
        if (!key && this.secretManager) {
          key = await this.secretManager.getApiKey(message.provider);
        }
        await this.handleTestConnection(message.provider, message.endpoint, key);
        await this.handleFetchModels(message.provider, key, message.endpoint);
        break;
      }

      case 'saveAndTestConnection': {
        const prov = message.provider;
        const key = message.apiKey;
        const endpoint = message.endpoint;
        const priority = message.priority;
        const selectionMode = message.selectionMode;

        if (prov === PROVIDERS.OLLAMA) {
          if (endpoint) {
            await this.handleSaveEndpoint(endpoint, {
              activate: false,
              priority
            });
          }
        } else if (key) {
          await this.handleSaveApiKey(prov, key, {
            activate: false,
            priority,
            endpoint,
            selectionMode
          });
        } else if (endpoint && (prov === PROVIDERS.CLOUDFLARE || prov === PROVIDERS.NVIDIA || prov === PROVIDERS.FREELLMAPI)) {
          if (this.providerManager) {
            await this.providerManager.setProviderConfiguration(prov, {
              endpoint,
              priority: priority !== undefined ? Number(priority) : undefined,
              selectionMode
            });
          }
        }

        let effectiveKey = key;
        if (!effectiveKey && this.secretManager) {
          effectiveKey = await this.secretManager.getApiKey(prov);
        }

        await this.handleTestConnection(prov, endpoint, effectiveKey);
        await this.handleFetchModels(prov, effectiveKey, endpoint);
        break;
      }

      case 'removeProvider':
        await this.handleRemoveProvider(message.provider);
        break;

      case 'fetchModels': {
        let key = message.apiKey;
        if (!key && this.secretManager) {
          key = await this.secretManager.getApiKey(message.provider);
        }
        await this.handleFetchModels(message.provider, key, message.endpoint);
        break;
      }

      case 'selectModel':
        await this.handleSelectModel(message.provider, message.model, {
          activate: message.activate,
          priority: message.priority,
          endpoint: message.endpoint,
          selectionMode: message.selectionMode
        });
        break;

      case 'acceptFallback':
        await this.executeFailoverSwitch(message.provider, message.retryText);
        break;

      case 'simulateFailover':
        await this.handleSimulateFailover(message.reason, message.retryText);
        break;

      case 'setProviderPriority':
        if (this.providerManager) {
          await this.providerManager.setProviderPriority(message.provider, message.priority);
          await this.sendProvidersList();
        }
        break;

      case 'getDashboardData':
        this.sendDashboardData(message.provider);
        break;

      case 'resetUsage':
        if (this.usageTracker) {
          await this.usageTracker.reset(message.provider === 'current' ? null : message.provider);
        }
        this.sendDashboardData(message.provider);
        vscode.window.showInformationMessage('Laven: Usage metrics have been reset.');
        break;

      case 'resetRateLimits':
        if (this.usageTracker) {
          await this.usageTracker.clearCooldown(message.provider === 'all' ? null : (message.provider || null));
        }
        await this.sendProvidersList();
        await this.sendStateUpdate();
        this.sendDashboardData(message.provider || 'current');
        this.postMessage({
          type: 'connectionResult',
          success: true,
          message: 'Rate limit cooldowns have been reset successfully.'
        });
        vscode.window.showInformationMessage('Laven: Rate limit cooldowns have been reset.');
        break;

      // Code Insertion and Clipboard Support
      case 'insertCode': {
        const editor = vscode.window.activeTextEditor;
        if (editor && message.text) {
          await editor.edit(editBuilder => {
            editBuilder.insert(editor.selection.active, message.text);
          });
          vscode.window.showInformationMessage('Laven: Code inserted at cursor.');
        } else {
          vscode.window.showWarningMessage('Laven: Open an active editor tab to insert code.');
        }
        break;
      }

      case 'copyCode': {
        if (message.text && vscode.env && vscode.env.clipboard) {
          await vscode.env.clipboard.writeText(message.text);
        }
        break;
      }

      // Compatibility with Day 1 legacy triggers
      case 'selectProvider':
        await vscode.commands.executeCommand('freecodeAI.selectProvider');
        break;

      case 'showStatus':
        await vscode.commands.executeCommand('freecodeAI.showStatus');
        break;

      default:
        console.warn(`Laven: Unknown webview command: ${message.command}`);
    }
  }

  async sendInitialState() {
    if (this.providerManager) {
      const validActive = await this.providerManager.getValidatedActiveProvider();
      if (this.chatController) {
        await this.chatController.setProvider(validActive);
      }
    }

    const state = this.chatController
      ? await this.chatController.getState()
      : { provider: null, providerName: 'No Provider Configured', model: null };
    const models = state.provider ? await this.getModelsForProvider(state.provider) : [];

    this.postMessage({
      type: 'init',
      state: {
        ...state,
        terminalPermissionMode: this.agentController && typeof this.agentController.getTerminalPermissionMode === 'function'
          ? this.agentController.getTerminalPermissionMode()
          : 'manual',
        messages: this.chatController ? this.chatController.getMessages() : [],
        models,
        chatHistory: (this.chatController && typeof this.chatController.getHistorySummary === 'function')
          ? this.chatController.getHistorySummary()
          : []
      }
    });
  }

  async sendChatHistory() {
    if (!this.chatController || typeof this.chatController.getHistorySummary !== 'function') return;
    this.postMessage({
      type: 'chatHistoryUpdated',
      history: this.chatController.getHistorySummary()
    });
  }

  async sendProvidersList() {
    if (!this.providerManager) return;
    const validActive = await this.providerManager.getValidatedActiveProvider();
    if (this.chatController && this.chatController.activeProvider !== validActive) {
      await this.chatController.setProvider(validActive);
    }
    const providerStatuses = await this.providerManager.getAllProviderStatuses();
    this.postMessage({
      type: 'providersListUpdated',
      providers: providerStatuses,
      activeProvider: this.chatController ? this.chatController.activeProvider : null
    });
  }

  async sendStateUpdate() {
    if (!this.chatController) return;
    const state = await this.chatController.getState();
    this.postMessage({
      type: 'stateUpdated',
      state: {
        ...state,
        terminalPermissionMode: this.agentController && typeof this.agentController.getTerminalPermissionMode === 'function'
          ? this.agentController.getTerminalPermissionMode()
          : 'manual'
      }
    });
  }

  _getWorkspaceRoot() {
    if (this.agentController && this.agentController.workspaceRoot) {
      return this.agentController.workspaceRoot;
    }
    try {
      if (vscode && vscode.workspace && Array.isArray(vscode.workspace.workspaceFolders) && vscode.workspace.workspaceFolders[0]) {
        return vscode.workspace.workspaceFolders[0].uri.fsPath;
      }
    } catch (_) {}
    return null;
  }

  async getModelsForProvider(providerId, customApiKey = null, customEndpoint = null) {
    const apiKey = customApiKey || (this.secretManager ? await this.secretManager.getApiKey(providerId) : null);
    let endpoint = customEndpoint;
    if (!endpoint && this.providerManager) {
      const cfg = await this.providerManager.getProviderConfiguration(providerId);
      if (cfg && cfg.endpoint) endpoint = cfg.endpoint;
    }
    if (!endpoint && providerId === PROVIDERS.OLLAMA) {
      endpoint = this.chatController ? this.chatController.ollamaEndpoint : 'http://127.0.0.1:11434';
    }
    return await ModelDiscovery.fetchModels(providerId, {
      apiKey,
      endpoint
    });
  }

  async handleUserMessage(text, options = {}) {
    const trimmed = (text || '').trim();
    const retryDepth = options.retryDepth || 0;

    // 1. Immediately echo user message to UI
    this.postMessage({
      type: 'messageAdded',
      message: {
        role: 'user',
        content: text
      }
    });

    // Handle special simulated failover test commands
    if (trimmed === '/test-ratelimit' || trimmed === '/simulate-failover') {
      await this.handleSimulateFailover('Simulated HTTP 429: Too Many Requests (Rate limit reached)', 'Hello from failover test!');
      return;
    }

    if (options.terminalPermissionMode && this.agentController && typeof this.agentController.setTerminalPermissionMode === 'function') {
      try {
        await this.agentController.setTerminalPermissionMode(options.terminalPermissionMode);
      } catch (_) {}
    }

    // 2. Local zero-LLM intent routing between Chat, Coding Agent, and Clarification
    if (this.agentController && retryDepth === 0 && trimmed.length > 0) {
      const wsRoot = this._getWorkspaceRoot();
      const recentChatInfo = this._getRecentChatContext();
      const decision = options.forceRoute
        ? { route: options.forceRoute, effectiveGoal: trimmed }
        : classifyIntent(trimmed, {
          pendingClarificationGoal: this._pendingClarificationGoal,
          hasWorkspace: Boolean(wsRoot),
          previousTask: this.agentController ? this.agentController.getActiveTask() : null,
          hasRecentChatCode: recentChatInfo.hasRecentChatCode
        });

      if (decision.route === IntentRoute.CLARIFY) {
        this._pendingClarificationGoal = trimmed;
        if (this.chatController && typeof this.chatController.recordConversationMessage === 'function') {
          await this.chatController.recordConversationMessage({
            role: 'user',
            content: trimmed
          });
          const clarifyMsg = await this.chatController.recordConversationMessage({
            role: 'assistant',
            content: decision.clarificationQuestion
          });
          this.postMessage({ type: 'messageAdded', message: clarifyMsg });
          await this.sendChatHistory();
        } else {
          this.postMessage({
            type: 'messageAdded',
            message: { role: 'assistant', content: decision.clarificationQuestion }
          });
        }
        this.postMessage({ type: 'status', status: 'ready' });
        return;
      }

      this._pendingClarificationGoal = null;

      if (decision.approvalDecision && this.agentController) {
        const pending = this.agentController.getActiveTask()?.pendingApproval;
        if (pending) {
          try {
            await this.agentController.submitApprovalDecision(pending.approvalId, decision.approvalDecision, pending.taskId);
          } catch (err) {
            this.postMessage({ type: 'agentApprovalCleared' });
            this.postMessage({ type: 'status', status: 'error', message: err.message });
          }
          this.postMessage({ type: 'status', status: 'ready' });
          return;
        }
      }

      if (decision.route === IntentRoute.AGENT) {
        const readOnlyAgentRequest = /\b(?:find\s+and\s+fix|find\s+(?:the\s+)?bug|investigate|review\s+my\s+code|diagnose)\b/i.test(trimmed) &&
          !/\b(?:install|build|startup\s+errors?|dev\s+server|test\.py|hf_test\.py|propose\s+(?:a\s+)?fix)\b/i.test(trimmed);
        await this._handleAgentTaskInChat(trimmed, decision.effectiveGoal, {
          workspaceRoot: wsRoot,
          investigationOnly: readOnlyAgentRequest,
          planOnly: options.planOnly,
          saveReport: options.saveReport,
          terminalPermissionMode: options.terminalPermissionMode
        });
        return;
      }
      if (decision.route === IntentRoute.INVESTIGATE) {
        await this._handleAgentTaskInChat(trimmed, decision.effectiveGoal, {
          workspaceRoot: wsRoot,
          investigationOnly: true,
          planOnly: options.planOnly,
          saveReport: options.saveReport,
          terminalPermissionMode: options.terminalPermissionMode
        });
        return;
      }
      if (decision.route === IntentRoute.IMPLEMENT) {
        await this._handleAgentTaskInChat(trimmed, decision.effectiveGoal, {
          workspaceRoot: wsRoot,
          investigationOnly: false,
          previousTask: this.agentController ? this.agentController.getActiveTask() : null,
          planOnly: options.planOnly,
          saveReport: options.saveReport,
          terminalPermissionMode: options.terminalPermissionMode
        });
        return;
      }
    }

    // 3. Set thinking status for normal Chat
    this.postMessage({
      type: 'status',
      status: 'thinking',
      isAgent: false,
      message: 'Laven is analyzing & generating...'
    });

    try {
      if (!this.chatController) {
        throw new Error('ChatController is not initialized.');
      }

      // 4. Delegate to ChatController
      const streamingProvider = this.chatController.activeProvider === PROVIDERS.FREELLMAPI;
      const result = streamingProvider
        ? await this.chatController.sendMessageStream(text, (chunk, fullText) => {
          this.postMessage({
            type: 'messageDelta',
            message: { role: 'assistant', content: fullText }
          });
        })
        : await this.chatController.sendMessage(text);

      // 5. Return assistant response
      this.postMessage({
        type: 'messageAdded',
        message: result.assistantMessage
      });

      await this.sendChatHistory();
      this.postMessage({ type: 'status', status: 'ready' });
    } catch (err) {
      const activeProv = this.chatController ? this.chatController.activeProvider : null;
      const failedMeta = PROVIDER_METADATA[activeProv] || { name: activeProv || 'AI Provider' };

      this.postMessage({
        type: 'messageAdded',
        message: {
          role: 'assistant',
          content: `⚠️ ${err.message}`,
          error: true
        }
      });
      this.postMessage({ type: 'status', status: 'ready' });

      // Determine next fallback provider according to user priority (prevent infinite loop)
      const noFallbackCategory = err?.classification?.category === 'INVALID_API_KEY' ||
        err?.classification?.category === 'PERMISSION_DENIED' ||
        err?.classification?.category === 'MODEL_NOT_FOUND';
      if (this.providerManager && activeProv && retryDepth < 1 && !noFallbackCategory) {
        const fallback = await this.providerManager.getNextFallbackProvider(activeProv, this.usageTracker);
        if (fallback) {
          const isRateLimit = (err?.category === 'RATE_LIMIT') || (err?.message && err.message.toLowerCase().includes('rate limit'));
          const category = err?.classification?.category || err?.category;
          const recoverable = ['RATE_LIMIT', 'QUOTA_EXHAUSTED', 'SERVER_ERROR', 'NETWORK_ERROR', 'TIMEOUT'].includes(category);
          if (recoverable) {
            this.postMessage({
              type: 'status',
              status: 'thinking',
              message: `Falling back from ${failedMeta.name} to ${fallback.name}...`
            });
            await this.executeFailoverSwitch(fallback.id, text, { retryDepth: retryDepth + 1 });
            return;
          }
          // 1. Post interactive fallback suggestion to Webview
          this.postMessage({
            type: 'fallbackSuggestion',
            failedProvider: {
              id: activeProv,
              name: failedMeta.name
            },
            reason: err.message,
            fallbackProvider: fallback,
            pendingPrompt: text,
            isRateLimit
          });

          // 2. Ask user via VS Code notification before switching
          const switchButton = `Switch to ${fallback.name}`;
          vscode.window.showWarningMessage(
            `Laven: ${failedMeta.name} failed (${err.message.slice(0, 90)}...). Would you like to switch to priority ${fallback.priority} provider ${fallback.name}?`,
            switchButton,
            'Keep Current'
          ).then(async (selection) => {
            if (selection === switchButton) {
              await this.executeFailoverSwitch(fallback.id, text, { retryDepth: retryDepth + 1 });
            }
          });
        }
      }
    }
  }

  _getRecentChatContext(limit = 4, maxChars = 6000) {
    const msgs = this.chatController && this.chatController.messageManager && typeof this.chatController.messageManager.getMessages === 'function'
      ? this.chatController.messageManager.getMessages()
      : [];
    const usable = (Array.isArray(msgs) ? msgs : [])
      .filter(m => m && !m.error && typeof m.content === 'string' && m.content.trim())
      .filter(m => m.content.trim() !== 'I cannot directly modify files in your workspace.');
    const tail = usable.slice(-limit);
    const hasRecentChatCode = tail.some(m =>
      m.role === 'assistant' &&
      (/```|\b(?:def|class|function|const|let|var|import|export)\s+[A-Za-z_]/i.test(m.content) || m.content.length > 180)
    );
    if (tail.length === 0) {
      return { hasRecentChatCode: false, text: '' };
    }
    const formatted = tail
      .map(m => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content.trim()}`)
      .join('\n\n')
      .slice(-maxChars);
    return { hasRecentChatCode, text: formatted };
  }

  async _handleAgentTaskInChat(rawUserText, effectiveGoal, options = {}) {
    if (!this.agentController) return;

    const currentTask = this.agentController.getActiveTask();
    if (!this.agentController._isExecuting && currentTask && !currentTask.pendingApproval && currentTask.status === AGENT_STATES.WAITING_FOR_APPROVAL) {
      try {
        await this.agentController.cancelTask(currentTask.id);
      } catch (_) {}
    }

    if (this.agentController.hasBlockingActiveTask()) {
      const msg = 'Laven is already working on a task or waiting for your approval. Respond to the pending prompt or click Stop first.';
      this.postMessage({
        type: 'messageAdded',
        message: { role: 'assistant', content: msg, error: false }
      });
      this.postMessage({ type: 'status', status: 'ready' });
      return;
    }

    const recentChatInfo = !options.investigationOnly ? this._getRecentChatContext() : { hasRecentChatCode: false, text: '' };

    if (this.chatController && typeof this.chatController.recordConversationMessage === 'function') {
      await this.chatController.recordConversationMessage({
        role: 'user',
        content: rawUserText
      });
    }

    this.postMessage({
      type: 'status',
      status: 'thinking',
      isAgent: true,
      message: 'Laven is working...'
    });

    try {
      const previousTask = options.previousTask || null;
      let taskGoal = effectiveGoal || rawUserText;
      if (!options.investigationOnly && previousTask) {
        const bugRca = previousTask.executionSummary?.bugInvestigation || null;
        const previousSummary = (bugRca && bugRca.rootCause && bugRca.rootCause.summary) ||
          previousTask.executionSummary?.summary ||
          previousTask.investigationSummary ||
          previousTask.finalMessage ||
          '';
        const previousFiles = [
          ...(previousTask.investigationContext?.bugInvestigation?.directlyAffectedFiles || []),
          ...(previousTask.executionSummary?.inspectedFiles || []),
          ...(previousTask.investigationContext?.relevantFiles || [])
        ].filter((v, i, a) => a.indexOf(v) === i).slice(0, 8);
        const contextParts = [
          previousSummary ? `Previous investigation summary: ${previousSummary}` : '',
          previousFiles.length ? `Relevant files: ${previousFiles.join(', ')}` : ''
        ].filter(Boolean);
        if (contextParts.length) {
          taskGoal = `${taskGoal}\n\nContext from the previous investigation:\n${contextParts.join('\n')}`;
        }
      }

      const task = await this.agentController.startTask(taskGoal, {
        workspaceRoot: options.workspaceRoot !== undefined ? options.workspaceRoot : this._getWorkspaceRoot(),
        originalGoal: rawUserText,
        investigationOnly: options.investigationOnly === true || options.planOnly === true,
        planOnly: options.planOnly,
        saveReport: options.saveReport,
        terminalPermissionMode: options.terminalPermissionMode,
        recentChatContext: recentChatInfo.text || '',
        previousInvestigation: options.previousTask ? {
          summary: options.previousTask.executionSummary?.summary || options.previousTask.investigationSummary || '',
          inspectedFiles: (
            options.previousTask.executionSummary?.inspectedFiles?.length
              ? options.previousTask.executionSummary.inspectedFiles
              : (options.previousTask.executionSummary?.proposedFiles || [])
          ),
          relevantFiles: options.previousTask.investigationContext?.relevantFiles || [],
          searchHits: options.previousTask.executionSummary?.searchHits || []
        } : null
      });

      this.postMessage({ type: 'agentApprovalCleared' });

      const finalContent = task.finalMessage || ReportGenerator.formatChatResponse(task);
      const guaranteedFinalContent = task.status === AGENT_STATES.INVESTIGATION_COMPLETED &&
        !finalContent.toLowerCase().includes('implementation not performed')
        ? `${finalContent}\n\n**Status**\nNo files modified. implementation not performed.`
        : finalContent;
      const assistantPayload = {
        role: 'assistant',
        content: guaranteedFinalContent,
        provider: task.provider,
        model: task.model,
        usage: task.usage && task.usage.requests > 0 ? task.usage : null,
        error: task.status === AGENT_STATES.FAILED,
        agentTaskId: task.id,
        hasWorkspace: Boolean(task.workspaceRoot)
      };

      const savedMsg = (this.chatController && typeof this.chatController.recordConversationMessage === 'function')
        ? await this.chatController.recordConversationMessage(assistantPayload)
        : assistantPayload;

      this.postMessage({
        type: 'messageAdded',
        message: savedMsg
      });
      await this.sendChatHistory();
      this.postMessage({ type: 'status', status: 'ready' });
    } catch (err) {
      this.postMessage({ type: 'agentApprovalCleared' });
      const errText = `⚠️ ${err.message || 'Unable to complete the request.'}`;
      const errPayload = {
        role: 'assistant',
        content: errText,
        error: true
      };
      const savedErr = (this.chatController && typeof this.chatController.recordConversationMessage === 'function')
        ? await this.chatController.recordConversationMessage(errPayload)
        : errPayload;

      this.postMessage({ type: 'messageAdded', message: savedErr });
      await this.sendChatHistory();
      this.postMessage({ type: 'status', status: 'ready' });
    }
  }

  async handleSwitchProvider(providerId) {
    if (!providerId) return;
    if (this.chatController) {
      await this.chatController.setProvider(providerId);
    }
    const models = await this.getModelsForProvider(providerId);

    this.postMessage({
      type: 'modelsUpdated',
      provider: providerId,
      models,
      activeModel: this.chatController ? this.chatController.activeModel : null
    });

    await this.sendStateUpdate();
    await this.sendProvidersList();
  }

  async handleSaveApiKey(providerId, apiKey, options = {}) {
    if (typeof apiKey === 'string' && apiKey.trim().length > 0 && this.secretManager) {
      await this.secretManager.storeApiKey(providerId, apiKey.trim());
    }
    // Rate limit cooldown reset when API key is configured or updated
    if (this.usageTracker) {
      this.usageTracker.clearCooldown(providerId);
    }
    if (this.providerManager) {
      const updateData = { connectionState: 'configured' };
      if (options.model) {
        updateData.model = options.model;
      }
      if (options.priority !== undefined) {
        updateData.priority = Number(options.priority);
      }
      if (options.endpoint !== undefined) {
        updateData.endpoint = options.endpoint;
      }
      if (options.selectionMode !== undefined) {
        updateData.selectionMode = options.selectionMode;
      }
      if (options.selectionMode !== undefined) {
        updateData.selectionMode = options.selectionMode;
      }
      await this.providerManager.setProviderConfiguration(providerId, updateData);
    }

    const shouldActivate = options.activate === true || (options.activate === undefined && (!this.providerManager || !this.providerManager.getActiveProvider()));

    if (shouldActivate) {
      if (this.providerManager) {
        await this.providerManager.setActiveProvider(providerId);
      }
      if (this.chatController) {
        await this.chatController.setProvider(providerId);
        if (options.model) {
          await this.chatController.setModel(options.model);
        }
      }
    } else {
      if (options.model && this.chatController && this.chatController.activeProvider === providerId) {
        await this.chatController.setModel(options.model);
      }
    }

    this.postMessage({
      type: 'connectionResult',
      provider: providerId,
      success: true,
      message: shouldActivate
        ? `API Key saved and ${PROVIDER_METADATA[providerId]?.name || providerId} set as active.`
        : `API Key saved for ${PROVIDER_METADATA[providerId]?.name || providerId}.`
    });

    // Automatically refresh models and cards
    await this.handleFetchModels(providerId);
    await this.sendProvidersList();
    await this.sendStateUpdate();
  }

  async handleSaveEndpoint(endpoint, options = {}) {
    // Clear cooldown when endpoint is updated
    if (this.usageTracker) {
      this.usageTracker.clearCooldown(PROVIDERS.OLLAMA);
    }
    if (this.providerManager) {
      const updateData = { endpoint, connectionState: 'configured' };
      if (options.model) {
        updateData.model = options.model;
      }
      if (options.priority !== undefined) {
        updateData.priority = Number(options.priority);
      }
      await this.providerManager.setProviderConfiguration(PROVIDERS.OLLAMA, updateData);
    }

    const shouldActivate = options.activate === true || (options.activate === undefined && (!this.providerManager || !this.providerManager.getActiveProvider()));

    if (shouldActivate) {
      if (this.chatController) {
        await this.chatController.setOllamaEndpoint(endpoint);
        await this.chatController.setProvider(PROVIDERS.OLLAMA);
        if (options.model) {
          await this.chatController.setModel(options.model);
        }
      }
      if (this.providerManager) {
        await this.providerManager.setActiveProvider(PROVIDERS.OLLAMA);
      }
    } else {
      if (this.chatController && this.chatController.activeProvider === PROVIDERS.OLLAMA) {
        await this.chatController.setOllamaEndpoint(endpoint);
        if (options.model) {
          await this.chatController.setModel(options.model);
        }
      }
    }

    this.postMessage({
      type: 'connectionResult',
      provider: PROVIDERS.OLLAMA,
      success: true,
      message: shouldActivate
        ? `Ollama endpoint updated and set as active.`
        : `Ollama endpoint updated to: ${endpoint}`
    });

    await this.handleFetchModels(PROVIDERS.OLLAMA);
    await this.sendProvidersList();
    await this.sendStateUpdate();
  }

  async handleTestConnection(providerId, customEndpoint = null, customApiKey = null) {
    const meta = PROVIDER_METADATA[providerId] || {};
    let apiKey = customApiKey;

    if (!apiKey && meta.requiresApiKey && this.secretManager) {
      apiKey = await this.secretManager.getApiKey(providerId);
    }

    if (meta.requiresApiKey && !apiKey) {
      this.postMessage({
        type: 'connectionResult',
        provider: providerId,
        success: false,
        message: `API key not found for ${meta.name}. Please configure your API key first.`
      });
      if (this.providerManager) {
        this.providerManager.setConnectionState(providerId, 'error');
        await this.sendProvidersList();
      }
      return;
    }

    try {
      const { ProviderFactory } = require('../providers/providerFactory');
      let endpoint = customEndpoint;
      if (!endpoint && this.providerManager) {
        const cfg = await this.providerManager.getProviderConfiguration(providerId);
        if (cfg && cfg.endpoint) endpoint = cfg.endpoint;
      }
      if (!endpoint && providerId === PROVIDERS.OLLAMA) {
        endpoint = this.chatController ? this.chatController.ollamaEndpoint : 'http://127.0.0.1:11434';
      }

      const providerInstance = ProviderFactory.create(providerId, {
        apiKey,
        endpoint
      });

      const res = await providerInstance.testConnection();

      if (this.providerManager) {
        this.providerManager.setConnectionState(providerId, res.success ? 'connected' : 'error');
      }

      this.postMessage({
        type: 'connectionResult',
        provider: providerId,
        success: res.success,
        message: res.message
      });

      await this.sendProvidersList();
    } catch (err) {
      if (this.providerManager) {
        this.providerManager.setConnectionState(providerId, 'error');
      }
      this.postMessage({
        type: 'connectionResult',
        provider: providerId,
        success: false,
        message: err.message || 'Connection test failed.'
      });
      await this.sendProvidersList();
    }
  }

  async handleRemoveProvider(providerId) {
    if (!providerId) return;

    if (this.secretManager) {
      await this.secretManager.deleteApiKey(providerId);
    }
    if (this.providerManager) {
      await this.providerManager.removeProvider(providerId);
    }

    if (this.chatController && this.chatController.activeProvider === providerId) {
      const newActive = this.providerManager ? this.providerManager.getActiveProvider() : null;
      await this.chatController.setProvider(newActive);
    }

    this.postMessage({
      type: 'connectionResult',
      provider: providerId,
      success: true,
      message: `Configuration removed for ${PROVIDER_METADATA[providerId]?.name || providerId}.`
    });

    await this.sendProvidersList();
    await this.sendStateUpdate();
  }

  async handleFetchModels(providerId, customApiKey = null, customEndpoint = null) {
    const models = await this.getModelsForProvider(providerId, customApiKey, customEndpoint);
    let activeModel = null;
    if (this.providerManager) {
      const cfg = await this.providerManager.getProviderConfiguration(providerId);
      activeModel = cfg ? cfg.model : null;
    }
    if (!activeModel && this.chatController && this.chatController.activeProvider === providerId) {
      activeModel = this.chatController.activeModel;
    }
    if (!activeModel && models.length > 0) {
      const def = models.find(m => m.isDefault);
      activeModel = def ? def.id : models[0].id;
    }

    this.postMessage({
      type: 'modelsUpdated',
      provider: providerId,
      models,
      activeModel,
      count: models.length
    });
  }

  async handleSelectModel(providerId, modelId, options = {}) {
    const targetProvider = providerId || (this.chatController ? this.chatController.activeProvider : null);
    if (!targetProvider) return;

    if (this.providerManager) {
      const updateData = { model: modelId };
      if (options.priority !== undefined) {
        updateData.priority = Number(options.priority);
      }
      if (options.endpoint !== undefined) {
        updateData.endpoint = options.endpoint;
      }
      await this.providerManager.setProviderConfiguration(targetProvider, updateData);
    }

    if (options.activate) {
      if (this.providerManager) {
        await this.providerManager.setActiveProvider(targetProvider);
      }
      if (this.chatController) {
        await this.chatController.setProvider(targetProvider);
        await this.chatController.setModel(modelId);
      }
    } else if (this.chatController && this.chatController.activeProvider === targetProvider) {
      await this.chatController.setModel(modelId);
    }

    this.postMessage({
      type: 'connectionResult',
      provider: targetProvider,
      success: true,
      message: `Selected model set to ${modelId} for ${PROVIDER_METADATA[targetProvider]?.name || targetProvider}.`
    });

    await this.sendProvidersList();
    await this.sendStateUpdate();
  }

  /**
   * Switch to a fallback provider and optionally retry the pending prompt.
   * @param {string} targetProviderId
   * @param {string} [retryPrompt]
   * @param {object} [options]
   */
  async executeFailoverSwitch(targetProviderId, retryPrompt = null, options = {}) {
    if (!targetProviderId) return;
    const targetMeta = PROVIDER_METADATA[targetProviderId] || { name: targetProviderId };

    await this.handleSwitchProvider(targetProviderId);

    vscode.window.showInformationMessage(
      `Laven: Switched active provider to ${targetMeta.name}.`
    );

    const depth = options.retryDepth || 0;
    if (retryPrompt && depth < 1) {
      await this.handleUserMessage(retryPrompt, { retryDepth: depth + 1 });
    }
  }

  /**
   * Simulate a rate limit (HTTP 429) or failure on the active provider for testing failover.
   * Allows the user to verify failover switching without needing to exhaust real API quotas.
   * @param {string} [reason]
   * @param {string} [retryPrompt]
   */
  async handleSimulateFailover(reason = 'Simulated HTTP 429: Rate limit reached (Too Many Requests)', retryPrompt = 'Hello from failover test!') {
    const activeProv = this.chatController ? this.chatController.activeProvider : null;
    if (!activeProv) {
      vscode.window.showInformationMessage('Laven: No active provider configured to test failover.');
      return;
    }
    const failedMeta = PROVIDER_METADATA[activeProv] || { name: activeProv };

    // Record error in chat history
    this.postMessage({
      type: 'messageAdded',
      message: {
        role: 'assistant',
        content: `⚠️ [SIMULATION TEST] Rate limit reached for ${failedMeta.name}: ${reason}`,
        error: true
      }
    });

    const fallback = await this.providerManager.getNextFallbackProvider(activeProv, this.usageTracker);

    if (!fallback) {
      vscode.window.showWarningMessage(
        `Laven Test: ${failedMeta.name} simulated rate limit, but no other configured fallback provider was found. Please configure a secondary provider in the Providers tab to test switching.`
      );
      return;
    }

    // 1. Post fallback suggestion to Webview for 1-click switch
    this.postMessage({
      type: 'fallbackSuggestion',
      failedProvider: {
        id: activeProv,
        name: failedMeta.name
      },
      reason: `[Simulation Test] ${reason}`,
      fallbackProvider: fallback,
      pendingPrompt: retryPrompt
    });

    // 2. Ask user via VS Code notification before switching
    const switchButton = `Switch to ${fallback.name}`;
    vscode.window.showWarningMessage(
      `Laven [TEST]: ${failedMeta.name} reached rate limit. Switch to next priority provider ${fallback.name} (Priority #${fallback.priority})?`,
      switchButton,
      'Keep Current'
    ).then(async (selection) => {
      if (selection === switchButton) {
        await this.executeFailoverSwitch(fallback.id, retryPrompt);
      }
    });
  }

  async sendDashboardData(providerFilter) {
    if (!this.usageTracker || !this.chatController) return;

    const p = (!providerFilter || providerFilter === 'current')
      ? this.chatController.activeProvider
      : providerFilter;

    const data = this.usageTracker.getDashboardData(p, this.chatController.activeModel);
    if (p === PROVIDERS.FREELLMAPI) {
      try {
        const key = await this.secretManager.getApiKey(PROVIDERS.FREELLMAPI);
        const cfg = await this.providerManager.getProviderConfiguration(PROVIDERS.FREELLMAPI);
        const provider = require('../providers/providerFactory').ProviderFactory.create(PROVIDERS.FREELLMAPI, {
          apiKey: key,
          endpoint: cfg.endpoint
        });
        data.providerUsage = await provider.getUsage();
      } catch (_) {
        data.providerUsage = null;
        data.providerUsageMessage = 'Usage unavailable from provider API.';
      }
    }
    if (this.quotaManager) {
      data.quota = this.quotaManager.getDashboardData();
    }
    this.postMessage({
      type: 'dashboardData',
      data
    });
  }

  /**
   * Produce the HTML with webview-safe URIs.
   * @param {vscode.Webview} webview
   */
  getHtml(webview) {
    const webviewDir = path.join(this.extensionUri.fsPath, 'src', 'ui', 'webview');
    const htmlPath = path.join(webviewDir, 'index.html');

    let html = fs.readFileSync(htmlPath, 'utf8');

    if (webview && typeof webview.asWebviewUri === 'function') {
      const styleUri = webview.asWebviewUri(vscode.Uri.file(path.join(webviewDir, 'style.css')));
      const appUri = webview.asWebviewUri(vscode.Uri.file(path.join(webviewDir, 'app.js')));

      html = html.replace('href="style.css"', `href="${styleUri}"`);
      html = html.replace('src="app.js"', `src="${appUri}"`);
    }

    return html;
  }
}

module.exports = { ChatProvider };
