// #848 — GET /api/inbox: gated harder than its inputs (bearer + hash), served
// from this daemon's in-memory stores for its own project, and an answered
// item leaves on the next read.
import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { serve, type ServerType } from "@hono/node-server";
import { createDaemon, type Daemon } from "../create-daemon.js";
import { withGlobalStore, type GlobalStoreFixture } from "../../__tests__/global-store-fixture.js";
import { projectHashOf, BASE_PORT, PORT_SPAN } from "../../project-root.js";
import { clearContextBankCache } from "../../store/context-bank.js";
import { upsertProject } from "../../store/project-registry.js";
import { DaemonClient } from "../client.js";

const COMPANION = "companion-secret-848";
const full = (root: string) => ({
  Authorization: "Bearer test-token", "X-Project-Hash": projectHashOf(root), "X-DeepPairing-Companion": COMPANION,
});

const made: Array<{ daemon: Daemon; fx: GlobalStoreFixture }> = [];

function makeDaemon(sub?: string) {
  const fx = withGlobalStore("dp-inbox-route-");
  const projectRoot = sub ? path.join(fx.dir, sub) : fx.dir;
  fs.mkdirSync(projectRoot, { recursive: true });
  const daemon = createDaemon({
    projectRoot,
    authToken: "test-token",
    companionToken: COMPANION,
    log: () => {},
    exitProcess: () => {},
    releaseListenSocket: () => {},
    env: {},
  });
  made.push({ daemon, fx });
  return { daemon, root: projectRoot };
}

afterEach(() => {
  for (const { daemon, fx } of made.splice(0)) {
    for (const store of daemon.sessions.values()) store.dispose();
    daemon.dispose();
    fx.dispose();
  }
  clearContextBankCache();
});

