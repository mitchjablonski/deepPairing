import fs from "node:fs";
import path from "node:path";
import {createRequire} from "node:module";
import {execFileSync} from "node:child_process";
import {readPackageStatus} from "./package-status.mjs";
import {copyProduct, installProduct, requestActivation, waitForProduct} from "./install-product.mjs";
import {prepareProduct, exerciseProduct, stopProduct} from "./product-exercise.mjs";
import {productFailureReasons, sanitizeProductProof, sanitizeBannerDiagnostics} from "./product-proof.mjs";
const root = process.env.STAGE1_ROOT;
const remoteVersion = process.env.REMOTE_SSH_VERSION;
if (!root || remoteVersion !== "0.128.0") process.exit(1);
fs.writeFileSync(path.join(root, "failure-stage"), "install-preflight");
const require = createRequire(path.join(root, "deps", "package.json"));
const {_electron} = require("playwright-core");
const vscodeVersion = "1.148.0";
const userData = path.join(root, "user-data");
const extensions = path.join(root, "extensions");
const sshConfig = path.join(root, "ssh_config");
let app;
let controller;
let stopping = false;
let stage = "install-preflight";
let stage1Passed = false;
const status = {
  xorgReady: fs.existsSync(path.join(root, "xorg-ready")),
  packageOriginVerified: false, packageIdentityVerified: false,
  packagedSandboxVerified: false,
  nativeLibrariesResolved: false, electronAppCreated: false,
  remoteAttachProbeActivated: false, remoteNameIsSshObserved: false,
  remoteServerInstalled: false, remoteWorkbenchAttached: false,
  electronWindowCreated: false, workbenchReady: false, electronExitedBeforeReady: false,
  productInstalled: false, productActivated: false,
};
const markStage = value => {
  stage = value;
  fs.writeFileSync(path.join(root, "milestones.json"), JSON.stringify(status));
  fs.writeFileSync(path.join(root, "failure-stage"), value);
};
function classify(error) {
  // Inspect private launch diagnostics only to choose fixed public codes.
  const detail = error instanceof Error ? error.message : "";
  if (productFailureReasons.has(detail)) return detail;
  if (/error while loading shared libraries|cannot open shared object|missing native library/i.test(detail)) return "missing-native-library";
  if (/no usable sandbox|suid sandbox|sandbox.*not.*configured|running as root.*no-sandbox|operation not permitted.*sandbox|failed to move to new namespace|failed to unshare|namespace.*operation not permitted/i.test(detail)) return "sandbox-unavailable";
  if (/missing X server|cannot open display|failed to open.*display|DISPLAY.*not set/i.test(detail)) return "display-unavailable";
  if (detail === "root-user-refused") return "root-user-refused";
  if (stage === "electron-window") return status.electronExitedBeforeReady ? "electron-exited" : "window-not-ready";
  if (stage === "electron-workbench") return status.electronExitedBeforeReady ? "electron-exited" : "workbench-not-ready";
  if (stage === "electron-start") return /timeout|timed out/i.test(detail) ? "electron-launch-timeout" : "electron-launch-failed";
  if (stage === "electron-dependencies") return "native-dependency-check-failed";
  if (stage === "remote-extension-discovery") return "remote-probe-missing";
  if (stage === "proof-validation") return "invalid-proof";
  return "operation-failed";
}
async function stop() {
  if (stopping) return;
  stopping = true;
  try { if (controller) await stopProduct(controller); } catch {}
  try { await app?.close(); } catch {}
}
process.once("SIGTERM", () => { void stop().finally(() => process.exit(143)); });
process.once("SIGINT", () => { void stop().finally(() => process.exit(130)); });
try {
  markStage("install-preflight");
  if (process.geteuid?.() === 0) throw new Error("root-user-refused");
  const provenance = JSON.parse(fs.readFileSync(path.join(root, "package-proof.json"), "utf8"));
  if (provenance.version !== "1.148.0-1795526052" ||
    provenance.packageOriginVerified !== true || provenance.packageIdentityVerified !== true ||
    provenance.packagedSandboxVerified !== true) throw new Error("package-verification");
  status.packageOriginVerified = true;
  status.packageIdentityVerified = true;
  status.packagedSandboxVerified = true;
  const executable = "/usr/share/code/code";
  const codeRoot = path.dirname(executable);
  const productInfo = JSON.parse(fs.readFileSync(path.join(codeRoot, "resources/app/product.json"), "utf8"));
  if (!/^[a-f0-9]{40}$/.test(productInfo.commit)) throw new Error("product commit");
  const product = JSON.parse(fs.readFileSync(path.join(codeRoot, "resources/app/package.json"), "utf8"));
  if (product.version !== vscodeVersion) throw new Error("version");
  markStage("electron-dependencies");
  const libraries = execFileSync("ldd", [executable], {timeout: 10000, encoding: "utf8", maxBuffer: 65536, stdio: ["ignore", "pipe", "pipe"]});
  if (/not found/.test(libraries)) throw new Error("missing native library");
  status.nativeLibrariesResolved = true;
  markStage("install-preflight");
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
    "remote.SSH.remotePlatform": {"dp-smoke": "linux"},
    "remote.SSH.localServerDownload": "always",
    "remote.SSH.useLocalServer": false,
    "remote.SSH.showLoginTerminal": false
  }));
  markStage("electron-start");
  const launchOptions = {
    executablePath: executable,
    args: [
      "--user-data-dir=" + userData, "--extensions-dir=" + extensions,
      "--extensionDevelopmentPath=" + path.join(process.env.STAGE1_PACKET, "attach-probe"),
      "--folder-uri", "vscode-remote://ssh-remote+dp-smoke/home/smoke/workspace",
      "--skip-welcome", "--skip-release-notes", "--disable-telemetry",
      "--disable-updates", "--disable-gpu", "--new-window"
    ],
    env: {...process.env, VSCODE_SKIP_PRELAUNCH: "1"},
    timeout: 90000
  };
  app = await _electron.launch(launchOptions);
  status.electronAppCreated = true;
  app.process().once("exit", () => {
    if (!status.workbenchReady) status.electronExitedBeforeReady = true;
  });
  markStage("electron-window");
  const win = await app.firstWindow({timeout: 90000});
  status.electronWindowCreated = true;
  markStage("electron-workbench");
  await win.waitForSelector(".monaco-workbench", {timeout: 90000});
  status.workbenchReady = true;
  markStage("remote-extension-discovery");
  const deadline = Date.now() + 180000;
  let nextServerCheck = 0;
  let proof;
  while (Date.now() < deadline) {
    try {
      const attach = JSON.parse(fs.readFileSync(path.join(root, "remote-attach.json"), "utf8"));
      status.remoteAttachProbeActivated ||= attach.attachProbeActivated === true;
      status.remoteNameIsSshObserved ||= attach.remoteNameIsSsh === true;
      status.remoteWorkbenchAttached ||= attach.remoteWorkbenchAttached === true;
    } catch {}
    if (!status.remoteServerInstalled && Date.now() >= nextServerCheck) {
      nextServerCheck = Date.now() + 10000;
      try {
        // Fixed owned HOME; only the verified desktop commit supplies a path component.
        const bases = ["/home/smoke/.vscode-server/bin/" + productInfo.commit,
          "/home/smoke/.vscode-server/cli/servers/Stable-" + productInfo.commit + "/server"];
        const command = bases.map(base => "(test -x " + base + "/bin/code-server && test -f " + base + "/product.json)").join(" || ");
        execFileSync("ssh", ["-F", sshConfig, "dp-smoke", command], {timeout: 7000, stdio: "pipe"});
        status.remoteServerInstalled = true;
      } catch {}
    }
    markStage("remote-extension-discovery");
    try {
      const raw = execFileSync("ssh", ["-F", sshConfig, "dp-smoke", "cat", "/home/smoke/stage1-proof.json"], {
        timeout: 7000, encoding: "utf8", maxBuffer: 4096, stdio: ["ignore", "pipe", "pipe"]
      });
      proof = JSON.parse(raw);
      if (status.remoteAttachProbeActivated && status.remoteNameIsSshObserved &&
        status.remoteServerInstalled && status.remoteWorkbenchAttached) break;
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  if (proof) markStage("proof-validation");
  stage1Passed = proof?.stage1ProbeOnly === true &&
    status.remoteAttachProbeActivated && status.remoteNameIsSshObserved &&
    status.remoteServerInstalled && status.remoteWorkbenchAttached &&
    proof.remoteNameIsSsh === true && proof.remoteWorkspace === true &&
    proof.desktopUi === true && proof.workspaceExtension === true &&
    proof.vscodeVersion === vscodeVersion &&
    proof.deepPairingQualified === false && proof.authQualified === false;
  if (!stage1Passed) throw new Error("proof");

  markStage("product-install");
  try { copyProduct(sshConfig); } catch { throw new Error("product-copy-failed"); }
  installProduct(sshConfig, productInfo.commit);
  status.productInstalled = true;

  markStage("product-activate");
  await app.close();
  app = await _electron.launch(launchOptions);
  const productWindow = await app.firstWindow({timeout: 60000});
  await productWindow.waitForSelector(".monaco-workbench", {timeout: 45000});
  controller = await prepareProduct({win: productWindow, sshConfig, root});
  requestActivation(sshConfig);
  await waitForProduct(sshConfig);
  status.productActivated = true;

  markStage("product-readonly");
  const productProof = sanitizeProductProof(await exerciseProduct({win: productWindow, sshConfig, root, controller}));
  const published = {
    ...readPackageStatus(root),
    ...status,
    stage1Passed,
    remoteNameIsSsh: proof?.remoteNameIsSsh === true,
    remoteWorkspace: proof?.remoteWorkspace === true,
    desktopUi: proof?.desktopUi === true,
    workspaceExtension: proof?.workspaceExtension === true,
    vscodeVersion, remoteSshVersion: remoteVersion, nodeVersion: process.version,
    productProof,
  };
  fs.writeFileSync(path.join(root, "public-proof.json"), JSON.stringify(published));
} catch (error) {
  fs.writeFileSync(path.join(root, "failure-proof.json"), JSON.stringify({
    stage1Passed,
    failureStage: stage, failureReason: classify(error), ...status,
    productProof: sanitizeProductProof(error?.productProof),
    bannerDiagnostics: sanitizeBannerDiagnostics(error?.bannerDiagnostics),
    ...readPackageStatus(root),
    deepPairingQualified: false, authQualified: false
  }));
  process.exitCode = 1;
} finally {
  await stop();
}
