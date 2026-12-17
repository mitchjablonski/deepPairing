import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, cleanup, act, configure } from "@testing-library/react";
import { ArtifactDetail } from "../ArtifactPanel";
import { useArtifactStore } from "../../stores/artifact";
import { useConnectionStore } from "../../stores/connection";
import { useConnectionGraceStore } from "../../lib/connectionGrace";
import { useReplayStore } from "../../stores/replay";
import { installFakeMermaidEngine } from "./FakeMermaidEngine";

/**
 * #838 — the focus view adapts a few shared renderers (artifact header,
 * DecisionCard, OptionCard, ResolvedDecisionView, the slim review footer)
 * through FocusModeContext. Outside the focus view there is no provider, and
 * the normal companion must render BYTE-FOR-BYTE as before.
 *
 * The snapshot file was generated against `main` BEFORE the #838 changes
 * (shared components at 328c1e2d). #889 intentionally updated only the two
 * expanded footer layout classes for narrow panes in both views. Keep all
 * other markup stable so focus-only changes cannot leak into the companion.
 */

// The renderers are lazy. On a busy machine their first import can take longer
// than the 1s findBy default, which fails the first test for being slow.
configure({ asyncUtilTimeout: 5_000 });

const T = "2026-06-01T00:00:00.000Z";
const OPTIONS = [
  { id: "o1", title: "In the auth middleware", description: "One place", pros: ["central"], cons: ["coupling"], effort: "low", risk: "low", recommendation: true },
  { id: "o2", title: "Per route", description: "Explicit", pros: ["clear"], cons: ["repetitive"], effort: "medium", risk: "medium", recommendation: false },
];
const plan = {
  id: "plan1", sessionId: "s1", type: "plan", title: "Refactor the auth flow", status: "draft", version: 1, createdAt: T,
  presentedBy: "api-agent",
  content: { estimatedChanges: 2, steps: [
    { description: "Extract the token check", reasoning: "r1" },
    { description: "Add tests", reasoning: "r2" },
  ] },
} as any;
const decision = (over: Record<string, unknown> = {}) => ({
  id: "dec1", sessionId: "s1", type: "decision", title: "Where should the auth check live?", status: "draft", version: 1, createdAt: T,
  content: { decisionId: "d1", title: "Where should the auth check live?", context: "We need one home for it.", stakes: "high", options: OPTIONS },
  ...over,
}) as any;

/** Fake IntersectionObserver reporting the end sentinel as (not) on screen. */
function sentinel(atEnd: boolean) {
  vi.stubGlobal("IntersectionObserver", class {
    constructor(private cb: (e: Array<{ isIntersecting: boolean }>) => void) {}
    observe() { this.cb([{ isIntersecting: atEnd }]); }
    disconnect() {}
    unobserve() {}
  });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-06-02T00:00:00.000Z") });
  vi.stubGlobal("fetch", async () => new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } }));
  installFakeMermaidEngine();
  useArtifactStore.getState().reset();
  useReplayStore.setState({ active: false, sessionId: null } as any);
  useConnectionStore.setState({
    connected: true, hydrated: true, sessionId: "s1", activeSessions: [{ sessionId: "s1", live: true, title: "Auth refactor" }],
    staleDaemon: false, snapshotUnavailable: false, sessionConflict: false, agentActivityAt: null, disconnectedSince: null,
  } as any);
  useConnectionGraceStore.setState({ everConnected: true, graceOver: false, hydrationStalled: false });
});
afterEach(() => {
  cleanup();
  useConnectionGraceStore.setState({ everConnected: false, graceOver: false, hydrationStalled: false });
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function html(artifact: any, ready: () => Promise<unknown>): Promise<string> {
  useArtifactStore.getState().addArtifact(artifact);
  const { container } = render(<ArtifactDetail artifact={artifact} />);
  await ready();
  // Lazy renderers mount outside render()'s act: flush their effects (the
  // footer's sentinel observer) before reading the markup.
  await act(async () => {});
  return container.innerHTML;
}

describe("#838 — the normal companion renders exactly as before (no FocusModeContext)", () => {
  it("draft plan, slim floating footer", async () => {
    sentinel(false);
    expect(await html(plan, () => screen.findByTitle("Respond, request changes, or reject — opens the full review panel"))).toMatchSnapshot();
  });

  it("draft plan, full footer at the end", async () => {
    sentinel(true);
    const markup = await html(plan, () => screen.findByPlaceholderText(/Respond to the agent on this artifact/));
    const responseActions = screen.getByRole("button", { name: "Respond" }).parentElement;
    const verdictActions = screen.getByRole("button", { name: "Approve" }).parentElement;
    expect(responseActions).toHaveClass("flex-wrap");
    expect(verdictActions).toHaveClass("min-w-0", "max-w-full", "flex-wrap");
    expect(markup).toMatchSnapshot();
  });

  it("draft decision: header, Discuss, question heading, options", async () => {
    sentinel(true);
    expect(await html(decision(), () => screen.findByRole("button", { name: "Select Per route" }))).toMatchSnapshot();
  });

  it("resolved decision receipt", async () => {
    sentinel(true);
    useArtifactStore.getState().recordResolvedDecision("d1", { optionId: "o2", resolvedAt: T });
    expect(await html(decision({ status: "approved" }), () => screen.findByText(/Delivered/))).toMatchSnapshot();
  });
});
