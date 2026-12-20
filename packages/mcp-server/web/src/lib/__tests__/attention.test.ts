import { describe, it, expect } from "vitest";
import type { Artifact, Comment, Request } from "@deeppairing/shared";
import { countUnansweredQuestions } from "@deeppairing/shared";
import { computeAttention, isDelegateBriefArtifact, orderedPendingArtifacts, type AttentionInput, type SummaryLane } from "../attention";
import { ifIgnoredFor } from "../attentionCopy";
import { computePending, REVIEWABLE_TYPES } from "../pending";
import { parseReviewMode, selectGoverningBrief } from "../governingBrief";

/**
 * #430 PR 1a — the shared attention selector (docs/design/attention-hierarchy.md
 * §4.1, §4.3). Parity with today's counters, the "+N high decision" rule,
 * oldest-first ordering, and every lane combination of the precedence rules.
 */
let seq = 0;
const ts = () => `2026-06-01T00:${String(seq++).padStart(2, "0")}:00.000Z`;
function art(type: string, status: string, over: Partial<Artifact> & Record<string, unknown> = {}): Artifact {
  const id = (over.id as string) ?? `${type}_${status}_${seq}`;
  return {
    id, sessionId: "s1", type, version: 1, parentId: null, title: `${type} ${status}`, status,
    content: {}, agentReasoning: null, createdAt: ts(), updatedAt: ts(), ...over,
  } as Artifact;
}
function question(id: string, artifactId: string, over: Partial<Comment> = {}): Comment {
  return {
    id, sessionId: "s1", target: { artifactId }, parentCommentId: null, author: "human",
    content: `q ${id}`, acknowledged: false, createdAt: ts(), intent: "question", ...over,
  } as Comment;
}

const TYPES = [...REVIEWABLE_TYPES, "explainer", "debrief", "reasoning"];
const STATUSES = ["draft", "reviewing", "approved", "revised", "rejected", "superseded", "retracted", "obsolete"];

