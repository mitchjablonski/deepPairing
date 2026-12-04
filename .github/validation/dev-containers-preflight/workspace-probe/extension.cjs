const vscode = require('vscode');
const fs = require('node:fs');
exports.activate = context => {
  const timer = setInterval(() => {
    try {
      const folders = vscode.workspace.workspaceFolders || [];
      const self = vscode.extensions.getExtension('dp.container-workspace-probe');
      const workspace = folders.length === 1 && folders[0].uri.path === '/home/smoke/workspace';
      const marker = workspace && fs.readFileSync('/home/smoke/workspace/.dp767-marker', 'utf8') === 'dp767-owned-container-workspace-v1';
      const authority = ['dev-container', 'attached-container'].includes(vscode.env.remoteName) ? vscode.env.remoteName : 'unobserved';
      fs.writeFileSync('/home/smoke/container-proof.json', JSON.stringify({
        remoteNameIsContainer: authority !== 'unobserved',
        remoteAuthority: authority,
        workspaceMarkerVerified: marker,
        workspaceExtension: self?.extensionKind === vscode.ExtensionKind.Workspace,
        nonRootWorkspaceHost: process.geteuid() !== 0,
        desktopUi: vscode.env.uiKind === vscode.UIKind.Desktop,
        vscodeVersion: vscode.version
      }), {mode: 0o600});
    } catch {}
  }, 500);
  context.subscriptions.push({dispose: () => clearInterval(timer)});
};
