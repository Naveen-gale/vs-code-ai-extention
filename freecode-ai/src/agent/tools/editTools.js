'use strict';

/**
 * File Patch Preparation & Approval-Gated Application System.
 * Never modifies workspace files during preparePatchSet().
 * applyApprovedPatchSet() strictly requires explicit approvalGranted === true.
 */

const fs = require('fs');
const path = require('path');
const vscode = require('vscode');
const { resolveSafeWorkspacePath, SENSITIVE_FILE_RX, isSupportedTextFile } = require('./fileTools');
const { validateProposedFileContent } = require('./codeValidator');
const crypto = require('crypto');
const { TextDecoder } = require('util');

const MAX_PATCH_BYTES = 1024 * 1024;
const MAX_PATCH_FILES = 35;
const MAX_EDIT_FILE_BYTES = 256 * 1024;
const GENERATED_DIRS = new Set([
  'node_modules', 'dist', 'build', 'out', 'target', 'coverage', 'generated',
  '.next', '.nuxt', '.cache', '.turbo', 'vendor', '.git'
]);
const BINARY_OR_UNEXPECTED_EXT = /\.(?:png|jpe?g|gif|ico|webp|woff2?|ttf|otf|eot|pdf|zip|gz|tar|7z|rar|vsix|exe|dll|so|dylib|bin|class|jar|war|pyc|mp4|mp3|wav|sqlite|db)$/i;

function validateObjectiveFileScope(normalizedPath, options = {}) {
  const goal = String(options.goal || '');
  if (!goal) return;

  const isBackendOrProviderTask = /\b(?:provider|failover|fallback|gemini|groq|freellmapi|mistral|openrouter|cohere|ollama|openai|deepseek|huggingface|nvidia|cloudflare|api\s*key|terminal|spawn|command\s*policy|router)\b/i.test(goal);
  const mentionsFrontendOrTheme = /\b(?:frontend|react|vite|ui|theme|usetheme|hook|hooks|component|navbar|sidebar|css|html|dashboard|page|pages|jsx|tsx)\b/i.test(goal);
  if (isBackendOrProviderTask && !mentionsFrontendOrTheme) {
    const isFrontendOrThemeTarget = /^(?:frontend|client|web)\//i.test(normalizedPath) ||
      /(?:^|\/)(?:useTheme|Sidebar|Navbar|DashboardLayout|StatCard|ProjectCard|ActivityFeed)\.[a-z]+$/i.test(normalizedPath) ||
      /\.(?:css|scss|html)$/i.test(normalizedPath);
    if (isFrontendOrThemeTarget) {
      const err = new Error(`Rejected unrelated file modification "${normalizedPath}" for a provider/failover/terminal task.`);
      err.code = 'UNRELATED_FILE_TARGET';
      err.stage = 'patch_generation';
      err.filePath = normalizedPath;
      throw err;
    }
  }
}

function sha256(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
}

function stablePatchFingerprint(files) {
  const canonical = files.map((file) => ({
    filePath: file.filePath,
    action: file.action,
    oldContentHash: file.oldContentHash,
    newContentHash: file.newContentHash
  }));
  return `patch_${sha256(JSON.stringify(canonical)).slice(0, 32)}`;
}

