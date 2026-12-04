import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, waitFor, fireEvent } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { CommandPalette } from "../CommandPalette";
import { useArtifactStore } from "../../stores/artifact";
import { useConnectionStore } from "../../stores/connection";
import { useOverlayStore } from "../../stores/overlay";
import { useToastStore } from "../../stores/toast";
import { ApiError } from "../../lib/api";

const art = (over: any) =>
  ({ id: "a", type: "research", title: "t", status: "draft", version: 1, createdAt: "2026-01-01T00:00:00.000Z", content: {}, ...over }) as any;

beforeEach(() => {
  useArtifactStore.getState().reset();
});

describe("CommandPalette — F2 'Approve all' excludes decisions", () => {
  it("approves non-decision drafts but SKIPS decisions (a blanket approve records no optionId)", async () => {
    useArtifactStore.getState().addArtifact(art({ id: "p1", type: "plan", title: "Ship it", content: { steps: [], estimatedChanges: 0 } }));
    useArtifactStore.getState().addArtifact(art({ id: "d1", type: "decision", title: "pick a store", content: { context: "?", options: [], decisionId: "dec" } }));
    const spy = vi.spyOn(useArtifactStore.getState(), "updateArtifactStatus").mockResolvedValue();

    render(<CommandPalette onClose={() => {}} />);
    await userEvent.click(screen.getByText(/approve all \d+ draft artifacts?/i));

    await waitFor(() => expect(spy).toHaveBeenCalledWith("p1", "approved", undefined, undefined, undefined, { inlineRefusal: true }));
    // the decision must NOT be blanket-approved (it needs an explicit optionId via the card)
    expect(spy.mock.calls.map(([id]) => id)).not.toContain("d1");
  });
});

describe("CommandPalette — modal contract (useModal migration, UM2)", () => {
  it("is a modal dialog and registers overlay presence", () => {
    useOverlayStore.setState({ count: 0 });
    render(<CommandPalette onClose={() => {}} />);
    expect(screen.getByRole("dialog")).toHaveAttribute("aria-modal", "true");
    expect(useOverlayStore.getState().count).toBe(1);
  });

  it("Escape on the search INPUT bubbles to the panel and closes (the exact path UM2 relies on)", () => {
    const onClose = vi.fn();
    render(<CommandPalette onClose={onClose} />);
    // Post-migration the input's handler no longer handles Esc; it must bubble to
    // the panel's dialogProps.onKeyDown. Fire on the input, not the panel.
    fireEvent.keyDown(screen.getByPlaceholderText(/search artifacts/i), { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("Arrow keys on the input are still handled by the custom nav (don't close/throw)", () => {
    const onClose = vi.fn();
    render(<CommandPalette onClose={onClose} />);
    const input = screen.getByPlaceholderText(/search artifacts/i);
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "ArrowUp" });
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe("E3 (L3) — content search", () => {
  it("matches artifact CONTENT by substring; schema keys never match", async () => {
    useArtifactStore.setState({
      artifacts: [
        art({ id: "a1", title: "Cache design", content: { summary: "we should use exponential backoff for the retry policy" } }),
        art({ id: "a2", title: "Unrelated", content: { summary: "nothing relevant here" } }),
      ],
    });
    render(<CommandPalette onClose={() => {}} />);
    const input = screen.getByPlaceholderText(/search/i);
    fireEvent.change(input, { target: { value: "retry policy" } });
    expect(await screen.findByText("Cache design")).toBeInTheDocument();
    expect(screen.queryByText("Unrelated")).toBeNull();

    // Schema KEYS must not match: 'summary' is a key on BOTH artifacts but
    // content of neither. (JSON.stringify-based haystacks failed this.)
    fireEvent.change(input, { target: { value: "summary" } });
    expect(screen.queryByText("Cache design")).toBeNull();
    expect(screen.queryByText("Unrelated")).toBeNull();
  });
});

describe("F9 (L7) — approve-all scopes to the bound session and discloses", () => {
  // Review — restore what this suite stubs: reset() only restores DATA
  // fields, not replaced store METHODS, and nothing resets the connection
  // binding. Without this the stub leaks into any test appended below
  // (correctness-by-ordering).
  const origUpdate = useArtifactStore.getState().updateArtifactStatus;
  afterEach(() => {
    useArtifactStore.setState({ updateArtifactStatus: origUpdate });
    useConnectionStore.setState({ sessionId: null } as any);
  });

  it("only this session's drafts are approved; the label carries scope + count", async () => {
    useConnectionStore.setState({ sessionId: "s1" } as any);
    const mk = (id: string, sessionId: string) =>
      ({ id, sessionId, type: "research", version: 1, parentId: null, title: id,
         status: "draft", content: {}, agentReasoning: null,
         createdAt: "2026-07-01T00:00:00.000Z", updatedAt: "2026-07-01T00:00:00.000Z" }) as any;
    useArtifactStore.setState({ artifacts: [mk("mine", "s1"), mk("foreign", "s2")] });
    const calls: string[] = [];
    useArtifactStore.setState({
      updateArtifactStatus: (async (id: string) => { calls.push(id); }) as any,
    });
    render(<CommandPalette onClose={() => {}} />);
    const item = await screen.findByText(/Approve all 1 draft artifact in this session/);
    fireEvent.click(item);
    await waitFor(() => expect(calls).toEqual(["mine"]));
  });
});

describe("#792 — approve-all names skeleton plan refusals instead of an error cascade", () => {
  const origUpdate = useArtifactStore.getState().updateArtifactStatus;
  afterEach(() => {
    useArtifactStore.setState({ updateArtifactStatus: origUpdate });
    useToastStore.setState({ toasts: [] });
  });

  it("keeps going past refused plans and toasts one specific summary", async () => {
    useToastStore.setState({ toasts: [] });
    const mk = (id: string) =>
      ({ id, sessionId: "s1", type: "plan", version: 1, parentId: null, title: id,
         status: "draft", content: { steps: [] }, agentReasoning: null,
         createdAt: "2026-07-01T00:00:00.000Z", updatedAt: "2026-07-01T00:00:00.000Z" }) as any;
    useArtifactStore.setState({ artifacts: [mk("open"), mk("stale"), mk("fine")] });
    // A fake daemon: one plan has open line comments, one was reviewed stale.
    const calls: Array<{ id: string; opts: unknown }> = [];
    useArtifactStore.setState({
      updateArtifactStatus: (async (id: string, _s: string, _f?: string, _c?: string, _r?: string, opts?: unknown) => {
        calls.push({ id, opts });
        if (id === "open") throw new ApiError(409, "open_line_comments", "open", { openCount: 2 });
        if (id === "stale") throw new ApiError(409, "stale_review", "stale", {});
      }) as any,
    });
    const onClose = vi.fn();
    render(<CommandPalette onClose={onClose} />);
    fireEvent.click(await screen.findByText(/Approve all 3 draft artifacts/));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(calls.map((c) => c.id).sort()).toEqual(["fine", "open", "stale"]);
    expect(calls.every((c) => (c.opts as { inlineRefusal?: boolean })?.inlineRefusal === true)).toBe(true);
    const toasts = useToastStore.getState().toasts;
    expect(toasts).toHaveLength(1);
    expect(toasts[0]).toMatchObject({
      kind: "info",
      title: "2 approvals refused: open line comments / stale review",
      body: "Open the plans to resolve.",
    });
  });
});
