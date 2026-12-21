import { sessionVisits } from "../../lib/session-visits";
import { beforeEach, afterEach, describe, it, expect, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { Artifact } from "@deeppairing/shared";
import App from "../../App";
import { useArtifactStore } from "../../stores/artifact";
import { useConnectionStore } from "../../stores/connection";
import { useReplayStore } from "../../stores/replay";
import { usePreferencesStore } from "../../stores/preferences";
import { useSiblingSyncStore } from "../../lib/siblingSync";
import { usePreflightBlockStore } from "../../stores/preflightBlocks";

const art = (id: string, sessionId = "A", over: Partial<Artifact> = {}): Artifact => ({
  id, sessionId, title: "Duplicate title", type: "research", status: "draft", version: 1, parentId: null,
  content: { summary: id, findings: [] }, agentReasoning: null,
  createdAt: "2026-06-01T00:00:00.000Z", updatedAt: "2026-06-01T00:00:00.000Z", ...over,
} as Artifact);
const menu = () => screen.getByTestId("agents-filter-menu") as HTMLSelectElement;
const choose = (owner: string) => fireEvent.change(menu(), { target: { value: owner } });
const selected = () => useArtifactStore.getState().selectedArtifactId;
const pane = (id: string) => document.querySelector('[data-artifact-id="' + id + '"]');
const seed = (artifacts = [art("a1"), art("a2"), art("b1", "B")]) => {
  useArtifactStore.setState({ artifacts, selectedArtifactId: "b1" });
};

beforeEach(() => {
  useConnectionStore.getState().disconnect();
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ sessions: [], blocks: [] }),
    { status: 200, headers: { "Content-Type": "application/json" } })));
  const browserNavigator = Object.create(navigator);
  Object.defineProperty(browserNavigator, "locks", { value: { request: (_name: string, work: () => void) => Promise.resolve(work()) } });
  vi.stubGlobal("navigator", browserNavigator);
  sessionVisits.resetRuntime();
  sessionVisits.beginBinding();
  const visit = sessionVisits.plan({ projectRoot: "/project", sessionId: "bound", currentSelection: null });
  sessionVisits.commit(visit, [], null);
  useArtifactStore.getState().reset();
  useArtifactStore.setState({ agentFilter: "all", filterBinding: null, navigationEpoch: 0, exactNavigationId: null });
  useReplayStore.setState({ active: false, exiting: false, cursor: "" });
  usePreferencesStore.setState({ sidebarCollapsed: false, nextUpBar: false });
  useSiblingSyncStore.setState({ settled: true });
  usePreflightBlockStore.setState({ blocks: [], lastSeenAt: null, loaded: true });
  useConnectionStore.setState({ adapter: { connect() {}, disconnect() {}, onMessage() {}, onConnect() {}, onDisconnect() {}, switchSession() {} }, connected: true, hydrated: true, hydratedBinding: "bound@/project", sessionId: "bound",
    projectRoot: "/project", activeSessions: [{ sessionId: "bound", live: true, artifactCount: 3 }] } as any);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it("shows a copy warning only for a loaded sibling with unsaved comments outside replay", async () => {
  const bound = { sessionId: "bound", title: "Current agent", project: "Example", artifactCount: 1 };
  const sibling = { sessionId: "B", title: "Agent B", project: "Example", artifactCount: 1 };
  const absent = { sessionId: "C", title: "Agent C", project: "Example", artifactCount: 1 };
  const healthy = { sessionId: "D", title: "Agent D", project: "Example", artifactCount: 1 };
  let sessions = [
    { ...bound, commentsUnsaved: true as const },
    { ...sibling, commentsUnsaved: true as const },
    { ...absent, commentsUnsaved: true as const },
    healthy,
  ];
  vi.stubGlobal("fetch", vi.fn(async (url: RequestInfo | URL) =>
    Response.json(String(url).includes("/api/active-sessions") ? { sessions } : {})));
  useConnectionStore.setState({ activeSessions: sessions });
  seed([art("bound1", "bound"), art("b1", "B"), art("d1", "D")]);

  render(<App />);
  const bar = screen.getByRole("navigation", { name: "Sessions" });
  const warning = screen.getByTestId("sibling-comment-save-warning");
  expect(warning).toHaveAttribute("role", "status");
  expect(warning).toBeVisible();
  expect(warning).toHaveTextContent(
    "Some comment changes haven’t been saved in Agent B. Copy any new comments before restarting deepPairing.",
  );
  expect(bar).not.toContainElement(warning);

  // The aggregate view can still submit comments to a loaded card's owner.
  act(() => useConnectionStore.setState({ sessionId: null }));
  expect(screen.getByTestId("sibling-comment-save-warning")).toHaveTextContent("Current agent, Agent B.");
  act(() => useConnectionStore.setState({ sessionId: "bound" }));

  act(() => useReplayStore.setState({ active: true, sessionId: "history" }));
  expect(screen.queryByTestId("sibling-comment-save-warning")).not.toBeInTheDocument();
  act(() => useReplayStore.setState({ active: false, sessionId: null }));
  expect(screen.getByTestId("sibling-comment-save-warning")).toBeVisible();

  sessions = [bound, sibling, absent, healthy];
  await act(async () => { await useConnectionStore.getState().refreshSessions(); });
  expect(screen.queryByTestId("sibling-comment-save-warning")).not.toBeInTheDocument();
});

