import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { act, render, screen, fireEvent, within } from "@testing-library/react";
import App from "../../App";
import { useArtifactStore } from "../../stores/artifact";
import { useConnectionStore } from "../../stores/connection";
import { WAITING_TONE } from "../../lib/waitingTone";
import { openWaitingTarget } from "../ResumeQuestionsBanner";

/**
 * #430 PR 1c (design §5, §2.7 item 2) — ONE unanswered-question count: the
 * Comment-threads button's. The header pill's duplicate ❓ badge is gone; the
 * button keeps the old badge's jump by opening the rail on its Unanswered
 * filter, and it survives the pill returning null (e.g. disconnected).
 */
const art = (id: string) => ({
  id, sessionId: "s1", type: "research", version: 1, parentId: null, title: id, status: "approved",
  content: {}, agentReasoning: null, createdAt: "2026-07-01T00:00:00.000Z", updatedAt: "2026-07-01T00:00:00.000Z",
}) as any;
const question = (id: string, over: Record<string, unknown> = {}) => ({
  id, sessionId: "s1", target: { artifactId: "a1" }, parentCommentId: null, author: "human",
  content: `q ${id}`, acknowledged: false, createdAt: "2026-07-01T00:01:00.000Z", intent: "question", ...over,
}) as any;

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn().mockImplementation(() =>
    Promise.resolve(new Response(JSON.stringify({ sessions: [] }), { status: 200, headers: { "Content-Type": "application/json" } })),
  ));
  useArtifactStore.getState().reset();
  useArtifactStore.setState({ artifacts: [art("a1")], selectedArtifactId: "a1", comments: { a1: [question("q1"), question("q2")] } });
});
afterEach(() => vi.unstubAllGlobals());

