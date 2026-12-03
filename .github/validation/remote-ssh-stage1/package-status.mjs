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
const members = new Set(["none", "code-executable", "code-cli", "sandbox-helper", "app-manifest"]);
const memberChecks = new Set(["none", "regular-file-type", "filesystem-owner", "filesystem-mode", "byte-mismatch", "read-failure", "package-owner"]);
const memberSides = new Set(["none", "installed", "archive-payload", "both", "package-database"]);
const archiveMetrics = ["packageArchiveMetadataAvailable", "packageArchiveRegularFile",
  "packageArchiveRootOwned", "packageArchiveSameType", "packageArchiveSameMode", "packageArchiveSameOwner"];
export function sanitizePackageStatus(raw) {
  return {
    packageSubstage: packageStages.has(raw?.packageSubstage) ? raw.packageSubstage : "not-started",
    packageReason: packageReasons.has(raw?.packageReason) ? raw.packageReason : raw == null ? "none" : "package-operation-failed",
    packageMember: members.has(raw?.packageMember) ? raw.packageMember : "none",
    packageMemberCheck: memberChecks.has(raw?.packageMemberCheck) ? raw.packageMemberCheck : "none",
    packageMemberSide: memberSides.has(raw?.packageMemberSide) ? raw.packageMemberSide : "none",
    ...Object.fromEntries(archiveMetrics.map(key => [key, raw?.[key] === true])),
    ...Object.fromEntries(packageMetrics.map(key => [key, raw?.[key] === true]))
  };
}
export function markPackageMember(root, member, check, side, archive = {}) {
  if (!members.has(member) || !memberChecks.has(check) || !memberSides.has(side)) throw new Error("invalid member marker");
  fs.writeFileSync(path.join(root, "package-diagnostics.json"), JSON.stringify({
    ...readPackageStatus(root), packageMember: member, packageMemberCheck: check, packageMemberSide: side,
    ...Object.fromEntries(archiveMetrics.map(key => [key, archive[key] === true]))
  }));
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
