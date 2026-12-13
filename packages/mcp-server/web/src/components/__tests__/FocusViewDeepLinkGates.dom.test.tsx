/**
 * #838 x #841 integration — a focus link (`?view=focus&session=S&artifact=X`)
 * shares the session bootstrap and snapshot load with the full companion, but
 * none of #841's sidebar-only deep-link behaviour may fire: no session-filter
 * preselect, no `?artifact=` fallback toast, no deferred `[data-dp-pane]`
 * scroll. FocusView validates the owner and advances its own replay cursor,
 * including on the cold replay path (an unregistered `?session=`).
 *
 * Fakes only: a fake daemon `fetch`, a recording `scrollIntoView`, and a
 * queued `requestAnimationFrame` that the test drains by hand.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, waitFor, act } from "@testing-library/react";
import App from "../../App";
import { useArtifactStore } from "../../stores/artifact";
import { useConnectionStore } from "../../stores/connection";
import { useReplayStore } from "../../stores/replay";
import { useToastStore } from "../../stores/toast";
import { useContextBankStore } from "../../stores/contextBank";
import { useOverlayStore } from "../../stores/overlay";
import { resetLedgerStoreForTests } from "../../stores/ledger";

const art = (id: string, sessionId: string, createdAt: string, status = "draft") =>
  ({
    id, sessionId, type: "research", version: 1, parentId: null, title: `Title ${id}`, status,
    content: { summary: "s", findings: [] }, agentReasoning: null, createdAt, updatedAt: createdAt,
  }) as any;

const T1 = "2026-08-01T00:00:00.000Z";
const T2 = "2026-08-01T00:05:00.000Z";

interface FakeDaemon { requests: string[] }

function fakeDaemon(opts: {
  activeSessions: Array<{ sessionId: string }>;
  sessions?: Record<string, unknown>;
  /** Hold a session snapshot read until the test releases it. */
  holdSession?: Promise<void>;
}): FakeDaemon {
  const daemon: FakeDaemon = { requests: [] };
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = String(input);
    daemon.requests.push(url);
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    if (url.includes("/api/active-sessions")) return json({ sessions: opts.activeSessions });
    if (url.includes("/api/context-bank")) return json({
      generatedAt: T1, projects: [], staleAfterDays: 21,
      totals: { projects: 0, sessions: 0, openDecisions: 0, needsYou: 0, waitingOnAgent: 0, staleProjects: 0 },
    });
    if (url.includes("/api/ledger/digest")) return json({
      shapedThisProject: 0, nearMissesThisProject: 0, blockedThisProject: 0, sessionsTouched: 0,
      topCitedStances: [], globalLedger: { concepts: 0, projects: 0, multiProjectConcepts: 0 },
    });
    const m = url.match(/\/api\/sessions\/([^/?]+)(\/annotations)?/);
    if (m) {
      if (m[2]) return json({ annotations: [] });
      const state = opts.sessions?.[decodeURIComponent(m[1]!)];
      if (state && opts.holdSession) await opts.holdSession;
      return state ? json(state) : json({ error: "not found" }, 404);
    }
    return json({ sessions: [], projects: [] });
  });
  return daemon;
}

// Recording scrollIntoView + hand-drained rAF queue.
let scrolls: Element[] = [];
let rafQueue: FrameRequestCallback[] = [];
let origRaf: typeof window.requestAnimationFrame;
let origCancelRaf: typeof window.cancelAnimationFrame;
let origScroll: PropertyDescriptor | undefined;
const drainRaf = () => act(() => {
  for (let i = 0; i < 10 && rafQueue.length > 0; i++) rafQueue.splice(0).forEach((cb) => cb(16));
});

