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
      const request = '/home/smoke/open-workspace-request';
      const ack = '/home/smoke/open-workspace-ack.json';
      if (authority !== 'unobserved' && self?.extensionKind === vscode.ExtensionKind.Workspace &&
        process.geteuid() !== 0 && !fs.existsSync(ack) && fs.existsSync(request)) {
        const requestInfo = fs.lstatSync(request);
        if (!requestInfo.isFile() || requestInfo.uid !== process.geteuid() ||
          fs.readFileSync(request, 'utf8') !== 'dp767-open-workspace-v1' ||
          !['file', 'vscode-remote'].includes(context.extensionUri.scheme) ||
          !fs.statSync('/home/smoke/workspace').isDirectory()) return;
        const folder = context.extensionUri.with({path: '/home/smoke/workspace', query: '', fragment: ''});
        // Consume and acknowledge synchronously before dispatch, because opening
        // the folder in this window restarts this real remote extension host.
        fs.unlinkSync(request);
        fs.writeFileSync(ack, '{"requestConsumed":true}', {mode: 0o600, flag: 'wx'});
        void vscode.commands.executeCommand('vscode.openFolder', folder, {forceReuseWindow: true})
          .catch(() => {});
      }
    } catch {}
  }, 500);
  context.subscriptions.push({dispose: () => clearInterval(timer)});
};