describe("GET /api/inbox", () => {
  it("requires the bearer AND this daemon's project hash", async () => {
    const { daemon, root } = makeDaemon();
    const hash = projectHashOf(root);
    const noBearer = await daemon.app.request("/api/inbox", { headers: { "X-Project-Hash": hash } });
    expect(noBearer.status).toBe(401);
    const wrongHash = await daemon.app.request("/api/inbox", {
      headers: { Authorization: "Bearer test-token", "X-Project-Hash": "deadbeef" },
    });
    expect(wrongHash.status).toBe(403);
    const ok = await daemon.app.request("/api/inbox", {
      headers: { Authorization: "Bearer test-token", "X-Project-Hash": hash },
    });
    expect(ok.status).toBe(200);
  });

  it("lists this project's drafts from memory and drops one the moment it is answered", async () => {
    const { daemon, root } = makeDaemon();
    const store = daemon.createSession("s_inbox");
    store.createArtifact({ id: "plan_1", type: "plan", title: "Move the TTL refresh", content: {} });
    store.createArtifact({ id: "dec_1", type: "decision", title: "Where do keys live?", content: { stakes: "high" } });
    store.createArtifact({ id: "x_1", type: "explainer", title: "How sessions work", content: {} });
    const read = async () => {
      const res = await daemon.app.request("/api/inbox?fresh=1", { headers: full(root) });
      return res.json() as Promise<{ items: Array<{ artifactId: string; isSelf: boolean; live: boolean; tier: string }>; totals: { actionable: number } }>;
    };
    const before = await read();
    expect(before.items.map((i) => i.artifactId).sort()).toEqual(["dec_1", "plan_1"]);
    expect(before.items.every((i) => i.isSelf && i.live && i.tier === "blocking")).toBe(true);
    expect(before.totals.actionable).toBe(2);

    store.updateArtifactStatus("plan_1", "approved");
    const after = await read();
    expect(after.items.map((i) => i.artifactId)).toEqual(["dec_1"]);
    expect(after.totals.actionable).toBe(1);
  });

  it("the hash-only bank route does not serve the per-item list", async () => {
    const { daemon, root } = makeDaemon();
    const store = daemon.createSession("s_bank");
    store.createArtifact({ id: "plan_b", type: "plan", title: "A plan", content: {} });
    store.forceFlush();
    upsertProject(root);
    const res = await daemon.app.request("/api/context-bank?fresh=1", { headers: { "X-Project-Hash": projectHashOf(root) } });
    expect(res.status).toBe(200);
    const body = await res.json() as { projects: Array<{ sessions: Array<Record<string, unknown>> }> };
    const sessions = body.projects.flatMap((p) => p.sessions);
    expect(sessions.length).toBeGreaterThan(0);
    for (const s of sessions) expect(s).not.toHaveProperty("pending");
  });

  it("two daemons on case-distinct POSIX roots stay two projects", async () => {
    const self = makeDaemon("proj");
    const peer = makeDaemon("Proj");
    const selfStore = self.daemon.createSession("s_low");
    selfStore.createArtifact({ id: "plan_low", type: "plan", title: "lower", content: {} });
    selfStore.forceFlush();
    const peerStore = peer.daemon.createSession("s_up");
    peerStore.createArtifact({ id: "plan_up", type: "plan", title: "upper", content: {} });
    peerStore.forceFlush();
    upsertProject(self.root);
    upsertProject(peer.root);
    expect(projectHashOf(self.root)).not.toBe(projectHashOf(peer.root));

    // The peer answers the sweep inside this worker's window (the last slot
    // but one keeps clear of the #849 test's port).
    const peerPort = BASE_PORT + PORT_SPAN - 2;
    let server!: ServerType;
    await new Promise<void>((resolve) => {
      server = serve({ fetch: peer.daemon.app.fetch, port: peerPort }, () => resolve());
    });
    try {
      const res = await self.daemon.app.request("/api/inbox?fresh=1", { headers: full(self.root) });
      const body = await res.json() as { items: Array<Record<string, unknown>> };
      const low = body.items.find((i) => i.artifactId === "plan_low")!;
      const up = body.items.find((i) => i.artifactId === "plan_up")!;
      expect(low).toMatchObject({ isSelf: true, projectRoot: self.root, projectHash: projectHashOf(self.root) });
      expect(up).toMatchObject({
        isSelf: false, live: true, verified: true, port: peerPort,
        projectRoot: peer.root, projectHash: projectHashOf(peer.root),
      });

      // Click-time check: the peer is probed NOW, by canonical hash + guard.
      const verify = (q: string, headers: Record<string, string> = full(self.root)) =>
        self.daemon.app.request(`/api/inbox/verify?${q}`, { headers });
      expect(await (await verify(`port=${peerPort}&hash=${projectHashOf(peer.root)}`)).json()).toEqual({ verified: true });
      // The case-distinct sibling's hash on the same port is a different project.
      expect(await (await verify(`port=${peerPort}&hash=${projectHashOf(self.root)}`)).json()).toEqual({ verified: false });
      expect(await (await verify(`port=3900&hash=${projectHashOf(peer.root)}`)).json()).toEqual({ verified: false });
      expect(await (await verify(`port=${peerPort}&hash=nothex!!`)).json()).toEqual({ verified: false });
      // Companion-only, like the rows it serves.
      const { "X-DeepPairing-Companion": _c, ...bearerOnly } = full(self.root);
      expect((await verify(`port=${peerPort}&hash=${projectHashOf(peer.root)}`, bearerOnly)).status).toBe(403);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("the bearer alone (the wrapper path) gets aggregate counts and nothing identifying", async () => {
    const { daemon, root } = makeDaemon("wrapper-view");
    const store = daemon.createSession("s_scope");
    store.createArtifact({ id: "plan_secret", type: "plan", title: "Rotate the signing key", content: {}, presentedBy: "key-agent" } as never);
    const res = await daemon.app.request("/api/inbox?fresh=1", {
      headers: { Authorization: "Bearer test-token", "X-Project-Hash": projectHashOf(root) },
    });
    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(["generatedAt", "scope", "totals"]);
    expect(body.scope).toBe("counts");
    expect(body.totals).toMatchObject({ actionable: 1, items: 1 });
    const text = JSON.stringify(body);
    for (const leak of ["Rotate the signing key", "key-agent", "plan_secret", "s_scope", root, "wrapper-view", projectHashOf(root)]) {
      expect(text).not.toContain(leak);
    }
    // A wrong companion credential is the same as none.
    const wrong = await daemon.app.request("/api/inbox", {
      headers: { ...full(root), "X-DeepPairing-Companion": "x".repeat(COMPANION.length) },
    });
    expect((await wrong.json() as { scope: string }).scope).toBe("counts");
    // With it: the full rows.
    const rows = await (await daemon.app.request("/api/inbox", { headers: full(root) })).json() as { scope: string; items: Array<{ title: string }> };
    expect(rows.scope).toBe("full");
    expect(rows.items.map((i) => i.title)).toEqual(["Rotate the signing key"]);
  });

  it("a wrapper client (DaemonClient) never receives the companion credential", async () => {
    const { daemon, root } = makeDaemon("wrapper-client");
    const port = BASE_PORT + PORT_SPAN - 3;
    let server!: ServerType;
    await new Promise<void>((resolve) => {
      server = serve({ fetch: daemon.app.fetch, port }, () => resolve());
    });
    // A recording fake around the real fetch: every byte the wrapper reads.
    const seen: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const res = await realFetch(input, init);
      seen.push(await res.clone().text());
      return res;
    }) as typeof fetch;
    try {
      const client = new DaemonClient(port, "s_wrapper", root, "test-token");
      await client.register({ title: "Wrapper session" });
      await client.createArtifact({ id: "plan_w", type: "plan", title: "A plan", content: {} } as never);
      await client.getArtifacts();
      for (const p of ["/api/daemon-info", "/api/projects?fresh=1"]) await fetch(`http://localhost:${port}${p}`);
      await fetch(`http://localhost:${port}/api/inbox?fresh=1`, {
        headers: { Authorization: "Bearer test-token", "X-Project-Hash": projectHashOf(root) },
      });
    } finally {
      globalThis.fetch = realFetch;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    expect(seen.length).toBeGreaterThanOrEqual(6);
    for (const body of seen) expect(body).not.toContain(COMPANION);
    // Nor is it written beside the bearer.
    const files = fs.readdirSync(path.join(root, ".deeppairing"), { recursive: true }) as string[];
    for (const f of files) {
      const full = path.join(root, ".deeppairing", f);
      if (fs.statSync(full).isFile()) expect(fs.readFileSync(full, "utf8")).not.toContain(COMPANION);
    }
  });

  it("sts-at0s: auto-latched meta.title never leaks into sessionLabel or shadows debrief one-liner, while explicit/#857 labels still show on isSelf", async () => {
    const { daemon, root } = makeDaemon("at0s-label");
    const internalHeaders = {
      Authorization: "Bearer test-token",
      "X-Project-Hash": projectHashOf(root),
      "Content-Type": "application/json",
    };
    const regRes = await daemon.app.request("/api/internal/sessions/s_at0s/register", {
      method: "POST",
      headers: internalHeaders,
      body: JSON.stringify({ expectedProjectRoot: root, title: "Initial title" }),
    });
    expect(regRes.status).toBe(200);
    const store = daemon.sessions.get("s_at0s")!;
    store.createArtifact({ id: "plan_at0s", type: "plan", title: "Move the TTL refresh", content: {} });

    // Simulate SessionNameLatch.maybeName renaming meta.title to the first artifact's title.
    const renameRes = await daemon.app.request("/api/internal/sessions/s_at0s/rename", {
      method: "POST",
      headers: internalHeaders,
      body: JSON.stringify({ title: "Move the TTL refresh" }),
    });
    expect(renameRes.status).toBe(200);

    const readRows = async () => {
      const res = await daemon.app.request("/api/inbox?fresh=1", { headers: full(root) });
      return res.json() as Promise<{ items: Array<{ artifactId: string; sessionLabel?: string }> }>;
    };

    // 1. Unlabeled isSelf session: auto-latched meta.title does not leak into sessionLabel.
    const unlabeled = await readRows();
    expect(unlabeled.items.find((i) => i.artifactId === "plan_at0s")).not.toHaveProperty("sessionLabel");

    // 2. Flushed debrief summary on disk: meta.title does not shadow the narrated one-liner.
    store.createArtifact({
      id: "deb_at0s",
      type: "debrief",
      title: "Session debrief",
      content: { summary: "Reviewed auth token rotation", outcomes: [], decisionsMade: [], openQuestions: [] },
    });
    store.forceFlush();
    upsertProject(root);
    clearContextBankCache();
    const narrated = await readRows();
    expect(narrated.items.find((i) => i.artifactId === "plan_at0s")?.sessionLabel).toBe("Reviewed auth token rotation");

    // 3. Explicit or #857-derived session label still shows on isSelf.
    const labelRes = await daemon.app.request("/api/internal/sessions/s_at0s/label", {
      method: "POST",
      headers: internalHeaders,
      body: JSON.stringify({ label: "Auth rotation stream" }),
    });
    expect(labelRes.status).toBe(200);
    const explicit = await readRows();
    expect(explicit.items.find((i) => i.artifactId === "plan_at0s")?.sessionLabel).toBe("Auth rotation stream");
  });
});
