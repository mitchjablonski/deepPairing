import { z } from "zod";
import {
  DecisionOptionBaseSchema,
  DecisionOptionConceptSchema,
  ResearchContentSchema,
  PlanContentSchema,
  SpecContentSchema,
  ReasoningContentSchema,
  ChangesetContentSchema,
  DebriefContentSchema,
  ExplainerContentSchema,
  PageContentSchema,
} from "./content-types.js";
import { ArtifactAdmissionSchema } from "./stance-exception.js";

export const ArtifactTypeSchema = z.enum([
  "research",
  "plan",
  "decision",
  "code_change",
  "reasoning",
  "spec",
  // #171 — a change spanning 2+ files, reviewed as one unit (unified diffs +
  // per-file review state). Single-file changes stay `code_change`.
  "changeset",
  // #190 — the end-of-feature comprehension surface: ONE batched artifact that
  // summarizes what changed and why, the decisions the agent made alone, what
  // needs the human's eyes, and an ask-anything thread. The thesis's 80% case.
  "debrief",
  // #190 A2 — the read-only comprehension surface: a narrated, ordered
  // walk-through of how something WORKS (code archaeology / onboarding / spike
  // readout). Sections anchored to Evidence, WITHOUT findings' problem-framing.
  "explainer",
  // #680 — an agent-authored HTML page, reviewed as its own artifact in the
  // sandboxed frame (approve / request changes / reject, like research/plan).
  "page",
]);

export type ArtifactType = z.infer<typeof ArtifactTypeSchema>;

export const ArtifactStatusSchema = z.enum([
  "draft",
  "reviewing",
  "approved",
  "revised",
  "rejected",
  "superseded",
  "retracted",
  // "obsolete" — the agent moved on / the work was overcome by new information.
  // Distinct from rejected (human declined) and retracted (agent mistake): the
  // artifact was valid but the discussion overtook it. A terminal state, so it
  // drops out of "waiting for review".
  "obsolete",
]);

export type ArtifactStatus = z.infer<typeof ArtifactStatusSchema>;

/**
 * #187 — the CLOSED status on which the human may still LEAVE a late follow-up
 * comment (a new-input lane, NOT a review reopening). Only "approved" qualifies:
 * the review closed with a positive verdict, so a later comment is genuinely new
 * input on a standing artifact. The other closed statuses are traps and stay
 * comment-locked: "revised"/"superseded" are closed-with-successor (their old
 * threads already aggregate onto the successor version), and
 * "rejected"/"retracted"/"obsolete" were discarded. "draft" is NOT included here
 * — it's the OPEN review lane, gated separately. This is the ONE predicate the
 * UI (which lines to unlock for commenting) and the server (which comments get
 * `followUp:true`) share, so the two can never drift.
 */
export function isLateCommentableStatus(status: ArtifactStatus | string): boolean {
  return status === "approved";
}

/**
 * Q3 — the ONE closed-artifact status set. An artifact in one of these has
 * reached a terminal state the human can no longer act on, so anything hanging
 * off it (a response-less decision record, an unresolved plan review, a
 * "still open?" nag) is an ORPHAN, not a live obligation.
 *
 * This USED to be expressed three times, and the third copy disagreed:
 *   1. FileStore.isArtifactClosed (private) — the store's pending-decision /
 *      pending-plan-review filters,
 *   2. CLOSED_ARTIFACT_STATUSES in session-scan.ts (store-less mirror, kept in
 *      sync by a parity test in list-all-decisions.test.ts),
 *   3. check_feedback's `openArtifactIds` — which expressed OPEN-ness as
 *      `draft || reviewing` and therefore DROPPED a pending decision whose
 *      backing artifact had been SENT BACK (`revised`), while the store that
 *      produced the record still considered it live. One payload, two answers.
 * All three consumers of THAT question import this. Add a status here only when
 * the human genuinely can never act on it again.
 *
 * Q3 review — the claim is scoped ON PURPOSE. `draft || reviewing` also appears
 * in FileStore.resolveDecision, and that is NOT a fourth copy of this predicate:
 * it answers "may I advance this artifact to approved right now?", which
 * excludes `revised` deliberately (a sent-back artifact is open, but resolving a
 * decision must not overwrite the human's request-changes verdict). Same
 * literal, different question — do not unify it into this one.
 *
 * NOT closed, deliberately: "draft" (the open review lane), "revised" (sent
 * back — the successor work is still owed, so the record stays live) and
 * "reviewing". A note on "reviewing": as of Q3 NOTHING writes it. The status
 * schema declares it and five sites READ it, but zero code paths set it
 * (StatusUpdateBodySchema admits only approved/revised/rejected/obsolete, and
 * createArtifact always starts at "draft"). It stays in the OPEN set as
 * defensive handling of a schema-valid value — flagged, not built.
 */
