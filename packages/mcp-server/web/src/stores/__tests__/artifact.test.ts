import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { useArtifactStore } from "../artifact";
import { useReplayStore, replayRehydrateSettled } from "../replay";
import type { Artifact, Comment } from "@deeppairing/shared";

function artifact(id: string, overrides: Partial<Artifact> = {}): Artifact {
  return {
    id,
    sessionId: "s1",
    type: "research",
    version: 1,
    parentId: null,
    title: `Artifact ${id}`,
    status: "draft",
    content: {},
    agentReasoning: null,
    createdAt: "2026-04-16T10:00:00.000Z",
    updatedAt: "2026-04-16T10:00:00.000Z",
    ...overrides,
  };
}

function comment(id: string, artifactId: string, overrides: Partial<Comment> = {}): Comment {
  return {
    id,
    sessionId: "s1",
    target: { artifactId },
    parentCommentId: null,
    author: "human",
    content: `comment ${id}`,
    acknowledged: false,
    createdAt: "2026-04-16T10:00:00.000Z",
    ...overrides,
  };
}

beforeEach(() => {
  useArtifactStore.getState().reset();
  // Silence network calls from mutators we don't exercise in these tests
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) }));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("artifact store — addArtifact", () => {
  it("appends the artifact and auto-selects the first one", () => {
    useArtifactStore.getState().addArtifact(artifact("a1"));
    const state = useArtifactStore.getState();
    expect(state.artifacts).toHaveLength(1);
    expect(state.selectedArtifactId).toBe("a1");
  });

  it("does NOT clobber the selection when a later artifact arrives", () => {
    const s = useArtifactStore.getState();
    s.addArtifact(artifact("a1"));
    s.addArtifact(artifact("a2"));
    expect(useArtifactStore.getState().selectedArtifactId).toBe("a1");
  });

  it("marks newly-arrived artifacts as unread when something else is selected", () => {
    const s = useArtifactStore.getState();
    s.addArtifact(artifact("a1"));
    // a1 is selected; a2 should show up in unreadIds
    s.addArtifact(artifact("a2"));
    expect(useArtifactStore.getState().unreadIds).toEqual(["a2"]);
    // a3 piles on
    s.addArtifact(artifact("a3"));
    expect(useArtifactStore.getState().unreadIds).toEqual(["a2", "a3"]);
  });

  it("dedupes by id — repeated artifact_created events don't multiply (U0.1)", () => {
    const s = useArtifactStore.getState();
    s.addArtifact(artifact("a1"));
    s.addArtifact(artifact("a1"));
    s.addArtifact(artifact("a1"));
    expect(useArtifactStore.getState().artifacts).toHaveLength(1);
  });

  it("merges fields on re-add so a status-bearing rebroadcast can update in place", () => {
    const s = useArtifactStore.getState();
    s.addArtifact(artifact("a1", { title: "v1", status: "draft" }));
    s.addArtifact(artifact("a1", { title: "v1", status: "approved" }));
    expect(useArtifactStore.getState().artifacts[0]!.status).toBe("approved");
  });
});

describe("artifact store — selectArtifact", () => {
  it("clears the selected artifact's unreadIds entry", () => {
    const s = useArtifactStore.getState();
    s.addArtifact(artifact("a1"));
    s.addArtifact(artifact("a2"));
    expect(useArtifactStore.getState().unreadIds).toContain("a2");
    s.selectArtifact("a2");
    expect(useArtifactStore.getState().selectedArtifactId).toBe("a2");
    expect(useArtifactStore.getState().unreadIds).not.toContain("a2");
  });

  it("accepts null to deselect", () => {
    const s = useArtifactStore.getState();
    s.addArtifact(artifact("a1"));
    s.selectArtifact(null);
    expect(useArtifactStore.getState().selectedArtifactId).toBeNull();
  });
});

describe("artifact store — updateArtifact", () => {
  it("patches status in place, leaving other fields intact", () => {
    const s = useArtifactStore.getState();
    s.addArtifact(artifact("a1", { title: "Keep me" }));
    s.updateArtifact("a1", "approved");
    const a = useArtifactStore.getState().artifacts[0]!;
    expect(a.status).toBe("approved");
    expect(a.title).toBe("Keep me");
  });

  it("updates version when provided", () => {
    const s = useArtifactStore.getState();
    s.addArtifact(artifact("a1", { version: 1 }));
    s.updateArtifact("a1", "superseded", 2);
    expect(useArtifactStore.getState().artifacts[0]!.version).toBe(2);
  });

  it("is a no-op for unknown ids (no throw)", () => {
    const s = useArtifactStore.getState();
    s.addArtifact(artifact("a1"));
    expect(() => s.updateArtifact("art_nope", "approved")).not.toThrow();
    expect(useArtifactStore.getState().artifacts[0]!.status).toBe("draft");
  });
});

describe("artifact store — successor ownership", () => {
  it.each([
    { case: "only a foreign child", sameSessionChild: false, expected: "v1" },
    { case: "a same-session child after a foreign child", sameSessionChild: true, expected: "v2" },
  ])("stays in the artifact's session with $case", ({ sameSessionChild, expected }) => {
    const s = useArtifactStore.getState();
    s.addArtifact(artifact("v1"));
    s.addArtifact(artifact("foreign", { sessionId: "s2", parentId: "v1", version: 2 }));
    if (sameSessionChild) s.addArtifact(artifact("v2", { parentId: "v1", version: 2 }));

    // The status event follows a loaded successor only within the same session.
    s.updateArtifact("v1", "superseded");
    expect(useArtifactStore.getState()).toMatchObject({
      selectedArtifactId: expected, unreadIds: ["foreign"],
    });

    // Selecting the stale ID again applies the same ownership rule.
    s.selectArtifact(null);
    s.selectArtifact("v1");
    expect(useArtifactStore.getState()).toMatchObject({
      selectedArtifactId: expected, unreadIds: ["foreign"],
    });
  });
});

describe("artifact store — addComment", () => {
  it("groups comments by target artifact id", () => {
    const s = useArtifactStore.getState();
    s.addComment(comment("c1", "a1"));
    s.addComment(comment("c2", "a1"));
    s.addComment(comment("c3", "a2"));
    const { comments } = useArtifactStore.getState();
    expect(comments["a1"]).toHaveLength(2);
    expect(comments["a2"]).toHaveLength(1);
    expect(comments["a1"]![0]!.id).toBe("c1");
    expect(comments["a1"]![1]!.id).toBe("c2");
  });

  it("can carry __session__ target for free-form messages", () => {
    const s = useArtifactStore.getState();
    s.addComment(comment("c1", "__session__"));
    expect(useArtifactStore.getState().comments["__session__"]).toHaveLength(1);
  });

  it("dedupes by id — repeated WS broadcasts for the same comment don't multiply (U0.1)", () => {
    // Field bug: a single posted comment visibly multiplied while the user
    // sat on the page because the WebSocket replayed `comment_added` (or
    // re-hydrated initial state) and the store blindly appended each time.
    const s = useArtifactStore.getState();
    const c = comment("c_dup", "a1");
    s.addComment(c);
    s.addComment(c);
    s.addComment({ ...c, content: "ignored — same id wins" });
    const { comments } = useArtifactStore.getState();
    expect(comments["a1"]).toHaveLength(1);
    expect(comments["a1"]![0]!.id).toBe("c_dup");
  });
});

