import { z } from "zod";
import { SecretWarningSchema } from "./artifact.js";
import { LegacyUtcTimestampSchema } from "./legacy-utc.js";

/** A reference to specific lines in a file — used in comments to link to code */
export const CodeReferenceSchema = z.object({
  filePath: z.string(),
  lineStart: z.number().int().positive(),
  lineEnd: z.number().int().positive(),
  snippet: z.string().optional().describe("The selected code text"),
});

export type CodeReference = z.infer<typeof CodeReferenceSchema>;

/**
 * #680 slice 2 — caps for an anchor pointed at inside an HTML `page` artifact.
 * The anchor is built by the annotator script running INSIDE the sandboxed
 * frame (untrusted: after Run, agent script shares that frame and could post a
 * spoofed one), so every string is capped here and the schema is checked at
 * every boundary: the parent's postMessage filter, the HTTP comment route and
 * the store.
 */
export const HTML_ANCHOR_LIMITS = {
  locator: 512,
  quote: 280,
  affix: 32,
  header: 200,
  nodeId: 200,
  href: 512,
  /** #714 gap 10 — the nearest preceding heading's text. */
  sectionHeading: 120,
  /** #714 gap 10 — the nearest ancestor (or section heading) id. */
  sectionId: 200,
} as const;

export const HtmlAnchorKindSchema = z.enum(["element", "text", "cell", "diagram-node", "link"]);
export type HtmlAnchorKind = z.infer<typeof HtmlAnchorKindSchema>;

/**
 * #680 slice 2 — where on an HTML page a comment points, modelled on the W3C
 * Web Annotation selectors: a CSS path (`locator`, preferring `#id`, then a
 * stable `data-*`, then `tag:nth-of-type`) plus a text-quote selector (`quote`
 * with up to 32 characters of `prefix`/`suffix`) so the spot can be re-found
 * when the locator no longer matches. `table` names a cell by its header TEXT
 * (not indices), `nodeId` names a Mermaid node, `href` is the link target (link
 * anchors only). `version` is the page version the anchor was made on.
 *
 * #714 gap 10 — `section` says which part of the page the spot is in:
 * `heading` is the nearest preceding h1–h6 text (or the first heading inside
 * a clicked container), `id` the nearest ancestor-or-self id, else that
 * heading's own id. Element, cell, node and link anchors carry `prefix` /
 * `suffix` too (the page text just outside the element), so a click on a
 * generic container in a generated page can still be told apart. All optional:
 * every anchor stored before this loads unchanged.
 */
export const HtmlAnchorSchema = z
  .object({
    kind: HtmlAnchorKindSchema,
    locator: z.string().min(1).max(HTML_ANCHOR_LIMITS.locator),
    quote: z.string().max(HTML_ANCHOR_LIMITS.quote),
    prefix: z.string().max(HTML_ANCHOR_LIMITS.affix).optional(),
    suffix: z.string().max(HTML_ANCHOR_LIMITS.affix).optional(),
    table: z
      .object({
        row: z.string().max(HTML_ANCHOR_LIMITS.header).optional(),
        col: z.string().max(HTML_ANCHOR_LIMITS.header).optional(),
      })
      .optional(),
    nodeId: z.string().max(HTML_ANCHOR_LIMITS.nodeId).optional(),
    href: z.string().max(HTML_ANCHOR_LIMITS.href).optional(),
    version: z.number().int().positive().optional(),
    section: z
      .object({
        heading: z.string().max(HTML_ANCHOR_LIMITS.sectionHeading).optional(),
        id: z.string().max(HTML_ANCHOR_LIMITS.sectionId).optional(),
      })
      .optional(),
  })
  .superRefine((a, ctx) => {
    if (a.kind === "text" && a.quote.trim().length === 0) {
      ctx.addIssue({ code: "custom", path: ["quote"], message: "a text anchor needs the selected text as its quote" });
    }
    if (a.href !== undefined && a.kind !== "link") {
      ctx.addIssue({ code: "custom", path: ["href"], message: "href is only allowed on a link anchor" });
    }
  });
export type HtmlAnchor = z.infer<typeof HtmlAnchorSchema>;

