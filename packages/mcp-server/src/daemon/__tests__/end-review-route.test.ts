/**
 * #711 — the human End review action, POST /api/sessions/:sessionId/end-review.
 *
 * The route is the only production caller of StandaloneCloseout.end(). It is
 * bearer + project-hash gated like every browser mutation, applies only to a
 * standalone review of this project, is idempotent (a second click answers
 * the same endedAt, a click while closing joins the same close), leaves the
 * review open and retryable on failure, and grants no approval, records no
 * verdict and acknowledges no feedback.
 *
 * Fakes not mocks: a real daemon factory over a temp project, real HTTP
 * requests through the composed app, and on-disk snapshots.
 */
import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import crypto, { randomUUID } from "node:crypto";
import type { DecisionOption } from "@deeppairing/shared";
import { createDaemon, type Daemon } from "../create-daemon.js";
import { projectHashOf } from "../../project-root.js";
import { createStandaloneSessionId } from "../../standalone-session-id.js";
import { withGlobalStore, type GlobalStoreFixture } from "../../__tests__/global-store-fixture.js";
import { ERROR_CODES } from "../../error-codes.js";
import { ownLockIdentity } from "../../store/file-lock.js";
import { SessionReviewConflictError } from "../../store/session-records.js";
import { StandaloneCloseoutError } from "../standalone-closeout.js";

const OPTS: DecisionOption[] = [
  { id: "o1", title: "Redis", description: "d", pros: ["fast"], cons: ["ops"], effort: "low", risk: "low", recommendation: true },
  { id: "o2", title: "In-proc", description: "d", pros: ["simple"], cons: ["cold"], effort: "low", risk: "low", recommendation: false },
];

const fixtures: GlobalStoreFixture[] = [];
const daemons: Daemon[] = [];

function makeDaemon(projectRoot?: string): { tmpDir: string; daemon: Daemon } {
  let tmpDir = projectRoot;
  if (!tmpDir) {
    const fx = withGlobalStore("dp-end-review-");
    fixtures.push(fx);
    tmpDir = fx.dir;
  }
  const daemon = createDaemon({
    projectRoot: tmpDir,
    authToken: "test-token",
    log: () => {},
    exitProcess: () => {},
    releaseListenSocket: () => {},
    env: {},
    pageWatch: { watch: () => ({ close() {} }), pollIntervalMs: 0 },
  });
  daemons.push(daemon);
  return { tmpDir, daemon };
}

afterEach(() => {
  for (const daemon of daemons.splice(0)) {
    for (const store of daemon.sessions.values()) store.dispose();
    daemon.dispose();
  }
  for (const fx of fixtures.splice(0)) fx.dispose();
});

function tree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(root, full);
      if (entry.isDirectory()) {
        out[rel] = `dir ${fs.lstatSync(full).mtimeMs}`;
        walk(full);
      } else {
        out[rel] = `file ${fs.lstatSync(full).mtimeMs} ${crypto.createHash("sha256").update(fs.readFileSync(full)).digest("hex")}`;
      }
    }
  };
  walk(root);
  return out;
}

function client(daemon: Daemon, tmpDir: string) {
  const base = { "X-Project-Hash": projectHashOf(tmpDir), "Content-Type": "application/json", Authorization: "Bearer test-token" };
  const publicPost = (route: string, sessionId: string, body: object = {}, headers: Record<string, string> = base) =>
    daemon.app.request(route, { method: "POST", headers: { ...headers, "X-Session-Id": sessionId }, body: JSON.stringify(body) });
  const internalPost = (sessionId: string, route: string, body: object) =>
    daemon.app.request(`/api/internal/sessions/${sessionId}/${route}`, {
      method: "POST", headers: { ...base, "X-Session-Id": sessionId }, body: JSON.stringify({ expectedProjectRoot: tmpDir, ...body }),
    });
  return {
    end: (sessionId: string, headers?: Record<string, string>) =>
      daemon.app.request(`/api/sessions/${sessionId}/end-review`, { method: "POST", headers: headers ?? base }),
    comment: (sessionId: string, artifactId: string) => publicPost("/api/comments", sessionId, { artifactId, content: "Late note" }),
    verdict: (sessionId: string, artifactId: string) => publicPost(`/api/artifacts/${artifactId}/status`, sessionId, { status: "approved" }),
    pick: (sessionId: string, decisionId: string) => publicPost(`/api/decisions/${decisionId}`, sessionId, { optionId: "o1", reasoning: "late" }),
    readDecision: (sessionId: string, decisionId: string, waitMs?: number) => internalPost(sessionId, "read-decision", { decisionId, waitMs }),
    presentOptions: (sessionId: string, operationId: string) => internalPost(sessionId, "present-options", {
      operationId, args: { context: "Choose the replay store.", options: OPTS.map(({ recommendation: _r, ...o }) => o) },
    }),
    catalog: async () => (await daemon.app.request("/api/active-sessions", { headers: base })).json() as Promise<{
      sessions: Array<{ sessionId: string; reviewState?: string }>;
      endedSessions?: Array<{ sessionId: string; endedAt: string }>;
    }>,
  };
}