describe("artifact store — reset", () => {
  it("wipes artifacts, comments, selection, and unreadIds", () => {
    const s = useArtifactStore.getState();
    s.addArtifact(artifact("a1"));
    s.addArtifact(artifact("a2"));
    s.addComment(comment("c1", "a1"));
    s.reset();
    const after = useArtifactStore.getState();
    expect(after.artifacts).toEqual([]);
    expect(after.comments).toEqual({});
    expect(after.selectedArtifactId).toBeNull();
    expect(after.unreadIds).toEqual([]);
  });
});

describe("artifact store — mutation error surfacing (U3)", () => {
  // Pre-U3 every mutator dropped fetch responses on the floor; a 4xx/5xx
  // was indistinguishable from success. Now every failure throws and the
  // store toasts so the user reacts instead of waiting on something that
  // never landed.
  it("submitComment toasts an error when the daemon returns 409 no_active_session", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(
      JSON.stringify({ error: "x", code: "no_active_session" }),
      { status: 409, headers: { "Content-Type": "application/json" } },
    )));
    const { useToastStore } = await import("../toast");
    useToastStore.getState().dismissAll();
    const s = useArtifactStore.getState();
    await expect(s.submitComment("a1", "hi")).rejects.toMatchObject({ name: "ApiError" });
    const toasts = useToastStore.getState().toasts;
    expect(toasts).toHaveLength(1);
    expect(toasts[0]!.kind).toBe("error");
    expect(toasts[0]!.title).toBe("Send comment failed");
  });

  it("updateArtifactStatus toasts a status-specific title on failure", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("oops", { status: 500 })));
    const { useToastStore } = await import("../toast");
    useToastStore.getState().dismissAll();
    const s = useArtifactStore.getState();
    await expect(s.updateArtifactStatus("a1", "approved")).rejects.toBeDefined();
    const toasts = useToastStore.getState().toasts;
    expect(toasts[0]!.title).toBe("Approve failed");
  });

  it("updateArtifactStatus optimistically flips local status so a dismissed draft leaves the 'waiting' set without the WS broadcast", async () => {
    // Regression: dismissing a draft persisted obsolete server-side but the
    // local artifact stayed `draft` (no optimistic update), so it kept
    // rendering as "waiting for you" until a session-scoped artifact_updated
    // broadcast arrived — which never reaches a tab viewing a project it
    // switched into. The optimistic flip must happen regardless of the WS.
    const s = useArtifactStore.getState();
    s.addArtifact(artifact("d1", { type: "decision", status: "draft" }));
    // Don't await: status must already be optimistic before the POST settles.
    const p = s.updateArtifactStatus("d1", "obsolete");
    expect(useArtifactStore.getState().artifacts[0]!.status).toBe("obsolete");
    await p;
    expect(useArtifactStore.getState().artifacts[0]!.status).toBe("obsolete");
  });

  it("updateArtifactStatus rolls back the optimistic status change on failure", async () => {
    const s = useArtifactStore.getState();
    s.addArtifact(artifact("d1", { type: "decision", status: "draft" }));
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("oops", { status: 500 })));
    const { useToastStore } = await import("../toast");
    useToastStore.getState().dismissAll();
    await expect(s.updateArtifactStatus("d1", "obsolete")).rejects.toBeDefined();
    // After rollback the draft is back so it isn't silently hidden from review.
    expect(useArtifactStore.getState().artifacts[0]!.status).toBe("draft");
  });

  it("updateArtifactStatus rollback is SURGICAL — a WS artifact that arrived mid-flight survives", async () => {
    // The rollback used to restore a whole-array snapshot captured BEFORE the
    // POST, so an artifact_created that arrived over the WS while the request
    // was in flight got erased on failure. Surgical rollback reverts only the
    // one artifact's status and leaves everything else as-is.
    const s = useArtifactStore.getState();
    s.addArtifact(artifact("a1", { status: "draft" }));
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => {
      // Simulate a session-scoped WS broadcast landing mid-request.
      useArtifactStore.getState().addArtifact(artifact("ws-arrival", { status: "draft" }));
      return new Response("oops", { status: 500 });
    }));
    await expect(s.updateArtifactStatus("a1", "approved")).rejects.toBeDefined();
    const ids = useArtifactStore.getState().artifacts.map((a) => a.id);
    expect(ids).toContain("ws-arrival"); // not erased by the rollback
    expect(useArtifactStore.getState().artifacts.find((a) => a.id === "a1")?.status).toBe("draft"); // reverted
  });

  it("submitComment rollback is SURGICAL — only the provisional is removed, a mid-flight WS comment survives", async () => {
    const s = useArtifactStore.getState();
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => {
      // A real comment_added for the SAME artifact arrives over the WS while
      // the send is in flight; it must outlive the failed provisional.
      useArtifactStore.getState().addComment(comment("ws-c", "a1"));
      return new Response("oops", { status: 500 });
    }));
    const { useToastStore } = await import("../toast");
    useToastStore.getState().dismissAll();
    await expect(s.submitComment("a1", "my reply")).rejects.toBeDefined();
    const list = useArtifactStore.getState().comments["a1"] ?? [];
    expect(list.map((c) => c.id)).toEqual(["ws-c"]); // provisional gone, WS comment kept
  });

  it("resolveDecision optimistically marks the matching decision artifact approved so it leaves the 'waiting' set without the WS broadcast", async () => {
    const s = useArtifactStore.getState();
    s.addArtifact(artifact("dec-art", { type: "decision", status: "draft", content: { decisionId: "dec1", context: "c", options: [] } }));
    const p = s.resolveDecision("dec1", "o1");
    expect(useArtifactStore.getState().artifacts[0]!.status).toBe("approved");
    await p;
    expect(useArtifactStore.getState().artifacts[0]!.status).toBe("approved");
  });

  it("resolveDecision rolls back the optimistic approval on failure", async () => {
    const s = useArtifactStore.getState();
    s.addArtifact(artifact("dec-art", { type: "decision", status: "draft", content: { decisionId: "dec1", context: "c", options: [] } }));
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("oops", { status: 500 })));
    const { useToastStore } = await import("../toast");
    useToastStore.getState().dismissAll();
    await expect(s.resolveDecision("dec1", "o1")).rejects.toBeDefined();
    expect(useArtifactStore.getState().artifacts[0]!.status).toBe("draft");
  });

  it("submitComment optimistically shows the comment, then reconciles to the server comment (no dup)", async () => {
    const s = useArtifactStore.getState();
    const serverComment = {
      id: "srv1", sessionId: "s1", target: { artifactId: "a1" }, parentCommentId: null,
      author: "human", content: "hello", acknowledged: false, createdAt: "2026-01-01T00:00:00.000Z",
    };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(
      JSON.stringify({ comment: serverComment }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    )));
    const p = s.submitComment("a1", "hello");
    // Optimistic: a provisional comment is visible synchronously, before the POST resolves.
    const optimistic = useArtifactStore.getState().comments["a1"] ?? [];
    expect(optimistic.some((c) => c.content === "hello" && c.id.startsWith("local_"))).toBe(true);
    await p;
    // Reconciled: provisional swapped for the server id, exactly one record.
    expect((useArtifactStore.getState().comments["a1"] ?? []).map((c) => c.id)).toEqual(["srv1"]);
  });

  it("submitComment rolls back the optimistic comment on failure", async () => {
    const s = useArtifactStore.getState();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("oops", { status: 500 })));
    const { useToastStore } = await import("../toast");
    useToastStore.getState().dismissAll();
    await expect(s.submitComment("a1", "hello")).rejects.toBeDefined();
    expect(useArtifactStore.getState().comments["a1"] ?? []).toEqual([]);
    expect(useToastStore.getState().toasts[0]!.title).toBe("Send comment failed");
  });

  it("renameArtifact rolls back the optimistic title change on failure", async () => {
    const s = useArtifactStore.getState();
    s.addArtifact(artifact("a1", { title: "Original" }));
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("oops", { status: 500 })));
    const { useToastStore } = await import("../toast");
    useToastStore.getState().dismissAll();
    await expect(s.renameArtifact("a1", "New Name")).rejects.toBeDefined();
    // After rollback the title should be back to the original.
    expect(useArtifactStore.getState().artifacts[0]!.title).toBe("Original");
    expect(useToastStore.getState().toasts[0]!.title).toBe("Rename artifact failed");
  });

  it("BB10 — project_hash_mismatch toasts a sticky 'reload' action instead of the generic error copy", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(
      JSON.stringify({ error: "Project hash mismatch", code: "project_hash_mismatch", expected: "abc12345" }),
      { status: 403, headers: { "Content-Type": "application/json" } },
    )));
    const { useToastStore } = await import("../toast");
    useToastStore.getState().dismissAll();
    const s = useArtifactStore.getState();
    await expect(s.submitComment("a1", "hi")).rejects.toMatchObject({ name: "ApiError" });
    const toasts = useToastStore.getState().toasts;
    expect(toasts).toHaveLength(1);
    expect(toasts[0]!.kind).toBe("error");
    expect(toasts[0]!.title).toMatch(/stale daemon/i);
    expect(toasts[0]!.ttl).toBe(0); // sticky
    // #430 PR 5 — the one shared stale-daemon toast's wording (lib/daemon-restart).
    expect(toasts[0]!.action?.label).toBe("Reload to re-bind");
  });

  it("network-error rejection toasts the doctor hint", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));
    const { useToastStore } = await import("../toast");
    useToastStore.getState().dismissAll();
    const s = useArtifactStore.getState();
    await expect(s.submitComment("a1", "hi")).rejects.toBeDefined();
    expect(useToastStore.getState().toasts[0]!.body).toMatch(/init\.js doctor/i);
  });
});

