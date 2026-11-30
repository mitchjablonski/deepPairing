import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ReplayScrubber } from "../ReplayScrubber";
import { useReplayStore, replayRehydrateSettled } from "../../stores/replay";
import type { Artifact } from "@deeppairing/shared";
import { useConnectionStore } from "../../stores/connection";
import { useToastStore } from "../../stores/toast";

function artifact(id: string, createdAt: string): Artifact {
  return {
    id,
    sessionId: "s1",
    type: "research",
    version: 1,
    parentId: null,
    title: `Artifact ${id}`,
    status: "draft",
    content: {},
    agentReasoning: null,
    createdAt,
    updatedAt: createdAt,
  };
}

const state = {
  artifacts: [
    artifact("a1", "2026-04-17T10:00:00.000Z"),
    artifact("a2", "2026-04-17T10:05:00.000Z"),
    artifact("a3", "2026-04-17T10:10:00.000Z"),
  ],
};

beforeEach(async () => {
  useReplayStore.getState().exitReplay();
  await replayRehydrateSettled();
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({ annotations: [] }),
  }));
  await useReplayStore.getState().enterReplay("session_abc", state);
});

describe("ReplayScrubber", () => {
  it("does not render when replay is inactive", async () => {
    useReplayStore.getState().exitReplay();
    await replayRehydrateSettled();
    const { container } = render(<ReplayScrubber />);
    expect(container).toBeEmptyDOMElement();
  });

  it("shows events count and mode label", () => {
    render(<ReplayScrubber />);
    expect(screen.getByText(/Replay mode/i)).toBeInTheDocument();
    expect(screen.getByText(/1 \/ 3 events/i)).toBeInTheDocument();
  });

  it("Step forward advances the cursor", async () => {
    render(<ReplayScrubber />);
    const before = useReplayStore.getState().cursor;
    await userEvent.click(screen.getByRole("button", { name: /Step forward/i }));
    expect(useReplayStore.getState().cursor).not.toBe(before);
  });

  it("Step backward after advancing returns toward the start", async () => {
    render(<ReplayScrubber />);
    await userEvent.click(screen.getByRole("button", { name: /Step forward/i }));
    await userEvent.click(screen.getByRole("button", { name: /Step forward/i }));
    const forward = useReplayStore.getState().cursor;
    await userEvent.click(screen.getByRole("button", { name: /Step backward/i }));
    expect(useReplayStore.getState().cursor < forward).toBe(true);
  });

  it("Play toggles to Pause and sets playing=true", async () => {
    render(<ReplayScrubber />);
    await userEvent.click(screen.getByRole("button", { name: /^▶ Play$/ }));
    expect(useReplayStore.getState().playing).toBe(true);
    expect(screen.getByRole("button", { name: /Pause/i })).toBeInTheDocument();
    // Pause for cleanup so the interval timer doesn't keep firing
    await userEvent.click(screen.getByRole("button", { name: /Pause/i }));
  });

  it("Speed selector updates the speed state", async () => {
    render(<ReplayScrubber />);
    await userEvent.click(screen.getByRole("button", { name: /^16x$/ }));
    expect(useReplayStore.getState().speed).toBe(16);
  });

  it("Exit button clears replay mode", async () => {
    render(<ReplayScrubber />);
    await userEvent.click(screen.getByRole("button", { name: /^Exit$/ }));
    expect(useReplayStore.getState().active).toBe(false);
  });

  it("note button + input saves an annotation via POST", async () => {
    render(<ReplayScrubber />);
    await userEvent.click(screen.getByRole("button", { name: /^note$/i }));
    const input = screen.getByPlaceholderText(/Note to future-you/i);
    await userEvent.type(input, "push back on perf framing");
    await userEvent.click(screen.getByRole("button", { name: /^Save$/ }));

    await waitFor(() => {
      const calls = (fetch as any).mock.calls;
      const annCall = calls.find((c: any) =>
        c[0].includes("/api/sessions/session_abc/annotations") && c[1]?.method === "POST",
      );
      expect(annCall).toBeDefined();
      const body = JSON.parse(annCall[1].body);
      expect(body.note).toBe("push back on perf framing");
      expect(body.targetEventId).toBeTruthy();
    });
  });

  describe("#711 — note mutations honour the daemon's answer and an ended review", () => {
    function seedNote() {
      const { events, cursor } = useReplayStore.getState();
      const atCursor = [...events].reverse().find((e) => e.at <= cursor)!;
      useReplayStore.setState({ annotations: [{
        id: "ann_1", sessionId: "session_abc", targetEventId: atCursor.id, note: "keep me", createdAt: "2026-04-17T10:00:00.000Z",
      }] });
    }
    const refused = () => vi.fn().mockResolvedValue(new Response(
      JSON.stringify({ error: "This standalone review has ended.", code: "session_ended" }),
      { status: 409, headers: { "Content-Type": "application/json" } },
    ));

    afterEach(() => {
      useConnectionStore.setState({ reviewEnded: null, sessionId: null } as never);
      useToastStore.getState().dismissAll();
    });

    it("a refused Delete (409) keeps the note and toasts", async () => {
      seedNote();
      vi.stubGlobal("fetch", refused());
      render(<ReplayScrubber />);
      expect(screen.getByText("keep me")).toBeInTheDocument();
      await userEvent.click(screen.getByRole("button", { name: "✕" }));
      await waitFor(() => expect(useToastStore.getState().toasts).toHaveLength(1));
      expect(useToastStore.getState().toasts[0]).toMatchObject({ kind: "error", title: "Couldn't delete the note" });
      expect(useToastStore.getState().toasts[0]!.body).toMatch(/has ended/);
      expect(screen.getByText("keep me")).toBeInTheDocument();
      expect(useReplayStore.getState().annotations.map((a) => a.id)).toEqual(["ann_1"]);
    });

    it("a refused save (409) keeps the typed note open and toasts", async () => {
      render(<ReplayScrubber />);
      await userEvent.click(screen.getByRole("button", { name: /^note$/i }));
      vi.stubGlobal("fetch", refused());
      await userEvent.type(screen.getByPlaceholderText(/Note to future-you/i), "still here");
      await userEvent.click(screen.getByRole("button", { name: /^Save$/ }));
      await waitFor(() => expect(useToastStore.getState().toasts).toHaveLength(1));
      expect(useToastStore.getState().toasts[0]).toMatchObject({ title: "Couldn't save the note" });
      expect(screen.getByPlaceholderText(/Note to future-you/i)).toHaveValue("still here");
      expect(useReplayStore.getState().annotations).toEqual([]);
    });

    it("a 2xx Delete removes the note", async () => {
      seedNote();
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ deleted: true }), { status: 200 })));
      render(<ReplayScrubber />);
      await userEvent.click(screen.getByRole("button", { name: "✕" }));
      await waitFor(() => expect(screen.queryByText("keep me")).not.toBeInTheDocument());
      expect(useToastStore.getState().toasts).toHaveLength(0);
    });

    it("hides note controls once the bound review has ended, while replay still renders", () => {
      seedNote();
      useConnectionStore.setState({ sessionId: "session_abc", reviewEnded: { endedAt: "2026-11-28T10:00:00.000Z", code: "session_ended" } } as never);
      render(<ReplayScrubber />);
      expect(screen.getByText(/Replay mode/i)).toBeInTheDocument();
      expect(screen.getByRole("button", { name: /Step forward/i })).toBeInTheDocument();
      expect(screen.getByText("keep me")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /^note$/i })).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "✕" })).not.toBeInTheDocument();
    });

    it("keeps note controls for a replayed session other than the ended one", () => {
      seedNote();
      useConnectionStore.setState({ sessionId: "other_session", reviewEnded: { endedAt: "2026-11-28T10:00:00.000Z", code: "session_ended" } } as never);
      render(<ReplayScrubber />);
      expect(screen.getByRole("button", { name: /^note$/i })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "✕" })).toBeInTheDocument();
    });
  });
});
