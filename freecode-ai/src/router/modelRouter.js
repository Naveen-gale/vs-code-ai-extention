const { PROVIDERS } = require('../config/providers');
const { ModelDiscovery } = require('../providers/modelDiscovery');

class ModelRouter {
  constructor({ providerManager, secretManager, usageTracker = null, fallbackManager = null } = {}) {
    this.providerManager = providerManager;
    this.secretManager = secretManager;
    this.usageTracker = usageTracker;
    this.fallbackManager = fallbackManager;
  }

  async route(request = {}) {
    const taskType = request.taskType || 'auto';
    const providerId = request.providerId ||
      (this.providerManager && typeof this.providerManager.getValidatedActiveProvider === 'function'
        ? await this.providerManager.getValidatedActiveProvider()
        : (this.providerManager ? this.providerManager.getActiveProvider() : null));
    if (!providerId) return null;

    const cfg = this.providerManager
      ? await this.providerManager.getProviderConfiguration(providerId)
      : {};

    if (providerId === PROVIDERS.FREELLMAPI) {
      const selectedModel = cfg.model || request.model;
      const isAutomaticModel = typeof selectedModel === 'string' &&
        /^auto(?::(?:fast|smart))?$/i.test(selectedModel);
      if (cfg.selectionMode === 'manual' && selectedModel && !isAutomaticModel) {
        return { providerId, model: selectedModel, mode: 'manual', reason: 'Manual model selection' };
      }

      let model;
      if (taskType === 'inline' || request.complexity === 'simple') model = 'auto:fast';
      else if (taskType === 'agent' || request.complexity === 'complex') model = 'auto:smart';
      else model = 'auto';

      return {
        providerId,
        model,
        mode: 'auto',
        maxContextTokens: model === 'auto:fast' ? 16000 : 64000,
        reason: `FreeLLMAPI ${taskType} routing`
      };
    }

    return {
      providerId,
      model: request.model || cfg.model,
      mode: cfg.selectionMode === 'auto' ? 'auto' : 'manual',
      maxContextTokens: 32000,
      reason: 'Existing provider routing'
    };
  }
}

module.exports = { ModelRouter };