let before: string;
beforeEach(() => {
  before = window.location.href;
  resetLedgerStoreForTests();
  useContextBankStore.getState().reset();
  useArtifactStore.getState().reset();
  useToastStore.getState().dismissAll();
  useOverlayStore.setState({ count: 0 });
  useReplayStore.setState({
    active: false, exiting: false, sessionId: null, events: [], cursor: "", playing: false, annotations: [], decisions: [],
  } as never);
  scrolls = [];
  rafQueue = [];
  origRaf = window.requestAnimationFrame;
  origCancelRaf = window.cancelAnimationFrame;
  origScroll = Object.getOwnPropertyDescriptor(Element.prototype, "scrollIntoView");
  window.requestAnimationFrame = ((cb: FrameRequestCallback) => rafQueue.push(cb)) as typeof window.requestAnimationFrame;
  window.cancelAnimationFrame = (() => {}) as typeof window.cancelAnimationFrame;
  Object.defineProperty(Element.prototype, "scrollIntoView", {
    configurable: true, writable: true,
    value: function (this: Element) { scrolls.push(this); },
  });
});
afterEach(() => {
  window.requestAnimationFrame = origRaf;
  window.cancelAnimationFrame = origCancelRaf;
  if (origScroll) Object.defineProperty(Element.prototype, "scrollIntoView", origScroll);
  else delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
  useToastStore.getState().dismissAll();
  useReplayStore.setState({ active: false, exiting: false, sessionId: null, cursor: "" } as never);
  window.history.replaceState(null, "", before);
  vi.unstubAllGlobals();
});

function sidebarScrolls(): Element[] {
  return scrolls.filter((el) => el.hasAttribute("data-artifact-item") || el.hasAttribute("data-dp-pane"));
}