describe("parity with today's counters (no counting rule changes in PR 1a)", () => {
  it("#837 tolerates open questions with no timestamp in older sessions", () => {
    const comments = { v1: [question("recent", "v1"), question("legacy", "v1", { createdAt: undefined })] };
    const attention = computeAttention({ artifacts: [], comments });
    expect(attention.lanes.waiting.map((item) => item.id)).toEqual(["legacy", "recent"]);
  });

  it("#837 scopes general questions to the displayed session and follows answers across versions only within one worker", () => {
    const comments = {
      __session__: [question("mine", "__session__"), question("other", "__session__", { sessionId: "s2" })],
      v1: [question("old", "v1"), question("still-open", "v1")],
      v2: [question("answer", "v2", { parentCommentId: "old", author: "agent", intent: undefined })],
      sibling: [question("foreign", "sibling", { parentCommentId: "still-open", sessionId: "s2", author: "agent", intent: undefined })],
    };
    const waiting = (input: Partial<AttentionInput>) =>
      computeAttention({ artifacts: [], comments, ...input }).lanes.waiting.map((q) => q.id);
    expect(waiting({ boundSessionId: null })).toEqual(["still-open"]);
    expect(waiting({ boundSessionId: "s1" })).toEqual(["mine", "still-open"]);
    const replay = computeAttention({
      artifacts: [], comments, boundSessionId: "s1", system: { replay: true, replaySessionId: "s2" },
    });
    expect(replay.lanes.waiting.map((q) => [q.id, q.sessionLabel]))
      .toEqual([["other", undefined], ["still-open", "s1"]]);
  });

  it("informational debriefs remain Read across snapshot/offline projection while questions remain Waiting", () => {
    const report = art("debrief", "draft", { id: "report" });
    const comments = { report: [question("report_q", "report")] };
    for (const system of [{}, { disconnected: true }, { replay: true }]) {
      const snapshot = JSON.parse(JSON.stringify({ artifacts: [report], comments, system }));
      const attention = computeAttention(snapshot);
      expect(attention.lanes.decide).toEqual([]);
      expect(attention.lanes.read.map((a) => a.id)).toContain("report");
      expect(attention.lanes.waiting.some((a) => a.kind === "question")).toBe(true);
    }
    expect(report.status).toBe("draft");
  });

  it("Decide == computePending's drafts for every type × status", () => {
    seq = 0;
    const artifacts = TYPES.flatMap((t) => STATUSES.map((s) => art(t, s)));
    const pending = computePending(artifacts);
    const a = computeAttention({ artifacts });
    expect(a.lanes.decide.length).toBe(pending.total);
    expect(new Set(a.lanes.decide.map((d) => d.id))).toEqual(new Set(pending.drafts.map((d) => d.id)));
    expect(orderedPendingArtifacts(artifacts, a).map((d) => d.id)).toEqual(a.lanes.decide.map((d) => d.id));
    expect(new Set(orderedPendingArtifacts(artifacts))).toEqual(new Set(pending.drafts));
  });

  it("Read holds exactly the drafts that are not awaiting review (explainer, reasoning) — PR 0's dot rule", () => {
    seq = 0;
    const artifacts = TYPES.flatMap((t) => STATUSES.map((s) => art(t, s)));
    const read = computeAttention({ artifacts }).lanes.read;
    expect(new Set(read.map((r) => r.id))).toEqual(
      new Set(artifacts.filter((x) => x.status === "draft" && !REVIEWABLE_TYPES.has(x.type)).map((x) => x.id)),
    );
  });

  it("Waiting's question count == the shared thread-aware countUnansweredQuestions (App header count)", () => {
    seq = 0;
    const comments: Record<string, Comment[]> = {
      a1: [
        question("q1", "a1"),
        // answered by an agent reply → not open
        question("q2", "a1"),
        { ...question("r2", "a1"), author: "agent", intent: undefined, parentCommentId: "q2" } as Comment,
        // resolved by the human → not open
        question("q3", "a1", { humanResolvedAt: ts() } as Partial<Comment>),
      ],
      __session__: [question("q4", "__session__")],
    };
    const a = computeAttention({ artifacts: [], comments, boundSessionId: "s1" });
    const questions = a.lanes.waiting.filter((w) => w.kind === "question");
    expect(questions.length).toBe(countUnansweredQuestions(Object.values(comments).flat()));
    expect(questions.map((q) => q.id).sort()).toEqual(["q1", "q4"]);
  });

  it.each([
    // #430 PR 1c (review of #448) — consecutive questions in ONE thread, so the
    // parity claim holds beyond one-question threads.
    ["A: Q1 then an open follow-up Q2", [["q1"], ["q2", { parentCommentId: "q1" }]], ["q1", "q2"]],
    ["B: Q1 then a human-resolved follow-up Q2", [["q1"], ["q2", { parentCommentId: "q1", humanResolvedAt: "2026-06-01T01:00:00.000Z" }]], ["q1"]],
    ["C: an agent reply after both", [["q1"], ["q2", { parentCommentId: "q1" }], ["r", { parentCommentId: "q2", author: "agent", intent: undefined }]], []],
  ] as const)("Waiting questions == countUnansweredQuestions — %s", (_name, spec, open) => {
    seq = 0;
    const list = spec.map(([id, over]) => question(id, "a1", (over ?? {}) as Partial<Comment>));
    const a = computeAttention({ artifacts: [], comments: { a1: list } });
    const questions = a.lanes.waiting.filter((w) => w.kind === "question");
    expect(questions.length).toBe(countUnansweredQuestions(list));
    expect(questions.map((q) => q.id).sort()).toEqual([...open]);
  });

  it("Waiting also holds unserved requests and `revised` artifacts; served requests drop out", () => {
    seq = 0;
    const requests = [
      { id: "r_open", text: "explain", intent: "explain", createdAt: ts() },
      { id: "r_done", text: "plan", intent: "plan", createdAt: ts(), servedByArtifactId: "x" },
    ] as Request[];
    const a = computeAttention({ artifacts: [art("plan", "revised", { id: "rev" })], requests });
    expect(a.lanes.waiting.map((w) => [w.id, w.kind])).toEqual([["r_open", "request"], ["rev", "revision"]]);
  });
});

