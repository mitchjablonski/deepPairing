import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { ConnectionAdapter, ConnectionRefusal } from "../../lib/connection-adapter";

/**
 * FakeAdapter — a controllable ConnectionAdapter we can push messages into
 * from tests. Follows the fakes-not-mocks preference: implements the full
 * real interface, just with in-memory triggers.
 */
class FakeAdapter implements ConnectionAdapter {
  messageHandler: ((data: any) => void) | null = null;
  connectHandler: (() => void) | null = null;
  disconnectHandler: (() => void) | null = null;
  connected = false;
  refreshUrlCalls = 0;
  switchedSessions: string[] = [];
  switchHandler: ((sessionId: string) => void) | null = null;

  connect() { this.connected = true; this.connectHandler?.(); }
  disconnect() { this.connected = false; this.disconnectHandler?.(); }
  onMessage(h: (data: any) => void) { this.messageHandler = h; }
  onConnect(h: () => void) { this.connectHandler = h; }
  onDisconnect(h: () => void) { this.disconnectHandler = h; }
  refreshUrl() { this.refreshUrlCalls++; }
  switchSession(sessionId: string) {
    this.switchedSessions.push(sessionId);
    this.switchHandler?.(sessionId);
  }

  fatalMismatchHandler: ((info: { liveProjectRoot?: string; liveHash: string }) => void) | null = null;
  onFatalMismatch(h: (info: { liveProjectRoot?: string; liveHash: string }) => void) { this.fatalMismatchHandler = h; }

  /** Test helper: deliver a message to the connection store. */
  emit(data: any) {
    this.messageHandler?.(data);
  }

  /** Test helper: simulate the adapter detecting a cross-project daemon (II3). */
  triggerFatalMismatch(info: { liveProjectRoot?: string; liveHash: string } = { liveHash: "other-hash" }) {
    this.fatalMismatchHandler?.(info);
  }

  refusalHandler: ((info: ConnectionRefusal) => void) | null = null;
  retryAfterRefusalCalls = 0;
  onConnectionRefused(h: (info: ConnectionRefusal) => void) { this.refusalHandler = h; }
  retryAfterRefusal() { this.retryAfterRefusalCalls++; }

  /** Test helper: simulate the daemon refusing the initial snapshot. */
  triggerConnectionRefused(info: ConnectionRefusal) {
    this.refusalHandler?.(info);
  }
}

let activeAdapter: FakeAdapter;
let resetAdapterFactory: (() => void) | null = null;

// Import AFTER the seam is installed so the store uses the fresh fake adapter
let useConnectionStore: typeof import("../connection").useConnectionStore;
let useArtifactStore: typeof import("../artifact").useArtifactStore;

beforeEach(async () => {
  activeAdapter = new FakeAdapter();
  // Reset module cache so each test re-imports a clean store
  vi.resetModules();
  const { setAdapterFactoryForTests } = await import("../../lib/connection-adapter");
  setAdapterFactoryForTests(() => activeAdapter);
  resetAdapterFactory = () => setAdapterFactoryForTests(null);
  const connMod = await import("../connection");
  const artMod = await import("../artifact");
  useConnectionStore = connMod.useConnectionStore;
  useArtifactStore = artMod.useArtifactStore;
  useArtifactStore.getState().reset();
  vi.stubGlobal("Notification", undefined);
});

afterEach(() => {
  resetAdapterFactory?.();
  resetAdapterFactory = null;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("refreshes the displayed worker label when only the catalog label changes (#837)", async () => {
  const { sessionLabelOf } = await import("../../lib/sessionLabel");
  const session = { sessionId: "worker-a", title: "Review auth flow", project: "App", artifactCount: 1 };
  const fetcher = vi.fn()
    .mockResolvedValueOnce(Response.json({ sessions: [session] }))
    .mockResolvedValueOnce(Response.json({ sessions: [{ ...session, label: "Reviewer" }] }));
  vi.stubGlobal("fetch", fetcher);

  expect(await useConnectionStore.getState().refreshSessions()).toBe(true);
  expect(sessionLabelOf(useConnectionStore.getState().activeSessions[0]!, 0)).toBe("Review auth flow");
  expect(await useConnectionStore.getState().refreshSessions()).toBe(true);
  expect(sessionLabelOf(useConnectionStore.getState().activeSessions[0]!, 0)).toBe("Reviewer");
});

describe("active session catalog comment warnings", () => {
  const sibling = { sessionId: "B", title: "Sibling", project: "Example", artifactCount: 1 };

  it("publishes warning and recovery when only the comment save flag changes", async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(Response.json({ sessions: [sibling] }))
      .mockResolvedValueOnce(Response.json({ sessions: [{ ...sibling, commentsUnsaved: true }] }))
      .mockResolvedValueOnce(Response.json({ sessions: [sibling] }));
    vi.stubGlobal("fetch", fetcher);

    expect(await useConnectionStore.getState().refreshSessions()).toBe(true);
    expect(useConnectionStore.getState().activeSessions).toEqual([sibling]);
    expect(await useConnectionStore.getState().refreshSessions()).toBe(true);
    expect(useConnectionStore.getState().activeSessions).toEqual([{ ...sibling, commentsUnsaved: true }]);
    expect(await useConnectionStore.getState().refreshSessions()).toBe(true);
    expect(useConnectionStore.getState().activeSessions).toEqual([sibling]);
  });

  it("keeps the newer valid catalog when an earlier request completes later", async () => {
    const older = deferredResponse();
    const newer = deferredResponse();
    vi.stubGlobal("fetch", vi.fn()
      .mockReturnValueOnce(older.promise)
      .mockReturnValueOnce(newer.promise));
    const first = useConnectionStore.getState().refreshSessions();
    const second = useConnectionStore.getState().refreshSessions();
    newer.resolve(Response.json({ sessions: [sibling] }));
    expect(await second).toBe(true);

    older.resolve(Response.json({ sessions: [{ ...sibling, commentsUnsaved: true }] }));
    // The owner-routing guard may use the valid catalog that already beat this response.
    expect(await first).toBe(true);
    expect(useConnectionStore.getState().activeSessions).toEqual([sibling]);
  });

  it("drops old-project warnings and in-flight catalog responses on rebind", async () => {
    useConnectionStore.getState().connect("A");
    useConnectionStore.setState({
      projectRoot: "/old", projectHash: "old", daemonStartedAt: "old",
      activeSessions: [{ ...sibling, commentsUnsaved: true }],
    });
    const older = deferredResponse();
    vi.stubGlobal("fetch", vi.fn((url: RequestInfo | URL) =>
      String(url).includes("/api/active-sessions") ? older.promise : Promise.resolve(Response.json({}))));
    const first = useConnectionStore.getState().refreshSessions();

    activeAdapter.emit({
      type: "connected", projectRoot: "/new", projectHash: "new", daemonStartedAt: "new",
      state: { sessionId: "A", artifacts: [], comments: [], requests: [], decisions: [] },
    });
    await flush();
    expect(useConnectionStore.getState().projectRoot).toBe("/new");
    expect(useConnectionStore.getState().activeSessions[0]?.commentsUnsaved).toBeUndefined();

    older.resolve(Response.json({ sessions: [{ ...sibling, commentsUnsaved: true }] }));
    expect(await first).toBe(false);
    expect(useConnectionStore.getState().activeSessions[0]?.commentsUnsaved).toBeUndefined();
  });
});

describe("#712 applied Companion snapshot acknowledgement", () => {
  const snapshot = (sessionId = "A") => ({ sessionId, artifacts: [], comments: [], requests: [], decisions: [] });
  it("acknowledges the exact nonce only after installing a complete live snapshot", async () => {
    let hydratedAtAck = false;
    const fetcher = vi.fn((url: string) => {
      if (String(url).includes("/api/companion-presence/")) hydratedAtAck = useConnectionStore.getState().hydrated;
      return Promise.resolve(new Response("{}"));
    });
    vi.stubGlobal("fetch", fetcher);
    useConnectionStore.getState().connect("A");
    activeAdapter.emit({ type: "connected", projectRoot: "/p", projectHash: "hash", state: snapshot(), companionPresenceNonce: "nonce-a" });
    await flush();
    const calls = fetcher.mock.calls.filter(([url]) => String(url).includes("/api/companion-presence/"));
    expect(calls).toHaveLength(1);
    expect(calls[0]![0]).toContain("/api/companion-presence/A/hydrated");
    expect(hydratedAtAck).toBe(true);
  });

  it("never acknowledges incomplete, sibling, obsolete, replayed or old-bundle frames", async () => {
    const fetcher = vi.fn((_url: string) => Promise.resolve(new Response("{}")));
    vi.stubGlobal("fetch", fetcher);
    useConnectionStore.getState().connect("A");
    activeAdapter.emit({ type: "connected", state: { sessionId: "A", artifacts: [] }, companionPresenceNonce: "partial" });
    await flush();
    activeAdapter.emit({ type: "connected", state: snapshot("B"), companionPresenceNonce: "sibling" });
    await flush();
    activeAdapter.emit({ type: "connected", state: snapshot(), companionPresenceNonce: "obsolete" });
    activeAdapter.disconnect();
    await flush();
    activeAdapter.connect();
    const { useReplayStore } = await import("../replay");
    useReplayStore.setState({ active: true });
    activeAdapter.emit({ type: "connected", state: snapshot(), companionPresenceNonce: "replay" });
    await flush();
    useReplayStore.setState({ active: false });
    activeAdapter.emit({ type: "connected", state: snapshot() });
    await flush();
    expect(fetcher.mock.calls.some((args) => String(args[0]).includes("/api/companion-presence/"))).toBe(false);
  });
});

describe("semantic session transitions across transport reconnects", () => {
  it("keeps an in-flight same-session navigation current across a transport reconnect", async () => {
    const { beginSessionTransition, isCurrentSessionTransition } = await import("../../lib/session-transition");
    useConnectionStore.getState().connect("A");
    const navigation = beginSessionTransition("A");

    // The concrete adapter pair used by refreshUrl after learning projectHash.
    activeAdapter.disconnect();
    activeAdapter.connect();

    expect(isCurrentSessionTransition(navigation)).toBe(true);
  });

  it("still invalidates stale work on a genuine session switch or explicit teardown", async () => {
    const { beginSessionTransition, isCurrentSessionTransition } = await import("../../lib/session-transition");
    useConnectionStore.getState().connect("A");
    const beforeSwitch = beginSessionTransition("A");
    useConnectionStore.getState().switchSession("B");
    expect(isCurrentSessionTransition(beforeSwitch)).toBe(false);

    const beforeTeardown = beginSessionTransition("B");
    useConnectionStore.getState().disconnect();
    expect(isCurrentSessionTransition(beforeTeardown)).toBe(false);
  });

  it("completes a selected switch after the current transport drops", async () => {
    useConnectionStore.getState().connect("A");
    activeAdapter.emit({ type: "connected", state: { sessionId: "A", artifacts: [], comments: [], requests: [], decisions: [] } });
    await flush();

    useConnectionStore.getState().switchSession("B");
    activeAdapter.disconnect();
    await vi.waitFor(() => expect(activeAdapter.switchedSessions).toEqual(["B"]));
    expect(useConnectionStore.getState().sessionId).toBe("B");
  });

  it("cancels a queued switch on a newer navigation or explicit teardown", async () => {
    useConnectionStore.getState().connect("A");
    useConnectionStore.getState().switchSession("B");
    useConnectionStore.getState().switchSession("A");
    await vi.waitFor(() => expect(activeAdapter.switchedSessions).toEqual(["A"]));

    activeAdapter.switchedSessions.length = 0;
    useConnectionStore.getState().switchSession("B");
    useConnectionStore.getState().disconnect();
    await flush();
    expect(activeAdapter.switchedSessions).toEqual([]);
  });

  it("resets before switching so synchronous hydration is retained", async () => {
    useConnectionStore.getState().connect("A");
    useArtifactStore.getState().addArtifact({ id: "old", sessionId: "A", type: "research", version: 1, parentId: null, title: "old", status: "draft", content: {}, agentReasoning: null, createdAt: "now", updatedAt: "now" } as any);
    activeAdapter.switchHandler = (sessionId) => activeAdapter.emit({
      type: "connected",
      state: { sessionId, artifacts: [{ id: "fresh", sessionId, type: "research", version: 1, parentId: null, title: "fresh", status: "draft", content: {}, agentReasoning: null, createdAt: "now", updatedAt: "now" }], comments: [], requests: [], decisions: [] },
    });

    useConnectionStore.getState().switchSession("B");
    await vi.waitFor(() => expect(useArtifactStore.getState().artifacts.map((a) => a.id)).toEqual(["fresh"]));
    expect(activeAdapter.switchedSessions).toEqual(["B"]);
  });
});

/** Give the dynamic import("./artifact") inside handleMessage a tick to resolve. */
async function flush() {
  // The store does an ESM dynamic import per message; microtasks + a macrotask
  // cover the chain on all supported platforms.
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
}

function deferredResponse() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>((r) => { resolve = r; });
  return { promise, resolve };
}

