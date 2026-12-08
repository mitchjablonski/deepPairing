/**
 * #681: the npm publish workflow's checks (tools/npm-release.mjs). A fake
 * registry stands in for npm; real tarballs are built with tar.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const toolPath = path.resolve(here, "../../../../tools/npm-release.mjs");
const tool = await import(pathToFileURL(toolPath).href);
const workflow = fs.readFileSync(path.resolve(here, "../../../../.github/workflows/publish.yml"), "utf8");

const V = "0.1.82";

function pack(dir: string, file: string, manifest: Record<string, unknown>, files: string[]): void {
  const src = fs.mkdtempSync(path.join(os.tmpdir(), "dp-pkg-"));
  fs.mkdirSync(path.join(src, "package"), { recursive: true });
  fs.writeFileSync(path.join(src, "package", "package.json"), JSON.stringify(manifest));
  for (const f of files) {
    fs.mkdirSync(path.dirname(path.join(src, "package", f)), { recursive: true });
    fs.writeFileSync(path.join(src, "package", f), "x");
  }
  execFileSync("tar", ["-czf", path.join(dir, `${file}-${V}.tgz`), "-C", src, "package"]);
}

function goodRelease(dir: string, overrides: { wrapperPin?: string } = {}): void {
  pack(dir, "deeppairing-shared", { name: "@deeppairing/shared", version: V, dependencies: { zod: "^4" } }, ["dist/index.js"]);
  pack(
    dir,
    "deeppairing-mcp-server",
    { name: "@deeppairing/mcp-server", version: V, dependencies: { "@deeppairing/shared": V, hono: "^4" } },
    ["dist/standalone.js", "dist/cli/init.js", "dist/daemon/index.js", "dist/web/index.html", "README.md"],
  );
  pack(
    dir,
    "deeppairing",
    { name: "deeppairing", version: V, dependencies: { "@deeppairing/mcp-server": overrides.wrapperPin ?? V } },
    ["bin/deeppairing.js"],
  );
}

/** A fake npm registry serving package documents: name → { versions: {v: integrity}, latest }. */
function fakeRegistry(state: Record<string, { versions?: Record<string, string>; latest?: string }>, failWith?: number) {
  return async (url: string) => {
    if (failWith) return { status: failWith, ok: false, json: async () => ({}) };
    const name = decodeURIComponent(new URL(url).pathname.slice(1));
    const pkg = state[name];
    if (!pkg) return { status: 404, ok: false, json: async () => ({}) };
    const versions = Object.fromEntries(Object.entries(pkg.versions ?? {}).map(([v, integrity]) => [v, { dist: { integrity } }]));
    return { status: 200, ok: true, json: async () => ({ "dist-tags": pkg.latest ? { latest: pkg.latest } : {}, versions }) };
  };
}