describe("most-consequential-first `next` (#430 slice 1) and the '+N high decision' count", () => {
  it("projects the same draft order for shuffled input, missing/tied timestamps and a held lead", () => {
    const artifacts = [
      art("research", "draft", { id: "finding", createdAt: "2026-01-01T00:00:00.000Z" }),
      art("decision", "draft", { id: "d_b", createdAt: undefined }),
      art("plan", "draft", { id: "d_a", createdAt: undefined }),
      art("decision", "draft", { id: "d_later", createdAt: "2026-06-01T00:00:00.000Z" }),
      art("debrief", "draft", { id: "read" }),
      art("decision", "approved", { id: "done" }),
    ];
    const expected = ["d_a", "d_b", "d_later", "finding"];
    for (const input of [artifacts, [...artifacts].reverse()]) {
      const attention = computeAttention({ artifacts: input, system: {
        holds: [{ id: "ask", title: "Terminal", at: "", terminal: true }],
      } });
      expect(attention.next?.id).toBe("ask");
      expect(orderedPendingArtifacts(input, attention).map((a) => a.id)).toEqual(expected);
      expect(orderedPendingArtifacts(input).map((a) => a.id)).toEqual(expected);
      expect(computePending(input).total).toBe(4);
    }
  });

  it("next is the OLDEST item of the most consequential tier — a blocking item outranks an older finding", () => {
    const artifacts = [
      art("decision", "draft", { id: "d_new", createdAt: "2026-06-01T03:00:00.000Z", content: { stakes: "high" } }),
      art("research", "draft", { id: "r_old", createdAt: "2026-06-01T01:00:00.000Z" }),
      art("plan", "draft", { id: "p_mid", createdAt: "2026-06-01T02:00:00.000Z" }),
    ];
    const a = computeAttention({ artifacts });
    // Blocking tier (plan, decision) oldest-first, then the non-blocking review.
    expect(a.lanes.decide.map((d) => d.id)).toEqual(["p_mid", "d_new", "r_old"]);
    expect(a.next?.id).toBe("p_mid");
    expect(a.lanes.decide.map((d) => d.kind)).toEqual(["review-blocking", "decision", "review"]);
  });

  it("within a tier it is oldest first, whatever the input order; timestamp ties break by id", () => {
    const t0 = "2026-06-01T01:00:00.000Z";
    const artifacts = [
      art("research", "draft", { id: "r_b", createdAt: t0 }),
      art("research", "draft", { id: "r_a", createdAt: t0 }),
      art("research", "draft", { id: "r_first", createdAt: "2026-06-01T00:30:00.000Z" }),
    ];
    expect(computeAttention({ artifacts }).lanes.decide.map((d) => d.id)).toEqual(["r_first", "r_a", "r_b"]);
    expect(computeAttention({ artifacts: [...artifacts].reverse() }).lanes.decide.map((d) => d.id)).toEqual(["r_first", "r_a", "r_b"]);
  });

  it("the order changes nothing that is counted: Decide size, high count and every lane are the same sets", () => {
    const artifacts = [
      art("research", "draft", { id: "f", createdAt: "2026-06-01T01:00:00.000Z" }),
      art("decision", "draft", { id: "d", createdAt: "2026-06-01T02:00:00.000Z", content: { stakes: "high" } }),
      art("explainer", "draft", { id: "e", createdAt: "2026-06-01T03:00:00.000Z" }),
    ];
    const a = computeAttention({ artifacts });
    expect(a.lanes.decide.length).toBe(computePending(artifacts).total);
    expect(new Set(a.lanes.decide.map((d) => d.id))).toEqual(new Set(computePending(artifacts).drafts.map((d) => d.id)));
    expect(a.lanes.read.map((r) => r.id)).toEqual(["e"]);
  });

  it("counts only open DECISIONS with stakes 'high' — never findings' significance, never `next` itself", () => {
    const artifacts = [
      art("decision", "draft", { id: "d1", createdAt: "2026-06-01T01:00:00.000Z", content: { stakes: "high" } }),
      art("decision", "draft", { id: "d2", createdAt: "2026-06-01T02:00:00.000Z", content: { stakes: "high" } }),
      art("decision", "draft", { id: "d3", createdAt: "2026-06-01T03:00:00.000Z", content: { stakes: "medium" } }),
      art("decision", "draft", { id: "d4", createdAt: "2026-06-01T04:00:00.000Z", content: {} }),
      art("decision", "approved", { id: "d5", createdAt: "2026-06-01T05:00:00.000Z", content: { stakes: "high" } }),
      ...[6, 7, 8, 9, 10].map((i) => art("research", "draft", {
        id: `f${i}`, createdAt: `2026-06-01T1${i - 6}:00:00.000Z`,
        content: { findings: [{ significance: "high" }] },
      })),
    ];
    const a = computeAttention({ artifacts });
    expect(a.next?.id).toBe("d1");
    // d2 only: d1 is `next`, d3 medium, d4 unset, d5 resolved, findings don't count.
    expect(a.highDecisionsBeyondNext).toBe(1);
    expect(a.line.summary[0]).toEqual({ lane: "high-decision", count: 1 });
  });

  it("a later high decision outranks an older finding, so it is `next` and not counted again", () => {
    const artifacts = [
      art("research", "draft", { id: "f", createdAt: "2026-06-01T01:00:00.000Z" }),
      art("decision", "draft", { id: "d", createdAt: "2026-06-01T02:00:00.000Z", content: { stakes: "high" } }),
    ];
    const a = computeAttention({ artifacts });
    expect(a.next?.id).toBe("d");
    expect(a.highDecisionsBeyondNext).toBe(0);
  });

  it("projects the high cue from Next and the visible selection without changing Decide", () => {
    // Legacy empty IDs stay in Decide but cannot be opened from the high cue.
    const artifacts = ["lead", "shown", "other", ""].map((id, index) =>
      art("decision", "draft", { id, createdAt: `2026-06-01T0${index}:00:00.000Z`, content: { stakes: "high" } }),
    );
    const cases = [
      { visibleSelectedArtifactId: null, candidates: ["shown", "other"] },
      { visibleSelectedArtifactId: "lead", candidates: ["shown", "other"] },
      { visibleSelectedArtifactId: "shown", candidates: ["other"] },
      { visibleSelectedArtifactId: "missing", candidates: ["shown", "other"] },
    ];
    for (const { visibleSelectedArtifactId, candidates } of cases) {
      const attention = computeAttention({ artifacts, visibleSelectedArtifactId });
      expect(attention.next?.id).toBe("lead");
      expect(attention.highDecisionCandidates.map((item) => item.id)).toEqual(candidates);
      expect(attention.line.summary.slice(0, 2)).toEqual([
        { lane: "high-decision", count: candidates.length }, { lane: "decide", count: 4 },
      ]);
      expect(attention.lanes.decide.map((item) => item.id)).toEqual(["lead", "shown", "other", ""]);
    }
  });

  it("when `next` is an older blocking plan, every high decision behind it counts", () => {
    const artifacts = [
      art("plan", "draft", { id: "p", createdAt: "2026-06-01T01:00:00.000Z" }),
      art("decision", "draft", { id: "d", createdAt: "2026-06-01T02:00:00.000Z", content: { stakes: "high" } }),
    ];
    const a = computeAttention({ artifacts });
    expect(a.next?.id).toBe("p");
    expect(a.highDecisionsBeyondNext).toBe(1);
  });
});

