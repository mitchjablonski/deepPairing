/**
 * #157 — regression tests for the daemon COMPOSITION, driven through the real
 * `createDaemon` factory. Each test here exists because a mutation audit
 * deleted a piece of production wiring in the old unimportable daemon/index.ts
 * script and the full suite stayed green:
 *
 *   - the #151 live-decisions closure (routes.decisions.test.ts:81 tested a
 *     REPLICA of the closure; gutting the real one to `return []` shipped) —
 *     now the REAL closure inside create-daemon.ts serves /api/decisions;
 *   - `applyTopLevelGuards` (the ONLY 64KB body cap covering the ROOT-level
 *     routes — /api/evict, /api/demo/run, the internal routes) was deletable;
 *   - `guardWatcher(watcher, log)` (H1-2) and the `safeHeartbeatTick` wrapper
 *     (H1-3) — the two daemon-crash guards — were deletable;
 *   - the shouldAutoOpenBrowser / decidePing guard call sites were deletable.
 *
 * Fakes not mocks: fake deps are real objects (an EventEmitter watcher, a
 * recording exitProcess) satisfying the factory's dep interfaces.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { EventEmitter } from "node:events";
import { serve, type ServerType } from "@hono/node-server";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import type { DecisionOption } from "@deeppairing/shared";
import { createDaemon, type CreateDaemonDeps, type Daemon } from "../create-daemon.js";
import { DaemonClient } from "../client.js";
import { watchTranscriptLabel } from "../../session-transcript-name.js";
import { FileStore } from "../../store/file-store.js";
import { ownLockIdentity } from "../../store/file-lock.js";
import type { IStore } from "../../store/store-interface.js";
import { projectHashOf, BASE_PORT, PORT_SPAN } from "../../project-root.js";
import { createStandaloneSessionId } from "../../standalone-session-id.js";
import { withGlobalStore, type GlobalStoreFixture } from "../../__tests__/global-store-fixture.js";
import { ERROR_CODES } from "../../error-codes.js";
import { getGlobalStore } from "../../store/global-store.js";
import { readMetrics } from "../../store/metrics-store.js";
import { PENDING_DRAFT_TYPES } from "../../mcp/tools/types.js";
import { buildContextBank } from "../../store/context-bank.js";
// The web "waiting on you" set — imported here (a server-project test, so no web
// tsconfig rootDir boundary) to pin it EQUAL to the server's PENDING_DRAFT_TYPES.
import { REVIEWABLE_TYPES } from "../../../web/src/lib/pending.js";
// #430 PR 1a — the web attention selector, pinned to the daemon badge below.
import { computeAttention } from "../../../web/src/lib/attention.js";

const OPTS: DecisionOption[] = [
  { id: "o1", title: "Redis", description: "d", pros: ["fast"], cons: ["ops"], effort: "low", risk: "low", recommendation: true },
  { id: "o2", title: "In-proc", description: "d", pros: ["simple"], cons: ["cold"], effort: "low", risk: "low", recommendation: false },
];

interface Harness {
  tmpDir: string;
  fx: GlobalStoreFixture;
  daemon: Daemon;
  logs: string[];
  exits: number[];
  releases: Array<{ closeWs?: boolean } | undefined>;
}

let harnesses: Harness[] = [];

function makeDaemon(overrides: Partial<CreateDaemonDeps> = {}): Harness {
  const fx = withGlobalStore("dp-factory-test-");
  const tmpDir = fx.dir;
  const logs: string[] = [];
  const exits: number[] = [];
  const releases: Array<{ closeWs?: boolean } | undefined> = [];
  const daemon = createDaemon({
    projectRoot: tmpDir,
    authToken: "test-token",
    log: (msg) => logs.push(msg),
    // Real recorder fakes — the factory must NEVER reach the actual
    // process.exit (that seam being required is part of the design).
    exitProcess: (code) => exits.push(code),
    releaseListenSocket: (opts) => releases.push(opts),
    env: {},
    ...overrides,
  });
  const h: Harness = { tmpDir, fx, daemon, logs, exits, releases };
  harnesses.push(h);
  return h;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeEach(() => {
  harnesses = [];
});

afterEach(() => {
  for (const h of harnesses) {
    for (const store of h.daemon.sessions.values()) {
      // Discard debounced writers so rmSync below can't race a late flush.
      store.dispose();
    }
    h.daemon.dispose();
    h.fx.dispose();
  }
  vi.useRealTimers();
});

it("refuses remaining internal writers at End's cutoff without touching records, activity or project memory", async () => {
  const { tmpDir, daemon } = makeDaemon();
  const sessionId = createStandaloneSessionId(tmpDir);
  const wrapperId = "s_remaining_end_writers";
  for (const sid of [sessionId, wrapperId]) {
    const store = daemon.createSession(sid);
    store.createArtifact({ id: "plan", type: "plan", title: "Plan", content: {} });
    store.recordPlanReview("plan");
    store.forceFlush();
  }
  const post = (sid: string, route: string, body: Record<string, unknown>) => daemon.app.request(
    `/api/internal/sessions/${sid}/${route}`, {
      method: "POST",
      headers: { Authorization: "Bearer test-token", "X-Project-Hash": projectHashOf(tmpDir),
        "X-Session-Id": sid, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  const writes: Array<[string, Record<string, unknown>]> = [
    ["plan-reviews", { artifactId: "new_plan" }],
    ["plan-reviews/plan/resolve", { verdict: "approved", feedback: "Proceed" }],
    ["memory/rejected", { description: "Avoid mutable global caches", reason: "Isolation" }],
    ["memory/stance", { concept: "Prefer explicit dependency injection", reason: "Isolation",
      addedVia: "mcp", requestedBy: "user", maxRows: 50 }],
    ["posted-reviews", { pr: "https://github.com/example/project/pull/1", prNumber: 1,
      event: "COMMENT", reviewId: 42, url: "https://github.com/example/project/pull/1#review-42",
      postedAt: "2026-11-28T12:00:00.000Z", commentCount: 0 }],
    ["review-post-operations", { action: "reserve", identity: {
      target: "https://github.com/example/project/pull/2", event: "COMMENT",
      payloadDigest: "a".repeat(64), authorizationDigest: "b".repeat(64),
    }, repost: false }],
    ["flush", {}],
    ["preflight-traces/plan", { trace: { outcome: "allowed" } }],
    ["persona", { persona: "stakeholder" }],
    ["metrics", { kind: "preflight_block", source: "session" }],
    ["preflight-block", { type: "preflight_blocked", artifactId: "plan", source: "session" }],
    ["rename", { title: "Other title" }],
    ["label", { label: "Other label" }],
    ["recovered", {}],
    ["unregister", {}],
  ];
  const snapshot = (dir: string): Record<string, string> => Object.fromEntries(
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry): Array<[string, string]> => {
      const file = path.join(dir, entry.name);
      return entry.isDirectory()
        ? Object.entries(snapshot(file)).map(([name, bytes]) => [path.join(entry.name, name), bytes])
        : [[entry.name, fs.readFileSync(file).toString("base64")]];
    }));
  const root = path.join(tmpDir, ".deeppairing");
  const preferences = (body: Record<string, unknown>) => daemon.app.request("/api/preferences", {
    method: "POST",
    headers: { Authorization: "Bearer test-token", "X-Project-Hash": projectHashOf(tmpDir),
      "X-Session-Id": sessionId, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const assertFrozen = async (code: "session_closing" | "session_ended") => {
    const before = snapshot(root);
    const meta = structuredClone(daemon.sessionMeta.get(sessionId));
    for (const [route, body] of writes) {
      const response = await post(sessionId, route, body);
      expect(response.status, route).toBe(409);
      expect(await response.json(), route).toMatchObject({ code });
    }
    // A mixed preference payload must refuse atomically: persona belongs to
    // the frozen session, while autonomy alone is a project setting.
    for (const body of [
      { persona: "stakeholder" },
      { persona: "stakeholder", autonomyLevel: "autonomous" },
    ]) {
      const response = await preferences(body);
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ code });
    }
    expect(snapshot(root)).toEqual(before);
    expect(daemon.sessionMeta.get(sessionId)).toEqual(meta);
  };
  const release = daemon.standaloneCloseout.admitWrite(sessionId);
  expect(release).toBeTypeOf("function");
  const ending = daemon.standaloneCloseout.end(sessionId);
  try {
    await assertFrozen("session_closing");
  } finally {
    release?.();
    await ending;
  }
  await assertFrozen("session_ended");
  const endedDir = path.join(root, "sessions", sessionId);
  const endedBytes = snapshot(endedDir);
  const projectOnly = await preferences({ autonomyLevel: "balanced" });
  expect(projectOnly.status).toBe(200);
  expect(JSON.parse(fs.readFileSync(path.join(root, "preferences.json"), "utf8")))
    .toMatchObject({ autonomyLevel: "balanced" });
  expect(snapshot(endedDir)).toEqual(endedBytes);
  // Valid wrapper bodies reach their original implementations, rather than
  // passing because validation rejected the inputs before admission.
  for (const [route, body] of writes) {
    expect((await post(wrapperId, route, body)).status, route).toBe(200);
  }
  const endedFlush = vi.spyOn(daemon.sessions.get(sessionId)!, "forceFlush");
  const wrapperFlush = vi.spyOn(daemon.sessions.get(wrapperId)!, "forceFlush");
  const beforeCleanup = snapshot(path.join(root, "sessions", sessionId));
  try {
    daemon.cleanup();
    expect(endedFlush).not.toHaveBeenCalled();
    expect(wrapperFlush).toHaveBeenCalled();
    expect(snapshot(path.join(root, "sessions", sessionId))).toEqual(beforeCleanup);
  } finally {
    endedFlush.mockRestore();
    wrapperFlush.mockRestore();
  }
});

it("reads corrupt traces and project preferences after End without repairing or backing up either file", async () => {
  const { tmpDir, daemon } = makeDaemon();
  const sessionId = createStandaloneSessionId(tmpDir);
  const store = daemon.createSession(sessionId);
  store.createArtifact({ id: "plan", type: "plan", title: "Plan", content: {} });
  store.forceFlush();
  await daemon.standaloneCloseout.end(sessionId);
  const sessionDir = path.join(tmpDir, ".deeppairing", "sessions", sessionId);
  const projectDir = path.join(tmpDir, ".deeppairing");
  const trace = path.join(sessionDir, "preflight-traces.json");
  const prefs = path.join(projectDir, "preferences.json");
  // Corruption must occur AFTER closeout's legitimate reconciliation reads.
  fs.writeFileSync(trace, "{ broken trace");
  fs.writeFileSync(prefs, "{ broken preferences");
  const before = [fs.readdirSync(sessionDir).sort(), fs.readdirSync(projectDir).sort()];
  const get = (route: string) => daemon.app.request(`/api/internal/sessions/${sessionId}/${route}`, {
    headers: { Authorization: "Bearer test-token", "X-Project-Hash": projectHashOf(tmpDir), "X-Session-Id": sessionId },
  });
  const traceResponse = await get("preflight-traces/plan");
  expect(traceResponse.status).toBe(200);
  expect(await traceResponse.json()).toEqual({ trace: null });
  const prefsResponse = await get("memory/global-publish");
  expect(prefsResponse.status).toBe(200);
  expect(await prefsResponse.json()).toEqual({ enabled: false });
  for (const resource of ["state", "artifacts/plan/preflight-trace", "export", "export.html"]) {
    const response = await daemon.app.request(`/api/${resource}`, {
      headers: { Authorization: "Bearer test-token", "X-Project-Hash": projectHashOf(tmpDir), "X-Session-Id": sessionId },
    });
    expect(response.status, resource).toBe(200);
  }
  expect(fs.readFileSync(trace, "utf8")).toBe("{ broken trace");
  expect(fs.readFileSync(prefs, "utf8")).toBe("{ broken preferences");
  expect([fs.readdirSync(sessionDir).sort(), fs.readdirSync(projectDir).sort()]).toEqual(before);
});

it("flushes acknowledged review writes on shutdown while End is still draining", async () => {
  const { tmpDir, daemon } = makeDaemon();
  const sessionId = createStandaloneSessionId(tmpDir);
  const store = daemon.createSession(sessionId);
  store.createArtifact({ id: "plan", type: "plan", title: "Plan", content: {} });
  store.forceFlush();
  const dir = path.join(tmpDir, ".deeppairing", "sessions", sessionId);
  const release = daemon.standaloneCloseout.admitWrite(sessionId);
  expect(release).toBeTypeOf("function");
  store.recordPlanReview("plan");
  const ending = daemon.standaloneCloseout.end(sessionId);
  try {
    expect(daemon.standaloneCloseout.state(sessionId)).toEqual({ state: "closing" });
    daemon.cleanup();
    expect(fs.existsSync(path.join(dir, "review-ended.json"))).toBe(false);
    expect(JSON.parse(fs.readFileSync(path.join(dir, "plan-reviews.json"), "utf8"))).toMatchObject([{ artifactId: "plan" }]);
  } finally {
    release?.();
    await ending;
  }
});

it("waits for the exact committed standalone choice and releases a disconnected HTTP waiter", async () => {
  const { tmpDir, daemon } = makeDaemon();
  const sessionId = createStandaloneSessionId(tmpDir);
  const store = daemon.createSession(sessionId);
  store.createArtifact({ id: "a1", type: "decision", title: "Which cache?", content: { decisionId: "d1" } });
  store.recordDecisionRequest({ decisionId: "d1", artifactId: "a1", context: "Which cache?", options: OPTS });
  const waiters = () => (store as unknown as { feedbackWaiters: Array<() => void> }).feedbackWaiters;

  let server!: ServerType;
  const port = await new Promise<number>((resolve) => {
    server = serve({ fetch: daemon.app.fetch, port: 0, hostname: "127.0.0.1" }, (info) => resolve(info.port));
  });
  const headers = {
    "X-Project-Hash": projectHashOf(tmpDir), "X-Session-Id": sessionId,
    "Content-Type": "application/json", Authorization: "Bearer test-token",
  };
  const read = (signal: AbortSignal, args: { decisionId: string; waitMs?: number } = { decisionId: "d1", waitMs: 10_000 }) =>
    fetch(`http://127.0.0.1:${port}/api/internal/sessions/${sessionId}/read-decision`, {
      method: "POST", signal, headers,
      body: JSON.stringify({ expectedProjectRoot: tmpDir, ...args }),
    });
  const disconnect = new AbortController();
  const continueWait = new AbortController();
  try {
    const abandoned = read(disconnect.signal).catch((error: unknown) => error);
    await vi.waitFor(() => expect(waiters()).toHaveLength(1));
    disconnect.abort();
    expect(await abandoned).toMatchObject({ name: "AbortError" });
    await vi.waitFor(() => expect(waiters()).toHaveLength(0));

    const pending = read(continueWait.signal);
    // Attach a handler in case cleanup aborts this request before we await it.
    void pending.catch(() => {});
    await vi.waitFor(() => expect(waiters()).toHaveLength(1));
    const [originalWaiter] = waiters();
    store.addComment({ id: "note", artifactId: "a1", content: "A comment is not a pick.", author: "human" });
    await vi.waitFor(() => {
      expect(waiters()).toHaveLength(1);
      expect(waiters()[0]).not.toBe(originalWaiter);
    });
    const picked = await daemon.app.request("/api/decisions/d1", {
      method: "POST", headers, body: JSON.stringify({ optionId: "o2", reasoning: "Simpler to run" }),
    });
    expect(picked.status, await picked.text()).toBe(200);
    const response = await pending;
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ waitStatus: "resolved", selectedOptionId: "o2", reasoning: "Simpler to run" });
    expect(waiters()).toHaveLength(0);
    expect(store.getResolvedDecisions()).toHaveLength(1);
    expect(store.getUnacknowledgedComments().map((comment) => comment.id)).toEqual(["note"]);

    store.createArtifact({ id: "a2", type: "decision", title: "Which queue?", content: { decisionId: "d2" } });
    store.recordDecisionRequest({ decisionId: "d2", artifactId: "a2", context: "Which queue?", options: OPTS });
    const rejection = read(continueWait.signal, { decisionId: "d2", waitMs: 10_000 });
    void rejection.catch(() => {});
    await vi.waitFor(() => expect(waiters()).toHaveLength(1));
    const reason = "This service does not need a queue.";
    const rejected = await daemon.app.request("/api/artifacts/a2/status", {
      method: "POST", headers, body: JSON.stringify({ status: "rejected", feedback: reason }),
    });
    expect(rejected.status, await rejected.text()).toBe(200);
    const closedRead = await (await rejection).json();
    expect(closedRead).toMatchObject({ waitStatus: "closed", artifactStatus: "rejected" });
    expect(closedRead).not.toHaveProperty("selectedOptionId");
    expect(waiters()).toHaveLength(0);
    const fastPath = await read(continueWait.signal, { decisionId: "d2", waitMs: 10_000 });
    expect(await fastPath.json()).toEqual(closedRead);
    expect(waiters()).toHaveLength(0);
    const immediate = await read(continueWait.signal, { decisionId: "d2" });
    expect(await immediate.json()).not.toHaveProperty("waitStatus");
    expect(store.getUnacknowledgedStatusChanges().map((artifact) => artifact.id)).toContain("a2");
    expect(store.getUnacknowledgedComments().map((comment) => comment.content)).toContain(reason);

    // Parent remains draft until the second half of revision marks it superseded.
    store.createArtifact({ id: "a3", type: "decision", title: "Which backend?", content: { decisionId: "d3" } });
    store.recordDecisionRequest({ decisionId: "d3", artifactId: "a3", context: "Which backend?", options: OPTS });
    store.createArtifact({ id: "a4", type: "decision", title: "Which backend v2?", content: { decisionId: "d4" }, parentId: "a3", version: 2 });
    const revised = await read(continueWait.signal, { decisionId: "d3", waitMs: 10_000 });
    expect(await revised.json()).toMatchObject({ waitStatus: "closed", artifactStatus: "draft", artifactId: "a3" });
    expect(waiters()).toHaveLength(0);

    store.updateArtifactStatus("a1", "obsolete", "agent_obsolete");
    const resolved = await read(continueWait.signal);
    expect(await resolved.json()).toMatchObject({ waitStatus: "resolved", artifactStatus: "obsolete", selectedOptionId: "o2" });
    expect(store.getResolvedDecisions().map((decision) => decision.decisionId)).toEqual(["d1"]);
  } finally {
    disconnect.abort();
    continueWait.abort();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

it("drains an admitted default browser comment and refuses a late request only for that review", async () => {
  const { tmpDir, daemon } = makeDaemon();
  const sessionId = createStandaloneSessionId(tmpDir);
  const store = daemon.createSession(sessionId);
  const sibling = daemon.createSession(createStandaloneSessionId(tmpDir));
  const wrapper = daemon.createSession("session_wrapper");
  const headers = {
    "X-Project-Hash": projectHashOf(tmpDir), "Content-Type": "application/json", Authorization: "Bearer test-token",
  };
  const post = (route: string, body: Record<string, unknown>, sid?: string) =>
    daemon.app.request(`/api/${route}`, {
      method: "POST", headers: { ...headers, ...(sid ? { "X-Session-Id": sid } : {}) },
      body: JSON.stringify(body),
    });
  const request = { text: "Explain the change", intent: "explain" };
  const comment = { artifactId: "__session__", content: "Keep this feedback" };
  let entered = false;
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  const addComment = store.addComment.bind(store);
  const delayed = vi.spyOn(store as IStore, "addComment").mockImplementationOnce(async (params) => {
    entered = true;
    await blocked;
    return addComment(params);
  });
  const admitted = post("comments", comment);
  try {
    await vi.waitFor(() => expect(entered).toBe(true));
    const ending = daemon.standaloneCloseout.end(sessionId);
    const marker = path.join(tmpDir, ".deeppairing", "sessions", sessionId, "review-ended.json");
    try {
      const late = await post("requests", request, sessionId);
      expect(late.status).toBe(409);
      expect(await late.json()).toMatchObject({ code: "session_closing" });
      expect(fs.existsSync(marker)).toBe(false);
      expect((await post("requests", request, sibling.getSessionId())).status).toBe(200);
      expect((await post("requests", request, wrapper.getSessionId())).status).toBe(200);
    } finally {
      release();
      await ending;
    }
    expect((await admitted).status).toBe(200);
    expect(fs.existsSync(marker)).toBe(true);
    const disk = JSON.parse(fs.readFileSync(path.join(path.dirname(marker), "comments.json"), "utf8"));
    expect(disk).toEqual([expect.objectContaining({
      sessionId, content: comment.content, target: expect.objectContaining({ artifactId: comment.artifactId }),
    })]);
    expect(store.getRequests()).toEqual([]);
    const ended = await post("requests", request);
    expect(ended.status).toBe(409);
    expect(await ended.json()).toMatchObject({ code: "session_ended" });
    fs.writeFileSync(marker, "{");
    const invalid = await post("comments", comment);
    expect(invalid.status).toBe(409);
    expect(await invalid.json()).toMatchObject({ code: "session_marker_invalid" });
  } finally {
    release();
    await admitted;
    delayed.mockRestore();
  }
});

it("End drains an admitted headerless rename and rejects six late browser writes to the exact review", async () => {
  const { tmpDir, daemon } = makeDaemon();
  const sessionId = createStandaloneSessionId(tmpDir);
  const store = daemon.createSession(sessionId);
  const sibling = daemon.createSession(createStandaloneSessionId(tmpDir));
  const wrapper = daemon.createSession("session_wrapper");
  for (const session of [store, sibling, wrapper]) {
    session.createArtifact({ id: "late", type: "page", title: "Original", content: { title: "Original", html: "<p>Review me</p>" } });
  }
  store.createArtifact({ id: "admitted", type: "page", title: "Old title", content: { title: "Old title", html: "<p>Review me</p>" } });
  store.createArtifact({ id: "decision", type: "decision", title: "Choose a cache", content: { decisionId: "d1" } });
  store.recordDecisionRequest({ decisionId: "d1", artifactId: "decision", context: "Choose a cache", options: OPTS });
  store.addComment({ id: "resolve", artifactId: "late", content: "Still open", author: "human", intent: "question" });
  store.addComment({ id: "reopen", artifactId: "late", content: "Already resolved", author: "human", intent: "question" });
  store.markCommentHumanResolved("reopen");
  const existingResolution = store.getComment("reopen")!.humanResolvedAt;
  store.addComment({
    id: "suggestion", artifactId: "late", content: "Please clarify", author: "human", intent: "suggestion",
    suggestion: { originalText: "old", replacementText: "new", lineStart: 1, lineEnd: 1, state: "countered", counter: { reason: "Another approach" } },
  });

  const headers = { Authorization: "Bearer test-token", "X-Project-Hash": projectHashOf(tmpDir), "Content-Type": "application/json" };
  const post = (route: string, body: Record<string, unknown> = {}, headerSession?: string) =>
    daemon.app.request(`/api/${route}`, {
      method: "POST", headers: { ...headers, ...(headerSession ? { "X-Session-Id": headerSession } : {}) }, body: JSON.stringify(body),
    });
  const assertRefusals = async (code: string) => {
    const writes = [
      ["comments/resolve/mark-resolved", {}],
      ["comments/reopen/mark-unresolved", {}],
      ["comments/suggestion/suggestion", { action: "insist" }],
      ["artifacts/late/rename", { title: "Denied rename" }],
      ["decisions/d1", { optionId: "o1" }],
      ["decisions/d1/close-out", { sessionId, note: "Denied close-out" }, sibling.getSessionId()],
    ] as const;
    for (const [route, body, headerSession] of writes) {
      const response = await post(route, body, headerSession);
      expect(response.status, route).toBe(409);
      expect(await response.json(), route).toMatchObject({ code });
    }
  };

  let entered!: () => void;
  let release!: () => void;
  const enteredRename = new Promise<void>((resolve) => { entered = resolve; });
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  const rename = store.renameArtifact.bind(store);
  const delayed = vi.spyOn(store as IStore, "renameArtifact").mockImplementationOnce(async (id, title) => {
    entered();
    await blocked;
    return rename(id, title);
  });
  const admitted = post("artifacts/admitted/rename", { title: "Saved before End" });
  const marker = path.join(tmpDir, ".deeppairing", "sessions", sessionId, "review-ended.json");
  try {
    await Promise.race([enteredRename, admitted.then(() => { throw new Error("Rename did not reach the hold."); })]);
    const ending = daemon.standaloneCloseout.end(sessionId);
    try {
      await assertRefusals("session_closing");
      expect(fs.existsSync(marker)).toBe(false);
      expect((await post("artifacts/late/rename", { title: "Sibling title" }, sibling.getSessionId())).status).toBe(200);
      expect((await post("artifacts/late/rename", { title: "Wrapper title" }, wrapper.getSessionId())).status).toBe(200);
    } finally {
      release();
      await ending;
    }
    expect((await admitted).status).toBe(200);
    expect(fs.existsSync(marker)).toBe(true);
    await assertRefusals("session_ended");
    expect(store.getComment("resolve")?.humanResolvedAt).toBeUndefined();
    expect(store.getComment("reopen")?.humanResolvedAt).toBe(existingResolution);
    expect(store.getComment("suggestion")?.suggestion?.state).toBe("countered");
    expect(store.getDecisionResponse("d1")).toBeFalsy();
    expect(store.getCommentsForArtifact("decision")).toEqual([]);
    const rows = JSON.parse(fs.readFileSync(path.join(path.dirname(marker), "artifacts.json"), "utf8"));
    expect(rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "admitted", title: "Saved before End" }),
      expect.objectContaining({ id: "late", title: "Original" }),
      expect.objectContaining({ id: "decision", status: "draft" }),
    ]));
  } finally {
    release();
    await admitted;
    delayed.mockRestore();
  }
});

it("rejects a body-targeted cold ended close-out before constructing a transient writer", async () => {
  const { tmpDir, daemon } = makeDaemon();
  const sibling = daemon.createSession(createStandaloneSessionId(tmpDir));
  const sessionId = createStandaloneSessionId(tmpDir);
  const ended = daemon.createSession(sessionId);
  for (const store of [sibling, ended]) {
    store.createArtifact({ id: "decision", type: "decision", title: "Choose a cache", content: { decisionId: "d1" } });
    store.recordDecisionRequest({ decisionId: "d1", artifactId: "decision", context: "Choose a cache", options: OPTS });
  }
  await daemon.standaloneCloseout.end(sessionId);
  ended.dispose();
  daemon.sessions.delete(sessionId);
  const sessionDir = path.join(tmpDir, ".deeppairing", "sessions", sessionId);
  const artifactsPath = path.join(sessionDir, "artifacts.json");
  const before = fs.readFileSync(artifactsPath, "utf8");
  const mkdir = vi.spyOn(fs, "mkdirSync");
  try {
    const response = await daemon.app.request("/api/decisions/d1/close-out", {
      method: "POST",
      headers: { Authorization: "Bearer test-token", "X-Project-Hash": projectHashOf(tmpDir), "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId, note: "This session is already ended" }),
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "session_ended" });
    expect(mkdir.mock.calls.some(([dir]) => String(dir) === sessionDir)).toBe(false);
    expect(daemon.sessions.has(sessionId)).toBe(false);
    expect(fs.readFileSync(artifactsPath, "utf8")).toBe(before);
    expect(sibling.getArtifacts()[0]?.status).toBe("draft");
  } finally {
    mkdir.mockRestore();
  }
});

it("reads a cold ended review by path without writing session or project data", async () => {
  const { tmpDir, daemon } = makeDaemon();
  const sessionId = createStandaloneSessionId(tmpDir);
  const siblingId = createStandaloneSessionId(tmpDir);
  const history = daemon.createSession(sessionId);
  history.createArtifact({ id: "decision", type: "decision", title: "Choose a cache", content: { decisionId: "d1" } });
  history.recordDecisionRequest({ decisionId: "d1", artifactId: "decision", context: "Choose a cache", options: OPTS });
  history.resolveDecision("d1", "o2", "Keep the system simple");
  history.addComment({ id: "pending", artifactId: "decision", content: "Check the TTL", author: "human" });
  await daemon.standaloneCloseout.end(sessionId);
  const expected = JSON.parse(JSON.stringify(history.getFullState())) as ReturnType<FileStore["getFullState"]>;
  history.dispose();
  daemon.sessions.delete(sessionId);
  const sibling = daemon.createSession(siblingId);
  sibling.createArtifact({ id: "sibling", type: "research", title: "Sibling", content: {} });
  sibling.forceFlush();

  const base = path.join(tmpDir, ".deeppairing");
  const sessionDir = path.join(base, "sessions", sessionId);
  const markerPath = path.join(sessionDir, "review-ended.json");
  const optionalPath = path.join(sessionDir, "render-failures.json");
  const queuePath = path.join(base, "ledger-mirror-pending.json");
  fs.writeFileSync(optionalPath, "{ broken optional lane");
  fs.writeFileSync(queuePath, "[]\n");
  const namesBefore = fs.readdirSync(sessionDir).sort();
  const markerBefore = fs.readFileSync(markerPath, "utf8");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const mkdir = vi.spyOn(fs, "mkdirSync");
  const warnings = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const headers = { "X-Project-Hash": projectHashOf(tmpDir), "X-Session-Id": siblingId };
    const replay = await daemon.app.request(`/api/sessions/${sessionId}`, { headers });
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual(expected);
    expect(vi.getTimerCount()).toBe(0);
    expect(mkdir.mock.calls).toHaveLength(0);
    expect(daemon.sessions.has(sessionId)).toBe(false);
    expect(fs.readdirSync(sessionDir).sort()).toEqual(namesBefore);
    expect(fs.readFileSync(markerPath, "utf8")).toBe(markerBefore);
    expect(fs.readFileSync(optionalPath, "utf8")).toBe("{ broken optional lane");
    expect(fs.readFileSync(queuePath, "utf8")).toBe("[]\n");

    const live = await daemon.app.request("/api/state", { headers });
    expect(live.status).toBe(200);
    expect(await live.json()).toMatchObject({ sessionId: siblingId, artifacts: [{ id: "sibling" }] });
  } finally {
    warnings.mockRestore();
    mkdir.mockRestore();
    vi.useRealTimers();
  }
});

it("End lets a held decision resolution settle before an admitted close-out inspects it", async () => {
  const { tmpDir, daemon } = makeDaemon();
  const sessionId = createStandaloneSessionId(tmpDir);
  const store = daemon.createSession(sessionId);
  store.createArtifact({ id: "decision", type: "decision", title: "Choose a cache", content: { decisionId: "d1" } });
  store.recordDecisionRequest({ decisionId: "d1", artifactId: "decision", context: "Choose a cache", options: OPTS });
  store.forceFlush();

  const headers = {
    Authorization: "Bearer test-token", "X-Project-Hash": projectHashOf(tmpDir),
    "X-Session-Id": sessionId, "Content-Type": "application/json",
  };
  const cancel = new AbortController();
  const post = (route: string, body: Record<string, unknown>) =>
    daemon.app.request(`/api/${route}`, {
      method: "POST", headers, body: JSON.stringify(body), signal: cancel.signal,
    });
  const read = () => post(`internal/sessions/${sessionId}/read-decision`, {
    expectedProjectRoot: tmpDir, decisionId: "d1", waitMs: 10_000,
  });
  const wait = vi.spyOn(store, "waitForFeedback");
  const admission = vi.spyOn(daemon.standaloneCloseout, "admitWrite");
  let release!: () => void;
  let entered!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const flushEntered = new Promise<void>((resolve) => { entered = resolve; });
  const flush = store.forceFlush.bind(store);
  const delayed = vi.spyOn(store as IStore, "forceFlush").mockImplementationOnce(async () => {
    entered();
    await held;
    flush();
  });
  const pendingRead = read();
  let resolving: Promise<Response> | undefined;
  let closingOut: Promise<Response> | undefined;
  let ending: ReturnType<typeof daemon.standaloneCloseout.end> | undefined;
  try {
    await vi.waitFor(() => expect(wait).toHaveBeenCalledTimes(1));
    resolving = post("decisions/d1", { optionId: "o2", reasoning: "Simpler to run" });
    await Promise.race([flushEntered, resolving.then(() => { throw new Error("Resolve did not reach the held flush."); })]);

    let closeOutSettled = false;
    closingOut = post("decisions/d1/close-out", { note: "Should not retire the decision" }).finally(() => {
      closeOutSettled = true;
    });
    await vi.waitFor(() => expect(admission.mock.results.filter(({ value }) => typeof value === "function")).toHaveLength(2));
    // Let the admitted request reach the decision lock before starting End.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(closeOutSettled).toBe(false);
    ending = daemon.standaloneCloseout.end(sessionId);
    expect(daemon.standaloneCloseout.state(sessionId)).toEqual({ state: "closing" });
    release();

    const [resolved, refused, observed] = await Promise.all([resolving, closingOut, pendingRead, ending]);
    expect(resolved.status).toBe(200);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ code: "decision_already_resolved" });
    const expected = { waitStatus: "resolved", selectedOptionId: "o2", reasoning: "Simpler to run", artifactStatus: "approved" };
    expect(await observed.json()).toMatchObject(expected);
    expect(await (await read()).json()).toMatchObject(expected);
    expect(store.getCommentsForArtifact("decision")).toEqual([]);
  } finally {
    release();
    cancel.abort();
    await Promise.allSettled([pendingRead, resolving, closingOut, ending]);
    delayed.mockRestore();
    wait.mockRestore();
    admission.mockRestore();
  }
});

it("keeps the optional worker label separate from the session title across registration and rename", async () => {
  const { tmpDir, daemon } = makeDaemon();
  const headers = {
    Authorization: "Bearer test-token", "X-Project-Hash": projectHashOf(tmpDir), "Content-Type": "application/json",
  };
  const post = (sessionId: string, action: string, body: object, registrationToken?: string) =>
    daemon.app.request(`/api/internal/sessions/${sessionId}/${action}`, {
      method: "POST",
      headers: { ...headers, ...(registrationToken ? { "X-DeepPairing-Registration": registrationToken } : {}) },
      body: JSON.stringify(body),
    });
  const register = (sessionId: string, label?: unknown) =>
    post(sessionId, "register", { expectedProjectRoot: tmpDir, title: "Project", label });
  const catalog = async () => {
    const response = await daemon.app.request("/api/active-sessions", { headers });
    expect(response.status).toBe(200);
    return (await response.json()).sessions;
  };

  const registered = await register("worker-a", "  Review\n worker  ");
  expect(registered.status).toBe(200);
  const { registrationToken } = await registered.json();
  expect((await post("worker-a", "rename", { title: "First artifact" }, registrationToken)).status).toBe(200);
  expect((await register("worker-b", 42)).status).toBe(200);

  const sessions = await catalog();
  expect(sessions).toEqual(expect.arrayContaining([
    expect.objectContaining({ sessionId: "worker-a", title: "First artifact", label: "Review worker" }),
    expect.objectContaining({ sessionId: "worker-b", title: "Project" }),
  ]));
  expect(sessions.find((session: { sessionId: string }) => session.sessionId === "worker-b")).not.toHaveProperty("label");

  expect((await register("worker-a", " ")).status).toBe(200);
  expect((await catalog()).find((session: { sessionId: string }) => session.sessionId === "worker-a")).not.toHaveProperty("label");
  expect((await register("worker-a", "🔎".repeat(90))).status).toBe(200);
  expect(await catalog()).toContainEqual(expect.objectContaining({ sessionId: "worker-a", label: "🔎".repeat(80) }));
});

it("#857 updates a registered session's label after registration and replays it on re-registration", async () => {
  const { tmpDir, daemon } = makeDaemon();
  const sessionId = "s_label_857";
  const catalogLabel = async () => {
    const response = await daemon.app.request("/api/active-sessions", {
      headers: { Authorization: "Bearer test-token", "X-Project-Hash": projectHashOf(tmpDir) },
    });
    const { sessions } = await response.json() as { sessions: Array<{ sessionId: string; label?: string }> };
    return sessions.find((session) => session.sessionId === sessionId)?.label;
  };
  // A fake transport: the real DaemonClient talks to the real daemon app in-process.
  vi.stubGlobal("fetch", (async (url, init) => daemon.app.request(new Request(url, init))) as typeof fetch);
  try {
    const client = new DaemonClient(25001, sessionId, tmpDir, "test-token");
    await client.register({ title: "Project", project: "Project", expectedProjectRoot: tmpDir, splitMode: true });
    expect(await catalogLabel()).toBeUndefined();

    await client.setSessionLabel("Reviewer \u202Eworker\u0007");
    expect(await catalogLabel()).toBe("Reviewer worker");
    await client.setSessionLabel("Renamed");
    expect(await catalogLabel()).toBe("Renamed");

    // Daemon forgets the session (restart). A label refresh never starts
    // recovery itself; the agent's next call re-registers with the latest label.
    daemon.sessions.get(sessionId)?.dispose();
    daemon.sessions.delete(sessionId);
    daemon.sessionMeta.delete(sessionId);
    await expect(client.setSessionLabel("Renamed")).rejects.toMatchObject({ code: "session_not_registered" });
    expect(daemon.sessions.has(sessionId)).toBe(false);
    await client.getArtifacts();
    expect(await catalogLabel()).toBe("Renamed");

    await client.setSessionLabel(undefined);
    expect(await catalogLabel()).toBeUndefined();
  } finally {
    vi.unstubAllGlobals();
  }

  // An unregistered session cannot be labeled.
  const response = await daemon.app.request("/api/internal/sessions/s_never_registered/label", {
    method: "POST",
    headers: { Authorization: "Bearer test-token", "X-Project-Hash": projectHashOf(tmpDir), "Content-Type": "application/json" },
    body: JSON.stringify({ label: "x" }),
  });
  expect(response.status).toBe(404);
  expect(daemon.sessionMeta.has("s_never_registered")).toBe(false);
});

it("#857 a revert after a lost label receipt reaches the daemon, and a failed clear replays on re-registration", async () => {
  const { tmpDir, daemon } = makeDaemon();
  const sessionId = "s_label_revert_857";
  const claudeSessionId = "0b7e2a5c-1111-4222-8333-944445555777";
  const configDir = path.join(tmpDir, "claude-config");
  const transcriptDir = path.join(configDir, "projects", "-work");
  fs.mkdirSync(transcriptDir, { recursive: true });
  const transcript = path.join(transcriptDir, `${claudeSessionId}.jsonl`);
  const title = (t: string) => JSON.stringify({ type: "custom-title", customTitle: t, sessionId: claudeSessionId }) + "\n";
  const shown = () => daemon.sessionMeta.get(sessionId)?.label;
  // Fake transport to the in-process daemon. `mode` drops a /label request
  // outright, or applies it and loses the response.
  let mode: "ok" | "drop" | "lose-receipt" = "ok";
  vi.stubGlobal("fetch", (async (url, init) => {
    const req = new Request(url, init);
    if (req.url.endsWith("/label") && mode !== "ok") {
      if (mode === "lose-receipt") await daemon.app.request(req);
      throw new TypeError("socket closed");
    }
    return daemon.app.request(req);
  }) as typeof fetch);
  const client = new DaemonClient(25002, sessionId, tmpDir, "test-token");
  // As in the wrapper: register first, then start watching.
  await client.register({ title: "Project", expectedProjectRoot: tmpDir, splitMode: true });
  const watch = watchTranscriptLabel({
    sessionId: claudeSessionId, cwd: "/work", configDir, intervalMs: 60_000,
    publish: (label) => client.setSessionLabel(label),
  });
  try {
    await watch.idle();
    fs.writeFileSync(transcript, title("A"));
    watch.poll(); await watch.idle();
    expect(shown()).toBe("A");

    // B is applied but its receipt is lost; the transcript then returns to A.
    mode = "lose-receipt";
    fs.appendFileSync(transcript, title("B"));
    watch.poll(); await watch.idle();
    expect(shown()).toBe("B");
    mode = "ok";
    fs.appendFileSync(transcript, title("A"));
    watch.poll(); await watch.idle();
    expect(shown()).toBe("A");

    // Registration recovery after a restart shows A, not the attempted B.
    daemon.sessions.get(sessionId)?.dispose();
    daemon.sessions.delete(sessionId);
    daemon.sessionMeta.delete(sessionId);
    await client.getArtifacts();
    expect(shown()).toBe("A");

    // The transcript disappears and the clear is dropped; a re-registration
    // against the retained metadata replays the clear.
    mode = "drop";
    fs.rmSync(transcript);
    watch.poll(); await watch.idle();
    expect(shown()).toBe("A");
    await client.register({ title: "Project", expectedProjectRoot: tmpDir, splitMode: true });
    expect(shown()).toBeUndefined();
  } finally {
    watch.stop();
    vi.unstubAllGlobals();
  }
});

it("#857 a successor wrapper with a missing or nameless transcript clears the predecessor's derived label", async () => {
  const { tmpDir, daemon } = makeDaemon();
  const sessionId = "s_label_successor_857";
  const claudeSessionId = "0b7e2a5c-1111-4222-8333-944445555888";
  const configDir = path.join(tmpDir, "claude-config");
  const transcriptDir = path.join(configDir, "projects", "-work");
  fs.mkdirSync(transcriptDir, { recursive: true });
  const transcript = path.join(transcriptDir, `${claudeSessionId}.jsonl`);
  const shown = () => daemon.sessionMeta.get(sessionId)?.label;
  vi.stubGlobal("fetch", (async (url, init) => daemon.app.request(new Request(url, init))) as typeof fetch);
  const watches: Array<{ stop(): void; idle(): Promise<void> }> = [];
  // One wrapper generation: register (split mode), then watch the transcript.
  const wrapper = async (port: number) => {
    const client = new DaemonClient(port, sessionId, tmpDir, "test-token");
    await client.register({ title: "Project", expectedProjectRoot: tmpDir, splitMode: true });
    const watch = watchTranscriptLabel({
      sessionId: claudeSessionId, cwd: "/work", configDir, intervalMs: 60_000,
      publish: (label) => client.setSessionLabel(label),
    });
    watches.push(watch);
    await watch.idle();
    return watch;
  };
  try {
    // Predecessor derives a name, then goes away without clearing it.
    fs.writeFileSync(transcript, JSON.stringify({ type: "custom-title", customTitle: "Predecessor", sessionId: claudeSessionId }) + "\n");
    (await wrapper(25003)).stop();
    expect(shown()).toBe("Predecessor");

    // Successor with no transcript at all clears it.
    fs.rmSync(transcript);
    (await wrapper(25004)).stop();
    expect(shown()).toBeUndefined();

    // Same for a transcript that exists but carries no name.
    fs.writeFileSync(transcript, JSON.stringify({ type: "custom-title", customTitle: "Again", sessionId: claudeSessionId }) + "\n");
    (await wrapper(25005)).stop();
    expect(shown()).toBe("Again");
    fs.writeFileSync(transcript, JSON.stringify({ type: "user", message: { content: "hi" } }) + "\n");
    (await wrapper(25006)).stop();
    expect(shown()).toBeUndefined();

    // An explicit harness label still wins over a deriving successor.
    fs.writeFileSync(transcript, JSON.stringify({ type: "custom-title", customTitle: "Derived", sessionId: claudeSessionId }) + "\n");
    const explicit = new DaemonClient(25007, sessionId, tmpDir, "test-token");
    await explicit.register({ title: "Project", label: "Harness worker", expectedProjectRoot: tmpDir, splitMode: false });
    const derivingWatch = watchTranscriptLabel({
      sessionId: claudeSessionId, cwd: "/work", configDir, intervalMs: 60_000,
      publish: (label) => explicit.setSessionLabel(label),
    });
    watches.push(derivingWatch);
    await derivingWatch.idle();
    expect(shown()).toBe("Harness worker");
    fs.rmSync(transcript);
    derivingWatch.poll(); await derivingWatch.idle();
    expect(shown()).toBe("Harness worker");
  } finally {
    for (const watch of watches) watch.stop();
    vi.unstubAllGlobals();
  }
});

it("#857 an explicit label always beats a derived one across interleaved registrations", async () => {
  const { tmpDir, daemon } = makeDaemon();
  const sessionId = "s_label_precedence_857";
  const headers = { Authorization: "Bearer test-token", "X-Project-Hash": projectHashOf(tmpDir), "Content-Type": "application/json" };
  const post = (action: string, body: object, token?: string) =>
    daemon.app.request(`/api/internal/sessions/${sessionId}/${action}`, {
      method: "POST", headers: { ...headers, ...(token ? { "X-DeepPairing-Registration": token } : {}) }, body: JSON.stringify(body),
    });
  const register = async (body: object, splitMode: boolean) => {
    const response = await post("register", { expectedProjectRoot: tmpDir, title: "Project", splitMode, ...body });
    expect(response.status).toBe(200);
    return (await response.json()).registrationToken as string;
  };
  const shown = () => daemon.sessionMeta.get(sessionId)?.label;

  // Fallback mode: both wrappers stay live. A derives, B sets the env label.
  const a = await register({}, false);
  expect((await post("label", { label: "Generated" }, a)).status).toBe(200);
  expect(shown()).toBe("Generated");
  const b = await register({ label: "Lead" }, false);
  expect(shown()).toBe("Lead");
  // A's later derived update and clear, live token or none, never touch it.
  expect((await post("label", { label: "Renamed" }, a)).status).toBe(200);
  expect(shown()).toBe("Lead");
  expect((await post("label", { label: null }, a)).status).toBe(200);
  expect(shown()).toBe("Lead");
  expect((await post("label", { label: "Legacy" })).status).toBe(200);
  expect(shown()).toBe("Lead");
  // A re-registration that replays a derived label does not outrank B either…
  await register({ label: "Lead", derivedLabel: "Replayed" }, false);
  expect(shown()).toBe("Lead");
  // …and the derived name is shown again only once no registration names it.
  await register({}, false);
  expect(shown()).toBe("Replayed");
  expect(b).toBeTruthy();

  // Split mode: a newer registration evicts the older; the evicted wrapper's
  // derived update is ignored.
  const older = await register({}, true);
  const newer = await register({ label: "Lead" }, true);
  expect(await (await post("label", { label: "Stale" }, older)).json()).toEqual({ status: "ignored" });
  expect((await post("label", { label: "Current" }, newer)).status).toBe(200);
  expect(shown()).toBe("Lead");
  expect(daemon.sessionMeta.get(sessionId)?.derivedLabel).toBe("Current");
  // The catalog serves only the displayed label, never the source fields.
  const response = await daemon.app.request("/api/active-sessions", { headers });
  const entry = (await response.json()).sessions.find((s: { sessionId: string }) => s.sessionId === sessionId);
  expect(entry.label).toBe("Lead");
  expect(entry).not.toHaveProperty("explicitLabel");
  expect(entry).not.toHaveProperty("derivedLabel");
});

it("#857 a label update is silent for activity ordering", async () => {
  const { tmpDir, daemon } = makeDaemon();
  const sessionId = "s_label_activity_857";
  const headers = { Authorization: "Bearer test-token", "X-Project-Hash": projectHashOf(tmpDir), "Content-Type": "application/json" };
  const post = (action: string, body: object) => daemon.app.request(`/api/internal/sessions/${sessionId}/${action}`, {
    method: "POST", headers, body: JSON.stringify(body),
  });
  expect((await post("register", { expectedProjectRoot: tmpDir, title: "Project" })).status).toBe(200);
  const idle = "2026-01-01T00:00:00.000Z";
  daemon.sessionMeta.get(sessionId)!.lastActivity = idle;
  expect((await post("label", { label: "Named" })).status).toBe(200);
  expect(daemon.sessionMeta.get(sessionId)).toMatchObject({ label: "Named", lastActivity: idle });
  // Control: an ordinary session write does count as activity.
  expect((await post("rename", { title: "Other" })).status).toBe(200);
  expect(daemon.sessionMeta.get(sessionId)!.lastActivity).not.toBe(idle);
});

it("internal register never warms or creates a standalone review", async () => {
  const { tmpDir, daemon } = makeDaemon();
  const sessionId = createStandaloneSessionId(tmpDir);
  const missingId = createStandaloneSessionId(tmpDir);
  const coldOpenId = createStandaloneSessionId(tmpDir);
  const store = daemon.createSession(sessionId);
  const marker = await daemon.standaloneCloseout.end(sessionId);
  store.dispose();
  daemon.sessions.delete(sessionId);
  const sessionsDir = path.join(tmpDir, ".deeppairing", "sessions");
  const coldOpenDir = path.join(sessionsDir, coldOpenId);
  fs.mkdirSync(coldOpenDir);
  const dir = path.join(sessionsDir, sessionId);
  const files = () => fs.readdirSync(dir).sort().map((name) => [name, fs.readFileSync(path.join(dir, name), "utf8")]);
  const before = files();
  const register = (id: string, splitMode = false) => daemon.app.request(`/api/internal/sessions/${id}/register`, {
    method: "POST", headers: {
      Authorization: "Bearer test-token", "X-Project-Hash": projectHashOf(tmpDir), "Content-Type": "application/json",
    },
    body: JSON.stringify({ expectedProjectRoot: tmpDir, splitMode }),
  });

  const wrapperId = "session_wrapper";
  const wrapper = await register(wrapperId, true);
  expect(wrapper.status).toBe(200);
  const { registrationId, registrationToken } = await wrapper.json() as { registrationId: string; registrationToken: string };
  expect(daemon.stanceExceptions.resolveToken(registrationToken)).toMatchObject({ registrationId, sessionId: wrapperId });

  const ended = await register(sessionId, true);
  expect(ended.status).toBe(409);
  expect(await ended.json()).toMatchObject({ code: "session_ended" });
  expect(daemon.sessions.has(sessionId)).toBe(false);
  expect(files()).toEqual(before);
  expect(JSON.parse(fs.readFileSync(path.join(dir, "review-ended.json"), "utf8"))).toEqual(marker);

  const missing = await register(missingId);
  expect(missing.status).toBe(404);
  expect(await missing.json()).toMatchObject({ code: "session_not_registered" });
  expect(daemon.sessions.has(missingId)).toBe(false);
  expect(fs.existsSync(path.join(sessionsDir, missingId))).toBe(false);

  const open = await register(coldOpenId, true);
  expect(open.status).toBe(409);
  expect(await open.json()).toMatchObject({ code: "session_not_registered" });
  expect(daemon.sessions.has(coldOpenId)).toBe(false);
  expect(fs.readdirSync(coldOpenDir)).toEqual([]);

  const coldRead = await daemon.app.request(`/api/internal/sessions/${coldOpenId}/artifacts`, {
    headers: { Authorization: "Bearer test-token", "X-Project-Hash": projectHashOf(tmpDir) },
  });
  expect(coldRead.status).toBe(404);
  expect(await coldRead.json()).toMatchObject({
    code: "session_not_registered", error: expect.stringContaining(`resume ${coldOpenId}`),
  });
  expect(daemon.sessions.has(coldOpenId)).toBe(false);
  expect(fs.readdirSync(coldOpenDir)).toEqual([]);

  fs.writeFileSync(path.join(dir, "review-ended.json"), "{ invalid");
  const corrupt = await register(sessionId, true);
  expect(corrupt.status).toBe(409);
  expect(await corrupt.json()).toMatchObject({ code: "session_marker_invalid" });
  expect(daemon.sessions.has(sessionId)).toBe(false);

  expect(daemon.sessions.has(wrapperId)).toBe(true);
  expect(daemon.activeSessions).toEqual(new Set([wrapperId]));
  expect(daemon.stanceExceptions.resolveToken(registrationToken)).toMatchObject({ registrationId, sessionId: wrapperId });
  expect(daemon.stanceExceptions.hasLiveRegistration(coldOpenId)).toBe(false);
  expect(daemon.stanceExceptions.hasLiveRegistration(sessionId)).toBe(false);
});

it("internal comment writers refuse a closing and ended review while sibling and wrapper writes succeed", async () => {
  const { tmpDir, daemon } = makeDaemon();
  const sessionId = createStandaloneSessionId(tmpDir);
  const siblingId = createStandaloneSessionId(tmpDir);
  const wrapperId = "session_wrapper";
  const store = daemon.createSession(sessionId);
  const sibling = daemon.createSession(siblingId);
  const wrapper = daemon.createSession(wrapperId);
  const suggestion = {
    originalText: "before", replacementText: "after", lineStart: 1, lineEnd: 1, state: "pending" as const,
  };
  for (const target of [store, sibling, wrapper]) {
    target.createArtifact({ id: "page", type: "page", title: "Page", content: { title: "Page", html: "<h1>Test</h1>" } });
    target.addComment({ id: "question", artifactId: "page", content: "What about this?", author: "human", intent: "question" });
    target.addComment({
      id: "suggestion", artifactId: "page", content: "Try this", author: "human", intent: "suggestion", suggestion,
    });
    target.forceFlush();
  }
  const writes: Array<[string, Record<string, unknown>]> = [
    ["comments", { id: "answer", artifactId: "page", content: "Here is the answer", author: "agent", parentCommentId: "question" }],
    ["comments/question/answered", { answerCommentId: "answer" }],
    ["comments/suggestion/suggestion", { state: "countered", counter: { reason: "Use a smaller change" } }],
  ];
  const post = (id: string, route: string, body: Record<string, unknown>) =>
    daemon.app.request(`/api/internal/sessions/${id}/${route}`, {
      method: "POST", headers: {
        Authorization: "Bearer test-token", "X-Project-Hash": projectHashOf(tmpDir), "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });

  const markerDir = path.join(tmpDir, ".deeppairing", "sessions", sessionId);
  const commentsFile = path.join(markerDir, "comments.json");
  const before = fs.readFileSync(commentsFile, "utf8");
  const release = daemon.standaloneCloseout.admitWrite(sessionId);
  expect(release).toBeTypeOf("function");
  const ending = daemon.standaloneCloseout.end(sessionId);
  try {
    for (const [route, body] of writes) {
      const denied = await post(sessionId, route, body);
      expect(denied.status, route).toBe(409);
      expect(await denied.json(), route).toMatchObject({ code: "session_closing" });
      expect((await post(siblingId, route, body)).status, route).toBe(200);
      expect((await post(wrapperId, route, body)).status, route).toBe(200);
    }
    const registering = await post(sessionId, "register", { expectedProjectRoot: tmpDir });
    expect(registering.status).toBe(409);
    expect(await registering.json()).toMatchObject({ code: "session_closing" });
    expect(fs.existsSync(path.join(markerDir, "review-ended.json"))).toBe(false);
    expect(fs.readFileSync(commentsFile, "utf8")).toBe(before);
  } finally {
    release?.();
    await ending;
  }
  for (const [route, body] of writes) {
    const denied = await post(sessionId, route, body);
    expect(denied.status, route).toBe(409);
    expect(await denied.json(), route).toMatchObject({ code: "session_ended" });
  }
  expect(fs.readFileSync(commentsFile, "utf8")).toBe(before);
  expect(store.getComment("answer")).toBeUndefined();
  expect(store.getComment("question")?.answeredByCommentId).toBeFalsy();
  expect(store.getComment("suggestion")?.suggestion?.state).toBe("pending");
  for (const target of [sibling, wrapper]) {
    expect(target.getComment("answer")?.parentCommentId).toBe("question");
    expect(target.getComment("question")?.answeredByCommentId).toBe("answer");
    expect(target.getComment("suggestion")?.suggestion?.state).toBe("countered");
  }
});

it("internal artifact writes and retirement retries respect the exact standalone End cutoff", async () => {
  const { tmpDir, daemon } = makeDaemon();
  const sessionId = createStandaloneSessionId(tmpDir);
  const siblingId = createStandaloneSessionId(tmpDir);
  const wrapperId = "session_wrapper";
  const store = daemon.createSession(sessionId);
  const sibling = daemon.createSession(siblingId);
  const wrapper = daemon.createSession(wrapperId);
  for (const target of [store, sibling, wrapper]) {
    target.createArtifact({ id: "retire", type: "research", title: "Old finding", content: {} });
    target.createArtifact({ id: "plan", type: "plan", title: "Plan", content: {
      steps: [{ description: "Add coverage", reasoning: "Pin the behavior", status: "pending" }],
    } });
    target.forceFlush();
  }
  const retirement = {
    artifactId: "retire", expectedVersion: 1, expectedStatus: "draft", door: "revise", mode: "retract", reason: "Premise invalid",
  };
  const writes: Array<[route: string, body: Record<string, unknown>]> = [
    ["artifacts", { id: "new", type: "research", title: "New finding", content: {} }],
    ["artifacts/retire/retire", retirement],
    ["artifacts/plan/status", { status: "reviewing" }],
    ["artifacts/plan/plan-progress", { updates: [{ stepIndex: 0, status: "done" }] }],
    ["artifacts/plan/rename", { title: "New title" }],
    ["artifacts/plan/retract-reason", { reason: "Changed scope" }],
  ];
  const post = (id: string, route: string, body: Record<string, unknown>) =>
    daemon.app.request(`/api/internal/sessions/${id}/${route}`, {
      method: "POST",
      headers: { Authorization: "Bearer test-token", "X-Project-Hash": projectHashOf(tmpDir), "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  const retireOnce = await post(sessionId, "artifacts/retire/retire", retirement);
  expect(await retireOnce.json()).toMatchObject({ kind: "committed" });
  const dir = path.join(tmpDir, ".deeppairing", "sessions", sessionId);
  const snapshot = () => ["artifacts.json", "comments.json"].map((file) => fs.readFileSync(path.join(dir, file), "utf8"));
  const beforeRetry = snapshot();
  const retry = await post(sessionId, "artifacts/retire/retire", retirement);
  expect(await retry.json()).toMatchObject({ kind: "already_retired" });
  expect(snapshot()).toEqual(beforeRetry);

  const retire = vi.spyOn(store, "retireArtifact");
  const release = daemon.standaloneCloseout.admitWrite(sessionId);
  expect(release).toBeTypeOf("function");
  const ending = daemon.standaloneCloseout.end(sessionId);
  try {
    try {
      for (const [route, body] of writes) {
        const denied = await post(sessionId, route, body);
        expect(denied.status, route).toBe(409);
        expect(await denied.json(), route).toMatchObject({ code: "session_closing" });
        expect((await post(siblingId, route, body)).status, route).toBe(200);
        expect((await post(wrapperId, route, body)).status, route).toBe(200);
      }
      const invalid = await post(sessionId, "artifacts/plan/status", { status: "obsolete", reason: "agent_obsolete" });
      expect(invalid.status).toBe(400);
      expect(snapshot()).toEqual(beforeRetry);
    } finally {
      release?.();
      await ending;
    }
    const endedSnapshot = snapshot();
    for (const [route, body] of writes) {
      const denied = await post(sessionId, route, body);
      expect(denied.status, route).toBe(409);
      expect(await denied.json(), route).toMatchObject({ code: "session_ended" });
    }
    expect(retire).not.toHaveBeenCalled();
    expect(snapshot()).toEqual(endedSnapshot);
  } finally {
    retire.mockRestore();
  }
  for (const target of [sibling, wrapper]) {
    expect(target.getArtifacts()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "new" }), expect.objectContaining({ id: "retire", status: "retracted" }),
      expect.objectContaining({ id: "plan", status: "reviewing", title: "New title", content: expect.objectContaining({
        steps: [expect.objectContaining({ status: "done" })], retractReason: "Changed scope",
      }) }),
    ]));
  }
});

// #711 — stance-exception operations write the session (create, follow-ups,
// completedAt, flush). Seeds an admitted child without completedAt so the
// route's real complete path is the write under test.
function seedAdmitted(target: FileStore, id: string, operationId: string): void {
  target.createAdmittedArtifact({ id, type: "research", title: `Admitted ${id}`, content: {} }, {
    operationId, callFingerprint: "a".repeat(64), effectiveDigest: "digest", kind: "create",
    exceptionIds: [`sx_${operationId}`], grantedVia: "ui", followUps: {},
  });
  target.forceFlush();
}

it("stance-exception operations respect the exact standalone End cutoff and End waits for an admitted one", async () => {
  const { tmpDir, daemon } = makeDaemon();
  const sessionId = createStandaloneSessionId(tmpDir);
  const siblingId = createStandaloneSessionId(tmpDir);
  const throwerId = createStandaloneSessionId(tmpDir);
  const wrapperId = "session_wrapper";
  const store = daemon.createSession(sessionId);
  const sibling = daemon.createSession(siblingId);
  const thrower = daemon.createSession(throwerId);
  const wrapper = daemon.createSession(wrapperId);
  // Creation-time reconciliation settles before seeding.
  await Promise.all([sessionId, siblingId, throwerId, wrapperId].map((id) => daemon.stanceExceptions.idleForTest(id)));
  seedAdmitted(store, "held", "op_held");
  seedAdmitted(store, "late", "op_late");
  for (const target of [sibling, wrapper]) seedAdmitted(target, "late", "op_late");
  seedAdmitted(thrower, "boom", "op_boom");
  const operate = (id: string, operationId: string, callFingerprint = "a".repeat(64)) =>
    daemon.app.request(`/api/internal/sessions/${id}/operations/${operationId}`, {
      method: "POST",
      headers: { Authorization: "Bearer test-token", "X-Project-Hash": projectHashOf(tmpDir), "Content-Type": "application/json" },
      body: JSON.stringify({ callFingerprint }),
    });
  const dir = path.join(tmpDir, ".deeppairing", "sessions", sessionId);
  const marker = path.join(dir, "review-ended.json");
  const artifactsOnDisk = () => fs.readFileSync(path.join(dir, "artifacts.json"), "utf8");
  const completedOnDisk = (id: string) =>
    (JSON.parse(artifactsOnDisk()) as Array<{ id: string; admission?: { completedAt?: string } }>).find((a) => a.id === id)?.admission?.completedAt;

  // A validation failure is refused before admission and never pins End.
  expect((await operate(sessionId, "op_held", "not-a-fingerprint")).status).toBe(400);
  // A throw inside the permit releases it: End on that review still settles.
  const flush = vi.spyOn(thrower, "forceFlush").mockImplementationOnce(() => { throw new Error("disk full"); });
  expect((await operate(throwerId, "op_boom")).status).toBe(500);
  flush.mockRestore();
  await expect(daemon.standaloneCloseout.end(throwerId)).resolves.toMatchObject({ sessionId: throwerId });

  // Hold the session's real operation queue so the admitted operation is in flight when End starts.
  let unblock!: () => void;
  const gate = new Promise<void>((resolve) => { unblock = resolve; });
  const queue = daemon.stanceExceptions as unknown as { enqueue(id: string, fn: () => Promise<void>): Promise<void> };
  void queue.enqueue(sessionId, () => gate);
  // Admission is synchronous before enqueue, so this signal means the operation holds its permit.
  const queued = new Promise<void>((resolve) => {
    daemon.stanceExceptions.onEnqueueForTest = (id) => { if (id === sessionId) resolve(); };
  });
  const held = operate(sessionId, "op_held");
  await queued;
  daemon.stanceExceptions.onEnqueueForTest = undefined;
  const ending = daemon.standaloneCloseout.end(sessionId);
  const run = vi.spyOn(daemon.stanceExceptions, "runOperation");
  try {
    const before = artifactsOnDisk();
    const closing = await operate(sessionId, "op_late");
    expect(closing.status).toBe(409);
    expect(await closing.json()).toMatchObject({ code: "session_closing" });
    for (const id of [siblingId, wrapperId]) {
      const ok = await operate(id, "op_late");
      expect(ok.status, id).toBe(200);
      expect(await ok.json(), id).toMatchObject({ status: "replayed", artifactId: "late" });
    }
    expect(run).toHaveBeenCalledTimes(2);
    expect(artifactsOnDisk()).toBe(before);
    // End is still waiting on the held operation's permit.
    expect(fs.existsSync(marker)).toBe(false);
  } finally {
    unblock();
  }
  const heldResponse = await held;
  expect(heldResponse.status).toBe(200);
  expect(await heldResponse.json()).toMatchObject({ status: "replayed", artifactId: "held" });
  await ending;
  // The admitted operation was durable before End wrote its marker.
  expect(fs.existsSync(marker)).toBe(true);
  expect(completedOnDisk("held")).toBeTruthy();
  expect(completedOnDisk("late")).toBeUndefined();

  run.mockClear();
  const endedSnapshot = artifactsOnDisk();
  const ended = await operate(sessionId, "op_late");
  expect(ended.status).toBe(409);
  expect(await ended.json()).toMatchObject({ code: "session_ended" });
  expect(run).not.toHaveBeenCalled();
  run.mockRestore();
  expect(artifactsOnDisk()).toBe(endedSnapshot);
  expect(store.getArtifacts().find((a) => a.id === "late")?.admission?.completedAt).toBeUndefined();
  for (const target of [sibling, wrapper]) {
    expect(target.getArtifacts().find((a) => a.id === "late")?.admission?.completedAt).toBeTruthy();
  }
});

it("creation-time reconciliation of admitted operations never writes an ended standalone review", async () => {
  const { tmpDir, daemon } = makeDaemon();
  const sessionId = createStandaloneSessionId(tmpDir);
  const siblingId = createStandaloneSessionId(tmpDir);
  const stores = [sessionId, siblingId].map((id) => daemon.createSession(id));
  await Promise.all([sessionId, siblingId].map((id) => daemon.stanceExceptions.idleForTest(id)));
  for (const target of stores) seedAdmitted(target, "half", "op_half");
  await daemon.standaloneCloseout.end(sessionId);
  const dir = path.join(tmpDir, ".deeppairing", "sessions", sessionId);
  const before = fs.readFileSync(path.join(dir, "artifacts.json"), "utf8");
  for (const id of [sessionId, siblingId]) {
    daemon.sessions.delete(id);
    daemon.createSession(id);
  }
  // Reconciliation is enqueued synchronously by createSession; await the real queue.
  await Promise.all([sessionId, siblingId].map((id) => daemon.stanceExceptions.idleForTest(id)));
  expect(fs.readFileSync(path.join(dir, "artifacts.json"), "utf8")).toBe(before);
  expect(daemon.sessions.get(sessionId)!.getArtifacts().find((a) => a.id === "half")?.admission?.completedAt).toBeUndefined();
  // Control: the open sibling still finishes its half-applied operation on load.
  expect(daemon.sessions.get(siblingId)!.getArtifacts().find((a) => a.id === "half")?.admission?.completedAt).toBeTruthy();
});

it("End waits for an admitted internal decision resolve and refuses later writes only in that review", async () => {
  const { tmpDir, daemon } = makeDaemon();
  const sessionId = createStandaloneSessionId(tmpDir);
  const siblingId = createStandaloneSessionId(tmpDir);
  const store = daemon.createSession(sessionId);
  const sibling = daemon.createSession(siblingId);
  const resolvedAt = "2026-01-02T00:00:00.000Z";
  const decision = (id: string) => ({ decisionId: id, artifactId: `art_${id}`, context: "Choose a cache", options: OPTS });
  for (const target of [store, sibling]) {
    for (const id of ["initial", "pending", "new"]) {
      const entry = decision(id);
      target.createArtifact({ id: entry.artifactId, type: "decision", title: entry.context, content: { decisionId: id } });
      if (id !== "new") target.recordDecisionRequest(entry);
    }
    target.addComment({ id: "open", artifactId: "art_pending", content: "Needs an answer", author: "human" });
    target.addComment({ id: "resolved", artifactId: "art_pending", content: "Already done", author: "human" });
    target.markCommentHumanResolved("resolved", resolvedAt);
    target.acknowledgeComments(["resolved"]);
    target.forceFlush();
  }

  const post = (sid: string, route: string, body: Record<string, unknown>) =>
    daemon.app.request(`/api/internal/sessions/${sid}/${route}`, {
      method: "POST",
      headers: {
        Authorization: "Bearer test-token", "X-Project-Hash": projectHashOf(tmpDir),
        "X-Session-Id": sid, "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
  const writes: Array<[string, Record<string, unknown>]> = [
    ["comments/open/mark-resolved", {}],
    ["comments/resolved/mark-resolved", { resolvedAt: null }],
    ["decisions", decision("new")],
    ["decisions/pending/resolve", { optionId: "o1" }],
  ];
  const dir = path.join(tmpDir, ".deeppairing", "sessions", sessionId);
  const marker = path.join(dir, "review-ended.json");
  const records = () => ["artifacts.json", "decisions.json", "comments.json"].map((file) =>
    fs.readFileSync(path.join(dir, file), "utf8"));
  const commentsBefore = fs.readFileSync(path.join(dir, "comments.json"), "utf8");
  let release!: () => void;
  let entered!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const flushEntered = new Promise<void>((resolve) => { entered = resolve; });
  const flush = store.forceFlush.bind(store);
  const delayed = vi.spyOn(store as IStore, "forceFlush").mockImplementationOnce(async () => {
    entered();
    await held;
    flush();
  });
  const resolving = post(sessionId, "decisions/initial/resolve", { optionId: "o2" });
  let ending: ReturnType<typeof daemon.standaloneCloseout.end> | undefined;
  try {
    await Promise.race([flushEntered, resolving.then(() => { throw new Error("Resolve did not reach the held flush."); })]);
    ending = daemon.standaloneCloseout.end(sessionId);
    for (const [route, body] of writes) {
      const denied = await post(sessionId, route, body);
      expect(denied.status, route).toBe(409);
      expect(await denied.json(), route).toMatchObject({ code: "session_closing" });
      expect((await post(siblingId, route, body)).status, route).toBe(200);
    }
    expect(fs.existsSync(marker)).toBe(false);
    // The admitted resolve's scheduled flush can run while the route is held.
    // Only the refused writes must leave their records untouched.
    expect(fs.readFileSync(path.join(dir, "comments.json"), "utf8")).toBe(commentsBefore);
    expect(store.getDecision("new")).toBeUndefined();
    expect(store.getDecision("pending")?.response).toBeUndefined();

    release();
    const [resolved, ended] = await Promise.all([resolving, ending]);
    expect(resolved.status).toBe(200);
    expect(JSON.parse(fs.readFileSync(marker, "utf8"))).toEqual(ended);
    const committed = records();
    expect(JSON.parse(committed[1]!)).toEqual(expect.arrayContaining([
      expect.objectContaining({ decisionId: "initial", response: expect.objectContaining({ optionId: "o2" }) }),
    ]));
    for (const [route, body] of writes) {
      const denied = await post(sessionId, route, body);
      expect(denied.status, route).toBe(409);
      expect(await denied.json(), route).toMatchObject({ code: "session_ended" });
    }
    expect(records()).toEqual(committed);
    expect(store.getDecision("new")).toBeUndefined();
    expect(store.getDecision("pending")?.response).toBeUndefined();
    expect(store.getComment("open")?.humanResolvedAt).toBeUndefined();
    expect(store.getComment("resolved")).toMatchObject({ humanResolvedAt: resolvedAt, acknowledged: true });
    expect(sibling.getDecision("new")?.artifactId).toBe("art_new");
    expect(sibling.getDecision("pending")?.response?.optionId).toBe("o1");
    expect(sibling.getComment("open")?.humanResolvedAt).toBeTruthy();
    expect(sibling.getComment("resolved")).toMatchObject({ humanResolvedAt: null, acknowledged: false });
  } finally {
    release();
    await Promise.allSettled([resolving, ending]);
    delayed.mockRestore();
  }
});

it("freezes feedback delivery during closeout and retries pending feedback after a failed End", async () => {
  const { tmpDir, daemon } = makeDaemon();
  const sessionId = createStandaloneSessionId(tmpDir);
  const wrapperId = "session_wrapper";
  const store = daemon.createSession(sessionId);
  const wrapper = daemon.createSession(wrapperId);
  daemon.sessionMeta.set(sessionId, { title: "Review", project: "Test", registeredAt: "2026-01-02T00:00:00.000Z" });
  for (const target of [store, wrapper]) {
    target.createArtifact({ id: "page", type: "page", title: "Page", content: { title: "Page", html: "<p>Review</p>" } });
    target.addComment({ id: "feedback", artifactId: "page", content: "Clarify this", author: "human" });
    target.forceFlush();
  }
  const base = path.join(tmpDir, ".deeppairing");
  const dir = path.join(base, "sessions", sessionId);
  const commentsPath = path.join(dir, "comments.json");
  const workerPath = path.join(dir, "worker-stops-delivered.json");
  const blocksPath = path.join(base, "preflight-blocks.json");
  const malformed = "{ unreadable";
  fs.writeFileSync(workerPath, malformed);
  fs.writeFileSync(blocksPath, malformed);
  const headers = { Authorization: "Bearer test-token", "X-Project-Hash": projectHashOf(tmpDir), "Content-Type": "application/json" };
  const post = (sid: string, route: string, body: object) => daemon.app.request(`/api/internal/sessions/${sid}/${route}`, {
    method: "POST", headers, body: JSON.stringify(body),
  });
  const read = (route: string) => daemon.app.request(`/api/internal/sessions/${sessionId}/${route}`, { headers });
  const feedbackAcks: Array<[string, object]> = [
    ["artifacts/status-changes/acknowledge", { ids: ["page"] }],
    ["artifacts/file-watch/acknowledge", { refs: [{ artifactId: "page" }] }],
    ["render-failures/acknowledge", { keys: [{ artifactId: "page", visualId: "diagram" }] }],
    ["worker-stops/delivered", { ids: ["stop"] }],
    ["comments/acknowledge", { ids: ["feedback", "final_feedback"] }],
    ["decisions/acknowledge", { ids: ["decision"] }],
    ["requests/request/served", { artifactId: "page" }],
  ];
  async function expectFrozen(code: "session_closing" | "session_ended") {
    const before = fs.readFileSync(commentsPath, "utf8");
    const meta = structuredClone(daemon.sessionMeta.get(sessionId));
    const files = [fs.readdirSync(base).sort(), fs.readdirSync(dir).sort()];
    for (const [route, body] of feedbackAcks) {
      const refused = await post(sessionId, route, body);
      expect(refused.status, route).toBe(409);
      expect(await refused.json(), route).toMatchObject({ code });
    }
    const phase = await read("review-state");
    expect(phase.status).toBe(200);
    expect(await phase.json()).toEqual({ state: code === "session_closing" ? "closing" : "ended" });
    const comments = await read("comments/unacknowledged");
    const expected = code === "session_closing" ? "feedback" : "final_feedback";
    expect(await comments.json()).toMatchObject({ comments: [{ id: expected }] });
    const stops = await read("worker-stops");
    expect(stops.status).toBe(200);
    expect(await stops.json()).toMatchObject({ stops: [] });
    expect(daemon.sessionMeta.get(sessionId)).toEqual(meta);
    expect(fs.readFileSync(commentsPath, "utf8")).toBe(before);
    expect(fs.readFileSync(workerPath, "utf8")).toBe(malformed);
    expect(fs.readFileSync(blocksPath, "utf8")).toBe(malformed);
    expect([fs.readdirSync(base).sort(), fs.readdirSync(dir).sort()]).toEqual(files);
  }

  const release = daemon.standaloneCloseout.admitWrite(sessionId);
  expect(release).toBeTypeOf("function");
  const failFlush = vi.spyOn(store, "forceFlush").mockImplementationOnce(() => { throw new Error("Closeout flush interrupted"); });
  const failed = expect(daemon.standaloneCloseout.end(sessionId)).rejects.toThrow("Closeout flush interrupted");
  try {
    await expectFrozen("session_closing");
    expect((await post(wrapperId, "comments/acknowledge", { ids: ["feedback"] })).status).toBe(200);
    expect(wrapper.getComment("feedback")?.acknowledged).toBe(true);
  } finally {
    release?.();
    try { await failed; } finally { failFlush.mockRestore(); }
  }
  expect(daemon.standaloneCloseout.state(sessionId)).toEqual({ state: "open" });
  expect((await post(sessionId, "comments/acknowledge", { ids: ["feedback"] })).status).toBe(200);
  expect(store.getComment("feedback")?.acknowledged).toBe(true);
  store.addComment({ id: "final_feedback", artifactId: "page", content: "Keep the final note", author: "human" });
  const waitForFeedback = store.waitForFeedback.bind(store);
  let reportWaiting!: () => void;
  const waiting = new Promise<void>((resolve) => { reportWaiting = resolve; });
  const waitSpy = vi.spyOn(store, "waitForFeedback").mockImplementation((...args) => {
    const pending = waitForFeedback(...args);
    reportWaiting();
    return pending;
  });
  const poll = read("wait-feedback?timeout=30000");
  await waiting;
  await daemon.standaloneCloseout.end(sessionId);
  expect((await poll).status).toBe(200);
  expect(waitSpy).toHaveBeenCalledOnce();
  expect((await read("wait-feedback?timeout=30000")).status).toBe(200);
  expect(waitSpy).toHaveBeenCalledOnce();
  waitSpy.mockRestore();
  await expectFrozen("session_ended");
  expect(store.getComment("final_feedback")?.acknowledged).toBe(false);

  const markerPath = path.join(dir, "review-ended.json");
  const marker = fs.readFileSync(markerPath, "utf8");
  fs.writeFileSync(markerPath, malformed);
  const damagedState = await read("review-state");
  expect(damagedState.status).toBe(409);
  expect(await damagedState.json()).toMatchObject({ code: "session_marker_invalid" });
  const stops = await read("worker-stops");
  expect(stops.status).toBe(200);
  expect(await stops.json()).toMatchObject({ stops: [] });
  expect(fs.readFileSync(workerPath, "utf8")).toBe(malformed);
  expect(fs.readFileSync(blocksPath, "utf8")).toBe(malformed);
  fs.writeFileSync(markerPath, marker);

  store.dispose();
  daemon.sessions.delete(sessionId);
  const coldState = await read("review-state");
  expect(coldState.status).toBe(200);
  expect(await coldState.json()).toEqual({ state: "ended" });
  expect(daemon.sessions.has(sessionId)).toBe(false);
});

it("a failed admitted internal decision flush releases End after rolling the choice back", async () => {
  const { tmpDir, daemon } = makeDaemon();
  const sessionId = createStandaloneSessionId(tmpDir);
  const store = daemon.createSession(sessionId);
  store.createArtifact({ id: "decision", type: "decision", title: "Choose a cache", content: { decisionId: "d1" } });
  store.recordDecisionRequest({ decisionId: "d1", artifactId: "decision", context: "Choose a cache", options: OPTS });
  store.forceFlush();
  const dir = path.join(tmpDir, ".deeppairing", "sessions", sessionId);
  const decisionFile = path.join(dir, "decisions.json");
  const before = fs.readFileSync(decisionFile, "utf8");
  const flush = vi.spyOn(store, "forceFlush").mockImplementationOnce(() => { throw new Error("Cannot flush the choice"); });
  try {
    const failed = await daemon.app.request(`/api/internal/sessions/${sessionId}/decisions/d1/resolve`, {
      method: "POST", headers: {
        Authorization: "Bearer test-token", "X-Project-Hash": projectHashOf(tmpDir), "Content-Type": "application/json",
      },
      body: JSON.stringify({ optionId: "o2" }),
    });
    expect(failed.status).toBe(500);
    expect(store.getDecision("d1")?.response).toBeUndefined();
    expect(store.getArtifacts().find((a) => a.id === "decision")?.status).toBe("draft");
    const marker = await daemon.standaloneCloseout.end(sessionId);
    expect(JSON.parse(fs.readFileSync(path.join(dir, "review-ended.json"), "utf8"))).toEqual(marker);
    expect(fs.readFileSync(decisionFile, "utf8")).toBe(before);
  } finally {
    flush.mockRestore();
  }
});

// #711 gate 1 — the decision-ledger write rides the resolve's admission permit.
function seedLedgerDecision(store: FileStore, context: string): void {
  store.createArtifact({ id: "decision", type: "decision", title: context, content: { decisionId: "d1" } });
  store.recordDecisionRequest({ decisionId: "d1", artifactId: "decision", context, options: OPTS });
  store.forceFlush();
}

function ledgerHarness(tmpDir: string, daemon: Daemon) {
  const preferencesPath = path.join(tmpDir, ".deeppairing", "preferences.json");
  const approved = (): string[] => {
    try { return JSON.parse(fs.readFileSync(preferencesPath, "utf8")).approvedPatterns ?? []; } catch { return []; }
  };
  const resolve = (route: "internal" | "public", sid: string, optionId = "o2") =>
    daemon.app.request(route === "internal" ? `/api/internal/sessions/${sid}/decisions/d1/resolve` : "/api/decisions/d1", {
      method: "POST",
      headers: {
        Authorization: "Bearer test-token", "X-Project-Hash": projectHashOf(tmpDir),
        "X-Session-Id": sid, "Content-Type": "application/json",
      },
      body: JSON.stringify({ optionId }),
    });
  const diskDecision = (sid: string) => (JSON.parse(fs.readFileSync(
    path.join(tmpDir, ".deeppairing", "sessions", sid, "decisions.json"), "utf8")) as Array<{
      decisionId: string; response?: { optionId: string }; ledgerRecordedAt?: string;
    }>).find((d) => d.decisionId === "d1");
  return { preferencesPath, approved, resolve, diskDecision };
}

it.each(["internal", "public"] as const)(
  "an admitted %s pick writes its ledger row inside the permit, durable before End's marker",
  async (route) => {
    const { tmpDir, daemon } = makeDaemon();
    const sessionId = createStandaloneSessionId(tmpDir);
    const wrapperId = "session_wrapper";
    const store = daemon.createSession(sessionId);
    const wrapper = daemon.createSession(wrapperId);
    seedLedgerDecision(store, "Choose a cache");
    seedLedgerDecision(wrapper, "Choose a queue");
    const { approved, resolve, diskDecision } = ledgerHarness(tmpDir, daemon);
    const dir = path.join(tmpDir, ".deeppairing", "sessions", sessionId);
    const markerPath = path.join(dir, "review-ended.json");

    let release!: () => void;
    let entered!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    const flushEntered = new Promise<void>((r) => { entered = r; });
    const flush = store.forceFlush.bind(store);
    // What End's own closeout flush (the last step before the marker) sees.
    const atCloseout: Array<{ marker: boolean; approved: string[]; ledgerRecordedAt?: string; optionId?: string }> = [];
    let calls = 0;
    const spy = vi.spyOn(store as IStore, "forceFlush").mockImplementation(async () => {
      if (calls++ === 0) {
        entered();
        await held;
        flush();
        return;
      }
      const disk = diskDecision(sessionId);
      atCloseout.push({ marker: fs.existsSync(markerPath), approved: approved(), ledgerRecordedAt: disk?.ledgerRecordedAt, optionId: disk?.response?.optionId });
      flush();
    });
    const resolving = resolve(route, sessionId);
    let ending: ReturnType<typeof daemon.standaloneCloseout.end> | undefined;
    try {
      await Promise.race([flushEntered, resolving.then(() => { throw new Error("Resolve did not reach the held flush."); })]);
      ending = daemon.standaloneCloseout.end(sessionId);
      expect(daemon.standaloneCloseout.state(sessionId)).toEqual({ state: "closing" });
      // A late pick in the closing review is refused; the wrapper is untouched
      // and still records its own pick's ledger row at resolve time.
      const late = await daemon.app.request(`/api/internal/sessions/${sessionId}/memory/approved`, {
        method: "POST",
        headers: { Authorization: "Bearer test-token", "X-Project-Hash": projectHashOf(tmpDir), "Content-Type": "application/json" },
        body: JSON.stringify({ description: "Late write" }),
      });
      expect(late.status).toBe(409);
      expect(await late.json()).toMatchObject({ code: ERROR_CODES.session_closing });
      expect((await resolve(route, wrapperId, "o1")).status).toBe(200);
      expect(approved()).toContain("Choose a queue: Redis");
      expect(wrapper.getDecision("d1")?.ledgerRecordedAt).toBeTruthy();
      expect(fs.existsSync(markerPath)).toBe(false);

      release();
      const [resolved, marker] = await Promise.all([resolving, ending]);
      expect(resolved.status).toBe(200);
      expect(JSON.parse(fs.readFileSync(markerPath, "utf8"))).toEqual(marker);
      // End's closeout flush ran before the marker, and by then the pick AND its
      // ledger row were already on disk.
      expect(atCloseout.length).toBeGreaterThan(0);
      expect(atCloseout.at(-1)).toMatchObject({ marker: false, optionId: "o2", ledgerRecordedAt: expect.any(String) });
      expect(atCloseout.at(-1)!.approved).toContain("Choose a cache: In-proc");
      expect(approved()).not.toContain("Late write");
      expect(approved().filter((p) => p === "Choose a cache: In-proc")).toHaveLength(1);
    } finally {
      release();
      await Promise.allSettled([resolving, ending]);
      spy.mockRestore();
    }
  },
);

it("refuses the backstop ledger write after End and keeps the wrapper's", async () => {
  const { tmpDir, daemon } = makeDaemon();
  const sessionId = createStandaloneSessionId(tmpDir);
  const wrapperId = "session_wrapper";
  const store = daemon.createSession(sessionId);
  daemon.createSession(wrapperId);
  seedLedgerDecision(store, "Choose a cache");
  // A pick an older build saved AND acked (its check_feedback already handled
  // the ledger): no ledgerRecordedAt, no ledgerPending — End leaves it alone.
  store.resolveDecision("d1", "o2");
  store.acknowledgeDecisions(["d1"]);
  store.forceFlush();
  const { approved, preferencesPath } = ledgerHarness(tmpDir, daemon);
  await daemon.standaloneCloseout.end(sessionId);
  const prefsBefore = fs.existsSync(preferencesPath) ? fs.readFileSync(preferencesPath, "utf8") : null;
  const write = (sid: string, description: string) => daemon.app.request(`/api/internal/sessions/${sid}/memory/approved`, {
    method: "POST",
    headers: { Authorization: "Bearer test-token", "X-Project-Hash": projectHashOf(tmpDir), "Content-Type": "application/json" },
    body: JSON.stringify({ description }),
  });
  const refused = await write(sessionId, "Choose a cache: In-proc");
  expect(refused.status).toBe(409);
  expect(await refused.json()).toMatchObject({ code: ERROR_CODES.session_ended });
  expect(fs.existsSync(preferencesPath) ? fs.readFileSync(preferencesPath, "utf8") : null).toBe(prefsBefore);
  // The saved choice is still readable.
  expect(store.getDecision("d1")?.response?.optionId).toBe("o2");
  expect((await write(wrapperId, "Choose a queue: Redis")).status).toBe(200);
  expect(approved()).toEqual(["Choose a queue: Redis"]);
});

// #711 review P3-3 — an UNACKED pick saved by a pre-#711 daemon (no stamp, no
// intent) still owes its approval; End's reconcile records it, once.
it("End records a legacy unacked pick's approval exactly once", async () => {
  const { tmpDir, daemon } = makeDaemon();
  const sessionId = createStandaloneSessionId(tmpDir);
  const store = daemon.createSession(sessionId);
  seedLedgerDecision(store, "Choose a cache");
  store.resolveDecision("d1", "o2");
  store.forceFlush();
  const { approved, diskDecision } = ledgerHarness(tmpDir, daemon);
  const approvedWrites = () => readMetrics(tmpDir).counts.ledgerWrites.approved;
  const before = approvedWrites();
  expect(approved()).toEqual([]);
  await daemon.standaloneCloseout.end(sessionId);
  expect(approved()).toEqual(["Choose a cache: In-proc"]);
  expect(approvedWrites() - before).toBe(1);
  expect(diskDecision(sessionId)?.ledgerRecordedAt).toEqual(expect.any(String));
  expect(store.settleDecisionLedger("d1")).toEqual({ kind: "settled" });
  expect(approvedWrites() - before).toBe(1);
});

it.each(["deadline", "settlement failure"] as const)(
  "End preserves completed ledger notifications and retries remaining picks after %s",
  async (failure) => {
    const { tmpDir, daemon } = makeDaemon();
    const sessionId = createStandaloneSessionId(tmpDir);
    const store = daemon.createSession(sessionId);
    seedLedgerDecision(store, "Choose a cache");
    store.createArtifact({ id: "decision2", type: "decision", title: "Choose a queue", content: { decisionId: "d2" } });
    store.recordDecisionRequest({ decisionId: "d2", artifactId: "decision2", context: "Choose a queue", options: OPTS });
    for (const id of ["d1", "d2"]) {
      expect(store.resolveDecisionAtomic(id, "o2")).toMatchObject({ kind: "resolved" });
      store.forceFlush();
      store.settleResolution(id, true);
    }
    const { approved } = ledgerHarness(tmpDir, daemon);
    const dir = path.join(tmpDir, ".deeppairing", "sessions", sessionId);
    const markerPath = path.join(dir, "review-ended.json");
    const diskDecisions = () => JSON.parse(fs.readFileSync(path.join(dir, "decisions.json"), "utf8"));
    const approvedWrites = () => readMetrics(tmpDir).counts.ledgerWrites.approved;
    const before = approvedWrites();
    let now = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    const settle = store.settleDecisionLedger.bind(store);
    const settlement = vi.spyOn(store, "settleDecisionLedger").mockImplementation((id) => {
      if (failure === "settlement failure" && id === "d2") throw new Error("Second ledger settlement interrupted");
      const out = settle(id);
      if (id === "d1" && failure === "deadline") now = 10_000;
      return out;
    });
    try {
      await expect(daemon.standaloneCloseout.end(sessionId)).rejects.toThrow(
        failure === "deadline" ? /timed out/i : "Second ledger settlement interrupted",
      );
      expect(settlement.mock.calls.map(([id]) => id)).toEqual(failure === "deadline" ? ["d1"] : ["d1", "d2"]);
      expect(fs.existsSync(markerPath)).toBe(false);
      expect(daemon.standaloneCloseout.state(sessionId)).toEqual({ state: "open" });
      expect(diskDecisions()).toEqual(expect.arrayContaining([
        expect.objectContaining({ decisionId: "d1", ledgerRecordedAt: expect.any(String) }),
        expect.objectContaining({ decisionId: "d2", ledgerPending: true }),
      ]));
      expect(approved()).toEqual(["Choose a cache: In-proc"]);
      expect(approvedWrites() - before).toBe(1);
    } finally {
      settlement.mockRestore();
      clock.mockRestore();
    }
    const marker = await daemon.standaloneCloseout.end(sessionId);
    expect(JSON.parse(fs.readFileSync(markerPath, "utf8"))).toEqual(marker);
    expect(approved()).toEqual(["Choose a cache: In-proc", "Choose a queue: In-proc"]);
    expect(approvedWrites() - before).toBe(2);
    expect(diskDecisions()).toEqual(expect.arrayContaining([
      expect.objectContaining({ decisionId: "d2", ledgerRecordedAt: expect.any(String) }),
    ]));
    expect(store.getDecision("d2")?.ledgerPending).toBeUndefined();
  },
);

it("keeps an admitted pick and its ledger row across a failed End, then ends on retry", async () => {
  const { tmpDir, daemon } = makeDaemon();
  const sessionId = createStandaloneSessionId(tmpDir);
  const store = daemon.createSession(sessionId);
  seedLedgerDecision(store, "Choose a cache");
  const { approved, resolve, diskDecision } = ledgerHarness(tmpDir, daemon);
  const markerPath = path.join(tmpDir, ".deeppairing", "sessions", sessionId, "review-ended.json");

  // A pick whose flush fails is rolled back, and it never wrote a ledger row
  // (the approval is published only after the pick is on disk). The busy
  // preferences-lock case is the ledger-pending test below.
  const noFlush = vi.spyOn(store, "forceFlush").mockImplementationOnce(() => { throw new Error("Cannot flush the choice"); });
  try {
    expect((await resolve("internal", sessionId, "o1")).status).toBe(500);
  } finally {
    noFlush.mockRestore();
  }
  expect(store.getDecision("d1")?.response).toBeUndefined();
  expect(store.getDecision("d1")?.ledgerRecordedAt).toBeUndefined();
  expect(approved()).toEqual([]);

  expect((await resolve("internal", sessionId)).status).toBe(200);
  const failFlush = vi.spyOn(store, "forceFlush").mockImplementationOnce(() => { throw new Error("Closeout flush interrupted"); });
  try {
    await expect(daemon.standaloneCloseout.end(sessionId)).rejects.toThrow("Closeout flush interrupted");
  } finally {
    failFlush.mockRestore();
  }
  expect(daemon.standaloneCloseout.state(sessionId)).toEqual({ state: "open" });
  expect(fs.existsSync(markerPath)).toBe(false);
  expect(diskDecision(sessionId)).toMatchObject({ response: { optionId: "o2" }, ledgerRecordedAt: expect.any(String) });
  expect(approved()).toEqual(["Choose a cache: In-proc"]);

  const marker = await daemon.standaloneCloseout.end(sessionId);
  expect(JSON.parse(fs.readFileSync(markerPath, "utf8"))).toEqual(marker);
  expect(approved()).toEqual(["Choose a cache: In-proc"]);
});

// #711 review — two reviews of one project share an approval string. A's
// failed pick must never retract the row B's committed pick relies on.
it("keeps B's shared approval when A's same-description pick fails after B stamps, through B's End", async () => {
  const { tmpDir, daemon } = makeDaemon();
  const sessionA = createStandaloneSessionId(tmpDir);
  const sessionB = createStandaloneSessionId(tmpDir);
  expect(sessionA).not.toBe(sessionB);
  const storeA = daemon.createSession(sessionA);
  const storeB = daemon.createSession(sessionB);
  seedLedgerDecision(storeA, "Choose a cache");
  seedLedgerDecision(storeB, "Choose a cache");
  const { approved, resolve, diskDecision } = ledgerHarness(tmpDir, daemon);

  // A fake flush for A: held at entry, then refused (the disk said no).
  let entered!: () => void;
  let fail!: () => void;
  const reached = new Promise<void>((r) => { entered = r; });
  const refused = new Promise<void>((r) => { fail = r; });
  const realFlush = storeA.forceFlush.bind(storeA);
  let heldOnce = false;
  (storeA as { forceFlush: () => unknown }).forceFlush = () => {
    if (heldOnce) return realFlush();
    heldOnce = true;
    entered();
    return refused.then(() => { throw new Error("Cannot flush A's choice"); });
  };
  const resolvingA = resolve("internal", sessionA);
  try {
    await reached;
    expect((await resolve("internal", sessionB)).status).toBe(200);
    expect(diskDecision(sessionB)).toMatchObject({ response: { optionId: "o2" }, ledgerRecordedAt: expect.any(String) });
    expect(approved()).toEqual(["Choose a cache: In-proc"]);
  } finally {
    fail();
  }
  expect((await resolvingA).status).toBe(500);
  expect(storeA.getDecision("d1")?.response).toBeUndefined();

  const marker = await daemon.standaloneCloseout.end(sessionB);
  expect(marker.sessionId).toBe(sessionB);
  expect(diskDecision(sessionB)).toMatchObject({ response: { optionId: "o2" }, ledgerRecordedAt: expect.any(String) });
  expect(approved()).toEqual(["Choose a cache: In-proc"]);
});

// #711 review — a busy preferences lock after the pick is durable is a
// retryable ledger-pending state, never a refused choice; End reconciles it
// before its marker.
it.each(["internal", "public"] as const)(
  "a %s pick made while the preferences lock is busy is saved ledger-pending and reconciled before End's marker",
  async (route) => {
    const { tmpDir, daemon } = makeDaemon();
    const sessionId = createStandaloneSessionId(tmpDir);
    const store = daemon.createSession(sessionId);
    seedLedgerDecision(store, "Choose a cache");
    const { approved, resolve, diskDecision, preferencesPath } = ledgerHarness(tmpDir, daemon);
    const markerPath = path.join(tmpDir, ".deeppairing", "sessions", sessionId, "review-ended.json");
    const lock = `${preferencesPath}.lock`;
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    fs.writeFileSync(lock, JSON.stringify({ ...ownLockIdentity()!, pid: process.ppid, processStartTime: null, createdAt: new Date().toISOString(), nonce: "prefs-holder" }));
    try {
      expect((await resolve(route, sessionId)).status).toBe(200);
      const saved = diskDecision(sessionId) as { response?: { optionId: string }; ledgerRecordedAt?: string; ledgerPending?: boolean } | undefined;
      expect(saved?.response?.optionId).toBe("o2");
      expect(saved?.ledgerRecordedAt).toBeUndefined();
      expect(saved?.ledgerPending).toBe(true);
      expect(approved()).toEqual([]);
      // End cannot commit while the owed approval can't be written.
      await expect(daemon.standaloneCloseout.end(sessionId)).rejects.toThrow(/lock busy/i);
      expect(fs.existsSync(markerPath)).toBe(false);
      expect(daemon.standaloneCloseout.state(sessionId)).toEqual({ state: "open" });
    } finally {
      fs.rmSync(lock, { force: true });
    }
    const marker = await daemon.standaloneCloseout.end(sessionId);
    expect(JSON.parse(fs.readFileSync(markerPath, "utf8"))).toEqual(marker);
    expect(approved()).toEqual(["Choose a cache: In-proc"]);
    const settled = diskDecision(sessionId) as { ledgerRecordedAt?: string; ledgerPending?: boolean } | undefined;
    expect(settled?.ledgerRecordedAt).toEqual(expect.any(String));
    expect(settled?.ledgerPending).toBeUndefined();
  },
);

// #711 review — the per-pick `ledger_write` count (the daemon's broadcast tap
// records one metric per `ledger_write` event) must not drop or double: exactly
// one per pick, whichever step records it, and none from a later settle of an
// already-stamped pick.
it.each([
  ["resolve", "internal"], ["resolve", "public"],
  ["busy lock then End reconcile", "internal"], ["busy lock then End reconcile", "public"],
] as const)("emits exactly one ledger_write per pick: %s (%s route)", async (path_, route) => {
  const { tmpDir, daemon } = makeDaemon();
  const sessionId = createStandaloneSessionId(tmpDir);
  const store = daemon.createSession(sessionId);
  seedLedgerDecision(store, "Choose a cache");
  const { resolve, preferencesPath } = ledgerHarness(tmpDir, daemon);
  const approvedWrites = () => readMetrics(tmpDir).counts.ledgerWrites.approved;
  const before = approvedWrites();
  // What check_feedback does for a delivered pick (DaemonClient → this route).
  const backfill = () => daemon.app.request(`/api/internal/sessions/${sessionId}/decisions/d1/ledger`, {
    method: "POST",
    headers: { Authorization: "Bearer test-token", "X-Project-Hash": projectHashOf(tmpDir), "Content-Type": "application/json" },
  });
  const lock = `${preferencesPath}.lock`;
  if (path_ !== "resolve") {
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    fs.writeFileSync(lock, JSON.stringify({ ...ownLockIdentity()!, pid: process.ppid, processStartTime: null, createdAt: new Date().toISOString(), nonce: "prefs-holder" }));
  }
  try {
    expect((await resolve(route, sessionId)).status).toBe(200);
    expect(approvedWrites() - before).toBe(path_ === "resolve" ? 1 : 0);
  } finally {
    fs.rmSync(lock, { force: true });
  }
  await daemon.standaloneCloseout.end(sessionId);
  expect(approvedWrites() - before).toBe(1);
  expect(await (await backfill()).json()).toMatchObject({ code: ERROR_CODES.session_ended });
  expect(store.settleDecisionLedger("d1")).toEqual({ kind: "settled" });
  expect(approvedWrites() - before).toBe(1);
});

it("a check_feedback backfill of an already-stamped pick emits no second ledger_write", async () => {
  const { tmpDir, daemon } = makeDaemon();
  const sessionId = "session_wrapper";
  seedLedgerDecision(daemon.createSession(sessionId), "Choose a queue");
  const { resolve } = ledgerHarness(tmpDir, daemon);
  const approvedWrites = () => readMetrics(tmpDir).counts.ledgerWrites.approved;
  const before = approvedWrites();
  expect((await resolve("internal", sessionId, "o1")).status).toBe(200);
  expect(approvedWrites() - before).toBe(1);
  const backfill = await daemon.app.request(`/api/internal/sessions/${sessionId}/decisions/d1/ledger`, {
    method: "POST",
    headers: { Authorization: "Bearer test-token", "X-Project-Hash": projectHashOf(tmpDir), "Content-Type": "application/json" },
  });
  expect(await backfill.json()).toEqual({ kind: "settled" });
  expect(approvedWrites() - before).toBe(1);
});

it.each([
  ["a retry of the same option", "o1", 1, 0],
  ["a different option", "o2", 0, 1],
] as const)("a rolled-back pick sends nothing to the cross-project ledger; %s mirrors once", async (_label, retry, redis, lru) => {
  const { tmpDir, daemon } = makeDaemon();
  const sessionId = createStandaloneSessionId(tmpDir);
  const store = daemon.createSession(sessionId);
  store.setGlobalLedgerPublish(true);
  const options = OPTS.map((o, i) => ({ ...o, concept: { name: i === 0 ? "redis cache" : "lru cache" } }));
  store.createArtifact({ id: "decision", type: "decision", title: "Choose a cache", content: { decisionId: "d1" } });
  store.recordDecisionRequest({ decisionId: "d1", artifactId: "decision", context: "Choose a cache", options });
  store.forceFlush();
  const { resolve } = ledgerHarness(tmpDir, daemon);
  const approvals = (concept: string) =>
    (getGlobalStore().get(concept)?.instances ?? []).filter((i) => i.verdict === "approved").length;

  const noFlush = vi.spyOn(store, "forceFlush").mockImplementationOnce(() => { throw new Error("Cannot flush the choice"); });
  try {
    expect((await resolve("internal", sessionId, "o1")).status).toBe(500);
  } finally {
    noFlush.mockRestore();
  }
  expect(approvals("redis cache")).toBe(0);

  expect((await resolve("internal", sessionId, retry)).status).toBe(200);
  expect(approvals("redis cache")).toBe(redis);
  expect(approvals("lru cache")).toBe(lru);
});

const RULE_OUT_HTML =
  "<table><tr><th>Strategy</th><th>Staleness</th></tr><tr><td>TTL expiry</td><td>Up to 60s</td></tr></table>";
const RULE_OUT_ANCHOR = {
  kind: "cell" as const,
  locator: "table > tbody > tr:nth-of-type(2) > td:nth-of-type(2)",
  quote: "Up to 60s",
  table: { row: "TTL expiry", col: "Staleness" },
  version: 1,
};
const CHANGESET_FILES = [
  { path: "auth/middleware.ts", changeType: "modified", hunks: [{ lines: [{ kind: "add", content: "x", newLine: 26 }] }] },
];

function seedReviewWriters(store: FileStore): void {
  store.createArtifact({ id: "held", type: "page", title: "Held", content: { title: "Held", html: "<p>Approve me</p>" } });
  store.createArtifact({ id: "late", type: "page", title: "Late", content: { title: "Late", html: RULE_OUT_HTML } });
  store.createArtifact({ id: "cs", type: "changeset", title: "Move TTL refresh", content: { files: CHANGESET_FILES } } as any);
  store.createArtifact({
    id: "decision", type: "decision", title: "Choose a cache",
    content: { decisionId: "d1", context: "Choose a cache", options: OPTS },
  });
  store.recordDecisionRequest({ decisionId: "d1", artifactId: "decision", context: "Choose a cache", options: OPTS });
  expect(store.resolveDecisionAtomic("d1", "o1")).toMatchObject({ kind: "resolved" });
  store.forceFlush();
  // #711 — a resolve route settles its write; End refuses to close over an
  // unsettled one (its owed ledger approval could not be proven).
  store.settleResolution("d1", true);
}

function reviewWriterHarness(tmpDir: string, daemon: Daemon) {
  const headers = { Authorization: "Bearer test-token", "X-Project-Hash": projectHashOf(tmpDir), "Content-Type": "application/json" };
  const send = (method: string, route: string, body?: Record<string, unknown>, headerSession?: string) =>
    daemon.app.request(`/api/${route}`, {
      method,
      headers: { ...headers, ...(headerSession ? { "X-Session-Id": headerSession } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  // `headerSession` selects the store for header-scoped writes (undefined =
  // the headerless default); `otherHeader` rides on the path-scoped writes so
  // the path, not the header, must decide which review is admitted.
  const writes = (pathSession: string, headerSession: string | undefined, otherHeader: string) => [
    ["POST", "artifacts/late/rule-out", { htmlAnchor: RULE_OUT_ANCHOR, reason: "Stale sessions log people out" }, headerSession],
    ["POST", "decisions/d1/options/o2/never-suggest", { reason: "Too cold" }, headerSession],
    ["POST", "artifacts/cs/changeset-review", { filePath: "auth/middleware.ts", state: "reviewed" }, headerSession],
    ["POST", "render-failures", { artifactId: "late", visualId: "v1", error: "Parse error" }, headerSession],
    // Last: a rejected page takes no further rule-out.
    ["POST", "artifacts/late/status", { status: "rejected", feedback: "Not this" }, headerSession],
    ["POST", `sessions/${pathSession}/annotations`, { targetEventId: "evt_1", note: "Late note" }, otherHeader],
    ["DELETE", `sessions/${pathSession}/annotations/ann_existing`, undefined, otherHeader],
  ] as const;
  return { send, writes };
}

function seedAnnotation(tmpDir: string, sessionId: string): string {
  const file = path.join(tmpDir, ".deeppairing", "sessions", sessionId, "annotations.json");
  fs.writeFileSync(file, JSON.stringify([{ id: "ann_existing", sessionId, targetEventId: "evt_0", note: "Keep me", createdAt: new Date().toISOString() }]));
  return file;
}

it("End drains an admitted headerless verdict and refuses seven late browser writes to the exact review (#711)", async () => {
  const { tmpDir, daemon } = makeDaemon();
  const sessionId = createStandaloneSessionId(tmpDir);
  const store = daemon.createSession(sessionId);
  const sibling = daemon.createSession(createStandaloneSessionId(tmpDir));
  const wrapper = daemon.createSession("session_wrapper");
  for (const s of [store, sibling, wrapper]) seedReviewWriters(s as FileStore);
  const annotations = seedAnnotation(tmpDir, sessionId);
  seedAnnotation(tmpDir, sibling.getSessionId());
  seedAnnotation(tmpDir, wrapper.getSessionId());
  const annotationsBefore = fs.readFileSync(annotations, "utf8");
  const { send, writes } = reviewWriterHarness(tmpDir, daemon);
  const assertRefusals = async (code: string) => {
    // Headerless default store; annotations carry the SIBLING in the header.
    for (const [method, route, body, header] of writes(sessionId, undefined, sibling.getSessionId())) {
      const response = await send(method, route, body, header);
      expect(response.status, route).toBe(409);
      expect(await response.json(), route).toMatchObject({ code });
    }
  };
  const assertAccepted = async (pathSession: string, headerSession: string) => {
    for (const [method, route, body, header] of writes(pathSession, pathSession, headerSession)) {
      const response = await send(method, route, body, header);
      expect(response.status, `${route} for ${pathSession}`).toBe(200);
    }
  };

  let entered!: () => void;
  let release!: () => void;
  const enteredVerdict = new Promise<void>((resolve) => { entered = resolve; });
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  const update = store.updateArtifactStatus.bind(store);
  const delayed = vi.spyOn(store as IStore, "updateArtifactStatus").mockImplementationOnce(async (...args) => {
    entered();
    await blocked;
    return update(...args);
  });
  const admitted = send("POST", "artifacts/held/status", { status: "approved" });
  const marker = path.join(tmpDir, ".deeppairing", "sessions", sessionId, "review-ended.json");
  try {
    await Promise.race([enteredVerdict, admitted.then(() => { throw new Error("Verdict did not reach the hold."); })]);
    const ending = daemon.standaloneCloseout.end(sessionId);
    try {
      await assertRefusals("session_closing");
      expect(fs.existsSync(marker)).toBe(false);
      // Rejected stances are project memory: none yet, so the refusals wrote none.
      expect(store.getSessionMemory().rejectedApproaches).toEqual([]);
      // A sibling review and a wrapper session keep writing, even with the
      // closing review in the header of the path-scoped annotation writes.
      await assertAccepted(sibling.getSessionId(), sessionId);
      await assertAccepted(wrapper.getSessionId(), sessionId);
    } finally {
      release();
      await ending;
    }
    expect((await admitted).status).toBe(200);
    expect(fs.existsSync(marker)).toBe(true);
    const rows = JSON.parse(fs.readFileSync(path.join(path.dirname(marker), "artifacts.json"), "utf8"));
    expect(rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "held", status: "approved" }),
      expect.objectContaining({ id: "late", status: "draft" }),
    ]));
    const memoryBefore = store.getSessionMemory().rejectedApproaches;
    await assertRefusals("session_ended");

    // Nothing a refused write would have touched moved.
    expect(store.getArtifacts().find((a) => a.id === "late")?.status).toBe("draft");
    expect((store.getArtifacts().find((a) => a.id === "cs")?.content as { reviewState?: unknown }).reviewState ?? {}).toEqual({});
    expect(store.getSessionMemory().rejectedApproaches).toEqual(memoryBefore);
    expect(store.getCommentsForArtifact("late")).toEqual([]);
    expect(store.getUnacknowledgedRenderFailures()).toEqual([]);
    expect(fs.readFileSync(annotations, "utf8")).toBe(annotationsBefore);
    // The sibling's writes landed.
    expect(sibling.getArtifacts().find((a) => a.id === "late")?.status).toBe("rejected");
    expect(sibling.getUnacknowledgedRenderFailures()).toHaveLength(1);
  } finally {
    release();
    await admitted;
    delayed.mockRestore();
  }
});

it("releases End admission when a guarded browser write 404s, 400s, or throws (#711)", async () => {
  const { tmpDir, daemon } = makeDaemon();
  const sessionId = createStandaloneSessionId(tmpDir);
  const store = daemon.createSession(sessionId) as FileStore;
  seedReviewWriters(store);
  const { send } = reviewWriterHarness(tmpDir, daemon);
  const admission = vi.spyOn(daemon.standaloneCloseout, "admitWrite");
  const statusThrow = vi.spyOn(store as IStore, "updateArtifactStatus").mockImplementationOnce(() => {
    throw new Error("disk exploded");
  });
  const renderThrow = vi.spyOn(store, "recordRenderFailure").mockImplementationOnce(() => {
    throw new Error("disk exploded");
  });
  try {
    const failures = [
      [send("POST", "decisions/missing/options/o2/never-suggest", {}), 404],
      [send("POST", "decisions/d1/options/o1/never-suggest", {}), 400],
      [send("POST", "artifacts/late/changeset-review", { filePath: "auth/middleware.ts", state: "reviewed" }), 400],
      [send("POST", "artifacts/late/status", { status: "approved" }), 500],
      [send("POST", "render-failures", { artifactId: "late", visualId: "v1", error: "Parse error" }), 500],
      [send("DELETE", `sessions/${sessionId}/annotations/ann_missing`), 200],
    ] as const;
    for (const [pending, status] of failures) expect((await pending).status).toBe(status);
    // Each of these took (and must have released) admission.
    expect(admission.mock.results.filter(({ value }) => typeof value === "function")).toHaveLength(failures.length);
    const ended = await Promise.race([
      daemon.standaloneCloseout.end(sessionId).then(() => "ended"),
      sleep(5_000).then(() => "hung"),
    ]);
    expect(ended).toBe("ended");
    expect(daemon.standaloneCloseout.state(sessionId)).toMatchObject({ state: "ended" });
    expect(store.getArtifacts().find((a) => a.id === "late")?.status).toBe("draft");
  } finally {
    statusThrow.mockRestore();
    renderThrow.mockRestore();
    admission.mockRestore();
  }
});

it("answers a path-named standalone review with no directory as a typed 404, creating nothing (#711)", async () => {
  const { tmpDir, daemon } = makeDaemon();
  const sessionId = createStandaloneSessionId(tmpDir);
  daemon.createSession(sessionId);
  const ghost = createStandaloneSessionId(tmpDir);
  const ghostDir = path.join(tmpDir, ".deeppairing", "sessions", ghost);
  const { send } = reviewWriterHarness(tmpDir, daemon);
  for (const [method, route, body] of [
    ["POST", `sessions/${ghost}/annotations`, { targetEventId: "evt_1", note: "Lost note" }],
    ["DELETE", `sessions/${ghost}/annotations/ann_existing`, undefined],
  ] as const) {
    const response = await send(method, route, body, sessionId);
    expect(response.status, route).toBe(404);
    expect(await response.json(), route).toMatchObject({ code: ERROR_CODES.session_not_found });
  }
  expect(fs.existsSync(ghostDir)).toBe(false);
  await daemon.standaloneCloseout.end(sessionId);
  expect(daemon.standaloneCloseout.state(sessionId)).toMatchObject({ state: "ended" });
});

it("wakes only the ended review's exact decision waiters after the marker commits", async () => {
  const { tmpDir, daemon } = makeDaemon();
  const sessionId = createStandaloneSessionId(tmpDir);
  const siblingId = createStandaloneSessionId(tmpDir);
  const store = daemon.createSession(sessionId);
  const sibling = daemon.createSession(siblingId);
  for (const [source, id] of [[store, "pending"], [store, "closed"], [store, "picked"], [sibling, "pending"]] as const) {
    source.createArtifact({ id: `art_${id}`, type: "decision", title: "Which cache?", content: { decisionId: id } });
    source.recordDecisionRequest({ decisionId: id, artifactId: `art_${id}`, context: "Which cache?", options: OPTS });
  }
  store.updateArtifactStatus("art_closed", "obsolete", "agent_obsolete");
  const headers = {
    "X-Project-Hash": projectHashOf(tmpDir), "X-Session-Id": sessionId,
    "Content-Type": "application/json", Authorization: "Bearer test-token",
  };
  const picked = await daemon.app.request("/api/decisions/picked", {
    method: "POST", headers, body: JSON.stringify({ optionId: "o2" }),
  });
  expect(picked.status).toBe(200);
  store.forceFlush();
  const dir = path.join(tmpDir, ".deeppairing", "sessions", sessionId);
  const decisionFile = path.join(dir, "decisions.json");
  const decisionsBefore = fs.readFileSync(decisionFile, "utf8");
  const cancel = new AbortController();
  const read = (sid: string, decisionId: string, waitMs?: number) =>
    daemon.app.request(`/api/internal/sessions/${sid}/read-decision`, {
      method: "POST", headers: { ...headers, "X-Session-Id": sid }, signal: cancel.signal,
      body: JSON.stringify({ expectedProjectRoot: tmpDir, decisionId, waitMs }),
    });
  const waiters = (source: typeof store) =>
    (source as unknown as { feedbackWaiters: Array<() => void> }).feedbackWaiters;

  try {
    const generalPending = store.waitForFeedback(10_000, cancel.signal);
    const [generalWaiter] = waiters(store);
    const pending = read(sessionId, "pending", 10_000);
    const otherPending = read(siblingId, "pending", 10_000);
    await vi.waitFor(() => {
      expect(waiters(store)).toHaveLength(2);
      expect(waiters(sibling)).toHaveLength(1);
    });
    const before = [...waiters(store)];
    const siblingBefore = [...waiters(sibling)];
    const flush = vi.spyOn(store, "forceFlush").mockImplementationOnce(() => { throw new Error("End flush failed"); });
    try {
      await expect(daemon.standaloneCloseout.end(sessionId)).rejects.toThrow("End flush failed");
      expect(waiters(store)).toEqual(before);
    } finally {
      flush.mockRestore();
    }
    const marker = await daemon.standaloneCloseout.end(sessionId);
    expect(waiters(store)).toEqual([generalWaiter]);
    expect(waiters(sibling)).toEqual(siblingBefore);
    expect(JSON.parse(fs.readFileSync(path.join(dir, "review-ended.json"), "utf8"))).toEqual(marker);
    expect(fs.readFileSync(decisionFile, "utf8")).toBe(decisionsBefore);
    const ended = await (await pending).json();
    expect(ended).toMatchObject({ waitStatus: "session_ended", artifactStatus: "draft", decisionId: "pending", sessionId });
    expect(ended).not.toHaveProperty("selectedOptionId");
    expect(await (await read(sessionId, "pending", 10_000)).json()).toEqual(ended);
    expect(await (await read(sessionId, "pending")).json()).not.toHaveProperty("waitStatus");
    expect(await (await read(sessionId, "closed", 10_000)).json()).toMatchObject({ waitStatus: "closed" });
    expect(await (await read(sessionId, "picked", 10_000)).json()).toMatchObject({ waitStatus: "resolved", selectedOptionId: "o2" });
    expect((await read(sessionId, "unknown", 10_000)).status).toBe(404);
    expect(await daemon.standaloneCloseout.end(sessionId)).toEqual(marker);
    expect(fs.readFileSync(decisionFile, "utf8")).toBe(decisionsBefore);
    expect(waiters(store)).toHaveLength(1);
    expect(waiters(sibling)).toHaveLength(1);
    cancel.abort();
    await Promise.all([otherPending, generalPending]);
  } finally {
    cancel.abort();
  }
});

it("reads bounded feedback from one warm page version without activity, a lease, or acknowledgement", async () => {
  vi.useFakeTimers();
  const { tmpDir, daemon, exits } = makeDaemon();
  const sessionId = createStandaloneSessionId(tmpDir);
  const headers = {
    "X-Project-Hash": projectHashOf(tmpDir), "X-Session-Id": sessionId,
    "Content-Type": "application/json", Authorization: "Bearer test-token",
  };
  const sessionPath = (id: string, route: string) => `/api/internal/sessions/${id}/${route}`;
  const post = (url: string, body: object, auth = headers.Authorization) => daemon.app.request(url, {
    method: "POST", headers: { ...headers, Authorization: auth }, body: JSON.stringify(body),
  });
  const request = (id = sessionId, artifactId = "page1", project = tmpDir, auth?: string) =>
    post(sessionPath(id, "read-page-feedback"), { expectedProjectRoot: project, artifactId }, auth);
  fs.mkdirSync(path.join(tmpDir, ".deeppairing", "sessions", sessionId), { recursive: true });
  const cold = await request();
  expect(cold.status).toBe(404);
  expect(await cold.json()).toMatchObject({ error: expect.stringContaining(`deeppairing resume ${sessionId}`) });
  expect(daemon.sessions.size).toBe(0);
  expect((await request(sessionId, "page1", tmpDir, "")).status).toBe(401);
  expect((await request(sessionId, "page1", tmpDir + "-other")).status).toBe(403);
  expect((await request("s_legacy")).status).toBe(403);
  expect((await request(createStandaloneSessionId(tmpDir))).status).toBe(404);

  expect((await post(sessionPath(sessionId, "open-review"), { expectedProjectRoot: tmpDir, mode: "resume" })).status).toBe(200);
  const store = daemon.sessions.get(sessionId)!;
  const lastActivity = daemon.sessionMeta.get(sessionId)!.lastActivity;
  const htmlAnchor = { kind: "link" as const, quote: "Replay docs", locator: "a", href: "/replay", prefix: "See ", suffix: ".", version: 1 };
  store.createArtifact({ id: "page1", type: "page", title: "Replay", content: {} });
  store.createArtifact({ id: "page2", type: "page", title: "Replay v2", content: {}, parentId: "page1", version: 2 });
  store.createArtifact({ id: "option", type: "decision", title: "Option", content: {} });
  store.updateArtifactStatus("page1", "approved");
  const add = (id: string, content: string, artifactId = "page1", version = 1, author: "human" | "agent" = "human") =>
    store.addComment({
      id, content, artifactId, author, target: { artifactId, htmlAnchor: { ...htmlAnchor, version } },
      intent: "question", parentCommentId: "thread_parent",
    });
  add("a_huge", "🙂".repeat(17_000));
  add("b_answered", "Already acknowledged");
  store.acknowledgeComments(["b_answered"]);
  add("c_agent", "Agent reply", "page1", 1, "agent");
  add("e_successor", "On v2", "page2", 2);
  for (let n = 0; n < 50; n++) add(`small_${n}`, `Question ${n}`);
  vi.advanceTimersByTime(1);
  add("f_question", "Which replay procedure do we use?", "page1", 2);

  vi.advanceTimersByTime(49_999);
  const response = await request();
  expect(response.status).toBe(200);
  const raw = await response.text();
  expect(Buffer.byteLength(raw)).toBeLessThanOrEqual(64 * 1024);
  const snapshot = JSON.parse(raw);
  expect(snapshot).toMatchObject({
    sessionId, artifact: { id: "page1", version: 1, status: "approved" },
    successor: { id: "page2", version: 2, status: "draft" }, omittedComments: 2,
  });
  expect(snapshot.comments).toHaveLength(50);
  expect(snapshot.comments[0]).toEqual({
    id: "f_question", content: "Which replay procedure do we use?", intent: "question",
    parentCommentId: "thread_parent", followUp: true, htmlAnchor: { ...htmlAnchor, version: 2 },
  });
  expect(await (await request()).text()).toBe(raw);
  expect((await request(sessionId, "option")).status).toBe(404);
  const sibling = createStandaloneSessionId(tmpDir);
  daemon.createSession(sibling);
  expect((await request(sibling)).status).toBe(404);
  expect(daemon.activeSessions.size).toBe(0);
  expect(daemon.sessionMeta.get(sessionId)?.lastActivity).toBe(lastActivity);
  expect(store.getUnacknowledgedComments().map((comment) => comment.id)).toContain("f_question");
  vi.advanceTimersByTime(10_000);
  expect(exits).toEqual([0]);
});

describe("#151 — the REAL live-decisions closure (not a replica)", () => {
  it("GET /api/decisions includes an unflushed decision from a factory-registered session", async () => {
    const { tmpDir, daemon } = makeDaemon();
    // Freeze timers so the ~100ms debounced flush provably cannot land
    // between resolve and the request — the exact field window #151 closed.
    vi.useFakeTimers();
    try {
      const store = daemon.createSession("s_live");
      store.createArtifact({ id: "a1", type: "decision", title: "Which cache?", content: {} });
      store.recordDecisionRequest({ decisionId: "d_fresh", artifactId: "a1", context: "Which cache?", options: OPTS });
      store.resolveDecision("d_fresh", "o1", "lowest latency");
      // Deliberately NO flush — the on-disk decisions.json must not exist yet,
      // so ONLY the daemon's live-sources closure can surface this decision.
      expect(
        fs.existsSync(path.join(tmpDir, ".deeppairing", "sessions", "s_live", "decisions.json")),
      ).toBe(false);

      const res = await daemon.app.request("/api/decisions", {
        headers: { "X-Project-Hash": projectHashOf(tmpDir) },
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.decisions).toHaveLength(1);
      expect(body.decisions[0].decisionId).toBe("d_fresh");
      expect(body.decisions[0].resolved).toBe(true);
      expect(body.decisions[0].chosenOptionTitle).toBe("Redis");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("#175 — daemon pendingCount counts a draft changeset (parity with lib/pending.ts)", () => {
  it("a draft changeset is reflected in /api/daemon-info pendingCount", async () => {
    const { tmpDir, daemon } = makeDaemon();
    const store = daemon.createSession("s_cs");
    // A draft changeset genuinely awaits the human's review — the in-app
    // "waiting on you" count includes it, so the cross-project daemon badge must
    // too (pre-fix PENDING_REVIEWABLE omitted "changeset" → this returned 0).
    store.createArtifact({
      id: "cs1", type: "changeset", title: "Refactor auth",
      content: { files: [{ path: "auth/session.ts", changeType: "modified", hunks: [] }] },
    });
    const res = await daemon.app.request("/api/daemon-info", {
      headers: { "X-Project-Hash": projectHashOf(tmpDir) },
    });
    expect(res.status).toBe(200);
    expect((await res.json()).pendingCount).toBe(1);
  });
});

// #190 — the two "waiting on you" sets (the daemon's PENDING_REVIEWABLE and the
// web PendingBanner's REVIEWABLE_TYPES) must stay EQUAL to the MCP server's
// PENDING_DRAFT_TYPES, or a new artifact type silently misses a nudge surface —
// exactly the #175 changeset omission, then reproduced for debrief/explainer.
// This is the class-ending guard: the parity assertion + the behavioral badge
// pin over EVERY PENDING_DRAFT_TYPE, so the NEXT type added to PENDING_DRAFT_TYPES
// fails here until it's added to both sets too.
//
// P3 — the guard now also runs in the REMOVE direction: `explainer` left all
// three sets (acknowledge-only — it owes the human a READ, not a verdict), so
// the explainer case below asserts a badge of ZERO. Removing a type from one set
// only would fail the equality above.
describe("#190 — 'waiting on you' set parity (daemon badge + web banner == PENDING_DRAFT_TYPES)", () => {
  it("#430 PR 1a — the web attention selector's Decide lane counts exactly what the daemon badge counts", async () => {
    const { tmpDir, daemon } = makeDaemon();
    const store = daemon.createSession("s_attention");
    let i = 0;
    // A draft of every type the server knows, plus the two read-only kinds…
    for (const type of [...PENDING_DRAFT_TYPES, "explainer", "debrief", "reasoning"]) {
      store.createArtifact({ id: `att_${i++}`, type, title: `${type} draft`, content: {} });
    }
    // …and every reviewable type again, moved OFF draft (must count in neither).
    for (const type of PENDING_DRAFT_TYPES) {
      const id = `att_${i++}`;
      store.createArtifact({ id, type, title: `${type} done`, content: {} });
      store.updateArtifactStatus(id, i % 2 ? "approved" : "revised");
    }
    // Review (#445) — both counts span EVERY session: a second session holds a
    // pending decision, a read-only explainer and a resolved plan. Its artifacts
    // are foreign-session drafts relative to the first store — exactly what the
    // web merges into one list (MultiAgentSync) — so the cross-session sum is pinned.
    const other = daemon.createSession("s_attention_other");
    other.createArtifact({ id: "other_dec", type: "decision", title: "other decision", content: {} });
    other.createArtifact({ id: "other_exp", type: "explainer", title: "other explainer", content: {} });
    other.createArtifact({ id: "other_plan", type: "plan", title: "other plan", content: {} });
    other.updateArtifactStatus("other_plan", "approved");
    const res = await daemon.app.request("/api/daemon-info", {
      headers: { "X-Project-Hash": projectHashOf(tmpDir) },
    });
    expect(res.status).toBe(200);
    const merged = [...store.getArtifacts(), ...other.getArtifacts()];
    expect(new Set(merged.map((a) => a.sessionId))).toEqual(new Set(["s_attention", "s_attention_other"]));
    const attention = computeAttention({ artifacts: merged });
    expect((await res.json()).pendingCount).toBe(attention.lanes.decide.length);
    expect(attention.lanes.decide.length).toBe(PENDING_DRAFT_TYPES.length + 1);
  });

  it("the web REVIEWABLE_TYPES set equals the server PENDING_DRAFT_TYPES set exactly", () => {
    // `reasoning` is the only draft type deliberately NOT reviewable; it's absent
    // from PENDING_DRAFT_TYPES, so the two sets are a straight equality.
    expect(REVIEWABLE_TYPES.has("reasoning")).toBe(false);
    expect(new Set(PENDING_DRAFT_TYPES as readonly string[])).toEqual(new Set(REVIEWABLE_TYPES));
  });

  it("the daemon pendingCount counts a draft of EVERY PENDING_DRAFT_TYPE, and never a reasoning draft", () => {
    const { tmpDir, daemon } = makeDaemon();
    const store = daemon.createSession("s_parity");
    let i = 0;
    for (const type of PENDING_DRAFT_TYPES) {
      store.createArtifact({ id: `art_${i++}`, type, title: `${type} draft`, content: {} });
    }
    // A reasoning draft (agent narration) must NOT lift the badge.
    store.createArtifact({ id: "art_reasoning", type: "reasoning", title: "narration", content: {} });
    return daemon.app
      .request("/api/daemon-info", { headers: { "X-Project-Hash": projectHashOf(tmpDir) } })
      .then(async (res) => {
        expect(res.status).toBe(200);
        // Pre-fix (PENDING_REVIEWABLE missing debrief) this under-counted.
        expect((await res.json()).pendingCount).toBe(PENDING_DRAFT_TYPES.length);
      });
  });

  it.each(["explainer", "debrief"] as const)("informational %s drafts do not lift the badge", async (type) => {
    const { tmpDir, daemon } = makeDaemon();
    const store = daemon.createSession("s_ex");
    store.createArtifact({
      id: "ex1", type, title: "How auth works here",
      content: { title: "How auth works here", overview: "the walk", sections: [{ heading: "1. edge", body: "the cookie is read" }] },
    });
    const res = await daemon.app.request("/api/daemon-info", {
      headers: { "X-Project-Hash": projectHashOf(tmpDir) },
    });
    expect(res.status).toBe(200);
    // #190 A2 briefly counted this as 1; P3 reverts it — a walk-through the
    // human hasn't read yet is not work owed, and the cross-project "waiting on
    // you" badge must not claim otherwise. check_feedback still reports it under
    // its "TO READ" line.
    expect((await res.json()).pendingCount).toBe(0);
    // …while a genuine verdict surface in the SAME session still lifts it.
    store.createArtifact({ id: "cs1", type: "changeset", title: "Changeset", content: {} });
    const res2 = await daemon.app.request("/api/daemon-info", {
      headers: { "X-Project-Hash": projectHashOf(tmpDir) },
    });
    expect((await res2.json()).pendingCount).toBe(1);
  });
});

// #849 — two drifts in the cross-project "waiting on you" count. (1) The
// /api/projects sweep read pendingCount off probeDaemonIdentity, which dropped
// it, so every live peer showed 0. (2) The context bank's "needs you" counted
// only decisions plus changeset/code_change drafts, so a draft plan, spec,
// findings or page read as quiet. Both now use isDraftAwaitingReview.
describe("#849 — the switcher's waiting count and the bank's needs-you count", () => {
  // Every reviewable type as a draft, the informational/narration kinds as
  // drafts, and every reviewable type again in a non-draft status.
  function seedMixedArtifacts(store: IStore): void {
    let i = 0;
    for (const type of [...PENDING_DRAFT_TYPES, "explainer", "debrief", "reasoning"]) {
      store.createArtifact({ id: `mix_${i++}`, type, title: `${type} draft`, content: {} });
    }
    const statuses = ["approved", "revised", "obsolete", "reviewing", "rejected"] as const;
    for (const type of PENDING_DRAFT_TYPES) {
      const id = `mix_${i++}`;
      store.createArtifact({ id, type, title: `${type} settled`, content: {} });
      store.updateArtifactStatus(id, statuses[i % statuses.length]!);
    }
  }

  it("the context bank's needs-you equals the daemon's pendingCount for the same artifacts", async () => {
    const { tmpDir, daemon } = makeDaemon();
    const store = daemon.createSession("s_bank_parity");
    seedMixedArtifacts(store);
    // A second session: a lone draft plan (the type the old bank rule missed).
    const other = daemon.createSession("s_bank_parity_plan");
    other.createArtifact({ id: "lone_plan", type: "plan", title: "a plan", content: {} });
    store.forceFlush();
    other.forceFlush();

    const res = await daemon.app.request("/api/daemon-info", {
      headers: { "X-Project-Hash": projectHashOf(tmpDir) },
    });
    const daemonCount = (await res.json()).pendingCount;
    expect(daemonCount).toBe(PENDING_DRAFT_TYPES.length + 1);

    const bank = buildContextBank({
      registry: [{ projectRoot: tmpDir, name: path.basename(tmpDir), lastSeen: new Date().toISOString(), stale: false }],
    });
    const sessions = bank.projects[0]!.sessions;
    const bankCount = sessions.reduce((n, s) => n + s.pendingCount, 0);
    expect(bankCount).toBe(daemonCount);
    expect(sessions.find((s) => s.sessionId === "s_bank_parity")).toMatchObject({
      openDecisions: [],
      missingDecisionReceiptCount: 1,
    });
    // The plan-only session, quiet under the old rule, now needs you.
    const planOnly = sessions.find((s) => s.sessionId === "s_bank_parity_plan")!;
    expect(planOnly.pendingCount).toBe(1);
    expect(planOnly.draftReviewCount).toBe(1);
    expect(planOnly.salience).toContain("needs-you");
    expect(planOnly.salience).not.toContain("quiet");
  });

  it("keeps ended and unverified standalone reviews in the bank without pending work", async () => {
    const { tmpDir, daemon } = makeDaemon();
    const sessionId = createStandaloneSessionId(tmpDir);
    const store = daemon.createSession(sessionId);
    store.createArtifact({ id: "plan", type: "plan", title: "Keep this history", content: { steps: [], estimatedChanges: 0 } });
    store.forceFlush();
    const registry = [{ projectRoot: tmpDir, name: "parity", lastSeen: new Date().toISOString(), stale: false }];
    const readCounts = async () => {
      const res = await daemon.app.request("/api/daemon-info", {
        headers: { "X-Project-Hash": projectHashOf(tmpDir) },
      });
      expect(res.status).toBe(200);
      const bank = buildContextBank({ registry });
      return { live: (await res.json()).pendingCount, session: bank.projects[0]!.sessions.find((row) => row.sessionId === sessionId) };
    };

    const open = await readCounts();
    expect(open.live).toBe(1);
    expect(open.session).toMatchObject({ pendingCount: 1, draftReviewCount: 1 });

    await daemon.standaloneCloseout.end(sessionId);
    const ended = await readCounts();
    expect(ended.live).toBe(0);
    expect(ended.session).toMatchObject({ artifactCount: 1, pendingCount: 0, draftReviewCount: 0 });
    expect(ended.session?.salience).not.toContain("needs-you");
    expect(store.getArtifacts()[0]?.status).toBe("draft");

    fs.writeFileSync(path.join(tmpDir, ".deeppairing", "sessions", sessionId, "review-ended.json"), "{ invalid");
    const unverified = await readCounts();
    expect(unverified.live).toBe(0);
    expect(unverified.session).toMatchObject({ artifactCount: 1, pendingCount: 0, draftReviewCount: 0 });
    expect(unverified.session?.salience).not.toContain("needs-you");
  });

  it("/api/projects advertises the bound daemon even when every peer is unavailable", async () => {
    const { tmpDir, daemon } = makeDaemon();
    const selfPort = BASE_PORT + PORT_SPAN - 1;
    daemon.setBoundPort(selfPort);
    const store = daemon.createSession("s_self");
    store.createArtifact({ id: "self_plan", type: "plan", title: "Plan awaiting review", content: {} });
    store.forceFlush();
    const info = await (await daemon.app.request("/api/daemon-info")).json();
    expect(info.pendingCount).toBe(1);

    const probe = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 503 }));
    try {
      const res = await daemon.app.request("/api/projects?fresh=1");
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        selfPort,
        selfHash: projectHashOf(tmpDir),
        projects: [{
          projectRoot: tmpDir,
          projectHash: projectHashOf(tmpDir),
          port: selfPort,
          label: path.basename(tmpDir),
          isSelf: true,
          pendingCount: info.pendingCount,
          version: info.version,
          deepLinkProjectGuard: true,
          lastActivity: expect.any(String),
          openDecisionCount: 0,
        }],
      });
      const targets = probe.mock.calls.map(([input]) => new URL(String(input)));
      expect(targets).toHaveLength(PORT_SPAN - 1);
      expect(targets.some((target) => Number(target.port) === selfPort)).toBe(false);
      expect(new Set(targets.map((target) => target.hostname))).toEqual(new Set(["127.0.0.1"]));
    } finally {
      probe.mockRestore();
    }
  });

  it("/api/projects adds self on bind without repeating a cached peer sweep", async () => {
    const { tmpDir, daemon } = makeDaemon();
    const peer = makeDaemon();
    const peerPort = BASE_PORT;
    const selfPort = BASE_PORT + PORT_SPAN - 1;
    // A different daemon can appear at the eventual listening port in a
    // pre-bind result. Keep the live peer while replacing that stale row.
    const probe = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const port = Number(new URL(String(input)).port);
      if (port === peerPort || port === selfPort) return peer.daemon.app.request("/api/daemon-info");
      return new Response(null, { status: 503 });
    });
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const read = async () => (await daemon.app.request("/api/projects?fresh=1")).json();
      const [before, concurrent] = await Promise.all([read(), read()]);
      expect(before).toMatchObject({
        selfPort: 0,
        projects: [
          { port: peerPort, projectRoot: peer.tmpDir, isSelf: false },
          { port: selfPort, projectRoot: peer.tmpDir, isSelf: false },
        ],
      });
      expect(concurrent).toEqual(before);
      expect(probe).toHaveBeenCalledTimes(PORT_SPAN);

      daemon.setBoundPort(selfPort);
      const bound = await read();
      expect(bound.selfPort).toBe(selfPort);
      expect(bound.projects).toHaveLength(2);
      expect(bound.projects).toEqual(expect.arrayContaining([
        expect.objectContaining({ port: peerPort, projectRoot: peer.tmpDir, isSelf: false }),
        expect.objectContaining({ port: selfPort, projectRoot: tmpDir, isSelf: true }),
      ]));
      expect(probe).toHaveBeenCalledTimes(PORT_SPAN);

      vi.setSystemTime(Date.now() + 2_001);
      expect(await read()).toEqual(bound);
      expect(probe).toHaveBeenCalledTimes(2 * PORT_SPAN - 1);
    } finally {
      probe.mockRestore();
      vi.useRealTimers();
    }
  });

  it("/api/projects joins an active refresh without weakening either cache window", async () => {
    const { daemon } = makeDaemon();
    const peer = makeDaemon();
    const selfPort = BASE_PORT + PORT_SPAN - 1;
    const peerPort = BASE_PORT;
    const probesPerSweep = PORT_SPAN - 1;
    daemon.setBoundPort(selfPort);

    let peerListening = false;
    let releasePeer!: () => void;
    const peerResponse = new Promise<void>((resolve) => { releasePeer = resolve; });
    const probe = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      if (!peerListening || Number(new URL(String(input)).port) !== peerPort) {
        return new Response(null, { status: 503 });
      }
      await peerResponse;
      return peer.daemon.app.request("/api/daemon-info");
    });
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const read = async (fresh = false) =>
        (await daemon.app.request(fresh ? "/api/projects?fresh=1" : "/api/projects")).json();
      const initial = await read();
      expect(initial).toMatchObject({ selfPort, projects: [{ port: selfPort, isSelf: true }] });
      expect(probe).toHaveBeenCalledTimes(probesPerSweep);

      peerListening = true;
      vi.setSystemTime(Date.now() + 1_999);
      expect(await read(true)).toEqual(initial);
      expect(probe).toHaveBeenCalledTimes(probesPerSweep);

      vi.setSystemTime(Date.now() + 1);
      const fresh = read(true);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(probe).toHaveBeenCalledTimes(2 * probesPerSweep);

      let pollSettled = false;
      const poll = read().then((result) => {
        pollSettled = true;
        return result;
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(pollSettled).toBe(false);
      expect(probe).toHaveBeenCalledTimes(2 * probesPerSweep);

      releasePeer();
      const [updated, shared] = await Promise.all([fresh, poll]);
      expect(updated.projects).toHaveLength(2);
      expect(updated.projects).toContainEqual(expect.objectContaining({
        port: peerPort, projectRoot: peer.tmpDir, isSelf: false,
      }));
      expect(shared).toEqual(updated);

      vi.setSystemTime(Date.now() + 34_999);
      expect(await read()).toEqual(updated);
      expect(probe).toHaveBeenCalledTimes(2 * probesPerSweep);
      vi.setSystemTime(Date.now() + 1);
      expect(await read()).toEqual(updated);
      expect(probe).toHaveBeenCalledTimes(3 * probesPerSweep);
    } finally {
      releasePeer();
      probe.mockRestore();
      vi.useRealTimers();
    }
  });

  it("/api/projects reports a live peer's pendingCount instead of 0", async () => {
    const peer = makeDaemon();
    const peerStore = peer.daemon.createSession("s_peer");
    peerStore.createArtifact({ id: "peer_plan", type: "plan", title: "peer plan", content: {} });
    // Bind the peer inside this worker's sweep window (test-port-window setup
    // relocates it far from the canonical 3847-3974 range). The last slot keeps
    // clear of the port-sweep suite's low offsets.
    const peerPort = BASE_PORT + PORT_SPAN - 1;
    let server!: ServerType;
    await new Promise<void>((resolve) => {
      server = serve({ fetch: peer.daemon.app.fetch, port: peerPort }, () => resolve());
    });
    try {
      const { daemon } = makeDaemon();
      const res = await daemon.app.request("/api/projects?fresh=1");
      expect(res.status).toBe(200);
      const body = await res.json();
      const entry = body.projects.find((p: { port: number }) => p.port === peerPort);
      expect(entry).toBeDefined();
      expect(entry.projectRoot).toBe(peer.tmpDir);
      expect(entry.pendingCount).toBe(1);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

// #192 (serving H1) — the daemon exposes an unanswered-question count (the
// INVERSE of pendingCount: a question the human asked that the agent still owes
// an answer). Uses the SAME shared tail-walk predicate the UI + first-call hint
// + check_feedback carryover use, so a question outliving its run stays visible.
describe("#192 — /api/daemon-info exposes unansweredQuestionCount", () => {
  it("counts an open human question and drops to 0 once answered", async () => {
    const { tmpDir, daemon } = makeDaemon();
    const store = daemon.createSession("s_q");
    store.createArtifact({ id: "art_q", type: "changeset", title: "cs", content: { files: [] } });
    await store.addComment({
      id: "q1", artifactId: "art_q", content: "why cookies not JWT?",
      author: "human", intent: "question",
    });

    const res1 = await daemon.app.request("/api/daemon-info", { headers: { "X-Project-Hash": projectHashOf(tmpDir) } });
    expect((await res1.json()).unansweredQuestionCount).toBe(1);

    // Agent answers it (links answeredByCommentId via the reply).
    await store.addComment({
      id: "a1", artifactId: "art_q", content: "cookies — no client change.",
      author: "agent", parentCommentId: "q1",
    });
    // The store links the answer; if not, mark it resolved to mirror answer_question.
    await store.acknowledgeComments(["q1"]);

    const res2 = await daemon.app.request("/api/daemon-info", { headers: { "X-Project-Hash": projectHashOf(tmpDir) } });
    // The agent reply is the last substantive word in the thread → not waiting.
    expect((await res2.json()).unansweredQuestionCount).toBe(0);
  });
});

describe("applyTopLevelGuards — the 64KB cap actually covers ROOT-level routes", () => {
  it("rejects a >64KB body on /api/evict with 413 before the handler runs", async () => {
    const { tmpDir, daemon } = makeDaemon();
    const hash = projectHashOf(tmpDir);
    // Control: the route is reachable and answers 403 (wrong confirm-pid) for
    // a small body — so the 413 below is the GUARD, not a routing artifact.
    // (X-Project-Hash + the SP1 bearer are needed because the public sub-app's
    // AA4/SP1 middleware also match root-registered routes mounted after it —
    // pre-existing behavior the factory preserves.)
    const small = await daemon.app.request("/api/evict", {
      method: "POST",
      headers: { "X-Project-Hash": hash, Authorization: "Bearer test-token" },
      body: "{}",
    });
    expect(small.status).toBe(403);
    expect((await small.json()).code).toBe(ERROR_CODES.evict_pid_mismatch);

    const big = "x".repeat(64 * 1024 + 16);
    const res = await daemon.app.request("/api/evict", {
      method: "POST",
      // Even with the CORRECT pid header + hash, the body cap must win first —
      // otherwise a deleted guard would let this "evict" fire exitProcess.
      headers: {
        "X-Project-Hash": hash,
        Authorization: "Bearer test-token",
        "X-DeepPairing-Confirm-Pid": String(process.pid),
      },
      body: big,
    });
    expect(res.status).toBe(413);
    expect((await res.json()).code).toBe(ERROR_CODES.body_too_large);
  });

  it("rejects a >64KB body on /api/demo/run (unauthenticated root route)", async () => {
    const { daemon } = makeDaemon();
    const res = await daemon.app.request("/api/demo/run", {
      method: "POST",
      body: "y".repeat(64 * 1024 + 16),
    });
    expect(res.status).toBe(413);
    // And no demo session was minted — the guard fired before the handler.
    expect(Array.from(daemon.sessions.keys()).filter((id) => id.startsWith("demo_"))).toEqual([]);
  });
});

describe("H1-2 — the hooks watcher is wired through guardWatcher", () => {
  class FakeWatcher extends EventEmitter {
    closed = false;
    close(): void {
      this.closed = true;
    }
  }

  it("a watcher 'error' is swallowed (logged + watcher closed), not an unhandled throw", () => {
    let fake: FakeWatcher | undefined;
    const { daemon, logs } = makeDaemon({
      watch: () => {
        fake = new FakeWatcher();
        return fake;
      },
    });
    daemon.startHooksWatcher();
    expect(fake).toBeDefined();

    // Node invariant: emitting 'error' on an EventEmitter with NO listener
    // THROWS — which in the daemon becomes uncaughtException → exit(1). With
    // guardWatcher wired, the listener exists, so this must not throw…
    expect(() =>
      fake!.emit("error", Object.assign(new Error("inotify watch limit reached"), { code: "ENOSPC" })),
    ).not.toThrow();
    // …and the guard's degrade path ran: logged once + closed the watcher.
    expect(logs.some((l) => l.includes("[hook-watcher] watcher error"))).toBe(true);
    expect(fake!.closed).toBe(true);
  });
});

describe("#569 — a worker stop wakes the resolved session's parked check_feedback", () => {
  // Real FileStore + real waiter; only the fs.watch seam is faked so the test
  // can fire the hooks-state listener deterministically.
  function setup() {
    let listener: ((event: string, filename: string | null) => void) | undefined;
    const h = makeDaemon({
      watch: ((_dir: string, cb: (event: string, filename: string | null) => void) => {
        listener = cb;
        const w = new EventEmitter() as EventEmitter & { close(): void };
        w.close = () => {};
        return w;
      }) as unknown as CreateDaemonDeps["watch"],
    });
    const store = h.fx.track(new FileStore(h.tmpDir, "session_alpha_claude-aaa"));
    h.daemon.sessions.set("session_alpha_claude-aaa", store);
    h.daemon.startHooksWatcher();
    expect(listener).toBeDefined();
    const fire = (id: string, gate: Record<string, unknown>) => {
      const sp = path.join(h.tmpDir, ".deeppairing", "hooks-state.json");
      const prior = fs.existsSync(sp) ? JSON.parse(fs.readFileSync(sp, "utf-8")) : {};
      const rec = {
        at: new Date().toISOString(), hook: "preflight", kind: "ask", id,
        gate: { decision: "ask", source: "session", concept: "wake test concept", tool: "Write", target: "src/x.ts", ...gate },
      };
      fs.writeFileSync(sp, JSON.stringify({ ...prior, fires: [...(prior.fires ?? []), rec] }));
      listener!("change", "hooks-state.json");
    };
    // Park a waiter; report whether it was woken (vs timing out).
    const park = () => {
      const t0 = Date.now();
      let wokeEarly: boolean | undefined;
      void store.waitForFeedback(400).then(() => { wokeEarly = Date.now() - t0 < 300; });
      return () => wokeEarly;
    };
    return { store, fire, park };
  }

  it("a worker stop (agentId, resolved session) wakes that session's waiter", async () => {
    const { fire, park } = setup();
    const woke = park();
    fire("hf_wake_worker", { session: "claude-aaa", agentId: "agent-1", agentType: "Explore" });
    await sleep(50);
    expect(woke()).toBe(true);
  });

  it("no wake for a main-agent entry (no agentId) on a resolved session", async () => {
    const { fire, park } = setup();
    const woke = park();
    fire("hf_wake_main", { session: "claude-aaa" });
    await sleep(100);
    expect(woke()).toBeUndefined();
  });

  it("no wake for a \"hook\"-session entry (unresolvable Claude session) even with an agentId", async () => {
    const { fire, park } = setup();
    const woke = park();
    fire("hf_wake_hook", { session: "claude-unknown", agentId: "agent-2" });
    await sleep(100);
    expect(woke()).toBeUndefined();
  });
});

describe("H1-3 — the heartbeat runs through safeHeartbeatTick", () => {
  it("a failing periodic writeDaemonInfo is logged and does NOT propagate out of the tick", async () => {
    const { tmpDir, daemon, logs } = makeDaemon({ heartbeatIntervalMs: 15 });
    // Sabotage: plant a FILE at .deeppairing so writeDaemonInfo's
    // mkdirSync(dpDir, { recursive: true }) throws EEXIST on every tick —
    // a real fs failure, not a stubbed one.
    fs.writeFileSync(path.join(tmpDir, ".deeppairing"), "not a directory");

    daemon.startHeartbeat(0);
    await sleep(120); // several 15ms ticks

    // The message below is emitted ONLY by safeHeartbeatTick's catch. If the
    // wrapper is removed (tick calls writeDaemonInfo directly), the throw
    // escapes the setInterval callback as an uncaughtException — vitest flags
    // the unhandled error AND this assertion fails.
    expect(
      logs.some((l) => l.includes("[heartbeat] periodic writeDaemonInfo failed")),
    ).toBe(true);
    // The daemon would still be alive: nothing called the exit seam.
    expect(harnesses[0]!.exits).toEqual([]);
  });
});

describe("dispose() — the test-teardown seam actually clears every factory handle", () => {
  it("late client-close idle checks cannot re-arm cleanup after disposal", () => {
    vi.useFakeTimers();
    const { daemon, exits, releases } = makeDaemon();
    daemon.checkAutoShutdown();
    expect(vi.getTimerCount()).toBe(1);
    daemon.dispose();
    // Both WS close handlers call this after removing their last client.
    // A close event already queued at disposal must remain harmless.
    daemon.checkAutoShutdown();
    daemon.checkAutoShutdown();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(61_000);
    expect(exits).toEqual([]);
    expect(releases).toEqual([]);
  });

  class FakeWatcher extends EventEmitter {
    closed = false;
    close(): void {
      this.closed = true;
    }
  }

  it("timers, the hooks watcher, and the wss are all released after dispose", async () => {
    // Mirrors the FileStore.dispose lesson (#151 flake): a dispose that leaves
    // a live timer/watcher/socket behind makes every suite that uses the
    // factory leak handles — and vitest only reports it as a hang much later.
    vi.useFakeTimers();
    let fake: FakeWatcher | undefined;
    const { daemon } = makeDaemon({
      watch: () => {
        fake = new FakeWatcher();
        return fake;
      },
      // Double opt-in so scheduleInstallHealthPing arms its 60s timer.
      env: { DEEPPAIRING_PING: "1", DEEPPAIRING_PING_URL: "http://127.0.0.1:9/ping" },
      heartbeatIntervalMs: 15,
    });
    daemon.startHeartbeat(0); // heartbeat interval
    daemon.startHooksWatcher(); // fs watcher
    daemon.scheduleInstallHealthPing(); // 60s ping timeout
    daemon.checkAutoShutdown(); // no sessions/clients → arms the 60s idle timer
    // heartbeat + ping + idle, plus #544's hooks-state stat poll.
    expect(vi.getTimerCount()).toBe(4);
    expect(fake).toBeDefined();

    let wssClosed = false;
    daemon.wss.on("close", () => {
      wssClosed = true;
    });

    daemon.dispose();

    // Every timer cleared — a no-op dispose leaves 3 live handles here.
    expect(vi.getTimerCount()).toBe(0);
    // The watcher was closed…
    expect(fake!.closed).toBe(true);
    // …and the WS server emitted 'close' (ws defers it a nextTick).
    await new Promise<void>((r) => process.nextTick(r));
    expect(wssClosed).toBe(true);
  });
});

describe("cleanup failure isolation", () => {
  it("flushes later sessions and removes discovery state when one session is conflicted", () => {
    const { daemon, tmpDir, logs } = makeDaemon();
    const failed = daemon.createSession("failed");
    const healthy = daemon.createSession("healthy");
    const failure = Object.assign(new Error("review conflict"), { code: "ESESSIONREVIEWCONFLICT" });
    vi.spyOn(failed, "forceFlush").mockImplementation(() => { throw failure; });
    const healthyFlush = vi.spyOn(healthy, "forceFlush");
    const daemonInfo = path.join(tmpDir, ".deeppairing", "daemon.json");
    daemon.writeDaemonInfo(45123);

    expect(() => daemon.cleanup()).not.toThrow();
    expect(healthyFlush).toHaveBeenCalledOnce();
    expect(fs.existsSync(daemonInfo)).toBe(false);
    expect(logs.some((line) => line.includes("failed") && line.includes("review conflict"))).toBe(true);
  });

  it("#425 review: cleanup never deletes ANOTHER daemon's daemon.json", () => {
    const { daemon, tmpDir } = makeDaemon();
    const daemonInfo = path.join(tmpDir, ".deeppairing", "daemon.json");
    daemon.writeDaemonInfo(45123);
    const mine = JSON.parse(fs.readFileSync(daemonInfo, "utf-8"));

    // The live daemon (a different process, or a later daemon in this same
    // process) has since overwritten the discovery file.
    for (const foreign of [
      { ...mine, pid: mine.pid + 1 },
      { ...mine, instanceId: "0".repeat(24) },
      { pid: mine.pid, port: 45124 }, // no instance id at all
    ]) {
      const bytes = JSON.stringify(foreign);
      fs.writeFileSync(daemonInfo, bytes);
      daemon.cleanup();
      expect(fs.readFileSync(daemonInfo, "utf-8")).toBe(bytes);
    }

    // Two daemons in one process (same pid): each removes only its own file.
    const other = makeDaemon({ projectRoot: tmpDir } as Partial<CreateDaemonDeps>);
    other.daemon.writeDaemonInfo(45125);
    daemon.cleanup();
    expect(JSON.parse(fs.readFileSync(daemonInfo, "utf-8")).port).toBe(45125);
    other.daemon.cleanup();
    expect(fs.existsSync(daemonInfo)).toBe(false);
    expect(mine).toMatchObject({ pid: process.pid, instanceId: expect.stringMatching(/^[0-9a-f]{24}$/) });
  });

  it("maps a frozen internal state read to an actionable conflict response", async () => {
    const { daemon, tmpDir, fx } = makeDaemon();
    const local = daemon.createSession("conflicted");
    local.createArtifact({
      id: "plan",
      type: "plan",
      title: "Plan",
      content: { steps: [{ title: "Old", status: "pending" }] },
    });
    local.forceFlush();
    const external = fx.track(new FileStore(tmpDir, "conflicted"));
    const changed = external.getArtifacts()[0]!;
    changed.content = { steps: [{ title: "New", status: "pending" }] };
    changed.version = 2;
    external.renameArtifact("plan", changed.title);
    external.forceFlush();
    local.updateArtifactStatus("plan", "approved", "ui_approve_button");
    expect(() => local.forceFlush()).toThrow(/changed content.*review verdict|review verdict.*changed content/i);

    const response = await daemon.app.request("/api/internal/sessions/conflicted/state", {
      headers: { Authorization: "Bearer test-token" },
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      code: ERROR_CODES.session_review_conflict,
      message: expect.stringMatching(/restart.*review/i),
    });

    const liveResponse = await daemon.app.request("/api/live-session/conflicted", {
      headers: { "X-Project-Hash": projectHashOf(tmpDir) },
    });
    expect(liveResponse.status).toBe(409);
    expect(await liveResponse.json()).toMatchObject({ code: ERROR_CODES.session_review_conflict });
  });

  it("returns 409 before an internal decision resolution becomes durable", async () => {
    const { daemon, tmpDir, fx } = makeDaemon();
    const local = daemon.createSession("decision-conflict");
    local.createArtifact({
      id: "decision-card",
      type: "decision",
      title: "Which cache?",
      content: { decisionId: "cache", question: "Which cache?", options: OPTS },
    });
    local.recordDecisionRequest({
      decisionId: "cache", artifactId: "decision-card", context: "Which cache?", options: OPTS,
    });
    local.forceFlush();

    const contentWriter = fx.track(new FileStore(tmpDir, "decision-conflict"));
    const changed = contentWriter.getArtifacts()[0]!;
    changed.content = { decisionId: "cache", question: "Which queue?", options: OPTS };
    changed.version = 2;
    contentWriter.renameArtifact("decision-card", changed.title);
    contentWriter.forceFlush();

    const response = await daemon.app.request("/api/internal/sessions/decision-conflict/decisions/cache/resolve", {
      method: "POST",
      headers: { Authorization: "Bearer test-token", "Content-Type": "application/json" },
      body: JSON.stringify({ optionId: "o1", reasoning: "Fits the old cache question" }),
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: ERROR_CODES.session_review_conflict });

    const recovered = fx.track(new FileStore(tmpDir, "decision-conflict"));
    expect(recovered.getArtifacts()[0]).toMatchObject({ status: "draft", version: 2 });
    expect(recovered.getDecisionResponse("cache")).toBeNull();
  });
});

describe("#152 / R4 — the auto-open and install-health-ping guard call sites", () => {
  it("DEEPPAIRING_NO_OPEN=1 suppresses the browser open; default env opens", async () => {
    const opened: string[] = [];
    const openBrowser = async (url: string) => {
      opened.push(url);
    };
    const suppressed = makeDaemon({ env: { DEEPPAIRING_NO_OPEN: "1" }, openBrowser });
    await suppressed.daemon.maybeAutoOpenBrowser(4001);
    expect(opened).toEqual([]);

    const open = makeDaemon({ env: {}, openBrowser });
    await open.daemon.maybeAutoOpenBrowser(4002);
    expect(opened).toEqual(["http://localhost:4002"]);
  });

  it("without the explicit double opt-in, the install-health ping is skipped (and says so)", () => {
    const { daemon, logs } = makeDaemon({ env: {} });
    daemon.scheduleInstallHealthPing();
    expect(logs.some((l) => l.includes("Install-health ping: skipped"))).toBe(true);
  });

  it("with DEEPPAIRING_PING=1 + URL the ping is scheduled (not skipped)", () => {
    const { daemon, logs } = makeDaemon({
      env: { DEEPPAIRING_PING: "1", DEEPPAIRING_PING_URL: "http://127.0.0.1:9/ping" },
    });
    daemon.scheduleInstallHealthPing(); // 60s unref'd timer; dispose() clears it
    expect(logs.some((l) => l.includes("Install-health ping: skipped"))).toBe(false);
  });
});

/**
 * Q2 — the broadcast tap persists a gate block.
 *
 * The daemon's `broadcast` is the one point every block passes through (the
 * same reason the metrics tap lives there), so it is where durability belongs.
 * Round 12's finding was that NOTHING persisted a real block: a 12s toast, an
 * in-memory browser store, and a metrics counter with no detail. These drive
 * the REAL factory's broadcast and read the file back off disk.
 */
