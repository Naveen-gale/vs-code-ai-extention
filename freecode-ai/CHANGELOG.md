# Changelog

All notable changes to **Laven** (`naveen.laven`) are documented in this file.

## [0.1.0] - 2026-12-30

Initial public release of **Laven**.

### Added
- **12 AI provider support with automatic failover**: FreeLLMAPI, Google Gemini, Groq, OpenRouter, Mistral AI, Cohere, Cloudflare Workers AI, Ollama, NVIDIA NIM, DeepSeek, Hugging Face, and OpenAI.
- **Native Web Search & Deep Search**: `/web search <query>` and `/deep search <topic>` slash commands with compact `/` autocomplete popup, safe clickable external `Sources` links, adaptive query planning, broadened retry on empty results, and automatic quota failover (`gemini-2.5-flash-lite` and configured Groq GPT-OSS / OpenAI providers).
- **Unified Chat & Agent interface**: single sidebar with `@` file mentions, concise point-wise responses, readable typography (`13.5px` prose / `12.5px` code), first-load logo splash animation, and searchable slide-out History drawer.
- **Diff & permission controls**: collapsible `+N / -M` changed-files bar with click-to-open side-by-side `vscode.diff` previews and 3 terminal permission modes (`Manual`, `Workspace Auto`, `Full Access`) with destructive/sensitive confirmations.
- **Local-first inline completions & status bar usage graph**: hybrid Ollama-first autocomplete with caching/debouncing, Copilot-style multi-provider row bar-graph hover, and simplified QuickPick menu.
- **Security & release readiness**: encrypted VS Code `SecretStorage`, secret redaction, Marketplace PNG icon (`media/icon.png`), light/dark theme support, and hardened `.vscodeignore`.