describe("#430 slice 1 — a terminal-held hook `ask` is in the blocking tier (Astra condition 3)", () => {
  it("it outranks an older finding and holds the primary slot; Decide/high counts are unchanged", () => {
    const artifacts = [
      art("research", "draft", { id: "f", createdAt: "2026-06-01T01:00:00.000Z" }),
      art("decision", "draft", { id: "d", createdAt: "2026-06-01T04:00:00.000Z", content: { stakes: "high" } }),
    ];
    const holds = [{ id: "h", title: "asked about x", at: "2026-06-01T02:00:00.000Z", terminal: true }];
    const a = computeAttention({ artifacts, system: { holds } });
    expect(a.next?.id).toBe("h");
    expect(a.next?.terminal).toBe(true);
    expect(a.line.primary.lane).toBe("held");
    expect(a.lanes.decide.length).toBe(2);
    expect(a.lanes.held.map((x) => x.id)).toEqual(["h"]);
    // The later high decision is still pinned, and Decide still shows its count.
    expect(a.line.summary.slice(0, 2)).toEqual([{ lane: "high-decision", count: 1 }, { lane: "decide", count: 2 }]);
  });

  it("an older blocking draft still leads a newer terminal hold (oldest within the tier)", () => {
    const artifacts = [art("plan", "draft", { id: "p", createdAt: "2026-06-01T01:00:00.000Z" })];
    const a = computeAttention({ artifacts, system: { holds: [{ id: "h", title: "t", at: "2026-06-01T02:00:00.000Z", terminal: true }] } });
    expect(a.next?.id).toBe("p");
    expect(a.line.primary.lane).toBe("decide");
  });

  it("an ordinary (non-terminal) stance hold never becomes `next`", () => {
    const a = computeAttention({ artifacts: [], system: { holds: [{ id: "h", title: "t", at: "2026-06-01T02:00:00.000Z" }] } });
    expect(a.next).toBeNull();
    expect(a.line.primary.lane).toBe("held");
  });
});

