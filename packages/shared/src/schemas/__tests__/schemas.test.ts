import { describe, it, expect } from "vitest";
import {
  AgentEventSchema,
  CreateSessionRequestSchema,
  DecisionRequestSchema,
  DecisionResponseSchema,
  ArtifactSchema,
  CommentSchema,
} from "../../index.js";
import {
  researchScenario,
  textEvent,
  toolCallRead,
  toolResultRead,
  reasoningEvent,
  codeChangeEvent,
} from "../../__fixtures__/events.js";
import {
  sampleDecisionRequest,
  sampleDecisionResponse,
  sampleDecisionRequestEvent,
  sampleFindingsEvent,
} from "../../__fixtures__/decisions.js";
import {
  researchArtifact,
  planArtifact,
  changesetArtifact,
  changesetCrossFileComment,
  debriefArtifact,
  explainerArtifact,
  sampleComment,
  lineComment,
} from "../../__fixtures__/artifacts.js";
import { ChangesetContentSchema, DebriefContentSchema, ExplainerContentSchema, DecisionOptionBaseSchema } from "../content-types.js";

describe("AgentEventSchema", () => {
  it("parses text events", () => {
    const result = AgentEventSchema.parse(textEvent);
    expect(result.type).toBe("text");
  });

  it("parses tool_call events", () => {
    const result = AgentEventSchema.parse(toolCallRead);
    expect(result.type).toBe("tool_call");
    if (result.type === "tool_call") {
      expect(result.tool).toBe("Read");
      expect(result.toolCallId).toBe("tc_001");
    }
  });

  it("parses tool_result events", () => {
    const result = AgentEventSchema.parse(toolResultRead);
    expect(result.type).toBe("tool_result");
    if (result.type === "tool_result") {
      expect(result.duration).toBe(45);
    }
  });

  it("parses reasoning events", () => {
    const result = AgentEventSchema.parse(reasoningEvent);
    expect(result.type).toBe("reasoning");
    if (result.type === "reasoning") {
      expect(result.confidence).toBe("high");
      expect(result.alternativesConsidered).toHaveLength(2);
    }
  });

  it("parses code_change events", () => {
    const result = AgentEventSchema.parse(codeChangeEvent);
    expect(result.type).toBe("code_change");
    if (result.type === "code_change") {
      expect(result.changeType).toBe("modify");
      expect(result.reasoning).toBeDefined();
    }
  });

  it("parses decision_request events", () => {
    const result = AgentEventSchema.parse(sampleDecisionRequestEvent);
    expect(result.type).toBe("decision_request");
    if (result.type === "decision_request") {
      expect(result.options).toHaveLength(3);
    }
  });

  it("parses findings events", () => {
    const result = AgentEventSchema.parse(sampleFindingsEvent);
    expect(result.type).toBe("findings");
    if (result.type === "findings") {
      expect(result.findings).toHaveLength(3);
      expect(result.openQuestions).toHaveLength(2);
    }
  });

  it("parses all events in research scenario", () => {
    for (const event of researchScenario) {
      expect(() => AgentEventSchema.parse(event)).not.toThrow();
    }
  });

  it("rejects invalid event type", () => {
    expect(() =>
      AgentEventSchema.parse({ type: "unknown", data: "bad" }),
    ).toThrow();
  });

  it("rejects tool_call missing required fields", () => {
    expect(() =>
      AgentEventSchema.parse({ type: "tool_call", tool: "Read" }),
    ).toThrow();
  });
});

describe("CreateSessionRequestSchema", () => {
  it("parses valid request", () => {
    const result = CreateSessionRequestSchema.parse({
      prompt: "Explain this codebase",
      cwd: "/home/user/project",
    });
    expect(result.prompt).toBe("Explain this codebase");
  });

  it("rejects empty prompt", () => {
    expect(() =>
      CreateSessionRequestSchema.parse({ prompt: "", cwd: "/tmp" }),
    ).toThrow();
  });

  it("rejects empty cwd", () => {
    expect(() =>
      CreateSessionRequestSchema.parse({ prompt: "test", cwd: "" }),
    ).toThrow();
  });
});