describe("#182 — daemon-restart-under-tab (401-on-write identity check)", () => {
  // Field bug: the daemon restarted while a tab was open. The WS reconnected
  // (reads work) but the page's bearer token is stale, so a write 401s with a
  // raw "Authorization required" toast. A 401/403 must trigger an identity
  // check (/api/daemon-info) — only a CONFIRMED restart swaps the raw error for
  // the actionable reload toast; a genuine auth error keeps its own message.
  beforeEach(async () => {
    // This test file runs in the web-node env (no jsdom window). The tab
    // "booted" knowing daemon A's identity — expose it the way the real
    // connection store does, on window.__dpConnectionStore. Cleaned up by the
    // file-level afterEach (vi.unstubAllGlobals()).
    vi.stubGlobal("window", {
      __dpConnectionStore: { getState: () => ({ daemonStartedAt: "daemon-A", sessionId: "s1" }) },
    });
    // Clear the once-per-restart dedup latch so cases don't leak into each other
    // (this file does not resetModules between tests).
    const { __resetDaemonRestartToast } = await import("../../lib/daemon-restart");
    __resetDaemonRestartToast();
  });

  /** A fetch that 401s writes (stale bearer) but answers /api/daemon-info with
   *  `liveStartedAt`. */
  function stubAuthFailWithDaemonInfo(liveStartedAt: string) {
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async (url: any) => {
      if (String(url).includes("/api/daemon-info")) {
        return new Response(
          JSON.stringify({ pid: 2, startedAt: liveStartedAt, projectHash: "h" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({ error: "Authorization required for this action.", code: "daemon_auth_required" }),
        { status: 401, headers: { "Content-Type": "application/json" } },
      );
    }));
  }

  it("a 401 write + identity-CONFIRMED restart shows the reload toast (not the raw auth error)", async () => {
    // daemon-info reports a DIFFERENT startedAt than the tab knows → restart.
    stubAuthFailWithDaemonInfo("daemon-B");
    const { useToastStore } = await import("../toast");
    useToastStore.getState().dismissAll();
    const s = useArtifactStore.getState();
    await expect(s.submitComment("a1", "hi")).rejects.toMatchObject({ name: "ApiError" });
    const toasts = useToastStore.getState().toasts;
    expect(toasts).toHaveLength(1);
    expect(toasts[0]!.title).toBe("Daemon restarted");
    expect(toasts[0]!.ttl).toBe(0); // persistent
    expect(toasts[0]!.body).toMatch(/reload this tab/i);
    expect(toasts[0]!.action?.label).toBe("Reload");
    // The raw "Send comment failed" auth toast is NOT shown.
    expect(toasts.some((t) => t.title === "Send comment failed")).toBe(false);
  });

  it("a 401 write with the SAME daemon identity keeps the original auth error (genuine permissions issue)", async () => {
    // daemon-info reports the SAME startedAt the tab knows → not a restart.
    stubAuthFailWithDaemonInfo("daemon-A");
    const { useToastStore } = await import("../toast");
    useToastStore.getState().dismissAll();
    const s = useArtifactStore.getState();
    await expect(s.submitComment("a1", "hi")).rejects.toMatchObject({ name: "ApiError" });
    const toasts = useToastStore.getState().toasts;
    expect(toasts).toHaveLength(1);
    // Original error preserved — no restart toast.
    expect(toasts[0]!.title).toBe("Send comment failed");
    expect(toasts[0]!.body).toMatch(/authorization required/i);
    expect(toasts.some((t) => t.title === "Daemon restarted")).toBe(false);
  });

  it("does NOT restart-toast when the identity probe itself fails (daemon genuinely down)", async () => {
    // Write 401s AND /api/daemon-info is unreachable → cannot confirm a restart,
    // so we must not falsely claim one; the raw auth error stands.
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async (url: any) => {
      if (String(url).includes("/api/daemon-info")) throw new TypeError("Failed to fetch");
      return new Response(
        JSON.stringify({ error: "Authorization required for this action.", code: "daemon_auth_required" }),
        { status: 401, headers: { "Content-Type": "application/json" } },
      );
    }));
    const { useToastStore } = await import("../toast");
    useToastStore.getState().dismissAll();
    const s = useArtifactStore.getState();
    await expect(s.submitComment("a1", "hi")).rejects.toMatchObject({ name: "ApiError" });
    const toasts = useToastStore.getState().toasts;
    expect(toasts.some((t) => t.title === "Daemon restarted")).toBe(false);
    expect(toasts[0]!.title).toBe("Send comment failed");
  });

  it("a BURST of 401 writes against the SAME restarted daemon fires the reload toast exactly ONCE (latch, not the toast queue)", async () => {
    // Load-bearing dedup: the toast store's push() does NOT dedupe, so the
    // once-per-restart latch (restartToastFiredFor) is the SOLE guard against a
    // flurry of failed writes stacking N identical reload toasts. Two writes
    // fail 401 against the same restarted daemon (both confirm daemon-B) → ONE
    // reload toast, and BOTH raw auth errors suppressed. Neuter the latch and
    // the second write adds a second toast → this goes red.
    stubAuthFailWithDaemonInfo("daemon-B");
    const { useToastStore } = await import("../toast");
    useToastStore.getState().dismissAll();
    const s = useArtifactStore.getState();
    await expect(s.submitComment("a1", "one")).rejects.toMatchObject({ name: "ApiError" });
    await expect(s.submitComment("a1", "two")).rejects.toMatchObject({ name: "ApiError" });
    const toasts = useToastStore.getState().toasts;
    expect(toasts.filter((t) => t.title === "Daemon restarted")).toHaveLength(1);
    expect(toasts.some((t) => t.title === "Send comment failed")).toBe(false);
  });
});

