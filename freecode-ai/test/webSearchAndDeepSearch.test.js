'use strict';

/**
 * Deterministic mock test suite for Laven Web Search & Deep Search (tools branch).
 * Does NOT call live external APIs or require real API keys.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const Module = require('module');

// Stub `vscode` so ChatProvider can be loaded cleanly in plain Node.js
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'vscode') {
    return {
      workspace: {
        workspaceFolders: [],
        registerTextDocumentContentProvider: () => ({ dispose() {} })
      },
      window: {
        showWarningMessage: async () => undefined
      },
      Uri: {
        parse: (s) => ({ path: s, toString: () => s }),
        file: (p) => ({ fsPath: p, path: p, toString: () => p })
      }
    };
  }
  return originalLoad.apply(this, arguments);
};

const { PROVIDERS } = require('../src/config/providers');
const {
  GROQ_BROWSER_SEARCH_MODELS,
  getSearchCapability,
  safeHttpUrl,
  normalizeSources,
  formatSourcesMarkdown
} = require('../src/tools/searchCapabilities');
const {
  searchOpenAI,
  searchGemini,
  searchGroq
} = require('../src/tools/searchAdapters');
const {
  parseSearchCommand,
  runWebSearch,
  classifySearchQuery,
  buildBroadenedQuery,
  classifySearchError,
  buildSearchCandidates,
  formatSearchErrorMarkdown
} = require('../src/tools/webSearchService');
const {
  MAX_DEEP_SEARCH_QUERIES,
  buildSubQueries,
  runDeepSearch
} = require('../src/tools/deepSearchGraph');
const { StateGraph, END } = require('../src/tools/stateGraph');
const { ChatProvider } = require('../src/ui/chatProvider');

function makeJsonResponse(data, status = 200, statusText = 'OK') {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText,
    headers: { get: () => null },
    text: async () => JSON.stringify(data)
  };
}

async function withMockFetch(handler, fn) {
  const prevFetch = global.fetch;
  global.fetch = handler;
  try {
    return await fn();
  } finally {
    global.fetch = prevFetch;
  }
}

async function runTests() {
  let passed = 0;
  let failed = 0;

  async function test(name, fn) {
    try {
      await fn();
      passed++;
      console.log(`  PASS: ${name}`);
    } catch (err) {
      failed++;
      console.error(`  FAIL: ${name}`);
      console.error(`    ${err && err.stack ? err.stack.split('\n').slice(0, 4).join('\n    ') : err}`);
    }
  }

  console.log('Running Web Search & Deep Search tests...\n');

  // 1. Command Parsing
  await test('parseSearchCommand parses /web search and /deep search accurately', () => {
    assert.deepStrictEqual(parseSearchCommand('/web search Node.js LTS'), {
      mode: 'web',
      query: 'Node.js LTS',
      missingQuery: false
    });
    assert.deepStrictEqual(parseSearchCommand('  /DEEP   search   React vs Vue  '), {
      mode: 'deep',
      query: 'React vs Vue',
      missingQuery: false
    });
    assert.deepStrictEqual(parseSearchCommand('/web search'), {
      mode: 'web',
      query: '',
      missingQuery: true
    });
    assert.deepStrictEqual(parseSearchCommand('/deep search   '), {
      mode: 'deep',
      query: '',
      missingQuery: true
    });
    assert.strictEqual(parseSearchCommand('explain promises in js'), null);
    assert.strictEqual(parseSearchCommand('/test-ratelimit'), null);
  });

  // 2. Provider Capability Registry
  await test('getSearchCapability enforces exact support across all 12 providers', () => {
    // OpenAI
    assert.strictEqual(getSearchCapability(PROVIDERS.OPENAI, 'gpt-4o-mini').supported, true);
    assert.strictEqual(getSearchCapability(PROVIDERS.OPENAI, 'gpt-4.1').supported, true);
    assert.strictEqual(getSearchCapability(PROVIDERS.OPENAI, 'gpt-5-mini').supported, true);
    assert.strictEqual(getSearchCapability(PROVIDERS.OPENAI, 'o3-mini').supported, true);
    assert.strictEqual(getSearchCapability(PROVIDERS.OPENAI, 'gpt-3.5-turbo').supported, false);
    assert.strictEqual(getSearchCapability(PROVIDERS.OPENAI, 'text-embedding-3-small').supported, false);
    assert.strictEqual(getSearchCapability(PROVIDERS.OPENAI, 'auto:smart').supported, false);

    // Gemini
    assert.strictEqual(getSearchCapability(PROVIDERS.GEMINI, 'gemini-2.5-flash').supported, true);
    assert.strictEqual(getSearchCapability(PROVIDERS.GEMINI, 'models/gemini-3.5-flash-lite').supported, true);
    assert.strictEqual(getSearchCapability(PROVIDERS.GEMINI, 'gemini-2.5-flash-preview-tts').supported, false);
    assert.strictEqual(getSearchCapability(PROVIDERS.GEMINI, 'text-embedding-004').supported, false);
    assert.strictEqual(getSearchCapability(PROVIDERS.GEMINI, 'auto').supported, false);

    // Groq
    for (const m of GROQ_BROWSER_SEARCH_MODELS) {
      assert.strictEqual(getSearchCapability(PROVIDERS.GROQ, m).supported, true, `Groq ${m} should be supported`);
    }
    assert.strictEqual(getSearchCapability(PROVIDERS.GROQ, 'llama-3.3-70b-versatile').supported, false);
    assert.strictEqual(getSearchCapability(PROVIDERS.GROQ, 'allam-2-7b').supported, false);

    // Unsupported 9 providers
    const unsupported = [
      PROVIDERS.FREELLMAPI,
      PROVIDERS.OPENROUTER,
      PROVIDERS.OLLAMA,
      PROVIDERS.COHERE,
      PROVIDERS.CLOUDFLARE,
      PROVIDERS.MISTRAL,
      PROVIDERS.NVIDIA,
      PROVIDERS.DEEPSEEK,
      PROVIDERS.HUGGINGFACE
    ];
    for (const pid of unsupported) {
      const cap = getSearchCapability(pid, 'any-model');
      assert.strictEqual(cap.supported, false, `${pid} must be unsupported`);
      assert.ok(cap.reason && cap.reason.length > 10);
    }
  });

  // 3. URL Safety & Source Deduplication
  await test('safeHttpUrl and normalizeSources reject unsafe schemes and dedupe URLs', () => {
    assert.strictEqual(safeHttpUrl('https://nodejs.org/en'), 'https://nodejs.org/en');
    assert.strictEqual(safeHttpUrl('http://example.com/path?a=1&b=2'), 'http://example.com/path?a=1&b=2');
    assert.strictEqual(safeHttpUrl('javascript:alert(1)'), null);
    assert.strictEqual(safeHttpUrl('data:text/html,<h1>x</h1>'), null);
    assert.strictEqual(safeHttpUrl('file:///etc/passwd'), null);
    assert.strictEqual(safeHttpUrl('ftp://example.com/file'), null);

    const sources = normalizeSources([
      { url: 'https://www.nodejs.org/en/about#intro', title: 'About Node.js' },
      { url: 'https://www.nodejs.org/en/about#other', title: 'Duplicate Fragment' },
      { url: 'javascript:evil()', title: 'Blocked' },
      { url: 'https://react.dev/reference/react', title: 'React Docs [v19]' }
    ]);
    assert.strictEqual(sources.length, 2);
    assert.strictEqual(sources[0].domain, 'nodejs.org');
    assert.strictEqual(sources[1].domain, 'react.dev');

    const md = formatSourcesMarkdown(sources);
    assert.ok(md.includes('[About Node.js](https://www.nodejs.org/en/about#intro)'));
    assert.ok(md.includes('[React Docs v19](https://react.dev/reference/react)'));
    assert.ok(!md.includes('javascript:'));
  });

  // 4. OpenAI Responses API Adapter
  await test('searchOpenAI calls /responses with web_search tool and verifies citations', async () => {
    let seenUrl = '';
    let seenBody = null;
    let seenAuth = '';
    await withMockFetch(async (url, opts) => {
      seenUrl = url;
      seenAuth = opts.headers.Authorization;
      seenBody = JSON.parse(opts.body);
      return makeJsonResponse({
        output_text: '- Node.js 22 is Active LTS.',
        output: [
          {
            type: 'web_search_call',
            status: 'completed',
            action: {
              query: 'Node.js LTS release',
              sources: [{ url: 'https://nodejs.org/en/about/previous-releases', title: 'Node.js Releases' }]
            }
          },
          {
            type: 'message',
            content: [
              {
                type: 'output_text',
                text: '- Node.js 22 is Active LTS.',
                annotations: [
                  { type: 'url_citation', url: 'https://github.com/nodejs/Release', title: 'Node.js Release Schedule' }
                ]
              }
            ]
          }
        ],
        usage: { input_tokens: 120, output_tokens: 45, total_tokens: 165 }
      });
    }, async () => {
      const res = await searchOpenAI({
        query: 'latest Node.js LTS release',
        apiKey: 'sk-test-fake',
        model: 'gpt-4o-mini'
      });
      assert.strictEqual(seenUrl, 'https://api.openai.com/v1/responses');
      assert.strictEqual(seenAuth, 'Bearer sk-test-fake');
      assert.deepStrictEqual(seenBody.tools, [{ type: 'web_search' }]);
      assert.deepStrictEqual(seenBody.include, ['web_search_call.action.sources']);
      assert.strictEqual(res.searchVerified, true);
      assert.strictEqual(res.sources.length, 2);
      assert.strictEqual(res.usage.totalTokens, 165);
    });
  });

  await test('searchOpenAI marks ungrounded response searchVerified=false', async () => {
    await withMockFetch(async () => makeJsonResponse({
      output_text: 'Answer from training weights only.',
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'Answer from training weights only.' }] }]
    }), async () => {
      const res = await searchOpenAI({ query: 'today weather', apiKey: 'sk-test-fake', model: 'gpt-4o-mini' });
      assert.strictEqual(res.searchVerified, false);
      assert.strictEqual(res.sources.length, 0);
    });
  });

  // 5. Gemini Grounding Adapter
  await test('searchGemini sends google_search tool and extracts groundingChunks', async () => {
    let seenUrl = '';
    let seenBody = null;
    await withMockFetch(async (url, opts) => {
      seenUrl = url;
      seenBody = JSON.parse(opts.body);
      return makeJsonResponse({
        candidates: [{
          content: {
            parts: [
              { thought: true, text: 'internal reasoning' },
              { text: '- Latest Gemini info.' }
            ]
          },
          groundingMetadata: {
            webSearchQueries: ['gemini api docs'],
            groundingChunks: [
              { web: { uri: 'https://ai.google.dev/gemini-api/docs', title: 'Gemini API Docs' } }
            ]
          }
        }],
        usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 25, totalTokenCount: 75 }
      });
    }, async () => {
      const res = await searchGemini({
        query: 'gemini api grounding',
        apiKey: 'fake-gemini-key',
        model: 'models/gemini-2.5-flash'
      });
      assert.ok(seenUrl.includes('/v1beta/models/gemini-2.5-flash:generateContent?key=fake-gemini-key'));
      assert.deepStrictEqual(seenBody.tools, [{ google_search: {} }]);
      assert.strictEqual(res.text, '- Latest Gemini info.');
      assert.strictEqual(res.searchVerified, true);
      assert.strictEqual(res.sources.length, 1);
      assert.strictEqual(res.sources[0].url, 'https://ai.google.dev/gemini-api/docs');
      assert.strictEqual(res.usage.totalTokens, 75);
    });
  });

  await test('searchGemini retries with camelCase googleSearch on HTTP 400 tool-name rejection', async () => {
    const toolPayloads = [];
    await withMockFetch(async (_url, opts) => {
      const body = JSON.parse(opts.body);
      toolPayloads.push(body.tools);
      if (toolPayloads.length === 1) {
        return makeJsonResponse({ error: { message: 'Unknown name "google_search" at tools[0]' } }, 400, 'Bad Request');
      }
      return makeJsonResponse({
        candidates: [{
          content: { parts: [{ text: '- Verified retry result.' }] },
          groundingMetadata: {
            groundingChunks: [{ web: { uri: 'https://example.org/doc', title: 'Example Doc' } }]
          }
        }]
      });
    }, async () => {
      const res = await searchGemini({
        query: 'retry test',
        apiKey: 'fake-gemini-key',
        model: 'gemini-2.5-flash'
      });
      assert.deepStrictEqual(toolPayloads[0], [{ google_search: {} }]);
      assert.deepStrictEqual(toolPayloads[1], [{ googleSearch: {} }]);
      assert.strictEqual(res.searchVerified, true);
    });
  });

  await test('searchGemini marks ungrounded response searchVerified=false', async () => {
    await withMockFetch(async () => makeJsonResponse({
      candidates: [{ content: { parts: [{ text: 'Ungrounded guess' }] } }]
    }), async () => {
      const res = await searchGemini({ query: 'ungrounded', apiKey: 'fake-key', model: 'gemini-2.5-flash' });
      assert.strictEqual(res.searchVerified, false);
    });
  });

  // 6. Groq Browser Search Adapter
  await test('searchGroq sends browser_search with tool_choice=required and no response_format', async () => {
    let seenUrl = '';
    let seenBody = null;
    await withMockFetch(async (url, opts) => {
      seenUrl = url;
      seenBody = JSON.parse(opts.body);
      return makeJsonResponse({
        choices: [{
          message: {
            content: '- Groq browser search summary.',
            executed_tools: [{
              type: 'browser_search',
              arguments: JSON.stringify({ query: 'groq browser search' }),
              search_results: {
                results: [
                  { url: 'https://console.groq.com/docs/tool-use/built-in-tools/browser-search', title: 'Groq Browser Search Docs' }
                ]
              }
            }],
            annotations: [
              { url_citation: { url: 'https://groq.com', title: 'Groq' } }
            ]
          }
        }],
        usage: { prompt_tokens: 90, completion_tokens: 30, total_tokens: 120 }
      });
    }, async () => {
      const res = await searchGroq({
        query: 'groq browser search docs',
        apiKey: 'Bearer fake-groq-key',
        model: 'openai/gpt-oss-120b'
      });
      assert.strictEqual(seenUrl, 'https://api.groq.com/openai/v1/chat/completions');
      assert.deepStrictEqual(seenBody.tools, [{ type: 'browser_search' }]);
      assert.strictEqual(seenBody.tool_choice, 'required');
      assert.strictEqual(seenBody.response_format, undefined);
      assert.strictEqual(res.searchVerified, true);
      assert.strictEqual(res.sources.length, 2);
      assert.deepStrictEqual(res.searchQueries, ['groq browser search']);
    });
  });

  await test('searchGroq rejects response with no executed_tools or URLs', async () => {
    await withMockFetch(async () => makeJsonResponse({
      choices: [{ message: { content: 'No search performed.' } }]
    }), async () => {
      const res = await searchGroq({
        query: 'no tool',
        apiKey: 'fake-groq-key',
        model: 'openai/gpt-oss-20b'
      });
      assert.strictEqual(res.searchVerified, false);
    });
  });

  // 7. runWebSearch Guards
  await test('runWebSearch enforces missing query, unsupported provider, key check, and verified evidence', async () => {
    const missing = await runWebSearch({ query: '   ', providerId: PROVIDERS.OPENAI, model: 'gpt-4o-mini', apiKey: 'k' });
    assert.strictEqual(missing.ok, false);
    assert.strictEqual(missing.error, 'MISSING_QUERY');

    let called = false;
    const unsupported = await runWebSearch({
      query: 'react 19',
      providerId: PROVIDERS.FREELLMAPI,
      model: 'auto:smart',
      apiKey: 'k',
      searchExecutor: async () => { called = true; return { searchVerified: true }; }
    });
    assert.strictEqual(unsupported.ok, false);
    assert.strictEqual(unsupported.unsupported, true);
    assert.strictEqual(called, false);

    const noKey = await runWebSearch({ query: 'react 19', providerId: PROVIDERS.OPENAI, model: 'gpt-4o-mini', apiKey: '' });
    assert.strictEqual(noKey.ok, false);
    assert.strictEqual(noKey.error, 'MISSING_API_KEY');

    const unverified = await runWebSearch({
      query: 'react 19',
      providerId: PROVIDERS.OPENAI,
      model: 'gpt-4o-mini',
      apiKey: 'sk-fake',
      searchExecutor: async () => ({ text: 'Made up', sources: [], searchVerified: false })
    });
    assert.strictEqual(unverified.ok, false);
    assert.strictEqual(unverified.unverified, true);
    assert.ok(!unverified.markdown.includes('Made up'));
  });

  // 8. StateGraph & Deep Search
  await test('StateGraph runs edges, conditional routing, and respects maxSteps', async () => {
    const order = [];
    const g = new StateGraph()
      .addNode('step', async (s) => {
        order.push(s.n);
        return { n: s.n + 1 };
      })
      .setEntryPoint('step')
      .addConditionalEdges('step', (s) => s.n < 3 ? 'step' : END);
    const out = await g.compile({ maxSteps: 5 }).invoke({ n: 0 });
    assert.strictEqual(out.n, 3);
    assert.deepStrictEqual(order, [0, 1, 2]);
  });

  await test('runDeepSearch plans 3 queries, deduplicates URLs, synthesizes, and appends Sources', async () => {
    const compareQueries = buildSubQueries('compare React and Vue for modern dashboards');
    assert.strictEqual(compareQueries.length, MAX_DEEP_SEARCH_QUERIES);
    assert.ok(compareQueries[1].toLowerCase().includes('react'));
    assert.ok(compareQueries[2].toLowerCase().includes('vue'));

    const executed = [];
    const progress = [];
    const res = await runDeepSearch({
      query: 'compare React and Vue for modern dashboards',
      providerId: PROVIDERS.GEMINI,
      model: 'gemini-2.5-flash',
      apiKey: 'fake-key',
      onProgress: (m) => progress.push(m),
      searchExecutor: async ({ query }) => {
        executed.push(query);
        return {
          provider: PROVIDERS.GEMINI,
          model: 'gemini-2.5-flash',
          text: `Verified finding for: ${query}`,
          sources: [
            { url: 'https://react.dev/learn', title: 'React Learn' },
            { url: `https://vuejs.org/guide/#step-${executed.length}`, title: 'Vue Guide' }
          ],
          searchVerified: true,
          usage: { promptTokens: 10, completionTokens: 20, totalTokens: 30, isEstimated: false }
        };
      },
      synthesizeFn: async ({ prompt }) => {
        assert.ok(prompt.includes('Verified finding for:'));
        return {
          text: '- React offers a vast ecosystem.\n- Vue offers approachable templates.',
          usage: { promptTokens: 40, completionTokens: 25, totalTokens: 65, isEstimated: false }
        };
      }
    });

    assert.strictEqual(res.ok, true);
    assert.strictEqual(executed.length, 3);
    assert.strictEqual(res.sources.length, 2, 'fragment duplicate URLs should be deduplicated');
    assert.strictEqual(res.usage.totalTokens, 155);
    assert.ok(res.markdown.includes('**Sources (2)**'));
    assert.ok(res.markdown.includes('[React Learn](https://react.dev/learn)'));
    assert.ok(progress.length >= 4);
  });

  await test('runDeepSearch falls back to verified findings if synthesis fails and rejects 0 verified results', async () => {
    const synthFallback = await runDeepSearch({
      query: 'vite bundler performance',
      providerId: PROVIDERS.OPENAI,
      model: 'gpt-4o-mini',
      apiKey: 'fake-key',
      searchExecutor: async ({ query }) => ({
        text: `Finding: ${query}`,
        sources: [{ url: 'https://vite.dev/guide/', title: 'Vite Guide' }],
        searchVerified: true
      }),
      synthesizeFn: async () => { throw new Error('Synth rate limited'); }
    });
    assert.strictEqual(synthFallback.ok, true);
    assert.ok(synthFallback.markdown.includes('Summary synthesis step failed'));
    assert.ok(synthFallback.markdown.includes('https://vite.dev/guide/'));

    const allFail = await runDeepSearch({
      query: 'nonexistent check',
      providerId: PROVIDERS.OPENAI,
      model: 'gpt-4o-mini',
      apiKey: 'fake-key',
      searchExecutor: async () => ({ text: 'ungrounded', sources: [], searchVerified: false })
    });
    assert.strictEqual(allFail.ok, false);
    assert.strictEqual(allFail.unverified, true);
    assert.ok(allFail.markdown.includes('could not verify any live web results'));
  });

  await test('runDeepSearch honors AbortSignal cancellation', async () => {
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(
      () => runDeepSearch({
        query: 'abort test',
        providerId: PROVIDERS.OPENAI,
        model: 'gpt-4o-mini',
        apiKey: 'fake-key',
        signal: ac.signal,
        searchExecutor: async () => { throw new Error('Should not execute'); }
      }),
      (err) => err && (err.name === 'AbortError' || err.code === 'CANCELLED')
    );
  });

  // 9. ChatProvider End-to-End Routing
  await test('ChatProvider routes /web search, /deep search, and unsupported providers without calling agentController', async () => {
    const posted = [];
    const recorded = [];
    const usageRecorded = [];
    let agentCalled = false;

    const chatController = {
      activeProvider: PROVIDERS.OPENAI,
      activeModel: 'gpt-4o-mini',
      recordConversationMessage: async (msg) => {
        recorded.push(msg);
        return msg;
      }
    };
    const secretManager = { getApiKey: async () => 'sk-test-fake' };
    const providerManager = { getProviderConfiguration: async () => ({}) };
    const usageTracker = {
      recordSuccess: async (prov, model, usage) => { usageRecorded.push({ prov, model, usage }); }
    };
    const agentController = {
      getActiveTask: () => null,
      hasBlockingActiveTask: () => false,
      startTask: async () => { agentCalled = true; }
    };

    const cp = new ChatProvider({
      extensionUri: { fsPath: '.' },
      chatController,
      agentController,
      secretManager,
      usageTracker,
      providerManager
    });
    cp.postMessage = (m) => posted.push(m);
    cp.sendChatHistory = async () => {};

    // 9a. /web search
    await withMockFetch(async (url) => {
      assert.strictEqual(url, 'https://api.openai.com/v1/responses');
      return makeJsonResponse({
        output_text: '- Verified live answer.',
        output: [{
          type: 'web_search_call',
          status: 'completed',
          action: { sources: [{ url: 'https://developer.mozilla.org/', title: 'MDN' }] }
        }],
        usage: { input_tokens: 40, output_tokens: 20, total_tokens: 60 }
      });
    }, async () => {
      await cp.handleUserMessage('/web search MDN fetch API');
    });
    assert.strictEqual(agentCalled, false);
    assert.strictEqual(usageRecorded.length, 1);
    const webReply = posted.find(m => m.type === 'messageAdded' && m.message.role === 'assistant');
    assert.ok(webReply && webReply.message.content.includes('[MDN](https://developer.mozilla.org/)'));
    assert.strictEqual(webReply.message.error, false);

    // 9b. /deep search
    posted.length = 0;
    let fetchCalls = 0;
    await withMockFetch(async (url) => {
      fetchCalls++;
      if (url.endsWith('/responses')) {
        return makeJsonResponse({
          output_text: `- Search batch ${fetchCalls} ok.`,
          output: [{
            type: 'web_search_call',
            status: 'completed',
            action: { sources: [{ url: `https://docs.example.com/p${fetchCalls}`, title: `Doc ${fetchCalls}` }] }
          }],
          usage: { input_tokens: 20, output_tokens: 10, total_tokens: 30 }
        });
      }
      if (url.endsWith('/chat/completions')) {
        return makeJsonResponse({
          choices: [{ message: { content: '- Synthesized multi-step summary.' } }],
          usage: { prompt_tokens: 30, completion_tokens: 15, total_tokens: 45 }
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }, async () => {
      await cp.handleUserMessage('/deep search WebAssembly performance');
    });
    assert.strictEqual(fetchCalls, 4, '3 searches + 1 synthesis call');
    const deepReply = posted.find(m => m.type === 'messageAdded' && m.message.role === 'assistant');
    assert.ok(deepReply && deepReply.message.content.includes('Synthesized multi-step summary'));
    assert.ok(deepReply.message.content.includes('**Sources (3)**'));

    // 9c. Unsupported provider reports honestly without error-crashing or falling back to chat
    posted.length = 0;
    chatController.activeProvider = PROVIDERS.OLLAMA;
    chatController.activeModel = 'llama3.2';
    await withMockFetch(async () => {
      throw new Error('Must not hit network for unsupported provider');
    }, async () => {
      await cp.handleUserMessage('/web search latest CVE');
    });
    const unsupReply = posted.find(m => m.type === 'messageAdded' && m.message.role === 'assistant');
    assert.ok(unsupReply && unsupReply.message.content.includes('Web Search unavailable'));
    assert.strictEqual(unsupReply.message.error, false);
  });

  // 10. Webview UI Hint, Slash Menu & Safe Link Rendering
  await test('Webview index.html exposes /web search & /deep search hints and #slash-cmd-menu', () => {
    const html = fs.readFileSync(path.join(__dirname, '../src/ui/webview/index.html'), 'utf8');
    assert.ok(html.includes('id="slash-cmd-menu"'), 'slash-cmd-menu container must exist');
    assert.ok(html.toLowerCase().includes('@ to mention a file'), 'placeholder must keep @ mention hint');
    assert.ok(html.includes('/web search'), 'placeholder must mention /web search');
    assert.ok(html.includes('/deep search'), 'placeholder must mention /deep search');
  });

  await test('Webview formatInline renders safe http/https links and blocks unsafe schemes', () => {
    const appSrc = fs.readFileSync(path.join(__dirname, '../src/ui/webview/app.js'), 'utf8');
    const snippet = `function escapeHtml ${appSrc.split('function escapeHtml')[1].split('function appendMessage')[0]}`;
    const ctx = vm.createContext({});
    vm.runInContext(snippet, ctx);

    const safe = ctx.formatInline('[MDN Docs](https://developer.mozilla.org/en-US/?a=1&b=2) and `code [x](https://no.link)`');
    assert.ok(safe.includes('<a class="md-link" href="https://developer.mozilla.org/en-US/?a=1&amp;b=2" target="_blank" rel="noopener noreferrer">MDN Docs</a>'));
    assert.ok(safe.includes('<code class="md-inline-code">code [x](https://no.link)</code>'));

    const dollarSafe = ctx.formatInline('[Price $&](https://example.com/$&)');
    assert.ok(dollarSafe.includes('href="https://example.com/$&amp;"') || dollarSafe.includes('href="https://example.com/$&"'));
    assert.ok(!dollarSafe.includes('LINK_0'));

    const blockedJs = ctx.formatInline('[Click](javascript:alert(1))');
    assert.ok(!blockedJs.includes('<a '));

    const blockedData = ctx.formatInline('[Click](data:text/html,hi)');
    assert.ok(!blockedData.includes('<a '));

    const blockedAttr = ctx.formatInline('[Click](https://example.com/"onclick="alert(1))');
    assert.ok(!blockedAttr.includes('<a '));
  });

  // 11. Quota Failover, Compact Error Formatting & Minimal Tool Popup
  await test('classifySearchError and formatSearchErrorMarkdown strip raw Google boilerplate', () => {
    const googleQuotaErr = new Error(
      'You exceeded your current quota, please check your plan and billing details. For more information on this error, head to: https://aistudio.google.com/docs/rate-limits. To monitor your current usage, head to: https://aistudio.google.com/rate-limit.'
    );
    googleQuotaErr.status = 429;
    const c = classifySearchError(googleQuotaErr);
    assert.strictEqual(c.kind, 'quota');
    assert.strictEqual(c.retryable, true);

    const singleMd = formatSearchErrorMarkdown(googleQuotaErr, {
      attempts: [{ providerId: PROVIDERS.GEMINI, providerName: 'Google Gemini', model: 'gemini-3.5-flash-lite', error: googleQuotaErr }]
    });
    assert.ok(singleMd.includes('Web Search quota exceeded'));
    assert.ok(!singleMd.includes('For more information on this error'));
    assert.ok(!singleMd.includes('Laven did not substitute'));

    const multiMd = formatSearchErrorMarkdown(googleQuotaErr, {
      attempts: [
        { providerId: PROVIDERS.GEMINI, providerName: 'Google Gemini', model: 'gemini-3.5-flash-lite', error: googleQuotaErr },
        { providerId: PROVIDERS.GEMINI, providerName: 'Google Gemini', model: 'gemini-2.5-flash-lite', error: googleQuotaErr }
      ]
    });
    assert.ok(multiMd.includes('2 attempts'));
    assert.ok(multiMd.includes('gemini-2.5-flash-lite'));
    assert.ok(!multiMd.includes('For more information on this error'));
  });

  await test('buildSearchCandidates adds gemini-2.5-flash-lite and configured Groq GPT-OSS fallback', async () => {
    const keys = { [PROVIDERS.GEMINI]: 'g-key', [PROVIDERS.GROQ]: 'q-key' };
    const cfgs = {
      [PROVIDERS.GEMINI]: { model: 'gemini-3.5-flash-lite' },
      [PROVIDERS.GROQ]: { model: 'llama-3.3-70b-versatile' }
    };
    const cands = await buildSearchCandidates({
      activeProvider: PROVIDERS.GEMINI,
      activeModel: 'gemini-3.5-flash-lite',
      configuredProviders: [PROVIDERS.GEMINI, PROVIDERS.GROQ, PROVIDERS.OLLAMA],
      getProviderConfig: async (pid) => cfgs[pid] || {},
      getApiKey: async (pid) => keys[pid] || null
    });
    assert.deepStrictEqual(
      cands.map(c => `${c.providerId}:${c.model}`),
      ['gemini:gemini-3.5-flash-lite', 'gemini:gemini-2.5-flash-lite', 'groq:openai/gpt-oss-120b']
    );
  });

  await test('ChatProvider falls back on Gemini 429 to gemini-2.5-flash-lite then Groq GPT-OSS without mutating active provider', async () => {
    const posted = [];
    const chatController = {
      activeProvider: PROVIDERS.GEMINI,
      activeModel: 'gemini-3.5-flash-lite',
      recordConversationMessage: async (m) => m
    };
    const secretManager = {
      getApiKey: async (pid) => (pid === PROVIDERS.GEMINI ? 'g-key' : pid === PROVIDERS.GROQ ? 'q-key' : null)
    };
    const providerManager = {
      getConfiguredProviders: async () => [PROVIDERS.GEMINI, PROVIDERS.GROQ],
      getProviderConfiguration: async (pid) => ({
        model: pid === PROVIDERS.GROQ ? 'llama-3.3-70b-versatile' : 'gemini-3.5-flash-lite'
      })
    };
    const cp = new ChatProvider({
      extensionUri: { fsPath: '.' },
      chatController,
      agentController: null,
      secretManager,
      usageTracker: null,
      providerManager
    });
    cp.postMessage = (m) => posted.push(m);
    cp.sendChatHistory = async () => {};

    // Case A: Gemini 3.5 -> 429, Gemini 2.5 Flash-Lite -> 200
    const seenUrlsA = [];
    await withMockFetch(async (url) => {
      seenUrlsA.push(url);
      if (url.includes('gemini-3.5-flash-lite')) {
        return makeJsonResponse({ error: { message: 'You exceeded your current quota' } }, 429, 'Too Many Requests');
      }
      return makeJsonResponse({
        candidates: [{
          content: { parts: [{ text: '- Verified via 2.5 Flash-Lite.' }] },
          groundingMetadata: {
            groundingChunks: [{ web: { uri: 'https://example.org/found', title: 'Found' } }]
          }
        }]
      });
    }, async () => {
      await cp.handleUserMessage('/web search test query');
    });
    assert.strictEqual(seenUrlsA.length, 2);
    assert.ok(seenUrlsA[1].includes('gemini-2.5-flash-lite'));
    const replyA = posted.find(m => m.type === 'messageAdded' && m.message.role === 'assistant');
    assert.ok(replyA && replyA.message.content.includes('Verified via 2.5 Flash-Lite'));
    assert.strictEqual(chatController.activeProvider, PROVIDERS.GEMINI);
    assert.strictEqual(chatController.activeModel, 'gemini-3.5-flash-lite');

    // Case B: Both Gemini models -> 429, Groq GPT-OSS -> 200
    posted.length = 0;
    const seenUrlsB = [];
    await withMockFetch(async (url) => {
      seenUrlsB.push(url);
      if (url.includes('generativelanguage.googleapis.com')) {
        return makeJsonResponse({ error: { message: 'You exceeded your current quota' } }, 429, 'Too Many Requests');
      }
      return makeJsonResponse({
        choices: [{
          message: {
            content: '- Verified via Groq.',
            executed_tools: [{
              type: 'browser_search',
              search_results: { results: [{ url: 'https://groq.com/docs', title: 'Groq Docs' }] }
            }]
          }
        }]
      });
    }, async () => {
      await cp.handleUserMessage('/web search fallback to groq');
    });
    assert.strictEqual(seenUrlsB.length, 3);
    assert.ok(seenUrlsB[2].includes('api.groq.com'));
    const replyB = posted.find(m => m.type === 'messageAdded' && m.message.role === 'assistant');
    assert.ok(replyB && replyB.message.content.includes('Verified via Groq'));
    assert.strictEqual(chatController.activeProvider, PROVIDERS.GEMINI);
    assert.strictEqual(chatController.activeModel, 'gemini-3.5-flash-lite');

    // Case C: All candidates -> 429 yields clean compact error
    posted.length = 0;
    await withMockFetch(async () => makeJsonResponse({
      error: { message: 'You exceeded your current quota. For more information on this error, head to: https://aistudio.google.com/docs/rate-limits.' }
    }, 429, 'Too Many Requests'), async () => {
      await cp.handleUserMessage('/web search all quota exhausted');
    });
    const replyC = posted.find(m => m.type === 'messageAdded' && m.message.role === 'assistant');
    assert.ok(replyC && replyC.message.error === true);
    assert.ok(replyC.message.content.includes('3 attempts'));
    assert.ok(!replyC.message.content.includes('For more information on this error'));
  });

  await test('Webview slash tool popup stays minimal and concise', () => {
    const appSrc = fs.readFileSync(path.join(__dirname, '../src/ui/webview/app.js'), 'utf8');
    assert.ok(!appSrc.includes('Search commands · Tab/Enter to insert'), 'verbose popup header should be removed');
    assert.ok(!appSrc.includes('Live web search with verified citations'), 'verbose popup description should be removed');
    assert.ok(appSrc.includes("label: '/web search'"));
    assert.ok(appSrc.includes("desc: 'Search the web'"));
    assert.ok(appSrc.includes("label: '/deep search'"));
    assert.ok(appSrc.includes("desc: 'Deep research'"));
  });

  // 12. Query Planning Accuracy, Broadened Retry & Clean Proxy Domain Display
  await test('classifySearchQuery and buildSubQueries avoid poisoning person searches with docs/trade-offs', () => {
    assert.strictEqual(classifySearchQuery('who is naveen galennaver').kind, 'person');
    assert.strictEqual(classifySearchQuery('naveen galennaver').kind, 'person');
    assert.strictEqual(classifySearchQuery('compare React and Vue').kind, 'compare');
    assert.strictEqual(classifySearchQuery('latest Node.js LTS release').kind, 'news');

    const personSubs = buildSubQueries('naveen galennaver');
    assert.strictEqual(personSubs.length, 3);
    assert.strictEqual(personSubs[0], 'naveen galennaver');
    assert.ok(personSubs[1].includes('linkedin OR github OR developer OR portfolio'));
    assert.ok(!personSubs.join(' ').includes('official documentation'));
    assert.ok(!personSubs.join(' ').includes('trade-offs limitations'));

    assert.strictEqual(
      buildBroadenedQuery('who is naveen galennaver'),
      'naveen galennaver linkedin OR github OR developer OR portfolio'
    );
  });

  await test('runWebSearch retries once with broadened query when verified search is empty and fails cleanly if still empty', async () => {
    const queries = [];
    const recovered = await runWebSearch({
      query: 'who is naveen galennaver',
      providerId: PROVIDERS.GEMINI,
      model: 'gemini-2.5-flash-lite',
      apiKey: 'g-key',
      searchExecutor: async ({ query }) => {
        queries.push(query);
        if (queries.length === 1) {
          return { text: '', sources: [], searchQueries: ['who is naveen galennaver'], searchVerified: true };
        }
        return {
          text: '- Software developer based in Hubli, India.',
          sources: [{ url: 'https://example.vercel.app/', title: 'vercel.app' }],
          searchVerified: true
        };
      }
    });
    assert.strictEqual(queries.length, 2);
    assert.ok(queries[1].includes('linkedin OR github OR developer OR portfolio'));
    assert.strictEqual(recovered.ok, true);
    assert.ok(recovered.markdown.includes('Software developer based in Hubli, India.'));

    const stillEmpty = await runWebSearch({
      query: 'who is naveen galennaver',
      providerId: PROVIDERS.GEMINI,
      model: 'gemini-2.5-flash-lite',
      apiKey: 'g-key',
      searchExecutor: async () => ({ text: '', sources: [], searchQueries: ['x'], searchVerified: true })
    });
    assert.strictEqual(stillEmpty.ok, false);
    assert.strictEqual(stillEmpty.error, 'NO_SEARCH_RESULTS');
    assert.ok(stillEmpty.markdown.includes('No web results found'));
  });

  await test('formatSourcesMarkdown hides internal vertexaisearch.cloud.google.com redirect domain', () => {
    const md = formatSourcesMarkdown([
      {
        title: 'louisville.edu',
        url: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/abc123',
        domain: 'vertexaisearch.cloud.google.com'
      },
      {
        title: 'Node.js Releases',
        url: 'https://nodejs.org/en/about/previous-releases',
        domain: 'nodejs.org'
      }
    ]);
    assert.ok(!md.includes('— vertexaisearch.cloud.google.com'), 'redirect proxy domain should be suppressed');
    assert.ok(md.includes('[louisville.edu](https://vertexaisearch.cloud.google.com/grounding-api-redirect/abc123)'));
    assert.ok(md.includes('[Node.js Releases](https://nodejs.org/en/about/previous-releases) — nodejs.org'));
  });

  await test('runDeepSearch skips empty verified sub-query results and omits comparison wording for person queries', async () => {
    let seenPrompt = '';
    const res = await runDeepSearch({
      query: 'naveen galennaver',
      providerId: PROVIDERS.GEMINI,
      model: 'gemini-2.5-flash-lite',
      apiKey: 'g-key',
      searchExecutor: async ({ query }) => {
        if (query === 'naveen galennaver') {
          return { text: '', sources: [], searchQueries: ['naveen galennaver'], searchVerified: true };
        }
        return {
          text: `- Found profile info for: ${query}`,
          sources: [{ url: `https://vertexaisearch.cloud.google.com/grounding-api-redirect/${encodeURIComponent(query)}`, title: 'vercel.app' }],
          searchVerified: true
        };
      },
      synthesizeFn: async ({ prompt }) => {
        seenPrompt = prompt;
        return { text: '- Software developer and student in Hubli, India.' };
      }
    });
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.searchCount, 2, 'empty first result should be skipped');
    assert.ok(seenPrompt.includes('Ignore unrelated people'));
    assert.ok(!seenPrompt.includes('clear recommendation if supported'));
    assert.ok(!res.markdown.includes('— vertexaisearch.cloud.google.com'));
  });

  console.log(`\nResults: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
