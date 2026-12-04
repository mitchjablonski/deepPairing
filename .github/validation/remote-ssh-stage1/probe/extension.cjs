const vscode = require("vscode");
const fs = require("node:fs");
exports.activate = function (context) {
  const folders = vscode.workspace.workspaceFolders || [];
  const remote = vscode.env.remoteName === "ssh-remote";
  // Remote extension hosts can receive a file: URI for the remote filesystem.
  const workspace = folders.length === 1 &&
    ["file", "vscode-remote"].includes(folders[0].uri.scheme) &&
    folders[0].uri.path === "/home/smoke/workspace" &&
    fs.statSync(folders[0].uri.path, {throwIfNoEntry: false})?.isDirectory() === true;
  const self = vscode.extensions.getExtension("dp.remote-ssh-probe");
  const proof = {
    stage1ProbeOnly: true,
    remoteNameIsSsh: remote,
    remoteWorkspace: workspace,
    desktopUi: vscode.env.uiKind === vscode.UIKind.Desktop,
    workspaceExtension: self?.extensionKind === vscode.ExtensionKind.Workspace,
    vscodeVersion: vscode.version,
    deepPairingQualified: false,
    authQualified: false
  };
  // Fixed owned path. No paths, authorities, credentials or error details emitted.
  fs.writeFileSync("/home/smoke/stage1-proof.json", JSON.stringify(proof), {mode: 0o600});
  if (!remote || !workspace || !proof.desktopUi || !proof.workspaceExtension) return;
  let disposed = false;
  context.subscriptions.push({dispose() { disposed = true; }});
  void (async () => {
    const deadline = Date.now() + 75000;
    while (!disposed && Date.now() < deadline) {
      if (fs.existsSync("/home/smoke/stage2/activate-product")) {
        const ext = vscode.extensions.getExtension("dp-validation.deeppairing-vscode");
        if (ext?.packageJSON.version === "0.0.1" && ext.extensionKind === vscode.ExtensionKind.Workspace &&
            fs.realpathSync(ext.extensionPath).startsWith("/home/smoke/.vscode-server/extensions/")) {
          await ext.activate();
          if (!ext.isActive) return;
          await vscode.commands.executeCommand("deeppairing.openCompanion");
          fs.writeFileSync("/home/smoke/stage2/product-activated.json", JSON.stringify({
            remoteExtension: true, productActive: true, productOpened: true,
          }), {mode: 0o600});
          return;
        }
      }
      await new Promise(resolve => setTimeout(resolve, 500));
    }
  })().catch(() => {});
};