describe("D9 (M10) — WS echo replaces the optimistic provisional", () => {
  it("a server comment matching a local_ provisional (author+content) replaces it in place", () => {
    const store = useArtifactStore.getState();
    const target = { artifactId: "art_1" } as any;
    store.addComment({
      id: "local_123", artifactId: "art_1", content: "great point", author: "human",
      createdAt: "2026-07-01T00:00:00.000Z", target,
    } as any);
    // The WS echo (server id) lands BEFORE the POST response swap.
    store.addComment({
      id: "cmt_srv", artifactId: "art_1", content: "great point", author: "human",
      createdAt: "2026-07-01T00:00:01.000Z", target,
    } as any);
    const bucket = useArtifactStore.getState().comments["art_1"];
    expect(bucket).toHaveLength(1);
    expect(bucket![0]!.id).toBe("cmt_srv");
  });

  it("distinct content does NOT replace — only true echoes collapse", () => {
    const store = useArtifactStore.getState();
    const target = { artifactId: "art_2" } as any;
    store.addComment({ id: "local_9", artifactId: "art_2", content: "first", author: "human", createdAt: "2026-07-01T00:00:00.000Z", target } as any);
    store.addComment({ id: "cmt_x", artifactId: "art_2", content: "second", author: "human", createdAt: "2026-07-01T00:00:01.000Z", target } as any);
    expect(useArtifactStore.getState().comments["art_2"]).toHaveLength(2);
  });
});

describe("F6 — mutations route by the OWNING session", () => {
  const art = (id: string, sessionId: string) =>
    ({
      id, sessionId, type: "research", version: 1, parentId: null,
      title: id, status: "draft", content: {}, agentReasoning: null,
      createdAt: "2026-07-01T00:00:00.000Z", updatedAt: "2026-07-01T00:00:00.000Z",
    }) as any;

  it("updateArtifactStatus on a merged FOREIGN artifact carries the owner's X-Session-Id", async () => {
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ status: "updated" }), { status: 200, headers: { "Content-Type": "application/json" } }),
    );
    vi.stubGlobal("fetch", fetchSpy);
    useArtifactStore.setState({ artifacts: [art("art_mine", "sess_tab"), art("art_foreign", "sess_owner")] });

    await useArtifactStore.getState().updateArtifactStatus("art_foreign", "approved");

    const [, init] = fetchSpy.mock.calls[0]!;
    // Pre-F6 this carried the TAB's session and the write silently no-op'd.
    expect((init.headers as Record<string, string>)["X-Session-Id"]).toBe("sess_owner");
  });

  it("markQuestionResolved routes by the COMMENT's owning session (the fifth route)", async () => {
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ status: "resolved" }), { status: 200, headers: { "Content-Type": "application/json" } }),
    );
    vi.stubGlobal("fetch", fetchSpy);
    useArtifactStore.setState({
      comments: {
        art_foreign: [{
          id: "cmt_q", artifactId: "art_foreign", sessionId: "sess_owner", author: "human",
          content: "?", intent: "question", createdAt: "2026-07-01T00:00:00.000Z",
          target: { artifactId: "art_foreign" },
        } as any],
      },
    });

    await useArtifactStore.getState().markQuestionResolved("cmt_q");

    const [, init] = fetchSpy.mock.calls[0]!;
    expect((init.headers as Record<string, string>)["X-Session-Id"]).toBe("sess_owner");
  });
});