/**
 * #680 slice 2 — the store choke point for `target.htmlAnchor` (mirrors
 * sanitizeSkeletonAnchor): a valid anchor is kept in its parsed form (unknown
 * keys dropped), an invalid one is dropped rather than persisted. The HTTP route
 * refuses an invalid anchor with a 400 before it gets here; this is the backstop
 * for every other writer.
 */
export function sanitizeHtmlAnchor<T extends Record<string, unknown> | undefined>(target: T): T {
  if (!target || !("htmlAnchor" in target)) return target;
  const { htmlAnchor: raw, ...rest } = target as Record<string, unknown>;
  const parsed = HtmlAnchorSchema.safeParse(raw);
  if (!parsed.success) return rest as unknown as T;
  return { ...rest, htmlAnchor: parsed.data } as unknown as T;
}

export const CommentTargetSchema = z.object({
  artifactId: z.string(),
  lineNumber: z.number().int().optional(),
  lineStart: z.number().int().optional(),
  lineEnd: z.number().int().optional(),
  filePath: z.string().optional(),
  // #186 — which diff side a changeset line comment anchors to. ABSENT means
  // "new" (every existing comment keeps its meaning). "old" marks a comment on
  // a REMOVED line — its anchor is (filePath, lineStart:=oldLine, side:"old"),
  // so a `del` line (which has only an oldLine) can receive "why did you remove
  // this?" and a fully-deleted file gets commentable lines throughout. Old (new
  // 26) and old (old 26) are DIFFERENT lines in the same file, so this
  // discriminator keeps their comments from colliding. Optional per back-compat.
  side: z.enum(["old", "new"]).optional().describe("Diff side a changeset line comment anchors to; absent = new (added/context line), 'old' = a removed line"),
  findingIndex: z.number().int().optional(),
  evidenceIndex: z.number().int().optional(),
  stepIndex: z.number().int().optional(),
  alternativeIndex: z.number().int().optional().describe("Index into a reasoning artifact's alternativeDetails[]"),
  optionId: z.string().optional().describe("The option id this comment targets (for decision artifacts)"),
  sectionId: z.string().optional(),
  // D8 (M6) — stable requirement identity. stepIndex-anchored requirement
  // comments silently reattach to the wrong requirement when a revision
  // reorders them; REQ-ids are stable across reorders.
  requirementId: z.string().optional().describe("The spec requirement id (e.g. REQ-1) this comment targets"),
  // D8 (H1) — open questions are now answerable; index into openQuestions[].
  questionIndex: z.number().int().optional().describe("Index into the artifact's openQuestions[]"),
  visualId: z.string().optional().describe("The plan/spec visual (diagram, file_map, prototype) this comment targets"),
  // #197 (F3) — the deprecated one-line `target.suggestion` STRING is GONE from
  // the schema. It had no producer since #199 (the web composer emits only the
  // first-class `comment.suggestion` OBJECT) and no consumer since #188 deleted
  // its check_feedback branch. Zod strips unknown keys on parse, so an old stored
  // comment that still carries `target.suggestion` loads unchanged — the key is
  // dropped, never crashes. The canonical surface is `CommentSuggestionSchema`
  // (see the comment-level `suggestion` object below).
  // #140 — a region selected on a rendered Mermaid diagram. TEXTUAL, not a
  // screenshot: the agent gets the hit-tested node ids + labels (which it can
  // locate in the Mermaid source it authored) plus the normalized rect. Every
  // sub-field optional; an old comment with no `region` loads unchanged. The
  // rect is normalized to the SVG's own rendered box (0..1) so it survives
  // responsive scaling. `labels` disambiguates when a node id is later removed
  // by a diagram revision (the comment must NOT vanish — see check-feedback).
  region: z
    .object({
      x: z.number(),
      y: z.number(),
      w: z.number(),
      h: z.number(),
      elementIds: z.array(z.string()).optional().describe('Hit-tested g.node ids, e.g. ["flowchart-AuthGate-1"]'),
      labels: z.array(z.string()).optional().describe('Hit-tested node labels, e.g. ["AuthGate"]'),
    })
    .optional()
    .describe("A rectangle selected on a rendered Mermaid diagram (visualId), anchored textually to the nodes it covers"),
  // #171 — cross-file comment anchors for a changeset. A single-file line
  // comment within a changeset uses `filePath` + `lineStart`/`lineEnd` above
  // (filePath already existed); a CROSS-FILE thread carries 2+ entries here so
  // one comment can bind two (or more) locations across files — the thing
  // single-file review fundamentally can't say (e.g. "this TTL constant and
  // that middleware check must stay in sync"). All optional; an old comment
  // with no `anchors` loads unchanged.
  anchors: z
    .array(
      z.object({
        filePath: z.string(),
        lineStart: z.number().int(),
        lineEnd: z.number().int().optional(),
      }),
    )
    .optional()
    .describe("Cross-file comment anchors — 2+ entries make this a cross-file thread spanning changeset files"),
  // Skeleton plans, parity PR 3 (#609 review M2) — which skeleton snapshot a
  // line comment was written on, captured AT COMMENT TIME: the approved
  // `skelcode:` snapshot (immutable) or the live `skelcode-live:` view as of a
  // read. The live view is re-read in place, so the line's text and fence are
  // recorded here; check_feedback resolves against them, not the current code.
  skeletonAnchor: z
    .object({
      snapshot: z.enum(["approved", "live"]),
      takenAt: z.string().max(64).optional(),
      readAt: z.number().optional(),
      fenceId: z.string().max(120).optional(),
      lineText: z.string().max(500).optional(),
    })
    .optional()
    .describe("Skeleton plans: the snapshot (approved / live as of a read) a line comment was written on, with its line text and fence at that time"),
  // #680 slice 2 — an element, text selection, table cell, Mermaid node or link
  // pointed at inside a `page` artifact's sandboxed HTML. Optional; an old
  // comment with no `htmlAnchor` loads unchanged.
  htmlAnchor: HtmlAnchorSchema.optional().describe("Page artifacts: the element, text, cell, diagram node or link this comment points at"),
});