const CLOSED_ARTIFACT_STATUSES: ReadonlySet<string> = new Set<string>([
  "superseded",
  "retracted",
  "rejected",
  "obsolete",
  "approved",
]);

/**
 * Q3 — see CLOSED_ARTIFACT_STATUSES. `undefined` (an artifact the caller's
 * session doesn't carry at all) is NOT closed: unknown ids stay live, mirroring
 * the store's own "unknown ids stay pending" stance.
 */
export function isClosedArtifactStatus(status: ArtifactStatus | string | undefined): boolean {
  return status !== undefined && CLOSED_ARTIFACT_STATUSES.has(status);
}

/**
 * R3 — the EXPORT honesty question, which is a DIFFERENT question from
 * `isClosedArtifactStatus` (that one asks "can the human still act on this?",
 * and answers YES-it's-closed for `approved` — the happiest outcome there is).
 * This one asks: **did this work ship?**
 *
 * Round-11 found "export ships rejected work unmarked"; round-13 found the
 * other half — and found the answer expressed by hand in two exporters that
 * disagreed. `format-markdown.isShippedArtifact` omitted `obsolete`, so work
 * the discussion had overtaken went into a PR description and an ADR reading
 * exactly like work that landed, while `format-html.NOT_SHIPPED` (the same
 * question, four lines away in a sibling module) had it right. One predicate,
 * one answer, both exporters import it.
 *
 * Membership rule: a status belongs here when the work behind it is NOT part
 * of what stands at the end of the session. `approved` never joins. `draft` /
 * `reviewing` / `revised` never join either — they are not-yet-shipped rather
 * than not-shipped, which is a different mark on the page
 * (`isNeverApprovedStatus`).
 */
const NOT_SHIPPED_ARTIFACT_STATUSES: ReadonlySet<string> = new Set<string>([
  "rejected",
  "retracted",
  "superseded",
  "obsolete",
]);

/** R3 — see NOT_SHIPPED_ARTIFACT_STATUSES. Unknown/undefined statuses are NOT
 *  claimed as unshipped: an exporter must never strike work it can't classify. */
export function isNotShippedStatus(status: ArtifactStatus | string | undefined): boolean {
  return status !== undefined && NOT_SHIPPED_ARTIFACT_STATUSES.has(status);
}

/**
 * R3 — work that is neither shipped NOR discarded: it never got a verdict.
 *
 * The share page used to render these EXACTLY like approved work — a stranger
 * reading a `draft` finding or a `revised` plan had no way to know nobody had
 * signed off on it. That is the quieter half of the round-11 finding: the loud
 * half (rejected work shipped unmarked) was fixed with a strike-through, and
 * this half was left rendering as consensus.
 *
 * Deliberately NOT folded into NOT_SHIPPED: a struck header says "we decided
 * against this", which would be a lie about a draft nobody has read yet.
 */
const NEVER_APPROVED_ARTIFACT_STATUSES: ReadonlySet<string> = new Set<string>([
  "draft",
  "reviewing",
  "revised",
]);