describe("Bug A — cross-daemon mutation is refused (no silent approval loss)", () => {
  const art = (id: string, sessionId: string) =>
    ({
      id, sessionId, type: "research", version: 1, parentId: null,
      title: id, status: "draft", content: {}, agentReasoning: null,
      createdAt: "2026-07-01T00:00:00.000Z", updatedAt: "2026-07-01T00:00:00.000Z",
    }) as any;

  afterEach(() => {
    vi.useRealTimers(); // in case a test opted into fake timers
  });

  it("a mutation whose owner is STILL absent after a fresh refresh does NOT POST and surfaces the guard", async () => {
    // Tab bound to sess_tab; the daemon serves sess_tab only. art_foreign is
    // owned by sess_other (a different daemon) — a stray broadcast put it in
    // the store. An authoritative refresh confirms sess_other still isn't here,
    // so approving it must NOT fire the doomed POST.
    const refreshSessions = vi.fn(async () => true); // succeeds, but sess_other never appears
    vi.stubGlobal("window", {
      __dpConnectionStore: {
        getState: () => ({ sessionId: "sess_tab", activeSessions: [{ sessionId: "sess_tab" }], projectHash: "hX", refreshSessions }),
      },
    });
    const fetchSpy = vi.fn().mockResolvedValue(new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchSpy);
    const { useToastStore } = await import("../toast");
    useToastStore.getState().dismissAll();

    useArtifactStore.setState({ artifacts: [art("art_foreign", "sess_other")] });

    await expect(
      useArtifactStore.getState().updateArtifactStatus("art_foreign", "approved"),
    ).rejects.toThrow(/another|foreign|doesn't serve/i);

    // No POST fired — nothing to silently lose.
    expect(fetchSpy).not.toHaveBeenCalled();
    // And no optimistic flip left behind (guard runs BEFORE the patch).
    expect(useArtifactStore.getState().artifacts[0]!.status).toBe("draft");
    // Honest, sticky affordance with a re-bind action. The toast is pushed via
    // a lazy import (same pattern as assertNotReplay), so flush microtasks.
    await vi.waitFor(() => expect(useToastStore.getState().toasts).toHaveLength(1));
    const toasts = useToastStore.getState().toasts;
    expect(toasts[0]!.kind).toBe("error");
    expect(toasts[0]!.title).toMatch(/another project/i);
    expect(toasts[0]!.ttl).toBe(0);
    expect(toasts[0]!.action?.label).toBe("Reload");
    // The block was authoritative — it confirmed with a fresh fetch first.
    expect(refreshSessions).toHaveBeenCalledTimes(1);
  });

  it("a same-daemon session that only LAGS the activeSessions poll is NOT guarded once a fresh refresh includes it (global-tab repro)", async () => {
    // Global/aggregator tab (sessionId === null): sess_B's first artifact
    // arrived via the WS broadcast, but the 10s activeSessions poll hasn't
    // caught up yet, so sess_B is momentarily absent. The guard must confirm
    // with a fresh refresh — which now includes sess_B — and PROCEED, not
    // false-block a valid same-daemon approval.
    const conn: any = {
      sessionId: null,
      // Stale but HYDRATED (a sibling session already polled) — sess_B missing.
      activeSessions: [{ sessionId: "sess_A" }] as Array<{ sessionId: string }>,
      refreshSessions: vi.fn(async () => {
        conn.activeSessions = [{ sessionId: "sess_A" }, { sessionId: "sess_B" }]; // poll catches up
        return true;
      }),
    };
    vi.stubGlobal("window", { __dpConnectionStore: { getState: () => conn } });
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ status: "updated" }), { status: 200, headers: { "Content-Type": "application/json" } }),
    );
    vi.stubGlobal("fetch", fetchSpy);
    const { useToastStore } = await import("../toast");
    useToastStore.getState().dismissAll();

    useArtifactStore.setState({ artifacts: [art("art_b", "sess_B")] });
    await useArtifactStore.getState().updateArtifactStatus("art_b", "approved");

    // Proceeded: the POST fired with F6 owner routing and no false-block toast.
    expect(conn.refreshSessions).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect((fetchSpy.mock.calls[0]![1].headers as Record<string, string>)["X-Session-Id"]).toBe("sess_B");
    expect(useToastStore.getState().toasts).toHaveLength(0);
  });

  it("a failed refresh (network blip) PROCEEDS rather than false-blocking", async () => {
    // Suspected foreign, but the confirming refresh fails — staleness isn't
    // authoritative, so proceed (the POST 409s only in the rare genuine-foreign
    // + refresh-failure case, no worse than pre-guard).
    const refreshSessions = vi.fn(async () => false); // fetch failed
    vi.stubGlobal("window", {
      __dpConnectionStore: {
        getState: () => ({ sessionId: "sess_tab", activeSessions: [{ sessionId: "sess_tab" }], projectHash: "hX", refreshSessions }),
      },
    });
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ status: "updated" }), { status: 200, headers: { "Content-Type": "application/json" } }),
    );
    vi.stubGlobal("fetch", fetchSpy);
    const { useToastStore } = await import("../toast");
    useToastStore.getState().dismissAll();

    useArtifactStore.setState({ artifacts: [art("art_x", "sess_other")] });
    await useArtifactStore.getState().updateArtifactStatus("art_x", "approved");

    expect(refreshSessions).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledTimes(1); // proceeded
    expect(useToastStore.getState().toasts).toHaveLength(0); // no false-block toast
  });

  it("a HUNG refresh fails OPEN within the timeout (does not stall or false-block)", async () => {
    // Suspected foreign, but the confirming refreshSessions() never resolves
    // (daemon hung). The guard must not wait on the browser's default fetch
    // timeout — it bounds the confirm with its own ~4s race and fails open.
    vi.useFakeTimers();
    const refreshSessions = vi.fn(() => new Promise<boolean>(() => {})); // never settles
    vi.stubGlobal("window", {
      __dpConnectionStore: {
        getState: () => ({ sessionId: "sess_tab", activeSessions: [{ sessionId: "sess_tab" }], projectHash: "hX", refreshSessions }),
      },
    });
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ status: "updated" }), { status: 200, headers: { "Content-Type": "application/json" } }),
    );
    vi.stubGlobal("fetch", fetchSpy);
    const { useToastStore } = await import("../toast");
    useToastStore.getState().dismissAll();

    useArtifactStore.setState({ artifacts: [art("art_x", "sess_other")] });
    const p = useArtifactStore.getState().updateArtifactStatus("art_x", "approved");
    // Drive the guard's internal timeout; the mutation resolves via fail-open.
    await vi.advanceTimersByTimeAsync(4000);
    await p;

    expect(refreshSessions).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledTimes(1); // proceeded within the timeout
    expect(useToastStore.getState().toasts).toHaveLength(0); // no false-block
    vi.useRealTimers();
  });

  it("a SAME-daemon multi-session mutation still POSTs normally with ZERO extra fetch (F6 common case, no regression)", async () => {
    // Both the tab session AND the owning session are served by THIS daemon
    // (the owner is in activeSessions — a MultiAgentSync-merged sibling).
    const refreshSessions = vi.fn(async () => true);
    vi.stubGlobal("window", {
      __dpConnectionStore: {
        getState: () => ({
          sessionId: "sess_tab",
          activeSessions: [{ sessionId: "sess_tab" }, { sessionId: "sess_sibling" }],
          projectHash: "hX",
          refreshSessions,
        }),
      },
    });
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ status: "updated" }), { status: 200, headers: { "Content-Type": "application/json" } }),
    );
    vi.stubGlobal("fetch", fetchSpy);

    useArtifactStore.setState({ artifacts: [art("art_sibling", "sess_sibling")] });
    await useArtifactStore.getState().updateArtifactStatus("art_sibling", "approved");

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [, init] = fetchSpy.mock.calls[0]!;
    // F6 owner routing intact.
    expect((init.headers as Record<string, string>)["X-Session-Id"]).toBe("sess_sibling");
    // Same-daemon → hash/token still attached.
    expect((init.headers as Record<string, string>)["X-Project-Hash"]).toBe("hX");
    // Zero extra cost: the common path short-circuits before any confirm fetch.
    expect(refreshSessions).not.toHaveBeenCalled();
  });

  it("sessionHeaders drops the current daemon's hash/token for an explicit FOREIGN owner", async () => {
    const { sessionHeaders } = await import("../../lib/api");
    vi.stubGlobal("window", {
      __dpConnectionStore: {
        getState: () => ({ sessionId: "sess_tab", activeSessions: [{ sessionId: "sess_tab" }], projectHash: "hX" }),
      },
      __deepPairingToken: "tok_current",
    });
    const h = sessionHeaders("sess_other");
    // The owning session id is still routed…
    expect(h["X-Session-Id"]).toBe("sess_other");
    // …but the CURRENT daemon's hash/token are withheld (they'd guarantee a 409).
    expect(h["X-Project-Hash"]).toBeUndefined();
    expect(h["Authorization"]).toBeUndefined();
  });
});