describe("DecisionRequestSchema", () => {
  it("parses valid decision request", () => {
    const result = DecisionRequestSchema.parse(sampleDecisionRequest);
    expect(result.options).toHaveLength(3);
    expect(result.options[0]!.recommendation).toBe(true);
  });

  it("rejects fewer than 2 options", () => {
    expect(() =>
      DecisionRequestSchema.parse({
        ...sampleDecisionRequest,
        options: [sampleDecisionRequest.options[0]],
      }),
    ).toThrow();
  });

  it("rejects more than 4 options", () => {
    const tooMany = Array(5)
      .fill(null)
      .map((_, i) => ({
        ...sampleDecisionRequest.options[0],
        id: `opt_${i}`,
      }));
    expect(() =>
      DecisionRequestSchema.parse({
        ...sampleDecisionRequest,
        options: tooMany,
      }),
    ).toThrow();
  });

  // #177 slice 2a — the option `id` carries a stable-id directive (mirroring
  // PlanVisual.id) so the agent KEEPS it across a tune and the human's
  // discussion threads carry forward. Pin the describe text so it can't be
  // silently dropped (which would quietly break option/summary carryover).
  it("#177: DecisionOptionBaseSchema.id documents the stable-id-across-revisions convention", () => {
    const desc = DecisionOptionBaseSchema.shape.id.description;
    expect(desc).toBeDefined();
    expect(desc).toContain("KEEP IT ACROSS REVISIONS");
    expect(desc).toMatch(/discussion threads anchor to it/i);
  });

  // Z5a — wire-shape DecisionOption now carries `concept` so DecisionCard
  // can read it without an (option as any) cast. Y5 hoisted the field
  // into the stored-content shape (artifact.ts) but missed the wire
  // shape — the regression code-quality council Y review flagged.
  it("Z5a: DecisionOption accepts an optional concept", () => {
    const result = DecisionRequestSchema.parse({
      ...sampleDecisionRequest,
      options: sampleDecisionRequest.options.map((o, i) =>
        i === 0
          ? { ...o, concept: { name: "service-oriented", oneLineExplanation: "wire boundary" } }
          : o,
      ),
    });
    expect(result.options[0]!.concept?.name).toBe("service-oriented");
    expect(result.options[1]!.concept).toBeUndefined();
  });

  it("Z5a: rejects an empty concept name (low-signal rows are worse than no row)", () => {
    expect(() =>
      DecisionRequestSchema.parse({
        ...sampleDecisionRequest,
        options: sampleDecisionRequest.options.map((o, i) =>
          i === 0 ? { ...o, concept: { name: "" } } : o,
        ),
      }),
    ).toThrow();
  });
});

describe("DecisionResponseSchema", () => {
  it("parses valid response with reasoning", () => {
    const result = DecisionResponseSchema.parse(sampleDecisionResponse);
    expect(result.optionId).toBe("opt_service");
    expect(result.reasoning).toBeDefined();
  });

  it("parses valid response without reasoning", () => {
    const result = DecisionResponseSchema.parse({ optionId: "opt_inline" });
    expect(result.optionId).toBe("opt_inline");
    expect(result.reasoning).toBeUndefined();
  });
});

