import { createElement } from "react";
import type { Comment } from "@deeppairing/shared";
import { act, fireEvent, render, renderHook, screen } from "@testing-library/react";
import App from "../../App";
import { MultiAgentSync } from "../../components/ArtifactPanel";
import { usePreferencesStore } from "../preferences";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { useSessionVisits } from "../../hooks/useSessionVisits";
import { useChainComments } from "../../hooks/useChainComments";
import { scopedPendingArtifacts, useArtifactStore } from "../artifact";
import { useConnectionStore } from "../connection";
import { useReplayStore, replayRehydrateSettled } from "../replay";
import { computePending } from "../../lib/pending";
import { sessionVisits, SESSION_VISITS_KEY } from "../../lib/session-visits";
import { setAdapterFactoryForTests, type ConnectionAdapter } from "../../lib/connection-adapter";

// Exercise the actual connected snapshot pipeline, with real DOM localStorage.
class HydrationAdapter implements ConnectionAdapter {
  message: ((data: any) => void) | null = null;
  connected: (() => void) | null = null;
  switched: string[] = [];
  switchSession(id: string) { this.switched.push(id); }
  connect() { this.connected?.(); }
  disconnect() {}
  onConnect(handler: () => void) { this.connected = handler; }
  onDisconnect(_handler: () => void) {}
  onMessage(handler: (data: any) => void) { this.message = handler; }
  emit(data: any) { this.message?.(data); }
}
const adapter = new HydrationAdapter();

/**
 * L1 (#218) — selectDefaultOnHydration: the one-shot fallback that fills a
 * blank center pane after hydration. Ordinary calls never override a choice;
 * live hydration can replace its known provisional pick only without a valid
 * restored choice. Uses canonical Decide order, else the earliest visible
 * artifact (the served demo's hero rejected-research).
 *
 * `.dom.test.ts` for a real localStorage (the store touches it elsewhere).
 */
const mk = (id: string, over: Record<string, unknown> = {}) =>
  ({
    id,
    sessionId: "A", parentId: null, agentReasoning: null,
    updatedAt: "2026-01-01T00:00:00.000Z",
    type: "research",
    title: id,
    status: "draft",
    version: 1,
    content: {},
    createdAt: "2026-01-01T00:00:00.000Z",
    ...over,
  }) as any;

/** Force selection to null WITHOUT going through addArtifact's auto-pick, to
 *  simulate a hydration that left nothing selected. */
function seedWithoutSelection(artifacts: any[]): void {
  useArtifactStore.setState({ artifacts, selectedArtifactId: null, unreadIds: [] });
}

describe("selectDefaultOnHydration (L1 #218)", () => {
  beforeEach(() => {
    useArtifactStore.getState().reset();
    localStorage.clear();
  });

  it("lands on a draft awaiting review when nothing is selected", () => {
    seedWithoutSelection([
      mk("rejected-hero", { status: "rejected", createdAt: "2026-01-01T00:00:01.000Z" }),
      mk("draft-plan", { type: "plan", status: "draft", createdAt: "2026-01-01T00:00:02.000Z" }),
    ]);
    useArtifactStore.getState().selectDefaultOnHydration();
    expect(useArtifactStore.getState().selectedArtifactId).toBe("draft-plan");
  });

  it("uses canonical blocking/delegate priority even with missing legacy fixture timestamps", () => {
    seedWithoutSelection([
      mk("legacy-finding", { createdAt: undefined }),
      mk("brief", { type: "spec", content: { objective: "o", requirements: [], context: "Review: packet" } }),
    ]);
    useArtifactStore.getState().selectDefaultOnHydration();
    expect(useArtifactStore.getState().selectedArtifactId).toBe("brief");
  });

  it("does not replace an explicit choice when a different provisional id is supplied", () => {
    seedWithoutSelection([mk("finding"), mk("plan", { type: "plan", content: { steps: [] } })]);
    useArtifactStore.getState().selectArtifact("finding");
    useArtifactStore.getState().selectDefaultOnHydration("not-the-current-choice");
    expect(useArtifactStore.getState().selectedArtifactId).toBe("finding");
  });

  it("falls back to the earliest VISIBLE artifact when no draft awaits review (the demo's rejected hero)", () => {
    // The scripted demo: research rejected, then read-only explainer/debrief.
    seedWithoutSelection([
      mk("hero-research", { status: "rejected", createdAt: "2026-01-01T00:00:01.000Z" }),
      mk("explainer", { type: "explainer", status: "approved", createdAt: "2026-01-01T00:00:02.000Z" }),
    ]);
    useArtifactStore.getState().selectDefaultOnHydration();
    expect(useArtifactStore.getState().selectedArtifactId).toBe("hero-research");
  });

  it("ignores superseded artifacts", () => {
    seedWithoutSelection([
      mk("dead", { status: "superseded", createdAt: "2026-01-01T00:00:01.000Z" }),
      mk("live", { status: "rejected", createdAt: "2026-01-01T00:00:02.000Z" }),
    ]);
    useArtifactStore.getState().selectDefaultOnHydration();
    expect(useArtifactStore.getState().selectedArtifactId).toBe("live");
  });

  it("no-ops when something is already selected (never steals focus)", () => {
    useArtifactStore.setState({
      artifacts: [mk("a"), mk("b")],
      selectedArtifactId: "b",
      unreadIds: [],
    });
    useArtifactStore.getState().selectDefaultOnHydration();
    expect(useArtifactStore.getState().selectedArtifactId).toBe("b");
  });

  it("no-ops when there are no visible (non-superseded) artifacts", () => {
    seedWithoutSelection([mk("dead", { status: "superseded" })]);
    useArtifactStore.getState().selectDefaultOnHydration();
    expect(useArtifactStore.getState().selectedArtifactId).toBeNull();
  });

  it("does not persist the fallback pick (leaves a saved cross-session selection intact)", () => {
    localStorage.setItem("dp-selected-artifact", "from-another-session");
    seedWithoutSelection([mk("here", { status: "rejected" })]);
    useArtifactStore.getState().selectDefaultOnHydration();
    expect(useArtifactStore.getState().selectedArtifactId).toBe("here");
    expect(localStorage.getItem("dp-selected-artifact")).toBe("from-another-session");
  });
});

