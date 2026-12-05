const vscode = require('vscode');
const fs = require('node:fs');
const path = require('node:path');
exports.activate = function (context) {
  const root = process.env.WSL1_WINDOW_ROOT;
  if (!root) return;
  const expected = JSON.parse(fs.readFileSync(path.join(root, 'expected.json'), 'utf8'));
  let disposed = false;
  context.subscriptions.push({ dispose() { disposed = true; } });
  void (async () => {
    const deadline = Date.now() + 300000;
    while (!disposed && Date.now() < deadline) {
      const folders = vscode.workspace.workspaceFolders || [];
      const uri = folders.length === 1 ? folders[0].uri : undefined;
      const desktopUi = vscode.env.uiKind === vscode.UIKind.Desktop &&
        vscode.extensions.getExtension('dp.wsl1-window-probe')?.extensionKind === vscode.ExtensionKind.UI;
      const remoteWsl = vscode.env.remoteName === 'wsl';
      const exactFolder = uri?.scheme === 'vscode-remote' &&
        uri.authority === expected.authority && uri.path === expected.path;
      let sentinelRead = false;
      if (desktopUi && remoteWsl && exactFolder) {
        try {
          const bytes = await Promise.race([
            vscode.workspace.fs.readFile(vscode.Uri.joinPath(uri, 'sentinel.txt')),
            new Promise((_, reject) => setTimeout(() => reject(new Error('read timeout')), 5000))
          ]);
          sentinelRead = Buffer.from(bytes).toString('utf8') === expected.sentinel;
        } catch {}
      }
      if (desktopUi && remoteWsl && exactFolder && sentinelRead) {
        // Publish a single complete witness. Replacing a file the Windows
        // reader has open can fail while the extension is polling.
        const proof = { stage: 'wsl1-window', codeVersion: vscode.version,
          desktopUi, remoteWsl, exactFolder, sentinelRead, connected: true };
        const temporary = path.join(root, 'window-proof.tmp');
        fs.writeFileSync(temporary, JSON.stringify(proof));
        fs.renameSync(temporary, path.join(root, 'window-proof.json'));
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
  })().catch(() => {});
};
