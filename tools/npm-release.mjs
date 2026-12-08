#!/usr/bin/env node
/**
 * #681: checks for the npm publish workflow (.github/workflows/publish.yml).
 * Dependency-free, so the privileged publish job can run it without installing
 * anything from the repo.
 *
 *   node tools/npm-release.mjs verify   <dir> <version>   inspect the packed tarballs, write <dir>/release.json
 *   node tools/npm-release.mjs digests  <dir>             recheck the tarballs against release.json
 *   node tools/npm-release.mjs plan     <dir>             read-only registry preflight; prints the names to publish
 *   node tools/npm-release.mjs visible  <dir> <name>      wait until <name>@version is on npm with the expected integrity
 *   node tools/npm-release.mjs final    <dir>             all three versions match, and latest points at them
 *
 * Every command exits non-zero with a reason when something is off. Nothing
 * here writes to the registry: `npm publish` in the workflow is the only write.
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

/** Publish order: each package depends on the one before it. */
export const PACKAGES = [
  { name: "@deeppairing/shared", file: "deeppairing-shared", entries: ["dist/index.js"], pin: null },
  {
    name: "@deeppairing/mcp-server",
    file: "deeppairing-mcp-server",
    entries: ["dist/standalone.js", "dist/cli/init.js", "dist/daemon/index.js", "dist/web/index.html", "README.md"],
    pin: "@deeppairing/shared",
  },
  { name: "deeppairing", file: "deeppairing", entries: ["bin/deeppairing.js"], pin: "@deeppairing/mcp-server" },
];

const REGISTRY = "https://registry.npmjs.org";

export function fail(message) {
  const err = new Error(message);
  err.releaseCheck = true;
  throw err;
}

/** Strict x.y.z comparison; anything else is not a release version here. */
export function compareVersions(a, b) {
  const parse = (v) => {
    const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(v);
    if (!m) fail(`not a plain x.y.z version: ${v}`);
    return m.slice(1).map(Number);
  };
  const [x, y] = [parse(a), parse(b)];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}

function integrityOf(buf) {
  return `sha512-${createHash("sha512").update(buf).digest("base64")}`;
}

function readTarball(tgz) {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "dp-release-"));
  execFileSync("tar", ["-xzf", tgz, "-C", out]);
  const root = path.join(out, "package");
  return {
    manifest: JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")),
    has: (rel) => fs.existsSync(path.join(root, rel)),
  };
}

/** Inspect the three packed tarballs and record what the live job must publish. */
export function verify(dir, version) {
  const release = { version, packages: [] };
  for (const pkg of PACKAGES) {
    const file = `${pkg.file}-${version}.tgz`;
    const tgz = path.join(dir, file);
    if (!fs.existsSync(tgz)) fail(`missing tarball ${file}`);
    const { manifest, has } = readTarball(tgz);
    if (manifest.name !== pkg.name) fail(`${file} is named ${manifest.name}, want ${pkg.name}`);
    if (manifest.version !== version) fail(`${file} is version ${manifest.version}, want ${version}`);
    for (const entry of pkg.entries) if (!has(entry)) fail(`${file} is missing ${entry}`);
    for (const [dep, range] of Object.entries(manifest.dependencies ?? {})) {
      if (String(range).startsWith("workspace:")) fail(`${file} still has ${dep}@${range}`);
    }
    if (pkg.pin && manifest.dependencies?.[pkg.pin] !== version) {
      fail(`${file} depends on ${pkg.pin}@${manifest.dependencies?.[pkg.pin]}, want exactly ${version}`);
    }
    const buf = fs.readFileSync(tgz);
    release.packages.push({
      name: pkg.name,
      file,
      sha256: createHash("sha256").update(buf).digest("hex"),
      integrity: integrityOf(buf),
    });
  }
  fs.writeFileSync(path.join(dir, "release.json"), `${JSON.stringify(release, null, 2)}\n`);
  return release;
}

export function loadRelease(dir) {
  const release = JSON.parse(fs.readFileSync(path.join(dir, "release.json"), "utf8"));
  if (release.packages?.map((p) => p.name).join() !== PACKAGES.map((p) => p.name).join()) {
    fail("release.json does not list the three packages in publish order");
  }
  return release;
}

/** The live job's check that the artifact it downloaded is the one that was verified. */
export function digests(dir) {
  const release = loadRelease(dir);
  for (const p of release.packages) {
    const buf = fs.readFileSync(path.join(dir, p.file));
    if (createHash("sha256").update(buf).digest("hex") !== p.sha256) fail(`${p.file} sha256 changed since verify`);
    if (integrityOf(buf) !== p.integrity) fail(`${p.file} integrity changed since verify`);
  }
  return release;
}

/**
 * One registry read. Returns the parsed JSON, or null for a 404. Any other
 * status or a network failure throws: an unreachable registry must never be
 * read as "not published yet".
 */
export async function registryGet(urlPath, fetchImpl = fetch, signal = undefined) {
  let res;
  try {
    res = await fetchImpl(`${REGISTRY}${urlPath}`, {
      headers: { accept: "application/vnd.npm.install-v1+json", "cache-control": "no-cache" },
      ...(signal ? { signal } : {}),
    });
  } catch (err) {
    fail(`registry unreachable for ${urlPath}: ${err.message}`);
  }
  if (res.status === 404) return null;
  if (!res.ok) fail(`registry returned ${res.status} for ${urlPath}`);
  let body;
  try {
    body = await res.json();
  } catch (err) {
    fail(`registry sent unreadable JSON for ${urlPath}: ${err.message}`);
  }
  // Only a 404 means absent; a 200 must carry a document.
  if (body === null || typeof body !== "object" || Array.isArray(body)) fail(`registry sent an empty or malformed document for ${urlPath}`);
  return body;
}