describe("#838 x #841 — focus links skip the companion's deep-link side effects", () => {
  it("live owner: no sidebar filter, no fallback toast, no deferred pane scroll", async () => {
    window.history.replaceState(null, "", "/?view=focus&session=s_live&artifact=art_2");
    fakeDaemon({ activeSessions: [{ sessionId: "s_live" }, { sessionId: "s_other" }] });
    useConnectionStore.setState({
      connected: true, hydrated: true, hydratedBinding: null, sessionId: "s_live", reviewEnded: null, activeSessions: [],
    } as never);
    useArtifactStore.setState({
      artifacts: [art("art_1", "s_live", T1), art("art_2", "s_live", T2), art("art_x", "s_other", T2)],
      selectedArtifactId: null,
      agentFilter: "all",
    } as never);

    render(<App />);
    await screen.findByTestId("focus-view");
    await waitFor(() => expect(useArtifactStore.getState().selectedArtifactId).toBe("art_2"));
    await drainRaf();

    expect(useArtifactStore.getState().agentFilter).toBe("all");
    expect(useToastStore.getState().toasts).toHaveLength(0);
    expect(sidebarScrolls()).toEqual([]);
    expect(document.querySelector("[data-artifact-item]")).toBeNull();
  });

  it("missing artifact: FocusView's own not-found state, never the companion's fallback toast", async () => {
    window.history.replaceState(null, "", "/?view=focus&session=s_live&artifact=nope");
    fakeDaemon({ activeSessions: [{ sessionId: "s_live" }] });
    useConnectionStore.setState({
      connected: true, hydrated: true, hydratedBinding: null, sessionId: "s_live", reviewEnded: null, activeSessions: [],
    } as never);
    useArtifactStore.setState({ artifacts: [art("art_1", "s_live", T1)], selectedArtifactId: null } as never);

    render(<App />);
    await screen.findByTestId("focus-not-found");
    await drainRaf();
    // Give the (gated) resolver every chance to fire.
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });

    expect(useToastStore.getState().toasts).toHaveLength(0);
    expect(useArtifactStore.getState().agentFilter).toBe("all");
    expect(sidebarScrolls()).toEqual([]);
  });

  it("cold replay (unregistered session): bootstrap enters replay once, FocusView owns the cursor", async () => {
    window.history.replaceState(null, "", "/?view=focus&session=s_stale&artifact=art_2");
    const daemon = fakeDaemon({
      activeSessions: [{ sessionId: "s_live" }],
      sessions: {
        s_stale: {
          sessionId: "s_stale",
          artifacts: [art("art_1", "s_stale", T1), art("art_2", "s_stale", T2)],
          comments: [], decisions: [], planReviews: [], requests: [],
        },
      },
    });
    useConnectionStore.setState({
      connected: true, hydrated: true, hydratedBinding: null, sessionId: "s_live", reviewEnded: null, activeSessions: [],
    } as never);
    useArtifactStore.setState({ artifacts: [art("art_live", "s_live", T1)], selectedArtifactId: null } as never);

    render(<App />);

    await waitFor(() => expect(useReplayStore.getState().active).toBe(true));
    expect(useReplayStore.getState().sessionId).toBe("s_stale");
    await waitFor(() => expect(useReplayStore.getState().cursor).toBe(T2));
    await screen.findByTestId("focus-replay");
    await drainRaf();

    const snapshotReads = daemon.requests.filter((u) => /\/api\/sessions\/s_stale(\?|$)/.test(u));
    expect(snapshotReads).toHaveLength(1);
    expect(useArtifactStore.getState().agentFilter).toBe("all");
    expect(useToastStore.getState().toasts).toHaveLength(0);
    expect(sidebarScrolls()).toEqual([]);
  });

  it("returns to the original debrief from a citation without leaving replay or moving its cursor", async () => {
    window.history.replaceState(null, "", "/?view=focus&session=s_stale&artifact=report");
    const report = {
      ...art("report", "s_stale", T2), type: "debrief",
      content: { summary: "What changed", sections: [], needsYourEyes: [
        { what: "Check the result", why: "Only retry was tested.", artifactRef: "source" },
      ] },
    };
    fakeDaemon({
      activeSessions: [{ sessionId: "s_live" }],
      sessions: { s_stale: {
        sessionId: "s_stale", artifacts: [art("source", "s_stale", T1), report],
        comments: [], decisions: [], planReviews: [], requests: [],
      } },
    });
    useConnectionStore.setState({
      connected: true, hydrated: true, hydratedBinding: null, sessionId: "s_live", reviewEnded: null, activeSessions: [],
    } as never);
    useArtifactStore.setState({ artifacts: [], selectedArtifactId: null } as never);

    render(<App />);
    const link = await screen.findByTestId("debrief-artifact-ref");
    await act(async () => { link.click(); });
    expect(screen.getByRole("heading", { level: 1, name: "Title source" })).toHaveFocus();
    expect(useReplayStore.getState().cursor).toBe(T2);
    const back = screen.getByRole("button", { name: "Back to debrief" });
    await act(async () => { back.click(); });
    expect(screen.getByRole("heading", { level: 1, name: "Title report" })).toHaveFocus();
    expect(screen.getByTestId("focus-replay")).toBeInTheDocument();
    expect(useReplayStore.getState()).toMatchObject({ active: true, sessionId: "s_stale", cursor: T2 });
    expect(useArtifactStore.getState().selectedArtifactId).toBe("report");
    expect(screen.queryByRole("button", { name: "Back to debrief" })).toBeNull();
  });

  it("cold replay survives a navigationEpoch bump before commit and lands read-only on the target", async () => {
    // FocusView pins the selection with openArtifact (which bumps
    // navigationEpoch). #841's automatic replay cancels on any epoch change in
    // the companion — in focus mode that would cancel the replay FocusView
    // needs, so focus mode must own navigation for the whole replay.
    window.history.replaceState(null, "", "/?view=focus&session=s_stale&artifact=art_2");
    let release!: () => void;
    const holdSession = new Promise<void>((r) => { release = r; });
    const daemon = fakeDaemon({
      activeSessions: [{ sessionId: "s_live" }],
      holdSession,
      sessions: {
        s_stale: {
          sessionId: "s_stale",
          artifacts: [art("art_1", "s_stale", T1), art("art_2", "s_stale", T2)],
          comments: [], decisions: [], planReviews: [], requests: [],
        },
      },
    });
    useConnectionStore.setState({
      connected: true, hydrated: true, hydratedBinding: null, sessionId: "s_live", reviewEnded: null, activeSessions: [],
    } as never);
    useArtifactStore.setState({ artifacts: [art("art_live", "s_live", T1)], selectedArtifactId: null } as never);

    render(<App />);
    await screen.findByTestId("focus-loading");
    // The automatic replay is in flight: its snapshot read is parked.
    await waitFor(() => expect(daemon.requests.some((u) => /\/api\/sessions\/s_stale(\?|$)/.test(u))).toBe(true));
    const epochBefore = useArtifactStore.getState().navigationEpoch;
    // A selection pin while the snapshot read is still in flight.
    act(() => useArtifactStore.getState().openArtifact("art_live"));
    expect(useArtifactStore.getState().navigationEpoch).toBeGreaterThan(epochBefore);
    await act(async () => { release(); });

    await waitFor(() => expect(useReplayStore.getState().active).toBe(true));
    expect(useReplayStore.getState().sessionId).toBe("s_stale");
    await waitFor(() => expect(useReplayStore.getState().cursor).toBe(T2));
    await screen.findByTestId("focus-replay");
    await waitFor(() => expect(useArtifactStore.getState().selectedArtifactId).toBe("art_2"));
    await drainRaf();
    expect(useToastStore.getState().toasts).toHaveLength(0);
    expect(sidebarScrolls()).toEqual([]);
  });
});
