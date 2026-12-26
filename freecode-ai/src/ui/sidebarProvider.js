/**
 * FreeCode AI Sidebar View Provider.
 * Embeds the full-featured Chat and Provider management interface into the VS Code Activity Bar.
 */

const vscode = require('vscode');
const { ChatProvider } = require('./chatProvider');

class FreeCodeSidebarProvider {
  /**
   * @param {vscode.Uri} extensionUri
   * @param {object} [dependencies]
   * @param {import('../chat/chatController').ChatController} [dependencies.chatController]
   * @param {import('../security/secretManager').SecretManager} [dependencies.secretManager]
   * @param {import('../usage/usageTracker').UsageTracker} [dependencies.usageTracker]
   * @param {import('../providers/providerManager').ProviderManager} [dependencies.providerManager]
   */
  constructor(extensionUri, dependencies = {}) {
    this.extensionUri = extensionUri;
    this.chatController = dependencies.chatController;
    this.agentController = dependencies.agentController || null;
    this.secretManager = dependencies.secretManager;
    this.usageTracker = dependencies.usageTracker;
    this.providerManager = dependencies.providerManager;
    this.quotaManager = dependencies.quotaManager;
    this.statusBarManager = dependencies.statusBarManager || null;
    this._view = null;
    this.chatProvider = null;
  }

  setStatusBarManager(sbm) {
    this.statusBarManager = sbm;
    if (this.chatProvider) {
      this.chatProvider.statusBarManager = sbm;
    }
  }

  resolveWebviewView(webviewView) {
    this._view = webviewView;

    // Reuse existing ChatProvider across hide/reveal cycles to avoid leaking duplicate listeners
    if (!this.chatProvider) {
      this.chatProvider = new ChatProvider({
        extensionUri: this.extensionUri,
        chatController: this.chatController,
        agentController: this.agentController,
        secretManager: this.secretManager,
        usageTracker: this.usageTracker,
        providerManager: this.providerManager,
        quotaManager: this.quotaManager,
        statusBarManager: this.statusBarManager
      });
    } else if (this.statusBarManager) {
      this.chatProvider.statusBarManager = this.statusBarManager;
    }

    this.chatProvider.attachWebview(webviewView);
  }

  /**
   * Helper to post messages directly to webview if needed.
   */
  postMessage(msg) {
    if (this.chatProvider) {
      this.chatProvider.postMessage(msg);
    }
  }
}

module.exports = {
  FreeCodeSidebarProvider,
  SidebarProvider: FreeCodeSidebarProvider
};