describe("own-code review pages", () => {
  const page = art("page", "draft", { id: "page", presentedBy: "worker", createdAt: "2026-06-01T01:00:00Z" });
  const diff = art("changeset", "draft", {
    id: "diff", presentedBy: "worker", createdAt: "2026-06-01T03:00:00Z", content: { reviewPageId: page.id },
  });

  it("leads with the exact page at the diff's slot without changing either tier or count", () => {
    const other = art("page", "draft", { id: "other", createdAt: "2026-06-01T00:00:00Z" });
    const artifacts = [diff, other, page];
    const a = computeAttention({ artifacts, visibleSelectedArtifactId: page.id });
    expect(a.next).toMatchObject({ id: page.id, kind: "review" });
    expect(ifIgnoredFor(a.next!, "live")).toBe("The code it introduces comes next and still needs your approval");
    expect(ifIgnoredFor(a.lanes.decide[2]!, "live")).toBe("Not blocking — Claude can keep working");
    expect(a.line.primary.item).toBe(a.next);
    expect(a.lanes.decide.map((i) => [i.id, i.kind])).toEqual([
      ["page", "review"], ["diff", "review-blocking"], ["other", "review"],
    ]);
    expect(orderedPendingArtifacts(artifacts).map((i) => i.id)).toEqual(["page", "diff", "other"]);
    expect(a.line.summary).toContainEqual({ lane: "decide", count: 3 });
  });

  it("keeps older blockers and terminal holds ahead of the pair, newer holds behind", () => {
    const plan = art("plan", "draft", { id: "plan", createdAt: "2026-06-01T02:00:00Z" });
    expect(orderedPendingArtifacts([page, diff, plan]).map((i) => i.id)).toEqual(["plan", "page", "diff"]);
    const withHold = (at: string) => computeAttention({
      artifacts: [page, diff], system: { holds: [{ id: "hold", title: "Terminal", at, terminal: true }] },
    });
    expect(withHold(plan.createdAt).next?.id).toBe("hold");
    expect(withHold("2026-06-01T04:00:00Z").next?.id).toBe(page.id);
  });

  it("does not promote an unrelated, replaced, decided or differently owned page", () => {
    for (const candidate of [
      { ...page, id: "different" }, { ...page, sessionId: "another-session" },
      { ...page, presentedBy: "different-worker" }, { ...page, type: "research" as const },
      { ...page, status: "approved" as const }, { ...page, status: "superseded" as const },
    ]) {
      expect(computeAttention({ artifacts: [candidate, diff] }).next?.id).toBe(diff.id);
    }
  });

  it("follows a page's actual revisions, stopping at a verdict, fork or different worker", () => {
    const first = { ...page, status: "superseded" as const };
    const second = { ...first, id: "v2", parentId: first.id, version: 2 };
    const latest = { ...page, id: "v3", parentId: second.id, version: 3 };
    const next = (...versions: Artifact[]) => computeAttention({ artifacts: [diff, first, ...versions] }).next?.id;
    expect(next(latest, second)).toBe(latest.id);
    expect(next(latest)).toBe(diff.id);
    expect(next(second, { ...latest, status: "approved" })).toBe(diff.id);
    expect(next(second, { ...latest, presentedBy: "someone-else" })).toBe(diff.id);
    expect(next(second, latest, { ...latest, id: "other" })).toBe(diff.id);
    expect(next({ ...second, parentId: first.id }, { ...latest, sessionId: "other" })).toBe(diff.id);
  });

  it("inserts a shared page once and ignores the hint for external reviews", () => {
    const chunk = { ...diff, id: "diff2" };
    expect(orderedPendingArtifacts([chunk, page, diff]).map((a) => a.id)).toEqual(["page", "diff", "diff2"]);
    const external = { ...diff, content: { reviewIntent: "external", reviewPageId: page.id } };
    const older = art("research", "draft", { id: "older", createdAt: "2026-06-01T00:00:00Z" });
    expect(orderedPendingArtifacts([external, page, older]).map((a) => a.id)).toEqual(["older", "page", "diff"]);
  });
});

