import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, within, act, fireEvent, waitFor } from "@testing-library/react";
import { FocusView, FOCUS_NOT_FOUND_GRACE_MS } from "../FocusView";
import { useArtifactStore } from "../../stores/artifact";
import { useConnectionStore } from "../../stores/connection";
import { useConnectionGraceStore } from "../../lib/connectionGrace";
import { useReplayStore } from "../../stores/replay";
import { installFakeMermaidEngine } from "./FakeMermaidEngine";
import { OFFLINE_ACT_REASON } from "../../hooks/useOfflineReason";
import { readFocusViewParams } from "../../lib/focusViewParams";

/**
 * #838 — the focus view: one artifact, no sidebar or queue; its states
 * (pending, settled approved/picked, superseded → Open v2, unknown/closed id);
 * its links; the phone-width Discuss button; offline gating of its act path.
 */

/** A fake daemon at the fetch seam: records every write, answers 200 {}. */
function installFakeDaemon() {
  const writes: Array<{ url: string; method: string; body: unknown }> = [];
  const fake = async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = (init?.method ?? "GET").toUpperCase();
    if (method !== "GET") {
      writes.push({ url: String(input), method, body: init?.body ? JSON.parse(String(init.body)) : null });
    }
    return new Response(JSON.stringify({ sessions: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  vi.stubGlobal("fetch", fake);
  return writes;
}

/** A fake IntersectionObserver: the end-of-artifact sentinel is off-screen, so
 *  the review footer floats as the slim bar (mid-scroll). */
function installMidScrollObserver() {
  vi.stubGlobal("IntersectionObserver", class {
    constructor(private cb: (e: Array<{ isIntersecting: boolean }>) => void) {}
    observe() { this.cb([{ isIntersecting: false }]); }
    disconnect() {}
    unobserve() {}
  });
}

const T = "2026-06-01T00:00:00.000Z";
const OPTIONS = [
  { id: "o1", title: "In the auth middleware", description: "One place", pros: ["central"], cons: ["coupling"], effort: "low", risk: "low", recommendation: true },
  { id: "o2", title: "Per route", description: "Explicit", pros: ["clear"], cons: ["repetitive"], effort: "medium", risk: "medium", recommendation: false },
  { id: "o3", title: "In a gateway", description: "Outside the app", pros: ["isolated"], cons: ["new infra"], effort: "high", risk: "medium", recommendation: false },
];

const plan = (over: Record<string, unknown> = {}) => ({
  id: "plan1", sessionId: "s1", type: "plan", title: "Refactor the auth flow", status: "draft", version: 1, createdAt: T,
  presentedBy: "api-agent",
  content: { estimatedChanges: 4, steps: [
    { description: "Extract the token check", reasoning: "r1" },
    { description: "Move session refresh", reasoning: "r2" },
    { description: "Delete the old path", reasoning: "r3" },
    { description: "Add tests", reasoning: "r4" },
  ] },
  ...over,
}) as any;

const decision = (over: Record<string, unknown> = {}) => ({
  id: "dec1", sessionId: "s1", type: "decision", title: "Where should the auth check live?", status: "draft", version: 1, createdAt: T,
  content: { decisionId: "d1", title: "Where should the auth check live?", context: "We need one home for it.", stakes: "high", options: OPTIONS },
  ...over,
}) as any;

const research = (id: string, sessionId = "s1") => ({
  id, sessionId, type: "research", title: `Findings ${id}`, status: "draft", version: 1, createdAt: T,
  content: { summary: "s", findings: [] },
}) as any;

function seed(...artifacts: any[]) {
  for (const a of artifacts) useArtifactStore.getState().addArtifact(a);
}

const renderFocus = (artifactId: string, opts: { requestedSessionId?: string | null; hydrated?: boolean } = {}) =>
  render(<FocusView artifactId={artifactId} requestedSessionId={opts.requestedSessionId ?? "s1"} hydrated={opts.hydrated ?? true} />);

let writes: ReturnType<typeof installFakeDaemon>;
beforeEach(() => {
  writes = installFakeDaemon();
  installFakeMermaidEngine();
  useArtifactStore.getState().reset();
  useReplayStore.setState({ active: false, sessionId: null } as any);
  useConnectionStore.setState({
    connected: true, hydrated: true, sessionId: "s1", reviewEnded: null,
    activeSessions: [{ sessionId: "s1", live: true, title: "Auth refactor" }],
    staleDaemon: false, snapshotUnavailable: false, sessionConflict: false, agentActivityAt: null, disconnectedSince: null,
  } as any);
  useConnectionGraceStore.setState({ everConnected: true, graceOver: false, hydrationStalled: false });
});
afterEach(() => {
  useConnectionGraceStore.setState({ everConnected: false, graceOver: false, hydrationStalled: false });
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("readFocusViewParams", () => {
  it("needs view=focus and an artifact id; no variant param", () => {
    expect(readFocusViewParams("?session=s1&artifact=a1&view=focus")).toEqual({ sessionId: "s1", artifactId: "a1" });
    expect(readFocusViewParams("?artifact=a1&view=focus")).toEqual({ sessionId: null, artifactId: "a1" });
    expect(readFocusViewParams("?session=s1&artifact=a1")).toBeNull();
    expect(readFocusViewParams("?session=s1&view=focus")).toBeNull();
    expect(readFocusViewParams("?session=s1&artifact=%20&view=focus")).toBeNull();
  });
});

describe("FocusView — one artifact, no sidebar", () => {
  it("renders only the focused artifact: no sidebar, queue or other artifacts", async () => {
    seed(plan(), research("r1"), research("r2"));
    renderFocus("plan1");
    const view = screen.getByTestId("focus-view");
    expect(within(view).getByRole("heading", { level: 1, name: "Refactor the auth flow" })).toBeInTheDocument();
    expect(await within(view).findByText("Extract the token check")).toBeInTheDocument();
    // No other artifact titles, no sidebar items, no queue / next-up chrome.
    expect(screen.queryByText("Findings r1")).not.toBeInTheDocument();
    expect(document.querySelector("[data-artifact-item]")).toBeNull();
    expect(document.querySelectorAll("[data-dp-pane]")).toHaveLength(1);
    expect(document.querySelector("[data-dp-pane]")!.getAttribute("data-artifact-id")).toBe("plan1");
    expect(screen.queryByRole("navigation", { name: /artifacts/i })).not.toBeInTheDocument();
    // The artifact's own header row (EditableTitle etc.) is replaced by the sheet header.
    expect(screen.getAllByText("Refactor the auth flow")).toHaveLength(1);
    // Selection follows the focused artifact.
    expect(useArtifactStore.getState().selectedArtifactId).toBe("plan1");
  });

  it("breadcrumb names the session and the worker from presentedBy", () => {
    seed(plan());
    renderFocus("plan1");
    expect(screen.getByText("Auth refactor")).toBeInTheDocument();
    expect(screen.getByTestId("focus-worker")).toHaveTextContent("worker: api-agent");
  });

  it("no worker label when presentedBy is absent", () => {
    seed(plan({ presentedBy: undefined }));
    renderFocus("plan1");
    expect(screen.queryByTestId("focus-worker")).not.toBeInTheDocument();
  });
});

describe("FocusView — pending", () => {
  it("plan: Needs you + the next check-in cue, and the slim footer reads Approve · Request changes · Respond…", async () => {
    installMidScrollObserver();
    seed(plan());
    renderFocus("plan1");
    const needed = screen.getByTestId("focus-needed");
    expect(needed).toHaveTextContent("Needs you");
    expect(needed).toHaveTextContent("Approve the plan or ask for changes");
    expect(needed).toHaveTextContent("api-agent picks this up at its next check-in · Approve → it runs the 4 steps · Request changes → it revises the plan");
    expect(screen.getByTestId("focus-status")).toHaveTextContent("Draft, awaiting review");
    expect(screen.queryByTestId("focus-settled")).not.toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "Request changes" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Respond…" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Respond \/ Request changes \/ Reject/ })).not.toBeInTheDocument();
  });

  it("decision: Pick one of 3 options, the check-in cue, and the card drops the question the page title already asks", async () => {
    seed(decision());
    renderFocus("dec1");
    expect(screen.getByTestId("focus-needed")).toHaveTextContent("Pick one of 3 options");
    expect(screen.getByTestId("focus-needed")).toHaveTextContent("The agent picks this up at its next check-in, then builds the option you pick");
    await screen.findByRole("button", { name: "Select In the auth middleware" });
    expect(screen.getAllByText("Where should the auth check live?")).toHaveLength(1);
    expect(screen.getByText("We need one home for it.")).toBeInTheDocument();
  });

  it("decision: picking an option posts through the real store action", async () => {
    seed(decision());
    renderFocus("dec1");
    fireEvent.click(await screen.findByRole("button", { name: "Select Per route" }));
    await waitFor(() => expect(writes.some((w) => w.url.includes("/decisions/d1") && w.method === "POST")).toBe(true));
  });
});

describe("FocusView — settled", () => {
  it("approved decision names the pick and the check-in", async () => {
    seed(decision({ status: "approved" }));
    useArtifactStore.getState().recordResolvedDecision("d1", { optionId: "o2", resolvedAt: T });
    renderFocus("dec1");
    const banner = screen.getByTestId("focus-settled");
    expect(banner).toHaveTextContent("✓ You picked “Per route”.");
    expect(banner).toHaveTextContent("The agent picks this up at its next check-in.");
    expect(banner).toHaveTextContent("Nothing else is waiting for you.");
    expect(screen.queryByTestId("focus-needed")).not.toBeInTheDocument();
    expect(await screen.findByText(/Delivered — the agent picks this up at its next check-in/)).toBeInTheDocument();
  });

  it("approved plan names the approval and the named worker's check-in", () => {
    seed(plan({ status: "approved" }));
    renderFocus("plan1");
    expect(screen.getByTestId("focus-settled")).toHaveTextContent("✓ Approved.");
    expect(screen.getByTestId("focus-settled")).toHaveTextContent("api-agent picks this up at its next check-in.");
    expect(document.body.textContent).not.toMatch(/Claude/);
  });

  it("shows an approved high-confidence code change without assuming who approved it", () => {
    seed({
      id: "code1", sessionId: "s1", type: "code_change", title: "Update the config",
      status: "draft", version: 1, parentId: null, createdAt: T, updatedAt: T,
      content: {
        filePath: "config.ts", changeType: "modify", before: "export const limit = 5;",
        after: "export const limit = 10;", reasoning: "Raise the batch limit.", confidence: "high",
      },
    });
    renderFocus("code1");
    expect(screen.queryByTestId("focus-settled")).not.toBeInTheDocument();

    act(() => { useArtifactStore.getState().updateArtifact("code1", "approved"); });

    expect(screen.getByTestId("focus-settled")).toHaveTextContent("✓ Approved.");
  });

  it("superseded: replaced with v2, and Open v2 → opens v2 in focus view", () => {
    seed(plan({ status: "superseded" }), plan({ id: "plan2", parentId: "plan1", version: 2, status: "draft" }));
    renderFocus("plan1");
    const banner = screen.getByTestId("focus-settled");
    expect(banner).toHaveTextContent("Replaced with v2.");
    expect(banner).toHaveTextContent("v2 is waiting for you. Step comments stay on the version you reviewed.");
    const open = within(banner).getByRole("link", { name: "Open v2 →" });
    expect(open).toHaveAttribute("href", "?session=s1&artifact=plan2&view=focus");
  });

  it("keeps earlier HTML feedback tied to its source version when pointing to a revision", () => {
    seed(
      plan({ id: "page1", type: "page", status: "superseded", content: { html: "<p>Original text</p>" } }),
      plan({ id: "page2", type: "page", parentId: "page1", version: 2, content: { html: "<p>Revised text</p>" } }),
    );
    renderFocus("page1");
    const banner = screen.getByTestId("focus-settled");
    expect(banner).toHaveTextContent("Earlier comments still refer to the version where you left them unless you move them.");
    expect(within(banner).getByRole("link", { name: "Open v2 →" })).toHaveAttribute("href", "?session=s1&artifact=page2&view=focus");
  });

  it.each(["superseded", "retracted", "rejected", "obsolete"])("reads a cited %s version without offering a sibling successor", async (status) => {
    seed(plan({ status }), plan({ id: "foreign", sessionId: "s2", parentId: "plan1", version: 2 }));
    useArtifactStore.getState().openArtifactExact("plan1");
    render(<FocusView artifactId="plan1" requestedSessionId="s1" hydrated exactSource />);
    expect(await screen.findByText("Extract the token check")).toBeInTheDocument();
    expect(screen.queryByTestId("focus-needed")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Request changes" })).not.toBeInTheDocument();
    expect(screen.queryByText(/Open v2/)).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Open session/ })).toHaveAttribute("href", "?session=s1");
  });

  it("superseded twice follows the chain to the newest version", () => {
    seed(
      plan({ status: "superseded" }),
      plan({ id: "plan2", parentId: "plan1", version: 2, status: "superseded" }),
      plan({ id: "plan3", parentId: "plan2", version: 3, status: "draft" }),
    );
    renderFocus("plan1");
    expect(screen.getByRole("link", { name: "Open v3 →" })).toHaveAttribute("href", "?session=s1&artifact=plan3&view=focus");
  });
});

describe("FocusView — unknown or closed id", () => {
  it("unknown id (bound session hydrated): a friendly message + Open in full companion", () => {
    seed(plan());
    renderFocus("nope");
    const page = screen.getByTestId("focus-not-found");
    expect(page).toHaveTextContent("We couldn't find this item");
    expect(within(page).getByRole("link", { name: /Open in full companion/ })).toHaveAttribute("href", "?session=s1&artifact=nope");
  });

  it("waits (Opening this item…) until the binding hydrates", () => {
    renderFocus("plan1", { hydrated: false });
    expect(screen.getByTestId("focus-loading")).toHaveTextContent("Opening this item…");
  });

  it("a link into another session waits for its replay, then gives up after the grace", () => {
    vi.useFakeTimers();
    renderFocus("ghost", { requestedSessionId: "s-other" });
    expect(screen.getByTestId("focus-loading")).toBeInTheDocument();
    act(() => { vi.advanceTimersByTime(FOCUS_NOT_FOUND_GRACE_MS + 10); });
    expect(screen.getByTestId("focus-not-found")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Open in full companion/ })).toHaveAttribute("href", "?session=s-other&artifact=ghost");
  });

  it.each(["retracted", "rejected", "obsolete"])("closed (%s): friendly message + Open in full companion", (status) => {
    seed(plan({ status }));
    renderFocus("plan1");
    const page = screen.getByTestId("focus-closed");
    expect(page).toHaveTextContent("This item is closed");
    expect(page).toHaveTextContent("“Refactor the auth flow” no longer needs you.");
    expect(within(page).getByRole("link", { name: /Open in full companion/ })).toHaveAttribute("href", "?session=s1&artifact=plan1");
  });
});

describe("FocusView — links", () => {
  it("Open in full companion → ?session&artifact (no view); N other items waiting → the session", () => {
    seed(plan(), research("r1"), research("r2"), research("rx", "s2"));
    renderFocus("plan1");
    expect(screen.getByTestId("focus-open-full")).toHaveAttribute("href", "?session=s1&artifact=plan1");
    const others = screen.getByTestId("focus-others-waiting");
    // Same-session drafts only (the link lands on that session).
    expect(others).toHaveAccessibleName("2 other items waiting");
    // Phones read "2 other items", never "+2" (it reads as unread comments).
    expect(within(others).getByText("2 other items").className).toContain("sm:hidden");
    expect(others.textContent).not.toMatch(/\+/);
    expect(others).toHaveAttribute("href", "?session=s1");
  });

  it("no waiting chip when nothing else waits", () => {
    seed(plan());
    renderFocus("plan1");
    expect(screen.queryByTestId("focus-others-waiting")).not.toBeInTheDocument();
  });
});

describe("FocusView — phone Discuss + offline", () => {
  it("Discuss is icon-only below sm (text hidden), named by its aria-label, inline in the header row", async () => {
    seed(decision());
    renderFocus("dec1");
    const discuss = await screen.findByRole("button", { name: "Expand to discuss this decision" });
    const label = within(discuss).getByText("Discuss");
    expect(label.className).toContain("hidden");
    expect(label.className).toContain("sm:inline");
    // Same row as the header chips (not pushed to a row of its own).
    expect(discuss.parentElement).toBe(screen.getByText("Let's think this through").parentElement);
  });

  it("act controls follow the shared offline gate", async () => {
    installMidScrollObserver();
    seed(plan());
    renderFocus("plan1");
    const approve = await screen.findByTitle(/approve as-is/i);
    expect(approve).toBeEnabled();
    act(() => { useConnectionStore.setState({ connected: false, disconnectedSince: Date.now() } as any); });
    const req = screen.getByRole("button", { name: "Request changes" });
    expect(req).toBeDisabled();
    expect(req).toHaveAttribute("title", OFFLINE_ACT_REASON);
    for (const el of screen.getAllByTitle(OFFLINE_ACT_REASON)) expect(el).toBeDisabled();
    act(() => { useConnectionStore.setState({ connected: true, disconnectedSince: null } as any); });
    expect(screen.getByRole("button", { name: "Request changes" })).toBeEnabled();
  });
});

describe("FocusView — bound to the requested session (Sol P2 1/2)", () => {
  it("never shows an item from the default session the app fell back to", () => {
    vi.useFakeTimers();
    // Bound + hydrated on the default s1, which holds an artifact with the same id.
    seed(plan());
    renderFocus("plan1", { requestedSessionId: "s-gone" });
    expect(screen.queryByTestId("focus-view")).not.toBeInTheDocument();
    expect(screen.getByTestId("focus-loading")).toBeInTheDocument();
    act(() => { vi.advanceTimersByTime(FOCUS_NOT_FOUND_GRACE_MS + 10); });
    expect(screen.queryByTestId("focus-view")).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Open in full companion/ })).toHaveAttribute("href", "?session=s-gone&artifact=plan1");
  });

  it("an item in the store under the requested session still waits for that session's binding", () => {
    seed(plan({ sessionId: "s2" }));
    renderFocus("plan1", { requestedSessionId: "s2" }); // bound to s1, no replay of s2
    expect(screen.queryByTestId("focus-view")).not.toBeInTheDocument();
    expect(screen.getByTestId("focus-loading")).toBeInTheDocument();
  });

  it("an artifact present before hydration is not shown until the binding hydrates", () => {
    seed(plan());
    const { rerender } = renderFocus("plan1", { hydrated: false });
    expect(screen.queryByTestId("focus-view")).not.toBeInTheDocument();
    // The way out is there from the first frame.
    expect(screen.getByRole("link", { name: /Open in full companion/ })).toHaveAttribute("href", "?session=s1&artifact=plan1");
    rerender(<FocusView artifactId="plan1" requestedSessionId="s1" hydrated />);
    expect(screen.getByTestId("focus-view")).toBeInTheDocument();
  });

  it("the grace also covers a binding that never hydrates", () => {
    vi.useFakeTimers();
    renderFocus("plan1", { hydrated: false });
    act(() => { vi.advanceTimersByTime(FOCUS_NOT_FOUND_GRACE_MS + 10); });
    expect(screen.getByTestId("focus-not-found")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reload" })).toBeInTheDocument();
  });

  it("initial connection failure: a message, Reload, and the full-companion link", () => {
    render(<FocusView artifactId="plan1" requestedSessionId="s1" hydrated={false} connectionFailed />);
    const page = screen.getByTestId("focus-failed");
    expect(page).toHaveTextContent("Can't reach the deepPairing daemon");
    expect(within(page).getByRole("button", { name: "Reload" })).toBeInTheDocument();
    expect(within(page).getByRole("link", { name: /Open in full companion/ })).toHaveAttribute("href", "?session=s1&artifact=plan1");
  });

  it("connected but the snapshot never applied: the stalled notice after the grace", () => {
    vi.useFakeTimers();
    render(<FocusView artifactId="plan1" requestedSessionId="s1" hydrated={false} stalled />);
    act(() => { vi.advanceTimersByTime(FOCUS_NOT_FOUND_GRACE_MS + 10); });
    expect(screen.getByTestId("focus-stalled")).toHaveTextContent("Still loading");
  });
});