describe("Q2 — createDaemon's broadcast tap writes the durable block log", () => {
  const BLOCK_EVENT = {
    type: "preflight_blocked",
    toolName: "present_code_change",
    source: "session",
    match: {
      concept: "global mutable state for config",
      proposal: "add a global mutable config singleton",
      reason: "it makes every test order-dependent",
      via: "concept",
    },
  };

  function readLog(tmpDir: string): Array<Record<string, unknown>> {
    const file = path.join(tmpDir, ".deeppairing", "preflight-blocks.json");
    if (!fs.existsSync(file)) return [];
    return JSON.parse(fs.readFileSync(file, "utf-8")).blocks;
  }

  it("persists a block broadcast with NO WebSocket client attached — the case that used to vanish", async () => {
    const { tmpDir, daemon } = makeDaemon();
    expect(daemon.getClientCount()).toBe(0);
    daemon.broadcast("session_alpha", BLOCK_EVENT);

    const blocks = readLog(tmpDir);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]!.concept).toBe("global mutable state for config");
    expect(blocks[0]!.sessionId).toBe("session_alpha");

    // ...and it's served straight back for a later page load.
    const res = await daemon.app.request("/api/preflight-blocks", {
      headers: { "X-Project-Hash": projectHashOf(tmpDir) },
    });
    expect(res.status).toBe(200);
    expect((await res.json()).blocks).toHaveLength(1);
  });

  it("DEMO sessions leave the project log untouched — the replay path is unchanged", () => {
    const { tmpDir, daemon } = makeDaemon();
    daemon.broadcast(`demo_${Date.now()}`, BLOCK_EVENT);
    expect(readLog(tmpDir)).toEqual([]);
  });

  it("ignores every other broadcast type (the tap sees them all)", () => {
    const { tmpDir, daemon } = makeDaemon();
    daemon.broadcast("session_alpha", { type: "artifact_created", artifact: { id: "a1" } });
    daemon.broadcast("session_alpha", { type: "comment_added", comment: { id: "c1" } });
    expect(readLog(tmpDir)).toEqual([]);
  });

  it("the internal sink broadcasts + persists a block routed from the MCP-server process", async () => {
    const { tmpDir, daemon } = makeDaemon();
    daemon.createSession("session_alpha");
    const res = await daemon.app.request("/api/internal/sessions/session_alpha/preflight-block", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer test-token",
        "X-Project-Hash": projectHashOf(tmpDir),
      },
      body: JSON.stringify(BLOCK_EVENT),
    });
    expect(res.status).toBe(200);
    expect(readLog(tmpDir)).toHaveLength(1);
  });

  it("the internal sink refuses anything that is not a preflight block (no arbitrary WS injection)", async () => {
    const { tmpDir, daemon } = makeDaemon();
    daemon.createSession("session_alpha");
    const res = await daemon.app.request("/api/internal/sessions/session_alpha/preflight-block", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer test-token",
        "X-Project-Hash": projectHashOf(tmpDir),
      },
      body: JSON.stringify({ type: "session_renamed", title: "pwned" }),
    });
    expect(res.status).toBe(400);
    expect(readLog(tmpDir)).toEqual([]);
  });
});