describe("connection store — handleMessage dispatch", () => {
  it("#569 — plan_progress_updated replaces a SPEC in place, so task statuses land", async () => {
    useConnectionStore.getState().connect();
    const spec = {
      id: "spec_1", sessionId: "sess_569", type: "spec", version: 1, parentId: null,
      title: "Brief", status: "approved", agentReasoning: null,
      createdAt: "2026-10-23T10:00:00.000Z", updatedAt: "2026-10-23T10:00:00.000Z",
      content: { objective: "o", requirements: [], tasks: [{ description: "t0" }, { description: "t1" }] },
    };
    activeAdapter.emit({
      type: "connected", projectRoot: "/p",
      state: { sessionId: "sess_569", artifacts: [spec], comments: [], requests: [], decisions: [] },
    });
    await flush();
    activeAdapter.emit({
      type: "plan_progress_updated",
      artifact: {
        ...spec,
        updatedAt: "2026-10-23T10:05:00.000Z",
        content: { ...spec.content, tasks: [{ description: "t0", status: "done" }, { description: "t1", status: "in_progress", statusNote: "half" }] },
      },
    });
    await flush();
    const arts = useArtifactStore.getState().artifacts;
    expect(arts).toHaveLength(1);
    const tasks = (arts[0]!.content as any).tasks;
    expect(tasks[0].status).toBe("done");
    expect(tasks[1]).toMatchObject({ status: "in_progress", statusNote: "half" });
  });

  it("#571 slice 2 — the governing brief follows live WS progress and a supersede to v2", async () => {
    const { selectGoverningBrief } = await import("../../lib/governingBrief");
    useConnectionStore.getState().connect();
    const spec = {
      id: "spec_g1", sessionId: "sess_571", type: "spec", version: 1, parentId: null,
      title: "Brief", status: "approved", agentReasoning: null,
      statusHistory: [{ status: "approved", at: "2026-10-23T10:01:00.000Z" }],
      createdAt: "2026-10-23T10:00:00.000Z", updatedAt: "2026-10-23T10:01:00.000Z",
      content: { objective: "o", context: "Risk class: low-risk\nReview: packet", requirements: [], edgePaths: [{ id: "wake", path: "p", risk: "r" }],
        tasks: [{ description: "t0", status: "pending" }, { description: "t1", status: "pending" }] },
    };
    activeAdapter.emit({
      type: "connected", projectRoot: "/p",
      state: { sessionId: "sess_571", artifacts: [spec], comments: [], requests: [], decisions: [] },
    });
    await flush();
    const brief = () => selectGoverningBrief(useArtifactStore.getState().artifacts);
    expect(brief()).toMatchObject({ id: "spec_g1", tasks: { done: 0, total: 2 }, edgePathCount: 1 });

    activeAdapter.emit({
      type: "plan_progress_updated",
      artifact: { ...spec, content: { ...spec.content, tasks: [{ description: "t0", status: "done" }, { description: "t1", status: "in_progress" }] } },
    });
    await flush();
    expect(brief()?.tasks).toMatchObject({ done: 1, total: 2 });

    // revise_artifact: the successor arrives, then the parent flips to superseded.
    activeAdapter.emit({
      type: "artifact_created",
      artifact: { ...spec, id: "spec_g2", version: 2, parentId: "spec_g1", status: "draft", statusHistory: [],
        createdAt: "2026-10-23T10:10:00.000Z", updatedAt: "2026-10-23T10:10:00.000Z" },
    });
    activeAdapter.emit({ type: "artifact_updated", artifactId: "spec_g1", status: "superseded" });
    await flush();
    expect(brief()).toMatchObject({ id: "spec_g2", version: 2, awaitingApproval: true });
  });

  it("C5 — hydrated flips true on the first `connected` payload", async () => {
    expect(useConnectionStore.getState().hydrated).toBe(false);
    useConnectionStore.getState().connect();
    activeAdapter.emit({ type: "connected", projectRoot: "/p", state: { sessionId: "s", artifacts: [], comments: [], requests: [], decisions: [] } });
    await flush();
    expect(useConnectionStore.getState().hydrated).toBe(true);
  });

  it("hydrates artifact store on `connected` with state", async () => {
    useConnectionStore.getState().connect();
    activeAdapter.emit({
      type: "connected",
      projectRoot: "/home/mitch/proj",
      state: {
        sessionId: "sess_1",
        requests: [], decisions: [],
        autonomyLevel: "balanced",
        artifacts: [
          { id: "a1", sessionId: "sess_1", type: "research", version: 1, parentId: null,
            title: "A", status: "draft", content: {}, agentReasoning: null,
            createdAt: "2026-04-16T10:00:00.000Z", updatedAt: "2026-04-16T10:00:00.000Z" },
        ],
        comments: [
          { id: "c1", sessionId: "sess_1", target: { artifactId: "a1" }, parentCommentId: null,
            author: "human", content: "hi", acknowledged: false,
            createdAt: "2026-04-16T10:01:00.000Z" },
        ],
      },
    });
    await flush();

    const conn = useConnectionStore.getState();
    expect(conn.sessionId).toBe("sess_1");
    expect(conn.projectRoot).toBe("/home/mitch/proj");
    expect(conn.autonomyLevel).toBe("balanced");

    const art = useArtifactStore.getState();
    expect(art.artifacts).toHaveLength(1);
    expect(art.artifacts[0]!.id).toBe("a1");
    expect(art.comments["a1"]).toHaveLength(1);
  });

  it("HH1 — calls adapter.refreshUrl after `connected` arrives so the WS rebuilds with projectHash", async () => {
    // Pre-HH1 the URL was built once at construction (before
    // projectHash was known) and never updated. Every long-lived UI
    // session silently used the daemon's back-compat path and the
    // GG2 defense-in-depth never engaged. The connection store now
    // calls adapter.refreshUrl after `connected` so the next WS
    // upgrade carries the hash.
    useConnectionStore.getState().connect();
    expect(activeAdapter.refreshUrlCalls).toBe(0);
    activeAdapter.emit({
      type: "connected",
      projectRoot: "/home/mitch/proj",
      projectHash: "abcd1234",
      state: { sessionId: "sess_hh1", autonomyLevel: "balanced", artifacts: [], comments: [], requests: [], decisions: [] },
    });
    await flush();
    expect(activeAdapter.refreshUrlCalls).toBe(1);
    expect(useConnectionStore.getState().projectHash).toBe("abcd1234");
  });

  it("resets before hydrating so reconnect doesn't duplicate artifacts", async () => {
    // Seed the store as if a prior connect happened
    useArtifactStore.getState().addArtifact({
      id: "stale", sessionId: "sess_old", type: "research", version: 1, parentId: null,
      title: "Stale", status: "draft", content: {}, agentReasoning: null,
      createdAt: "2026-04-16T09:00:00.000Z", updatedAt: "2026-04-16T09:00:00.000Z",
    });

    useConnectionStore.getState().connect();
    activeAdapter.emit({
      type: "connected",
      state: {
        sessionId: "sess_fresh",
        comments: [], requests: [], decisions: [],
        autonomyLevel: "supervised",
        artifacts: [
          { id: "fresh", sessionId: "sess_fresh", type: "research", version: 1, parentId: null,
            title: "Fresh", status: "draft", content: {}, agentReasoning: null,
            createdAt: "2026-04-16T10:00:00.000Z", updatedAt: "2026-04-16T10:00:00.000Z" },
        ],
      },
    });
    await flush();

    const art = useArtifactStore.getState();
    expect(art.artifacts.map((a) => a.id)).toEqual(["fresh"]);
  });

  it("appends artifacts on `artifact_created`", async () => {
    useConnectionStore.getState().connect();
    activeAdapter.emit({
      type: "artifact_created",
      artifact: {
        id: "a1", sessionId: "s1", type: "plan", version: 1, parentId: null,
        title: "New plan", status: "draft", content: {}, agentReasoning: null,
        createdAt: "2026-04-16T10:00:00.000Z", updatedAt: "2026-04-16T10:00:00.000Z",
      },
    });
    await flush();
    expect(useArtifactStore.getState().artifacts).toHaveLength(1);
  });

  it("updates status on `artifact_updated`", async () => {
    useArtifactStore.getState().addArtifact({
      id: "a1", sessionId: "s1", type: "research", version: 1, parentId: null,
      title: "A", status: "draft", content: {}, agentReasoning: null,
      createdAt: "2026-04-16T10:00:00.000Z", updatedAt: "2026-04-16T10:00:00.000Z",
    });

    useConnectionStore.getState().connect();
    activeAdapter.emit({ type: "artifact_updated", artifactId: "a1", status: "approved" });
    await flush();

    expect(useArtifactStore.getState().artifacts[0]!.status).toBe("approved");
  });

  it("appends comments on `comment_added`", async () => {
    useConnectionStore.getState().connect();
    activeAdapter.emit({
      type: "comment_added",
      comment: {
        id: "c1", sessionId: "s1", target: { artifactId: "a1" }, parentCommentId: null,
        author: "agent", content: "reply", acknowledged: true,
        createdAt: "2026-04-16T10:00:00.000Z",
      },
    });
    await flush();
    expect(useArtifactStore.getState().comments["a1"]).toHaveLength(1);
  });

  it("upserts (not duplicates) an existing comment on `comment_updated`", async () => {
    useConnectionStore.getState().connect();
    activeAdapter.emit({
      type: "comment_added",
      comment: {
        id: "q1", sessionId: "s1", target: { artifactId: "a1" }, parentCommentId: null,
        author: "human", content: "why?", acknowledged: false, intent: "question",
        createdAt: "2026-04-16T10:00:00.000Z",
      },
    });
    await flush();

    activeAdapter.emit({
      type: "comment_updated",
      comment: {
        id: "q1", sessionId: "s1", target: { artifactId: "a1" }, parentCommentId: null,
        author: "human", content: "why?", acknowledged: false, intent: "question",
        humanResolvedAt: "2026-04-16T11:00:00.000Z",
        createdAt: "2026-04-16T10:00:00.000Z",
      },
    });
    await flush();

    const list = useArtifactStore.getState().comments["a1"];
    expect(list).toHaveLength(1); // upsert, not append
    expect((list![0] as any).humanResolvedAt).toBe("2026-04-16T11:00:00.000Z");
  });

  it("renames artifact on `artifact_renamed`", async () => {
    useArtifactStore.getState().addArtifact({
      id: "a1", sessionId: "s1", type: "research", version: 1, parentId: null,
      title: "Old title", status: "draft", content: {}, agentReasoning: null,
      createdAt: "2026-04-16T10:00:00.000Z", updatedAt: "2026-04-16T10:00:00.000Z",
    });

    useConnectionStore.getState().connect();
    activeAdapter.emit({ type: "artifact_renamed", artifactId: "a1", title: "New title" });
    await flush();

    expect(useArtifactStore.getState().artifacts[0]!.title).toBe("New title");
  });

  it("#424 review — an `artifact_renamed` broadcast survives an older local rename failing afterwards", async () => {
    useArtifactStore.getState().addArtifact({
      id: "a1", sessionId: "s1", type: "research", version: 1, parentId: null,
      title: "Original", status: "draft", content: {}, agentReasoning: null,
      createdAt: "2026-04-16T10:00:00.000Z", updatedAt: "2026-04-16T10:00:00.000Z",
    });
    const pending = deferredResponse();
    vi.stubGlobal("fetch", vi.fn(() => pending.promise));
    const renaming = useArtifactStore.getState().renameArtifact("a1", "Mine");

    useConnectionStore.getState().connect();
    activeAdapter.emit({ type: "artifact_renamed", artifactId: "a1", title: "Theirs" });
    await flush();
    pending.resolve(new Response(JSON.stringify({ error: "boom" }), { status: 500, headers: { "Content-Type": "application/json" } }));
    await expect(renaming).rejects.toBeTruthy();

    expect(useArtifactStore.getState().artifacts[0]!.title).toBe("Theirs");
    vi.unstubAllGlobals();
  });

  it("updates autonomyLevel on `preference_changed`", async () => {
    useConnectionStore.getState().connect();
    activeAdapter.emit({ type: "preference_changed", autonomyLevel: "autonomous" });
    await flush();
    expect(useConnectionStore.getState().autonomyLevel).toBe("autonomous");
  });

  it("flips artifact status to approved on `decision_resolved`", async () => {
    useArtifactStore.getState().addArtifact({
      id: "a1", sessionId: "s1", type: "decision", version: 1, parentId: null,
      title: "Which pattern?", status: "draft", content: {}, agentReasoning: null,
      createdAt: "2026-04-16T10:00:00.000Z", updatedAt: "2026-04-16T10:00:00.000Z",
    });

    useConnectionStore.getState().connect();
    activeAdapter.emit({ type: "decision_resolved", artifactId: "a1", decisionId: "dec_1", optionId: "opt_x", reasoning: "why" });
    await flush();

    expect(useArtifactStore.getState().artifacts[0]!.status).toBe("approved");
    // Bug3 — a cross-tab resolve records the choice so a remount opens resolved.
    expect(useArtifactStore.getState().resolvedDecisions["dec_1"]).toMatchObject({ optionId: "opt_x", reasoning: "why" });
  });

  it("Bug3 — hydrate seeds resolvedDecisions from data.state.decisions so a resolved decision survives a cold reload", async () => {
    useConnectionStore.getState().connect();
    activeAdapter.emit({
      type: "connected",
      projectRoot: "/p",
      state: {
        sessionId: "sess_r",
        requests: [],
        artifacts: [
          { id: "art_dec", sessionId: "sess_r", type: "decision", version: 1, parentId: null,
            title: "Which cache?", status: "approved", content: { decisionId: "dec_r", context: "c", options: [] },
            agentReasoning: null, createdAt: "2026-04-16T10:00:00.000Z", updatedAt: "2026-04-16T10:00:00.000Z" },
        ],
        comments: [],
        // The persisted DecisionRecord carries the human's response + resolvedAt
        // even before the agent has drained (acknowledged) it.
        decisions: [
          { decisionId: "dec_r", artifactId: "art_dec", acknowledged: false,
            response: { optionId: "o2", reasoning: "cheapest" },
            resolvedAt: "2026-04-16T10:05:00.000Z" },
        ],
      },
    });
    await flush();

    const resolved = useArtifactStore.getState().resolvedDecisions["dec_r"];
    expect(resolved).toMatchObject({
      optionId: "o2",
      reasoning: "cheapest",
      resolvedAt: "2026-04-16T10:05:00.000Z",
    });
  });

  describe("pair-tempo events (O7)", () => {
    it("pushes a 'preflight-block' hero toast on `preflight_blocked`", async () => {
      const { useToastStore } = await import("../toast");
      useToastStore.getState().dismissAll();

      useConnectionStore.getState().connect();
      activeAdapter.emit({
        type: "preflight_blocked",
        toolName: "present_options",
        source: "team",
        match: {
          concept: "global state",
          proposal: "add a global config store",
          reason: "breaks testability",
          via: "avoid",
          addedBy: "alex",
        },
      });
      await flush();

      const toasts = useToastStore.getState().toasts;
      expect(toasts).toHaveLength(1);
      expect(toasts[0]!.kind).toBe("preflight-block");
      expect(toasts[0]!.hero?.source).toBe("team");
      expect(toasts[0]!.hero?.concept).toBe("global state");
      expect(toasts[0]!.hero?.addedBy).toBe("alex");
    });

    it("#544 — a hook ask lands as a hook hero toast and a gate-log entry naming the stance, reason, tool and target", async () => {
      const { useToastStore } = await import("../toast");
      const { usePreflightBlockStore } = await import("../preflightBlocks");
      const { usePreferencesStore } = await import("../preferences");
      const { useAnnounceStore } = await import("../announce");
      useToastStore.getState().dismissAll();
      usePreflightBlockStore.getState().clear();
      usePreferencesStore.setState({ nextUpBar: false });
      useConnectionStore.getState().connect();
      const event = {
        type: "preflight_blocked", lane: "hook", decision: "ask", toolName: "Write", targetPath: "src/config.ts",
        source: "session", blockId: "blk_hf_1", at: "2026-10-16T12:00:00.000Z", eligible: false, ineligibleReason: "hook_ask",
        match: { concept: "global mutable state", reason: "Keep configuration explicit", via: "surface" },
      };
      activeAdapter.emit(event);
      activeAdapter.emit({ ...event }); // a watcher re-read is one moment
      // The hook path loads its copy/announcer modules on first use.
      await vi.waitFor(() => expect(useToastStore.getState().toasts.length).toBeGreaterThan(0));
      await flush();
      const toasts = useToastStore.getState().toasts.filter((t) => t.kind === "preflight-block");
      expect(toasts).toHaveLength(1);
      expect(toasts[0]!.title).toBe("Claude Code is asking to write `src/config.ts`");
      expect(toasts[0]!.quiet).toBeUndefined(); // bar off: the toast's own alert speaks
      expect(toasts[0]!.ttl).toBe(30000);
      expect(toasts[0]!.hero).toMatchObject({
        lane: "hook", decision: "ask", toolName: "Write", targetPath: "src/config.ts",
        concept: "global mutable state", reason: "Keep configuration explicit", blockId: "blk_hf_1", eligible: false,
      });
      expect(usePreflightBlockStore.getState().blocks).toHaveLength(1);
      expect(usePreflightBlockStore.getState().blocks[0]).toMatchObject({
        serverId: "blk_hf_1", lane: "hook", decision: "ask", toolName: "Write", targetPath: "src/config.ts",
        concept: "global mutable state", reason: "Keep configuration explicit",
      });
      expect(useAnnounceStore.getState().seq).toBe(0);
    });

    it("#553 — a worker subagent's strict-stop deny carries its agent type to the toast and the gate log", async () => {
      const { useToastStore } = await import("../toast");
      const { usePreflightBlockStore } = await import("../preflightBlocks");
      const { usePreferencesStore } = await import("../preferences");
      useToastStore.getState().dismissAll();
      usePreflightBlockStore.getState().clear();
      usePreferencesStore.setState({ nextUpBar: false });
      useConnectionStore.getState().connect();
      activeAdapter.emit({
        type: "preflight_blocked", lane: "hook", decision: "deny", toolName: "Write", targetPath: "src/worker.ts",
        source: "session", blockId: "blk_hf_sub1", at: "2026-10-17T12:00:00.000Z", eligible: false, ineligibleReason: "hook_deny",
        agentId: "agent-7f3a", agentType: "general-purpose",
        match: { concept: "global mutable state", reason: "Keep configuration explicit", via: "surface" },
      });
      await vi.waitFor(() => expect(useToastStore.getState().toasts.length).toBeGreaterThan(0));
      await flush();
      const toast = useToastStore.getState().toasts.find((t) => t.kind === "preflight-block")!;
      expect(toast.title).toBe("Claude Code stopped a write to `src/worker.ts` by the general-purpose subagent");
      expect(toast.hero).toMatchObject({ lane: "hook", decision: "deny", agentId: "agent-7f3a", agentType: "general-purpose" });
      expect(usePreflightBlockStore.getState().blocks[0]).toMatchObject({ serverId: "blk_hf_sub1", agentId: "agent-7f3a", agentType: "general-purpose" });
    });

    it("#544 — with the next-up bar on, the one announcer speaks the ask and the toast stays quiet", async () => {
      const { useToastStore } = await import("../toast");
      const { usePreferencesStore } = await import("../preferences");
      const { useAnnounceStore } = await import("../announce");
      useToastStore.getState().dismissAll();
      usePreferencesStore.setState({ nextUpBar: true });
      useConnectionStore.getState().connect();
      activeAdapter.emit({
        type: "preflight_blocked", lane: "hook", decision: "ask", toolName: "Edit", targetPath: ".claude/settings.json",
        source: "session", guardrail: "deeppairing-state", blockId: "blk_hf_2",
        match: { concept: "deepPairing's own state", reason: "It guards deepPairing's prompts.", via: "surface" },
      });
      await vi.waitFor(() => expect(useToastStore.getState().toasts.length).toBeGreaterThan(0));
      const toast = useToastStore.getState().toasts.find((t) => t.kind === "preflight-block")!;
      expect(toast.quiet).toBe(true);
      expect(toast.hero?.guardrail).toBe("deeppairing-state");
      expect(useAnnounceStore.getState().message).toBe(
        "Claude Code is asking to edit .claude/settings.json. This file is on deepPairing's guarded list: deepPairing's own state. It guards deepPairing's prompts. The terminal prompt won't show this.",
      );
      usePreferencesStore.setState({ nextUpBar: false });
    });

    it("#168 — dedupes the hero toast: a replayed/re-delivered block does NOT re-fire it", async () => {
      const { useToastStore } = await import("../toast");
      useToastStore.getState().dismissAll();
      useConnectionStore.getState().connect();

      const block = {
        type: "preflight_blocked",
        toolName: "present_findings",
        source: "session",
        match: { concept: "global mutable state for config", proposal: "Add a global mutable state singleton to hold config", reason: "broke testability", via: "concept" },
      };
      // Live delivery (t+5s), then the daemon's reconnect REPLAY of the same block.
      activeAdapter.emit(block);
      activeAdapter.emit({ ...block, replayed: true });
      await flush();

      expect(useToastStore.getState().toasts.filter((t) => t.kind === "preflight-block")).toHaveLength(1);

      // A genuinely DIFFERENT block is NOT suppressed by the dedupe.
      activeAdapter.emit({ ...block, match: { ...block.match, concept: "singleton service locator", proposal: "add a service-locator singleton" } });
      await flush();
      expect(useToastStore.getState().toasts.filter((t) => t.kind === "preflight-block")).toHaveLength(2);
    });

    it("#169 — ALSO persists the block into the PreflightBlockLog store (survives the 12s toast)", async () => {
      const { usePreflightBlockStore } = await import("../preflightBlocks");
      usePreflightBlockStore.getState().clear();

      useConnectionStore.getState().connect();
      activeAdapter.emit({
        type: "preflight_blocked",
        toolName: "present_options",
        source: "session",
        match: {
          concept: "redis for caching",
          proposal: "add a redis cache",
          reason: "wrong question, not wrong options",
          via: "concept",
          rejectedAt: "2026-04-16T10:00:00.000Z",
        },
      });
      await flush();

      const blocks = usePreflightBlockStore.getState().blocks;
      expect(blocks).toHaveLength(1);
      expect(blocks[0]!.source).toBe("session");
      expect(blocks[0]!.concept).toBe("redis for caching");
      expect(blocks[0]!.reason).toBe("wrong question, not wrong options");
      expect(blocks[0]!.via).toBe("concept");
      expect(blocks[0]!.rejectedAt).toBe("2026-04-16T10:00:00.000Z");
      // The record carries a client id + timestamp so the log can key + sort it.
      expect(typeof blocks[0]!.id).toBe("string");
      expect(typeof blocks[0]!.at).toBe("string");
    });

    it("#470 — an eligible block carries its durable id and eligibility onto the hero toast and the log record", async () => {
      const { useToastStore } = await import("../toast");
      const { usePreflightBlockStore } = await import("../preflightBlocks");
      useToastStore.getState().dismissAll();
      usePreflightBlockStore.getState().clear();
      useConnectionStore.getState().connect();
      activeAdapter.emit({
        type: "preflight_blocked", toolName: "present_code_change", source: "session", blockId: "blk_9", eligible: true,
        supersedesAllowanceId: "sx_old", preconditions: [{ kind: "code_change_prior", filePath: "a.ts", priorCodeChangeId: "art_x", priorAfterHash: "h" }],
        match: { concept: "global mutable state", description: "global mutable state", proposal: "remove it", via: "surface" },
      });
      await flush();
      expect(useToastStore.getState().toasts[0]!.hero).toMatchObject({ blockId: "blk_9", eligible: true });
      expect(usePreflightBlockStore.getState().blocks[0]).toMatchObject({ serverId: "blk_9", eligible: true, supersedesAllowanceId: "sx_old" });
    });

    it("#470 — receipts: a grant applies seenAt and raises a toast (stronger for CLI); used names the artifact; this tab's own grant isn't re-announced", async () => {
      const { useToastStore } = await import("../toast");
      const { usePreflightBlockStore } = await import("../preflightBlocks");
      const { announceGrantOnce } = await import("../../lib/stanceException");
      useToastStore.getState().dismissAll();
      usePreflightBlockStore.setState({ blocks: [{ id: "b1", serverId: "blk_1", at: "2026-06-01T00:00:00.000Z", source: "session", concept: "global mutable state", via: "surface" }] } as any);
      useConnectionStore.getState().connect();
      const receipt = { id: "sx_1", grantedVia: "cli", grantedAt: "2026-06-01T01:00:00.000Z", reason: "fine", ceilingAt: "2026-06-04T01:00:00.000Z", state: "allowed" };
      activeAdapter.emit({ type: "stance_exception_granted", blockId: "blk_1", allowance: receipt, seenAt: "2026-06-01T01:00:00.000Z" });
      await flush();
      expect(usePreflightBlockStore.getState().blocks[0]).toMatchObject({ seenAt: "2026-06-01T01:00:00.000Z", allowance: { state: "allowed" } });
      const grantToast = useToastStore.getState().toasts.at(-1)!;
      expect(grantToast).toMatchObject({ title: "Allowed once: 'global mutable state'. Waiting for Claude to retry.", strong: true });
      activeAdapter.emit({ type: "stance_exception_updated", blockId: "blk_1", allowance: { ...receipt, state: "used", artifactId: "art_1" }, artifactTitle: "modify src/config.ts" });
      await flush();
      expect(useToastStore.getState().toasts.at(-1)!.title).toBe("Claude used your allowance: modify src/config.ts.");
      expect(JSON.stringify(useToastStore.getState().toasts)).not.toMatch(/verified|authenticated/i);
      // A grant this tab's HTTP result already announced is not announced again.
      const count = useToastStore.getState().toasts.length;
      usePreflightBlockStore.setState({ blocks: [{ id: "b2", serverId: "blk_2", at: "2026-06-01T00:00:00.000Z", source: "session", concept: "x", via: "surface" }] } as any);
      expect(announceGrantOnce("sx_2", "x")).toBe(true);
      activeAdapter.emit({ type: "stance_exception_granted", blockId: "blk_2", allowance: { ...receipt, id: "sx_2", grantedVia: "ui" }, seenAt: "2026-06-01T01:00:00.000Z" });
      await flush();
      expect(useToastStore.getState().toasts).toHaveLength(count + 1);
      expect(usePreflightBlockStore.getState().blocks[0]!.allowance?.id).toBe("sx_2");
    });

    it("#501 review (Astra P2) — a (re)connect re-reads the durable gate log, so missed receipts reconcile", async () => {
      const { usePreflightBlockStore } = await import("../preflightBlocks");
      usePreflightBlockStore.setState({ blocks: [{ id: "blk_1", serverId: "blk_1", at: "2026-06-01T00:00:00.000Z", source: "session", concept: "c", via: "surface" }], liveRev: {}, loaded: true } as any);
      const receipt = { id: "sx_9", grantedVia: "ui", grantedAt: "2026-06-01T01:00:00.000Z", reason: "fine", ceilingAt: "2026-06-04T01:00:00.000Z", state: "used" };
      vi.stubGlobal("fetch", vi.fn(async (url: string) => new Response(JSON.stringify(String(url).includes("/api/preflight-blocks")
        ? { blocks: [{ id: "blk_1", at: "2026-06-01T00:00:00.000Z", source: "session", concept: "c", via: "surface", allowance: receipt, seenAt: "2026-06-01T01:00:00.000Z" }] }
        : {}), { status: 200, headers: { "Content-Type": "application/json" } })));
      useConnectionStore.getState().connect();
      activeAdapter.emit({ type: "connected", state: { sessionId: "s", artifacts: [], comments: [], requests: [], decisions: [] } });
      await vi.waitFor(() => expect(usePreflightBlockStore.getState().blocks[0]!.allowance?.state).toBe("used"));
      expect(usePreflightBlockStore.getState().blocks[0]!.seenAt).toBe("2026-06-01T01:00:00.000Z");
      vi.unstubAllGlobals();
    });

    it("II3 — pushes a sticky 'reload to re-bind' toast on a fatal project mismatch (no silent rebind)", async () => {
      const { useToastStore } = await import("../toast");
      useToastStore.getState().dismissAll();

      useConnectionStore.getState().connect("s1");
      activeAdapter.triggerFatalMismatch({ liveHash: "different-project-hash", liveProjectRoot: "/other/project" });
      await flush();

      const toasts = useToastStore.getState().toasts;
      expect(toasts.some((t) => t.kind === "error" && t.ttl === 0 && /re-bind/i.test(t.body ?? ""))).toBe(true);
      expect(useConnectionStore.getState().connected).toBe(false);
    });

    it("#455 review — a NEW adapter's mismatch replaces the stale toast, and its Reload actually reloads", async () => {
      const { useToastStore } = await import("../toast");
      useToastStore.getState().dismissAll();
      useConnectionStore.getState().connect("A");
      activeAdapter.triggerFatalMismatch();
      await flush();
      // A project switch tears adapter A down and builds adapter B.
      useConnectionStore.getState().disconnect();
      activeAdapter = new FakeAdapter();
      useConnectionStore.getState().connect("B");
      activeAdapter.triggerFatalMismatch();
      await flush();
      const stale = useToastStore.getState().toasts.filter((t) => /stale daemon/i.test(t.title));
      expect(stale).toHaveLength(1);
      const reload = vi.fn();
      vi.stubGlobal("window", { location: { reload } });
      try {
        stale[0]!.action!.onClick();
      } finally {
        vi.unstubAllGlobals();
      }
      expect(reload).toHaveBeenCalledTimes(1);
    });

    it("keeps a project mismatch warning across session navigation but drops it after adapter teardown", async () => {
      const { useToastStore } = await import("../toast");
      useToastStore.getState().dismissAll();
      useConnectionStore.getState().connect("A");
      activeAdapter.triggerFatalMismatch();
      useConnectionStore.getState().switchSession("B");
      await flush();
      expect(useToastStore.getState().toasts.some((t) => /stale daemon/i.test(t.title))).toBe(true);

      useToastStore.getState().dismissAll();
      activeAdapter.triggerFatalMismatch();
      useConnectionStore.getState().disconnect();
      await flush();
      expect(useToastStore.getState().toasts.some((t) => /stale daemon/i.test(t.title))).toBe(false);
    });

    it("drops a queued refusal toast after navigation but keeps the same-session refusal across transport close", async () => {
      const { useToastStore } = await import("../toast");
      useToastStore.getState().dismissAll();
      useConnectionStore.getState().connect("A");
      activeAdapter.triggerConnectionRefused({ code: "session_review_conflict", sessionId: "A" });
      useConnectionStore.getState().switchSession("B");
      await flush();
      expect(useToastStore.getState().toasts.some((t) => /review conflict/i.test(t.title))).toBe(false);

      useToastStore.getState().dismissAll();
      await vi.waitFor(() => expect(activeAdapter.switchedSessions).toContain("B"));
      activeAdapter.triggerConnectionRefused({ code: "session_review_conflict", sessionId: "B" });
      activeAdapter.disconnect();
      await flush();
      expect(useToastStore.getState().toasts.some((t) => /review conflict/i.test(t.title))).toBe(true);
    });

    it("pushes an info toast on `ledger_write` naming the CONCEPT, with the reason as the body", async () => {
      const { useToastStore } = await import("../toast");
      useToastStore.getState().dismissAll();

      useConnectionStore.getState().connect();
      activeAdapter.emit({
        type: "ledger_write",
        kind: "rejected",
        description: "Auth refactor: rolling your own JWT signing",
        concept: "hand-rolled JWT signing",
        reason: "maintenance overhead",
      });
      await flush();

      const toasts = useToastStore.getState().toasts;
      expect(toasts).toHaveLength(1);
      expect(toasts[0]!.kind).toBe("info");
      // R2 — the toast names the cross-project memory KEY the human typed, not
      // the artifact title the agent minted. Pre-R2 this quoted `description`,
      // so a changeset reject told the user their new stance was
      // "packages/api/src/…ts — hoist the settings object".
      expect(toasts[0]!.title).toBe("Added to your Ledger: avoid — hand-rolled JWT signing");
      expect(toasts[0]!.title).not.toContain("Auth refactor");
      expect(toasts[0]!.body).toContain("maintenance overhead");
      // R2 — the 🧭 moved out of the title string into a named SVG mark.
      expect(toasts[0]!.title).not.toContain("🧭");
      expect(toasts[0]!.icon).toBe("compass");
    });

    it("falls back to the description when a ledger_write carries no concept", async () => {
      const { useToastStore } = await import("../toast");
      useToastStore.getState().dismissAll();
      useConnectionStore.getState().connect();
      activeAdapter.emit({
        type: "ledger_write",
        kind: "rejected",
        description: "Auth refactor: rolling your own JWT signing",
      });
      await flush();
      expect(useToastStore.getState().toasts[0]!.title).toContain("Auth refactor");
    });

    it("differentiates approved vs rejected in the ledger-write title", async () => {
      const { useToastStore } = await import("../toast");
      useToastStore.getState().dismissAll();
      useConnectionStore.getState().connect();
      activeAdapter.emit({ type: "ledger_write", kind: "approved", description: "Service layer" });
      await flush();
      expect(useToastStore.getState().toasts[0]!.title).toContain("prefer — Service layer");
    });

    it("pushes a success toast on `question_answered` with a jump-to-answer action", async () => {
      const { useToastStore } = await import("../toast");
      useToastStore.getState().dismissAll();

      useConnectionStore.getState().connect();
      activeAdapter.emit({
        type: "question_answered",
        questionId: "cmt_q1",
        answerId: "cmt_a1",
        artifactId: "art_1",
        answerExcerpt: "because the repository layer would double-wrap the error",
      });
      await flush();

      const toasts = useToastStore.getState().toasts;
      expect(toasts).toHaveLength(1);
      expect(toasts[0]!.kind).toBe("success");
      expect(toasts[0]!.title).toMatch(/question was answered/i);
      expect(toasts[0]!.action?.label).toMatch(/jump to answer/i);
    });

    it("BB9 — pushes a sticky error toast on `daemon_evicting` and flips connected=false", async () => {
      const { useToastStore } = await import("../toast");
      useToastStore.getState().dismissAll();

      useConnectionStore.getState().connect();
      // Simulate the connect lifecycle setting connected=true.
      useConnectionStore.setState({ connected: true });
      activeAdapter.emit({
        type: "daemon_evicting",
        reason: "evicted_by_doctor",
        projectRoot: "/Users/alice/other-project",
        pid: 12345,
      });
      await flush();

      const toasts = useToastStore.getState().toasts;
      expect(toasts).toHaveLength(1);
      expect(toasts[0]!.kind).toBe("error");
      expect(toasts[0]!.title).toMatch(/daemon shut down/i);
      expect(toasts[0]!.body).toContain("/Users/alice/other-project");
      expect(toasts[0]!.ttl).toBe(0); // sticky — user must dismiss
      expect(useConnectionStore.getState().connected).toBe(false);
    });

    it("#807 — a `standalone_stopped` eviction says the agent stopped the daemon, not a doctor", async () => {
      const { useToastStore } = await import("../toast");
      useToastStore.getState().dismissAll();

      useConnectionStore.getState().connect();
      useConnectionStore.setState({ connected: true });
      activeAdapter.emit({
        type: "daemon_evicting",
        reason: "standalone_stopped",
        projectRoot: "/Users/alice/this-project",
        pid: 12345,
      });
      await flush();

      const toasts = useToastStore.getState().toasts;
      expect(toasts).toHaveLength(1);
      expect(toasts[0]!.body).toMatch(/stopped this review's daemon/);
      expect(toasts[0]!.body).not.toMatch(/doctor/);
      expect(useConnectionStore.getState().connected).toBe(false);
    });

    it("#711 gate 4 — only records End for the bound session and keeps durable End across reconnects", async () => {
      useConnectionStore.getState().connect("s1");
      const ended = { endedAt: "2026-11-28T10:00:00.000Z", code: "session_ended" };
      activeAdapter.emit({ type: "review_ended", sessionId: "s2", ...ended });
      expect(useConnectionStore.getState().reviewEnded).toBeNull();
      activeAdapter.emit({ type: "review_ended", sessionId: "s1", ...ended });
      expect(useConnectionStore.getState().reviewEnded).toEqual(ended);

      activeAdapter.disconnect();
      activeAdapter.connect();
      expect(useConnectionStore.getState().reviewEnded).toEqual(ended);
      useConnectionStore.getState().switchSession("s1");
      await flush();
      expect(activeAdapter.switchedSessions).toEqual(["s1"]);
      expect(useConnectionStore.getState().reviewEnded).toEqual(ended);

      useConnectionStore.getState().disconnect();
      activeAdapter = new FakeAdapter();
      useConnectionStore.getState().connect("s1");
      expect(useConnectionStore.getState().reviewEnded).toEqual(ended);
      useConnectionStore.getState().switchSession("s2");
      expect(useConnectionStore.getState().reviewEnded).toBeNull();
      activeAdapter.emit({ type: "review_ended", sessionId: "s1", ...ended });
      expect(useConnectionStore.getState().reviewEnded).toBeNull();
    });

    it("#711 gate 4 — clears a repairable invalid marker on reconnect", () => {
      useConnectionStore.getState().connect("s1");
      activeAdapter.emit({ type: "review_ended", sessionId: "s1", code: "session_marker_invalid" });
      expect(useConnectionStore.getState().reviewEnded).toEqual({ code: "session_marker_invalid" });

      activeAdapter.disconnect();
      activeAdapter.connect();
      expect(useConnectionStore.getState().reviewEnded).toBeNull();
    });

    it("clears durable End before opening a fresh adapter for a different session", () => {
      useConnectionStore.getState().connect("s1");
      activeAdapter.emit({ type: "review_ended", sessionId: "s1", code: "session_ended" });
      useConnectionStore.getState().disconnect();
      activeAdapter = new FakeAdapter();
      useConnectionStore.getState().connect("s2");

      expect(useConnectionStore.getState().sessionId).toBe("s2");
      expect(useConnectionStore.getState().reviewEnded).toBeNull();
    });

    it.each([false, true])("scopes End to the project binding when a session id is reused (new End: %s)", async (newEnd) => {
      useConnectionStore.getState().connect("s1");
      const state = { sessionId: "s1", artifacts: [], comments: [], requests: [], decisions: [] };
      activeAdapter.emit({ type: "connected", projectRoot: "/old", projectHash: "old", state });
      await flush();
      activeAdapter.emit({ type: "review_ended", sessionId: "s1", code: "session_ended" });

      activeAdapter.disconnect();
      activeAdapter.connect();
      activeAdapter.emit({ type: "connected", projectRoot: "/new", projectHash: "new", state });
      if (newEnd) {
        activeAdapter.emit({ type: "review_ended", sessionId: "s1", code: "session_marker_invalid" });
      }
      await flush();

      expect(useConnectionStore.getState().projectRoot).toBe("/new");
      expect(useConnectionStore.getState().reviewEnded).toEqual(newEnd ? { code: "session_marker_invalid" } : null);
    });

    it.each([
      {
        name: "no session identity even though another agent is live",
        sessions: [{ sessionId: "sibling", live: true }],
      },
      {
        name: "a bound session missing from the catalog",
        binding: "recipient",
        sessions: [{ sessionId: "sibling", live: true }],
      },
      {
        name: "a known recipient without liveness evidence",
        binding: "recipient",
        sessions: [{ sessionId: "recipient" }, { sessionId: "sibling", live: true }],
      },
      {
        name: "the active bound recipient",
        binding: "recipient",
        sessions: [{ sessionId: "recipient", live: true }, { sessionId: "sibling", live: false }],
        body: "The agent can read it on its next check.",
      },
      {
        name: "the exited recipient named in the frame, even though another agent is live",
        frameSessionId: "recipient",
        sessions: [{ sessionId: "sibling", live: true }, { sessionId: "recipient", live: false }],
        body: "Resume this session to continue with the agent.",
      },
    ])("acknowledges feedback with $name", async ({ binding, frameSessionId, sessions, body }) => {
      const { useToastStore } = await import("../toast");
      useToastStore.getState().dismissAll();
      useConnectionStore.getState().connect(binding);
      useConnectionStore.setState({
        activeSessions: sessions.map((session) => ({
          title: session.sessionId,
          project: "App",
          artifactCount: 0,
          ...session,
        })),
      });

      activeAdapter.emit({
        type: "feedback_received",
        sessionId: frameSessionId,
        commentId: "cmt_1",
        artifactId: "art_1",
        intent: "comment",
      });
      await flush();

      const toasts = useToastStore.getState().toasts;
      expect(toasts).toHaveLength(1);
      expect(toasts[0]).toMatchObject({ kind: "info", title: "Feedback added to this session" });
      expect(toasts[0]?.body).toBe(body);
    });

    it("drops a pending receipt and late frames from the previous session", async () => {
      const { useToastStore } = await import("../toast");
      useToastStore.getState().dismissAll();
      useConnectionStore.getState().connect("previous");
      const receipt = { type: "feedback_received", sessionId: "previous", commentId: "cmt_1" };

      activeAdapter.emit(receipt);
      useConnectionStore.getState().switchSession("next");
      activeAdapter.emit(receipt);
      await flush();

      expect(useConnectionStore.getState().sessionId).toBe("next");
      expect(useToastStore.getState().toasts).toHaveLength(0);
    });

    const exitedReviewSession = {
      sessionId: "review_abc",
      title: "Standalone review",
      project: "App",
      artifactCount: 1,
      live: false,
    };

    it.each(["page_fixture", "decision_fixture"])("#817 — acknowledges saved standalone feedback on %s", async (artifactId) => {
      const { useToastStore } = await import("../toast");
      useToastStore.getState().dismissAll();

      useConnectionStore.getState().connect(exitedReviewSession.sessionId);
      useConnectionStore.setState({ activeSessions: [exitedReviewSession] });
      activeAdapter.emit({ type: "feedback_received", commentId: "cmt_1", artifactId, intent: "comment" });
      await flush();

      const toasts = useToastStore.getState().toasts;
      expect(toasts[0]!.title).toMatch(/saved to this review/i);
      expect(toasts[0]!.body).toBeUndefined();
    });

    it("#817 — a standalone session-level message is not promised to the agent", async () => {
      const { useToastStore } = await import("../toast");
      useToastStore.getState().dismissAll();

      useConnectionStore.getState().connect(exitedReviewSession.sessionId);
      useConnectionStore.setState({ activeSessions: [exitedReviewSession] });
      activeAdapter.emit({ type: "feedback_received", commentId: "cmt_1", artifactId: "__session__", intent: "comment" });
      await flush();

      const toasts = useToastStore.getState().toasts;
      expect(toasts[0]!.title).toBe("Saved to message history");
      expect(toasts[0]!.body).toBe("Use the artifact’s review controls to respond to the agent.");
    });

    it("debounces `feedback_received` bursts — 2 emits in quick succession = 1 toast", async () => {
      const { useToastStore } = await import("../toast");
      useToastStore.getState().dismissAll();

      useConnectionStore.getState().connect();
      activeAdapter.emit({ type: "feedback_received", commentId: "cmt_1" });
      await flush();
      activeAdapter.emit({ type: "feedback_received", commentId: "cmt_2" });
      await flush();

      // Two emits within the debounce window — only one toast.
      expect(useToastStore.getState().toasts).toHaveLength(1);
    });
  });
});

describe("comment save warnings", () => {
  const title = "Some comment changes haven’t been saved.";
  let useToastStore: typeof import("../toast").useToastStore;
  const warnings = () => useToastStore.getState().toasts.filter((toast) => toast.title === title);
  const emitStatus = (sessionId: string, unsaved: boolean) =>
    activeAdapter.emit({ type: "comment_save_status", sessionId, unsaved });
  const emitSnapshot = (commentsUnsaved?: boolean) => activeAdapter.emit({
    type: "connected",
    commentsUnsaved,
    state: { sessionId: "A", artifacts: [], comments: [], requests: [], decisions: [] },
  });

  beforeEach(async () => {
    ({ useToastStore } = await import("../toast"));
    useToastStore.getState().dismissAll();
  });

  it("keeps one sticky warning until the session confirms its comments were saved", async () => {
    useConnectionStore.getState().connect("A");
    const otherToast = useToastStore.getState().push({ kind: "info", title: "Other notice", ttl: 0 });
    emitStatus("A", true);
    emitStatus("A", true);
    await flush();
    expect(warnings()).toMatchObject([{
      kind: "error",
      ttl: 0,
      body: "Copy any new comments before restarting deepPairing.",
    }]);

    emitStatus("A", false);
    await flush();
    expect(warnings()).toHaveLength(0);
    expect(useToastStore.getState().toasts.map((toast) => toast.id)).toEqual([otherToast]);

    emitStatus("A", true);
    await flush();
    expect(warnings()).toHaveLength(1);
  });

  it("restores the warning from a complete snapshot and clears it only on a definite saved status", async () => {
    useConnectionStore.getState().connect("A");
    emitSnapshot(true);
    await flush();
    expect(warnings()).toHaveLength(1);
    const warningId = warnings()[0]?.id;

    activeAdapter.disconnect();
    expect(warnings()[0]?.id).toBe(warningId);
    activeAdapter.connect();
    emitSnapshot(true);
    await flush();
    emitSnapshot();
    await flush();
    activeAdapter.emit({ type: "connected", commentsUnsaved: false, state: { sessionId: "A" } });
    await flush();
    expect(warnings().map((toast) => toast.id)).toEqual([warningId]);

    emitSnapshot(false);
    await flush();
    expect(warnings()).toHaveLength(0);
  });

  it("restores a dismissed warning when reconnect confirms comments are still unsaved", async () => {
    useConnectionStore.getState().connect("A");
    emitStatus("A", true);
    await flush();
    expect(warnings()).toHaveLength(1);
    useToastStore.getState().dismiss(warnings()[0]!.id);
    expect(warnings()).toHaveLength(0);

    activeAdapter.disconnect();
    activeAdapter.connect();
    emitSnapshot(true);
    await flush();
    expect(warnings()).toHaveLength(1);
  });

  it("does not warn an unbound tab about another session", async () => {
    useConnectionStore.getState().connect();
    activeAdapter.emit({ type: "connected", commentsUnsaved: true, sessions: [] });
    emitStatus("A", true);
    await flush();
    expect(warnings()).toHaveLength(0);
  });

  it("clears the old warning on switch and ignores late statuses for the previous session", async () => {
    useConnectionStore.getState().connect("A");
    emitStatus("A", true);
    await flush();
    expect(warnings()).toHaveLength(1);

    emitStatus("A", true);
    useConnectionStore.getState().switchSession("B");
    expect(warnings()).toHaveLength(0);
    emitStatus("A", true);
    await flush();
    expect(warnings()).toHaveLength(0);

    emitStatus("B", true);
    emitStatus("A", false);
    await flush();
    expect(warnings()).toHaveLength(1);
  });

  it("hides the live warning in replay until the live session is restored", async () => {
    const { useReplayStore } = await import("../replay");
    useConnectionStore.getState().connect("A");
    emitStatus("A", true);
    await flush();
    expect(warnings()).toHaveLength(1);

    useReplayStore.setState({ active: true, sessionId: "history" });
    expect(warnings()).toHaveLength(0);
    emitStatus("A", true);
    await flush();
    expect(warnings()).toHaveLength(0);

    useReplayStore.setState({ exiting: true });
    emitSnapshot(true);
    await flush();
    expect(useReplayStore.getState().active).toBe(false);
    expect(warnings()).toHaveLength(1);
  });
});

describe("connection store — lifecycle", () => {
  it("connect marks connected; disconnect clears", () => {
    const s = useConnectionStore.getState();
    s.connect();
    expect(useConnectionStore.getState().connected).toBe(true);
    s.disconnect();
    expect(useConnectionStore.getState().connected).toBe(false);
  });

  it("connect is idempotent — a second call does not create a second adapter", () => {
    const connectSpy = vi.spyOn(activeAdapter, "connect");
    useConnectionStore.getState().connect();
    useConnectionStore.getState().connect();
    // The adapter's connect() was called exactly once (the second store.connect
    // detects an existing adapter and returns early).
    expect(connectSpy).toHaveBeenCalledTimes(1);
  });
});

describe("connection store — safe daemon recovery (#339)", () => {
  const artifact = (id: string, sessionId: string) => ({
    id, sessionId, type: "research", version: 1, parentId: null,
    title: id, status: "draft", content: {}, agentReasoning: null,
    createdAt: "2026-04-16T10:00:00.000Z", updatedAt: "2026-04-16T10:00:00.000Z",
  });
  const snapshot = (sessionId: string, artifacts: any[] = []) => ({
    sessionId, artifacts, comments: [], requests: [], decisions: [],
  });

  it("leaves an active historical replay and pending annotations untouched", async () => {
    const annotations = deferredResponse();
    const { useReplayStore } = await import("../replay");
    const { useToastStore } = await import("../toast");
    const fetchMock = vi.fn((url: string | URL | Request) =>
      String(url).includes("/annotations")
        ? annotations.promise
        : Promise.resolve(new Response(JSON.stringify(snapshot("A", [artifact("live", "A")])))));
    vi.stubGlobal("fetch", fetchMock);
    useConnectionStore.getState().connect();
    useConnectionStore.setState({ sessionId: "A" });

    const entering = useReplayStore.getState().enterReplay("historic", {
      artifacts: [artifact("historic", "historic") as any], comments: [],
    });
    useArtifactStore.getState().addArtifact(artifact("historic", "historic") as any);
    activeAdapter.emit({ type: "daemon_resumed", sessionId: "A" });

    annotations.resolve(new Response(JSON.stringify({
      annotations: [{ id: "historic-note", sessionId: "historic", targetEventId: "event", note: "note", tags: [], createdAt: "now" }],
    }), { status: 200, headers: { "Content-Type": "application/json" } }));
    await entering;
    await flush();

    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith("/api/state"))).toBe(false);
    expect(useArtifactStore.getState().artifacts.map((item) => item.id)).toEqual(["historic"]);
    expect(useReplayStore.getState().annotations.map((item) => item.id)).toEqual(["historic-note"]);
    expect(useReplayStore.getState().active).toBe(true);
    expect(useToastStore.getState().toasts.some((toast) => toast.title.includes("Daemon restarted"))).toBe(true);
    useReplayStore.setState({ active: false, exiting: false });
  });

  it("keeps replay read-only with its historical frame when live exit hydration never arrives", async () => {
    const { useReplayStore, replayRehydrateSettled } = await import("../replay");
    const { useToastStore } = await import("../toast");
    useToastStore.getState().dismissAll();
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ annotations: [] }), {
      status: 200, headers: { "Content-Type": "application/json" },
    })));
    useConnectionStore.getState().connect();
    activeAdapter.emit({ type: "connected", state: snapshot("A", [artifact("live-before-replay", "A")]) });
    await flush();

    await useReplayStore.getState().enterReplay("historic", {
      artifacts: [artifact("historic", "historic") as any], comments: [],
    });
    useArtifactStore.getState().reset();
    useArtifactStore.getState().addArtifact(artifact("historic", "historic") as any);

    vi.useFakeTimers();
    useReplayStore.getState().exitReplay();
    await replayRehydrateSettled();
    await vi.waitFor(() => expect(activeAdapter.switchedSessions).toEqual(["A"]));
    expect(useReplayStore.getState()).toMatchObject({ active: true, exiting: true });
    expect(useArtifactStore.getState().artifacts.map((item) => item.id)).toEqual(["historic"]);

    activeAdapter.emit({ type: "artifact_created", artifact: artifact("live-during-exit", "A") });
    await Promise.resolve();
    await Promise.resolve();
    expect(useArtifactStore.getState().artifacts.map((item) => item.id)).toEqual(["historic"]);

    activeAdapter.emit({ type: "connected" });
    await Promise.resolve();
    await Promise.resolve();
    expect(useReplayStore.getState()).toMatchObject({ active: true, exiting: true });
    expect(useArtifactStore.getState().artifacts.map((item) => item.id)).toEqual(["historic"]);

    activeAdapter.emit({ type: "connected", state: {
      ...snapshot("A"), decisions: [null],
    } });
    await Promise.resolve();
    await Promise.resolve();
    expect(useReplayStore.getState()).toMatchObject({ active: true, exiting: true });
    expect(useArtifactStore.getState().artifacts.map((item) => item.id)).toEqual(["historic"]);

    activeAdapter.emit({ type: "connected", state: {
      sessionId: "A", artifacts: [], comments: [],
    } });
    await Promise.resolve();
    await Promise.resolve();
    expect(useReplayStore.getState()).toMatchObject({ active: true, exiting: true });
    expect(useArtifactStore.getState().artifacts.map((item) => item.id)).toEqual(["historic"]);

    await vi.advanceTimersByTimeAsync(10_000);
    const recovery = useToastStore.getState().toasts.find((toast) => toast.title.includes("Couldn't leave replay"));
    expect(recovery).toMatchObject({ kind: "error", ttl: 0, action: { label: "Retry" } });

    recovery!.action!.onClick();
    await replayRehydrateSettled();
    await vi.waitFor(() => expect(activeAdapter.switchedSessions).toEqual(["A", "A"]));
    activeAdapter.emit({ type: "connected", state: snapshot("A", [artifact("live-after-retry", "A")]) });
    await vi.runAllTimersAsync();
    expect(useReplayStore.getState()).toMatchObject({ active: false, exiting: false });
    expect(useArtifactStore.getState().artifacts.map((item) => item.id)).toEqual(["live-after-retry"]);

    await useReplayStore.getState().enterReplay("newer-history", {
      artifacts: [artifact("newer-history", "newer-history") as any], comments: [],
    });
    useArtifactStore.getState().reset();
    useArtifactStore.getState().addArtifact(artifact("newer-history", "newer-history") as any);
    recovery!.action!.onClick();
    expect(activeAdapter.switchedSessions).toEqual(["A", "A"]);
    expect(useReplayStore.getState()).toMatchObject({
      active: true, exiting: false, sessionId: "newer-history",
    });
    expect(useArtifactStore.getState().artifacts.map((item) => item.id)).toEqual(["newer-history"]);
    vi.useRealTimers();
  });

  it("does not let a late replay-exit snapshot unlock a newer replay", async () => {
    const { useReplayStore, replayRehydrateSettled } = await import("../replay");
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ annotations: [] }), {
      status: 200, headers: { "Content-Type": "application/json" },
    })));
    useConnectionStore.getState().connect();
    activeAdapter.emit({ type: "connected", state: snapshot("A", [artifact("live", "A")]) });
    await flush();

    await useReplayStore.getState().enterReplay("historic-1", {
      artifacts: [artifact("historic-1", "historic-1") as any], comments: [],
    });
    useArtifactStore.getState().reset();
    useArtifactStore.getState().addArtifact(artifact("historic-1", "historic-1") as any);
    useReplayStore.getState().exitReplay();
    await replayRehydrateSettled();

    await useReplayStore.getState().enterReplay("historic-2", {
      artifacts: [artifact("historic-2", "historic-2") as any], comments: [],
    });
    useArtifactStore.getState().reset();
    useArtifactStore.getState().addArtifact(artifact("historic-2", "historic-2") as any);
    activeAdapter.emit({ type: "connected", state: snapshot("A", [artifact("late-live", "A")]) });
    await flush();

    expect(useReplayStore.getState()).toMatchObject({
      active: true, exiting: false, sessionId: "historic-2",
    });
    expect(useArtifactStore.getState().artifacts.map((item) => item.id)).toEqual(["historic-2"]);
  });

  it("discards an A recovery after an A-B-A session transition", async () => {
    const pending = deferredResponse();
    vi.stubGlobal("fetch", vi.fn((url: string | URL | Request) =>
      String(url).endsWith("/api/state") ? pending.promise : Promise.resolve(new Response("{}"))));
    useConnectionStore.getState().connect();
    activeAdapter.emit({ type: "connected", state: { sessionId: "A", artifacts: [], comments: [], requests: [], decisions: [] } });
    await flush();
    activeAdapter.emit({ type: "daemon_resumed", sessionId: "A" });
    await flush();

    useConnectionStore.getState().switchSession("B");
    useConnectionStore.getState().switchSession("A");
    pending.resolve(new Response(JSON.stringify(snapshot("A", [artifact("stale-A", "A")])), {
      status: 200, headers: { "Content-Type": "application/json" },
    }));
    await flush();

    expect(useConnectionStore.getState().sessionId).toBe("A");
    expect(useArtifactStore.getState().artifacts).toEqual([]);
  });

  it.each(["already active", "entered before dispatch", "exiting"])(
    "protects the historical frame from live mutation messages when replay is %s",
    async (phase) => {
      const { useReplayStore } = await import("../replay");
      vi.stubGlobal("fetch", vi.fn(async () => new Response("{}")));
      useConnectionStore.getState().connect();
      activeAdapter.emit({ type: "connected", state: snapshot("A", [artifact("historic", "historic")]) });
      await flush();
      const historicalState = useArtifactStore.getState();
      const enter = () => useReplayStore.getState().enterReplay("historic", {
        artifacts: historicalState.artifacts, comments: [],
      });
      if (phase !== "entered before dispatch") await enter();
      if (phase === "exiting") useReplayStore.setState({ exiting: true });

      for (const message of [
        { type: "artifact_created", artifact: artifact("live", "A") },
        { type: "artifact_updated", artifactId: "historic", status: "approved" },
        ...["plan_progress_updated", "changeset_review_updated", "artifact_content_updated"].map((type) => ({
          type, artifact: { ...artifact("historic", "A"), title: "live replacement" },
        })),
        { type: "comment_added", comment: { id: "c", target: { artifactId: "historic" }, content: "live" } },
        { type: "comment_updated", comment: { id: "c", target: { artifactId: "historic" }, content: "updated" } },
        { type: "request_added", request: { id: "r", sessionId: "A", prompt: "live" } },
        { type: "request_served", requestId: "r", artifactId: "historic" },
        { type: "artifact_renamed", artifactId: "historic", title: "live rename" },
        { type: "decision_resolved", artifactId: "historic", decisionId: "d", optionId: "o" },
        { type: "decisions_acknowledged", decisionIds: ["d"] },
      ]) activeAdapter.emit(message);
      if (phase === "entered before dispatch") await enter();
      await flush();
      expect(useArtifactStore.getState()).toEqual(historicalState);

      // The authoritative connected snapshot releases the exit write lock;
      // subsequent live events must resume normally.
      useReplayStore.setState({ exiting: true });
      activeAdapter.emit({ type: "connected", state: snapshot("A", [artifact("current", "A")]) });
      activeAdapter.emit({ type: "artifact_created", artifact: artifact("next", "A") });
      await flush();
      expect(useReplayStore.getState().active).toBe(false);
      expect(useArtifactStore.getState().artifacts.map((a) => a.id)).toEqual(["current", "next"]);
    },
  );

  it("discards a queued dynamic-import callback after a session switch", async () => {
    useConnectionStore.getState().connect();
    activeAdapter.emit({ type: "connected", state: { sessionId: "A", artifacts: [], comments: [], requests: [], decisions: [] } });
    await flush();

    activeAdapter.emit({ type: "artifact_created", artifact: artifact("from-A", "A") });
    useConnectionStore.getState().switchSession("B");
    await flush();

    expect(useConnectionStore.getState().sessionId).toBe("B");
    expect(useArtifactStore.getState().artifacts).toEqual([]);
  });

  it("latest overlapping recovery preserves mutations buffered before and after it", async () => {
    const first = deferredResponse();
    const second = deferredResponse();
    const stateResponses = [first.promise, second.promise];
    vi.stubGlobal("fetch", vi.fn((url: string | URL | Request) =>
      String(url).endsWith("/api/state")
        ? stateResponses.shift()!
        : Promise.resolve(new Response("{}"))));
    useConnectionStore.getState().connect();
    activeAdapter.emit({ type: "connected", state: { sessionId: "A", artifacts: [], comments: [], requests: [], decisions: [] } });
    await flush();
    activeAdapter.emit({ type: "daemon_resumed", sessionId: "A" });
    await flush();
    activeAdapter.emit({ type: "artifact_created", artifact: artifact("before-second", "A") });
    activeAdapter.emit({ type: "daemon_resumed", sessionId: "A" });
    await flush();
    activeAdapter.emit({ type: "artifact_created", artifact: artifact("after-second", "A") });

    second.resolve(new Response(JSON.stringify(snapshot("A", [artifact("new", "A")])), {
      status: 200, headers: { "Content-Type": "application/json" },
    }));
    await flush();
    first.resolve(new Response(JSON.stringify(snapshot("A", [artifact("old", "A")])), {
      status: 200, headers: { "Content-Type": "application/json" },
    }));
    await flush();
    expect(useArtifactStore.getState().artifacts.map((a) => a.id).sort()).toEqual([
      "after-second", "before-second", "new",
    ]);
  });

  it("discards a recovery response from a disconnected connection generation", async () => {
    const pending = deferredResponse();
    vi.stubGlobal("fetch", vi.fn((url: string | URL | Request) =>
      String(url).endsWith("/api/state") ? pending.promise : Promise.resolve(new Response("{}"))));
    useConnectionStore.getState().connect();
    activeAdapter.emit({ type: "connected", state: { sessionId: "A", artifacts: [], comments: [], requests: [], decisions: [] } });
    await flush();
    activeAdapter.emit({ type: "daemon_resumed", sessionId: "A" });
    await flush();
    useConnectionStore.getState().disconnect();
    useConnectionStore.getState().connect();
    activeAdapter.emit({ type: "connected", state: { sessionId: "A", artifacts: [artifact("current", "A")], comments: [], requests: [], decisions: [] } });
    await flush();

    pending.resolve(new Response(JSON.stringify(snapshot("A", [artifact("obsolete", "A")])), {
      status: 200, headers: { "Content-Type": "application/json" },
    }));
    await flush();
    expect(useArtifactStore.getState().artifacts.map((a) => a.id)).toEqual(["current"]);
  });

  it("hydrates the snapshot and then replays a live event that arrived during fetch", async () => {
    const pending = deferredResponse();
    vi.stubGlobal("fetch", vi.fn((url: string | URL | Request) =>
      String(url).endsWith("/api/state") ? pending.promise : Promise.resolve(new Response("{}"))));
    useConnectionStore.getState().connect();
    activeAdapter.emit({ type: "connected", state: { sessionId: "A", artifacts: [], comments: [], requests: [], decisions: [] } });
    await flush();
    activeAdapter.emit({ type: "daemon_resumed", sessionId: "A" });
    await flush();
    activeAdapter.emit({ type: "artifact_created", artifact: artifact("live", "A") });
    await flush();
    pending.resolve(new Response(JSON.stringify(snapshot("A", [artifact("snapshot", "A")])), {
      status: 200, headers: { "Content-Type": "application/json" },
    }));
    await flush();
    expect(useArtifactStore.getState().artifacts.map((a) => a.id).sort()).toEqual(["live", "snapshot"]);
  });

  it("drains buffered recovery events when a stateless connected frame supersedes the fetch", async () => {
    const pending = deferredResponse();
    vi.stubGlobal("fetch", vi.fn((url: string | URL | Request) =>
      String(url).endsWith("/api/state") ? pending.promise : Promise.resolve(new Response("{}"))));
    useConnectionStore.getState().connect();
    activeAdapter.emit({ type: "connected", state: snapshot("A") });
    await flush();
    activeAdapter.emit({ type: "daemon_resumed", sessionId: "A" });
    await flush();
    activeAdapter.emit({ type: "artifact_created", artifact: artifact("buffered", "A") });
    activeAdapter.emit({ type: "connected" });
    await flush();

    expect(useArtifactStore.getState().artifacts.map((item) => item.id)).toEqual(["buffered"]);
    pending.resolve(new Response(JSON.stringify(snapshot("A", [artifact("obsolete", "A")])), {
      status: 200, headers: { "Content-Type": "application/json" },
    }));
    await flush();
    expect(useArtifactStore.getState().artifacts.map((item) => item.id)).toEqual(["buffered"]);
  });

  it("abandons an older snapshot rather than overwriting an optimistic rename", async () => {
    const recovery = deferredResponse();
    const rename = deferredResponse();
    vi.stubGlobal("fetch", vi.fn((url: string | URL | Request) => {
      const target = String(url);
      if (target.endsWith("/api/state")) return recovery.promise;
      if (target.includes("/rename")) return rename.promise;
      return Promise.resolve(new Response("{}"));
    }));
    useConnectionStore.getState().connect();
    activeAdapter.emit({ type: "connected", state: { sessionId: "A", artifacts: [artifact("a", "A")], comments: [], requests: [], decisions: [] } });
    await flush();
    activeAdapter.emit({ type: "daemon_resumed", sessionId: "A" });
    await flush();

    const renamePromise = useArtifactStore.getState().renameArtifact("a", "optimistic");
    expect(useArtifactStore.getState().artifacts[0]?.title).toBe("optimistic");
    recovery.resolve(new Response(JSON.stringify(snapshot("A", [artifact("a", "A")])), {
      status: 200, headers: { "Content-Type": "application/json" },
    }));
    await flush();
    expect(useArtifactStore.getState().artifacts[0]?.title).toBe("optimistic");
    rename.resolve(new Response("{}", { status: 200 }));
    await renamePromise;
  });

  it("uses complete hydration and only reports recovery after success", async () => {
    const { useToastStore } = await import("../toast");
    useToastStore.getState().dismissAll();
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request) => String(url).endsWith("/api/state") ? new Response(JSON.stringify({
      sessionId: "A",
      artifacts: [artifact("decision-art", "A")], comments: [],
      requests: [{ id: "request-1", sessionId: "A", prompt: "help", createdAt: "now" }],
      decisions: [
        { decisionId: "acked", acknowledged: true },
        { decisionId: "resolved", acknowledged: false, response: { optionId: "option-2", reasoning: "best" }, resolvedAt: "then" },
      ],
    }), { status: 200, headers: { "Content-Type": "application/json" } }) : new Response("{}")));
    useConnectionStore.getState().connect();
    activeAdapter.emit({ type: "connected", state: { sessionId: "A", artifacts: [], comments: [], requests: [], decisions: [] } });
    await flush();
    activeAdapter.emit({ type: "daemon_resumed", sessionId: "A" });
    await flush();

    const state = useArtifactStore.getState();
    expect(state.requests).toHaveLength(1);
    expect(state.acknowledgedDecisions).toMatchObject({ acked: true });
    expect(state.resolvedDecisions.resolved).toMatchObject({ optionId: "option-2", reasoning: "best" });
    expect(state.selectedArtifactId).toBe("decision-art");
    expect(useToastStore.getState().toasts.some((t) => t.title.includes("session state refetched"))).toBe(true);
  });

  it.each([
    ["null payload", null],
    ["malformed arrays", { sessionId: "A", artifacts: null, comments: [], requests: [], decisions: [] }],
    ["different session", snapshot("B", [artifact("from-B", "B")])],
    ["hydration exception", { ...snapshot("A", [artifact("partial", "A")]), decisions: [null] }],
  ])("preserves valid state and drains buffered events for an HTTP 200 %s", async (_label, payload) => {
    const { useToastStore } = await import("../toast");
    useToastStore.getState().dismissAll();
    const pending = deferredResponse();
    vi.stubGlobal("fetch", vi.fn((url: string | URL | Request) =>
      String(url).endsWith("/api/state") ? pending.promise : Promise.resolve(new Response("{}"))));
    useConnectionStore.getState().connect();
    activeAdapter.emit({ type: "connected", state: { sessionId: "A", artifacts: [artifact("valid", "A")], comments: [], requests: [], decisions: [] } });
    await flush();
    activeAdapter.emit({ type: "daemon_resumed", sessionId: "A" });
    await flush();
    activeAdapter.emit({ type: "artifact_created", artifact: artifact("buffered", "A") });
    activeAdapter.emit({ type: "artifact_renamed", artifactId: "buffered", title: "latest title" });
    await flush();
    expect(useArtifactStore.getState().artifacts.map((a) => a.id)).toEqual(["valid"]);
    pending.resolve(new Response(JSON.stringify(payload), { status: 200, headers: { "Content-Type": "application/json" } }));
    await flush();
    expect(useArtifactStore.getState().artifacts.map((a) => a.id)).toEqual(["valid", "buffered"]);
    expect(useArtifactStore.getState().artifacts[1]?.title).toBe("latest title");
    expect(useToastStore.getState().toasts.some((t) => t.title.includes("session state refetched"))).toBe(false);
  });

  it("does not replay non-state side effects after hydration", async () => {
    const { useToastStore } = await import("../toast");
    useToastStore.getState().dismissAll();
    const pending = deferredResponse();
    vi.stubGlobal("fetch", vi.fn((url: string | URL | Request) =>
      String(url).endsWith("/api/state") ? pending.promise : Promise.resolve(new Response("{}"))));
    useConnectionStore.getState().connect();
    activeAdapter.emit({ type: "connected", state: { sessionId: "A", artifacts: [], comments: [], requests: [], decisions: [] } });
    await flush();
    activeAdapter.emit({ type: "daemon_resumed", sessionId: "A" });
    await flush();
    activeAdapter.emit({ type: "ledger_write", kind: "approved", concept: "small modules" });
    await flush();
    expect(useToastStore.getState().toasts.filter((t) => t.title.includes("Added to your Ledger"))).toHaveLength(1);
    pending.resolve(new Response(JSON.stringify(snapshot("A")), {
      status: 200, headers: { "Content-Type": "application/json" },
    }));
    await flush();
    expect(useToastStore.getState().toasts.filter((t) => t.title.includes("Added to your Ledger"))).toHaveLength(1);
  });

  it("drops a nested side-effect import invalidated by a session switch", async () => {
    const { useToastStore } = await import("../toast");
    useToastStore.getState().dismissAll();
    useConnectionStore.getState().connect();
    activeAdapter.emit({ type: "connected", state: { sessionId: "A", artifacts: [], comments: [], requests: [], decisions: [] } });
    await flush();
    activeAdapter.emit({ type: "ledger_write", kind: "approved", concept: "stale" });
    useConnectionStore.getState().switchSession("B");
    await flush();
    expect(useToastStore.getState().toasts).toHaveLength(0);
  });

  it("bounds a hung recovery, applies its buffer, and ignores its eventual response", async () => {
    const pending = deferredResponse();
    vi.stubGlobal("fetch", vi.fn((url: string | URL | Request) =>
      String(url).endsWith("/api/state") ? pending.promise : Promise.resolve(new Response("{}"))));
    useConnectionStore.getState().connect();
    activeAdapter.emit({ type: "connected", state: { sessionId: "A", artifacts: [artifact("valid", "A")], comments: [], requests: [], decisions: [] } });
    await flush();
    vi.useFakeTimers();
    activeAdapter.emit({ type: "daemon_resumed", sessionId: "A" });
    // The artifact module is already loaded; drain the import continuation
    // without using flush(), whose setTimeouts are intentionally faked here.
    await Promise.resolve();
    await Promise.resolve();
    activeAdapter.emit({ type: "artifact_created", artifact: artifact("buffered", "A") });
    await vi.advanceTimersByTimeAsync(10_000);
    vi.useRealTimers();
    pending.resolve(new Response(JSON.stringify(snapshot("A", [artifact("late", "A")])), {
      status: 200, headers: { "Content-Type": "application/json" },
    }));
    await flush();
    expect(useArtifactStore.getState().artifacts.map((a) => a.id).sort()).toEqual(["buffered", "valid"]);
  });

  it("keeps valid state and does not claim success when recovery fails", async () => {
    const { useToastStore } = await import("../toast");
    useToastStore.getState().dismissAll();
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request) =>
      String(url).endsWith("/api/state") ? new Response("no", { status: 500 }) : new Response("{}")));
    useConnectionStore.getState().connect();
    activeAdapter.emit({ type: "connected", state: snapshot("A", [artifact("valid", "A")]) });
    await flush();
    activeAdapter.emit({ type: "daemon_resumed", sessionId: "A" });
    await flush();
    expect(useArtifactStore.getState().artifacts.map((a) => a.id)).toEqual(["valid"]);
    expect(useToastStore.getState().toasts.some((t) => t.title.includes("Daemon restarted"))).toBe(true);
    expect(useToastStore.getState().toasts.some((t) => t.title.includes("session state refetched"))).toBe(false);
  });
});

