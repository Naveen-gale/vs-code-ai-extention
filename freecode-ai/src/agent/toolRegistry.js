'use strict';

/**
 * Extensible Tool Registry for Laven Coding Agent.
 * Supports safe workspace read/search tools and strictly approval-gated
 * file-editing, terminal execution, and testing tools.
 */

const { fileTools } = require('./tools/fileTools');
const { searchTools } = require('./tools/searchTools');
const { editTools } = require('./tools/editTools');
const { terminalTools } = require('./tools/terminalTools');

const ToolCategory = Object.freeze({
  READ: 'read',
  SEARCH: 'search',
  WORKSPACE: 'workspace',
  EDIT: 'edit',
  TERMINAL: 'terminal',
  TEST: 'test',
  DOCS: 'docs'
});

const DEFAULT_STAGE_POLICY = Object.freeze({
  stage: 1,
  allowWorkspaceModification: true,
  allowTerminalExecution: true,
  requireApprovalForEdits: true,
  requireApprovalForTerminal: true
});

const DEFAULT_STAGE_02_POLICY = Object.freeze({
  stage: 2,
  allowWorkspaceModification: false,
  allowTerminalExecution: false,
  requireApprovalForEdits: true,
  requireApprovalForTerminal: true
});

const DEFAULT_STAGE_03_POLICY = Object.freeze({
  stage: 3,
  allowWorkspaceModification: true,
  allowTerminalExecution: false,
  requireApprovalForEdits: true,
  requireApprovalForTerminal: true
});

const DEFAULT_STAGE_04_POLICY = Object.freeze({
  stage: 4,
  allowWorkspaceModification: true,
  allowTerminalExecution: true,
  requireApprovalForEdits: true,
  requireApprovalForTerminal: true
});

class AgentToolRegistry {
  /**
   * @param {object} [options]
   * @param {object} [options.stagePolicy]
   * @param {import('./permissionManager').PermissionManager} [options.permissionManager]
   */
  constructor(options = {}) {
    this._tools = new Map();
    this.permissionManager = options.permissionManager || null;
    this.stagePolicy = {
      ...DEFAULT_STAGE_POLICY,
      ...(options.stagePolicy || {})
    };
  }

  registerTool(toolDef) {
    if (!toolDef || !toolDef.name || typeof toolDef.execute !== 'function') {
      throw new Error('Tool registration requires a unique name and an execute() function.');
    }

    const descriptor = {
      name: String(toolDef.name).trim(),
      category: toolDef.category || ToolCategory.WORKSPACE,
      description: toolDef.description || '',
      requiresApproval: toolDef.requiresApproval !== undefined
        ? Boolean(toolDef.requiresApproval)
        : (toolDef.category === ToolCategory.EDIT || toolDef.category === ToolCategory.TERMINAL || toolDef.category === ToolCategory.TEST),
      mutatesWorkspace: Boolean(toolDef.mutatesWorkspace || toolDef.category === ToolCategory.EDIT),
      executesShell: Boolean(toolDef.executesShell || toolDef.category === ToolCategory.TERMINAL || toolDef.category === ToolCategory.TEST),
      writesFiles: Boolean(toolDef.writesFiles || toolDef.mutatesWorkspace || toolDef.category === ToolCategory.EDIT),
      execute: toolDef.execute
    };

    this._tools.set(descriptor.name, descriptor);
    return descriptor;
  }

  hasTool(name) {
    return this._tools.has(name);
  }

  getTool(name) {
    return this._tools.get(name) || null;
  }

  listTools(filter = {}) {
    const items = [];
    for (const tool of this._tools.values()) {
      if (filter.category && tool.category !== filter.category) continue;
      const evaluation = this.canExecuteTool(tool, { previewOnly: true });
      items.push({
        name: tool.name,
        category: tool.category,
        description: tool.description,
        requiresApproval: tool.requiresApproval,
        mutatesWorkspace: tool.mutatesWorkspace,
        executesShell: tool.executesShell,
        allowed: evaluation.allowed,
        blockReason: evaluation.reason
      });
    }
    return items;
  }

  /**
   * Evaluate policy + approval requirement before executing a tool.
   */
  canExecuteTool(nameOrTool, runtimeContext = {}) {
    const tool = typeof nameOrTool === 'string' ? this.getTool(nameOrTool) : nameOrTool;
    if (!tool) {
      return { allowed: false, reason: 'Requested tool is not registered.' };
    }

    if ((tool.mutatesWorkspace || tool.category === ToolCategory.EDIT) && !this.stagePolicy.allowWorkspaceModification) {
      return {
        allowed: false,
        reason: `Tool "${tool.name}" performs workspace modifications, which are disabled in current policy.`,
        code: 'STAGE_BOUNDARY_VIOLATION'
      };
    }

    if (
      (tool.executesShell || tool.category === ToolCategory.TERMINAL || tool.category === ToolCategory.TEST) &&
      !this.stagePolicy.allowTerminalExecution
    ) {
      return {
        allowed: false,
        reason: `Tool "${tool.name}" executes terminal commands, which are disabled in current policy.`,
        code: 'STAGE_BOUNDARY_VIOLATION'
      };
    }

    if (!runtimeContext.previewOnly && tool.requiresApproval && runtimeContext.approvalGranted !== true) {
      return {
        allowed: false,
        reason: `Tool "${tool.name}" requires explicit user approval before execution.`,
        code: 'APPROVAL_REQUIRED'
      };
    }

    return { allowed: true, reason: null, code: null };
  }

