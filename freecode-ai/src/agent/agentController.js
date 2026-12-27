'use strict';

/**
 * Agent Controller & Task Orchestrator for Laven (FreeCode AI).
 *
 * Runs sequentially in the extension backend behind the unified Chat interface:
 * Planner -> Investigator -> Developer (patch prep + Chat approval) ->
 * Tester (command + Chat approval) -> Reviewer -> Documentation.
 *
 * Safety & Product Rules:
 * - Never executes unapproved workspace edits or shell commands.
 * - Tracks `planningCompleted` separately from `COMPLETED` (verification required).
 * - Never streams raw internal steps/roles as separate chat messages.
 * - Preserves API keys, SecretStorage, FreeLLMAPI base URL, ModelRouter, and SmartQuotaManager.
 */

const { PROVIDERS, PROVIDER_METADATA } = require('../config/providers');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { getDefaultModelId } = require('../config/modelRegistry');
const { getDefaultModels } = require('../config/modelRegistry');
const { ProviderFactory } = require('../providers/providerFactory');
const { UniversalFailoverService, getRecoveryPolicy } = require('../providers/universalFailoverService');
const { ModelRouter } = require('../router/modelRouter');
const { FallbackManager } = require('../router/fallbackManager');
const {
  AGENT_STATES,
  TERMINAL_STATES,
  PAUSABLE_STATES,
  isValidTransition,
  validateTransition
} = require('./agentStates');
const { Planner } = require('./planner');
const { AGENT_ROLES, RoleRegistry } = require('./roles/agentRoles');
const { AgentToolRegistry, DEFAULT_STAGE_03_POLICY, DEFAULT_STAGE_04_POLICY } = require('./toolRegistry');
const { PermissionManager } = require('./permissionManager');
const { TaskPersistence, CheckpointManager, redactSecretsFromString } = require('./taskPersistence');
const { ExecutionGraph, SUBTASK_STATUS } = require('./executionGraph');
const { WorkspaceContextManager } = require('./workspaceContextManager');
const { ErrorClassifier } = require('./errorClassifier');
const { RecoveryEngine } = require('./recoveryEngine');
const { VerificationEngine } = require('./verificationEngine');
const { TestVerificationEngine } = require('./testing/testVerificationEngine');
const { ReportGenerator } = require('./reportGenerator');
const { fileTools } = require('./tools/fileTools');
const { isValidExecutableCommand } = require('./tools/commandPolicy');
const { terminalTools } = require('./tools/terminalTools');
const { testRunner } = require('./tools/testRunner');
const { LOOP_STATES, planExecutionCommands, runExecutionLoop } = require('./executionLoop');
const { PromptBuilder } = require('../chat/promptBuilder');

const RECOVERABLE_CATEGORIES = new Set([
  'RATE_LIMIT',
  'QUOTA_EXHAUSTED',
  'SERVER_ERROR',
  'NETWORK_ERROR',
  'TIMEOUT',
  'INVALID_API_KEY',
  'PERMISSION_DENIED',
  'MODEL_NOT_FOUND',
  'UNSUPPORTED_MODEL',
  'PROVIDER_UNAVAILABLE',
  'EMPTY_RESPONSE',
  'MALFORMED_RESPONSE',
  'INVALID_RESPONSE',
  'STREAM_INTERRUPTED',
  'CONTEXT_TOO_LARGE',
  'RESPONSE_PARSE_ERROR',
  'EMPTY_PLAN_RESPONSE'
]);

const STAGE_LABELS = Object.freeze({
  planning: 'planning',
  investigation: 'workspace investigation',
  provider_request: 'provider request',
  response_parsing: 'response parsing',
  patch_generation: 'patch generation',
  approval: 'approval',
  file_modification: 'file modification'
});

class AgentController {
  /**
   * @param {object} [deps]
   */
  constructor(deps = {}) {
    if (deps && (typeof deps.plan === 'function' || deps === Planner)) {
      deps = {};
    }

    this.providerManager = deps.providerManager || null;
    this.secretManager = deps.secretManager || null;
    this.usageTracker = deps.usageTracker || null;
    this.quotaManager = deps.quotaManager || null;
    this.context = deps.context || null;
    this.workspaceRoot = deps.workspaceRoot || null;
    this._providerFactory = deps.providerFactory || ProviderFactory;
    this._spawnFn = deps.spawnFn || null;

    this.permissionManager = deps.permissionManager || new PermissionManager({
      storage: this.context ? this.context.globalState : null
    });
    this.modelRouter = deps.modelRouter || new ModelRouter({
      providerManager: this.providerManager,
      secretManager: this.secretManager,
      usageTracker: this.usageTracker
    });
    this.fallbackManager = deps.fallbackManager || new FallbackManager(this.providerManager, this.usageTracker);

    this.persistence = deps.persistence || new TaskPersistence(this.context);
    this.toolRegistry = deps.toolRegistry || AgentToolRegistry.createDefault({
      permissionManager: this.permissionManager,
      stagePolicy: deps.stagePolicy || DEFAULT_STAGE_04_POLICY
    });
    this.roleRegistry = deps.roleRegistry || RoleRegistry.createDefault(Planner);

    this._listeners = new Set();
    this._activeTask = null;
    this._isExecuting = false;
    this._abortController = null;
    this._abortReason = null; // 'pause' | 'cancel' | null
    this._pendingApprovalWait = null; // { approvalId, resolve }
    this._contextManagers = new Map();
    this._inflightRoleCalls = new Map();
    this._pendingFileDiffs = new Map(); // approvalId -> Map(filePath -> { oldContent, newContent, action, linesAdded, linesRemoved })
    this._appliedFileDiffs = new Map(); // taskId -> Map(filePath -> { filePath, action, oldContent, newContent, linesAdded, linesRemoved })
    this._initialized = false;
    this._activeFailoverProvider = null;
  }

  /**
   * Return stored in-memory before/after content for a pending approval or applied task file.
   * Never persisted to globalState.
   */
  getFileDiff(taskId, filePath, approvalId = null) {
    const key = String(filePath || '').replace(/\\/g, '/');
    if (!key) return null;
    if (approvalId && this._pendingFileDiffs.has(approvalId)) {
      const m = this._pendingFileDiffs.get(approvalId);
      if (m.has(key)) return m.get(key);
    }
    if (taskId && this._appliedFileDiffs.has(taskId)) {
      const m = this._appliedFileDiffs.get(taskId);
      if (m.has(key)) return m.get(key);
    }
    return null;
  }

  getAppliedFilesSummary(taskId) {
    if (!taskId || !this._appliedFileDiffs.has(taskId)) return [];
    return Array.from(this._appliedFileDiffs.get(taskId).values()).map(f => ({
      filePath: f.filePath,
      action: f.action,
      linesAdded: f.linesAdded || 0,
      linesRemoved: f.linesRemoved || 0
    }));
  }

  initialize() {
    if (this._initialized) {
      return this.getSnapshot();
    }
    this._initialized = true;

    const tasks = this.persistence.loadTasks();
    const activeId = this.persistence.getActiveTaskId();
    if (activeId) {
      const found = tasks.find(t => t && t.id === activeId);
      if (found) {
        this._activeTask = found;
      }
    }
    if (!this._activeTask && tasks.length > 0) {
      const pausedOrWaiting = tasks.find(
        t => t && (t.status === AGENT_STATES.PAUSED || t.status === AGENT_STATES.WAITING_FOR_APPROVAL)
      );
      if (pausedOrWaiting) {
        this._activeTask = pausedOrWaiting;
      }
    }

    return this.getSnapshot();
  }

  onDidChange(listener) {
    if (typeof listener !== 'function') {
      return { dispose: () => {} };
    }
    this._listeners.add(listener);
    return {
      dispose: () => {
        this._listeners.delete(listener);
      }
    };
  }

  _emit(type, payload = {}) {
    for (const listener of this._listeners) {
      try {
        listener({ type, ...payload });
      } catch (_) {}
    }
  }

  getActiveTask() {
    if (!this._initialized) this.initialize();
    return this._activeTask ? this._cloneSafe(this._activeTask) : null;
  }

  getTaskHistory() {
    if (!this._initialized) this.initialize();
    return this.persistence.loadTasks();
  }

  getSnapshot() {
    if (!this._initialized) this.initialize();
    return {
      activeTask: this._activeTask ? this._cloneSafe(this._activeTask) : null,
      history: this.persistence.loadTasks(),
      roles: this.roleRegistry.list(),
      stageCapabilities: this.toolRegistry.getStageCapabilities(),
      isExecuting: this._isExecuting
    };
  }

  getTerminalPermissionMode() {
    return this.permissionManager && typeof this.permissionManager.getTerminalPermissionMode === 'function'
      ? this.permissionManager.getTerminalPermissionMode()
      : 'manual';
  }

  async setTerminalPermissionMode(mode) {
    if (this.permissionManager && typeof this.permissionManager.setTerminalPermissionMode === 'function') {
      const updated = await this.permissionManager.setTerminalPermissionMode(mode);
      this._emit('permissionModeChanged', { mode: updated });
      return updated;
    }
    return 'manual';
  }

  _cloneSafe(obj) {
    return JSON.parse(JSON.stringify(obj));
  }

  _ensureTaskDefaults(task) {
    if (!task || typeof task !== 'object') return task;
    if (!task.executionSummary || typeof task.executionSummary !== 'object') {
      task.executionSummary = {};
    }
    const defaults = {
      summary: '',
      inspectedFiles: [],
      searchHits: [],
      changesSummary: [],
      filesCreated: [],
      filesModified: [],
      filesDeleted: [],
      proposedFiles: [],
      commandsExecuted: [],
      completedCommands: [],
      providerFailovers: [],
      runningProcesses: [],
      loopIterations: 0,
      testResult: null,
      limitations: [],
      rejectionNote: null,
      combinedDiff: '',
      reportFiles: []
    };
    for (const [k, def] of Object.entries(defaults)) {
      if (task.executionSummary[k] === undefined || task.executionSummary[k] === null) {
        task.executionSummary[k] = Array.isArray(def) ? [] : def;
      }
    }
    if (!Array.isArray(task.timeline)) task.timeline = [];
    if (!task.usage || typeof task.usage !== 'object') {
      task.usage = {
        requests: 0,
        successfulRequests: 0,
        failedRequests: 0,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        isEstimated: false,
        byProvider: {}
      };
    }
    return task;
  }

  transitionTaskState(task, nextState) {
    if (!task) {
      throw new Error('Cannot transition null task.');
    }
    validateTransition(task.status, nextState);
    task.status = nextState;
    task.updatedAt = new Date().toISOString();
    return task;
  }

  _appendEvent(task, { stage = null, role = null, eventType = 'info', message, details = null }) {
    if (!Array.isArray(task.timeline)) {
      task.timeline = [];
    }
    const evt = {
      id: `evt_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      timestamp: new Date().toISOString(),
      stage: stage || task.status,
      role: role !== undefined ? role : task.activeRole,
      eventType,
      message: redactSecretsFromString(String(message || '')),
      details: details ? redactSecretsFromString(String(details)) : null
    };
    task.timeline.push(evt);
    task.updatedAt = evt.timestamp;
    this._emit('taskEvent', { task: this._cloneSafe(task), event: evt });
    return evt;
  }

  getWorkspaceContextManager(workspaceRoot) {
    if (!workspaceRoot) return null;
    const key = path.resolve(workspaceRoot);
    if (!this._contextManagers.has(key)) {
      const storageDir = this.context && this.context.globalStorageUri && this.context.globalStorageUri.fsPath
        ? this.context.globalStorageUri.fsPath
        : null;
      const cacheHash = crypto.createHash('sha256').update(key).digest('hex').slice(0, 16);
      const cacheFile = storageDir
        ? path.join(storageDir, `project-index-${cacheHash}.json`)
        : null;
      this._contextManagers.set(key, new WorkspaceContextManager(key, { cacheFile }));
    }
    return this._contextManagers.get(key);
  }

  getProjectUnderstandingEngine(workspaceRoot) {
    const cm = this.getWorkspaceContextManager(workspaceRoot);
    return cm ? cm.getUnderstandingEngine() : null;
  }

  invalidateWorkspaceFile(filePath) {
    if (!filePath) return;
    for (const cm of this._contextManagers.values()) {
      cm.invalidateFile(filePath);
    }
  }

  handleWorkspaceFileEvents(events = {}) {
    for (const cm of this._contextManagers.values()) {
      for (const p of events.changed || []) cm.invalidateFile(p);
      for (const p of events.created || []) cm.invalidateFile(p);
      for (const p of events.deleted || []) cm.onFileDeleted(p);
      for (const pair of events.renamed || []) {
        if (pair) cm.onFileRenamed(pair.oldPath, pair.newPath);
      }
    }
  }

  setWorkspaceRoot(newRoot) {
    this.workspaceRoot = newRoot || null;
  }

  _emitProgress(task, statusMessage, role = null, stage = null) {
    this._lastStatusMessage = statusMessage || '';
    this._emit('progress', {
      taskId: task ? task.id : null,
      statusMessage,
      stage: stage || (task && task.status) || null,
      role: role || (task && task.activeRole) || null
    });
  }

  async _saveAndBroadcast(task, eventType = 'taskUpdated') {
    CheckpointManager.attachCheckpoint(task, {
      workspaceRoot: task.workspaceRoot || this.workspaceRoot
    });
    await this.persistence.saveTask(task, true);
    this._activeTask = task;
    this._emit(eventType, {
      task: this._cloneSafe(task),
      history: this.persistence.loadTasks()
    });
    return this._cloneSafe(task);
  }

  hasBlockingActiveTask() {
    if (this._isExecuting) return true;
    if (!this._activeTask) return false;
    return !TERMINAL_STATES.has(this._activeTask.status) && this._activeTask.status !== AGENT_STATES.IDLE;
  }

  async _resolveExecutionRoute(options = {}) {
    if (!this.providerManager) {
      const err = new Error('ProviderManager is not initialized.');
      err.code = 'NO_PROVIDER_CONFIGURED';
      throw err;
    }

    const excluded = options.excludedProviders || new Set();
    let candidateId = this._activeFailoverProvider ||
      options.preferredProviderId ||
      await this.providerManager.getValidatedActiveProvider();

    if (!candidateId) {
      const configured = await this.providerManager.getConfiguredProviders();
      candidateId = configured.find(id => !excluded.has(id)) || null;
    }

    if (!candidateId) {
      const err = new Error('No AI provider configured. Open the Providers tab to configure one before running tasks.');
      err.code = 'NO_PROVIDER_CONFIGURED';
      throw err;
    }

    const completionMode = this.quotaManager && typeof this.quotaManager.getCompletionMode === 'function'
      ? this.quotaManager.getCompletionMode()
      : 'hybrid';

    if (completionMode === 'local' && candidateId !== PROVIDERS.OLLAMA) {
      const ollamaConfigured = await this.providerManager.isProviderConfigured(PROVIDERS.OLLAMA);
      if (ollamaConfigured && !excluded.has(PROVIDERS.OLLAMA)) {
        candidateId = PROVIDERS.OLLAMA;
      } else {
        const err = new Error(
          'Local-only mode is enabled, blocking cloud AI requests. Switch to Hybrid/Cloud mode or configure local Ollama.'
        );
        err.code = 'QUOTA_OR_MODE_BLOCKED';
        err.classification = { category: 'QUOTA_EXHAUSTED' };
        throw err;
      }
    }

    if (this.quotaManager && typeof this.quotaManager.getConfig === 'function') {
      if (typeof this.quotaManager._checkDailyReset === 'function') {
        this.quotaManager._checkDailyReset();
      }
      const dailyBudget = this.quotaManager.getConfig('dailyRequestBudget', 500);
      if (this.quotaManager.stats && this.quotaManager.stats.dailyRequestsCount >= dailyBudget) {
        const err = new Error(`Daily request budget reached (${this.quotaManager.stats.dailyRequestsCount}/${dailyBudget}).`);
        err.code = 'QUOTA_EXHAUSTED';
        err.classification = { category: 'QUOTA_EXHAUSTED' };
        throw err;
      }
    }

    const isProviderCooling = (id) => {
      const cd = this.usageTracker ? this.usageTracker.getCooldownInfo(id) : null;
      if (cd && cd.active) return cd;
      if (this.quotaManager && typeof this.quotaManager._getCircuitState === 'function') {
        if (this.quotaManager._getCircuitState(id) === 'OPEN') {
          return { active: true, remainingSeconds: 60, reason: 'Circuit breaker open' };
        }
      }
      return null;
    };

    const cooldown = isProviderCooling(candidateId);
    let fallbackReason = null;

    if (cooldown || excluded.has(candidateId)) {
      if (completionMode === 'local') {
        const err = new Error(`Local provider Ollama is unavailable (${cooldown?.reason || 'cooling down'}).`);
        err.code = 'QUOTA_EXHAUSTED';
        err.classification = { category: 'RATE_LIMIT', retryAfterSeconds: cooldown?.remainingSeconds || 30 };
        throw err;
      }

      const chain = this.fallbackManager ? await this.fallbackManager.getPriorityChain() : [];
      const next = chain.find(item =>
        item.id !== candidateId &&
        !excluded.has(item.id) &&
        !item.isCoolingDown &&
        !isProviderCooling(item.id)
      );

      if (next) {
        const prevName = (PROVIDER_METADATA[candidateId] || {}).name || candidateId;
        fallbackReason = `${prevName} is unavailable (${cooldown ? cooldown.reason : 'failed'}); routed to priority #${next.priority} ${next.name}.`;
        candidateId = next.id;
      } else {
        const err = new Error(
          `Provider "${(PROVIDER_METADATA[candidateId] || {}).name || candidateId}" is cooling down (${cooldown?.remainingSeconds || 60}s remaining) and no eligible fallback provider is available.`
        );
        err.code = 'QUOTA_EXHAUSTED';
        err.classification = { category: 'RATE_LIMIT', retryAfterSeconds: cooldown?.remainingSeconds || 60 };
        throw err;
      }
    }

