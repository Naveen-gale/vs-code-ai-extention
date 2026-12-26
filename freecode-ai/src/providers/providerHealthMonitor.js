'use strict';

// Credential-free, process-shared inference health ledger. Configuration is
// deliberately not treated as proof of provider health.
const { ErrorCategory } = require('../usage/limitTracker');

const HealthState = Object.freeze({
  HEALTHY: 'HEALTHY', DEGRADED: 'DEGRADED', RATE_LIMITED: 'RATE_LIMITED',
  INVALID_CREDENTIALS: 'INVALID_CREDENTIALS', QUOTA_EXHAUSTED: 'QUOTA_EXHAUSTED',
  MODEL_UNAVAILABLE: 'MODEL_UNAVAILABLE', ENDPOINT_UNAVAILABLE: 'ENDPOINT_UNAVAILABLE',
  NETWORK_ERROR: 'NETWORK_ERROR', TIMEOUT: 'TIMEOUT', MALFORMED_RESPONSE: 'MALFORMED_RESPONSE',
  DISABLED: 'DISABLED', UNVERIFIED: 'UNVERIFIED'
});
const monitors = new WeakMap();

function stateFor(category) {
  if ([ErrorCategory.INVALID_API_KEY, ErrorCategory.PERMISSION_DENIED].includes(category)) return HealthState.INVALID_CREDENTIALS;
  if (category === ErrorCategory.RATE_LIMIT) return HealthState.RATE_LIMITED;
  if (category === ErrorCategory.QUOTA_EXHAUSTED) return HealthState.QUOTA_EXHAUSTED;
  if ([ErrorCategory.MODEL_NOT_FOUND, ErrorCategory.UNSUPPORTED_MODEL].includes(category)) return HealthState.MODEL_UNAVAILABLE;
  if (category === ErrorCategory.TIMEOUT) return HealthState.TIMEOUT;
  if (category === ErrorCategory.NETWORK_ERROR) return HealthState.NETWORK_ERROR;
  if ([ErrorCategory.EMPTY_RESPONSE, ErrorCategory.MALFORMED_RESPONSE, ErrorCategory.INVALID_RESPONSE].includes(category)) return HealthState.MALFORMED_RESPONSE;
  if ([ErrorCategory.PROVIDER_UNAVAILABLE, ErrorCategory.SERVER_ERROR].includes(category)) return HealthState.ENDPOINT_UNAVAILABLE;
  return HealthState.DEGRADED;
}
function delayFor(category, retryAfterSeconds) {
  if (Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0) return retryAfterSeconds * 1000;
  if (category === ErrorCategory.CONTEXT_TOO_LARGE) return 0;
  if ([ErrorCategory.INVALID_API_KEY, ErrorCategory.PERMISSION_DENIED, ErrorCategory.QUOTA_EXHAUSTED].includes(category)) return Infinity;
  if (category === ErrorCategory.RATE_LIMIT) return 60000;
  if ([ErrorCategory.MODEL_NOT_FOUND, ErrorCategory.UNSUPPORTED_MODEL].includes(category)) return 300000;
  return 15000;
}

class ProviderHealthMonitor {
  constructor() { this.records = new Map(); }
  _key(providerId, modelId) { return `${providerId}:${modelId || '*'}`; }
  get(providerId, modelId) {
    const found = this.records.get(this._key(providerId, modelId));
    return found ? { ...found } : { providerId, modelId: modelId || null, state: HealthState.UNVERIFIED, lastSuccessfulRequest: null, lastFailedRequest: null, errorCategory: null, failureCount: 0, consecutiveFailureCount: 0, cooldownExpiresAt: null, lastHealthCheck: null, latencyMs: null };
  }
  isCandidateAvailable(providerId, modelId) {
    const { cooldownExpiresAt } = this.get(providerId, modelId);
    return cooldownExpiresAt === null || (Number.isFinite(cooldownExpiresAt) && cooldownExpiresAt <= Date.now());
  }
  recordSuccess(providerId, modelId, latencyMs = null) {
    const old = this.get(providerId, modelId); const now = new Date().toISOString();
    const record = { ...old, providerId, modelId: modelId || null, state: HealthState.HEALTHY, lastSuccessfulRequest: now, lastHealthCheck: now, errorCategory: null, consecutiveFailureCount: 0, cooldownExpiresAt: null, latencyMs: Number.isFinite(latencyMs) ? latencyMs : old.latencyMs };
    this.records.set(this._key(providerId, modelId), record); return { ...record };
  }
  recordFailure(providerId, modelId, classification = {}) {
    const old = this.get(providerId, modelId); const category = classification.category || ErrorCategory.UNKNOWN; const now = new Date().toISOString(); const delay = delayFor(category, classification.retryAfterSeconds);
    if (delay === 0) return { ...old };
    const record = { ...old, providerId, modelId: modelId || null, state: stateFor(category), lastFailedRequest: now, lastHealthCheck: now, errorCategory: category, failureCount: old.failureCount + 1, consecutiveFailureCount: old.consecutiveFailureCount + 1, cooldownExpiresAt: delay === Infinity ? 'manual-recheck-required' : Date.now() + delay };
    this.records.set(this._key(providerId, modelId), record); return { ...record };
  }
  recheck(providerId, modelId) {
    const record = { ...this.get(providerId, modelId), providerId, modelId: modelId || null, state: HealthState.UNVERIFIED, errorCategory: null, consecutiveFailureCount: 0, cooldownExpiresAt: null, lastHealthCheck: new Date().toISOString() };
    this.records.set(this._key(providerId, modelId), record); return { ...record };
  }
  recheckProvider(providerId) {
    if (!providerId) return;
    const prefix = `${providerId}:`;
    const now = new Date().toISOString();
    for (const [key, val] of this.records.entries()) {
      if (key.startsWith(prefix)) {
        this.records.set(key, {
          ...val,
          state: HealthState.UNVERIFIED,
          errorCategory: null,
          consecutiveFailureCount: 0,
          cooldownExpiresAt: null,
          lastHealthCheck: now
        });
      }
    }
  }
  clearAll() {
    this.records.clear();
  }
}
function getSharedHealthMonitor(providerManager) {
  if (!providerManager || typeof providerManager !== 'object') return new ProviderHealthMonitor();
  if (!monitors.has(providerManager)) monitors.set(providerManager, new ProviderHealthMonitor());
  return monitors.get(providerManager);
}
module.exports = { ProviderHealthMonitor, HealthState, getSharedHealthMonitor };