/** R3 — see NEVER_APPROVED_ARTIFACT_STATUSES. */
export function isNeverApprovedStatus(status: ArtifactStatus | string | undefined): boolean {
  return status !== undefined && NEVER_APPROVED_ARTIFACT_STATUSES.has(status);
}

export const ArtifactStatusHistoryEntrySchema = z.object({
  status: ArtifactStatusSchema,
  at: z.string().datetime(),
  feedbackCommentId: z.string().min(1).optional(),
  /** True for countdown page approval, false for explicit human page approval. */
  automatic: z.boolean().optional(),
});
export type ArtifactStatusHistoryEntry = z.infer<typeof ArtifactStatusHistoryEntrySchema>;

/**
 * V4/#158 — one secret-shape scanner match, persisted on the artifact so the
 * warning SURVIVES a reload (the old `secret_warning` WS broadcast was
 * fire-and-forget — and in daemon mode, the only production wiring, the
 * MCP-side broadcast is a no-op, so it never reached a browser at all).
 * Deliberately carries only the pattern PREFIX ("AKIA") and a human label
 * ("AWS access key id") — NEVER the matched value, so surfacing the warning
 * can't itself re-echo the secret into the DOM / export / logs.
 */
export const SecretWarningSchema = z.object({
  /** The pattern prefix that matched, e.g. "AKIA", "sk-", "PEM". */
  pattern: z.string(),
  /** Human-readable kind, e.g. "AWS access key id". */
  label: z.string(),
  /**
   * #160 — WHERE the pattern matched, so the banner can say
   * "in `steps[2].preview` (line 4)" instead of leaving the human to hunt.
   * `field` is the dotted/bracketed content path (omitted when the scanned
   * text was a single unlabeled string, e.g. a comment body); `line` is
   * 1-based within that field's text. Both derived from the match INDEX
   * only — the matched value is never captured. Optional for backward
   * compatibility: old artifacts without them still render.
   */
  field: z.string().optional(),
  line: z.number().int().positive().optional(),
});
export type SecretWarning = z.infer<typeof SecretWarningSchema>;

