import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, fireEvent, act, waitFor, within } from "@testing-library/react";
import type { Comment } from "@deeppairing/shared";
import { useArtifactStore } from "../../stores/artifact";
import { SpecArtifact, isDelegateBrief } from "../artifacts/SpecArtifact";
import { PlanArtifact } from "../artifacts/PlanArtifact";
import { ArtifactStatusActions } from "../artifacts/ArtifactStatusActions";
import { ArtifactDetail, ArtifactPane } from "../ArtifactPanel";
import { PresenceContext } from "motion/react";
import { useReplayStore } from "../../stores/replay";
import { useConnectionStore } from "../../stores/connection";
import { countUnansweredQuestions } from "../../lib/unanswered";

/**
 * Regression for the "Failed to render" per-artifact crash. Two real shape-drift
 * bugs the renderers must tolerate:
 *  - SpecArtifact: a spec missing `requirements` (or a requirement missing
 *    `acceptanceCriteria`) hit unguarded `.length`/`.map`.
 *  - PlanArtifact (MotivatedByBadges): a step's `motivatedBy` carries non-
 *    artifact-id labels (e.g. "REQ-1"); resolving them scanned research
 *    artifacts via `content.findings?.some(...)`, which THREW when a research
 *    artifact's `findings` was a non-array (`?.` guards null, not wrong-type).
 */
const mk = (type: string, content: any, over: any = {}) =>
  ({ id: "x", type, title: "t", status: "draft", version: 1, createdAt: "2026-06-01T00:00:00.000Z", content, ...over }) as any;

describe("SpecArtifact — tolerates missing optional arrays", () => {
  beforeEach(() => useArtifactStore.getState().reset());

  it("renders a spec missing `requirements` entirely without crashing", () => {
    render(<SpecArtifact artifact={mk("spec", { objective: "minimal spec objective" })} />);
    expect(screen.getByText("minimal spec objective")).toBeInTheDocument();
  });

  it("renders a requirement missing `acceptanceCriteria` without crashing", () => {
    render(<SpecArtifact artifact={mk("spec", {
      objective: "obj",
      requirements: [{ id: "R1", statement: "do the thing", rationale: "because" }],
    })} />);
    expect(screen.getByText("do the thing")).toBeInTheDocument();
  });

  it("U1 — a draft spec renders the review actions (approve/respond/reject), not a dead-end", () => {
    render(<SpecArtifact artifact={mk("spec", { objective: "ship it" })} />);
    // ArtifactStatusActions footer is present for a draft (was missing entirely)
    expect(screen.getByTitle(/approve as-is/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Respond" })).toBeInTheDocument();
  });

  it("UX7c — checkedSteps resyncs when the same plan's steps grow in place (new step not struck-through)", () => {
    const planV1 = mk("plan", { estimatedChanges: 2, steps: [
      { description: "step one", reasoning: "r" },
      { description: "step two", reasoning: "r" },
    ] });
    const { rerender } = render(<PlanArtifact artifact={planV1} />);
    // same artifact id, a third step appended in place
    const planV2 = mk("plan", { estimatedChanges: 3, steps: [
      { description: "step one", reasoning: "r" },
      { description: "step two", reasoning: "r" },
      { description: "step three", reasoning: "r" },
    ] });
    rerender(<PlanArtifact artifact={planV2} />);
    // pre-fix: checkedSteps[2] was undefined → the new step rendered struck-through/skipped
    const newStep = screen.getByText("step three").closest("div")!;
    expect(newStep.className).not.toMatch(/line-through/);
  });
});

describe("SpecArtifact — #207 (I2) write-axis lock", () => {
  beforeEach(() => {
    useArtifactStore.getState().reset();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) }));
  });

  const specContent = {
    objective: "obj",
    requirements: [{ id: "R1", statement: "do the thing", rationale: "because", acceptanceCriteria: ["works"] }],
    visuals: [{ id: "fm", kind: "file_map", title: "Files I'll touch", files: [{ path: "src/x.ts", change: "create" }] }],
    openQuestions: ["Which DB?"],
  };

  it("RETRACTED: withholds every composer — requirement Ask/Comment, visuals bar, open-questions", () => {
    const art = mk("spec", specContent, { id: "spec_r", status: "retracted" });
    useArtifactStore.getState().addArtifact(art);
    render(<SpecArtifact artifact={art} />);

    // Requirement row triggers gone…
    expect(screen.queryByRole("button", { name: /Ask the agent/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Add a comment$/i })).not.toBeInTheDocument();
    // …visuals composer bar gone…
    expect(screen.queryByRole("button", { name: /Comment on this file map/i })).not.toBeInTheDocument();
    // …open-questions answer composer gone…
    expect(screen.queryByRole("button", { name: "Answer" })).not.toBeInTheDocument();
    // …but the spec content stays readable.
    expect(screen.getByText("do the thing")).toBeInTheDocument();
    expect(screen.getByText("Files I'll touch")).toBeInTheDocument();
    expect(screen.getByText("Which DB?")).toBeInTheDocument();
  });

  it("APPROVED stays LATE-COMMENTABLE (the #187 lane) — composers STILL LIVE", () => {
    const art = mk("spec", specContent, { id: "spec_a", status: "approved" });
    useArtifactStore.getState().addArtifact(art);
    render(<SpecArtifact artifact={art} />);

    // The regression that matters most: approved keeps its composers (both the
    // requirement AskTrigger and the visuals AskTrigger carry this label).
    expect(screen.getAllByRole("button", { name: /Ask the agent/i }).length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: /Comment on this file map/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Answer" })).toBeInTheDocument();
  });

  it("DRAFT: composers present (unchanged)", () => {
    const art = mk("spec", specContent, { id: "spec_d", status: "draft" });
    useArtifactStore.getState().addArtifact(art);
    render(<SpecArtifact artifact={art} />);
    expect(screen.getAllByRole("button", { name: /Ask the agent/i }).length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: "Answer" })).toBeInTheDocument();
  });
});

describe("PlanArtifact — #207 (I2 review) write-axis lock", () => {
  beforeEach(() => {
    useArtifactStore.getState().reset();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) }));
  });

  const planContent = {
    estimatedChanges: 1,
    steps: [{ description: "wire the middleware", reasoning: "central choke point" }],
    visuals: [{ id: "fm", kind: "file_map", title: "Files I'll touch", files: [{ path: "src/x.ts", change: "create" }] }],
  };

  it("RETRACTED: per-step ask/comment + visuals composers withheld; steps readable", () => {
    const art = mk("plan", planContent, { id: "plan_r", status: "retracted" });
    render(<PlanArtifact artifact={art} />);
    expect(screen.queryByRole("button", { name: /Ask the agent/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Add a comment$/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Comment on this file map/i })).not.toBeInTheDocument();
    expect(screen.getByText("wire the middleware")).toBeInTheDocument();
    expect(screen.getByText("Files I'll touch")).toBeInTheDocument();
  });

  it("APPROVED stays LATE-COMMENTABLE (the #187 lane) — per-step composers STILL LIVE", () => {
    const art = mk("plan", planContent, { id: "plan_a", status: "approved" });
    render(<PlanArtifact artifact={art} />);
    // Both the per-step AskTrigger and the visuals AskTrigger carry this label.
    expect(screen.getAllByRole("button", { name: /Ask the agent/i }).length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: /Comment on this file map/i })).toBeInTheDocument();
  });

  it("DRAFT: composers present (unchanged)", () => {
    const art = mk("plan", planContent, { id: "plan_d", status: "draft" });
    render(<PlanArtifact artifact={art} />);
    expect(screen.getAllByRole("button", { name: /Ask the agent/i }).length).toBeGreaterThan(0);
  });
});