describe("F12 — the store refuses ALL mutations during replay (the mouse path)", () => {
  const art = (id: string) =>
    ({
      id, sessionId: "s_hist", type: "research", version: 1, parentId: null,
      title: id, status: "draft", content: {}, agentReasoning: null,
      createdAt: "2026-07-01T00:00:00.000Z", updatedAt: "2026-07-01T00:00:00.000Z",
    }) as any;

  beforeEach(() => {
    useReplayStore.setState({ active: true } as any);
  });
  afterEach(() => {
    useReplayStore.getState().exitReplay();
  });

  it("all five mutations REJECT (toast-then-throw, so callers' catch paths preserve drafts) — zero fetches", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    useArtifactStore.setState({ artifacts: [art("a_h")] });

    // THROW, not silent return (review): a silent return ran every caller's
    // SUCCESS path — composers wiped drafts, send-back showed a false
    // terminal "sent" state.
    const store = useArtifactStore.getState();
    await expect(store.updateArtifactStatus("a_h", "approved")).rejects.toThrow(/disabled during replay/);
    await expect(store.submitComment("a_h", "into the past")).rejects.toThrow(/disabled during replay/);
    await expect(store.renameArtifact("a_h", "rewritten history")).rejects.toThrow(/disabled during replay/);
    await expect(store.resolveDecision("dec_h", "o1")).rejects.toThrow(/disabled during replay/);
    await expect(store.markQuestionResolved("cmt_h")).rejects.toThrow(/disabled during replay/);

    expect(fetchSpy).not.toHaveBeenCalled();
    // The artifact is untouched (no optimistic flip either).
    expect(useArtifactStore.getState().artifacts[0]!.status).toBe("draft");
    const { useToastStore } = await import("../../stores/toast");
    expect(
      useToastStore.getState().toasts.filter((t) => t.title.includes("disabled during replay")),
    ).toHaveLength(5);
  });

  it("mutations work again after exitReplay", async () => {
    useReplayStore.getState().exitReplay();
    await replayRehydrateSettled();
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ status: "updated" }), { status: 200, headers: { "Content-Type": "application/json" } }),
    );
    vi.stubGlobal("fetch", fetchSpy);
    useArtifactStore.setState({ artifacts: [art("a_live")] });
    await useArtifactStore.getState().updateArtifactStatus("a_live", "approved");
    expect(fetchSpy).toHaveBeenCalled();
  });
});

describe("#393 review (Sol 2) — submitRequest reconciliation is fenced at the store boundary", () => {
  afterEach(async () => {
    const { useConnectionStore } = await import("../connection");
    useConnectionStore.setState({ adapter: null, sessionId: null } as any);
  });

  it("a real switchSession mid-flight keeps the OLD session's request out of the NEW session's store", async () => {
    const { useConnectionStore } = await import("../connection");
    const { useToastStore } = await import("../toast");
    useToastStore.getState().dismissAll();

    let resolveRequest!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => { resolveRequest = resolve; });
    vi.stubGlobal("fetch", vi.fn(() => pending));

    // The real switchSession only runs with a switch-capable adapter bound;
    // a minimal fake is enough, and its call is the last statement AFTER the
    // artifact-store reset, so it doubles as an observable settle for it.
    const switched: string[] = [];
    useConnectionStore.setState({
      sessionId: "s1",
      adapter: { switchSession: (id: string) => switched.push(id) },
    } as any);

    const submitted = useArtifactStore.getState().submitRequest("explain this", "explain");
    expect(useArtifactStore.getState().requests).toHaveLength(1); // optimistic provisional

    useConnectionStore.getState().switchSession("s2");
    await vi.waitFor(() => expect(switched).toEqual(["s2"]));
    // The real reset wiped the provisional along with everything else.
    expect(useArtifactStore.getState().requests).toHaveLength(0);

    resolveRequest(new Response(JSON.stringify({
      request: { id: "req_old_session", text: "explain this", intent: "explain", createdAt: new Date().toISOString() },
    }), { status: 200, headers: { "Content-Type": "application/json" } }));

    // Awaiting the submitRequest promise itself is the completion signal —
    // fully deterministic, no guessed microtask budget.
    const record = await submitted;

    // The submission stays DURABLE: the POST carried s1's X-Session-Id, the
    // server kept it, and the caller still gets the server record back.
    expect(record.id).toBe("req_old_session");
    // ...but it is not painted into s2's UI, and nothing is announced there.
    expect(useArtifactStore.getState().requests).toHaveLength(0);
    expect(useToastStore.getState().toasts).toHaveLength(0);
  });

  it("without a reset in between, the provisional is still reconciled to the server record", async () => {
    // The control case: the fence must not break the ordinary path.
    const { useConnectionStore } = await import("../connection");
    useConnectionStore.setState({ sessionId: "s1", adapter: null } as any);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({
      request: { id: "req_same_session", text: "explain this", intent: "explain", createdAt: new Date().toISOString() },
    }), { status: 200, headers: { "Content-Type": "application/json" } })));

    await useArtifactStore.getState().submitRequest("explain this", "explain");

    const requests = useArtifactStore.getState().requests;
    expect(requests).toHaveLength(1);
    expect(requests[0]!.id).toBe("req_same_session");
  });

  // #393 review (Sol 3) — the FAILURE half of the same fence.
  it("a rejection AFTER a real switchSession leaves the NEW session's request alone, even when the provisional ids collide", async () => {
    const { useConnectionStore } = await import("../connection");
    const { useToastStore } = await import("../toast");
    useToastStore.getState().dismissAll();

    // Provisional ids are `local_req_${Date.now().toString(36)}` and nothing
    // else, so two submits in the same millisecond collide. Pinning Date.now
    // makes that collision deterministic instead of a timing accident — it is
    // exactly the state Sol reproduced, forced rather than waited for.
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
    try {
      let rejectA!: (err: unknown) => void;
      const pendingA = new Promise<Response>((_resolve, reject) => { rejectA = reject; });
      vi.stubGlobal("fetch", vi.fn()
        .mockReturnValueOnce(pendingA)
        .mockReturnValueOnce(new Promise<Response>(() => { /* B stays in flight */ })));

      const switched: string[] = [];
      useConnectionStore.setState({
        sessionId: "s1",
        adapter: { switchSession: (id: string) => switched.push(id) },
      } as any);

      const submittedA = useArtifactStore.getState().submitRequest("A's request", "explain");
      const provisionalA = useArtifactStore.getState().requests[0]!.id;

      useConnectionStore.getState().switchSession("s2");
      await vi.waitFor(() => expect(switched).toEqual(["s2"]));
      expect(useArtifactStore.getState().requests).toHaveLength(0);

      const submittedB = useArtifactStore.getState().submitRequest("B's request", "explain");
      const provisionalB = useArtifactStore.getState().requests[0]!.id;
      expect(provisionalB).toBe(provisionalA); // the same-millisecond collision, forced

      rejectA(new TypeError("Failed to fetch"));
      // A's rejection still propagates to ITS caller, unchanged.
      await expect(submittedA).rejects.toMatchObject({ code: "network_error" });

      // ...but it must not roll back B's optimistic request, and must not
      // announce an old session's failure in the new session's context.
      const requests = useArtifactStore.getState().requests;
      expect(requests).toHaveLength(1);
      expect(requests[0]!.text).toBe("B's request");
      expect(useToastStore.getState().toasts).toHaveLength(0);
      void submittedB;
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("without a reset in between, a rejection still rolls the provisional back and toasts (positive control)", async () => {
    const { useConnectionStore } = await import("../connection");
    const { useToastStore } = await import("../toast");
    useToastStore.getState().dismissAll();
    useConnectionStore.setState({ sessionId: "s1", adapter: null } as any);
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));

    await expect(
      useArtifactStore.getState().submitRequest("explain this", "explain"),
    ).rejects.toMatchObject({ code: "network_error" });

    expect(useArtifactStore.getState().requests).toHaveLength(0);
    const toasts = useToastStore.getState().toasts;
    expect(toasts).toHaveLength(1);
    expect(toasts[0]!.kind).toBe("error");
  });
});