describe("connection store — stateful connected snapshot contract (#339 follow-up)", () => {
  const artifact = (id: string, sessionId: string) => ({
    id, sessionId, type: "research", version: 1, parentId: null,
    title: id, status: "draft", content: {}, agentReasoning: null,
    createdAt: "2026-04-16T10:00:00.000Z", updatedAt: "2026-04-16T10:00:00.000Z",
  });
  const snapshot = (sessionId: string, artifacts: any[] = []) => ({
    sessionId, artifacts, comments: [], requests: [], decisions: [],
  });
  const INCOMPLETE_TITLE = "Session snapshot was incomplete";

  /** Bind to A with [base], start an HTTP recovery whose fetch never lands,
   *  and buffer one live event behind it — the R4b setup from the #373 review. */
  async function bindWithBufferedRecovery() {
    const pending = deferredResponse();
    vi.stubGlobal("fetch", vi.fn((url: string | URL | Request) =>
      String(url).endsWith("/api/state") ? pending.promise : Promise.resolve(new Response("{}"))));
    const { useToastStore } = await import("../toast");
    useToastStore.getState().dismissAll();
    useConnectionStore.getState().connect();
    activeAdapter.emit({ type: "connected", state: snapshot("A", [artifact("base", "A")]) });
    await flush();
    activeAdapter.emit({ type: "daemon_resumed", sessionId: "A" });
    await flush();
    activeAdapter.emit({ type: "artifact_created", artifact: artifact("buffered", "A") });
    expect(useArtifactStore.getState().artifacts.map((a) => a.id)).toEqual(["base"]);
    return { pending, useToastStore };
  }

  it("R4b — refuses a partial stateful frame: keeps the valid frame AND applies the superseded buffer", async () => {
    const { pending, useToastStore } = await bindWithBufferedRecovery();

    // The exact frame Fable executed against #373: state present, sessionId
    // right, but no comments/requests/decisions. Pre-fix: artifacts=[] and the
    // buffered event gone.
    activeAdapter.emit({ type: "connected", state: { sessionId: "A", artifacts: [] } });
    await flush();

    expect(useArtifactStore.getState().artifacts.map((a) => a.id)).toEqual(["base", "buffered"]);
    expect(useConnectionStore.getState()).toMatchObject({ sessionId: "A", hydrated: true });
    expect(useToastStore.getState().toasts.filter((t) => t.title.includes(INCOMPLETE_TITLE))).toHaveLength(1);

    // The superseded recovery's eventual response is obsolete: it must not
    // land on top of the preserved frame either.
    pending.resolve(new Response(JSON.stringify(snapshot("A", [artifact("obsolete", "A")])), {
      status: 200, headers: { "Content-Type": "application/json" },
    }));
    await flush();
    expect(useArtifactStore.getState().artifacts.map((a) => a.id)).toEqual(["base", "buffered"]);
  });

  it("refuses a stateful frame whose sessionId is missing, same preservation", async () => {
    const { useToastStore } = await bindWithBufferedRecovery();
    activeAdapter.emit({ type: "connected", state: { artifacts: [], comments: [], requests: [], decisions: [] } });
    await flush();
    expect(useArtifactStore.getState().artifacts.map((a) => a.id)).toEqual(["base", "buffered"]);
    expect(useConnectionStore.getState().sessionId).toBe("A");
    expect(useToastStore.getState().toasts.some((t) => t.title.includes(INCOMPLETE_TITLE))).toBe(true);
  });

  it("rolls back a complete-shaped frame with a malformed nested entry and still applies the buffer", async () => {
    const { useToastStore } = await bindWithBufferedRecovery();
    activeAdapter.emit({ type: "connected", state: { ...snapshot("A", [artifact("fresh", "A")]), decisions: [null] } });
    await flush();
    expect(useArtifactStore.getState().artifacts.map((a) => a.id)).toEqual(["base", "buffered"]);
    expect(useToastStore.getState().toasts.some((t) => t.title.includes(INCOMPLETE_TITLE))).toBe(true);
  });

  it("a COMPLETE stateful frame stays authoritative: it replaces the frame and drops the older buffer", async () => {
    const { useToastStore } = await bindWithBufferedRecovery();
    activeAdapter.emit({ type: "connected", state: snapshot("A", [artifact("fresh", "A")]) });
    await flush();
    expect(useArtifactStore.getState().artifacts.map((a) => a.id)).toEqual(["fresh"]);
    expect(useToastStore.getState().toasts.some((t) => t.title.includes(INCOMPLETE_TITLE))).toBe(false);
  });

  it("a stateless frame is not a snapshot: no refusal toast, buffer drained, skeleton lifted", async () => {
    const { useToastStore } = await bindWithBufferedRecovery();
    useConnectionStore.setState({ hydrated: false });
    activeAdapter.emit({ type: "connected" });
    await flush();
    expect(useArtifactStore.getState().artifacts.map((a) => a.id)).toEqual(["base", "buffered"]);
    expect(useConnectionStore.getState().hydrated).toBe(true);
    expect(useToastStore.getState().toasts.some((t) => t.title.includes(INCOMPLETE_TITLE))).toBe(false);
  });

  it("a refused FIRST frame keeps the skeleton (hydrated stays false) instead of impersonating an empty session", async () => {
    const { useToastStore } = await import("../toast");
    useToastStore.getState().dismissAll();
    useConnectionStore.getState().connect();
    activeAdapter.emit({ type: "connected", projectRoot: "/p", state: { sessionId: "A", artifacts: [] } });
    await flush();
    expect(useConnectionStore.getState()).toMatchObject({ sessionId: "A", projectRoot: "/p", hydrated: false });
    expect(useArtifactStore.getState().artifacts).toEqual([]);
    expect(useToastStore.getState().toasts.some((t) => t.title.includes(INCOMPLETE_TITLE))).toBe(true);

    // The complete frame that follows (e.g. the HH1 hash-refresh reconnect)
    // hydrates normally.
    activeAdapter.emit({ type: "connected", state: snapshot("A", [artifact("real", "A")]) });
    await flush();
    expect(useConnectionStore.getState().hydrated).toBe(true);
    expect(useArtifactStore.getState().artifacts.map((a) => a.id)).toEqual(["real"]);
  });

  it("dedupes the refusal toast across a reconnect burst", async () => {
    const { useToastStore } = await import("../toast");
    useToastStore.getState().dismissAll();
    useConnectionStore.getState().connect();
    activeAdapter.emit({ type: "connected", state: snapshot("A", [artifact("base", "A")]) });
    await flush();
    for (let i = 0; i < 5; i++) {
      activeAdapter.disconnect();
      activeAdapter.connect();
      activeAdapter.emit({ type: "connected", state: { sessionId: "A", artifacts: [] } });
      await flush();
    }
    expect(useArtifactStore.getState().artifacts.map((a) => a.id)).toEqual(["base"]);
    expect(useToastStore.getState().toasts.filter((t) => t.title.includes(INCOMPLETE_TITLE))).toHaveLength(1);
  });

  it("a NEW daemon advertising a different session with a refused snapshot resets rather than showing the old session's frame", async () => {
    const { useToastStore } = await import("../toast");
    useToastStore.getState().dismissAll();
    useConnectionStore.getState().connect();
    activeAdapter.emit({ type: "connected", daemonStartedAt: "d1", state: snapshot("A", [artifact("old", "A")]) });
    await flush();
    activeAdapter.emit({ type: "connected", daemonStartedAt: "d2", state: { sessionId: "B", artifacts: [] } });
    await flush();
    // AA4: the new daemon's session is authoritative; a frame from A under
    // sessionId B would be the mixed-frame lie.
    expect(useConnectionStore.getState()).toMatchObject({ sessionId: "B", daemonStartedAt: "d2" });
    expect(useArtifactStore.getState().artifacts).toEqual([]);
    expect(useToastStore.getState().toasts.some((t) => t.title.includes(INCOMPLETE_TITLE))).toBe(true);
  });

  it("replay exit: a refused live frame keeps the historical frame locked with no extra toast (replay owns the signal)", async () => {
    const { useReplayStore, replayRehydrateSettled } = await import("../replay");
    const { useToastStore } = await import("../toast");
    useToastStore.getState().dismissAll();
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ annotations: [] }), {
      status: 200, headers: { "Content-Type": "application/json" },
    })));
    useConnectionStore.getState().connect();
    activeAdapter.emit({ type: "connected", state: snapshot("A", [artifact("live", "A")]) });
    await flush();
    await useReplayStore.getState().enterReplay("historic", {
      artifacts: [artifact("historic", "historic") as any], comments: [],
    });
    useArtifactStore.getState().reset();
    useArtifactStore.getState().addArtifact(artifact("historic", "historic") as any);
    useReplayStore.getState().exitReplay();
    await replayRehydrateSettled();

    activeAdapter.emit({ type: "connected", state: { sessionId: "A", artifacts: [] } });
    await flush();
    expect(useReplayStore.getState()).toMatchObject({ active: true, exiting: true });
    expect(useArtifactStore.getState().artifacts.map((a) => a.id)).toEqual(["historic"]);
    expect(useToastStore.getState().toasts.some((t) => t.title.includes(INCOMPLETE_TITLE))).toBe(false);

    activeAdapter.emit({ type: "connected", state: snapshot("A", [artifact("live", "A")]) });
    await flush();
    expect(useReplayStore.getState()).toMatchObject({ active: false, exiting: false });
    expect(useArtifactStore.getState().artifacts.map((a) => a.id)).toEqual(["live"]);
  });
});

