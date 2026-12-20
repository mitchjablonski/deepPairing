import { describe, it, expect } from "vitest";
import type { Artifact, Comment } from "@deeppairing/shared";
import { formatSessionHtml } from "../format-html.js";
import { formatSessionMarkdown } from "../format-markdown.js";

const at = (h: number) => `2026-08-10T0${h}:00:00.000Z`;
const page = (id: string, version: number, status: string, parentId: string | null) =>
  ({ id, sessionId: "s", type: "page", version, parentId, title: "PR review", status, agentReasoning: null,
    createdAt: at(version), updatedAt: at(version), content: { title: "PR review", html: "<p>x</p>" } }) as unknown as Artifact;
const comment = (id: string, author: string, content: string, target: Record<string, unknown>, parentCommentId: string | null = null) =>
  ({ id, sessionId: "s", author, intent: "comment", content, createdAt: at(4), acknowledged: true, parentCommentId, target }) as unknown as Comment;

const state = {
  sessionId: "s",
  artifacts: [page("p1", 1, "superseded", null), page("p2", 2, "approved", "p1"), page("other", 1, "approved", null)],
  comments: [
    comment("c1", "human", "Yes, drop it", { artifactId: "p1", htmlAnchor: { kind: "element", locator: "#q1", quote: "Should we keep\n  the <Redis> cache?" } }),
    comment("c2", "agent", "Dropped", { artifactId: "p1" }, "c1"),
    comment("c3", "human", "Why 5s?", { artifactId: "p2", htmlAnchor: { kind: "cell", locator: "td", quote: "", table: { row: "Timeout", col: "Value" } } }),
    comment("c4", "human", "Dead link", { artifactId: "p2", htmlAnchor: { kind: "link", locator: "a", quote: "", href: "https://example.com/doc" } }),
  ],
  decisions: [],
  planReviews: [],
} as unknown as Parameters<typeof formatSessionMarkdown>[0];

describe("exports keep the conversation on a page", () => {
  it("full markdown lists answers with their questions, from every version", () => {
    const md = formatSessionMarkdown(state, "full");
    expect(md).toContain('- *human* on "Should we keep the <Redis> cache?" (v1): Yes, drop it');
    expect(md).toContain("- *agent* (v1): Dropped");
    expect(md).toContain("- *human* on Timeout / Value: Why 5s?");
    expect(md).toContain("- *human* on https://example.com/doc: Dead link");
    expect(md.match(/\*\*Comments:\*\*/g)).toHaveLength(1);
  });

  it("replay and HTML say what was answered, escaped in HTML", () => {
    expect(formatSessionMarkdown(state, "replay")).toContain('You on "Should we keep the <Redis> cache?": Yes, drop it');
    const html = formatSessionHtml(state as unknown as Parameters<typeof formatSessionHtml>[0]);
    expect(html).toContain("Should we keep the &lt;Redis&gt; cache?");
    expect(html).not.toContain("<Redis>");
  });
});
