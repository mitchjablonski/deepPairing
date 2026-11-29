import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import App from "../../App";
import { EndReviewControl } from "../EndReviewControl";
import { useArtifactStore } from "../../stores/artifact";
import { useConnectionStore } from "../../stores/connection";
import { useReplayStore } from "../../stores/replay";
import { useToastStore } from "../../stores/toast";
import { useConnectionGraceStore } from "../../lib/connectionGrace";

const SID = "review_abcdef12_11111111-2222-4333-8444-555555555555";
const SID_B = "review_abcdef12_66666666-7777-4888-9999-000000000000";

function session(reviewState?: "open" | "closing", sessionId = SID) {
  return { sessionId, title: "Review", project: "p", artifactCount: 0, ...(reviewState ? { reviewState } : {}) };
}

function bind(opts: { reviewState?: "open" | "closing"; reviewEnded?: { endedAt?: string; code: "session_ended" } | null; sessionId?: string } = {}) {
  useConnectionStore.setState({
    connected: true,
    disconnectedSince: null,
    staleDaemon: false,
    sessionId: opts.sessionId ?? SID,
    reviewEnded: opts.reviewEnded ?? null,
    activeSessions: [session(opts.reviewState, SID), { ...session("open", SID_B), title: "Second review" }, session(undefined, "s_wrapper")],
  } as never);
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

beforeEach(() => {
  useToastStore.getState().dismissAll();
});

afterEach(() => {
  // Unmount first: resetting the binding under a mounted App would start a connect.
  cleanup();
  useConnectionStore.setState({ reviewEnded: null, activeSessions: [], sessionId: null } as never);
  useReplayStore.setState({ active: false } as never);
  useConnectionGraceStore.setState({ everConnected: false, graceOver: false } as never);
  useToastStore.getState().dismissAll();
  vi.unstubAllGlobals();
});

describe("#711 — EndReviewControl", () => {
  it("is shown only for an open standalone review that is not read-only", () => {
    bind({ reviewState: "open" });
    const { rerender } = render(<EndReviewControl />);
    expect(screen.getByTestId("end-review-control")).toBeInTheDocument();

    for (const state of [
      { reviewState: undefined },                // a wrapper session (no reviewState)
      { reviewState: "closing" as const },       // already closing
      { reviewState: "open" as const, reviewEnded: { endedAt: "2026-11-28T10:00:00.000Z", code: "session_ended" as const } },
      { reviewState: "open" as const, sessionId: "s_wrapper" },
    ]) {
      act(() => bind(state));
      rerender(<EndReviewControl />);
      expect(screen.queryByTestId("end-review-control")).not.toBeInTheDocument();
    }

    act(() => bind({ reviewState: "open" }));
    act(() => useReplayStore.setState({ active: true } as never));
    rerender(<EndReviewControl />);
    expect(screen.queryByTestId("end-review-control")).not.toBeInTheDocument();
  });

  it("asks first: the opener sends nothing, Cancel and Escape close the confirm", () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    bind({ reviewState: "open" });
    render(<EndReviewControl />);
    fireEvent.click(screen.getByRole("button", { name: "End review…" }));
    const confirm = screen.getByTestId("end-review-confirm");
    expect(confirm.textContent).toMatch(/read-only/);
    expect(confirm.textContent).toMatch(/Pending comments stay readable but are not handled/);
    expect(confirm.textContent).toMatch(/grants no approval/);
    expect(fetchMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByTestId("end-review-confirm")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "End review…" }));
    fireEvent.keyDown(screen.getByTestId("end-review-confirm"), { key: "Escape" });
    expect(screen.queryByTestId("end-review-confirm")).not.toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("disables the confirm while in flight, posts to the session's end-review route, and sets the ended state", async () => {
    let resolve!: (r: Response) => void;
    const fetchMock = vi.fn(() => new Promise<Response>((r) => { resolve = r; }));
    vi.stubGlobal("fetch", fetchMock);
    bind({ reviewState: "open" });
    render(<EndReviewControl />);
    fireEvent.click(screen.getByRole("button", { name: "End review…" }));
    fireEvent.click(screen.getByRole("button", { name: "End review" }));

    const busy = screen.getByRole("button", { name: "Ending…" });
    expect(busy).toBeDisabled();
    // Cancel stays focusable in flight (its handler ignores the click).
    expect(screen.getByRole("button", { name: "Cancel" })).not.toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByTestId("end-review-confirm")).toBeInTheDocument();
    fireEvent.click(busy);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain(`/api/sessions/${SID}/end-review`);
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>)["X-Session-Id"]).toBe(SID);

    await act(async () => { resolve(json({ sessionId: SID, endedAt: "2026-11-28T10:00:00.000Z" })); });
    expect(useConnectionStore.getState().reviewEnded).toEqual({ endedAt: "2026-11-28T10:00:00.000Z", code: "session_ended" });
    expect(screen.queryByTestId("end-review-control")).not.toBeInTheDocument();
    expect(useToastStore.getState().toasts).toHaveLength(0);
  });

  it("toasts a typed failure and keeps the review open for a retry", async () => {
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(json({
      error: "Standalone writes are still settling; retry End review.", code: "session_end_failed",
    }, 503))));
    bind({ reviewState: "open" });
    render(<EndReviewControl />);
    fireEvent.click(screen.getByRole("button", { name: "End review…" }));
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "End review" })); });

    const toasts = useToastStore.getState().toasts;
    expect(toasts).toHaveLength(1);
    expect(toasts[0]).toMatchObject({ kind: "error", title: "Couldn't end the review “Review”" });
    expect(toasts[0]!.body).toMatch(/still settling/);
    expect(toasts[0]!.body).toMatch(/still open/);
    expect(useConnectionStore.getState().reviewEnded).toBeNull();
    expect(screen.getByRole("button", { name: "End review" })).not.toBeDisabled();
    // Focus returns inside the confirm, so Escape still cancels after a failure.
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.queryByTestId("end-review-confirm")).not.toBeInTheDocument();
  });

  it("starts with Cancel focused, not the destructive action", () => {
    bind({ reviewState: "open" });
    render(<EndReviewControl />);
    fireEvent.click(screen.getByRole("button", { name: "End review…" }));
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Cancel" }));
  });

  it("disables End while the tab is offline", () => {
    bind({ reviewState: "open" });
    render(<EndReviewControl />);
    fireEvent.click(screen.getByRole("button", { name: "End review…" }));
    act(() => {
      useConnectionGraceStore.setState({ everConnected: true } as never);
      useConnectionStore.setState({ connected: false } as never);
    });
    expect(screen.getByRole("button", { name: "End review" })).toBeDisabled();
    act(() => useConnectionStore.setState({ connected: true } as never));
    expect(screen.getByRole("button", { name: "End review" })).not.toBeDisabled();
  });

  it("keeps in-flight and confirm state on the review it belongs to across a session switch", async () => {
    let resolve!: (r: Response) => void;
    const fetchMock = vi.fn(() => new Promise<Response>((r) => { resolve = r; }));
    vi.stubGlobal("fetch", fetchMock);
    bind({ reviewState: "open" });
    render(<EndReviewControl />);
    fireEvent.click(screen.getByRole("button", { name: "End review…" }));
    fireEvent.click(screen.getByRole("button", { name: "End review" }));
    expect(screen.getByRole("button", { name: "Ending…" })).toBeDisabled();

    // Switch to review B: nothing from A's request shows there.
    act(() => useConnectionStore.setState({ sessionId: SID_B } as never));
    expect(screen.queryByRole("button", { name: "Ending…" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "End review…" }));
    expect(screen.getByRole("button", { name: "End review" })).not.toBeDisabled();

    // A's response lands while B is bound: B's confirm stays open, and B is
    // not marked ended.
    await act(async () => { resolve(json({ sessionId: SID, endedAt: "2026-11-28T10:00:00.000Z" })); });
    expect(screen.getByTestId("end-review-confirm")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "End review" })).not.toBeDisabled();
    expect(useConnectionStore.getState().reviewEnded).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("is mounted by App for an open standalone review", () => {
    vi.stubGlobal("fetch", vi.fn().mockImplementation(() => Promise.resolve(json({ sessions: [session("open")] }))));
    useArtifactStore.getState().reset();
    bind({ reviewState: "open" });
    useConnectionStore.setState({ hydrated: true, activeSessions: [session("open")] } as never);
    render(<App />);
    expect(screen.getByTestId("end-review-control")).toBeInTheDocument();
  });
});
