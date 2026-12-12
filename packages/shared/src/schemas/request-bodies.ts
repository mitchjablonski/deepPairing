/**
 * U2 — Zod schemas for the public HTTP routes' request bodies.
 *
 * Pre-U2 routes did `const body = await c.req.json()` and then ran ad-hoc
 * `typeof` guards: missing fields silently became `undefined`, wrong-type
 * fields slipped through to the store, and an empty body could crash a
 * `body.foo.bar` access deeper in the handler. The code-quality reviewer
 * flagged this as one of the three highest-leverage findings.
 *
 * Every schema here is the boundary contract for one route. The route uses
 * `safeParse` and returns 400 with the Zod issue list on failure — the
 * frontend's safeFetch wraps that into an ApiError → toast.
 *
 * Optional fields stay optional so older clients keep working through a
 * schema bump. `.passthrough()` is deliberately NOT used: unknown fields
 * mean the client has drifted from the contract and we want to know.
 */
import { z } from "zod";
import { CommentSuggestionSchema, HtmlAnchorSchema, SuggestionCounterSchema } from "./comment.js";
import { RequestIntentSchema, RequestScopeSchema, RequestSourceSchema } from "./request.js";
import { PAGE_RENDER_ISSUES_VISUAL_ID, parsePageRenderIssues } from "./page-render-issues.js";

// G1 (#198b) — POST /api/requests. The human INITIATES a request to the agent
// from the composer. `text` is the free-text fill-in; `intent` is one of the
// three presets that tells the agent which artifact type fulfils it. Optional
// fields stay optional per the back-compat convention.
export const CreateRequestBodySchema = z.object({
  text: z.string().min(1).max(2000),
  intent: RequestIntentSchema,
  // P2 (round-11 MED 3) — scope as DATA. A one-click "Explain this hunk" now
  // sends WHERE it was fired from alongside the prose, so the ask can't degrade
  // into a whole-codebase tour when the copy drifts. Both optional: an older
  // client (or the plain composer) omits them and the route behaves exactly as
  // before.
  source: RequestSourceSchema.optional(),
  scope: RequestScopeSchema.optional(),
});
export type CreateRequestBody = z.infer<typeof CreateRequestBodySchema>;

// POST /api/comments — submit a comment from the web UI.
export const CommentBodySchema = z.object({
  artifactId: z.string().min(1),
  content: z.string().min(1),
  /** Optional target metadata: line/finding/evidence/step/sectionId,
   *  shape varies by the artifact's renderer. Validated as a record so we
   *  don't have to enumerate every renderer's anchor strategy here. */
  target: z
    .record(z.string(), z.unknown())
    // #680 slice 2 — the one anchor field built by untrusted code (the
    // annotator inside the page's sandboxed frame) is checked strictly here:
    // a malformed or over-length `htmlAnchor` is a 400, never stored.
    .superRefine((t, ctx) => {
      if (t.htmlAnchor === undefined) return;
      const r = HtmlAnchorSchema.safeParse(t.htmlAnchor);
      if (!r.success) {
        const first = r.error.issues[0];
        ctx.addIssue({
          code: "custom",
          path: ["htmlAnchor", ...(first?.path ?? []).map((p) => (typeof p === "symbol" ? String(p) : p))],
          message: `invalid htmlAnchor: ${first?.message ?? "malformed"}`,
        });
      }
    })
    .optional(),
  intent: z.enum(["comment", "question", "suggestion"]).optional(),
  parentCommentId: z.string().nullable().optional(),
  // #172 — a first-class suggested edit (intent === "suggestion"). Optional so
  // older clients keep working through the schema bump.
  suggestion: CommentSuggestionSchema.optional(),
});
export type CommentBody = z.infer<typeof CommentBodySchema>;

// #727 — POST /api/comments/:commentId/reanchor: the human moves an orphaned
// page comment to a new spot on the page version under review. The anchor is
// built by the annotator in the sandboxed frame, so it is checked strictly
// (and its `version` must name that page version — checked by the route).
// `expectedReanchors` is the re-anchor count the tab saw (compare-and-swap).
export const CommentReanchorBodySchema = z.object({
  artifactId: z.string().min(1).max(256),
  htmlAnchor: HtmlAnchorSchema,
  expectedReanchors: z.number().int().nonnegative(),
});
export type CommentReanchorBody = z.infer<typeof CommentReanchorBodySchema>;

