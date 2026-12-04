// #686 P2d — a skeleton plan approve the daemon refuses is shown in place:
// open line comments offer a separate "Approve anyway" second step that
// resends with the acknowledgement; a stale view swaps in the current plan.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { Artifact } from "@deeppairing/shared";
import { ArtifactStatusActions } from "../ArtifactStatusActions";
import { PlanArtifact } from "../PlanArtifact";
import { useArtifactStore } from "../../../stores/artifact";
import { useConnectionStore } from "../../../stores/connection";
import { useToastStore } from "../../../stores/toast";

function plan(overrides: Partial<Artifact> = {}): Artifact {
  return {
    id: "plan_x",
    sessionId: "s1",
    type: "plan",
    version: 1,
    parentId: null,
    title: "Add a cache",
    status: "draft",
    content: { steps: [{ description: "Fill the cache", reasoning: "r", skelId: "1", status: "pending" }] },
    agentReasoning: null,
    createdAt: "2026-12-03T10:00:00.000Z",
    updatedAt: "2026-12-03T10:00:00.000Z",
    ...overrides,
  };
}

const refusal = (body: Record<string, unknown>) => ({
  ok: false,
  status: 409,
  json: async () => body,
  clone: () => ({ json: async () => body }),
});
const ok = () => ({ ok: true, status: 200, json: async () => ({ status: "updated" }) });
const statusBodies = () =>
  (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls
    .filter(([u]) => String(u).includes("/status"))
    .map(([, init]) => JSON.parse((init as RequestInit).body as string) as Record<string, unknown>);

beforeEach(() => {
  useArtifactStore.getState().reset();
  useToastStore.setState({ toasts: [] });
  useConnectionStore.setState({ autonomyLevel: "supervised", sessionId: "s1" });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("#686 P2d — skeleton plan approve refusals", () => {
  it.each([false, true])("keeps the activated revision through a delayed note and live refresh (approve anyway: %s)", async (approveAnyway) => {
    const a = plan();
    const current = plan({ updatedAt: "2026-12-03T10:05:00.000Z", title: "Add a read-through cache" });
    useArtifactStore.setState({ artifacts: [a] });
    let finishComment!: (response: ReturnType<typeof ok>) => void;
    const pendingComment = new Promise<ReturnType<typeof ok>>((resolve) => { finishComment = resolve; });
    let firstRefusal = approveAnyway;
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).includes("/api/comments")) return pendingComment;
      if (firstRefusal) {
        firstRefusal = false;
        return refusal({ code: "open_line_comments", openCount: 1 });
      }
      const body = JSON.parse(init!.body as string) as { reviewedRevision?: string };
      return body.reviewedRevision === current.updatedAt ? ok() : refusal({
        code: "stale_review", currentRevision: current.updatedAt, artifact: current,
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const { rerender } = render(<ArtifactStatusActions artifact={a} />);
    if (approveAnyway) {
      await act(async () => { screen.getByRole("button", { name: "Approve" }).click(); });
    }

    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Keep the cache per request" } });
    await act(async () => {
      screen.getByRole("button", { name: approveAnyway ? /Approve anyway/ : "Approve with note" }).click();
    });
    expect(statusBodies()).toHaveLength(approveAnyway ? 1 : 0);
    // A real progress broadcast replaces the store and makes the parent render
    // R2 while the R1 activation is still waiting for its comment POST.
    act(() => { useArtifactStore.getState().replaceArtifact(current); });
    rerender(<ArtifactStatusActions artifact={current} />);
    await act(async () => { finishComment(ok()); });

    const sent = statusBodies().at(-1)!;
    expect(sent).toMatchObject({ status: "approved", reviewedRevision: a.updatedAt });
    expect(sent.acknowledgeOpenComments).toBe(approveAnyway ? true : undefined);
    expect(useArtifactStore.getState().artifacts[0]!.status).toBe("draft");
    expect(screen.getByTestId("approve-refusal-stale")).toBeInTheDocument();
    expect(useToastStore.getState().toasts).toEqual([]);
    const commentPosts = () => fetchMock.mock.calls.filter(([url]) => String(url).includes("/api/comments"));
    expect(commentPosts()).toHaveLength(1);

    // A separate human activation can now approve the refreshed version. The
    // note already sent during the refused attempt must not be posted again.
    await act(async () => { screen.getByRole("button", { name: "Approve" }).click(); });
    expect(statusBodies().at(-1)).toMatchObject({ status: "approved", reviewedRevision: current.updatedAt });
    expect(commentPosts()).toHaveLength(1);
  });

  it.each([false, true])("binds modified approvals to the rendered plan (approve anyway: %s)", async (approveAnyway) => {
    const a = plan();
    const current = plan({ updatedAt: "2026-12-03T10:05:00.000Z" });
    useArtifactStore.setState({ artifacts: [a] });
    let firstRefusal = approveAnyway;
    vi.stubGlobal("fetch", vi.fn(async () => {
      if (firstRefusal) {
        firstRefusal = false;
        return refusal({ code: "open_line_comments", openCount: 1 });
      }
      return refusal({ code: "stale_review", currentRevision: current.updatedAt, artifact: current });
    }));
    render(<PlanArtifact artifact={a} />);
    fireEvent.click(screen.getByRole("button", { name: "Step 1 — included; click to skip" }));
    if (approveAnyway) {
      await act(async () => { screen.getByRole("button", { name: "Approve with modifications" }).click(); });
    }
    // Keep the displayed prop at R1 while the backing store advances to R2.
    // The status store must respect the renderer's binding for both actions.
    act(() => { useArtifactStore.getState().replaceArtifact(current); });
    await act(async () => {
      screen.getByRole("button", { name: approveAnyway ? /Approve anyway/ : "Approve with modifications" }).click();
    });
    const sent = statusBodies().at(-1)!;
    expect(sent).toMatchObject({
      status: "approved", reviewedRevision: a.updatedAt,
      feedback: "Plan approved with modifications: accepted steps [], removed steps [0]",
    });
    expect(sent.acknowledgeOpenComments).toBe(approveAnyway ? true : undefined);
    expect(screen.getByTestId("approve-refusal-stale")).toBeInTheDocument();
    expect(useArtifactStore.getState().artifacts[0]!.status).toBe("draft");
  });

  it("sends the rendered revision, then offers Approve anyway for open line comments and resends with the override", async () => {
    const a = plan();
    useArtifactStore.setState({ artifacts: [a] });
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(refusal({ code: "open_line_comments", openCount: 2, message: "You have 2 line comments…" }))
      .mockResolvedValue(ok()));
    render(<ArtifactStatusActions artifact={a} />);

    await act(async () => { screen.getByRole("button", { name: "Approve" }).click(); });
    expect(statusBodies()[0]).toMatchObject({ status: "approved", reviewedRevision: a.updatedAt });
    expect(statusBodies()[0]!.acknowledgeOpenComments).toBeUndefined();
    // Rolled back, and the reason sits next to the approve control.
    expect(useArtifactStore.getState().artifacts[0]!.status).toBe("draft");
    expect(screen.getByTestId("approve-refusal-open-comments")).toHaveTextContent(/2 comments on this plan are unanswered/);

    const anyway = screen.getByRole("button", { name: "Approve anyway — 2 comments unanswered" });
    await act(async () => { anyway.click(); });
    expect(statusBodies()).toHaveLength(2);
    expect(statusBodies()[1]).toMatchObject({ status: "approved", acknowledgeOpenComments: true, reviewedRevision: a.updatedAt });
    expect(screen.queryByTestId("approve-refusal-open-comments")).toBeNull();
  });

  it("Keep reviewing dismisses the second step without approving", async () => {
    const a = plan();
    useArtifactStore.setState({ artifacts: [a] });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(refusal({ code: "open_line_comments", openCount: 1 })));
    render(<ArtifactStatusActions artifact={a} />);
    await act(async () => { screen.getByRole("button", { name: "Approve" }).click(); });
    expect(screen.getByRole("button", { name: "Approve anyway — 1 comment unanswered" })).toBeInTheDocument();
    await act(async () => { screen.getByRole("button", { name: "Keep reviewing" }).click(); });
    expect(screen.queryByTestId("approve-refusal-open-comments")).toBeNull();
    expect(statusBodies()).toHaveLength(1);
  });

  it("a stale review swaps in the current plan and says why", async () => {
    const a = plan();
    const current = plan({ updatedAt: "2026-12-03T10:05:00.000Z", title: "Add a read-through cache" });
    useArtifactStore.setState({ artifacts: [a] });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(refusal({
      code: "stale_review", currentRevision: current.updatedAt, artifact: current,
      message: "This plan changed after you opened it. Review the current version before approving.",
    })));
    render(<ArtifactStatusActions artifact={a} />);
    await act(async () => { screen.getByRole("button", { name: "Approve" }).click(); });
    const stored = useArtifactStore.getState().artifacts[0]!;
    expect(stored).toMatchObject({ status: "draft", updatedAt: current.updatedAt, title: "Add a read-through cache" });
    expect(screen.getByTestId("approve-refusal-stale")).toHaveTextContent(/This plan changed after you opened it/);
    expect(screen.queryByRole("button", { name: /Approve anyway/ })).toBeNull();
  });

  it("no error toast for the refusals the footer shows in place", async () => {
    const a = plan();
    useArtifactStore.setState({ artifacts: [a] });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(refusal({ code: "open_line_comments", openCount: 1 })));
    render(<ArtifactStatusActions artifact={a} />);
    await act(async () => { screen.getByRole("button", { name: "Approve" }).click(); });
    expect(screen.getByTestId("approve-refusal-open-comments")).toBeInTheDocument();
    expect(useToastStore.getState().toasts).toEqual([]);
  });

  it("Approve anyway is withdrawn, and never sent, once the parent hides Approve (unchecked plan steps)", async () => {
    const a = plan();
    useArtifactStore.setState({ artifacts: [a] });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(refusal({ code: "open_line_comments", openCount: 1 })));
    const { rerender } = render(<ArtifactStatusActions artifact={a} />);
    await act(async () => { screen.getByRole("button", { name: "Approve" }).click(); });
    expect(screen.getByRole("button", { name: /Approve anyway/ })).toBeInTheDocument();

    rerender(<ArtifactStatusActions artifact={a} hideApprove />);
    expect(screen.queryByTestId("approve-refusal-open-comments")).toBeNull();
    expect(screen.queryByRole("button", { name: /Approve anyway/ })).toBeNull();
    // Showing Approve again doesn't resurrect the stale prompt either.
    rerender(<ArtifactStatusActions artifact={a} />);
    expect(screen.queryByRole("button", { name: /Approve anyway/ })).toBeNull();
    expect(statusBodies()).toHaveLength(1);
  });

  it("a note already posted with a refused approve isn't posted again by Approve anyway", async () => {
    const a = plan();
    useArtifactStore.setState({ artifacts: [a] });
    let statusPosts = 0;
    const fetchMock = vi.fn(async (url: string) => {
      if (String(url).includes("/api/comments")) return { ok: true, status: 200, json: async () => ({}) };
      statusPosts += 1;
      return statusPosts === 1 ? refusal({ code: "open_line_comments", openCount: 1 }) : ok();
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<ArtifactStatusActions artifact={a} />);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Ship it once the retry path is covered" } });
    await act(async () => { screen.getByRole("button", { name: "Approve with note" }).click(); });
    const commentPosts = () => fetchMock.mock.calls.filter(([u]) => String(u).includes("/api/comments"));
    expect(commentPosts()).toHaveLength(1);

    await act(async () => { screen.getByRole("button", { name: /Approve anyway/ }).click(); });
    expect(commentPosts()).toHaveLength(1);
    expect(statusBodies()).toHaveLength(2);
    expect(statusBodies()[1]).toMatchObject({ status: "approved", acknowledgeOpenComments: true });
    expect(statusBodies()[1]!.feedback).toBeUndefined();
  });

  // #792 — the PlanArtifact render paths the footer tests above don't reach.
  it("Approve with modifications: an open_line_comments refusal shows the note, and Approve anyway resends with the acknowledgement", async () => {
    const a = plan();
    useArtifactStore.setState({ artifacts: [a] });
    let statusPosts = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (!String(url).includes("/status")) return ok();
      statusPosts += 1;
      return statusPosts === 1 ? refusal({ code: "open_line_comments", openCount: 1 }) : ok();
    }));
    render(<PlanArtifact artifact={a} />);
    fireEvent.click(screen.getByRole("button", { name: "Step 1 — included; click to skip" }));
    await act(async () => { screen.getByRole("button", { name: "Approve with modifications" }).click(); });

    const feedback = "Plan approved with modifications: accepted steps [], removed steps [0]";
    expect(statusBodies()).toHaveLength(1);
    expect(statusBodies()[0]).toMatchObject({ status: "approved", reviewedRevision: a.updatedAt, feedback });
    expect(statusBodies()[0]!.acknowledgeOpenComments).toBeUndefined();
    expect(useArtifactStore.getState().artifacts[0]!.status).toBe("draft");
    expect(screen.getByTestId("approve-refusal-open-comments")).toHaveTextContent(/1 comment on this plan is unanswered/);
    expect(useToastStore.getState().toasts).toEqual([]);

    await act(async () => { screen.getByRole("button", { name: "Approve anyway — 1 comment unanswered" }).click(); });
    expect(statusBodies()).toHaveLength(2);
    expect(statusBodies()[1]).toMatchObject({
      status: "approved", acknowledgeOpenComments: true, reviewedRevision: a.updatedAt, feedback,
    });
    expect(screen.queryByTestId("approve-refusal-open-comments")).toBeNull();
  });

  it.each(["plain", "modified"] as const)("a live revision retires the refusal note (%s approve)", async (path) => {
    const a = plan();
    useArtifactStore.setState({ artifacts: [a] });
    vi.stubGlobal("fetch", vi.fn(async (url: string) =>
      String(url).includes("/status") ? refusal({ code: "open_line_comments", openCount: 1 }) : ok()));
    const { rerender } = render(<PlanArtifact artifact={a} />);
    if (path === "modified") {
      fireEvent.click(screen.getByRole("button", { name: "Step 1 — included; click to skip" }));
    }
    await act(async () => {
      screen.getByRole("button", { name: path === "modified" ? "Approve with modifications" : "Approve" }).click();
    });
    expect(screen.getByTestId("approve-refusal-open-comments")).toBeInTheDocument();

    // A WS revision lands while the note is open: it answered the old revision.
    const revised = plan({ updatedAt: "2026-12-03T10:07:00.000Z" });
    act(() => { useArtifactStore.getState().replaceArtifact(revised); });
    rerender(<PlanArtifact artifact={revised} />);
    expect(screen.queryByTestId("approve-refusal-open-comments")).toBeNull();
    expect(screen.queryByRole("button", { name: /Approve anyway/ })).toBeNull();
    expect(statusBodies()).toHaveLength(1);
  });
});