describe("scoped pending review order", () => {
  const finding = mk("finding");
  const review = mk("review", { type: "page", createdAt: "2026-01-01T00:00:01.000Z" });
  const diff = mk("diff", {
    type: "changeset",
    createdAt: "2026-01-01T00:00:02.000Z",
    content: { reviewPageId: review.id },
  });

  it("promotes the review page only at a cursor that includes its paired diff", () => {
    const artifacts = [finding, review, diff];
    const before = scopedPendingArtifacts(artifacts, "A", { active: true, cursor: review.createdAt });
    expect(before.map((a) => a.id)).toEqual([finding.id, review.id]);

    const atDiff = scopedPendingArtifacts(artifacts, "A", { active: true, cursor: diff.createdAt });
    expect(atDiff.map((a) => a.id)).toEqual([review.id, diff.id, finding.id]);
  });

  it("retains superseded pages for lineage without showing them in the pending order", () => {
    const revised = mk("review-v2", {
      type: "page",
      parentId: review.id,
      version: 2,
      createdAt: "2026-01-01T00:00:03.000Z",
    });
    const artifacts = [finding, { ...review, status: "superseded" }, diff, revised];
    const beforeRevision = scopedPendingArtifacts(artifacts, "A", { active: true, cursor: diff.createdAt });
    expect(beforeRevision.map((a) => a.id)).toEqual([diff.id, finding.id]);

    const atRevision = scopedPendingArtifacts(artifacts, "A", { active: true, cursor: revised.createdAt });
    expect(atRevision.map((a) => a.id)).toEqual([revised.id, diff.id, finding.id]);
  });
});


