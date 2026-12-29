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
const { getSharedHealthMonitor } = require('../providers/providerHealthMonitor');
const { FallbackManager } = require('../router/fallbackManager');
const { classifyIntent, IntentRoute } = require('../agent/intentRouter');
const { AGENT_STATES } = require('../agent/agentStates');
const { ReportGenerator } = require('../agent/reportGenerator');
const { fileTools } = require('../agent/tools/fileTools');
const {
  parseSearchCommand,
  runWebSearch,
  buildSearchCandidates,
  classifySearchError,
  formatSearchErrorMarkdown
} = require('../tools/webSearchService');
const { runDeepSearch } = require('../tools/deepSearchGraph');

class ChatProvider {
  /**
   * @param {object} options
   * @param {vscode.Uri} options.extensionUri
   * @param {import('../chat/chatController').ChatController} options.chatController
   * @param {import('../security/secretManager').SecretManager} options.secretManager
   * @param {import('../usage/usageTracker').UsageTracker} options.usageTracker
   * @param {import('../providers/providerManager').ProviderManager} [options.providerManager]
   */
  constructor({ extensionUri, chatController, agentController = null, secretManager, usageTracker, providerManager = null, quotaManager = null, statusBarManager = null }) {
    this.extensionUri = extensionUri;
    this.chatController = chatController;
    this.agentController = agentController;
    this.secretManager = secretManager;
    this.usageTracker = usageTracker;
    this.providerManager = providerManager;
    this.quotaManager = quotaManager;
    this.statusBarManager = statusBarManager;
    this.fallbackManager = new FallbackManager(providerManager, usageTracker);
    this._view = null;
    this._agentSub = null;
    this._pendingClarificationGoal = null;
    this._chatAbortController = null;
    this._diffDocs = new Map();
    this._diffProviderDisposable = null;
    this._registerDiffContentProvider();
  }

  _registerDiffContentProvider() {
    if (this._diffProviderDisposable) return;
    if (!vscode || !vscode.workspace || typeof vscode.workspace.registerTextDocumentContentProvider !== 'function') {
      return;
    }
    try {
      this._diffProviderDisposable = vscode.workspace.registerTextDocumentContentProvider('laven-diff', {
        provideTextDocumentContent: (uri) => {
          const key = uri && (uri.path || uri.toString());
          return this._diffDocs.get(key) ?? '';
        }
      });
    } catch (_) {
      this._diffProviderDisposable = null;
    }
  }

