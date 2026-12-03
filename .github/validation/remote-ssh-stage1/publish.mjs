import fs from "node:fs";
const failure = {stage1Passed: false, deepPairingQualified: false, authQualified: false};
const stages = new Set(["install-preflight", "target-bootstrap", "ssh-readiness",
  "electron-start", "remote-extension-discovery", "proof-validation"]);
const status = Number(process.argv[3]);
let failureStage = [124, 137, 143].includes(status) ? "runner-timeout" : "install-preflight";
try {
  const raw = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
  if (status !== 0 || raw.stage1Passed !== true) {
    if (stages.has(raw.failureStage)) failureStage = raw.failureStage;
    throw new Error();
  }
  const keys = ["stage1Passed", "stage1ProbeOnly", "remoteNameIsSsh", "remoteWorkspace", "desktopUi", "workspaceExtension"];
  if (!keys.every(key => raw[key] === true) ||
    raw.deepPairingQualified !== false || raw.authQualified !== false ||
    raw.vscodeVersion !== "1.148.0" || raw.nodeVersion !== "v22.13.0" ||
    raw.remoteSshVersion !== "0.128.0") { failureStage = "proof-validation"; throw new Error(); }
  const sanitized = Object.fromEntries(keys.map(key => [key, true]));
  console.log(JSON.stringify({...sanitized, vscodeVersion: "1.148.0",
    nodeVersion: "v22.13.0", remoteSshVersion: "0.128.0",
    deepPairingQualified: false, authQualified: false}));
} catch {
  console.log(JSON.stringify({...failure, failureStage}));
  process.exitCode = 1;
}
