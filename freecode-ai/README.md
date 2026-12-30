# Laven

Free-first, multi-provider AI coding assistant for VS Code.

Chat, edit code with diff previews, get inline ghost-text completions, and run live web search using **12 AI providers** — all in one clean sidebar.

## Features

- **12 AI Providers + Auto Failover** — FreeLLMAPI, Google Gemini, Groq, OpenRouter, Ollama (local), Cohere, Cloudflare Workers AI, Mistral AI, NVIDIA NIM, DeepSeek, Hugging Face, and OpenAI.
- **Inline Autocomplete** — Fast ghost-text suggestions with local-first Ollama support and cloud fallback.
- **Safe Code Editing** — Review `+N / -M` changes and open side-by-side VS Code diffs before applying.
- **File Mentions (`@`)** — Type `@` in chat to attach workspace files as context.
- **Web Search & Deep Search (`/`)** — Type `/web search <query>` or `/deep search <topic>` using your existing OpenAI, Gemini, or Groq (`openai/gpt-oss-120b`) key.
- **Terminal Control** — Choose `Manual`, `Workspace Auto`, or `Full Access` (high-risk commands always confirm).
- **Encrypted Keys** — API keys stay in VS Code's built-in `SecretStorage`. No third-party backend.

## Quick Start

1. Open the **Laven** icon in the Activity Bar.
2. Click the provider selector → **Add / Configure Provider** → paste your API key (or set up local **Ollama**).
3. Start chatting, type **`@`** to reference a file, or type **`/`** for web search.

## Settings

| Setting | Default | Description |
| :--- | :---: | :--- |
| `laven.inline.enabled` | `true` | Turn inline completions on or off. |
| `laven.inline.completionMode` | `"hybrid"` | `"hybrid"`, `"local"`, or `"cloud"`. |
| `laven.inline.debounceMs` | `150` | Typing delay before autocomplete (`0–200 ms`). |
| `laven.providers.cooldownEnabled` | `true` | Auto-pause rate-limited providers. |

## Good to Know

Best for fast code generation, quick edits, explanations, inline completions, and live search on free-tier/local models. Not intended to replace full-scale autonomous IDE agents for huge multi-file codebases.

## Links

- [GitHub Repository](https://github.com/Naveen-gale/vs-code-ai-extention)
- [Report an Issue](https://github.com/Naveen-gale/vs-code-ai-extention/issues)
- [MIT License](LICENSE)