describe("#792 — a refusal during the auto_confidence countdown", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  const flush = async () => { for (let i = 0; i < 10; i++) await act(async () => { await Promise.resolve(); }); };
  const tick = async (n: number) => {
    for (let i = 0; i < n; i++) act(() => { vi.advanceTimersByTime(1000); });
    await flush();
  };

  it("surfaces the note and never acknowledges on the human's behalf", async () => {
    useConnectionStore.setState({ autonomyLevel: "balanced", sessionId: "s1" });
    const a = plan({
      content: { confidence: "high", steps: [{ description: "Fill the cache", reasoning: "r", skelId: "1", status: "pending" }] } as Artifact["content"],
    });
    useArtifactStore.setState({ artifacts: [a] });
    vi.stubGlobal("fetch", vi.fn(async (url: string) =>
      String(url).includes("/status") ? refusal({ code: "open_line_comments", openCount: 1 }) : ok()));
    render(<PlanArtifact artifact={a} />);
    expect(screen.getByText(/auto-approve in/i)).toBeInTheDocument();

    await tick(11);
    expect(statusBodies()).toHaveLength(1);
    expect(statusBodies()[0]).toMatchObject({ status: "approved", reason: "auto_confidence", reviewedRevision: a.updatedAt });
    expect(statusBodies()[0]!.acknowledgeOpenComments).toBeUndefined();
    expect(useArtifactStore.getState().artifacts[0]!.status).toBe("draft");
    expect(screen.getByTestId("approve-refusal-open-comments")).toBeInTheDocument();
    expect(useToastStore.getState().toasts).toEqual([]);
    // The refused countdown is disarmed, and nothing resends by itself.
    expect(screen.queryByText(/auto-approve in/i)).toBeNull();
    await tick(30);
    expect(statusBodies()).toHaveLength(1);
    expect(screen.getByTestId("approve-refusal-open-comments")).toBeInTheDocument();
  });
});
