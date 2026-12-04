// #686 P2d — a skeleton plan approve the daemon refuses is shown in place:
// open line comments offer a separate "Approve anyway" second step that
// resends with the acknowledgement; a stale view swaps in the current plan.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { Artifact } from "@deeppairing/shared";
import { ArtifactStatusActions } from "../ArtifactStatusActions";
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
});