/**
 * #338 (F1) — through the REAL factory wiring: a frozen session's artifact
 * create/revise routes must refuse with the typed 409 and leave no receipt,
 * while an independent comment still lands.
 */
const checkpointPath = (root: string, sid: string, relFile: string) => path.join(
  root, ".deeppairing", "sessions", sid, "code-checkpoints",
  crypto.createHash("sha256").update(path.resolve(root, relFile)).digest("hex") + ".json",
);
const internal = (h: Harness, p: string, body?: unknown) => h.daemon.app.request(p, {
  method: "POST",
  headers: { Authorization: "Bearer test-token", "Content-Type": "application/json" },
  body: body === undefined ? undefined : JSON.stringify(body),
});

describe("#338 (F1) — frozen artifact receipts through the real factory", () => {

  /** Seed a code_change parent in the daemon's own store, then freeze that
   *  store by racing its approval against an external content rewrite. */
  function freezeSession(h: Harness, sid: string): FileStore {
    const local = h.daemon.createSession(sid);
    local.createArtifact({
      id: "parent", type: "code_change", title: "Swap the cache",
      content: { filePath: "src/app.ts", diff: "-a\n+b" },
    });
    // #338 (P2) — an unreported reviewed notice, a resolved-but-unacked
    // decision, an unacked comment, and a render failure, all durable pre-freeze.
    local.createArtifact({ id: "notice", type: "research", title: "Reviewed notice", content: {} });
    local.updateArtifactStatus("notice", "approved", "ui_approve_button");
    local.recordDecisionRequest({ decisionId: "d", artifactId: "notice", context: "Choose", options: OPTS });
    local.resolveDecision("d", "o1");
    local.addComment({ id: "c-seed", artifactId: "parent", content: "Seed", author: "human" });
    local.recordRenderFailure({ artifactId: "parent", visualId: "v1", error: "boom" });
    local.forceFlush();
    const external = h.fx.track(new FileStore(h.tmpDir, sid));
    const changed = external.getArtifacts()[0]!;
    changed.content = { filePath: "src/app.ts", diff: "-a\n+REWRITTEN" };
    changed.version = 2;
    external.renameArtifact("parent", changed.title);
    external.forceFlush();
    local.updateArtifactStatus("parent", "approved", "ui_approve_button");
    expect(() => local.forceFlush()).toThrow(/changed content.*review verdict|review verdict.*changed content/i);
    return local;
  }

  it("refuses artifact creation on a frozen session: typed 409, no artifact, no checkpoint receipt", async () => {
    const h = makeDaemon();
    freezeSession(h, "frozen");
    const hintPath = path.join(h.tmpDir, ".deeppairing", "last-code-change.json");
    const hintBefore = fs.readFileSync(hintPath, "utf8");

    const res = await internal(h, "/api/internal/sessions/frozen/artifacts", {
      id: "after", type: "code_change", title: "Another change",
      content: { filePath: "src/new.ts", diff: "+x" },
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: ERROR_CODES.session_review_conflict });
    expect(fs.existsSync(checkpointPath(h.tmpDir, "frozen", "src/new.ts"))).toBe(false);
    expect(fs.readFileSync(hintPath, "utf8")).toBe(hintBefore);
    const recovered = h.fx.track(new FileStore(h.tmpDir, "frozen"));
    expect(recovered.getArtifacts().map((a) => a.id).sort()).toEqual(["notice", "parent"]);
  });

  it("refuses a revision on a frozen session and leaves the parent untouched", async () => {
    const h = makeDaemon();
    freezeSession(h, "frozen");
    const artifactsPath = path.join(h.tmpDir, ".deeppairing", "sessions", "frozen", "artifacts.json");
    const before = fs.readFileSync(artifactsPath, "utf8");

    const v2 = await internal(h, "/api/internal/sessions/frozen/artifacts", {
      id: "v2", type: "code_change", title: "Swap the cache", parentId: "parent", version: 3,
      content: { filePath: "src/app.ts", diff: "-a\n+c" },
    });
    expect(v2.status).toBe(409);
    const flip = await internal(h, "/api/internal/sessions/frozen/artifacts/parent/status",
      { status: "superseded", reason: "agent_supersede" });
    expect(flip.status).toBe(409);
    expect(await flip.json()).toMatchObject({ code: ERROR_CODES.session_review_conflict });

    expect(fs.readFileSync(artifactsPath, "utf8")).toBe(before);
    expect(JSON.parse(fs.readFileSync(checkpointPath(h.tmpDir, "frozen", "src/app.ts"), "utf8")))
      .toMatchObject({ artifactId: "parent" });
    const recovered = h.fx.track(new FileStore(h.tmpDir, "frozen"));
    expect(recovered.getArtifacts()).toHaveLength(2);
    expect(recovered.getArtifacts().find((a) => a.id === "parent")).toMatchObject({ status: "draft", version: 2 });
  });

  it("P2 — refuses status-change and decision acknowledgements on a frozen session; disk keeps reporting both", async () => {
    const h = makeDaemon();
    freezeSession(h, "frozen");
    const dir = path.join(h.tmpDir, ".deeppairing", "sessions", "frozen");
    const before = Object.fromEntries(["artifacts.json", "decisions.json"].map((n) => [n, fs.readFileSync(path.join(dir, n), "utf8")]));

    const statusAck = await internal(h, "/api/internal/sessions/frozen/artifacts/status-changes/acknowledge", { ids: ["notice"] });
    expect(statusAck.status).toBe(409);
    expect(await statusAck.json()).toMatchObject({ code: ERROR_CODES.session_review_conflict });
    const decisionAck = await internal(h, "/api/internal/sessions/frozen/decisions/acknowledge", { ids: ["d"] });
    expect(decisionAck.status).toBe(409);
    expect(await decisionAck.json()).toMatchObject({ code: ERROR_CODES.session_review_conflict });

    const flushed = await internal(h, "/api/internal/sessions/frozen/flush");
    expect(flushed.status).toBe(409);
    for (const [n, text] of Object.entries(before)) expect(fs.readFileSync(path.join(dir, n), "utf8")).toBe(text);
    const recovered = h.fx.track(new FileStore(h.tmpDir, "frozen"));
    expect(recovered.getUnacknowledgedStatusChanges().map((a) => a.id)).toEqual(["notice"]);
    expect(recovered.getResolvedDecisions().map((d) => d.decisionId)).toEqual(["d"]);
  });

  it("P2 — comment and render-failure acknowledgements still land on a frozen session", async () => {
    const h = makeDaemon();
    freezeSession(h, "frozen");
    const commentAck = await internal(h, "/api/internal/sessions/frozen/comments/acknowledge", { ids: ["c-seed"] });
    expect(commentAck.status).toBe(200);
    const renderAck = await internal(h, "/api/internal/sessions/frozen/render-failures/acknowledge",
      { keys: [{ artifactId: "parent", visualId: "v1" }] });
    expect(renderAck.status).toBe(200);
    expect((await internal(h, "/api/internal/sessions/frozen/flush")).status).toBe(409);
    const recovered = h.fx.track(new FileStore(h.tmpDir, "frozen"));
    expect(recovered.getCommentsForArtifact("parent").find((c) => c.id === "c-seed")?.acknowledged).toBe(true);
    expect(recovered.getUnacknowledgedRenderFailures()).toEqual([]);
  });

  it("still persists an independent comment on a frozen session", async () => {
    const h = makeDaemon();
    freezeSession(h, "frozen");
    const res = await internal(h, "/api/internal/sessions/frozen/comments",
      { id: "c-after", artifactId: "parent", content: "Still heard", author: "human" });
    expect(res.status).toBe(200);
    // The forced flush still refuses (typed) but writes the comment lane through.
    const flushed = await internal(h, "/api/internal/sessions/frozen/flush");
    expect(flushed.status).toBe(409);
    const recovered = h.fx.track(new FileStore(h.tmpDir, "frozen"));
    expect(recovered.getCommentsForArtifact("parent").map((c) => c.id)).toContain("c-after");
  });

});