export type CommentTarget = z.infer<typeof CommentTargetSchema>;

export const CommentAuthorSchema = z.enum(["human", "agent"]);

export const CommentIntentSchema = z.enum(["comment", "question", "suggestion"]);
export type CommentIntent = z.infer<typeof CommentIntentSchema>;

// #172 — suggested edits. The human proposes CONCRETE code (not just prose) and
// the agent MUST respond. This is a first-class negotiable object stored on the
// comment (distinct from the legacy `target.suggestion` string, which is a
// one-line hint). Every field the agent needs to act — original vs replacement,
// the line range, the state, and any counter — lives here so check_feedback can
// deliver it as structuredContent without re-deriving from the diff.
//
// State machine (see file-store.updateCommentSuggestion + check-feedback):
//   pending   — human proposed; the agent owes a response.
//   applied   — resolved into a version. appliedInVersion links the version
//               that contains the human's code (or, when `counter` is present,
//               the counter the human accepted via "Take the counter").
//   countered — the agent proposed a different edit; awaiting the human.
//   insisted  — the human overrode the counter; their EXACT version is
//               authoritative. The agent applies it verbatim, does not re-argue.
export const SuggestionStateSchema = z.enum(["pending", "applied", "countered", "insisted"]);
export type SuggestionState = z.infer<typeof SuggestionStateSchema>;

export const SuggestionCounterSchema = z.object({
  /** The agent's alternative code. Optional — a counter can be reason-only. */
  replacementText: z.string().optional(),
  reason: z.string(),
});
export type SuggestionCounter = z.infer<typeof SuggestionCounterSchema>;

export const CommentSuggestionSchema = z.object({
  originalText: z.string(),
  replacementText: z.string(),
  lineStart: z.number().int(),
  lineEnd: z.number().int(),
  state: SuggestionStateSchema,
  /** The artifact version that shipped this edit (set when the agent applies). */
  appliedInVersion: z.number().int().positive().optional(),
  counter: SuggestionCounterSchema.optional(),
});
export type CommentSuggestion = z.infer<typeof CommentSuggestionSchema>;

/**
 * The human-readable summary used as a suggestion comment's `content` when the
 * human leaves the "why" note blank. Shared so the composer (which sets it) and
 * the ledger (which detects a GENUINE why by comparing against it) can't drift.
 */
export function suggestionSummary(filePath: string | undefined, lineStart: number, lineEnd: number): string {
  const loc = lineEnd > lineStart ? `${lineStart}–${lineEnd}` : `${lineStart}`;
  return `Suggested edit to ${filePath ?? "code"}:${loc}`;
}