describe("#642 mounted App filter-following navigation", () => {
  it("#656 item 5 — under agent A, Next stays inside A while A has pending work, even when B's item ranks first globally", async () => {
    seed([
      art("b-wait", "B", { type: "decision", title: "B open decision", createdAt: "2026-05-01T00:00:00.000Z", content: { context: "choose", options: [] } as any }),
      art("a-done", "A", { status: "approved", title: "A approved plan" } as any),
      art("a-wait", "A", { type: "decision", title: "A open decision", content: { context: "choose", options: [] } as any }),
    ]);
    render(<App />);
    choose("A");
    act(() => useArtifactStore.getState().openArtifact("a-done"));
    const next = await screen.findByRole("button", { name: /^next waiting for you: a open decision/i });
    expect(next).toHaveTextContent("Next: A open decision →");
    fireEvent.click(next);
    expect(selected()).toBe("a-wait");
    expect(menu().value).toBe("A");
  });

  it("#656 item 5 — the scope line's Show all clears the filter", () => {
    seed([art("a1"), art("b1", "B")]);
    render(<App />);
    choose("A");
    expect(screen.getByTestId("agent-filter-scope")).toHaveTextContent("1 in other agents");
    const showAll = screen.getByRole("button", { name: "Show all" });
    showAll.focus();
    expect(document.activeElement).toBe(showAll);
    fireEvent.click(showAll);
    expect(menu().value).toBe("all");
    // The button removed itself; keyboard focus lands on the surviving filter menu, not <body>.
    expect(document.activeElement).toBe(menu());
  });

  it("#648 x #650 — under agent A, the receipt's Next link opens B's queue head and the filter follows to B", async () => {
    seed([
      art("a-done", "A", { status: "approved", title: "A approved plan" } as any),
      art("b-wait", "B", { type: "decision", title: "B open decision", content: { context: "choose", options: [] } as any }),
    ]);
    render(<App />);
    choose("A");
    act(() => useArtifactStore.getState().openArtifact("a-done"));
    expect(selected()).toBe("a-done");
    // A has nothing left, so the link names the other agent (#656 item 5).
    const next = await screen.findByRole("button", { name: /next waiting for you in .+: b open decision/i });
    expect(next).toHaveTextContent(/^Next in .+: B open decision →$/);
    fireEvent.click(next);
    expect(selected()).toBe("b-wait");
    expect(menu().value).toBe("B"); // the displayed filter agrees with the opened target
    await waitFor(() => expect(pane("b-wait")).not.toBeNull());
  });

  it("chooses the first canonical pending by owner identity and partitions global pending counts", async () => {
    seed([art("a-find"), art("b1", "B"), art("a-decision", "A", { type: "decision", content: { context: "choose", options: [] } as any })]);
    render(<App />);
    choose("A");
    expect(selected()).toBe("a-decision");
    expect(menu().value).toBe("A");
    expect(screen.getByTestId("agent-filter-scope")).toHaveTextContent("2 pending here · 1 in other agents");
    expect(screen.getByTestId("pending-banner")).toHaveTextContent("3 waiting");
    await waitFor(() => expect(pane("a-decision")).not.toBeNull());
    expect(pane("b1")).toBeNull();
  });

  it("choosing an owner retains its current pending selection; the scoped card's Open it stays inside the owner", () => {
    seed(); render(<App />); choose("A");
    act(() => useArtifactStore.getState().openArtifact("a2"));
    choose("A"); expect(selected()).toBe("a2");
    // #430 — the strip and card own "your turn": the header keeps agent state only.
    expect(screen.queryByRole("button", { name: /Your turn —/ })).toBeNull();
    const card = screen.getByTestId("next-action-card");
    expect(card).toHaveAttribute("data-lead-state", "elsewhere");
    fireEvent.click(within(card).getByRole("button", { name: /^Open next item: / }));
    expect(selected()).toBe("a1");
    expect(useArtifactStore.getState().agentFilter).toBe("A");
  });

  it("does not publish unchanged binding pings and repairs only an ineligible scoped pane", () => {
    seed(); render(<App />); choose("A");
    const listener = vi.fn(); const stop = useArtifactStore.subscribe(listener);
    act(() => useConnectionStore.setState({ lastPingAt: Date.now() } as any));
    expect(listener).not.toHaveBeenCalled(); stop();
    act(() => useArtifactStore.setState({ selectedArtifactId: "b1" }));
    act(() => useArtifactStore.getState().addArtifact(art("b2", "B")));
    expect(selected()).toBe("a1");
    act(() => useArtifactStore.getState().openArtifact("a2"));
    act(() => useArtifactStore.getState().addArtifact(art("a0")));
    expect(selected()).toBe("a2");
  });

  it("labels every populated and unavailable surface using distinct duplicate-title suffixes", () => {
    const ownerA = "same-prefix-agent-00000001", ownerB = "same-prefix-agent-00000002";
    seed([art("a1", ownerA), art("b1", ownerB)]);
    useConnectionStore.setState({ activeSessions: [{ sessionId: ownerA, title: "Pair", live: true }, { sessionId: ownerB, title: "Pair", live: true }] as any });
    render(<App />);
    expect(menu().options.item(1)?.textContent).toContain("Pair (00000001)");
    expect(menu().options.item(2)?.textContent).toContain("Pair (00000002)");
    choose(ownerA);
    expect(screen.getByTestId("agent-filter-scope")).toHaveTextContent("Selected agent — Pair (00000001)");
    act(() => { useConnectionStore.setState({ activeSessions: [] }); useArtifactStore.setState({ artifacts: [art("b1", ownerB)] }); });
    expect(menu().selectedOptions.item(0)?.textContent).toContain("Pair (00000001)");
    expect(screen.getByTestId("agent-filter-empty")).toHaveTextContent("Selected agent — Pair (00000001)");
    expect(screen.getByTestId("agent-filter-scope")).not.toHaveTextContent(ownerA);
  });

  it("n/N use the fresh scoped queue after arrivals, resolution, removal and nonpending selection", () => {
    seed(); render(<App />); choose("A");
    fireEvent.keyDown(document, { key: "n" }); expect(selected()).toBe("a2");
    act(() => useArtifactStore.getState().addArtifact(art("a0", "A", { type: "decision", content: { context: "choose", options: [] } as any })));
    expect(selected()).toBe("a2");
    fireEvent.keyDown(document, { key: "n" }); expect(selected()).toBe("a0");
    act(() => useArtifactStore.getState().updateArtifact("a0", "approved"));
    fireEvent.keyDown(document, { key: "N" }); expect(selected()).toBe("a2");
    act(() => useArtifactStore.setState({ artifacts: useArtifactStore.getState().artifacts.filter((a) => a.id !== "a2") }));
    fireEvent.keyDown(document, { key: "n" }); expect(selected()).toBe("a1");
    act(() => useArtifactStore.getState().updateArtifact("a1", "approved"));
    fireEvent.keyDown(document, { key: "n" }); expect(selected()).toBe("a1");
    expect(menu().value).toBe("A");
  });

  it("j/k retain visible insertion order and clamp, with native select and modifier suppression", () => {
    seed(); render(<App />); choose("A");
    fireEvent.keyDown(menu(), { key: "n" }); expect(selected()).toBe("a1");
    fireEvent.keyDown(document, { key: "j", ctrlKey: true }); expect(selected()).toBe("a1");
    fireEvent.keyDown(document, { key: "j" }); expect(selected()).toBe("a2");
    fireEvent.keyDown(document, { key: "j" }); expect(selected()).toBe("a2");
    fireEvent.keyDown(document, { key: "k" }); expect(selected()).toBe("a1");
  });

  it.each(["collapsed", "narrow"])("scoped navigation remains live in the %s App layout", (layout) => {
    if (layout === "collapsed") usePreferencesStore.setState({ sidebarCollapsed: true });
    if (layout === "narrow") vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
      matches: query === "(max-width: 900px)", media: query, onchange: null,
      addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false,
    }));
    seed(); render(<App />);
    fireEvent.click(screen.getByRole("button", { name: /^Session 1 \(/ }));
    expect(selected()).toBe("a1");
    fireEvent.keyDown(document, { key: "n" }); expect(selected()).toBe("a2");
    fireEvent.keyDown(document, { key: "j" }); expect(selected()).toBe("a2");
    fireEvent.keyDown(document, { key: "N" }); expect(selected()).toBe("a1");
  });

  it("Show all keeps a valid receipt rather than jumping to another agent's pending head", () => {
    seed([art("receipt", "A", { status: "approved" }), art("b1", "B")]);
    render(<App />); choose("A"); choose("all");
    expect(selected()).toBe("receipt");
  });

  it("keeps a valid scoped receipt when no pending remains, otherwise chooses the first visible fallback", () => {
    seed([art("receipt", "A", { status: "approved" }), art("b1", "B")]);
    render(<App />); choose("A"); expect(selected()).toBe("receipt");
    fireEvent.keyDown(document, { key: "n" }); expect(selected()).toBe("receipt");
    choose("A"); expect(selected()).toBe("receipt");
    expect(screen.getByTestId("agent-filter-scope")).toHaveTextContent("0 pending here · 1 in other agents");
  });

  it("retains unavailable choice across a same-session snapshot reset without showing another owner's detail", async () => {
    seed(); render(<App />); choose("A");
    act(() => { useArtifactStore.getState().reset(); useArtifactStore.setState({ artifacts: [art("b1", "B")], selectedArtifactId: "b1" }); });
    expect(menu().value).toBe("A");
    expect(screen.getByTestId("agent-filter-empty")).toBeInTheDocument();
    expect(pane("b1")).toBeNull();
    const recover = screen.getByRole("button", { name: "Show all agents" }); recover.focus();
    fireEvent.click(recover);
    expect(screen.queryByTestId("agents-filter-menu")).toBeNull();
    expect(useArtifactStore.getState().agentFilter).toBe("all"); expect(selected()).toBe("b1");
    await waitFor(() => expect(pane("b1")).not.toBeNull());
    expect(document.activeElement).not.toBe(document.body);
  });

  it("resets only for an actual bound-session/project switch and retains root enrichment/catalog loss", () => {
    seed(); render(<App />); choose("A");
    act(() => useConnectionStore.setState({ projectRoot: null }));
    act(() => useConnectionStore.setState({ projectRoot: "/project", activeSessions: [] }));
    expect(menu().value).toBe("A");
    act(() => useConnectionStore.setState({ connected: false, hydrated: false }));
    act(() => useConnectionStore.setState({ connected: true, hydrated: true }));
    expect(menu().value).toBe("A");
    act(() => useConnectionStore.setState({ projectRoot: "/another" }));
    expect(useArtifactStore.getState().agentFilter).toBe("all");
    expect(screen.queryByRole("combobox", { name: /^Agents/ })).toBeNull();
    act(() => useConnectionStore.setState({ hydratedBinding: "bound@/another" }));
    expect(menu().value).toBe("all");
    choose("A");
    act(() => useConnectionStore.setState({ sessionId: "different" }));
    expect(useArtifactStore.getState().agentFilter).toBe("all");
    expect(screen.queryByRole("combobox", { name: /^Agents/ })).toBeNull();
    act(() => useConnectionStore.setState({ hydratedBinding: "different@/another" }));
    expect(menu().value).toBe("all");
  });

  it("explicit global high token opens follow owner atomically, same-agent stays scoped, All stays All", () => {
    const extra = Array.from({ length: 5 }, (_, i) => art("p" + i, "A", { createdAt: "2026-05-01T00:00:00.000Z", type: "spec", content: { objective: "Review", requirements: [], context: "Review: packet" } as any }));
    seed([...extra, art("b-high", "B", { type: "decision", content: { context: "choose", stakes: "high", options: [] } as any })]);
    render(<App />); choose("A");
    const publications: { owner: string; id: string | null }[] = [];
    const stop = useArtifactStore.subscribe((s) => publications.push({ owner: s.agentFilter, id: s.selectedArtifactId }));
    const token = screen.getByRole("button", { name: /1 high-stakes decision waiting/ });
    token.focus();
    fireEvent.click(token); stop();
    expect(publications).toEqual([{ owner: "B", id: "b-high" }]);
    expect(menu().value).toBe("B"); expect(selected()).toBe("b-high");
    expect(useConnectionStore.getState().sessionId).toBe("bound");
    expect(token).not.toBeInTheDocument();
    expect(screen.getByTestId("pending-banner")).toContainElement(document.activeElement as HTMLElement);
    expect(screen.getByTestId("pending-banner")).toHaveTextContent("6 waiting");
    act(() => window.dispatchEvent(new CustomEvent("dp:focus-artifact", { detail: { artifactId: "b-high" } })));
    expect(menu().value).toBe("B");
    choose("all");
    act(() => window.dispatchEvent(new CustomEvent("dp:focus-artifact", { detail: { artifactId: "b-high" } })));
    expect(menu().value).toBe("all"); expect(selected()).toBe("b-high");
  });

  it.each([false, true])("#668 counts a high recommendation with no visible detail (bar ON=%s)", (nextUpBar) => {
    usePreferencesStore.setState({ nextUpBar });
    useConnectionStore.setState({ sessionId: null, hydratedBinding: null, activeSessions: [] });
    useArtifactStore.setState({
      artifacts: ["lead", "chip-one", "chip-two", "b-high"].map((id, index) =>
        art(id, id === "b-high" ? "B" : "A", {
          type: "decision", title: id, createdAt: `2026-06-0${index + 1}T00:00:00.000Z`,
          content: {
            context: "Choose", decisionId: id, stakes: id === "lead" || id === "b-high" ? "high" : "medium",
            options: [{ id: "option", title: "Synthetic option", description: "Test choice" }],
          },
        }),
      ),
      selectedArtifactId: "b-high",
    });
    render(<App />);
    const token = () => screen.queryByRole("button", {
      name: nextUpBar ? "+1 high decision" : /1 high-stakes decision waiting.*b-high/,
    });
    const activeDetail = () => document.querySelector('[data-artifact-id="b-high"]:not([inert])');
    expect(useConnectionStore.getState().sessionId).toBeNull();
    expect(activeDetail()).not.toBeNull();
    expect(token()).toBeNull();

    act(() => useArtifactStore.setState({ agentFilter: "A" }));
    expect(selected()).toBe("b-high");
    expect(activeDetail()).toBeNull();
    expect(token()).toBeInTheDocument();
    act(() => useArtifactStore.setState({ agentFilter: "all" }));
    expect(token()).toBeNull();

    act(() => useReplayStore.setState({ active: true, cursor: "2026-06-03T00:00:00.000Z" }));
    expect(activeDetail()).toBeNull();
    expect(token()).toBeInTheDocument();
    act(() => useReplayStore.setState({ active: false }));
    expect(token()).toBeNull();

    act(() => useConnectionStore.setState({ hydrated: false }));
    expect(screen.getByLabelText("Loading session")).toBeInTheDocument();
    expect(token()).toBeInTheDocument();
    act(() => useConnectionStore.setState({ hydrated: true }));
    expect(token()).toBeNull();

    for (const selectedArtifactId of ["lead", "missing", null]) {
      act(() => useArtifactStore.setState({ selectedArtifactId }));
      expect(token()).toBeInTheDocument();
    }
    const outside = screen.getByRole("main");
    outside.focus();
    act(() => useArtifactStore.setState({ selectedArtifactId: "b-high" }));
    expect(token()).toBeNull();
    expect(outside).toHaveFocus();
    const lead = screen.getByTestId(nextUpBar ? "next-up-bar" : "pending-next");
    expect(lead.getAttribute("data-next-copy")).toContain("lead");
    expect(screen.getByTestId(nextUpBar ? "next-up-bar" : "pending-banner")).toHaveTextContent(
      nextUpBar ? "Decide 4" : "4 waiting",
    );
  });

  it("scopes only the OFF lead; the queue and its counts stay global", () => {
    const foreign = [1, 2, 3, 4].map((index) => art(`b${index}`, "B", {
      type: "decision", title: `Foreign ${index}`, content: { context: "Choose", decisionId: `b${index}`, options: [] },
      createdAt: `2026-05-0${index}T00:00:00.000Z`,
    }));
    seed([...foreign, art("a1", "A", { title: "Local first" }), art("a2", "A", { title: "Local second" })]);
    render(<App />);
    const banner = screen.getByTestId("pending-banner");
    const line = () => screen.getByTestId("pending-next");
    expect(line()).toHaveTextContent("Foreign 1");
    fireEvent.click(within(banner).getByTestId("waiting-disclosure"));
    const rows = () => within(screen.getByRole("list", { name: "Also waiting for you" })).getAllByRole("listitem").map((r) => r.querySelector("button")!.childNodes[0]!.textContent);
    expect(rows()).toEqual(["Foreign 2", "Foreign 3", "Foreign 4", "Local first", "Local second"]);

    choose("A");
    expect(line()).toHaveTextContent("Local first");
    expect(banner).toHaveTextContent("6 waiting");
    expect(within(banner).getByTestId("waiting-disclosure")).toHaveTextContent("5 more waiting");
    expect(rows()).toEqual(["Foreign 1", "Foreign 2", "Foreign 3", "Foreign 4", "Local second"]);
    act(() => useArtifactStore.getState().openArtifact("a2"));
    fireEvent.click(within(screen.getByTestId("next-action-card")).getByRole("button", { name: "Open next item: Local first" }));
    expect(selected()).toBe("a1");
    expect(menu().value).toBe("A");
    expect(useConnectionStore.getState().sessionId).toBe("bound");

    fireEvent.click(screen.getByRole("button", { name: "Show all" }));
    expect(line()).toHaveTextContent("Foreign 1");
    choose("A");
    act(() => usePreferencesStore.setState({ nextUpBar: true }));
    expect(screen.getByTestId("next-up-bar").getAttribute("data-next-copy")).toContain("Foreign 1");
    expect(screen.getByTestId("next-up-bar")).toHaveTextContent("Decide 6");
  });

  it("leaves an empty agent without a foreign artifact lead and keeps a terminal-held lead global", () => {
    seed([art("a1", "A", { status: "approved" }), art("b1", "B", { title: "Foreign review" })]);
    render(<App />);
    choose("A");
    expect(screen.queryByTestId("pending-next")).toBeNull();
    expect(screen.getByTestId("pending-banner")).toHaveTextContent("1 waiting");
    expect(screen.getByTestId("agent-filter-scope")).toHaveTextContent("0 pending here · 1 in other agents");

    act(() => usePreflightBlockStore.setState({ blocks: [{
      id: "hold", at: "2026-06-02T00:00:00.000Z", source: "session",
      concept: "migrations", via: "concept", lane: "hook", decision: "ask", targetPath: "db/m.sql",
    }] }));
    expect(screen.getByTestId("pending-next")).toHaveTextContent("HELD IN TERMINAL");
    expect(screen.getByRole("button", { name: "Open the gate log at this hold" })).toBeInTheDocument();
    act(() => useReplayStore.setState({ active: true, cursor: "2026-06-03T00:00:00.000Z" }));
    expect(screen.getByTestId("pending-next")).toHaveTextContent("HELD IN TERMINAL");
    expect(screen.queryByRole("button", { name: "Open the gate log at this hold" })).toBeNull();
    act(() => {
      useReplayStore.setState({ active: false });
      usePreflightBlockStore.setState({ blocks: [] });
    });
    fireEvent.click(screen.getByRole("button", { name: "Show all" }));
    expect(screen.getByTestId("pending-next")).toHaveTextContent("Foreign review");
  });

  it("updates the scoped lead at the replay cursor without changing global pending totals", () => {
    seed([
      art("a1", "A", { title: "Local research" }),
      art("future", "A", { title: "Future decision", type: "decision", createdAt: "2026-06-03T00:00:00.000Z",
        content: { context: "Choose", decisionId: "future", options: [] } }),
      art("b1", "B", { title: "Foreign research" }),
    ]);
    render(<App />);
    choose("A");
    expect(screen.getByTestId("pending-next")).toHaveTextContent("Future decision");
    act(() => useReplayStore.setState({ active: true, cursor: "2026-06-02T00:00:00.000Z" }));
    expect(screen.getByTestId("pending-next")).toHaveTextContent("Local research");
    const main = screen.getByRole("main");
    main.focus();
    act(() => useReplayStore.setState({ cursor: "2026-05-31T00:00:00.000Z" }));
    expect(screen.queryByTestId("pending-next")).toBeNull();
    expect(screen.getByTestId("pending-banner")).toHaveTextContent("3 waiting");
    expect(main).toHaveFocus();
  });

  it("replay navigation respects cutoff and scoped n/N, rejecting a future explicit open", () => {
    seed([art("a1"), art("a-future", "A", { createdAt: "2026-07-01T00:00:00.000Z" }), art("b1", "B")]);
    useReplayStore.setState({ active: true, cursor: "2026-06-02T00:00:00.000Z" });
    render(<App />); choose("A");
    fireEvent.keyDown(document, { key: "n" }); expect(selected()).toBe("a1");
    fireEvent.keyDown(document, { key: "j" }); expect(selected()).toBe("a1");
    act(() => window.dispatchEvent(new CustomEvent("dp:focus-artifact", { detail: { artifactId: "a-future" } })));
    expect(selected()).toBe("a1"); expect(menu().value).toBe("A");
    act(() => useReplayStore.setState({ active: false, cursor: "" }));
    fireEvent.keyDown(document, { key: "n" }); expect(selected()).toBe("a-future");
  });

  it("fulfills the same unloaded Open intent using its real owner without receipt leakage", () => {
    seed();
    useConnectionStore.setState({ sessionId: "A", hydratedBinding: "A@/project" });
    const accepted = sessionVisits.plan({ projectRoot: "/project", sessionId: "A", currentSelection: "a1" });
    sessionVisits.commit(accepted, useArtifactStore.getState().artifacts, "a1");
    sessionVisits.select("a1", "A");
    render(<App />); choose("A");
    localStorage.setItem("dp-selected-artifact", "a1");
    const visits = localStorage.getItem("dp-session-visits-v1");
    expect(JSON.parse(visits!).entries[JSON.stringify(["/project", "A"])].selected).toBe("a1");
    expect(localStorage.getItem("dp-selected-artifact")).toBe("a1");
    act(() => window.dispatchEvent(new CustomEvent("dp:focus-artifact", { detail: { artifactId: "missing" } })));
    expect(selected()).toBe("missing"); expect(menu().value).toBe("A");
    expect(screen.getByText(/This artifact is unavailable/)).toBeInTheDocument();
    expect(localStorage.getItem("dp-selected-artifact")).toBe("a1");
    act(() => useArtifactStore.getState().addArtifact(art("missing", "B")));
    expect(selected()).toBe("missing"); expect(menu().value).toBe("B");
    expect(localStorage.getItem("dp-selected-artifact")).toBe("a1");
    expect(localStorage.getItem("dp-session-visits-v1")).toBe(visits);
  });

  it.each(["selection", "filter", "session", "replay"])("late unknown target does not supersede newer %s intent", (intent) => {
    seed(); render(<App />); choose("A");
    act(() => window.dispatchEvent(new CustomEvent("dp:focus-artifact", { detail: { artifactId: "late" } })));
    if (intent === "selection") act(() => useArtifactStore.getState().openArtifact("a2"));
    if (intent === "filter") choose("B");
    if (intent === "session") act(() => useConnectionStore.setState({ sessionId: "other" }));
    if (intent === "replay") act(() => useReplayStore.setState({ active: true, cursor: "2026-06-02T00:00:00.000Z" }));
    const id = selected(); const filter = useArtifactStore.getState().agentFilter;
    act(() => useArtifactStore.getState().addArtifact(art("late", "B")));
    expect(selected()).toBe(id); expect(useArtifactStore.getState().agentFilter).toBe(filter);
  });

  it("does not fulfill an unknown replay target created after the cursor", () => {
    seed(); useReplayStore.setState({ active: true, cursor: "2026-06-02T00:00:00.000Z" });
    render(<App />); choose("A");
    act(() => useArtifactStore.getState().openArtifact("future"));
    act(() => useArtifactStore.getState().addArtifact(art("future", "B", { createdAt: "2026-07-01T00:00:00.000Z" })));
    expect(menu().value).toBe("A"); expect(pane("future")).toBeNull();
  });

  it("preserves scoped explicit superseded-version detail and clears exact intent on filter navigation", async () => {
    seed([art("a-old", "A", { status: "superseded" }), art("a-current", "A", { parentId: "a-old" }), art("b1", "B")]);
    render(<App />); choose("B");
    act(() => useArtifactStore.getState().openArtifactExact("a-old"));
    expect(menu().value).toBe("A"); expect(selected()).toBe("a-old");
    await waitFor(() => expect(pane("a-old")).not.toBeNull());
    choose("A"); expect(selected()).toBe("a-current"); expect(useArtifactStore.getState().exactNavigationId).toBeNull();
  });

  it.each(["Comment threads", "Earlier notes"])("#883 opens the deleted source step through %s", async (entryPoint) => {
    // jsdom has no compositor. Exercise the pane's reduced-motion path so
    // visibility reflects the selected version instead of frame-zero opacity.
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === "(prefers-reduced-motion: reduce)", media: query,
      addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
    }));
    const privacy = {
      description: "Review save behavior", reasoning: "Keep drafts private.",
      preview: { filePath: "draft.ts", before: "", after: "keepPrivate();" },
    };
    const retry = { description: "Review save behavior", reasoning: "Retry a failed save." };
    const original = art("plan-v1", "A", {
      title: "Save plan", type: "plan", status: "superseded",
      content: { steps: [privacy, retry], estimatedChanges: 2 },
    });
    const current = art("plan-v2", "A", {
      title: "Save plan", type: "plan", version: 2, parentId: original.id,
      content: { steps: [retry], estimatedChanges: 1 },
    });
    useArtifactStore.setState({
      artifacts: [original, current],
      selectedArtifactId: current.id,
      comments: {
        [original.id]: [0, 1].map((stepIndex) => ({
          id: "old-note-" + stepIndex,
          sessionId: original.sessionId,
          author: "human" as const,
          content: "Check this",
          acknowledged: false,
          parentCommentId: null,
          createdAt: "2026-06-01T10:00:00.000Z",
          target: { artifactId: original.id, stepIndex },
        })),
      },
    });
    render(<App />);

    expect(await screen.findByText(retry.reasoning)).toBeVisible();
    expect(screen.queryByText(privacy.reasoning)).not.toBeInTheDocument();
    const earlierNotes = screen.getByRole("region", { name: "Earlier plan step notes" });
    expect(earlierNotes).toBeVisible();
    expect(earlierNotes).toHaveTextContent(/Earlier notes: 2 unanswered/);
    const privacySource = within(earlierNotes).getByRole("button", { name: "View on v1, step 1" });
    expect(within(earlierNotes).getByRole("button", { name: "View on v1, step 2" })).toBeVisible();

    if (entryPoint === "Earlier notes") {
      privacySource.focus();
      fireEvent.click(privacySource);
    } else {
      const opener = screen.getByRole("button", { name: /comment threads/i });
      opener.focus();
      fireEvent.click(opener);
      const rail = await screen.findByRole("dialog", { name: /comment threads/i });
      const jump = within(rail).getByRole("button", { name: /step 1.*jump to this comment/i });
      jump.focus();
      fireEvent.click(jump);
    }

    expect(screen.queryByRole("dialog", { name: /comment threads/i })).not.toBeInTheDocument();
    const sourceStep = (await screen.findByText(privacy.reasoning)).closest<HTMLElement>("[data-comment-anchor]")!;
    await waitFor(() => expect(sourceStep).toHaveClass("dp-anchor-highlight"));
    const sourceThread = within(sourceStep);
    const viewNotes = sourceThread.getByRole("button", { name: /view comments/i });
    expect(viewNotes).toHaveFocus();
    expect(sourceThread.queryByRole("button", { name: /on this line|about this line/i })).not.toBeInTheDocument();
    fireEvent.click(viewNotes);
    expect(sourceThread.getByText("Check this")).toBeVisible();
    expect(sourceThread.queryByRole("textbox")).not.toBeInTheDocument();
  });

  it.each([false, true])("successful real changeset POST advances only within the latest scoped queue (arrival=%s)", async (arrival) => {
    let finish!: () => void;
    const response = () => new Response(JSON.stringify({ blocks: [], sessions: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST" && String(input).includes("/a-cs/status")) {
        return new Promise<Response>((resolve) => { finish = () => resolve(response()); });
      }
      return response();
    }));
    useConnectionStore.setState({ sessionId: "A", hydratedBinding: "A@/project" });
    const cs = art("a-cs", "A", { type: "changeset", content: { summary: "change", files: [{ path: "a.ts", changeType: "modified", hunks: [] }], reviewState: { "a.ts": "needs_changes" }, reviewReasons: { "a.ts": "fix" } } as any });
    seed([cs, art("b-high", "B", { type: "decision", content: { context: "choose", stakes: "high", options: [] } as any })]);
    render(<App />); choose("A");
    fireEvent.click(await screen.findByTestId("send-back"));
    await waitFor(() => expect(finish).toBeTypeOf("function"));
    if (arrival) act(() => useArtifactStore.getState().addArtifact(art("a-arrival")));
    await act(async () => { finish(); });
    expect(selected()).toBe(arrival ? "a-arrival" : "a-cs");
    expect(menu().value).toBe("A");
    expect(useArtifactStore.getState().artifacts.find((a) => a.id === "a-cs")?.status).toBe("revised");
  });

  it.each(["filter", "selection", "binding", "replay"])("a delayed changeset verdict cannot hijack newer %s intent", async (intent) => {
    let finish!: () => void;
    const update = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    const original = useArtifactStore.getState().updateArtifactStatus;
    const cs = art("a-cs", "A", { type: "changeset", content: { summary: "change", files: [{ path: "a.ts", changeType: "modified", hunks: [] }], reviewState: { "a.ts": "needs_changes" }, reviewReasons: { "a.ts": "fix" } } as any });
    seed([cs, art("a2"), art("b1", "B"), art("b2", "B")]);
    useArtifactStore.setState({ updateArtifactStatus: update });
    try {
      render(<App />); choose("A");
      fireEvent.click(await screen.findByTestId("send-back"));
      await waitFor(() => expect(update).toHaveBeenCalled());
      if (intent === "filter") choose("B");
      if (intent === "selection") act(() => window.dispatchEvent(new CustomEvent("dp:focus-artifact", { detail: { artifactId: "a2" } })));
      if (intent === "binding") act(() => useConnectionStore.setState({ sessionId: "different" }));
      if (intent === "replay") act(() => useReplayStore.setState({ active: true, cursor: "2026-06-02T00:00:00.000Z" }));
      const before = selected();
      await act(async () => { finish(); });
      expect(selected()).toBe(before);
    } finally { useArtifactStore.setState({ updateArtifactStatus: original }); }
  });
});
