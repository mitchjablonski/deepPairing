import { describe, it, expect } from "vitest";
import { buildGitHubReviewPayload, formatSessionMarkdown, neutralizeVoice } from "../format-markdown.js";
import type { Artifact, Comment } from "@deeppairing/shared";

function makeState(overrides: {
  artifacts?: Artifact[];
  comments?: Comment[];
  decisions?: any[];
  planReviews?: any[];
} = {}) {
  return {
    sessionId: "test_session",
    artifacts: overrides.artifacts ?? [],
    comments: overrides.comments ?? [],
    decisions: overrides.decisions ?? [],
    planReviews: overrides.planReviews ?? [],
  };
}

function makeArtifact(type: string, title: string, content: any, status = "approved"): Artifact {
  return {
    id: `art_${type}_1`,
    sessionId: "test_session",
    type: type as any,
    version: 1,
    parentId: null,
    title,
    status: status as any,
    content,
    agentReasoning: null,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  };
}

describe("formatSessionMarkdown", () => {
  describe("pr-description format", () => {
    it("includes decisions and plan steps", () => {
      const state = makeState({
        artifacts: [
          makeArtifact("plan", "Auth Refactor", {
            steps: [{ description: "Create service", files: ["/src/auth.ts"], reasoning: "Clean" }],
          }),
        ],
        decisions: [{
          decisionId: "d1",
          artifactId: "a1",
          context: "Pattern choice",
          options: [{ id: "a", title: "Service" }, { id: "b", title: "Inline" }],
          response: { optionId: "a", reasoning: "Cleaner" },
          createdAt: "2026-01-01T00:00:00Z",
        }],
      });

      const md = formatSessionMarkdown(state, "pr-description");
      expect(md).toContain("## Summary");
      expect(md).toContain("Pattern choice");
      expect(md).toContain("Service");
      expect(md).toContain("Create service");
      expect(md).toContain("deepPairing");
    });

    it("includes high-significance findings", () => {
      const state = makeState({
        artifacts: [
          makeArtifact("research", "Security Audit", {
            summary: "Issues found",
            findings: [
              { category: "Security", title: "Weak Hashing", detail: "bcrypt 10 rounds", significance: "high" },
              { category: "Style", title: "Naming", detail: "Minor", significance: "low" },
            ],
          }),
        ],
      });

      const md = formatSessionMarkdown(state, "pr-description");
      expect(md).toContain("Weak Hashing");
      expect(md).not.toContain("Naming"); // Low significance excluded
    });
  });

  describe("adr format", () => {
    it("includes context, decision, and consequences", () => {
      const state = makeState({
        artifacts: [
          makeArtifact("research", "Analysis", {
            summary: "Auth needs work",
            findings: [{ category: "Security", title: "Weak Hashing", detail: "10 rounds", impact: "Crackable" }],
          }),
          makeArtifact("plan", "Plan", {
            steps: [{ description: "Add argon2", reasoning: "OWASP recommended" }],
          }),
        ],
        decisions: [{
          decisionId: "d1",
          artifactId: "a1",
          context: "Hash algorithm",
          options: [
            { id: "a", title: "Argon2", description: "Modern" },
            { id: "b", title: "Bcrypt 12", description: "Incremental" },
          ],
          response: { optionId: "a", reasoning: "Future-proof" },
          createdAt: "2026-01-01T00:00:00Z",
        }],
      });

      const md = formatSessionMarkdown(state, "adr");
      expect(md).toContain("# ADR:");
      expect(md).toContain("## Context");
      expect(md).toContain("## Decision");
      expect(md).toContain("Argon2");
      expect(md).toContain("Alternatives considered");
      expect(md).not.toContain("Rejected alternatives");
      expect(md).toContain("Bcrypt 12");
      expect(md).toContain("## Consequences");
    });

    const decision = (id: string, resolvedAt?: string) => ({
      decisionId: id, artifactId: id, context: `Choose ${id}`,
      options: [{ id: "a", title: `Choice ${id}` }, { id: "b", title: "Alternative" }],
      createdAt: "2026-01-01T00:00:00Z",
      ...(resolvedAt ? { response: { optionId: "a" }, resolvedAt } : {}),
    });

    it("does not manufacture an acceptance or decision date for empty or pending work", () => {
      const empty = formatSessionMarkdown(makeState(), "adr");
      expect(empty).toContain("No decision recorded");
      expect(empty).not.toContain("**Date**");
      const pending = formatSessionMarkdown(makeState({ decisions: [decision("next")] }), "adr");
      expect(pending).toContain("**Status**: Pending");
      expect(pending).not.toContain("**Date**");
    });

    it.each(["superseded", "obsolete", "rejected", "retracted"])("does not headline or date the ADR from a %s choice", (status) => {
      const old = { ...makeArtifact("decision", "Previous", {}, status), id: "old" };
      const prior = decision("old", "2026-01-01T09:00:00Z");
      const pending = formatSessionMarkdown(makeState({ artifacts: [old], decisions: [prior, decision("new")] }), "adr");
      expect(pending).toContain("# ADR: Choose new");
      expect(pending).toContain("**Status**: Pending");
      expect(pending).not.toMatch(/Choose old|Choice old|\*\*Date\*\*/);
      const settled = formatSessionMarkdown(makeState({
        artifacts: [old], decisions: [prior, decision("new", "2026-02-05T10:00:00Z")],
      }), "adr");
      expect(settled).toContain("**Status**: Accepted");
      expect(settled).toContain("**Date**: 2026-02-05");
      expect(settled).toContain("Chosen: **Choice new**");
      expect(settled).not.toMatch(/Choose old|Choice old/);
    });

    it("retires the previous choice as soon as a successor exists, before status and request writes", () => {
      const old = { ...makeArtifact("decision", "Previous", {}), id: "old" };
      const next = { ...makeArtifact("decision", "Replacement", {}, "draft"), id: "next", parentId: old.id, version: 2 };
      const state = makeState({ artifacts: [old, next], decisions: [decision("old", "2026-02-01T10:00:00Z")] });
      expect(formatSessionMarkdown(state, "adr")).not.toMatch(/Accepted|Choose old|Choice old/);
      state.decisions.push(decision("next"));
      const pending = formatSessionMarkdown(state, "adr");
      expect(pending).toContain("# ADR: Choose next");
      expect(pending).toContain("**Status**: Pending");
      expect(pending).not.toContain("Choice old");
    });

    it("marks partial decisions and provisional context and consequences", () => {
      const md = formatSessionMarkdown(makeState({
        artifacts: [
          makeArtifact("research", "Study", { summary: "Findings", findings: [
            { category: "Timing", detail: "Review latency", significance: "high" },
          ] }, "reviewing"),
          makeArtifact("plan", "Rollout", { steps: [{ description: "Try it", reasoning: "Test" }] }, "draft"),
          { ...makeArtifact("plan", "Deployment", { steps: [{ description: "Deploy", reasoning: "Ready" }] }), id: "live" },
        ],
        decisions: [decision("pending"), decision("current", "2026-02-05T10:00:00Z"), decision("earlier", "2026-02-01T10:00:00Z")],
      }), "adr");
      expect(md).toContain("# ADR: Choose current");
      expect(md).toContain("**Status**: Partially decided");
      expect(md).toContain("**Date**: 2026-02-05");
      expect(md).toContain("Study _(not approved — still under review)_");
      expect(md).toContain("#### Timing");
      expect(md).toContain("Rollout _(not approved — still a draft)_");
      expect(md).toContain("### Deployment\n\n- Deploy: Ready");
    });
  });

  describe("pr-comments evidence", () => {
    const doc = { filePath: "docs/design.md", locator: { kind: "heading", value: "Rollback" }, snippet: "Restore", explanation: "Context" };
    const render = (evidence: string | unknown[]) => formatSessionMarkdown(makeState({
      artifacts: [makeArtifact("research", "Review", { summary: "s", findings: [
        { title: "Retry", category: "risk", detail: "d", significance: "high", evidence },
      ] })],
    }), "pr-comments");

    it("quotes legacy evidence stored directly as a string", () => {
      expect(render("First\nSecond")).toContain("> First\n> Second");
    });

    it("keeps document, locator-only and legacy evidence without making up a line number", () => {
      const md = render([doc, { ...doc, filePath: undefined, locator: { kind: "charRange", value: "5-20" } }, "First\nSecond"]);
      expect(md).toContain("### General");
      expect(md).toContain("docs/design.md · Rollback");
      expect(md).toContain("chars 5-20");
      expect(md).toContain("> First\n> Second");
      expect(md).toContain("> Restore");
      expect(md).not.toContain("undefined");
    });

    it("keeps a Markdown fence inside a quoted document excerpt", () => {
      const snippet = ["Before", "```ts", "restore()", "```", "After", ""].join("\n");
      const md = render([{ ...doc, filePath: undefined, language: "markdown", snippet }]);

      expect(md).toContain([
        "> ````markdown",
        "> Before",
        "> ```ts",
        "> restore()",
        "> ```",
        "> After",
        "> ",
        "> ````",
        "> Context",
      ].join("\n"));
    });

    it("groups mixed evidence by the first code location and keeps its line range", () => {
      const md = render([doc, { filePath: "src/a.ts", lineStart: 3, lineEnd: 6, snippet: "go()", explanation: "Source" }]);
      expect(md).toContain("### src/a.ts");
      expect(md).toContain("src/a.ts:L3-L6");
      expect(md).toContain("docs/design.md · Rollback");
      expect(md).not.toContain("### General");
    });
  });

  describe("full format", () => {
    it("includes all sections with code evidence", () => {
      const state = makeState({
        artifacts: [
          makeArtifact("research", "Audit", {
            summary: "Issues found",
            findings: [{
              category: "Security",
              title: "Weak Hash",
              detail: "10 rounds",
              significance: "high",
              evidence: [{
                filePath: "/src/auth.ts",
                lineStart: 5,
                lineEnd: 8,
                snippet: "bcrypt.hash(pw, 10)",
                language: "typescript",
                explanation: "Only 10 rounds",
              }],
              impact: "Crackable",
              recommendation: "Use argon2",
            }],
          }),
          makeArtifact("reasoning", "Reasoning", {
            action: "Create service",
            reasoning: "Clean separation",
            confidence: "high",
          }),
        ],
        comments: [{
          id: "c1",
          sessionId: "test_session",
          target: { artifactId: "art_research_1" },
          parentCommentId: null,
          author: "human" as const,
          content: "Agree, this is critical",
          acknowledged: false,
          createdAt: "2026-01-01T00:00:00Z",
        }],
      });

      const md = formatSessionMarkdown(state, "full");
      expect(md).toContain("# deepPairing Session Report");
      expect(md).toContain("## Findings");
      expect(md).toContain("bcrypt.hash(pw, 10)");
      expect(md).toContain("```typescript");
      expect(md).toContain("**Impact**: Crackable");
      expect(md).toContain("Reasoning Log");
      // U2 F1 back-compat: the code file:line anchor is byte-identical.
      expect(md).toContain("`/src/auth.ts:5-8`");
      expect(md).not.toMatch(/undefined:undefined/);
    });

    it("U2 F1 — a DOC-anchored finding exports its locator label on the DEFAULT full format (no undefined:undefined)", () => {
      const state = makeState({
        artifacts: [
          makeArtifact("research", "Contract review", {
            summary: "Terms risk",
            findings: [{
              category: "risk",
              title: "Undefined burst cap",
              detail: "§5 leaves the ceiling open",
              significance: "high",
              evidence: [{
                snippet: "the burst cap is undefined",
                explanation: "Open ceiling — the vendor can throttle at will.",
                locator: { kind: "heading", value: "§5 ¶3" },
              }],
            }],
          }),
        ],
      });
      const md = formatSessionMarkdown(state, "full");
      // the "where" survives as the locator label…
      expect(md).toContain("`§5 ¶3`");
      expect(md).toContain("the burst cap is undefined");
      // …and NOT as `undefined:undefined-undefined` garbage.
      expect(md).not.toMatch(/undefined:undefined|undefined-undefined/);
    });

    it("U2 F1 — a url locator exports its href; a quote/charRange export their labels", () => {
      const state = makeState({
        artifacts: [
          makeArtifact("research", "Doc review", {
            summary: "s",
            findings: [{
              category: "risk", detail: "d", significance: "high",
              evidence: [
                { snippet: "a", explanation: "e", locator: { kind: "url", value: "the terms", href: "https://ex.com/terms#5" } },
                { snippet: "b", explanation: "e", locator: { kind: "charRange", value: "10-42" } },
                { snippet: "c", explanation: "e", locator: { kind: "quote", value: "no warranty" } },
              ],
            }],
          }),
        ],
      });
      const md = formatSessionMarkdown(state, "full");
      expect(md).toContain("https://ex.com/terms#5");
      expect(md).toContain("`chars 10-42`");
      expect(md).toContain("no warranty");
      expect(md).not.toMatch(/undefined/);
    });
  });

  describe("learnings format (R3)", () => {
    it("lists named concepts with their count and one-line explanation", () => {
      const state = makeState({
        artifacts: [
          makeArtifact("reasoning", "Use DI", {
            action: "Extract the cache into a repository",
            reasoning: "r",
            concept: { name: "dependency inversion", oneLineExplanation: "high-level code shouldn't depend on low-level details" },
            confidence: "high",
          }),
          {
            ...makeArtifact("reasoning", "Cache again", {
              action: "Wrap the prefetch in a repository",
              reasoning: "r",
              concept: { name: "dependency inversion" },
              confidence: "medium",
            }),
            id: "art_reasoning_2",
          },
          makeArtifact("reasoning", "Pin retry rate", {
            action: "Cap retries at 3 exponential",
            reasoning: "r",
            concept: { name: "exponential backoff", oneLineExplanation: "escalate wait time with each failure" },
            confidence: "high",
          }),
        ],
      });
      const md = formatSessionMarkdown(state, "learnings");
      expect(md).toContain("# Learnings");
      expect(md).toContain("## Concepts the pair named");
      expect(md).toContain("**dependency inversion**");
      expect(md).toContain("_(×2)_");
      expect(md).toContain("high-level code shouldn't depend on low-level details");
      expect(md).toContain("**exponential backoff**");
      // Recurring concepts sort first.
      expect(md.indexOf("dependency inversion")).toBeLessThan(md.indexOf("exponential backoff"));
    });

    it("does NOT emit a predictions section even when a legacy decision carries a predictedOutcome (#194 cut)", () => {
      const state = {
        ...makeState({
          decisions: [{
            decisionId: "d1",
            artifactId: "art_decision_1",
            context: "Password hashing",
            options: [{ id: "a", title: "argon2id" }, { id: "b", title: "bcrypt" }],
            response: { optionId: "a", reasoning: "future-proof", predictedOutcome: "zero-downtime migration", confidence: "medium" },
          }],
        }),
      };
      const md = formatSessionMarkdown(state, "learnings");
      expect(md).not.toContain("## Predictions captured");
      expect(md).not.toContain("zero-downtime migration");
    });

    it("surfaces rejected approaches from session memory with reasons", () => {
      const state: any = {
        ...makeState(),
        sessionMemory: {
          rejectedApproaches: [
            { description: "Deploy: Railway", reason: "too expensive", concept: "pay-per-request hosting" },
            { description: "Global mutable state", reason: "breaks testability" },
          ],
        },
      };
      const md = formatSessionMarkdown(state, "learnings");
      expect(md).toContain("## Approaches you rejected");
      expect(md).toContain("**Deploy: Railway**");
      expect(md).toContain("_(concept: pay-per-request hosting)_");
      expect(md).toContain("too expensive");
      expect(md).toContain("**Global mutable state**");
      expect(md).toContain("breaks testability");
    });

    it("renders a 'nothing crystallized yet' line on an empty session", () => {
      const md = formatSessionMarkdown(makeState(), "learnings");
      expect(md).toContain("# Learnings");
      expect(md).toContain("Nothing crystallized yet");
    });
  });

  it("handles empty session gracefully", () => {
    const md = formatSessionMarkdown(makeState(), "full");
    expect(md).toContain("Session Report");
    // Should not throw on empty state
  });

  // #192 (coverage H1) — the comprehension artifacts (debrief, explainer) plus
  // the older-omitted spec + changeset now reach the exports that should carry
  // them. The debrief IS the session digest; export `full` IS the session report.
  describe("#192 — comprehension artifacts in exports", () => {
    const debrief = makeArtifact("debrief", "Auth refactor debrief", {
      summary: "You moved session validation into a shared guard.",
      sections: [{
        title: "The guard",
        body: "Extracted requireSession into middleware.",
        concepts: [{ name: "middleware chaining", oneLineExplanation: "compose per-request checks" }],
        evidence: [{ filePath: "/src/guard.ts", lineStart: 1, lineEnd: 3, snippet: "export const requireSession", language: "typescript", explanation: "the new guard" }],
      }],
      decisionsMade: [{ what: "Kept cookie sessions", why: "no client change needed", alternative: "JWT" }],
      needsYourEyes: [{ what: "The 401 redirect target", why: "product-specific" }],
      deferred: [{ what: "Rate limiting", why: "out of scope this pass" }],
      openQuestions: ["Should logout clear all sessions or just this one?"],
    });
    const explainer = makeArtifact("explainer", "How auth works", {
      title: "How authentication works here",
      overview: "A walk-through of the request auth path.",
      sections: [{ heading: "Entry", body: "Requests hit the guard first.", evidence: [{ filePath: "/src/guard.ts", lineStart: 5, lineEnd: 9, snippet: "if (!session) throw", explanation: "the gate" }] }],
    });

    it("formatFull renders debrief (five lanes) + explainer sections", () => {
      const md = formatSessionMarkdown(makeState({ artifacts: [debrief, explainer] }), "full");
      expect(md).toContain("## Debrief — Auth refactor debrief");
      expect(md).toContain("You moved session validation into a shared guard.");
      expect(md).toContain("### Decisions I made without you");
      expect(md).toContain("Kept cookie sessions");
      expect(md).toContain("### Needs your eyes");
      expect(md).toContain("### Deferred");
      expect(md).toContain("### Open questions");
      expect(md).toContain("middleware chaining");
      expect(md).toContain("```typescript");
      // Explainer
      expect(md).toContain("## Explainer — How authentication works here");
      expect(md).toContain("A walk-through of the request auth path.");
      expect(md).toContain("### 1. Entry");
    });

    it("formatFull renders spec + changeset sections", () => {
      const spec = makeArtifact("spec", "Session guard spec", {
        objective: "Centralize session checks",
        requirements: [{ id: "REQ-1", statement: "All routes require a session", rationale: "security", acceptanceCriteria: ["401 without a cookie"], priority: "must" }],
      });
      const changeset = makeArtifact("changeset", "Guard changeset", {
        summary: "Two files touched",
        files: [{ path: "/src/guard.ts", changeType: "added", hunks: [{ header: "@@ -0,0 +1,3 @@", lines: [{ kind: "add", content: "export const requireSession = () => {}" }] }] }],
      });
      const md = formatSessionMarkdown(makeState({ artifacts: [spec, changeset] }), "full");
      expect(md).toContain("## Spec — Session guard spec");
      expect(md).toContain("**REQ-1**");
      expect(md).toContain("All routes require a session");
      expect(md).toContain("## Changeset — Guard changeset");
      expect(md).toContain("```diff");
      expect(md).toContain("+export const requireSession");
    });

    it("formatLearnings folds in the debrief's decisions-made / deferred / open questions", () => {
      const md = formatSessionMarkdown(makeState({ artifacts: [debrief] }), "learnings");
      expect(md).toContain("## From the debrief");
      expect(md).toContain("### Calls the agent made on its own");
      expect(md).toContain("Kept cookie sessions");
      expect(md).toContain("### Deferred");
      expect(md).toContain("Rate limiting");
      expect(md).toContain("### Still open");
      expect(md).toContain("Should logout clear all sessions");
      // A debrief alone means the session is NOT "nothing crystallized yet".
      expect(md).not.toContain("Nothing crystallized yet");
    });

    it("formatPrDescription leads with the debrief summary + what-needs-review (neutralized, #196 M1)", () => {
      const md = formatSessionMarkdown(makeState({ artifacts: [debrief] }), "pr-description");
      // F2 (M1) — the pair-voice "You moved…" is neutralized for the teammate
      // reading the PR; no second-person address survives.
      expect(md).not.toContain("You moved session validation");
      expect(md).toContain("The reviewer moved session validation into a shared guard.");
      expect(md).toContain("**What needs review:**");
      expect(md).toContain("The 401 redirect target");
    });

    // DESIGN CHOICE (documented): the ADR deliberately OMITS the debrief. An ADR
    // is a decision record — its Context/Decision/Consequences already come from
    // findings + resolved decisions + plan; a change-narrative digest doesn't fit
    // that format's purpose and would dilute it. PR description + full report DO
    // carry it (a PR benefits from the summary). This pins the omission.
    it("formatAdr does NOT inject the debrief narrative (decision record, not a change digest)", () => {
      const md = formatSessionMarkdown(makeState({ artifacts: [debrief] }), "adr");
      expect(md).not.toContain("## Debrief");
      expect(md).not.toContain("You moved session validation into a shared guard.");
    });

    it("a session WITHOUT the new types produces no new headers (existing exports unchanged)", () => {
      const research = makeArtifact("research", "Audit", { summary: "s", findings: [{ category: "Sec", detail: "d", significance: "high" }] });
      const md = formatSessionMarkdown(makeState({ artifacts: [research] }), "full");
      expect(md).not.toContain("## Debrief");
      expect(md).not.toContain("## Explainer");
      expect(md).not.toContain("## Spec");
      expect(md).not.toContain("## Changeset");
    });

    // F2 (#196 M2) — debrief markdown defects.
    it("formatFull renames the walk-lane group header to Walkthrough (no 'What changed' collision)", () => {
      const md = formatSessionMarkdown(makeState({ artifacts: [debrief] }), "full");
      expect(md).toContain("### Walkthrough");
      expect(md).not.toContain("### What changed");
    });

    it("formatFull does not double-prefix a debrief whose title already carries the word", () => {
      const prefixed = makeArtifact("debrief", "Debrief — auth refactor", {
        summary: "A summary.",
        sections: [{ title: "The guard", body: "b" }],
      });
      const md = formatSessionMarkdown(makeState({ artifacts: [prefixed] }), "full");
      expect(md).toContain("## Debrief — auth refactor");
      expect(md).not.toContain("Debrief — Debrief");
    });
  });

  // F2 (#196 H1) — rejected/retracted work must not read as SHIPPED. External
  // formats (pr-description, adr) drop it entirely; the full record keeps it but
  // marks it "Rejected (not built)". Shaped after the demo's rejected
  // ConfigStore-singleton finding (demo-script.ts) — the executed repro.
  describe("#196 F2 — rejected work is not shipped-as-built", () => {
    const rejectedResearch = makeArtifact(
      "research",
      "Config loader refactor — proposed approach",
      {
        summary: "Add a global mutable state singleton for config access across services.",
        findings: [{
          category: "Architecture",
          title: "Introduce ConfigStore global singleton",
          detail: "A shared mutable ConfigStore would cache config across services.",
          significance: "high",
          severity: "medium",
          recommendation: "Add a ConfigStore class exported as a singleton.",
        }],
      },
      "rejected",
    );

    it("pr-description EXCLUDES a rejected finding entirely (demo repro)", () => {
      const md = formatSessionMarkdown(makeState({ artifacts: [rejectedResearch] }), "pr-description");
      expect(md).not.toContain("Introduce ConfigStore global singleton");
      expect(md).not.toContain("### Key Findings");
    });

    it("adr EXCLUDES rejected research from Context", () => {
      const md = formatSessionMarkdown(makeState({ artifacts: [rejectedResearch] }), "adr");
      expect(md).not.toContain("Introduce ConfigStore global singleton");
      expect(md).not.toContain("global mutable state singleton");
    });

    it("full INCLUDES the rejected finding but marks it 'Rejected (not built)'", () => {
      const md = formatSessionMarkdown(makeState({ artifacts: [rejectedResearch] }), "full");
      expect(md).toContain("Introduce ConfigStore global singleton");
      expect(md).toContain("Rejected (not built)");
      // The marker precedes the finding it applies to.
      expect(md.indexOf("Rejected (not built)")).toBeLessThan(md.indexOf("Introduce ConfigStore global singleton"));
    });

    it("a retracted plan is dropped from pr-description but marked in full", () => {
      const retractedPlan = makeArtifact("plan", "Risky migration", {
        steps: [{ description: "Drop the users table", reasoning: "start clean" }],
      }, "retracted");
      const pr = formatSessionMarkdown(makeState({ artifacts: [retractedPlan] }), "pr-description");
      expect(pr).not.toContain("Drop the users table");
      const full = formatSessionMarkdown(makeState({ artifacts: [retractedPlan] }), "full");
      expect(full).toContain("Drop the users table");
      expect(full).toContain("Rejected (not built)");
    });

    // R3 — the hand-copy that got it wrong. `isShippedArtifact` listed
    // superseded/rejected/retracted and OMITTED `obsolete`, while
    // format-html's copy of the same predicate had it — so work the discussion
    // had overtaken went into a PR description and an ADR reading exactly like
    // work that landed. Both exporters now import the one predicate from
    // @deeppairing/shared.
    it("an OBSOLETE artifact is dropped from the external formats, not shipped as built", () => {
      const obsoletePlan = makeArtifact("plan", "Superseded approach", {
        steps: [{ description: "Poll the queue every second", reasoning: "simplest" }],
      }, "obsolete");
      const pr = formatSessionMarkdown(makeState({ artifacts: [obsoletePlan] }), "pr-description");
      expect(pr).not.toContain("Poll the queue every second");
      const adr = formatSessionMarkdown(makeState({ artifacts: [obsoletePlan] }), "adr");
      expect(adr).not.toContain("Poll the queue every second");
      // The FULL export is the faithful record and still keeps it.
      expect(formatSessionMarkdown(makeState({ artifacts: [obsoletePlan] }), "full")).toContain(
        "Poll the queue every second",
      );
    });

    it("an obsolete research finding is dropped from pr-description too", () => {
      const obsoleteResearch = makeArtifact("research", "Old audit", {
        summary: "Overtaken.",
        findings: [{ category: "Perf", title: "Batch size is wrong", detail: "d", significance: "high" }],
      }, "obsolete");
      expect(formatSessionMarkdown(makeState({ artifacts: [obsoleteResearch] }), "pr-description")).not.toContain(
        "Batch size is wrong",
      );
    });

    it("approved work still ships clean (no marker leaks onto a normal run)", () => {
      const approved = makeArtifact("research", "Audit", {
        summary: "Clean.",
        findings: [{ category: "Sec", title: "Real issue", detail: "d", significance: "high" }],
      });
      const full = formatSessionMarkdown(makeState({ artifacts: [approved] }), "full");
      expect(full).toContain("Real issue");
      expect(full).not.toContain("Rejected (not built)");
      const pr = formatSessionMarkdown(makeState({ artifacts: [approved] }), "pr-description");
      expect(pr).toContain("Real issue");
    });
  });

  // F2 (#196 M1) — neutral voice for external formats only.
  describe("#196 F2 — neutral voice for external formats", () => {
    const voiceDebrief = makeArtifact("debrief", "Config loader debrief", {
      summary: "You rejected the global ConfigStore, so I pivoted to a lazy loader.",
      needsYourEyes: [{ what: "The retry cap", why: "product-specific" }],
    });

    it("pr-description strips second-person pair voice", () => {
      const md = formatSessionMarkdown(makeState({ artifacts: [voiceDebrief] }), "pr-description");
      expect(md).not.toMatch(/\bYou\b/);
      expect(md).not.toMatch(/\bI\b/);
      expect(md).toContain("The reviewer rejected the global ConfigStore");
      expect(md).toContain("the agent pivoted to a lazy loader");
    });

    it("full export KEEPS the pair voice (faithful session record)", () => {
      const md = formatSessionMarkdown(makeState({ artifacts: [voiceDebrief] }), "full");
      expect(md).toContain("You rejected the global ConfigStore, so I pivoted to a lazy loader.");
    });
  });

  // F2 (#196 M1, hardened in review #232) — neutralizeVoice must not mangle
  // ordinary pair prose. The pre-fix rules glued "'re"/"'ll" onto noun phrases,
  // rewrote code identifiers, and split "I/O". These pin the fixes.
  describe("#196 F2 — neutralizeVoice hostile repro", () => {
    // A glued contraction ("the pair're", "the reviewer'll") is a rule gap.
    // NB: possessives ("the reviewer's", "the pair's") are LEGITIMATE, so the
    // guard targets contraction remnants (re|ll|ve|d) only — not a bare "'".
    const GLUED = /\bthe (?:reviewer|pair|agent)['’](?:re|ll|ve|d)\b/;

    it("expands you/we/I contractions instead of gluing them onto a noun phrase", () => {
      const out = neutralizeVoice("We're refactoring so you'll get testable config; you've seen we'll batch it, and we'd cache your results. I've moved it and I'd defer the rest.");
      expect(out).not.toMatch(GLUED);
      expect(out).toContain("The pair is refactoring");
      expect(out).toContain("the reviewer will get testable config");
      expect(out).toContain("the reviewer has seen");
      expect(out).toContain("the pair will batch it");
      expect(out).toContain("the pair would cache the reviewer's results");
      expect(out).toContain("The agent has moved it");
      expect(out).toContain("the agent would defer the rest");
    });

    it("leaves code identifiers untouched — inline spans AND fenced blocks", () => {
      const inline = neutralizeVoice("Call `you.method()` to read your config.");
      expect(inline).toContain("`you.method()`");
      expect(inline).toContain("the reviewer's config");
      const fenced = neutralizeVoice("```ts\nconst you = 1; // we keep this and your setting\n```\nAfter, you review it.");
      expect(fenced).toContain("const you = 1; // we keep this and your setting");
      expect(fenced).toContain("the reviewer review it"); // prose after the block IS transformed
      expect(fenced).not.toMatch(GLUED);
    });

    it("does not split 'I/O' (slash-adjacent capital I is not a pronoun)", () => {
      const out = neutralizeVoice("I/O bound work: you've profiled it.");
      expect(out).toContain("I/O bound work");
      expect(out).not.toContain("the agent/O");
    });

    it("the reviewer's exact ADR repro produces sane English + no rewritten identifiers", () => {
      const adrProse = "We're moving config to a loader. You'll call `you.method()`; the `we` var is gone. I/O is unchanged, and you've approved it.";
      const state = makeState({
        artifacts: [makeArtifact("research", "Config audit", {
          summary: adrProse,
          findings: [{ category: "Architecture", detail: adrProse, significance: "high" }],
        })],
      });
      const md = formatSessionMarkdown(state, "adr");
      expect(md).not.toMatch(GLUED);
      expect(md).toContain("`you.method()`"); // identifier preserved
      expect(md).toContain("the `we` var is gone"); // inline-code `we` preserved
      expect(md).toContain("I/O is unchanged");
      expect(md).toContain("The pair is moving config");
      expect(md).toContain("the reviewer has approved it");
      expect(md).not.toMatch(/\bYou\b/);
    });

    it("re-capitalizes sentence starts but not after an inline code span mid-sentence", () => {
      const out = neutralizeVoice("You did X. call `foo()` and you continue.");
      expect(out).toContain("The reviewer did X.");
      // The word after the inline span stays lowercase (mid-sentence).
      expect(out).toContain("and the reviewer continue");
    });
  });

  // F2 (#196 Fix 3, review #232) — decisions whose owning artifact was
  // rejected/retracted must not read as shipped in external formats.
  describe("#196 F2 — rejected decisions are gated (via decision.artifactId link)", () => {
    const mkDecision = (over: any = {}) => ({
      decisionId: "d_rej",
      artifactId: "art_dec_rej",
      context: "Where do rate-limit counters live?",
      options: [{ id: "a", title: "Redis", description: "shared" }, { id: "b", title: "In-process", description: "per-node" }],
      response: { optionId: "a", reasoning: "shared store" },
      createdAt: "2026-01-01T00:00:00Z",
      ...over,
    });

    it("pr-description + adr EXCLUDE a decision whose artifact is rejected", () => {
      const state = makeState({
        artifacts: [makeArtifact("decision", "Counter store", {}, "rejected")],
        decisions: [mkDecision()],
      });
      state.artifacts[0]!.id = "art_dec_rej";
      const pr = formatSessionMarkdown(state, "pr-description");
      expect(pr).not.toContain("Where do rate-limit counters live?");
      const adr = formatSessionMarkdown(state, "adr");
      expect(adr).not.toContain("Where do rate-limit counters live?");
    });

    it("full KEEPS the rejected decision but marks it 'Rejected (not built)'", () => {
      const state = makeState({
        artifacts: [makeArtifact("decision", "Counter store", {}, "rejected")],
        decisions: [mkDecision()],
      });
      state.artifacts[0]!.id = "art_dec_rej";
      const full = formatSessionMarkdown(state, "full");
      expect(full).toContain("Where do rate-limit counters live?");
      expect(full).toContain("Rejected (not built)");
    });

    it("a decision with NO resolvable artifact stays ungated (documented gap)", () => {
      // artifactId points at nothing in state → we can't prove rejection.
      const state = makeState({ decisions: [mkDecision({ artifactId: "art_missing" })] });
      const pr = formatSessionMarkdown(state, "pr-description");
      expect(pr).toContain("Where do rate-limit counters live?");
    });
  });
});

// #686 P3a — a skeleton plan exports as a reviewable PR body: approved version,
// step table, diagram, drift result. Ordinary plans keep the bullet list.
describe("pr-description — skeleton plans", () => {
  const SNAPSHOT_CODE = "export function a() {\n  // SKEL[1] fill\n  SECRET_SNAPSHOT_BODY();\n  // /SKEL[1]\n}";
  function skeletonPlan(status = "approved", version = 3): Artifact {
    const a = makeArtifact("plan", "Smoothing skeleton", {
      steps: [
        { description: "Drop | duplicate points", reasoning: "r", skelId: "1", status: "done", files: ["src/a.ts"] },
        { description: "Wire the canvas\nto the smoother", reasoning: "r", skelId: "2", status: "skipped", statusNote: "covered | elsewhere", files: [{ filePath: "src/b.ts" }] },
        { description: "Prose step", reasoning: "r" },
      ],
      visuals: [
        { id: "fm", kind: "file_map", files: [{ path: "src/a.ts", change: "modify" }] },
        { id: "skelcode:src/a.ts", kind: "annotated_code", filePath: "src/a.ts", code: SNAPSHOT_CODE, skeleton: { fences: [] } },
        { id: "arch", kind: "diagram", source: "graph TD; A-->B" },
        { id: "arch2", kind: "diagram", source: "graph TD; C-->D" },
      ],
    }, status);
    return { ...a, id: "plan_skel", version };
  }
  const none = { changed: [], deleted: [], notChecked: [] };
  const pr = (plan: Artifact, skeletonDrift?: Record<string, any>) =>
    formatSessionMarkdown(makeState({ artifacts: [plan] }), "pr-description", { skeletonDrift });

  it("names the approved version and renders the step table with escaped cells", () => {
    const md = pr(skeletonPlan(), { plan_skel: none });
    expect(md).toContain("### Changes (Smoothing skeleton, skeleton v3, approved)\n");
    expect(md).toContain("| Step | Fence | Status | Files |\n| --- | --- | --- | --- |");
    expect(md).toContain("| Drop \\| duplicate points | 1 | done | src/a.ts |");
    expect(md).toContain("| Wire the canvas<br>to the smoother | 2 | skipped — covered \\| elsewhere | src/b.ts |");
    expect(md).toContain("| Prose step | — | pending | — |");
    // Not the bullet form.
    expect(md).not.toContain("- Drop | duplicate points");
  });

  it("keeps tag-shaped text literal in table cells (Cache<T>, a && b)", () => {
    const base = skeletonPlan();
    const plan = { ...base, content: { ...(base.content as any), steps: [
      { description: "Implement Cache<T>\nthen use it", reasoning: "r", skelId: "1", status: "done", statusNote: "a && b > c", files: ["src/<gen>.ts"] },
    ] } } as Artifact;
    const md = pr(plan, { plan_skel: none });
    expect(md).toContain("| Implement Cache&lt;T&gt;<br>then use it | 1 | done — a &amp;&amp; b &gt; c | src/&lt;gen&gt;.ts |");
    expect(md).not.toContain("Cache<T>");
  });

  it("includes the first diagram as a mermaid block and never the skelcode snapshot", () => {
    const md = pr(skeletonPlan(), { plan_skel: none });
    expect(md).toContain("```mermaid\ngraph TD; A-->B\n```");
    expect(md).not.toContain("C-->D");
    expect(md).not.toContain("SECRET_SNAPSHOT_BODY");
    expect(md).not.toContain("SKEL[1]");
  });

  it("omits the diagram block when the plan has none", () => {
    const plan = skeletonPlan();
    (plan.content as any).visuals = (plan.content as any).visuals.filter((v: any) => v.kind !== "diagram");
    expect(pr(plan, { plan_skel: none })).not.toContain("```mermaid");
  });

  it("drift: none", () => {
    expect(pr(skeletonPlan(), { plan_skel: none })).toContain("Exterior drift since approval: none");
  });

  it("drift: changed, deleted and renamed files are listed by path, without contents", () => {
    const md = pr(skeletonPlan(), {
      plan_skel: {
        changed: [{ file: "src/a.ts", lines: [3, 4], more: 0 }],
        deleted: ["src/b.ts", "src/old.ts"],
        renamed: [{ from: "src/old.ts", to: "src/new.ts" }],
        notChecked: [{ file: "src/big.ts", reason: "too large" }],
      },
    });
    expect(md).toContain(
      "Exterior drift since approval: src/a.ts lines 3, 4; src/b.ts (deleted); src/old.ts (deleted; its fences are now in src/new.ts — renamed?). Not checked: src/big.ts (too large)",
    );
  });

  it("drift: only not-checked files read as not checked, not as none", () => {
    const md = pr(skeletonPlan(), { plan_skel: { ...none, notChecked: [{ file: "src/a.ts", reason: "unreadable" }] } });
    expect(md).toContain("Exterior drift since approval: not checked: src/a.ts (unreadable)");
    expect(md).not.toContain("approval: none");
  });

  it("drift: an unchecked entry or a missing one reads as not checked", () => {
    expect(pr(skeletonPlan(), { plan_skel: { unchecked: "drift check failed" } }))
      .toContain("Exterior drift since approval: not checked: drift check failed");
    expect(pr(skeletonPlan())).toContain("Exterior drift since approval: not checked: drift was not computed for this export");
  });

  it("an unapproved skeleton plan keeps the not-approved marker and is not drift-checked", () => {
    const md = pr(skeletonPlan("draft", 1), { plan_skel: none });
    expect(md).toContain("### Changes (Smoothing skeleton, skeleton v1) _(not approved — still a draft)_\n");
    expect(md).not.toContain(", approved)");
    expect(md).toContain("Exterior drift since approval: not checked: the plan is not approved");
  });

  it("a mermaid source holding a backtick fence gets a longer fence", () => {
    const plan = skeletonPlan();
    (plan.content as any).visuals = [{ id: "d", kind: "diagram", source: "graph TD; A[```x```]-->B" }];
    expect(pr(plan, { plan_skel: none })).toContain("````mermaid\ngraph TD; A[```x```]-->B\n````");
  });

  it("a non-skeleton plan's output is byte-identical to the bullet form, drift option or not", () => {
    const state = makeState({
      artifacts: [makeArtifact("plan", "Auth Refactor", {
        steps: [
          { description: "Create service", files: ["/src/auth.ts"], reasoning: "Clean" },
          { description: "Wire | routes", reasoning: "r" },
        ],
        visuals: [{ id: "arch", kind: "diagram", source: "graph TD; A-->B" }],
      })],
    });
    const expected =
      "## Summary\n\n### Changes (Auth Refactor)\n\n- Create service (/src/auth.ts)\n- Wire | routes\n\n\n---\n*Generated by [deepPairing](https://github.com/mitchjablonski/deepPairing)*";
    expect(formatSessionMarkdown(state, "pr-description")).toBe(expected);
    expect(formatSessionMarkdown(state, "pr-description", { skeletonDrift: { art_plan_1: { unchecked: "x" } } })).toBe(expected);
  });

  it("other formats ignore the drift option", () => {
    const state = makeState({ artifacts: [skeletonPlan()] });
    for (const format of ["full", "adr", "learnings"] as const) {
      expect(formatSessionMarkdown(state, format, { skeletonDrift: { plan_skel: none } })).toBe(formatSessionMarkdown(state, format));
    }
  });
});

describe("sts-dkyc — formatFull includes comments across every artifact type", () => {
  const mkComment = (
    id: string,
    author: "human" | "agent",
    content: string,
    target: Record<string, unknown>,
  ): Comment =>
    ({
      id,
      sessionId: "test_session",
      author,
      intent: "comment",
      content,
      createdAt: "2026-01-01T00:00:00.000Z",
      acknowledged: true,
      parentCommentId: null,
      target,
    }) as unknown as Comment;

  it("renders comments with target labels for every artifact type, prior superseded versions, and general comments", () => {
    const researchV1: Artifact = { ...makeArtifact("research", "Audit", { summary: "s", findings: [] }, "superseded"), id: "res_1", version: 1 };
    const researchV2: Artifact = { ...makeArtifact("research", "Audit", { summary: "s2", findings: [] }, "approved"), id: "res_2", version: 2, parentId: "res_1" };
    const spec = makeArtifact("spec", "Auth spec", { objective: "Obj", requirements: [{ id: "REQ-1", statement: "Require cookie" }] });
    const decisionResolved: Artifact = { ...makeArtifact("decision", "Cache strategy", {}, "approved"), id: "dec_1" };
    const decisionUnresolved: Artifact = { ...makeArtifact("decision", "Retry policy", {}, "rejected"), id: "dec_2" };
    const planV1: Artifact = { ...makeArtifact("plan", "Rollout", { steps: [{ description: "Old", reasoning: "r" }] }, "superseded"), id: "plan_1", version: 1 };
    const planV2: Artifact = { ...makeArtifact("plan", "Rollout", { steps: [{ description: "New", reasoning: "r2" }] }, "approved"), id: "plan_2", version: 2, parentId: "plan_1" };
    const changeset = makeArtifact("changeset", "Guard diff", { summary: "2 files", files: [] });
    const codeChange = makeArtifact("code_change", "modify src/auth.ts", { filePath: "src/auth.ts" });
    const debrief = makeArtifact("debrief", "Run summary", { summary: "Done", openQuestions: ["Keep flag?"] });
    const explainer = makeArtifact("explainer", "How login works", { title: "How login works", overview: "Flow", sections: [{ heading: "Entry", body: "b" }] });
    const page = makeArtifact("page", "Review page", { title: "Review page", html: "<p>hi</p>" });
    const reasoning = makeArtifact("reasoning", "Why cookies", { action: "Use cookies", confidence: "high", reasoning: "Simpler" });

    const state = makeState({
      artifacts: [
        researchV1,
        researchV2,
        spec,
        decisionResolved,
        decisionUnresolved,
        planV1,
        planV2,
        changeset,
        codeChange,
        debrief,
        explainer,
        page,
        reasoning,
      ],
      decisions: [
        {
          decisionId: "d1",
          artifactId: "dec_1",
          context: "Which cache?",
          options: [
            { id: "opt_a", title: "In-process LRU", effort: "low", risk: "low", description: "fast" },
            { id: "opt_b", title: "Redis", effort: "high", risk: "med", description: "shared" },
          ],
          response: { optionId: "opt_a", reasoning: "Simple" },
          createdAt: "2026-01-01T00:00:00.000Z",
        },
        {
          decisionId: "d2",
          artifactId: "dec_2",
          context: "How to retry?",
          options: [{ id: "opt_r1", title: "Exponential backoff", effort: "low", risk: "low", description: "safe" }],
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      ],
      comments: [
        mkComment("c_res1", "human", "Need evidence here", { artifactId: "res_1", findingIndex: 0, evidenceIndex: 1 }),
        mkComment("c_spec1", "human", "Clarify 401 body", { artifactId: spec.id, requirementId: "REQ-1" }),
        mkComment("c_spec2", "agent", "Will include JSON error", { artifactId: spec.id, questionIndex: 0 }),
        mkComment("c_dec1", "human", "Why not Redis?", { artifactId: "dec_1", optionId: "opt_b" }),
        mkComment("c_dec2", "human", "Skip retries for now", { artifactId: "dec_2", optionId: "opt_r1" }),
        mkComment("c_plan1", "human", "Swap steps", { artifactId: "plan_1", stepIndex: 1 }),
        mkComment("c_plan2", "human", "Missing edge", { artifactId: "plan_2", visualId: "arch", region: { x: 0, y: 0, w: 1, h: 1, labels: ["AuthGate", "Store"] } }),
        mkComment("c_cs1", "human", "Why remove this?", { artifactId: changeset.id, filePath: "src/guard.ts", lineStart: 10, lineEnd: 12, side: "old" }),
        mkComment("c_cs2", "human", "Keep in sync", {
          artifactId: changeset.id,
          anchors: [
            { filePath: "src/a.ts", lineStart: 5 },
            { filePath: "src/b.ts", lineStart: 12, lineEnd: 14 },
          ],
        }),
        mkComment("c_cc1", "human", "Check null case", { artifactId: codeChange.id, filePath: "src/auth.ts", lineStart: 42 }),
        mkComment("c_deb1", "human", "Expand this note", { artifactId: debrief.id, sectionId: "walk-1" }),
        mkComment("c_deb2", "agent", "Keeping the flag", { artifactId: debrief.id, questionIndex: 0 }),
        mkComment("c_exp1", "human", "Good overview", { artifactId: explainer.id, sectionId: "entry" }),
        mkComment("c_page1", "human", "Yes, drop it", { artifactId: page.id, htmlAnchor: { kind: "element", locator: "#q1", quote: "Drop cache?" } }),
        mkComment("c_reas1", "human", "Revisit later", { artifactId: reasoning.id, alternativeIndex: 0 }),
        mkComment("c_gen1", "human", "General session note", { artifactId: "" }),
      ],
    });

    const md = formatSessionMarkdown(state, "full");
    expect(md).toContain("- *human* on finding #1 · evidence #2 (v1): Need evidence here");
    expect(md).toContain("- *human* on requirement REQ-1: Clarify 401 body");
    expect(md).toContain("- *agent* on open question #1: Will include JSON error");
    expect(md).toContain('- *human* on option "Redis": Why not Redis?');
    expect(md).toContain("### How to retry?");
    expect(md).toContain("- *human* on option \"Exponential backoff\": Skip retries for now");
    expect(md).toContain("- *human* on step 2 (v1): Swap steps");
    expect(md).toContain("- *human* on diagram (AuthGate, Store): Missing edge");
    expect(md).toContain("- *human* on src/guard.ts:10-12 (removed line): Why remove this?");
    expect(md).toContain("- *human* on src/a.ts:5, src/b.ts:12-14: Keep in sync");
    expect(md).toContain("## Code Change — modify src/auth.ts");
    expect(md).toContain("- *human* on src/auth.ts:42: Check null case");
    expect(md).toContain("- *human* on section walk-1: Expand this note");
    expect(md).toContain("- *agent* on open question #1: Keeping the flag");
    expect(md).toContain("- *human* on section entry: Good overview");
    expect(md).toContain('- *human* on "Drop cache?": Yes, drop it');
    expect(md).toContain("  - *human* on alternative #1: Revisit later");
    expect(md).toContain("## Other Comments");
    expect(md).toContain("- *human*: General session note");
  });

  it.each([
    ["the original decision record", true, false, 'option "Redis"'],
    ["the original decision artifact", false, true, 'option "Redis"'],
    ["the option ID when the original metadata is missing", false, false, "option a"],
  ] as const)("labels an earlier comment from %s", (_label, hasRecord, hasArtifactOptions, expected) => {
    const originalOption = { id: "a", title: "Redis" };
    const currentOption = { id: "a", title: "SQLite" };
    const first: Artifact = {
      ...makeArtifact("decision", "First decision", { options: hasArtifactOptions ? [originalOption] : [] }, "superseded"),
      id: "dec_1",
    };
    const second: Artifact = {
      ...makeArtifact("decision", "Current decision", { options: [currentOption] }, "draft"),
      id: "dec_2",
      version: 2,
      parentId: first.id,
    };
    const previous = {
      decisionId: "d1", artifactId: first.id, context: "First decision",
      options: [originalOption], createdAt: first.createdAt,
    };
    const current = {
      decisionId: "d2", artifactId: second.id, context: "Current decision",
      options: [currentOption], createdAt: second.createdAt,
    };
    const state = makeState({
      artifacts: [first, second],
      decisions: hasRecord ? [previous, current] : [current],
      comments: [
        mkComment("c_old", "human", "What about connection limits?", { artifactId: first.id, optionId: "a" }),
        mkComment("c_current", "human", "Use WAL?", { artifactId: second.id, optionId: "a" }),
      ],
    });

    const md = formatSessionMarkdown(state, "full");
    expect(md).toContain(`- *human* on ${expected} (v1): What about connection limits?`);
    expect(md).not.toContain('option "SQLite" (v1)');
    expect(md).toContain('- *human* on option "SQLite": Use WAL?');
  });

  it("adds no extra comment or artifact headings when artifacts have no comments", () => {
    const state = makeState({
      artifacts: [
        makeArtifact("code_change", "modify src/config.ts", { filePath: "src/config.ts" }),
        makeArtifact("decision", "Pending fork", {}, "draft"),
      ],
    });
    const md = formatSessionMarkdown(state, "full");
    expect(md).not.toContain("**Comments:**");
    expect(md).not.toContain("## Code Change");
    expect(md).not.toContain("## Decisions");
    expect(md).not.toContain("## Other Comments");
  });
});

it("links to the real project from every format and from a posted review", () => {
  const state = makeState();
  const link = "https://github.com/mitchjablonski/deepPairing)";
  for (const format of ["pr-description", "pr-comments", "full", "replay", "learnings"] as const) {
    const md = formatSessionMarkdown(state, format);
    expect(md, format).not.toContain("github.com/deeppairing");
    if (md.includes("[deepPairing]")) expect(md, format).toContain(link);
  }
  expect(buildGitHubReviewPayload(state, { event: "APPROVE" }).body).toContain(link);
});
