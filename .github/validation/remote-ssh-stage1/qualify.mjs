import fs from "node:fs";
import path from "node:path";
import {createRequire} from "node:module";
import {execFileSync} from "node:child_process";
const root = process.env.STAGE1_ROOT;
const remoteVersion = process.env.REMOTE_SSH_VERSION;
if (!root || remoteVersion !== "0.128.0") process.exit(1);
fs.writeFileSync(path.join(root, "failure-stage"), "install-preflight");
const require = createRequire(path.join(root, "deps", "package.json"));
const {downloadAndUnzipVSCode} = require("@vscode/test-electron");
const {_electron} = require("playwright-core");
const vscodeVersion = "1.148.0";
const userData = path.join(root, "user-data");
const extensions = path.join(root, "extensions");
const sshConfig = path.join(root, "ssh_config");
let app;
let stopping = false;
const markStage = stage => fs.writeFileSync(path.join(root, "failure-stage"), stage);
async function stop() {
  if (stopping) return;
  stopping = true;
  try { await app?.close(); } catch {}
}
process.once("SIGTERM", () => { void stop().finally(() => process.exit(143)); });
process.once("SIGINT", () => { void stop().finally(() => process.exit(130)); });
try {
  markStage("install-preflight");
  const executable = await downloadAndUnzipVSCode({version: vscodeVersion, cachePath: path.join(root, "vscode-cache")});
  const codeRoot = path.dirname(executable);
  const product = JSON.parse(fs.readFileSync(path.join(codeRoot, "resources/app/package.json"), "utf8"));
  if (product.version !== vscodeVersion) throw new Error("version");
  const cli = path.join(codeRoot, "bin/code");
  execFileSync(cli, [
    "--user-data-dir", userData, "--extensions-dir", extensions,
    "--install-extension", "ms-vscode-remote.remote-ssh@" + remoteVersion,
    "--force"
  ], {timeout: 120000, stdio: "pipe"});
  const packages = fs.readdirSync(extensions).flatMap(name => {
    try { return [JSON.parse(fs.readFileSync(path.join(extensions, name, "package.json"), "utf8"))]; }
    catch { return []; }
  });
  const ssh = packages.filter(p => p.publisher === "ms-vscode-remote" && p.name === "remote-ssh");
  if (ssh.length !== 1 || ssh[0].version !== remoteVersion) throw new Error("extension pin");
  fs.mkdirSync(path.join(userData, "User"), {recursive: true});
  fs.writeFileSync(path.join(userData, "User/settings.json"), JSON.stringify({
    "telemetry.telemetryLevel": "off",
    "update.mode": "none",
    "extensions.autoUpdate": false,
    "extensions.autoCheckUpdates": false,
    "workbench.enableExperiments": false,
    "workbench.startupEditor": "none",
    "workbench.tips.enabled": false,
    "window.restoreWindows": "none",
    "git.enabled": false,
    "security.workspace.trust.enabled": false,
    "remote.SSH.configFile": sshConfig,
    "remote.SSH.localServerDownload": "always",
    "remote.SSH.useLocalServer": false,
    "remote.SSH.showLoginTerminal": false
  }));
  markStage("electron-start");
  app = await _electron.launch({
    executablePath: executable,
    args: [
      "--user-data-dir=" + userData, "--extensions-dir=" + extensions,
      "--folder-uri", "vscode-remote://ssh-remote+dp-smoke/home/smoke/workspace",
      "--skip-welcome", "--skip-release-notes", "--disable-telemetry",
      "--disable-updates", "--new-window"
    ],
    env: {...process.env, VSCODE_SKIP_PRELAUNCH: "1"},
    timeout: 90000
  });
  const win = await app.firstWindow({timeout: 90000});
  await win.waitForSelector(".monaco-workbench", {timeout: 90000});
  markStage("remote-extension-discovery");
  const deadline = Date.now() + 180000;
  let proof;
  while (Date.now() < deadline) {
    try {
      const raw = execFileSync("ssh", ["-F", sshConfig, "dp-smoke", "cat", "/home/smoke/stage1-proof.json"], {
        timeout: 7000, encoding: "utf8", maxBuffer: 4096, stdio: ["ignore", "pipe", "pipe"]
      });
      proof = JSON.parse(raw);
      break;
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  if (proof) markStage("proof-validation");
  const passed = proof?.stage1ProbeOnly === true &&
    proof.remoteNameIsSsh === true && proof.remoteWorkspace === true &&
    proof.desktopUi === true && proof.workspaceExtension === true &&
    proof.vscodeVersion === vscodeVersion &&
    proof.deepPairingQualified === false && proof.authQualified === false;
  const published = {
    stage1Passed: passed, stage1ProbeOnly: true,
    remoteNameIsSsh: proof?.remoteNameIsSsh === true,
    remoteWorkspace: proof?.remoteWorkspace === true,
    desktopUi: proof?.desktopUi === true,
    workspaceExtension: proof?.workspaceExtension === true,
    vscodeVersion, remoteSshVersion: remoteVersion, nodeVersion: process.version,
    deepPairingQualified: false, authQualified: false
  };
  fs.writeFileSync(path.join(root, "public-proof.json"), JSON.stringify(published));
  if (!passed) process.exitCode = 1;
} catch {
  process.exitCode = 1;
} finally {
  await stop();
}
