import fs from "node:fs";
import path from "node:path";
import {readPackageStatus} from "./package-status.mjs";
import {productStages} from "./product-proof.mjs";
const [root, code] = process.argv.slice(2);
const exit = Number(code);
if (!root || !Number.isInteger(exit) || exit < 0 || exit > 255) process.exit(1);
const processResult = "exit-status-" + exit;
const stages = new Set(["install-preflight", "host-prerequisites", "package-install", "target-bootstrap", "ssh-readiness",
  "xorg-preflight", "xorg-startup", "electron-dependencies", "electron-start",
  "electron-window", "electron-workbench", "remote-extension-discovery", "proof-validation", ...productStages]);
const metrics = ["xorgReady", "nativeLibrariesResolved", "electronAppCreated",
  "electronWindowCreated", "workbenchReady", "electronExitedBeforeReady",
  "packageOriginVerified", "packageIdentityVerified", "packagedSandboxVerified",
  "remoteAttachProbeActivated", "remoteNameIsSshObserved", "remoteServerInstalled", "remoteWorkbenchAttached",
  "productInstalled", "productActivated"];
const file = name => path.join(root, name);
function json(name) { try { return JSON.parse(fs.readFileSync(file(name), "utf8")); } catch { return null; } }
const failure = json("failure-proof.json");
const success = exit === 0 ? json("public-proof.json") : null;
const verdict = failure || success;
if (verdict) {
  fs.writeFileSync(file(failure ? "failure-proof.json" : "public-proof.json"), JSON.stringify({
    ...verdict, ...readPackageStatus(root), orchestratorProcessResult: processResult, orchestratorVerdictMissing: false
  }));
} else {
  let stage = "xorg-startup";
  try { const raw = fs.readFileSync(file("failure-stage"), "utf8"); if (stages.has(raw)) stage = raw; } catch {}
  const saved = json("milestones.json");
  const status = Object.fromEntries(metrics.map(key => [key, saved?.[key] === true]));
  status.xorgReady = fs.existsSync(file("xorg-ready"));
  const packageProof = json("package-proof.json");
  for (const key of ["packageOriginVerified", "packageIdentityVerified", "packagedSandboxVerified"]) {
    status[key] = packageProof?.[key] === true;
  }
  // Private diagnostic tail only. Never write the text, matched substring,
  // URLs, filenames, headers, command lines, or arbitrary exception messages.
  let log = "";
  try {
    const fd = fs.openSync(file("qualification.log"), "r");
    try {
      const size = fs.fstatSync(fd).size;
      const buffer = Buffer.alloc(Math.min(size, 256 * 1024));
      const count = fs.readSync(fd, buffer, 0, buffer.length, Math.max(0, size - buffer.length));
      log = buffer.subarray(0, count).toString("utf8");
    } finally { fs.closeSync(fd); }
  } catch {}
  const nativeExit = /<process did exit:|browser process exited|process exited.*(?:SIGABRT|SIGTRAP|SIGSEGV)/i.test(log);
  let reason = "orchestrator-verdict-missing";
  if (/no usable sandbox|suid sandbox|sandbox.*not.*configured|failed to move to new namespace|failed to unshare|namespace.*operation not permitted|apparmor.*(?:denied|unprivileged)/i.test(log)) reason = "sandbox-unavailable";
  else if (/error while loading shared libraries|cannot open shared object file/i.test(log)) reason = "missing-native-library";
  else if (nativeExit) reason = "native-browser-exit";
  else if (exit === 124) reason = "watchdog-timeout";
  else if (exit === 137 || exit === 143) reason = "orchestrator-terminated";
  else if (!status.xorgReady && stage === "xorg-startup") reason = "xorg-startup-failed";
  fs.writeFileSync(file("failure-proof.json"), JSON.stringify({
    stage1Passed: false, failureStage: stage, failureReason: reason, ...status,
    ...readPackageStatus(root),
    nativeBrowserExitObserved: nativeExit,
    orchestratorProcessResult: processResult, orchestratorVerdictMissing: true,
    deepPairingQualified: false, authQualified: false
  }));
}