describe("ArtifactSchema", () => {
  it("parses a research artifact", () => {
    const result = ArtifactSchema.parse(researchArtifact);
    expect(result.type).toBe("research");
    expect(result.version).toBe(1);
    expect(result.status).toBe("draft");
  });

  it("parses a plan artifact", () => {
    const result = ArtifactSchema.parse(planArtifact);
    expect(result.type).toBe("plan");
    expect(result.status).toBe("reviewing");
  });

  it("rejects invalid artifact type", () => {
    expect(() =>
      ArtifactSchema.parse({ ...researchArtifact, type: "invalid" }),
    ).toThrow();
  });

  it("rejects invalid status", () => {
    expect(() =>
      ArtifactSchema.parse({ ...researchArtifact, status: "unknown" }),
    ).toThrow();
  });

  // #171 — changeset is a first-class artifact type.
  it("parses a changeset artifact and round-trips its content", () => {
    const result = ArtifactSchema.parse(changesetArtifact);
    expect(result.type).toBe("changeset");
    const content = ChangesetContentSchema.parse(result.content);
    expect(content.files).toHaveLength(4);
    expect(content.files[1]?.hunks[0]?.lines.some((l) => l.kind === "add")).toBe(true);
    expect(content.files[1]?.stats).toEqual({ additions: 24, deletions: 11 });
    expect(content.risks).toContain("touches auth");
    expect(content.reviewState?.["auth/session.ts"]).toBe("reviewed");
  });

  // #190 — debrief is a first-class artifact type.
  it("parses a debrief artifact and round-trips its content", () => {
    const result = ArtifactSchema.parse(debriefArtifact);
    expect(result.type).toBe("debrief");
    const content = DebriefContentSchema.parse(result.content);
    expect(content.summary.length).toBeGreaterThan(0);
    expect(content.sections).toHaveLength(2);
    expect(content.sections?.[0]?.concepts?.[0]?.name).toBe("sliding-window expiration");
    expect(content.decisionsMade?.[0]?.alternative).toBeDefined();
    expect(content.needsYourEyes?.[0]?.artifactRef).toBe("art_changeset_001");
    expect(content.openQuestions).toHaveLength(1);
  });

  it("rejects a debrief with no summary (the one required field)", () => {
    expect(() => DebriefContentSchema.parse({ sections: [] })).toThrow();
  });

  it("rejects a debrief with an EMPTY summary (.min(1) — empty is worse than absent)", () => {
    expect(() => DebriefContentSchema.parse({ summary: "" })).toThrow();
  });

  // #190 A2 — explainer is a first-class artifact type.
  it("parses an explainer artifact and round-trips its content", () => {
    const result = ArtifactSchema.parse(explainerArtifact);
    expect(result.type).toBe("explainer");
    const content = ExplainerContentSchema.parse(result.content);
    expect(content.title.length).toBeGreaterThan(0);
    expect(content.overview.length).toBeGreaterThan(0);
    expect(content.sections).toHaveLength(3);
    expect(content.sections[0]?.heading.length).toBeGreaterThan(0);
    // Evidence anchored to real code survives the round-trip.
    const ev = content.sections[1]?.evidence?.[0];
    expect(ev && typeof ev === "object" ? (ev as any).filePath : "").toBe("auth/middleware.ts");
    expect(content.relatedArtifactIds).toEqual(["art_changeset_001"]);
    expect(content.suggestedQuestions).toHaveLength(2);
  });

  it("rejects an explainer with no title (a required core field)", () => {
    expect(() => ExplainerContentSchema.parse({ overview: "o", sections: [{ heading: "h", body: "b" }] })).toThrow();
  });

  it("rejects an explainer with an EMPTY title (.min(1) — empty is worse than absent)", () => {
    expect(() => ExplainerContentSchema.parse({ title: "", overview: "o", sections: [{ heading: "h", body: "b" }] })).toThrow();
  });

  it("rejects an explainer with an EMPTY overview (.min(1))", () => {
    expect(() => ExplainerContentSchema.parse({ title: "t", overview: "", sections: [{ heading: "h", body: "b" }] })).toThrow();
  });

  it("rejects an explainer with no sections (the walk IS the artifact)", () => {
    expect(() => ExplainerContentSchema.parse({ title: "t", overview: "o", sections: [] })).toThrow();
  });

  it("rejects a changeset file with an unknown changeType", () => {
    expect(() =>
      ChangesetContentSchema.parse({ files: [{ path: "x", changeType: "renamed", hunks: [] }] }),
    ).toThrow();
  });
});

describe("Comment.target.anchors (#171 cross-file)", () => {
  it("parses a cross-file comment with 2 anchors", () => {
    const result = CommentSchema.parse(changesetCrossFileComment);
    expect(result.target.anchors).toHaveLength(2);
    expect(result.target.anchors?.[0]?.filePath).toBe("auth/session.ts");
    expect(result.target.anchors?.[1]?.lineStart).toBe(27);
  });
});