// POST /api/comments/:commentId/suggestion — human resolves a countered
// suggestion. "take_counter" accepts the agent's counter; "insist" makes the
// human's exact version authoritative (verbatim, no further round-trip).
export const SuggestionResolveBodySchema = z.object({
  action: z.enum(["take_counter", "insist"]),
});
export type SuggestionResolveBody = z.infer<typeof SuggestionResolveBodySchema>;

// POST /api/internal/sessions/:sessionId/comments/:commentId/suggestion — the
// AGENT-driven transition (from answer_question via DaemonClient). Deliberately
// STRICT and narrow: only "applied"/"countered" states (take/insist are
// HUMAN-only via the public route), a positive-int version, and a well-formed
// counter — so a hostile/garbage internal call can't persist `state:"obliterated"`
// or a NaN version. `.strict()` also rejects `resetAcknowledged` (never sent on
// the agent path) and a raw `insisted` injection.
export const SuggestionUpdateBodySchema = z
  .object({
    state: z.enum(["applied", "countered"]).optional(),
    appliedInVersion: z.number().int().positive().optional(),
    counter: SuggestionCounterSchema.optional(),
  })
  .strict();
export type SuggestionUpdateBody = z.infer<typeof SuggestionUpdateBodySchema>;

// POST /api/decisions/:decisionId — resolve a decision from the web UI.
// #197 (F3) — the write-only prediction fields (`confidence`, `predictedOutcome`)
// were dropped from this request body. The calibration loop was cut in E3 (#194)
// and no surface ever rendered them, so accepting them on write was a standing
// confusion. Old persisted decision records that carry them still parse (the
// stored DecisionResponseSchema keeps both optional — read-tolerant); they are
// simply no longer accepted from the UI. Zod strips any stray fields on read.
export const DecisionResolveBodySchema = z.object({
  optionId: z.string().min(1),
  reasoning: z.string().optional(),
  reviewedRevision: z.string().max(64).optional(),
  requestId: z.string().uuid().transform((id) => id.toLowerCase()).optional(),
  requireDecisionRecord: z.boolean().optional(),
});
export type DecisionResolveBody = z.infer<typeof DecisionResolveBodySchema>;

// #620 — POST /api/decisions/:decisionId/pick — dedicated fenced endpoint for
// terminal option picks so callers fail fast with 404 before any mutation on a
// legacy pre-upgrade daemon that would omit requestId / requireDecisionRecord.
export const DecisionPickBodySchema = z.object({
  optionId: z.string().min(1),
  reasoning: z.string().optional(),
  reviewedRevision: z.string().max(64).optional(),
  requestId: z.string().uuid().transform((id) => id.toLowerCase()),
});
export type DecisionPickBody = z.infer<typeof DecisionPickBodySchema>;

// #620 — POST /api/decisions/:decisionId/reject — whole-card rejection behind
// the same decision lock and revision/terminal fences as resolve.
export const DecisionRejectBodySchema = z.object({
  feedback: z.string().trim().min(3).max(2000),
  concept: z.string().trim().max(200).optional(),
  reviewedRevision: z.string().max(64).optional(),
  requestId: z.string().uuid().transform((id) => id.toLowerCase()).optional(),
  /** #866 slice 2 — `deeppairing decide … --also`: other names the human
   *  typed for the rejected framing, saved as confirmed aliases on the stance
   *  this reject records (validated like POST /api/stances/:id/aliases). */
  aliases: z.array(z.string().max(500)).max(64).optional(),
});
export type DecisionRejectBody = z.infer<typeof DecisionRejectBodySchema>;

