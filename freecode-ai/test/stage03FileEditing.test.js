'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const mockVscode = {
  workspace: {
    textDocuments: [],
    workspaceFolders: [],
    getConfiguration: () => ({ get: (_k, fallback) => fallback }),
    openTextDocument: async (uri) => ({ uri }),
    applyEdit: async () => true
  },
  Uri: { file: (p) => ({ fsPath: p, scheme: 'file' }) },
  window: {
    showTextDocument: async () => {},
    showInformationMessage: async () => {},
    showWarningMessage: async () => {},
    showErrorMessage: async () => {}
  },
  WorkspaceEdit: class {}
};

const originalRequire = Module.prototype.require;
Module.prototype.require = function (id) {
  if (id === 'vscode') return mockVscode;
  return originalRequire.apply(this, arguments);
};

const {
  preparePatchSet,
  applyApprovedPatchSet,
  buildUnifiedDiff
} = require('../src/agent/tools/editTools');
const { resolveSafeWorkspacePath } = require('../src/agent/tools/fileTools');
const { classifyIntent, IntentRoute } = require('../src/agent/intentRouter');

function tempWorkspace() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'laven-stage03-'));
}

function write(root, rel, content) {
  const target = path.join(root, rel);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, 'utf8');
  return target;
}

function cleanup(root) {
  if (root && fs.existsSync(root)) fs.rmSync(root, { recursive: true, force: true });
}

const passed = [];
const failed = [];
async function test(name, fn) {
  try {
    await fn();
    passed.push(name);
    console.log(`[PASS] ${name}`);
  } catch (err) {
    failed.push({ name, error: err });
    console.error(`[FAIL] ${name}\n       ${err.stack || err.message}`);
  }
}