    const meta = PROVIDER_METADATA[candidateId] || { name: candidateId, requiresApiKey: false };
    let apiKey = null;
    if (meta.requiresApiKey) {
      if (!this.secretManager) {
        const err = new Error('SecretManager is unavailable.');
        err.code = 'MISSING_API_KEY';
        throw err;
      }
      apiKey = await this.secretManager.getApiKey(candidateId);
      if (!apiKey || !apiKey.trim()) {
        const err = new Error(`API key for ${meta.name || candidateId} is not configured.`);
        err.code = 'MISSING_API_KEY';
        err.classification = { category: 'INVALID_API_KEY' };
        throw err;
      }
    }

    const cfg = await this.providerManager.getProviderConfiguration(candidateId);
    let endpoint = cfg.endpoint || meta.defaultEndpoint || meta.baseUrl || null;
    if (candidateId === PROVIDERS.FREELLMAPI && !endpoint) {
      endpoint = 'http://127.0.0.1:31415/v1';
    }

    let routedModel = cfg.model || getDefaultModelId(candidateId) || meta.defaultModel;
    const excludedModels = options.excludedModels || new Set();
    if (excludedModels.has(routedModel)) {
      const alternatives = getDefaultModels(candidateId);
      const fallbackModel = alternatives.find(model => model && model.id && !excludedModels.has(model.id));
      if (fallbackModel) {
        routedModel = fallbackModel.id;
        fallbackReason = fallbackReason
          ? `${fallbackReason} Selected fallback model ${routedModel}.`
          : `Selected fallback model ${routedModel} for ${meta.name || candidateId}.`;
      } else {
        excludedModels.add(routedModel);
      }
    }
    let routingMode = cfg.selectionMode === 'manual' ? 'manual' : 'auto';
    if (this.modelRouter && typeof this.modelRouter.route === 'function') {
      const routeResult = await this.modelRouter.route({
        taskType: 'agent',
        providerId: candidateId,
        model: routedModel
      });
      if (routeResult) {
        if (routeResult.model && !excludedModels.has(routeResult.model) && !excludedModels.has(`${candidateId}:${routeResult.model}`)) {
          routedModel = routeResult.model;
        } else if (candidateId === PROVIDERS.FREELLMAPI && routeResult.model === 'auto:smart' && !excludedModels.has('auto') && !excludedModels.has(`${candidateId}:auto`)) {
          routedModel = 'auto';
        } else if (!routedModel) {
          const alt = getDefaultModels(candidateId).find(m => m && m.id && !excludedModels.has(m.id) && !excludedModels.has(`${candidateId}:${m.id}`));
          if (alt) routedModel = alt.id;
        }
        routingMode = routeResult.mode || routingMode;
      }
    }

    const providerInstance = this._providerFactory.create(candidateId, {
      apiKey,
      model: routedModel,
      endpoint
    });

