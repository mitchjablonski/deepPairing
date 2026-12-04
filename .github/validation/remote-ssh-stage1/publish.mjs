import fs from "node:fs";
import {sanitizePackageStatus, packageReasons, packageMetrics} from "./package-status.mjs";
import {productStages, productFailureReasons, sanitizeProductProof, sanitizeBannerDiagnostics} from "./product-proof.mjs";
const failure = {deepPairingQualified: false, authQualified: false};
const stages = new Set(["install-preflight", "host-prerequisites", "package-install", "target-bootstrap", "ssh-readiness",
  "xorg-preflight", "xorg-startup", "electron-dependencies", "electron-start",
  "electron-window", "electron-workbench", "remote-extension-discovery", "proof-validation", ...productStages]);
const reasons = new Set(["operation-failed", "missing-xorg-tool", "xorg-startup-failed",
  "missing-native-library", "native-dependency-check-failed", "display-unavailable",
  "sandbox-unavailable", "electron-launch-timeout", "electron-launch-failed",
  "electron-exited", "window-not-ready", "workbench-not-ready",
  "remote-probe-missing", "invalid-proof", "root-user-refused"]);
for (const reason of ["native-browser-exit", "orchestrator-verdict-missing",
  "watchdog-timeout", "orchestrator-terminated"]) reasons.add(reason);
for (const reason of packageReasons) if (reason !== "none") reasons.add(reason);
for (const reason of productFailureReasons) reasons.add(reason);
let packageStatus = sanitizePackageStatus(null);
const processResults = new Set(Array.from({length: 256}, (_, code) => "exit-status-" + code));
let processResult = "not-started-or-unrecorded";
let verdictMissing = false;
let nativeExitObserved = false;
const metrics = ["xorgReady", "nativeLibrariesResolved", "electronAppCreated",
  "electronWindowCreated", "workbenchReady", "electronExitedBeforeReady",
  "packageOriginVerified", "packageIdentityVerified", "packagedSandboxVerified",
  "remoteAttachProbeActivated", "remoteNameIsSshObserved", "remoteServerInstalled", "remoteWorkbenchAttached",
  "productInstalled", "productActivated"];
let diagnostics = Object.fromEntries(metrics.map(key => [key, false]));
let failureReason = "operation-failed";
let stage1Passed = false;
let productProof = sanitizeProductProof(null);
let bannerDiagnostics = sanitizeBannerDiagnostics(null);
const status = Number(process.argv[3]);
let failureStage = [124, 137, 143].includes(status) ? "runner-timeout" : "install-preflight";
try {
  const raw = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
  stage1Passed = raw.stage1Passed === true;
  productProof = sanitizeProductProof(raw.productProof);
  bannerDiagnostics = sanitizeBannerDiagnostics(raw.bannerDiagnostics);
  packageStatus = sanitizePackageStatus(raw);
  if (processResults.has(raw.orchestratorProcessResult)) processResult = raw.orchestratorProcessResult;
  verdictMissing = raw.orchestratorVerdictMissing === true;
  nativeExitObserved = raw.nativeBrowserExitObserved === true;
  diagnostics = Object.fromEntries(metrics.map(key => [key, raw[key] === true]));
  if (status !== 0 || raw.stage1Passed !== true) {
    if (stages.has(raw.failureStage)) failureStage = raw.failureStage;
    if (reasons.has(raw.failureReason)) failureReason = raw.failureReason;
    throw new Error();
  }
  const keys = ["stage1Passed", "remoteNameIsSsh", "remoteWorkspace", "desktopUi", "workspaceExtension"];
  if (!keys.every(key => raw[key] === true) ||
    !Object.values(productProof).every(Boolean) ||
    raw.vscodeVersion !== "1.148.0" || raw.nodeVersion !== "v22.13.0" ||
    raw.remoteSshVersion !== "0.128.0" ||
    processResult !== "exit-status-0" || verdictMissing ||
    !metrics.slice(0, 5).every(key => raw[key] === true) ||
    !metrics.slice(6).every(key => raw[key] === true) ||
    packageStatus.packageSubstage !== "complete" || packageStatus.packageReason !== "none" ||
    !packageMetrics.every(key => raw[key] === true) ||
    raw.electronExitedBeforeReady !== false) { failureStage = "proof-validation"; failureReason = "invalid-proof"; throw new Error(); }
  const sanitized = Object.fromEntries(keys.map(key => [key, true]));
  console.log(JSON.stringify({...sanitized, ...diagnostics, ...packageStatus,
    orchestratorProcessResult: processResult, orchestratorVerdictMissing: verdictMissing,
    vscodeVersion: "1.148.0",
    nodeVersion: "v22.13.0", remoteSshVersion: "0.128.0",
    productCommit: "b2a1709b0777911df8b5d54116ed31b9a5e34830", productProof,
    deepPairingQualified: true, authQualified: true}));
} catch {
  console.log(JSON.stringify({...failure, stage1Passed, failureStage, failureReason, ...diagnostics, ...packageStatus, productProof, bannerDiagnostics,
    orchestratorProcessResult: processResult, orchestratorVerdictMissing: verdictMissing,
    nativeBrowserExitObserved: nativeExitObserved}));
  process.exitCode = 1;
}