describe("FocusView — replay (Sol P2 3)", () => {
  const replayOf = (sessionId: string, cursor: string) =>
    useReplayStore.setState({ active: true, exiting: false, sessionId, cursor } as any);

  it("read-only note + exit link; no live queue chip, Needs-you cue or check-in promise", () => {
    seed(plan(), research("r1"));
    replayOf("s1", "2026-12-01T00:00:00.000Z");
    renderFocus("plan1");
    const note = screen.getByTestId("focus-replay");
    expect(note).toHaveTextContent("Replay · read-only");
    expect(within(note).getByRole("link", { name: /Open in full companion/ })).toHaveAttribute("href", "?session=s1&artifact=plan1");
    expect(screen.queryByTestId("focus-needed")).not.toBeInTheDocument();
    expect(screen.queryByTestId("focus-others-waiting")).not.toBeInTheDocument();
    expect(screen.queryByText(/picks this up/)).not.toBeInTheDocument();
  });

  it("a settled item in replay names the outcome without promising a handoff", () => {
    seed(plan({ status: "approved" }));
    replayOf("s1", "2026-12-01T00:00:00.000Z");
    renderFocus("plan1");
    const banner = screen.getByTestId("focus-settled");
    expect(banner).toHaveTextContent("✓ Approved.");
    expect(banner).not.toHaveTextContent(/check-in|waiting/);
  });

  it("related versions follow the cursor: a v2 created after it is not offered", () => {
    seed(plan({ status: "superseded" }), plan({ id: "plan2", parentId: "plan1", version: 2, createdAt: "2026-06-03T00:00:00.000Z" }));
    replayOf("s1", "2026-06-02T00:00:00.000Z");
    renderFocus("plan1");
    expect(screen.queryByRole("link", { name: /Open v2/ })).not.toBeInTheDocument();
  });

  it("cold historical link: two artifacts, the target created later — the cursor advances to it, then it is shown and selected", () => {
    seed(
      research("first", "s-old"),
      { ...plan({ id: "later", sessionId: "s-old", createdAt: "2026-06-05T00:00:00.000Z" }) },
    );
    // Replay installed for the requested session, cursor at its FIRST event.
    replayOf("s-old", T);
    renderFocus("later", { requestedSessionId: "s-old" });
    expect(useReplayStore.getState().cursor).toBe("2026-06-05T00:00:00.000Z");
    expect(screen.getByTestId("focus-view")).toBeInTheDocument();
    expect(screen.getByTestId("focus-replay")).toBeInTheDocument();
    expect(useArtifactStore.getState().selectedArtifactId).toBe("later");
  });

  it("a replay of a different session than requested never binds", () => {
    seed(plan({ sessionId: "s-old" }));
    replayOf("s-other", "2026-12-01T00:00:00.000Z");
    renderFocus("plan1", { requestedSessionId: "s-old" });
    expect(screen.queryByTestId("focus-view")).not.toBeInTheDocument();
    expect(useReplayStore.getState().cursor).toBe("2026-12-01T00:00:00.000Z");
  });
});