describe("PlanArtifact — MotivatedByBadges tolerates unresolved / odd data", () => {
  beforeEach(() => useArtifactStore.getState().reset());

  it("renders a plan step missing optional `files` without crashing (files is optional per schema)", () => {
    // A step like "run tests" touches no files. `files` is optional in
    // PlanStepSchema, but the render did an unguarded `step.files.length` →
    // "Failed to render" for a perfectly valid plan.
    const plan = mk("plan", {
      steps: [{ description: "run the test suite", reasoning: "verify green" }],
      estimatedChanges: 0,
    }, { id: "planNoFiles" });
    expect(() => render(<PlanArtifact artifact={plan} />)).not.toThrow();
    expect(screen.getByText("run the test suite")).toBeInTheDocument();
  });

  it("renders a plan step whose motivatedBy is a non-artifact-id, even when a research artifact has non-array findings", () => {
    // Seed a research artifact whose `findings` is a STRING (the exact shape
    // that made `findings?.some` throw before the guard).
    useArtifactStore.getState().addArtifact(
      mk("research", { summary: "s", findings: "not-an-array" }, { id: "res1", title: "Some research" }),
    );
    const plan = mk("plan", {
      steps: [{ description: "step one", reasoning: "r", files: [], motivatedBy: ["REQ-1"] }],
      estimatedChanges: 1,
    }, { id: "plan1" });

    expect(() => render(<PlanArtifact artifact={plan} />)).not.toThrow();
    // The unresolved label degrades to a plain badge.
    expect(screen.getByText("REQ-1")).toBeInTheDocument();
  });
});

describe("plan/spec visuals render end-to-end through the artifact", () => {
  beforeEach(() => useArtifactStore.getState().reset());

  it("PlanArtifact renders a file_map visual block (artifact → coercer → ArtifactVisuals)", () => {
    const plan = mk("plan", {
      steps: [{ description: "do it", reasoning: "r" }],
      estimatedChanges: 1,
      visuals: [{ id: "fm", kind: "file_map", title: "Touch list", files: [{ path: "src/api.ts", change: "create" }] }],
    }, { id: "planViz" });
    render(<PlanArtifact artifact={plan} />);
    expect(screen.getByText("Visuals (1)")).toBeInTheDocument();
    expect(screen.getByText("Touch list")).toBeInTheDocument();
    expect(screen.getByText("api.ts")).toBeInTheDocument();
  });

  it("SpecArtifact renders a file_map visual block too (spec parity)", () => {
    const spec = mk("spec", {
      objective: "obj",
      requirements: [],
      visuals: [{ id: "fm", kind: "file_map", title: "Spec files", files: [{ path: "schema.sql", change: "create" }] }],
    }, { id: "specViz" });
    render(<SpecArtifact artifact={spec} />);
    expect(screen.getByText("Visuals (1)")).toBeInTheDocument();
    expect(screen.getByText("schema.sql")).toBeInTheDocument();
  });

  it("a plan with wrong-typed visuals doesn't crash the artifact (coercer + defensive render)", () => {
    const plan = mk("plan", {
      steps: [{ description: "x", reasoning: "y" }],
      estimatedChanges: 0,
      visuals: "not-an-array",
    }, { id: "planBadViz" });
    expect(() => render(<PlanArtifact artifact={plan} />)).not.toThrow();
    expect(screen.getByText("x")).toBeInTheDocument();
  });
});