function assertTextEncoding(buffer) {
  for (let i = 0; i < buffer.length; i++) {
    if (buffer[i] === 0) {
      const err = new Error('Binary file content is not supported for patch editing.');
      err.code = 'BINARY_FILE_BLOCKED';
      throw err;
    }
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch (_) {
    const err = new Error('File content must be valid UTF-8.');
    err.code = 'INVALID_ENCODING';
    throw err;
  }
}

function applyTargetedEdits(oldContent, edits) {
  if (!Array.isArray(edits) || edits.length === 0) {
    const err = new Error('At least one targeted edit is required.');
    err.code = 'MISSING_PATCH_PROPERTY';
    throw err;
  }

  const lineEnding = oldContent.includes('\r\n') ? '\r\n' : '\n';
  const lines = oldContent.split(/\r?\n/);

  const validated = edits.map((edit) => {
    if (!edit || typeof edit !== 'object') {
      const err = new Error('Targeted edits must be objects.');
      err.code = 'MALFORMED_PATCH';
      throw err;
    }
    const startLine = edit.startLine;
    const endLine = edit.endLine;
    if (!Number.isInteger(startLine) || !Number.isInteger(endLine) ||
        startLine < 1 || endLine < startLine || endLine > lines.length) {
      const err = new Error('Malformed targeted edit line range.');
      err.code = 'MALFORMED_LINE_RANGE';
      throw err;
    }
    if (typeof edit.expectedText !== 'string' || typeof edit.replacementText !== 'string') {
      const err = new Error('Targeted edits require expectedText and replacementText strings.');
      err.code = 'MISSING_PATCH_PROPERTY';
      throw err;
    }
    let effectiveStart = startLine;
    let effectiveEnd = endLine;
    const actualNormalized = lines.slice(startLine - 1, endLine).join('\n');
    const expectedNormalized = edit.expectedText.replace(/\r\n/g, '\n');
    if (actualNormalized !== expectedNormalized) {
      // If the LLM was off by a few lines, relocate only if expectedText occurs uniquely once in the file
      const expectedLines = expectedNormalized.split('\n');
      const matches = [];
      if (expectedNormalized.length > 0 && expectedLines.length <= lines.length) {
        for (let i = 0; i <= lines.length - expectedLines.length; i++) {
          if (lines.slice(i, i + expectedLines.length).join('\n') === expectedNormalized) {
            matches.push({ start: i + 1, end: i + expectedLines.length });
          }
        }
      }
      if (matches.length === 1) {
        effectiveStart = matches[0].start;
        effectiveEnd = matches[0].end;
      } else if (matches.length === 0 && expectedNormalized.trim().length > 0 && expectedLines.length <= lines.length) {
        const expectedTrimmed = expectedLines.map(l => l.trim()).join('\n');
        const trimmedMatches = [];
        for (let i = 0; i <= lines.length - expectedLines.length; i++) {
          if (lines.slice(i, i + expectedLines.length).map(l => l.trim()).join('\n') === expectedTrimmed) {
            trimmedMatches.push({ start: i + 1, end: i + expectedLines.length });
          }
        }
        if (trimmedMatches.length === 1) {
          effectiveStart = trimmedMatches[0].start;
          effectiveEnd = trimmedMatches[0].end;
        } else {
          const err = new Error(`Ambiguous or stale expectedText at lines ${startLine}-${endLine}.`);
          err.code = 'AMBIGUOUS_EXPECTED_TEXT';
          err.actualPreview = actualNormalized.slice(0, 400);
          throw err;
        }
      } else {
        const err = new Error(`Ambiguous or stale expectedText at lines ${startLine}-${endLine}.`);
        err.code = 'AMBIGUOUS_EXPECTED_TEXT';
        err.actualPreview = actualNormalized.slice(0, 400);
        throw err;
      }
    }
    return {
      startLine: effectiveStart,
      endLine: effectiveEnd,
      replacementLines: edit.replacementText.replace(/\r\n/g, '\n').split('\n')
    };
  });

  // Sort ascending to verify no overlapping ranges, then apply descending
  const sortedAsc = [...validated].sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine);
  for (let i = 1; i < sortedAsc.length; i++) {
    if (sortedAsc[i].startLine <= sortedAsc[i - 1].endLine) {
      const err = new Error(`Overlapping targeted edit ranges (${sortedAsc[i - 1].startLine}-${sortedAsc[i - 1].endLine} and ${sortedAsc[i].startLine}-${sortedAsc[i].endLine}).`);
      err.code = 'MALFORMED_LINE_RANGE';
      throw err;
    }
  }

  const replacementLines = [...lines];
  for (const edit of sortedAsc.reverse()) {
    replacementLines.splice(
      edit.startLine - 1,
      edit.endLine - edit.startLine + 1,
      ...edit.replacementLines
    );
  }
  return replacementLines.join(lineEnding);
}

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
  if (!Array.isArray(proposedChanges)) {
    const err = new Error('Patch changes must be an array.');
    err.code = 'MALFORMED_PATCH';
    throw err;
  }
  if (proposedChanges.length === 0) return { patchId: null, fileCount: 0, files: [], combinedDiff: '' };
  if (proposedChanges.length > MAX_PATCH_FILES) {
    const err = new Error(`Patch exceeds the ${MAX_PATCH_FILES}-file limit.`);
    err.code = 'PATCH_TOO_LARGE';
    throw err;
  }

  const preparedFiles = [];
  const seenPaths = new Set();
  let patchBytes = 0;

  for (const change of proposedChanges) {
    if (!change || typeof change !== 'object' || Array.isArray(change)) {
      const err = new Error('Each patch change must be an object.');
      err.code = 'MALFORMED_PATCH';
      throw err;
    }
    if (typeof change.filePath !== 'string' || !change.filePath.trim()) {
      const err = new Error('A filePath is required for every patch change.');
      err.code = 'MISSING_PATCH_PROPERTY';
      throw err;
    }
    const { absPath, relPath } = resolveSafeWorkspacePath(workspaceRoot, change.filePath);
    const normalized = relPath.replace(/\\/g, '/');
    validateObjectiveFileScope(normalized, options);
    if (seenPaths.has(normalized)) {
      const err = new Error(`Duplicate patch operation for "${normalized}".`);
      err.code = 'DUPLICATE_PATCH_OPERATION';
      throw err;
    }
    seenPaths.add(normalized);
    const pathParts = normalized.split('/');
    if (pathParts.some((part) => GENERATED_DIRS.has(part.toLowerCase()))) {
      const err = new Error(`Generated or excluded directory is not editable: "${normalized}".`);
      err.code = 'GENERATED_DIRECTORY_BLOCKED';
      throw err;
    }
    if (SENSITIVE_FILE_RX.test(path.basename(absPath))) {
      const err = new Error(`Refusing to propose edits to sensitive file "${relPath}".`);
      err.code = 'SENSITIVE_FILE_BLOCKED';
      throw err;
    }
    if (BINARY_OR_UNEXPECTED_EXT.test(path.basename(absPath)) || !isSupportedTextFile(absPath)) {
      const err = new Error(`Unexpected or binary file type is not editable: "${relPath}".`);
      err.code = 'UNSUPPORTED_FILE_TYPE';
      throw err;
    }

    const exists = fs.existsSync(absPath);
    let action = change.action || (exists ? 'modify' : 'create');
    const deleteAllowed = options.allowDelete === true && change.explicitDelete === true;
    if (!['modify', 'create'].includes(action) && !(action === 'delete' && deleteAllowed)) {
      const err = new Error(`Unsupported patch action "${action}".`);
      err.code = 'UNSUPPORTED_PATCH_ACTION';
      throw err;
    }
    if (action === 'modify' && !exists) {
      const err = new Error(`Cannot modify missing file "${normalized}".`);
      err.code = 'FILE_NOT_FOUND';
      throw err;
    }
    if (action === 'delete' && !exists) {
      const err = new Error(`Cannot delete missing file "${normalized}".`);
      err.code = 'FILE_NOT_FOUND';
      throw err;
    }
    if (action === 'create' && exists) {
      const err = new Error(`Cannot create existing file "${normalized}".`);
      err.code = 'CREATE_TARGET_EXISTS';
      throw err;
    }

    const oldContent = exists ? assertTextEncoding(fs.readFileSync(absPath)) : '';
    const oldContentHash = sha256(oldContent);
    if (change.expectedContentHash && change.expectedContentHash !== oldContentHash) {
      const err = new Error(`Source content changed before patch preparation: "${normalized}".`);
      err.code = 'STALE_SOURCE_CONTENT';
      throw err;
    }

    let newContent;
    if (action === 'delete') {
      newContent = '';
    } else if (Array.isArray(change.edits)) {
      if (action !== 'modify') {
        const err = new Error('Targeted edits are only supported for existing files.');
        err.code = 'MALFORMED_PATCH';
        throw err;
      }
      try {
        newContent = applyTargetedEdits(oldContent, change.edits);
      } catch (editErr) {
        if (!editErr.filePath) editErr.filePath = normalized;
        throw editErr;
      }
    } else {
      if (typeof change.newContent !== 'string') {
        const err = new Error(`A newContent string is required for "${normalized}".`);
        err.code = 'MISSING_PATCH_PROPERTY';
        throw err;
      }
      newContent = change.newContent;
    }
    if (Buffer.byteLength(newContent, 'utf8') > MAX_EDIT_FILE_BYTES) {
      const err = new Error(`Proposed content for "${normalized}" exceeds the file size limit.`);
      err.code = 'PATCH_TOO_LARGE';
      throw err;
    }
    patchBytes += Buffer.byteLength(newContent, 'utf8');
    if (patchBytes > MAX_PATCH_BYTES) {
      const err = new Error(`Patch exceeds the ${MAX_PATCH_BYTES}-byte limit.`);
      err.code = 'PATCH_TOO_LARGE';
      throw err;
    }
    const diff = buildUnifiedDiff(relPath, oldContent, newContent, action);
    const isTargetedEdit = Array.isArray(change.edits) && change.edits.length > 0;

    if (action === 'modify' && !isTargetedEdit && !options.allowRewrite && !change.fullRewriteReason) {
      const oldLineCount = oldContent.split(/\r?\n/).filter(l => l.trim().length > 0).length;
      if (oldLineCount >= 12 && diff.linesRemoved >= 8 && (diff.linesAdded + diff.linesRemoved) >= Math.ceil(oldLineCount * 0.9)) {
        const err = new Error(`Rejected unnecessary full-file rewrite for "${normalized}". Use targeted edits instead.`);
        err.code = 'UNNECESSARY_FULL_REWRITE';
        err.stage = 'patch_generation';
        throw err;
      }
    }

    const validation = validateProposedFileContent(relPath, newContent, oldContent, {
      action,
      allowRewrite: options.allowRewrite,
      fullRewriteReason: change.fullRewriteReason
    });
    if (!validation.valid) {
      const err = new Error(validation.error || `Validation failed for "${normalized}".`);
      err.code = validation.code || 'PATCH_VALIDATION_FAILED';
      err.stage = 'patch_generation';
      throw err;
    }

    const description = String(change.reason || change.description || '').trim();
    preparedFiles.push({
      taskId: options.taskId || null,
      filePath: relPath,
      absPath,
      action,
      reason: description,
      description,
      isTargetedEdit,
      oldContentHash,
      newContentHash: sha256(newContent),
      linesAdded: diff.linesAdded,
      linesRemoved: diff.linesRemoved,
      diffPreview: diff.diffPreview,
      newContent,
      oldContent,
      validation,
      validationStatus: 'VALID'
    });
  }

  const patchId = stablePatchFingerprint(preparedFiles);
  const patchFingerprint = patchId;
  const validationChecks = preparedFiles.map(f => ({
    filePath: f.filePath,
    checked: Boolean(f.validation && f.validation.checked),
    valid: Boolean(!f.validation || f.validation.valid),
    validator: f.validation ? f.validation.validator : null,
    limitation: f.validation ? f.validation.limitation : null
  }));
  return {
    taskId: options.taskId || null,
    patchId,
    patchFingerprint,
    validationStatus: 'VALID',
    validationChecks,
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
  if (!patchSet || !Array.isArray(patchSet.files)) {
    const err = new Error('Malformed patch set.');
    err.code = 'MALFORMED_PATCH';
    throw err;
  }
  if (!options.taskId || !options.approvedPatchId || options.approvedPatchId !== patchSet.patchId) {
    const err = new Error('Approval is not bound to this exact patch and task.');
    err.code = 'APPROVAL_MISMATCH';
    throw err;
  }
  if (stablePatchFingerprint(patchSet.files) !== patchSet.patchId) {
    const err = new Error('The prepared patch was modified after approval.');
    err.code = 'PATCH_MODIFIED_AFTER_APPROVAL';
    throw err;
  }
  for (const item of patchSet.files) {
    if (typeof item.newContent !== 'string' || sha256(item.newContent) !== item.newContentHash) {
      const err = new Error('The proposed file content was modified after approval.');
      err.code = 'PATCH_MODIFIED_AFTER_APPROVAL';
      throw err;
    }
  }
  if (!patchSet || !Array.isArray(patchSet.files) || patchSet.files.length === 0) {
    return { filesCreated: [], filesModified: [], filesDeleted: [] };
  }

  const workspaceRoot = options.workspaceRoot;
  const filesCreated = [];
  const filesModified = [];
  const filesDeleted = [];
  const backups = [];

  try {
    for (const item of patchSet.files) {
      const { absPath, relPath } = resolveSafeWorkspacePath(workspaceRoot, item.filePath);
      const existedBefore = fs.existsSync(absPath);
      const currentContent = existedBefore ? assertTextEncoding(fs.readFileSync(absPath)) : '';
      if (sha256(currentContent) !== item.oldContentHash) {
        const err = new Error(`Source file changed since approval: "${relPath}". Patch rejected.`);
        err.code = 'STALE_SOURCE_CONTENT';
        throw err;
      }
      if (item.action === 'create' && existedBefore) {
        const err = new Error(`Create target already exists: "${relPath}".`);
        err.code = 'CREATE_TARGET_EXISTS';
        throw err;
      }
      if (item.action === 'modify' && !existedBefore) {
        const err = new Error(`Modify target disappeared: "${relPath}".`);
        err.code = 'FILE_NOT_FOUND';
        throw err;
      }
      if (item.action === 'delete' && !existedBefore) {
        const err = new Error(`Delete target disappeared: "${relPath}".`);
        err.code = 'FILE_NOT_FOUND';
        throw err;
      }
      backups.push({ absPath, existedBefore, content: currentContent, relPath });
    }

    for (let i = 0; i < patchSet.files.length; i++) {
      const item = patchSet.files[i];
      const backup = backups[i];
      if (item.action === 'delete') {
        fs.unlinkSync(backup.absPath);
        if (fs.existsSync(backup.absPath)) {
          throw new Error(`File deletion verification failed: "${backup.relPath}".`);
        }
        filesDeleted.push(backup.relPath);
        continue;
      }
      fs.mkdirSync(path.dirname(backup.absPath), { recursive: true });
      fs.writeFileSync(backup.absPath, item.newContent, 'utf8');
      if (assertTextEncoding(fs.readFileSync(backup.absPath)) !== item.newContent) {
        throw new Error(`File write verification failed: "${backup.relPath}".`);
      }
      if (item.action === 'create') filesCreated.push(backup.relPath);
      else filesModified.push(backup.relPath);
    }
  } catch (err) {
    for (const backup of backups.reverse()) {
      try {
        if (backup.existedBefore) fs.writeFileSync(backup.absPath, backup.content, 'utf8');
        else if (fs.existsSync(backup.absPath)) fs.unlinkSync(backup.absPath);
      } catch (_) {}
    }
    throw err;
  }

  return {
    filesCreated,
    filesModified,
    filesDeleted,
    verified: true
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
  applyApprovedPatchSet,
  validateObjectiveFileScope
};