describe("#430 — canonical selection through real connected hydration", () => {
  beforeEach(() => {
    setAdapterFactoryForTests(() => adapter);
    useConnectionStore.getState().disconnect();
    useConnectionStore.setState({ sessionId: null, projectRoot: null, activeSessions: [] });
    adapter.switched = [];
    sessionVisits.resetRuntime();
    useArtifactStore.getState().reset();
    useReplayStore.setState({ active: false, exiting: false, cursor: "" });
    localStorage.clear();
    vi.stubGlobal("Notification", undefined);
    vi.stubGlobal("navigator", { locks: { request: (_name: string, work: () => void) => Promise.resolve(work()) } });
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ blocks: [], sessions: [] }), {
      status: 200, headers: { "Content-Type": "application/json" },
    }));
  });
  afterEach(() => {
    useReplayStore.getState().completeExit();
    useConnectionStore.getState().disconnect();
    setAdapterFactoryForTests(null);
    useReplayStore.setState({ active: false, exiting: false, cursor: "" });
    vi.unstubAllGlobals();
  });
  const decision = (id: string, over: Record<string, unknown> = {}) => mk(id, {
    type: "decision", content: { context: "Choose", options: [] },
    createdAt: "2026-01-01T00:00:02.000Z", ...over,
  });
  async function hydrate(artifacts: any[], sessionId = "A", projectRoot = "/p", comments: Comment[] = []) {
    if (useConnectionStore.getState().adapter && useConnectionStore.getState().sessionId !== sessionId) {
      useConnectionStore.getState().switchSession(sessionId);
      await vi.waitFor(() => expect(adapter.switched.at(-1)).toBe(sessionId));
    } else useConnectionStore.getState().connect(sessionId);
    useConnectionStore.setState({ hydrated: false });
    adapter.emit({ type: "connected", projectRoot, state: { sessionId, artifacts, comments, requests: [], decisions: [] } });
    await vi.waitFor(() => expect(useConnectionStore.getState().hydrated).toBe(true));
  }

  it("carries a legacy thread from bound hydration and stops at an explicit foreign owner", async () => {
    const foreign = mk("foreign", { sessionId: "B", status: "superseded" });
    const legacy = mk("legacy", { sessionId: undefined, status: "superseded", parentId: foreign.id });
    const current = mk("current", { parentId: legacy.id });
    await hydrate([foreign, legacy, current], "A", "/p", [
      { id: "legacy-note", sessionId: "A", target: { artifactId: legacy.id }, parentCommentId: null,
        author: "human", content: "Review the earlier finding", acknowledged: false, createdAt: "2026-01-01T00:00:00Z" },
      { id: "foreign-note", sessionId: "B", target: { artifactId: foreign.id }, parentCommentId: null,
        author: "human", content: "Another session's comment", acknowledged: false, createdAt: "2026-01-01T00:00:00Z" },
    ]);

    const { result } = renderHook(() => useChainComments(current.id));
    expect(result.current.map((comment) => comment.id)).toEqual(["legacy-note"]);
    expect(result.current[0]?.target.artifactId).toBe(legacy.id);
    expect(useArtifactStore.getState().owningSession(legacy.id)).toBeUndefined();
    expect(legacy.sessionId).toBeUndefined();
  });

  it.each([false, true])("uses tier/age/id order despite shuffled snapshot order (reverse=%s)", async (reverse) => {
    const items = [
      mk("finding-old"),
      mk("plan", { type: "plan", content: { steps: [] }, createdAt: "2026-01-01T00:00:02.000Z" }),
      decision("decision-z"), decision("decision-a"),
    ];
    const snapshot = reverse ? [...items].reverse() : items;
    await hydrate(snapshot);
    const state = useArtifactStore.getState();
    expect(state.selectedArtifactId).toBe("decision-a");
    expect(state.artifacts.map((a) => a.id)).toEqual(snapshot.map((a) => a.id));
    expect(computePending(state.artifacts).drafts).toHaveLength(4);
    // #642: first visit establishes a baseline, rather than marking history new.
    expect(state.unreadIds).toEqual([]);
    expect(localStorage.getItem("dp-selected-artifact")).toBeNull();
  });

  it.each(["saved nonpending", "explicit nonpending"])("re-entry sends a %s choice to the canonical pending head", async (kind) => {
    const selected = mk("resolved", { status: "approved" });
    if (kind === "explicit nonpending") {
      useArtifactStore.getState().addArtifact(selected);
      useArtifactStore.getState().selectArtifact("resolved");
    } else localStorage.setItem("dp-selected-artifact", "resolved");
    await hydrate([selected, decision("decision-a")]);
    expect(useArtifactStore.getState().selectedArtifactId).toBe("decision-a");
    expect(localStorage.getItem("dp-selected-artifact")).toBe("resolved");
    expect(computePending(useArtifactStore.getState().artifacts).drafts).toHaveLength(1);
  });

  it("resolves a saved superseded id before applying the pending re-entry rule", async () => {
    localStorage.setItem("dp-selected-artifact", "old");
    await hydrate([
      mk("old", { status: "superseded" }), decision("decision-a"),
      mk("successor", { parentId: "old", status: "approved", version: 2 }),
    ]);
    expect(useArtifactStore.getState().selectedArtifactId).toBe("decision-a");
    expect(localStorage.getItem("dp-selected-artifact")).toBe("old");
  });

  it("uses canonical fallback for an invalid saved id without overwriting it", async () => {
    localStorage.setItem("dp-selected-artifact", "another-session");
    await hydrate([mk("finding-old"), decision("decision-a")]);
    expect(useArtifactStore.getState().selectedArtifactId).toBe("decision-a");
    expect(localStorage.getItem("dp-selected-artifact")).toBe("another-session");
  });

  it("keeps the earliest visible demo fallback, and null for only-superseded or empty snapshots", async () => {
    await hydrate([
      mk("read-later", { type: "explainer", status: "approved", createdAt: "2026-01-01T00:00:02.000Z" }),
      mk("rejected-hero", { status: "rejected" }),
    ]);
    expect(useArtifactStore.getState().selectedArtifactId).toBe("rejected-hero");
    useConnectionStore.setState({ hydrated: false });
    await hydrate([mk("dead", { status: "superseded" })]);
    expect(useArtifactStore.getState().selectedArtifactId).toBeNull();
    useConnectionStore.setState({ hydrated: false });
    await hydrate([]);
    expect(useArtifactStore.getState().selectedArtifactId).toBeNull();
  });

  it("keeps replay's exact historical selection and applies canonical selection only after live exit hydration", async () => {
    await hydrate([mk("live-finding")]);
    useArtifactStore.getState().reset();
    useArtifactStore.getState().addArtifact(mk("historic-old", { sessionId: "history", status: "superseded" }));
    useArtifactStore.getState().addArtifact(mk("historic-next", { sessionId: "history", parentId: "historic-old", status: "approved", version: 2 }));
    useReplayStore.setState({ active: true, exiting: false, sessionId: "history", cursor: "2026-02-01T00:00:00.000Z" });
    sessionVisits.suspend();
    const liveSaved = localStorage.getItem("dp-selected-artifact");
    useArtifactStore.getState().selectArtifactExact("historic-old");
    useConnectionStore.setState({ hydrated: false });
    // Wait for the actual connected handler to report hydration; the active
    // replay branch must leave the historical frame/exact selection untouched.
    await hydrate([mk("live-finding"), decision("live-decision")]);
    expect(useArtifactStore.getState().selectedArtifactId).toBe("historic-old");
    expect(useArtifactStore.getState().artifacts.map((a) => a.id)).toEqual(["historic-old", "historic-next"]);
    useReplayStore.getState().exitReplay();
    await replayRehydrateSettled();
    await vi.waitFor(() => expect(adapter.switched).toEqual(["A"]));
    expect(useReplayStore.getState()).toMatchObject({ active: true, exiting: true });
    expect(useArtifactStore.getState().selectedArtifactId).toBe("historic-old");
    useConnectionStore.setState({ hydrated: false });
    await hydrate([mk("live-finding"), decision("live-decision")]);
    expect(useReplayStore.getState()).toMatchObject({ active: false, exiting: false });
    expect(useArtifactStore.getState().selectedArtifactId).toBe("live-decision");
    expect(localStorage.getItem("dp-selected-artifact")).toBe(liveSaved);
  });

  it("keeps a saved pending item below the canonical head, including a pending successor", async () => {
    localStorage.setItem("dp-selected-artifact", "old");
    await hydrate([
      mk("old", { status: "superseded" }), decision("decision-a"),
      mk("pending-successor", { parentId: "old", version: 2 }),
    ]);
    expect(useArtifactStore.getState().selectedArtifactId).toBe("pending-successor");
    expect(useArtifactStore.getState().unreadIds).toEqual([]);
  });

  it("same-session recovery preserves a resolved pane and unread despite omitted/redelivered IDs", async () => {
    const resolved = mk("resolved", { status: "approved" });
    await hydrate([resolved, mk("finding")]);
    useArtifactStore.getState().selectArtifact("resolved");
    adapter.emit({ type: "artifact_created", artifact: decision("new") });
    await vi.waitFor(() => expect(useArtifactStore.getState().unreadIds).toEqual(["new"]));
    await hydrate([resolved]);
    expect(useArtifactStore.getState().selectedArtifactId).toBe("resolved");
    expect(useArtifactStore.getState().unreadIds).toContain("new");
    await hydrate([decision("new"), resolved, mk("finding")]);
    expect(useArtifactStore.getState().selectedArtifactId).toBe("resolved");
    expect(useArtifactStore.getState().unreadIds).toEqual(["new"]);
    useArtifactStore.getState().selectArtifact("new");
    adapter.emit({ type: "artifact_created", artifact: decision("new") });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(useArtifactStore.getState().unreadIds).toEqual([]);
  });

  it("actual A → B → A re-entry marks only newly observed A IDs and preserves pending saved choice", async () => {
    await hydrate([mk("a"), decision("head")]);
    useArtifactStore.getState().selectArtifact("a");
    await hydrate([mk("b", { sessionId: "B" })], "B");
    await hydrate([decision("head"), mk("new-a"), mk("a")]);
    expect(useArtifactStore.getState().selectedArtifactId).toBe("a");
    expect(useArtifactStore.getState().unreadIds).toEqual(["new-a"]);
    // An actual different project with identical artifact/session IDs has no history.
    await hydrate([mk("a"), mk("different-project")], "A", "/another");
    expect(useArtifactStore.getState().unreadIds).toEqual([]);
  });

  it.each(["missing", "stale"] as const)("foreground sibling Open creates no visit with a %s bridge", async (bridgeMode) => {
    await hydrate([mk("a")]);
    useArtifactStore.getState().selectArtifact("a");
    useArtifactStore.getState().addArtifact(mk("b", { sessionId: "B" }));
    expect(useArtifactStore.getState().unreadIds).toContain("b");
    usePreferencesStore.setState({ sidebarCollapsed: false });
    useArtifactStore.setState({ agentFilter: "all", filterBinding: null });
    render(createElement(App));
    fireEvent.change(screen.getByTestId("agents-filter-menu"), { target: { value: "A" } });
    // The accepted visit, not the best-effort window bridge, owns persistence.
    const bridge = window as unknown as { __dpConnectionStore?: unknown };
    const original = bridge.__dpConnectionStore;
    try {
      bridge.__dpConnectionStore = bridgeMode === "missing" ? undefined : { getState: () => ({ sessionId: "B" }) };
      act(() => window.dispatchEvent(new CustomEvent("dp:focus-artifact", { detail: { artifactId: "b" } })));
      expect(useArtifactStore.getState().agentFilter).toBe("B");
    } finally { bridge.__dpConnectionStore = original; }
    expect(useArtifactStore.getState().selectedArtifactId).toBe("b");
    expect(useConnectionStore.getState().sessionId).toBe("A");
    expect(useArtifactStore.getState().unreadIds).not.toContain("b");
    expect(localStorage.getItem("dp-selected-artifact")).toBe("a");
    let receipts = JSON.parse(localStorage.getItem(SESSION_VISITS_KEY)!);
    expect(receipts.entries[JSON.stringify(["/p", "A"])]).toEqual({ observed: ["a"], selected: "a" });
    expect(receipts.entries[JSON.stringify(["/p", "B"])]).toBeUndefined();
    await hydrate([mk("b", { sessionId: "B" }), mk("b2", { sessionId: "B" })], "B");
    receipts = JSON.parse(localStorage.getItem(SESSION_VISITS_KEY)!);
    expect(receipts.entries[JSON.stringify(["/p", "B"])].observed).toEqual(["b", "b2"]);
    expect(useArtifactStore.getState().unreadIds).toEqual([]);
    expect(receipts.entries[JSON.stringify(["/p", "A"])].selected).toBe("a");
  });

  it("actual stateless daemon-restart null binding preserves the scoped choice until a known switch", async () => {
    await hydrate([mk("a"), mk("b", { sessionId: "B" })]);
    useConnectionStore.setState({ daemonStartedAt: "old-daemon" });
    usePreferencesStore.setState({ sidebarCollapsed: false });
    useArtifactStore.setState({ agentFilter: "all", filterBinding: null });
    render(createElement(App));
    fireEvent.change(screen.getByTestId("agents-filter-menu"), { target: { value: "B" } });
    act(() => adapter.emit({ type: "connected", projectRoot: "/p", daemonStartedAt: "new-daemon" }));
    await vi.waitFor(() => expect(useConnectionStore.getState().sessionId).toBeNull());
    expect(useArtifactStore.getState().agentFilter).toBe("B");
    await act(async () => { await hydrate([mk("a"), mk("b", { sessionId: "B" })]); });
    expect(useArtifactStore.getState().agentFilter).toBe("B");
  });

  it("a real deferred verdict cannot advance after wire restart authority null and accepted A return", async () => {
    const cs = mk("cs", { type: "changeset", content: { summary: "change", files: [{ path: "a.ts", changeType: "modified", hunks: [] }], reviewState: { "a.ts": "needs_changes" }, reviewReasons: { "a.ts": "fix" } } });
    await hydrate([cs, mk("next")]);
    usePreferencesStore.setState({ sidebarCollapsed: false });
    render(createElement(App));
    act(() => useArtifactStore.getState().openArtifact("cs"));
    let finish!: () => void;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = () => new Response(JSON.stringify({ sessions: [], blocks: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
      if (init?.method === "POST" && String(input).includes("/cs/status")) return new Promise<Response>((resolve) => { finish = () => resolve(response()); });
      return response();
    });
    fireEvent.click(await screen.findByTestId("send-back"));
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    useConnectionStore.setState({ daemonStartedAt: "old-daemon" });
    act(() => adapter.emit({ type: "connected", projectRoot: "/p", daemonStartedAt: "new-daemon" }));
    await vi.waitFor(() => expect(useConnectionStore.getState().sessionId).toBeNull());
    await act(async () => { await hydrate([cs, mk("next")]); });
    expect(useConnectionStore.getState().sessionId).toBe("A");
    const selected = useArtifactStore.getState().selectedArtifactId;
    await act(async () => { finish(); });
    expect(useArtifactStore.getState().selectedArtifactId).toBe(selected);
    expect(selected).toBe("cs");
  });

  it.each([false, true])("complete same-binding snapshot fulfills requested sibling after installation (targetFirst=%s)", async (targetFirst) => {
    await hydrate([mk("a")]);
    useArtifactStore.getState().selectArtifact("a");
    useArtifactStore.getState().addArtifact(mk("b-marker", { sessionId: "B" }));
    usePreferencesStore.setState({ sidebarCollapsed: false });
    useArtifactStore.setState({ agentFilter: "all", filterBinding: null });
    render(createElement(App));
    fireEvent.change(screen.getByTestId("agents-filter-menu"), { target: { value: "A" } });
    act(() => useArtifactStore.getState().openArtifact("requested-b"));
    const saved = localStorage.getItem("dp-selected-artifact");
    const rows = [mk("other-a"), mk("requested-b", { sessionId: "B" })];
    await act(async () => { await hydrate(targetFirst ? rows.reverse() : rows); });
    expect(useArtifactStore.getState().selectedArtifactId).toBe("requested-b");
    expect(useArtifactStore.getState().agentFilter).toBe("B");
    expect(localStorage.getItem("dp-selected-artifact")).toBe(saved);
    expect(JSON.parse(localStorage.getItem(SESSION_VISITS_KEY)!).entries[JSON.stringify(["/p", "A"])].selected).toBe("a");
  });

  it("mounted empty sibling filter and empty Show all clear only the pane, preserving bound A intent", async () => {
    await hydrate([mk("a")]);
    useArtifactStore.getState().selectArtifact("a");
    await sessionVisits.settled();
    const legacy = localStorage.getItem("dp-selected-artifact");
    const receipt = localStorage.getItem(SESSION_VISITS_KEY);
    useArtifactStore.getState().addArtifact(mk("b", { sessionId: "B" }));
    usePreferencesStore.setState({ sidebarCollapsed: true });
    useArtifactStore.setState({ agentFilter: "all", filterBinding: null });
    render(createElement(App));
    fireEvent.click(screen.getByRole("button", { name: /^Session 2 \(/ }));
    act(() => useArtifactStore.setState({ artifacts: [mk("a")] }));
    fireEvent.click(screen.getByRole("button", { name: /^Selected agent — B \(/ }));
    expect(useArtifactStore.getState().selectedArtifactId).toBeNull();
    expect(useArtifactStore.getState().agentFilter).toBe("B");
    await sessionVisits.settled();
    expect(localStorage.getItem("dp-selected-artifact")).toBe(legacy);
    expect(localStorage.getItem(SESSION_VISITS_KEY)).toBe(receipt);
    act(() => useArtifactStore.setState({ artifacts: [] }));
    fireEvent.click(screen.getByRole("button", { name: "Show all agents" }));
    expect(useArtifactStore.getState().agentFilter).toBe("all");
    expect(useArtifactStore.getState().selectedArtifactId).toBeNull();
    await sessionVisits.settled();
    expect(localStorage.getItem("dp-selected-artifact")).toBe(legacy);
    expect(localStorage.getItem(SESSION_VISITS_KEY)).toBe(receipt);
  });

  it("mounted explicit replay filter and exact opens never write the accepted live visit or legacy intent", async () => {
    await hydrate([mk("live")]);
    useArtifactStore.getState().selectArtifact("live");
    await sessionVisits.settled();
    const legacy = localStorage.getItem("dp-selected-artifact");
    const receipt = localStorage.getItem(SESSION_VISITS_KEY);
    usePreferencesStore.setState({ sidebarCollapsed: false });
    useArtifactStore.setState({ agentFilter: "all", filterBinding: null });
    render(createElement(App));
    act(() => {
      sessionVisits.suspend();
      useReplayStore.setState({ active: true, cursor: "2026-02-01T00:00:00.000Z" });
      useArtifactStore.setState({ artifacts: [mk("historical", { sessionId: "history" }), mk("live")], selectedArtifactId: "live" });
    });
    fireEvent.change(screen.getByTestId("agents-filter-menu"), { target: { value: "history" } });
    act(() => window.dispatchEvent(new CustomEvent("dp:focus-artifact", { detail: { artifactId: "historical" } })));
    act(() => useArtifactStore.getState().openArtifactExact("historical"));
    expect(useArtifactStore.getState().selectedArtifactId).toBe("historical");
    await sessionVisits.settled();
    expect(localStorage.getItem("dp-selected-artifact")).toBe(legacy);
    expect(localStorage.getItem(SESSION_VISITS_KEY)).toBe(receipt);
  });

  it("does not persist outgoing or unaccepted target selection during a real session switch", async () => {
    await hydrate([mk("a"), mk("a-other")]);
    useArtifactStore.getState().selectArtifact("a");
    useConnectionStore.getState().switchSession("B");
    const bridge = window as unknown as { __dpConnectionStore?: unknown };
    const original = bridge.__dpConnectionStore;
    try {
      bridge.__dpConnectionStore = undefined;
      useArtifactStore.getState().selectArtifact("a-other");
    } finally { bridge.__dpConnectionStore = original; }
    expect(localStorage.getItem("dp-selected-artifact")).toBe("a");
    await vi.waitFor(() => expect(adapter.switched.at(-1)).toBe("B"));
    useArtifactStore.getState().addArtifact(mk("unaccepted-b", { sessionId: "B" }));
    useArtifactStore.getState().selectArtifact("unaccepted-b");
    expect(localStorage.getItem("dp-selected-artifact")).toBe("a");
    expect(JSON.parse(localStorage.getItem(SESSION_VISITS_KEY)!).entries[JSON.stringify(["/p", "B"])]).toBeUndefined();
    await hydrate([mk("accepted-b", { sessionId: "B" })], "B");
    useArtifactStore.getState().selectArtifact("accepted-b");
    expect(localStorage.getItem("dp-selected-artifact")).toBe("accepted-b");
  });

  it("keeps demo and sample selection out of real legacy and visit state", async () => {
    await hydrate([mk("real")]);
    useArtifactStore.getState().selectArtifact("real");
    useArtifactStore.getState().setSampleContent(true, ["A"]);
    useArtifactStore.getState().addArtifact(mk("sample"));
    useArtifactStore.getState().selectArtifact("sample");
    expect(localStorage.getItem("dp-selected-artifact")).toBe("real");
    await hydrate([mk("demo", { sessionId: "demo_test" })], "demo_test");
    useArtifactStore.getState().selectArtifact("demo");
    expect(localStorage.getItem("dp-selected-artifact")).toBe("real");
    expect(sessionVisits.observe([mk("not-a-live-observation")], null)).toBeNull();
  });

  it("supersede-follow clears visit unread so later observation cannot resurrect the successor badge", async () => {
    await hydrate([mk("old")]);
    useArtifactStore.getState().selectArtifact("old");
    const successor = mk("successor", { parentId: "old", version: 2 });
    adapter.emit({ type: "artifact_created", artifact: successor });
    await vi.waitFor(() => expect(useArtifactStore.getState().unreadIds).toEqual(["successor"]));
    adapter.emit({ type: "artifact_updated", artifactId: "old", status: "superseded" });
    await vi.waitFor(() => expect(useArtifactStore.getState().selectedArtifactId).toBe("successor"));
    expect(useArtifactStore.getState().unreadIds).toEqual([]);
    adapter.emit({ type: "artifact_created", artifact: mk("later") });
    await vi.waitFor(() => expect(useArtifactStore.getState().artifacts).toHaveLength(3));
    expect(useArtifactStore.getState().unreadIds).toEqual(["later"]);
    await hydrate([mk("old", { status: "superseded" }), successor, mk("later")]);
    expect(useArtifactStore.getState().selectedArtifactId).toBe("successor");
    expect(useArtifactStore.getState().unreadIds).toEqual(["later"]);
  });

  it("hidden re-entry reconciles the selected badge but defers its durable acknowledgement until visible", async () => {
    await hydrate([mk("old")]);
    useArtifactStore.getState().selectArtifact("old");
    await hydrate([mk("b", { sessionId: "B" })], "B");
    const key = JSON.stringify(["/p", "A"]);
    const frozen = JSON.parse(localStorage.getItem(SESSION_VISITS_KEY)!).entries[key];
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    const hook = renderHook(() => useSessionVisits());
    try {
      await hydrate([mk("old", { status: "approved" }), decision("new")]);
      expect(useArtifactStore.getState().selectedArtifactId).toBe("new");
      expect(useArtifactStore.getState().unreadIds).not.toContain("new");
      await sessionVisits.settled();
      expect(JSON.parse(localStorage.getItem(SESSION_VISITS_KEY)!).entries[key]).toEqual(frozen);
      hidden.mockReturnValue(false);
      fireEvent(document, new Event("visibilitychange"));
      await sessionVisits.settled();
      expect(JSON.parse(localStorage.getItem(SESSION_VISITS_KEY)!).entries[key].observed).toEqual(["old", "new"]);
      expect(useArtifactStore.getState().selectedArtifactId).toBe("new");
      expect(useArtifactStore.getState().unreadIds).not.toContain("new");
    } finally { hook.unmount(); hidden.mockRestore(); }
  });

  it("real connected hydration persists through delayed browser locks and reloads its durable receipt", async () => {
    const queued: Array<() => void> = [];
    vi.stubGlobal("navigator", { locks: { request: (_name: string, work: () => void) =>
      new Promise<void>((resolve) => queued.push(() => { work(); resolve(); })) } });
    const flushLocks = async () => { queued.splice(0).forEach((work) => work()); await sessionVisits.settled(); };
    await hydrate([mk("old")]);
    useArtifactStore.getState().selectArtifact("old");
    expect(localStorage.getItem(SESSION_VISITS_KEY)).toBeNull();
    await hydrate([mk("b", { sessionId: "B" })], "B");
    await flushLocks();
    expect(JSON.parse(localStorage.getItem(SESSION_VISITS_KEY)!).entries[JSON.stringify(["/p", "A"])]).toEqual({ observed: ["old"], selected: "old" });
    useConnectionStore.getState().disconnect();
    sessionVisits.resetRuntime(); // new UI lifetime; keep actual browser storage
    localStorage.removeItem("dp-selected-artifact"); // prove restoration reads the per-binding durable receipt
    await hydrate([decision("new-head"), mk("old")]);
    expect(useArtifactStore.getState().selectedArtifactId).toBe("old");
    expect(useArtifactStore.getState().unreadIds).toEqual(["new-head"]);
    await flushLocks();
    expect(JSON.parse(localStorage.getItem(SESSION_VISITS_KEY)!).entries[JSON.stringify(["/p", "A"])].observed).toEqual(["old", "new-head"]);
  });

  it("does not acknowledge a rejected incomplete snapshot", async () => {
    await hydrate([mk("old")]);
    adapter.emit({ type: "connected", projectRoot: "/p", state: { sessionId: "A", artifacts: [mk("not-committed")] } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(useArtifactStore.getState().artifacts.map((a) => a.id)).toEqual(["old"]);
    adapter.emit({ type: "artifact_created", artifact: mk("not-committed") });
    await vi.waitFor(() => expect(useArtifactStore.getState().unreadIds).toEqual(["not-committed"]));
  });

  it("does not let a later higher-tier live/sibling arrival preempt an established pane", async () => {
    await hydrate([mk("finding")]);
    adapter.emit({ type: "artifact_created", artifact: decision("decision-a") });
    await vi.waitFor(() => expect(useArtifactStore.getState().artifacts).toHaveLength(2));
    expect(useArtifactStore.getState().selectedArtifactId).toBe("finding");
    useArtifactStore.getState().addArtifact(decision("sibling", { sessionId: "B" }));
    expect(useArtifactStore.getState().selectedArtifactId).toBe("finding");
  });

  it("#656 mounted sibling history/live/unknown Open never acknowledges another visit", async () => {
    await hydrate([mk("a")]);
    useArtifactStore.getState().openArtifact("a");
    await sessionVisits.settled();
    const aReceipt = JSON.parse(localStorage.getItem(SESSION_VISITS_KEY)!).entries[JSON.stringify(["/p", "A"])];
    const legacy = localStorage.getItem("dp-selected-artifact");
    let sibling = [mk("b-history", { sessionId: "B" }), mk("b-target", { sessionId: "B" })];
    vi.stubGlobal("fetch", async (url: string) => new Response(JSON.stringify(
      String(url).includes("/api/live-session/B") ? { artifacts: sibling, comments: [], decisions: [] } : { blocks: [], sessions: [] }
    ), { status: 200, headers: { "Content-Type": "application/json" } }));
    useConnectionStore.setState({ activeSessions: [{ sessionId: "B", title: "B", project: "p", artifactCount: 2, live: true }] });
    useArtifactStore.getState().bindAgentFilter("A", "/p");
    useArtifactStore.getState().chooseAgentFilter("A");
    useArtifactStore.getState().openArtifact("b-target");
    const mounted = render(createElement(MultiAgentSync));
    try {
      await vi.waitFor(() => expect(useArtifactStore.getState().pendingOpen).toBeNull());
      expect(useArtifactStore.getState().selectedArtifactId).toBe("b-target");
      expect(useArtifactStore.getState().agentFilter).toBe("B");
      expect(useArtifactStore.getState().unreadIds).toEqual([]);
      expect(computePending(useArtifactStore.getState().artifacts).drafts).toHaveLength(3);
      sibling = [...sibling, mk("b-live", { sessionId: "B" })];
      act(() => useConnectionStore.setState({ activeSessions: [{ sessionId: "B", title: "B", project: "p", artifactCount: 3, live: true }] }));
      await vi.waitFor(() => expect(useArtifactStore.getState().unreadIds).toEqual(["b-live"]));
      await sessionVisits.settled();
      const receipts = JSON.parse(localStorage.getItem(SESSION_VISITS_KEY)!);
      expect(receipts.entries[JSON.stringify(["/p", "A"])]).toEqual(aReceipt);
      expect(receipts.entries[JSON.stringify(["/p", "B"])]).toBeUndefined();
      expect(localStorage.getItem("dp-selected-artifact")).toBe(legacy);
      expect(useConnectionStore.getState().sessionId).toBe("A");
    } finally { mounted.unmount(); }
    await hydrate(sibling, "B");
    await sessionVisits.settled();
    expect(useArtifactStore.getState().unreadIds).toEqual([]);
    const receipts = JSON.parse(localStorage.getItem(SESSION_VISITS_KEY)!);
    expect(receipts.entries[JSON.stringify(["/p", "B"])].observed).toEqual(sibling.map((a) => a.id));
    expect(receipts.entries[JSON.stringify(["/p", "A"])]).toEqual(aReceipt);
  });


  it("#656 accepted sibling batch repairs a retained B scope after A-only recovery without acknowledging B", async () => {
    await hydrate([mk("a")]);
    useArtifactStore.getState().bindAgentFilter("A", "/p");
    useArtifactStore.getState().addArtifact(mk("b-before", { sessionId: "B" }));
    useArtifactStore.getState().chooseAgentFilter("B");
    expect(useArtifactStore.getState().selectedArtifactId).toBe("b-before");
    await hydrate([mk("a")]); // Same binding recovery discards sibling data, retains B filter.
    expect(useArtifactStore.getState().agentFilter).toBe("B");
    expect(useArtifactStore.getState().selectedArtifactId).toBe("a");
    await sessionVisits.settled();
    const receiptBefore = localStorage.getItem(SESSION_VISITS_KEY);
    let deliver: ((response: Response) => void) | undefined;
    vi.stubGlobal("fetch", (url: string) => {
      if (String(url).includes("/api/live-session/B")) return new Promise<Response>((resolve) => { deliver = resolve; });
      return Promise.resolve(new Response(JSON.stringify({ blocks: [], sessions: [] }), { status: 200 }));
    });
    useConnectionStore.setState({ activeSessions: [{ sessionId: "B", title: "B", project: "p", artifactCount: 1, live: true }] });
    const mounted = render(createElement(MultiAgentSync));
    try {
      await vi.waitFor(() => expect(deliver).toBeDefined());
      await act(async () => {
        if (!deliver) throw new Error("Expected the deferred sibling snapshot");
        deliver(new Response(JSON.stringify({ artifacts: [mk("b-after", { sessionId: "B" })], comments: [], decisions: [] }), { status: 200 }));
      });
      // No subsequent array update is needed to repair the ineligible A pane.
      expect(useArtifactStore.getState().agentFilter).toBe("B");
      expect(useArtifactStore.getState().selectedArtifactId).toBe("b-after");
      expect(useArtifactStore.getState().unreadIds).toEqual([]);
      expect(useConnectionStore.getState().sessionId).toBe("A");
      await sessionVisits.settled();
      expect(localStorage.getItem(SESSION_VISITS_KEY)).toBe(receiptBefore);
    } finally { mounted.unmount(); }
  });


  it("#662 omitted legacy owner uses only a matching sibling envelope and creates no visit receipt", async () => {
    await hydrate([mk("a")]);
    useArtifactStore.getState().openArtifact("a");
    await sessionVisits.settled();
    const receipt = localStorage.getItem(SESSION_VISITS_KEY);
    const legacySelection = localStorage.getItem("dp-selected-artifact");
    const legacy = { ...mk("legacy-target"), sessionId: undefined };
    const payload = { sessionId: "B", artifacts: [mk("modern-b", { sessionId: "B" }), legacy], comments: [], decisions: [] };
    vi.stubGlobal("fetch", async (url: string) => new Response(JSON.stringify(
      String(url).includes("/api/live-session/B") ? payload : { blocks: [], sessions: [] }
    ), { status: 200 }));
    useConnectionStore.setState({ activeSessions: [{ sessionId: "B", title: "B", project: "p", artifactCount: 2, live: true }] });
    useArtifactStore.getState().bindAgentFilter("A", "/p");
    useArtifactStore.getState().chooseAgentFilter("A");
    useArtifactStore.getState().openArtifact("legacy-target");
    const mounted = render(createElement(MultiAgentSync));
    try {
      await vi.waitFor(() => expect(useArtifactStore.getState().pendingOpen).toBeNull());
      expect(useArtifactStore.getState().selectedArtifactId).toBe("legacy-target");
      expect(useArtifactStore.getState().artifacts.find((a) => a.id === "legacy-target")?.sessionId).toBe("B");
      expect(useArtifactStore.getState().agentFilter).toBe("B");
      expect(useArtifactStore.getState().unreadIds).toEqual([]);
      expect(legacy.sessionId).toBeUndefined();
      await sessionVisits.settled();
      expect(localStorage.getItem(SESSION_VISITS_KEY)).toBe(receipt);
      expect(localStorage.getItem("dp-selected-artifact")).toBe(legacySelection);
      expect(useConnectionStore.getState().sessionId).toBe("A");
    } finally { mounted.unmount(); }
  });

});