describe("PlanArtifact — U3: 'Approve with modifications' is additive, not a footer takeover", () => {
  beforeEach(() => useArtifactStore.getState().reset());

  it("unchecking a step keeps the standard actions (Reject/etc) available alongside 'Approve with modifications'", () => {
    const plan = mk("plan", {
      estimatedChanges: 2,
      steps: [
        { description: "step one", reasoning: "r" },
        { description: "step two", reasoning: "r" },
      ],
    });
    render(<PlanArtifact artifact={plan} />);

    // fresh draft: standard approve is available
    expect(screen.getByTitle(/approve as-is/i)).toBeInTheDocument();

    // exclude the first step → the additive mods button appears...
    fireEvent.click(screen.getAllByTitle(/click to skip this step/i)[0]!);
    expect(screen.getByRole("button", { name: /approve with modifications/i })).toBeInTheDocument();

    // ...the rest of the standard footer is STILL there (regression: it used to
    // be replaced entirely, so you couldn't reject/respond while a step was off)...
    expect(screen.getByRole("button", { name: "Respond" })).toBeInTheDocument();

    // ...but the plain "Approve" is suppressed, so it can't silently approve the
    // plan as-is and discard the human's deselection (review QUESTION).
    expect(screen.queryByTitle(/approve as-is/i)).not.toBeInTheDocument();
  });

  it("#189 — draft plan steps render UNCHECKED: neutral numbered markers, never a pre-filled 'done' checkmark", () => {
    const plan = mk("plan", {
      estimatedChanges: 1,
      steps: [
        { description: "first", reasoning: "r" },
        { description: "second", reasoning: "r" },
      ],
    });
    render(<PlanArtifact artifact={plan} />);
    // The partial-acceptance toggles default to INCLUDED, but as plain numbered
    // markers (step 1, step 2) — NOT blue check-marks that read "already done".
    const toggles = screen.getAllByTitle("Included — click to skip this step");
    expect(toggles).toHaveLength(2);
    expect(toggles[0]!).toHaveTextContent("1");
    expect(toggles[1]!).toHaveTextContent("2");
    // No completion checkmark glyph on a draft step (that ✓ is reserved for
    // steps genuinely marked done via update_plan_progress).
    expect(toggles[0]!.querySelector("svg")).toBeNull();
  });

  it("cancels an armed approve-countdown when approval gets suppressed mid-countdown (2nd-pass review)", () => {
    vi.useFakeTimers();
    try {
      const spy = vi.spyOn(useArtifactStore.getState(), "updateArtifactStatus").mockResolvedValue(undefined);
      const artifact = mk("plan", { estimatedChanges: 1, steps: [{ description: "do it", reasoning: "r" }] });

      // hideApprove starts false → arm the 3s confirm countdown via the keyboard shortcut
      const { rerender } = render(<ArtifactStatusActions artifact={artifact} hideApprove={false} />);
      act(() => {
        window.dispatchEvent(new CustomEvent("dp:artifact-shortcut", { detail: { artifactId: artifact.id, action: "approve" } }));
      });

      // approval gets suppressed mid-countdown (user unchecks a step)
      rerender(<ArtifactStatusActions artifact={artifact} hideApprove={true} />);

      // run well past the countdown — it must NOT auto-approve as-is
      act(() => { vi.advanceTimersByTime(6000); });
      expect(spy).not.toHaveBeenCalledWith(artifact.id, "approved");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("D8 — spec open questions are answerable (H1) and requirement counts work (M6)", () => {
  it("each open question renders Ask + Comment triggers targeted by questionIndex", () => {
    const artifact = mk("spec", {
      objective: "obj",
      openQuestions: ["Should auth be optional?", "Which DB?"],
    });
    useArtifactStore.setState({ artifacts: [artifact], comments: {} });
    render(<SpecArtifact artifact={artifact} />);
    expect(screen.getByText("Should auth be optional?")).toBeInTheDocument();
    // Two questions → two Ask triggers within the open-questions block
    const asks = screen.getAllByRole("button", { name: /ask/i });
    expect(asks.length).toBeGreaterThanOrEqual(2);
  });

  it("a comment targeting questionIndex marks the question answered", () => {
    const artifact = mk("spec", { objective: "obj", openQuestions: ["Which DB?"] });
    useArtifactStore.setState({
      artifacts: [artifact],
      comments: {
        [artifact.id]: [
          {
            id: "c1", artifactId: artifact.id, author: "human", text: "Postgres",
            createdAt: new Date().toISOString(),
            target: { artifactId: artifact.id, questionIndex: 0, sectionId: "open-question" },
          } as any,
        ],
      },
    });
    render(<SpecArtifact artifact={artifact} />);
    expect(screen.getByText(/answered/i)).toBeInTheDocument();
  });

  const requirementRow = (id: string) => screen.getByText(id).closest(".rounded-lg") as HTMLElement;

  it("stable requirement targets keep comment and Ask markers on the same row after reorder and insertion", () => {
    const old = mk("spec", {
      objective: "obj",
      requirements: [
        { id: "REQ-1", statement: "First", priority: "must" },
        { id: "REQ-2", statement: "Second", priority: "must" },
      ],
    }, { id: "spec-v1", version: 1 });
    const comment = (
      id: string,
      fields: Partial<Pick<Comment, "intent">> = {},
      targetFields: Partial<Comment["target"]> = {},
    ): Comment => ({
      id,
      sessionId: "session",
      author: "human",
      content: id,
      acknowledged: false,
      parentCommentId: null,
      createdAt: new Date().toISOString(),
      target: { artifactId: old.id, requirementId: "REQ-1", stepIndex: 0, sectionId: "requirement", ...targetFields },
      ...fields,
    });
    const comments = [comment("plain"), comment("question", { intent: "question" })];
    comments.push(comment("unknown-question", { intent: "question" }, {
      requirementId: "REQ-MISSING",
      stepIndex: 1,
    }));

    const current = (requirements: any[]) => {
      const artifact = mk("spec", { objective: "obj", requirements }, { id: "spec-v2", version: 2, parentId: old.id });
      useArtifactStore.setState({ artifacts: [old, artifact], comments: { [old.id]: comments, [artifact.id]: [] } });
      const view = render(<SpecArtifact artifact={artifact} />);
      return { artifact, view };
    };
    const assertOnlyReq1 = () => {
      const req1 = within(requirementRow("REQ-1"));
      const req2 = within(requirementRow("REQ-2"));
      expect(req1.getByRole("button", { name: /ask the agent — 1 unanswered question/i })).toBeInTheDocument();
      expect(req1.getByRole("button", { name: /add a comment/i })).toHaveTextContent("2");
      expect(req2.getByRole("button", { name: /ask the agent about this/i })).toBeInTheDocument();
      expect(req2.queryByText(/^\d+$/)).not.toBeInTheDocument();
    };

    const reordered = current([
      { id: "REQ-2", statement: "Second", priority: "must" },
      { id: "REQ-1", statement: "First", priority: "must" },
    ]);
    assertOnlyReq1();
    reordered.view.unmount();

    const inserted = current([
      { id: "REQ-0", statement: "Inserted", priority: "must" },
      { id: "REQ-1", statement: "First", priority: "must" },
      { id: "REQ-2", statement: "Second", priority: "must" },
    ]);
    const req0 = within(requirementRow("REQ-0"));
    expect(req0.getByRole("button", { name: /ask the agent about this/i })).toBeInTheDocument();
    expect(req0.queryByText(/^\d+$/)).not.toBeInTheDocument();
    expect(within(requirementRow("REQ-1")).getByRole("button", { name: /ask the agent — 1 unanswered question/i })).toBeInTheDocument();
    inserted.view.unmount();
  });

  it("uses legacy index-only requirement targets but does not fall back for an unknown stable ID", () => {
    const artifact = mk("spec", {
      objective: "obj",
      requirements: [
        { id: "REQ-1", statement: "Must work", priority: "must" },
        { id: "REQ-2", statement: "Also work", priority: "must" },
      ],
    });
    useArtifactStore.setState({
      artifacts: [artifact],
      comments: {
        [artifact.id]: [
          {
            id: "legacy", artifactId: artifact.id, author: "human", content: "clarify",
            createdAt: new Date().toISOString(),
            target: { artifactId: artifact.id, stepIndex: 0 },
          } as any,
          {
            id: "legacy-question", artifactId: artifact.id, author: "human", content: "why?", intent: "question",
            createdAt: new Date().toISOString(),
            target: { artifactId: artifact.id, stepIndex: 1 },
          } as any,
          {
            id: "unknown", artifactId: artifact.id, author: "human", content: "stale identity",
            createdAt: new Date().toISOString(),
            target: { artifactId: artifact.id, requirementId: "REQ-MISSING", stepIndex: 1, sectionId: "requirement" },
          } as any,
          {
            id: "blank-id", artifactId: artifact.id, author: "human", content: "blank stable id", intent: "question",
            createdAt: new Date().toISOString(),
            target: { artifactId: artifact.id, requirementId: "", stepIndex: 0, sectionId: "requirement" },
          } as any,
          {
            id: "other-section", artifactId: artifact.id, author: "human", content: "not a requirement question", intent: "question",
            createdAt: new Date().toISOString(),
            target: { artifactId: artifact.id, stepIndex: 0, sectionId: "plan" },
          } as any,
        ],
      },
    });
    render(<SpecArtifact artifact={artifact} />);
    expect(within(requirementRow("REQ-1")).getByRole("button", { name: /add a comment/i })).toHaveTextContent("1");
    expect(within(requirementRow("REQ-2")).getByRole("button", { name: /add a comment/i })).toHaveTextContent("1");
    expect(within(requirementRow("REQ-1")).getByRole("button", { name: /ask the agent about this/i })).toBeInTheDocument();
    expect(within(requirementRow("REQ-2")).getByRole("button", { name: /ask the agent — 1 unanswered question/i })).toBeInTheDocument();
  });
});

describe("#883 — plan step threads stay with the reviewed version", () => {
  const privateDrafts = { description: "Review save behavior", reasoning: "Keep drafts private." };
  const retrySave = { description: "Review save behavior", reasoning: "Retry a failed save." };
  const cleanup = { description: "Clean up old logs", reasoning: "Keep the checkout tidy." };
  const plan = (steps: typeof privateDrafts[], version: number) => mk("plan", {
    steps, estimatedChanges: steps.length,
  }, {
    id: "plan-v" + version,
    version,
    sessionId: "s1",
    parentId: version === 1 ? null : "plan-v1",
    status: version === 1 ? "superseded" : "draft",
  });
  const note = (id: string, version: number, stepIndex: number, over: Partial<Comment> = {}): Comment => ({
    id,
    sessionId: "s1",
    author: "human",
    content: "Check this",
    acknowledged: false,
    parentCommentId: null,
    createdAt: "2026-06-01T10:00:00.000Z",
    target: { artifactId: "plan-v" + version, stepIndex },
    ...over,
  });
  const step = (reasoning: string) => within(
    screen.getByText(reasoning, { selector: '[data-comment-anchor^="step:"] *' }).closest<HTMLElement>("[data-comment-anchor]")!,
  );

  beforeEach(() => useArtifactStore.getState().reset());

  it.each([
    { change: "reordering", steps: [retrySave, privateDrafts, cleanup] },
    { change: "deleting", steps: [retrySave, cleanup] },
  ])("shows only v2 notes on current steps after $change", ({ steps }) => {
    const original = plan([privateDrafts, retrySave, cleanup], 1);
    const successor = plan(steps, 2);
    useArtifactStore.setState({
      artifacts: [original, successor],
      comments: {
        [original.id]: [
          note("privacy-v1", 1, 0, { intent: "question", humanResolvedAt: "2026-06-01T10:01:00.000Z" }),
          note("retry-v1", 1, 1),
          note("cleanup-v1", 1, 2, { content: "Review log retention." }),
        ],
        [successor.id]: [
          note("retry-v2", 2, 0, { intent: "question" }),
          note("line-v2", 2, 0, {
            content: "Check the preview line.",
            target: { artifactId: successor.id, stepIndex: 0, filePath: "save.ts", lineStart: 1 },
          }),
        ],
      },
    });
    render(<PlanArtifact artifact={successor} />);

    const retry = step(retrySave.reasoning);
    const ask = retry.getByRole("button", { name: /1 unanswered question/i });
    expect(ask).toHaveTextContent("1");
    fireEvent.click(ask);
    expect(retry.getAllByText(/Check this/i)).toHaveLength(1);
    expect(retry.queryByText(/resolved by you/i)).not.toBeInTheDocument();
    fireEvent.click(ask);

    const comment = retry.getByRole("button", { name: /^Add a comment$/i });
    expect(comment).toHaveTextContent("1");
    fireEvent.click(comment);
    expect(retry.getAllByText("Check this")).toHaveLength(1);
    expect(retry.queryByText(/resolved by you/i)).not.toBeInTheDocument();
    expect(retry.queryByText("Check the preview line.")).not.toBeInTheDocument();

    for (const remaining of steps.slice(1)) {
      expect(step(remaining.reasoning).getByRole("button", { name: /^Add a comment$/i })).toHaveTextContent(/^$/);
    }
  });

  it("shows all replies to a reopened thread on its original step with no composer", () => {
    const original = plan([privateDrafts, retrySave], 1);
    const successor = plan([retrySave], 2);
    useArtifactStore.setState({
      artifacts: [original, successor],
      comments: {
        [original.id]: [
          note("privacy-v1", 1, 0),
          note("retry-v1", 1, 1),
          note("retry-answer", 1, 1, {
            author: "agent",
            content: "Retry uses the existing draft.",
            createdAt: "2026-06-01T10:01:00.000Z",
            parentCommentId: "retry-v1",
            target: { artifactId: original.id },
          }),
          note("retry-reopened", 1, 1, {
            content: "Can the retry expose the draft?",
            createdAt: "2026-06-01T10:02:00.000Z",
            intent: "question",
            humanResolvedAt: null,
            humanResolutionToken: crypto.randomUUID(),
            parentCommentId: "retry-answer",
            target: { artifactId: original.id },
          }),
        ],
      },
    });
    render(<PlanArtifact artifact={original} />);

    const privacy = step(privateDrafts.reasoning);
    fireEvent.click(privacy.getByRole("button", { name: /view comments/i }));
    expect(privacy.getByText("Check this")).toBeInTheDocument();
    expect(privacy.queryByText("Retry uses the existing draft.")).not.toBeInTheDocument();

    const retry = step(retrySave.reasoning);
    fireEvent.click(retry.getByRole("button", { name: /view comments/i }));
    expect(retry.getByText("Check this")).toBeInTheDocument();
    expect(retry.getByText("Retry uses the existing draft.")).toBeInTheDocument();
    expect(retry.getByText("Can the retry expose the draft?")).toBeInTheDocument();
    expect(retry.getByText(/delivered · (awaiting agent|agent exited)/i)).toBeInTheDocument();
    expect(retry.queryByRole("textbox")).not.toBeInTheDocument();
    expect(retry.queryByRole("button", { name: /Ask the agent|Add a comment/i })).not.toBeInTheDocument();
  });
});

describe("#885 — earlier plan notes: open vs settled, resolve on the source", () => {
  const privateDrafts = { description: "Review save behavior", reasoning: "Keep drafts private." };
  const retrySave = { description: "Review save behavior", reasoning: "Retry a failed save." };
  const plan = (steps: typeof privateDrafts[], version: number, over: any = {}) => mk("plan", {
    steps, estimatedChanges: steps.length,
  }, {
    id: "plan-v" + version,
    version,
    sessionId: "s1",
    parentId: version === 1 ? null : "plan-v1",
    status: version === 1 ? "superseded" : "draft",
    ...over,
  });
  const note = (id: string, version: number, stepIndex: number, over: Partial<Comment> = {}): Comment => ({
    id,
    sessionId: "s1",
    author: "human",
    content: "Check this",
    acknowledged: false,
    parentCommentId: null,
    createdAt: "2026-06-01T10:00:00.000Z",
    target: { artifactId: "plan-v" + version, stepIndex },
    ...over,
  });
  const agentReply = (id: string, parent: string, artifactId = "plan-v1"): Comment => ({
    id, sessionId: "s1", author: "agent", content: "Answered.", acknowledged: true,
    parentCommentId: parent, createdAt: "2026-06-01T10:05:00.000Z", target: { artifactId },
  });
  const step = (reasoning: string) => within(
    screen.getByText(reasoning, { selector: '[data-comment-anchor^="step:"] *' }).closest<HTMLElement>("[data-comment-anchor]")!,
  );
  const summary = () => within(screen.getByRole("region", { name: "Earlier plan step notes" })).getByTestId("earlier-notes-summary");

  beforeEach(() => {
    useArtifactStore.getState().reset();
    useReplayStore.setState({ active: false, cursor: "" });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ status: "resolved" }) }));
  });
  afterEach(() => useReplayStore.setState({ active: false, cursor: "" }));

  it("a source whose threads are all settled reads 0 open, not pending", () => {
    const original = plan([privateDrafts, retrySave], 1);
    const successor = plan([retrySave], 2);
    useArtifactStore.setState({
      artifacts: [original, successor],
      comments: {
        [original.id]: [
          note("resolved-q", 1, 0, { intent: "question", humanResolvedAt: "2026-06-01T10:01:00.000Z" }),
          note("answered-q", 1, 1, { intent: "question" }),
          agentReply("answer", "answered-q"),
          note("replied-note", 1, 0, { createdAt: "2026-06-01T10:02:00.000Z" }),
          agentReply("reply", "replied-note"),
        ],
      },
    });
    render(<PlanArtifact artifact={successor} />);
    expect(summary()).toHaveTextContent(/^Earlier notes: 0 unanswered · 2 replied · 1 resolved by you$/);
  });

  it("counts unanswered threads separately from the rest", () => {
    const original = plan([privateDrafts, retrySave], 1);
    const successor = plan([retrySave], 2);
    useArtifactStore.setState({
      artifacts: [original, successor],
      comments: {
        [original.id]: [
          note("open-note", 1, 0),
          note("open-q", 1, 1, { intent: "question", createdAt: "2026-06-01T10:01:00.000Z" }),
          note("resolved-q", 1, 1, { intent: "question", humanResolvedAt: "2026-06-01T10:03:00.000Z", createdAt: "2026-06-01T10:02:00.000Z" }),
        ],
      },
    });
    render(<PlanArtifact artifact={successor} />);
    expect(summary()).toHaveTextContent(/^Earlier notes: 2 unanswered · 1 resolved by you$/);
  });

  it("lists notes from a genuine predecessor whatever status it ended in", () => {
    const original = plan([privateDrafts], 1, { status: "retracted" });
    const successor = plan([retrySave], 2);
    useArtifactStore.setState({
      artifacts: [original, successor],
      comments: { [original.id]: [note("n", 1, 0)] },
    });
    render(<PlanArtifact artifact={successor} />);
    expect(screen.getByRole("button", { name: "View on v1, step 1" })).toBeInTheDocument();
    expect(summary()).toHaveTextContent(/^Earlier notes: 1 unanswered$/);
  });

  it("an agent counterproposal reads as replied, never as settled or resolved", () => {
    const original = plan([privateDrafts, retrySave], 1);
    const successor = plan([retrySave], 2);
    useArtifactStore.setState({
      artifacts: [original, successor],
      comments: {
        [original.id]: [
          note("keep-explicit", 1, 1, { content: "Please keep retry explicit." }),
          { ...agentReply("counter", "keep-explicit"), content: "I disagree, let's do it silently." },
        ],
      },
    });
    render(<PlanArtifact artifact={successor} />);
    expect(summary()).toHaveTextContent(/^Earlier notes: 0 unanswered · 1 replied$/);
    expect(summary()).not.toHaveTextContent(/settled|resolved/i);
  });

  it("a resolved follow-up question does not mark a countered note resolved by you", () => {
    const original = plan([privateDrafts, retrySave], 1);
    const successor = plan([retrySave], 2);
    useArtifactStore.setState({
      artifacts: [original, successor],
      comments: {
        [original.id]: [
          note("keep-explicit", 1, 1, { content: "Please keep retry explicit." }),
          { ...agentReply("counter", "keep-explicit"), content: "I disagree, let's do it silently." },
          note("follow-up", 1, 1, {
            intent: "question", content: "Does silent retry log anything?",
            parentCommentId: "counter", createdAt: "2026-06-01T10:06:00.000Z",
            humanResolvedAt: "2026-06-01T10:07:00.000Z", target: { artifactId: original.id },
          }),
        ],
      },
    });
    render(<PlanArtifact artifact={successor} />);
    expect(summary()).toHaveTextContent(/^Earlier notes: 0 unanswered · 1 replied$/);
    expect(summary()).not.toHaveTextContent(/resolved/i);
  });

  it("replay shows a neutral notes count, not the final snapshot's states", () => {
    const original = plan([privateDrafts, retrySave], 1);
    const successor = plan([retrySave], 2);
    useArtifactStore.setState({
      artifacts: [original, successor],
      comments: {
        [original.id]: [
          note("resolved-q", 1, 0, { intent: "question", humanResolvedAt: "2026-06-01T10:01:00.000Z" }),
          note("open-note", 1, 1),
        ],
      },
    });
    useReplayStore.setState({ active: true, cursor: "" });
    render(<PlanArtifact artifact={successor} />);
    expect(summary()).toHaveTextContent(/^Earlier notes \(2\)$/);
    expect(screen.getByRole("button", { name: "View on v1, step 1" })).not.toHaveAccessibleDescription(/unanswered|replied|resolved/);
  });

  it("Earlier notes keep a 44px target and distinct source steps for repeated headings", () => {
    const original = plan([privateDrafts, retrySave], 1);
    const successor = plan([retrySave], 2);
    useArtifactStore.setState({
      artifacts: [original, successor],
      comments: { [original.id]: [note("privacy", 1, 0), note("retry", 1, 1)] },
    });
    render(<PlanArtifact artifact={successor} />);
    const earlierNotes = within(screen.getByRole("region", { name: "Earlier plan step notes" }));
    for (const index of [1, 2]) {
      const jump = earlierNotes.getByRole("button", { name: "View on v1, step " + index });
      expect(jump).toHaveClass("min-h-[44px]");
      expect(jump).toHaveAccessibleDescription("Review save behavior");
    }
    expect(summary()).toHaveTextContent(/^Earlier notes: 2 unanswered$/);
  });

  it("resolves the person's open question from the source view, only that comment", async () => {
    const original = plan([privateDrafts, retrySave], 1);
    const successor = plan([retrySave], 2);
    useArtifactStore.setState({
      artifacts: [original, successor],
      comments: {
        [original.id]: [note("privacy-q", 1, 0, { intent: "question", content: "Are drafts private?" })],
        [successor.id]: [note("retry-q", 2, 0, { intent: "question", content: "Does retry back off?" })],
      },
    });
    const allComments = () => Object.values(useArtifactStore.getState().comments).flat();
    expect(countUnansweredQuestions(allComments())).toBe(2);
    render(<PlanArtifact artifact={original} />);

    const privacy = step(privateDrafts.reasoning);
    fireEvent.click(privacy.getByRole("button", { name: /view comments/i }));
    expect(privacy.getByText("Are drafts private?")).toBeInTheDocument();
    // Everything else stays read-only.
    expect(privacy.queryByRole("textbox")).not.toBeInTheDocument();
    expect(privacy.queryByRole("button", { name: /Ask the agent|Add a comment/i })).not.toBeInTheDocument();
    fireEvent.click(privacy.getByRole("button", { name: "Mark resolved" }));

    await waitFor(() => expect(fetch).toHaveBeenCalledWith(
      expect.stringContaining("/api/comments/privacy-q/mark-resolved"), expect.objectContaining({ method: "POST" }),
    ));
    expect(fetch).toHaveBeenCalledTimes(1);
    const byId = (id: string) => allComments().find((c) => c.id === id)!;
    expect(byId("privacy-q").humanResolvedAt).toBeTruthy();
    // v2 is unaffected: its question stays open and still needs the agent.
    expect(byId("retry-q").humanResolvedAt).toBeFalsy();
    expect(countUnansweredQuestions(allComments())).toBe(1);
    expect(privacy.getByText("resolved by you")).toBeInTheDocument();
    expect(privacy.queryByRole("button", { name: "Mark resolved" })).not.toBeInTheDocument();
  });

  it("hides Mark resolved once the bound review ends, keeping it for a different live owner", () => {
    const original = plan([privateDrafts], 1);
    useArtifactStore.setState({
      artifacts: [original, plan([retrySave], 2)],
      comments: {
        [original.id]: [
          note("bound-q", 1, 0, { intent: "question", content: "Bound owner question?" }),
          note("other-q", 1, 0, { intent: "question", content: "Other owner question?", sessionId: "s2", createdAt: "2026-06-01T10:01:00.000Z" }),
        ],
      },
    });
    useConnectionStore.setState({ sessionId: "s1", reviewEnded: null });
    try {
      render(<PlanArtifact artifact={original} />);
      const privacy = step(privateDrafts.reasoning);
      fireEvent.click(privacy.getByRole("button", { name: /view comments/i }));
      expect(privacy.getAllByRole("button", { name: "Mark resolved" })).toHaveLength(2);

      act(() => useConnectionStore.setState({ reviewEnded: { code: "session_ended" } }));
      const remaining = privacy.getAllByRole("button", { name: "Mark resolved" });
      expect(remaining).toHaveLength(1);
      // The survivor belongs to the other, still-eligible owner.
      expect(remaining[0]!.closest(".space-y-2")).toHaveTextContent("Other owner question?");
      expect(remaining[0]!.closest(".space-y-2")).not.toHaveTextContent("Bound owner question?");
      // Nothing was resolved optimistically for the ended owner.
      expect(fetch).not.toHaveBeenCalled();
      const bound = Object.values(useArtifactStore.getState().comments).flat().find((c) => c.id === "bound-q")!;
      expect(bound.humanResolvedAt).toBeFalsy();
    } finally {
      useConnectionStore.setState({ reviewEnded: null });
    }
  });

  it("offers no resolve control while replaying history", () => {
    const original = plan([privateDrafts], 1);
    useArtifactStore.setState({
      artifacts: [original, plan([retrySave], 2)],
      comments: { [original.id]: [note("privacy-q", 1, 0, { intent: "question" })] },
    });
    useReplayStore.setState({ active: true, cursor: "" });
    render(<PlanArtifact artifact={original} />);
    const privacy = step(privateDrafts.reasoning);
    fireEvent.click(privacy.getByRole("button", { name: /view comments/i }));
    expect(privacy.queryByRole("button", { name: "Mark resolved" })).not.toBeInTheDocument();
  });

  it("history-only jump lands focus on the source note, not the entering pane", async () => {
    // A history-only tab: replay is active and nothing listens for dp:focus-artifact.
    useReplayStore.setState({ active: true, cursor: "" });
    const original = plan([privateDrafts, retrySave], 1);
    const successor = plan([retrySave], 2);
    useArtifactStore.setState({
      artifacts: [original, successor],
      selectedArtifactId: successor.id,
      comments: { [original.id]: [note("privacy", 1, 0)] },
    });
    const presence = (isPresent: boolean) => ({ id: "v2", isPresent, register: () => () => {}, initial: false as const });
    const leaving = (isPresent: boolean) => (
      <PresenceContext.Provider value={presence(isPresent)}>
        <ArtifactPane artifact={successor}><PlanArtifact artifact={successor} /></ArtifactPane>
      </PresenceContext.Provider>
    );
    const { rerender } = render(leaving(true));
    const jump = screen.getByRole("button", { name: "View on v1, step 1" });
    jump.focus();
    fireEvent.click(jump);
    expect(useArtifactStore.getState().selectedArtifactId).toBe(original.id);
    // The panel swaps: v2 animates out (handing focus to the entering pane), v1 mounts.
    rerender(<>{leaving(false)}<ArtifactPane artifact={original}><PlanArtifact artifact={original} /></ArtifactPane></>);
    const enteringPane = document.querySelector<HTMLElement>('[data-dp-pane][data-artifact-id="plan-v1"]')!;
    expect(document.activeElement).toBe(enteringPane);
    const viewNotes = step(privateDrafts.reasoning).getByRole("button", { name: /view comments/i });
    await waitFor(() => expect(viewNotes).toHaveFocus());
  });

  it("labels an earlier version and links its Superseded footer to the newer one", async () => {
    const original = plan([privateDrafts], 1);
    const successor = plan([retrySave], 2);
    useArtifactStore.setState({ artifacts: [original, successor], selectedArtifactId: original.id });
    render(<ArtifactDetail artifact={original} />);
    expect(screen.getByText("v1")).toBeInTheDocument();
    const back = await screen.findByRole("button", { name: "Open v2 →" });
    fireEvent.click(back);
    expect(useArtifactStore.getState().selectedArtifactId).toBe(successor.id);
    expect(useArtifactStore.getState().exactNavigationId).toBe(successor.id);
  });

  it("in replay, offers a successor only once it exists at the cursor", async () => {
    const original = plan([privateDrafts], 1, { createdAt: "2026-06-01T10:00:00.000Z" });
    const successor = plan([retrySave], 2, { createdAt: "2026-06-01T12:00:00.000Z" });
    useArtifactStore.setState({ artifacts: [original, successor], selectedArtifactId: original.id });
    useReplayStore.setState({ active: true, cursor: "2026-06-01T11:00:00.000Z" });
    const { unmount } = render(<ArtifactDetail artifact={original} />);
    expect(await screen.findByText("Superseded by newer version")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Open v2/ })).not.toBeInTheDocument();
    expect(screen.queryByText("v1")).not.toBeInTheDocument();
    unmount();

    useReplayStore.setState({ active: true, cursor: "2026-06-01T12:30:00.000Z" });
    render(<ArtifactDetail artifact={original} />);
    fireEvent.click(await screen.findByRole("button", { name: "Open v2 →" }));
    expect(useArtifactStore.getState().selectedArtifactId).toBe(successor.id);
  });
});