describe("connection store — deferred chunk reload on reconnect (#339)", () => {
  // This project runs without a DOM; the reachability probe is injected and
  // `window` is stubbed to just the reload sink the store's hook calls.
  it("a chunk that failed during the outage reloads the tab on the next successful connect, once", async () => {
    const { handlePreloadError, resetDeferredReloadForTests } = await import("../../lib/chunk-error");
    resetDeferredReloadForTests();
    const reloadSpy = vi.fn();
    vi.stubGlobal("window", { location: { reload: reloadSpy, origin: "http://localhost:18001" } });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200 })));
    try {
      useConnectionStore.getState().connect();
      activeAdapter.emit({ type: "connected", state: { sessionId: "A", artifacts: [], comments: [], requests: [], decisions: [] } });
      await flush();
      activeAdapter.disconnect();
      expect(useConnectionStore.getState().connected).toBe(false);
      expect(useConnectionStore.getState().disconnectedSince).not.toBeNull();

      // A lazy chunk fails while the socket is down: the origin probe fails,
      // so no reload now.
      handlePreloadError({ preventDefault: vi.fn() }, { probe: () => Promise.resolve(false) });
      await flush();
      expect(reloadSpy).not.toHaveBeenCalled();

      // The origin answers again: the deferred reload fires exactly once.
      activeAdapter.connect();
      expect(reloadSpy).not.toHaveBeenCalled();
      await flush();
      expect(reloadSpy).toHaveBeenCalledTimes(1);
      activeAdapter.disconnect();
      activeAdapter.connect();
      expect(reloadSpy).toHaveBeenCalledTimes(1);
      expect(useConnectionStore.getState().connected).toBe(true);
    } finally {
      resetDeferredReloadForTests();
    }
  });

  it("a plain reconnect with nothing deferred does not reload", async () => {
    const { resetDeferredReloadForTests } = await import("../../lib/chunk-error");
    resetDeferredReloadForTests();
    const reloadSpy = vi.fn();
    vi.stubGlobal("window", { location: { reload: reloadSpy } });
    useConnectionStore.getState().connect();
    activeAdapter.disconnect();
    activeAdapter.connect();
    expect(reloadSpy).not.toHaveBeenCalled();
    expect(useConnectionStore.getState().connected).toBe(true);
  });

  it("a selected API reconnect still hydrates when the asset-origin probe fails", async () => {
    const { handlePreloadError, resetDeferredReloadForTests, getChunkRecoveryStatus } = await import("../../lib/chunk-error");
    const reloadSpy = vi.fn();
    vi.stubGlobal("window", { location: { reload: reloadSpy, origin: "http://localhost:18001" } });
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("asset origin offline"); }));
    useConnectionStore.getState().connect();
    activeAdapter.disconnect();
    handlePreloadError({ preventDefault: vi.fn() }, { probe: () => Promise.resolve(false) });
    await flush();
    activeAdapter.connect();
    activeAdapter.emit({ type: "connected", state: { sessionId: "selected", artifacts: [], comments: [], requests: [], decisions: [] } });
    await flush();
    expect(reloadSpy).not.toHaveBeenCalled();
    expect(getChunkRecoveryStatus()).toBe("deferred");
    expect(useConnectionStore.getState()).toMatchObject({ connected: true, hydrated: true, sessionId: "selected" });
    resetDeferredReloadForTests();
  });
});