  async executeTool(name, args = {}, context = {}) {
    const tool = this.getTool(name);
    if (!tool) {
      const err = new Error(`Agent tool "${name}" is not registered.`);
      err.code = 'TOOL_NOT_FOUND';
      throw err;
    }

    const evaluation = this.canExecuteTool(tool, context);
    if (!evaluation.allowed) {
      const err = new Error(evaluation.reason);
      err.code = evaluation.code || 'APPROVAL_REQUIRED';
      throw err;
    }

    return await tool.execute(args, context);
  }

  getStageCapabilities() {
    return {
      stage: this.stagePolicy.stage,
      allowWorkspaceModification: Boolean(this.stagePolicy.allowWorkspaceModification),
      allowTerminalExecution: Boolean(this.stagePolicy.allowTerminalExecution),
      registeredTools: this.listTools()
    };
  }

  static createDefault(options = {}) {
    const registry = new AgentToolRegistry(options);

    registry.registerTool({
      name: 'scanWorkspace',
      category: ToolCategory.READ,
      description: 'Scan workspace directory layout and package metadata.',
      requiresApproval: false,
      execute: async ({ workspaceRoot, maxEntries }) => fileTools.scanWorkspace(workspaceRoot, { maxEntries })
    });

    registry.registerTool({
      name: 'listFiles',
      category: ToolCategory.SEARCH,
      description: 'List non-ignored files inside workspace.',
      requiresApproval: false,
      execute: async ({ workspaceRoot, pattern, maxFiles }) => searchTools.listWorkspaceFiles(workspaceRoot, { pattern, maxFiles })
    });

    registry.registerTool({
      name: 'searchText',
      category: ToolCategory.SEARCH,
      description: 'Search exact text, code patterns, declarations, or references in workspace files.',
      requiresApproval: false,
      execute: async ({ workspaceRoot, query, maxMatches, mode, signal }) => searchTools.searchWorkspaceText(workspaceRoot, query, { maxMatches, mode, signal })
    });

    registry.registerTool({
      name: 'searchFilename',
      category: ToolCategory.SEARCH,
      description: 'Find workspace files by filename or glob-like pattern.',
      requiresApproval: false,
      execute: async ({ workspaceRoot, query, maxMatches, signal }) => searchTools.searchWorkspaceByFilename(workspaceRoot, query, { maxMatches, signal })
    });

    registry.registerTool({
      name: 'searchSymbol',
      category: ToolCategory.SEARCH,
      description: 'Find function, class, or variable declarations by name.',
      requiresApproval: false,
      execute: async ({ workspaceRoot, query, symbolType, maxMatches, signal }) => searchTools.searchWorkspaceText(workspaceRoot, query, { mode: symbolType || 'function', maxMatches, signal })
    });

    registry.registerTool({
      name: 'findReferences',
      category: ToolCategory.SEARCH,
      description: 'Find text references to a symbol or identifier across workspace files.',
      requiresApproval: false,
      execute: async ({ workspaceRoot, query, maxMatches, signal }) => searchTools.searchWorkspaceText(workspaceRoot, query, { maxMatches, signal })
    });

    registry.registerTool({
      name: 'readFile',
      category: ToolCategory.READ,
      description: 'Read a single workspace file with secret redaction.',
      requiresApproval: false,
      execute: async ({ workspaceRoot, filePath, maxBytes, signal }) => fileTools.readWorkspaceFile(workspaceRoot, filePath, { maxBytes, signal })
    });

    registry.registerTool({
      name: 'preparePatch',
      category: ToolCategory.READ,
      description: 'Generate in-memory diff previews without modifying files.',
      requiresApproval: false,
      execute: async ({ workspaceRoot, proposedChanges }) => editTools.preparePatchSet(proposedChanges, { workspaceRoot })
    });

    registry.registerTool({
      name: 'applyPatch',
      category: ToolCategory.EDIT,
      description: 'Apply an approved patch batch to workspace files.',
      requiresApproval: true,
      mutatesWorkspace: true,
      execute: async ({ workspaceRoot, patchSet }, ctx) => editTools.applyApprovedPatchSet(patchSet, {
        workspaceRoot,
        approvalGranted: ctx.approvalGranted,
        taskId: ctx.taskId,
        approvedPatchId: ctx.approvedPatchId
      })
    });

    registry.registerTool({
      name: 'runCommand',
      category: ToolCategory.TERMINAL,
      description: 'Execute an approved terminal command inside workspace.',
      requiresApproval: true,
      executesShell: true,
      execute: async ({ workspaceRoot, workingDirectory, command, timeoutMs, serverStartupWaitMs, isServer, spawnFn, taskId, permissionMode }, ctx) => terminalTools.executeCommand(command, {
        workspaceRoot,
        workingDirectory,
        approvalGranted: ctx.approvalGranted,
        signal: ctx.signal,
        timeoutMs,
        serverStartupWaitMs,
        isServer,
        spawnFn,
        taskId: taskId || ctx.taskId || null,
        permissionMode: permissionMode || ctx.permissionMode || 'manual'
      })
    });

    return registry;
  }
}

module.exports = {
  AgentToolRegistry,
  ToolCategory,
  DEFAULT_STAGE_POLICY,
  DEFAULT_STAGE_01_POLICY: DEFAULT_STAGE_POLICY,
  DEFAULT_STAGE_02_POLICY,
  DEFAULT_STAGE_03_POLICY,
  DEFAULT_STAGE_04_POLICY
};
