import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import {execFileSync} from "node:child_process";
import {markPackage, packageMilestone} from "./package-status.mjs";
const [root, mode] = process.argv.slice(2);
const checksum = "da33c10565e17b83f93508a365222f31bba116ab5c9e7bef7f562783943fd513";
const version = "1.148.0-1795526052";
function hash(file) { return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex"); }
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
  for (const relative of ["usr/share/code/code", "usr/share/code/bin/code", "usr/share/code/chrome-sandbox", "usr/share/code/resources/app/package.json"]) {
    markPackage(root, "post-install-verify", "package-installed-payload-mismatch");
    const installed = "/" + relative;
    const original = path.join(root, "package/payload", relative);
    const info = fs.lstatSync(installed);
    if (!info.isFile() || info.isSymbolicLink() || info.uid !== 0 || info.gid !== 0 ||
      (info.mode & 0o022) !== 0 || hash(installed) !== hash(original)) throw new Error("installed-payload");
    markPackage(root, "post-install-verify", "package-owner-mismatch");
    const owner = execFileSync("dpkg-query", ["-S", installed], {encoding: "utf8", timeout: 10000}).trim();
    if (owner !== "code: " + installed) throw new Error("package-owner");
  }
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