describe("CommentSchema", () => {
  it("parses a comment with finding target", () => {
    const result = CommentSchema.parse(sampleComment);
    expect(result.author).toBe("human");
    expect(result.target.findingIndex).toBe(0);
    expect(result.acknowledged).toBe(false);
  });

  it("parses a line-level comment", () => {
    const result = CommentSchema.parse(lineComment);
    expect(result.target.lineNumber).toBe(2);
  });

  it("rejects empty content", () => {
    expect(() =>
      CommentSchema.parse({ ...sampleComment, content: "" }),
    ).toThrow();
  });

  it.each(["2026-05-31T12:00:00.000Z", "2026-05-31T12:00Z"])("preserves humanResolvedAt %s", humanResolvedAt => {
    const result = CommentSchema.parse({
      ...sampleComment,
      intent: "question",
      humanResolvedAt,
    });
    expect(result.humanResolvedAt).toBe(humanResolvedAt);
  });

  it("is backward-compatible: a comment without humanResolvedAt still parses", () => {
    const result = CommentSchema.parse(sampleComment);
    expect(result.humanResolvedAt).toBeUndefined();
  });

  it("rejects a non-datetime humanResolvedAt", () => {
    expect(() =>
      CommentSchema.parse({ ...sampleComment, humanResolvedAt: "not-a-date" }),
    ).toThrow();
  });

  // #140 — region-anchored comments on Mermaid diagrams.
  it("is backward-compatible: a comment without a region still parses and has no region", () => {
    const result = CommentSchema.parse(sampleComment);
    expect(result.target.region).toBeUndefined();
  });

  it("parses a region-anchored diagram comment (rect + node ids + labels)", () => {
    const result = CommentSchema.parse({
      ...sampleComment,
      target: {
        artifactId: "art_1",
        visualId: "vis_1",
        region: {
          x: 0.1,
          y: 0.2,
          w: 0.3,
          h: 0.15,
          elementIds: ["flowchart-AuthGate-1"],
          labels: ["AuthGate"],
        },
      },
    });
    expect(result.target.region?.x).toBe(0.1);
    expect(result.target.region?.elementIds).toEqual(["flowchart-AuthGate-1"]);
    expect(result.target.region?.labels).toEqual(["AuthGate"]);
  });

  it("accepts a region with just the rect (elementIds/labels optional)", () => {
    const result = CommentSchema.parse({
      ...sampleComment,
      target: { artifactId: "art_1", visualId: "vis_1", region: { x: 0, y: 0, w: 0.5, h: 0.5 } },
    });
    expect(result.target.region?.w).toBe(0.5);
    expect(result.target.region?.labels).toBeUndefined();
  });

  it("rejects a region missing a required rect coordinate", () => {
    expect(() =>
      CommentSchema.parse({
        ...sampleComment,
        target: { artifactId: "art_1", region: { x: 0, y: 0, w: 0.5 } },
      }),
    ).toThrow();
  });
});

describe("AgentEventSchema - artifact events", () => {
  it("parses artifact_created events", () => {
    const event = { type: "artifact_created", artifact: researchArtifact };
    const result = AgentEventSchema.parse(event);
    expect(result.type).toBe("artifact_created");
  });

  it("parses artifact_updated events", () => {
    const event = { type: "artifact_updated", artifactId: "art_001", status: "approved" };
    const result = AgentEventSchema.parse(event);
    expect(result.type).toBe("artifact_updated");
  });

  it("parses comment_added events", () => {
    const event = { type: "comment_added", comment: sampleComment };
    const result = AgentEventSchema.parse(event);
    expect(result.type).toBe("comment_added");
  });

  it("parses comment_updated events", () => {
    const event = {
      type: "comment_updated",
      comment: { ...sampleComment, humanResolvedAt: "2026-05-31T12:00:00.000Z" },
    };
    const result = AgentEventSchema.parse(event);
    expect(result.type).toBe("comment_updated");
  });

  it("parses plan_review_request events", () => {
    const event = {
      type: "plan_review_request",
      artifactId: "art_plan_001",
      title: "Auth Refactoring Plan",
      steps: [{ description: "Create service", files: ["/src/service.ts"], reasoning: "Clean separation" }],
    };
    const result = AgentEventSchema.parse(event);
    expect(result.type).toBe("plan_review_request");
  });
});