describe("#430 PR 1c — the one unanswered-question count", () => {
  it("lives on the Comment-threads button (waiting token), and the header pill has no ❓ duplicate", () => {
    useConnectionStore.setState({ connected: true, hydrated: true } as any);
    render(<App />);
    const btn = screen.getByRole("button", { name: /Open comment threads rail — 2 unanswered questions/ });
    const count = btn.querySelector("span[class*='rounded-full']")!;
    expect(count.textContent).toBe("2");
    expect(count.className).toContain(WAITING_TONE.dot);
    // The old header ❓ badge ("❓ 2 questions waiting") is gone.
    expect(screen.queryByText("❓")).not.toBeInTheDocument();
  });

  it("opens the rail on its Unanswered filter — each question is one click from its artifact", () => {
    useConnectionStore.setState({ connected: true, hydrated: true } as any);
    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: /Open comment threads rail — 2 unanswered/ }));
    const rail = within(screen.getByRole("dialog"));
    const unansweredPill = rail.getByRole("button", { name: /^Unanswered/ });
    expect(unansweredPill.className).toContain("bg-accent-blue-dim");
    expect(rail.getByText("q q1")).toBeInTheDocument();
  });

  it("reapplies an explicit Unanswered action to the open rail without losing a visible reply draft", () => {
    const target = { artifactId: "__session__" };
    useArtifactStore.setState({ comments: {
      __session__: [
        question("agent", { target, author: "agent", intent: undefined }),
        question("waiting", { target, parentCommentId: "agent", createdAt: "2026-07-01T00:02:00.000Z" }),
      ],
      a1: [question("note", { intent: undefined })],
    } });
    useConnectionStore.setState({ connected: true, hydrated: true, sessionId: "s1" });
    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: /Open comment threads rail — 1 unanswered question$/ }));
    const rail = within(screen.getByRole("dialog", { name: "Comment threads" }));
    const all = rail.getByRole("button", { name: /^All/ });
    const unanswered = rail.getByRole("button", { name: /^Unanswered/ });

    fireEvent.click(all);
    fireEvent.click(rail.getByRole("button", { name: "Reply in this thread" }));
    fireEvent.change(rail.getByRole("textbox"), { target: { value: "Keep this draft" } });
    act(() => useArtifactStore.getState().addComment(question("new note", { intent: undefined })));
    expect(all).toHaveAttribute("aria-pressed", "true");
    expect(rail.getByText("q new note")).toBeVisible();

    const reopenUnanswered = () => act(() => openWaitingTarget(target.artifactId, useArtifactStore.getState().openArtifact));
    reopenUnanswered();
    expect(unanswered).toHaveAttribute("aria-pressed", "true");
    expect(rail.queryByText("q note")).toBeNull();
    expect(rail.getByRole("textbox")).toHaveValue("Keep this draft");

    fireEvent.click(all);
    expect(all).toHaveAttribute("aria-pressed", "true");
    reopenUnanswered();
    expect(unanswered).toHaveAttribute("aria-pressed", "true");
    expect(rail.getByRole("textbox")).toHaveValue("Keep this draft");
  });

  it("#879 updates the header and rail together when a later page version answers an earlier question", () => {
    const page = { ...art("v1"), type: "page", status: "superseded", content: { html: "<p>Retry</p>" } };
    const revision = { ...page, id: "v2", title: "v2", parentId: page.id, version: 2, status: "draft" };
    const earlier = question("earlier", { target: { artifactId: page.id } });
    const followUp = question("follow-up", {
      target: { artifactId: revision.id }, parentCommentId: earlier.id, intent: "comment",
      createdAt: "2026-07-01T00:02:00.000Z",
    });
    const stillWaiting = question("still waiting", {
      target: { artifactId: revision.id }, createdAt: "2026-07-01T00:03:00.000Z",
    });
    const sibling = { ...art("sibling"), sessionId: "s2" };
    const foreignReply = question("foreign reply", {
      sessionId: sibling.sessionId, target: { artifactId: sibling.id }, parentCommentId: stillWaiting.id,
      author: "agent", intent: undefined, createdAt: "2026-07-01T00:04:00.000Z",
    });
    useArtifactStore.setState({
      artifacts: [page, revision, sibling], selectedArtifactId: revision.id,
      comments: { v1: [earlier], v2: [followUp, stillWaiting], sibling: [foreignReply] },
    });
    useConnectionStore.setState({ connected: true, hydrated: true, sessionId: "s1" });
    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: /Open comment threads rail — 2 unanswered questions/ }));
    const rail = within(screen.getByRole("dialog"));
    expect(rail.getByText("q earlier")).toBeVisible();
    expect(rail.getByText("q still waiting")).toBeVisible();

    act(() => useArtifactStore.getState().addComment(question("answer", {
      target: { artifactId: revision.id }, parentCommentId: followUp.id, author: "agent",
      intent: undefined, createdAt: "2026-07-01T00:05:00.000Z",
    })));

    expect(screen.getByRole("button", { name: /Open comment threads rail — 1 unanswered question$/ })).toBeInTheDocument();
    expect(rail.getByRole("button", { name: /^Unanswered/ })).toHaveTextContent(/Unanswered\s*1/);
    expect(rail.queryByText("q earlier")).toBeNull();
    expect(rail.getByText("q still waiting")).toBeVisible();
    fireEvent.click(rail.getByRole("button", { name: /^All/ }));
    expect(rail.getByText("q earlier")).toBeVisible();
    expect(rail.getByText("q answer")).toBeVisible();
    expect(rail.getAllByText(/awaiting the agent's answer/i)).toHaveLength(1);
  });

  it("#837 keeps the resume banner and rail on the same worker, including when unbound", () => {
    const target = { artifactId: "__session__" };
    useArtifactStore.setState({ comments: { __session__: [
      question("mine", { target }),
      question("other", { sessionId: "s2", target }),
    ] } });
    useConnectionStore.setState({ connected: true, hydrated: true, sessionId: null, activeSessions: [] });
    render(<App />);
    expect(screen.queryByText(/questions? waiting for Claude/)).toBeNull();
    expect(screen.getByRole("button", { name: "Open comment threads rail" })).toBeInTheDocument();

    act(() => useConnectionStore.setState({ sessionId: "s1" }));
    expect(screen.getByRole("button", { name: /Open comment threads rail — 1 unanswered question$/ })).toBeInTheDocument();
    fireEvent.click(screen.getByText("1 question waiting for Claude"));
    const rail = within(screen.getByRole("dialog", { name: "Comment threads" }));
    expect(rail.getByRole("button", { name: /^Unanswered/ })).toHaveAttribute("aria-pressed", "true");
    expect(rail.getByText("q mine")).toBeInTheDocument();
    expect(rail.queryByText("q other")).toBeNull();
    expect(useArtifactStore.getState().selectedArtifactId).toBe("a1");
  });

  it("is still there when the header pill renders nothing (disconnected)", () => {
    useConnectionStore.setState({ connected: false, hydrated: true } as any);
    render(<App />);
    expect(screen.getByRole("button", { name: /Open comment threads rail — 2 unanswered questions/ })).toBeInTheDocument();
  });

  it("case B — Q1 + a human-resolved follow-up Q2: the button counts 1 and the exited-agent resume banner appears", () => {
    useArtifactStore.setState({
      comments: { a1: [question("q1"), question("q2", { parentCommentId: "q1", createdAt: "2026-07-01T00:02:00.000Z", humanResolvedAt: "2026-07-01T00:03:00.000Z" })] },
    });
    useConnectionStore.setState({ connected: true, hydrated: true, sessionId: "s1", activeSessions: [{ sessionId: "s1", live: false }] } as any);
    render(<App />);
    expect(screen.getByRole("button", { name: /Open comment threads rail — 1 unanswered question$/ })).toBeInTheDocument();
    expect(screen.getByText(/1 question waiting for Claude/)).toBeInTheDocument();
  });
});

