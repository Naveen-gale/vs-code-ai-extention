(function () {
  const vscode = typeof acquireVsCodeApi === 'function' ? acquireVsCodeApi() : null;

  // DOM Elements - Tabs
  const tabButtons = document.querySelectorAll('.tab-btn');
  const tabContents = document.querySelectorAll('.tab-content');

  // DOM Elements - Chat
  const messagesContainer = document.getElementById('messages-container');
  const emptyState = document.getElementById('empty-state');
  const promptInput = document.getElementById('prompt-input');
  const sendBtn = document.getElementById('btn-send');
  const composerProviderBtn = document.getElementById('composer-provider-btn');
  const composerProviderIcon = document.getElementById('composer-provider-icon');
  const composerProviderLabel = document.getElementById('composer-provider-label');
  const composerProviderMenu = document.getElementById('composer-provider-menu');
  const composerProviderList = document.getElementById('composer-provider-list');
  const btnProviderMenuRefresh = document.getElementById('btn-provider-menu-refresh');
  const btnMenuAddProvider = document.getElementById('btn-menu-add-provider');
  const btnMenuViewUsage = document.getElementById('btn-menu-view-usage');
  const btnUsageBack = document.getElementById('btn-usage-back');
  const modalProviderIcon = document.getElementById('modal-provider-icon');
  const atMentionMenu = document.getElementById('at-mention-menu');
  const slashCmdMenu = document.getElementById('slash-cmd-menu');
  const permissionModeBtn = document.getElementById('btn-permission-mode');
  const permissionModeMenu = document.getElementById('permission-mode-menu');
  const permissionModeOptions = permissionModeMenu ? permissionModeMenu.querySelectorAll('.permission-mode-option') : [];
  const newChatBtn = document.getElementById('btn-new-chat');
  const clearChatBtn = document.getElementById('btn-clear-chat');
  const typingIndicator = document.getElementById('typing-indicator');
  const pillProvider = document.getElementById('pill-provider');
  const pillSeparator = document.getElementById('pill-separator');
  const pillModel = document.getElementById('pill-model');
  const activeModelPill = document.getElementById('active-model-pill');
  const quickPromptButtons = document.querySelectorAll('.quick-prompt-btn');

  // DOM Elements - Provider Dashboard
  const providersCardsList = document.getElementById('providers-cards-list');
  const btnAddProvider = document.getElementById('btn-add-provider');
  const btnTestFailover = document.getElementById('btn-test-failover');
  const globalProviderAlert = document.getElementById('global-provider-alert');

  // DOM Elements - Manage Modal
  const manageModal = document.getElementById('manage-modal');
  const modalProviderTitle = document.getElementById('modal-provider-title');
  const modalProviderDropdown = document.getElementById('modal-provider-dropdown');
  const modalPrioritySelect = document.getElementById('modal-priority-select');
  const btnCloseModal = document.getElementById('btn-close-modal');
  const modalStatusAlert = document.getElementById('modal-status-alert');
  const modalGroupKey = document.getElementById('modal-group-key');
  const modalApiKeyInput = document.getElementById('modal-api-key-input');
  const modalMaskedKey = document.getElementById('modal-masked-key');
  const modalApiKeyLink = document.getElementById('modal-api-key-link');
  const modalGroupEndpoint = document.getElementById('modal-group-endpoint');
  const modalGroupSelectionMode = document.getElementById('modal-group-selection-mode');
  const modalEndpointLabel = document.getElementById('modal-endpoint-label');
  const modalEndpointHint = document.getElementById('modal-endpoint-hint');
  const modalEndpointInput = document.getElementById('modal-endpoint-input');
  const modalBtnSaveTestConn = document.getElementById('modal-btn-save-test-conn');
  const modalBtnSelectModel = document.getElementById('modal-btn-select-model');
  const modalBtnTestConn = document.getElementById('modal-btn-test-conn');
  const modalModelSelect = document.getElementById('modal-model-select');
  const modalModelDesc = document.getElementById('modal-model-desc');
  const modalBtnRefreshModels = document.getElementById('modal-btn-refresh-models');
  const modalBtnSaveOnly = document.getElementById('modal-btn-save-only');
  const modalBtnSaveSelectModel = document.getElementById('modal-btn-save-select-model');
  const modalBtnSaveKey = document.getElementById('modal-btn-save-key');
  const modalBtnApplyModel = document.getElementById('modal-btn-apply-model');
  const modalBtnRemove = document.getElementById('modal-btn-remove');
  const modalBtnUseNow = document.getElementById('modal-btn-use-now');
  const modalSelectionMode = document.getElementById('modal-selection-mode');

  // DOM Elements - Delete Confirmation Modal
  const confirmModal = document.getElementById('confirm-modal');
  const confirmModalTitle = document.getElementById('confirm-modal-title');
  const confirmModalMsg = document.getElementById('confirm-modal-msg');
  const btnCancelDelete = document.getElementById('btn-cancel-delete');
  const btnExecuteDelete = document.getElementById('btn-execute-delete');

  // DOM Elements - Dashboard
  const dashProviderSelect = document.getElementById('dashboard-provider-select');
  const dashCooldown = document.getElementById('dash-cooldown');
  const dashLastReq = document.getElementById('dash-last-req');
  const dashTotalReqs = document.getElementById('dash-total-reqs');
  const dashSuccessRate = document.getElementById('dash-success-rate');
  const dashRateLimits = document.getElementById('dash-rate-limits');
  const dashFailedReqs = document.getElementById('dash-failed-reqs');
  const dashTotalTokens = document.getElementById('dash-total-tokens');
  const dashPromptTokens = document.getElementById('dash-prompt-tokens');
  const dashCompTokens = document.getElementById('dash-comp-tokens');
  const dashTokenType = document.getElementById('dash-token-type');
  const refreshDashboardBtn = document.getElementById('btn-refresh-dashboard');
  const resetUsageBtn = document.getElementById('btn-reset-usage');
  const btnResetRateLimits = document.getElementById('btn-reset-rate-limits');
  const dashVelocityStatus = document.getElementById('dash-velocity-status');
  const dashVelocityDesc = document.getElementById('dash-velocity-desc');
  const dashRpm = document.getElementById('dash-rpm');
  const dashMaxRpm = document.getElementById('dash-max-rpm');
  const dashTpm = document.getElementById('dash-tpm');
  const dashMaxTpm = document.getElementById('dash-max-tpm');
  const dashTokensSaved = document.getElementById('dash-tokens-saved');
  const dashSavingsBadge = document.getElementById('dash-savings-badge');

  // DOM Elements - Unified Composer Stop & Approval Prompt
  const btnStopAgent = document.getElementById('btn-stop-agent');
  const chatApprovalBar = document.getElementById('chat-approval-bar');
  const approvalBarTitle = document.getElementById('approval-bar-title');
  const approvalSummary = document.getElementById('approval-summary');
  const approvalFilesList = document.getElementById('approval-files-list');
  const approvalWarning = document.getElementById('approval-warning');
  const approvalCommandBox = document.getElementById('approval-command-box');
  const approvalDiffPreview = document.getElementById('approval-diff-preview');
  const approvalBarActions = document.getElementById('approval-bar-actions');

  // DOM Elements - Topbar & History Drawer
  const btnToggleHistory = document.getElementById('btn-toggle-history');
  const btnSearchHistory = document.getElementById('btn-search-history');
  const btnCloseHistory = document.getElementById('btn-close-history');
  const historyBackdrop = document.getElementById('history-backdrop');
  const historyDrawer = document.getElementById('view-history');
  const chatSessionTitle = document.getElementById('chat-session-title');
  const btnTopbarMore = document.getElementById('btn-topbar-more');
  const topbarMoreMenu = document.getElementById('topbar-more-menu');
  const btnTopbarProviders = document.getElementById('btn-topbar-providers');
  const btnTopbarUsage = document.getElementById('btn-topbar-usage');
  const btnTopbarClearHistory = document.getElementById('btn-topbar-clear-history');

  // DOM Elements - Post-Completion Changed Files Bar
  const changedFilesBar = document.getElementById('changed-files-bar');
  const changedFilesList = document.getElementById('changed-files-list');
  const btnToggleChangedFiles = document.getElementById('btn-toggle-changed-files');
  const changedFilesCount = document.getElementById('changed-files-count');
  const btnDismissChangedFiles = document.getElementById('btn-dismiss-changed-files');

  // DOM Elements - History
  const historySessionsList = document.getElementById('history-sessions-list');
  const btnViewHistory = document.getElementById('btn-view-history');
  const btnHistoryNewChat = document.getElementById('btn-history-new-chat');
  const btnClearAllHistory = document.getElementById('btn-clear-all-history');
  const historySearchInput = document.getElementById('history-search-input');
  const historyBadge = document.getElementById('history-badge');

  // DOM Elements - History Confirmation Modal
  const historyConfirmModal = document.getElementById('history-confirm-modal');
  const historyConfirmTitle = document.getElementById('history-confirm-title');
  const historyConfirmMsg = document.getElementById('history-confirm-msg');
  const btnCancelHistoryDelete = document.getElementById('btn-cancel-history-delete');
  const btnExecuteHistoryDelete = document.getElementById('btn-execute-history-delete');

  // State
  let currentActiveProvider = null;
  let currentActiveModel = null;
  let currentPermissionMode = 'manual';
  let permissionModeSynced = false;
  let modalTargetProvider = null;

  const PERMISSION_MODE_LABELS = {
    manual: 'Manual (Confirm commands & file edits)',
    workspace_auto: 'Workspace Auto (Auto-run safe commands; confirm file edits)',
    full_access: 'Full Access (Auto-run commands & file edits; deletes/high-risk confirmed)'
  };

  function applyPermissionModeUi(mode) {
    const validMode = PERMISSION_MODE_LABELS[mode] ? mode : 'manual';
    currentPermissionMode = validMode;
    if (permissionModeBtn) {
      permissionModeBtn.dataset.mode = validMode;
      const label = PERMISSION_MODE_LABELS[validMode];
      permissionModeBtn.title = `Terminal Permission: ${label}`;
      permissionModeBtn.setAttribute('aria-label', `Terminal permission mode: ${label}`);
    }
    permissionModeOptions.forEach((opt) => {
      const isSelected = opt.dataset.mode === validMode;
      opt.classList.toggle('active', isSelected);
      opt.setAttribute('aria-checked', isSelected ? 'true' : 'false');
    });
  }

  function setPermissionMenuOpen(open) {
    if (!permissionModeMenu || !permissionModeBtn) return;
    permissionModeMenu.style.display = open ? 'flex' : 'none';
    permissionModeBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (open) {
      const activeOpt = permissionModeMenu.querySelector('.permission-mode-option.active') || permissionModeOptions[0];
      if (activeOpt) activeOpt.focus();
    }
  }

  if (permissionModeBtn && permissionModeMenu) {
    permissionModeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const isOpen = permissionModeMenu.style.display === 'flex';
      setPermissionMenuOpen(!isOpen);
    });
    permissionModeOptions.forEach((opt, idx) => {
      opt.addEventListener('click', (e) => {
        e.stopPropagation();
        const mode = opt.dataset.mode;
        permissionModeSynced = true;
        applyPermissionModeUi(mode);
        setPermissionMenuOpen(false);
        if (vscode) {
          vscode.postMessage({ command: 'setTerminalPermissionMode', mode });
        }
        permissionModeBtn.focus();
      });
      opt.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
          setPermissionMenuOpen(false);
          permissionModeBtn.focus();
        } else if (e.key === 'ArrowDown') {
          e.preventDefault();
          permissionModeOptions[(idx + 1) % permissionModeOptions.length].focus();
        } else if (e.key === 'ArrowUp') {
          e.preventDefault();
          permissionModeOptions[(idx - 1 + permissionModeOptions.length) % permissionModeOptions.length].focus();
        }
      });
    });
    document.addEventListener('click', (e) => {
      if (permissionModeMenu.style.display === 'flex' && !permissionModeMenu.contains(e.target) && e.target !== permissionModeBtn && !permissionModeBtn.contains(e.target)) {
        setPermissionMenuOpen(false);
      }
      if (atMentionMenu && atMentionMenu.style.display === 'flex' && !atMentionMenu.contains(e.target) && e.target !== promptInput) {
        closeAtMentionMenu();
      }
      if (slashCmdMenu && slashCmdMenu.style.display === 'flex' && !slashCmdMenu.contains(e.target) && e.target !== promptInput) {
        closeSlashCmdMenu();
      }
    });
  } else {
    document.addEventListener('click', (e) => {
      if (atMentionMenu && atMentionMenu.style.display === 'flex' && !atMentionMenu.contains(e.target) && e.target !== promptInput) {
        closeAtMentionMenu();
      }
      if (slashCmdMenu && slashCmdMenu.style.display === 'flex' && !slashCmdMenu.contains(e.target) && e.target !== promptInput) {
        closeSlashCmdMenu();
      }
    });
  }

  // Slash Search Command Autocomplete State & Helpers
  const SLASH_COMMANDS = [
    {
      cmd: '/web search ',
      label: '/web search',
      desc: 'Search the web'
    },
    {
      cmd: '/deep search ',
      label: '/deep search',
      desc: 'Deep research'
    }
  ];
  let slashCmdOpen = false;
  let slashCmdActiveIndex = 0;
  let slashCmdItems = [];

  function closeSlashCmdMenu() {
    slashCmdOpen = false;
    slashCmdActiveIndex = 0;
    slashCmdItems = [];
    if (slashCmdMenu) {
      slashCmdMenu.style.display = 'none';
      slashCmdMenu.innerHTML = '';
    }
  }

  function renderSlashCmdMenu(queryText) {
    if (!slashCmdMenu || !slashCmdOpen) return;
    const q = String(queryText || '').trim().toLowerCase();
    const filtered = SLASH_COMMANDS.filter((item) => {
      if (!q || q === '/') return true;
      return item.cmd.trim().toLowerCase().includes(q) || item.desc.toLowerCase().includes(q);
    });
    slashCmdItems = filtered;
    if (filtered.length === 0) {
      closeSlashCmdMenu();
      return;
    }
    if (slashCmdActiveIndex >= filtered.length) slashCmdActiveIndex = 0;
    if (slashCmdActiveIndex < 0) slashCmdActiveIndex = 0;

    slashCmdMenu.innerHTML = '';

    filtered.forEach((item, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `slash-cmd-item${idx === slashCmdActiveIndex ? ' active' : ''}`;
      btn.setAttribute('role', 'option');
      btn.setAttribute('aria-selected', idx === slashCmdActiveIndex ? 'true' : 'false');

      const nameEl = document.createElement('span');
      nameEl.className = 'slash-cmd-name';
      nameEl.textContent = item.label;
      btn.appendChild(nameEl);

      const descEl = document.createElement('span');
      descEl.className = 'slash-cmd-desc';
      descEl.textContent = item.desc;
      btn.appendChild(descEl);

      btn.addEventListener('mousedown', (e) => {
        e.preventDefault();
        insertSlashCmd(item);
      });
      slashCmdMenu.appendChild(btn);
    });
    slashCmdMenu.style.display = 'flex';
  }

  function insertSlashCmd(item) {
    if (!promptInput || !item) return;
    promptInput.value = item.cmd;
    const pos = item.cmd.length;
    if (typeof promptInput.setSelectionRange === 'function') {
      promptInput.setSelectionRange(pos, pos);
    }
    promptInput.style.height = 'auto';
    promptInput.style.height = Math.min(promptInput.scrollHeight, 120) + 'px';
    closeSlashCmdMenu();
    promptInput.focus();
  }

  function updateSlashCmdFromInput() {
    if (!promptInput || atMentionOpen) {
      if (slashCmdOpen) closeSlashCmdMenu();
      return;
    }
    const raw = promptInput.value || '';
    if (!raw.startsWith('/') || /^\/(?:web|deep)\s+search\s+/i.test(raw) || raw.includes('\n')) {
      if (slashCmdOpen) closeSlashCmdMenu();
      return;
    }
    const justOpened = !slashCmdOpen;
    slashCmdOpen = true;
    if (justOpened) slashCmdActiveIndex = 0;
    renderSlashCmdMenu(raw);
  }

  // @ File Mention Autocomplete State & Helpers
  let atMentionOpen = false;
  let atMentionActiveIndex = 0;
  let atMentionStartPos = -1;
  let atMentionEndPos = -1;
  let atMentionItems = [];
  let cachedWorkspaceFiles = [];
  let cachedActiveFile = null;
  let lastWorkspaceFetchAt = 0;

  function getAtMentionMatch() {
    if (!promptInput) return null;
    const cursor = typeof promptInput.selectionStart === 'number'
      ? promptInput.selectionStart
      : promptInput.value.length;
    const beforeCursor = promptInput.value.slice(0, cursor);
    const match = beforeCursor.match(/(^|\s)@([^\s@]*)$/);
    if (!match) return null;
    const atIndex = cursor - match[2].length - 1;
    return {
      start: atIndex,
      end: cursor,
      query: match[2] || ''
    };
  }

  function closeAtMentionMenu() {
    atMentionOpen = false;
    atMentionActiveIndex = 0;
    atMentionStartPos = -1;
    atMentionEndPos = -1;
    atMentionItems = [];
    if (atMentionMenu) {
      atMentionMenu.style.display = 'none';
      atMentionMenu.innerHTML = '';
    }
  }

  function filterMentionFiles(files, query, activeFile) {
    const list = Array.isArray(files) ? files : [];
    const q = String(query || '').trim().toLowerCase();
    const scored = [];
    for (const rel of list) {
      const lower = rel.toLowerCase();
      const base = rel.split('/').pop().toLowerCase();
      if (q && !lower.includes(q)) continue;
      let score = 0;
      if (activeFile && rel === activeFile) score += 200;
      if (!q) score += 10;
      else if (base === q) score += 120;
      else if (base.startsWith(q)) score += 90;
      else if (base.includes(q)) score += 60;
      else if (lower.startsWith(q)) score += 40;
      else score += 20;
      scored.push({ rel, score });
    }
    scored.sort((a, b) => b.score - a.score || a.rel.localeCompare(b.rel));
    return scored.slice(0, 50).map(s => s.rel);
  }

  function renderAtMentionMenu(query = '') {
    if (!atMentionMenu || !atMentionOpen) return;
    const filtered = filterMentionFiles(cachedWorkspaceFiles, query, cachedActiveFile);
    atMentionItems = filtered;
    if (atMentionActiveIndex >= filtered.length) atMentionActiveIndex = 0;
    if (atMentionActiveIndex < 0) atMentionActiveIndex = 0;

    atMentionMenu.innerHTML = '';
    const header = document.createElement('div');
    header.className = 'at-mention-header';
    header.innerHTML = '<span>Workspace Files</span><span>↑↓ · Enter to mention</span>';
    atMentionMenu.appendChild(header);

    if (filtered.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'at-mention-empty';
      empty.textContent = cachedWorkspaceFiles.length === 0
        ? 'No workspace files found (open a folder in VS Code)'
        : `No files matching "${query}"`;
      atMentionMenu.appendChild(empty);
      atMentionMenu.style.display = 'flex';
      return;
    }

    filtered.forEach((relPath, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `at-mention-item${idx === atMentionActiveIndex ? ' active' : ''}`;
      btn.setAttribute('role', 'option');
      btn.setAttribute('aria-selected', idx === atMentionActiveIndex ? 'true' : 'false');
      const parts = relPath.split('/');
      const name = parts.pop() || relPath;
      const dir = parts.join('/');

      const mainSpan = document.createElement('span');
      mainSpan.className = 'at-mention-main';
      const nameEl = document.createElement('span');
      nameEl.className = 'at-mention-name';
      nameEl.textContent = name;
      mainSpan.appendChild(nameEl);
      if (dir) {
        const pathEl = document.createElement('span');
        pathEl.className = 'at-mention-path';
        pathEl.textContent = dir;
        mainSpan.appendChild(pathEl);
      }
      btn.appendChild(mainSpan);

      if (cachedActiveFile && relPath === cachedActiveFile) {
        const badge = document.createElement('span');
        badge.className = 'at-mention-badge';
        badge.textContent = 'Open';
        btn.appendChild(badge);
      }

      btn.addEventListener('mousedown', (e) => {
        e.preventDefault();
        insertAtMention(relPath);
      });
      atMentionMenu.appendChild(btn);
    });

    atMentionMenu.style.display = 'flex';
    const activeEl = atMentionMenu.querySelector('.at-mention-item.active');
    if (activeEl && typeof activeEl.scrollIntoView === 'function') {
      activeEl.scrollIntoView({ block: 'nearest' });
    }
  }

  function insertAtMention(filePath) {
    if (!promptInput || !filePath || atMentionStartPos < 0) return;
    const val = promptInput.value;
    const before = val.slice(0, atMentionStartPos);
    const after = val.slice(atMentionEndPos);
    const insertion = `@${filePath} `;
    promptInput.value = `${before}${insertion}${after}`;
    const newCursor = before.length + insertion.length;
    if (typeof promptInput.setSelectionRange === 'function') {
      promptInput.setSelectionRange(newCursor, newCursor);
    }
    promptInput.style.height = 'auto';
    promptInput.style.height = Math.min(promptInput.scrollHeight, 120) + 'px';
    closeAtMentionMenu();
    promptInput.focus();
  }

  function updateAtMentionFromInput() {
    const match = getAtMentionMatch();
    if (!match) {
      if (atMentionOpen) closeAtMentionMenu();
      return;
    }
    const justOpened = !atMentionOpen;
    atMentionOpen = true;
    atMentionStartPos = match.start;
    atMentionEndPos = match.end;
    if (justOpened) atMentionActiveIndex = 0;

    renderAtMentionMenu(match.query);

    const now = Date.now();
    if (vscode && (justOpened || cachedWorkspaceFiles.length === 0 || now - lastWorkspaceFetchAt > 2500)) {
      lastWorkspaceFetchAt = now;
      vscode.postMessage({ command: 'getWorkspaceFiles', query: match.query });
    }
  }
  let cachedProvidersList = [];
  let modalModels = [];
  let cachedChatHistory = [];
  let pendingDeleteSessionId = null;

  function getProviderIconSvg(providerId) {
    const id = String(providerId || '').toLowerCase();
    switch (id) {
      case 'gemini':
      case 'google':
      case 'google gemini':
      case 'google-gemini':
        return '<svg viewBox="0 0 24 24" width="15" height="15" fill="#7aa2f7" aria-hidden="true"><path d="M12 2.2C12.75 7.45 16.55 11.25 21.8 12C16.55 12.75 12.75 16.55 12 21.8C11.25 16.55 7.45 12.75 2.2 12C7.45 11.25 11.25 7.45 12 2.2Z"/></svg>';
      case 'groq':
        return '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="#f97316" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>';
      case 'openrouter':
        return '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="#818cf8" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="6" cy="6" r="2.5"/><circle cx="18" cy="6" r="2.5"/><circle cx="12" cy="18" r="2.5"/><path d="M8.5 6h7M7.5 8l3.5 8M16.5 8L13 16"/></svg>';
      case 'ollama':
        return '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="#e4e4e7" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="4" width="16" height="16" rx="4"/><path d="M8 10l3 2-3 2M13 14h3"/></svg>';
      case 'freellmapi':
        return '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="#10b981" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h12M12 3l4 4-4 4"/><path d="M20 17H8M12 13l-4 4 4 4"/></svg>';
      case 'cohere':
        return '<svg viewBox="0 0 24 24" width="14" height="14" fill="#fb7185" aria-hidden="true"><circle cx="8" cy="9" r="3.5"/><circle cx="16.5" cy="9" r="2.5"/><rect x="5" y="14.5" width="14" height="4" rx="2"/></svg>';
      case 'cloudflare':
        return '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="#f59e0b" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17.5 19H7a4.5 4.5 0 0 1-.8-8.9A5.5 5.5 0 0 1 17 11a3.5 3.5 0 0 1 .5 8Z"/></svg>';
      case 'mistral':
        return '<svg viewBox="0 0 24 24" width="14" height="14" fill="#fb923c" aria-hidden="true"><rect x="3" y="4" width="4" height="4"/><rect x="17" y="4" width="4" height="4"/><rect x="3" y="9" width="8" height="4"/><rect x="13" y="9" width="8" height="4"/><rect x="3" y="14" width="4" height="5"/><rect x="10" y="14" width="4" height="5"/><rect x="17" y="14" width="4" height="5"/></svg>';
      case 'nvidia':
        return '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="#84cc16" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/></svg>';
      case 'deepseek':
        return '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="#38bdf8" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 13c3-6 9-7 14-3 2 1.5 3 2 4 2-1.5 3.5-5 6-10 6-4 0-6.5-2-8-5Z"/><circle cx="14" cy="11" r="1" fill="#38bdf8"/></svg>';
      case 'huggingface':
        return '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="#facc15" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M8.5 14.5c1 1.5 2.2 2 3.5 2s2.5-.5 3.5-2"/><circle cx="9.5" cy="10" r="1" fill="#facc15"/><circle cx="14.5" cy="10" r="1" fill="#facc15"/></svg>';
      case 'openai':
        return '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="#f4f4f5" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M12 3v5M12 16v5M4.2 7.5l4.3 2.5M15.5 14l4.3 2.5M19.8 7.5l-4.3 2.5M8.5 14l-4.3 2.5"/></svg>';
      default:
        return '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="#8e8e93" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 8v8M8 12h8"/></svg>';
    }
  }

  function updateHeaderPill(provider, model, providerName) {
    if (composerProviderIcon) {
      composerProviderIcon.innerHTML = getProviderIconSvg(provider);
    }
    if (composerProviderLabel) {
      composerProviderLabel.textContent = provider
        ? (model || providerName || provider.toUpperCase())
        : 'Add Provider';
    }
    if (composerProviderBtn) {
      composerProviderBtn.title = provider
        ? `${providerName || provider.toUpperCase()} (${model || 'Default'}) — click to change or add provider`
        : 'No AI provider configured — click to add a provider';
    }
    if (!activeModelPill) return;
    if (!provider) {
      activeModelPill.classList.add('unconfigured');
      if (pillProvider) pillProvider.textContent = 'No Provider Configured';
      if (pillSeparator) pillSeparator.style.display = 'none';
      if (pillModel) {
        pillModel.textContent = '';
        pillModel.style.display = 'none';
      }
      activeModelPill.title = 'No active AI provider. Click to add or configure a provider.';
    } else {
      activeModelPill.classList.remove('unconfigured');
      const dispName = providerName || provider.toUpperCase();
      if (pillProvider) pillProvider.textContent = dispName;
      if (pillSeparator) pillSeparator.style.display = 'inline';
      if (pillModel) {
        pillModel.textContent = model || 'Default';
        pillModel.style.display = 'inline';
      }
      activeModelPill.title = `Active: ${dispName} (${model || 'Default'}). Click to switch or configure.`;
    }
  }

  const providerLinks = {
    freellmapi: 'https://github.com/tashfeenahmed/freellmapi',
    gemini: 'https://aistudio.google.com/app/apikey',
    groq: 'https://console.groq.com/keys',
    openrouter: 'https://openrouter.ai/keys',
    ollama: 'https://ollama.ai/',
    cohere: 'https://dashboard.cohere.com/api-keys',
    cloudflare: 'https://dash.cloudflare.com/',
    mistral: 'https://console.mistral.ai/api-keys/',
    nvidia: 'https://build.nvidia.com/',
    deepseek: 'https://platform.deepseek.com/api_keys',
    huggingface: 'https://huggingface.co/settings/tokens',
    openai: 'https://platform.openai.com/api-keys'
  };

  // 1. Navigation, Topbar Menu & History Side Drawer
  let historyDrawerOpen = false;
  let currentSessionTitle = 'Laven';

  function updateSessionTitle(title) {
    const clean = String(title || '').replace(/\s+/g, ' ').trim();
    const display = (!clean || clean === 'New Conversation')
      ? 'Laven'
      : (clean.length > 52 ? clean.slice(0, 49) + '...' : clean);
    currentSessionTitle = display;
    if (chatSessionTitle) {
      chatSessionTitle.textContent = display;
      chatSessionTitle.title = display;
    }
  }

  function syncActiveSessionTitle(sessions, fallbackMessages) {
    const list = Array.isArray(sessions) ? sessions : cachedChatHistory;
    const active = Array.isArray(list) ? list.find(s => s && s.isActive) : null;
    if (active && active.title && active.title !== 'New Conversation') {
      updateSessionTitle(active.title);
      return;
    }
    const msgs = Array.isArray(fallbackMessages) ? fallbackMessages : null;
    if (msgs && msgs.length > 0) {
      const firstUser = msgs.find(m => m && m.role === 'user' && m.content);
      if (firstUser) {
        updateSessionTitle(firstUser.content);
        return;
      }
    }
    updateSessionTitle('Laven');
  }

  function setTopbarMoreOpen(open) {
    if (!topbarMoreMenu || !btnTopbarMore) return;
    topbarMoreMenu.style.display = open ? 'flex' : 'none';
    btnTopbarMore.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (open) {
      closeAtMentionMenu();
      setPermissionMenuOpen(false);
      setProviderMenuOpen(false);
    }
  }

  function setHistoryDrawerOpen(open, focusSearch = false) {
    historyDrawerOpen = Boolean(open);
    if (historyDrawer) {
      historyDrawer.classList.toggle('open', historyDrawerOpen);
      historyDrawer.setAttribute('aria-hidden', historyDrawerOpen ? 'false' : 'true');
    }
    if (historyBackdrop) {
      historyBackdrop.classList.toggle('open', historyDrawerOpen);
      historyBackdrop.setAttribute('aria-hidden', historyDrawerOpen ? 'false' : 'true');
    }
    if (btnToggleHistory) {
      btnToggleHistory.setAttribute('aria-expanded', historyDrawerOpen ? 'true' : 'false');
    }
    if (historyDrawerOpen) {
      closeAtMentionMenu();
      setPermissionMenuOpen(false);
      setProviderMenuOpen(false);
      setTopbarMoreOpen(false);
      if (vscode) {
        vscode.postMessage({ command: 'getChatHistory' });
      }
      if (focusSearch && historySearchInput) {
        setTimeout(() => historySearchInput.focus(), 60);
      }
    }
  }

  function switchTab(tabId) {
    if (tabId === 'settings') {
      closeAtMentionMenu();
      setPermissionMenuOpen(false);
      setProviderMenuOpen(false);
      setTopbarMoreOpen(false);
      setHistoryDrawerOpen(false);
      openManageModal(currentActiveProvider || undefined);
      return;
    }
    if (tabId === 'history') {
      // Keep Chat active behind the slide-out History side panel
      tabContents.forEach(content => {
        if (content.id === 'view-chat') content.classList.add('active');
        else if (content.id === 'view-dashboard') content.classList.remove('active');
      });
      setHistoryDrawerOpen(true, false);
      return;
    }
    if (tabId === 'dashboard') {
      tabButtons.forEach(btn => btn.classList.remove('active'));
      tabContents.forEach(content => content.classList.toggle('active', content.id === 'view-dashboard'));
      closeAtMentionMenu();
      setPermissionMenuOpen(false);
      setProviderMenuOpen(false);
      setTopbarMoreOpen(false);
      setHistoryDrawerOpen(false);
      requestDashboardData();
      return;
    }
    setHistoryDrawerOpen(false);
    setTopbarMoreOpen(false);
    tabButtons.forEach(btn => {
      btn.classList.toggle('active', btn.dataset.tab === tabId);
    });
    tabContents.forEach(content => {
      content.classList.toggle('active', content.id === `view-${tabId}`);
    });
  }

  if (btnToggleHistory) {
    btnToggleHistory.addEventListener('click', (e) => {
      e.stopPropagation();
      setHistoryDrawerOpen(!historyDrawerOpen, false);
    });
  }
  if (btnSearchHistory) {
    btnSearchHistory.addEventListener('click', (e) => {
      e.stopPropagation();
      setHistoryDrawerOpen(true, true);
    });
  }
  if (btnCloseHistory) {
    btnCloseHistory.addEventListener('click', () => setHistoryDrawerOpen(false));
  }
  if (historyBackdrop) {
    historyBackdrop.addEventListener('click', () => setHistoryDrawerOpen(false));
  }
  if (btnTopbarMore) {
    btnTopbarMore.addEventListener('click', (e) => {
      e.stopPropagation();
      const isOpen = topbarMoreMenu && topbarMoreMenu.style.display === 'flex';
      setTopbarMoreOpen(!isOpen);
    });
  }
  if (btnTopbarProviders) {
    btnTopbarProviders.addEventListener('click', (e) => {
      e.stopPropagation();
      setTopbarMoreOpen(false);
      openManageModal(currentActiveProvider || undefined);
    });
  }
  if (btnTopbarUsage) {
    btnTopbarUsage.addEventListener('click', (e) => {
      e.stopPropagation();
      setTopbarMoreOpen(false);
      switchTab('dashboard');
    });
  }
  if (btnTopbarClearHistory) {
    btnTopbarClearHistory.addEventListener('click', (e) => {
      e.stopPropagation();
      setTopbarMoreOpen(false);
      if (cachedChatHistory.length === 0) {
        showGlobalAlert('No saved conversations to clear.', 'info');
        return;
      }
      showHistoryDeleteConfirmation('__ALL__', 'All Conversations');
    });
  }

  tabButtons.forEach(btn => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  if (activeModelPill) {
    activeModelPill.addEventListener('click', () => openManageModal(currentActiveProvider || undefined));
  }

  function setProviderMenuOpen(open) {
    if (!composerProviderMenu) return;
    if (open) {
      closeAtMentionMenu();
      setPermissionMenuOpen(false);
      renderComposerProviderMenu();
      composerProviderMenu.style.display = 'flex';
      if (vscode) vscode.postMessage({ command: 'getProvidersList' });
    } else {
      composerProviderMenu.style.display = 'none';
    }
  }

  function renderComposerProviderMenu() {
    if (!composerProviderList) return;
    composerProviderList.innerHTML = '';
    const configured = (Array.isArray(cachedProvidersList) ? cachedProvidersList : []).filter(p => p && p.isConfigured);
    if (configured.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'provider-menu-empty';
      empty.textContent = 'No providers configured yet.';
      composerProviderList.appendChild(empty);
      return;
    }
    configured.forEach((p) => {
      const isActive = p.id === currentActiveProvider;
      const row = document.createElement('div');
      row.className = `provider-menu-row${isActive ? ' active' : ''}`;
      row.setAttribute('role', 'menuitem');

      const main = document.createElement('div');
      main.className = 'provider-menu-row-main';
      const iconWrap = document.createElement('span');
      iconWrap.className = 'composer-provider-icon';
      iconWrap.innerHTML = getProviderIconSvg(p.id);

      const textWrap = document.createElement('div');
      textWrap.className = 'provider-menu-row-text';
      const nameEl = document.createElement('span');
      nameEl.className = 'provider-menu-row-name';
      nameEl.textContent = p.name || p.id.toUpperCase();
      textWrap.appendChild(nameEl);
      if (p.selectedModel) {
        const modelEl = document.createElement('span');
        modelEl.className = 'provider-menu-row-model';
        modelEl.textContent = p.selectedModel;
        textWrap.appendChild(modelEl);
      }
      main.appendChild(iconWrap);
      main.appendChild(textWrap);

      const right = document.createElement('div');
      right.className = 'provider-menu-row-right';
      if (isActive) {
        const check = document.createElement('span');
        check.className = 'provider-menu-check';
        check.textContent = '✓';
        right.appendChild(check);
      }
      const gearBtn = document.createElement('button');
      gearBtn.type = 'button';
      gearBtn.className = 'provider-menu-gear';
      gearBtn.title = `Configure ${p.name || p.id}`;
      gearBtn.textContent = '⚙';
      gearBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        setProviderMenuOpen(false);
        openManageModal(p.id);
      });
      right.appendChild(gearBtn);

      row.appendChild(main);
      row.appendChild(right);
      row.addEventListener('click', () => {
        setProviderMenuOpen(false);
        if (vscode && p.id) {
          vscode.postMessage({ command: 'switchProvider', provider: p.id });
        }
      });
      composerProviderList.appendChild(row);
    });
  }

  if (composerProviderBtn) {
    composerProviderBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const isOpen = composerProviderMenu && composerProviderMenu.style.display === 'flex';
      setProviderMenuOpen(!isOpen);
    });
  }
  if (btnProviderMenuRefresh) {
    btnProviderMenuRefresh.addEventListener('click', (e) => {
      e.stopPropagation();
      if (vscode) vscode.postMessage({ command: 'getProvidersList' });
    });
  }
  if (btnMenuAddProvider) {
    btnMenuAddProvider.addEventListener('click', (e) => {
      e.stopPropagation();
      setProviderMenuOpen(false);
      openManageModal();
    });
  }
  if (btnMenuViewUsage) {
    btnMenuViewUsage.addEventListener('click', (e) => {
      e.stopPropagation();
      setProviderMenuOpen(false);
      switchTab('dashboard');
    });
  }
  if (btnUsageBack) {
    btnUsageBack.addEventListener('click', () => switchTab('chat'));
  }
  document.addEventListener('click', (e) => {
    if (
      composerProviderMenu &&
      composerProviderMenu.style.display === 'flex' &&
      !composerProviderMenu.contains(e.target) &&
      e.target !== composerProviderBtn &&
      !(composerProviderBtn && composerProviderBtn.contains(e.target))
    ) {
      setProviderMenuOpen(false);
    }
    if (
      topbarMoreMenu &&
      topbarMoreMenu.style.display === 'flex' &&
      !topbarMoreMenu.contains(e.target) &&
      e.target !== btnTopbarMore &&
      !(btnTopbarMore && btnTopbarMore.contains(e.target))
    ) {
      setTopbarMoreOpen(false);
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (topbarMoreMenu && topbarMoreMenu.style.display === 'flex') {
        setTopbarMoreOpen(false);
      }
      if (composerProviderMenu && composerProviderMenu.style.display === 'flex') {
        setProviderMenuOpen(false);
      }
      if (historyDrawerOpen) {
        setHistoryDrawerOpen(false);
      }
    }
  });

  if (btnViewHistory) {
    btnViewHistory.addEventListener('click', () => setHistoryDrawerOpen(true, false));
  }

  // 2. Chat Logic & Markdown / Code Rendering System
  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function copyToClipboard(text) {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      navigator.clipboard.writeText(text).catch(() => {});
    }
    if (vscode) {
      vscode.postMessage({ command: 'copyCode', text: text });
    }
  }

  // Tokenize & colorize code syntax without HTML collision
  function highlightSyntax(code, lang) {
    const l = (lang || '').toLowerCase();
    const isPy = ['python', 'py'].includes(l);

    const rules = [
      { type: 'comment', rx: isPy ? /#(?:[^\r\n]*)/y : /(?:\/\/.*|\/\*[\s\S]*?\*\/)/y },
      { type: 'string', rx: isPy ? /(?:"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\r\n])*"|'(?:\\.|[^'\r\n])*')/y : /(?:"(?:\\.|[^"\r\n])*"|'(?:\\.|[^'\r\n])*'|`[\s\S]*?`)/y },
      { type: 'kw', rx: /\b(def|class|return|if|else|elif|for|while|import|from|as|try|except|finally|raise|async|await|function|const|let|var|export|default|new|typeof|instanceof|void|delete|in|of|with|yield|pass|break|continue|lambda|switch|case|catch|throw)\b/y },
      { type: 'builtin', rx: /\b(True|False|None|true|false|null|undefined|self|this|int|str|bool|float|list|dict|set|tuple|print|range|len|console|window|document|Math|JSON)\b/y },
      { type: 'decorator', rx: /@[a-zA-Z_]\w*/y },
      { type: 'fn', rx: /[a-zA-Z_]\w*(?=\s*\()/y },
      { type: 'num', rx: /\b\d+(?:\.\d+)?\b/y },
      { type: 'op', rx: /(?:===|!==|==|!=|<=|>=|->|=>|\+=|-=|\*=|\/=|&&|\|\||[-+*\/%<>=!])/y },
      { type: 'ident', rx: /[a-zA-Z_]\w*/y },
      { type: 'space', rx: /\s+/y },
      { type: 'punct', rx: /./y }
    ];

    let i = 0;
    let out = '';
    while (i < code.length) {
      let matched = false;
      for (const r of rules) {
        r.rx.lastIndex = i;
        const m = r.rx.exec(code);
        if (m && m.index === i) {
          matched = true;
          const text = m[0];
          i += text.length;
          const esc = escapeHtml(text);
          if (r.type === 'space' || r.type === 'ident' || r.type === 'punct') {
            out += esc;
          } else {
            out += `<span class="tok-${r.type}">${esc}</span>`;
          }
          break;
        }
      }
      if (!matched) {
        out += escapeHtml(code[i]);
        i++;
      }
    }
    return out;
  }

  function formatInline(text) {
    let s = escapeHtml(text);
    const codeTokens = [];
    s = s.replace(/`([^`]+?)`/g, (match, code) => {
      const token = `\u0000CODE_${codeTokens.length}\u0000`;
      codeTokens.push(`<code class="md-inline-code">${code}</code>`);
      return token;
    });
    const linkTokens = [];
    s = s.replace(/\[([^\[\]\n]+)\]\((https?:\/\/[^\s()<>]+(?:\([^\s()<>]*\)[^\s()<>]*)*)\)/gi, (match, label, rawUrl) => {
      if (!/^https?:\/\//i.test(rawUrl) || /&quot;|&#39;|&#039;|&lt;|&gt;|[\s<>"']/i.test(rawUrl)) {
        return match;
      }
      const token = `\u0000LINK_${linkTokens.length}\u0000`;
      linkTokens.push(`<a class="md-link" href="${rawUrl}" target="_blank" rel="noopener noreferrer">${label}</a>`);
      return token;
    });
    s = s.replace(/\*\*\*(.+?)\*\*\*/g, '<strong><em>$1</em></strong>');
    s = s.replace(/\*\*(.+?)\*\*/g, '<strong class="md-bold">$1</strong>');
    s = s.replace(/(^|[^\*])\*([^\*]+?)\*([^\*]|$)/g, '$1<em class="md-italic">$2</em>$3');
    for (let i = 0; i < linkTokens.length; i++) {
      s = s.replace(`\u0000LINK_${i}\u0000`, () => linkTokens[i]);
    }
    for (let i = 0; i < codeTokens.length; i++) {
      s = s.replace(`\u0000CODE_${i}\u0000`, () => codeTokens[i]);
    }
    return s;
  }

  function parseMarkdown(text) {
    if (!text) return { html: '', codeBlocks: [] };

    const codeBlocks = [];
    // 1. Extract closed fenced code blocks
    let src = text.replace(/```([a-zA-Z0-9_-]*)\r?\n([\s\S]*?)```/g, (match, lang, code) => {
      const trimmedCode = code.replace(/\r?\n$/, '');
      const cleanLang = (lang || 'code').trim();
      const highlighted = highlightSyntax(trimmedCode, cleanLang);
      const placeholder = `___FREECODE_BLOCK_${codeBlocks.length}___`;
      codeBlocks.push({
        raw: trimmedCode,
        lang: cleanLang,
        html: `
<div class="code-block-container" data-lang="${cleanLang}">
  <textarea class="raw-code" style="display:none;">${escapeHtml(trimmedCode)}</textarea>
  <div class="code-block-header">
    <div class="code-lang-label">
      <svg class="code-lang-icon" viewBox="0 0 16 16" width="13" height="13" fill="currentColor">
        <path d="M4.7 11.3L1.4 8l3.3-3.3L4 4l-4 4 4 4 .7-.7zm6.6 0l3.3-3.3L11.3 4.7 12 4l4 4-4 4-.7-.7z"/>
      </svg>
      <span class="code-lang-tag">${cleanLang.toUpperCase()}</span>
    </div>
    <div class="code-block-actions">
      <button class="code-btn btn-copy-code" title="Copy code">
        <svg class="btn-icon" viewBox="0 0 16 16" width="12" height="12" fill="currentColor">
          <path d="M4 4v9a1 1 0 0 0 1 1h7a1 1 0 0 0 1-1V4H4zm1-1h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z"/>
          <path d="M2 1h7a1 1 0 0 1 1 1v1H9V2H2v8h1v1H2a1 1 0 0 1-1-1V2a1 1 0 0 1 1-1z"/>
        </svg>
        <span class="btn-text">Copy</span>
      </button>
      <button class="code-btn btn-insert-code" title="Insert at cursor in active editor">
        <svg class="btn-icon" viewBox="0 0 16 16" width="12" height="12" fill="currentColor">
          <path d="M8 1v11.293l3.146-3.147a.5.5 0 0 1 .708.708l-4 4a.5.5 0 0 1-.708 0l-4-4a.5.5 0 1 1 .708-.708L7 12.293V1a.5.5 0 0 1 1 0z"/>
          <path d="M1 14.5a.5.5 0 0 1 .5-.5h13a.5.5 0 0 1 0 1h-13a.5.5 0 0 1-.5-.5z"/>
        </svg>
        <span class="btn-text">Insert</span>
      </button>
    </div>
  </div>
  <pre class="code-pre"><code class="code-body language-${cleanLang}">${highlighted}</code></pre>
</div>`
      });
      return placeholder;
    });

    // Handle unclosed code block (e.g. while streaming)
    src = src.replace(/```([a-zA-Z0-9_-]*)\r?\n([\s\S]*)$/, (match, lang, code) => {
      const trimmedCode = code;
      const cleanLang = (lang || 'code').trim();
      const highlighted = highlightSyntax(trimmedCode, cleanLang);
      const placeholder = `___FREECODE_BLOCK_${codeBlocks.length}___`;
      codeBlocks.push({
        raw: trimmedCode,
        lang: cleanLang,
        html: `
<div class="code-block-container" data-lang="${cleanLang}">
  <textarea class="raw-code" style="display:none;">${escapeHtml(trimmedCode)}</textarea>
  <div class="code-block-header">
    <div class="code-lang-label">
      <svg class="code-lang-icon" viewBox="0 0 16 16" width="13" height="13" fill="currentColor">
        <path d="M4.7 11.3L1.4 8l3.3-3.3L4 4l-4 4 4 4 .7-.7zm6.6 0l3.3-3.3L11.3 4.7 12 4l4 4-4 4-.7-.7z"/>
      </svg>
      <span class="code-lang-tag">${cleanLang.toUpperCase()} (generating...)</span>
    </div>
    <div class="code-block-actions">
      <button class="code-btn btn-copy-code" title="Copy code">
        <svg class="btn-icon" viewBox="0 0 16 16" width="12" height="12" fill="currentColor">
          <path d="M4 4v9a1 1 0 0 0 1 1h7a1 1 0 0 0 1-1V4H4zm1-1h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z"/>
          <path d="M2 1h7a1 1 0 0 1 1 1v1H9V2H2v8h1v1H2a1 1 0 0 1-1-1V2a1 1 0 0 1 1-1z"/>
        </svg>
        <span class="btn-text">Copy</span>
      </button>
    </div>
  </div>
  <pre class="code-pre"><code class="code-body language-${cleanLang}">${highlighted}</code></pre>
</div>`
      });
      return placeholder;
    });

    // 2. Process markdown line by line
    const lines = src.split(/\r?\n/);
    const out = [];
    let inList = false;
    let inOrderedList = false;
    let inCallout = false;

    const closeList = () => {
      if (inList) { out.push('</ul>'); inList = false; }
      if (inOrderedList) { out.push('</ol>'); inOrderedList = false; }
    };
    const closeCallout = () => {
      if (inCallout) { out.push('</div></div>'); inCallout = false; }
    };

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];

      // Code block placeholder
      if (line.trim().startsWith('___FREECODE_BLOCK_') && line.trim().endsWith('___')) {
        closeList();
        closeCallout();
        out.push(line.trim());
        continue;
      }

      // Callout card: e.g. **Notes**, **Important**, **Warning**, **Tip**
      if (/^\s*\*\*(Notes?|Important|Warning|Tip)\*\*\s*$/i.test(line)) {
        closeList();
        closeCallout();
        const title = line.replace(/\*\*/g, '').trim();
        inCallout = true;
        out.push(`<div class="callout-card ${title.toLowerCase()}"><div class="callout-header"><span class="callout-icon">💡</span> <span class="callout-title">${escapeHtml(title)}</span></div><div class="callout-body">`);
        continue;
      }

      // Markdown Headers: ###, ##, #
      if (/^###\s+(.+)$/.test(line)) {
        closeList();
        closeCallout();
        out.push(`<h5 class="md-h3">${formatInline(line.replace(/^###\s+/, ''))}</h5>`);
        continue;
      }
      if (/^##\s+(.+)$/.test(line)) {
        closeList();
        closeCallout();
        out.push(`<h4 class="md-h2">${formatInline(line.replace(/^##\s+/, ''))}</h4>`);
        continue;
      }
      if (/^#\s+(.+)$/.test(line)) {
        closeList();
        closeCallout();
        out.push(`<h3 class="md-h1">${formatInline(line.replace(/^#\s+/, ''))}</h3>`);
        continue;
      }

      // Bold numbered subheadings like: **1. Iterative (recommended for performance)**
      const numSubHeader = line.match(/^\s*\*\*(\d+\.\s+[^*]+)\*\*\s*$/);
      if (numSubHeader) {
        closeList();
        closeCallout();
        const numPart = numSubHeader[1].match(/^\d+/)[0];
        const titlePart = numSubHeader[1].replace(/^\d+\.\s*/, '');
        out.push(`<div class="md-subheading"><span class="subheading-badge">${escapeHtml(numPart)}</span><span class="subheading-text">${formatInline(titlePart)}</span></div>`);
        continue;
      }

      // Blockquote: > ...
      if (/^>\s*(.*)$/.test(line)) {
        closeList();
        const quoteText = line.replace(/^>\s*/, '');
        out.push(`<blockquote class="md-quote">${formatInline(quoteText)}</blockquote>`);
        continue;
      }

      // Unordered lists: - item or * item
      if (/^\s*[-*]\s+(.+)$/.test(line)) {
        if (inOrderedList) { out.push('</ol>'); inOrderedList = false; }
        if (!inList) { out.push('<ul class="md-list">'); inList = true; }
        const itemText = line.replace(/^\s*[-*]\s+/, '');
        out.push(`<li>${formatInline(itemText)}</li>`);
        continue;
      }

      // Ordered lists: 1. item
      if (/^\s*(\d+)\.\s+(.+)$/.test(line)) {
        if (inList) { out.push('</ul>'); inList = false; }
        if (!inOrderedList) { out.push('<ol class="md-olist">'); inOrderedList = true; }
        const itemText = line.replace(/^\s*\d+\.\s+/, '');
        out.push(`<li>${formatInline(itemText)}</li>`);
        continue;
      }

      // Empty line
      if (!line.trim()) {
        closeList();
        continue;
      }

      // Regular paragraph
      closeList();
      out.push(`<p class="md-para">${formatInline(line)}</p>`);
    }

    closeList();
    closeCallout();

    let rendered = out.join('\n');
    // Function replacement prevents $1 special replacement pattern collision
    codeBlocks.forEach((block, idx) => {
      rendered = rendered.replace(`___FREECODE_BLOCK_${idx}___`, () => block.html);
    });

    return { html: rendered, codeBlocks };
  }

  function appendMessage(msg) {
    if (emptyState) {
      emptyState.style.display = 'none';
    }

    const bubble = document.createElement('div');
    bubble.className = `message-bubble ${msg.role} ${msg.error ? 'error' : ''}`;

    if (msg.role === 'assistant') {
      const isMissing = !msg.content || typeof msg.content !== 'string' || msg.content.trim().length === 0;
      const contentText = isMissing
        ? 'No response text received from provider. Please switch models or check your configuration.'
        : msg.content;
      if (isMissing) bubble.classList.add('error');

      // Hidden raw text for exact 1-click clipboard copy
      const rawArea = document.createElement('textarea');
      rawArea.className = 'raw-message-content';
      rawArea.style.display = 'none';
      rawArea.value = contentText;
      bubble.appendChild(rawArea);

      // Assistant Content (no model badge or noisy header chrome)
      const body = document.createElement('div');
      body.className = 'message-text assistant-text md-content';
      if (msg.error || isMissing) {
        body.innerHTML = `<div class="error-banner">${escapeHtml(contentText)}</div>`;
      } else {
        const parsed = parseMarkdown(contentText);
        body.innerHTML = parsed.html;
      }
      bubble.appendChild(body);

      // Minimal Assistant Footer (Copy + optional Save Report; no token/model clutter)
      const footerBar = document.createElement('div');
      footerBar.className = 'message-footer';
      footerBar.innerHTML = `
        <div class="footer-left">
          ${(msg.agentTaskId && msg.hasWorkspace) ? `<button class="btn-save-report" data-task-id="${escapeHtml(msg.agentTaskId)}" title="Save report to .laven/agent-reports/">Save Report</button>` : ''}
        </div>
        <button class="btn-copy-response" title="Copy response">
          <svg class="action-icon" viewBox="0 0 16 16" width="12" height="12" fill="currentColor">
            <path d="M4 4v9a1 1 0 0 0 1 1h7a1 1 0 0 0 1-1V4H4zm1-1h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z"/>
            <path d="M2 1h7a1 1 0 0 1 1 1v1H9V2H2v8h1v1H2a1 1 0 0 1-1-1V2a1 1 0 0 1 1-1z"/>
          </svg>
          <span class="copy-resp-text">Copy</span>
        </button>
      `;
      bubble.appendChild(footerBar);
    } else {
      // User or System message
      const sender = document.createElement('div');
      sender.className = 'message-sender';
      sender.textContent = msg.role === 'user' ? 'You' : 'System';

      const body = document.createElement('div');
      body.className = 'message-text user-text';
      body.textContent = msg.content;

      bubble.appendChild(sender);
      bubble.appendChild(body);
    }

    messagesContainer.appendChild(bubble);
    messagesContainer.scrollTop = messagesContainer.scrollHeight;
  }

  // Global Event Delegation for Copy, Insert, and Full Response Copy
  if (messagesContainer) {
    messagesContainer.addEventListener('click', (e) => {
      // Copy code snippet
      const btnCopyCode = e.target.closest('.btn-copy-code');
      if (btnCopyCode) {
        const codeContainer = btnCopyCode.closest('.code-block-container');
        const rawArea = codeContainer ? codeContainer.querySelector('.raw-code') : null;
        const code = rawArea ? rawArea.value : '';
        if (code) {
          copyToClipboard(code);
          btnCopyCode.classList.add('copied');
          const textSpan = btnCopyCode.querySelector('.btn-text');
          if (textSpan) textSpan.textContent = 'Copied!';
          if (btnCopyCode._resetTimer) clearTimeout(btnCopyCode._resetTimer);
          btnCopyCode._resetTimer = setTimeout(() => {
            btnCopyCode.classList.remove('copied');
            if (textSpan) textSpan.textContent = 'Copy';
            btnCopyCode._resetTimer = null;
          }, 2000);
        }
        return;
      }

      // Insert code snippet at editor cursor
      const btnInsertCode = e.target.closest('.btn-insert-code');
      if (btnInsertCode) {
        const codeContainer = btnInsertCode.closest('.code-block-container');
        const rawArea = codeContainer ? codeContainer.querySelector('.raw-code') : null;
        const code = rawArea ? rawArea.value : '';
        if (code && vscode) {
          vscode.postMessage({ command: 'insertCode', text: code });
          btnInsertCode.classList.add('inserted');
          const textSpan = btnInsertCode.querySelector('.btn-text');
          if (textSpan) textSpan.textContent = 'Inserted!';
          if (btnInsertCode._resetTimer) clearTimeout(btnInsertCode._resetTimer);
          btnInsertCode._resetTimer = setTimeout(() => {
            btnInsertCode.classList.remove('inserted');
            if (textSpan) textSpan.textContent = 'Insert';
            btnInsertCode._resetTimer = null;
          }, 2000);
        }
        return;
      }

      // Save agent report (.laven/agent-reports/)
      const btnSaveReport = e.target.closest('.btn-save-report');
      if (btnSaveReport && vscode && !btnSaveReport.disabled) {
        const taskId = btnSaveReport.dataset.taskId;
        btnSaveReport.disabled = true;
        btnSaveReport.textContent = 'Saving...';
        vscode.postMessage({ command: 'saveAgentReport', taskId });
        return;
      }

      // Copy whole response
      const btnCopyResponse = e.target.closest('.btn-copy-response');
      if (btnCopyResponse) {
        const bubble = btnCopyResponse.closest('.message-bubble');
        const rawArea = bubble ? bubble.querySelector('.raw-message-content') : null;
        const text = rawArea ? rawArea.value : (bubble ? bubble.innerText : '');
        if (text) {
          copyToClipboard(text);
          btnCopyResponse.classList.add('copied');
          const textSpan = btnCopyResponse.querySelector('.copy-resp-text');
          if (textSpan) textSpan.textContent = 'Copied!';
          setTimeout(() => {
            btnCopyResponse.classList.remove('copied');
            if (textSpan) textSpan.textContent = 'Copy Response';
          }, 2000);
        }
        return;
      }
    });
  }

  let isTaskRunning = false;

  function setSendStopButtonRunning(running) {
    isTaskRunning = Boolean(running);
    if (!sendBtn) return;
    sendBtn.classList.toggle('is-running', isTaskRunning);
    sendBtn.disabled = false;
    sendBtn.title = isTaskRunning ? 'Stop running task' : 'Send message';
    sendBtn.setAttribute('aria-label', isTaskRunning ? 'Stop running task' : 'Send message');
  }

  function handleSendOrStop() {
    if (isTaskRunning) {
      if (vscode) {
        vscode.postMessage({ command: 'stopAgentTask' });
      }
      clearApprovalPrompt();
      hideTyping();
      return;
    }
    sendMessage();
  }

  function sendMessage() {
    if (isTaskRunning) return;
    const text = promptInput.value.trim();
    if (!text) return;

    closeAtMentionMenu();
    if (vscode) {
      const payload = {
        command: 'sendMessage',
        text: text
      };
      // Only include terminalPermissionMode once synced or explicitly chosen,
      // preventing an uninitialized webview default from overwriting persisted Full Access.
      if (permissionModeSynced) {
        payload.terminalPermissionMode = currentPermissionMode;
      }
      vscode.postMessage(payload);
    }

    promptInput.value = '';
    promptInput.style.height = 'auto';
    showTyping('Laven is working...', false);
  }

  function showTyping(label, isAgent = false, cancellable = false) {
    typingIndicator.classList.add('active');
    const typingTextEl = document.getElementById('typing-text');
    if (typingTextEl) typingTextEl.textContent = label || 'Laven is working...';
    if (btnStopAgent) {
      btnStopAgent.style.display = 'none';
    }
    setSendStopButtonRunning(true);
    messagesContainer.scrollTop = messagesContainer.scrollHeight;
  }

  function hideTyping() {
    typingIndicator.classList.remove('active');
    if (btnStopAgent) btnStopAgent.style.display = 'none';
    setSendStopButtonRunning(false);
  }

  if (btnStopAgent) {
    btnStopAgent.addEventListener('click', () => {
      if (vscode) {
        vscode.postMessage({ command: 'stopAgentTask' });
      }
      clearApprovalPrompt();
      hideTyping();
    });
  }

  // Composer-Attached Approval Prompt Helpers
  function renderDiffHtml(diffText) {
    return String(diffText || '').split(/\r?\n/).map(line => {
      const esc = escapeHtml(line);
      if (line.startsWith('+') && !line.startsWith('+++')) return `<div class="diff-line-add">${esc}</div>`;
      if (line.startsWith('-') && !line.startsWith('---')) return `<div class="diff-line-del">${esc}</div>`;
      if (line.startsWith('@@') || line.startsWith('---') || line.startsWith('+++')) return `<div class="diff-line-hdr">${esc}</div>`;
      return `<div>${esc}</div>`;
    }).join('');
  }

  function splitDisplayPath(relPath) {
    const normalized = String(relPath || '').replace(/\\/g, '/');
    const idx = normalized.lastIndexOf('/');
    if (idx === -1) return { name: normalized, dir: '' };
    const name = normalized.slice(idx + 1);
    const dir = normalized.slice(0, idx);
    return { name, dir: dir.length > 28 ? '...' + dir.slice(-25) : dir };
  }

  function createChangedFileRow(fileInfo, onClick) {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'changes-file-row';
    const { name, dir } = splitDisplayPath(fileInfo.filePath);
    row.title = `Open diff: ${fileInfo.filePath || ''}`;
    const added = Number(fileInfo.linesAdded) || 0;
    const removed = Number(fileInfo.linesRemoved) || 0;
    const statsHtml = `<span class="changes-file-stats"><span class="stat-add">+${added}</span><span class="stat-del">-${removed}</span></span>`;
    row.innerHTML = `<span class="changes-file-dot" aria-hidden="true"></span>${statsHtml}<span class="changes-file-name">${escapeHtml(name)}</span>${dir ? `<span class="changes-file-dir">${escapeHtml(dir)}</span>` : ''}`;
    row.addEventListener('click', onClick);
    return row;
  }

  function clearChangedFilesBar() {
    if (!changedFilesBar) return;
    changedFilesBar.style.display = 'none';
    if (changedFilesList) {
      changedFilesList.innerHTML = '';
      changedFilesList.classList.remove('open');
    }
    if (btnToggleChangedFiles) btnToggleChangedFiles.setAttribute('aria-expanded', 'false');
    if (changedFilesCount) changedFilesCount.textContent = '0 Files With Changes';
  }

  function renderChangedFilesBar(taskId, files) {
    if (!changedFilesBar || !changedFilesList || !changedFilesCount || !Array.isArray(files) || files.length === 0) {
      clearChangedFilesBar();
      return;
    }
    changedFilesList.innerHTML = '';
    files.forEach((f) => {
      const row = createChangedFileRow(f, () => {
        if (vscode) {
          vscode.postMessage({
            command: 'openFileDiff',
            taskId: taskId || null,
            filePath: f.filePath
          });
        }
      });
      changedFilesList.appendChild(row);
    });
    const label = `${files.length} File${files.length === 1 ? '' : 's'} With Changes`;
    changedFilesCount.textContent = label;
    changedFilesList.classList.remove('open');
    if (btnToggleChangedFiles) btnToggleChangedFiles.setAttribute('aria-expanded', 'false');
    changedFilesBar.style.display = 'block';
  }

  if (btnToggleChangedFiles && changedFilesList) {
    btnToggleChangedFiles.addEventListener('click', () => {
      const isOpen = changedFilesList.classList.toggle('open');
      btnToggleChangedFiles.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
    });
  }
  if (btnDismissChangedFiles) {
    btnDismissChangedFiles.addEventListener('click', clearChangedFilesBar);
  }

  function clearApprovalPrompt() {
    if (!chatApprovalBar) return;
    chatApprovalBar.style.display = 'none';
    chatApprovalBar.classList.remove('terminal-mode');
    if (approvalBarTitle) approvalBarTitle.textContent = '';
    if (approvalSummary) {
      approvalSummary.style.display = 'none';
      approvalSummary.textContent = '';
    }
    if (approvalFilesList) {
      approvalFilesList.style.display = 'none';
      approvalFilesList.innerHTML = '';
    }
    if (approvalWarning) {
      approvalWarning.style.display = 'none';
      approvalWarning.textContent = '';
    }
    if (approvalCommandBox) {
      approvalCommandBox.style.display = 'none';
      approvalCommandBox.textContent = '';
    }
    if (approvalDiffPreview) {
      approvalDiffPreview.style.display = 'none';
      approvalDiffPreview.innerHTML = '';
    }
    if (approvalBarActions) approvalBarActions.innerHTML = '';
  }

  function renderApprovalPrompt(approval) {
    if (!chatApprovalBar || !approval) return;
    clearApprovalPrompt();
    clearChangedFilesBar();

    chatApprovalBar.style.display = 'flex';
    const isTerminal = approval.kind === 'terminal';
    chatApprovalBar.classList.toggle('terminal-mode', isTerminal);

    if (approval.kind === 'file_edit') {
      const files = Array.isArray(approval.files) ? approval.files : [];
      let listExpanded = true;

      if (approvalBarTitle) approvalBarTitle.textContent = '';
      if (approvalSummary) approvalSummary.style.display = 'none';

      if (approvalFilesList && files.length > 0) {
        approvalFilesList.innerHTML = '';
        files.forEach((f) => {
          const row = createChangedFileRow(f, () => {
            if (vscode) {
              vscode.postMessage({
                command: 'openFileDiff',
                approvalId: approval.approvalId,
                taskId: approval.taskId,
                filePath: f.filePath
              });
            } else if (approvalDiffPreview && approval.diffPreview) {
              const hidden = approvalDiffPreview.style.display === 'none';
              approvalDiffPreview.style.display = hidden ? 'block' : 'none';
            }
          });
          approvalFilesList.appendChild(row);
        });
        approvalFilesList.style.display = 'flex';
      }

      if (approvalDiffPreview && approval.diffPreview) {
        approvalDiffPreview.innerHTML = renderDiffHtml(approval.diffPreview);
        approvalDiffPreview.style.display = 'none';
      }

      const summaryRow = document.createElement('div');
      summaryRow.className = 'changes-summary-row';
      summaryRow.style.width = '100%';
      summaryRow.style.padding = '0';

      const toggleBtn = document.createElement('button');
      toggleBtn.type = 'button';
      toggleBtn.className = 'changes-summary-toggle';
      toggleBtn.setAttribute('aria-expanded', 'true');
      const count = files.length || Number(approval.fileCount) || 1;
      toggleBtn.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 2.5h5.2L12.5 5.8v7.7H4z"/><path d="M9 2.5V6h3.5"/></svg><span>${count} File${count === 1 ? '' : 's'} With Changes</span><svg class="changes-chevron" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.5 9.5L8 6l3.5 3.5"/></svg>`;
      toggleBtn.addEventListener('click', () => {
        listExpanded = !listExpanded;
        toggleBtn.setAttribute('aria-expanded', listExpanded ? 'true' : 'false');
        if (approvalFilesList) approvalFilesList.style.display = listExpanded ? 'flex' : 'none';
      });

      const rightBtns = document.createElement('div');
      rightBtns.className = 'changes-summary-actions';

      const btnDiffToggle = document.createElement('button');
      btnDiffToggle.type = 'button';
      btnDiffToggle.className = 'changes-link-btn';
      btnDiffToggle.textContent = 'Diff';
      btnDiffToggle.title = 'Toggle inline diff preview';
      btnDiffToggle.addEventListener('click', () => {
        if (approvalDiffPreview) {
          const isHidden = approvalDiffPreview.style.display === 'none';
          approvalDiffPreview.style.display = isHidden ? 'block' : 'none';
        }
      });

      const btnReject = document.createElement('button');
      btnReject.type = 'button';
      btnReject.className = 'changes-link-btn';
      btnReject.textContent = 'Reject all';
      btnReject.addEventListener('click', () => {
        clearApprovalPrompt();
        if (vscode) {
          vscode.postMessage({
            command: 'agentDecision',
            approvalId: approval.approvalId,
            taskId: approval.taskId,
            decision: 'reject'
          });
        }
      });

      const btnApprove = document.createElement('button');
      btnApprove.type = 'button';
      btnApprove.className = 'changes-accept-btn';
      btnApprove.textContent = 'Accept all';
      btnApprove.addEventListener('click', () => {
        clearApprovalPrompt();
        if (vscode) {
          vscode.postMessage({
            command: 'agentDecision',
            approvalId: approval.approvalId,
            taskId: approval.taskId,
            decision: 'approve'
          });
        }
      });

      if (approval.diffPreview) rightBtns.appendChild(btnDiffToggle);
      rightBtns.appendChild(btnReject);
      rightBtns.appendChild(btnApprove);
      summaryRow.appendChild(toggleBtn);
      summaryRow.appendChild(rightBtns);
      approvalBarActions.appendChild(summaryRow);
    } else if (approval.kind === 'terminal') {
      if (approvalBarTitle) {
        approvalBarTitle.textContent = approval.title || 'Run command?';
      }
      if (approvalCommandBox) {
        const cwdLine = approval.workingDirectory ? `cwd: ${approval.workingDirectory}\n` : '';
        approvalCommandBox.textContent = `${cwdLine}${approval.command || ''}`;
        approvalCommandBox.style.display = 'block';
      }
      if (approvalWarning) {
        const warns = Array.isArray(approval.warnings) && approval.warnings.length > 0
          ? approval.warnings.join('; ')
          : '';
        if (approval.isDestructive || approval.isSensitive || warns) {
          const prefix = (approval.isDestructive || approval.isSensitive) ? 'High-risk: ' : 'Note: ';
          approvalWarning.textContent = `${prefix}${warns || 'Command requires confirmation.'}`;
          approvalWarning.style.display = 'block';
        }
      }

      const btnDeny = document.createElement('button');
      btnDeny.type = 'button';
      btnDeny.className = 'approval-btn danger';
      btnDeny.textContent = 'Deny';
      btnDeny.addEventListener('click', () => {
        clearApprovalPrompt();
        if (vscode) {
          vscode.postMessage({
            command: 'agentDecision',
            approvalId: approval.approvalId,
            taskId: approval.taskId,
            decision: 'deny'
          });
        }
      });

      const btnAllowOnce = document.createElement('button');
      btnAllowOnce.type = 'button';
      btnAllowOnce.className = 'approval-btn primary';
      btnAllowOnce.textContent = 'Allow';
      btnAllowOnce.addEventListener('click', () => {
        clearApprovalPrompt();
        if (vscode) {
          vscode.postMessage({
            command: 'agentDecision',
            approvalId: approval.approvalId,
            taskId: approval.taskId,
            decision: 'allow_once'
          });
        }
      });

      approvalBarActions.appendChild(btnDeny);
      if (!approval.isDestructive && !approval.isSensitive) {
        const btnAllowTask = document.createElement('button');
        btnAllowTask.type = 'button';
        btnAllowTask.className = 'approval-btn';
        btnAllowTask.textContent = 'Allow Task';
        btnAllowTask.addEventListener('click', () => {
          clearApprovalPrompt();
          if (vscode) {
            vscode.postMessage({
              command: 'agentDecision',
              approvalId: approval.approvalId,
              taskId: approval.taskId,
              decision: 'allow_task'
            });
          }
        });
        approvalBarActions.appendChild(btnAllowTask);
      }
      approvalBarActions.appendChild(btnAllowOnce);
    }
  }

  if (sendBtn) sendBtn.addEventListener('click', handleSendOrStop);

  if (promptInput) {
    promptInput.addEventListener('keydown', (e) => {
      if (atMentionOpen && atMentionItems.length > 0) {
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          atMentionActiveIndex = (atMentionActiveIndex + 1) % atMentionItems.length;
          const m = getAtMentionMatch();
          renderAtMentionMenu(m ? m.query : '');
          return;
        }
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          atMentionActiveIndex = (atMentionActiveIndex - 1 + atMentionItems.length) % atMentionItems.length;
          const m = getAtMentionMatch();
          renderAtMentionMenu(m ? m.query : '');
          return;
        }
        if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
          e.preventDefault();
          insertAtMention(atMentionItems[atMentionActiveIndex]);
          return;
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          closeAtMentionMenu();
          return;
        }
      } else if (atMentionOpen && e.key === 'Escape') {
        e.preventDefault();
        closeAtMentionMenu();
        return;
      }

      if (slashCmdOpen && slashCmdItems.length > 0) {
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          slashCmdActiveIndex = (slashCmdActiveIndex + 1) % slashCmdItems.length;
          renderSlashCmdMenu(promptInput.value);
          return;
        }
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          slashCmdActiveIndex = (slashCmdActiveIndex - 1 + slashCmdItems.length) % slashCmdItems.length;
          renderSlashCmdMenu(promptInput.value);
          return;
        }
        if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
          e.preventDefault();
          insertSlashCmd(slashCmdItems[slashCmdActiveIndex]);
          return;
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          closeSlashCmdMenu();
          return;
        }
      } else if (slashCmdOpen && e.key === 'Escape') {
        e.preventDefault();
        closeSlashCmdMenu();
        return;
      }

      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        sendMessage();
      }
    });

    promptInput.addEventListener('input', () => {
      promptInput.style.height = 'auto';
      promptInput.style.height = Math.min(promptInput.scrollHeight, 120) + 'px';
      updateAtMentionFromInput();
      updateSlashCmdFromInput();
    });

    promptInput.addEventListener('click', () => {
      if (atMentionOpen) updateAtMentionFromInput();
      if (slashCmdOpen) updateSlashCmdFromInput();
    });
  }

  if (newChatBtn) {
    newChatBtn.addEventListener('click', () => {
      clearApprovalPrompt();
      clearChangedFilesBar();
      setHistoryDrawerOpen(false);
      setTopbarMoreOpen(false);
      updateSessionTitle('Laven');
      if (vscode) {
        vscode.postMessage({ command: 'newChat' });
      }
    });
  }

  if (clearChatBtn) {
    clearChatBtn.addEventListener('click', () => {
      clearApprovalPrompt();
      clearChangedFilesBar();
      setTopbarMoreOpen(false);
      updateSessionTitle('Laven');
      if (vscode) {
        vscode.postMessage({ command: 'clearChat' });
      }
    });
  }

  quickPromptButtons.forEach(btn => {
    btn.addEventListener('click', () => {
      promptInput.value = btn.dataset.prompt;
      sendMessage();
    });
  });

  // 2.1 Chat History Management Logic
  function formatRelativeDate(dateStr) {
    if (!dateStr) return '';
    try {
      const d = new Date(dateStr);
      const now = new Date();
      const diffMs = now - d;
      const diffMin = Math.floor(diffMs / 60000);
      const diffHrs = Math.floor(diffMin / 60);
      const diffDays = Math.floor(diffHrs / 24);

      if (diffMin < 1) return 'Just now';
      if (diffMin < 60) return `${diffMin}m ago`;
      if (diffHrs < 24) return `${diffHrs}h ago`;
      if (diffDays === 1) return 'Yesterday';
      if (diffDays < 7) return `${diffDays}d ago`;
      return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
    } catch {
      return '';
    }
  }

  function renderChatHistory(sessions) {
    cachedChatHistory = Array.isArray(sessions) ? sessions : [];

    // Update history tab badge
    if (historyBadge) {
      if (cachedChatHistory.length > 0) {
        historyBadge.textContent = cachedChatHistory.length;
        historyBadge.style.display = 'inline-block';
      } else {
        historyBadge.style.display = 'none';
      }
    }

    if (!historySessionsList) return;

    const searchTerm = (historySearchInput ? historySearchInput.value : '').trim().toLowerCase();
    const filtered = searchTerm
      ? cachedChatHistory.filter(s =>
          (s.title && s.title.toLowerCase().includes(searchTerm)) ||
          (s.preview && s.preview.toLowerCase().includes(searchTerm)) ||
          (s.model && s.model.toLowerCase().includes(searchTerm))
        )
      : cachedChatHistory;

    historySessionsList.innerHTML = '';

    if (filtered.length === 0) {
      historySessionsList.innerHTML = `
        <div class="empty-history-box">
          <h4>${searchTerm ? 'No matches' : 'No history yet'}</h4>
          <p>${searchTerm ? 'Try a different search.' : 'Conversations appear here.'}</p>
        </div>
      `;
      return;
    }

    filtered.forEach(session => {
      const card = document.createElement('div');
      card.className = `history-card ${session.isActive ? 'active-session' : ''}`;
      card.dataset.id = session.id;

      const dateText = formatRelativeDate(session.updatedAt || session.createdAt);

      card.innerHTML = `
        <div class="history-card-header">
          <div class="history-card-title-row">
            <span class="history-title" title="${escapeHtml(session.title)}">${escapeHtml(session.title)}</span>
          </div>
          <button class="history-delete-btn" title="Delete conversation" data-id="${session.id}">
            <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round">
              <path d="M4 4l8 8M12 4l-8 8"/>
            </svg>
          </button>
        </div>
        <div class="history-card-meta">
          <span class="history-date">${dateText}</span>
        </div>
      `;

      // Click row to open conversation
      card.addEventListener('click', (e) => {
        if (e.target.closest('.history-delete-btn')) return;
        loadConversation(session.id);
      });

      // Delete button
      const delBtn = card.querySelector('.history-delete-btn');
      if (delBtn) {
        delBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          showHistoryDeleteConfirmation(session.id, session.title);
        });
      }

      historySessionsList.appendChild(card);
    });
  }

  function loadConversation(sessionId) {
    if (!sessionId) return;
    clearApprovalPrompt();
    clearChangedFilesBar();
    const matched = cachedChatHistory.find(s => s && s.id === sessionId);
    if (matched && matched.title) {
      updateSessionTitle(matched.title);
    }
    if (vscode) {
      vscode.postMessage({
        command: 'loadSession',
        sessionId: sessionId
      });
    }
    setHistoryDrawerOpen(false);
    switchTab('chat');
  }

  function showHistoryDeleteConfirmation(sessionId, title) {
    pendingDeleteSessionId = sessionId;
    if (historyConfirmTitle) {
      historyConfirmTitle.textContent = sessionId === '__ALL__' ? 'Clear All Chat History?' : 'Delete Conversation?';
    }
    if (historyConfirmMsg) {
      historyConfirmMsg.textContent = sessionId === '__ALL__'
        ? 'Are you sure you want to delete all saved conversations? This cannot be undone.'
        : `Are you sure you want to delete "${title || 'this conversation'}"? This cannot be undone.`;
    }
    if (historyConfirmModal) {
      historyConfirmModal.style.display = 'flex';
    }
  }

  function hideHistoryDeleteConfirmation() {
    pendingDeleteSessionId = null;
    if (historyConfirmModal) {
      historyConfirmModal.style.display = 'none';
    }
  }

  if (btnCancelHistoryDelete) {
    btnCancelHistoryDelete.addEventListener('click', hideHistoryDeleteConfirmation);
  }
  if (historyConfirmModal) {
    historyConfirmModal.addEventListener('click', (e) => {
      if (e.target === historyConfirmModal) hideHistoryDeleteConfirmation();
    });
  }

  if (btnExecuteHistoryDelete) {
    btnExecuteHistoryDelete.addEventListener('click', () => {
      if (!pendingDeleteSessionId) return;
      const targetId = pendingDeleteSessionId;
      hideHistoryDeleteConfirmation();
      if (vscode) {
        if (targetId === '__ALL__') {
          vscode.postMessage({ command: 'clearAllHistory' });
          showGlobalAlert('Cleared all chat history.', 'info');
        } else {
          vscode.postMessage({ command: 'deleteSession', sessionId: targetId });
          showGlobalAlert('Deleted conversation from history.', 'info');
        }
      }
    });
  }

  if (btnHistoryNewChat) {
    btnHistoryNewChat.addEventListener('click', () => {
      clearApprovalPrompt();
      clearChangedFilesBar();
      updateSessionTitle('Laven');
      if (vscode) {
        vscode.postMessage({ command: 'newChat' });
      }
      setHistoryDrawerOpen(false);
      switchTab('chat');
    });
  }

  if (btnClearAllHistory) {
    btnClearAllHistory.addEventListener('click', () => {
      if (cachedChatHistory.length === 0) return;
      showHistoryDeleteConfirmation('__ALL__', 'All Conversations');
    });
  }

  if (historySearchInput) {
    historySearchInput.addEventListener('input', () => {
      renderChatHistory(cachedChatHistory);
    });
  }

  // 3. Multi-Provider Persistent Dashboard Logic
  function renderProvidersCards(providers) {
    cachedProvidersList = providers || [];
    providersCardsList.innerHTML = '';

    const configuredList = cachedProvidersList.filter(p => p.isConfigured);

    if (configuredList.length === 0) {
      currentActiveProvider = null;
      currentActiveModel = null;
      updateHeaderPill(null, null, null);

      providersCardsList.innerHTML = `
        <div class="empty-providers-box">
          <h4>No Providers Configured</h4>
          <p>Add an AI provider to start using Laven.</p>
          <button id="btn-empty-add-provider" class="primary-btn btn-sm">
            + Add Provider
          </button>
        </div>
      `;
      const btnEmpty = document.getElementById('btn-empty-add-provider');
      if (btnEmpty) {
        btnEmpty.addEventListener('click', () => {
          openManageModal(null);
        });
      }
      return;
    }

    const activeProv = configuredList.find(p => p.isActive);
    if (activeProv) {
      currentActiveProvider = activeProv.id;
      currentActiveModel = activeProv.selectedModel;
      updateHeaderPill(activeProv.id, activeProv.selectedModel, activeProv.name);
    } else {
      currentActiveProvider = null;
      currentActiveModel = null;
      updateHeaderPill(null, null, null);
    }

    configuredList.forEach(p => {
      const isAct = p.isActive;
      const card = document.createElement('div');
      card.className = `provider-card ${isAct ? 'active-card' : ''}`;

      // Header
      const header = document.createElement('div');
      header.className = 'provider-card-header';
      header.innerHTML = `
        <div class="provider-card-title">
          <span>${escapeHtml(p.name || p.id)}</span>
          <span class="priority-tag" title="Failover Priority #${p.priority || 1}">#${p.priority || 1}</span>
          ${isAct ? '<span class="active-tag">Active</span>' : ''}
        </div>
        <span class="badge-status ${p.isConfigured ? 'configured' : 'unconfigured'}">
          ${escapeHtml(p.status || '')}
        </span>
      `;
      card.appendChild(header);

      // Body Details
      const details = document.createElement('div');
      details.className = 'provider-card-details';

      let connText = 'Not configured';
      if (p.connectionStatus === 'connected') connText = 'Connected';
      else if (p.connectionStatus === 'error') connText = 'Error';
      else if (p.connectionStatus === 'configured') connText = 'Configured';

      details.innerHTML = `
        <div class="detail-line">
          <span class="detail-label">Connection</span>
          <span class="detail-val">${escapeHtml(connText)}</span>
        </div>
        <div class="detail-line">
          <span class="detail-label">Priority</span>
          <span class="detail-val">#${p.priority || 1} ${p.priority === 1 ? '(Primary)' : '(Fallback)'}</span>
        </div>
        <div class="detail-line">
          <span class="detail-label">${p.requiresApiKey ? 'API Key' : 'Endpoint'}</span>
          <span class="detail-val">${escapeHtml(p.requiresApiKey ? (p.maskedKey || 'Not configured') : (p.endpoint || 'Default local'))}</span>
        </div>
        <div class="detail-line">
          <span class="detail-label">Model</span>
          <span class="detail-val" style="max-width:180px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${escapeHtml(p.selectedModel || 'Default')}</span>
        </div>
      `;
      card.appendChild(details);

      // Action Buttons
      const actions = document.createElement('div');
      actions.className = 'provider-card-actions';

      if (isAct) {
        const actBtn = document.createElement('button');
        actBtn.className = 'card-btn active-btn';
        actBtn.textContent = 'In Use';
        actions.appendChild(actBtn);
      } else {
        const useBtn = document.createElement('button');
        useBtn.className = 'card-btn use-btn';
        useBtn.textContent = 'Use Provider';
        useBtn.title = `Switch active provider to ${p.name}`;
        useBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          switchActiveProvider(p.id);
        });
        actions.appendChild(useBtn);
      }

      const manageBtn = document.createElement('button');
      manageBtn.className = 'card-btn manage-btn';
      manageBtn.textContent = 'Configure';
      manageBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        openManageModal(p.id);
      });
      actions.appendChild(manageBtn);

      const removeBtn = document.createElement('button');
      removeBtn.className = 'card-btn remove-icon-btn';
      removeBtn.textContent = 'Delete';
      removeBtn.title = `Delete credentials and configuration for ${p.name}`;
      removeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        showDeleteConfirmation(p.id, p.name);
      });
      actions.appendChild(removeBtn);

      card.appendChild(actions);
      providersCardsList.appendChild(card);
    });
  }

  function switchActiveProvider(providerId) {
    if (vscode) {
      vscode.postMessage({
        command: 'switchProvider',
        provider: providerId
      });
    }
    showGlobalAlert(`Switched active provider to ${providerId.toUpperCase()}.`, 'info');
  }

  let pendingDeleteProviderId = null;

  function showDeleteConfirmation(providerId, providerName) {
    pendingDeleteProviderId = providerId;
    if (confirmModalTitle) {
      confirmModalTitle.textContent = `Delete ${providerName}?`;
    }
    if (confirmModalMsg) {
      confirmModalMsg.textContent = `Remove saved credentials and settings for ${providerName}? Other providers will remain untouched.`;
    }
    if (confirmModal) {
      confirmModal.style.display = 'flex';
    }
  }

  function hideDeleteConfirmation() {
    pendingDeleteProviderId = null;
    if (confirmModal) {
      confirmModal.style.display = 'none';
    }
  }

  if (btnCancelDelete) {
    btnCancelDelete.addEventListener('click', hideDeleteConfirmation);
  }

  if (confirmModal) {
    confirmModal.addEventListener('click', (e) => {
      if (e.target === confirmModal) hideDeleteConfirmation();
    });
  }

  if (btnExecuteDelete) {
    btnExecuteDelete.addEventListener('click', () => {
      if (!pendingDeleteProviderId) return;
      const provId = pendingDeleteProviderId;
      hideDeleteConfirmation();
      closeManageModal();
      if (vscode) {
        vscode.postMessage({
          command: 'removeProvider',
          provider: provId
        });
      }
      showGlobalAlert(`Removed configuration for ${provId.toUpperCase()}.`, 'info');
    });
  }

  if (btnAddProvider) {
    btnAddProvider.addEventListener('click', () => {
      openManageModal(null);
    });
  }

  const DEFAULT_MODELS = {
    freellmapi: [],
    gemini: [
      { id: 'gemini-3.5-flash-lite', name: 'Gemini 3.5 Flash-Lite', description: 'Stable low-latency model for chat and coding', isFree: true },
      { id: 'gemini-3-flash-preview', name: 'Gemini 3 Flash (Preview)', description: 'Fast multimodal model for chat and coding', isFree: true }
    ],
    groq: [
      { id: 'llama-3.3-70b-versatile', name: 'Llama 3.3 70B Versatile', description: 'Meta flagship model on Groq', isFree: true },
      { id: 'llama-3.1-8b-instant', name: 'Llama 3.1 8B Instant', description: 'Fast lightweight model', isFree: true },
      { id: 'deepseek-r1-distill-llama-70b', name: 'DeepSeek R1 Distill 70B', description: 'DeepSeek R1 reasoning on Groq', isFree: true },
      { id: 'qwen-2.5-coder-32b', name: 'Qwen 2.5 Coder 32B', description: 'Specialized coding model', isFree: true }
    ],
    openrouter: [
      { id: 'meta-llama/llama-3.3-70b-instruct:free', name: 'Llama 3.3 70B (Free)', description: 'Free tier instruction model', isFree: true },
      { id: 'google/gemini-2.0-flash-exp:free', name: 'Gemini 2.0 Flash (Free)', description: 'Free experimental model', isFree: true },
      { id: 'deepseek/deepseek-r1:free', name: 'DeepSeek R1 (Free)', description: 'DeepSeek R1 reasoning free tier', isFree: true },
      { id: 'anthropic/claude-3.5-sonnet', name: 'Claude 3.5 Sonnet', description: 'Anthropic coding & reasoning model', isFree: false }
    ],
    ollama: [
      { id: 'llama3:latest', name: 'Llama 3 (8B)', description: 'Default local Llama 3 model', isFree: true },
      { id: 'qwen2.5-coder:latest', name: 'Qwen 2.5 Coder', description: 'Local coding model', isFree: true },
      { id: 'deepseek-r1:latest', name: 'DeepSeek R1', description: 'Local DeepSeek R1 reasoning', isFree: true }
    ],
    cohere: [
      { id: 'command-r-plus', name: 'Command R+', description: 'Cohere reasoning & code model', isFree: true },
      { id: 'command-r', name: 'Command R', description: 'Fast scalable model', isFree: true }
    ],
    cloudflare: [
      { id: '@cf/meta/llama-3.3-70b-instruct', name: '@cf/meta/llama-3.3-70b-instruct', description: 'Llama 3.3 70B on Workers AI', isFree: true },
      { id: '@cf/deepseek-ai/deepseek-r1-distill-qwen-32b', name: '@cf/deepseek-ai/deepseek-r1-distill-qwen-32b', description: 'DeepSeek R1 on Workers AI', isFree: true },
      { id: '@cf/qwen/qwen2.5-coder-32b-instruct', name: '@cf/qwen/qwen2.5-coder-32b-instruct', description: 'Qwen 2.5 Coder on Workers AI', isFree: true }
    ],
    mistral: [
      { id: 'codestral-latest', name: 'Codestral Latest', description: 'Mistral coding model', isFree: false },
      { id: 'mistral-large-latest', name: 'Mistral Large Latest', description: 'Mistral flagship reasoning model', isFree: false },
      { id: 'mistral-small-latest', name: 'Mistral Small Latest', description: 'Fast lightweight model', isFree: false }
    ],
    nvidia: [
      { id: 'meta/llama-3.3-70b-instruct', name: 'Llama 3.3 70B Instruct', description: 'Meta 70B on NVIDIA NIM', isFree: true },
      { id: 'meta/llama-3.1-70b-instruct', name: 'Llama 3.1 70B Instruct', description: 'Meta 3.1 70B on NVIDIA NIM', isFree: true },
      { id: 'meta/llama-3.1-8b-instruct', name: 'Llama 3.1 8B Instruct', description: 'Fast 8B model on NVIDIA NIM', isFree: true },
      { id: 'deepseek-ai/deepseek-r1', name: 'DeepSeek R1', description: 'Reasoning and code generation', isFree: true },
      { id: 'nvidia/llama-3.1-nemotron-70b-instruct', name: 'Nemotron 70B Instruct', description: 'NVIDIA tuned reasoning model', isFree: true },
      { id: 'qwen/qwen2.5-coder-32b-instruct', name: 'Qwen 2.5 Coder 32B', description: 'Specialized code generation model', isFree: true },
      { id: 'mistralai/mistral-large-2-instruct', name: 'Mistral Large 2', description: 'Multilingual reasoning and code', isFree: true }
    ],
    deepseek: [
      { id: 'deepseek-chat', name: 'DeepSeek-V3', description: 'DeepSeek flagship chat & code model', isFree: false },
      { id: 'deepseek-reasoner', name: 'DeepSeek-R1', description: 'DeepSeek reasoning model', isFree: false }
    ],
    huggingface: [
      { id: 'meta-llama/Llama-3.2-3B-Instruct', name: 'Llama 3.2 3B Instruct', description: 'Fast model on HF Serverless', isFree: true },
      { id: 'Qwen/Qwen2.5-Coder-32B-Instruct', name: 'Qwen 2.5 Coder 32B', description: 'Qwen 2.5 Coder on HF Serverless', isFree: true },
      { id: 'deepseek-ai/DeepSeek-R1-Distill-Qwen-32B', name: 'DeepSeek R1 Distill 32B', description: 'DeepSeek R1 distilled on HF', isFree: true }
    ],
    openai: [
      { id: 'gpt-4o-mini', name: 'GPT-4o Mini', description: 'Fast, lightweight OpenAI model', isFree: false },
      { id: 'gpt-4o', name: 'GPT-4o', description: 'OpenAI flagship multimodal model', isFree: false },
      { id: 'o3-mini', name: 'o3 Mini', description: 'OpenAI fast reasoning model', isFree: false },
      { id: 'o1', name: 'o1', description: 'OpenAI full reasoning model', isFree: false }
    ]
  };

  // 4. Manage Modal Logic
  function openManageModal(providerId) {
    if (!providerId) {
      const unconfigured = cachedProvidersList.find(p => !p.isConfigured);
      providerId = unconfigured ? unconfigured.id : 'gemini';
    }

    modalTargetProvider = providerId;
    if (modalProviderDropdown) {
      modalProviderDropdown.value = providerId;
    }

    const providerInfo = cachedProvidersList.find(p => p.id === providerId) || {
      id: providerId,
      name: providerId.toUpperCase(),
      requiresApiKey: providerId !== 'ollama',
      maskedKey: 'Not configured',
      endpoint: 'http://127.0.0.1:11434'
    };

    modalProviderTitle.textContent = `Configure ${providerInfo.name}`;
    if (modalProviderIcon) {
      modalProviderIcon.innerHTML = getProviderIconSvg(providerId);
    }
    modalStatusAlert.style.display = 'none';
    modalApiKeyInput.value = '';

    const isOllama = providerId === 'ollama';
    const isFreeLLMAPI = providerId === 'freellmapi';
    const isCloudflare = providerId === 'cloudflare';
    const isNvidia = providerId === 'nvidia';
    modalGroupKey.style.display = isOllama ? 'none' : 'flex';
    modalGroupEndpoint.style.display = (isOllama || isFreeLLMAPI || isCloudflare || isNvidia) ? 'flex' : 'none';
    if (modalGroupSelectionMode) {
      modalGroupSelectionMode.style.display = isFreeLLMAPI ? 'flex' : 'none';
    }

    if (modalEndpointLabel) {
      if (isCloudflare) modalEndpointLabel.textContent = 'Cloudflare Account ID (Optional)';
      else if (isNvidia) modalEndpointLabel.textContent = 'NVIDIA NIM Base URL (Optional)';
      else if (isFreeLLMAPI) modalEndpointLabel.textContent = 'FreeLLMAPI Base URL';
      else modalEndpointLabel.textContent = 'Ollama Server Endpoint';
    }
    if (modalEndpointHint) {
      if (isCloudflare) modalEndpointHint.textContent = 'Enter your 32-char Account ID or custom gateway URL.';
      else if (isNvidia) modalEndpointHint.textContent = 'Default: https://integrate.api.nvidia.com/v1';
      else if (isFreeLLMAPI) modalEndpointHint.textContent = 'Default local router endpoint: http://127.0.0.1:31415/v1';
      else modalEndpointHint.textContent = "Default local server endpoint. Ensure 'ollama serve' is running.";
    }

    modalMaskedKey.textContent = providerInfo.maskedKey || 'Not configured';

    if (modalApiKeyLink) {
      modalApiKeyLink.href = providerLinks[providerId] || '#';
      modalApiKeyLink.style.display = isOllama ? 'none' : 'inline';
    }

    if (modalEndpointInput) {
      if (isCloudflare) {
        modalEndpointInput.placeholder = '0123456789abcdef0123456789abcdef';
        modalEndpointInput.value = providerInfo.endpoint || '';
      } else if (isNvidia) {
        modalEndpointInput.placeholder = 'https://integrate.api.nvidia.com/v1';
        modalEndpointInput.value = providerInfo.endpoint || '';
      } else if (isOllama) {
        modalEndpointInput.placeholder = 'http://127.0.0.1:11434';
        modalEndpointInput.value = providerInfo.endpoint || 'http://127.0.0.1:11434';
      } else if (isFreeLLMAPI) {
        modalEndpointInput.placeholder = 'http://127.0.0.1:31415/v1';
        modalEndpointInput.value = providerInfo.endpoint || 'http://127.0.0.1:31415/v1';
      }
    }

    if (modalPrioritySelect) {
      modalPrioritySelect.value = String(providerInfo.priority || 1);
    }
    if (modalSelectionMode) {
      modalSelectionMode.value = providerInfo.selectionMode || 'manual';
    }
    if (modalBtnRemove) {
      modalBtnRemove.style.display = providerInfo.isConfigured ? 'inline-block' : 'none';
    }

    const initialModels = DEFAULT_MODELS[providerId] || [];
    populateModalModels(initialModels, providerInfo.selectedModel || (initialModels[0] ? initialModels[0].id : null));

    if (vscode) {
      vscode.postMessage({
        command: 'fetchModels',
        provider: providerId,
        endpoint: (providerInfo.endpoint || undefined)
      });
    }

    manageModal.style.display = 'flex';
  }

  function readModalPriority() {
    if (!modalPrioritySelect) return 1;
    const parsed = parseInt(modalPrioritySelect.value, 10);
    return Number.isFinite(parsed) && parsed >= 1 ? parsed : 1;
  }

  if (modalProviderDropdown) {
    modalProviderDropdown.addEventListener('change', () => {
      openManageModal(modalProviderDropdown.value);
    });
  }

  if (modalPrioritySelect) {
    modalPrioritySelect.addEventListener('change', () => {
      if (modalTargetProvider && vscode) {
        const providerInfo = cachedProvidersList.find(p => p.id === modalTargetProvider);
        if (providerInfo && providerInfo.isConfigured) {
          vscode.postMessage({
            command: 'setProviderPriority',
            provider: modalTargetProvider,
            priority: readModalPriority()
          });
        }
      }
    });
  }

  if (btnTestFailover) {
    btnTestFailover.addEventListener('click', () => {
      if (vscode) {
        vscode.postMessage({ command: 'simulateFailover' });
      }
    });
  }

  function closeManageModal() {
    manageModal.style.display = 'none';
    modalTargetProvider = null;
  }

  if (btnCloseModal) btnCloseModal.addEventListener('click', closeManageModal);
  if (manageModal) {
    manageModal.addEventListener('click', (e) => {
      if (e.target === manageModal) closeManageModal();
    });
  }

  let saveTestConnResetTimer = null;

  function handleSaveAndTestConnection() {
    if (!modalTargetProvider) return;

    const providerInfo = cachedProvidersList.find(p => p.id === modalTargetProvider);
    const priorityVal = readModalPriority();
    const selectionMode = modalSelectionMode ? modalSelectionMode.value : 'manual';
    const rawSelectedModel = modalModelSelect ? modalModelSelect.value : '';
    const selectedModel = rawSelectedModel && !rawSelectedModel.startsWith('Loading') ? rawSelectedModel : undefined;

    if (modalBtnSaveTestConn) {
      modalBtnSaveTestConn.disabled = true;
      if (saveTestConnResetTimer) clearTimeout(saveTestConnResetTimer);
      saveTestConnResetTimer = setTimeout(() => {
        if (modalBtnSaveTestConn) modalBtnSaveTestConn.disabled = false;
        saveTestConnResetTimer = null;
      }, 17000);
    }

    if (modalTargetProvider === 'ollama') {
      const endpoint = (modalEndpointInput && modalEndpointInput.value.trim()) || 'http://127.0.0.1:11434';
      showModalAlert('Saving endpoint and testing connection...', 'info');
      if (vscode) {
        vscode.postMessage({
          command: 'saveAndTestConnection',
          provider: 'ollama',
          endpoint: endpoint,
          model: selectedModel,
          priority: priorityVal,
          selectionMode
        });
      }
    } else {
      const key = modalApiKeyInput ? modalApiKeyInput.value.trim() : '';
      const isAlreadyConfigured = Boolean(
        (providerInfo && providerInfo.isConfigured) ||
        (providerInfo && providerInfo.maskedKey && providerInfo.maskedKey !== 'Not configured')
      );

      if (!key && !isAlreadyConfigured) {
        if (saveTestConnResetTimer) { clearTimeout(saveTestConnResetTimer); saveTestConnResetTimer = null; }
        if (modalBtnSaveTestConn) modalBtnSaveTestConn.disabled = false;
        showModalAlert(`Please enter an API key for ${modalTargetProvider.toUpperCase()}.`, 'error');
        return;
      }

      const endpointVal = ((modalTargetProvider === 'cloudflare' || modalTargetProvider === 'nvidia' || modalTargetProvider === 'freellmapi') && modalEndpointInput)
        ? modalEndpointInput.value.trim()
        : undefined;

      showModalAlert(key
        ? `Saving credentials and testing ${modalTargetProvider.toUpperCase()}...`
        : `Testing connection for ${modalTargetProvider.toUpperCase()}...`, 'info');

      if (vscode) {
        vscode.postMessage({
          command: 'saveAndTestConnection',
          provider: modalTargetProvider,
          apiKey: key || undefined,
          endpoint: endpointVal,
          model: selectedModel,
          priority: priorityVal,
          selectionMode
        });
      }
    }
  }

  function handleSelectThisModel() {
    if (!modalTargetProvider) return;

    const providerInfo = cachedProvidersList.find(p => p.id === modalTargetProvider);
    let selectedModel = modalModelSelect ? modalModelSelect.value : null;
    const priorityVal = readModalPriority();
    const selectionMode = modalSelectionMode ? modalSelectionMode.value : 'manual';

    if (!selectedModel || selectedModel.startsWith('Loading')) {
      const defaults = DEFAULT_MODELS[modalTargetProvider] || [];
      selectedModel = defaults.length > 0 ? defaults[0].id : null;
    }

    if (!selectedModel) {
      showModalAlert('Please select a model from the list.', 'error');
      return;
    }

    if (modalTargetProvider === 'ollama') {
      const endpoint = (modalEndpointInput && modalEndpointInput.value.trim()) || 'http://127.0.0.1:11434';
      if (vscode) {
        vscode.postMessage({
          command: 'saveEndpoint',
          provider: 'ollama',
          endpoint: endpoint,
          model: selectedModel,
          priority: priorityVal,
          selectionMode,
          activate: true
        });
      }
      currentActiveProvider = 'ollama';
      currentActiveModel = selectedModel;
      updateHeaderPill('ollama', selectedModel, 'Ollama');
      showGlobalAlert(`Activated Ollama (${selectedModel}).`, 'success');
      closeManageModal();
      switchTab('chat');
    } else {
      const key = modalApiKeyInput ? modalApiKeyInput.value.trim() : '';
      const isAlreadyConfigured = Boolean(
        (providerInfo && providerInfo.isConfigured) ||
        (providerInfo && providerInfo.maskedKey && providerInfo.maskedKey !== 'Not configured')
      );

      if (!key && !isAlreadyConfigured) {
        showModalAlert(`Please enter an API key for ${modalTargetProvider.toUpperCase()} first.`, 'error');
        return;
      }

      const endpointVal = ((modalTargetProvider === 'cloudflare' || modalTargetProvider === 'nvidia' || modalTargetProvider === 'freellmapi') && modalEndpointInput)
        ? modalEndpointInput.value.trim()
        : undefined;

      if (key) {
        if (vscode) {
          vscode.postMessage({
            command: 'saveApiKey',
            provider: modalTargetProvider,
            apiKey: key,
            endpoint: endpointVal,
            model: selectedModel,
            priority: priorityVal,
            selectionMode,
            activate: true
          });
        }
      } else {
        if (vscode) {
          vscode.postMessage({
            command: 'selectModel',
            provider: modalTargetProvider,
            model: selectedModel,
            endpoint: endpointVal,
            priority: priorityVal,
            selectionMode,
            activate: true
          });
        }
      }

      if (providerInfo) {
        providerInfo.isConfigured = true;
        providerInfo.selectedModel = selectedModel;
      }
      currentActiveProvider = modalTargetProvider;
      currentActiveModel = selectedModel;
      const provName = providerInfo ? providerInfo.name : modalTargetProvider.toUpperCase();
      updateHeaderPill(currentActiveProvider, currentActiveModel, provName);

      showGlobalAlert(`Activated ${provName} (${selectedModel}).`, 'success');
      closeManageModal();
      switchTab('chat');
    }
  }

  if (modalBtnSaveTestConn) {
    modalBtnSaveTestConn.addEventListener('click', handleSaveAndTestConnection);
  }

  if (modalBtnSelectModel) {
    modalBtnSelectModel.addEventListener('click', handleSelectThisModel);
  }

  // Compatibility bindings
  if (modalBtnTestConn) modalBtnTestConn.addEventListener('click', handleSaveAndTestConnection);
  if (modalBtnSaveOnly) modalBtnSaveOnly.addEventListener('click', handleSaveAndTestConnection);
  if (modalBtnSaveSelectModel) modalBtnSaveSelectModel.addEventListener('click', handleSelectThisModel);
  if (modalBtnSaveKey) modalBtnSaveKey.addEventListener('click', handleSaveAndTestConnection);
  if (modalBtnApplyModel) modalBtnApplyModel.addEventListener('click', handleSelectThisModel);
  if (modalBtnUseNow) modalBtnUseNow.addEventListener('click', handleSelectThisModel);

  if (modalBtnRefreshModels) {
    modalBtnRefreshModels.addEventListener('click', () => {
      if (!modalTargetProvider) return;
      const keyVal = modalApiKeyInput ? modalApiKeyInput.value.trim() : '';
      const endpointVal = ((modalTargetProvider === 'cloudflare' || modalTargetProvider === 'nvidia' || modalTargetProvider === 'ollama' || modalTargetProvider === 'freellmapi') && modalEndpointInput)
        ? modalEndpointInput.value.trim()
        : undefined;

      if (modalModelSelect) {
        modalModelSelect.innerHTML = '<option value="" disabled selected>Loading models...</option>';
      }
      if (modalModelDesc) {
        modalModelDesc.textContent = 'Refreshing models from provider...';
      }

      if (vscode) {
        vscode.postMessage({
          command: 'fetchModels',
          provider: modalTargetProvider,
          apiKey: keyVal || undefined,
          endpoint: endpointVal,
          forceRefresh: true
        });
      }
      if (modalBtnRefreshModels) modalBtnRefreshModels.disabled = true;
    });
  }

  if (modalBtnRemove) {
    modalBtnRemove.addEventListener('click', (e) => {
      e.stopPropagation();
      if (!modalTargetProvider) return;
      const target = cachedProvidersList.find(p => p.id === modalTargetProvider);
      const name = target ? target.name : modalTargetProvider.toUpperCase();
      showDeleteConfirmation(modalTargetProvider, name);
    });
  }

  let apiKeyFetchTimer = null;
  if (modalApiKeyInput) {
    modalApiKeyInput.addEventListener('input', () => {
      const keyVal = modalApiKeyInput.value.trim();
      if (keyVal.length >= 6 && modalTargetProvider && vscode) {
        clearTimeout(apiKeyFetchTimer);
        apiKeyFetchTimer = setTimeout(() => {
          const endpointVal = ((modalTargetProvider === 'cloudflare' || modalTargetProvider === 'nvidia' || modalTargetProvider === 'freellmapi') && modalEndpointInput)
            ? (modalEndpointInput.value.trim() || undefined)
            : undefined;
          vscode.postMessage({
            command: 'fetchModels',
            provider: modalTargetProvider,
            apiKey: keyVal,
            endpoint: endpointVal
          });
        }, 600);
      }
    });
  }

  function getModelPricingTag(model, providerId) {
    if (model.isFree === true) return 'Free';
    if (model.isFree === false) return 'Paid';

    const pId = providerId || modalTargetProvider;
    if (pId === 'mistral' || pId === 'deepseek' || pId === 'openai') return 'Paid';
    if (pId === 'ollama' || pId === 'gemini' || pId === 'groq' || pId === 'cloudflare' || pId === 'cohere' || pId === 'nvidia' || pId === 'huggingface') return 'Free';
    if (pId === 'openrouter') {
      return (model.id && model.id.endsWith(':free')) ? 'Free' : 'Paid';
    }
    return model.isFree ? 'Free' : 'Paid';
  }

  function populateModalModels(models, activeModelId) {
    modalModels = models || [];
    modalModelSelect.innerHTML = '';

    modalModels.forEach(m => {
      const opt = document.createElement('option');
      opt.value = m.id;
      const tag = getModelPricingTag(m, modalTargetProvider);
      const rawName = m.name || m.id;
      const cleanName = rawName.replace(/\s*\((Free|Paid)[^)]*\)$/i, '').trim();
      opt.textContent = `${cleanName} (${tag})`;
      if (m.id === activeModelId) {
        opt.selected = true;
      }
      modalModelSelect.appendChild(opt);
    });

    updateModalModelDesc();
  }

  function updateModalModelDesc() {
    if (!modalModelSelect || !modalModelDesc) return;
    const selectedId = modalModelSelect.value;
    const found = modalModels.find(m => m.id === selectedId);
    if (found) {
      const tag = getModelPricingTag(found, modalTargetProvider);
      const badge = tag === 'Free' ? '🟢 Free Model' : '💳 Paid Model';
      const desc = found.description ? ` · ${found.description}` : '';
      modalModelDesc.textContent = `${badge}${desc}`;
    } else {
      modalModelDesc.textContent = '';
    }
  }

  if (modalModelSelect) {
    modalModelSelect.addEventListener('change', updateModalModelDesc);
  }

  function showModalAlert(msg, type) {
    if (modalStatusAlert) {
      modalStatusAlert.textContent = msg;
      modalStatusAlert.className = `status-alert ${type}`;
      modalStatusAlert.style.display = 'block';
    }
  }

  let globalAlertTimer = null;
  function showGlobalAlert(msg, type) {
    if (globalProviderAlert) {
      globalProviderAlert.textContent = msg;
      globalProviderAlert.className = `status-alert ${type}`;
      globalProviderAlert.style.display = 'block';
      if (globalAlertTimer) clearTimeout(globalAlertTimer);
      globalAlertTimer = setTimeout(() => {
        globalProviderAlert.style.display = 'none';
        globalAlertTimer = null;
      }, 4000);
    }
  }

  // 5. Dashboard Logic
  let dashboardRequestSeq = 0;
  function requestDashboardData() {
    if (vscode) {
      dashboardRequestSeq += 1;
      const selectedProv = dashProviderSelect ? dashProviderSelect.value : 'current';
      vscode.postMessage({
        command: 'getDashboardData',
        provider: selectedProv,
        requestId: dashboardRequestSeq
      });
    }
  }

  if (dashProviderSelect) dashProviderSelect.addEventListener('change', requestDashboardData);
  if (refreshDashboardBtn) refreshDashboardBtn.addEventListener('click', requestDashboardData);

  if (resetUsageBtn) {
    resetUsageBtn.addEventListener('click', () => {
      if (vscode) {
        const selectedProv = dashProviderSelect ? dashProviderSelect.value : 'current';
        vscode.postMessage({
          command: 'resetUsage',
          provider: selectedProv === 'current' ? currentActiveProvider : selectedProv
        });
      }
    });
  }

  if (btnResetRateLimits) {
    btnResetRateLimits.addEventListener('click', () => {
      if (vscode) {
        const selectedProv = dashProviderSelect ? dashProviderSelect.value : 'current';
        vscode.postMessage({
          command: 'resetRateLimits',
          provider: selectedProv === 'current' ? currentActiveProvider : selectedProv
        });
      }
    });
  }

  function renderDashboard(data) {
    if (!data) return;

    const stats = data.providerStats || {};
    const tokens = stats.tokens || { prompt: 0, completion: 0, total: 0, reported: 0, estimated: 0 };
    const cooldown = data.cooldown || { active: false };

    if (cooldown.active) {
      dashCooldown.className = 'cooldown-badge cooling';
      dashCooldown.textContent = `Cooldown (${cooldown.remainingSeconds}s remaining)`;
    } else {
      dashCooldown.className = 'cooldown-badge normal';
      dashCooldown.textContent = 'Ready';
    }

    dashLastReq.textContent = stats.lastSuccessfulRequest
      ? `Last request: ${new Date(stats.lastSuccessfulRequest).toLocaleTimeString()}`
      : 'Last request: None';

    const totalReqs = stats.totalRequests || 0;
    const successReqs = stats.successfulRequests || 0;
    const rate = totalReqs > 0 ? Math.round((successReqs / totalReqs) * 100) : 100;

    dashTotalReqs.textContent = totalReqs;
    dashSuccessRate.textContent = `${rate}% success (${successReqs} passed)`;

    dashRateLimits.textContent = stats.rateLimitErrors || 0;
    dashFailedReqs.textContent = `${stats.failedRequests || 0} failed requests`;

    dashTotalTokens.textContent = (tokens.total ?? 0).toLocaleString();
    dashPromptTokens.textContent = (tokens.prompt ?? 0).toLocaleString();
    dashCompTokens.textContent = (tokens.completion ?? 0).toLocaleString();

    if (tokens.reported > 0 && tokens.estimated === 0) {
      dashTokenType.textContent = 'Exact tokens reported by provider API.';
    } else if (tokens.reported === 0 && tokens.estimated > 0) {
      dashTokenType.textContent = 'Estimated tokens based on character counts.';
    } else if (tokens.total > 0) {
      dashTokenType.textContent = `${tokens.reported} reported, ${tokens.estimated} estimated.`;
    } else {
      dashTokenType.textContent = 'No token usage recorded yet.';
    }
    if (data.providerUsageMessage) {
      dashTokenType.textContent = data.providerUsageMessage;
    } else if (data.providerUsage) {
      const requests = data.providerUsage.requests;
      const tokensUsed = data.providerUsage.tokens;
      dashTokenType.textContent =
        Number.isFinite(requests) || Number.isFinite(tokensUsed)
          ? `FreeLLMAPI usage: ${Number.isFinite(requests) ? `${requests} requests` : 'requests unavailable'}; ${Number.isFinite(tokensUsed) ? `${tokensUsed} tokens` : 'tokens unavailable'}`
          : 'FreeLLMAPI provider usage available.';
    }

    // Velocity & API Limit Guard
    const rawVel = data.velocity || {};
    const velocity = {
      rpm: Number.isFinite(rawVel.rpm) ? rawVel.rpm : 0,
      tpm: Number.isFinite(rawVel.tpm) ? rawVel.tpm : 0,
      maxRpm: Number.isFinite(rawVel.maxRpm) ? rawVel.maxRpm : 30,
      maxTpm: Number.isFinite(rawVel.maxTpm) ? rawVel.maxTpm : 6000,
      status: rawVel.status || 'Optimal',
      headroomPercent: Number.isFinite(rawVel.headroomPercent) ? rawVel.headroomPercent : 100,
      description: rawVel.description || 'Standard Tier'
    };
    if (dashRpm) dashRpm.textContent = velocity.rpm;
    if (dashMaxRpm) dashMaxRpm.textContent = velocity.maxRpm.toLocaleString();
    if (dashTpm) dashTpm.textContent = velocity.tpm.toLocaleString();
    if (dashMaxTpm) dashMaxTpm.textContent = velocity.maxTpm.toLocaleString();
    if (dashVelocityDesc) dashVelocityDesc.textContent = velocity.description || 'Standard Tier';

    if (dashVelocityStatus) {
      if (velocity.status === 'Cooldown') {
        dashVelocityStatus.className = 'cooldown-badge cooling';
        dashVelocityStatus.textContent = '● Cooling Down';
      } else if (velocity.status === 'Near Limit') {
        dashVelocityStatus.className = 'cooldown-badge cooling';
        dashVelocityStatus.textContent = `● Near Limit (${velocity.headroomPercent}% Headroom)`;
      } else if (velocity.status === 'Moderate') {
        dashVelocityStatus.className = 'cooldown-badge normal';
        dashVelocityStatus.textContent = `● Moderate (${velocity.headroomPercent}% Headroom)`;
      } else {
        dashVelocityStatus.className = 'cooldown-badge normal';
        dashVelocityStatus.textContent = `● Optimal (${velocity.headroomPercent}% Headroom)`;
      }
    }

    // Token Efficiency & Savings
    const efficiency = data.efficiency || { tokensSaved: tokens.saved || 0, savingsPercent: 0 };
    if (dashTokensSaved) dashTokensSaved.textContent = (efficiency.tokensSaved || 0).toLocaleString();
    if (dashSavingsBadge) {
      const pct = efficiency.savingsPercent || 0;
      dashSavingsBadge.textContent = `${pct}% tokens saved`;
    }
  }

  // 6. Message Listener from Extension Host
  window.addEventListener('message', (event) => {
    const msg = event.data;
    if (!msg) return;

    switch (msg.type) {
      case 'init': {
        dismissSplash();
        const isReady = Boolean(msg.state && msg.state.provider && msg.state.hasKey !== false);
        if (isReady) {
          currentActiveProvider = msg.state.provider;
          currentActiveModel = msg.state.model;
          updateHeaderPill(currentActiveProvider, currentActiveModel, msg.state.providerName);
        } else {
          currentActiveProvider = null;
          currentActiveModel = null;
          updateHeaderPill(null, null, null);
        }

        if (msg.state && Array.isArray(msg.state.messages) && msg.state.messages.length > 0) {
          if (emptyState) emptyState.style.display = 'none';
          messagesContainer.innerHTML = '';
          msg.state.messages.forEach(appendMessage);
        }

        if (msg.state && Array.isArray(msg.state.chatHistory)) {
          renderChatHistory(msg.state.chatHistory);
          syncActiveSessionTitle(msg.state.chatHistory, msg.state.messages);
        } else {
          syncActiveSessionTitle([], msg.state && msg.state.messages);
        }

        if (msg.state && msg.state.terminalPermissionMode) {
          permissionModeSynced = true;
          applyPermissionModeUi(msg.state.terminalPermissionMode);
        }

        if (msg.state && msg.state.pendingApproval) {
          renderApprovalPrompt(msg.state.pendingApproval);
        } else {
          clearApprovalPrompt();
        }

        if (msg.state && (msg.state.isExecuting || msg.state.pendingApproval)) {
          showTyping(msg.state.activeTaskStatus || 'Laven is working...', true);
        }
        break;
      }

      case 'terminalPermissionModeUpdated':
        permissionModeSynced = true;
        applyPermissionModeUi(msg.mode);
        break;

      case 'workspaceFilesList':
        cachedWorkspaceFiles = Array.isArray(msg.files) ? msg.files : [];
        cachedActiveFile = msg.activeFile || null;
        if (atMentionOpen) {
          const m = getAtMentionMatch();
          renderAtMentionMenu(m ? m.query : (msg.query || ''));
        }
        break;

      case 'attachFileReference':
        if (promptInput && msg.filePath) {
          const ref = `@${msg.filePath}`;
          const cur = promptInput.value;
          promptInput.value = cur ? `${cur.trimEnd()} ${ref} ` : `${ref} `;
          promptInput.focus();
        }
        break;

      case 'chatHistoryUpdated':
        renderChatHistory(msg.history);
        syncActiveSessionTitle(msg.history);
        break;

      case 'sessionLoaded': {
        hideTyping();
        clearApprovalPrompt();
        const streamingBubble = messagesContainer.querySelector('.message-bubble.assistant.streaming');
        if (streamingBubble) streamingBubble.remove();
        messagesContainer.innerHTML = '';
        if (msg.messages && Array.isArray(msg.messages) && msg.messages.length > 0) {
          if (emptyState) emptyState.style.display = 'none';
          msg.messages.forEach(appendMessage);
        } else {
          if (emptyState) {
            messagesContainer.appendChild(emptyState);
            emptyState.style.display = 'block';
          }
        }
        if (msg.session && msg.session.title) {
          updateSessionTitle(msg.session.title);
        } else {
          syncActiveSessionTitle(cachedChatHistory, msg.messages);
        }
        if (!msg.preserveTab) {
          setHistoryDrawerOpen(false);
          switchTab('chat');
        }
        break;
      }

      case 'switchTab':
        if (msg.tab) switchTab(msg.tab);
        break;

      case 'providersListUpdated':
        renderProvidersCards(msg.providers);
        renderComposerProviderMenu();
        if (manageModal && manageModal.style.display === 'flex' && modalTargetProvider && Array.isArray(msg.providers)) {
          const cur = msg.providers.find(p => p.id === modalTargetProvider);
          if (cur && modalMaskedKey) {
            modalMaskedKey.textContent = cur.maskedKey || 'Not configured';
          }
          if (cur && modalBtnRemove) {
            modalBtnRemove.style.display = cur.isConfigured ? 'inline-block' : 'none';
          }
        }
        break;

      case 'stateUpdated': {
        const isReady = Boolean(msg.state && msg.state.provider && msg.state.hasKey !== false);
        if (isReady) {
          currentActiveProvider = msg.state.provider;
          currentActiveModel = msg.state.model;
          updateHeaderPill(currentActiveProvider, currentActiveModel, msg.state.providerName);
        } else {
          currentActiveProvider = null;
          currentActiveModel = null;
          updateHeaderPill(null, null, null);
        }
        if (msg.state && msg.state.terminalPermissionMode) {
          permissionModeSynced = true;
          applyPermissionModeUi(msg.state.terminalPermissionMode);
        }
        break;
      }

      case 'messageAdded': {
        const isUserEcho = msg.message && msg.message.role === 'user';
        if (!isUserEcho) {
          hideTyping();
          const streamingBubble = messagesContainer.querySelector('.message-bubble.assistant.streaming');
          if (streamingBubble) streamingBubble.remove();
        } else if (currentSessionTitle === 'Laven' && msg.message.content) {
          updateSessionTitle(msg.message.content);
        }
        appendMessage(msg.message);
        break;
      }

      case 'agentFilesChanged':
        renderChangedFilesBar(msg.taskId, msg.files);
        break;

      case 'messageDelta': {
        let bubble = messagesContainer.querySelector('.message-bubble.assistant.streaming');
        if (!bubble) {
          bubble = document.createElement('div');
          bubble.className = 'message-bubble assistant streaming';
          bubble.innerHTML = `
            <textarea class="raw-message-content" style="display:none;"></textarea>
            <div class="message-text assistant-text md-content"></div>
          `;
          messagesContainer.appendChild(bubble);
        }
        const rawArea = bubble.querySelector('.raw-message-content');
        if (rawArea) rawArea.value = msg.message.content;
        const parsed = parseMarkdown(msg.message.content);
        const body = bubble.querySelector('.message-text');
        if (body) body.innerHTML = parsed.html;
        messagesContainer.scrollTop = messagesContainer.scrollHeight;
        break;
      }

      case 'chatCleared':
        hideTyping();
        clearApprovalPrompt();
        clearChangedFilesBar();
        updateSessionTitle('Laven');
        messagesContainer.innerHTML = '';
        if (emptyState) {
          messagesContainer.appendChild(emptyState);
          emptyState.style.display = 'block';
        }
        break;

      case 'status':
        if (msg.status === 'thinking') {
          showTyping(msg.message, Boolean(msg.isAgent), Boolean(msg.cancellable));
        } else {
          hideTyping();
          if (msg.status === 'error') {
            showGlobalAlert(msg.message, 'error');
          }
        }
        break;

      case 'connectionResult':
        if (saveTestConnResetTimer) {
          clearTimeout(saveTestConnResetTimer);
          saveTestConnResetTimer = null;
        }
        if (modalBtnSaveTestConn) modalBtnSaveTestConn.disabled = false;
        if (manageModal.style.display === 'flex') {
          showModalAlert(msg.message, msg.success ? 'success' : 'error');
          if ((msg.success || msg.credentialsSaved) && modalApiKeyInput && modalTargetProvider === msg.provider) {
            modalApiKeyInput.value = '';
          }
        } else {
          showGlobalAlert(msg.message, msg.success ? 'success' : 'error');
        }
        break;

      case 'modelsUpdated':
        if (modalBtnRefreshModels) modalBtnRefreshModels.disabled = false;
        if (modalTargetProvider && modalTargetProvider === msg.provider) {
          populateModalModels(msg.models, msg.activeModel);
          const count = Array.isArray(msg.models) ? msg.models.length : 0;
          if (msg.live === true && count > 0 && modalStatusAlert && !modalStatusAlert.classList.contains('error')) {
            showModalAlert(`Connection verified. ${count} models loaded from ${msg.provider.toUpperCase()}.`, 'success');
          }
        }
        break;

      case 'fallbackSuggestion': {
        const { failedProvider, reason, fallbackProvider, pendingPrompt, isRateLimit } = msg;
        if (!fallbackProvider) break;

        const headerTitle = isRateLimit
          ? `${failedProvider.name} Rate Limited`
          : `${failedProvider.name} Request Failed`;

        const box = document.createElement('div');
        box.className = 'fallback-prompt-box';
        box.innerHTML = `
          <div class="fallback-prompt-header">
            <span style="font-weight: 600; color: var(--danger);">
              ${escapeHtml(headerTitle)}
            </span>
            <span class="badge-status error">Failover Available</span>
          </div>
          <div style="font-size: 11px; color: var(--text-muted);">
            ${escapeHtml(reason || '')}
          </div>
          <div style="background: rgba(0,0,0,0.12); padding: 8px 10px; border-radius: 4px; font-size: 11px;">
            <div style="color: var(--text-muted); margin-bottom: 2px;">Next in priority order:</div>
            <div style="font-weight: 600; display: flex; align-items: center; gap: 6px;">
              <span>${escapeHtml(fallbackProvider.name || fallbackProvider.id)}</span>
              <span class="priority-tag">#${escapeHtml(String(fallbackProvider.priority || ''))}</span>
              <span style="color: var(--text-muted); font-weight: 400;">(${escapeHtml(fallbackProvider.model || '')})</span>
            </div>
          </div>
          <div style="display: flex; gap: 6px;">
            <button class="primary-btn btn-accept-fallback" style="flex: 2;">
              Switch to ${escapeHtml(fallbackProvider.name || fallbackProvider.id)} & Retry
            </button>
            <button class="secondary-btn btn-dismiss-fallback" style="flex: 1;">
              Dismiss
            </button>
          </div>
        `;

        const btnAccept = box.querySelector('.btn-accept-fallback');
        const btnDismiss = box.querySelector('.btn-dismiss-fallback');

        btnAccept.addEventListener('click', () => {
          box.innerHTML = `<div style="font-size: 11px; color: var(--text-muted);">Switching to ${fallbackProvider.name} and retrying...</div>`;
          if (vscode) {
            vscode.postMessage({
              command: 'acceptFallback',
              provider: fallbackProvider.id,
              retryText: pendingPrompt
            });
          }
        });

        btnDismiss.addEventListener('click', () => {
          box.remove();
        });

        messagesContainer.appendChild(box);
        messagesContainer.scrollTop = messagesContainer.scrollHeight;
        break;
      }

      case 'dashboardData':
        if (msg.requestId && msg.requestId !== dashboardRequestSeq) break;
        renderDashboard(msg.data);
        break;

      case 'agentApprovalRequired':
        renderApprovalPrompt(msg.approval);
        break;

      case 'agentApprovalCleared':
        clearApprovalPrompt();
        break;

      case 'reportSaved': {
        const btns = messagesContainer ? messagesContainer.querySelectorAll('.btn-save-report') : [];
        btns.forEach(btn => {
          if (!msg.taskId || btn.dataset.taskId === msg.taskId) {
            btn.textContent = 'Report Saved ✓';
            btn.disabled = true;
          }
        });
        break;
      }

      case 'reportSaveFailed': {
        const btns = messagesContainer ? messagesContainer.querySelectorAll('.btn-save-report') : [];
        btns.forEach(btn => {
          if (!msg.taskId || btn.dataset.taskId === msg.taskId) {
            btn.textContent = 'Save Report';
            btn.disabled = false;
          }
        });
        showGlobalAlert(msg.message || 'Failed to save report.', 'error');
        break;
      }
    }
  });

  // First-load logo splash controller (runs once per webview lifetime)
  const splashEl = document.getElementById('laven-splash');
  const splashStartedAt = Date.now();
  let splashDismissed = false;
  let splashFallbackTimer = null;

  function dismissSplash() {
    if (splashDismissed) return;
    splashDismissed = true;
    if (splashFallbackTimer) {
      clearTimeout(splashFallbackTimer);
      splashFallbackTimer = null;
    }
    if (!splashEl) return;
    const minDurationMs = 650;
    const waitMs = Math.max(0, minDurationMs - (Date.now() - splashStartedAt));
    setTimeout(() => {
      splashEl.classList.add('is-hidden');
      setTimeout(() => {
        if (splashEl.parentNode) splashEl.parentNode.removeChild(splashEl);
      }, 320);
    }, waitMs);
  }

  if (splashEl) {
    splashFallbackTimer = setTimeout(dismissSplash, 1800);
  }

  // Announce ready to Extension Host
  if (vscode) {
    vscode.postMessage({ command: 'webviewReady' });
  }
})();