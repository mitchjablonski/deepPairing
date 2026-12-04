const vscode = require('vscode');
const fs = require('node:fs');
const path = require('node:path');
// Independent early witnesses: record module discovery and activation even
// before a remote workspace exists. Never store an authority, path or error.
const startupRoot = process.env.STAGE1_ROOT;
const startup = {moduleLoaded: true, activated: false, desktopUiExtension: false};
const saveStartup = () => {
  if (startupRoot) fs.writeFileSync(path.join(startupRoot, 'ui-startup.json'), JSON.stringify(startup), {mode: 0o600});
};
try { saveStartup(); } catch {}
exports.activate = context => {
  const root = process.env.STAGE1_ROOT;
  if (!root) return;
  startup.activated = true;
  startup.desktopUiExtension = vscode.env.uiKind === vscode.UIKind.Desktop &&
    vscode.extensions.getExtension('dp.container-ui-probe')?.extensionKind === vscode.ExtensionKind.UI;
  try { saveStartup(); } catch {}
  const productWitness = process.env.CONTAINER_PRODUCT === '1'
    ? vscode.window.createStatusBarItem('dp.container-product-window', vscode.StatusBarAlignment.Left, 10000)
    : undefined;
  if (productWitness) {
    productWitness.text = 'DP767 verified container product workspace';
    context.subscriptions.push(productWitness);
    context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(() => productWitness.hide()));
  }
  let busy = false;
  let disposed = false;
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      const folders = vscode.workspace.workspaceFolders || [];
      const authority = ['dev-container', 'attached-container'].includes(vscode.env.remoteName) ? vscode.env.remoteName : 'unobserved';
      const remote = authority !== 'unobserved';
      if (remote) fs.writeFileSync(path.join(root, 'ui-attached'), 'true', {mode: 0o600});
      let marker = false;
      if (remote && folders.length === 1 && folders[0].uri.scheme === 'vscode-remote' && folders[0].uri.path === '/home/smoke/workspace') {
        const bytes = await Promise.race([
          vscode.workspace.fs.readFile(vscode.Uri.joinPath(folders[0].uri, '.dp767-marker')),
          new Promise((_, reject) => setTimeout(() => reject(new Error()), 3000))
        ]);
        marker = Buffer.from(bytes).toString('utf8') === 'dp767-owned-container-workspace-v1';
      }
      // An old empty/local window must not overwrite the workspace witness.
      if (disposed) return;
      if (!marker) { productWitness?.hide(); return; }
      const current = vscode.workspace.workspaceFolders || [];
      if (vscode.env.remoteName !== authority || current.length !== 1 || current[0].uri.toString() !== folders[0].uri.toString()) {
        productWitness?.hide();
        return;
      }
      if (startup.desktopUiExtension) productWitness?.show();
      else productWitness?.hide();
      fs.writeFileSync(path.join(root, 'ui-proof.json'), JSON.stringify({
        remoteNameIsContainer: remote,
        remoteAuthority: authority,
        remoteWorkspaceMarkerVerified: marker,
        desktopUiExtension: vscode.env.uiKind === vscode.UIKind.Desktop && vscode.extensions.getExtension('dp.container-ui-probe')?.extensionKind === vscode.ExtensionKind.UI
      }), {mode: 0o600});
    } catch { productWitness?.hide(); } finally { busy = false; }
  }, 500);
  context.subscriptions.push({dispose: () => { disposed = true; clearInterval(timer); }});
};