/** #680 slice 4 — the longest stance phrase a page "Rule this out" records
 *  (see page-rule-out.ts), so a stance stays a phrase, not a paragraph. */
export const PAGE_RULE_OUT_KEY_MAX = 120;

/**
 * #680 slice 4 — stamped on the anchored comment a page "Rule this out" leaves,
 * so the agent (check_feedback) and the companion can tell it from a plain
 * comment. `description` is the stance phrase that was recorded as rejected.
 * Server-set only: the public comment route never accepts it.
 */
export const CommentRuleOutSchema = z.object({
  description: z.string().min(1).max(PAGE_RULE_OUT_KEY_MAX),
});
export type CommentRuleOut = z.infer<typeof CommentRuleOutSchema>;

/**
 * #714 gap 7 — stamped on an anchored page comment when the agent revised the
 * page and named this comment as addressed (standalone `revise-page
 * --ack-comment-id`). `artifactId`/`version` are the revision that addressed
 * it, so the companion can say "Addressed in vN" instead of conflating it with
 * the MCP drain-on-read `acknowledged` bit. Server-set only (the public comment
 * routes never accept it); optional, so older records load unchanged.
 */
export const CommentAddressedInSchema = z.object({
  artifactId: z.string().min(1).max(256),
  version: z.number().int().positive(),
  /** When that revision was made (its createdAt), so a later human reply can
   *  reopen the comment. Optional: older stamps fall back to the revision's
   *  own artifact record. */
  at: z.string().datetime().optional(),
});
export type CommentAddressedIn = z.infer<typeof CommentAddressedInSchema>;

/**
 * #727 — the most re-anchors one comment keeps. Past it the human is refused
 * (409 comment_not_reanchorable, reason cap_reached).
 */
export const COMMENT_REANCHOR_MAX = 10;

/**
 * #727 — one human re-anchor of an orphaned page comment: the new spot
 * (`htmlAnchor`) on page version `artifactId`/`version`, made at `at`.
 * `requeued` is set when the agent had already read the comment (or had it
 * delivered while the move landed), so the move put it back in the agent's queue (check_feedback words it as RE-ANCHORED BY
 * THE HUMAN). Appended by the daemon's re-anchor route only; `target` is
 * never rewritten, so the page-revision proof digest, ask answering, rule-out
 * sourceAnchor and the duplicate key all keep reading the original anchor.
 */
export const CommentReanchorSchema = z.object({
  htmlAnchor: HtmlAnchorSchema,
  artifactId: z.string().min(1).max(256),
  version: z.number().int().positive(),
  at: z.string().datetime(),
  requeued: z.literal(true).optional(),
});
export type CommentReanchor = z.infer<typeof CommentReanchorSchema>;