describe("#430 slice 1 — the delegate brief is blocking", () => {
  const BRIEF_CONTEXT = "Decide alone: naming\nWill ask: none\nRisk class: escalated\nWhy: touches the hook\nReview: packet";

  it("someone else's PR diff doesn't outrank the page that introduces it; your own changeset still does", () => {
    const page = art("page", "draft", { id: "page", createdAt: "2026-06-01T01:00:00.000Z" });
    const diff = (content: Record<string, unknown>) =>
      art("changeset", "draft", { id: "diff", createdAt: "2026-06-01T02:00:00.000Z", content });
    const external = [page, diff({ reviewIntent: "external" })];
    expect(computeAttention({ artifacts: external, comments: {} }).next).toMatchObject({ id: "page" });
    expect(orderedPendingArtifacts(external).map((x) => x.id)).toEqual(["page", "diff"]);
    // A revision of that page keeps its place in the queue.
    const revised = [
      { ...page, status: "superseded" as const },
      diff({ reviewIntent: "external" }),
      art("page", "draft", { id: "page2", parentId: "page", version: 2, createdAt: "2026-06-01T03:00:00.000Z" }),
    ];
    expect(orderedPendingArtifacts(revised).map((x) => x.id)).toEqual(["page2", "diff"]);
    const own = computeAttention({ artifacts: [page, diff({})], comments: {} });
    expect(own.next).toMatchObject({ id: "diff", kind: "review-blocking" });
  });

  it("a DRAFT brief is `review-blocking` and outranks an older finding", () => {
    const artifacts = [
      art("research", "draft", { id: "f", createdAt: "2026-06-01T01:00:00.000Z" }),
      art("spec", "draft", { id: "brief", createdAt: "2026-06-01T02:00:00.000Z", content: { objective: "o", requirements: [], context: BRIEF_CONTEXT } }),
    ];
    const a = computeAttention({ artifacts });
    expect(a.lanes.decide.find((d) => d.id === "brief")?.kind).toBe("review-blocking");
    expect(a.next?.id).toBe("brief");
  });

  it("an ordinary spec (no `Review:` line) stays a non-blocking review", () => {
    const a = computeAttention({ artifacts: [art("spec", "draft", { id: "s", content: { objective: "o", requirements: [], context: "Some background.\nWe should review this." } })] });
    expect(a.next?.kind).toBe("review");
  });

  it("uses the governing strip's SEMANTIC marker (parseReviewMode), not its approved/started eligibility", () => {
    const draft = art("spec", "draft", { id: "b1", content: { objective: "o", requirements: [], context: BRIEF_CONTEXT } });
    // The strip does not show a fresh, unstarted draft brief…
    expect(selectGoverningBrief([draft])).toBeNull();
    // …but it is the same kind of artifact the strip shows once approved.
    expect(parseReviewMode((draft.content as { context: string }).context)).toBe("packet");
    expect(isDelegateBriefArtifact(draft)).toBe(true);
    const approved = { ...draft, status: "approved" } as Artifact;
    expect(selectGoverningBrief([approved])?.id).toBe("b1");
    expect(isDelegateBriefArtifact(approved)).toBe(true);
    expect(isDelegateBriefArtifact(art("plan", "draft", { content: { context: BRIEF_CONTEXT } }))).toBe(false);
  });
});

describe("#430 slice 1 — demo / sample items are labelled, never re-ranked or re-counted", () => {
  it("an item from a demo_ session carries `demo`; a live one does not; counts are unchanged", () => {
    const artifacts = [
      art("research", "draft", { id: "demo_f", sessionId: "demo_1", createdAt: "2026-06-01T01:00:00.000Z" }),
      art("research", "draft", { id: "live_f", sessionId: "s1", createdAt: "2026-06-01T02:00:00.000Z" }),
    ];
    const a = computeAttention({ artifacts });
    expect(a.lanes.decide.map((d) => [d.id, d.demo ?? false])).toEqual([["demo_f", true], ["live_f", false]]);
    // Demo is a label, not a priority: the older demo item stays `next` in its tier.
    expect(a.next?.id).toBe("demo_f");
    expect(a.lanes.decide.length).toBe(computePending(artifacts).total);
  });

  it("the client-side sample fixture labels only its own sessions (classifyProvenance's rule)", () => {
    const artifacts = [
      art("research", "draft", { id: "fixture", sessionId: "sample_sess" }),
      art("research", "draft", { id: "real", sessionId: "s1" }),
    ];
    const a = computeAttention({ artifacts, sample: { content: true, sessionIds: ["sample_sess"] } });
    expect(a.lanes.decide.find((d) => d.id === "fixture")?.demo).toBe(true);
    expect(a.lanes.decide.find((d) => d.id === "real")?.demo).toBeUndefined();
    expect(computeAttention({ artifacts }).lanes.decide.some((d) => d.demo)).toBe(false);
  });
});

