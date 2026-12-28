# Publish Laven to the VS Code Marketplace

Simple step-by-step guide to publish **Laven** (`naveen.laven`, version **`0.1.0`**) with zero errors.

> **Never** paste or commit a Personal Access Token (PAT) or API key into this file or Git.

---

## 1. Prerequisites

- VS Code Marketplace publisher matching `package.json`: `"publisher": "naveen"`
- Node.js `18+` and `npm`
- Create a publisher (if not already created) at: https://marketplace.visualstudio.com/manage

---

## 2. Create a Personal Access Token (PAT)

1. Go to https://dev.azure.com and sign in with the same Microsoft account as your Marketplace publisher.
2. Open **User Settings** (top right) → **Personal access tokens** → **New Token**.
3. Configure:
   - **Organization:** `All accessible organizations`
   - **Expiration:** `90 days` (or shorter)
   - **Scopes:** `Custom defined` → **Marketplace** → check **Manage**
4. Click **Create** and copy the token immediately (store it safely in a password manager).

---

## 3. Log In with `vsce`

Run from the `freecode-ai` folder:

```bash
cd freecode-ai
npx @vscode/vsce login naveen
```

Paste your PAT when prompted.

---

## 4. Verify Before Publishing

Run tests and inspect the files that will be packaged:

```bash
cd freecode-ai
npm test
npx @vscode/vsce ls
```

Confirm:
- `package.json` has `"version": "0.1.0"`, `"publisher": "naveen"`, and `"icon": "media/icon.png"`.
- No `.env`, `node_modules/`, `test/`, or `*.vsix` files appear in `vsce ls`.

---

## 5. Package & Publish

Package the `.vsix` release file:

```bash
cd freecode-ai
npx @vscode/vsce package --out ../releases/laven-0.1.0.vsix
```

*(Optional)* Test it locally first:

```bash
code --install-extension releases/laven-0.1.0.vsix --force
```

Publish to the VS Code Marketplace:

```bash
cd freecode-ai
npx @vscode/vsce publish --packagePath ../releases/laven-0.1.0.vsix
```

---

## 6. Common Publish Errors & Fixes

| Error | Fix |
| :--- | :--- |
| `401 Unauthorized` / `Access Denied` | Token expired or missing **Marketplace → Manage** scope, or Organization was not set to **All accessible organizations**. Create a new PAT and run `npx @vscode/vsce login naveen`. |
| `Publisher 'naveen' not found` | Create the publisher ID `naveen` at https://marketplace.visualstudio.com/manage (must match `package.json` exactly). |
| `Version 0.1.0 already exists` | Only if an earlier version was already published — bump `version` in `freecode-ai/package.json` (e.g., `0.1.1`) and re-package. |
| `Icon must be a PNG` | Keep `"icon": "media/icon.png"` (128×128 PNG). |
| `Missing LICENSE` / `README` | Keep `freecode-ai/LICENSE`, `freecode-ai/README.md`, and `freecode-ai/CHANGELOG.md` in place. |