describe("#569 — spec task execution status renders like plan step status", () => {
  beforeEach(() => useArtifactStore.getState().reset());

  const tasks = [
    { description: "add the counter", status: "done" },
    { description: "wire the 429", status: "in_progress", statusNote: "writing the handler" },
    { description: "write docs", status: "skipped" },
    { description: "ship it" },
  ];
  const specWith = (t: any[], status = "approved") =>
    mk("spec", { objective: "obj", requirements: [{ id: "R1", statement: "s", rationale: "r", acceptanceCriteria: [] }], tasks: t }, { status });

  it("an approved, tracked spec shows the live strip, per-task markers and the statusNote", () => {
    render(<SpecArtifact artifact={specWith(tasks)} />);
    expect(screen.getByRole("group", { name: "Spec execution: 2 of 4 tasks complete" })).toBeInTheDocument();
    expect(screen.getByText("Executing task 2 of 4")).toBeInTheDocument();
    expect(screen.getByLabelText("Task 1: done")).toBeInTheDocument();
    expect(screen.getByLabelText("Task 2: in progress")).toBeInTheDocument();
    expect(screen.getByLabelText("Task 3: skipped")).toBeInTheDocument();
    expect(screen.getByText("writing the handler")).toBeInTheDocument();
  });

  it("a fully finished spec reads 'Spec complete'", () => {
    render(<SpecArtifact artifact={specWith([{ description: "a", status: "done" }, { description: "b", status: "skipped" }])} />);
    expect(screen.getByText("Spec complete")).toBeInTheDocument();
  });

  it("a DRAFT or REJECTED spec never shows the live strip (not executable), markers still render", () => {
    const { unmount } = render(<SpecArtifact artifact={specWith(tasks, "draft")} />);
    expect(screen.queryByRole("group", { name: /Spec execution/ })).toBeNull();
    expect(screen.getByLabelText("Task 1: done")).toBeInTheDocument();
    unmount();
    render(<SpecArtifact artifact={specWith(tasks, "rejected")} />);
    expect(screen.queryByRole("group", { name: /Spec execution/ })).toBeNull();
  });

  it("back-compat: an untracked spec renders its tasks as before — no strip, no markers", () => {
    render(<SpecArtifact artifact={specWith([{ description: "old task one" }, { description: "old task two" }])} />);
    expect(screen.getByText("old task one")).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: /execution/ })).toBeNull();
    expect(screen.queryByLabelText(/Task 1:/)).toBeNull();
    expect(screen.getAllByText("→").length).toBeGreaterThanOrEqual(2);
  });

  it("#579 — a superseded spec shows the latest-version cue and hides the live strip", () => {
    render(<SpecArtifact artifact={specWith(tasks, "superseded")} />);
    expect(screen.queryByRole("group", { name: /Spec execution/ })).toBeNull();
    expect(screen.getByRole("note", { name: "Superseded spec progress" })).toHaveTextContent("see the latest version");
  });

  it("#579 — a revised spec says a revision is requested, not that a successor exists", () => {
    render(<SpecArtifact artifact={specWith(tasks, "revised")} />);
    expect(screen.queryByRole("group", { name: /Spec execution/ })).toBeNull();
    expect(screen.getByRole("note", { name: "Revision requested spec progress" })).toHaveTextContent("awaiting an updated brief");
    expect(screen.queryByText(/see the latest version/i)).not.toBeInTheDocument();
  });

  it("#579 — a superseded plan shows the latest-version cue and hides the live strip", () => {
    render(<PlanArtifact artifact={mk("plan", { estimatedChanges: 1, steps: [{ description: "a", reasoning: "r", status: "done" }] }, { status: "superseded" })} />);
    expect(screen.queryByRole("group", { name: /Plan execution/ })).toBeNull();
    expect(screen.getByRole("note", { name: "Superseded plan progress" })).toHaveTextContent("see the latest version");
  });

  it("#579 — Request changes leaves progress awaiting a brief before a successor exists", async () => {
    const artifact = mk("plan", {
      estimatedChanges: 1,
      steps: [{ description: "a", reasoning: "r", status: "done" }],
    }, { id: "plan_revision", status: "draft" });
    const statusUpdate = vi.spyOn(useArtifactStore.getState(), "updateArtifactStatus").mockResolvedValue(undefined);
    const commentSubmit = vi.spyOn(useArtifactStore.getState(), "submitComment").mockResolvedValue(undefined as any);
    const { rerender } = render(<PlanArtifact artifact={artifact} />);

    fireEvent.change(screen.getByPlaceholderText(/respond to the agent/i), { target: { value: "Please revise this plan." } });
    fireEvent.click(screen.getByRole("button", { name: /request changes/i }));
    await waitFor(() => {
      expect(statusUpdate).toHaveBeenCalledWith("plan_revision", "revised", "Please revise this plan.", undefined);
    });
    rerender(<PlanArtifact artifact={{ ...artifact, status: "revised" }} />);
    expect(screen.queryByRole("group", { name: /Plan execution/ })).toBeNull();
    expect(screen.getByRole("note", { name: "Revision requested plan progress" })).toHaveTextContent("awaiting an updated brief");
    expect(screen.queryByText(/see the latest version/i)).not.toBeInTheDocument();
    commentSubmit.mockRestore();
    statusUpdate.mockRestore();
  });

  it("#579 — the unmarked pending marker has an aria-label (spec and plan)", () => {
    render(<SpecArtifact artifact={specWith(tasks)} />);
    expect(screen.getByRole("img", { name: "Task 4: pending" })).toBeInTheDocument();
    render(<PlanArtifact artifact={mk("plan", { estimatedChanges: 2, steps: [
      { description: "one", reasoning: "r", status: "done" },
      { description: "two", reasoning: "r" },
    ] }, { status: "approved" })} />);
    expect(screen.getByRole("img", { name: "Step 2: pending" })).toBeInTheDocument();
  });

  it("the superseded cue keeps legible muted text — a colour token, not opacity", () => {
    render(<SpecArtifact artifact={specWith(tasks, "superseded")} />);
    const cue = screen.getByRole("note", { name: "Superseded spec progress" });
    expect(cue.className).toContain("text-text-muted");
    expect(cue.className).not.toMatch(/opacity-/);
  });

  it("plans keep their wording through the shared strip", () => {
    render(<PlanArtifact artifact={mk("plan", { estimatedChanges: 2, steps: [
      { description: "step one", reasoning: "r", status: "done" },
      { description: "step two", reasoning: "r", status: "in_progress" },
    ] }, { status: "approved" })} />);
    expect(screen.getByRole("group", { name: "Plan execution: 1 of 2 steps complete" })).toBeInTheDocument();
    expect(screen.getByText("Executing step 2 of 2")).toBeInTheDocument();
    expect(screen.getByLabelText("Step 1: done")).toBeInTheDocument();
  });
});

