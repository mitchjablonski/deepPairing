import { describe, it, expect, beforeEach, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ResumeQuestionsBanner } from "../ResumeQuestionsBanner";
import { useArtifactStore } from "../../stores/artifact";
import { useConnectionStore } from "../../stores/connection";

function seedQuestion(artifactId = "art_1", partial: any = {}): void {
  useArtifactStore.setState((s: any) => ({
    comments: {
      ...s.comments,
      [artifactId]: [
        ...(s.comments[artifactId] ?? []),
        {
          id: `q_${Math.random().toString(36).slice(2, 8)}`,
          sessionId: "s1",
          target: { artifactId },
          author: "human",
          content: "why cookies not JWT?",
          intent: "question",
          acknowledged: false,
          createdAt: new Date().toISOString(),
          ...partial,
        },
      ],
    },
  }));
}

beforeEach(() => {
  useArtifactStore.getState().reset();
  useConnectionStore.setState({ connected: true, sessionId: "s1", activeSessions: [] });
});

describe("#192 — ResumeQuestionsBanner (questions waiting for Claude)", () => {
  it("renders when connected, an unanswered question exists, and no agent is live", () => {
    seedQuestion("art_1");
    render(<ResumeQuestionsBanner />);
    expect(screen.getByText(/1 question waiting for claude/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /copy resume prompt/i })).toBeInTheDocument();
  });

  it("stays hidden while an agent session is live (agent's turn — it'll answer)", () => {
    useConnectionStore.setState({ connected: true, activeSessions: [{ sessionId: "s1", live: true }] } as any);
    seedQuestion("art_1");
    const { container } = render(<ResumeQuestionsBanner />);
    expect(container).toBeEmptyDOMElement();
  });

  it("stays hidden when there are no unanswered questions", () => {
    seedQuestion("art_1", { answeredByCommentId: "x" });
    const { container } = render(<ResumeQuestionsBanner />);
    expect(container).toBeEmptyDOMElement();
  });

  it("stays hidden when disconnected (the DisconnectBanner covers that state)", () => {
    useConnectionStore.setState({ connected: false, activeSessions: [] } as any);
    seedQuestion("art_1");
    const { container } = render(<ResumeQuestionsBanner />);
    expect(container).toBeEmptyDOMElement();
  });

  it("copy button writes a paste-able resume prompt to the clipboard and confirms success", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    seedQuestion("art_1");
    render(<ResumeQuestionsBanner />);
    await userEvent.click(screen.getByRole("button", { name: /copy resume prompt/i }));
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText.mock.calls[0]![0]).toMatch(/check_feedback/);
    expect(writeText.mock.calls[0]![0]).toMatch(/answer_question/);
    expect(await screen.findByRole("button", { name: /copied/i })).toBeInTheDocument();
  });

  it("counts sibling artifact questions but copies only the exited bound session's questions", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    useConnectionStore.setState({ activeSessions: [{ sessionId: "s1", live: false }, { sessionId: "s2", live: true }] } as any);
    seedQuestion("__session__", { acknowledged: true, content: "Private question from this session" });
    seedQuestion("sibling_artifact", { sessionId: "s2" });
    render(<ResumeQuestionsBanner />);
    expect(screen.getByText("2 questions waiting for Claude")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /copy resume prompt/i }));
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining("1 question that is still unanswered in this session"));
    expect(writeText.mock.calls[0]![0]).toContain("Ask me to restate any question you cannot find");
    expect(writeText.mock.calls[0]![0]).not.toContain("Private question from this session");
  });

  it("keeps the browsing count when the tab has no session to resume", () => {
    useConnectionStore.setState({ sessionId: null });
    seedQuestion("art_1");
    render(<ResumeQuestionsBanner />);
    expect(screen.getByText("1 question waiting for Claude")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /copy resume prompt/i })).not.toBeInTheDocument();
  });

  // Fix 3 — in the VS Code webview navigator.clipboard is undefined; the button
  // must NOT lie with "Copied ✓", and the count/jump must keep working.
  it("does NOT claim 'Copied ✓' when the clipboard API is unavailable (VS Code webview)", async () => {
    Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
    seedQuestion("art_1");
    render(<ResumeQuestionsBanner />);
    // The count is still shown (the strip still surfaces the queue).
    expect(screen.getByText(/1 question waiting for claude/i)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /copy resume prompt/i }));
    expect(screen.queryByRole("button", { name: /copied/i })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /copy resume prompt/i })).toBeInTheDocument();
  });
});