/**
 * #338 (F4) — the two daemon `onError` handlers replaced Hono's default (which
 * printed the stack) with a bare generic 500. Unexpected errors must now reach
 * the daemon log with route + stack while the wire body stays generic.
 */
describe("#338 (F4) — unexpected route errors are logged, responses stay generic", () => {
  it("logs an unexpected internal-route error and keeps the 500 body generic", async () => {
    const h = makeDaemon();
    const store = h.daemon.createSession("boom");
    // A REAL unexpected error, no mock: mutating a disposed store throws.
    store.dispose();
    const res = await internal(h, "/api/internal/sessions/boom/artifacts",
      { id: "x", type: "research", title: "t", content: {} });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Internal server error" });
    const line = h.logs.find((l) => l.includes("[route-error]"));
    expect(line).toBeDefined();
    expect(line).toContain("POST /api/internal/sessions/boom/artifacts");
    expect(line).toMatch(/disposed/);
  });

  it("logs an unexpected active-session-route error and keeps the 500 body generic", async () => {
    const h = makeDaemon();
    // Real fake: a genuine FileStore whose state read throws a plain Error.
    class ExplodingStore extends FileStore {
      override getFullState(): never { throw new Error("state read exploded: secret-detail-7"); }
    }
    h.daemon.sessions.set("boom", h.fx.track(new ExplodingStore(h.tmpDir, "boom")));
    const res = await h.daemon.app.request("/api/live-session/boom", {
      headers: { "X-Project-Hash": projectHashOf(h.tmpDir) },
    });
    expect(res.status).toBe(500);
    const body = await res.text();
    expect(JSON.parse(body)).toEqual({ error: "Internal server error" });
    expect(body).not.toContain("secret-detail-7");
    const line = h.logs.find((l) => l.includes("[route-error]"));
    expect(line).toContain("GET /api/live-session/boom");
    expect(line).toContain("secret-detail-7");
  });
});
