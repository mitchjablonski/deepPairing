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

const made: Array<{ daemon: Daemon; fx: GlobalStoreFixture }> = [];

function makeDaemon(sub?: string) {
  const fx = withGlobalStore("dp-inbox-route-");
  const projectRoot = sub ? path.join(fx.dir, sub) : fx.dir;
  fs.mkdirSync(projectRoot, { recursive: true });
  const daemon = createDaemon({
    projectRoot,
    authToken: "test-token",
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
      const res = await daemon.app.request("/api/inbox?fresh=1", {
        headers: { Authorization: "Bearer test-token", "X-Project-Hash": projectHashOf(root) },
      });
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
      const res = await self.daemon.app.request("/api/inbox?fresh=1", {
        headers: { Authorization: "Bearer test-token", "X-Project-Hash": projectHashOf(self.root) },
      });
      const body = await res.json() as { items: Array<Record<string, unknown>> };
      const low = body.items.find((i) => i.artifactId === "plan_low")!;
      const up = body.items.find((i) => i.artifactId === "plan_up")!;
      expect(low).toMatchObject({ isSelf: true, projectRoot: self.root, projectHash: projectHashOf(self.root) });
      expect(up).toMatchObject({
        isSelf: false, live: true, verified: true, port: peerPort,
        projectRoot: peer.root, projectHash: projectHashOf(peer.root),
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