// #549 — POST /api/decisions/:decisionId/options/:optionId/never-suggest.
// The explicit per-option "Never suggest this": records THAT one option as a
// rejected stance. Picking a different option no longer does this implicitly.
export const DecisionOptionNeverSuggestBodySchema = z.object({
  reason: z.string().max(2000).optional(),
  /** #866 slice 2 — other names the human typed for this option, saved as
   *  confirmed aliases on the stance it records (validated like
   *  POST /api/stances/:id/aliases). */
  aliases: z.array(z.string().max(500)).max(64).optional(),
});
export type DecisionOptionNeverSuggestBody = z.infer<typeof DecisionOptionNeverSuggestBodySchema>;

// POST /api/artifacts/:artifactId/status — approve / revise / reject / obsolete
// ("obsolete" = dismissed as overcome by new information).
export const StatusUpdateBodySchema = z.object({
  status: z.enum(["approved", "revised", "rejected", "obsolete"]),
  feedback: z.string().optional(),
  /**
   * On reject, the human-named pattern being rejected — the cross-project
   * ledger key. Optional: when absent the server falls back to the agent's
   * named concept, then the artifact title (legacy behavior). Naming it
   * explicitly is what lets a future paraphrase get caught across projects.
   */
  concept: z.string().optional(),
  /**
   * #866 slice 2 — on reject only: other names for the rejected approach,
   * typed by the human in the companion's reject step ("Other names for
   * this?"). Saved as confirmed aliases on the resulting stance (a match on
   * one ASKS, never blocks), validated server-side exactly like
   * POST /api/stances/:id/aliases. Absent or empty = no change.
   */
  aliases: z.array(z.string().max(500)).max(64).optional(),
  /**
   * #866 slice 2 review — on reject only: the id of the human comment that
   * already carries this reason (posted by an earlier attempt of the same
   * reject whose status half failed). When it names a human comment on this
   * artifact with exactly this text, the route records the reason in the
   * ledger but writes no second comment. Anything else is ignored.
   */
  reasonCommentId: z.string().max(64).optional(),
  /**
   * #521 — marks an approval as the confidence auto-approve countdown (not a
   * human click). The server re-checks, at commit, that the current autonomy
   * level still permits it and refuses (409 auto_approve_not_permitted) if not.
   * Absent = an explicit human action, never gated.
   */
  reason: z.enum(["auto_confidence"]).optional(),
  /**
   * #686 P2d — on approve, the `updatedAt` of the artifact exactly as the tab
   * rendered it. For a skeleton plan the server refuses (409 stale_review) when
   * it no longer matches the stored artifact. Absent (older clients) = no check.
   */
  reviewedRevision: z.string().max(64).optional(),
  /**
   * #686 P2d — on approve, the human confirmed approving a skeleton plan that
   * still has unanswered line/step comments (the second step after a 409
   * open_line_comments). Ignored on an auto_confidence approval.
   */
  acknowledgeOpenComments: z.boolean().optional(),
});
export type StatusUpdateBody = z.infer<typeof StatusUpdateBodySchema>;

/**
 * POST /api/decisions/:decisionId/close-out — the context bank's triage
 * affordance. Retires an open decision WITHOUT selecting an option (the
 * backing artifact goes to the existing terminal status `obsolete`).
 *
 * Every field is optional and additive:
 *  - `projectRoot` — the OWNING project. Present so the server can refuse a
 *    cross-project close-out explicitly (400) instead of silently writing into
 *    whichever store this daemon happens to hold. Cross-project writes are a
 *    later slice; the bank still SHOWS those decisions meanwhile.
 *  - `sessionId` — the owning session, so a decision in a DEAD (unregistered)
 *    session can still be closed out. Falls back to the X-Session-Id header.
 *  - `note` — an optional human note recorded as a comment on the card ("a
 *    later card replaced this"). Never a decision response: there is
 *    deliberately no optionId in this schema, so nothing downstream can read a
 *    dismissal as a choice.
 */
export const DecisionCloseOutBodySchema = z.object({
  projectRoot: z.string().max(4096).optional(),
  sessionId: z.string().max(200).optional(),
  note: z.string().max(2000).optional(),
});
export type DecisionCloseOutBody = z.infer<typeof DecisionCloseOutBodySchema>;

