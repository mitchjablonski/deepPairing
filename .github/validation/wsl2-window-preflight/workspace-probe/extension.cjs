const vscode = require('vscode');
const fs = require('node:fs');
const path = require('node:path');
exports.activate = function () {
  void (async () => {
    const expected = JSON.parse(fs.readFileSync('/root/dp767-activation/expected.json', 'utf8'));
    const folders = vscode.workspace.workspaceFolders || [];
    const uri = folders.length === 1 ? folders[0].uri : undefined;
    const proof = {
      stage: 'wsl2-vsix-activation', codeVersion: vscode.version,
      remoteWsl: vscode.env.remoteName === 'wsl',
      desktopUi: vscode.env.uiKind === vscode.UIKind.Desktop,
      workspaceExtension: vscode.extensions.getExtension('dp.wsl2-workspace-probe')?.extensionKind === vscode.ExtensionKind.Workspace,
      linuxWorkspace: process.platform === 'linux' && ['file', 'vscode-remote'].includes(uri?.scheme) && uri.path === expected.path,
      sentinelRead: false, productIdentity: false, productWorkspace: false,
      productInstalledPath: false, activateResolved: false, productActive: false,
      deepPairingQualified: false, authQualified: false,
    };
    if (proof.linuxWorkspace) proof.sentinelRead = fs.readFileSync(path.join(uri.path, 'sentinel.txt'), 'utf8') === expected.sentinel;
    const ext = vscode.extensions.getExtension('dp-validation.deeppairing-vscode');
    proof.productIdentity = ext?.id === 'dp-validation.deeppairing-vscode' && ext.packageJSON.version === '0.0.1';
    proof.productWorkspace = ext?.extensionKind === vscode.ExtensionKind.Workspace;
    if (ext) proof.productInstalledPath = fs.realpathSync(ext.extensionPath) === '/root/.vscode-server/extensions/dp-validation.deeppairing-vscode-0.0.1';
    if (proof.remoteWsl && proof.desktopUi && proof.workspaceExtension && proof.linuxWorkspace && proof.sentinelRead &&
        proof.productIdentity && proof.productWorkspace && proof.productInstalledPath) {
      try {
        await Promise.race([ext.activate(), new Promise((_, reject) => setTimeout(() => reject(new Error('activation timeout')), 45000))]);
        proof.activateResolved = true;
        proof.productActive = ext.isActive;
      } catch { /* Publish only stage diagnostics. */ }
    }
    fs.writeFileSync('/root/dp767-activation/proof.tmp', JSON.stringify(proof), { mode: 0o600 });
    fs.renameSync('/root/dp767-activation/proof.tmp', '/root/dp767-activation/proof.json');
    if (!proof.activateResolved || !proof.productActive) return;
    // Wait for the Windows renderer driver to install its lifecycle listeners.
    const marker = '/root/dp767-activation/open-companion';
    const deadline = Date.now() + 170000;
    while (!fs.existsSync(marker)) {
      if (Date.now() >= deadline) return;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    await vscode.commands.executeCommand('deeppairing.openCompanion');
  })().catch(() => {});
};
