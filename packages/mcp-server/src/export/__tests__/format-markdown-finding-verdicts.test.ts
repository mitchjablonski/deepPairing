import { describe, expect, it } from "vitest";
import type { Artifact, Comment, Finding } from "@deeppairing/shared";
import { formatSessionMarkdown } from "../format-markdown.js";

const sessionId = "session_review";
const createdAt = "2026-01-01T00:00:00.000Z";
const rejected = {
  category: "Correctness",
  title: "Keep the redundant retry",
  detail: "Retry the write when the caller disconnects.",
  significance: "high",
  evidence: [{ filePath: "src/writer.ts", lineStart: 5, snippet: "retry()", explanation: "Catch path" }],
} satisfies Finding;
const other = {
  category: "Correctness",
  title: "Check the result",
  detail: "Report failures to the caller.",
  significance: "medium",
  evidence: "The write call can fail.",
} satisfies Finding;

function research(id: string, findings: Finding[], overrides: Partial<Artifact> = {}): Artifact {
  return {
    id, sessionId, type: "research", version: 1, parentId: null, title: "Writer review",
    status: "approved", content: { summary: "Inspect write handling.", findings },
    agentReasoning: null, createdAt, updatedAt: createdAt,
    ...overrides,
  };
}

function verdict(artifact: Artifact, findingIndex: number, overrides: Partial<Comment> = {}): Comment {
  return {
    id: "rejection", sessionId, parentCommentId: null, author: "human",
    target: { artifactId: artifact.id, sectionId: "verdict", findingIndex },
    content: "Rejected: callers already retry.",
    acknowledged: true, createdAt: "2026-01-01T00:00:01.000Z",
    ...overrides,
  };
}

const state = (artifacts: Artifact[], comments: Comment[]) => ({
  sessionId, artifacts, comments, decisions: [], planReviews: [],
});

function versions(findings: Finding[]) {
  const previous = research("v1", [rejected, other], { status: "superseded" });
  const current = research("v2", findings, { parentId: previous.id, version: 2 });
  return { previous, current };
}

describe.each(["adr", "pr-comments"] as const)("%s finding verdicts", (format) => {
  it("omits a rejected finding but preserves its history in the full export", () => {
    const artifact = research("v1", [rejected, other]);
    const snapshot = state([artifact], [verdict(artifact, 0)]);
    const markdown = formatSessionMarkdown(snapshot, format);
    expect(markdown).not.toContain(rejected.title);
    expect(markdown).not.toContain(rejected.detail);
    expect(markdown).toContain(other.title);
    expect(formatSessionMarkdown(snapshot, "full")).toContain(rejected.title);
  });

  it("matches a reordered finding with scalar evidence to its earlier verdict", () => {
    const { previous, current } = versions([other, rejected]);
    const markdown = formatSessionMarkdown(state([previous, current], [verdict(previous, 1)]), format);
    expect(markdown).not.toContain(other.title);
    expect(markdown).toContain(rejected.title);
  });

  it.each([sessionId, undefined])("carries a legacy rejection with comment owner %s", (owner) => {
    const { previous, current } = versions([other, rejected]);
    const legacy = { ...previous, sessionId: undefined } as unknown as Artifact;
    const rejection = { ...verdict(legacy, 0), sessionId: owner } as unknown as Comment;
    const markdown = formatSessionMarkdown(state([legacy, current], [rejection]), format);
    expect(markdown).not.toContain(rejected.title);
    expect(markdown).toContain(other.title);
    expect(legacy.sessionId).toBeUndefined();
    expect(rejection.sessionId).toBe(owner);
  });

  it("does not let a foreign human verdict on an ownerless parent suppress a local finding", () => {
    const { previous, current } = versions([other, rejected]);
    const legacy = { ...previous, sessionId: undefined } as unknown as Artifact;
    const rejection = verdict(legacy, 0, { sessionId: "another-session" });
    const markdown = formatSessionMarkdown(state([legacy, current], [rejection]), format);
    expect(markdown).toContain(rejected.title);
    expect(markdown).toContain(other.title);
    expect(rejection.sessionId).toBe("another-session");
  });

  it("does not carry a foreign rejection through a legacy bridge", () => {
    const { previous, current } = versions([other, rejected]);
    const foreign = { ...previous, id: "foreign", sessionId: "another-session" };
    const bridge = { ...previous, parentId: foreign.id, sessionId: undefined } as unknown as Artifact;
    const markdown = formatSessionMarkdown(
      state([foreign, bridge, current], [verdict(foreign, 0, { sessionId: foreign.sessionId })]), format,
    );
    expect(markdown).toContain(rejected.title);
    expect(markdown).toContain(other.title);
  });

  it("keeps the finding when its substance changes", () => {
    const revised = { ...rejected, detail: "Retry the write once when the connection times out." };
    const { previous, current } = versions([other, revised]);
    const markdown = formatSessionMarkdown(state([previous, current], [verdict(previous, 0)]), format);
    expect(markdown).toContain(revised.detail);
    expect(markdown).not.toContain(rejected.detail);
  });

  it("keeps both findings when an earlier verdict has two identical matches", () => {
    const { previous, current } = versions([rejected, other, { ...rejected }]);
    const markdown = formatSessionMarkdown(state([previous, current], [verdict(previous, 0)]), format);
    expect(markdown.split(rejected.title).length - 1).toBe(2);
  });

  it("includes a reordered finding after a later human approval", () => {
    const { previous, current } = versions([other, rejected]);
    const approval = verdict(current, 1, {
      id: "approval", content: "Approved", createdAt: "2026-01-01T00:00:02.000Z",
    });
    const snapshot = state([previous, current], [approval, verdict(previous, 0)]);
    expect(formatSessionMarkdown(snapshot, format)).toContain(rejected.title);
  });

  it("does not let a reply or ordinary prose override the reviewer", () => {
    const artifact = research("v1", [rejected, other]);
    const snapshot = state([artifact], [
      verdict(artifact, 0),
      verdict(artifact, 0, { id: "reply", parentCommentId: "rejection", content: "Approved: the other fix" }),
      verdict(artifact, 0, { id: "note", content: "Approved by whom?" }),
    ]);
    expect(formatSessionMarkdown(snapshot, format)).not.toContain(rejected.title);
  });

  it("ignores ordinary comments and agent notes even when they use verdict language", () => {
    const artifact = research("v1", [rejected]);
    const note = verdict(artifact, 0, { target: { artifactId: artifact.id, findingIndex: 0 } });
    const agentNote = verdict(artifact, 0, { id: "agent-note", author: "agent" });
    expect(formatSessionMarkdown(state([artifact], [note, agentNote]), format)).toContain(rejected.title);
  });

  it("does not promote a verdict on an excerpt or line to a verdict on its finding", () => {
    const artifact = research("v1", [rejected]);
    const root = verdict(artifact, 0);
    const notes = [
      { ...root, target: { ...root.target, evidenceIndex: 0 } },
      { ...root, id: "line", target: { ...root.target, lineStart: 5 } },
    ];
    expect(formatSessionMarkdown(state([artifact], notes), format)).toContain(rejected.title);
  });

  it("ignores a verdict on a separate artifact containing the same finding", () => {
    const previous = research("unrelated", [rejected], { status: "obsolete" });
    const current = research("v1", [rejected]);
    expect(formatSessionMarkdown(state([previous, current], [verdict(previous, 0)]), format))
      .toContain(rejected.title);
  });
});