describe("#681 npm release checks", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "dp-release-test-"));
  });

  it("verifies the three tarballs and records digests in publish order", () => {
    goodRelease(dir);
    const release = tool.verify(dir, V);
    expect(release.packages.map((p: { name: string }) => p.name)).toEqual(["@deeppairing/shared", "@deeppairing/mcp-server", "deeppairing"]);
    expect(release.packages.every((p: { integrity: string }) => p.integrity.startsWith("sha512-"))).toBe(true);
    expect(() => tool.digests(dir)).not.toThrow();
  });

  it("rejects a wrapper that does not pin the exact server version", () => {
    goodRelease(dir, { wrapperPin: "^0.1.82" });
    expect(() => tool.verify(dir, V)).toThrow(/want exactly 0\.1\.82/);
  });

  it("notices a tarball that changed after verify", () => {
    goodRelease(dir);
    tool.verify(dir, V);
    fs.appendFileSync(path.join(dir, `deeppairing-${V}.tgz`), "tampered");
    expect(() => tool.digests(dir)).toThrow(/changed since verify/);
  });

  it("plans every package when none is published, over the existing placeholder", async () => {
    goodRelease(dir);
    tool.verify(dir, V);
    const fetchImpl = fakeRegistry({ deeppairing: { versions: { "0.0.2": "sha512-old" }, latest: "0.0.2" } });
    expect(await tool.plan(dir, fetchImpl)).toEqual(["@deeppairing/shared", "@deeppairing/mcp-server", "deeppairing"]);
  });

  it("skips a version already published with the same tarball, and stops on a different one", async () => {
    goodRelease(dir);
    const release = tool.verify(dir, V);
    const same = release.packages[0].integrity;
    expect(await tool.plan(dir, fakeRegistry({ "@deeppairing/shared": { versions: { [V]: same }, latest: V } }))).toEqual([
      "@deeppairing/mcp-server",
      "deeppairing",
    ]);
    await expect(tool.plan(dir, fakeRegistry({ "@deeppairing/shared": { versions: { [V]: "sha512-other" }, latest: V } }))).rejects.toThrow(
      /different tarball/,
    );
  });

  it("stops before any write when latest is newer, or the registry errors", async () => {
    goodRelease(dir);
    tool.verify(dir, V);
    await expect(tool.plan(dir, fakeRegistry({ deeppairing: { latest: "0.2.0" } }))).rejects.toThrow(/newer than/);
    await expect(tool.plan(dir, fakeRegistry({}, 503))).rejects.toThrow(/registry returned 503/);
  });

  it("fails on a malformed registry document or a listed version without integrity", async () => {
    goodRelease(dir);
    tool.verify(dir, V);
    const malformed = async () => ({ status: 200, ok: true, json: async () => ({ versions: "nope" }) });
    await expect(tool.plan(dir, malformed)).rejects.toThrow(/malformed/);
    const noIntegrity = async () => ({ status: 200, ok: true, json: async () => ({ "dist-tags": { latest: V }, versions: { [V]: { dist: {} } } }) });
    await expect(tool.plan(dir, noIntegrity)).rejects.toThrow(/without a usable integrity/);
  });

  it("treats a 200 with a null body as malformed, not absent", async () => {
    goodRelease(dir);
    tool.verify(dir, V);
    const nullBody = async () => ({ status: 200, ok: true, json: async () => null });
    await expect(tool.plan(dir, nullBody)).rejects.toThrow(/empty or malformed document/);
  });

  it("visible waits for both the integrity and the latest tag", async () => {
    goodRelease(dir);
    const release = tool.verify(dir, V);
    const shared = release.packages[0];
    const notLatest = fakeRegistry({ [shared.name]: { versions: { [V]: shared.integrity }, latest: "0.1.81" } });
    await expect(tool.visible(dir, shared.name, notLatest, { deadlineMs: 50, delayMs: 1 })).rejects.toThrow(/integrity matches, latest 0\.1\.81/);
    const ready = fakeRegistry({ [shared.name]: { versions: { [V]: shared.integrity }, latest: V } });
    await expect(tool.visible(dir, shared.name, ready, { deadlineMs: 30_000, delayMs: 1 })).resolves.toBeUndefined();
  });

  it("visible's deadline covers a registry request that never answers", async () => {
    goodRelease(dir);
    tool.verify(dir, V);
    const hang = (_url: string, init: { signal?: AbortSignal }) =>
      new Promise((_resolve, reject) => init.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
    const started = Date.now();
    await expect(tool.visible(dir, "@deeppairing/shared", hang, { deadlineMs: 200, delayMs: 1 })).rejects.toThrow(/within 0\.2s.*last request timed out/);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("visible does not accept a matching response that arrives after the deadline", async () => {
    goodRelease(dir);
    const release = tool.verify(dir, V);
    const shared = release.packages[0];
    let t = 0;
    const ready = fakeRegistry({ [shared.name]: { versions: { [V]: shared.integrity }, latest: V } });
    // The clock jumps past the deadline while the (matching) response is in flight.
    const late = async (url: string) => {
      t += 1_000;
      return ready(url);
    };
    await expect(tool.visible(dir, shared.name, late, { deadlineMs: 500, delayMs: 1, now: () => t })).rejects.toThrow(/within 0\.5s/);
  });

  it("stops when a matching published version is not latest, since a skip cannot fix the tag", async () => {
    goodRelease(dir);
    const release = tool.verify(dir, V);
    const same = release.packages[0].integrity;
    await expect(tool.plan(dir, fakeRegistry({ "@deeppairing/shared": { versions: { [V]: same }, latest: "0.1.81" } }))).rejects.toThrow(
      /latest is 0\.1\.81; fix the tag by hand/,
    );
  });

  it("final requires every version and latest to match", async () => {
    goodRelease(dir);
    const release = tool.verify(dir, V);
    const all = Object.fromEntries(
      release.packages.map((p: { name: string; integrity: string }) => [p.name, { versions: { [V]: p.integrity }, latest: V }]),
    );
    await expect(tool.final(dir, fakeRegistry(all))).resolves.toBeUndefined();
    await expect(tool.final(dir, fakeRegistry({ ...all, deeppairing: { ...all.deeppairing, latest: "0.0.2" } }))).rejects.toThrow(
      /latest is 0\.0\.2/,
    );
  });

  it("the workflow keeps credentials out of the build and publishes in dependency order", () => {
    const jobs = workflow.slice(workflow.indexOf("\njobs:\n"));
    const [verifyJob, publishJob] = jobs.split(/\n {2}publish:\n/);
    expect(verifyJob).toMatch(/\n {2}verify:\n/);
    expect(verifyJob).not.toMatch(/id-token|NPM_TOKEN|environment:/);
    expect(publishJob).toMatch(/environment: npm-publish/);
    expect(publishJob).toMatch(/id-token: write/);
    expect(publishJob).toMatch(/timeout-minutes: \d+/);
    // Trusted publishing only: no stored npm credential anywhere in the workflow.
    expect(jobs).not.toMatch(/secrets\.|NODE_AUTH_TOKEN/);
    expect(publishJob).not.toMatch(/pnpm install|build:clean/);
    expect(publishJob).toContain("for name in @deeppairing/shared @deeppairing/mcp-server deeppairing; do");
  });
});
