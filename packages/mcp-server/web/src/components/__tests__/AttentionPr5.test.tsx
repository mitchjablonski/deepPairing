import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { useConnectionGraceStore } from "../../lib/connectionGrace";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import App from "../../App";
import { ArtifactPanel } from "../ArtifactPanel";
import { DiagnosticsMenu } from "../DiagnosticsMenu";
import { NextUpBar } from "../NextUpBar";
import { useArtifactStore } from "../../stores/artifact";
import { useConnectionStore } from "../../stores/connection";
import { usePreferencesStore } from "../../stores/preferences";
import { usePreflightBlockStore } from "../../stores/preflightBlocks";
import { useHookStatusStore } from "../../stores/hookStatus";
import { useReplayStore } from "../../stores/replay";
import { useToastStore } from "../../stores/toast";
import { LANE_MARKS, NOTHING_GLYPH } from "../../lib/laneMarks";
import { pushStaleDaemonToast, STALE_DAEMON_TOAST_TITLE } from "../../lib/daemon-restart";
import { OPEN_REQUEST_COMPOSER_EVENT } from "../RequestComposerBanner";

/**
 * #430 PR 5 (docs/design/attention-hierarchy.md §5, §8 PR 5).
 *
 * Setting-gated — ONLY with the Next-up bar ON: the request row collapses to a
 * header "Request" button (pips + resume bridge move into the bar), the demo CTA
 * and wrap card render inside the bar. OFF: each stays exactly where it is
 * today. The `Agents:` row is the sidebar-header filter menu in BOTH modes since
 * #430 slice 2 (D1, AttentionSlice2.test.tsx has the OFF paths).
 *
 * Unflagged: the ⋯ dot keys on unread blocks + both nag kinds; the session dot
 * pulses only while the agent works; one stale-daemon toast helper. (The shared
 * approve countdown is pinned in its hosts' own test files.)
 *
 * PR 4 review nits: the lane label shows on keyboard focus; the bar's empty
 * state has its own glyph (◇), so ○ only ever means Read.
 */
let t = 0;
const at = () => `2026-06-01T00:${String(t++).padStart(2, "0")}:00.000Z`;
const art = (id: string, title: string, over: Record<string, unknown> = {}) => ({
  id, sessionId: "s1", type: "research", version: 1, parentId: null, title, status: "approved",
  content: { summary: "s", findings: [] }, agentReasoning: null, createdAt: at(), updatedAt: at(), ...over,
}) as any;
const request = (id: string, text: string, served?: string) =>
  ({ id, sessionId: "s1", text, intent: "explain", createdAt: at(), ...(served ? { servedByArtifactId: served } : {}) }) as any;

const stubFetch = () => vi.stubGlobal("fetch", vi.fn().mockImplementation(() =>
  Promise.resolve(new Response(JSON.stringify({ sessions: [] }), { status: 200, headers: { "Content-Type": "application/json" } }))));

const setConn = (over: Record<string, unknown> = {}) =>
  useConnectionStore.setState({
    connected: true, hydrated: true, sessionId: "s1", activeSessions: [{ sessionId: "s1", live: true, artifactCount: 1 }],
    staleDaemon: false, snapshotUnavailable: false, sessionConflict: false, reviewEnded: null, agentActivityAt: null, agentActiveSince: null,
    ...over,
  } as any);

