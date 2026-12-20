/**
 * THE LANDING DECISION. The bank takes the landing only when it carries
 * cross-signal the session view structurally cannot show; otherwise the app
 * lands exactly where it always has. Both directions are pinned here, plus the
 * deep link, because "the surface nobody lands on" is this project's own
 * recurring death class — and its inverse (a triage index in front of someone
 * with one project and one thread) is the over-correction.
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import App from "../../App";
import { setAdapterFactoryForTests } from "../../lib/connection-adapter";
import { useContextBankStore } from "../../stores/contextBank";
import { useConnectionStore } from "../../stores/connection";
import { useArtifactStore } from "../../stores/artifact";
import { openSessionReplay } from "../../lib/session-replay";
import { beginSessionTransition } from "../../lib/session-transition";
import { replayRehydrateSettled, useReplayStore } from "../../stores/replay";
import { useToastStore } from "../../stores/toast";
import type { Artifact } from "@deeppairing/shared";
import type { BankProject, BankSession, ContextBank } from "../../lib/bank";
import { resetLedgerStoreForTests } from "../../stores/ledger";

// The replay route has its own module tests; here we assert App HANDS OFF to it
// (a fake, not a mock of the whole fetch layer).
vi.mock("../../lib/session-replay", () => ({
  enterSessionReplay: vi.fn().mockResolvedValue(true),
  openSessionReplay: vi.fn().mockResolvedValue({ status: "opened" }),
}));

const CURRENT = "/p/alpha";

function session(over: Partial<BankSession> = {}): BankSession {
  return {
    sessionId: "s1",
    projectRoot: CURRENT,
    projectName: "alpha",
    oneLiner: "We replaced the session cache",
    derivationRung: "debrief-summary",
    derivationQuality: "rich",
    lastActivity: "2026-08-01T00:00:00.000Z",
    artifactCount: 3,
    openDecisions: [],
    openDecisionCount: 0,
    draftReviewCount: 0,
    unansweredQuestionCount: 0,
    salience: ["quiet"],
    ...over,
  };
}

function bankOf(projects: BankProject[]): ContextBank {
  return {
    generatedAt: "2026-08-20T00:00:00.000Z",
    projects,
    totals: { projects: projects.length, sessions: 1, openDecisions: 0, needsYou: 0, waitingOnAgent: 0, staleProjects: 0 },
    staleAfterDays: 21,
  };
}

const oneProject = bankOf([
  { projectRoot: CURRENT, name: "alpha", lastSeen: "2026-08-01T00:00:00.000Z", stale: false, sessions: [session()], openDecisionCount: 0, needsYouCount: 0, waitingOnAgentCount: 0 },
]);
const twoProjects = bankOf([
  { projectRoot: CURRENT, name: "alpha", lastSeen: "2026-08-01T00:00:00.000Z", stale: false, sessions: [session()], openDecisionCount: 0, needsYouCount: 0, waitingOnAgentCount: 0 },
  { projectRoot: "/p/beta", name: "beta", lastSeen: "2026-08-01T00:00:00.000Z", stale: false, sessions: [session({ sessionId: "s2", projectRoot: "/p/beta", projectName: "beta" })], openDecisionCount: 0, needsYouCount: 0, waitingOnAgentCount: 0 },
]);

function stubDaemon(
  bank: ContextBank,
  activeSessions: Array<{ sessionId: string }> = [],
  history?: (url: string) => Promise<Response> | Response | undefined,
) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo) => {
      const url = String(input);
      const historical = history?.(url);
      if (historical) return historical;
      if (url.includes("/api/context-bank")) return new Response(JSON.stringify(bank), { status: 200 });
      if (url.includes("/api/projects")) return new Response(JSON.stringify({ projects: [] }), { status: 200 });
      if (url.includes("/api/ledger/digest")) return Response.json({
        shapedThisProject: 0, nearMissesThisProject: 0, blockedThisProject: 0, sessionsTouched: 0,
        topCitedStances: [], globalLedger: { concepts: 0, projects: 0, multiProjectConcepts: 0 },
      });
      if (url.includes("/api/active-sessions"))
        return new Response(JSON.stringify({ sessions: activeSessions }), { status: 200 });
      return new Response(JSON.stringify({ sessions: [] }), { status: 200 });
    }),
  );
}

function blockUnstubbedFetch(): void {
  vi.stubGlobal("fetch", vi.fn(async () => {
    throw new Error("BankLanding requires a daemon fetch fixture");
  }));
}

beforeEach(() => {
  blockUnstubbedFetch();
  useConnectionStore.getState().disconnect();
  // These tests seed connection snapshots explicitly. No test should create
  // a real WebSocket or schedule an adapter reconnect on the test server.
  setAdapterFactoryForTests(() => ({
    connect() {},
    disconnect() {},
    onMessage() {},
    onConnect() {},
    onDisconnect() {},
    switchSession() {},
  }));
  resetLedgerStoreForTests();
  vi.spyOn(console, "error");
  vi.mocked(openSessionReplay).mockReset().mockResolvedValue({ status: "opened" });
  useContextBankStore.getState().reset();
  useArtifactStore.getState().reset();
  useArtifactStore.setState(useArtifactStore.getInitialState(), true);
  useToastStore.getState().dismissAll();
  useReplayStore.setState(useReplayStore.getInitialState(), true);
  useConnectionStore.setState({
    ...useConnectionStore.getInitialState(),
    connected: true,
    hydrated: true,
    projectRoot: CURRENT,
  }, true);
  window.history.replaceState({}, "", "/");
});

afterEach(async () => {
  try {
    cleanup();
    useConnectionStore.getState().disconnect();
    useReplayStore.getState().exitReplay();
    await replayRehydrateSettled();
    beginSessionTransition(null);
    useConnectionStore.setState(useConnectionStore.getInitialState(), true);
    useReplayStore.setState(useReplayStore.getInitialState(), true);
    resetLedgerStoreForTests();
    useToastStore.getState().dismissAll();
    expect(console.error).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
    // Late callbacks between cases reach a closed fake, never the real daemon.
    blockUnstubbedFetch();
    window.history.replaceState({}, "", "/");
  }
});

afterAll(() => {
  useConnectionStore.getState().disconnect();
  setAdapterFactoryForTests(null);
  vi.unstubAllGlobals();
});

describe("bank landing heuristic", () => {
  it("lands on the bank when a second project carries real work", async () => {
    stubDaemon(twoProjects);
    render(<App />);
    await waitFor(() => expect(useContextBankStore.getState().open).toBe(true));
    expect(await screen.findByTestId("context-bank-view")).toBeInTheDocument();
  });

  it("does NOT hijack the single-project, single-session flow", async () => {
    stubDaemon(oneProject);
    render(<App />);
    await waitFor(() => expect(useContextBankStore.getState().bank).not.toBeNull());
    expect(useContextBankStore.getState().open).toBe(false);
    expect(screen.queryByTestId("context-bank-view")).not.toBeInTheDocument();
  });

  it("stays closed when the person opened and closed it before the first read returned", async () => {
    const held: Array<(r: Response) => void> = [];
    stubDaemon(twoProjects, [], (url) =>
      url.includes("/api/context-bank") ? new Promise<Response>((resolve) => held.push(resolve)) : undefined);
    render(<App />);
    await waitFor(() => expect(held.length).toBeGreaterThan(0));
    fireEvent.click(await screen.findByTestId("open-context-bank"));
    await waitFor(() => expect(useContextBankStore.getState().open).toBe(true));
    act(() => useContextBankStore.getState().setOpen(false));
    await act(async () => {
      for (const resolve of held) resolve(new Response(JSON.stringify(twoProjects), { status: 200 }));
    });
    await waitFor(() => expect(useContextBankStore.getState().bank).not.toBeNull());
    expect(useContextBankStore.getState().open).toBe(false);
  });

  it("leaves a deep link alone — ?session= still wins over the bank", async () => {
    window.history.replaceState({}, "", "/?session=s2");
    stubDaemon(twoProjects);
    render(<App />);
    await waitFor(() => expect(useContextBankStore.getState().bank).not.toBeNull());
    expect(useContextBankStore.getState().open).toBe(false);
    expect(screen.queryByTestId("context-bank-view")).not.toBeInTheDocument();
  });

  it("is reachable from the header at any time", async () => {
    stubDaemon(oneProject);
    render(<App />);
    const entry = await screen.findByTestId("open-context-bank");
    entry.click();
    await waitFor(() => expect(useContextBankStore.getState().open).toBe(true));
  });
});

describe("the Threads button carries no count (#848)", () => {
  it("shows no badge even when a REAL session needs you — the one amber number is the inbox's", async () => {
    const real = bankOf([
      {
        projectRoot: CURRENT, name: "alpha", lastSeen: "2026-08-01T00:00:00.000Z", stale: false,
        sessions: [session({ salience: ["needs-you"], openDecisionCount: 1 })],
        openDecisionCount: 1, needsYouCount: 1, waitingOnAgentCount: 0,
      },
    ]);
    stubDaemon(real);
    render(<App />);
    await waitFor(() => expect(useContextBankStore.getState().bank).not.toBeNull());
    const entry = await screen.findByTestId("open-context-bank");
    expect(entry.textContent).toBe("Threads");
    expect(screen.queryByLabelText(/threads need you/i)).not.toBeInTheDocument();
  });
});

describe("?session= pointing at a session this daemon has not registered", () => {
  it.each([false, true])("replays a cold session and releases live binding on exit (artifact link: %s)", async (withArtifact) => {
    // The bank's headline population is DEAD on-disk sessions, and the
    // cross-project "switch to act" affordance sends exactly this URL.
    window.history.replaceState({}, "", withArtifact ? "/?session=s_dead&artifact=art_later" : "/?session=s_dead");
    const { openSessionReplay: realOpen } = await vi.importActual<typeof import("../../lib/session-replay")>("../../lib/session-replay");
    vi.mocked(openSessionReplay).mockImplementationOnce(realOpen);
    let finishHistory!: (response: Response) => void;
    const pendingHistory = new Promise<Response>((resolve) => { finishHistory = resolve; });
    const historyRequest = vi.fn(() => pendingHistory);
    let finishAnnotations!: (response: Response) => void;
    const pendingAnnotations = new Promise<Response>((resolve) => { finishAnnotations = resolve; });
    const annotationsRequest = vi.fn(() => pendingAnnotations);
    const catalog: Array<{ sessionId: string }> = [];
    stubDaemon(oneProject, catalog, (url) => {
      if (url.endsWith("/api/sessions/s_dead")) return historyRequest();
      if (url.endsWith("/api/sessions/s_dead/annotations")) return annotationsRequest();
      return undefined;
    });
    const connectFallback = vi.fn();
    const implicitBind = vi.fn();
    useConnectionStore.setState({
      adapter: null,
      connect: connectFallback,
      switchSession: implicitBind,
      hydrated: false,
    });
    await act(async () => { render(<App />); });
    expect(connectFallback).toHaveBeenCalledWith();
    expect(historyRequest).not.toHaveBeenCalled();

    await act(async () => { useConnectionStore.setState({ hydrated: true } as never); });
    await waitFor(() => expect(historyRequest).toHaveBeenCalledTimes(1));

    await act(async () => {
      catalog.push({ sessionId: "s_live" });
      expect(await useConnectionStore.getState().refreshSessions()).toBe(true);
    });
    expect(useConnectionStore.getState().activeSessions).toEqual(catalog);
    expect(implicitBind).not.toHaveBeenCalled();

    await act(async () => {
      finishHistory(Response.json({ sessionId: "s_dead", artifacts: [
        makeArtifact("art_dead", "s_dead"),
        makeArtifact("art_later", "s_dead", "draft", "2026-08-01T00:05:00.000Z"),
      ] }));
    });
    await waitFor(() => expect(annotationsRequest).toHaveBeenCalledTimes(1));
    expect(implicitBind).not.toHaveBeenCalled();
    expect(useReplayStore.getState()).toMatchObject({ active: true, sessionId: "s_dead" });
    expect(useArtifactStore.getState().artifacts.map((a) => a.id)).toEqual(["art_dead", "art_later"]);
    if (withArtifact) {
      expect(useArtifactStore.getState().selectedArtifactId).toBe("art_later");
      expect(useReplayStore.getState().cursor).toBe("2026-08-01T00:05:00.000Z");
    }

    await act(async () => {
      useReplayStore.getState().exitReplay();
      await replayRehydrateSettled();
    });
    expect(useReplayStore.getState().active).toBe(false);
    expect(implicitBind).toHaveBeenCalledWith("s_live");

    await act(async () => {
      finishAnnotations(Response.json({ annotations: [] }));
      await expect(vi.mocked(openSessionReplay).mock.results[0]!.value).resolves.toEqual({ status: "superseded" });
    });
    expect(useReplayStore.getState().active).toBe(false);
  });

  it("leaves a LIVE deep-linked session on the normal binding path (no replay)", async () => {
    window.history.replaceState({}, "", "/?session=s_live");
    stubDaemon(oneProject, [{ sessionId: "s_live" }]);
    render(<App />);
    await waitFor(() => expect(useContextBankStore.getState().bank).not.toBeNull());
    expect(openSessionReplay).not.toHaveBeenCalled();
  });

  it("does nothing extra when there is no deep link at all", async () => {
    stubDaemon(oneProject, [{ sessionId: "s_live" }]);
    render(<App />);
    await waitFor(() => expect(useContextBankStore.getState().bank).not.toBeNull());
    expect(openSessionReplay).not.toHaveBeenCalled();
  });
});

function makeArtifact(
  id: string,
  sessionId: string,
  status: Artifact["status"] = "draft",
  createdAt = "2026-08-01T00:00:00.000Z",
): Artifact {
  return {
    id,
    sessionId,
    type: "page",
    version: 1,
    parentId: null,
    title: id,
    status,
    statusHistory: [],
    content: { html: "<p>hi</p>", title: id },
    agentReasoning: null,
    createdAt,
    updatedAt: createdAt,
  };
}

describe("#838 slice 1 deep-link isolation and ?history= preservation", () => {
  it("shows a notice when a stale session is paired with a foreign artifact and replay fails", async () => {
    window.history.replaceState({}, "", "/?session=s_stale&artifact=art_foreign");
    stubDaemon(oneProject, [{ sessionId: "s_live" }]);
    useConnectionStore.setState({ sessionId: "s_live", hydrated: true, connected: true } as never);
    useArtifactStore.setState({
      artifacts: [makeArtifact("art_foreign", "s_live")],
      selectedArtifactId: "art_other",
    } as never);
    vi.mocked(openSessionReplay).mockResolvedValueOnce({ status: "failed", kind: "http", message: "Not found" });

    render(<App />);

    await waitFor(() => expect(openSessionReplay).toHaveBeenCalledWith("s_stale", undefined, { ownsNavigation: expect.any(Function), onCommit: expect.any(Function) }));
    const notice = await screen.findByTestId("artifact-link-notice");
    expect(notice).toHaveTextContent("Artifact not found in this session");
    expect(notice).toHaveTextContent("Ask for a new link that includes both the session and the artifact.");
    expect(useArtifactStore.getState().selectedArtifactId).not.toBe("art_foreign");
  });

  it("ignores foreign artifacts when stale-session replay succeeds and shows a notice", async () => {
    window.history.replaceState({}, "", "/?session=s_stale&artifact=art_foreign");
    stubDaemon(oneProject, [{ sessionId: "s_live" }]);
    useConnectionStore.setState({ sessionId: "s_live", hydrated: true, connected: true } as never);
    vi.mocked(openSessionReplay).mockImplementationOnce(async (sid, _focus, options) => {
      options?.onCommit?.();
      useReplayStore.setState({ active: true, sessionId: sid, cursor: "2026-08-01T00:00:00.000Z" } as never);
      useArtifactStore.setState({
        artifacts: [makeArtifact("art_foreign", "s_other"), makeArtifact("art_stale", "s_stale")],
        selectedArtifactId: "art_stale",
      } as never);
      return { status: "opened" };
    });

    render(<App />);

    await waitFor(() => expect(openSessionReplay).toHaveBeenCalledWith("s_stale", undefined, { ownsNavigation: expect.any(Function), onCommit: expect.any(Function) }));
    const notice = await screen.findByTestId("artifact-link-notice");
    expect(notice).toHaveTextContent("Artifact not found in this session");
    expect(notice).toHaveTextContent("Ask for a new link that includes both the session and the artifact.");
    expect(useArtifactStore.getState().selectedArtifactId).toBe("art_stale");
  });

  it("advances replay cursor and selects a later eligible artifact on two-artifact cold replay", async () => {
    window.history.replaceState({}, "", "/?session=s_stale&artifact=art_2");
    stubDaemon(oneProject, [{ sessionId: "s_live" }]);
    useConnectionStore.setState({ sessionId: "s_live", hydrated: true, connected: true } as never);
    vi.mocked(openSessionReplay).mockImplementationOnce(async (sid, _focus, options) => {
      options?.onCommit?.();
      useReplayStore.setState({ active: true, sessionId: sid, cursor: "2026-08-01T00:00:00.000Z" } as never);
      useArtifactStore.setState({
        artifacts: [
          makeArtifact("art_1", "s_stale", "draft", "2026-08-01T00:00:00.000Z"),
          makeArtifact("art_2", "s_stale", "draft", "2026-08-01T00:05:00.000Z"),
        ],
        selectedArtifactId: "art_1",
      } as never);
      return { status: "opened" };
    });

    render(<App />);

    await waitFor(() => expect(useArtifactStore.getState().selectedArtifactId).toBe("art_2"));
    expect(useReplayStore.getState().cursor).toBe("2026-08-01T00:05:00.000Z");
    expect(useArtifactStore.getState().agentFilter).toBe("s_stale");
    expect(useToastStore.getState().toasts).toHaveLength(0);

    useReplayStore.setState({ exiting: true } as never);
    useReplayStore.getState().completeExit();
    expect(useArtifactStore.getState().agentFilter).toBe("all");
  });

  it("leaves cursor and initial selection untouched when cold replay target is closed", async () => {
    window.history.replaceState({}, "", "/?session=s_stale&artifact=art_2");
    stubDaemon(oneProject, [{ sessionId: "s_live" }]);
    useConnectionStore.setState({ sessionId: "s_live", hydrated: true, connected: true } as never);
    vi.mocked(openSessionReplay).mockImplementationOnce(async (sid, _focus, options) => {
      options?.onCommit?.();
      useReplayStore.setState({ active: true, sessionId: sid, cursor: "2026-08-01T00:00:00.000Z" } as never);
      useArtifactStore.setState({
        artifacts: [
          makeArtifact("art_1", "s_stale", "draft", "2026-08-01T00:00:00.000Z"),
          makeArtifact("art_2", "s_stale", "approved", "2026-08-01T00:05:00.000Z"),
        ],
        selectedArtifactId: "art_1",
      } as never);
      return { status: "opened" };
    });

    render(<App />);

    await waitFor(() =>
      expect(useToastStore.getState().toasts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "info",
            title: "That artifact is closed",
            body: "Showing the session view instead.",
          }),
        ]),
      ),
    );
    expect(useReplayStore.getState().cursor).toBe("2026-08-01T00:00:00.000Z");
    expect(useArtifactStore.getState().selectedArtifactId).toBe("art_1");
  });

  it("treats superseded cold replay as cancelled link intent without emitting an error toast", async () => {
    window.history.replaceState({}, "", "/?session=s_stale&artifact=art_2");
    stubDaemon(oneProject, [{ sessionId: "s_live" }]);
    useConnectionStore.setState({ sessionId: "s_live", hydrated: true, connected: true } as never);
    vi.mocked(openSessionReplay).mockResolvedValueOnce({ status: "superseded" });

    render(<App />);

    await waitFor(() => expect(openSessionReplay).toHaveBeenCalledWith("s_stale", undefined, { ownsNavigation: expect.any(Function), onCommit: expect.any(Function) }));
    expect(useToastStore.getState().toasts).toHaveLength(0);
  });

  it("pre-selects the bound session sidebar filter while keeping All explicit and unbound visits unchanged", async () => {
    window.history.replaceState({}, "", "/?session=s_live");
    stubDaemon(oneProject, [{ sessionId: "s_live" }]);
    useConnectionStore.setState({ sessionId: "s_live", hydrated: true, connected: true } as never);
    useArtifactStore.setState({
      artifacts: [makeArtifact("art_live", "s_live"), makeArtifact("art_other", "s_other")],
      selectedArtifactId: "art_live",
      agentFilter: "all",
    } as never);

    const view = render(<App />);

    await waitFor(() => expect(useArtifactStore.getState().agentFilter).toBe("s_live"));
    useArtifactStore.getState().chooseAgentFilter("all");
    expect(useArtifactStore.getState().agentFilter).toBe("all");
    view.unmount();

    useArtifactStore.getState().reset();
    window.history.replaceState({}, "", "/");
    stubDaemon(oneProject, [{ sessionId: "s_live" }]);
    useConnectionStore.setState({ sessionId: "s_live", hydrated: true, connected: true } as never);
    useArtifactStore.setState({
      artifacts: [makeArtifact("art_live", "s_live"), makeArtifact("art_other", "s_other")],
      selectedArtifactId: "art_live",
      agentFilter: "all",
    } as never);

    render(<App />);

    await waitFor(() => expect(useContextBankStore.getState().bank).not.toBeNull());
    expect(useArtifactStore.getState().agentFilter).toBe("all");
  });

  it.each(["/?artifact=art_foreign", "/?session=s_live&artifact=art_foreign"])(
    "ignores foreign aggregate artifacts for %s and leaves a dismissible notice",
    async (url) => {
      window.history.replaceState({}, "", url);
      stubDaemon(oneProject, [{ sessionId: "s_live" }]);
      useConnectionStore.setState({ sessionId: "s_live", hydrated: true, connected: true } as never);
      useArtifactStore.setState({
        artifacts: [makeArtifact("art_live", "s_live"), makeArtifact("art_foreign", "s_other")],
        selectedArtifactId: "art_live",
      } as never);

      render(<App />);

      const notice = await screen.findByTestId("artifact-link-notice");
      expect(notice).toHaveTextContent("Artifact not found in this session");
      expect(notice).toHaveTextContent("Ask for a new link that includes both the session and the artifact.");
      expect(openSessionReplay).not.toHaveBeenCalled();
      expect(useArtifactStore.getState().selectedArtifactId).toBe("art_live");
      expect(useToastStore.getState().toasts.some((toast) => toast.title === "Artifact not found in this session")).toBe(false);
      fireEvent.click(screen.getByRole("button", { name: "Dismiss artifact link notice" }));
      expect(screen.queryByTestId("artifact-link-notice")).not.toBeInTheDocument();
    },
  );

  it("preserves explicit ?history= behavior without starting live bootstrap or bank checks", async () => {
    window.history.replaceState({}, "", "/?history=s_ended&artifact=art_1");
    stubDaemon(twoProjects, [{ sessionId: "s_live" }]);

    render(<App />);

    expect(await screen.findByRole("heading", { name: "Review history" })).toBeInTheDocument();
    await waitFor(() =>
      expect(openSessionReplay).toHaveBeenCalledWith(
        "s_ended",
        undefined,
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      ),
    );
    expect(openSessionReplay).toHaveBeenCalledTimes(1);
    expect(fetch).not.toHaveBeenCalled();
    expect(useToastStore.getState().toasts).toHaveLength(0);
  });

  it("consumes the initial session filter latch when empty so manual All is kept on late arrivals", async () => {
    window.history.replaceState({}, "", "/?session=s_live");
    stubDaemon(oneProject, [{ sessionId: "s_live" }, { sessionId: "s_other" }]);
    useConnectionStore.setState({ sessionId: "s_live", hydrated: true, connected: true } as never);
    useArtifactStore.setState({
      artifacts: [makeArtifact("art_sib", "s_other")],
      selectedArtifactId: "art_sib",
      agentFilter: "all",
    } as never);

    render(<App />);

    await waitFor(() => expect(useContextBankStore.getState().bank).not.toBeNull());
    expect(useArtifactStore.getState().agentFilter).toBe("all");
    expect(useArtifactStore.getState().selectedArtifactId).toBe("art_sib");

    useArtifactStore.getState().chooseAgentFilter("s_other");
    useArtifactStore.getState().chooseAgentFilter("all");
    useArtifactStore.getState().addArtifact(makeArtifact("art_late", "s_live"));

    await waitFor(() => expect(useArtifactStore.getState().artifacts).toHaveLength(2));
    expect(useArtifactStore.getState().agentFilter).toBe("all");
    expect(useArtifactStore.getState().selectedArtifactId).toBe("art_sib");
  });

  it("does not run pending cold replay after newer manual navigation", async () => {
    window.history.replaceState({}, "", "/?session=s_stale&artifact=art_1");
    stubDaemon(oneProject, [{ sessionId: "s_live" }]);
    useConnectionStore.setState({ sessionId: "s_live", hydrated: false, connected: true } as never);

    render(<App />);

    await waitFor(() =>
      expect(vi.mocked(fetch).mock.calls.some(([input]) => String(input).includes("/api/active-sessions"))).toBe(true),
    );
    await Promise.resolve();
    await Promise.resolve();

    beginSessionTransition("s_manual");
    useConnectionStore.setState({ hydrated: true } as never);

    await waitFor(() => expect(useContextBankStore.getState().bank).not.toBeNull());
    expect(openSessionReplay).not.toHaveBeenCalled();
    expect(useToastStore.getState().toasts).toHaveLength(0);
  });

  it.each([200, 404])("keeps a newer same-session selection when automatic replay returns HTTP %i", async (status) => {
    window.history.replaceState({}, "", "/?session=s_stale&artifact=art_history");
    const { openSessionReplay: realOpen } = await vi.importActual<typeof import("../../lib/session-replay")>("../../lib/session-replay");
    vi.mocked(openSessionReplay).mockImplementationOnce(realOpen);
    let finishHistory!: (response: Response) => void;
    const pendingHistory = new Promise<Response>((resolve) => { finishHistory = resolve; });
    const historyRequest = vi.fn(() => pendingHistory);
    stubDaemon(oneProject, [{ sessionId: "s_live" }], (url) =>
      url.endsWith("/api/sessions/s_stale") ? historyRequest() : undefined,
    );
    useConnectionStore.setState({ sessionId: "s_live", hydrated: true, connected: true } as never);
    useArtifactStore.setState({
      artifacts: [makeArtifact("art_live_1", "s_live"), makeArtifact("art_live_2", "s_live")],
      selectedArtifactId: "art_live_1",
    });

    render(<App />);
    await waitFor(() => expect(historyRequest).toHaveBeenCalledTimes(1));

    await act(async () => {
      useArtifactStore.getState().selectArtifact("art_live_2");
      finishHistory(Response.json({
        sessionId: "s_stale",
        artifacts: [makeArtifact("art_history", "s_stale")],
      }, { status }));
      await expect(vi.mocked(openSessionReplay).mock.results[0]!.value).resolves.toEqual({ status: "cancelled" });
    });

    expect(useArtifactStore.getState().selectedArtifactId).toBe("art_live_2");
    expect(useArtifactStore.getState().artifacts.map((a) => a.id)).toEqual(["art_live_1", "art_live_2"]);
    expect(useReplayStore.getState()).toMatchObject({ active: false, cursor: "" });
    expect(useToastStore.getState().toasts).toHaveLength(0);
  });

  it("cancels delayed deep-link scroll when selection changes before rAF fires", async () => {
    const rafCallbacks: FrameRequestCallback[] = [];
    const origRaf = window.requestAnimationFrame;
    const origCancelRaf = window.cancelAnimationFrame;
    const origScrollDescriptor = Object.getOwnPropertyDescriptor(Element.prototype, "scrollIntoView");
    const scrollSpy = vi.fn();

    window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    }) as typeof window.requestAnimationFrame;
    window.cancelAnimationFrame = (() => {}) as typeof window.cancelAnimationFrame;
    Object.defineProperty(Element.prototype, "scrollIntoView", {
      configurable: true,
      writable: true,
      value: scrollSpy,
    });

    try {
      window.history.replaceState({}, "", "/?session=s_live&artifact=art_2");
      stubDaemon(oneProject, [{ sessionId: "s_live" }]);
      useConnectionStore.setState({ sessionId: "s_live", hydrated: true, connected: true } as never);
      useArtifactStore.setState({
        artifacts: [makeArtifact("art_1", "s_live"), makeArtifact("art_2", "s_live")],
        selectedArtifactId: "art_1",
      } as never);

      render(<App />);

      await waitFor(() => expect(useArtifactStore.getState().selectedArtifactId).toBe("art_2"));
      await waitFor(() => expect(rafCallbacks.length).toBeGreaterThan(0));

      useArtifactStore.getState().openArtifact("art_1");
      expect(useArtifactStore.getState().selectedArtifactId).toBe("art_1");

      while (rafCallbacks.length > 0) {
        rafCallbacks.shift()!(16);
      }
      expect(scrollSpy).not.toHaveBeenCalled();
    } finally {
      window.requestAnimationFrame = origRaf;
      window.cancelAnimationFrame = origCancelRaf;
      if (origScrollDescriptor) {
        Object.defineProperty(Element.prototype, "scrollIntoView", origScrollDescriptor);
      } else {
        delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
      }
    }
  });
});
