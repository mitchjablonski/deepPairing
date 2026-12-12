import { describe, expect, it } from "vitest";
import type { Artifact } from "@deeppairing/shared";
import { projectRemoteReviewSnapshot } from "../remote-review/projection.js";

function artifact(fields: Partial<Artifact> = {}): Artifact {
  return {
    id: "private-artifact-id",
    sessionId: "session-one",
    version: 1,
    parentId: null,
    type: "page",
    status: "draft",
    title: "Review this page",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    content: {},
    agentReasoning: null,
    ...fields,
  };
}

describe("projectRemoteReviewSnapshot", () => {
  it("projects only the authorized session and explicit display fields", () => {
    const page = artifact({
      presentedBy: "private-presenter",
      content: {
        summary: "Review the <header> layout",
        html: "<main>Raw page source</main>",
        attachments: [{ path: "/private/example.svg" }],
      },
    });
    const sibling = artifact({ sessionId: "session-two", title: "Sibling title" });

    expect(projectRemoteReviewSnapshot("session-one", [page, sibling])).toEqual({
      artifacts: [{
        title: "Review this page",
        type: "page",
        status: "draft",
        excerpt: "Review the <header> layout",
      }],
      truncated: false,
    });
  });

  it("handles legacy shapes and extracts only bounded plan descriptions", () => {
    const plan = artifact({
      type: "plan",
      content: {
        steps: [
          { description: "Review input handling", files: ["/private/source"] },
          null,
          { description: "Confirm the expected result", preview: "raw preview" },
          { description: "Fourth step" },
        ],
      },
    });
    const change = artifact({ type: "code_change", content: { summary: "not a supported field" } });

    const snapshot = projectRemoteReviewSnapshot("session-one", [plan, change]);
    expect(snapshot.artifacts.map((row) => row.excerpt)).toEqual([
      "",
      "Review input handling\nConfirm the expected result",
    ]);
  });

  it("reports incomplete snapshots when the newest 96 records exhaust the scan budget", () => {
    const sibling = artifact({ sessionId: "session-two" });
    const recent = Array.from({ length: 95 }, () => sibling);
    const matching = artifact({ title: "Oldest inspected record" });

    const complete = projectRemoteReviewSnapshot("session-one", [matching, ...recent]);
    expect(complete.artifacts.map((row) => row.title)).toEqual(["Oldest inspected record"]);
    expect(complete.truncated).toBe(false);

    expect(projectRemoteReviewSnapshot("session-one", [matching, ...recent, sibling])).toEqual({
      artifacts: [],
      truncated: true,
    });
  });


  it("keeps the latest 24 matching artifacts and bounds escaped JSON", () => {
    const records = Array.from({ length: 28 }, (_, i) => artifact({
      title: `${i}:${"\u0000".repeat(116)}😀${"long".repeat(500)}`,
      content: { summary: "\u0000".repeat(2000) },
    }));
    const snapshot = projectRemoteReviewSnapshot("session-one", records);

    expect(snapshot.truncated).toBe(true);
    expect(snapshot.artifacts).toHaveLength(24);
    expect(snapshot.artifacts[0]?.title.startsWith("27:")).toBe(true);
    expect(snapshot.artifacts[23]?.title.startsWith("4:")).toBe(true);
    expect(snapshot.artifacts[0]?.title).toBe(`27:${"\u0000".repeat(116)}…`);
    expect(snapshot.artifacts[0]?.excerpt).toHaveLength(500);
    expect(Buffer.byteLength(JSON.stringify(snapshot))).toBeLessThan(96 * 1024);
  });
});
