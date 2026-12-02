'use strict';

/**
 * Workspace Search & File Listing Tools for Laven Coding Agent.
 */

const fs = require('fs');
const path = require('path');
const vscode = require('vscode');
const { scanWorkspace, readWorkspaceFile } = require('./fileTools');

function listWorkspaceFiles(workspaceRoot, options = {}) {
  const scanned = scanWorkspace(workspaceRoot, { maxEntries: options.maxFiles || 100 });
  if (!options.pattern) {
    return scanned.files;
  }
  const needle = String(options.pattern).replace(/\*/g, '').toLowerCase();
  return scanned.files.filter(f => f.toLowerCase().includes(needle));
}

function searchWorkspaceText(workspaceRoot, query, options = {}) {
  if (!workspaceRoot || !query || typeof query !== 'string') return [];
  const needle = query.toLowerCase();
  const maxMatches = options.maxMatches || 25;
  const files = listWorkspaceFiles(workspaceRoot, { maxFiles: options.maxFiles || 80 });
  const matches = [];

  for (const rel of files) {
    if (matches.length >= maxMatches) break;
    try {
      const fullPath = path.join(workspaceRoot, rel);
      const stat = fs.statSync(fullPath);
      if (stat.size > 200000) continue;
      const fileData = readWorkspaceFile(workspaceRoot, rel, { maxBytes: 100000 });
      const lines = fileData.content.split(/\r?\n/);
      for (let idx = 0; idx < lines.length; idx++) {
        if (lines[idx].toLowerCase().includes(needle)) {
          matches.push({
            filePath: rel,
            line: idx + 1,
            preview: lines[idx].trim().slice(0, 140)
          });
          if (matches.length >= maxMatches) break;
        }
      }
    } catch (_) {}
  }

  return matches;
}

const searchTools = {
  listWorkspaceFiles,
  searchWorkspaceText,
  async findFiles(pattern) {
    if (vscode && vscode.workspace && typeof vscode.workspace.findFiles === 'function') {
      return await vscode.workspace.findFiles(pattern);
    }
    return [];
  }
};

module.exports = {
  searchTools,
  listWorkspaceFiles,
  searchWorkspaceText
};