describe("§4.3 worked table — the doc's rows, literally", () => {
  // Test-side RENDERER only: maps the selector's structured line to the doc's
  // tokens one-to-one. It makes no precedence decisions — every expected string
  // below is copied from docs/design/attention-hierarchy.md §4.3's worked table
  // (with the doc's "…" / "<artifact>" / "next" placeholders filled in).
  const PREFIX: Record<string, string> = {
    disconnected: "⚠ DISCONNECTED", "stale-daemon": "⚠ STALE DAEMON", replay: "REPLAY",
    "session-conflict": "⚠ SESSION CONFLICT", "snapshot-unavailable": "⚠ SNAPSHOT UNAVAILABLE",
  };
  const SUMMARY: Record<SummaryLane, (n: number) => string> = {
    "high-decision": (n) => `+${n} high decision`, decide: (n) => `Decide ${n}`, flags: (n) => `⚠ flags ${n}`,
    waiting: (n) => `Waiting ${n}`, held: (n) => `Held ${n}`, read: (n) => `Read ${n}`,
  };
  function render(input: AttentionInput): string {
    const { line } = computeAttention(input);
    const p = line.primary;
    const primary =
      p.lane === "decide" ? `▲ ${p.item!.title}`
      : p.lane === "flag" ? `⚠ Possible secret in ${p.item!.title}`
      : p.lane === "waiting" ? "◌ WAITING ON CLAUDE"
      : p.lane === "held" ? "■ HELD"
      : "◇ Nothing needs you";
    return [line.prefix ? PREFIX[line.prefix] : null, primary, ...line.summary.map((x) => SUMMARY[x.lane](x.count))]
      .filter(Boolean)
      .join(" · ");
  }

  // Every lane that is present holds TWO items, so the summary counts are real.
  type State = {
    failure?: "disconnected" | "staleDaemon" | "replay";
    decide?: boolean; flag?: boolean; waiting?: boolean; held?: boolean; read?: boolean;
  };
  function state(st: State): AttentionInput {
    seq = 0;
    const artifacts: Artifact[] = [];
    if (st.decide) {
      artifacts.push(art("research", "draft", { id: "d1", title: "Oldest finding" }));
      artifacts.push(art("decision", "draft", { id: "d2", title: "Store choice", content: { stakes: "high" } }));
      artifacts.push(art("plan", "draft", { id: "d3", title: "Rollout plan" }));
    }
    if (st.flag) {
      artifacts.push(art("research", "approved", { id: "s1", title: "Config dump", secretWarnings: [{ label: "k", line: 1 }] } as any));
      artifacts.push(art("spec", "superseded", { id: "s2", title: "Old spec", secretWarnings: [{ label: "k", line: 2 }] } as any));
    }
    if (st.read) {
      artifacts.push(art("explainer", "draft", { id: "e1" }));
      artifacts.push(art("reasoning", "draft", { id: "e2" }));
    }
    const comments: Record<string, Comment[]> = st.waiting ? { a: [question("q1", "a")], b: [question("q2", "b")] } : {};
    const holds = st.held ? [{ id: "h1", title: "held one", at: ts() }, { id: "h2", title: "held two", at: ts() }] : [];
    return { artifacts, comments, system: { ...(st.failure ? { [st.failure]: true } : {}), holds } };
  }

  // [doc row, state, exact line]. "any" rows are instantiated with the lanes PRESENT.
  const ROWS: [string, State, string][] = [
    ["— ✓ any any any", { decide: true, flag: true, waiting: true, held: true, read: true },
      "▲ Store choice · Decide 3 · ⚠ flags 2 · Waiting 2 · Held 2 · Read 2"],
    ["✓ ✓ any any any", { failure: "disconnected", decide: true, flag: true, waiting: true, held: true, read: true },
      "⚠ DISCONNECTED · ▲ Store choice · Decide 3 · ⚠ flags 2 · Waiting 2 · Held 2 · Read 2"],
    ["— — ✓ any any", { flag: true, waiting: true, held: true, read: true },
      "⚠ Possible secret in Config dump · Waiting 2 · Held 2 · Read 2"],
    ["✓ — ✓ any any", { failure: "staleDaemon", flag: true, waiting: true, held: true, read: true },
      "⚠ STALE DAEMON · ⚠ Possible secret in Config dump · Waiting 2 · Held 2 · Read 2"],
    ["— — — ✓ —", { waiting: true, read: true }, "◌ WAITING ON CLAUDE · Read 2"],
    ["— — — ✓ ✓", { waiting: true, held: true, read: true }, "◌ WAITING ON CLAUDE · Held 2 · Read 2"],
    ["✓ — — ✓ any", { failure: "disconnected", waiting: true, held: true, read: true },
      "⚠ DISCONNECTED · ◌ WAITING ON CLAUDE · Held 2 · Read 2"],
    ["— — — — ✓", { held: true, read: true }, "■ HELD · Read 2"],
    ["✓ — — — ✓", { failure: "replay", held: true, read: true }, "REPLAY · ■ HELD · Read 2"],
    ["— — — — —", { read: true }, "◇ Nothing needs you · Read 2"],
    ["✓ — — — —", { failure: "disconnected", read: true }, "⚠ DISCONNECTED · ◇ Nothing needs you · Read 2"],
    // "Read is shown only when non-empty".
    ["— — — — — (no Read)", {}, "◇ Nothing needs you"],
  ];

  it.each(ROWS)("doc row %s", (_row, st, line) => {
    expect(render(state(st))).toBe(line);
  });

  it("'+N high decision' is absent when `next` is the only high-stakes decision", () => {
    seq = 0;
    const input: AttentionInput = { artifacts: [
      art("decision", "draft", { id: "only", title: "Store choice", content: { stakes: "high" } }),
      art("research", "draft", { id: "later", title: "A later finding" }),
    ] };
    expect(render(input)).toBe("▲ Store choice · Decide 2");
  });
});