export const ArtifactSchema = z.object({
  id: z.string(),
  sessionId: z.string(),
  type: ArtifactTypeSchema,
  version: z.number().int().positive(),
  parentId: z.string().nullable(),
  title: z.string(),
  status: ArtifactStatusSchema,
  /**
   * Timestamped trail of status transitions. Optional for backward
   * compatibility with older sessions — replay falls back to
   * createdAt/updatedAt when absent.
   */
  statusHistory: z.array(ArtifactStatusHistoryEntrySchema).optional(),
  /**
   * V-fix — set true when a HUMAN drove this artifact OUT of draft
   * (draft → approved / rejected / changes_requested) and check_feedback
   * has not yet reported that transition to the agent. Cleared once
   * reported (mirrors the comments/decisions `acknowledged` drain).
   * Agent-driven transitions (supersede/retract/obsolete) never set it —
   * the agent caused those, so they'd be noise. Optional for backward
   * compatibility (project rule: all new fields optional).
   */
  statusChangeUnreported: z.boolean().optional(),
  /**
   * V4/#158 — secret-scanner matches found in this artifact's content at
   * creation/revision time (see SecretWarningSchema). Set only when the scan
   * matched; omitted otherwise. Optional for backward compatibility (project
   * rule: all new fields optional).
   */
  secretWarnings: z.array(SecretWarningSchema).optional(),
  /**
   * #206 (I1) — the FEATURE tag. A short, STABLE slug naming the feature /
   * milestone this artifact belongs to (e.g. "milestone-7", "auth-rework"),
   * set from the `feature` param on the present_* tools and normalized
   * server-side through the SAME slug family the Features view's title-prefix
   * miner uses (see session-scan.normalizeFeatureId) — so an agent-tagged
   * "Milestone 7" and a "Milestone 7 — x"-TITLED artifact converge on the one
   * group key. Slug-shaped but deliberately NOT over-validated (trim + a length
   * cap only); grouping is tolerant of anything. Optional for backward
   * compatibility (project rule: all new fields optional) — old artifacts
   * without it simply fall back to the derived title/parent grouping, and its
   * ABSENCE keeps the stored JSON byte-identical to before.
   */
  featureId: z.string().trim().max(80).optional(),
  /**
   * #533 — WHO presented this artifact: a short agent label or role
   * ("coordinator", "builder:auth-fix", "reviewer"), from the optional
   * `presentedBy` param on the present_* tools (revise_artifact carries it onto
   * the successor). Subagents share the parent's MCP connection and therefore
   * the session bucket; this label is what lets `check_feedback({presentedBy})`
   * return (and acknowledge) ONLY the feedback on that agent's own artifacts.
   * Optional for backward compatibility; absent → the artifact is unowned and
   * its feedback flows to any unfiltered poll, exactly as before.
   */
  presentedBy: z.string().trim().min(1).max(80).optional(),
  /**
   * #470 — the operation stamp of an artifact admitted once under a human's
   * stance allowance. Non-authorizing metadata (see stance-exception.ts).
   * Optional for backward compatibility; absent on every ordinary artifact.
   */
  admission: ArtifactAdmissionSchema.optional(),
  /**
   * #572 slice A — on a decision: the exact governing brief version (spec
   * artifact id) and the requirement / edge-path ids this card is an exception
   * to. DECLARED metadata only: not drift detection, authority or acceptance.
   * Deliberately `unknown` on read: a stored ref is never revalidated
   * destructively, so a malformed one still loads (render it via
   * `readBriefRef`, raw and unavailable). New refs are normalized at the tool
   * boundary (BriefRefSchema + caps). Optional for backward compatibility;
   * absent → the stored JSON is byte-identical to before.
   */
  briefRef: z.unknown().optional(),
  /**
   * #680 slice 3 — on a file-backed `page`: what the daemon's file watch did
   * (a version recorded from the file, or a save it refused). Shape:
   * PageFileWatchSchema (page-file-watch.ts). Deliberately `unknown` on read,
   * like briefRef, so a malformed record never fails the artifact load; read it
   * with `readFileWatch`. Optional; absent on every other artifact.
   */
  fileWatch: z.unknown().optional(),
  content: z.record(z.string(), z.unknown()),
  agentReasoning: z.string().nullable(),
  relatedArtifactIds: z.array(z.string()).optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});

export type Artifact = z.infer<typeof ArtifactSchema>;

// --- Typed content schemas for artifact types not in content-types.ts ---
// U2 — these are now real Zod schemas (previously TypeScript-only
// interfaces), so the discriminated parseArtifactContent below can
// validate at the boundary instead of trusting the upstream `as T`.

/**
 * Y5 — named concept embedded directly on the option, hoisted from the
 * log_reasoning surface. PMF council: without a named concept at proposal
 * time, the ledger captures rejections as opaque strings ("considered:
 * 'use Redux'"), and the Y1 breadcrumb has nothing to expand into. Naming
 * the concept here makes EACH option a candidate ledger entry — when the
 * human rejects an option, we record the rejection against `concept.name`
 * (compact, comparable across projects) instead of the option's prose
 * description (project-specific, doesn't compound).
 *
 * Same shape as ReasoningConceptSchema in content-types.ts so the UI can
 * reuse the ConceptCallout component without translation. Optional —
 * existing call sites that don't supply concepts keep working.
 */
// C6b — stored shape aliases the shared base (content-types.ts); see the
// note there before diverging wire and stored shapes.
export const DecisionOptionContentSchema = DecisionOptionBaseSchema;

