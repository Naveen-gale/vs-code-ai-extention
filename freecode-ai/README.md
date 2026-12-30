# Laven

> **Privacy-First, Multi-LLM Autonomous Coding Assistant & Agent for Visual Studio Code.**  
> Pure CommonJS JavaScript (zero TypeScript), supporting **12 AI providers** (including local Ollama and FreeLLMAPI), a **Stage 01–10 Autonomous Coding Agent** inside one unified Chat UI, **Universal Automatic Provider Failover**, **approval-gated file editing**, **3-mode terminal permissions**, debounced inline autocomplete, and encrypted `SecretStorage`.

---

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![VS Code](https://img.shields.io/badge/VS%20Code-1.85.0%2B-blue.svg)](https://code.visualstudio.com/)
[![Node.js](https://img.shields.io/badge/Node.js-18%2B-green.svg)](https://nodejs.org/)
[![JavaScript](https://img.shields.io/badge/Language-CommonJS%20JavaScript-F7DF1E.svg)](https://developer.mozilla.org/en-US/docs/Web/JavaScript)
[![Providers](https://img.shields.io/badge/AI%20Providers-12%20Supported-purple.svg)]()
[![Agent Stages](https://img.shields.io/badge/Agent-Stage%2001--10-informational.svg)]()

---

## Table of Contents

- [Overview](#overview)
- [What Laven Is Good At (and What It Is Not)](#what-laven-is-good-at-and-what-it-is-not)
- [Core Architecture (Stage 01–10 Agent)](#core-architecture-stage-0110-agent)
- [12 Supported AI Providers](#12-supported-ai-providers)
- [Key Features](#key-features)
- [Permission & Safety Model](#permission--safety-model)
- [Recent Bug Fixes & Speed Optimizations](#recent-bug-fixes--speed-optimizations)
- [Directory Structure](#directory-structure)
- [Getting Started](#getting-started)
- [Configuration Reference](#configuration-reference)
- [Automated Test Suites](#automated-test-suites)
- [Packaging & Publishing (.vsix)](#packaging--publishing-vsix)
- [Contributing](#contributing)
- [License](#license)

---

## Overview

**Laven** (extension ID: `naveen.laven`) is an open-source, privacy-first VS Code AI coding extension built strictly in **CommonJS JavaScript**. It combines:

- **One Unified Chat UI** (no duplicate Agent tabs or separate chat dashboards) that routes ordinary questions directly to Chat and workspace tasks to the Coding Agent.
- **12 AI Provider Adapters** with encrypted `SecretStorage`, priority ordering, automatic model discovery, cooldowns, circuit breakers, and universal cross-provider failover.
- **Stage 01–10 Autonomous Coding Agent** capable of project understanding, deep bug investigation, minimal approval-gated patching, terminal execution & repair loops, and automated test verification.
- **Smart Inline Autocomplete (Ghost Text)** with adaptive debouncing, LRU caching, secret redaction, and local-first/hybrid/cloud quota strategies.
- **Fast greeting handling** with a compact one-turn prompt, low output-token cap, short timeout, and at most one fallback provider.

---

## What Laven Is Good At (and What It Is Not)

Laven is built in **plain JavaScript (CommonJS)** as a lightweight VS Code extension — not a native systems runtime like Rust — and is designed around free-tier and local LLM APIs. Be clear on where it shines and where it does not:

### What Laven Does Well
- **Code generation & quick edits**: generating functions, scripts, boilerplate, and localized file changes with diff previews (`+N / -M`).
- **Inline completions & explanations**: fast ghost-text suggestions (local-first Ollama with cloud fallback) and concise bullet-point explanations.
- **Multi-provider reliability**: switching across 12 configured providers (including FreeLLMAPI and Ollama) when a key fails, times out, or hits a rate limit.
- **Simple workspace tasks**: reading files via `@` mentions, running basic terminal commands/tests with 3 permission modes (`Manual`, `Workspace Auto`, `Full Access`), and opening side-by-side `vscode.diff` views.

### What Laven Is Not Built For
- **Not a replacement for full-scale autonomous IDE agents (like Antigravity)**: it cannot reliably replace a dedicated native agent runtime with deep IDE orchestration.
- **Deep, complex bug hunting across large projects**: multi-file architectural root-cause analysis and complex cross-module debugging still require a human developer (or a heavier agent platform).
- **Generating entire production applications end-to-end**: scaffolding or maintaining a whole complex codebase autonomously from a single prompt is outside what a lightweight JS extension on free-tier APIs can do reliably.

---

## Core Architecture (Stage 01–10 Agent)

Every workspace request runs sequentially through specialized backend roles inside the unified Chat sidebar:

`Planner -> Investigator -> Developer (Stage 03 Approval) -> Tester (Stage 04 Terminal Permission) -> Reviewer -> Documentation`

| Stage | Capability | Key Modules |
| :--- | :--- | :--- |
| **Stage 01** | Agent Controller, State Machine, Persistence & Unified Chat Routing | `src/agent/agentController.js`, `agentStates.js`, `intentRouter.js`, `taskPersistence.js`, `planner.js` |
| **Stage 02** | Read-Only Workspace Investigation, Search & Redaction | `src/agent/tools/fileTools.js`, `searchTools.js` |
| **Stage 03** | Approval-Gated Minimal Patch Editing, Diff Previews & Syntax Validation | `src/agent/tools/editTools.js`, `codeValidator.js`, `permissionManager.js` |
| **Stage 04** | Terminal Engine, 3 Permission Modes, Long-Running Process & Autonomous Recovery Loop | `src/agent/tools/terminalTools.js`, `commandPolicy.js`, `executionLoop.js`, `recoveryEngine.js`, `executionGraph.js`, `workspaceContextManager.js` |
| **Stage 05** | Universal Provider Failover & Health Monitoring (Task-Scoped, Non-Destructive) | `src/providers/universalFailoverService.js`, `providerHealthMonitor.js`, `src/usage/limitTracker.js` |
| **Stage 07** | Complete Project Understanding Engine (Discovery, Manifests, Dependency Graph, Architecture) | `src/agent/understanding/*` |
| **Stage 08** | Deep Bug Investigation & Evidence-Based Root Cause Analysis (Read-Only) | `src/agent/investigation/*` |
| **Stage 09** | Intelligent Implementation & Bounded Autonomous Repair | `src/agent/agentController.js`, `src/agent/roles/agentRoles.js`, `src/agent/executionLoop.js` |
| **Stage 10** | Automated Testing & Bug Verification (`TEST -> ANALYSE -> FIX -> RETEST -> REGRESSION -> VERIFY`) | `src/agent/testing/testDiscovery.js`, `testResultParser.js`, `testFailureAnalyzer.js`, `taskVerificationRecord.js`, `testVerificationEngine.js` |

### High-Level Data Flow

```text
VS Code Editor / Unified Laven Chat UI
  ├── Inline Typing ──► InlineCompletionProvider (150ms debounce, LRU cache, secret redaction)
  └── Chat / Agent  ──► ChatProvider ──► IntentRouter (0 LLM calls)
                            ├── CHAT  ──► ChatController ──► ModelRouter ──► UniversalFailoverService
                            └── AGENT ──► AgentController (Planner -> Investigator -> Developer -> Tester -> Reviewer)
                                                ├── Stage 03 file_edit approval gate (always required)
                                                ├── Stage 04 terminal permission gate (Manual / Workspace Auto / Full Access)
                                                ├── Stage 07/08 cached project & bug intelligence
                                                └── Stage 10 targeted-first test discovery & verification
                                                                  │
                                                                  ▼
                                                 12 Provider Adapters + SecretStorage
```

---

## 12 Supported AI Providers

| # | Provider | Type | Default / Example Model | Free Tier |
| :-: | :--- | :--- | :--- | :---: |
| 1 | **FreeLLMAPI** | Local Gateway (`http://127.0.0.1:31415/v1`) | `auto` / `auto:fast` / `auto:smart` | Yes (Local Router) |
| 2 | **Google Gemini** | Cloud API | `gemini-3.5-flash-lite` | Yes |
| 3 | **Groq** | Cloud Ultra-Fast | `llama-3.3-70b-versatile` | Yes |
| 4 | **OpenRouter** | Multi-Model Gateway | `meta-llama/llama-3.3-70b-instruct:free` | Yes (Free Models) |
| 5 | **Mistral AI** | Cloud API | `codestral-latest` / `mistral-small-latest` | Paid / Tiered |
| 6 | **Cohere** | Cloud API | `command-r-plus` / `command-r` | Yes (Trial Keys) |
| 7 | **Cloudflare Workers AI** | Cloud Serverless | `@cf/meta/llama-3.1-8b-instruct` | Yes |
| 8 | **Ollama** | Local / Offline (`http://127.0.0.1:11434`) | `qwen2.5-coder:1.5b` | Yes (100% Local) |
| 9 | **NVIDIA NIM** | Cloud API | `meta/llama-3.3-70b-instruct` | Yes (Credits) |
| 10 | **DeepSeek** | Cloud API | `deepseek-chat` | Paid |
| 11 | **Hugging Face** | Cloud Inference | `meta-llama/Llama-3.2-3B-Instruct` | Yes |
| 12 | **OpenAI** | Cloud API | `gpt-4o-mini` | Paid |

All API keys are encrypted in VS Code `SecretStorage` (`src/security/secretManager.js`). Legacy and modern namespaces (`freecode-ai.apiKey.*`, `freecodeAI.apiKey.*`, `laven.apiKey.*`) are read cleanly and all three are removed on explicit provider deletion.

---

## Key Features

### Smart Quota Manager & Universal Failover
- **Strategies**: `hybrid` (local-first Ollama with cloud fallback), `local` (offline-only, zero cloud calls), `cloud` (cloud providers in priority order).
- **Task-Scoped Failover**: `UniversalFailoverService` switches compatible models/providers on `INVALID_API_KEY`, `429`, `5xx`, `TIMEOUT`, `NETWORK_ERROR`, `EMPTY_RESPONSE`, or `MALFORMED_RESPONSE` without mutating the user's globally selected provider.
- **Health Monitoring & Circuit Breakers**: Tracks RPM/TPM velocity, honors `Retry-After` headers (including `ms` and `XmYs` formats), skips cooldown on `CONTEXT_TOO_LARGE`, and resets cooldowns/circuit breakers/health monitors when users update keys or click **Reset Rate Limits**.

### Inline Code Autocomplete (Ghost Text)
- Adaptive **150ms** default debounce (configurable `0–200ms`), `AbortController` concurrency locks, **60s LRU cache**, **800** bounded input tokens, **48** max output tokens, secret redaction, and markdown/overlap stripping.

### Status Bar Control Center & QuickPick
- Shows active strategy, provider, model, velocity load, cooldown state, cache hit ratio, and saved tokens.
- One-click actions: switch strategy (`hybrid`/`local`/`cloud`), switch active provider, toggle inline completions, clear cache, reset cooldowns, and open dashboard/settings.

---

## Permission & Safety Model

Terminal execution permissions and code-edit approvals are **strictly separated**:

- **Stage 03 File Edits (`file_edit`)**: Always require explicit user approval with diff preview, line-range validation, syntax validation, and post-apply hash verification — even when terminal access is set to Full Access.
- **Stage 04 Terminal Modes**:
  - **Manual**: Every terminal command asks for approval.
  - **Workspace Auto**: Safe allowlisted workspace commands run automatically; risky, install, destructive, or out-of-workspace commands ask for approval.
  - **Full Access**: Normal OS commands run without repeated prompts; critical destructive operations (recursive/permanent delete, destructive Git, credential exports, admin/system changes, untrusted scripts) always stay gated/blocked.
- **Read-Only Safety**: Sensitive files (`.env*`, credentials, keys), binaries, symlinks escaping workspace, `node_modules`, `.git`, and build directories are excluded/redacted.
- **Command Validation**: Natural-language sentences are rejected before `spawn`, and executables are resolved safely across Windows/macOS/Linux shells.

---

## Recent Bug Fixes & Speed Optimizations

Before UI redesign and marketplace packaging, a full audit across UI, providers, router, HTTP client, and Stage 01–10 agent modules resolved the following issues:

- **Bounded Provider Failover**: Enforced an end-to-end hard deadline and aborts in-flight provider work when the failover budget expires, including when a provider ignores its own timeout signal.
- **Bounded FreeLLMAPI Streaming**: Added a hard deadline around the full streaming request, including response-body reads, so a stalled local router cannot leave chat in its loading state after AbortController cancellation.
- **Visible Stream Failover Errors**: When every fallback fails after an initial streaming request, the chat reports each attempted provider, model, and failure category instead of hiding them behind the first provider timeout.
- **Gemini Fallback Models**: Replaced retired Gemini 1.5 defaults with stable `gemini-3.5-flash-lite`, added `gemini-3-flash-preview` as fallback, and excluded TTS-only models from chat discovery and failover.
### Provider Section & UI Fixes
- **Priority Overflow (OpenAI #12)**: Added `Priority 12 (Lowest)` to `#modal-priority-select` so OpenAI priority `12` no longer saves as `0` and outranks Priority `1`.
- **Honest Connection Verification**: Added `fetchModelsWithMeta()` returning `{ models, live }` and emitted `live` on `modelsUpdated` so the modal only reports `"Connection verified"` on a live response.
- **Selection Mode & Endpoint Persistence**: Preserved `selectionMode`, `endpoint` clearing, and `priority` cleanly across `saveApiKey`, `saveEndpoint`, `saveAndTestConnection`, and `handleSelectModel`.
- **Unconfigured Provider Guard**: Changing priority on unconfigured Ollama no longer marks Ollama as configured; `#modal-btn-remove` is hidden when unconfigured.
- **Global Alerts & Stale Guards**: Moved `#global-provider-alert` below `<nav class="tab-bar">` so alerts display on every tab; added `dashboardRequestSeq` race guard, `preserveTab` on session delete, HTML escaping in provider cards/streaming/fallback alerts, copy/insert button timer safety, and `sendMessage` disabled guard.
- **Status Bar & Streaming Sync**: Wired `statusBarManager` updates across provider/model/key/reset changes; stopped `messageAdded` user echo and `messageDelta` from prematurely hiding typing/re-enabling Send; fixed duplicate user messages in `sendMessageStream()` for non-FreeLLMAPI providers.
- **HTTP & Adapter Correctness**: Checked `if (!response.ok)` before `JSON.parse()` in `httpClient.js` (preserving real 401/403/429/503 statuses and headers); omitted `Content-Type` on `GET`/`HEAD`; deleted all 3 secret key prefixes in `deleteApiKey()`; fixed Cloudflare `/accounts/<id>` parsing; forwarded `temperature`/`max_tokens` in Cloudflare/Cohere; stripped Gemini `thought: true` fallback leakage; classified offline Ollama as `NETWORK_ERROR` with cooldown; reclassified `CANCELLED`/`499` cleanly and HTTP `402` as `QUOTA_EXHAUSTED` in `limitTracker.js`.
- **Reset & Recovery**: Added `ProviderHealthMonitor.recheckProvider()`/`clearAll()` and `SmartQuotaManager.resetCircuitBreakers()` wired into key updates, test connections, and rate-limit resets.
- **UI Safety**: Fixed `openReportFile` path-prefix traversal check, `reportSaveFailed` feedback, `Allow Task` terminal approval button, `.permission-mode-menu` opaque theme background, and `.header-btn-group` spacing.

### Agent Correctness & Latency Optimizations
- **Faster Model Routing & Discovery**:
  - `ModelRouter.route()` skips live FreeLLMAPI `/models` fetches in `auto` mode; greetings use `auto:fast` even when `auto` was saved as a manual model, use a compact prompt with a short deadline, and are limited to one fallback provider. Other chat, agent, and complex routes retain their normal routing and failover.
  - `ModelDiscovery` added **120s positive cache**, **20s negative cache**, trimmed cache keys, **2.5s** local FreeLLMAPI loopback timeout, and `5 MB` response cap for OpenRouter/HuggingFace.
  - Lowered stalled FreeLLMAPI timeouts: `getUsage 15s -> 4s`, `complete 90s -> 45s`, `completeStream 45s -> 30s`; Ollama keeps the 300s local-CPU default timeout while failing offline `ECONNREFUSED` immediately with `NETWORK_ERROR` cooldown.
  - `UniversalFailoverService` skips live discovery during failover by default, enforces `maxAttempts = 8` and a hard wall-clock deadline even if an adapter never settles, filters non-chat Gemini TTS models, and fixes `excludedModels` bare-vs-qualified matching.
- **Faster Agent Execution & Indexing**:
  - Shared `ProjectUnderstandingEngine` instance passed into `TesterRole` and `TestVerificationEngine` (no duplicate full-repo scan per task).
  - Single bounded `fs.openSync`/`fs.readSync` read and single signal extraction pass in `ProjectUnderstandingEngine.analyze()`.
  - Pre-scanned `allFiles` passed to `searchTools.searchWorkspaceText()` inside `InvestigatorRole`.
  - Cached Python binary lookup (skipping Windows Store `9009` stub) in `codeValidator.js` and negative/shared `__python__` cache in `terminalTools.js`.
  - Disk-config cache with mtime check in `ProviderManager`; unique `.tmp` atomic writes, compact JSON, and forbidden `relevantFiles`/`content` stripping in `TaskPersistence`; SHA-256 cache filenames in `AgentController` (preventing `C:\Users\...` collisions).
  - Stage 10 skips redundant full-suite `npm test` on localized single-file edits when targeted tests already exist (while still running full suites on explicit run/test requests or when no targeted test exists).
  - Narrowed `DeveloperRole` `isScaffoldOrCreate` so single-file edits keep smaller context windows (`8k chars / 3 files` vs `14k / 8`).
- **Agent Correctness & Safety**:
  - Fixed `VerificationEngine.verifySyntax()` positional argument call to `validateProposedFileContent(...)`.
  - Fixed `ReviewerRole` to consume Stage 10 `verificationRecord` so denied/blocked/unverified checks cannot produce false `COMPLETED` status.
  - Preserved earlier Stage 10 failure/denied/blocked runs instead of overwriting `testResult` with a later run.
  - Scoped `executionLoop.js` `npm/pnpm/yarn install` prepending away from pure Python tasks and fixed `pip install -r requirements.txt` check.
  - Tightened `testDiscovery.js` and `projectKnowledgeGraph.js` basename matching to delimited tokens and avoided unrelated `freecode-ai/package.json` discovery.
  - Tightened `intentRouter.js` parenthesization, `COMPLETED`/`CANCELLED` anaphoric matching, and conversational `"explain how to fix <file>"` routing.
  - Added `EMPTY_PLAN_RESPONSE` code/stage in `planner.js`, avoided cooldown pollution on local parse errors, kept failover task-scoped, validated scaffold continuation paths with `resolveSafeWorkspacePath`, preserved `pausedPendingApproval` across `pauseTask`/`resumeTask`, and hardened `commandPolicy.js` `--flag=path` inspection.

---

## Directory Structure

```text
freecode-ai/
├── media/                          # Extension icon and static assets
├── src/
│   ├── agent/                      # Stage 01–10 Autonomous Coding Agent
│   │   ├── agentController.js      # Orchestrator & state pipeline
│   │   ├── agentStates.js          # Lifecycle states & transitions
│   │   ├── executionGraph.js       # Dependency-aware task DAG
│   │   ├── executionLoop.js        # Stage 04 autonomous command/repair loop
│   │   ├── intentRouter.js         # Zero-LLM chat vs agent intent routing
│   │   ├── permissionManager.js    # File approval & 3-mode terminal gates
│   │   ├── planner.js              # Task decomposition & fast-path plans
│   │   ├── recoveryEngine.js       # Retry/loop budgets & error classification
│   │   ├── reportGenerator.js      # Concise sanitized Chat & disk reports
│   │   ├── taskPersistence.js      # Atomic checkpointed state storage
│   │   ├── toolRegistry.js         # Policy-gated tool registry
│   │   ├── verificationEngine.js   # Syntax & deterministic checks
│   │   ├── workspaceContextManager.js
│   │   ├── investigation/          # Stage 08 Deep Bug Investigation
│   │   ├── roles/agentRoles.js     # Planner, Investigator, Developer, Tester, Reviewer, Docs
│   │   ├── testing/                # Stage 10 Test Discovery, Parsing, RCA & Verification
│   │   ├── tools/                  # fileTools, searchTools, editTools, terminalTools, codeValidator, commandPolicy, testRunner
│   │   └── understanding/          # Stage 07 Project Understanding Engine
│   ├── autocomplete/               # Inline ghost-text engine & LRU cache
│   ├── chat/                       # ChatController, MessageManager, PromptBuilder
│   ├── config/                     # Provider metadata, defaults & modelRegistry
│   ├── diagnostics/                # Inline error explanations
│   ├── providers/                  # 12 HTTP adapters, ModelDiscovery, UniversalFailoverService, HealthMonitor
│   ├── quota/                      # SmartQuotaManager & circuit breakers
│   ├── router/                     # ModelRouter, FallbackManager, CooldownManager
│   ├── security/                   # Encrypted SecretManager (3-namespace compat)
│   ├── statusbar/                  # StatusBarManager, QuickPick, UsageDisplay
│   ├── ui/                         # ChatProvider, SidebarProvider & webview (HTML/CSS/JS)
│   ├── usage/                      # LimitTracker, UsageTracker, UsageStorage
│   ├── utils/                      # httpClient, logger & helpers
│   └── extension.js                # VS Code entry point
├── test/                           # Automated test suites (26+ scripts)
├── package.json
└── README.md
```

---

## Getting Started

### Prerequisites
- Visual Studio Code `1.85.0+`
- Node.js `18.0.0+`
- *(Optional local engines)* [Ollama](https://ollama.ai/) (`http://127.0.0.1:11434`) and/or FreeLLMAPI (`http://127.0.0.1:31415/v1`)

### Local Setup & F5 Debugging
```bash
git clone https://github.com/Naveen-gale/vs-code-ai-extention.git
cd vs-code-ai-extention/freecode-ai
npm install
npm test
```
Press **`F5`** in VS Code (configuration: **"Run Laven Extension"**) to open an Extension Development Host window.

To debug with a profile separate from your regular VS Code settings and credentials, select **"Run Laven Extension (Isolated Test Profile)"** in Run and Debug, then press **`F5`**. It uses a fresh extension-install directory so an installed package cannot shadow the workspace source, while the temporary user-data profile is reused to retain test settings and provider keys.

---

## Configuration Reference

Actual defaults from `freecode-ai/package.json`:

| Setting | Type | Default | Description |
| :--- | :---: | :---: | :--- |
| `laven.inline.enabled` | `boolean` | `true` | Enable inline ghost-text completions. |
| `laven.inline.completionMode` | `string` | `"hybrid"` | `"hybrid"`, `"local"`, or `"cloud"`. |
| `laven.inline.localFirst` | `boolean` | `true` | Prefer local Ollama before cloud quotas. |
| `laven.inline.localOnly` | `boolean` | `false` | Offline local-only mode (zero cloud calls). |
| `laven.inline.cloudFallbackEnabled` | `boolean` | `true` | Fall back to cloud when Ollama is unavailable. |
| `laven.inline.debounceMs` | `number` | `150` | Typing pause before inline request (`0–200 ms`). |
| `laven.inline.maxInputTokens` | `number` | `800` | Max bounded inline input tokens. |
| `laven.inline.maxOutputTokens` | `number` | `48` | Max inline output tokens. |
| `laven.inline.cacheEnabled` | `boolean` | `true` | Enable LRU suggestion caching. |
| `laven.inline.cacheTtlMs` | `number` | `60000` | Cache TTL in ms. |
| `laven.inline.maxConcurrentRequests` | `number` | `2` | Max concurrent inline requests. |
| `laven.inline.maxRequestsPerMinute` | `number` | `30` | Local RPM ceiling. |
| `laven.inline.dailyRequestBudget` | `number` | `500` | Local daily request budget. |
| `laven.inline.maxEstimatedTokensPerDay` | `number` | `200000` | Local daily estimated token ceiling. |
| `laven.providers.cooldownEnabled` | `boolean` | `true` | Enforce automatic HTTP 429 cooldowns. |

---

## Automated Test Suites

Run all suites from `freecode-ai/`:

```bash
npm test
```

The `package.json` `"test"` script executes **28 sequential suites**:
1. `day1.test.js` — Activation, sidebar registration, core commands
2. `upgrade.test.js` — SecretManager, ModelRegistry, LimitTracker, UsageTracker
3. `multiProvider.test.js` — Multi-provider isolation & switching
4. `day2Ui.test.js` — Webview UI, modals, rate-limit reset
5. `newProviders.test.js` — Cloud provider adapters & discovery
6. `autocomplete.test.js` — FIM formatting, overlap parsing, token budgets
7. `quotaAndInline.test.js` — Quota manager, hybrid routing, cache & key survival
8. `freeLLMAPI.test.js` — FreeLLMAPI adapter, endpoints & routing
9. `chatUiOutput.test.js` — Chat rendering & message output formatting
10. `chatHistory.test.js` — Session persistence & switching
11. `agentStage01.test.js` — Agent controller, state machine & planner
12. `unifiedAgentChat.test.js` — Unified Chat intent routing
13. `workspaceInvestigator.test.js` — Stage 02 read-only investigation & safety
14. `stage03FileEditing.test.js` — Stage 03 patch generation, diffs & approvals
15. `stage03ErrorAndContinuity.test.js` — Error classification & task continuity
16. `stage03Overhaul.test.js` — Stage 03 targeted edit overhaul
17. `stage04TerminalAndLoop.test.js` — Stage 04 terminal engine & loops
18. `stage04AuditAndE2E.test.js` — Stage 04 permissions & E2E checks
19. `stage04AutonomousEngine.test.js` — Execution graph, checkpoints, recovery
20. `failover.test.js` — Provider failover routing
21. `universalFailover.test.js` — Universal model & provider failover
22. `stage05FailoverAndGuard.test.js` — Command guards & wrong-file protection
23. `stage07ProjectUnderstanding.test.js` — Stage 07 discovery, manifests & graph
24. `stage08BugInvestigation.test.js` — Stage 08 read-only RCA & evidence
25. `stage09IntelligentImplementation.test.js` — Stage 09 implementation & repair
26. `stage10AutomatedTesting.test.js` — Stage 10 test discovery, repair & verification
27. `finalBugFixesAndLatency.test.js` — Regression fixes, latency caps, `@` file mentions & Full Access checks
28. `webSearchAndDeepSearch.test.js` — Native `/web search`, `/deep search`, quota failover, safe links & compact tool popup

---

## Packaging & Publishing (.vsix)

Before publishing to the VS Code Marketplace:
1. Run `npm test` in `freecode-ai/` and verify all applicable checks pass (note: on non-elevated Windows shells, `fs.symlinkSync()` tests require Developer Mode or elevation).
2. Review `package.json` metadata (`name`, `displayName`, `publisher`, `version`, `icon`, `repository`).
3. Build the package:
   ```bash
   cd freecode-ai
   npx @vscode/vsce package
   ```
4. Test the generated `.vsix` locally via `Extensions: Install from VSIX...`.
5. Complete UI polish and verify the Extension Development Host (`F5`) end-to-end before publishing (`npx @vscode/vsce publish`).

---

## Contributing

See [../CONTRIBUTING.md](../CONTRIBUTING.md) for architecture contracts (CommonJS JavaScript only, no TypeScript), adding providers, and PR workflow.

## License

MIT License — see [LICENSE](LICENSE).