export const CommentSchema = z.object({
  id: z.string(),
  /** Set by the store for individual verdicts saved without text deduplication. */
  findingTriageVersion: z.literal(1).optional(),
  sessionId: z.string(),
  target: CommentTargetSchema,
  parentCommentId: z.string().nullable(),
  author: CommentAuthorSchema,
  content: z.string().min(1),
  codeReferences: z.array(CodeReferenceSchema).optional().describe("Code snippets referenced in this comment"),
  /**
   * Default "comment". "question" means the human wants an explanation and
   * the agent should respond with answer_question.
   */
  intent: CommentIntentSchema.optional(),
  // #172 — a first-class suggested edit (intent === "suggestion"). Optional for
  // backward compatibility (project rule: all new fields optional); an old
  // daemon that doesn't understand it treats the comment as a plain comment and
  // simply ignores this field — graceful degradation, never a crash.
  suggestion: CommentSuggestionSchema.optional(),
  // #680 slice 4 — present only on the comment a page "Rule this out" leaves;
  // the matching rejected stance is in the project's rejection memory.
  ruleOut: CommentRuleOutSchema.optional(),
  // #714 gap 7 — the page revision that addressed this comment (see above).
  addressedIn: CommentAddressedInSchema.optional(),
  /**
   * #727 — the human's re-anchors of this page comment, oldest first (see
   * CommentReanchorSchema). Server-set only: the create schemas never accept
   * it and the store never copies it from a create request.
   */
  reanchors: z.array(CommentReanchorSchema).max(COMMENT_REANCHOR_MAX).optional(),
  /**
   * #727 — how many of `reanchors` the agent had been delivered when it last
   * read this comment through check_feedback (absent = none, i.e. it saw the
   * original spot, if it read the comment at all). A later move is reported
   * as moved FROM the spot at that count. Server-set only.
   */
  reanchorsSeen: z.number().int().nonnegative().max(COMMENT_REANCHOR_MAX).optional(),
  /** Server-stamped only for the note owned by a page verdict history entry. */
  verdictFeedback: z.literal(true).optional(),
  /** Set when an agent-authored reply has answered this question. */
  answeredByCommentId: z.string().nullable().optional(),
  /**
   * Set when the human marks their OWN unanswered question resolved (e.g. they
   * figured it out themselves, or it's no longer relevant). Lets the "waiting
   * on human" signal stop counting a question the agent never answered. Purely
   * human-driven; does not touch the agent's `acknowledged` queue.
   */
  humanResolvedAt: LegacyUtcTimestampSchema.nullable().optional(),
  /** Changes on each explicit Resolve/Reopen so stale delivery cannot drain a newer reopen. */
  humanResolutionToken: z.string().uuid().optional(),
  /**
   * #160 — secret-scanner matches found in this comment's body at create
   * time. A comment with a secret is HUMAN-authored (the risk is a key
   * pasted into a comment that then flows into agent context and disk), so
   * the daemon's comment-create path scans and persists the labels-only
   * result here — pattern prefix + label (+ line), NEVER the matched value.
   * Optional for backward compatibility (project rule: all new fields
   * optional); old comments without it load unchanged.
   */
  secretWarnings: z.array(SecretWarningSchema).optional(),
  /**
   * #187 — set when this comment was posted to an already-CLOSED (approved)
   * artifact via the late FOLLOW-UP lane: no status change, no review reopening —
   * the review-closed verdict stands, and the agent is told to treat this as NEW
   * INPUT (answer it, or present a fresh artifact/revision if warranted), not as
   * review feedback. STORE-AUTHORITATIVE: set at addComment time from the target
   * artifact's status (isLateCommentableStatus) — never trusted from the client,
   * so a tab can't forge or suppress it. Optional per the all-new-fields-optional
   * rule; ABSENT on every normal draft-review comment (byte-identical on disk).
   */
  followUp: z.boolean().optional(),
  acknowledged: z.boolean(),
  createdAt: z.string().datetime(),
});

export type Comment = z.infer<typeof CommentSchema>;

/**
 * #727 — where a page comment points NOW: its latest re-anchor, else its
 * original `target`. Pins, relocation, check_feedback delivery and
 * read-page-feedback use this; the proof digest, ask answering, rule-out and
 * the duplicate key stay on `target`. A malformed stored entry is ignored.
 */
export function effectivePageAnchor(
  c: Pick<Comment, "target"> & { reanchors?: unknown },
): { artifactId: string; htmlAnchor?: HtmlAnchor; version?: number; reanchored: boolean } {
  const list = Array.isArray(c.reanchors) ? c.reanchors : [];
  const last = list[list.length - 1] as Partial<CommentReanchor> | undefined;
  if (last && typeof last.artifactId === "string" && last.htmlAnchor && typeof last.htmlAnchor === "object") {
    return {
      artifactId: last.artifactId,
      htmlAnchor: last.htmlAnchor,
      ...(typeof last.version === "number" ? { version: last.version } : {}),
      reanchored: true,
    };
  }
  return {
    artifactId: c.target.artifactId,
    ...(c.target.htmlAnchor ? { htmlAnchor: c.target.htmlAnchor } : {}),
    ...(c.target.htmlAnchor?.version != null ? { version: c.target.htmlAnchor.version } : {}),
    reanchored: false,
  };
}

export const CreateCommentRequestSchema = z.object({
  target: CommentTargetSchema,
  content: z.string().min(1),
  parentCommentId: z.string().nullable().optional(),
  codeReferences: z.array(CodeReferenceSchema).optional(),
  intent: CommentIntentSchema.optional(),
  // #172 — carry the suggested-edit object on create so a posted suggestion
  // renders as a first-class card immediately (not a plain comment).
  suggestion: CommentSuggestionSchema.optional(),
});

export type CreateCommentRequest = z.infer<typeof CreateCommentRequestSchema>;