describe("#571 slice 1 — spec edge paths & interaction risks", () => {
  beforeEach(() => useArtifactStore.getState().reset());

  const base = {
    objective: "obj",
    requirements: [{ id: "R1", statement: "do the thing", rationale: "because", acceptanceCriteria: ["works"] }],
    design: "the shape",
    tasks: [{ description: "first task" }],
  };
  const edgePaths = [
    { path: "check_feedback long-poll wake", risk: "the waiter wakes before the signal lands", handling: "re-read after wake" },
    { path: "worker-controlled path text", risk: "a crafted path reads as an instruction" },
  ];

  it("renders each edge path (path, risk, handling) between the design and the tasks", () => {
    const art = mk("spec", { ...base, edgePaths }, { id: "spec_e" });
    useArtifactStore.getState().addArtifact(art);
    render(<SpecArtifact artifact={art} />);
    const section = screen.getByTestId("spec-edge-paths");
    expect(screen.getByText("Edge paths & interaction risks (2)")).toBeInTheDocument();
    expect(screen.getByText("check_feedback long-poll wake")).toBeInTheDocument();
    expect(screen.getByText("the waiter wakes before the signal lands")).toBeInTheDocument();
    expect(screen.getByText("re-read after wake")).toBeInTheDocument();
    // A missing `handling` says so rather than rendering a blank.
    expect(screen.getByText("not stated")).toBeInTheDocument();
    // Prominent placement: after the design, before the tasks.
    const design = screen.getByText("the shape");
    const task = screen.getByText("first task");
    expect(design.compareDocumentPosition(section) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(section.compareDocumentPosition(task) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // Each row is commentable at its own grain.
    expect(section.querySelector('[data-comment-anchor="spec:edge-path:0"]')).not.toBeNull();
    expect(section.querySelector('[data-comment-anchor="spec:edge-path:1"]')).not.toBeNull();
  });

  it("counts a comment on its edge path's sectionId grain, not on a requirement", () => {
    const art = mk("spec", { ...base, edgePaths }, { id: "spec_c" });
    useArtifactStore.setState({
      artifacts: [art],
      comments: {
        [art.id]: [
          {
            id: "c_e", artifactId: art.id, author: "human", content: "what about a second wake?",
            createdAt: new Date().toISOString(),
            target: { artifactId: art.id, sectionId: "spec:edge-path:1" },
          } as any,
        ],
      },
    });
    render(<SpecArtifact artifact={art} />);
    const rows = screen.getByTestId("spec-edge-paths").querySelectorAll("li");
    expect(rows[1]!.textContent).toContain("1");
    expect(rows[0]!.textContent).not.toMatch(/\b1\b/);
    // The popover thread shows it too (CommentTrigger's bare-sectionId arm):
    // without that arm the badge said "1" over an EMPTY thread.
    const trigger = rows[1]!.querySelector('button[aria-label="Add a comment"]') as HTMLButtonElement;
    fireEvent.click(trigger);
    expect(screen.getByText("what about a second wake?")).toBeInTheDocument();
  });

  it("withholds the edge-path composers on a retracted spec, content stays readable", () => {
    const art = mk("spec", { objective: "obj", edgePaths }, { id: "spec_x", status: "retracted" });
    useArtifactStore.getState().addArtifact(art);
    render(<SpecArtifact artifact={art} />);
    expect(screen.getByText("check_feedback long-poll wake")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Ask the agent/i })).not.toBeInTheDocument();
  });

  it("back-compat: an ordinary spec without edgePaths renders no section and no hint", () => {
    render(<SpecArtifact artifact={mk("spec", base)} />);
    expect(screen.queryByTestId("spec-edge-paths")).toBeNull();
    expect(screen.queryByTestId("spec-edge-paths-none")).toBeNull();
    expect(screen.queryByText(/Edge paths/)).toBeNull();
    expect(screen.getByText("first task")).toBeInTheDocument();
  });

  it("a delegate brief without edgePaths gets the gentle 'none declared' hint", () => {
    const context = "Decide alone: naming\nWill ask: schema\nRisk class: low-risk\nWhy: small\nReview: packet";
    render(<SpecArtifact artifact={mk("spec", { ...base, context })} />);
    expect(screen.getByTestId("spec-edge-paths-none")).toHaveTextContent("No edge paths declared");
  });

  it("isDelegateBrief keys off the brief's headed context lines only", () => {
    expect(isDelegateBrief(undefined)).toBe(false);
    expect(isDelegateBrief("Background on the login flow.")).toBe(false);
    expect(isDelegateBrief("**Decide alone:** x\n**Risk class:** trivial")).toBe(true);
  });
});