const enc = (name) => name.replace("/", "%2F");

/**
 * What the registry has for one package: the version's integrity (or null) and
 * latest (or null), from the package document. (The dist-tags endpoint answers
 * 401, not 404, for a package that has never been published.) A malformed
 * document, or a listed version without integrity, fails rather than reading
 * as "absent".
 */
export async function registryState(name, version, fetchImpl = fetch, signal = undefined) {
  const doc = await registryGet(`/${enc(name)}`, fetchImpl, signal);
  if (doc === null) return { integrity: null, latest: null };
  const isObj = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
  if (!isObj(doc) || !isObj(doc.versions) || !isObj(doc["dist-tags"])) fail(`registry document for ${name} is malformed`);
  const latest = doc["dist-tags"].latest ?? null;
  if (latest !== null && typeof latest !== "string") fail(`registry latest tag for ${name} is malformed`);
  const entry = doc.versions[version];
  if (entry === undefined) return { integrity: null, latest };
  const integrity = entry?.dist?.integrity;
  if (typeof integrity !== "string" || !integrity.startsWith("sha512-")) fail(`${name}@${version} is on npm without a usable integrity`);
  return { integrity, latest };
}

/**
 * Decide, before any write, which packages to publish. A version already on
 * npm is skipped only when its integrity matches this artifact; a different
 * tarball under the same version, or a newer latest, stops the release.
 */
export async function plan(dir, fetchImpl = fetch) {
  const release = loadRelease(dir);
  const toPublish = [];
  for (const p of release.packages) {
    const state = await registryState(p.name, release.version, fetchImpl);
    if (state.latest && compareVersions(state.latest, release.version) > 0) {
      fail(`${p.name} latest is ${state.latest}, newer than ${release.version}`);
    }
    if (state.integrity === null) toPublish.push(p.name);
    else if (state.integrity !== p.integrity) fail(`${p.name}@${release.version} is on npm with a different tarball`);
    else if (state.latest !== release.version) {
      // Already published, so it would be skipped, and nothing here can move the tag.
      fail(`${p.name}@${release.version} is published but latest is ${state.latest}; fix the tag by hand first`);
    }
  }
  return toPublish;
}

/**
 * Wait until <name>@version is on npm with the expected integrity and is latest,
 * for at most `deadlineMs` of monotonic time (default 20 minutes), counting the
 * registry requests as well as the pauses: each request is aborted when the
 * deadline passes. A never-published name first shows a 0.0.0-stage placeholder,
 * and the v0.1.82 server package took about 8 minutes to appear.
 */
export async function visible(dir, name, fetchImpl = fetch, { deadlineMs = 20 * 60_000, delayMs = 10_000, now = () => performance.now() } = {}) {
  const release = loadRelease(dir);
  const p = release.packages.find((x) => x.name === name) ?? fail(`unknown package ${name}`);
  const end = now() + deadlineMs;
  let last = { integrity: null, latest: null };
  let lastError = null;
  while (now() < end) {
    // A plain (referenced) timer, unlike AbortSignal.timeout, keeps the process
    // alive until the deadline fires.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(1, end - now()));
    try {
      last = await registryState(name, release.version, fetchImpl, controller.signal);
      lastError = null;
    } catch (err) {
      // A request cut off by the deadline ends the wait below; other errors stop now.
      if (!controller.signal.aborted) throw err;
      lastError = err;
      break;
    } finally {
      clearTimeout(timer);
    }
    if (last.integrity !== null && last.integrity !== p.integrity) fail(`${name}@${release.version} is on npm with a different tarball`);
    // A response that finished after the deadline does not count, even if it matches.
    if (now() >= end) break;
    if (last.integrity === p.integrity && last.latest === release.version) return;
    const pause = Math.min(delayMs, end - now());
    if (pause <= 0) break;
    await new Promise((r) => setTimeout(r, pause));
  }
  fail(
    `${name}@${release.version} not visible as latest with the expected integrity within ${deadlineMs / 1000}s ` +
      `(integrity ${last.integrity ? "matches" : "missing"}, latest ${last.latest}${lastError ? "; last request timed out" : ""})`,
  );
}

export async function final(dir, fetchImpl = fetch) {
  const release = loadRelease(dir);
  for (const p of release.packages) {
    const state = await registryState(p.name, release.version, fetchImpl);
    if (state.integrity !== p.integrity) fail(`${p.name}@${release.version} integrity on npm does not match`);
    if (state.latest !== release.version) fail(`${p.name} latest is ${state.latest}, want ${release.version}`);
  }
}

async function main([cmd, dir, arg]) {
  if (!dir) fail("usage: npm-release.mjs <verify|digests|plan|visible|final> <dir> [version|name]");
  if (cmd === "verify") {
    console.log(JSON.stringify(verify(dir, arg ?? fail("verify needs a version")), null, 2));
  } else if (cmd === "digests") {
    digests(dir);
    console.log("digests match release.json");
  } else if (cmd === "plan") {
    console.log((await plan(dir)).join("\n"));
  } else if (cmd === "visible") {
    await visible(dir, arg ?? fail("visible needs a package name"));
    console.log(`${arg} is visible`);
  } else if (cmd === "final") {
    await final(dir);
    console.log("all three versions match and latest points at them");
  } else {
    fail(`unknown command ${cmd}`);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(`::error::${err.message}`);
    process.exit(1);
  });
}
