import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Artifact, Comment } from "@deeppairing/shared";
import { ResearchArtifact } from "../ResearchArtifact";
import { useArtifactStore } from "../../../stores/artifact";
import { useToastStore } from "../../../stores/toast";

const createdAt = "2026-09-07T12:00:00.000Z";
const artifact: Artifact = {
  id: "research",
  sessionId: "s",
  type: "research",
  version: 1,
  parentId: null,
  title: "Findings",
  status: "approved",
  createdAt,
  updatedAt: createdAt,
  agentReasoning: null,
  content: {
    summary: "Review the writer.",
    findings: ["First", "Second", "Third"].map((title) => ({ category: "Correctness", title, detail: title, significance: "high" })),
  },
};

function verdict(id: string, content: string, at = createdAt): Comment {
  return {
    id,
    sessionId: artifact.sessionId,
    target: { artifactId: artifact.id, sectionId: "verdict", findingIndex: 0 },
    parentCommentId: null,
    author: "human",
    content,
    acknowledged: false,
    createdAt: at,
  };
}

function delayedResponses(...responses: Array<Promise<Response> | Response>) {
  const post = vi.fn<(init?: RequestInit) => Promise<Response>>();
  for (const response of responses) post.mockImplementationOnce(() => Promise.resolve(response));
  vi.stubGlobal("fetch", (input: RequestInfo, init?: RequestInit) =>
    String(input).endsWith("/api/comments") && init?.method === "POST"
      ? post(init)
      : Promise.resolve(Response.json({})),
  );
  return post;
}

function deferredResponse() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>((done) => { resolve = done; });
  return { promise, resolve };
}

beforeEach(() => {
  const store = useArtifactStore.getState();
  store.reset();
  store.addArtifact(artifact);
});

afterEach(() => {
  vi.unstubAllGlobals();
  useToastStore.getState().dismissAll();
});

describe("finding verdict save state", () => {
  it("counts a delayed approval only after the server confirms the comment", async () => {
    const response = deferredResponse();
    const post = delayedResponses(response.promise);
    const user = userEvent.setup();
    render(<ResearchArtifact artifact={artifact} />);
    const approval = screen.getByRole("button", { name: "Approve finding 1" });

    await user.click(approval);
    expect(post).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Saving verdict…")).toHaveAttribute("role", "status");
    expect(approval).toBeDisabled();
    expect(approval).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByText("Reviewed 0 / 3")).toBeInTheDocument();

    await act(async () => response.resolve(Response.json({ comment: verdict("approved", "Approved — finding #1") })));
    expect(screen.queryByText("Saving verdict…")).not.toBeInTheDocument();
    expect(approval).toBeEnabled();
    expect(approval).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText("Reviewed 1 / 3")).toBeInTheDocument();
  });

  it("keeps the previous verdict and reason after a busy write, then saves on retry", async () => {
    const response = deferredResponse();
    const confirmed = verdict("rejected", "Rejected: This was already fixed.", "2026-09-07T12:00:01.000Z");
    const post = delayedResponses(response.promise, Response.json({ comment: confirmed }));
    // A real historical ID can share the prefix used for provisional comments.
    useArtifactStore.getState().addComment(verdict("local_previous_verdict", "Approved"));
    const user = userEvent.setup();
    render(<ResearchArtifact artifact={artifact} />);
    const approval = screen.getByRole("button", { name: "Approve finding 1" });
    const rejection = screen.getByRole("button", { name: "Reject finding 1" });
    await user.click(rejection);
    const reason = screen.getByRole("textbox");
    await user.type(reason, "This was already fixed.");
    const submit = screen.getByRole("button", { name: "Reject" });
    await user.click(submit);

    expect(screen.getByText("Saving verdict…")).toBeInTheDocument();
    expect(submit).toBeDisabled();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
    expect(reason).toHaveAttribute("readonly");
    fireEvent.keyDown(reason, { key: "Escape" });
    expect(reason).toHaveValue("This was already fixed.");
    expect(approval).toHaveAttribute("aria-pressed", "true");
    expect(rejection).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByText("Reviewed 1 / 3")).toBeInTheDocument();

    const retryMessage = "The session is busy. Retry in a moment.";
    await act(async () => response.resolve(Response.json({ code: "lock_busy", message: retryMessage }, { status: 503 })));
    await waitFor(() => expect(submit).toBeEnabled());
    expect(reason).not.toHaveAttribute("readonly");
    expect(reason).toHaveValue("This was already fixed.");
    expect(useToastStore.getState().toasts).toContainEqual(expect.objectContaining({ body: retryMessage }));
    expect(approval).toHaveAttribute("aria-pressed", "true");
    expect(rejection).toHaveAttribute("aria-pressed", "false");

    await user.click(submit);
    await waitFor(() => expect(rejection).toHaveAttribute("aria-pressed", "true"));
    expect(post).toHaveBeenCalledTimes(2);
    expect(post.mock.calls[1]?.[0]?.body).toBe(post.mock.calls[0]?.[0]?.body);
    expect(screen.queryByText("Saving verdict…")).not.toBeInTheDocument();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
  });
});