  _updateStatusBar() {
    if (this.statusBarManager && typeof this.statusBarManager.update === 'function') {
      try {
        Promise.resolve(this.statusBarManager.update()).catch(() => {});
      } catch (_) {}
    }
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
            cancellable: true,
            message: 'Laven is working...'
          });
        } else if (payload.type === 'terminalRunning' && payload.command) {
          this.postMessage({
            type: 'status',
            status: 'thinking',
            isAgent: true,
            cancellable: true,
            message: `Running: ${payload.command}`
          });
        } else if (payload.type === 'progress' && payload.statusMessage) {
          this.postMessage({
            type: 'status',
            status: 'thinking',
            isAgent: true,
            cancellable: true,
            message: payload.statusMessage
          });
        } else if (payload.type === 'permissionModeChanged' && payload.mode) {
          this.postMessage({
            type: 'terminalPermissionModeUpdated',
            mode: payload.mode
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

    webviewView.webview.html = this.getHtml(webviewView.webview);

    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: resourceRoots
    };

    if (typeof webviewView.onDidDispose === 'function') {
      webviewView.onDidDispose(() => {
        if (this._view === webviewView) {
          this._view = null;
        }
      });
    }

    webviewView.webview.onDidReceiveMessage(async (message) => {
      try {
        await this.handleMessage(message);
      } catch (err) {
        console.error('Laven: Unhandled webview message error:', err);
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
      try {
        const res = this._view.webview.postMessage(message);
        if (res && typeof res.catch === 'function') {
          res.catch(() => {});
        }
      } catch (_) {}
    }
  }

  /**
   * Handle incoming messages from the Webview.
   */
  async handleMessage(message) {
    if (!message || !message.command) return;

    switch (message.command) {
      case 'webviewReady':
        try {
          await this.sendInitialState();
        } catch (err) {
          console.error('Laven: sendInitialState failed:', err);
        }
        try {
          await this.sendChatHistory();
        } catch (_) {}
        try {
          await this.sendProvidersList();
        } catch (_) {}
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

      case 'getWorkspaceFiles': {
        const wsRoot = this._getWorkspaceRoot();
        let activeFile = null;
        try {
          const activeDoc = vscode && vscode.window && vscode.window.activeTextEditor
            ? vscode.window.activeTextEditor.document
            : null;
          if (wsRoot && activeDoc && activeDoc.uri && activeDoc.uri.fsPath) {
            const relActive = path.relative(wsRoot, activeDoc.uri.fsPath).replace(/\\/g, '/');
            if (relActive && !relActive.startsWith('..') && !path.isAbsolute(relActive)) {
              activeFile = relActive;
            }
          }
        } catch (_) {}

        let files = [];
        if (wsRoot) {
          try {
            const scan = fileTools.scanWorkspace(wsRoot, { maxEntries: 500 });
            files = Array.isArray(scan.files) ? scan.files : [];
          } catch (_) {
            files = [];
          }
        }
        if (activeFile && !files.includes(activeFile)) {
          files.unshift(activeFile);
        }
        this.postMessage({
          type: 'workspaceFilesList',
          files,
          activeFile,
          query: message.query || ''
        });
        break;
      }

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
        if (this._chatAbortController) {
          try { this._chatAbortController.abort(); } catch (_) {}
          this._chatAbortController = null;
        }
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
            this.postMessage({
              type: 'reportSaveFailed',
              taskId: message.taskId || null,
              message: err.message
            });
          }
        }
        break;

      case 'openFileDiff': {
        const relPath = String(message.filePath || '').replace(/\\/g, '/');
        if (!relPath) break;
        const wsRoot = this._getWorkspaceRoot();
        const diffData = this.agentController && typeof this.agentController.getFileDiff === 'function'
          ? this.agentController.getFileDiff(message.taskId || null, relPath, message.approvalId || null)
          : null;
        if (diffData && vscode.commands && typeof vscode.commands.executeCommand === 'function' && vscode.Uri && typeof vscode.Uri.parse === 'function' && this._diffProviderDisposable) {
          try {
            const stamp = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
            const safeName = path.basename(relPath).replace(/[^a-zA-Z0-9._-]/g, '_');
            const leftKey = `/before/${stamp}/${safeName}`;
            const rightKey = `/after/${stamp}/${safeName}`;
            this._diffDocs.set(leftKey, diffData.oldContent || '');
            this._diffDocs.set(rightKey, diffData.newContent || '');
            if (this._diffDocs.size > 60) {
              const keys = Array.from(this._diffDocs.keys()).slice(0, this._diffDocs.size - 60);
              keys.forEach(k => this._diffDocs.delete(k));
            }
            const leftUri = vscode.Uri.parse(`laven-diff:${leftKey}`);
            const rightUri = vscode.Uri.parse(`laven-diff:${rightKey}`);
            const label = message.approvalId
              ? `${path.basename(relPath)} (Proposed)`
              : `${path.basename(relPath)} (Changes)`;
            await vscode.commands.executeCommand('vscode.diff', leftUri, rightUri, label);
            break;
          } catch (_) {}
        }
        // Fallback: open the actual workspace file safely if diff preview unavailable
        if (wsRoot && vscode.workspace && vscode.window && vscode.window.showTextDocument) {
          try {
            const root = path.resolve(wsRoot);
            const target = path.resolve(wsRoot, relPath);
            if ((target === root || target.startsWith(root + path.sep)) && fs.existsSync(target)) {
              const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(target));
              await vscode.window.showTextDocument(doc);
            }
          } catch (_) {}
        }
        break;
      }

      case 'openReportFile': {
        const wsRoot = this._getWorkspaceRoot();
        if (wsRoot && message.relativePath && vscode.workspace && vscode.window && vscode.window.showTextDocument) {
          try {
            const root = path.resolve(wsRoot);
            const target = path.resolve(wsRoot, String(message.relativePath));
            if (target === root || target.startsWith(root + path.sep)) {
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
                preserveTab: true,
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
          priority: message.priority,
          selectionMode: message.selectionMode
        });
        break;

      case 'testConnection': {
        let key = message.apiKey;
        if (!key && this.secretManager) {
          key = await this.secretManager.getApiKey(message.provider);
        }
        await this.handleTestConnection(message.provider, message.endpoint, key);
        await this.handleFetchModels(message.provider, key, message.endpoint, { forceRefresh: false });
        break;
      }

      case 'saveAndTestConnection': {
        const prov = message.provider;
        const key = message.apiKey;
        const endpoint = message.endpoint;
        const priority = message.priority;
        const selectionMode = message.selectionMode;
        const model = typeof message.model === 'string' &&
          message.model.trim() &&
          !message.model.trim().startsWith('Loading')
          ? message.model.trim()
          : undefined;
        let credentialsSaved = false;

        if (prov === PROVIDERS.OLLAMA) {
          if (endpoint !== undefined || model !== undefined) {
            await this.handleSaveEndpoint(endpoint || 'http://127.0.0.1:11434', {
              activate: false,
              model,
              priority,
              selectionMode,
              skipFetchModels: true,
              silentSave: true
            });
            credentialsSaved = endpoint !== undefined;
          }
        } else if (key) {
          await this.handleSaveApiKey(prov, key, {
            activate: false,
            model,
            priority,
            endpoint,
            selectionMode,
            skipFetchModels: true,
            silentSave: true
          });
          credentialsSaved = true;
        } else if (this.providerManager) {
          const updateData = {};
          if (model !== undefined) updateData.model = model;
          if (priority !== undefined) updateData.priority = Number(priority);
          if (selectionMode !== undefined) updateData.selectionMode = selectionMode;
          if (endpoint !== undefined && (prov === PROVIDERS.CLOUDFLARE || prov === PROVIDERS.NVIDIA || prov === PROVIDERS.FREELLMAPI)) {
            updateData.endpoint = endpoint;
            credentialsSaved = true;
          }
          if (Object.keys(updateData).length > 0) {
            await this.providerManager.setProviderConfiguration(prov, updateData);
          }
          if (model && this.chatController && this.chatController.activeProvider === prov) {
            await this.chatController.setModel(model);
            await this.sendStateUpdate();
          }
        }

        let effectiveKey = key;
        if (!effectiveKey && this.secretManager) {
          effectiveKey = await this.secretManager.getApiKey(prov);
        }

        const testRes = await this.handleTestConnection(prov, endpoint, effectiveKey, { credentialsSaved });
        if (!testRes || testRes.success) {
          await this.handleFetchModels(prov, effectiveKey, endpoint, { forceRefresh: true });
        }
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
        await this.handleFetchModels(message.provider, key, message.endpoint, { forceRefresh: Boolean(message.forceRefresh) });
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
        await this.sendDashboardData(message.provider, message.requestId);
        break;

      case 'resetUsage':
        if (this.usageTracker) {
          await this.usageTracker.reset(message.provider === 'current' ? null : message.provider);
        }
        await this.sendDashboardData(message.provider, message.requestId);
        vscode.window.showInformationMessage('Laven: Usage metrics have been reset.');
        break;

      case 'resetRateLimits':
        if (this.usageTracker) {
          await this.usageTracker.clearCooldown(message.provider === 'all' ? null : (message.provider || null));
        }
        if (this.quotaManager && typeof this.quotaManager.resetCircuitBreakers === 'function') {
          this.quotaManager.resetCircuitBreakers(message.provider === 'all' ? null : (message.provider || null));
        }
        if (this.providerManager) {
          const hm = getSharedHealthMonitor(this.providerManager);
          if (message.provider && message.provider !== 'all') hm.recheckProvider(message.provider);
          else hm.clearAll();
        }
        this._updateStatusBar();
        await this.sendProvidersList();
        await this.sendStateUpdate();
        await this.sendDashboardData(message.provider || 'current', message.requestId);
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
      try {
        const validActive = await this.providerManager.getValidatedActiveProvider();
        if (this.chatController) {
          await this.chatController.setProvider(validActive);
        }
      } catch (_) {}
    }

    const state = this.chatController
      ? await this.chatController.getState()
      : { provider: null, providerName: 'No Provider Configured', model: null };

    const activeTask = this.agentController ? this.agentController.getActiveTask() : null;
    const isExecuting = Boolean(this.agentController && this.agentController._isExecuting);
    const pendingApproval = activeTask && activeTask.pendingApproval ? activeTask.pendingApproval : null;

    // Send init immediately without blocking on remote ModelDiscovery HTTP requests
    this.postMessage({
      type: 'init',
      state: {
        ...state,
        terminalPermissionMode: this.agentController && typeof this.agentController.getTerminalPermissionMode === 'function'
          ? this.agentController.getTerminalPermissionMode()
          : 'manual',
        messages: this.chatController ? this.chatController.getMessages() : [],
        models: [],
        isExecuting,
        activeTaskStatus: (this.agentController && this.agentController._lastStatusMessage) || 'Laven is working...',
        pendingApproval,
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
    let statusCleared = false;
    let activeChatSignal = null;

    // 1. Immediately echo user message to UI
    this.postMessage({
      type: 'messageAdded',
      message: {
        role: 'user',
        content: text
      }
    });

    try {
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

      // Handle native /web search and /deep search commands before normal Chat/Agent routing
      const searchCmd = retryDepth === 0 ? parseSearchCommand(trimmed) : null;
      if (searchCmd) {
        await this._handleSearchCommand(trimmed, searchCmd);
        statusCleared = true;
        return;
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
          statusCleared = true;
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
            statusCleared = true;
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
          statusCleared = true;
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
          statusCleared = true;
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
          statusCleared = true;
          return;
        }
      }

      // 3. Set thinking status for normal Chat (cancellable via Stop button)
      if (this._chatAbortController) {
        try { this._chatAbortController.abort(); } catch (_) {}
      }
      this._chatAbortController = new AbortController();
      const chatSignal = this._chatAbortController.signal;
      activeChatSignal = chatSignal;

      const activeProvId = this.chatController && this.chatController.activeProvider;
      const activeProvMeta = activeProvId ? PROVIDER_METADATA[activeProvId] : null;
      const activeProvName = (activeProvMeta && activeProvMeta.name) || activeProvId || 'AI';
      const activeModelId = this.chatController && this.chatController.activeModel;
      this.postMessage({
        type: 'status',
        status: 'thinking',
        isAgent: false,
        cancellable: true,
        message: `Asking ${activeProvName}${activeModelId ? ` (${activeModelId})` : ''}...`
      });

      if (!this.chatController) {
        throw new Error('ChatController is not initialized.');
      }

      const onAttempt = (payload) => {
        const cand = (payload && payload.candidate) ? payload.candidate : payload;
        if (!cand) return;
        const candName = cand.providerName || cand.providerId || cand.provider || 'provider';
        const candModel = cand.model ? ` (${cand.model})` : '';
        this.postMessage({
          type: 'status',
          status: 'thinking',
          isAgent: false,
          cancellable: true,
          message: `Trying ${candName}${candModel}...`
        });
      };

      const onFailover = (info) => {
        if (!info || !info.toProviderName) return;
        this.postMessage({
          type: 'status',
          status: 'thinking',
          isAgent: false,
          cancellable: true,
          message: `Switching from ${info.fromProviderName || info.fromProvider} to ${info.toProviderName}...`
        });
      };

      // 4. Resolve any @mentioned workspace files for conversational Chat context (read-only, secret-redacted)
      const mentionedFilesContext = this._resolveMentionedFilesContext(trimmed);

      // 5. Delegate to ChatController
      const streamingProvider = this.chatController.activeProvider === PROVIDERS.FREELLMAPI;
      const chatOpts = {
        signal: chatSignal,
        onAttempt,
        onFailover,
        timeoutMs: 15000,
        mentionedFilesContext
      };
      const result = streamingProvider
        ? await this.chatController.sendMessageStream(text, (chunk, fullText) => {
          this.postMessage({
            type: 'messageDelta',
            message: { role: 'assistant', content: fullText }
          });
        }, chatOpts)
        : await this.chatController.sendMessage(text, chatOpts);

      // 5. Return assistant response
      this.postMessage({
        type: 'messageAdded',
        message: result.assistantMessage
      });

      await this.sendChatHistory();
      this.postMessage({ type: 'status', status: 'ready' });
      statusCleared = true;
    } catch (err) {
      if (err && err.code === 'CANCELLED') {
        this.postMessage({ type: 'status', status: 'ready' });
        statusCleared = true;
        return;
      }
      const activeProv = this.chatController ? this.chatController.activeProvider : null;
      const failedMeta = PROVIDER_METADATA[activeProv] || { name: activeProv || 'AI Provider' };

      this.postMessage({
        type: 'messageAdded',
        message: {
          role: 'assistant',
          content: `⚠️ ${err.message || 'Request failed.'}`,
          error: true
        }
      });
      this.postMessage({ type: 'status', status: 'ready' });
      statusCleared = true;

      // Determine next fallback provider according to user priority (prevent double failover cascades)
      const noFallbackCategory = Boolean(err?.allProvidersFailed) ||
        err?.classification?.category === 'INVALID_API_KEY' ||
        err?.classification?.category === 'PERMISSION_DENIED' ||
        err?.classification?.category === 'MODEL_NOT_FOUND';
      if (this.providerManager && activeProv && retryDepth < 1 && !noFallbackCategory) {
        const fallback = await this.providerManager.getNextFallbackProvider(activeProv, this.usageTracker);
        if (fallback) {
          const category = err?.classification?.category || err?.category;
          const isRateLimit = (category === 'RATE_LIMIT') || (err?.message && err.message.toLowerCase().includes('rate limit'));
          const recoverable = ['RATE_LIMIT', 'QUOTA_EXHAUSTED', 'SERVER_ERROR', 'NETWORK_ERROR', 'TIMEOUT'].includes(category);
          if (recoverable) {
            statusCleared = false;
            this.postMessage({
              type: 'status',
              status: 'thinking',
              cancellable: true,
              message: `Falling back from ${failedMeta.name} to ${fallback.name}...`
            });
            await this.executeFailoverSwitch(fallback.id, text, { retryDepth: retryDepth + 1 });
            statusCleared = true;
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
          Promise.resolve(vscode.window.showWarningMessage(
            `Laven: ${failedMeta.name} failed (${(err.message || '').slice(0, 90)}...). Would you like to switch to priority ${fallback.priority} provider ${fallback.name}?`,
            switchButton,
            'Keep Current'
          )).then(async (selection) => {
            if (selection === switchButton) {
              await this.executeFailoverSwitch(fallback.id, text, { retryDepth: retryDepth + 1 });
            }
          }).catch(() => {});
        }
      }
    } finally {
      if (activeChatSignal && this._chatAbortController && this._chatAbortController.signal === activeChatSignal) {
        this._chatAbortController = null;
      }
      if (!statusCleared) {
        this.postMessage({ type: 'status', status: 'ready' });
      }
    }
  }

  async _handleSearchCommand(rawUserText, searchCmd) {
    const providerId = this.chatController ? this.chatController.activeProvider : null;
    const modelId = this.chatController ? this.chatController.activeModel : null;

    if (this.chatController && typeof this.chatController.recordConversationMessage === 'function') {
      await this.chatController.recordConversationMessage({
        role: 'user',
        content: rawUserText
      });
    }

    if (this._chatAbortController) {
      try { this._chatAbortController.abort(); } catch (_) {}
    }
    this._chatAbortController = new AbortController();
    const searchSignal = this._chatAbortController.signal;

    let statusCleared = false;
    const isDeep = searchCmd.mode === 'deep';
    const label = isDeep ? 'Deep Search' : 'Web Search';
    const attempts = [];

    try {
      if (searchCmd.missingQuery) {
        const missingResult = isDeep
          ? await runDeepSearch({ query: '' })
          : await runWebSearch({ query: '' });
        const payload = {
          role: 'assistant',
          content: missingResult.markdown,
          provider: providerId,
          model: modelId,
          error: false
        };
        const msg = (this.chatController && typeof this.chatController.recordConversationMessage === 'function')
          ? await this.chatController.recordConversationMessage(payload)
          : payload;
        this.postMessage({ type: 'messageAdded', message: msg });
        if (typeof this.sendChatHistory === 'function') await this.sendChatHistory();
        this.postMessage({ type: 'status', status: 'ready' });
        statusCleared = true;
        return;
      }

      const configuredProviders = (this.providerManager && typeof this.providerManager.getConfiguredProviders === 'function')
        ? await this.providerManager.getConfiguredProviders()
        : [];
      const candidates = await buildSearchCandidates({
        activeProvider: providerId,
        activeModel: modelId,
        configuredProviders,
        getProviderConfig: (this.providerManager && typeof this.providerManager.getProviderConfiguration === 'function')
          ? (pid) => this.providerManager.getProviderConfiguration(pid)
          : null,
        getApiKey: this.secretManager
          ? (pid) => this.secretManager.getApiKey(pid)
          : null
      });

      let result = null;
      let winner = null;
      let lastError = null;

      if (candidates.length === 0) {
        result = isDeep
          ? await runDeepSearch({ query: searchCmd.query, providerId, model: modelId, apiKey: null })
          : await runWebSearch({ query: searchCmd.query, providerId, model: modelId, apiKey: null });
      } else {
        const { ProviderFactory } = isDeep ? require('../providers/providerFactory') : { ProviderFactory: null };
        for (let i = 0; i < candidates.length; i++) {
          const cand = candidates[i];
          const isFallback = i > 0;
          this.postMessage({
            type: 'status',
            status: 'thinking',
            isAgent: false,
            cancellable: true,
            message: isFallback
              ? `Retrying ${label} via ${cand.providerName} (${cand.model})...`
              : `${isDeep ? 'Deep Search' : 'Searching'} via ${cand.providerName} (${cand.model})...`
          });

          try {
            const out = isDeep
              ? await runDeepSearch({
                query: searchCmd.query,
                providerId: cand.providerId,
                model: cand.model,
                apiKey: cand.apiKey,
                baseUrl: cand.baseUrl,
                signal: searchSignal,
                onProgress: (message) => {
                  this.postMessage({
                    type: 'status',
                    status: 'thinking',
                    isAgent: false,
                    cancellable: true,
                    message
                  });
                },
                synthesizeFn: async ({ prompt, signal }) => {
                  const synthProvider = ProviderFactory.create(cand.providerId, {
                    apiKey: cand.apiKey,
                    model: cand.model,
                    baseUrl: cand.baseUrl,
                    endpoint: cand.baseUrl
                  });
                  const synthOut = await synthProvider.complete(
                    [{ role: 'user', content: prompt }],
                    { signal, maxTokens: 900, temperature: 0.2 }
                  );
                  return {
                    text: synthOut && typeof synthOut.text === 'string' ? synthOut.text : '',
                    usage: synthOut && synthOut.usage ? synthOut.usage : null
                  };
                }
              })
              : await runWebSearch({
                query: searchCmd.query,
                providerId: cand.providerId,
                model: cand.model,
                apiKey: cand.apiKey,
                baseUrl: cand.baseUrl,
                signal: searchSignal
              });

            if (out && out.ok) {
              result = out;
              winner = cand;
              break;
            }

            if (isDeep && out && out.error === 'DEEP_SEARCH_NO_VERIFIED_RESULTS' && Array.isArray(out.errors) && out.errors.length > 0) {
              const firstReason = out.errors[0].reason || 'No verified results';
              const wrappedErr = new Error(firstReason);
              attempts.push({ ...cand, error: wrappedErr });
              lastError = wrappedErr;
              const info = classifySearchError(wrappedErr);
              if (i < candidates.length - 1 && (info.retryable || candidates[i + 1].providerId !== cand.providerId)) {
                continue;
              }
            }

            result = out;
            winner = cand;
            break;
          } catch (err) {
            if (searchSignal.aborted || err?.name === 'AbortError' || err?.code === 'CANCELLED') {
              throw err;
            }
            attempts.push({ ...cand, error: err });
            lastError = err;
            const info = classifySearchError(err);
            const nextCand = candidates[i + 1];
            const canTryNext = Boolean(nextCand) && (info.retryable || (info.kind === 'auth' && nextCand.providerId !== cand.providerId));
            if (canTryNext) {
              continue;
            }
            break;
          }
        }
      }

      if (!result && lastError) {
        throw lastError;
      }

      if (result.ok && result.usage && this.usageTracker && typeof this.usageTracker.recordSuccess === 'function') {
        try {
          await this.usageTracker.recordSuccess(
            result.provider || (winner && winner.providerId) || providerId,
            result.model || (winner && winner.model) || modelId,
            result.usage,
            { tokensSaved: 0 }
          );
        } catch (_) {}
      }

      const isHardError = !result.ok && !result.unsupported && result.error !== 'MISSING_QUERY';
      const usedNote = (result.ok && attempts.length > 0 && winner)
        ? `\n\n- *Via ${winner.providerName} (\`${winner.model}\`)*`
        : '';
      const finalMarkdown = result.ok
        ? `${result.markdown}${usedNote}`
        : (result.error === 'DEEP_SEARCH_NO_VERIFIED_RESULTS' && attempts.length > 0
          ? formatSearchErrorMarkdown(lastError, { isDeep, attempts })
          : result.markdown);

      const assistantPayload = {
        role: 'assistant',
        content: finalMarkdown,
        provider: result.provider || (winner && winner.providerId) || providerId,
        model: result.model || (winner && winner.model) || modelId,
        usage: result.usage || null,
        error: isHardError
      };

      let assistantMsg = assistantPayload;
      if (this.chatController && typeof this.chatController.recordConversationMessage === 'function') {
        assistantMsg = await this.chatController.recordConversationMessage(assistantPayload);
      }

      this.postMessage({ type: 'messageAdded', message: assistantMsg });
      if (typeof this.sendChatHistory === 'function') {
        await this.sendChatHistory();
      }
      this.postMessage({ type: 'status', status: 'ready' });
      statusCleared = true;
    } catch (err) {
      if (searchSignal.aborted || err?.name === 'AbortError' || err?.code === 'CANCELLED') {
        this.postMessage({ type: 'status', status: 'ready' });
        statusCleared = true;
        return;
      }

      const errMarkdown = formatSearchErrorMarkdown(err, { isDeep, attempts });
      let assistantMsg = {
        role: 'assistant',
        content: errMarkdown,
        provider: providerId,
        model: modelId,
        error: true
      };
      if (this.chatController && typeof this.chatController.recordConversationMessage === 'function') {
        try {
          assistantMsg = await this.chatController.recordConversationMessage(assistantMsg);
        } catch (_) {}
      }
      this.postMessage({ type: 'messageAdded', message: assistantMsg });
      if (typeof this.sendChatHistory === 'function') {
        await this.sendChatHistory();
      }
      this.postMessage({ type: 'status', status: 'ready' });
      statusCleared = true;
    } finally {
      if (this._chatAbortController && this._chatAbortController.signal === searchSignal) {
        this._chatAbortController = null;
      }
      if (!statusCleared) {
        this.postMessage({ type: 'status', status: 'ready' });
      }
    }
  }

  _resolveMentionedFilesContext(rawText, maxFiles = 3, maxTotalChars = 4500) {
    const wsRoot = this._getWorkspaceRoot();
    if (!wsRoot || !rawText) return '';
    const matches = String(rawText).match(/(?:^|\s)@((?:[\w.-]+[\\/])*[\w.-]+)/g) || [];
    if (matches.length === 0) return '';

    const seen = new Set();
    const parts = [];
    let totalChars = 0;
    for (const rawMatch of matches) {
      if (parts.length >= maxFiles || totalChars >= maxTotalChars) break;
      const rel = rawMatch.trim().slice(1).replace(/\\/g, '/').replace(/[.,!?;:]+$/, '');
      if (!rel || seen.has(rel)) continue;
      seen.add(rel);
      try {
        const readRes = fileTools.readWorkspaceFile(wsRoot, rel, {
          maxBytes: Math.min(2000, maxTotalChars - totalChars)
        });
        if (readRes && typeof readRes.content === 'string') {
          parts.push(`--- Mentioned file: ${readRes.filePath}${readRes.truncated ? ' (truncated)' : ''} ---\n${readRes.content}`);
          totalChars += readRes.content.length;
        }
      } catch (_) {}
    }
    return parts.join('\n\n');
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
    if (
      !this.agentController._isExecuting &&
      currentTask &&
      (
        currentTask.status === AGENT_STATES.PAUSED ||
        (!currentTask.pendingApproval && currentTask.status === AGENT_STATES.WAITING_FOR_APPROVAL)
      )
    ) {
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
      cancellable: true,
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
      if (this.agentController && typeof this.agentController.getAppliedFilesSummary === 'function') {
        const appliedFiles = this.agentController.getAppliedFilesSummary(task.id);
        if (appliedFiles.length > 0) {
          this.postMessage({
            type: 'agentFilesChanged',
            taskId: task.id,
            files: appliedFiles
          });
        }
      }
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

    await this.sendStateUpdate();
    await this.sendProvidersList();
    this._updateStatusBar();

    const { getDefaultModels } = require('../config/modelRegistry');
    this.postMessage({
      type: 'modelsUpdated',
      provider: providerId,
      models: getDefaultModels(providerId) || [],
      activeModel: this.chatController ? this.chatController.activeModel : null
    });

    this.getModelsForProvider(providerId).then((models) => {
      if (this.chatController && this.chatController.activeProvider === providerId) {
        this.postMessage({
          type: 'modelsUpdated',
          provider: providerId,
          models,
          activeModel: this.chatController.activeModel
        });
      }
    }).catch(() => {});
  }

  async handleSaveApiKey(providerId, apiKey, options = {}) {
    if (typeof apiKey === 'string' && apiKey.trim().length > 0 && this.secretManager) {
      await this.secretManager.storeApiKey(providerId, apiKey.trim());
    }
    // Reset cooldown, circuit breaker, and health ledger when API key is updated
    if (this.usageTracker) {
      this.usageTracker.clearCooldown(providerId);
    }
    if (this.quotaManager && typeof this.quotaManager.resetCircuitBreakers === 'function') {
      this.quotaManager.resetCircuitBreakers(providerId);
    }
    if (this.providerManager) {
      getSharedHealthMonitor(this.providerManager).recheckProvider(providerId);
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

    if (!options.silentSave) {
      this.postMessage({
        type: 'connectionResult',
        provider: providerId,
        success: true,
        message: shouldActivate
          ? `API Key saved and ${PROVIDER_METADATA[providerId]?.name || providerId} set as active.`
          : `API Key saved for ${PROVIDER_METADATA[providerId]?.name || providerId}.`
      });
    }

    if (!options.skipFetchModels) {
      await this.handleFetchModels(providerId);
    }
    await this.sendProvidersList();
    await this.sendStateUpdate();
    this._updateStatusBar();
  }

  async handleSaveEndpoint(endpoint, options = {}) {
    if (this.usageTracker) {
      this.usageTracker.clearCooldown(PROVIDERS.OLLAMA);
    }
    if (this.quotaManager && typeof this.quotaManager.resetCircuitBreakers === 'function') {
      this.quotaManager.resetCircuitBreakers(PROVIDERS.OLLAMA);
    }
    if (this.providerManager) {
      getSharedHealthMonitor(this.providerManager).recheckProvider(PROVIDERS.OLLAMA);
      const updateData = { endpoint, connectionState: 'configured' };
      if (options.model) {
        updateData.model = options.model;
      }
      if (options.priority !== undefined) {
        updateData.priority = Number(options.priority);
      }
      if (options.selectionMode !== undefined) {
        updateData.selectionMode = options.selectionMode;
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

    if (!options.silentSave) {
      this.postMessage({
        type: 'connectionResult',
        provider: PROVIDERS.OLLAMA,
        success: true,
        message: shouldActivate
          ? `Ollama endpoint updated and set as active.`
          : `Ollama endpoint updated to: ${endpoint}`
      });
    }

    if (!options.skipFetchModels) {
      await this.handleFetchModels(PROVIDERS.OLLAMA);
    }
    await this.sendProvidersList();
    await this.sendStateUpdate();
    this._updateStatusBar();
  }

  async handleTestConnection(providerId, customEndpoint = null, customApiKey = null, options = {}) {
    const meta = PROVIDER_METADATA[providerId] || {};
    const credentialsSaved = Boolean(options && options.credentialsSaved);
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
      let model = null;
      if (this.providerManager) {
        const cfg = await this.providerManager.getProviderConfiguration(providerId);
        if (!endpoint && cfg && cfg.endpoint) endpoint = cfg.endpoint;
        if (cfg && cfg.model) model = cfg.model;
      }
      if (!endpoint && providerId === PROVIDERS.OLLAMA) {
        endpoint = this.chatController ? this.chatController.ollamaEndpoint : 'http://127.0.0.1:11434';
      }

      const providerInstance = ProviderFactory.create(providerId, {
        apiKey,
        endpoint,
        model
      });

      const res = await providerInstance.testConnection();

      if (this.providerManager) {
        await this.providerManager.setProviderConfiguration(providerId, {
          connectionState: res.success ? 'connected' : 'error'
        });
        if (res.success) {
          getSharedHealthMonitor(this.providerManager).recheckProvider(providerId);
        }
      }

      const savedLabel = providerId === PROVIDERS.OLLAMA ? 'Endpoint' : 'API key';
      const displayMessage = credentialsSaved
        ? (res.success
          ? `${savedLabel} saved for ${meta.name || providerId}. ${res.message}`
          : `${savedLabel} saved for ${meta.name || providerId}, but connection test failed: ${res.message}`)
        : res.message;

      this.postMessage({
        type: 'connectionResult',
        provider: providerId,
        success: res.success,
        credentialsSaved,
        message: displayMessage
      });

      await this.sendProvidersList();
      return res;
    } catch (err) {
      if (this.providerManager) {
        this.providerManager.setConnectionState(providerId, 'error');
      }
      const errMsg = err.message || 'Connection test failed.';
      const savedLabel = providerId === PROVIDERS.OLLAMA ? 'Endpoint' : 'API key';
      this.postMessage({
        type: 'connectionResult',
        provider: providerId,
        success: false,
        credentialsSaved,
        message: credentialsSaved
          ? `${savedLabel} saved for ${meta.name || providerId}, but connection test failed: ${errMsg}`
          : errMsg
      });
      await this.sendProvidersList();
      return { success: false, message: errMsg };
    }
  }

  async handleRemoveProvider(providerId) {
    if (!providerId) return;

    if (this.secretManager) {
      await this.secretManager.deleteApiKey(providerId);
    }
    if (this.providerManager) {
      await this.providerManager.removeProvider(providerId);
      getSharedHealthMonitor(this.providerManager).recheckProvider(providerId);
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
    this._updateStatusBar();
  }

  async handleFetchModels(providerId, customApiKey = null, customEndpoint = null, options = {}) {
    let models = [];
    let live = false;
    try {
      let apiKey = customApiKey;
      let endpoint = customEndpoint;
      if (this.providerManager) {
        const cfg = await this.providerManager.getProviderConfiguration(providerId);
        if (!endpoint && cfg && cfg.endpoint) endpoint = cfg.endpoint;
      }
      if (!apiKey && this.secretManager) {
        apiKey = await this.secretManager.getApiKey(providerId);
      }
      const metaRes = typeof ModelDiscovery.fetchModelsWithMeta === 'function'
        ? await ModelDiscovery.fetchModelsWithMeta(providerId, { apiKey, endpoint, forceRefresh: Boolean(options.forceRefresh) })
        : { models: await this.getModelsForProvider(providerId, customApiKey, customEndpoint), live: false };
      models = metaRes.models;
      live = Boolean(metaRes.live);
    } catch (_) {
      models = await this.getModelsForProvider(providerId, customApiKey, customEndpoint);
      live = false;
    }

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
      live,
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
      if (options.selectionMode !== undefined) {
        updateData.selectionMode = options.selectionMode;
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
    this._updateStatusBar();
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
        `Laven Test: ${failedMeta.name} simulated rate limit, but no other configured fallback provider was found. Add a secondary provider from the provider selector to test switching.`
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

  async sendDashboardData(providerFilter, requestId = null) {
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
      requestId,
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

    const cspSource = webview && webview.cspSource ? String(webview.cspSource) : '';
    const cspMeta = cspSource
      ? `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${cspSource} data:; font-src ${cspSource}; style-src ${cspSource} 'unsafe-inline'; script-src ${cspSource};">`
      : '';
    html = html.replace('<!-- LAVEN_CSP_META -->', cspMeta);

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