describe("#407 — submitComment reconciliation is fenced at the store boundary", () => {
  const ok = (body: unknown) =>
    new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
  const serverComment = (id: string, artifactId: string, content: string, extra: Partial<Comment> = {}) =>
    comment(id, artifactId, { content, ...extra });
  function deferred() {
    let resolve!: (r: Response) => void;
    let reject!: (e: unknown) => void;
    const promise = new Promise<Response>((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
  }
  async function bindS1() {
    const { useConnectionStore } = await import("../connection");
    const { useToastStore } = await import("../toast");
    useToastStore.getState().dismissAll();
    const switched: string[] = [];
    useConnectionStore.setState({
      sessionId: "s1",
      adapter: { switchSession: (id: string) => switched.push(id) },
    } as any);
    const switchTo = async (id: string) => {
      const n = switched.length;
      useConnectionStore.getState().switchSession(id);
      await vi.waitFor(() => expect(switched).toHaveLength(n + 1));
    };
    return { switchTo, toasts: () => useToastStore.getState().toasts };
  }
  afterEach(async () => {
    const { useConnectionStore } = await import("../connection");
    useConnectionStore.setState({ adapter: null, sessionId: null } as any);
  });

  it("SUCCESS after a real switchSession: A's comment is NOT painted into B's store", async () => {
    const { switchTo, toasts } = await bindS1();
    const d = deferred();
    vi.stubGlobal("fetch", vi.fn(() => d.promise));
    const submitted = useArtifactStore.getState().submitComment("a_old", "A's note");
    expect(useArtifactStore.getState().comments.a_old).toHaveLength(1); // provisional
    await switchTo("s2");
    expect(useArtifactStore.getState().comments).toEqual({});
    d.resolve(ok({ comment: serverComment("c_old_session", "a_old", "A's note") }));
    await expect(submitted).resolves.toBeUndefined(); // the caller's success is unchanged
    expect(useArtifactStore.getState().comments).toEqual({});
    expect(toasts()).toHaveLength(0);
  });

  it("SUCCESS in the same session: the provisional still reconciles to the server comment", async () => {
    await bindS1();
    const d = deferred();
    vi.stubGlobal("fetch", vi.fn(() => d.promise));
    const submitted = useArtifactStore.getState().submitComment("a1", "note");
    d.resolve(ok({ comment: serverComment("c_same", "a1", "note") }));
    await submitted;
    expect(useArtifactStore.getState().comments.a1!.map((c) => c.id)).toEqual(["c_same"]);
    // The WS echo still collapses into the one record (dedupe by id).
    useArtifactStore.getState().addComment(serverComment("c_same", "a1", "note"));
    expect(useArtifactStore.getState().comments.a1).toHaveLength(1);
  });

  it("FAILURE after a real switchSession: no rollback bucket, no toast in B, B's own comment untouched; the caller still rejects", async () => {
    const { switchTo, toasts } = await bindS1();
    const dA = deferred();
    vi.stubGlobal("fetch", vi.fn()
      .mockReturnValueOnce(dA.promise)
      .mockReturnValueOnce(new Promise<Response>(() => { /* B stays in flight */ })));
    const submittedA = useArtifactStore.getState().submitComment("a_shared", "A's note");
    await switchTo("s2");
    void useArtifactStore.getState().submitComment("a_shared", "B's note");
    dA.reject(new TypeError("Failed to fetch"));
    await expect(submittedA).rejects.toMatchObject({ code: "network_error" });
    const list = useArtifactStore.getState().comments.a_shared!;
    expect(list.map((c) => c.content)).toEqual(["B's note"]);
    expect(toasts()).toHaveLength(0);
  });

  it("FAILURE after a switch leaves no empty stale bucket for an artifact B never had", async () => {
    const { switchTo } = await bindS1();
    const d = deferred();
    vi.stubGlobal("fetch", vi.fn(() => d.promise));
    const submitted = useArtifactStore.getState().submitComment("a_only_in_A", "A's note");
    await switchTo("s2");
    d.reject(new TypeError("Failed to fetch"));
    await expect(submitted).rejects.toBeTruthy();
    expect("a_only_in_A" in useArtifactStore.getState().comments).toBe(false);
  });

  it("FAILURE in the same session: surgical rollback + an error toast (unchanged)", async () => {
    const { toasts } = await bindS1();
    useArtifactStore.getState().addComment(comment("c_keep", "a1"));
    const d = deferred();
    vi.stubGlobal("fetch", vi.fn(() => d.promise));
    const submitted = useArtifactStore.getState().submitComment("a1", "doomed");
    d.reject(new TypeError("Failed to fetch"));
    await expect(submitted).rejects.toBeTruthy();
    expect(useArtifactStore.getState().comments.a1!.map((c) => c.id)).toEqual(["c_keep"]);
    expect(toasts().some((t) => /comment/i.test(t.title))).toBe(true);
  });

  it("a session-level (__session__) reply started in A stays out of B", async () => {
    const { switchTo, toasts } = await bindS1();
    const d = deferred();
    vi.stubGlobal("fetch", vi.fn(() => d.promise));
    const submitted = useArtifactStore.getState().submitComment("__session__", "A's reply", undefined, { parentCommentId: "q_A" });
    await switchTo("s2");
    d.resolve(ok({ comment: serverComment("c_sess_A", "__session__", "A's reply", { parentCommentId: "q_A" }) }));
    await submitted;
    expect(useArtifactStore.getState().comments.__session__).toBeUndefined();
    expect(toasts()).toHaveLength(0);
  });

  it("A → B → A: the late completion does not repaint; the returning session's echo adds it exactly once", async () => {
    const { switchTo } = await bindS1();
    const d = deferred();
    vi.stubGlobal("fetch", vi.fn(() => d.promise));
    const submitted = useArtifactStore.getState().submitComment("a1", "round trip");
    await switchTo("s2");
    await switchTo("s1");
    d.resolve(ok({ comment: serverComment("c_rt", "a1", "round trip") }));
    await submitted;
    expect(useArtifactStore.getState().comments.a1).toBeUndefined();
    // Back in A, the record arrives through A's snapshot / comment_added echo.
    useArtifactStore.getState().addComment(serverComment("c_rt", "a1", "round trip"));
    useArtifactStore.getState().addComment(serverComment("c_rt", "a1", "round trip"));
    expect(useArtifactStore.getState().comments.a1!.map((c) => c.id)).toEqual(["c_rt"]);
  });

  it("a same-session HYDRATION (reset) mid-flight is fenced too; the snapshot is authoritative", async () => {
    await bindS1();
    const d = deferred();
    vi.stubGlobal("fetch", vi.fn(() => d.promise));
    const submitted = useArtifactStore.getState().submitComment("a1", "hydrated");
    useArtifactStore.getState().reset();
    useArtifactStore.getState().addComment(serverComment("c_h", "a1", "hydrated")); // from the snapshot
    d.resolve(ok({ comment: serverComment("c_h", "a1", "hydrated") }));
    await submitted;
    expect(useArtifactStore.getState().comments.a1!.map((c) => c.id)).toEqual(["c_h"]);
  });
});

describe("#407 review — resolveSuggestion + markQuestionResolved are fenced at the store boundary", () => {
  const ok = (body: unknown) =>
    new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
  function deferred<T>() {
    let resolve!: (v: T) => void;
    let reject!: (e: unknown) => void;
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
  }
  async function bind() {
    const { useConnectionStore } = await import("../connection");
    const { useToastStore } = await import("../toast");
    useToastStore.getState().dismissAll();
    const switched: string[] = [];
    useConnectionStore.setState({
      sessionId: "s1",
      adapter: { switchSession: (id: string) => switched.push(id) },
    } as any);
    const switchTo = async (id: string) => {
      const n = switched.length;
      useConnectionStore.getState().switchSession(id);
      await vi.waitFor(() => expect(switched).toHaveLength(n + 1));
    };
    return { switchTo, toasts: () => useToastStore.getState().toasts };
  }
  afterEach(async () => {
    const { useConnectionStore } = await import("../connection");
    useConnectionStore.setState({ adapter: null, sessionId: null } as any);
  });

  const withSuggestion = (id: string) =>
    comment(id, "a1", {
      suggestion: { originalText: "x", replacementText: "y", lineStart: 1, lineEnd: 1, state: "pending" },
    } as Partial<Comment>);

  it("resolveSuggestion: a late SUCCESS after a switch does not upsert A's comment into B", async () => {
    const { switchTo } = await bind();
    useArtifactStore.setState({ artifacts: [artifact("a1", { sessionId: "s1" })] });
    useArtifactStore.getState().addComment(withSuggestion("sugA"));
    const d = deferred<Response>();
    vi.stubGlobal("fetch", vi.fn(() => d.promise));
    const resolving = useArtifactStore.getState().resolveSuggestion("sugA", "take_counter");
    await switchTo("s2");
    d.resolve(ok({ comment: withSuggestion("sugA") }));
    await resolving;
    expect(useArtifactStore.getState().comments).toEqual({});
  });

  it("resolveSuggestion: a late FAILURE after a switch neither upserts A's comment nor toasts in B; the caller still rejects", async () => {
    const { switchTo, toasts } = await bind();
    useArtifactStore.setState({ artifacts: [artifact("a1", { sessionId: "s1" })] });
    useArtifactStore.getState().addComment(withSuggestion("sugA"));
    const d = deferred<Response>();
    vi.stubGlobal("fetch", vi.fn(() => d.promise));
    const resolving = useArtifactStore.getState().resolveSuggestion("sugA", "take_counter");
    await switchTo("s2");
    d.reject(new TypeError("Failed to fetch"));
    await expect(resolving).rejects.toBeTruthy();
    expect(useArtifactStore.getState().comments).toEqual({});
    expect(toasts()).toHaveLength(0);
  });

  it("resolveSuggestion: same-session success/failure are unchanged (reconcile, then rollback + toast)", async () => {
    const { toasts } = await bind();
    useArtifactStore.setState({ artifacts: [artifact("a1", { sessionId: "s1" })] });
    useArtifactStore.getState().addComment(withSuggestion("sugA"));
    const applied = { ...withSuggestion("sugA"), suggestion: { ...withSuggestion("sugA").suggestion!, state: "applied" } } as Comment;
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(ok({ comment: applied })));
    await useArtifactStore.getState().resolveSuggestion("sugA", "take_counter");
    expect(useArtifactStore.getState().comments.a1![0]!.suggestion!.state).toBe("applied");
    useArtifactStore.getState().updateComment(withSuggestion("sugA"));
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));
    await expect(useArtifactStore.getState().resolveSuggestion("sugA", "take_counter")).rejects.toBeTruthy();
    expect(useArtifactStore.getState().comments.a1![0]!.suggestion!.state).toBe("pending");
    expect(toasts().some((t) => /suggestion/i.test(t.title))).toBe(true);
  });

  it("markQuestionResolved: a late FAILURE after a switch does not toast in B; the caller still rejects", async () => {
    const { switchTo, toasts } = await bind();
    useArtifactStore.getState().addComment(comment("qA", "a1", { intent: "question" } as Partial<Comment>));
    const d = deferred<Response>();
    vi.stubGlobal("fetch", vi.fn(() => d.promise));
    const resolving = useArtifactStore.getState().markQuestionResolved("qA");
    await switchTo("s2");
    d.reject(new TypeError("Failed to fetch"));
    await expect(resolving).rejects.toBeTruthy();
    expect(useArtifactStore.getState().comments).toEqual({});
    expect(toasts()).toHaveLength(0);
  });

  it.each([false, true])("reopenComment reconciles a no-op without replacing a newer socket update (update=%s)", async (socketUpdate) => {
    await bind();
    const original = comment("reopen", "a1", { humanResolvedAt: "2026-01-01T00:00:00Z", acknowledged: true });
    useArtifactStore.getState().addComment(original);
    const d = deferred<Response>();
    vi.stubGlobal("fetch", vi.fn(() => d.promise));
    const reopening = useArtifactStore.getState().reopenComment(original.id);
    expect(useArtifactStore.getState().comments.a1![0]).toMatchObject({ humanResolvedAt: null, acknowledged: false });

    if (socketUpdate) {
      useArtifactStore.getState().updateComment({ ...original, humanResolvedAt: null, acknowledged: false });
    }
    const latest = useArtifactStore.getState().comments.a1![0];
    d.resolve(ok({ status: "unchanged", comment: { ...original, humanResolvedAt: null, acknowledged: true } }));
    await reopening;

    const current = useArtifactStore.getState().comments.a1![0];
    expect(current?.acknowledged).toBe(!socketUpdate);
    if (socketUpdate) expect(current).toBe(latest);
  });
});

describe("#656 historical insertion", () => {
  it("suppresses only new historical badges, preserving live unread, selected pane and all artifacts", () => {
    const store = useArtifactStore.getState();
    store.addArtifact(artifact("selected"));
    store.addArtifact(artifact("live"));
    store.addArtifact(artifact("history"), { historical: true });
    store.addArtifact(artifact("live", { title: "updated live" }), { historical: true });
    expect(useArtifactStore.getState().unreadIds).toEqual(["live"]);
    expect(useArtifactStore.getState().selectedArtifactId).toBe("selected");
    expect(useArtifactStore.getState().artifacts.map((a) => a.id)).toEqual(["selected", "live", "history"]);
    store.addArtifact(artifact("later"));
    expect(useArtifactStore.getState().unreadIds).toEqual(["live", "later"]);
  });
});