const sessionDir = (root: string, sessionId: string) => path.join(root, ".deeppairing", "sessions", sessionId);
const markerOf = (root: string, sessionId: string) => path.join(sessionDir(root, sessionId), "review-ended.json");

function seedReview(daemon: Daemon, sessionId: string) {
  const store = daemon.createSession(sessionId);
  store.createArtifact({ id: `plan_${sessionId.slice(-6)}`, type: "plan", title: "Plan", content: { steps: [] } });
  store.createArtifact({ id: `dec_${sessionId.slice(-6)}`, type: "decision", title: "Which cache?", content: { decisionId: `d_${sessionId.slice(-6)}` } });
  store.recordDecisionRequest({ decisionId: `d_${sessionId.slice(-6)}`, artifactId: `dec_${sessionId.slice(-6)}`, context: "Which cache?", options: OPTS });
  store.addComment({ id: `c_${sessionId.slice(-6)}`, artifactId: `plan_${sessionId.slice(-6)}`, content: "Why this order?", author: "human", intent: "question" });
  store.forceFlush();
  return { store, planId: `plan_${sessionId.slice(-6)}`, decisionId: `d_${sessionId.slice(-6)}` };
}

describe("#711 — POST /api/sessions/:sessionId/end-review", () => {
  it("ends once: a second click answers the same endedAt with 200, and stamps no activity", async () => {
    const { tmpDir, daemon } = makeDaemon();
    const api = client(daemon, tmpDir);
    const sessionId = createStandaloneSessionId(tmpDir);
    seedReview(daemon, sessionId);
    const metaBefore = JSON.stringify([...daemon.sessionMeta.entries()]);

    const first = await api.end(sessionId);
    expect(first.status).toBe(200);
    const body = await first.json() as { sessionId: string; endedAt: string };
    expect(body.sessionId).toBe(sessionId);
    expect(JSON.parse(fs.readFileSync(markerOf(tmpDir, sessionId), "utf8"))).toEqual({ version: 1, sessionId, endedAt: body.endedAt });

    const markerBytes = fs.readFileSync(markerOf(tmpDir, sessionId), "utf8");
    const again = await api.end(sessionId);
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual(body);
    expect(fs.readFileSync(markerOf(tmpDir, sessionId), "utf8")).toBe(markerBytes);

    expect(JSON.stringify([...daemon.sessionMeta.entries()])).toBe(metaBefore);
    expect(daemon.activeSessions.size).toBe(0);
  });

  it("requires the bearer token and the project hash", async () => {
    const { tmpDir, daemon } = makeDaemon();
    const api = client(daemon, tmpDir);
    const sessionId = createStandaloneSessionId(tmpDir);
    seedReview(daemon, sessionId);
    expect((await api.end(sessionId, { "X-Project-Hash": projectHashOf(tmpDir) })).status).toBe(401);
    expect((await api.end(sessionId, { Authorization: "Bearer test-token" })).status).toBe(403);
    expect(fs.existsSync(markerOf(tmpDir, sessionId))).toBe(false);
  });

  it("a click while closing joins the same close", async () => {
    const { tmpDir, daemon } = makeDaemon();
    const api = client(daemon, tmpDir);
    const sessionId = createStandaloneSessionId(tmpDir);
    seedReview(daemon, sessionId);
    // An admitted writer holds End in its closing phase.
    const release = daemon.standaloneCloseout.admitWrite(sessionId)!;
    let settled = false;
    const firstClick = api.end(sessionId).then((r) => { settled = true; return r; });
    await new Promise((resolve) => setImmediate(resolve));
    expect(daemon.standaloneCloseout.state(sessionId).state).toBe("closing");
    const secondClick = api.end(sessionId);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe(false);
    expect(fs.existsSync(markerOf(tmpDir, sessionId))).toBe(false);
    release();
    const [one, two] = await Promise.all([firstClick, secondClick]);
    expect(one.status).toBe(200);
    expect(two.status).toBe(200);
    const a = await one.json() as { endedAt: string };
    expect(await two.json()).toEqual(a);
    expect(daemon.standaloneCloseout.state(sessionId)).toEqual({ state: "ended", endedAt: a.endedAt });
  });

  it("wakes an in-progress read-decision wait with session_ended", async () => {
    const { tmpDir, daemon } = makeDaemon();
    const api = client(daemon, tmpDir);
    const sessionId = createStandaloneSessionId(tmpDir);
    const { decisionId } = seedReview(daemon, sessionId);
    const started = Date.now();
    const waiting = api.readDecision(sessionId, decisionId, 10_000);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect((await api.end(sessionId)).status).toBe(200);
    const read = await waiting;
    expect(read.status).toBe(200);
    expect(await read.json()).toMatchObject({ decisionId, waitStatus: "session_ended", sessionId });
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("refuses a late verdict, pick or comment with session_ended and writes nothing", async () => {
    const { tmpDir, daemon } = makeDaemon();
    const api = client(daemon, tmpDir);
    const sessionId = createStandaloneSessionId(tmpDir);
    const { planId, decisionId } = seedReview(daemon, sessionId);
    expect((await api.end(sessionId)).status).toBe(200);
    const before = tree(tmpDir);
    for (const response of [await api.verdict(sessionId, planId), await api.pick(sessionId, decisionId), await api.comment(sessionId, planId)]) {
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ code: ERROR_CODES.session_ended });
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(tree(tmpDir)).toEqual(before);
  });

  it("serves an exact-UUID replay of a completed present after End, and refuses a fresh one", async () => {
    const { tmpDir, daemon } = makeDaemon();
    const api = client(daemon, tmpDir);
    const sessionId = createStandaloneSessionId(tmpDir);
    daemon.createSession(sessionId);
    const op = randomUUID();
    const presented = await api.presentOptions(sessionId, op);
    expect(presented.status).toBe(200);
    const original = await presented.json() as { structuredContent: { artifactId: string; decisionId: string } };
    expect((await api.end(sessionId)).status).toBe(200);

    const replay = await api.presentOptions(sessionId, op);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({
      structuredContent: { artifactId: original.structuredContent.artifactId, decisionId: original.structuredContent.decisionId, replayed: true },
    });
    const fresh = await api.presentOptions(sessionId, randomUUID());
    expect(fresh.status).toBe(409);
    expect(await fresh.json()).toMatchObject({ code: ERROR_CODES.session_ended });
  });

  it("stays ended across a daemon restart: End answers the same endedAt and reads are read-only", async () => {
    const warm = makeDaemon();
    const sessionId = createStandaloneSessionId(warm.tmpDir);
    const { planId, decisionId } = seedReview(warm.daemon, sessionId);
    const ended = await (await client(warm.daemon, warm.tmpDir).end(sessionId)).json() as { endedAt: string };

    const cold = makeDaemon(warm.tmpDir);
    const api = client(cold.daemon, warm.tmpDir);
    const before = tree(warm.tmpDir);
    expect(cold.daemon.standaloneCloseout.state(sessionId)).toEqual({ state: "ended", endedAt: ended.endedAt });
    const again = await api.end(sessionId);
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ sessionId, endedAt: ended.endedAt });
    const read = await api.readDecision(sessionId, decisionId, 5_000);
    expect(await read.json()).toMatchObject({ decisionId, waitStatus: "session_ended" });
    const late = await api.comment(sessionId, planId);
    // Cold: no store is installed, and nothing is created for the write.
    expect([404, 409]).toContain(late.status);
    expect(tree(warm.tmpDir)).toEqual(before);
    expect(cold.daemon.sessions.size).toBe(0);
    expect((await api.catalog()).sessions.map((s) => s.sessionId)).not.toContain(sessionId);
  });

  it("leaves an unrelated standalone review and a wrapper session open and writable", async () => {
    const { tmpDir, daemon } = makeDaemon();
    const api = client(daemon, tmpDir);
    const ending = createStandaloneSessionId(tmpDir);
    const sibling = createStandaloneSessionId(tmpDir);
    seedReview(daemon, ending);
    const sib = seedReview(daemon, sibling);
    const wrapper = seedReview(daemon, "s_wrapper");
    expect((await api.end(ending)).status).toBe(200);

    expect(daemon.standaloneCloseout.state(sibling)).toEqual({ state: "open" });
    expect(fs.existsSync(markerOf(tmpDir, sibling))).toBe(false);
    expect(fs.existsSync(markerOf(tmpDir, "s_wrapper"))).toBe(false);
    expect((await api.comment(sibling, sib.planId)).status).toBe(200);
    expect((await api.comment("s_wrapper", wrapper.planId)).status).toBe(200);
    const catalog = await api.catalog();
    expect(catalog.sessions.find((s) => s.sessionId === sibling)).toMatchObject({ reviewState: "open" });
    expect(catalog.sessions.map((s) => s.sessionId)).toContain("s_wrapper");
    expect(catalog.endedSessions?.map((s) => s.sessionId)).toEqual([ending]);
  });

  it("refuses a wrapper, demo, foreign-project or missing review with a typed 4xx and no marker", async () => {
    const { tmpDir, daemon } = makeDaemon();
    const api = client(daemon, tmpDir);
    seedReview(daemon, "s_wrapper");
    const demo = "demo_123";
    daemon.createSession(demo);
    const foreign = createStandaloneSessionId(path.join(tmpDir, "elsewhere"));
    for (const sessionId of ["s_wrapper", demo, foreign]) {
      const response = await api.end(sessionId);
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ code: ERROR_CODES.session_not_standalone });
      expect(fs.existsSync(markerOf(tmpDir, sessionId))).toBe(false);
    }
    const missing = createStandaloneSessionId(tmpDir);
    const response = await api.end(missing);
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ code: ERROR_CODES.session_not_found });
    expect(fs.existsSync(sessionDir(tmpDir, missing))).toBe(false);
    expect((await api.end("bad.id")).status).toBe(400);
  });

  it("refuses an open review that is not loaded, without creating a store", async () => {
    const warm = makeDaemon();
    const sessionId = createStandaloneSessionId(warm.tmpDir);
    seedReview(warm.daemon, sessionId);
    const cold = makeDaemon(warm.tmpDir);
    const response = await client(cold.daemon, warm.tmpDir).end(sessionId);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: ERROR_CODES.session_not_registered });
    expect(cold.daemon.sessions.size).toBe(0);
    expect(fs.existsSync(markerOf(warm.tmpDir, sessionId))).toBe(false);
  });

  it("records no verdict, approval or acknowledgement", async () => {
    const { tmpDir, daemon } = makeDaemon();
    const api = client(daemon, tmpDir);
    const sessionId = createStandaloneSessionId(tmpDir);
    const { store, planId } = seedReview(daemon, sessionId);
    const read = (file: string) => {
      const full = file === "preferences.json" ? path.join(tmpDir, ".deeppairing", file) : path.join(sessionDir(tmpDir, sessionId), file);
      return fs.existsSync(full) ? fs.readFileSync(full, "utf8") : null;
    };
    const files = ["decisions.json", "comments.json", "preferences.json"];
    const before = Object.fromEntries(files.map((f) => [f, read(f)]));
    expect(before["decisions.json"]).not.toBeNull();
    expect(before["comments.json"]).not.toBeNull();

    expect((await api.end(sessionId)).status).toBe(200);
    for (const f of files) expect(read(f)).toBe(before[f]);
    expect(store.getArtifacts().find((a) => a.id === planId)?.status).toBe("draft");
    expect(store.getComments().every((c) => !c.acknowledged)).toBe(true);
  });

  it("a failed End returns a typed error, leaves the review open and can be retried", async () => {
    const { tmpDir, daemon } = makeDaemon();
    const api = client(daemon, tmpDir);
    const sessionId = createStandaloneSessionId(tmpDir);
    const { planId } = seedReview(daemon, sessionId);
    // History End cannot reconcile: a malformed durable collection.
    const requests = path.join(sessionDir(tmpDir, sessionId), "requests.json");
    const original = fs.existsSync(requests) ? fs.readFileSync(requests, "utf8") : null;
    fs.writeFileSync(requests, "{}");

    const failed = await api.end(sessionId);
    expect(failed.status).toBe(503);
    expect(await failed.json()).toMatchObject({ code: ERROR_CODES.session_end_failed });
    expect(fs.existsSync(markerOf(tmpDir, sessionId))).toBe(false);
    expect(daemon.standaloneCloseout.state(sessionId)).toEqual({ state: "open" });
    // Still open: a write is admitted.
    expect((await api.comment(sessionId, planId)).status).toBe(200);

    if (original === null) fs.rmSync(requests);
    else fs.writeFileSync(requests, original);
    const retried = await api.end(sessionId);
    expect(retried.status).toBe(200);
    expect(daemon.standaloneCloseout.state(sessionId).state).toBe("ended");
  });

  describe("typed failures leave the review open", () => {
    // A live owner (the test runner's parent process) holds the lock.
    const liveOwner = () => JSON.stringify({ ...ownLockIdentity()!, pid: process.ppid, processStartTime: null, createdAt: new Date().toISOString(), nonce: "live" });

    async function expectOpenAfter(daemon: Daemon, tmpDir: string, sessionId: string, response: Response, status: number, code: string) {
      expect(response.status).toBe(status);
      const body = await response.json() as { code: string; error?: string; message?: string };
      expect(body.code).toBe(code);
      expect(fs.existsSync(markerOf(tmpDir, sessionId))).toBe(false);
      expect(daemon.standaloneCloseout.state(sessionId)).toEqual({ state: "open" });
      return body;
    }

    it("a held session flush lock answers 503 lock_busy, and End succeeds once it is released", async () => {
      const { tmpDir, daemon } = makeDaemon();
      const api = client(daemon, tmpDir);
      const sessionId = createStandaloneSessionId(tmpDir);
      seedReview(daemon, sessionId);
      const lock = path.join(sessionDir(tmpDir, sessionId), ".flush.lock");
      fs.writeFileSync(lock, liveOwner());
      await expectOpenAfter(daemon, tmpDir, sessionId, await api.end(sessionId), 503, ERROR_CODES.lock_busy);
      fs.rmSync(lock);
      expect((await api.end(sessionId)).status).toBe(200);
    });

    it("a watched save still pending answers 409 session_save_pending", async () => {
      const { tmpDir, daemon } = makeDaemon();
      const api = client(daemon, tmpDir);
      const sessionId = createStandaloneSessionId(tmpDir);
      seedReview(daemon, sessionId);
      // A fake drain with the real watcher's refusal.
      daemon.pageWatcher.drainQueuedSaves = async () => {
        throw new StandaloneCloseoutError(ERROR_CODES.session_save_pending, "A watched page save is still pending; retry End review.");
      };
      await expectOpenAfter(daemon, tmpDir, sessionId, await api.end(sessionId), 409, ERROR_CODES.session_save_pending);
    });

    it("a review conflict at the final flush answers 409 session_review_conflict", async () => {
      const { tmpDir, daemon } = makeDaemon();
      const api = client(daemon, tmpDir);
      const sessionId = createStandaloneSessionId(tmpDir);
      const { store, planId } = seedReview(daemon, sessionId);
      store.forceFlush = () => { throw new SessionReviewConflictError(planId); };
      await expectOpenAfter(daemon, tmpDir, sessionId, await api.end(sessionId), 409, ERROR_CODES.session_review_conflict);
    });

    it("an unexpected error answers a generic session_end_failed and keeps its detail in the log", async () => {
      const logs: string[] = [];
      const fx = withGlobalStore("dp-end-review-");
      fixtures.push(fx);
      const daemon = createDaemon({
        projectRoot: fx.dir, authToken: "test-token", log: (m) => logs.push(m),
        exitProcess: () => {}, releaseListenSocket: () => {}, env: {},
        pageWatch: { watch: () => ({ close() {} }), pollIntervalMs: 0 },
      });
      daemons.push(daemon);
      const api = client(daemon, fx.dir);
      const sessionId = createStandaloneSessionId(fx.dir);
      const { store } = seedReview(daemon, sessionId);
      const secret = "/home/someone/private/.deeppairing/sessions/x/decisions.json";
      store.forceFlush = () => { throw new Error(`EACCES: permission denied, open '${secret}'`); };
      const body = await expectOpenAfter(daemon, fx.dir, sessionId, await api.end(sessionId), 503, ERROR_CODES.session_end_failed);
      expect(JSON.stringify(body)).not.toContain(secret);
      expect(body.error).toMatch(/The review is still open/);
      expect(logs.some((line) => line.includes(secret))).toBe(true);
    });
  });
});