    return {
      providerId: candidateId,
      providerName: meta.name || candidateId,
      model: routedModel,
      routingMode,
      endpoint,
      providerInstance,
      fallbackReason
    };
  }

  _recordTaskUsageStart(task, providerId, estimatedTokens) {
    if (!task.usage) {
      task.usage = {
        requests: 0,
        successfulRequests: 0,
        failedRequests: 0,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        isEstimated: true,
        byProvider: {}
      };
    }
    task.usage.requests += 1;
    if (!task.usage.byProvider[providerId]) {
      task.usage.byProvider[providerId] = {
        requests: 0,
        successfulRequests: 0,
        failedRequests: 0,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        isEstimated: true
      };
    }
    task.usage.byProvider[providerId].requests += 1;
    task.usage.lastUpdated = new Date().toISOString();
    task.usage.lastEstimatedPromptTokens = estimatedTokens || 0;
  }

  _recordTaskUsageSuccess(task, providerId, usage = {}) {
    const pTok = usage.promptTokens || 0;
    const cTok = usage.completionTokens || 0;
    const tTok = usage.totalTokens || (pTok + cTok);
    const isEst = Boolean(usage.isEstimated);

    task.usage.successfulRequests += 1;
    task.usage.promptTokens += pTok;
    task.usage.completionTokens += cTok;
    task.usage.totalTokens += tTok;
    task.usage.isEstimated = task.usage.totalTokens === 0 ? true : isEst;

    const pEntry = task.usage.byProvider[providerId];
    if (pEntry) {
      pEntry.successfulRequests += 1;
      pEntry.promptTokens += pTok;
      pEntry.completionTokens += cTok;
      pEntry.totalTokens += tTok;
      pEntry.isEstimated = isEst;
    }
  }

  _recordTaskUsageFailure(task, providerId) {
    task.usage.failedRequests += 1;
    const pEntry = task.usage.byProvider[providerId];
    if (pEntry) {
      pEntry.failedRequests += 1;
    }
  }

  /**
   * Execute an AI role call sequentially with quota check, AbortController, and 1 bounded fallback on recoverable errors.
   */
  async _invokeRoleWithProvider(task, roleInstance, roleContext, options = {}) {
    const failureHash = roleContext && roleContext.lastFailureOutput
      ? crypto.createHash('sha256').update(String(roleContext.lastFailureOutput)).digest('hex').slice(0, 12)
      : '';
    const createdCount = roleContext && Array.isArray(roleContext.createdFiles)
      ? roleContext.createdFiles.length
      : 0;
    const requestSig = crypto
      .createHash('sha256')
      .update(`${task.id}:${roleInstance.roleName}:${JSON.stringify({
        goal: roleContext && roleContext.goal,
        failureHash,
        createdCount,
        iteration: options.dedupeEpoch || 0
      })}`)
      .digest('hex')
      .slice(0, 16);

    if (options.dedupe === false) {
      return await this._invokeRoleWithProviderInternal(task, roleInstance, roleContext, options);
    }

    if (this._inflightRoleCalls.has(requestSig)) {
      return await this._inflightRoleCalls.get(requestSig);
    }

    const callPromise = this._invokeRoleWithProviderInternal(task, roleInstance, roleContext, options);
    this._inflightRoleCalls.set(requestSig, callPromise);
    try {
      return await callPromise;
    } finally {
      this._inflightRoleCalls.delete(requestSig);
    }
  }

  async _invokeRoleWithProviderInternal(task, roleInstance, roleContext, options = {}) {
    const taskExcludedProviders = task._excludedProviders instanceof Set
      ? task._excludedProviders
      : (task._excludedProviders = new Set());
    const taskExcludedModels = task._excludedModels instanceof Set
      ? task._excludedModels
      : (task._excludedModels = new Set());

    const excludedProviders = new Set(taskExcludedProviders);
    const excludedModels = new Set(taskExcludedModels);
    const sameProviderAttempts = new Map();
    const maxSameProviderModels = Number.isFinite(options.maxSameProviderModels) ? options.maxSameProviderModels : 2;
    const attemptFailures = [];
    let freeLlmSmartDowngraded = false;
    let lastProviderId = null;
    let lastParseError = null;
    let attempt = 0;
    let maxAttempts = options.autoFallback === false ? 1 : 3;
    let priorityChain = [];
    if (options.autoFallback !== false && this.fallbackManager && typeof this.fallbackManager.getPriorityChain === 'function') {
      try {
        const chain = await this.fallbackManager.getPriorityChain();
        if (Array.isArray(chain) && chain.length > 0) {
          priorityChain = chain;
          maxAttempts = Math.min(Math.max(chain.length * 3, 4), 12);
        }
      } catch (_) {}
    }

    const defaultStageForRole = (roleName) => {
      if (roleName === AGENT_ROLES.PLANNER) return 'planning';
      if (roleName === AGENT_ROLES.INVESTIGATOR) return 'investigation';
      return 'provider_request';
    };

    const isInterrupted = () => (
      this._abortReason === 'pause' ||
      this._abortReason === 'cancel' ||
      task.status === AGENT_STATES.PAUSED ||
      task.status === AGENT_STATES.CANCELLED
    );

    const roleStartedAt = Date.now();
    const roleBudgetMs = Number.isFinite(options.roleBudgetMs) ? options.roleBudgetMs : 60000;

    while (attempt < maxAttempts) {
      if (attempt > 0 && (Date.now() - roleStartedAt) >= roleBudgetMs) {
        break;
      }
      attempt += 1;
      if (isInterrupted()) {
        return { interrupted: true };
      }

      let route;
      try {
        route = await this._resolveExecutionRoute({
          preferredProviderId: attempt === 1
            ? options.providerId
            : (lastProviderId && !excludedProviders.has(lastProviderId)
              ? lastProviderId
              : (freeLlmSmartDowngraded && !excludedProviders.has(PROVIDERS.FREELLMAPI) ? PROVIDERS.FREELLMAPI : null)),
          excludedProviders,
          excludedModels
        });
        if (freeLlmSmartDowngraded && route.providerId === PROVIDERS.FREELLMAPI && (!route.model || route.model === 'auto:smart')) {
          route.model = 'auto';
          if (route.providerInstance) route.providerInstance.model = 'auto';
        }
      } catch (routeErr) {
        if (lastParseError && attemptFailures.length <= 1) {
          if (lastParseError.code === 'RESPONSE_PARSE_ERROR' || lastParseError.code === 'EMPTY_PLAN_RESPONSE') {
            lastParseError.classification = { category: lastParseError.code, message: lastParseError.message };
          }
          throw lastParseError;
        }
        if (!routeErr.stage) routeErr.stage = defaultStageForRole(roleInstance.roleName);
        if (attemptFailures.length > 0) {
          routeErr.attemptFailures = attemptFailures;
        }
        throw routeErr;
      }

      if (isInterrupted()) {
        return { interrupted: true };
      }

      task.provider = route.providerId;
      task.providerName = route.providerName;
      task.model = route.model;
      task.routingMode = route.routingMode;
      task.endpoint = route.endpoint || null;
      lastProviderId = route.providerId;

      if (route.fallbackReason) {
        if (!Array.isArray(task.executionSummary.providerFailovers)) {
          task.executionSummary.providerFailovers = [];
        }
        task.executionSummary.providerFailovers.push({
          toProvider: route.providerId,
          toProviderName: route.providerName,
          reason: route.fallbackReason,
          role: roleInstance.roleName,
          timestamp: new Date().toISOString()
        });
        this._appendEvent(task, {
          role: roleInstance.roleName,
          eventType: 'fallback',
          message: route.fallbackReason
        });
      }

      this._abortController = new AbortController();
      const estPromptTokens = PromptBuilder.estimateTokenCount(task.goal) + 120;
      this._recordTaskUsageStart(task, route.providerId, estPromptTokens);
      if (this.usageTracker) {
        await this.usageTracker.recordRequestStart(route.providerId, route.model, {
          estimatedTokens: estPromptTokens
        });
      }

      if (isInterrupted()) {
        return { interrupted: true };
      }

      const hasFallbackRoute =
        (route.providerId === PROVIDERS.FREELLMAPI && route.model === 'auto:smart' && !freeLlmSmartDowngraded) ||
        priorityChain.some(item => item && item.id && item.id !== route.providerId && !excludedProviders.has(item.id) && !item.isCoolingDown);

      const remainingRoleMs = Math.max(1500, roleBudgetMs - (Date.now() - roleStartedAt));
      const baseAttemptTimeoutMs = Number.isFinite(options.roleTimeoutMs)
        ? options.roleTimeoutMs
        : (route.providerId === PROVIDERS.OLLAMA ? 30000 : 20000);
      const attemptTimeoutMs = Math.max(1500, Math.min(baseAttemptTimeoutMs, remainingRoleMs));

      this._emitProgress(
        task,
        `Asking ${route.providerName}${route.model ? ` (${route.model})` : ''}...`,
        roleInstance.roleName,
        task.status
      );

      try {
        const result = await roleInstance.execute(roleContext, {
          providerInstance: route.providerInstance,
          model: route.model,
          signal: this._abortController.signal,
          allowParseRetry: !hasFallbackRoute,
          timeoutMs: attemptTimeoutMs,
          projectEngine: options.projectEngine || null
        });

        if (this._abortReason === 'pause' || task.status === AGENT_STATES.PAUSED) {
          this._recordTaskUsageSuccess(task, route.providerId, result.usage);
          return { interrupted: true };
        }
        if (this._abortReason === 'cancel' || task.status === AGENT_STATES.CANCELLED) {
          return { interrupted: true };
        }

        if (this.quotaManager) {
          await this.quotaManager.recordSuccess(route.providerId, route.model, result.usage);
        } else if (this.usageTracker) {
          await this.usageTracker.recordSuccess(route.providerId, route.model, result.usage);
        }
        if (this.providerManager) {
          this.providerManager.setConnectionState(route.providerId, 'connected');
        }
        this._recordTaskUsageSuccess(task, route.providerId, result.usage);

        return { interrupted: false, result, route };
      } catch (err) {
        if (this._abortReason === 'pause' || task.status === AGENT_STATES.PAUSED || this._abortReason === 'cancel' || task.status === AGENT_STATES.CANCELLED) {
          return { interrupted: true };
        }

        const isPatchGenError =
          err.stage === 'patch_generation' ||
          err.code === 'MISSING_PATCH_PROPERTY' ||
          err.code === 'AMBIGUOUS_EXPECTED_TEXT' ||
          err.code === 'FILE_NOT_FOUND' ||
          err.code === 'PATH_OUTSIDE_WORKSPACE';

        const isResponseParseError =
          err.stage === 'response_parsing' ||
          err.code === 'RESPONSE_PARSE_ERROR' ||
          err.code === 'INVALID_PATCH_JSON' ||
          err.code === 'EMPTY_PLAN_RESPONSE' ||
          err.code === 'EMPTY_RESPONSE' ||
          err.code === 'MALFORMED_RESPONSE' ||
          err.code === 'INVALID_RESPONSE' ||
          err.code === 'STREAM_INTERRUPTED';

        if (isPatchGenError && !isResponseParseError) {
          if (err.usage) {
            this._recordTaskUsageSuccess(task, route.providerId, err.usage);
          }
          err.stage = err.stage || 'patch_generation';
          err.providerId = route.providerId;
          err.providerName = route.providerName;
          err.model = route.model;
          throw err;
        }

        if (isResponseParseError) {
          if (err.usage) {
            this._recordTaskUsageSuccess(task, route.providerId, err.usage);
          }
          err.stage = err.stage || 'response_parsing';
          err.providerId = route.providerId;
          err.providerName = route.providerName;
          err.model = route.model;
          lastParseError = err;
          if (!err.code) err.code = 'MALFORMED_RESPONSE';
        }

        const failoverSvc = new UniversalFailoverService({
          providerManager: this.providerManager,
          secretManager: this.secretManager,
          usageTracker: this.usageTracker,
          quotaManager: this.quotaManager,
          fallbackManager: this.fallbackManager,
          providerFactory: this._providerFactory
        });

        let classification = { category: 'UNKNOWN', retryAfterSeconds: null, message: err.message };
        const isLocalParseDefect = err.code === 'RESPONSE_PARSE_ERROR' || err.code === 'EMPTY_PLAN_RESPONSE';
        if (isLocalParseDefect) {
          classification = failoverSvc.classify(err, err.headers || null);
        } else if (this.quotaManager) {
          classification = await this.quotaManager.recordFailure(route.providerId, route.model, err, err.headers || null);
        } else if (this.usageTracker) {
          classification = await this.usageTracker.recordFailure(route.providerId, route.model, err, err.headers || null);
        } else {
          classification = failoverSvc.classify(err, err.headers || null);
        }
        if (this.providerManager && ['INVALID_API_KEY', 'PERMISSION_DENIED', 'NETWORK_ERROR', 'SERVER_ERROR'].includes(classification.category)) {
          this.providerManager.setConnectionState(route.providerId, 'error');
        }
        this._recordTaskUsageFailure(task, route.providerId);
        const structuredError = ErrorClassifier.classify(err, {
          source: 'provider',
          providerId: route.providerId,
          headers: err && err.headers
        });
        CheckpointManager.recordProviderFailure(task, {
          providerId: route.providerId,
          model: route.model,
          category: structuredError.category,
          retryAfterSeconds: structuredError.retryAfterSeconds,
          message: structuredError.originalError
        });

        if (
          route.providerId === PROVIDERS.FREELLMAPI &&
          route.model === 'auto:smart' &&
          (classification.category === 'TIMEOUT' || isResponseParseError) &&
          !freeLlmSmartDowngraded
        ) {
          freeLlmSmartDowngraded = true;
          excludedModels.add(route.model);
          excludedModels.add(`${route.providerId}:${route.model}`);
          maxAttempts += 1;
          this._appendEvent(task, {
            role: roleInstance.roleName,
            eventType: 'provider_retry',
            message: `FreeLLMAPI (auto:smart) failed (${classification.category}). Switching to FreeLLMAPI (auto).`
          });
          continue;
        }

        excludedModels.add(route.model);
        excludedModels.add(`${route.providerId}:${route.model}`);
        taskExcludedModels.add(`${route.providerId}:${route.model}`);
        const providerAttemptCount = (sameProviderAttempts.get(route.providerId) || 0) + 1;
        sameProviderAttempts.set(route.providerId, providerAttemptCount);

        const policy = getRecoveryPolicy(classification.category);
        const sameProviderAlternative = providerAttemptCount < maxSameProviderModels
          ? getDefaultModels(route.providerId).find(model => model && model.id && !excludedModels.has(model.id) && !excludedModels.has(`${route.providerId}:${model.id}`))
          : null;

        if (policy.excludeProvider || !sameProviderAlternative) {
          excludedProviders.add(route.providerId);
          if (classification.category === 'INVALID_API_KEY' || classification.category === 'PERMISSION_DENIED') {
            taskExcludedProviders.add(route.providerId);
          }
        }
        err.classification = err.classification || classification;
        err.stage = isResponseParseError ? 'response_parsing' : (err.stage || defaultStageForRole(roleInstance.roleName));
        err.providerId = route.providerId;
        err.providerName = route.providerName;
        err.model = route.model;

        attemptFailures.push({
          providerId: route.providerId,
          providerName: route.providerName,
          model: route.model,
          category: classification.category,
          rawMessage: redactSecretsFromString(err.message || '')
        });
        err.attemptFailures = attemptFailures;

        const isRecoverable = RECOVERABLE_CATEGORIES.has(classification.category) || policy.recoverable;
        if (attempt < maxAttempts && isRecoverable && sameProviderAlternative && !policy.excludeProvider) {
          this._appendEvent(task, {
            role: roleInstance.roleName,
            eventType: 'provider_retry',
            message: `${route.providerName} model "${route.model}" failed (${classification.category}). Switching to model "${sameProviderAlternative.id}".`
          });
          continue;
        }
        if (attempt < maxAttempts && isRecoverable && this.fallbackManager) {
          const nextCandidates = await failoverSvc.getCandidates(route.providerId, route.model, {
            excludedProviders,
            excludedModels,
            skipDiscovery: true
          });
          const next = nextCandidates.find(c => c.providerId !== route.providerId) || nextCandidates[0] || null;
          if (next) {
            // Keep failover task-scoped instead of mutating the user's global active provider
            if (next.providerId !== route.providerId) {
              this._activeFailoverProvider = next.providerId;
            }
            if (!Array.isArray(task.executionSummary.providerFailovers)) {
              task.executionSummary.providerFailovers = [];
            }
            task.executionSummary.providerFailovers.push({
              fromProvider: route.providerId,
              fromProviderName: route.providerName,
              fromModel: route.model,
              toProvider: next.providerId,
              toProviderName: next.providerName,
              toModel: next.model,
              reason: classification.category,
              role: roleInstance.roleName,
              timestamp: new Date().toISOString()
            });
            this._appendEvent(task, {
              role: roleInstance.roleName,
              eventType: 'provider_retry',
              message: `${route.providerName} (${route.model}) failed (${classification.category}). Switching to ${next.providerName} (${next.model}).`
            });
            this._emitProgress(
              task,
              `Switching from ${route.providerName} to ${next.providerName}${next.model ? ` (${next.model})` : ''}...`,
              roleInstance.roleName,
              task.status
            );
            continue;
          }
        }

        if (classification.category === 'RATE_LIMIT' && this.quotaManager && typeof this.quotaManager.notifyRateLimitAndPromptSwitch === 'function') {
          this.quotaManager.notifyRateLimitAndPromptSwitch(route.providerId, classification).catch(() => {});
        }

        if (err.code === 'RESPONSE_PARSE_ERROR' || err.code === 'EMPTY_PLAN_RESPONSE') {
          err.classification = { category: err.code, message: err.message };
        }
        throw err;
      }
    }
    const exhaustedErr = new Error('All configured AI provider attempts failed.');
    exhaustedErr.attemptFailures = attemptFailures;
    exhaustedErr.stage = defaultStageForRole(roleInstance.roleName);
    throw exhaustedErr;
  }

  /**
   * Pause workflow at WAITING_FOR_APPROVAL until Chat UI submits Approve/Reject/Allow/Deny/Cancel.
   */
  async _requestApproval(task, approvalPayload) {
    if (task.status !== AGENT_STATES.WAITING_FOR_APPROVAL) {
      this.transitionTaskState(task, AGENT_STATES.WAITING_FOR_APPROVAL);
    }
    task.pendingApproval = approvalPayload;
    this._appendEvent(task, {
      stage: AGENT_STATES.WAITING_FOR_APPROVAL,
      eventType: 'approval_required',
      message: approvalPayload.title || 'Waiting for user approval.'
    });

    await this.persistence.saveTask(task, true);
    this._activeTask = task;
    this._emit('approvalRequired', {
      task: this._cloneSafe(task),
      approval: this._cloneSafe(approvalPayload),
      history: this.persistence.loadTasks()
    });

    return await new Promise((resolve) => {
      this._pendingApprovalWait = {
        approvalId: approvalPayload.approvalId,
        resolve
      };
    });
  }

  /**
   * Called by ChatProvider when the user clicks Approve / Reject / Allow Once / Deny in Chat.
   */
  async submitApprovalDecision(approvalId, decision, taskId = null) {
    if (!this._initialized) this.initialize();
    const task = this._activeTask;
    if (!task || !task.pendingApproval) {
      const err = new Error('No pending approval request exists.');
      err.code = 'NO_PENDING_APPROVAL';
      throw err;
    }

    const pending = task.pendingApproval;
    if (taskId && pending.taskId && pending.taskId !== taskId) {
      const err = new Error('Approval request belongs to an older task.');
      err.code = 'APPROVAL_TASK_MISMATCH';
      throw err;
    }
    if (approvalId && pending.approvalId !== approvalId) {
      const err = new Error('Approval request ID mismatch.');
      err.code = 'APPROVAL_MISMATCH';
      throw err;
    }

    if (pending.kind === 'file_edit') {
      if (decision === 'approve') {
        this.permissionManager.grantFileApproval(task.id, pending.patchId);
        task.approvalStatus = 'APPROVED';
      } else {
        this.permissionManager.rejectFileApproval(task.id, pending.patchId);
        task.approvalStatus = 'REJECTED';
      }
    } else if (pending.kind === 'terminal') {
      const cmdDecision = (decision === 'allow_once' || decision === 'allow_task') ? decision : 'deny';
      this.permissionManager.recordCommandDecision(task.id, pending.approvalId, pending.command, cmdDecision);
    }

    task.pendingApproval = null;
    if (pending.approvalId && this._pendingFileDiffs.has(pending.approvalId)) {
      this._pendingFileDiffs.delete(pending.approvalId);
    }
    await this.persistence.saveTask(task, true);
    this._emit('approvalCleared', {
      task: this._cloneSafe(task),
      approvalId: pending.approvalId,
      decision
    });

    if (this._pendingApprovalWait && this._pendingApprovalWait.approvalId === pending.approvalId) {
      const resolver = this._pendingApprovalWait.resolve;
      this._pendingApprovalWait = null;
      resolver({ decision, approval: pending });
    }

    return this._cloneSafe(task);
  }

  /**
   * Create and run a Coding Agent task cleanly behind the Chat UI.
   * @param {string} goal
   * @param {object} [options]
   */
  async startTask(goal, options = {}) {
    if (!this._initialized) this.initialize();
    this._activeFailoverProvider = null;

    const trimmedGoal = redactSecretsFromString((goal || '').trim());
    if (!trimmedGoal) {
      const err = new Error('Please describe a task before starting Laven.');
      err.code = 'EMPTY_TASK_GOAL';
      throw err;
    }

    if (this.hasBlockingActiveTask()) {
      const activeStatus = this._activeTask ? this._activeTask.status : 'RUNNING';
      const err = new Error(
        `A task is already active (${activeStatus}). Respond to the pending prompt or cancel it before starting another.`
      );
      err.code = 'DUPLICATE_TASK';
      throw err;
    }

    if (this._abortController) {
      try {
        this._abortController.abort();
      } catch (_) {}
      this._abortController = null;
    }

    this._isExecuting = true;
    this._abortReason = null;
    const taskStartedAt = Date.now();

    const effectiveWorkspaceRoot = options.workspaceRoot !== undefined ? options.workspaceRoot : this.workspaceRoot;
    const now = new Date().toISOString();
    const initialProviderId = options.providerId || (this.providerManager ? this.providerManager.getActiveProvider() : null);
    let initialModel = null;
    if (initialProviderId && this.providerManager) {
      try {
        const cfg = await this.providerManager.getProviderConfiguration(initialProviderId);
        initialModel = cfg.selectionMode !== 'manual' && initialProviderId === PROVIDERS.FREELLMAPI
          ? 'auto:smart'
          : cfg.model;
      } catch (_) {}
    }

    const task = {
      id: `task_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      goal: trimmedGoal,
      originalGoal: redactSecretsFromString((options.originalGoal || goal || '').trim()) || trimmedGoal,
      title: Planner.deriveTitle(trimmedGoal),
      status: AGENT_STATES.IDLE,
      pausedFromState: null,
      activeRole: null,
      planningCompleted: false,
      investigationCompleted: false,
      investigationOnly: Boolean(options.investigationOnly || options.planOnly),
      executionCompleted: false,
      verificationSatisfied: false,
      workspaceRoot: effectiveWorkspaceRoot || null,
      provider: initialProviderId || null,
      providerName: initialProviderId ? ((PROVIDER_METADATA[initialProviderId] || {}).name || initialProviderId) : 'Unconfigured',
      model: initialModel || null,
      routingMode: 'auto',
      endpoint: null,
      plan: null,
      conversationId: options.conversationId || null,
      investigationSummary: options.previousInvestigation?.summary || '',
      investigationContext: options.previousInvestigation || null,
      proposedPatchId: null,
      approvalStatus: 'NONE',
      applicationStatus: 'NOT_APPLIED',
      pendingApproval: null,
      executionSummary: {
        summary: '',
        changesSummary: [],
        filesCreated: [],
        filesModified: [],
        filesDeleted: [],
        proposedFiles: [],
        commandsExecuted: [],
        testResult: null,
        limitations: [],
        rejectionNote: null,
        combinedDiff: '',
        reportFiles: []
      },
      finalMessage: null,
      error: null,
      errorCategory: null,
      timeline: [],
      usage: {
        requests: 0,
        successfulRequests: 0,
        failedRequests: 0,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        isEstimated: false,
        byProvider: {}
      },
      createdAt: now,
      updatedAt: now
    };

    this._activeTask = task;

    try {
      this.transitionTaskState(task, AGENT_STATES.PLANNING);
      task.activeRole = AGENT_ROLES.PLANNER;
      this._appendEvent(task, {
        stage: AGENT_STATES.PLANNING,
        role: AGENT_ROLES.PLANNER,
        eventType: 'understanding',
        message: 'Understanding the task.'
      });
      await this._saveAndBroadcast(task);

      return await this._executePipeline(task, {
        ...options,
        workspaceRoot: effectiveWorkspaceRoot
      });
    } finally {
      if (task && task.usage) {
        task.usage.elapsedMs = Date.now() - taskStartedAt;
      }
      this._isExecuting = false;
      this._abortController = null;
      this._pendingApprovalWait = null;
    }
  }

  _shouldUsePlannerLlm(task, options = {}) {
    if (options.planOnly === true || !task.workspaceRoot) return true;
    if (options.usePlanner === true) return true;
    if (options.previousInvestigation) return false;
    if (options.investigationOnly === true || task.investigationOnly === true) return true;
    const goal = String(task.originalGoal || task.goal || '');
    const isComplexArchitectureTask = /\b(?:build\s+(?:a|an)\s+|create\s+(?:a|an)\s+.*\b(?:app|project|system|module|feature|service|dashboard)\b|architect|redesign|migrate|multi[- ]?file|refactor\s+(?:the\s+)?(?:entire|whole))\b/i.test(goal);
    return isComplexArchitectureTask;
  }

  _buildDeterministicPlan(task, options = {}) {
    const goal = String(task.originalGoal || task.goal || '').trim();
    const prevFiles = options.previousInvestigation && Array.isArray(options.previousInvestigation.inspectedFiles)
      ? options.previousInvestigation.inspectedFiles
      : [];
    const normalizedGoalForFiles = goal.replace(/@((?:[\w.-]+[\\/])*[\w.-]+\.(?:py|js|jsx|mjs|cjs|ts|tsx|json|html|css|scss|md|txt|yaml|yml))/gi, '$1');
    const fileMatches = normalizedGoalForFiles.match(/\b[\w./-]+\.(?:py|js|jsx|mjs|cjs|ts|tsx|json|html|css|scss|md|txt|yaml|yml)\b/gi) || [];
    const targetFiles = [...new Set([...fileMatches, ...prevFiles])].slice(0, 6);
    const isReadOnly = Boolean(options.investigationOnly || task.investigationOnly);
    const wantsModification = !isReadOnly && (
      Boolean(options.previousInvestigation) ||
      /\b(?:fix|repair|modify|edit|patch|implement|update|correct|refactor|add|create|creat|write|wite|wright|develop|develope|build|save|put|paste|insert|place|remove|delete|apply|pply|aply|change|propose\s+(?:a\s+)?fix)\b/i.test(goal)
    );
    return {
      title: Planner.deriveTitle(goal),
      summary: isReadOnly
        ? `Inspect workspace files for: ${Planner.deriveTitle(goal)}`
        : (wantsModification
          ? `Prepare minimal targeted fix for: ${Planner.deriveTitle(goal)}`
          : `Execute and verify task: ${Planner.deriveTitle(goal)}`),
      nextStage: AGENT_STATES.INVESTIGATING,
      shouldModify: wantsModification,
      shouldRunTests: false,
      runTestsFirst: false,
      suggestedCommand: null,
      targetFiles,
      requiredWork: isReadOnly
        ? ['Inspect relevant workspace files', 'Summarize findings']
        : ['Inspect target file', 'Generate minimal patch', 'Await approval'],
      steps: [
        {
          id: 'step_1',
          stepNumber: 1,
          title: 'Inspect relevant files',
          role: 'Investigator',
          description: 'Read target files and gather context.',
          status: 'pending'
        },
        ...(!isReadOnly ? [{
          id: 'step_2',
          stepNumber: 2,
          title: 'Prepare minimal patch',
          role: 'Developer',
          description: 'Generate targeted edit and validate syntax.',
          status: 'pending'
        }] : [])
      ],
      approvalNotes: 'User approval required before workspace edits.'
    };
  }

  /**
   * Core sequential backend orchestration pipeline:
   * Planner -> Investigator -> (optional diagnostic run) -> Developer (+ File Approval) ->
   * Tester (+ Terminal Approval) -> (bounded repair loop) -> Reviewer -> Documentation.
   */
  async _executePipeline(task, options = {}) {
    this._ensureTaskDefaults(task);
    const workspaceRoot = options.workspaceRoot !== undefined ? options.workspaceRoot : task.workspaceRoot;
    const investigationOnly = options.investigationOnly === true || task.investigationOnly === true;
    const contextManager = workspaceRoot ? this.getWorkspaceContextManager(workspaceRoot) : null;
    const recoveryEngine = new RecoveryEngine(options.budget || {});
    const initialModeVersion = this.permissionManager ? (this.permissionManager.modeVersion || 0) : 0;
    const needsPlannerLlm = (!task.planningCompleted || !task.plan)
      ? this._shouldUsePlannerLlm(task, options)
      : true;
    let workspaceSnapshot = null;
    if (contextManager && (needsPlannerLlm || investigationOnly)) {
      try {
        workspaceSnapshot = contextManager.refresh();
      } catch (_) {}
    }

    // ------------------------------------------------------------------
    // 1. PLANNER ROLE (Skipped for simple bug fixes & follow-ups)
    // ------------------------------------------------------------------
    if (!task.planningCompleted || !task.plan) {
      this._emitProgress(task, 'Planning implementation...', AGENT_ROLES.PLANNER, AGENT_STATES.PLANNING);
      if (!needsPlannerLlm) {
        task.plan = this._buildDeterministicPlan(task, options);
        task.executionGraph = ExecutionGraph.fromPlan(task.plan).toJSON();
        task.title = task.plan.title || task.title;
        task.planningCompleted = true;
        task.usage.strategy = 'fast_path';
        this._appendEvent(task, {
          stage: AGENT_STATES.PLANNING,
          role: AGENT_ROLES.PLANNER,
          eventType: 'identifying_work',
          message: 'Fast-path plan prepared (0 LLM calls).',
          details: `${task.plan.steps.length} step(s).`
        });
      } else {
        task.usage.strategy = 'planned';
        const workspaceScan = workspaceSnapshot || (workspaceRoot ? fileTools.scanWorkspace(workspaceRoot, { maxEntries: 50 }) : null);
        let planOutcome;
        try {
          planOutcome = await this._invokeRoleWithProvider(
            task,
            this.roleRegistry.get(AGENT_ROLES.PLANNER),
            { goal: task.goal, workspaceScan, workspaceContext: workspaceSnapshot },
            options
          );
        } catch (err) {
          return await this._failTask(task, err);
        }

        if (planOutcome.interrupted) {
          return await this._saveAndBroadcast(task);
        }

        task.title = planOutcome.result.plan.title || task.title;
        task.plan = planOutcome.result.plan;
        task.executionGraph = task.plan.executionGraph || ExecutionGraph.fromPlan(task.plan).toJSON();
        task.planningCompleted = true;

        this._appendEvent(task, {
          stage: AGENT_STATES.PLANNING,
          role: AGENT_ROLES.PLANNER,
          eventType: 'identifying_work',
          message: 'Plan prepared.',
          details: `${task.plan.steps.length} planned step(s).`
        });

        // Stage 01 / Plan-only boundary OR missing workspace:
        // Planning completion MUST NEVER be confused with overall task COMPLETED!
        if (options.planOnly === true || !workspaceRoot) {
          this.transitionTaskState(task, AGENT_STATES.WAITING_FOR_APPROVAL);
          task.executionCompleted = false;
          task.verificationSatisfied = false;
          task.executionSummary.limitations.push('Plan prepared. Workspace investigation and implementation are not yet completed.');
          task.finalMessage = ReportGenerator.formatChatResponse(task);
          this._appendEvent(task, {
            stage: AGENT_STATES.WAITING_FOR_APPROVAL,
            role: AGENT_ROLES.PLANNER,
            eventType: 'waiting_for_approval',
            message: 'Plan prepared. Workspace investigation and implementation are not yet completed.'
          });
          return await this._saveAndBroadcast(task);
        }
      }
    }

    // ------------------------------------------------------------------
    // 2. INVESTIGATOR ROLE (Bounded workspace reading, 0 extra LLM calls)
    // ------------------------------------------------------------------
    if (task.status !== AGENT_STATES.INVESTIGATING && isValidTransition(task.status, AGENT_STATES.INVESTIGATING)) {
      this.transitionTaskState(task, AGENT_STATES.INVESTIGATING);
    } else if (task.status !== AGENT_STATES.INVESTIGATING && task.status === AGENT_STATES.REVIEWING) {
      this.transitionTaskState(task, AGENT_STATES.EDITING);
    }
    task.activeRole = AGENT_ROLES.INVESTIGATOR;
    this._emitProgress(task, 'Investigating workspace...', AGENT_ROLES.INVESTIGATOR, AGENT_STATES.INVESTIGATING);
    this._appendEvent(task, {
      stage: AGENT_STATES.INVESTIGATING,
      role: AGENT_ROLES.INVESTIGATOR,
      eventType: 'investigating',
      message: 'Investigating workspace files.'
    });
    await this._saveAndBroadcast(task);

    let investigation;
    try {
      if (!investigationOnly && options.previousInvestigation) {
        const previous = options.previousInvestigation;
        const inspectedFiles = (previous.inspectedFiles || []).map((filePath) => {
          try {
            return fileTools.readWorkspaceFile(workspaceRoot, filePath, { maxBytes: 8000 });
          } catch (_) {
            return null;
          }
        }).filter(Boolean);
        investigation = {
          workspaceRoot,
          files: previous.relevantFiles || previous.inspectedFiles || [],
          directories: [],
          packageJson: null,
          inspectedFiles,
          searchHits: previous.searchHits || [],
          summary: previous.summary || '',
          testDiscovery: testRunner.detectTestCommand(workspaceRoot)
        };
      } else {
      const investigator = this.roleRegistry.get(AGENT_ROLES.INVESTIGATOR);
      const projectEngine = contextManager ? contextManager.getUnderstandingEngine() : null;
      const investigationContext = {
        goal: task.goal,
        plan: task.plan,
        workspaceRoot,
        workspaceRoots: options.workspaceRoots || (workspaceRoot ? [workspaceRoot] : [])
      };
      if (investigationOnly && workspaceRoot) {
        const outcome = await this._invokeRoleWithProvider(
          task,
          investigator,
          investigationContext,
          { ...options, projectEngine }
        );
        if (outcome.interrupted) {
          return await this._saveAndBroadcast(task);
        }
        investigation = outcome.result;
      } else {
        investigation = await investigator.execute(investigationContext, {
          projectEngine,
          signal: this._abortController && this._abortController.signal
        });
      }
      }
    } catch (invErr) {
      return await this._failTask(task, invErr);
    }

    if (task.status === AGENT_STATES.PAUSED || task.status === AGENT_STATES.CANCELLED) {
      return await this._saveAndBroadcast(task);
    }

    if (investigation) {
      const plannedTargets = (task.plan && Array.isArray(task.plan.targetFiles)) ? task.plan.targetFiles : [];
      const inspectedSet = new Set((investigation.inspectedFiles || []).map(f => String(f.filePath || '').replace(/\\/g, '/')));
      const alreadyHasSingleTarget = task.usage && task.usage.strategy === 'fast_path' &&
        plannedTargets.length === 1 &&
        inspectedSet.has(String(plannedTargets[0] || '').replace(/\\/g, '/'));
      if (contextManager && !investigationOnly && !alreadyHasSingleTarget) {
        try {
          const ctx = contextManager.buildTaskContext({
            query: task.goal,
            targetFiles: (task.plan && task.plan.targetFiles) || [],
            maxFiles: 6,
            maxChars: 8000
          });
          investigation.architectureSummary = ctx.architecture && ctx.architecture.summaryText ? ctx.architecture.summaryText : '';
          const seenPaths = new Set((investigation.inspectedFiles || []).map(f => f.filePath));
          for (const extra of ctx.selectedFiles || []) {
            if (!seenPaths.has(extra.filePath) && (investigation.inspectedFiles || []).length < 8) {
              investigation.inspectedFiles = investigation.inspectedFiles || [];
              investigation.inspectedFiles.push({
                filePath: extra.filePath,
                content: extra.content,
                truncated: false
              });
              seenPaths.add(extra.filePath);
            }
          }
        } catch (_) {}
      }
      task.investigationSummary = investigation.summary || task.investigationSummary || '';
      task.investigationContext = {
        summary: task.investigationSummary,
        inspectedFiles: (investigation.inspectedFiles || []).map(f => f.filePath),
        relevantFiles: investigation.files || [],
        searchHits: (investigation.searchHits || []).slice(0, 30),
        projectUnderstanding: investigation.projectUnderstanding ? investigation.projectUnderstanding.analysisSummary : null,
        bugInvestigation: investigation.bugInvestigation ? {
          confidenceLevel: investigation.bugInvestigation.confidenceLevel,
          rootCause: investigation.bugInvestigation.rootCause,
          proposedFix: investigation.bugInvestigation.proposedFix,
          directlyAffectedFiles: investigation.bugInvestigation.impact ? investigation.bugInvestigation.impact.directlyAffectedFiles : []
        } : null
      };
      const sanitizePuForStorage = (pu) => {
        if (!pu || typeof pu !== 'object') return null;
        const copy = { ...pu };
        if (Array.isArray(copy.relevantFiles)) {
          copy.relevantFiles = copy.relevantFiles.map(rf => ({
            filePath: rf && rf.filePath,
            score: rf && rf.score,
            reasons: rf && rf.reasons
          }));
        }
        return copy;
      };
      task.executionSummary.projectUnderstanding = sanitizePuForStorage(investigation.projectUnderstanding);
      task.executionSummary.bugInvestigation = investigation.bugInvestigation || null;
      task.executionSummary.inspectedFiles = (investigation.inspectedFiles || []).map(f => f.filePath);
      task.executionSummary.searchHits = (investigation.searchHits || []).slice(0, 30);
    }

    if (investigationOnly) {
      task.investigationCompleted = true;
      task.investigationSummary = investigation.summary || '';
      task.investigationContext = {
        summary: investigation.summary || '',
        inspectedFiles: (investigation.inspectedFiles || []).map(f => f.filePath),
        relevantFiles: (investigation.inspectedFiles || []).map(f => f.filePath),
        searchHits: (investigation.searchHits || []).slice(0, 30),
        projectUnderstanding: investigation.projectUnderstanding ? investigation.projectUnderstanding.analysisSummary : null,
        bugInvestigation: investigation.bugInvestigation ? {
          confidenceLevel: investigation.bugInvestigation.confidenceLevel,
          rootCause: investigation.bugInvestigation.rootCause,
          proposedFix: investigation.bugInvestigation.proposedFix,
          directlyAffectedFiles: investigation.bugInvestigation.impact ? investigation.bugInvestigation.impact.directlyAffectedFiles : []
        } : null
      };
      task.executionSummary.projectUnderstanding = investigation.projectUnderstanding
        ? {
          ...investigation.projectUnderstanding,
          relevantFiles: Array.isArray(investigation.projectUnderstanding.relevantFiles)
            ? investigation.projectUnderstanding.relevantFiles.map(rf => ({
              filePath: rf && rf.filePath,
              score: rf && rf.score,
              reasons: rf && rf.reasons
            }))
            : undefined
        }
        : null;
      task.executionSummary.bugInvestigation = investigation.bugInvestigation || null;
      task.executionCompleted = false;
      task.verificationSatisfied = false;
      task.executionSummary.summary = investigation.summary || (
        investigation.inspectedFiles.length > 0
          ? `Read-only investigation inspected ${investigation.inspectedFiles.length} workspace file(s).`
          : 'No eligible workspace files were available to inspect.'
      );
      task.executionSummary.inspectedFiles = investigation.inspectedFiles.map((file) => file.filePath);
      task.executionSummary.searchHits = (investigation.searchHits || []).slice(0, 30);
      task.executionSummary.limitations = [
        task.plan && task.plan.shouldModify
          ? 'Investigation is complete. No files were modified and no commands were run; implementation requires a later stage.'
          : 'This was a read-only investigation. No files were modified and no commands were run.'
      ];
      this.transitionTaskState(task, AGENT_STATES.INVESTIGATION_COMPLETED);
      task.activeRole = null;
      task.finalMessage = ReportGenerator.formatChatResponse(task);
      if (!task.finalMessage.toLowerCase().includes('implementation not performed')) {
        task.finalMessage = `${task.finalMessage}\n\n**Status**\nNo files modified. implementation not performed.`;
      }
      this.permissionManager.clearTask(task.id);
      this._appendEvent(task, {
        stage: AGENT_STATES.INVESTIGATION_COMPLETED,
        role: null,
        eventType: 'investigation_completed',
        message: 'Read-only workspace investigation completed.'
      });
      return await this._saveAndBroadcast(task);
    }

    let testResult = null;
    let editsRejected = false;
    let lastFailureOutput = null;
    let devFindings = [];
    let latestPatchSet = null;
    let suggestedCommand = (task.plan.suggestedCommand && isValidExecutableCommand(task.plan.suggestedCommand, workspaceRoot))
      ? task.plan.suggestedCommand
      : null;
    let appliedVerification = false;
    const terminalEnabled = Boolean(
      this.toolRegistry &&
      this.toolRegistry.stagePolicy &&
      this.toolRegistry.stagePolicy.allowTerminalExecution === true
    );

    // Helper for running an approved terminal command safely
    const runApprovalGatedCommand = async (cmd) => {
      if (!cmd) return null;
      const approvalId = `cmd_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const modeChangedSinceStart = this.permissionManager && (this.permissionManager.modeVersion || 0) > initialModeVersion;
      const permissionMode = modeChangedSinceStart
        ? this.getTerminalPermissionMode()
        : (options.terminalPermissionMode || this.getTerminalPermissionMode());
      const check = this.permissionManager.requiresCommandApproval(task.id, cmd, approvalId, {
        workspaceRoot,
        permissionMode
      });

      if (check.blocked) {
        return {
          executed: false,
          blocked: true,
          passed: false,
          command: cmd,
          reason: check.reason,
          summaryText: check.reason
        };
      }

      if (check.required) {
        task.loopState = LOOP_STATES.WAITING_FOR_PERMISSION;
        const { decision } = await this._requestApproval(task, {
          approvalId,
          taskId: task.id,
          kind: 'terminal',
          title: 'Laven wants to run this command:',
          command: cmd,
          workingDirectory: (check.info && check.info.workingDirectory) || workspaceRoot || process.cwd(),
          riskLevel: (check.info && check.info.severity) || 'low',
          category: (check.info && check.info.category) || 'unknown',
          isDestructive: Boolean(check.info && check.info.isDestructive),
          isSensitive: Boolean(check.info && check.info.isSensitive),
          warnings: (check.info && check.info.warnings) || []
        });

        if (decision === 'cancel' || task.status === AGENT_STATES.CANCELLED) {
          return { interrupted: true, cancelled: true };
        }
        if (this._abortReason === 'pause' || task.status === AGENT_STATES.PAUSED) {
          return { interrupted: true, paused: true };
        }
        if (decision !== 'allow_once' && decision !== 'allow_task') {
          return {
            executed: false,
            denied: true,
            passed: false,
            command: cmd,
            summaryText: `Permission to run "${cmd}" was denied.`
          };
        }
      }

      // Assert permission token & execute command
      this.permissionManager.assertCommandApproval(task.id, approvalId, cmd, {
        autoAllowed: Boolean(check.autoAllowed),
        workspaceRoot,
        permissionMode
      });
      if (task.status !== AGENT_STATES.EXECUTING) {
        this.transitionTaskState(task, AGENT_STATES.EXECUTING);
      }
      task.activeRole = AGENT_ROLES.TESTER;
      task.loopState = LOOP_STATES.EXECUTING;
      this._appendEvent(task, {
        stage: AGENT_STATES.EXECUTING,
        role: AGENT_ROLES.TESTER,
        eventType: 'executing',
        message: `Executing command: ${cmd}`
      });
      this._emit('terminalRunning', { taskId: task.id, command: cmd });
      await this._saveAndBroadcast(task);

      this._abortController = new AbortController();
      let execOutcome;
      try {
        execOutcome = await this.toolRegistry.executeTool(
          'runCommand',
          {
            workspaceRoot,
            workingDirectory: (check.info && check.info.workingDirectory) || workspaceRoot,
            command: cmd,
            timeoutMs: options.commandTimeoutMs,
            serverStartupWaitMs: options.serverStartupWaitMs,
            isServer: Boolean(check.info && check.info.isLongRunning),
            taskId: task.id,
            permissionMode,
            spawnFn: this._spawnFn
          },
          {
            approvalGranted: true,
            signal: this._abortController.signal,
            taskId: task.id,
            permissionMode
          }
        );
      } catch (cmdErr) {
        if (cmdErr.code === 'SECURITY_POLICY_BLOCKED') {
          return {
            executed: false,
            blocked: true,
            passed: false,
            command: cmd,
            reason: cmdErr.message,
            summaryText: cmdErr.message
          };
        }
        throw cmdErr;
      }

      if (execOutcome.cancelled || this._abortReason === 'cancel' || task.status === AGENT_STATES.CANCELLED) {
        return { interrupted: true, cancelled: true };
      }

      if (task.status !== AGENT_STATES.TESTING) {
        this.transitionTaskState(task, AGENT_STATES.TESTING);
      }
      await this._saveAndBroadcast(task);

      const parsedSummary = testRunner.parseTestSummary(cmd, execOutcome);
      parsedSummary.stdout = execOutcome.stdout || '';
      parsedSummary.stderr = execOutcome.stderr || '';
      parsedSummary.timedOut = Boolean(execOutcome.timedOut);
      parsedSummary.durationMs = execOutcome.durationMs || 0;
      parsedSummary.runningInBackground = Boolean(execOutcome.runningInBackground);
      parsedSummary.processId = execOutcome.processId || null;

      recoveryEngine.recordCommandExecution();
      CheckpointManager.recordCommand(task, {
        command: cmd,
        exitCode: execOutcome.exitCode,
        timedOut: execOutcome.timedOut,
        runningInBackground: execOutcome.runningInBackground,
        output: execOutcome.output || ''
      });
      if (execOutcome.exitCode !== 0 && !execOutcome.runningInBackground) {
        task.lastErrorRecord = ErrorClassifier.classify(execOutcome, { workspaceRoot });
        this._emitProgress(task, 'Analyzing error...', AGENT_ROLES.TESTER, AGENT_STATES.TESTING);
      }

      task.executionSummary.commandsExecuted.push({
        command: cmd,
        exitCode: execOutcome.exitCode,
        durationMs: execOutcome.durationMs || 0,
        runningInBackground: Boolean(execOutcome.runningInBackground),
        outputTail: String(execOutcome.output || '').slice(-800)
      });
      task.executionSummary.runningProcesses = terminalTools.getTaskProcesses(task.id);
      return parsedSummary;
    };

    // ------------------------------------------------------------------
    // 3. INITIAL DIAGNOSTIC RUN (if terminal enabled and requested first)
    // ------------------------------------------------------------------
    const diagnosticCmd = suggestedCommand || (investigation.testDiscovery && investigation.testDiscovery.command);
    if (terminalEnabled && task.plan.runTestsFirst && diagnosticCmd) {
      testResult = await runApprovalGatedCommand(diagnosticCmd);
      if (testResult && testResult.interrupted) {
        return await this._saveAndBroadcast(task);
      }
      task.executionSummary.testResult = testResult;
      if (testResult && testResult.executed && !testResult.passed) {
        lastFailureOutput = testResult.output;
      }
    }

    const goalText = String(task.originalGoal || task.goal || '');
    const goalWithoutFilenames = goalText.replace(/\b[\w./-]+\.(?:py|js|cjs|mjs|ts|tsx|jsx|json|html|css|md)\b/gi, ' __FILE__ ');
    const explicitCommandGoal = Boolean(
      options.explicitCommand ||
      (Array.isArray(options.explicitCommands) && options.explicitCommands.length > 0) ||
      /\b(?:run|execute|install|pytest|npm\s+|pnpm\s+|yarn\s+|pip\s+|python3?\s+(?:"[^"]+\.py"|'[^']+\.py'|[\w./-]+\.py)|node\s+(?:"[^"]+\.js"|'[^']+\.js'|[\w./-]+\.js)|startup\s+errors?|build\s+failure)\b/i.test(goalText) ||
      /\b(?:build|compile|start|serve|dev|test|tests)\b/i.test(goalWithoutFilenames)
    );
    let plannedLoopCommands = (terminalEnabled && explicitCommandGoal && !investigationOnly)
      ? planExecutionCommands(goalText, investigation, workspaceRoot, {
        explicitCommand: options.explicitCommand,
        explicitCommands: options.explicitCommands,
        suggestedCommand
      })
      : [];

    // ------------------------------------------------------------------
    // 4. DEVELOPER ROLE + FILE MODIFICATION APPROVAL GATE
    // ------------------------------------------------------------------
    const explicitFixGoal = Boolean(
      (options.previousInvestigation && !investigationOnly) ||
      /\b(?:fix|repair|modify|edit|patch|implement|update|correct|apply|pply|aply|change|propose\s+(?:a\s+)?fix|write(?:\s+file)?|wite|wright|create|creat|develop|develope|build|save|put|paste|insert|place|add)\b/i.test(task.originalGoal || task.goal || '')
    );
    const wantsCreateOrWriteFirst = /\b(?:write(?:\s+file)?|wite|wright|create|creat|develop|develope|apply|pply|aply|save|put)\b/i.test(goalText) && plannedLoopCommands.length > 0;
    const needsDeveloperPass = Boolean(
      (plannedLoopCommands.length === 0 || wantsCreateOrWriteFirst) && (
        task.plan.shouldModify ||
        explicitFixGoal ||
        (testResult && testResult.executed && !testResult.passed)
      )
    );

    const runDeveloperAndApproveEdits = async () => {
      if (task.status !== AGENT_STATES.GENERATING_PATCH) {
        if (task.status === AGENT_STATES.EDITING) {
          this.transitionTaskState(task, AGENT_STATES.GENERATING_PATCH);
        } else {
          this.transitionTaskState(task, AGENT_STATES.EDITING);
          this.transitionTaskState(task, AGENT_STATES.GENERATING_PATCH);
        }
      }
      task.activeRole = AGENT_ROLES.DEVELOPER;
      this._appendEvent(task, {
        stage: AGENT_STATES.EDITING,
        role: AGENT_ROLES.DEVELOPER,
        eventType: 'preparing_patch',
        message: 'Preparing proposed code changes.'
      });
      await this._saveAndBroadcast(task);

      // Reuse the current bounded investigation context; re-read only if no context exists.
      let developerInvestigation = investigation;
      if (!developerInvestigation || !Array.isArray(developerInvestigation.inspectedFiles)) {
        developerInvestigation = await this.roleRegistry.get(AGENT_ROLES.INVESTIGATOR).execute({
          goal: task.goal,
          plan: task.plan,
          workspaceRoot
        });
      }

      const devOutcome = await this._invokeRoleWithProvider(
        task,
        this.roleRegistry.get(AGENT_ROLES.DEVELOPER),
        {
          taskId: task.id,
          goal: task.goal,
          originalGoal: task.originalGoal || task.goal,
          investigationSummary: task.investigationSummary || '',
          plan: task.plan,
          workspaceRoot,
          investigation: developerInvestigation,
          createdFiles: task.executionSummary.filesCreated || [],
          lastFailureOutput,
          recentChatContext: options.recentChatContext || '',
          editsRequired: explicitFixGoal
        },
        options
      );

      if (devOutcome.interrupted) {
        return { interrupted: true };
      }

      const devData = devOutcome.result;
      if (devData.summary) {
        task.executionSummary.summary = devData.summary;
      }
      if (Array.isArray(devData.findings) && devData.findings.length > 0) {
        devFindings.push(...devData.findings);
        task.executionSummary.changesSummary.push(...devData.findings);
      }
      if (devData.suggestedCommand && isValidExecutableCommand(devData.suggestedCommand, workspaceRoot)) {
        suggestedCommand = devData.suggestedCommand;
      }

      const patchSet = devData.patchSet;
      if (!patchSet || patchSet.fileCount === 0) {
        return { interrupted: false, applied: false, rejected: false };
      }

      latestPatchSet = patchSet;
      task.proposedPatchId = patchSet.patchId;
      task.applicationStatus = 'NOT_APPLIED';
      task.executionSummary.proposedFiles = patchSet.files.map(f => f.filePath);
      task.executionSummary.combinedDiff = patchSet.combinedDiff;
      task.executionSummary.validationChecks = patchSet.validationChecks || [];

      const modeChangedSinceStart = this.permissionManager && (this.permissionManager.modeVersion || 0) > initialModeVersion;
      const effectivePermissionMode = modeChangedSinceStart
        ? this.getTerminalPermissionMode()
        : (options.terminalPermissionMode || this.getTerminalPermissionMode());
      const fileCheck = options.requireFileApproval === true
        ? { required: true, autoAllowed: false, hasDelete: false }
        : this.permissionManager.evaluateFileApproval(task.id, patchSet, {
            permissionMode: effectivePermissionMode
          });

      if (fileCheck.required) {
        task.approvalStatus = 'WAITING';
        const approvalId = `edit_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        const diffMap = new Map();
        for (const f of patchSet.files) {
          const normPath = String(f.filePath || '').replace(/\\/g, '/');
          diffMap.set(normPath, {
            filePath: normPath,
            action: f.action,
            oldContent: typeof f.oldContent === 'string' ? f.oldContent : '',
            newContent: typeof f.newContent === 'string' ? f.newContent : '',
            linesAdded: Number(f.linesAdded) || 0,
            linesRemoved: Number(f.linesRemoved) || 0
          });
        }
        this._pendingFileDiffs.set(approvalId, diffMap);
        if (this._pendingFileDiffs.size > 16) {
          const oldest = this._pendingFileDiffs.keys().next().value;
          this._pendingFileDiffs.delete(oldest);
        }
        const { decision } = await this._requestApproval(task, {
          approvalId,
          taskId: task.id,
          kind: 'file_edit',
          title: fileCheck.hasDelete
            ? `Laven wants to delete/modify ${patchSet.fileCount} file${patchSet.fileCount === 1 ? '' : 's'}.`
            : `Laven wants to modify ${patchSet.fileCount} file${patchSet.fileCount === 1 ? '' : 's'}.`,
          summary: task.executionSummary.summary || (task.plan && task.plan.summary) || task.title,
          fileCount: patchSet.fileCount,
          files: patchSet.files.map(f => ({
            filePath: f.filePath,
            action: f.action,
            linesAdded: f.linesAdded,
            linesRemoved: f.linesRemoved,
            reason: f.reason
          })),
          diffPreview: patchSet.combinedDiff,
          validationChecks: patchSet.validationChecks || [],
          patchId: patchSet.patchId,
          patchFingerprint: patchSet.patchFingerprint,
          filePaths: patchSet.files.map(f => f.filePath),
          sourceHashes: Object.fromEntries(patchSet.files.map(f => [f.filePath, f.oldContentHash]))
        });

        if (decision === 'cancel' || task.status === AGENT_STATES.CANCELLED) {
          return { interrupted: true, cancelled: true };
        }
        if (this._abortReason === 'pause' || task.status === AGENT_STATES.PAUSED) {
          return { interrupted: true, paused: true };
        }

        if (decision !== 'approve') {
          // User rejected file modification -> NEVER touch disk
          editsRejected = true;
          task.applicationStatus = 'NOT_APPLIED';
          task.approvalStatus = 'REJECTED';
          task.executionSummary.rejectionNote = 'No files were modified because the proposed changes were rejected.';
          return { interrupted: false, applied: false, rejected: true };
        }
      } else {
        task.approvalStatus = 'APPROVED';
        this._appendEvent(task, {
          stage: AGENT_STATES.APPLYING_CHANGES,
          role: AGENT_ROLES.DEVELOPER,
          eventType: 'auto_approved_patch',
          message: `Auto-approved ${patchSet.fileCount} safe workspace file change(s) under Full Access mode.`
        });
      }

      // Apply approved patch batch through PermissionManager + ToolRegistry
      let applyResult;
      try {
        this.permissionManager.assertFileApproval(task.id, patchSet.patchId, {
          autoAllowed: Boolean(fileCheck.autoAllowed),
          permissionMode: effectivePermissionMode,
          patchSet
        });
        this.transitionTaskState(task, AGENT_STATES.APPLYING_CHANGES);
        applyResult = await this.toolRegistry.executeTool(
          'applyPatch',
          { workspaceRoot, patchSet },
          {
            approvalGranted: true,
            taskId: task.id,
            approvedPatchId: patchSet.patchId
          }
        );
      } catch (applyErr) {
        if (!applyErr.stage) applyErr.stage = 'file_modification';
        throw applyErr;
      }

      task.applicationStatus = 'APPLIED';
      task.executionSummary.filesCreated.push(...applyResult.filesCreated);
      task.executionSummary.filesModified.push(...applyResult.filesModified);
      task.executionSummary.filesDeleted.push(...applyResult.filesDeleted);
      if (devData.summary) {
        task.executionSummary.changesSummary.push(devData.summary);
      }

      // Track applied file diffs in memory for post-completion file-diff viewing (not persisted to globalState)
      let taskDiffMap = this._appliedFileDiffs.get(task.id);
      if (!taskDiffMap) {
        taskDiffMap = new Map();
        this._appliedFileDiffs.set(task.id, taskDiffMap);
        if (this._appliedFileDiffs.size > 12) {
          const oldestTask = this._appliedFileDiffs.keys().next().value;
          this._appliedFileDiffs.delete(oldestTask);
        }
      }
      for (const f of patchSet.files) {
        const normPath = String(f.filePath || '').replace(/\\/g, '/');
        const prev = taskDiffMap.get(normPath);
        taskDiffMap.set(normPath, {
          filePath: normPath,
          action: prev && prev.action === 'create' && f.action === 'modify' ? 'create' : f.action,
          oldContent: prev ? prev.oldContent : (typeof f.oldContent === 'string' ? f.oldContent : ''),
          newContent: typeof f.newContent === 'string' ? f.newContent : '',
          linesAdded: prev ? (prev.linesAdded + (Number(f.linesAdded) || 0)) : (Number(f.linesAdded) || 0),
          linesRemoved: prev ? (prev.linesRemoved + (Number(f.linesRemoved) || 0)) : (Number(f.linesRemoved) || 0)
        });
      }

      // Verify actual file contents on disk match approved patch contents
      for (const patchedFile of patchSet.files) {
        if (patchedFile.action === 'delete') continue;
        const absTarget = path.resolve(workspaceRoot, patchedFile.filePath);
        if (!fs.existsSync(absTarget)) {
          const verifyErr = new Error(`Expected patched file "${patchedFile.filePath}" does not exist after apply.`);
          verifyErr.code = 'FILE_VERIFICATION_FAILED';
          verifyErr.stage = 'file_modification';
          throw verifyErr;
        }
        const actualDiskContent = fs.readFileSync(absTarget, 'utf8');
        const actualHash = crypto.createHash('sha256').update(actualDiskContent, 'utf8').digest('hex');
        if (actualHash !== patchedFile.newContentHash) {
          const verifyErr = new Error(`File "${patchedFile.filePath}" on disk did not match approved content after apply.`);
          verifyErr.code = 'FILE_VERIFICATION_FAILED';
          verifyErr.stage = 'file_modification';
          throw verifyErr;
        }
      }
      appliedVerification = true;

      // Refresh cached investigation file contents & WorkspaceContextManager so subsequent loop iterations see the updated disk files
      if (contextManager) {
        for (const patchedFile of patchSet.files) {
          contextManager.invalidateFile(patchedFile.filePath);
        }
        try {
          const verifier = new VerificationEngine({ workspaceRoot, contextManager });
          const syntaxResults = verifier.verifySyntax(
            patchSet.files.filter(f => f.action !== 'delete').map(f => f.filePath)
          );
          task.executionSummary.validationChecks = [
            ...(task.executionSummary.validationChecks || []),
            ...syntaxResults.map(r => ({
              filePath: r.target,
              checked: r.executed,
              valid: r.passed,
              validator: r.validator || 'deterministic',
              limitation: r.passed ? null : r.summary
            }))
          ];
        } catch (_) {}
      }
      if (investigation && Array.isArray(investigation.inspectedFiles)) {
        for (const patchedFile of patchSet.files) {
          if (patchedFile.action === 'delete') {
            investigation.inspectedFiles = investigation.inspectedFiles.filter(f => f.filePath !== patchedFile.filePath);
            continue;
          }
          try {
            const refreshed = fileTools.readWorkspaceFile(workspaceRoot, patchedFile.filePath, { maxBytes: 8000 });
            const idx = investigation.inspectedFiles.findIndex(f => f.filePath === patchedFile.filePath);
            if (idx >= 0) investigation.inspectedFiles[idx] = refreshed;
            else investigation.inspectedFiles.push(refreshed);
          } catch (_) {}
        }
      }

      return { interrupted: false, applied: true, rejected: false, hasMoreChanges: Boolean(devData.hasMoreChanges) };
    };

    if (needsDeveloperPass && (!testResult || !testResult.passed || task.plan.shouldModify || explicitFixGoal)) {
      let devStatus;
      try {
        devStatus = await runDeveloperAndApproveEdits();
      } catch (devErr) {
        return await this._failTask(task, devErr);
      }

      if (devStatus.interrupted) {
        return await this._saveAndBroadcast(task);
      }

      if (editsRejected) {
        // Rejected edits -> honestly conclude CANCELLED without modifying any files
        this.transitionTaskState(task, AGENT_STATES.CANCELLED);
        task.activeRole = null;
        task.executionCompleted = false;
        task.verificationSatisfied = false;
        task.finalMessage = ReportGenerator.formatChatResponse(task);
        this.permissionManager.clearTask(task.id);
        return await this._saveAndBroadcast(task);
      }

      if (devStatus && devStatus.applied) {
        // Multi-round autonomous scaffold continuation when LLM sets hasMoreChanges or planned targetFiles remain missing
        const plannedTargets = Array.isArray(task.plan && task.plan.targetFiles) ? task.plan.targetFiles : [];
        const hasMissingSafeTarget = () => plannedTargets.some(rel => {
          if (!rel || !workspaceRoot) return false;
          try {
            const safe = fileTools.resolveSafeWorkspacePath(workspaceRoot, rel);
            return Boolean(safe && safe.absPath && !fs.existsSync(safe.absPath));
          } catch (_) {
            return false;
          }
        });
        let scaffoldRound = 1;
        let wantMore = Boolean(devStatus.hasMoreChanges) || hasMissingSafeTarget();
        while (wantMore && scaffoldRound < 4 && !editsRejected) {
          scaffoldRound++;
          if (investigation) {
            const refreshedScan = fileTools.scanWorkspace(workspaceRoot, { maxEntries: 300 });
            investigation.files = refreshedScan.files || investigation.files || [];
          }
          let nextStatus;
          try {
            nextStatus = await runDeveloperAndApproveEdits();
          } catch (devErr) {
            return await this._failTask(task, devErr);
          }
          if (nextStatus.interrupted) {
            return await this._saveAndBroadcast(task);
          }
          if (editsRejected) {
            this.transitionTaskState(task, AGENT_STATES.CANCELLED);
            task.activeRole = null;
            task.executionCompleted = false;
            task.verificationSatisfied = false;
            task.finalMessage = ReportGenerator.formatChatResponse(task);
            this.permissionManager.clearTask(task.id);
            return await this._saveAndBroadcast(task);
          }
          if (!nextStatus.applied) break;
          wantMore = Boolean(nextStatus.hasMoreChanges) || hasMissingSafeTarget();
        }
      }

      if (devStatus && devStatus.applied && terminalEnabled && explicitCommandGoal && !investigationOnly) {
        plannedLoopCommands = planExecutionCommands(goalText, investigation, workspaceRoot, {
          explicitCommand: options.explicitCommand,
          explicitCommands: options.explicitCommands,
          suggestedCommand
        });
      }
    }

    // ------------------------------------------------------------------
    // 4B. STAGE 04 AUTONOMOUS EXECUTION LOOP (for command/build/test/run tasks)
    // ------------------------------------------------------------------
    if (plannedLoopCommands.length > 0) {
      const plannedCmds = plannedLoopCommands;
      if (plannedCmds.length > 0) {
        let loopResult;
        try {
          loopResult = await runExecutionLoop({
            task,
            workspaceRoot,
            commands: plannedCmds,
            // Stage 09 deliberately bounds autonomous repair.  A caller can lower
            // this for a sensitive task, but the safe product default is five.
            maxIterations: Number.isFinite(options.maxIterations) ? options.maxIterations : 5,
            taskTimeoutMs: options.taskTimeoutMs || 600000,
            maxIdenticalErrorRetries: options.maxIdenticalErrorRetries || 2,
            onStateChange: async (loopState, details) => {
              this._appendEvent(task, {
                role: task.activeRole || AGENT_ROLES.TESTER,
                eventType: 'loop_state',
                message: `Loop state: ${loopState}`,
                details: details || null
              });
            },
            executeApprovedCommand: runApprovalGatedCommand,
            investigateAndFix: async ({ analysis, extraInspected }) => {
              if (Array.isArray(extraInspected) && extraInspected.length > 0) {
                const seen = new Set((investigation.inspectedFiles || []).map(f => f.filePath));
                for (const ef of extraInspected) {
                  if (ef && !seen.has(ef.filePath)) {
                    investigation.inspectedFiles.push(ef);
                    seen.add(ef.filePath);
                  }
                }
              }
              lastFailureOutput = analysis ? analysis.boundedOutput : lastFailureOutput;
              return await runDeveloperAndApproveEdits();
            },
            isCancelled: () => (
              this._abortReason === 'cancel' ||
              this._abortReason === 'pause' ||
              task.status === AGENT_STATES.CANCELLED ||
              task.status === AGENT_STATES.PAUSED
            )
          });
        } catch (loopErr) {
          return await this._failTask(task, loopErr);
        }

        if (loopResult.outcome === 'cancelled') {
          if (task.status !== AGENT_STATES.CANCELLED && task.status !== AGENT_STATES.PAUSED && isValidTransition(task.status, AGENT_STATES.CANCELLED)) {
            this.transitionTaskState(task, AGENT_STATES.CANCELLED);
          }
          if (loopResult.reason) {
            task.executionSummary.limitations.push(loopResult.reason);
          }
          task.activeRole = null;
          task.executionCompleted = false;
          task.verificationSatisfied = false;
          task.finalMessage = ReportGenerator.formatChatResponse(task);
          this.permissionManager.clearTask(task.id);
          return await this._saveAndBroadcast(task);
        }

        if (loopResult.outcome === 'blocked') {
          if (task.status !== AGENT_STATES.BLOCKED && isValidTransition(task.status, AGENT_STATES.BLOCKED)) {
            this.transitionTaskState(task, AGENT_STATES.BLOCKED);
          } else {
            task.status = AGENT_STATES.BLOCKED;
          }
          task.activeRole = null;
          task.error = loopResult.reason || 'Execution stopped by loop safety policy.';
          task.executionCompleted = false;
          task.verificationSatisfied = false;
          task.executionSummary.limitations.push(task.error);
          task.finalMessage = ReportGenerator.formatChatResponse(task);
          this.permissionManager.clearTask(task.id);
          return await this._saveAndBroadcast(task);
        }

        if (loopResult.outcome === 'failed') {
          return await this._failTask(task, new Error(loopResult.reason || 'Autonomous execution loop failed.'));
        }

        // Loop completed all commands cleanly -> if the user also asked to fix/propose a fix
        // (e.g., logical bug where exitCode === 0 but output is wrong) and no file was modified yet,
        // invoke Stage 03 Developer with the observed command output, then re-verify if applied.
        testResult = loopResult.lastExecResult || {
          executed: true,
          passed: true,
          exitCode: 0,
          command: plannedCmds[plannedCmds.length - 1],
          summaryText: 'Command execution succeeded.',
          output: ''
        };
        task.executionSummary.testResult = testResult;

        if (
          explicitFixGoal &&
          task.executionSummary.filesModified.length === 0 &&
          task.executionSummary.filesCreated.length === 0 &&
          !editsRejected
        ) {
          lastFailureOutput = testResult.output
            ? `Observed output from running \`${testResult.command}\` (exit code ${testResult.exitCode}):\n${testResult.output}`
            : lastFailureOutput;
          let postRunDevStatus;
          try {
            postRunDevStatus = await runDeveloperAndApproveEdits();
          } catch (devErr) {
            return await this._failTask(task, devErr);
          }
          if (postRunDevStatus.interrupted) {
            return await this._saveAndBroadcast(task);
          }
          if (editsRejected) {
            this.transitionTaskState(task, AGENT_STATES.CANCELLED);
            task.activeRole = null;
            task.executionCompleted = false;
            task.verificationSatisfied = false;
            task.finalMessage = ReportGenerator.formatChatResponse(task);
            this.permissionManager.clearTask(task.id);
            return await this._saveAndBroadcast(task);
          }
          if (postRunDevStatus.applied && plannedCmds.length > 0) {
            const lastCmd = String(plannedCmds[plannedCmds.length - 1] || '');
            const shouldReverify =
              !testResult ||
              !testResult.executed ||
              !testResult.passed ||
              task.executionSummary.filesModified.length > 0 ||
              task.executionSummary.filesCreated.some((f) => f && lastCmd.includes(path.basename(f)));
            if (shouldReverify) {
              const reverify = await runApprovalGatedCommand(lastCmd);
              if (reverify && reverify.interrupted) {
                return await this._saveAndBroadcast(task);
              }
              if (reverify) {
                testResult = reverify;
                task.executionSummary.testResult = reverify;
              }
            }
          }
        }

        task.loopState = LOOP_STATES.COMPLETED;

        if (task.status !== AGENT_STATES.REVIEWING) {
          this.transitionTaskState(task, AGENT_STATES.REVIEWING);
        }
        task.activeRole = AGENT_ROLES.REVIEWER;
        await this._saveAndBroadcast(task);

        const reviewOutcome = await this.roleRegistry.get(AGENT_ROLES.REVIEWER).execute({
          goal: task.goal,
          originalGoal: task.originalGoal || task.goal,
          plan: task.plan,
          filesModified: task.executionSummary.filesModified,
          filesCreated: task.executionSummary.filesCreated,
          filesDeleted: task.executionSummary.filesDeleted,
          testResult: task.executionSummary.testResult,
          editsRejected,
          findings: devFindings,
          terminalEnabled,
          appliedVerification
        });

        task.executionCompleted = Boolean(reviewOutcome.executionCompleted);
        task.verificationSatisfied = Boolean(reviewOutcome.verificationSatisfied);
        task.executionSummary.limitations = reviewOutcome.limitations || [];
        if (!task.executionSummary.summary) {
          task.executionSummary.summary = task.plan ? task.plan.summary : 'Execution completed.';
        }
        if (task.executionCompleted && task.verificationSatisfied) {
          this.transitionTaskState(task, AGENT_STATES.COMPLETED);
        } else {
          task.error = task.executionSummary.limitations[0] || 'Verification requirements were not satisfied.';
          this.transitionTaskState(task, AGENT_STATES.FAILED);
        }
        task.activeRole = null;
        task.finalMessage = ReportGenerator.formatChatResponse(task);
        this.permissionManager.clearTask(task.id);
        return await this._saveAndBroadcast(task);
      }
    }

    // ------------------------------------------------------------------
    // 5. TESTER ROLE + TERMINAL VERIFICATION APPROVAL GATE
    // ------------------------------------------------------------------
    const hasAppliedEdits = task.executionSummary.filesModified.length > 0 ||
      task.executionSummary.filesCreated.length > 0 ||
      task.executionSummary.filesDeleted.length > 0;

    const sharedProjectEngine = contextManager ? contextManager.getUnderstandingEngine() : null;
    const testerCheck = await this.roleRegistry.get(AGENT_ROLES.TESTER).execute({
      workspaceRoot,
      explicitCommand: suggestedCommand,
      projectEngine: sharedProjectEngine,
      affectedFiles: [
        ...(task.executionSummary.filesModified || []),
        ...(task.executionSummary.filesCreated || [])
      ]
    });

    const shouldRunVerification = Boolean(
      terminalEnabled &&
      testerCheck.recommendedCommand &&
      // A successful edit is not a successful task until the workspace's real
      // test command has been attempted.  Explicit run requests and caller
      // overrides still work, while ordinary feature/scaffold tasks now receive
      // the same verification guarantee when a test framework is detected.
      (explicitCommandGoal ||
        options.runTestsAfterEdit === true ||
        Boolean(task.plan && task.plan.shouldRunTests) ||
        hasAppliedEdits) &&
      (!testResult || hasAppliedEdits)
    );

    if (shouldRunVerification) {
      const stage10Engine = new TestVerificationEngine({
        workspaceRoot,
        projectEngine: sharedProjectEngine,
        runCommandFn: async (cmd) => await runApprovalGatedCommand(cmd),
        applyFixFn: options.allowRepair !== false ? async (analysis, ctx) => {
          lastFailureOutput = (ctx.testRun && ctx.testRun.output) || (analysis && analysis.rootCauseSummary) || '';
          const prevModified = task.executionSummary.filesModified.length;
          const repairStatus = await runDeveloperAndApproveEdits();
          const newMods = task.executionSummary.filesModified.slice(prevModified);
          return {
            ...repairStatus,
            modifiedFiles: newMods
          };
        } : null,
        recoveryEngine,
        providerManager: this.providerManager,
        secretManager: this.secretManager,
        usageTracker: this.usageTracker,
        quotaManager: this.quotaManager,
        providerFactory: this._providerFactory
      });

      const hasTargetedTests = Boolean(
        testerCheck.discovery &&
        Array.isArray(testerCheck.discovery.targetedTests) &&
        testerCheck.discovery.targetedTests.length > 0
      );
      const shouldIncludeFullSuite = options.includeFullSuite !== undefined
        ? Boolean(options.includeFullSuite)
        : Boolean(explicitCommandGoal || (task.plan && task.plan.shouldRunTests) || !hasTargetedTests);

      let stage10Result;
      try {
        stage10Result = await stage10Engine.run({
          originalGoal: task.originalGoal || task.goal,
          affectedFiles: [
            ...(task.executionSummary.filesModified || []),
            ...(task.executionSummary.filesCreated || [])
          ],
          implementedChanges: [
            ...(task.executionSummary.filesModified || []),
            ...(task.executionSummary.filesCreated || [])
          ],
          explicitCommand: suggestedCommand || null,
          discovery: testerCheck.discovery || null,
          includeRelated: options.includeRelatedTests !== false,
          includeFullSuite: shouldIncludeFullSuite,
          allowRepair: options.allowRepair !== false,
          maxRepairAttempts: Number.isFinite(options.maxRepairAttempts) ? options.maxRepairAttempts : 1,
          useLlmAnalysis: false,
          signal: this._abortController ? this._abortController.signal : null
        });
      } catch (verErr) {
        return await this._failTask(task, verErr);
      }

      task.executionSummary.verificationRecord = stage10Result.verificationRecord;
      if (stage10Result.interrupted) {
        return await this._saveAndBroadcast(task);
      }
      if (stage10Result.editsRejected) {
        editsRejected = true;
      }
      const allRuns = [
        ...(stage10Result.verificationRecord.testsExecuted || []),
        ...(stage10Result.verificationRecord.regressionResults || [])
      ];
      // Preserve earlier failure/denied/blocked status instead of letting a later skipped/passing run mask it
      const verStatus = stage10Result.verificationRecord.status;
      const latestFailedOrBlocked = [...allRuns].reverse().find(r => r && (!r.passed || r.denied || r.blocked || !r.executed));
      const representativeRun = (verStatus !== 'VERIFIED' && verStatus !== 'PARTIALLY_VERIFIED' && latestFailedOrBlocked)
        ? latestFailedOrBlocked
        : (allRuns.length > 0 ? allRuns[allRuns.length - 1] : null);
      if (representativeRun) {
        testResult = {
          executed: representativeRun.executed,
          passed: representativeRun.passed,
          exitCode: representativeRun.exitCode,
          command: representativeRun.command,
          output: representativeRun.output,
          summaryText: representativeRun.summaryText,
          counts: representativeRun.counts,
          durationMs: representativeRun.durationMs,
          denied: Boolean(representativeRun.denied),
          blocked: Boolean(representativeRun.blocked)
        };
        task.executionSummary.testResult = testResult;
      }
    }

    // ------------------------------------------------------------------
    // 6. REVIEWER + DOCUMENTATION ROLES (Verification Satisfaction Gate)
    // ------------------------------------------------------------------
    if (task.status !== AGENT_STATES.REVIEWING) {
      this.transitionTaskState(task, AGENT_STATES.REVIEWING);
    }
    task.activeRole = AGENT_ROLES.REVIEWER;
    await this._saveAndBroadcast(task);

    const reviewOutcome = await this.roleRegistry.get(AGENT_ROLES.REVIEWER).execute({
      goal: task.goal,
      originalGoal: task.originalGoal || task.goal,
      plan: task.plan,
      filesModified: task.executionSummary.filesModified,
      filesCreated: task.executionSummary.filesCreated,
      filesDeleted: task.executionSummary.filesDeleted,
      testResult: task.executionSummary.testResult,
      verificationRecord: task.executionSummary.verificationRecord || null,
      editsRejected,
      findings: devFindings,
      terminalEnabled,
      appliedVerification
    });

    task.executionCompleted = Boolean(reviewOutcome.executionCompleted);
    task.verificationSatisfied = Boolean(reviewOutcome.verificationSatisfied);
    task.executionSummary.limitations = reviewOutcome.limitations || [];

    if (!task.executionSummary.summary && task.plan) {
      task.executionSummary.summary = task.plan.summary;
    }

    if (editsRejected || (testResult && testResult.denied && /\b(run|test|diagnose)\b/i.test(task.goal))) {
      this.transitionTaskState(task, AGENT_STATES.CANCELLED);
    } else if (task.executionCompleted && task.verificationSatisfied) {
      this.transitionTaskState(task, AGENT_STATES.COMPLETED);
    } else {
      if (!task.error) {
        task.error = task.executionSummary.limitations[0] || 'Verification requirements were not satisfied.';
      }
      this.transitionTaskState(task, AGENT_STATES.FAILED);
    }

    if (options.saveReport === true && workspaceRoot && (task.executionSummary.filesModified.length > 0 || task.executionSummary.filesCreated.length > 0 || task.executionSummary.testResult)) {
      try {
        await ReportGenerator.saveReports({ workspaceRoot, task });
      } catch (_) {}
    }

    task.activeRole = null;
    task.finalMessage = ReportGenerator.formatChatResponse(task);
    this.permissionManager.clearTask(task.id);

    this._appendEvent(task, {
      stage: task.status,
      role: null,
      eventType: task.status === AGENT_STATES.COMPLETED ? 'completed' : 'finished',
      message: task.status === AGENT_STATES.COMPLETED ? 'Task completed.' : `Task finished with status ${task.status}.`
    });

    return await this._saveAndBroadcast(task);
  }

  _formatUserFacingError(task, err, category, stage) {
    const stageLabel = STAGE_LABELS[stage] || stage || 'execution';
    const providerName = err.providerName || task.providerName || task.provider || 'the configured AI provider';
    const modelName = err.model || task.model || 'default model';
    const providerLabel = modelName ? `${providerName} (${modelName})` : providerName;
    const attempts = Array.isArray(err.attemptFailures) ? err.attemptFailures : [];

    if (attempts.length > 1) {
      const details = attempts
        .map(a => `${a.providerName || a.providerId} (${a.model || 'default'}): ${a.category}`)
        .join('; ');
      return `All configured AI providers failed during ${stageLabel} (${details}). Verify your API keys, selected models, or network connection in the Providers tab.`;
    }

    if (stage === 'response_parsing' || category === 'RESPONSE_PARSE_ERROR' || category === 'INVALID_PATCH_JSON' || category === 'EMPTY_PLAN_RESPONSE') {
      return `Received a malformed or empty response from ${providerLabel} during ${stageLabel}; no files were modified.`;
    }
    if (stage === 'patch_generation') {
      return `Could not prepare a safe file patch during ${stageLabel} (${redactSecretsFromString(err.code || 'invalid patch')}); no files were modified.`;
    }
    if (stage === 'file_modification') {
      return `Could not safely apply the approved changes during ${stageLabel} (${redactSecretsFromString(err.code || 'patch failed')}).`;
    }
    if (stage === 'approval') {
      return `Approval check failed during ${stageLabel}; no files were modified.`;
    }

    switch (category) {
      case 'INVALID_API_KEY':
      case 'MISSING_API_KEY':
        return `Authentication failed for ${providerLabel} during ${stageLabel}. The provider rejected the saved credentials (account not found or invalid API key). Update your API key in the Providers tab or configure a fallback provider.`;
      case 'MODEL_NOT_FOUND':
        return `The selected model "${modelName}" is unavailable on ${providerName} during ${stageLabel}. Select a different model in the Providers tab.`;
      case 'PERMISSION_DENIED':
        return `Access was denied by ${providerLabel} during ${stageLabel}. Verify your account permissions or model access in the Providers tab.`;
      case 'RATE_LIMIT':
      case 'QUOTA_EXHAUSTED':
      case 'QUOTA_OR_MODE_BLOCKED':
        return `Rate limit or quota reached on ${providerLabel} during ${stageLabel}. Wait for the cooldown to clear or switch providers.`;
      case 'TIMEOUT':
        return `The request to ${providerLabel} timed out during ${stageLabel}. Try again or switch to another provider.`;
      case 'NETWORK_ERROR':
        return `Could not reach ${providerLabel} during ${stageLabel} due to a network or connection error.`;
      case 'NO_PROVIDER_CONFIGURED':
        return 'No AI provider is configured. Open the Providers tab to configure one before running tasks.';
      default:
        return `The provider request to ${providerLabel} failed during ${stageLabel}. Check your provider configuration in the Providers tab.`;
    }
  }

  async _failTask(task, err, classification = null) {
    const cls = classification || err.classification || {};
    const category = cls.category || err.code || 'PROVIDER_ERROR';
    const rawDiagnostic = redactSecretsFromString(err.message || 'Task execution failed.');
    const inferredStage = err.stage || (
      task.status === AGENT_STATES.INVESTIGATING ? 'investigation'
        : task.status === AGENT_STATES.PLANNING ? 'planning'
          : task.status === AGENT_STATES.APPLYING_CHANGES ? 'file_modification'
            : task.status === AGENT_STATES.WAITING_FOR_APPROVAL ? 'approval'
              : 'provider_request'
    );
    const userMessage = this._formatUserFacingError(task, err, category, inferredStage);

    console.error(`Laven Agent failure [${inferredStage}/${category}]: ${rawDiagnostic}`);

    if (task.status !== AGENT_STATES.FAILED && isValidTransition(task.status, AGENT_STATES.FAILED)) {
      this.transitionTaskState(task, AGENT_STATES.FAILED);
    } else if (task.status !== AGENT_STATES.FAILED) {
      task.status = AGENT_STATES.FAILED;
    }

    task.activeRole = null;
    task.pendingApproval = null;
    task.verificationSatisfied = false;
    task.failureStage = inferredStage;
    task.diagnosticError = rawDiagnostic;
    task.error = userMessage;
    task.errorCategory = category;
    if (task.approvalStatus === 'APPROVED' && task.applicationStatus !== 'APPLIED') {
      task.applicationStatus = 'PATCH_FAILED';
    }
    task.finalMessage = ReportGenerator.formatChatResponse(task);
    this.permissionManager.clearTask(task.id);

    this._appendEvent(task, {
      stage: AGENT_STATES.FAILED,
      role: null,
      eventType: 'error',
      message: userMessage,
      details: `Stage: ${inferredStage} | Category: ${category} | Diagnostic: ${rawDiagnostic}`
    });

    return await this._saveAndBroadcast(task);
  }

  async pauseTask(taskId = null) {
    const task = this._resolveTargetTask(taskId);
    if (!task) {
      const err = new Error('No task available to pause.');
      err.code = 'TASK_NOT_FOUND';
      throw err;
    }
    if (!PAUSABLE_STATES.has(task.status)) {
      validateTransition(task.status, AGENT_STATES.PAUSED);
    }

    const fromState = task.status;
    this._abortReason = 'pause';
    this.transitionTaskState(task, AGENT_STATES.PAUSED);
    task.pausedFromState = fromState;
    task.pausedPendingApproval = task.pendingApproval ? this._cloneSafe(task.pendingApproval) : null;
    task.pendingApproval = null;

    if (this._abortController) {
      try {
        this._abortController.abort();
      } catch (_) {}
    }

    if (this._pendingApprovalWait) {
      const resolver = this._pendingApprovalWait.resolve;
      this._pendingApprovalWait = null;
      resolver({ decision: 'pause' });
    }

    this._appendEvent(task, {
      stage: AGENT_STATES.PAUSED,
      role: task.activeRole,
      eventType: 'paused',
      message: `Task paused during ${fromState}.`
    });

    return await this._saveAndBroadcast(task);
  }

  async resumeTask(taskId = null, options = {}) {
    if (!this._initialized) this.initialize();

    const task = this._resolveTargetTask(taskId);
    if (!task) {
      const err = new Error('No paused task found to resume.');
      err.code = 'TASK_NOT_FOUND';
      throw err;
    }

    if (task.status !== AGENT_STATES.PAUSED) {
      const err = new Error(`Cannot resume task in state "${task.status}". Task must be PAUSED.`);
      err.code = 'INVALID_STATE_TRANSITION';
      throw err;
    }

    if (this._isExecuting) {
      const err = new Error('Another agent task execution is currently running.');
      err.code = 'DUPLICATE_TASK';
      throw err;
    }

    const targetState = task.pausedFromState || AGENT_STATES.PLANNING;
    validateTransition(AGENT_STATES.PAUSED, targetState);

    this._abortReason = null;
    this.transitionTaskState(task, targetState);
    task.pausedFromState = null;

    this._appendEvent(task, {
      stage: targetState,
      role: task.activeRole || AGENT_ROLES.PLANNER,
      eventType: 'resumed',
      message: `Resuming task in ${targetState}.`
    });

    await this._saveAndBroadcast(task);

    if (targetState === AGENT_STATES.WAITING_FOR_APPROVAL && task.pausedPendingApproval) {
      task.pendingApproval = task.pausedPendingApproval;
      task.pausedPendingApproval = null;
      await this._saveAndBroadcast(task);
      this._emit('approvalRequired', {
        task: this._cloneSafe(task),
        approval: this._cloneSafe(task.pendingApproval),
        history: this.persistence.loadTasks()
      });
      return this._cloneSafe(task);
    }

    if ((targetState === AGENT_STATES.PLANNING && !task.plan) || (!task.executionCompleted && CheckpointManager.canResume(task) && targetState !== AGENT_STATES.WAITING_FOR_APPROVAL)) {
      if (task.executionGraph) {
        try {
          task.executionGraph = ExecutionGraph.fromJSON(task.executionGraph).normalizeForResume().toJSON();
        } catch (_) {}
      }
      this._isExecuting = true;
      try {
        return await this._executePipeline(task, { ...options, isResume: true });
      } finally {
        this._isExecuting = false;
        this._abortController = null;
      }
    }

    return this._cloneSafe(task);
  }

  async cancelTask(taskId = null) {
    const task = this._resolveTargetTask(taskId);
    if (!task) {
      const err = new Error('No task found to cancel.');
      err.code = 'TASK_NOT_FOUND';
      throw err;
    }

    validateTransition(task.status, AGENT_STATES.CANCELLED);

    this._abortReason = 'cancel';
    if (this._abortController) {
      try {
        this._abortController.abort();
      } catch (_) {}
    }

    try {
      terminalTools.stopTaskProcesses(task.id);
    } catch (_) {}
    task.loopState = LOOP_STATES.CANCELLED;

    if (this._pendingApprovalWait) {
      const resolver = this._pendingApprovalWait.resolve;
      this._pendingApprovalWait = null;
      resolver({ decision: 'cancel' });
    }

    this.transitionTaskState(task, AGENT_STATES.CANCELLED);
    task.activeRole = null;
    task.pausedFromState = null;
    task.pendingApproval = null;
    task.finalMessage = ReportGenerator.formatChatResponse(task);
    this.permissionManager.clearTask(task.id);

    this._appendEvent(task, {
      stage: AGENT_STATES.CANCELLED,
      role: null,
      eventType: 'cancelled',
      message: 'Task cancelled by user.'
    });

    return await this._saveAndBroadcast(task);
  }

  async approvePlan(taskId = null) {
    const task = this._resolveTargetTask(taskId);
    if (!task) {
      const err = new Error('No task found to approve.');
      err.code = 'TASK_NOT_FOUND';
      throw err;
    }

    if (task.status !== AGENT_STATES.WAITING_FOR_APPROVAL) {
      const err = new Error(`Plan approval is only valid in WAITING_FOR_APPROVAL (current: ${task.status}).`);
      err.code = 'INVALID_STATE_TRANSITION';
      throw err;
    }

    // If a live file/terminal approval card is waiting, route to submitApprovalDecision cleanly
    if (this._pendingApprovalWait && task.pendingApproval) {
      const decision = task.pendingApproval.kind === 'terminal' ? 'allow_once' : 'approve';
      return await this.submitApprovalDecision(task.pendingApproval.approvalId, decision);
    }

    // Otherwise this was a planning-only stop; mark planning reviewed without falsely claiming execution succeeded unless work needed no code edits
    if (!task.executionCompleted) {
      this.transitionTaskState(task, AGENT_STATES.INVESTIGATING);
      if (this._isExecuting) return this._cloneSafe(task);
      this._isExecuting = true;
      try {
        return await this._executePipeline(task, {
          workspaceRoot: task.workspaceRoot || this.workspaceRoot
        });
      } finally {
        this._isExecuting = false;
        this._abortController = null;
      }
    }

    this.transitionTaskState(task, AGENT_STATES.REVIEWING);
    this.transitionTaskState(task, AGENT_STATES.COMPLETED);
    task.activeRole = null;
    task.finalMessage = ReportGenerator.formatChatResponse(task);
    return await this._saveAndBroadcast(task);
  }

  /**
   * Optional on-demand sanitized report export into .laven/agent-reports/.
   */
  async saveTaskReports(taskId = null, customWorkspaceRoot = null) {
    const task = this._resolveTargetTask(taskId);
    if (!task) {
      throw new Error('No agent task found to save report for.');
    }
    const wsRoot = customWorkspaceRoot || task.workspaceRoot || this.workspaceRoot;
    if (!wsRoot) {
      throw new Error('Open a workspace folder to save agent reports under .laven/agent-reports/.');
    }
    const saved = await ReportGenerator.saveReports({ workspaceRoot: wsRoot, task });
    task.finalMessage = ReportGenerator.formatChatResponse(task);
    await this._saveAndBroadcast(task);
    return saved;
  }

  async selectTask(taskId) {
    if (this._isExecuting) {
      const err = new Error('Cannot switch tasks while executing.');
      err.code = 'DUPLICATE_TASK';
      throw err;
    }
    const found = this.persistence.getTask(taskId);
    if (!found) {
      const err = new Error(`Task "${taskId}" not found.`);
      err.code = 'TASK_NOT_FOUND';
      throw err;
    }
    this._activeTask = found;
    await this.persistence.setActiveTaskId(found.id);
    this._emit('taskUpdated', {
      task: this._cloneSafe(found),
      history: this.persistence.loadTasks()
    });
    return this._cloneSafe(found);
  }

  async resetViewToIdle() {
    if (this.hasBlockingActiveTask()) {
      const err = new Error('Cancel the active task before resetting.');
      err.code = 'DUPLICATE_TASK';
      throw err;
    }
    this._activeTask = null;
    await this.persistence.setActiveTaskId(null);
    this._emit('taskUpdated', {
      task: null,
      history: this.persistence.loadTasks()
    });
  }

  async deleteTask(taskId) {
    if (this._activeTask && this._activeTask.id === taskId && this.hasBlockingActiveTask()) {
      const err = new Error('Cancel the active task before deleting it.');
      err.code = 'DUPLICATE_TASK';
      throw err;
    }
    await this.persistence.deleteTask(taskId);
    if (this._activeTask && this._activeTask.id === taskId) {
      this._activeTask = null;
    }
    this._emit('taskUpdated', {
      task: this._activeTask ? this._cloneSafe(this._activeTask) : null,
      history: this.persistence.loadTasks()
    });
  }

  _resolveTargetTask(taskId) {
    if (!this._initialized) this.initialize();
    if (taskId) {
      if (this._activeTask && this._activeTask.id === taskId) {
        return this._ensureTaskDefaults(this._activeTask);
      }
      const persisted = this.persistence.getTask(taskId);
      if (persisted) {
        this._activeTask = this._ensureTaskDefaults(persisted);
        return this._activeTask;
      }
      return null;
    }
    return this._activeTask;
  }

  async runTask(userGoal, options = {}) {
    return await this.startTask(userGoal, options);
  }
}

module.exports = {
  AgentController
};