describe("§4.3 invariants over all 32 System × Decide × Flag × Waiting × Held combinations (× Read)", () => {
  type Combo = { failure: boolean; decide: boolean; flag: boolean; waiting: boolean; held: boolean; read: boolean };
  const combos: Combo[] = [];
  for (let m = 0; m < 64; m++) {
    combos.push({ failure: !!(m & 1), decide: !!(m & 2), flag: !!(m & 4), waiting: !!(m & 8), held: !!(m & 16), read: !!(m & 32) });
  }
  const FAILURES = ["disconnected", "staleDaemon", "replay"] as const;
  function build(c: Combo, k: number): AttentionInput {
    seq = 0;
    const artifacts: Artifact[] = [];
    if (c.decide) artifacts.push(art("research", "draft", { id: "dec1" }), art("decision", "draft", { id: "dec2", content: { stakes: "high" } }));
    if (c.flag) artifacts.push(art("research", "approved", { id: "sec", secretWarnings: [{ label: "k", line: 1 }] } as any));
    if (c.read) artifacts.push(art("explainer", "draft", { id: "exp" }));
    return {
      artifacts,
      comments: c.waiting ? { a: [question("q", "a")] } : {},
      system: { ...(c.failure ? { [FAILURES[k % 3]!]: true } : {}), holds: c.held ? [{ id: "h", title: "held", at: ts() }] : [] },
    };
  }
  const ORDER: SummaryLane[] = ["high-decision", "decide", "flags", "waiting", "held", "read"];

  it("covers all 32 combinations (×2 for Read)", () => {
    expect(new Set(combos.map((c) => `${c.failure}${c.decide}${c.flag}${c.waiting}${c.held}`)).size).toBe(32);
  });

  it.each(combos.map((c, k) => [
    `failure=${+c.failure} decide=${+c.decide} flag=${+c.flag} waiting=${+c.waiting} held=${+c.held} read=${+c.read}`, c, k,
  ] as const))("%s", (_name, c, k) => {
    const { line } = computeAttention(build(c, k));
    const shown = new Set<string>([line.primary.lane, ...line.summary.map((s) => s.lane)]);
    // A failure prefix is present iff there is a System failure.
    expect(line.prefix !== null).toBe(c.failure);
    // Owed-by-you work is never covered: Decide, when present, is primary.
    expect(line.primary.lane === "decide").toBe(c.decide);
    // A hold is never primary while Decide or Waiting is non-empty; a flag never while Decide is.
    if (c.decide || c.waiting) expect(line.primary.lane).not.toBe("held");
    if (c.decide) expect(line.primary.lane).not.toBe("flag");
    // Nothing needs you ⇔ nothing is owed, flagged, waiting or held.
    expect(line.primary.lane === "nothing").toBe(!c.decide && !c.flag && !c.waiting && !c.held);
    // Every non-empty lane is visible somewhere on the line; no empty lane is.
    expect(shown.has("flag") || shown.has("flags")).toBe(c.flag);
    expect(shown.has("waiting")).toBe(c.waiting);
    expect(shown.has("held")).toBe(c.held);
    expect(shown.has("read")).toBe(c.read);
    // The summary never repeats a lane and keeps the fixed order.
    const lanes = line.summary.map((s) => s.lane);
    expect(lanes).toEqual([...lanes].sort((a, b) => ORDER.indexOf(a) - ORDER.indexOf(b)));
    expect(new Set(lanes).size).toBe(lanes.length);
  });

  it("several failures at once: one prefix, in the fixed order (disconnected first, replay last)", () => {
    const a = computeAttention({ artifacts: [], system: { replay: true, staleDaemon: true, disconnected: true } });
    expect(a.line.prefix).toBe("disconnected");
    expect(computeAttention({ artifacts: [], system: { replay: true, staleDaemon: true } }).line.prefix).toBe("stale-daemon");
    expect(computeAttention({ artifacts: [], system: { replay: true } }).line.prefix).toBe("replay");
  });

  it("a possible-secret flag on a pending draft marks the Decide item and is counted as a flag — never a second Decide item", () => {
    seq = 0;
    const a = computeAttention({ artifacts: [art("plan", "draft", { id: "p", secretWarnings: [{ label: "k", line: 1 }] } as any)] });
    expect(a.lanes.decide.map((d) => d.id)).toEqual(["p"]);
    expect(a.next?.flags).toEqual(["possible-secret"]);
    expect(a.line.summary.map((s) => s.lane)).toEqual(["decide", "flags"]);
  });
});