describe("#571 review — edge-path threads survive a revision (stable id anchors)", () => {
  beforeEach(() => useArtifactStore.getState().reset());

  const cmt = (artifactId: string, sectionId: string, content: string) => ({
    id: `c_${sectionId}`, artifactId, author: "human", content,
    createdAt: "2026-10-23T00:00:00.000Z",
    target: { artifactId, sectionId },
  }) as any;
  const rowFor = (path: string) => screen.getByText(path).closest("li")!;

  it("a v1 comment on edge path id 'wake' stays on 'wake' after v2 inserts a path before it", () => {
    const v1 = mk("spec", {
      objective: "obj",
      edgePaths: [{ id: "wake", path: "long-poll wake", risk: "missed stop" }],
    }, { id: "spec_v1", version: 1, status: "superseded" });
    const v2 = mk("spec", {
      objective: "obj",
      edgePaths: [
        { id: "inert", path: "shared mode", risk: "signal is inert" },
        { id: "wake", path: "long-poll wake", risk: "missed stop" },
      ],
    }, { id: "spec_v2", version: 2, parentId: "spec_v1" });
    useArtifactStore.setState({
      artifacts: [v1, v2],
      comments: { spec_v1: [cmt("spec_v1", "spec:edge-path:wake", "re-read after the wake")] },
    });
    render(<SpecArtifact artifact={v2} />);
    expect(rowFor("long-poll wake").getAttribute("data-comment-anchor")).toBe("spec:edge-path:wake");
    expect(rowFor("long-poll wake").textContent).toContain("1");
    // The inserted row at index 0 does not inherit the thread.
    expect(rowFor("shared mode").textContent).not.toMatch(/\b1\b/);
    fireEvent.click(rowFor("long-poll wake").querySelector('button[aria-label="Add a comment"]') as HTMLButtonElement);
    expect(screen.getByText("re-read after the wake")).toBeInTheDocument();
  });

  it("legacy id-less edge paths fall back to index anchors", () => {
    const art = mk("spec", {
      objective: "obj",
      edgePaths: [{ path: "first legacy", risk: "r" }, { path: "second legacy", risk: "r" }],
    }, { id: "spec_l" });
    useArtifactStore.setState({
      artifacts: [art],
      comments: { spec_l: [cmt("spec_l", "spec:edge-path:1", "legacy thread")] },
    });
    render(<SpecArtifact artifact={art} />);
    expect(rowFor("first legacy").getAttribute("data-comment-anchor")).toBe("spec:edge-path:0");
    expect(rowFor("second legacy").getAttribute("data-comment-anchor")).toBe("spec:edge-path:1");
    expect(rowFor("second legacy").textContent).toContain("1");
    expect(rowFor("first legacy").textContent).not.toMatch(/\b1\b/);
  });
});
