const vscode = require("vscode");
const { FreeCodeSidebarProvider } = require("./ui/sidebarProvider");
const { SecretManager } = require("./security/secretManager");
const { UsageTracker } = require("./usage/usageTracker");
const { ChatController } = require("./chat/chatController");
const { ProviderManager } = require("./providers/providerManager");
const { getSharedHealthMonitor } = require("./providers/providerHealthMonitor");
const { PROVIDERS, PROVIDER_METADATA } = require("./config/providers");
const { SmartQuotaManager } = require("./quota/smartQuotaManager");
const { registerInlineProvider } = require("./autocomplete/inlineProvider");
const { StatusBarManager } = require("./statusbar/statusBarManager");
const { ProviderQuickPick } = require("./statusbar/providerQuickPick");
const { AgentController } = require("./agent/agentController");
const { fileTools } = require("./agent/tools/fileTools");    


/**
 * Activates the FreeCode AI extension.
 * @param {vscode.ExtensionContext} context
 */
function activate(context) {
    console.log("FreeCode AI: Activation starting...");

    try {
        // Initialize core services
        const secretManager = new SecretManager(context.secrets);
        const usageTracker = new UsageTracker(context.globalState);
        const providerManager = new ProviderManager(context, secretManager);

        // Initialize Central Smart Quota Manager
        const quotaManager = new SmartQuotaManager({
            providerManager,
            secretManager,
            usageTracker,
            context
        });

        // Register Intelligent Inline Code Completion Provider
        registerInlineProvider(context, {
            quotaManager,
            secretManager,
            providerManager
        });

        const activeProvider = providerManager.getActiveProvider();
        const chatController = new ChatController({
            secretManager,
            usageTracker,
            providerManager,
            initialProvider: activeProvider || null,
            context
        });

        // Initialize Backend Coding Agent Orchestrator (reuses existing providers/quota)
        const workspaceRoot = (vscode.workspace && vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0])
            ? vscode.workspace.workspaceFolders[0].uri.fsPath
            : null;
        const agentController = new AgentController({
            providerManager,
            secretManager,
            usageTracker,
            quotaManager,
            context,
            workspaceRoot
        });
        agentController.initialize();

        if (vscode.workspace && typeof vscode.workspace.onDidChangeWorkspaceFolders === "function") {
            context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(() => {
                const updatedRoot = (vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0])
                    ? vscode.workspace.workspaceFolders[0].uri.fsPath
                    : null;
                fileTools.invalidateWorkspaceCache();
                agentController.setWorkspaceRoot(updatedRoot);
            }));
        }
        if (vscode.workspace && typeof vscode.workspace.onDidChangeTextDocument === "function") {
            context.subscriptions.push(vscode.workspace.onDidChangeTextDocument((event) => {
                if (event.document && event.document.uri && event.document.uri.fsPath) {
                    fileTools.invalidateWorkspaceCache(event.document.uri.fsPath);
                    agentController.invalidateWorkspaceFile(event.document.uri.fsPath);
                }
            }));
        }
        if (vscode.workspace && typeof vscode.workspace.onDidSaveTextDocument === "function") {
            context.subscriptions.push(vscode.workspace.onDidSaveTextDocument((document) => {
                if (document.uri && document.uri.fsPath) {
                    fileTools.invalidateWorkspaceCache(document.uri.fsPath);
                    agentController.invalidateWorkspaceFile(document.uri.fsPath);
                }
            }));
        }
        if (vscode.workspace && typeof vscode.workspace.onDidCreateFiles === "function") {
            context.subscriptions.push(vscode.workspace.onDidCreateFiles((event) => {
                fileTools.invalidateWorkspaceCache();
                agentController.handleWorkspaceFileEvents({
                    created: (event && event.files || []).map(f => f && f.fsPath).filter(Boolean)
                });
            }));
        }
        if (vscode.workspace && typeof vscode.workspace.onDidDeleteFiles === "function") {
            context.subscriptions.push(vscode.workspace.onDidDeleteFiles((event) => {
                fileTools.invalidateWorkspaceCache();
                agentController.handleWorkspaceFileEvents({
                    deleted: (event && event.files || []).map(f => f && f.fsPath).filter(Boolean)
                });
            }));
        }
        if (vscode.workspace && typeof vscode.workspace.onDidRenameFiles === "function") {
            context.subscriptions.push(vscode.workspace.onDidRenameFiles((event) => {
                fileTools.invalidateWorkspaceCache();
                agentController.handleWorkspaceFileEvents({
                    renamed: (event && event.files || []).map(f => ({
                        oldPath: f && f.oldUri && f.oldUri.fsPath,
                        newPath: f && f.newUri && f.newUri.fsPath
                    }))
                });
            }));
        }

        // Initialize and register the Sidebar Webview View Provider
        const sidebarProvider = new FreeCodeSidebarProvider(context.extensionUri, {
            chatController,
            agentController,
            secretManager,
            usageTracker,
            providerManager,
            quotaManager
        });

        // Initialize Native Status Bar and QuickPick Provider
        const statusBarManager = new StatusBarManager({
            providerManager,
            usageTracker,
            quotaManager
        });
        sidebarProvider.setStatusBarManager(statusBarManager);
        context.subscriptions.push(statusBarManager);

        const providerQuickPick = new ProviderQuickPick({
            providerManager,
            secretManager,
            usageTracker,
            chatController,
            quotaManager,
            statusBarManager,
            sidebarProvider
        });

        context.subscriptions.push(
            vscode.window.registerWebviewViewProvider(
                "freecodeAI.sidebar",
                sidebarProvider,
                { webviewOptions: { retainContextWhenHidden: true } }
            )
        );
        console.log("FreeCode AI: Sidebar view provider registered (freecodeAI.sidebar).");

        // Command: Open Sidebar
        context.subscriptions.push(
            vscode.commands.registerCommand(
                "freecodeAI.openSidebar",
                async () => {
                    try {
                        await vscode.commands.executeCommand("workbench.view.extension.freecodeAI");
                    } catch (err) {
                        console.warn("FreeCode AI: Focusing view directly:", err);
                        await vscode.commands.executeCommand("freecodeAI.sidebar.focus");
                    }
                }
            )
        );

        // Command: Select AI Provider
        context.subscriptions.push(
            vscode.commands.registerCommand(
                "freecodeAI.selectProvider",
                async () => {
                    const providers = [
                        "FreeLLMAPI",
                        "Google Gemini",
                        "Groq",
                        "OpenRouter",
                        "Ollama (Local)",
                        "Cohere",
                        "Cloudflare Workers AI",
                        "Mistral AI",
                        "NVIDIA NIM",
                        "DeepSeek",
                        "Hugging Face",
                        "OpenAI"
                    ];

                    const selected = await vscode.window.showQuickPick(
                        providers,
                        { placeHolder: "Select your AI provider" }
                    );

                    if (selected) {
                        let providerKey = PROVIDERS.GEMINI;
                        if (selected.includes("FreeLLMAPI")) providerKey = PROVIDERS.FREELLMAPI;
                        else if (selected.includes("Groq")) providerKey = PROVIDERS.GROQ;
                        else if (selected.includes("OpenRouter")) providerKey = PROVIDERS.OPENROUTER;
                        else if (selected.includes("Ollama")) providerKey = PROVIDERS.OLLAMA;
                        else if (selected.includes("Cohere")) providerKey = PROVIDERS.COHERE;
                        else if (selected.includes("Cloudflare")) providerKey = PROVIDERS.CLOUDFLARE;
                        else if (selected.includes("Mistral")) providerKey = PROVIDERS.MISTRAL;
                        else if (selected.includes("NVIDIA")) providerKey = PROVIDERS.NVIDIA;
                        else if (selected.includes("DeepSeek")) providerKey = PROVIDERS.DEEPSEEK;
                        else if (selected.includes("Hugging Face")) providerKey = PROVIDERS.HUGGINGFACE;
                        else if (selected.includes("OpenAI")) providerKey = PROVIDERS.OPENAI;

                        await chatController.setProvider(providerKey);
                        await statusBarManager.update();

                        vscode.window.showInformationMessage(
                            `Selected provider: ${selected}`
                        );
                        console.log(`FreeCode AI: Selected provider -> ${selected} (${providerKey})`);

                        // Notify sidebar provider to update UI if active
                        sidebarProvider.postMessage({
                            type: 'stateUpdated',
                            state: await chatController.getState()
                        });
                        sidebarProvider.postMessage({
                            type: 'providersListUpdated',
                            providers: await providerManager.getAllProviderStatuses()
                        });
                    }
                }
            )
        );

        // Command: Set API Key
        context.subscriptions.push(
            vscode.commands.registerCommand(
                "freecodeAI.setApiKey",
                async (targetProvider) => {
                    let providerId = targetProvider;
                    if (!providerId) {
                        const choice = await vscode.window.showQuickPick([
                            { label: "FreeLLMAPI", id: PROVIDERS.FREELLMAPI },
                            { label: "Google Gemini", id: PROVIDERS.GEMINI },
                            { label: "Groq", id: PROVIDERS.GROQ },
                            { label: "OpenRouter", id: PROVIDERS.OPENROUTER },
                            { label: "Cohere", id: PROVIDERS.COHERE },
                            { label: "Cloudflare Workers AI", id: PROVIDERS.CLOUDFLARE },
                            { label: "Mistral AI", id: PROVIDERS.MISTRAL },
                            { label: "NVIDIA NIM", id: PROVIDERS.NVIDIA },
                            { label: "DeepSeek", id: PROVIDERS.DEEPSEEK },
                            { label: "Hugging Face", id: PROVIDERS.HUGGINGFACE },
                            { label: "OpenAI", id: PROVIDERS.OPENAI }
                        ], { placeHolder: "Select provider to configure API Key" });

                        if (!choice) return;
                        providerId = choice.id;
                    }

                    const key = await vscode.window.showInputBox({
                        prompt: `Enter API key for ${PROVIDER_METADATA[providerId]?.name || providerId}`,
                        password: true,
                        ignoreFocusOut: true,
                        validateInput: (text) => text.trim().length === 0 ? "API key cannot be empty" : null
                    });

                    if (key) {
                        await secretManager.storeApiKey(providerId, key);
                        if (usageTracker) {
                            usageTracker.clearCooldown(providerId);
                        }
                        if (quotaManager && typeof quotaManager.resetCircuitBreakers === 'function') {
                            quotaManager.resetCircuitBreakers(providerId);
                        }
                        getSharedHealthMonitor(providerManager).recheckProvider(providerId);
                        await providerManager.setProviderConfiguration(providerId, { connectionState: 'configured' });
                        await statusBarManager.update();
                        vscode.window.showInformationMessage(
                            `API key for ${PROVIDER_METADATA[providerId]?.name || providerId} saved securely in SecretStorage.`
                        );

                        sidebarProvider.postMessage({
                            type: 'providersListUpdated',
                            providers: await providerManager.getAllProviderStatuses()
                        });
                    }
                }
            )
        );

        // Command: Delete Provider Configuration
        context.subscriptions.push(
            vscode.commands.registerCommand(
                "freecodeAI.deleteProvider",
                async (targetProvider) => {
                    let providerId = targetProvider;
                    if (!providerId) {
                        const configured = await providerManager.getConfiguredProviders();
                        if (configured.length === 0) {
                            vscode.window.showInformationMessage("No configured providers found to delete.");
                            return;
                        }
                        const choices = configured.map(id => ({
                            label: PROVIDER_METADATA[id]?.name || id,
                            id
                        }));
                        const picked = await vscode.window.showQuickPick(choices, {
                            placeHolder: "Select a provider to delete"
                        });
                        if (!picked) return;
                        providerId = picked.id;
                    }

                    const name = PROVIDER_METADATA[providerId]?.name || providerId;
                    const confirm = await vscode.window.showWarningMessage(
                        `Are you sure you want to delete credentials and settings for ${name}?`,
                        { modal: true },
                        "Delete",
                        "Cancel"
                    );

                    if (confirm === "Delete") {
                        await providerManager.removeProvider(providerId);
                        getSharedHealthMonitor(providerManager).recheckProvider(providerId);
                        if (chatController.activeProvider === providerId) {
                            await chatController.setProvider(providerManager.getActiveProvider() || null);
                        }
                        await statusBarManager.update();
                        vscode.window.showInformationMessage(`Deleted credentials for ${name}.`);
                        sidebarProvider.postMessage({
                            type: 'providersListUpdated',
                            providers: await providerManager.getAllProviderStatuses()
                        });
                        sidebarProvider.postMessage({
                            type: 'stateUpdated',
                            state: await chatController.getState()
                        });
                    }
                }
            )
        );

        // Command: New Chat
        context.subscriptions.push(
            vscode.commands.registerCommand(
                "freecodeAI.newChat",
                () => {
                    chatController.newChat();
                    sidebarProvider.postMessage({ type: 'chatCleared' });
                    vscode.window.showInformationMessage("FreeCode AI: Started a new conversation.");
                }
            )
        );

        // Command: Open Dashboard
        context.subscriptions.push(
            vscode.commands.registerCommand(
                "freecodeAI.openDashboard",
                async () => {
                    await vscode.commands.executeCommand("freecodeAI.openSidebar");
                    sidebarProvider.postMessage({ type: 'switchTab', tab: 'dashboard' });
                }
            )
        );

        // Command: Simulate Rate Limit / Failover Test
        context.subscriptions.push(
            vscode.commands.registerCommand(
                "freecodeAI.simulateFailover",
                async () => {
                    if (sidebarProvider && sidebarProvider.chatProvider) {
                        await sidebarProvider.chatProvider.handleSimulateFailover();
                    } else {
                        await vscode.commands.executeCommand("freecodeAI.openSidebar");
                        setTimeout(async () => {
                            if (sidebarProvider && sidebarProvider.chatProvider) {
                                await sidebarProvider.chatProvider.handleSimulateFailover();
                            }
                        }, 600);
                    }
                }
            )
        );

        // Command: Reset Rate Limit Cooldowns
        context.subscriptions.push(
            vscode.commands.registerCommand(
                "freecodeAI.resetRateLimits",
                async () => {
                    if (usageTracker) {
                        usageTracker.clearCooldown();
                    }
                    if (quotaManager && typeof quotaManager.resetCircuitBreakers === 'function') {
                        quotaManager.resetCircuitBreakers();
                    }
                    getSharedHealthMonitor(providerManager).clearAll();
                    await statusBarManager.update();
                    vscode.window.showInformationMessage("FreeCode AI: All rate limit cooldowns have been reset.");
                    if (sidebarProvider && sidebarProvider.chatProvider) {
                        await sidebarProvider.chatProvider.sendProvidersList();
                        await sidebarProvider.chatProvider.sendStateUpdate();
                        await sidebarProvider.chatProvider.sendDashboardData('current');
                    }
                }
            )
        );

        // Command: Open Provider QuickPick Menu
        context.subscriptions.push(
            vscode.commands.registerCommand(
                "freecodeAI.openProviderPopup",
                async () => {
                    await providerQuickPick.show();
                }
            )
        );

        // Command: Toggle Inline Code Suggestions
        context.subscriptions.push(
            vscode.commands.registerCommand(
                "freecodeAI.toggleInline",
                async () => {
                    const cfg = vscode.workspace.getConfiguration('laven.inline');
                    const current = cfg.get('enabled', true);
                    await cfg.update('enabled', !current, vscode.ConfigurationTarget.Global);
                    await statusBarManager.update();
                    vscode.window.showInformationMessage(
                        `Laven: Inline code suggestions ${!current ? 'enabled' : 'disabled'}.`
                    );
                }
            )
        );

        // Command: Clear Suggestion Cache
        context.subscriptions.push(
            vscode.commands.registerCommand(
                "freecodeAI.clearSuggestionCache",
                () => {
                    quotaManager.cache.clear();
                    vscode.window.showInformationMessage("Laven: Suggestion cache cleared.");
                }
            )
        );

        // Command: Switch Completion Mode (hybrid/local/cloud)
        context.subscriptions.push(
            vscode.commands.registerCommand(
                "freecodeAI.switchCompletionMode",
                async (mode) => {
                    if (mode) {
                        await quotaManager.setCompletionMode(mode);
                    } else {
                        await providerQuickPick.show();
                    }
                    await statusBarManager.update();
                }
            )
        );

        // Command: Suggestion Accepted (Internal callback, 0 network requests)
        context.subscriptions.push(
            vscode.commands.registerCommand(
                "freecodeAI.suggestionAccepted",
                (details) => {
                    quotaManager.recordAcceptance(details);
                }
            )
        );

        // Command: Suggestion Rejected (Internal callback, 0 network requests)
        context.subscriptions.push(
            vscode.commands.registerCommand(
                "freecodeAI.suggestionRejected",
                (details) => {
                    quotaManager.recordRejection(details);
                }
            )
        );

        // Command: Show Extension Status
        context.subscriptions.push(
            vscode.commands.registerCommand(
                "freecodeAI.showStatus",
                () => {
                    vscode.window.showInformationMessage(
                        "FreeCode AI is running successfully!"
                    );
                    console.log("FreeCode AI: Status reported - running successfully.");
                }
            )
        );

        vscode.window.showInformationMessage(
            "FreeCode AI activated successfully!"
        );
        console.log("FreeCode AI: Activation completed successfully.");
    } catch (error) {
        console.error("FreeCode AI: Error during activation:", error);
        vscode.window.showErrorMessage(
            `FreeCode AI activation failed: ${error.message}`
        );
    }
}

function deactivate() {
    console.log("FreeCode AI: Extension deactivated.");
}

module.exports = {
    activate,
    deactivate
};
