import fs from "node:fs";
const failure = {stage1Passed: false, deepPairingQualified: false, authQualified: false};
const stages = new Set(["install-preflight", "host-prerequisites", "target-bootstrap", "ssh-readiness",
  "xorg-preflight", "xorg-startup", "electron-dependencies", "electron-start",
  "electron-window", "electron-workbench", "remote-extension-discovery", "proof-validation"]);
const reasons = new Set(["operation-failed", "missing-xorg-tool", "xorg-startup-failed",
  "missing-native-library", "native-dependency-check-failed", "display-unavailable",
  "sandbox-unavailable", "electron-launch-timeout", "electron-launch-failed",
  "electron-exited", "window-not-ready", "workbench-not-ready",
  "remote-probe-missing", "invalid-proof", "root-user-refused"]);
const metrics = ["xorgReady", "nativeLibrariesResolved", "electronAppCreated",
  "electronWindowCreated", "workbenchReady", "electronExitedBeforeReady"];
let diagnostics = Object.fromEntries(metrics.map(key => [key, false]));
let failureReason = "operation-failed";
const status = Number(process.argv[3]);
let failureStage = [124, 137, 143].includes(status) ? "runner-timeout" : "install-preflight";
try {
  const raw = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
  diagnostics = Object.fromEntries(metrics.map(key => [key, raw[key] === true]));
  if (status !== 0 || raw.stage1Passed !== true) {
    if (stages.has(raw.failureStage)) failureStage = raw.failureStage;
    if (reasons.has(raw.failureReason)) failureReason = raw.failureReason;
    throw new Error();
  }
  const keys = ["stage1Passed", "stage1ProbeOnly", "remoteNameIsSsh", "remoteWorkspace", "desktopUi", "workspaceExtension"];
  if (!keys.every(key => raw[key] === true) ||
    raw.deepPairingQualified !== false || raw.authQualified !== false ||
    raw.vscodeVersion !== "1.148.0" || raw.nodeVersion !== "v22.13.0" ||
    raw.remoteSshVersion !== "0.128.0" ||
    !metrics.slice(0, 5).every(key => raw[key] === true) ||
    raw.electronExitedBeforeReady !== false) { failureStage = "proof-validation"; failureReason = "invalid-proof"; throw new Error(); }
  const sanitized = Object.fromEntries(keys.map(key => [key, true]));
  console.log(JSON.stringify({...sanitized, ...diagnostics, vscodeVersion: "1.148.0",
    nodeVersion: "v22.13.0", remoteSshVersion: "0.128.0",
    deepPairingQualified: false, authQualified: false}));
} catch {
  console.log(JSON.stringify({...failure, failureStage, failureReason, ...diagnostics}));
  process.exitCode = 1;
}
