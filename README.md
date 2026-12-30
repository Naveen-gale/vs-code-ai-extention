# Laven

> **Privacy-First, Multi-LLM Autonomous Coding Assistant & Agent for Visual Studio Code.**  
> Pure CommonJS JavaScript (zero TypeScript), supporting **12 AI providers** (including local Ollama and FreeLLMAPI), a **Stage 01–10 Autonomous Coding Agent** inside one unified Chat UI, **Universal Automatic Provider Failover**, **approval-gated file editing**, **3-mode terminal permissions**, debounced inline autocomplete, and encrypted `SecretStorage`.

---

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](freecode-ai/LICENSE)
[![VS Code](https://img.shields.io/badge/VS%20Code-1.85.0%2B-blue.svg)](https://code.visualstudio.com/)
[![Node.js](https://img.shields.io/badge/Node.js-18%2B-green.svg)](https://nodejs.org/)
[![JavaScript](https://img.shields.io/badge/Language-CommonJS%20JavaScript-F7DF1E.svg)](https://developer.mozilla.org/en-US/docs/Web/JavaScript)
[![Providers](https://img.shields.io/badge/AI%20Providers-12%20Supported-purple.svg)]()
[![Agent Stages](https://img.shields.io/badge/Agent-Stage%2001--10-informational.svg)]()

---

## Overview

**Laven** (`freecode-ai/`) is an open-source, privacy-first VS Code AI coding extension built strictly in **CommonJS JavaScript**. It combines:

- **One Unified Chat UI** (no extra Agent tabs or separate chat dashboards) that routes ordinary questions to Chat and workspace tasks to the Coding Agent.
- **12 AI Provider Adapters** with encrypted `SecretStorage`, priority ordering, automatic model discovery, cooldowns, circuit breakers, and universal cross-provider failover.
- **Stage 01–10 Autonomous Coding Agent** covering project understanding, deep bug investigation, minimal approval-gated patching, terminal execution & recovery loops, and automated test verification.
- **Smart Inline Autocomplete (Ghost Text)** with adaptive debouncing, LRU caching, secret redaction, and `hybrid` / `local` / `cloud` quota strategies.
- **Native Web Search & Deep Search** (`/web search <query>` and `/deep search <topic>`) using your existing OpenAI, Google Gemini, or Groq GPT-OSS key — zero extra search-API keys, strict verified citations, automatic quota fallback, and clickable external links.

For full implementation details, see [freecode-ai/README.md](freecode-ai/README.md).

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

All workspace tasks run sequentially behind the unified Chat sidebar:

`Planner -> Investigator -> Developer (Stage 03 Approval) -> Tester (Stage 04 Terminal Permission) -> Reviewer -> Documentation`

| Stage | Capability | Primary Modules |
| :--- | :--- | :--- |
| **Stage 01** | Agent Controller, State Machine, Persistence & Unified Chat Routing | `freecode-ai/src/agent/agentController.js`, `agentStates.js`, `intentRouter.js`, `taskPersistence.js`, `planner.js` |
| **Stage 02** | Read-Only Workspace Investigation, Search & Redaction | `freecode-ai/src/agent/tools/fileTools.js`, `searchTools.js` |
| **Stage 03** | Approval-Gated Minimal Patch Editing, Diff Previews & Syntax Validation | `freecode-ai/src/agent/tools/editTools.js`, `codeValidator.js`, `permissionManager.js` |
| **Stage 04** | Terminal Engine, 3 Permission Modes, Long-Running Processes & Recovery Loop | `freecode-ai/src/agent/tools/terminalTools.js`, `commandPolicy.js`, `executionLoop.js`, `recoveryEngine.js`, `executionGraph.js`, `workspaceContextManager.js` |
| **Stage 05** | Universal Provider Failover & Health Monitoring (Task-Scoped) | `freecode-ai/src/providers/universalFailoverService.js`, `providerHealthMonitor.js`, `src/usage/limitTracker.js` |
| **Stage 07** | Complete Project Understanding Engine (Discovery, Manifests, Dependency Graph, Architecture) | `freecode-ai/src/agent/understanding/*` |
| **Stage 08** | Deep Bug Investigation & Evidence-Based Root Cause Analysis (Read-Only) | `freecode-ai/src/agent/investigation/*` |
| **Stage 09** | Intelligent Implementation & Bounded Autonomous Repair | `freecode-ai/src/agent/agentController.js`, `roles/agentRoles.js`, `executionLoop.js` |
| **Stage 10** | Automated Testing & Bug Verification (`TEST -> ANALYSE -> FIX -> RETEST -> REGRESSION -> VERIFY`) | `freecode-ai/src/agent/testing/*` |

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

---

## Native Web Search & Deep Search

Type `/` in the chat input to open the quick tool menu:

- **`/web search <query>`** — Single-step live web search with verified citations (retries once with a broadened query if an entity/person query returns empty results).
- **`/deep search <topic>`** — Multi-step CommonJS research graph (`plan -> search -> synthesize`) running up to 3 adaptive sub-queries, deduplicating URLs, and appending verified **Sources** automatically.

| Provider | API | Supported Models |
| :--- | :--- | :--- |
| **OpenAI** | Responses API (`/responses`) | `gpt-4o*`, `gpt-4.1*`, `gpt-5*`, `gpt-6*`, `o3*`, `o4*` |
| **Google Gemini** | `generateContent` (`google_search`) | `gemini-2.0-*`, `gemini-2.5-*`, `gemini-3*`, `gemini-4*` (auto-falls back to `gemini-2.5-flash-lite` on Gemini 3+ quota errors) |
| **Groq** | Chat Completions (`browser_search`) | `openai/gpt-oss-20b`, `openai/gpt-oss-120b`, `openai/gpt-oss-safeguard-20b` |

- No separate Tavily/Brave key or backend server is required.
- Unsupported providers (Ollama, FreeLLMAPI, OpenRouter, etc.) return a clear notice instead of fabricating unverified web results.
- On HTTP 429/quota errors, Laven tries configured fallback search-capable models/providers without changing your active chat model.

---

## Permission & Safety Separation

- **Stage 03 File Edits (`file_edit`)**: Always require explicit approval with diff preview, syntax validation, and post-apply hash verification — even under Full Access terminal mode.
- **Stage 04 Terminal Modes**: `Manual` (prompt every command), `Workspace Auto` (safe allowlisted commands auto-run), `Full Access` (ordinary OS commands auto-run; critical destructive operations remain gated/blocked).
- **Secrets & Workspace Boundaries**: Sensitive files (`.env*`, credentials, keys), binaries, escaping symlinks, `node_modules`, `.git`, and build outputs are blocked/redacted. All 3 secret storage key prefixes are cleared when explicitly deleting a provider.

---

## Pre-UI-Redesign Audit: Fixes & Speed Improvements

### Provider Section & UI Fixes
- Added **Priority 12 (Lowest)** so OpenAI no longer overflows `#modal-priority-select` and saves as Priority `0`.
- Added `fetchModelsWithMeta()` + `live` flag so the provider modal only displays `"Connection verified"` after a real live response.
- Fixed `selectionMode`, `endpoint` clearing, and `priority` persistence across modal buttons; prevented priority edits on unconfigured Ollama from marking it configured; hid `#modal-btn-remove` when unconfigured.
- Moved `#global-provider-alert` out of hidden Settings tab so alerts appear across all tabs; added stale dashboard guard (`dashboardRequestSeq`), `preserveTab` on session delete, HTML escaping, copy/insert timer cleanup, and Send disable guard.
- Wired `statusBarManager` updates on provider/model/key/reset actions; prevented premature `hideTyping()` during user echoes & streaming deltas; fixed duplicate user messages in non-FreeLLMAPI streaming.
- Fixed `httpClient.js` to check `!response.ok` before `JSON.parse()` (preserving real 401/403/429/503 statuses/headers) and omit `Content-Type` on `GET`/`HEAD`.
- Fixed `deleteApiKey()` (all 3 prefixes), Cloudflare `/accounts/<id>` URLs, Cohere/Cloudflare parameter forwarding, Gemini `thought: true` filtering, offline Ollama `NETWORK_ERROR` + cooldown, `CANCELLED`/`499` & HTTP `402` classification, and `Retry-After` `ms`/`XmYs` parsing.
- Added `ProviderHealthMonitor.recheckProvider()`/`clearAll()` and `SmartQuotaManager.resetCircuitBreakers()` integrated into key save, test connection, and rate-limit resets.
- Hardened `openReportFile` path traversal validation, added `reportSaveFailed` feedback, `Allow Task` approval button, opaque `.permission-mode-menu`, and `.header-btn-group` spacing.

### Agent Correctness & Latency Optimizations
- `ModelRouter.route()` skips live FreeLLMAPI discovery in `auto` mode; greetings route to `auto:fast` even when `auto` was saved as a manual model, use a compact prompt with a short deadline, and are limited to one fallback provider. The package preserves the existing `naveen.laven` extension identity and credentials.
- `ModelDiscovery`: 120s cache TTL, 20s negative cache, 2.5s local FreeLLMAPI timeout, trimmed cache keys, `5 MB` cap for OpenRouter/HuggingFace.
- Timeout caps: FreeLLMAPI `getUsage 15s -> 4s`, `complete 90s -> 45s`, `completeStream 45s -> 30s`, including a hard deadline when the raw streaming fetch/body reader ignores cancellation; Ollama keeps its 300s local-CPU default while failing offline `ECONNREFUSED` immediately with `NETWORK_ERROR` cooldown; `UniversalFailoverService` skips discovery during failover and enforces a hard wall-clock deadline, including when an adapter ignores cancellation.
- Gemini fallback now defaults to the current stable `gemini-3.5-flash-lite` model instead of retired 1.5 IDs, and excludes TTS-only models from chat candidates.
- Shared `ProjectUnderstandingEngine` in `TesterRole` / `TestVerificationEngine`, single bounded read & signal extraction, pre-scanned `allFiles` passed to text search, cached Python binary lookup (skipping Windows Store `9009` stub), negative/shared `__python__` executable cache, mtime-cached `ProviderManager` config, compact atomic `TaskPersistence` writes stripping `relevantFiles`/`content`, SHA-256 index cache filenames.
- Stage 10 skips full-suite `npm test` on localized single-file edits when targeted tests exist; narrowed `DeveloperRole` scaffold heuristics to keep single-file context compact.
- Fixed `VerificationEngine.verifySyntax()` arguments, `ReviewerRole` consumption of Stage 10 `verificationRecord`, preservation of earlier failed/denied/blocked test runs, `executionLoop.js` Python vs npm install gating, `testDiscovery.js` / `projectKnowledgeGraph.js` token matching, `intentRouter.js` precedence & anaphoric context rules, `EMPTY_PLAN_RESPONSE`, task-scoped failover, `resolveSafeWorkspacePath` scaffold checks, `pausedPendingApproval` recovery, and `commandPolicy.js` `--flag=path` validation.

---

## Quick Start & Testing

```bash
git clone https://github.com/Naveen-gale/vs-code-ai-extention.git
cd vs-code-ai-extention/freecode-ai
npm install
npm test
```

- **Local debugging**: Open in VS Code and press **`F5`** (`Run Laven Extension`); use `Run Laven Extension (Isolated Test Profile)` to test in the separate temporary profile.
- **Configuration defaults**: `laven.inline.debounceMs = 150`, `maxInputTokens = 800`, `maxOutputTokens = 48`, `maxConcurrentRequests = 2`, `completionMode = "hybrid"`.
- **Automated suites**: **28 sequential suites** in `freecode-ai/package.json` (`day1` through `stage10AutomatedTesting`, `finalBugFixesAndLatency.test.js`, and `webSearchAndDeepSearch.test.js`).
- **Packaging**: `cd freecode-ai && npx @vscode/vsce package --out ../releases/laven-0.1.0.vsix`.

---

## Publish to VS Code Marketplace (Step-by-Step Today)

Since you already have a Marketplace publisher account, follow these exact steps from the repository root. Never commit or paste your PAT or API keys into Git.

### Step 1 — Check `freecode-ai/package.json`
Confirm these fields before packaging:
- `"name": "laven"`
- `"displayName": "Laven"`
- `"publisher": "NaveenGalennaver"` (must match your exact Publisher ID at https://marketplace.visualstudio.com/manage)
- `"version": "0.1.0"` — **if `0.1.0` is already live on Marketplace, bump it to `"0.1.1"` first** (and update `freecode-ai/CHANGELOG.md`).
- `"icon": "media/icon.png"` (128×128 PNG)

### Step 2 — Run Final Tests & Inspect Package Contents
```powershell
cd freecode-ai
npm test
npx @vscode/vsce ls
```
Verify:
- `npm test` finishes with exit code `0` (28/28 suites passing).
- `vsce ls` does **not** include `.env`, `node_modules/`, `test/`, `agent/`, or `*.vsix`.

### Step 3 — Build the Fresh `.vsix` Package
```powershell
npx @vscode/vsce package --out ../releases/laven-0.1.0.vsix
```
*(If you bumped the version to `0.1.1`, change the filename to `laven-0.1.1.vsix`.)*

### Step 4 — Optional Local Smoke Test
Install the exact packaged `.vsix` before uploading:
```powershell
code --install-extension ..\releases\laven-0.1.0.vsix --force
```
Open VS Code, verify the Laven sidebar loads, chat works, `/` shows `/web search` & `/deep search`, and `@` mentions workspace files.

### Step 5 — Sign In with `vsce` (skip if already logged in with a valid PAT)
```powershell
npx @vscode/vsce login NaveenGalennaver
```
Paste your Azure DevOps PAT (created at https://dev.azure.com → **User Settings → Personal access tokens → New Token**, Organization: **All accessible organizations**, Scope: **Custom defined → Marketplace → Manage**).

### Step 6 — Publish Today (Choose Option A or B)

**Option A — CLI (fastest):**
```powershell
npx @vscode/vsce publish --packagePath ../releases/laven-0.1.0.vsix
```

**Option B — Web Upload (no PAT needed):**
1. Open https://marketplace.visualstudio.com/manage
2. Click **New extension → Visual Studio Code** (or click `⋯ → Update` if updating an existing `NaveenGalennaver.laven` listing).
3. Drag and drop `releases/laven-0.1.0.vsix`.

### Step 7 — Verify Live & Push Release to Git
1. Wait 2–5 minutes for Marketplace verification, then confirm your listing at `https://marketplace.visualstudio.com/items?itemName=NaveenGalennaver.laven`.
2. Push your local commits and tag the release:
```powershell
cd ..
git push origin main
git tag v0.1.0
git push origin v0.1.0
```

### Quick Fixes for Common Publish Errors

| Error | Fix |
| :--- | :--- |
| `401 Unauthorized` / `Access Denied` | PAT expired, missing **Marketplace → Manage**, or org is not **All accessible organizations**. Create a fresh PAT and run `npx @vscode/vsce login NaveenGalennaver`. |
| `Publisher 'NaveenGalennaver' not found` | Make sure `"publisher"` in `freecode-ai/package.json` matches your Marketplace Publisher ID exactly. |
| `Version 0.1.0 already exists` | Bump `"version"` in `freecode-ai/package.json` (e.g. `0.1.1`), rebuild `.vsix`, and publish again. |
| `Icon must be a PNG` / missing docs | Keep `freecode-ai/media/icon.png`, `freecode-ai/LICENSE`, `freecode-ai/README.md`, and `freecode-ai/CHANGELOG.md`. |

See [DEPLOYMENT.md](DEPLOYMENT.md) for the standalone quick-reference checklist.

---

## Branch Note

All completed features (Stage 01–10 agent, provider failover, `@` file mentions, Full Access fixes, final flat UI redesign, status bar row graph, concise bullet-point output, and native `/web search` & `/deep search` tools) are integrated into `main`.

## Contributing & License

See [CONTRIBUTING.md](CONTRIBUTING.md) and [freecode-ai/LICENSE](freecode-ai/LICENSE).