(async () => {
  await test('contextual fix follow-up reuses a completed investigation', async () => {
    const previousTask = {
      status: 'INVESTIGATION_COMPLETED',
      investigationCompleted: true,
      executionSummary: {
        inspectedFiles: ['calculator.js'],
        summary: 'calculator.js:2: return a - b; is the bug.'
      }
    };
    assert.strictEqual(classifyIntent('Find the bug in calculator.js', { hasWorkspace: true }).route, IntentRoute.INVESTIGATE);
    assert.strictEqual(classifyIntent('Fix this bug', { hasWorkspace: true, previousTask }).route, IntentRoute.IMPLEMENT);
  });
  await test('calculator follow-up patch remains unchanged until exact approval', async () => {
    const root = tempWorkspace();
    try {
      const original = 'function add(a, b) {\n    return a - b;\n}\n\nconsole.log(add(2, 3));\n';
      write(root, 'calculator.js', original);
      const patch = preparePatchSet([{
        filePath: 'calculator.js',
        action: 'modify',
        newContent: 'function add(a, b) {\n    return a + b;\n}\n\nconsole.log(add(2, 3));\n'
      }], { workspaceRoot: root });
      assert.strictEqual(fs.readFileSync(path.join(root, 'calculator.js'), 'utf8'), original);
      assert.strictEqual(applyApprovedPatchSet(patch, {
        workspaceRoot: root,
        approvalGranted: true,
        taskId: 'calculator-task',
        approvedPatchId: patch.patchId
      }).filesModified[0], 'calculator.js');
      assert.strictEqual(
        fs.readFileSync(path.join(root, 'calculator.js'), 'utf8'),
        'function add(a, b) {\n    return a + b;\n}\n\nconsole.log(add(2, 3));\n'
      );
    } finally { cleanup(root); }
  });

  await test('valid modification prepares a diff without changing the file', async () => {
    const root = tempWorkspace();
    try {
      const file = write(root, 'src/login.js', 'return password.length > 4;');
      const patch = preparePatchSet([{
        filePath: 'src/login.js',
        action: 'modify',
        newContent: 'return password.length >= 8;'
      }], { workspaceRoot: root });
      assert.strictEqual(patch.fileCount, 1);
      assert.ok(patch.combinedDiff.includes('- return password.length > 4;'));
      assert.strictEqual(fs.readFileSync(file, 'utf8'), 'return password.length > 4;');
    } finally { cleanup(root); }
  });

  await test('valid file creation and exact approval apply work', async () => {
    const root = tempWorkspace();
    try {
      const patch = preparePatchSet([{ filePath: 'src/helper.js', action: 'create', content: 'module.exports = {};', newContent: 'module.exports = {};'}], { workspaceRoot: root });
      assert.strictEqual(patch.fileCount, 1);
      const result = applyApprovedPatchSet(patch, {
        workspaceRoot: root,
        approvalGranted: true,
        taskId: 'task-1',
        approvedPatchId: patch.patchId
      });
      assert.deepStrictEqual(result.filesCreated, ['src/helper.js']);
      assert.strictEqual(fs.readFileSync(path.join(root, 'src/helper.js'), 'utf8'), 'module.exports = {};');
    } finally { cleanup(root); }
  });

  await test('approval is required and rejections do not modify files', async () => {
    const root = tempWorkspace();
    try {
      write(root, 'app.js', 'before');
      const patch = preparePatchSet([{ filePath: 'app.js', action: 'modify', newContent: 'after' }], { workspaceRoot: root });
      assert.throws(() => applyApprovedPatchSet(patch, { workspaceRoot: root, taskId: 'task-1', approvedPatchId: patch.patchId }), err => err.code === 'APPROVAL_REQUIRED');
      assert.strictEqual(fs.readFileSync(path.join(root, 'app.js'), 'utf8'), 'before');
    } finally { cleanup(root); }
  });

  await test('malformed JSON structure and missing properties are rejected', async () => {
    const root = tempWorkspace();
    try {
      assert.throws(() => preparePatchSet([{ filePath: 'x.js' }], { workspaceRoot: root }), err => err.code === 'MISSING_PATCH_PROPERTY');
      assert.throws(() => preparePatchSet('not an array', { workspaceRoot: root }), err => err.code === 'MALFORMED_PATCH');
      assert.doesNotThrow(() => preparePatchSet([], { workspaceRoot: root }));
    } finally { cleanup(root); }
  });

  await test('empty patch, duplicate operations, and delete actions are rejected or empty', async () => {
    const root = tempWorkspace();
    try {
      assert.strictEqual(preparePatchSet([], { workspaceRoot: root }).fileCount, 0);
      write(root, 'a.js', 'before');
      assert.throws(() => preparePatchSet([
        { filePath: 'a.js', action: 'modify', newContent: 'x' },
        { filePath: './a.js', action: 'modify', newContent: 'y' }
      ], { workspaceRoot: root }), err => err.code === 'DUPLICATE_PATCH_OPERATION');
      assert.throws(() => preparePatchSet([{ filePath: 'a.js', action: 'delete' }], { workspaceRoot: root }), err => err.code === 'UNSUPPORTED_PATCH_ACTION');
    } finally { cleanup(root); }
  });

  await test('targeted edits validate exact line ranges and text', async () => {
    const root = tempWorkspace();
    try {
      write(root, 'login.js', 'function login() {\n  return false;\n}');
      const patch = preparePatchSet([{ filePath: 'login.js', action: 'modify', edits: [
        { startLine: 2, endLine: 2, expectedText: '  return false;', replacementText: '  return true;' }
      ] }], { workspaceRoot: root });
      applyApprovedPatchSet(patch, { workspaceRoot: root, approvalGranted: true, taskId: 'task-1', approvedPatchId: patch.patchId });
      assert.strictEqual(fs.readFileSync(path.join(root, 'login.js'), 'utf8'), 'function login() {\n  return true;\n}');
      assert.throws(() => preparePatchSet([{ filePath: 'login.js', action: 'modify', edits: [
        { startLine: 0, endLine: 2, expectedText: 'x', replacementText: 'y' }
      ] }], { workspaceRoot: root }), err => err.code === 'MALFORMED_LINE_RANGE');
    } finally { cleanup(root); }
  });

  await test('ambiguous and stale expected text are rejected', async () => {
    const root = tempWorkspace();
    try {
      write(root, 'a.js', 'one\ntwo');
      assert.throws(() => preparePatchSet([{ filePath: 'a.js', action: 'modify', edits: [
        { startLine: 1, endLine: 1, expectedText: 'wrong', replacementText: 'fixed' }
      ] }], { workspaceRoot: root }), err => err.code === 'AMBIGUOUS_EXPECTED_TEXT');
      assert.throws(() => preparePatchSet([{ filePath: 'a.js', action: 'modify', expectedContentHash: 'wrong', newContent: 'fixed' }], { workspaceRoot: root }), err => err.code === 'STALE_SOURCE_CONTENT');
    } finally { cleanup(root); }
  });

  await test('workspace traversal, absolute outside paths, sensitive and git paths are blocked', async () => {
    const root = tempWorkspace();
    const outside = tempWorkspace();
    try {
      write(root, '.env', 'SECRET=x');
      write(root, 'credentials.json', '{}');
      write(root, '.git/config', 'x');
      write(outside, 'outside.js', 'outside');
      assert.throws(() => preparePatchSet([{ filePath: '../outside/outside.js', action: 'create', newContent: 'x' }], { workspaceRoot: root }), err => err.code === 'PATH_OUTSIDE_WORKSPACE');
      assert.throws(() => preparePatchSet([{ filePath: path.join(outside, 'outside.js'), action: 'modify', newContent: 'x' }], { workspaceRoot: root }), err => err.code === 'PATH_OUTSIDE_WORKSPACE');
      assert.throws(() => preparePatchSet([{ filePath: '.env', action: 'modify', newContent: 'x' }], { workspaceRoot: root }), err => err.code === 'SENSITIVE_FILE_BLOCKED');
      assert.throws(() => preparePatchSet([{ filePath: 'credentials.json', action: 'modify', newContent: '{}' }], { workspaceRoot: root }), err => err.code === 'SENSITIVE_FILE_BLOCKED');
      assert.throws(() => preparePatchSet([{ filePath: '.git/config', action: 'modify', newContent: 'x' }], { workspaceRoot: root }), err => err.code === 'SENSITIVE_FILE_BLOCKED');
    } finally { cleanup(root); cleanup(outside); }
  });

  await test('symlinks, generated directories, and binary types are blocked', async () => {
    const root = tempWorkspace();
    const outside = tempWorkspace();
    try {
      write(outside, 'outside.js', 'outside');
      fs.symlinkSync(outside, path.join(root, 'link'), 'junction');
      assert.throws(() => preparePatchSet([{ filePath: 'link/outside.js', action: 'modify', newContent: 'x' }], { workspaceRoot: root }), err => err.code === 'SYMLINK_BLOCKED');
      assert.throws(() => preparePatchSet([{ filePath: 'dist/app.js', action: 'create', newContent: 'x' }], { workspaceRoot: root }), err => err.code === 'GENERATED_DIRECTORY_BLOCKED');
      write(root, 'image.png', 'png');
      assert.throws(() => preparePatchSet([{ filePath: 'image.png', action: 'modify', newContent: 'x' }], { workspaceRoot: root }), err => err.code === 'UNSUPPORTED_FILE_TYPE');
    } finally { cleanup(root); cleanup(outside); }
  });

  await test('changed original file invalidates the approved snapshot', async () => {
    const root = tempWorkspace();
    try {
      write(root, 'a.js', 'before');
      const patch = preparePatchSet([{ filePath: 'a.js', action: 'modify', newContent: 'after' }], { workspaceRoot: root });
      write(root, 'a.js', 'user changed it');
      assert.throws(() => applyApprovedPatchSet(patch, { workspaceRoot: root, approvalGranted: true, taskId: 'task-1', approvedPatchId: patch.patchId }), err => err.code === 'STALE_SOURCE_CONTENT');
      assert.strictEqual(fs.readFileSync(path.join(root, 'a.js'), 'utf8'), 'user changed it');
    } finally { cleanup(root); }
  });

  await test('approval mismatch and modified patch fingerprint are rejected', async () => {
    const root = tempWorkspace();
    try {
      write(root, 'a.js', 'before');
      const patch = preparePatchSet([{ filePath: 'a.js', action: 'modify', newContent: 'after' }], { workspaceRoot: root });
      assert.throws(() => applyApprovedPatchSet(patch, { workspaceRoot: root, approvalGranted: true, taskId: 'task-1', approvedPatchId: 'wrong' }), err => err.code === 'APPROVAL_MISMATCH');
      patch.files[0].newContent = 'tampered';
      assert.throws(() => applyApprovedPatchSet(patch, { workspaceRoot: root, approvalGranted: true, taskId: 'task-1', approvedPatchId: patch.patchId }), err => err.code === 'PATCH_MODIFIED_AFTER_APPROVAL');
    } finally { cleanup(root); }
  });

  await test('diff preview reports exact added and removed lines', async () => {
    const diff = buildUnifiedDiff('a.js', 'old\nsame', 'new\nsame', 'modify');
    assert.ok(diff.diffPreview.includes('- old'));
    assert.ok(diff.diffPreview.includes('+ new'));
    assert.strictEqual(diff.linesRemoved, 1);
    assert.strictEqual(diff.linesAdded, 1);
  });

  await test('failed or partial application rolls back changed files', async () => {
    const root = tempWorkspace();
    try {
      write(root, 'a.js', 'A');
      write(root, 'b.js', 'B');
      const patch = preparePatchSet([
        { filePath: 'a.js', action: 'modify', newContent: 'AA' },
        { filePath: 'b.js', action: 'modify', newContent: 'BB' }
      ], { workspaceRoot: root });
      write(root, 'b.js', 'newer user change');
      assert.throws(() => applyApprovedPatchSet(patch, { workspaceRoot: root, approvalGranted: true, taskId: 'task-1', approvedPatchId: patch.patchId }), err => err.code === 'STALE_SOURCE_CONTENT');
      assert.strictEqual(fs.readFileSync(path.join(root, 'a.js'), 'utf8'), 'A');
      assert.strictEqual(fs.readFileSync(path.join(root, 'b.js'), 'utf8'), 'newer user change');
    } finally { cleanup(root); }
  });

  console.log(`\nStage 03 test summary: ${passed.length} passed, ${failed.length} failed`);
  if (failed.length) process.exitCode = 1;
})();
