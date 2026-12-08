const assert = require('assert');
const { ChatController } = require('../src/chat/chatController');
const { ProviderManager } = require('../src/providers/providerManager');
const { UsageTracker } = require('../src/usage/usageTracker');
const { ProviderFactory } = require('../src/providers/providerFactory');

class MockSecrets {
  constructor() { this.values = new Map(); }
  async store(k, v) { this.values.set(k, v); }
  async get(k) { return this.values.get(k) || null; }
  async delete(k) { this.values.delete(k); }
  async has(k) { return this.values.has(k); }
  async hasApiKey(k) { return this.values.has(k); }
}

class MockState {
  constructor() { this.values = new Map(); }
  get(k, fallback) { return this.values.has(k) ? this.values.get(k) : fallback; }
  async update(k, v) { this.values.set(k, v); }
}

function makeSecretManager(secrets) {
  return {
    getApiKey: (id) => secrets.get(id),
    hasApiKey: (id) => secrets.has(id),
    storeApiKey: (id, key) => secrets.store(id, key),
    deleteApiKey: (id) => secrets.delete(id)
  };
}

(async () => {
  const secrets = new MockSecrets();
  await secrets.store('groq', 'bad-groq-key');
  await secrets.store('freellmapi', 'freellmapi-key');
  await secrets.store('gemini', 'good-gemini-key');

  const state = new MockState();
  const secretManager = makeSecretManager(secrets);
  const providerManager = new ProviderManager(state, secretManager);
  await providerManager.setProviderConfiguration('groq', { priority: 1, model: 'llama-3.3-70b-versatile' });
  await providerManager.setProviderConfiguration('freellmapi', { priority: 2, model: 'auto', endpoint: 'http://127.0.0.1:31415/v1' });
  await providerManager.setProviderConfiguration('gemini', { priority: 3, model: 'gemini-1.5-flash' });
  await providerManager.setActiveProvider('groq');

  const usageTracker = new UsageTracker(state);
  const controller = new ChatController({
    secretManager,
    usageTracker,
    providerManager,
    initialProvider: 'groq'
  });

  const originalCreate = ProviderFactory.create;
  ProviderFactory.create = (providerId, options = {}) => ({
    complete: async () => {
      if (providerId === 'groq') {
        const err = new Error('Invalid API key');
        err.status = 401;
        throw err;
      }
      if (providerId === 'freellmapi') {
        const err = new Error('Provider returned malformed JSON');
        err.code = 'MALFORMED_RESPONSE';
        throw err;
      }
      if (providerId === 'gemini') {
        return {
          text: 'Final answer from Provider C',
          usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15, isEstimated: false },
          finishReason: 'stop',
          model: options.model,
          provider: 'gemini'
        };
      }
      throw new Error(`Unexpected provider ${providerId}`);
    }
  });

  try {
    const result = await controller.sendMessage('Complete the original coding task');
    assert.strictEqual(result.assistantMessage.content, 'Final answer from Provider C');
    assert.strictEqual(controller.activeProvider, 'gemini');
    assert.strictEqual(await providerManager.isProviderConfigured('groq'), true);
  } finally {
    ProviderFactory.create = originalCreate;
  }

  console.log('[PASS] Mandatory Groq -> FreeLLMAPI -> Gemini failover');
  console.log('PASS=1 FAIL=0 SKIP=0');
})().catch(err => {
  console.error(`[FAIL] Mandatory failover: ${err.message}`);
  console.log('PASS=0 FAIL=1 SKIP=0');
  process.exitCode = 1;
});
