'use strict';

/**
 * File Patch Preparation & Approval-Gated Application System.
 * Never modifies workspace files during preparePatchSet().
 * applyApprovedPatchSet() strictly requires explicit approvalGranted === true.
 */

const fs = require('fs');
const path = require('path');
const vscode = require('vscode');
const { resolveSafeWorkspacePath, SENSITIVE_FILE_RX } = require('./fileTools');

/**
 * Produce a concise readable diff preview comparing old and new file contents.
 * @param {string} relPath
 * @param {string} oldContent
 * @param {string} newContent
 * @param {string} [action]
 */
function buildUnifiedDiff(relPath, oldContent, newContent, action = 'modify') {
  if (action === 'delete') {
    const oldLines = String(oldContent || '').split(/\r?\n/);
    return {
      linesAdded: 0,
      linesRemoved: oldLines.length,
      diffPreview: [
        `--- a/${relPath}`,
        `+++ /dev/null`,
        ...oldLines.slice(0, 40).map(l => `- ${l}`),
        oldLines.length > 40 ? `... (${oldLines.length - 40} more removed lines)` : ''
      ].filter(Boolean).join('\n')
    };
  }

  const oldLines = action === 'create' ? [] : String(oldContent || '').split(/\r?\n/);
  const newLines = String(newContent || '').split(/\r?\n/);

  let prefixLen = 0;
  while (
    prefixLen < oldLines.length &&
    prefixLen < newLines.length &&
    oldLines[prefixLen] === newLines[prefixLen]
  ) {
    prefixLen++;
  }

  let oldTail = oldLines.length - 1;
  let newTail = newLines.length - 1;
  while (
    oldTail >= prefixLen &&
    newTail >= prefixLen &&
    oldLines[oldTail] === newLines[newTail]
  ) {
    oldTail--;
    newTail--;
  }

  const removedSlice = oldLines.slice(prefixLen, oldTail + 1);
  const addedSlice = newLines.slice(prefixLen, newTail + 1);
  const headerPrefix = action === 'create' ? `--- /dev/null` : `--- a/${relPath}`;

  const previewLines = [
    headerPrefix,
    `+++ b/${relPath}`,
    `@@ -${prefixLen + 1},${removedSlice.length} +${prefixLen + 1},${addedSlice.length} @@`
  ];

  const contextStart = Math.max(0, prefixLen - 2);
  for (let i = contextStart; i < prefixLen; i++) {
    previewLines.push(`  ${oldLines[i]}`);
  }
  removedSlice.slice(0, 25).forEach(line => previewLines.push(`- ${line}`));
  if (removedSlice.length > 25) previewLines.push(`... (${removedSlice.length - 25} more removed lines)`);
  addedSlice.slice(0, 35).forEach(line => previewLines.push(`+ ${line}`));
  if (addedSlice.length > 35) previewLines.push(`... (${addedSlice.length - 35} more added lines)`);

  return {
    linesAdded: addedSlice.length,
    linesRemoved: removedSlice.length,
    diffPreview: previewLines.join('\n')
  };
}

/**
 * Prepare proposed file changes in memory with concise diff previews.
 * Touches ZERO files on disk.
 * @param {Array<{ filePath: string, action?: 'create'|'modify'|'delete', newContent?: string, reason?: string }>} proposedChanges
 * @param {object} options
 * @param {string} options.workspaceRoot
 */
function preparePatchSet(proposedChanges, options = {}) {
  const { workspaceRoot } = options;
  if (!workspaceRoot) {
    throw new Error('workspaceRoot is required to prepare patches.');
  }
  if (!Array.isArray(proposedChanges) || proposedChanges.length === 0) {
    return {
      patchId: `patch_${Date.now()}_empty`,
      fileCount: 0,
      files: [],
      combinedDiff: ''
    };
  }

  const preparedFiles = [];

  for (const change of proposedChanges) {
    if (!change || !change.filePath) continue;
    const { absPath, relPath } = resolveSafeWorkspacePath(workspaceRoot, change.filePath);
    if (SENSITIVE_FILE_RX.test(path.basename(absPath))) {
      const err = new Error(`Refusing to propose edits to sensitive file "${relPath}".`);
      err.code = 'SENSITIVE_FILE_BLOCKED';
      throw err;
    }

    const exists = fs.existsSync(absPath);
    let action = change.action || (exists ? 'modify' : 'create');
    if (action === 'modify' && !exists) action = 'create';

    const oldContent = exists ? fs.readFileSync(absPath, 'utf8') : '';
    const newContent = action === 'delete' ? '' : String(change.newContent !== undefined ? change.newContent : '');
    const diff = buildUnifiedDiff(relPath, oldContent, newContent, action);

    preparedFiles.push({
      filePath: relPath,
      absPath,
      action,
      reason: change.reason || '',
      linesAdded: diff.linesAdded,
      linesRemoved: diff.linesRemoved,
      diffPreview: diff.diffPreview,
      newContent,
      oldContent
    });
  }

  const patchId = `patch_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  return {
    patchId,
    fileCount: preparedFiles.length,
    files: preparedFiles,
    combinedDiff: preparedFiles.map(f => f.diffPreview).join('\n\n')
  };
}

/**
 * Apply a prepared patch set ONLY after explicit user approval.
 * Rejects immediately with APPROVAL_REQUIRED if approvalGranted !== true.
 * @param {object} patchSet
 * @param {object} options
 */
function applyApprovedPatchSet(patchSet, options = {}) {
  if (options.approvalGranted !== true) {
    const err = new Error('Cannot modify workspace files without explicit user approval.');
    err.code = 'APPROVAL_REQUIRED';
    throw err;
  }
  if (!patchSet || !Array.isArray(patchSet.files) || patchSet.files.length === 0) {
    return { filesCreated: [], filesModified: [], filesDeleted: [] };
  }

  const workspaceRoot = options.workspaceRoot;
  const filesCreated = [];
  const filesModified = [];
  const filesDeleted = [];

  for (const item of patchSet.files) {
    const { absPath, relPath } = resolveSafeWorkspacePath(workspaceRoot, item.filePath);
    if (item.action === 'delete') {
      if (fs.existsSync(absPath)) {
        fs.unlinkSync(absPath);
        filesDeleted.push(relPath);
      }
      continue;
    }

    const existedBefore = fs.existsSync(absPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, item.newContent, 'utf8');

    if (existedBefore && item.action !== 'create') {
      filesModified.push(relPath);
    } else {
      filesCreated.push(relPath);
    }
  }

  return {
    filesCreated,
    filesModified,
    filesDeleted
  };
}

const editTools = {
  buildUnifiedDiff,
  preparePatchSet,
  applyApprovedPatchSet,
  async applyEdit(uri, range, newText, options = {}) {
    if (options.approvalGranted !== true) {
      const err = new Error('Cannot apply workspace edit without explicit user approval.');
      err.code = 'APPROVAL_REQUIRED';
      throw err;
    }
    const workspaceEdit = new vscode.WorkspaceEdit();
    workspaceEdit.replace(uri, range, newText);
    return await vscode.workspace.applyEdit(workspaceEdit);
  }
};

module.exports = {
  editTools,
  buildUnifiedDiff,
  preparePatchSet,
  applyApprovedPatchSet
};
