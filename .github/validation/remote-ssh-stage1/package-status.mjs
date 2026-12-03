import fs from "node:fs";
import path from "node:path";
import {fileURLToPath} from "node:url";
export const packageStages = new Set(["not-started", "pre-admission", "download", "checksum-manifest",
  "payload", "apt", "post-install-verify", "complete"]);
export const packageReasons = new Set(["none", "package-operation-failed", "package-root-user",
  "package-architecture", "package-existing-code", "package-existing-repository",
  "package-download-failed", "package-checksum-mismatch", "package-manifest-mismatch",
  "package-payload-extraction-failed", "package-source-snapshot-failed", "package-apt-options-failed",
  "package-apt-failed", "package-apt-sources-changed", "package-installed-identity-mismatch",
  "package-installed-payload-mismatch", "package-owner-mismatch",
  "package-helper-permissions", "package-product-version-mismatch"]);
export const packageMetrics = ["packageAdmissionPassed", "packageDownloadCompleted",
  "packageChecksumVerified", "packageManifestVerified", "packagePayloadExtracted",
  "packageAptCompleted", "packageSourcesUnchanged", "packageIdentityVerified",
  "packagePayloadVerified", "packagedSandboxVerified", "packageOriginVerified"];
export function sanitizePackageStatus(raw) {
  return {
    packageSubstage: packageStages.has(raw?.packageSubstage) ? raw.packageSubstage : "not-started",
    packageReason: packageReasons.has(raw?.packageReason) ? raw.packageReason : raw == null ? "none" : "package-operation-failed",
    ...Object.fromEntries(packageMetrics.map(key => [key, raw?.[key] === true]))
  };
}
export function readPackageStatus(root) {
  try { return sanitizePackageStatus(JSON.parse(fs.readFileSync(path.join(root, "package-diagnostics.json"), "utf8"))); }
  catch { return sanitizePackageStatus(null); }
}
export function markPackage(root, stage, reason) {
  if (!packageStages.has(stage) || !packageReasons.has(reason)) throw new Error("invalid package marker");
  fs.writeFileSync(path.join(root, "package-diagnostics.json"), JSON.stringify({
    ...readPackageStatus(root), packageSubstage: stage, packageReason: reason
  }));
}
export function packageMilestone(root, name) {
  if (!packageMetrics.includes(name)) throw new Error("invalid package milestone");
  fs.writeFileSync(path.join(root, "package-diagnostics.json"), JSON.stringify({
    ...readPackageStatus(root), [name]: true
  }));
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [root, action, first, second] = process.argv.slice(2);
  if (!root) process.exit(1);
  if (action === "mark") markPackage(root, first, second);
  else if (action === "milestone") packageMilestone(root, first);
  else if (action === "failure") {
    const status = readPackageStatus(root);
    console.log(JSON.stringify({stage1Passed: false, failureStage: "package-install",
      failureReason: status.packageReason, ...status,
      deepPairingQualified: false, authQualified: false}));
  } else process.exit(1);
}
