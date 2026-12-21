// #848 (Sol/Astra) — the identity probe behind guarded inbox links, against a
// SYNTHETIC peer: a plain HTTP server that answers /api/daemon-info however a
// test says. A consistency check between what a peer reports, not authentication.
import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { probeDaemonIdentity, isGuardedDeepLinkTarget } from "../lifecycle.js";
import { createDaemon, type Daemon } from "../create-daemon.js";
import { withGlobalStore, type GlobalStoreFixture } from "../../__tests__/global-store-fixture.js";
import { projectHashOf, BASE_PORT, PORT_SPAN } from "../../project-root.js";

type Mode =
  | { kind: "info"; body: Record<string, unknown> }
  | { kind: "slow-body"; afterMs: number }
  | { kind: "redirect" };

const ROOT = "/srv/synthetic-peer";
const HASH = projectHashOf(ROOT);
const port = BASE_PORT + PORT_SPAN - 5;
let mode: Mode = { kind: "info", body: {} };
let server: http.Server;
let lastIdentityHost: string | undefined;
const pending = new Set<NodeJS.Timeout>();

beforeAll(async () => {
  server = http.createServer((req, res) => {
    if (req.url !== "/api/daemon-info") {
      res.writeHead(404).end();
      return;
    }
    lastIdentityHost = req.headers.host;
    if (mode.kind === "redirect") {
      res.writeHead(302, { Location: "http://localhost:1/api/daemon-info" }).end();
      return;
    }
    if (mode.kind === "slow-body") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.write('{"pid": 1, ');
      const t = setTimeout(() => res.end(`"projectRoot": "${ROOT}"}`), mode.afterMs);
      pending.add(t);
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(mode.body));
  });
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
});

afterAll(async () => {
  for (const t of pending) clearTimeout(t);
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const info = (over: Record<string, unknown> = {}) => ({
  kind: "info" as const,
  body: { pid: 4242, projectRoot: ROOT, startedAt: "x", version: "0.1.86", projectHash: HASH, deepLinkProjectGuard: true, ...over },
});

describe("probeDaemonIdentity + isGuardedDeepLinkTarget", () => {
  it("a peer whose reported hash agrees with its root is a guarded target", async () => {
    mode = info();
    const id = await probeDaemonIdentity(port, 1000);
    expect(id).toMatchObject({ projectRoot: ROOT, projectHash: HASH, deepLinkProjectGuard: true });
    expect(isGuardedDeepLinkTarget(id)).toBe(true);
    expect(isGuardedDeepLinkTarget(id, HASH)).toBe(true);
    expect(isGuardedDeepLinkTarget(id, projectHashOf("/srv/other"))).toBe(false);
  });

  it("an absent hash (legacy) is never guarded", async () => {
    mode = info({ projectHash: undefined });
    const id = await probeDaemonIdentity(port, 1000);
    expect(id?.projectHash).toBeUndefined();
    expect(isGuardedDeepLinkTarget(id)).toBe(false);
  });

  it("a reported hash that disagrees with the reported root is not guarded", async () => {
    mode = info({ projectHash: projectHashOf("/srv/someone-else") });
    expect(isGuardedDeepLinkTarget(await probeDaemonIdentity(port, 1000))).toBe(false);
    mode = info({ projectHash: "NOT-HEX!" });
    const malformed = await probeDaemonIdentity(port, 1000);
    expect(malformed?.projectHash).toBeUndefined();
    expect(isGuardedDeepLinkTarget(malformed)).toBe(false);
  });

  it("no guard flag, no guarded link", async () => {
    mode = info({ deepLinkProjectGuard: undefined });
    expect(isGuardedDeepLinkTarget(await probeDaemonIdentity(port, 1000))).toBe(false);
  });

  it("the timeout covers a stalled body, not just the headers", async () => {
    mode = { kind: "slow-body", afterMs: 5_000 };
    const started = Date.now();
    expect(await probeDaemonIdentity(port, 300)).toBeNull();
    expect(Date.now() - started).toBeLessThan(1_500);
  });

  it("a redirect is refused", async () => {
    mode = { kind: "redirect" };
    expect(await probeDaemonIdentity(port, 1000)).toBeNull();
  });
});

describe("the sweep and the click-time check use the same rule", () => {
  let fx: GlobalStoreFixture;
  let daemon: Daemon;
  afterEach(() => {
    for (const store of daemon.sessions.values()) store.dispose();
    daemon.dispose();
    fx.dispose();
  });

  function make(): Daemon {
    fx = withGlobalStore("dp-probe-848-");
    const root = path.join(fx.dir, "self");
    fs.mkdirSync(root, { recursive: true });
    daemon = createDaemon({
      projectRoot: root, authToken: "test-token", companionToken: "comp",
      log: () => {}, exitProcess: () => {}, releaseListenSocket: () => {}, env: {},
    });
    return daemon;
  }

  const verify = (d: Daemon, hash: string) =>
    d.app.request(`/api/inbox/verify?port=${port}&hash=${hash}`, {
      headers: {
        Authorization: "Bearer test-token",
        "X-Project-Hash": projectHashOf(path.join(fx.dir, "self")),
        "X-DeepPairing-Companion": "comp",
      },
    }).then((r) => r.json());

  it("a mismatched reported hash: visible in the sweep, but unguarded and unverified", async () => {
    const d = make();
    mode = info({ projectHash: projectHashOf("/srv/someone-else") });
    const sweep = await (await d.app.request("/api/projects?fresh=1")).json() as { projects: Array<Record<string, unknown>> };
    const peer = sweep.projects.find((p) => p.port === port)!;
    expect(peer).toMatchObject({ projectRoot: ROOT, projectHash: HASH });
    expect(peer).not.toHaveProperty("deepLinkProjectGuard");
    expect(lastIdentityHost).toBe(`127.0.0.1:${port}`);
    expect(await verify(d, HASH)).toEqual({ verified: false });
    // Click verification must use the hostname in the actual inbox link.
    expect(lastIdentityHost).toBe(`localhost:${port}`);

    mode = info();
    expect(await verify(d, HASH)).toEqual({ verified: true });
  });

  it("a stalled peer body does not hold the sweep", async () => {
    const d = make();
    mode = { kind: "slow-body", afterMs: 10_000 };
    const started = Date.now();
    const sweep = await (await d.app.request("/api/projects?fresh=1")).json() as { projects: Array<{ port: number }> };
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(sweep.projects.some((p) => p.port === port)).toBe(false);
  });
});