describe("FocusView — selection stays on the focused item (Sol P3 4)", () => {
  it("re-pins the selection if something else moves it", () => {
    seed(plan(), research("r1"));
    renderFocus("plan1");
    expect(useArtifactStore.getState().selectedArtifactId).toBe("plan1");
    act(() => { useArtifactStore.getState().openArtifact("r1"); });
    expect(useArtifactStore.getState().selectedArtifactId).toBe("plan1");
  });
});

describe("FocusView — the decision's comment count jumps to its threads (Gemini #839)", () => {
  it("the count is its own control, separate from Discuss, and focuses the Comments section", async () => {
    seed(decision());
    useArtifactStore.setState({ comments: { dec1: [
      { id: "c1", artifactId: "dec1", author: "human", content: "Middleware worries me", createdAt: T, target: { artifactId: "dec1", optionId: "o1" } },
      { id: "c2", artifactId: "dec1", author: "agent", content: "Fair", createdAt: T, target: { artifactId: "dec1", optionId: "o2" } },
    ] } } as any);
    renderFocus("dec1");
    const count = await screen.findByTestId("focus-discuss-count");
    expect(count).toHaveTextContent("2");
    expect(count).toHaveAccessibleName("Go to 2 comments on the options");
    // Discuss keeps opening the workbench and no longer carries the number.
    const discuss = screen.getByRole("button", { name: /Expand to discuss/ });
    expect(discuss.textContent).not.toMatch(/2/);
    const section = document.querySelector<HTMLElement>("[data-dp-focus-comments]");
    expect(section).not.toBeNull();
    fireEvent.click(count);
    expect(document.activeElement).toBe(section);
    expect(section!.textContent).toContain("Middleware worries me");
  });
});