// POST /api/artifacts/:artifactId/rename
export const RenameBodySchema = z.object({
  title: z.string().min(1),
});
export type RenameBody = z.infer<typeof RenameBodySchema>;

// #206 (I1) — POST /api/features/overrides — the human's corrections to the
// DERIVED Features grouping. Two mutually-exclusive actions, discriminated on
// `action`:
//   - "rename" — set a group's display title (empty title clears the override).
//   - "assign" — move an artifact into a group (groupKey "__ungrouped__" pulls
//                it out of every feature; empty groupKey clears the assignment).
// A HUMAN correction, so it mirrors /api/comments' guard stack (hash + bearer +
// body-cap) rather than carrying any auth of its own.
export const FeatureOverrideBodySchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("rename"),
    groupKey: z.string().min(1).max(120),
    /** Empty string is allowed and CLEARS the rename (back to the derived label). */
    title: z.string().max(120),
  }),
  z.object({
    action: z.literal("assign"),
    artifactId: z.string().min(1).max(120),
    /** The target group slug, "__ungrouped__", or "" to clear the assignment. */
    groupKey: z.string().max(120),
  }),
]);
export type FeatureOverrideBody = z.infer<typeof FeatureOverrideBodySchema>;

// #171/#175 — POST /api/artifacts/:artifactId/changeset-review — set ONE file's
// DISPOSITION (or clear it with state=null). Review PROGRESS, persisted on the
// artifact content; NOT a decision record. #175 — "needs_changes" joins
// "reviewed" (the "skipped" toggle is gone — never sent by the current client,
// only tolerated on READ of legacy on-disk state), and an optional `reason`
// rides a needs_changes flag so the send-back can name why each file was flagged.
export const ChangesetReviewBodySchema = z.object({
  filePath: z.string().min(1),
  state: z.enum(["reviewed", "needs_changes"]).nullable(),
  /** #175 — reason for a needs_changes flag; ignored for other states. */
  reason: z.string().optional(),
});
export type ChangesetReviewBody = z.infer<typeof ChangesetReviewBodySchema>;

// Autonomy level — the single source of truth for the enum. Exported so the
// internal daemon route validates against the SAME schema as /api/preferences
// (per the repo convention: schemas, not hand-rolled checks). This dial arms
// the auto-approve countdown, so an unvalidated value that survives to the
// store fails OPEN toward less supervision — every write path must gate on it.
export const AutonomyLevelSchema = z.enum(["supervised", "balanced", "autonomous"]);
export type AutonomyLevel = z.infer<typeof AutonomyLevelSchema>;

// #139 — detail density (verbosity) is ORTHOGONAL to autonomy: autonomy
// governs artifact COUNT + gating (auto-approve), detailDensity governs how
// much PROSE rides inside each artifact. Optional + absent-means-"terse" so a
// fresh install pairs plain-by-default; an existing preferences.json with no
// field also reads as terse (X1 — the plain-explanation legibility flip).
export const DetailDensitySchema = z.enum(["rich", "terse"]);
export type DetailDensity = z.infer<typeof DetailDensitySchema>;

// Explanation persona — the WHO axis, ORTHOGONAL to both autonomy (how MANY
// artifacts) and detailDensity (how MUCH prose). Persona governs who the prose
// is FRAMED FOR — the audience the agent writes to — not the count or the
// verbosity. Three real personas plus "auto":
//   - "auto" (default) — let the agent INFER the audience from THE WORK
//     (ownership/subject/risk; see SKILL Voice + the first-call hint). This is
//     the alive default; it contributes the EMPTY string to the hint, exactly
//     like terse-default, so a fresh install and any session with no persona
//     set pay zero extra bytes. (The OVERRIDE is persisted PER-SESSION — see
//     the store's session-prefs bucket — not in project preferences.json.)
//   - "fluent-engineer" — today's BUILD-mode voice (assume code literacy).
//   - "new-to-this-code" — today's REVIEW-mode voice, named (orient to intent
//     + blast radius).
//   - "stakeholder" — the genuinely-new one: translate OUT of code, route
//     understanding through the DECISION, plain language.
// Optional + absent-means-"auto" so back-compat is byte-clean.
export const PersonaSchema = z.enum(["auto", "fluent-engineer", "new-to-this-code", "stakeholder"]);
export type Persona = z.infer<typeof PersonaSchema>;

