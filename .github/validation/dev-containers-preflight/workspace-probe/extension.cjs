const vscode = require('vscode');
const fs = require('node:fs');
exports.activate = context => {
  let productOpening = false;
  const productBase = '/home/smoke/stage2/';
  const productExtension = () => {
    const extension = vscode.extensions.getExtension('dp-validation.deeppairing-vscode');
    return extension?.packageJSON.version === '0.0.1' && extension.extensionKind === vscode.ExtensionKind.Workspace &&
      fs.realpathSync(extension.extensionPath).startsWith('/home/smoke/.vscode-server/extensions/') ? extension : undefined;
  };
  // Only a fresh activation after the persisted reload acknowledgement can
  // produce this witness. The original host cannot write its own reload proof.
  try {
    if (fs.existsSync(productBase + 'reload-product-ack.json') && productExtension() && process.geteuid() !== 0) {
      fs.writeFileSync(productBase + 'product-host-ready.json', '{"productRegistered":true,"workspaceProbeReactivated":true}', {mode: 0o600, flag: 'wx'});
    }
  } catch {}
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
      if (marker && authority !== 'unobserved' && self?.extensionKind === vscode.ExtensionKind.Workspace && process.geteuid() !== 0) {
        const reload = productBase + 'reload-product';
        const reloadAck = productBase + 'reload-product-ack.json';
        // The official CLI already verified installation. The old host may not
        // discover a newly installed extension until this reload completes.
        if (fs.existsSync(reload) && !fs.existsSync(reloadAck)) {
          const info = fs.lstatSync(reload);
          if (!info.isFile() || info.uid !== process.geteuid() || fs.readFileSync(reload, 'utf8') !== 'dp767-reload-product-v1') return;
          fs.unlinkSync(reload);
          fs.writeFileSync(reloadAck, '{"requestConsumed":true}', {mode: 0o600, flag: 'wx'});
          void vscode.commands.executeCommand('workbench.action.reloadWindow').catch(() => {});
          return;
        }
        const activate = productBase + 'activate-product';
        if (!productOpening && fs.existsSync(activate) && fs.existsSync(productBase + 'product-host-ready.json') && productExtension()) {
          const info = fs.lstatSync(activate);
          if (!info.isFile() || info.uid !== process.geteuid() || fs.readFileSync(activate, 'utf8') !== 'dp767-activate-product-v1') return;
          productOpening = true;
          fs.unlinkSync(activate);
          const extension = productExtension();
          void (async () => {
            await extension.activate();
            if (!extension.isActive) return;
            await vscode.commands.executeCommand('deeppairing.openCompanion');
            fs.writeFileSync(productBase + 'product-activated.json', JSON.stringify({
              remoteExtension: true, productActive: true, productOpened: true, remoteAuthority: authority
            }), {mode: 0o600, flag: 'wx'});
          })().catch(() => {});
        }
      }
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
