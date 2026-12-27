'use strict';

/**
 * Usage Display Helper for Laven / FreeCode AI Status Bar.
 * Computes honest, provider-specific usage metrics without hardcoded or fake numbers.
 */

const { PROVIDERS, PROVIDER_METADATA } = require('../config/providers');

class UsageDisplay {
  /**
   * Get honest, distinct status / quota string for a given provider.
   * @param {string} providerId
   * @param {import('../usage/usageTracker').UsageTracker} [usageTracker]
   * @param {import('../quota/smartQuotaManager').SmartQuotaManager} [quotaManager]
   * @returns {{
   *   statusText: string,
   *   isCoolingDown: boolean,
   *   loadPercent: number|null,
   *   detail: string
   * }}
   */
  static getProviderMetrics(providerId, usageTracker, quotaManager = null) {
    if (!providerId) {
      return {
        statusText: 'Not configured',
        isCoolingDown: false,
        loadPercent: null,
        detail: 'No provider selected'
      };
    }

    // 1. Ollama is local execution without remote rate limits
    if (providerId === PROVIDERS.OLLAMA) {
      const stats = usageTracker?.storage?.getProviderStats(providerId);
      const reqCount = stats ? stats.totalRequests : 0;
      return {
        statusText: 'LOCAL',
        isCoolingDown: false,
        loadPercent: 0,
        detail: reqCount > 0 ? `Local inference • ${reqCount} requests` : 'Local inference (unlimited)'
      };
    }

    if (!usageTracker) {
      return {
        statusText: 'Usage unavailable',
        isCoolingDown: false,
        loadPercent: null,
        detail: 'Usage tracking unavailable'
      };
    }

    // 2. Check active cooldown
    const cooldownInfo = usageTracker.getCooldownInfo(providerId);
    if (cooldownInfo && (cooldownInfo.active || cooldownInfo.coolingDown)) {
      const secs = cooldownInfo.remainingSeconds || 0;
      return {
        statusText: `Cooldown (${secs}s)`,
        isCoolingDown: true,
        loadPercent: 100,
        detail: `Rate limited: ${cooldownInfo.reason || 'Cooling down'} (${secs}s remaining)`
      };
    }

    // 3. Check live sliding-window velocity
    const velocity = usageTracker.getVelocityInfo(providerId);
    const stats = usageTracker.storage ? usageTracker.storage.getProviderStats(providerId) : null;
    const totalRequests = stats ? stats.totalRequests : 0;
    const totalTokens = stats?.tokens ? stats.tokens.total : 0;

    if (velocity && velocity.rpm > 0) {
      const load = velocity.loadPercent || 0;
      return {
        statusText: `${load}% limit`,
        isCoolingDown: false,
        loadPercent: load,
        detail: `${velocity.rpm}/${velocity.maxRpm} RPM • ${totalRequests} total reqs (${totalTokens} toks)`
      };
    }

    // 4. If no requests in last 60s, but historical requests exist
    if (totalRequests > 0) {
      return {
        statusText: '0% RPM',
        isCoolingDown: false,
        loadPercent: 0,
        detail: `Optimal • ${totalRequests} total requests (${totalTokens} tokens logged)`
      };
    }

    // 5. No requests recorded yet
    return {
      statusText: 'Usage unavailable',
      isCoolingDown: false,
      loadPercent: null,
      detail: 'Ready • No requests recorded yet'
    };
  }

  /**
   * Render a compact 10-cell Unicode bar graph for VS Code MarkdownString hovers.
   * @param {number|null} percent
   * @param {number} [width=10]
   * @returns {string}
   */
  static renderUsageBar(percent, width = 10) {
    if (percent === null || percent === undefined || !Number.isFinite(percent)) {
      return '░'.repeat(width);
    }
    const clamped = Math.max(0, Math.min(100, Math.round(percent)));
    const filled = Math.round((clamped / 100) * width);
    return '█'.repeat(filled) + '░'.repeat(width - filled);
  }

  /**
   * Format a clean, Copilot-style status bar tooltip with row bar graphs per provider.
   * @param {string|null} activeProvider
   * @param {string|null} activeModel
   * @param {import('../usage/usageTracker').UsageTracker} [usageTracker]
   * @param {boolean} [inlineEnabled=true]
   * @param {import('../quota/smartQuotaManager').SmartQuotaManager} [quotaManager]
   * @param {Array<{id:string, name?:string, model?:string, isActive?:boolean}>} [configuredProviders]
   * @returns {string} Markdown tooltip string
   */
  static formatTooltip(activeProvider, activeModel, usageTracker, inlineEnabled = true, quotaManager = null, configuredProviders = null) {
    const meta = activeProvider ? PROVIDER_METADATA[activeProvider] : null;
    const providerName = meta ? meta.name : (activeProvider || 'None');
    const modelName = activeModel || 'Default';
    const inlineStatus = inlineEnabled ? 'Enabled' : 'Disabled';

    const rows = Array.isArray(configuredProviders) && configuredProviders.length > 0
      ? configuredProviders
      : (activeProvider ? [{ id: activeProvider, name: providerName, model: activeModel, isActive: true }] : []);

    const lines = [
      `### Laven`,
      activeProvider
        ? `Active: **${providerName}** · \`${modelName}\``
        : `No active provider`
    ];

    if (rows.length > 0) {
      lines.push('');
      lines.push('| Provider | Usage | Status |');
      lines.push('|:---|:---|---:|');
      for (const p of rows) {
        const pMeta = PROVIDER_METADATA[p.id] || { name: p.id };
        const shortName = (p.name || pMeta.name || p.id)
          .replace(' (Local)', '')
          .replace(' Workers AI', '')
          .replace(' AI', '');
        const label = p.isActive ? `**${shortName}**` : shortName;
        const m = UsageDisplay.getProviderMetrics(p.id, usageTracker, quotaManager);

        let barCell;
        let statusCell;
        if (p.id === PROVIDERS.OLLAMA) {
          barCell = '`LOCAL`';
          statusCell = 'Ready';
        } else if (m.isCoolingDown) {
          barCell = `\`${UsageDisplay.renderUsageBar(100)}\``;
          statusCell = m.statusText;
        } else if (m.loadPercent !== null) {
          barCell = `\`${UsageDisplay.renderUsageBar(m.loadPercent)}\``;
          statusCell = `${m.loadPercent}%`;
        } else {
          barCell = `\`${UsageDisplay.renderUsageBar(0)}\``;
          statusCell = '0%';
        }
        lines.push(`| ${label} | ${barCell} | ${statusCell} |`);
      }
    }

    lines.push('');
    if (quotaManager) {
      const d = quotaManager.getDashboardData();
      const modeLabel = d.mode ? d.mode.charAt(0).toUpperCase() + d.mode.slice(1) : 'Hybrid';
      const cachePct = d.cache ? d.cache.hitRatePercent : 0;
      lines.push(`Inline Suggestions: **${inlineStatus}** · Completion Mode: \`${modeLabel}\` · Cache Hit Rate: ${cachePct}%`);
    } else {
      lines.push(`Inline Suggestions: **${inlineStatus}**`);
    }

    lines.push('');
    lines.push('*Click to switch provider or toggle inline suggestions*');

    return lines.join('\n');
  }
}

module.exports = { UsageDisplay };