// POST /api/preferences — autonomy level + detail density + explanation persona
// + future per-session prefs.
export const PreferenceBodySchema = z.object({
  autonomyLevel: AutonomyLevelSchema.optional(),
  detailDensity: DetailDensitySchema.optional(),
  // Explanation persona (the WHO axis). Optional; absent reads as "auto".
  persona: PersonaSchema.optional(),
  /**
   * Q2 — cross-project publish opt-in (`globalLedgerPublish` in
   * preferences.json). Pre-Q2 the ONLY way to flip this was the interactive
   * `init` prompt or `philosophy publish on|off` — neither of which the
   * recommended marketplace install path ever runs, so the cross-project
   * half of the product was structurally unreachable for those users while
   * the README/plugin card claimed it unconditionally. Default stays FALSE
   * (opt-in is the privacy posture: a malicious dep in one project must not
   * be able to poison the global ledger for every other project).
   */
  globalLedgerPublish: z.boolean().optional(),
});
export type PreferenceBody = z.infer<typeof PreferenceBodySchema>;

// #176 (Option A) — POST /api/render-failures. The BROWSER reports a Mermaid
// diagram that genuinely failed to render (after the client's #163 repair pass
// also failed) so the AGENT learns its diagram is broken — today the client
// repairs/error-states locally and the agent never finds out. Deliberately
// carries ONLY the ids + a short error + the diagram TITLE — NEVER the mermaid
// SOURCE: a secret could hide in a node label, so the wire payload is metadata
// only (the daemon additionally secret-scans the error/title before persisting).
export const RenderFailureBodySchema = z.object({
  artifactId: z.string().min(1),
  /** The stable PlanVisual.id of the diagram that failed. */
  visualId: z.string().min(1),
  /** A short parser/render error string (bounded; the store redacts it if it
   *  smells of a secret — a mermaid error can echo a source label). */
  error: z.string().min(1).max(500),
  /** The diagram's human title, when it has one. Optional + bounded. */
  title: z.string().max(200).optional(),
}).superRefine((b, ctx) => {
  // #714 gap 12 — under the reserved page-issues id the error must be the
  // closed grammar (kinds, counts, class names, tag+attribute, directives):
  // a forged post can't smuggle free page text to the agent this way.
  if (b.visualId === PAGE_RENDER_ISSUES_VISUAL_ID && !parsePageRenderIssues(b.error)) {
    ctx.addIssue({ code: "custom", path: ["error"], message: "page render issues must use the structured page-issues grammar (no free text)" });
  }
});
export type RenderFailureBody = z.infer<typeof RenderFailureBodySchema>;

// #714 gap 12 — the reserved page-issues id and its closed grammar live in
// page-render-issues.ts (exported from the package index).

// POST /api/prompts — save a repair prompt for a decision.
export const PromptBodySchema = z.object({
  content: z.string().min(1),
  decisionId: z.string().min(1),
  sessionId: z.string().min(1),
});
export type PromptBody = z.infer<typeof PromptBodySchema>;

/**
 * Tiny helper: format a ZodError as a human-readable error payload for the
 * 400 response. The frontend's ApiError currently only surfaces `message`
 * and `code`, so we collapse multiple issues into one message; the issues
 * array is included for richer future UIs without changing the shape.
 */
export function formatZodIssues(err: z.ZodError): { error: string; code: string; issues: Array<{ path: string; message: string }> } {
  const issues = err.issues.map((i) => ({
    path: i.path.join(".") || "(root)",
    message: i.message,
  }));
  // noUncheckedIndexedAccess — ZodError.issues is never empty when this is
  // called, but the type can't know; the fallback keeps the message honest
  // rather than asserting.
  const first = issues[0] ?? { path: "(root)", message: "invalid input" };
  const summary = issues.length === 1
    ? `${first.path}: ${first.message}`
    : `${issues.length} validation errors (first: ${first.path}: ${first.message})`;
  return { error: summary, code: "validation_error", issues };
}