export const DecisionContentSchema = z.object({
  context: z.string(),
  /**
   * M1.1 — a SHORT question naming the fork ("Which storage format for tags?").
   * When present it is the card header + the artifact/session title + the
   * learnings-export heading + the whole-card-reject ledger key, while `context`
   * keeps the full background. OPTIONAL and backcompat: an absent title behaves
   * byte-identically to today (context is used everywhere it was). Capped/
   * trimmed at the tool-input boundary; lenient here for old artifacts.
   */
  title: z.string().optional(),
  options: z.array(DecisionOptionContentSchema),
  decisionId: z.string(),
  /** How consequential this decision is. Only "high" triggers prediction capture. */
  stakes: z.enum(["low", "medium", "high"]).optional(),
});

export type DecisionContent = z.infer<typeof DecisionContentSchema>;

export const CodeChangeContentSchema = z.object({
  filePath: z.string(),
  changeType: z.enum(["create", "modify", "delete"]),
  before: z.string(),
  after: z.string(),
  reasoning: z.string(),
  confidence: z.enum(["low", "medium", "high"]).optional(),
  /**
   * Y5 — named concept. Same shape as the option-level concept and the
   * reasoning-artifact concept, intentionally — UI reuses ConceptCallout
   * across all three. When this code change matches a rejected concept
   * across projects, the Y1 breadcrumb has something compact to compare
   * against; without it, preflight has only filePath + reasoning prose
   * to match against, which doesn't compound.
   */
  concept: DecisionOptionConceptSchema.optional(),
});

export type CodeChangeContent = z.infer<typeof CodeChangeContentSchema>;

/**
 * U2 — discriminated, validated artifact-content parser. Switches on
 * `artifact.type` and runs the matching Zod schema's `.safeParse`, returning
 * a typed payload OR a structured failure. This is the STRICT counterpart to
 * the renderer-facing `coerceArtifactContent` (which is lenient and never
 * fails): use this when a caller needs to know the content is well-formed
 * (validation, tooling), and the coercer when a renderer must show whatever
 * it can. On failure the parser returns `{ ok: false, error }` rather than
 * throwing.
 *
 * Falls back to ResearchContentSchema-style validation for `research`,
 * PlanContentSchema for `plan`, etc.
 */
type ParseResult<T> = { ok: true; data: T } | { ok: false; error: z.ZodError };

// D7 — SYNC. The old async form's lazy import cited a circular dep that is
// provably absent (this module already statically imports content-types
// values at the top). Async-only was the root cause of the server's
// content-cast plateau: every sync consumer cast instead of parsing.
export function parseArtifactContent(
  artifact: Artifact,
):
  | ParseResult<DecisionContent>
  | ParseResult<CodeChangeContent>
  | ParseResult<import("./content-types.js").ResearchContent>
  | ParseResult<import("./content-types.js").PlanContent>
  | ParseResult<import("./content-types.js").SpecContent>
  | ParseResult<import("./content-types.js").ReasoningContent>
  | ParseResult<import("./content-types.js").ChangesetContent>
  | ParseResult<import("./content-types.js").DebriefContent>
  | ParseResult<import("./content-types.js").ExplainerContent>
  | ParseResult<import("./content-types.js").PageContent> {
  const schema = (() => {
    switch (artifact.type) {
      case "decision":     return DecisionContentSchema;
      case "code_change":  return CodeChangeContentSchema;
      case "research":     return ResearchContentSchema;
      case "plan":         return PlanContentSchema;
      case "spec":         return SpecContentSchema;
      case "reasoning":    return ReasoningContentSchema;
      case "changeset":    return ChangesetContentSchema;
      case "debrief":      return DebriefContentSchema;
      case "explainer":    return ExplainerContentSchema;
      case "page":         return PageContentSchema;
    }
  })();
  const result = schema.safeParse(artifact.content);
  if (result.success) return { ok: true, data: result.data as any };
  return { ok: false, error: result.error };
}