describe("connection store — daemon-restart detection (U4)", () => {
  // The architecture review's #2 finding: when the daemon shuts down (auto-
  // shutdown after 60s idle, crash, manual kill) and a NEW daemon takes
  // over the port, connected web UIs were silently talking to a different
  // process. In-flight optimistic updates the prior daemon never flushed
  // are now unreachable. With U4, the daemon's `daemonStartedAt` timestamp
  // travels in every `connected` payload; a value change across reconnects
  // triggers re-hydration plus a toast so the user knows to retry anything
  // they thought they'd just sent.

  it("captures daemonStartedAt on the first connected event", async () => {
    useConnectionStore.getState().connect();
    activeAdapter.emit({
      type: "connected",
      projectRoot: "/p",
      daemonStartedAt: "2026-04-25T12:00:00.000Z",
      state: { sessionId: "s1", artifacts: [], comments: [], requests: [], decisions: [] },
    });
    await flush();
    expect(useConnectionStore.getState().daemonStartedAt).toBe("2026-04-25T12:00:00.000Z");
  });

  it("does NOT toast on the FIRST connected event (no prior baseline = no restart)", async () => {
    const { useToastStore } = await import("../toast");
    useToastStore.getState().dismissAll();
    useConnectionStore.getState().connect();
    activeAdapter.emit({
      type: "connected",
      projectRoot: "/p",
      daemonStartedAt: "2026-04-25T12:00:00.000Z",
      state: { sessionId: "s1", artifacts: [], comments: [], requests: [], decisions: [] },
    });
    await flush();
    expect(useToastStore.getState().toasts).toHaveLength(0);
  });

  it("toasts and re-hydrates when a reconnect carries a NEW daemonStartedAt", async () => {
    const { useToastStore } = await import("../toast");
    useToastStore.getState().dismissAll();
    useConnectionStore.getState().connect();
    // First connect — daemon A.
    activeAdapter.emit({
      type: "connected",
      projectRoot: "/p",
      daemonStartedAt: "2026-04-25T12:00:00.000Z",
      state: {
        sessionId: "s1",
        requests: [], decisions: [],
        artifacts: [{ id: "a_old", sessionId: "s1", type: "research", version: 1,
          parentId: null, title: "old", status: "draft", content: {}, agentReasoning: null,
          createdAt: "2026-04-25T12:01:00.000Z", updatedAt: "2026-04-25T12:01:00.000Z" }],
        comments: [],
      },
    });
    await flush();
    expect(useArtifactStore.getState().artifacts).toHaveLength(1);

    // Reconnect — daemon B took over the port, sending a different start time
    // and a fresh state with a different artifact.
    activeAdapter.emit({
      type: "connected",
      projectRoot: "/p",
      daemonStartedAt: "2026-04-25T13:00:00.000Z",
      state: {
        sessionId: "s1",
        requests: [], decisions: [],
        artifacts: [{ id: "a_new", sessionId: "s1", type: "plan", version: 1,
          parentId: null, title: "new", status: "draft", content: { steps: [] }, agentReasoning: null,
          createdAt: "2026-04-25T13:00:30.000Z", updatedAt: "2026-04-25T13:00:30.000Z" }],
        comments: [],
      },
    });
    await flush();

    // State is fully replaced from the new daemon (the prior artifact is gone).
    const arts = useArtifactStore.getState().artifacts;
    expect(arts.map((a) => a.id)).toEqual(["a_new"]);
    expect(useConnectionStore.getState().daemonStartedAt).toBe("2026-04-25T13:00:00.000Z");

    // And the user is told — #182: a PERSISTENT (ttl 0), dismissible error toast
    // with a Reload button, NOT the old expiring info toast. Reads reconnected
    // but the stale bundle + bearer token only recover on a hard reload.
    const toasts = useToastStore.getState().toasts;
    const restart = toasts.find((t) => t.title.includes("Daemon restarted"));
    expect(restart).toBeDefined();
    expect(restart!.kind).toBe("error");
    expect(restart!.ttl).toBe(0); // persistent — survives until dismissed/reloaded
    expect(restart!.body).toMatch(/reload this tab/i);
    expect(restart!.action?.label).toBe("Reload");
  });

  it("#182 — CROSS-PATH dedupe: a 401-confirmed restart AND the WS `connected` detection for the SAME new startedAt toast ONCE (shared latch)", async () => {
    // The load-bearing job of restartToastFiredFor. NOTE: a pure-WS "A→B→B"
    // reconnect can't prove the latch — U4's own `previousStartedAt !== new`
    // store guard already suppresses the repeat, so that test would stay green
    // even with the latch removed. The genuine race the latch exists for is
    // CROSS-PATH: a write 401s and confirms the restart (toast #1) BEFORE the WS
    // reconnect delivers the new `connected`. At that point the WS store guard
    // does NOT suppress (the tab still knows daemon A), so the ONLY thing
    // stopping a second toast is the latch shared between the two call sites.
    // Neuter restartToastFiredFor → the WS path adds a second toast → red.
    const { useToastStore } = await import("../toast");
    const { __resetDaemonRestartToast } = await import("../../lib/daemon-restart");
    useToastStore.getState().dismissAll();
    __resetDaemonRestartToast();

    useConnectionStore.getState().connect();
    // Daemon A booted the tab (baseline — first connect never toasts).
    activeAdapter.emit({
      type: "connected", projectRoot: "/p", daemonStartedAt: "daemon-A",
      state: { sessionId: "s1", artifacts: [], comments: [], requests: [], decisions: [] },
    });
    await flush();
    expect(useToastStore.getState().toasts.filter((t) => t.title === "Daemon restarted")).toHaveLength(0);

    // A write 401s BEFORE the WS reconnect reconciled: the tab still knows
    // daemon A (window-exposed identity), /api/daemon-info reports daemon B → the
    // 401 path confirms the restart and fires the reload toast (#1). (web-node:
    // stub the window-exposed connection identity + fetch.)
    vi.stubGlobal("window", {
      __dpConnectionStore: { getState: () => ({ daemonStartedAt: "daemon-A", sessionId: "s1" }) },
    });
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async (url: any) => {
      if (String(url).includes("/api/daemon-info")) {
        return new Response(JSON.stringify({ startedAt: "daemon-B" }),
          { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response(
        JSON.stringify({ error: "Authorization required for this action.", code: "daemon_auth_required" }),
        { status: 401, headers: { "Content-Type": "application/json" } });
    }));
    await expect(useArtifactStore.getState().submitComment("a1", "hi")).rejects.toMatchObject({ name: "ApiError" });
    expect(useToastStore.getState().toasts.filter((t) => t.title === "Daemon restarted")).toHaveLength(1);

    // NOW the WS reconnect delivers daemon B's `connected`. Its store guard
    // (previous=daemon-A !== daemon-B) does NOT suppress — only the shared latch
    // stops a second toast.
    activeAdapter.emit({
      type: "connected", projectRoot: "/p", daemonStartedAt: "daemon-B",
      state: { sessionId: "s1", artifacts: [], comments: [], requests: [], decisions: [] },
    });
    await flush();
    expect(useToastStore.getState().toasts.filter((t) => t.title === "Daemon restarted")).toHaveLength(1);
  });

  it("does NOT toast when reconnect carries the SAME daemonStartedAt (normal WS reconnect)", async () => {
    const { useToastStore } = await import("../toast");
    useToastStore.getState().dismissAll();
    useConnectionStore.getState().connect();
    const startedAt = "2026-04-25T12:00:00.000Z";
    activeAdapter.emit({
      type: "connected", projectRoot: "/p", daemonStartedAt: startedAt,
      state: { sessionId: "s1", artifacts: [], comments: [], requests: [], decisions: [] },
    });
    await flush();
    activeAdapter.emit({
      type: "connected", projectRoot: "/p", daemonStartedAt: startedAt,
      state: { sessionId: "s1", artifacts: [], comments: [], requests: [], decisions: [] },
    });
    await flush();
    expect(useToastStore.getState().toasts).toHaveLength(0);
  });

  it("does NOT toast when daemon omits daemonStartedAt (back-compat with older daemons)", async () => {
    const { useToastStore } = await import("../toast");
    useToastStore.getState().dismissAll();
    useConnectionStore.getState().connect();
    activeAdapter.emit({
      type: "connected", projectRoot: "/p", daemonStartedAt: "2026-04-25T12:00:00.000Z",
      state: { sessionId: "s1", artifacts: [], comments: [], requests: [], decisions: [] },
    });
    await flush();
    // Reconnect to an older daemon with no daemonStartedAt field.
    activeAdapter.emit({
      type: "connected", projectRoot: "/p",
      state: { sessionId: "s1", artifacts: [], comments: [], requests: [], decisions: [] },
    });
    await flush();
    expect(useToastStore.getState().toasts).toHaveLength(0);
  });

  describe("connection_refused — the human must see WHY and get back in", () => {
    async function refuse(info: ConnectionRefusal) {
      const { useToastStore } = await import("../toast");
      useToastStore.getState().dismissAll();
      useConnectionStore.getState().connect();
      activeAdapter.triggerConnectionRefused(info);
      await flush();
      return useToastStore.getState().toasts;
    }

    it("surfaces the daemon's reason as a sticky toast with a retry affordance", async () => {
      const toasts = await refuse({
        code: "session_review_conflict",
        sessionId: "s1",
        message: "Session state requires review before reconnecting.",
      });
      expect(toasts).toHaveLength(1);
      const toast = toasts[0]!;
      expect(toast.kind).toBe("error");
      expect(toast.title).toBe("Session review conflict");
      // UI copy is fixed and safe; it never reflects arbitrary wire text.
      expect(toast.body).toContain("persisted session state changed after review");
      expect(toast.body).not.toContain("private server detail");
      expect(toast.body).toContain("Affected session: s1.");
      expect(toast.ttl).toBe(0); // sticky: the loop is stopped, so nothing else will remind them
      expect(toast.action?.label).toBe("Retry connecting");
      expect(useConnectionStore.getState().connected).toBe(false);

      toast.action?.onClick();
      expect(activeAdapter.retryAfterRefusalCalls).toBe(1);
    });

    it("names the blocked session instead of blaming the one this tab shows", async () => {
      const { useToastStore } = await import("../toast");
      useToastStore.getState().dismissAll();
      useConnectionStore.getState().connect();
      activeAdapter.emit({
        type: "connected", projectRoot: "/p",
        state: { sessionId: "viewed", artifacts: [], comments: [] },
      });
      await flush();
      useToastStore.getState().dismissAll();

      activeAdapter.triggerConnectionRefused({
        code: "session_review_conflict",
        sessionId: "frozen",
        message: "Session state requires review before reconnecting.",
      });
      await flush();

      const body = useToastStore.getState().toasts[0]!.body!;
      expect(body).toContain("The blocked session is frozen");
      expect(body).toContain("not viewed");
    });

    it("admits it does not know the session rather than inventing one", async () => {
      const toasts = await refuse({ message: "Session state is temporarily unavailable." });
      expect(toasts[0]!.title).toBe("Session state temporarily unavailable");
      expect(toasts[0]!.body).toContain("bounded backoff");
      expect(toasts[0]!.body).not.toContain("review conflict");
      expect(toasts[0]!.body).not.toContain("Session state is temporarily unavailable.");
    });
  });
});
