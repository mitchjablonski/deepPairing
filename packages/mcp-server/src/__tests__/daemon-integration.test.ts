/**
 * Integration tests for the daemon architecture.
 * Tests: daemon-routes (via Hono request), DaemonClient (via real HTTP server),
 * and the full session lifecycle.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { createDaemonRoutes, createActiveSessionRoutes } from "../daemon/routes.js";
import { DaemonClient } from "../daemon/client.js";
import { FileStore } from "../store/file-store.js";
import { setGlobalStoreForTests } from "../store/global-store.js";
import { readMetrics, __resetMetricsCacheForTests } from "../store/metrics-store.js";
import { projectHashGate } from "../http/guards.js";
import { projectHashOf } from "../project-root.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// --- Test helpers ---

import type { SessionMeta } from "../daemon/routes.js";

let tmpDir: string;
let sessions: Map<string, FileStore>;
let sessionMeta: Map<string, SessionMeta>;
let broadcasts: Array<{ sessionId: string; event: any }>;
let app: ReturnType<typeof createDaemonRoutes>;

function createTestSession(sessionId: string): FileStore {
  const store = new FileStore(tmpDir, sessionId);
  sessions.set(sessionId, store);
  return store;
}

// #197 (F3) — EXEMPT from the withGlobalStore() fixture (see
// global-store-fixture.guard.test.ts's EXEMPT set). Odd lifecycle: this
// top-level beforeEach has no matching afterEach (it relies on the
// global-store-guard setupFile to reset the singleton to null), and the file's
// several nested describe blocks own their own beforeAll/afterAll + tmpdirs.
// Stores are disposed manually (forceFlush in the nested afterAll blocks), so
// the #134 debounced-flush-after-rm race is already closed here.
beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dp-daemon-test-"));
  setGlobalStoreForTests(path.join(tmpDir, "philosophy.json"));
  sessions = new Map();
  sessionMeta = new Map();
  broadcasts = [];
  app = createDaemonRoutes(
    sessions,
    sessionMeta,
    createTestSession,
    (sessionId, event) => broadcasts.push({ sessionId, event }),
  );
});

afterAll(() => {
  // Clean up any leftover temp dirs
  __resetMetricsCacheForTests(); // SP3 — clear debounced metrics timers
});

// --- F1: metrics recorded at daemon-side truth points ---

describe("F1 — daemon-side metric recording", () => {
  const j = (body: any) => ({ method: "POST" as const, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

  it("/answered records question_answered; /metrics records a real preflight block; non-whitelisted kinds are ignored", async () => {
    // local app WITH a projectRoot so the metric writes land in tmpDir
    const localApp = createDaemonRoutes(sessions, sessionMeta, createTestSession, () => {}, undefined, tmpDir);
    await localApp.request(`/api/internal/sessions/s1/register`, j({}));

    await localApp.request(`/api/internal/sessions/s1/comments/c1/answered`, j({ answerCommentId: "a1" }));
    await localApp.request(`/api/internal/sessions/s1/metrics`, j({ kind: "preflight_block", source: "session" }));
    await localApp.request(`/api/internal/sessions/s1/metrics`, j({ kind: "session_started" })); // not whitelisted

    const m = readMetrics(tmpDir);
    expect(m.counts.questions.answered).toBe(1);
    expect(m.counts.preflightBlocks.total).toBe(1);
    expect(m.counts.preflightBlocks.bySource.session).toBe(1);
    expect(m.sessions).toBe(0); // the non-whitelisted session_started was NOT recorded
  });

  it("does not record metrics when the daemon has no projectRoot (test fixtures)", async () => {
    await app.request(`/api/internal/sessions/s2/register`, j({}));
    const res = await app.request(`/api/internal/sessions/s2/metrics`, j({ kind: "preflight_block", source: "team" }));
    expect(res.status).toBe(200); // succeeds, just a no-op
  });
});

describe("S1 — createActiveSessionRoutes gates the root-app session reads (real wiring)", () => {
  // exercises the ACTUAL builder daemon.ts mounts, so a reorder/typo that
  // un-gates the full-state read would fail here (not just the helper unit test).
  it("403s /api/live-session on a hash mismatch, 200s on match (full state), 404s unknown", async () => {
    createTestSession("s_live");
    sessions.get("s_live")!.createArtifact({ id: "a1", type: "research", title: "secret", content: {} });
    const routes = createActiveSessionRoutes(sessions, sessionMeta, "hashA");

    const wrong = await routes.request("/api/live-session/s_live", { headers: { "X-Project-Hash": "hashB" } });
    expect(wrong.status).toBe(403);
    expect((await wrong.json()).code).toBe("project_hash_mismatch");

    const missing = await routes.request("/api/live-session/s_live");
    expect(missing.status).toBe(403);

    const ok = await routes.request("/api/live-session/s_live", { headers: { "X-Project-Hash": "hashA" } });
    expect(ok.status).toBe(200);
    expect((await ok.json()).artifacts).toHaveLength(1);

    const unknown = await routes.request("/api/live-session/nope", { headers: { "X-Project-Hash": "hashA" } });
    expect(unknown.status).toBe(404);
  });


  it("#662 serves a matching envelope but leaves omitted legacy artifact owners untouched", async () => {
    const sid = "legacy_B";
    const dir = path.join(tmpDir, ".deeppairing", "sessions", sid);
    fs.mkdirSync(dir, { recursive: true });
    const modern = { id: "modern", sessionId: sid, type: "research", version: 1, parentId: null,
      title: "Modern", status: "draft", content: {}, agentReasoning: null,
      createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" };
    const legacy = { ...modern, id: "legacy", sessionId: undefined };
    const raw = JSON.stringify([modern, legacy]);
    fs.writeFileSync(path.join(dir, "artifacts.json"), raw);
    const store = createTestSession(sid);
    try {
      const routes = createActiveSessionRoutes(sessions, sessionMeta, "hashA");
      const response = await routes.request(`/api/live-session/${sid}`, { headers: { "X-Project-Hash": "hashA" } });
      expect(response.status).toBe(200);
      const payload = await response.json();
      expect(payload).toMatchObject({ sessionId: sid,
        artifacts: [{ id: "modern", sessionId: sid }, { id: "legacy" }] });
      expect(Object.hasOwn(payload.artifacts[1], "sessionId")).toBe(false);
      const result = store.getFullState();
      expect(Object.hasOwn(result.artifacts[1]!, "sessionId")).toBe(false);
      expect(fs.readFileSync(path.join(dir, "artifacts.json"), "utf8")).toBe(raw);
    } finally { store.dispose(); }
  });

  it("also gates /api/active-sessions", async () => {
    const routes = createActiveSessionRoutes(sessions, sessionMeta, "hashA");
    expect((await routes.request("/api/active-sessions", { headers: { "X-Project-Hash": "hashB" } })).status).toBe(403);
    expect((await routes.request("/api/active-sessions", { headers: { "X-Project-Hash": "hashA" } })).status).toBe(200);
  });

  it("D8 (M8) — live reflects the registered-wrapper set; sessions without a wrapper report live:false", async () => {
    createTestSession("s_alive");
    createTestSession("s_dead");
    const registered = new Set(["s_alive"]);
    const routes = createActiveSessionRoutes(sessions, sessionMeta, "hashA", registered);
    const res = await routes.request("/api/active-sessions", { headers: { "X-Project-Hash": "hashA" } });
    const list = (await res.json()).sessions as Array<{ sessionId: string; live: boolean }>;
    expect(list.find((s) => s.sessionId === "s_alive")?.live).toBe(true);
    expect(list.find((s) => s.sessionId === "s_dead")?.live).toBe(false);
  });

  it("#460 — revision is published when the daemon threads its counter, omitted otherwise (old daemons)", async () => {
    createTestSession("s_rev");
    const revisions = { epoch: "e1", counts: new Map([["s_rev", 7]]) };
    const withRev = createActiveSessionRoutes(sessions, sessionMeta, "hashA", undefined, undefined, revisions);
    const list = (await (await withRev.request("/api/active-sessions", { headers: { "X-Project-Hash": "hashA" } })).json()).sessions;
    expect(list.find((s: { sessionId: string }) => s.sessionId === "s_rev")).toMatchObject({ revision: 7, revisionEpoch: "e1" });
    const old = createActiveSessionRoutes(sessions, sessionMeta, "hashA");
    const oldList = (await (await old.request("/api/active-sessions", { headers: { "X-Project-Hash": "hashA" } })).json()).sessions;
    expect("revision" in oldList.find((s: { sessionId: string }) => s.sessionId === "s_rev")).toBe(false);
  });

  it("D8 (M8) — fixtures without the set report live (old-daemon behavior)", async () => {
    createTestSession("s_x");
    const routes = createActiveSessionRoutes(sessions, sessionMeta, "hashA");
    const res = await routes.request("/api/active-sessions", { headers: { "X-Project-Hash": "hashA" } });
    const list = (await res.json()).sessions as Array<{ sessionId: string; live: boolean }>;
    expect(list.find((s) => s.sessionId === "s_x")?.live).toBe(true);
  });
});

describe("FN3 — ledger_write metric recorded daemon-side in /memory routes", () => {
  const j = (body: any) => ({ method: "POST" as const, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

  it("counts approved + rejected ledger writes (was ~0 in prod — wrapper broadcast is a no-op)", async () => {
    const localApp = createDaemonRoutes(sessions, sessionMeta, createTestSession, () => {}, undefined, tmpDir);
    await localApp.request(`/api/internal/sessions/s_fn3/register`, j({}));
    await localApp.request(`/api/internal/sessions/s_fn3/memory/rejected`, j({ description: "use redis" }));
    await localApp.request(`/api/internal/sessions/s_fn3/memory/approved`, j({ description: "service layer" }));
    const m = readMetrics(tmpDir);
    expect(m.counts.ledgerWrites.total).toBe(2);
    expect(m.counts.ledgerWrites.rejected).toBe(1);
    expect(m.counts.ledgerWrites.approved).toBe(1);
  });

  it("counts a stance add that widens a page rule-out (#704 follow-up)", async () => {
    const localApp = createDaemonRoutes(sessions, sessionMeta, createTestSession, () => {}, undefined, tmpDir);
    await localApp.request(`/api/internal/sessions/s_fn3w/register`, j({}));
    sessions.get("s_fn3w")!.recordRejectedApproach({ description: "Redis Streams queue", reason: "too heavy", origin: "page_rule_out" } as any);
    const before = readMetrics(tmpDir).counts.ledgerWrites.rejected;
    const res = await localApp.request(`/api/internal/sessions/s_fn3w/memory/stance`,
      j({ concept: "Redis Streams queue", reason: "too heavy", addedVia: "cli", requestedBy: "user", maxRows: 200 }));
    expect((await res.json()).status).toBe("widened");
    expect(readMetrics(tmpDir).counts.ledgerWrites.rejected).toBe(before + 1);
  });
});

describe("FN5 — decision resolve route requires an optionId", () => {
  const j = (body: any) => ({ method: "POST" as const, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

  it("400s on a missing optionId (was 200 'resolved' + broadcast optionId:undefined)", async () => {
    await app.request(`/api/internal/sessions/s_fn5/register`, j({}));
    await app.request(`/api/internal/sessions/s_fn5/decisions`, j({ decisionId: "d1", artifactId: "a1", context: "?", options: [{ id: "a", title: "A" }] }));
    const res = await app.request(`/api/internal/sessions/s_fn5/decisions/d1/resolve`, j({ reasoning: "oops, no optionId" }));
    expect(res.status).toBe(400);
  });
});

describe("FN1 — codeReferences survive the comment HTTP round-trip", () => {
  const j = (body: any) => ({ method: "POST" as const, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

  it("persists codeReferences posted via the internal /comments route (not just standalone)", async () => {
    await app.request(`/api/internal/sessions/s_fn1/register`, j({}));
    await app.request(`/api/internal/sessions/s_fn1/comments`, j({
      id: "ans1", artifactId: "art_x", author: "agent", content: "see here",
      codeReferences: [{ filePath: "a.ts", lineStart: 2, lineEnd: 4, snippet: "x()" }],
    }));
    const stored = sessions.get("s_fn1")!.getCommentsForArtifact("art_x")[0];
    expect((stored as any).codeReferences).toEqual([{ filePath: "a.ts", lineStart: 2, lineEnd: 4, snippet: "x()" }]);
  });
});

describe("F2 — decision resolve route rejects an unknown optionId (no split state)", () => {
  const j = (body: any) => ({ method: "POST" as const, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

  it("400s on an optionId not among the decision's options, 200s on a valid one", async () => {
    await app.request(`/api/internal/sessions/s_f2/register`, j({}));
    await app.request(`/api/internal/sessions/s_f2/decisions`, j({
      decisionId: "dec_f2", artifactId: "art_f2", context: "Which?",
      options: [{ id: "a", title: "A" }, { id: "b", title: "B" }],
    }));

    const bad = await app.request(`/api/internal/sessions/s_f2/decisions/dec_f2/resolve`, j({ optionId: "nope" }));
    expect(bad.status).toBe(400);

    const ok = await app.request(`/api/internal/sessions/s_f2/decisions/dec_f2/resolve`, j({ optionId: "a" }));
    expect(ok.status).toBe(200);
  });
});

describe("S2 — internal mutators reject malformed bodies with 400 (not 500)", () => {
  const j = (body: any) => ({ method: "POST" as const, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

  it("createArtifact / addComment 400 on bad input but succeed on valid input", async () => {
    await app.request(`/api/internal/sessions/s_s2/register`, j({}));

    // missing title → 400 (pre-S2 this hit a .trim() and 500'd)
    const bad1 = await app.request(`/api/internal/sessions/s_s2/artifacts`, j({ id: "a", type: "plan" }));
    expect(bad1.status).toBe(400);

    // non-string comment content → 400
    const bad2 = await app.request(`/api/internal/sessions/s_s2/comments`, j({ id: "c", artifactId: "a1", author: "human", content: 123 }));
    expect(bad2.status).toBe(400);

    // valid payloads still go through
    const ok1 = await app.request(`/api/internal/sessions/s_s2/artifacts`, j({ id: "a1", type: "plan", title: "T", content: {} }));
    expect(ok1.status).toBe(200);
    const ok2 = await app.request(`/api/internal/sessions/s_s2/comments`, j({ id: "c1", artifactId: "a1", author: "human", content: "looks good" }));
    expect(ok2.status).toBe(200);
  });
});

// --- Daemon Routes (direct Hono request) ---

describe("Daemon Routes", () => {
  const SESSION = "test_session_1";

  it("registers a session and creates a FileStore", async () => {
    const res = await app.request(`/api/internal/sessions/${SESSION}/register`, {
      method: "POST",
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe("registered");
    expect(body.sessionId).toBe(SESSION);
    expect(sessions.has(SESSION)).toBe(true);
  });

  // C-3 — the active-session set the daemon's idle-shutdown keys on. /register
  // adds, /unregister removes — but unregister must NOT drop the session's data
  // store (the UI keeps reading it). Pre-fix, nothing ever left, so the daemon
  // (which shuts down only when activeSessions AND clients are both empty) never
  // idle-shut: one leaked process per project.
  it("tracks active sessions: register adds, unregister removes — while the data store is retained", async () => {
    const active = new Set<string>();
    const localSessions = new Map<string, FileStore>();
    const localApp = createDaemonRoutes(
      localSessions,
      new Map<string, SessionMeta>(),
      (sid) => {
        const s = new FileStore(tmpDir, sid);
        localSessions.set(sid, s);
        return s;
      },
      () => {},
      undefined,
      undefined,
      undefined,
      active,
    );

    await localApp.request(`/api/internal/sessions/${SESSION}/register`, { method: "POST" });
    expect(active.has(SESSION)).toBe(true);

    const unreg = await localApp.request(`/api/internal/sessions/${SESSION}/unregister`, { method: "POST" });
    expect(unreg.status).toBe(200);
    // Active set is now empty → idle-shutdown can fire once clients also drop...
    expect(active.size).toBe(0);
    // ...but the data store is retained so the companion UI can still read it.
    expect(localSessions.has(SESSION)).toBe(true);
  });

  // II1 — when createDaemonRoutes is given an authToken, every internal
  // route requires `Authorization: Bearer <token>`. The default `app`
  // fixture above intentionally omits the token so existing tests stay
  // focused on route logic. This block builds a separately-gated app to
  // pin the gate's wire contract.
  describe("II1 — internal route auth gate", () => {
    const TOKEN = "test-token-deadbeef";
    let gatedApp: ReturnType<typeof createDaemonRoutes>;
    let gatedSessions: Map<string, FileStore>;

    beforeEach(() => {
      gatedSessions = new Map();
      const gatedMeta = new Map<string, SessionMeta>();
      gatedApp = createDaemonRoutes(
        gatedSessions,
        gatedMeta,
        (sid) => {
          const s = new FileStore(tmpDir, sid);
          gatedSessions.set(sid, s);
          return s;
        },
        () => {},
        undefined,
        undefined,
        TOKEN,
      );
    });

    it("401s when Authorization header is absent", async () => {
      const res = await gatedApp.request(`/api/internal/sessions/${SESSION}/register`, {
        method: "POST",
      });
      expect(res.status).toBe(401);
      const body = await res.json();
      expect(body.code).toBe("daemon_auth_required");
    });

    it("401s when Authorization is present but the token is wrong", async () => {
      const res = await gatedApp.request(`/api/internal/sessions/${SESSION}/register`, {
        method: "POST",
        headers: { Authorization: "Bearer wrong-token" },
      });
      expect(res.status).toBe(401);
    });

    it("accepts the request when Authorization matches the daemon's token", async () => {
      const res = await gatedApp.request(`/api/internal/sessions/${SESSION}/register`, {
        method: "POST",
        headers: { Authorization: `Bearer ${TOKEN}` },
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.status).toBe("registered");
    });

    it("auth gate ONLY guards /api/internal/* (not public routes)", async () => {
      // The gate is mounted on /api/internal/*; public routes like
      // /api/daemon-info live in routes.ts and have their own posture.
      // Pin that the gate doesn't bleed onto the daemon-routes-side mounts
      // that aren't under /api/internal/ (none today, but the test
      // prevents an accidental `app.use("*", ...)` regression).
      const res = await gatedApp.request("/some-unrelated-path");
      // 404 (not 401) — auth gate didn't fire on a non-/api/internal path.
      expect(res.status).toBe(404);
    });
  });

  it("creates an artifact via the internal API", async () => {
    // Register first
    await app.request(`/api/internal/sessions/${SESSION}/register`, { method: "POST" });

    const res = await app.request(`/api/internal/sessions/${SESSION}/artifacts`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: "art_test_1",
        type: "research",
        title: "Test Finding",
        content: { summary: "test" },
      }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.artifact.id).toBe("art_test_1");
    expect(body.artifact.type).toBe("research");

    // Verify broadcast was called. B2 also emits a throttled agent_activity
    // heartbeat on internal traffic — filter to the event under test rather
    // than assuming the artifact_created is the ONLY broadcast.
    const created = broadcasts.filter((b) => b.event.type === "artifact_created");
    expect(created).toHaveLength(1);
    expect(created[0].sessionId).toBe(SESSION);
  });

  it("returns artifacts for a session", async () => {
    await app.request(`/api/internal/sessions/${SESSION}/register`, { method: "POST" });
    await app.request(`/api/internal/sessions/${SESSION}/artifacts`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: "a1", type: "research", title: "T", content: {} }),
    });

    const res = await app.request(`/api/internal/sessions/${SESSION}/artifacts`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.artifacts).toHaveLength(1);
  });

  it("adds a comment and broadcasts", async () => {
    await app.request(`/api/internal/sessions/${SESSION}/register`, { method: "POST" });

    const res = await app.request(`/api/internal/sessions/${SESSION}/comments`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: "cmt_1", artifactId: "art_1", content: "Nice", author: "human" }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.comment.content).toBe("Nice");
    expect(broadcasts.some((b) => b.event.type === "comment_added")).toBe(true);
  });

  it("records and resolves a decision", async () => {
    await app.request(`/api/internal/sessions/${SESSION}/register`, { method: "POST" });

    await app.request(`/api/internal/sessions/${SESSION}/decisions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        decisionId: "dec_1",
        artifactId: "art_1",
        context: "Which pattern?",
        options: [{ id: "a", title: "A" }],
      }),
    });

    // Check pending
    const pendingRes = await app.request(`/api/internal/sessions/${SESSION}/decisions/pending`);
    const pending = await pendingRes.json();
    expect(pending.decisions).toHaveLength(1);

    // Resolve
    await app.request(`/api/internal/sessions/${SESSION}/decisions/dec_1/resolve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ optionId: "a", reasoning: "Best choice" }),
    });

    // Check resolved
    const resolvedRes = await app.request(`/api/internal/sessions/${SESSION}/decisions/resolved`);
    const resolved = await resolvedRes.json();
    expect(resolved.decisions).toHaveLength(1);
    expect(resolved.decisions[0].response.optionId).toBe("a");
  });

  it("records and resolves a plan review", async () => {
    await app.request(`/api/internal/sessions/${SESSION}/register`, { method: "POST" });

    await app.request(`/api/internal/sessions/${SESSION}/plan-reviews`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ artifactId: "art_plan_1" }),
    });

    const pendingRes = await app.request(`/api/internal/sessions/${SESSION}/plan-reviews/pending`);
    const pending = await pendingRes.json();
    expect(pending.reviews).toHaveLength(1);

    await app.request(`/api/internal/sessions/${SESSION}/plan-reviews/art_plan_1/resolve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ verdict: "approved", feedback: "LGTM" }),
    });

    const verdictRes = await app.request(`/api/internal/sessions/${SESSION}/plan-reviews/art_plan_1/verdict`);
    const verdict = await verdictRes.json();
    expect(verdict.verdict).toBe("approved");
    expect(verdict.feedback).toBe("LGTM");
  });

  it("returns session state", async () => {
    await app.request(`/api/internal/sessions/${SESSION}/register`, { method: "POST" });
    await app.request(`/api/internal/sessions/${SESSION}/artifacts`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: "a1", type: "research", title: "T", content: {} }),
    });

    const res = await app.request(`/api/internal/sessions/${SESSION}/state`);
    const state = await res.json();
    expect(state.sessionId).toBe(SESSION);
    expect(state.artifacts).toHaveLength(1);
  });

  it("manages autonomy level", async () => {
    await app.request(`/api/internal/sessions/${SESSION}/register`, { method: "POST" });

    await app.request(`/api/internal/sessions/${SESSION}/autonomy`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ level: "balanced" }),
    });

    const res = await app.request(`/api/internal/sessions/${SESSION}/autonomy`);
    const body = await res.json();
    expect(body.level).toBe("balanced");
  });

  it("manages session memory", async () => {
    await app.request(`/api/internal/sessions/${SESSION}/register`, { method: "POST" });

    await app.request(`/api/internal/sessions/${SESSION}/memory/approved`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ description: "Service pattern" }),
    });
    await app.request(`/api/internal/sessions/${SESSION}/memory/rejected`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ description: "Inline refactor" }),
    });

    const res = await app.request(`/api/internal/sessions/${SESSION}/memory`);
    const memory = await res.json();
    expect(memory.approvedPatterns).toContain("Service pattern");
    expect(memory.rejectedApproaches.map((r: any) => r.description)).toContain("Inline refactor");
  });

  it("BB8 — memory/rejected returns 400 validation_error on missing description (not a 500)", async () => {
    await app.request(`/api/internal/sessions/${SESSION}/register`, { method: "POST" });
    const res = await app.request(`/api/internal/sessions/${SESSION}/memory/rejected`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reason: "no description here" }),
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.code).toBe("validation_error");
  });

  it("BB8 — memory/approved returns 400 validation_error on non-string description", async () => {
    await app.request(`/api/internal/sessions/${SESSION}/register`, { method: "POST" });
    const res = await app.request(`/api/internal/sessions/${SESSION}/memory/approved`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ description: 42 }),
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.code).toBe("validation_error");
  });

  it("BB8 — memory/rejected accepts the documented typed-object shape", async () => {
    await app.request(`/api/internal/sessions/${SESSION}/register`, { method: "POST" });
    const res = await app.request(`/api/internal/sessions/${SESSION}/memory/rejected`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        description: "use bcrypt rounds=4",
        reason: "brute-forceable",
        concept: "weak password hashing",
      }),
    });
    expect(res.status).toBe(200);
    const memRes = await app.request(`/api/internal/sessions/${SESSION}/memory`);
    const memory = await memRes.json();
    const entry = memory.rejectedApproaches.find((r: any) => r.description === "use bcrypt rounds=4");
    expect(entry).toBeDefined();
    expect(entry.reason).toBe("brute-forceable");
  });

  it("exposes guardrails and team-preferences routes", async () => {
    await app.request(`/api/internal/sessions/${SESSION}/register`, { method: "POST" });

    const gRes = await app.request(`/api/internal/sessions/${SESSION}/guardrails`);
    expect(gRes.status).toBe(200);
    const gBody = await gRes.json();
    expect(Array.isArray(gBody.guardrails)).toBe(true);

    const tRes = await app.request(`/api/internal/sessions/${SESSION}/team-preferences`);
    expect(tRes.status).toBe(200);
    const tBody = await tRes.json();
    expect(Array.isArray(tBody.preferences)).toBe(true);
  });

  it("lists active sessions", async () => {
    await app.request(`/api/internal/sessions/sess_1/register`, { method: "POST" });
    await app.request(`/api/internal/sessions/sess_2/register`, { method: "POST" });

    const res = await app.request("/api/internal/sessions");
    const body = await res.json();
    expect(body.sessions).toHaveLength(2);
    expect(body.sessions.map((s: any) => s.sessionId)).toContain("sess_1");
    expect(body.sessions.map((s: any) => s.sessionId)).toContain("sess_2");
  });

  it("unregisters a session", async () => {
    await app.request(`/api/internal/sessions/${SESSION}/register`, { method: "POST" });
    await app.request(`/api/internal/sessions/${SESSION}/artifacts`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: "a1", type: "research", title: "T", content: {} }),
    });

    const res = await app.request(`/api/internal/sessions/${SESSION}/unregister`, { method: "POST" });
    expect(res.status).toBe(200);

    // Session data should still be accessible (persisted)
    const stateRes = await app.request(`/api/internal/sessions/${SESSION}/state`);
    const state = await stateRes.json();
    expect(state.artifacts).toHaveLength(1);
  });

  it("acknowledges comments", async () => {
    await app.request(`/api/internal/sessions/${SESSION}/register`, { method: "POST" });

    // Add a comment
    const addRes = await app.request(`/api/internal/sessions/${SESSION}/comments`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: "cmt_1", artifactId: "art_1", content: "Test", author: "human" }),
    });
    const { comment } = await addRes.json();

    // Check unacknowledged
    const unackRes = await app.request(`/api/internal/sessions/${SESSION}/comments/unacknowledged`);
    const unack = await unackRes.json();
    expect(unack.comments).toHaveLength(1);

    // Acknowledge
    await app.request(`/api/internal/sessions/${SESSION}/comments/acknowledge`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ids: [comment.id] }),
    });

    // Verify acknowledged
    const unackRes2 = await app.request(`/api/internal/sessions/${SESSION}/comments/unacknowledged`);
    const unack2 = await unackRes2.json();
    expect(unack2.comments).toHaveLength(0);
  });

  // Y3' — orphan-session prevention. Pre-Y3', any internal-API hit
  // silently created an empty FileStore; this reopened the U0.6 orphan
  // class. Now /register is the only legitimate creator; everything else
  // 404s loud.
  describe("Y3' — requireStore (404 on unregistered session)", () => {
    it("returns 404 with code=session_not_registered for read on unknown session", async () => {
      const res = await app.request(`/api/internal/sessions/never_registered/state`);
      expect(res.status).toBe(404);
      const body = await res.json();
      expect(body.code).toBe("session_not_registered");
      // No phantom store materialized.
      expect(sessions.has("never_registered")).toBe(false);
    });

    it("rejects recovered for an unknown session without broadcasting recovery or activity", async () => {
      const before = broadcasts.length;
      const res = await app.request(`/api/internal/sessions/never_registered/recovered`, {
        method: "POST",
      });

      expect(res.status).toBe(404);
      expect((await res.json()).code).toBe("session_not_registered");
      expect(broadcasts.slice(before)).toEqual([]);
    });

    it("returns 404 for write on unknown session (artifacts POST)", async () => {
      const res = await app.request(`/api/internal/sessions/never_registered/artifacts`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: "art_x", type: "research", title: "x", content: {} }),
      });
      expect(res.status).toBe(404);
      expect(sessions.has("never_registered")).toBe(false);
    });

    it("/register IS the legitimate creator — succeeds + materializes the store", async () => {
      expect(sessions.has("brand_new")).toBe(false);
      const res = await app.request(`/api/internal/sessions/brand_new/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "x", project: "y" }),
      });
      expect(res.status).toBe(200);
      expect(sessions.has("brand_new")).toBe(true);
    });

    it("re-register is idempotent — adopts the existing store, doesn't replace it", async () => {
      await app.request(`/api/internal/sessions/${SESSION}/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      const storeBefore = sessions.get(SESSION);
      // Seed an artifact so we'd notice if the store got replaced.
      await app.request(`/api/internal/sessions/${SESSION}/artifacts`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: "art_r", type: "research", title: "r", content: {} }),
      });
      // Re-register.
      await app.request(`/api/internal/sessions/${SESSION}/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(sessions.get(SESSION)).toBe(storeBefore);
      expect(storeBefore!.getArtifacts()).toHaveLength(1);
    });
  });

  describe("Y3' — project binding (/register expectedProjectRoot)", () => {
    it("403 with code=project_mismatch when wrapper expects a different project", async () => {
      const localApp = createDaemonRoutes(
        new Map(),
        new Map(),
        createTestSession,
        () => {},
        undefined,
        "/projects/A",
      );
      const res = await localApp.request(`/api/internal/sessions/sess/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ expectedProjectRoot: "/projects/B" }),
      });
      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body.code).toBe("project_mismatch");
      expect(body.projectRoot).toBe("/projects/A");
    });

    it("200 when expectedProjectRoot matches", async () => {
      const localApp = createDaemonRoutes(
        new Map(),
        new Map(),
        createTestSession,
        () => {},
        undefined,
        "/projects/A",
      );
      const res = await localApp.request(`/api/internal/sessions/sess/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ expectedProjectRoot: "/projects/A" }),
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.projectRoot).toBe("/projects/A");
    });

    it("200 when expectedProjectRoot is omitted (back-compat with older wrappers)", async () => {
      const localApp = createDaemonRoutes(
        new Map(),
        new Map(),
        createTestSession,
        () => {},
        undefined,
        "/projects/A",
      );
      const res = await localApp.request(`/api/internal/sessions/sess/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(res.status).toBe(200);
    });
  });

  // Z1 — preflight trace round-trip through the internal API. Pre-Z1
  // these routes didn't exist; persistPreflightTrace silently no-op'd
  // against DaemonClient so users running via the daemon (production)
  // got the broadcast but no sidecar persistence — the breadcrumb
  // disappeared on refresh.
  describe("Z1 — preflight trace round-trip", () => {
    const TRACE = {
      version: 1 as const,
      at: "2026-04-30T12:00:00.000Z",
      artifactId: "art_z1",
      toolName: "present_findings",
      decision: "admitted" as const,
      consideredCount: 3,
      consideredConcepts: [{ source: "session" as const, concept: "x" }],
      nearMisses: [],
    };

    it("POST /preflight-traces/:artifactId persists; GET reads it back", async () => {
      await app.request(`/api/internal/sessions/${SESSION}/register`, { method: "POST" });
      const postRes = await app.request(
        `/api/internal/sessions/${SESSION}/preflight-traces/art_z1`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ trace: TRACE }),
        },
      );
      expect(postRes.status).toBe(200);
      const getRes = await app.request(
        `/api/internal/sessions/${SESSION}/preflight-traces/art_z1`,
      );
      expect(getRes.status).toBe(200);
      const body = await getRes.json();
      expect(body.trace.consideredCount).toBe(3);
      expect(body.trace.consideredConcepts[0].concept).toBe("x");
    });

    it("GET returns null for an artifact with no recorded trace", async () => {
      await app.request(`/api/internal/sessions/${SESSION}/register`, { method: "POST" });
      const res = await app.request(
        `/api/internal/sessions/${SESSION}/preflight-traces/art_never`,
      );
      expect(res.status).toBe(200);
      expect((await res.json()).trace).toBeNull();
    });

    it("404s for an unregistered session (Y3' contract holds for Z1 routes)", async () => {
      const res = await app.request(
        `/api/internal/sessions/never/preflight-traces/art_x`,
      );
      expect(res.status).toBe(404);
    });
  });
});

// --- DaemonClient (via real HTTP server) ---

describe("DaemonClient", () => {
  let server: any;
  let client: DaemonClient;
  let TEST_PORT: number; // OS-assigned via port 0 (was a hardcoded 13847, which raced parallel workers for the slot)
  const SESSION = "client_test_session";

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dp-client-test-"));
    sessions = new Map();
    broadcasts = [];
    sessionMeta = new Map();
    const routes = createDaemonRoutes(
      sessions,
      sessionMeta,
      (id) => { const s = new FileStore(tmpDir, id); sessions.set(id, s); return s; },
      (sid, event) => broadcasts.push({ sessionId: sid, event }),
    );

    TEST_PORT = await new Promise<number>((resolve) => {
      server = serve({ fetch: routes.fetch, port: 0 }, (info) => resolve(info.port));
    });
    client = new DaemonClient(TEST_PORT, SESSION);
    await client.register();
  });

  afterAll(() => {
    server?.close?.();
    // Force flush all stores before cleanup
    for (const store of sessions.values()) store.forceFlush();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("creates and retrieves artifacts", async () => {
    const artifact = await client.createArtifact({
      id: "art_c1",
      type: "research",
      title: "Client Test Finding",
      content: { summary: "hello" },
    });
    expect(artifact.id).toBe("art_c1");
    expect(artifact.title).toBe("Client Test Finding");

    const artifacts = await client.getArtifacts();
    expect(artifacts).toHaveLength(1);
    expect(artifacts[0].id).toBe("art_c1");
  });

  it("Phase 3 — a severed connection with no recovery binding throws the clear sleep message, not a raw fetch error", async () => {
    // Nothing listening on this port → fetch rejects (ECONNREFUSED), mimicking
    // a sleep-severed socket. No expectedProjectRoot → recovery is refused
    // (AA6.4), so the wrapper should surface the actionable message rather than
    // the raw "fetch failed / socket connection closed unexpectedly".
    const dead = new DaemonClient(59999, "s_dead");
    await expect(
      dead.createArtifact({ id: "art_dead", type: "research", title: "x", content: { summary: "x" } }),
    ).rejects.toThrow(/daemon connection lost \(likely after host sleep\)/);
  });

  it("adds and retrieves comments", async () => {
    const comment = await client.addComment({
      id: "cmt_c1",
      artifactId: "art_c1",
      content: "Great work",
      author: "human",
    });
    expect(comment.content).toBe("Great work");

    const unack = await client.getUnacknowledgedComments();
    expect(unack.length).toBeGreaterThanOrEqual(1);

    await client.acknowledgeComments([comment.id]);
    const unack2 = await client.getUnacknowledgedComments();
    expect(unack2.length).toBe(0);
  });

  it("records and resolves decisions", async () => {
    await client.recordDecisionRequest({
      decisionId: "dec_c1",
      artifactId: "art_c1",
      context: "Test decision",
      options: [{ id: "a", title: "Option A" }],
    });

    const pending = await client.getPendingDecisions();
    expect(pending).toHaveLength(1);

    await client.resolveDecision("dec_c1", "a", "Best option");

    const response = await client.getDecisionResponse("dec_c1");
    expect(response?.optionId).toBe("a");

    const resolved = await client.getResolvedDecisions();
    expect(resolved).toHaveLength(1);

    await client.acknowledgeDecisions(["dec_c1"]);
    const resolved2 = await client.getResolvedDecisions();
    expect(resolved2).toHaveLength(0);
  });

  it("records and resolves plan reviews", async () => {
    await client.recordPlanReview("art_plan_c1");

    const pending = await client.getPendingPlanReviews();
    expect(pending).toHaveLength(1);

    await client.resolvePlanReview("art_plan_c1", "approved", "Ship it");

    const verdict = await client.getPlanReviewVerdict("art_plan_c1");
    expect(verdict?.verdict).toBe("approved");
    expect(verdict?.feedback).toBe("Ship it");
  });

  it("manages autonomy level", async () => {
    await client.setAutonomyLevel("autonomous");
    const level = await client.getAutonomyLevel();
    expect(level).toBe("autonomous");
  });

  it("manages session memory", async () => {
    await client.recordApprovedPattern({ description: "Service layer" });
    await client.recordRejectedApproach({ description: "God object" });

    const memory = await client.getSessionMemory();
    expect(memory.approvedPatterns).toContain("Service layer");
    expect(memory.rejectedApproaches.map((r) => r.description)).toContain("God object");
  });

  it("returns full state", async () => {
    const state = await client.getFullState();
    expect(state.sessionId).toBe(SESSION);
    expect(state.artifacts.length).toBeGreaterThanOrEqual(1);
  });

  it("returns session ID without HTTP call", () => {
    expect(client.getSessionId()).toBe(SESSION);
  });

  it("returns engagement metrics", async () => {
    const metrics = await client.getEngagementMetrics();
    expect(metrics).toHaveProperty("avgReviewLatencyMs");
    expect(metrics).toHaveProperty("commentDensity");
    expect(metrics).toHaveProperty("approvalRate");
  });

  it("renames artifacts", async () => {
    await client.renameArtifact("art_c1", "Renamed Finding");
    const artifacts = await client.getArtifacts();
    const renamed = artifacts.find((a) => a.id === "art_c1");
    expect(renamed?.title).toBe("Renamed Finding");
  });

  it("updates artifact status", async () => {
    await client.updateArtifactStatus("art_c1", "approved");
    const artifacts = await client.getArtifacts();
    const updated = artifacts.find((a) => a.id === "art_c1");
    expect(updated?.status).toBe("approved");
  });

  // Z1 — preflight trace round-trip via DaemonClient (the production path).
  it("Z1: recordPreflightTrace + getPreflightTrace roundtrip", async () => {
    const trace = {
      version: 1 as const,
      at: "2026-04-30T12:00:00.000Z",
      artifactId: "art_c1",
      toolName: "present_findings",
      decision: "admitted" as const,
      consideredCount: 7,
      consideredConcepts: [
        { source: "session" as const, concept: "global mutable state", reason: "testability" },
      ],
      nearMisses: [],
    };
    await client.recordPreflightTrace("art_c1", trace);
    const got = await client.getPreflightTrace("art_c1");
    expect(got?.consideredCount).toBe(7);
    expect(got?.consideredConcepts[0].concept).toBe("global mutable state");
  });

  it("Z1: getPreflightTrace returns null for an artifact with no trace", async () => {
    const got = await client.getPreflightTrace("art_no_trace_yet");
    expect(got).toBeNull();
  });

  // Z1 — auto-recover when the daemon's session map is wiped (e.g. daemon
  // process restart while the wrapper's still alive). Pre-Z1 every
  // subsequent call returned 404 silently — `data.artifacts === undefined`
  // — and the wrapper had no idea it had gone stale.
  //
  // We can't simulate a daemon restart by mutating the outer `sessions`
  // variable: createDaemonRoutes captures its sessions param by value at
  // call time, so the running server has its own reference (the test's
  // var reassignments in beforeEach are invisible to it). Instead, prove
  // the retry path works by constructing a NEW client whose sessionId
  // was never registered — first call must auto-register + retry, not
  // throw or return undefined.
  it("Z1: auto-re-registers and retries on 404 session_not_registered", async () => {
    const freshClient = new DaemonClient(TEST_PORT, "z1_fresh_session");
    // No register() call yet — first request hits the daemon with an
    // unknown sessionId, gets 404 session_not_registered, and the
    // request() helper replays register() before retrying.
    const arts = await freshClient.getArtifacts();
    expect(Array.isArray(arts)).toBe(true);
  });

  // AA2 — meta-cache ordering, daemon_resumed broadcast, hand-rolled
  // fetches routed through request().
  describe("AA2 — recovery polish", () => {
    it("AA2: 403 project_mismatch CLEARS lastRegisterMeta (no replay of bad meta)", async () => {
      // Spin a tiny daemon-routes app pinned to a different projectRoot so
      // /register 403s on a mismatched expectedProjectRoot.
      const localApp = createDaemonRoutes(
        new Map(),
        new Map(),
        (id) => { const s = new FileStore(tmpDir, id); return s; },
        () => {},
        undefined,
        "/projects/A",
      );
      // port 0 here too — `TEST_PORT + 1` was only safe with a hardcoded base.
      let localServer: any;
      const localPort = await new Promise<number>((resolve) => {
        localServer = serve({ fetch: localApp.fetch, port: 0 }, (info) => resolve(info.port));
      });
      const c = new DaemonClient(localPort, "aa2_meta");
      await expect(
        c.register({ expectedProjectRoot: "/projects/B" }),
      ).rejects.toThrow(/project_mismatch|project mismatch/);
      // Inspect the private field via cast to confirm clearance — this
      // is the load-bearing assertion: pre-AA2 the bad meta would still
      // be cached after the throw.
      expect((c as any).lastRegisterMeta).toBeUndefined();
      localServer?.close?.();
    });

    it("AA2: successful register CACHES meta only after the response is OK", async () => {
      const c = new DaemonClient(TEST_PORT, "aa2_cache_session");
      await c.register({ title: "x", project: "y", expectedProjectRoot: undefined });
      expect((c as any).lastRegisterMeta).toEqual({ title: "x", project: "y", expectedProjectRoot: undefined });
    });

    async function withAuthenticatedRecovery(
      run: (fixture: {
        root: string;
        token: string;
        port: number;
        stores: Map<string, FileStore>;
        meta: Map<string, SessionMeta>;
        events: Array<{ sessionId: string; event: any }>;
        calls: Array<{ path: string; auth: string | undefined; hash: string | undefined }>;
      }) => Promise<void>,
      recoveredStatus?: 401 | 404 | 503,
    ) {
      const authRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dp-auth-recovery-"));
      const authToken = "recovery-test-token";
      const authSessions = new Map<string, FileStore>();
      const authMeta = new Map<string, SessionMeta>();
      const allStores = new Set<FileStore>();
      const authBroadcasts: Array<{ sessionId: string; event: any }> = [];
      const calls: Array<{ path: string; auth: string | undefined; hash: string | undefined }> = [];
      const authRoutes = createDaemonRoutes(
        authSessions,
        authMeta,
        (id) => {
          const store = new FileStore(authRoot, id);
          authSessions.set(id, store);
          allStores.add(store);
          return store;
        },
        (sessionId, event) => authBroadcasts.push({ sessionId, event }),
        undefined,
        authRoot,
        authToken,
      );
      const guardedApp = new Hono();
      guardedApp.use("/api/internal/*", projectHashGate(projectHashOf(authRoot)));
      guardedApp.use("/api/internal/*", async (c, next) => {
        calls.push({ path: c.req.path, auth: c.req.header("Authorization"), hash: c.req.header("X-Project-Hash") });
        if (recoveredStatus && c.req.path.endsWith("/recovered")) {
          return c.json({
            error: `recovery notification rejected (${recoveredStatus})`,
            code: recoveredStatus === 401 ? "daemon_auth_required" : "session_not_registered",
          }, recoveredStatus);
        }
        await next();
      });
      guardedApp.route("/", authRoutes);
      let authServer: any;
      const authPort = await new Promise<number>((resolve) => {
        authServer = serve({ fetch: guardedApp.fetch, port: 0 }, (info) => resolve(info.port));
      });

      try {
        await run({ root: authRoot, token: authToken, port: authPort, stores: authSessions, meta: authMeta, events: authBroadcasts, calls });
      } finally {
        await new Promise<void>((resolve, reject) => authServer.close((err?: Error) => err ? reject(err) : resolve()));
        for (const store of allStores) store.dispose();
        fs.rmSync(authRoot, { recursive: true, force: true });
      }
    }

    it("AA2: authenticated, project-bound auto-recovery retries and broadcasts daemon_resumed", async () => {
      await withAuthenticatedRecovery(async ({ root, token, port, stores, meta, events, calls }) => {
        const sessionId = "aa2_auth_recover_session";
        const authClient = new DaemonClient(port, sessionId, root, token);
        await authClient.register({ expectedProjectRoot: root, label: "Review worker" });
        stores.get(sessionId)?.dispose();
        stores.delete(sessionId); // daemon restart: live process, empty session map
        meta.delete(sessionId);

        const artifacts = await authClient.getArtifacts();
        expect(artifacts).toEqual([]); // original request retried successfully
        expect(meta.get(sessionId)?.label).toBe("Review worker");

        await expect.poll(() => events).toContainEqual({
          sessionId,
          event: { type: "daemon_resumed", sessionId },
        });
        expect(calls.filter((call) => call.path.endsWith("/recovered"))).toEqual([{
          path: `/api/internal/sessions/${sessionId}/recovered`,
          auth: `Bearer ${token}`,
          hash: projectHashOf(root),
        }]);
        expect(calls.filter((call) => call.path.endsWith("/register"))).toHaveLength(2);
        expect(calls.filter((call) => call.path.endsWith("/artifacts"))).toHaveLength(2);
      });
    });

    it.each([401, 404, 503] as const)("AA2: recovered %i is nonfatal and never starts another recovery", async (status) => {
      const warning = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        await withAuthenticatedRecovery(async ({ root, token, port, stores, events, calls }) => {
          const sessionId = "aa2_failed_notification";
          const authClient = new DaemonClient(port, sessionId, root, token);
          await authClient.register({ expectedProjectRoot: root });
          stores.get(sessionId)?.dispose();
          stores.delete(sessionId);

          await expect(authClient.getArtifacts()).resolves.toEqual([]);
          await expect.poll(() => warning.mock.calls.length).toBe(1);
          expect(warning.mock.calls[0][0]).toContain(`recovery notification rejected (${status})`);
          expect(events.some(({ event }) => event.type === "daemon_resumed")).toBe(false);
          expect(calls.filter((call) => call.path.endsWith("/recovered"))).toHaveLength(1);
          expect(calls.filter((call) => call.path.endsWith("/register"))).toHaveLength(2);
          expect(calls.filter((call) => call.path.endsWith("/artifacts"))).toHaveLength(2);
        }, status);
      } finally {
        warning.mockRestore();
      }
    });

    it("AA2: recovery notification uses the rotated token after registration", async () => {
      await withAuthenticatedRecovery(async ({ root, token, port, stores, events, calls }) => {
        fs.mkdirSync(path.join(root, ".deeppairing"), { recursive: true });
        fs.writeFileSync(path.join(root, ".deeppairing", "daemon.json"), JSON.stringify({ authToken: token }));
        const sessionId = "aa2_rotated_recovery";
        const authClient = new DaemonClient(port, sessionId, root, "expired-token");
        await authClient.register({ expectedProjectRoot: root });
        stores.get(sessionId)?.dispose();
        stores.delete(sessionId);

        await expect(authClient.getArtifacts()).resolves.toEqual([]);
        await expect.poll(() => events.some(({ event }) => event.type === "daemon_resumed")).toBe(true);
        expect(calls.filter((call) => call.path.endsWith("/recovered"))[0]?.auth).toBe(`Bearer ${token}`);
        expect(calls.filter((call) => call.path.endsWith("/register"))).toHaveLength(3);
      });
    });

    it("AA2: a wrong-project recovery request cannot register or broadcast", async () => {
      await withAuthenticatedRecovery(async ({ root, token, port, stores, events, calls }) => {
        const authClient = new DaemonClient(port, "aa2_wrong_project", `${root}-other`, token);
        await expect(authClient.getArtifacts()).rejects.toMatchObject({ status: 403, code: "project_hash_mismatch" });
        expect(stores.size).toBe(0);
        expect(events).toEqual([]);
        expect(calls).toEqual([]); // hash gate rejects before the route transport
      });
    });

    it("AA2: searchSessions throws on non-2xx instead of returning [] silently", async () => {
      // The test daemon doesn't mount /api/search (that's a public-route
      // app, not daemon-routes), so the call hits a 404. Pre-AA2 the
      // hand-rolled fetch swallowed the status and returned []; now
      // requestPublic throws with the structured [deepPairing] prefix.
      // This IS the load-bearing assertion — silent-fail → loud-fail.
      await expect(client.searchSessions("anything")).rejects.toThrow(/deepPairing/);
    });

    // AA6.4 — auto-recover refuses to silently rebind when register meta
    // lacked expectedProjectRoot. Production wrappers always pass it;
    // this guard catches non-standalone callers (tests, future plugins,
    // IDE extensions) so a daemon swap during a session can't bind to
    // the wrong project under their feet.
    it("AA6.4: retry path REFUSES when register meta has no expectedProjectRoot", async () => {
      // Can't simulate "wipe daemon map" from the test side (the running
      // server captured `sessions` by parameter at beforeAll time, so
      // `sessions.delete()` here doesn't affect its view — same caveat
      // as the AA2 test above). Instead: use a sessionId the daemon
      // doesn't know about so the first call genuinely 404s, AND
      // pre-populate lastRegisterMeta WITHOUT expectedProjectRoot so
      // the recover path's AA6.4 check fires.
      const c = new DaemonClient(TEST_PORT, "aa6_unknown_no_root");
      // Skip register() entirely; reach in to set lastRegisterMeta to
      // the without-binding shape the guard catches.
      (c as any).lastRegisterMeta = { title: "x", project: "y" };
      await expect(c.getArtifacts()).rejects.toThrow(
        /retry refused — register meta lacks expectedProjectRoot binding/,
      );
    });

    it("AA6.4: retry path SUCCEEDS when register meta carries expectedProjectRoot", async () => {
      const c = new DaemonClient(TEST_PORT, "aa6_unknown_with_root");
      (c as any).lastRegisterMeta = {
        title: "x", project: "y", expectedProjectRoot: "/projects/test",
      };
      // The recover path will register() with the binding — daemon
      // doesn't enforce a specific projectRoot in this test fixture, so
      // the register succeeds and the retry proceeds.
      const arts = await c.getArtifacts();
      expect(Array.isArray(arts)).toBe(true);
    });
  });

  describe("DD4 — DaemonClient register() handles both 403 codes", () => {
    function mockFetch403(code: string, errorMsg?: string) {
      const calls: any[] = [];
      const stub = (async (url: any, init?: any) => {
        calls.push({ url: String(url), init });
        return new Response(
          JSON.stringify({ code, error: errorMsg ?? `daemon-side ${code} message` }),
          { status: 403, headers: { "Content-Type": "application/json" } },
        );
      });
      return { calls, stub };
    }

    it("project_hash_mismatch (CC6 middleware path) gets the doctor-evict copy", async () => {
      const { stub } = mockFetch403("project_hash_mismatch");
      const realFetch = global.fetch;
      global.fetch = stub as any;
      try {
        const c = new DaemonClient(TEST_PORT, "dd4_session_a", "/some/root");
        await expect(c.register({ expectedProjectRoot: "/some/root" })).rejects.toThrow(
          /project_hash_mismatch.*doctor --fix/,
        );
      } finally {
        global.fetch = realFetch;
      }
    });

    it("project_mismatch (legacy /register handler path) preserves the daemon's nicer error field", async () => {
      const { stub } = mockFetch403("project_mismatch", "expected /a but daemon serves /b");
      const realFetch = global.fetch;
      global.fetch = stub as any;
      try {
        const c = new DaemonClient(TEST_PORT, "dd4_session_b", "/a");
        await expect(c.register({ expectedProjectRoot: "/a" })).rejects.toThrow(
          /project_mismatch.*expected \/a but daemon serves \/b/,
        );
      } finally {
        global.fetch = realFetch;
      }
    });
  });

  describe("CC6 — DaemonClient stamps X-Project-Hash on every request", () => {
    // These tests run with fetch fully mocked so they exercise just the
    // DaemonClient's header-injection logic — independent of any daemon
    // route's middleware. The route-side enforcement is covered separately
    // in routes.test.ts (AA4 X-Project-Hash binding).

    function mockFetchOk() {
      const calls: Array<{ url: string; headers: Record<string, string> }> = [];
      const stub = (async (url: any, init?: any) => {
        calls.push({
          url: String(url),
          headers: { ...(init?.headers ?? {}) } as Record<string, string>,
        });
        return new Response(JSON.stringify({ artifacts: [], sessions: [], status: "ok" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      });
      return { calls, stub };
    }

    it("attaches X-Project-Hash on session-scoped requests when constructed with projectRoot", async () => {
      const { calls, stub } = mockFetchOk();
      const realFetch = global.fetch;
      global.fetch = stub as any;
      try {
        const c = new DaemonClient(TEST_PORT, "cc6_session", "/some/project/root");
        await c.register({ expectedProjectRoot: "/some/project/root" });
        await c.getArtifacts();
        const sessionScoped = calls.filter((k) => k.url.includes("/api/internal/sessions/"));
        expect(sessionScoped.length).toBeGreaterThan(0);
        for (const k of sessionScoped) {
          expect(k.headers["X-Project-Hash"]).toMatch(/^[a-f0-9]{8}$/);
        }
      } finally {
        global.fetch = realFetch;
      }
    });

    it("attaches X-Project-Hash on requestPublic calls (e.g. listPastSessions)", async () => {
      const { calls, stub } = mockFetchOk();
      const realFetch = global.fetch;
      global.fetch = stub as any;
      try {
        const c = new DaemonClient(TEST_PORT, "cc6_public_session", "/another/root");
        await c.listPastSessions();
        const publicCall = calls.find((k) => k.url.endsWith("/api/sessions"));
        expect(publicCall).toBeDefined();
        expect(publicCall!.headers["X-Project-Hash"]).toMatch(/^[a-f0-9]{8}$/);
      } finally {
        global.fetch = realFetch;
      }
    });

    it("omits the header when constructed without projectRoot (back-compat)", async () => {
      const { calls, stub } = mockFetchOk();
      const realFetch = global.fetch;
      global.fetch = stub as any;
      try {
        const c = new DaemonClient(TEST_PORT, "cc6_no_root_session"); // no third arg
        await c.register();
        await c.getArtifacts();
        for (const k of calls) {
          expect(k.headers["X-Project-Hash"]).toBeUndefined();
        }
      } finally {
        global.fetch = realFetch;
      }
    });
  });

});

// F1 — guard the WIRING (not just the logic): the original bug was a metric
// emitted on a path the daemon couldn't see. Drive DaemonClient.recordMetric
// over real HTTP into a daemon that HAS a projectRoot, and assert metrics.json
// increments. A regression in the client path (wrong route, dropped field)
// would fail here even though the unit tests pass.
describe("DaemonClient.recordMetric — production wiring (real HTTP)", () => {
  let server: any;
  let client: DaemonClient;
  let metricsRoot: string;

  beforeAll(async () => {
    metricsRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dp-metric-wire-"));
    const ss = new Map<string, FileStore>();
    const routes = createDaemonRoutes(
      ss,
      new Map(),
      (id) => { const s = new FileStore(metricsRoot, id); ss.set(id, s); return s; },
      () => {},
      undefined,
      metricsRoot, // daemonProjectRoot — so the /metrics route actually records
    );
    // port 0 — OS-assigned free port (was a hardcoded 13848).
    const port = await new Promise<number>((resolve) => {
      server = serve({ fetch: routes.fetch, port: 0 }, (info) => resolve(info.port));
    });
    client = new DaemonClient(port, "metric_wire_session");
    await client.register();
  });

  afterAll(() => {
    server?.close?.();
    for (const s of (sessions?.values?.() ?? [])) s.forceFlush();
    fs.rmSync(metricsRoot, { recursive: true, force: true });
  });

  it("records a real preflight block end-to-end (client → HTTP → /metrics → metrics.json)", async () => {
    await client.recordMetric({ kind: "preflight_block", source: "team" });
    const m = readMetrics(metricsRoot);
    expect(m.counts.preflightBlocks.total).toBe(1);
    expect(m.counts.preflightBlocks.bySource.team).toBe(1);
  });
});

// --- B2: agent-activity heartbeat ---

describe("B2 — agent_activity heartbeat on internal API traffic", () => {
  const j = (body: any) => ({ method: "POST" as const, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const heartbeats = () => broadcasts.filter((b) => b.event?.type === "agent_activity");

  it("broadcasts ONE throttled agent_activity per session for a burst of internal calls", async () => {
    await app.request(`/api/internal/sessions/s1/register`, j({}));
    // Burst: several internal calls well inside the 5s throttle window.
    await app.request(`/api/internal/sessions/s1/comments/unacknowledged`);
    await app.request(`/api/internal/sessions/s1/comments/unacknowledged`);

    const hb = heartbeats();
    expect(hb).toHaveLength(1);
    expect(hb[0].sessionId).toBe("s1");
    expect(typeof hb[0].event.at).toBe("string");
  });

  it("failed requests do NOT emit a heartbeat (unauthenticated probes can't light the indicator)", async () => {
    // No session registered → the lookup 404s; status >= 400 suppresses the beat.
    await app.request(`/api/internal/sessions/ghost/comments/unacknowledged`);
    expect(heartbeats()).toHaveLength(0);
  });
});

// --- C2: decision-consumption receipt broadcast ---

describe("C2 — decisions/acknowledge broadcasts the consumption moment", () => {
  const j = (body: any) => ({ method: "POST" as const, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

  it("acking decisions emits decisions_acknowledged with only the KNOWN ids", async () => {
    await app.request(`/api/internal/sessions/s1/register`, j({}));
    await app.request(`/api/internal/sessions/s1/decisions`, j({
      decisionId: "dec_1", artifactId: "art_1", context: "pick one",
      options: [{ id: "a", title: "A", description: "d", pros: [], cons: [], effort: "low", risk: "low", recommendation: true }],
    }));
    // Ack one real id + one the wrapper made up: the fabricated id must NOT
    // reach clients (it would render a false receipt).
    await app.request(`/api/internal/sessions/s1/decisions/acknowledge`, j({ ids: ["dec_1", "dec_bogus"] }));

    const acked = broadcasts.filter((b) => b.event?.type === "decisions_acknowledged");
    expect(acked).toHaveLength(1);
    expect(acked[0].sessionId).toBe("s1");
    expect(acked[0].event.decisionIds).toEqual(["dec_1"]);
  });

  it("acking only unknown ids broadcasts nothing", async () => {
    await app.request(`/api/internal/sessions/s1/register`, j({}));
    await app.request(`/api/internal/sessions/s1/decisions/acknowledge`, j({ ids: ["dec_ghost"] }));
    expect(broadcasts.filter((b) => b.event?.type === "decisions_acknowledged")).toHaveLength(0);
  });
});

describe("NIT — acknowledge routes return 400 (not 500) on a malformed body", () => {
  const j = (body: unknown) => ({ method: "POST" as const, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const raw = (body: string) => ({ method: "POST" as const, headers: { "Content-Type": "application/json" }, body });

  const ackRoutes = [
    "artifacts/status-changes/acknowledge",
    "comments/acknowledge",
    "decisions/acknowledge",
  ];

  for (const route of ackRoutes) {
    it(`${route}: non-JSON body → 400, null body → 400, valid { ids } → 200`, async () => {
      await app.request(`/api/internal/sessions/s1/register`, j({}));

      // Non-JSON body — pre-fix c.req.json() threw → 500.
      const bad = await app.request(`/api/internal/sessions/s1/${route}`, raw("not json at all"));
      expect(bad.status).toBe(400);

      // A literal `null` body parses but isn't an object.
      const nullBody = await app.request(`/api/internal/sessions/s1/${route}`, raw("null"));
      expect(nullBody.status).toBe(400);

      // A well-formed body still works.
      const ok = await app.request(`/api/internal/sessions/s1/${route}`, j({ ids: [] }));
      expect(ok.status).toBe(200);
    });
  }
});

describe("#464 review — the INTERNAL resolve route has the same stale-resolve guard", () => {
  const j = (body: any) => ({ method: "POST" as const, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const seed = async (sid: string) => {
    await app.request(`/api/internal/sessions/${sid}/register`, j({}));
    await app.request(`/api/internal/sessions/${sid}/decisions`, j({
      decisionId: "dec_g", artifactId: "art_g", context: "Which?",
      options: [{ id: "a", title: "A" }, { id: "b", title: "B" }],
    }));
  };

  it("a different pick on an answered decision is a 409 carrying the recorded answer; the answer is kept", async () => {
    await seed("s_g1");
    expect((await app.request(`/api/internal/sessions/s_g1/decisions/dec_g/resolve`, j({ optionId: "a", reasoning: "first" }))).status).toBe(200);
    const res = await app.request(`/api/internal/sessions/s_g1/decisions/dec_g/resolve`, j({ optionId: "b" }));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "verdict_already_final", resolution: { optionId: "a", reasoning: "first" } });
    expect(sessions.get("s_g1")!.getDecisionResponse("dec_g")?.optionId).toBe("a");
  });

  it("the same pick again is a TRUE no-op: reasoning and resolvedAt are not rewritten", async () => {
    await seed("s_g2");
    await app.request(`/api/internal/sessions/s_g2/decisions/dec_g/resolve`, j({ optionId: "a", reasoning: "first" }));
    const before = sessions.get("s_g2")!.getDecision("dec_g")!.resolvedAt;
    await new Promise((r) => setTimeout(r, 5));
    const res = await app.request(`/api/internal/sessions/s_g2/decisions/dec_g/resolve`, j({ optionId: "a", reasoning: "second" }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ alreadyResolved: true, resolution: { optionId: "a", reasoning: "first" } });
    expect(sessions.get("s_g2")!.getDecisionResponse("dec_g")?.reasoning).toBe("first");
    expect(sessions.get("s_g2")!.getDecision("dec_g")!.resolvedAt).toBe(before);
  });
});

describe("#464 (Astra) — concurrent resolves on the INTERNAL route", () => {
  const j = (body: any) => ({ method: "POST" as const, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

  it("Promise.all(a, b): one write, one 200, one 409 carrying the winner", async () => {
    await app.request(`/api/internal/sessions/s_race/register`, j({}));
    await app.request(`/api/internal/sessions/s_race/decisions`, j({
      decisionId: "dec_r", artifactId: "art_r", context: "Which?", options: [{ id: "a", title: "A" }, { id: "b", title: "B" }],
    }));
    const store = sessions.get("s_race")!;
    const writes = vi.spyOn(store, "resolveDecision");
    const [ra, rb] = await Promise.all([
      app.request(`/api/internal/sessions/s_race/decisions/dec_r/resolve`, j({ optionId: "a", reasoning: "ra" })),
      app.request(`/api/internal/sessions/s_race/decisions/dec_r/resolve`, j({ optionId: "b", reasoning: "rb" })),
    ]);
    expect([ra.status, rb.status].sort()).toEqual([200, 409]);
    expect(writes).toHaveBeenCalledTimes(1);
    const winner = ra.status === 200 ? "a" : "b";
    expect(await (ra.status === 409 ? ra : rb).json()).toMatchObject({ code: "verdict_already_final", resolution: { optionId: winner } });
    expect(store.getDecisionResponse("dec_r")?.optionId).toBe(winner);
  });
});
