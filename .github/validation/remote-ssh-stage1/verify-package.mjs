import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import {execFileSync} from "node:child_process";
import {markPackage, packageMilestone, markPackageMember} from "./package-status.mjs";
const [root, mode] = process.argv.slice(2);
const checksum = "da33c10565e17b83f93508a365222f31bba116ab5c9e7bef7f562783943fd513";
const version = "1.148.0-1795526052";
function hash(file) { return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex"); }
function archiveMetadata(relative, installedInfo) {
  // Failure-only, bounded inspection of the already checksum-verified .deb.
  // No archive text, names, ownership values or modes leave this process.
  try {
    const listing = execFileSync("dpkg-deb", ["--contents", path.join(root, "package/code_1.148.0-1795526052_amd64.deb")],
      {encoding: "utf8", timeout: 20000, maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"],
        env: {...process.env, LC_ALL: "C", TAR_OPTIONS: "--numeric-owner"}});
    const marker = " ./" + relative;
    const rows = listing.split("\n").filter(line => {
      const offset = line.indexOf(marker);
      if (offset < 0) return false;
      const tail = line.slice(offset + marker.length);
      return tail === "" || tail.startsWith(" -> ");
    });
    if (rows.length !== 1) return {};
    const [mode, owner] = rows[0].trim().split(/\s+/);
    if (!/^[bcdlps-][rwxstST-]{9}$/.test(mode)) return {};
    const ownership = /^(\d+)\/(\d+)$/.exec(owner);
    if (!ownership) return {};
    const uid = Number(ownership[1]), gid = Number(ownership[2]);
    if (!Number.isSafeInteger(uid) || !Number.isSafeInteger(gid)) return {};
    let permissions = 0;
    for (let i = 0; i < 9; i++) {
      if ("rwxst".includes(mode[i + 1])) permissions |= 1 << (8 - i);
    }
    if (/[sS]/.test(mode[3])) permissions |= 0o4000;
    if (/[sS]/.test(mode[6])) permissions |= 0o2000;
    if (/[tT]/.test(mode[9])) permissions |= 0o1000;
    const rootOwned = uid === 0 && gid === 0;
    return {
      packageArchiveMetadataAvailable: true,
      packageArchiveRegularFile: mode[0] === "-",
      packageArchiveRootOwned: rootOwned,
      packageArchiveSameType: !!installedInfo && ((mode[0] === "-" && installedInfo.isFile()) ||
        (mode[0] === "l" && installedInfo.isSymbolicLink())),
      packageArchiveSameMode: !!installedInfo && (installedInfo.mode & 0o7777) === permissions,
      packageArchiveSameOwner: !!installedInfo && installedInfo.uid === uid && installedInfo.gid === gid
    };
  } catch { return {}; }
}
function memberRead(alias, side, read) {
  try { return read(); }
  catch {
    markPackageMember(root, alias, "read-failure", side);
    throw new Error("package-member-read");
  }
}
function memberFailure(alias, check, side, relative, info) {
  markPackageMember(root, alias, check, side);
  // Persist the primary explanation before optional archive inspection.
  markPackageMember(root, alias, check, side, archiveMetadata(relative, info));
  throw new Error("installed-payload");
}
function sources() {
  const files = ["/etc/apt/sources.list"];
  for (const name of fs.readdirSync("/etc/apt/sources.list.d").sort()) {
    if (/\.(?:list|sources)$/.test(name)) files.push(path.join("/etc/apt/sources.list.d", name));
  }
  return Object.fromEntries(files.filter(file => fs.existsSync(file)).map(file => [file, hash(file)]));
}
if (!root || !["before", "after"].includes(mode) || process.geteuid?.() === 0) process.exit(1);
if (mode === "before") {
  fs.writeFileSync(path.join(root, "package/sources-before.json"), JSON.stringify(sources()));
} else {
  markPackage(root, "post-install-verify", "package-apt-sources-changed");
  const before = JSON.parse(fs.readFileSync(path.join(root, "package/sources-before.json"), "utf8"));
  if (JSON.stringify(sources()) !== JSON.stringify(before)) throw new Error("apt-source-change");
  packageMilestone(root, "packageSourcesUnchanged");
  markPackage(root, "post-install-verify", "package-installed-identity-mismatch");
  const query = field => execFileSync("dpkg-query", ["-W", "-f=" + field, "code"], {encoding: "utf8", timeout: 10000});
  if (query("${Status}") !== "install ok installed" || query("${Package}") !== "code" ||
    query("${Version}") !== version || query("${Architecture}") !== "amd64") throw new Error("package-identity");
  packageMilestone(root, "packageIdentityVerified");
  markPackage(root, "post-install-verify", "package-checksum-mismatch");
  if (hash(path.join(root, "package/code_1.148.0-1795526052_amd64.deb")) !== checksum) throw new Error("package-checksum");
  markPackage(root, "post-install-verify", "package-helper-permissions");
  const helper = fs.lstatSync("/usr/share/code/chrome-sandbox");
  // Verify installer-provided state; never chown/chmod or rewrite the helper.
  if (!helper.isFile() || helper.isSymbolicLink() || helper.uid !== 0 || helper.gid !== 0 ||
    (helper.mode & 0o7777) !== 0o4755) throw new Error("packaged-helper-permissions");
  const members = [
    ["code-executable", "usr/share/code/code"], ["code-cli", "usr/share/code/bin/code"],
    ["sandbox-helper", "usr/share/code/chrome-sandbox"], ["app-manifest", "usr/share/code/resources/app/package.json"]
  ];
  // This verifier and the later desktop launcher use the same non-root job
  // account. Root-group write on the root-owned CLI or manifest cannot grant that account
  // write access when its real/effective/supplementary groups all exclude 0.
  // Missing POSIX credential APIs keep the original stricter mode predicate.
  const outsideRootGroup = ["getuid", "geteuid", "getgid", "getegid", "getgroups"]
    .every(name => typeof process[name] === "function") &&
    process.getuid() !== 0 && process.geteuid() !== 0 &&
    process.getgid() !== 0 && process.getegid() !== 0 &&
    !process.getgroups().includes(0);
  for (const [alias, relative] of members) {
    markPackage(root, "post-install-verify", "package-installed-payload-mismatch");
    const installed = "/" + relative;
    const original = path.join(root, "package/payload", relative);
    markPackageMember(root, alias, "none", "none");
    const info = memberRead(alias, "installed", () => fs.lstatSync(installed));
    if (!info.isFile() || info.isSymbolicLink()) memberFailure(alias, "regular-file-type", "installed", relative, info);
    if (info.uid !== 0 || info.gid !== 0) memberFailure(alias, "filesystem-owner", "installed", relative, info);
    const isCliOrManifest = alias === "code-cli" || alias === "app-manifest";
    const forbiddenWriteBits = isCliOrManifest && outsideRootGroup ? 0o002 : 0o022;
    if ((info.mode & forbiddenWriteBits) !== 0) memberFailure(alias, "filesystem-mode", "installed", relative, info);
    const installedHash = memberRead(alias, "installed", () => hash(installed));
    const originalHash = memberRead(alias, "archive-payload", () => hash(original));
    if (installedHash !== originalHash) memberFailure(alias, "byte-mismatch", "both", relative, info);
    markPackage(root, "post-install-verify", "package-owner-mismatch");
    const owner = memberRead(alias, "package-database", () =>
      execFileSync("dpkg-query", ["-S", installed], {encoding: "utf8", timeout: 10000}).trim());
    if (owner !== "code: " + installed) memberFailure(alias, "package-owner", "package-database", relative, info);
  }
  markPackageMember(root, "none", "none", "none");
  packageMilestone(root, "packagePayloadVerified");
  packageMilestone(root, "packagedSandboxVerified");
  markPackage(root, "post-install-verify", "package-product-version-mismatch");
  const app = JSON.parse(fs.readFileSync("/usr/share/code/resources/app/package.json", "utf8"));
  if (app.version !== "1.148.0") throw new Error("product-version");
  fs.writeFileSync(path.join(root, "package-proof.json"), JSON.stringify({
    version, packageOriginVerified: true, packageIdentityVerified: true,
    packagedSandboxVerified: true
  }));
}
