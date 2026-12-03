const vscode = require("vscode");
const fs = require("node:fs");
const path = require("node:path");
exports.activate = function(context) {
  const root = process.env.STAGE1_ROOT;
  if (!root) return;
  let disposed = false;
  context.subscriptions.push({dispose() { disposed = true; }});
  void (async () => {
    const deadline = Date.now() + 180000;
    while (!disposed && Date.now() < deadline) {
      const folders = vscode.workspace.workspaceFolders || [];
      const remote = vscode.env.remoteName === "ssh-remote";
      const self = vscode.extensions.getExtension("dp.remote-attach-probe");
      let remoteDirectoryReachable = false;
      if (remote && folders.length === 1 && folders[0].uri.scheme === "vscode-remote" &&
        folders[0].uri.path === "/home/smoke/workspace") {
        try {
          const info = await Promise.race([
            vscode.workspace.fs.stat(folders[0].uri),
            new Promise((_, reject) => setTimeout(() => reject(new Error()), 3000))
          ]);
          remoteDirectoryReachable = (info.type & vscode.FileType.Directory) !== 0;
        } catch {}
      }
      const localDesktop = vscode.env.uiKind === vscode.UIKind.Desktop &&
        self?.extensionKind === vscode.ExtensionKind.UI;
      fs.writeFileSync(path.join(root, "remote-attach.json"), JSON.stringify({
        attachProbeActivated: true, remoteNameIsSsh: remote,
        remoteWorkbenchAttached: localDesktop && remote && remoteDirectoryReachable
      }), {mode: 0o600});
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
  })().catch(() => {});
};