describe("FocusView — a bound standalone review that ended (#711, Sol P2)", () => {
  const end = (code: "session_ended" | "session_marker_invalid" = "session_ended") =>
    useConnectionStore.setState({ reviewEnded: { endedAt: "2026-06-02T10:00:00.000Z", code } } as any);

  it("cold: a valid End frame with no live snapshot shows the ended state, the history link and the full companion", () => {
    end();
    renderFocus("plan1", { hydrated: false });
    const page = screen.getByTestId("focus-review-ended");
    expect(page).toHaveTextContent("This review has ended");
    expect(within(page).getByTestId("focus-review-history")).toHaveAttribute("href", "?history=s1");
    expect(within(page).getByRole("link", { name: /Open in full companion/ })).toHaveAttribute("href", "?session=s1&artifact=plan1");
    expect(screen.queryByTestId("focus-loading")).not.toBeInTheDocument();
  });

  it("warm: ending the review in another tab drops Needs you and every control", async () => {
    seed(plan());
    renderFocus("plan1");
    expect(screen.getByTestId("focus-needed")).toBeInTheDocument();
    await screen.findByTitle(/approve as-is/i);
    act(() => { end(); });
    expect(screen.getByTestId("focus-review-ended")).toBeInTheDocument();
    expect(screen.queryByTestId("focus-needed")).not.toBeInTheDocument();
    expect(screen.queryByTitle(/approve as-is/i)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Request changes" })).not.toBeInTheDocument();
  });

  it("an End marker that can't be verified keeps the read-only discrepancy message (warm and cold)", () => {
    seed(plan());
    const { unmount } = renderFocus("plan1");
    act(() => { end("session_marker_invalid"); });
    expect(screen.getByTestId("focus-review-invalid")).toHaveTextContent("End marker can't be verified, so it is read-only");
    expect(screen.queryByTestId("focus-review-history")).not.toBeInTheDocument();
    unmount();
    renderFocus("plan1", { hydrated: false });
    expect(screen.getByTestId("focus-review-invalid")).toBeInTheDocument();
  });

  it("an End for a different bound session doesn't capture this link", () => {
    end();
    renderFocus("plan1", { requestedSessionId: "s-other" });
    expect(screen.queryByTestId("focus-review-ended")).not.toBeInTheDocument();
  });
});