beforeEach(() => {
  t = 0;
  useArtifactStore.getState().reset();
  useArtifactStore.setState({ agentFilter: "all", filterBinding: null });
  usePreflightBlockStore.setState({ blocks: [], lastSeenAt: null } as any);
  useHookStatusStore.setState({ fires: [] } as any);
  useReplayStore.setState({ active: false } as any);
  useToastStore.getState().dismissAll();
  setConn();
  usePreferencesStore.setState({ nextUpBar: false, sidebarCollapsed: false } as any);
  stubFetch();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const bar = () => screen.getByTestId("next-up-bar");
const expandBar = () => fireEvent.click(within(bar()).getByRole("button", { name: "Expand next-up details" }));

describe("#430 PR 5 — requests: row (OFF) vs header Request + bar (ON)", () => {
  const seed = () => {
    useArtifactStore.setState({
      artifacts: [art("a_served", "Auth explainer")],
      requests: [request("r1", "explain auth", "a_served"), request("r2", "plan the limiter")],
    } as any);
  };

  it.each([false, true])("#816 — standalone withholds header and shortcut request actions (bar ON=%s)", (nextUpBar) => {
    seed();
    setConn({ sessionId: "review_816", activeSessions: [{ sessionId: "review_816", reviewState: "open", live: false }] });
    usePreferencesStore.setState({ nextUpBar });
    const submit = vi.spyOn(useArtifactStore.getState(), "submitRequest");
    render(<App />);
    expect(screen.queryByTestId("header-request")).not.toBeInTheDocument();
    act(() => window.dispatchEvent(new CustomEvent(OPEN_REQUEST_COMPOSER_EVENT)));
    expect(screen.queryByTestId("request-composer-trigger")).not.toBeInTheDocument();
    expect(screen.queryByTestId("request-composer")).not.toBeInTheDocument();
    expect(screen.queryByTestId("request-resume-prompt")).not.toBeInTheDocument();
    if (nextUpBar) expandBar();
    expect(screen.getByTitle(/Stored request only/)).toBeInTheDocument();
    expect(screen.queryByText("Waiting on Claude")).not.toBeInTheDocument();
    expect(submit).not.toHaveBeenCalled();
  });

  it("OFF: the composer row renders with its pips; the header Request button is there too (#668 item 4)", () => {
    seed();
    render(<App />);
    const row = screen.getByTestId("request-composer");
    expect(within(row).getByTestId("request-pips")).toBeInTheDocument();
    expect(screen.getByTestId("header-request")).toHaveAccessibleName("Request");
    // Sol (#674) P3 — one VISIBLE trigger per width: the row's own trigger is
    // narrow-only (hidden from sm up), the header one is sm-up only.
    expect(within(row).getByTestId("request-composer-trigger").className).toMatch(/\bsm:hidden\b/);
    expect(screen.getByTestId("header-request").className).toMatch(/\bhidden sm:flex\b/);
  });

  it("Sol (#674) P2 — reopening from the header keeps the draft and its intent (row with pips)", () => {
    seed();
    render(<App />);
    fireEvent.click(screen.getByTestId("header-request"));
    let composer = screen.getByTestId("request-composer");
    fireEvent.click(within(composer).getByRole("button", { name: /^Plan…$/ })); // explicit preset
    fireEvent.change(within(composer).getByRole("textbox"), { target: { value: "Plan the cache eviction" } });
    fireEvent.click(within(composer).getByRole("button", { name: "Cancel" }));
    // Row stays (pips) without its own trigger; the header reopens with the text intact.
    fireEvent.click(screen.getByTestId("header-request"));
    composer = screen.getByTestId("request-composer");
    expect((within(composer).getByRole("textbox") as HTMLInputElement).value).toBe("Plan the cache eviction");
    expect(within(composer).getByRole("button", { name: /^Plan…$/ })).toHaveAttribute("aria-pressed", "true");
    // Clicking Request again while editing doesn't overwrite either.
    fireEvent.click(screen.getByTestId("header-request"));
    expect((within(screen.getByTestId("request-composer")).getByRole("textbox") as HTMLInputElement).value).toBe("Plan the cache eviction");
  });

  it("Sol (#674) — the narrow row trigger also keeps the draft and its intent", () => {
    useArtifactStore.setState({ artifacts: [], requests: [] } as any);
    render(<App />);
    const row = () => screen.getByTestId("request-composer");
    fireEvent.click(within(row()).getByTestId("request-composer-trigger"));
    fireEvent.click(within(row()).getByRole("button", { name: /^Plan…$/ }));
    fireEvent.change(within(row()).getByRole("textbox"), { target: { value: "Plan the narrow case" } });
    fireEvent.click(within(row()).getByRole("button", { name: "Cancel" }));
    fireEvent.click(within(row()).getByTestId("request-composer-trigger"));
    expect((within(row()).getByRole("textbox") as HTMLInputElement).value).toBe("Plan the narrow case");
    expect(within(row()).getByRole("button", { name: /^Plan…$/ })).toHaveAttribute("aria-pressed", "true");
  });

  it("Sol (#674) — during an outage after connecting, the header Request stays to reopen a collapsed draft", () => {
    useArtifactStore.setState({ artifacts: [], requests: [] } as any);
    useConnectionGraceStore.setState({ everConnected: true } as any);
    useConnectionStore.setState({ connected: false, disconnectedSince: Date.now() } as any);
    render(<App />);
    fireEvent.click(screen.getByTestId("header-request"));
    expect(within(screen.getByTestId("request-composer")).getByRole("textbox")).toBeInTheDocument();
    useConnectionGraceStore.setState({ everConnected: false } as any);
  });

  it("#668 item 4 — OFF with nothing pending: no standing row; the header Request opens the composer", () => {
    useArtifactStore.setState({ artifacts: [], requests: [] } as any);
    render(<App />);
    // The standing row exists only for phone widths (hidden from sm up).
    const narrowRow = screen.getByTestId("request-composer");
    expect(narrowRow).toHaveAttribute("data-narrow-only", "true");
    expect(narrowRow.className).toMatch(/\bsm:hidden\b/);
    fireEvent.click(screen.getByTestId("header-request"));
    const composer = screen.getByTestId("request-composer");
    expect(within(composer).getByRole("textbox", { name: "Your request to Claude" })).toBeInTheDocument();
    fireEvent.click(within(composer).getByRole("button", { name: "Cancel" }));
    expect(screen.getByTestId("request-composer")).toHaveAttribute("data-narrow-only", "true");
  });

  it("ON: no standing row; the header Request opens the same composer; pips live in the bar's ⌄ with the served jump", () => {
    usePreferencesStore.setState({ nextUpBar: true } as any);
    seed();
    render(<App />);
    expect(screen.queryByTestId("request-composer")).not.toBeInTheDocument();
    // #455 review — named "Request", never "Ask" (AskTrigger's question verb).
    expect(screen.getByTestId("header-request")).toHaveAccessibleName("Request");
    expect(screen.queryByRole("button", { name: /^✎ Ask$/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("header-request"));
    const composer = screen.getByTestId("request-composer");
    expect(within(composer).getByRole("textbox", { name: "Your request to Claude" })).toBeInTheDocument();
    expect(within(composer).queryByTestId("request-pips")).not.toBeInTheDocument();
    fireEvent.click(within(composer).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByTestId("request-composer")).not.toBeInTheDocument();

    // The unserved request is a Waiting item; every pip (served included) is in ⌄.
    expect(bar().getAttribute("data-line")).toMatch(/^◌ WAITING ON CLAUDE/);
    expandBar();
    expect(within(bar()).getByText("Waiting on Claude (1)").parentElement).toHaveTextContent("plan the limiter");
    const reqs = within(bar()).getByTestId("next-up-requests");
    const served = within(reqs).getAllByRole("button").find((b) => b.getAttribute("data-served") === "true")!;
    fireEvent.click(served);
    expect(useArtifactStore.getState().selectedArtifactId).toBe("a_served");
  });

  it("resume bridge (no agent live, a pending request): OFF in the row, ON in the bar", () => {
    setConn({ activeSessions: [{ sessionId: "s1", live: false, artifactCount: 1 }] });
    seed();
    const { unmount } = render(<App />);
    expect(within(screen.getByTestId("request-composer")).getByTestId("request-resume-prompt")).toBeInTheDocument();
    unmount();
    usePreferencesStore.setState({ nextUpBar: true } as any);
    render(<App />);
    expect(within(bar()).getByTestId("request-resume-prompt")).toHaveTextContent("Copy request resume prompt");
  });
});

describe("#430 PR 5 — demo CTA and wrap card", () => {
  it("demo CTA — OFF: its own row; ON: inline in the quiet bar, dismissible, still in ⌄ after", () => {
    setConn({ sessionId: "demo_1", activeSessions: [{ sessionId: "demo_1", live: true, artifactCount: 1 }] });
    useArtifactStore.setState({ artifacts: [art("a1", "Done", { sessionId: "demo_1" })] } as any);
    const { unmount } = render(<App />);
    expect(screen.getByTestId("demo-next-step")).toBeInTheDocument();
    expect(screen.queryByTestId("next-up-bar")).not.toBeInTheDocument();
    unmount();

    usePreferencesStore.setState({ nextUpBar: true } as any);
    render(<App />);
    const card = within(bar()).getByTestId("demo-next-step");
    expect(screen.getAllByTestId("demo-next-step")).toHaveLength(1); // not also a row
    fireEvent.click(within(card).getByRole("button", { name: "Dismiss demo next step" }));
    expect(screen.queryByTestId("demo-next-step")).not.toBeInTheDocument();
    expandBar();
    expect(within(bar()).getByTestId("demo-next-step")).toBeInTheDocument(); // nothing lost
  });

  it("demo CTA — ON with a decision pending: not inline (never pushes a decision), but in ⌄", () => {
    usePreferencesStore.setState({ nextUpBar: true } as any);
    setConn({ sessionId: "demo_1", activeSessions: [{ sessionId: "demo_1", live: true, artifactCount: 1 }] });
    useArtifactStore.setState({ artifacts: [art("d1", "Pick a store", { sessionId: "demo_1", type: "decision", status: "draft", content: { context: "c", decisionId: "d", options: [] } })] } as any);
    render(<App />);
    expect(screen.queryByTestId("demo-next-step")).not.toBeInTheDocument();
    expandBar();
    expect(within(bar()).getByTestId("demo-next-step")).toBeInTheDocument();
  });

  it("wrap card — OFF: below the banners; ON: inside the bar", () => {
    setConn({ activeSessions: [{ sessionId: "s1", live: false, artifactCount: 1 }] });
    useArtifactStore.setState({ artifacts: [art("a1", "Done")] } as any);
    const { unmount } = render(<App />);
    expect(screen.getByRole("status", { name: "Session wrapped" })).toBeInTheDocument();
    unmount();
    usePreferencesStore.setState({ nextUpBar: true } as any);
    render(<App />);
    expect(within(bar()).getByRole("status", { name: "Session wrapped" })).toBeInTheDocument();
    expect(screen.getAllByRole("status", { name: "Session wrapped" })).toHaveLength(1);
  });
});

describe("#430 PR 5, slice 2 — the Agents row becomes a filter menu", () => {
  const seed = () => useArtifactStore.setState({
    artifacts: [art("a1", "From agent one"), art("a2", "From agent two", { sessionId: "s2" })],
  } as any);

  // Flipped on purpose by #430 slice 2 (D1): OFF used to keep the row.
  it("OFF: the same menu, no row, while the sidebar is expanded", () => {
    seed();
    render(<ArtifactPanel />);
    expect(screen.queryByText("Agents:")).not.toBeInTheDocument();
    const menu = screen.getByTestId("agents-filter-menu") as HTMLSelectElement;
    expect(menu.closest("nav[aria-label='Artifacts']")).not.toBeNull();
    expect(Array.from(menu.options).map((o) => o.textContent)).toEqual(["All (2)", "Session 1 (1)", "Session 2 (1)"]);
  });

  it("ON: a menu in the sidebar header with the same options, and it filters", () => {
    usePreferencesStore.setState({ nextUpBar: true } as any);
    seed();
    render(<ArtifactPanel />);
    expect(screen.queryByText("Agents:")).not.toBeInTheDocument();
    const menu = screen.getByTestId("agents-filter-menu") as HTMLSelectElement;
    expect(menu.closest("nav[aria-label='Artifacts']")).not.toBeNull();
    expect(Array.from(menu.options).map((o) => o.textContent)).toEqual(["All (2)", "Session 1 (1)", "Session 2 (1)"]);
    fireEvent.change(menu, { target: { value: "s2" } });
    expect(screen.queryAllByText("From agent one").filter((el) => el.closest("[data-artifact-item]"))).toHaveLength(0);
    expect(screen.queryAllByText("From agent two").filter((el) => el.closest("[data-artifact-item]")).length).toBeGreaterThan(0);
  });

  it("ON with the sidebar collapsed: the row stays (no header room), so the filter is never lost", () => {
    usePreferencesStore.setState({ nextUpBar: true, sidebarCollapsed: true } as any);
    seed();
    render(<ArtifactPanel />);
    expect(screen.getByText("Agents:")).toBeInTheDocument();
    expect(screen.queryByTestId("agents-filter-menu")).not.toBeInTheDocument();
  });
});

describe("#430 PR 5 — unflagged fixes", () => {
  const block = (id: string, iso: string) => ({ id, at: iso, source: "session", concept: "redis" }) as any;

  it("⋯ dot keys on UNREAD blocks: it clears once the blocks are seen (it never cleared before)", () => {
    usePreflightBlockStore.setState({ blocks: [block("b1", "2026-06-01T00:00:00.000Z")], lastSeenAt: null } as any);
    const { rerender } = render(<DiagnosticsMenu onOpenLedger={() => {}} />);
    expect(screen.getByTestId("diagnostics-attention-dot")).toBeInTheDocument();
    act(() => usePreflightBlockStore.setState({ lastSeenAt: "2026-06-01T00:00:01.000Z" } as any));
    rerender(<DiagnosticsMenu onOpenLedger={() => {}} />);
    expect(screen.queryByTestId("diagnostics-attention-dot")).not.toBeInTheDocument();
  });

  it("⋯ dot keys on BOTH nag kinds: an 'ask' fire (no exitCode) lights it, like HookStatus's own dot", () => {
    useHookStatusStore.setState({ fires: [{ at: "2026-06-01T00:00:00.000Z", hook: "preflight", reason: "migrations/", kind: "ask" }] } as any);
    render(<DiagnosticsMenu onOpenLedger={() => {}} />);
    expect(screen.getByTestId("diagnostics-attention-dot")).toBeInTheDocument();
  });

  it("the bound session's dot pulses only while the agent is working", () => {
    useArtifactStore.setState({ artifacts: [art("a1", "Done")] } as any);
    const { unmount } = render(<App />);
    const idle = screen.getByTestId("session-dot");
    expect(idle.getAttribute("data-working")).toBe("false");
    expect(idle.className).not.toContain("animate-pulse");
    unmount();
    setConn({ agentActivityAt: Date.now() });
    render(<App />);
    const working = screen.getByTestId("session-dot");
    expect(working.getAttribute("data-working")).toBe("true");
    expect(working.className).toContain("animate-pulse");
  });

  it("one stale-daemon toast: the REST path twice plus the WS helper stack to exactly one", async () => {
    vi.stubGlobal("fetch", vi.fn().mockImplementation(() => Promise.resolve(new Response(
      JSON.stringify({ error: "Project hash mismatch", code: "project_hash_mismatch" }),
      { status: 403, headers: { "Content-Type": "application/json" } },
    ))));
    const s = useArtifactStore.getState();
    await s.submitComment("a1", "hi").catch(() => {});
    await s.submitComment("a1", "again").catch(() => {});
    pushStaleDaemonToast(); // what the WS onFatalMismatch path calls
    const stale = useToastStore.getState().toasts.filter((x) => x.title === STALE_DAEMON_TOAST_TITLE);
    expect(stale).toHaveLength(1);
    expect(stale[0]!.action?.label).toBe("Reload to re-bind");
    expect(stale[0]!.ttl).toBe(0);
  });
});

describe("#430 PR 5 — PR 4 review nits", () => {
  it("#642 item 8 — 'Skip to review queue' lands on the selected sidebar row, which carries aria-current", () => {
    vi.stubGlobal("fetch", vi.fn().mockImplementation(() =>
      Promise.resolve(new Response(JSON.stringify({ sessions: [] }), { status: 200, headers: { "Content-Type": "application/json" } }))));
    useArtifactStore.setState({
      artifacts: [art("r1", "First review"), art("r2", "Second review")],
      selectedArtifactId: "r2",
    } as any);
    render(<App />);
    const r2 = document.querySelector("[data-artifact-item='r2']") as HTMLElement;
    expect(r2).toHaveAttribute("aria-current", "true");
    expect(document.querySelector("[data-artifact-item='r1']")).not.toHaveAttribute("aria-current");
    fireEvent.click(screen.getByRole("link", { name: "Skip to review queue" }));
    expect(document.activeElement).toBe(r2);
  });

  it("#642 item 8 (Sol P2) — with no row to land on, the skip link focuses the Artifacts nav itself (never stays on the link)", () => {
    vi.stubGlobal("fetch", vi.fn().mockImplementation(() =>
      Promise.resolve(new Response(JSON.stringify({ sessions: [] }), { status: 200, headers: { "Content-Type": "application/json" } }))));
    useArtifactStore.setState({ artifacts: [art("r1", "Only review")], selectedArtifactId: null } as any);
    render(<App />);
    const nav = document.querySelector('nav[aria-label="Artifacts"]') as HTMLElement;
    expect(nav).toHaveAttribute("tabindex", "-1"); // script-focusable, never a Tab stop
    // Stand-in for an empty recovery frame (a selected agent with no rows).
    nav.querySelectorAll("[data-artifact-item]").forEach((el) => el.remove());
    fireEvent.click(screen.getByRole("link", { name: "Skip to review queue" }));
    expect(document.activeElement).toBe(nav);
  });

  it("#642 item 8 (Sol P2) — no skip link while replay hides every row (the panel shows the walkthrough, no nav)", () => {
    vi.stubGlobal("fetch", vi.fn().mockImplementation(() =>
      Promise.resolve(new Response(JSON.stringify({ sessions: [] }), { status: 200, headers: { "Content-Type": "application/json" } }))));
    useArtifactStore.setState({ artifacts: [art("r1", "Future review")], selectedArtifactId: null } as any);
    useReplayStore.setState({ active: true, cursor: "2000-01-01T00:00:00.000Z" } as any);
    try {
      render(<App />);
      expect(document.querySelector('nav[aria-label="Artifacts"]')).toBeNull();
      expect(screen.queryByRole("link", { name: "Skip to review queue" })).toBeNull();
    } finally {
      useReplayStore.setState({ active: false, cursor: "" } as any);
    }
  });

  it("#642 item 8 (Sol P2) — no skip link on the empty route, where its target isn't mounted", () => {
    vi.stubGlobal("fetch", vi.fn().mockImplementation(() =>
      Promise.resolve(new Response(JSON.stringify({ sessions: [] }), { status: 200, headers: { "Content-Type": "application/json" } }))));
    useArtifactStore.setState({ artifacts: [], selectedArtifactId: null } as any);
    render(<App />);
    expect(document.querySelector('nav[aria-label="Artifacts"]')).toBeNull();
    expect(screen.queryByRole("link", { name: "Skip to review queue" })).toBeNull();
  });

  it("keyboard focus on a sidebar row shows its lane label as a visible tooltip; a click does not; no extra tab stop", () => {
    useArtifactStore.setState({ artifacts: [art("d1", "Pick a store", { type: "decision", status: "draft", content: { context: "c", decisionId: "d", options: [] } })] } as any);
    render(<ArtifactPanel />);
    const row = document.querySelector("[data-artifact-item='d1']") as HTMLElement;
    // The glyph is not its own tab stop.
    expect(row.querySelectorAll("[tabindex]")).toHaveLength(0);

    fireEvent.mouseDown(row);
    act(() => row.focus());
    expect(screen.queryByTestId("lane-focus-tooltip")).not.toBeInTheDocument();
    act(() => row.blur());

    fireEvent.keyDown(document.body, { key: "Tab" });
    act(() => row.focus());
    const tip = screen.getByTestId("lane-focus-tooltip");
    expect(tip).toHaveTextContent(LANE_MARKS.decide.label);
    expect(tip.getAttribute("aria-hidden")).toBe("true"); // the row's name already carries it
    act(() => row.blur());
    expect(screen.queryByTestId("lane-focus-tooltip")).not.toBeInTheDocument();
  });

  it("collapsed rail: keyboard focus shows the label too", () => {
    usePreferencesStore.setState({ sidebarCollapsed: true } as any);
    useArtifactStore.setState({ artifacts: [art("w1", "Backfill plan", { status: "revised" })] } as any);
    render(<ArtifactPanel />);
    const row = document.querySelector("[data-artifact-item='w1']") as HTMLElement;
    fireEvent.keyDown(document.body, { key: "Tab" });
    act(() => row.focus());
    expect(screen.getByTestId("lane-focus-tooltip")).toHaveTextContent(LANE_MARKS.waiting.label);
  });

  it("the bar's empty state is ◇, not ○ — ○ only ever means Read", () => {
    usePreferencesStore.setState({ nextUpBar: true } as any);
    render(<NextUpBar />);
    expect(bar().getAttribute("data-line")!.startsWith(`${NOTHING_GLYPH} Nothing needs you`)).toBe(true);
    expect(NOTHING_GLYPH).not.toBe(LANE_MARKS.read.glyph);
    expect(Object.values(LANE_MARKS).map((m) => m.glyph)).not.toContain(NOTHING_GLYPH);
  });
});

describe("#455 review — the bar never hides the demo CTA or the recap", () => {
  it("REAL demo-script fixture (bar ON): informational debrief leaves the CTA inline; a genuine decision keeps its pinned fallback", async () => {
    // Run the daemon's own scripted demo (src/demo-script.ts) against a fake
    // store + broadcast sink, and seed the web store with what it broadcasts.
    const scriptPath = "../../../../src/demo-script.ts";
    const { runDemoScript } = await import(/* @vite-ignore */ scriptPath);
    const artifacts: any[] = [];
    const steps: { ms: number; fn: () => unknown }[] = [];
    let n = 0;
    runDemoScript({
      sessionId: "demo_1",
      store: {
        createArtifact: async (a: any) => ({
          ...a, sessionId: "demo_1", version: 1, parentId: null, status: "draft", agentReasoning: null, createdAt: at(), updatedAt: at(),
        }),
        updateArtifactStatus: async () => undefined,
        recordRejectedApproach: async () => undefined,
      },
      broadcast: (_sid: string, e: any) => {
        if (e.type === "artifact_created") artifacts.push(e.artifact);
        if (e.type === "artifact_updated") {
          const a = artifacts.find((x) => x.id === e.artifactId);
          if (a) a.status = e.status;
        }
      },
      schedule: (ms: number, fn: () => unknown) => { steps.push({ ms, fn }); },
      makeArtifactId: () => `art_demo_${n++}`,
    });
    for (const s of steps.sort((x, y) => x.ms - y.ms)) await s.fn();
    expect(artifacts.some((a) => a.type === "debrief" && a.status === "draft")).toBe(true);

    usePreferencesStore.setState({ nextUpBar: true } as any);
    setConn({ sessionId: "demo_1", activeSessions: [{ sessionId: "demo_1", live: true, artifactCount: artifacts.length }] });
    useArtifactStore.setState({ artifacts } as any);
    render(<App />);
    expect(bar().getAttribute("data-line")).toContain("Nothing needs you");
    // #430 slice 1 — informational items are off the line (`Read N` lives in ⌄).
    expect(bar().getAttribute("data-line")).not.toContain("Read");
    expect(within(bar()).getByTestId("demo-next-step")).toHaveTextContent("✓ Demo fired.");
    expect(screen.queryByTestId("next-up-next-step")).not.toBeInTheDocument();
    // Keep the real demo CTA fallback covered when actual review, rather than
    // optional debrief reading, holds Decide.
    act(() => useArtifactStore.setState({ artifacts: [...artifacts, art("required_plan", "Review the plan", { type: "plan", status: "draft", content: { steps: [] } })] }));
    expect(bar().getAttribute("data-line")).toMatch(/^● Review the plan/);
    expect(screen.queryByTestId("demo-next-step")).not.toBeInTheDocument();
    const token = within(bar()).getByTestId("next-up-next-step");
    expect(token).toHaveTextContent("Next step ⌄");
    expect(token.className).toContain("shrink-0"); // never truncated
    fireEvent.click(token);
    expect(within(bar()).getByTestId("demo-next-step")).toHaveTextContent("✓ Demo fired.");
  });

  it("wrap card not inline (a System flag holds the line): a pinned 'Recap ⌄' opens it", () => {
    usePreferencesStore.setState({ nextUpBar: true } as any);
    setConn({ activeSessions: [{ sessionId: "s1", live: false, artifactCount: 1 }] });
    useArtifactStore.setState({ artifacts: [art("a1", "Done", { secretWarnings: [{ kind: "aws", line: 1 }] })] } as any);
    render(<App />);
    expect(screen.queryByRole("status", { name: "Session wrapped" })).not.toBeInTheDocument();
    fireEvent.click(within(bar()).getByTestId("next-up-recap"));
    expect(within(bar()).getByRole("status", { name: "Session wrapped" })).toBeInTheDocument();
  });

  it("no 'Recap ⌄' when the card wouldn't render anyway (drafts left on exit — the card's own rule, OFF too)", () => {
    usePreferencesStore.setState({ nextUpBar: true } as any);
    setConn({ activeSessions: [{ sessionId: "s1", live: false, artifactCount: 1 }] });
    useArtifactStore.setState({ artifacts: [art("a1", "Draft left", { status: "draft" })] } as any);
    render(<App />);
    expect(screen.queryByTestId("next-up-recap")).not.toBeInTheDocument();
  });
});

describe("#455 review — small fixes", () => {
  it("the focus tooltip sits beside the rail, centred on its row — never over the next row", () => {
    useArtifactStore.setState({ artifacts: [
      art("d1", "Pick a store", { type: "decision", status: "draft", content: { context: "c", decisionId: "d", options: [] } }),
      art("r2", "Next row"),
    ] } as any);
    render(<ArtifactPanel />);
    const nav = document.querySelector("nav[aria-label='Artifacts']") as HTMLElement;
    const row = document.querySelector("[data-artifact-item='d1']") as HTMLElement;
    const rect = (top: number, bottom: number, right: number) =>
      ({ top, bottom, left: 0, right, width: right, height: bottom - top, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;
    nav.getBoundingClientRect = () => rect(0, 800, 240);
    row.getBoundingClientRect = () => rect(100, 124, 240);
    fireEvent.keyDown(document.body, { key: "Tab" });
    act(() => row.focus());
    const tip = screen.getByTestId("lane-focus-tooltip");
    expect(tip.style.left).toBe("244px"); // outside the rail: covers no row title
    expect(tip.style.top).toBe("112px"); // the row's own centre…
    expect(tip.style.transform).toBe("translateY(-50%)"); // …centred on it, not below it
  });

  it("the session dot and TurnIndicator's 'Agent working' share one source: a fresh artifact (no heartbeat) pulses the dot", () => {
    useArtifactStore.setState({ artifacts: [art("a1", "Just now", { createdAt: new Date().toISOString() })] } as any);
    render(<App />);
    expect(screen.getByText(/Agent working/)).toBeInTheDocument();
    expect(screen.getByTestId("session-dot").getAttribute("data-working")).toBe("true");
  });
});
