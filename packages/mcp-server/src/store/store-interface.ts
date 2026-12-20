import type { CommentNotReanchorableReason } from "./comment-reanchor.js";
import type { Artifact, ArtifactType, BriefRef, FileWatchNoticeRef, ArtifactStatus, Comment, CommentRuleOut, CommentSuggestion, HtmlAnchor, SuggestionState, SuggestionCounter, DecisionOption, PreflightTrace, Request, RequestIntent, RequestScope, RequestSource } from "@deeppairing/shared";

import type { PostedReviewRecord } from "./posted-reviews.js";
import type { DecisionRejectOutcome, DecisionResolveOutcome, ResolutionAnnouncement } from "./decision-resolve-guard.js";
import type { DurableReviewPostStore } from "../github/durable-review-post.js";
import type { WorkerStopBatch } from "./worker-stop-notices.js";
import type { RetirementInput, RetirementOutcome } from "./retirement.js";

/** Allows both sync (FileStore) and async (DaemonClient) implementations */
type MaybePromise<T> = T | Promise<T>;

/**
 * U7 — closed enum of WHO / WHAT triggered a status transition. Carried in
 * the daemon log on every status mutation and (later) in
 * artifact.statusHistory entries so the timeline view can show "approved by
 * UI button" vs "approved by elicit accept" vs "auto-superseded by revise".
 *
 * `comment_side_effect` is a SENTINEL: nothing in the codebase should ever
 * pass it. Its presence in the log is a smoking gun for the U0.2 family of
 * bugs (commenting silently changes status). Catch it in code review.
 *
 * `unspecified` is the default for legacy callers that haven't been updated
 * yet — keeps the log audit-complete without a flag day.
 */
export type StatusTransitionReason =
  | "ui_approve_button"
  | "ui_revise_button"
  | "ui_reject_button"
  | "ui_decision_resolve"
  | "ui_bulk_accept"
  | "elicit_accept"
  | "agent_revise"
  | "agent_retract"
  | "agent_withdraw"
  | "agent_supersede"
  | "agent_obsolete"
  | "ui_dismiss_obsolete"
  | "demo_script"
  | "comment_side_effect"
  | "unspecified";

export interface DecisionRejectionStanceCollision {
  title: string;
  existingConcept?: string;
  incomingConcept?: string;
  existingReason?: string;
  incomingReason?: string;
}

export type DecisionRejectionStanceOutcome =
  | { kind: "recorded"; wroteRow: boolean; row: RejectedApproach }
  | { kind: "already_applied" }
  | { kind: "collision"; collision: DecisionRejectionStanceCollision };

export interface DecisionRejectionRecord {
  requestId?: string;
  feedbackCommentId: string;
  feedback: string;
  concept?: string;
  rejectedAt: string;
  stancePending?: boolean;
  stanceRecordedAt?: string;
  stanceCollision?: DecisionRejectionStanceCollision;
}

export interface DecisionRecord {
  decisionId: string;
  artifactId: string;
  context: string;
  /** M1.1 — optional short fork-naming title (the learnings/session heading
   *  prefers it over the full-paragraph context). Absent on pre-M1 records. */
  title?: string;
  /** C6c — typed via the unified DecisionOptionBaseSchema (was any[], the
   *  root of ~10 `as any` reads in check-feedback). */
  options: DecisionOption[];
  /** Agent-asserted consequentiality of the decision. */
  stakes?: "low" | "medium" | "high";
  response?: {
    optionId: string;
    reasoning?: string;
    requestId?: string;
    confidence?: "low" | "medium" | "high";
    predictedOutcome?: string;
  };
  /** #620 — recorded metadata for requestId-fenced whole-card rejection. */
  rejection?: DecisionRejectionRecord;
  acknowledged?: boolean;
  createdAt: string;
  resolvedAt?: string;
  /** #711 gate 1 — set once this pick's approval is in the project ledger
   *  (preferences.json approvedPatterns), by the exact-pick path
   *  (IStore.settleDecisionLedger) after the pick was proven on disk.
   *  check_feedback acks such a pick without a second ledger write. Absent on
   *  records resolved before this field existed; check_feedback backfills
   *  those through the same exact-pick path. */
  ledgerRecordedAt?: string;
  /** #711 gate 1 — the durable intent: written in the SAME decisions.json
   *  write as the pick (resolveDecisionAtomic), cleared when ledgerRecordedAt
   *  is stamped. A pick that is on disk with this flag still owes its
   *  idempotent approval (busy preferences lock, or the process stopped
   *  between the pick's flush and the ledger write); check_feedback and the
   *  standalone End closeout settle it. A pick that never reached disk never
   *  carries it, so a restart leaves no approval behind for it. */
  ledgerPending?: boolean;
}

/** #711 gate 1 — what IStore.settleDecisionLedger did for one decision. */
export type DecisionLedgerSettlement =
  /** The approval was published now (announce it). */
  | { kind: "recorded"; description: string; concept?: string; artifactId: string }
  /** Nothing (more) to publish: already stamped, no matching option, or an
   *  acknowledged record from before the ledger stamp existed. */
  | { kind: "settled" }
  /** The pick's resolve hasn't settled yet: not deliverable, not ackable. */
  | { kind: "unsettled" };

export interface PlanReviewRecord {
  artifactId: string;
  verdict?: "approved" | "revised" | "rejected";
  feedback?: string;
  createdAt: string;
  resolvedAt?: string;
}

export interface CreateArtifactParams {
  id: string;
  type: ArtifactType;
  title: string;
  content: Record<string, unknown>;
  agentReasoning?: string;
  relatedArtifactIds?: string[];
  /** When set, this artifact versions a previous one (supersede flow). */
  parentId?: string | null;
  /** Override the default version of 1; used when superseding. */
  version?: number;
  /**
   * #680 slice 3 (review P2-2) — supersede compare-and-swap: refuse (throw
   * ParentSupersededError / HTTP 409 `parent_superseded`) unless `parentId`
   * is still open and has no other version. revise_artifact and the page file
   * watch both set it, so they can never mint two v(N+1) drafts on one parent.
   */
  requireUnsupersededParent?: boolean;
  /**
   * #206 (I1) — the RAW feature tag from the present_* tool's `feature` param
   * (e.g. "Milestone 7", "auth-rework"). The store NORMALIZES it through
   * session-scan.normalizeFeatureId → a stable slug and persists it as
   * `artifact.featureId` (omitted when the tag is empty/unsluggable, so clean
   * artifacts stay byte-identical). Normalizing at the store choke point — the
   * one place every create path (present_* handlers, revise supersede, the
   * daemon internal route, the demo) converges — guarantees an agent tag and a
   * title-prefix of the same milestone land on the ONE group key.
   */
  feature?: string | null;
  /**
   * #533 — the presenting agent's label (see Artifact.presentedBy). The store
   * normalizes (trim, cap 80) and OMITS it when empty, so unlabeled artifacts
   * stay byte-identical.
   */
  presentedBy?: string | null;
  /**
   * #572 slice A — a decision's NORMALIZED brief pin (see Artifact.briefRef).
   * The store persists it only when it has the BriefRef shape, and OMITS it
   * otherwise, so artifacts without one stay byte-identical. Caps are applied
   * earlier, once, at the tool boundary — never here.
   */
  briefRef?: BriefRef;
  // #162 — `secretWarnings` was REMOVED from this param shape: the store now
  // scans `content` authoritatively at create time (parity with addComment),
  // so callers no longer pre-compute or pass warnings — they read the result
  // off the returned artifact (`artifact.secretWarnings`) for the
  // `secret_warning` broadcast. A stale/older client sending the field over
  // the daemon's internal route (its body schema is .passthrough()) is
  // accepted on the wire but IGNORED — the store recomputes.
}

export interface AddCommentParams {
  id: string;
  artifactId: string;
  content: string;
  author: "human" | "agent";
  target?: Record<string, unknown>;
  intent?: "comment" | "question" | "suggestion";
  parentCommentId?: string | null;
  /** FN1 — code evidence attached to the comment (answer_question's `evidence`).
   *  Must be a first-class param so it survives the DaemonClient HTTP round-trip;
   *  pre-FN1 it was mutated onto the returned object and lost in daemon mode. */
  codeReferences?: Array<{ filePath: string; lineStart: number; lineEnd: number; snippet?: string }>;
  /** #172 — a first-class suggested edit posted with the comment (a plain
   *  Record so the store doesn't need to import the shared schema type). */
  suggestion?: CommentSuggestion;
  /** #680 slice 4 — INTERNAL, server-only: this is the anchored comment a page
   *  "Rule this out" leaves; `description` is the stance phrase it recorded.
   *  Set only by the rule-out route; the public comment route never passes it. */
  ruleOut?: CommentRuleOut;
  /**
   * #187 — INTERNAL, server-only: this addComment is the status route's own
   * VERDICT-FEEDBACK comment (an approve/send-back/reject note), posted AFTER the
   * status already flipped. Suppresses the store's late-follow-up stamp so an
   * "Approve with modifications" note (status is now `approved`) is NOT dressed
   * as a late follow-up. Set ONLY by the status handler; the public comment route
   * never forwards it and the internal daemon route strips it, so a client can't
   * suppress a genuine follow-up stamp. Never persisted on the comment.
   */
  verdictFeedback?: boolean;
}

/**
 * #172 — a partial mutation of a comment's `suggestion`. Fields are applied
 * over the existing suggestion; omitted fields are preserved. `resetAcknowledged`
 * re-queues the comment for check_feedback (used by the human take-counter /
 * insist actions so the agent's next poll picks up the new obligation).
 */
export interface SuggestionUpdate {
  state?: SuggestionState;
  appliedInVersion?: number;
  counter?: SuggestionCounter;
  resetAcknowledged?: boolean;
}

/**
 * #172 — the pure transition guard for the AGENT-driven surface (answer_question
 * + the internal daemon route). `updateCommentSuggestion` is a low-level setter;
 * these are the invariants a caller must enforce BEFORE calling it so a bad
 * transition can't (a) flip an insisted override back to countered — which the
 * "counter present ⇒ took-the-counter" ledger branch then mis-reads, destroying
 * the override record — or (b) silently re-stamp a shipped edit with a new
 * version. The human take/insist route never trips these (it only moves
 * countered → applied/insisted), so it doesn't call this.
 */
export function validateSuggestionTransition(
  current: CommentSuggestion,
  update: SuggestionUpdate,
): { ok: true } | { ok: false; code: string; message: string } {
  // A counter is only valid while the negotiation is still open.
  if (update.state === "countered") {
    if (current.state === "insisted") {
      return {
        ok: false,
        code: "suggestion_insisted_authoritative",
        message:
          "The human INSISTED on their exact version after your counter — it is authoritative. Apply it verbatim with suggestionState:\"applied\" + appliedInVersion; do not counter or re-argue.",
      };
    }
    if (current.appliedInVersion != null) {
      return {
        ok: false,
        code: "suggestion_already_applied",
        message: `This suggestion already shipped in v${current.appliedInVersion} — it can no longer be countered.`,
      };
    }
  }
  // The applied-version stamp is write-once (idempotent same-version is fine).
  if (
    update.appliedInVersion != null &&
    current.appliedInVersion != null &&
    current.appliedInVersion !== update.appliedInVersion
  ) {
    return {
      ok: false,
      code: "suggestion_already_applied",
      message: `This suggestion already shipped in v${current.appliedInVersion}; it can't be re-stamped as v${update.appliedInVersion}.`,
    };
  }
  return { ok: true };
}

export interface RecordDecisionParams {
  decisionId: string;
  artifactId: string;
  context: string;
  /** M1.1 — optional short fork-naming title (see DecisionRecord.title). */
  title?: string;
  /** C6c — typed via the unified DecisionOptionBaseSchema (was any[], the
   *  root of ~10 `as any` reads in check-feedback). */
  options: DecisionOption[];
  stakes?: "low" | "medium" | "high";
}

/**
 * #176 (Option A) — a client-reported Mermaid RENDER FAILURE. The browser is
 * the one place a version-matched mermaid parse actually runs, so when a
 * diagram genuinely fails to render there (after the #163 repair pass), it
 * POSTs this back so the agent learns via check_feedback. Keyed by
 * artifactId + visualId (one live record per diagram; a re-report supersedes).
 * Carries NO mermaid source — only the ids + a redacted-if-secret error + the
 * title — so a credential hidden in a node label can't leak back to the agent.
 */
export interface RenderFailureRecord {
  artifactId: string;
  visualId: string;
  /** The diagram's title, when it has one (dropped if it smells of a secret). */
  title?: string;
  /** Short parser/render error (redacted to a placeholder if secret-shaped). */
  error: string;
  /** ISO timestamp of the latest report for this (artifactId, visualId). */
  at: string;
  /** V-fix-style drain flag: check_feedback reports once, then acknowledges. */
  acknowledged?: boolean;
  /** #714 gap 12 — page-issues records only (the reserved visual id): the
   *  set of issue kinds/keys that last armed the record (counts excluded), so
   *  a count change updates the text without re-arming or waking. */
  wakeKey?: string;
  /** #714 gap 12 — when this page record last armed (ISO): at most one wake
   *  per page artifact per PAGE_RENDER_ISSUES_WAKE_WINDOW_MS. */
  lastWakeAt?: string;
  /** #714 gap 12 — a new kind inside the window is deferred: the record stays
   *  out of the unacknowledged list until this time (ISO). */
  armAt?: string;
}

/** #714 gap 12 — the per-page cap on render-issue wakes. */
export const PAGE_RENDER_ISSUES_WAKE_WINDOW_MS = 5 * 60 * 1000;

export interface RejectedApproach {
  description: string;
  reason?: string;
  rejectedAt?: string;
  sourceArtifactId?: string;
  /**
   * The underlying concept this rejection covers — e.g. "cost-sensitivity on
   * low-traffic services". When set, pre-flight validation matches on concept
   * equality in addition to surface substring, so "Deploy to Fly.io" also
   * gets blocked after "Deploy to Railway" was rejected for the same reason.
   */
  concept?: string;
  /** #680 slice 4 — a stance recorded from a spot on a `page` (the companion's
   *  "Rule this out"): the anchor it was made on, kept for provenance only.
   *  Nothing matches on it; the gate matches on `description`. */
  sourceAnchor?: HtmlAnchor;
  /** #680 slice 4 — where the stance came from when that changes how it may be
   *  shared. `page_rule_out` = the companion's "Rule this out" on a page: its
   *  phrase is page text the agent wrote (possibly private), so it is NEVER
   *  mirrored into the cross-project ledger, whatever the publish opt-in. */
  origin?: RejectedApproachOrigin;
  /** #620 — which door recorded a stance added from the terminal (`cli` =
   *  `deeppairing stance add`, `mcp` = the `record_stance` tool behind
   *  `/deeppairing:reject`). Absent on stances born from a rejected artifact.
   *  Provenance only: nothing matches on it. */
  addedVia?: StanceAddedVia;
  /** #620 — who asked for it, SELF-REPORTED by that door. Names the door's
   *  claim, never authenticates anyone. */
  requestedBy?: StanceRequestedBy;
  /** #620 — internal per-row lifetime token (never part of deterministic stanceIdOf). */
  instanceId?: string;
  /** #866 slice 2 — other names for this approach that a HUMAN confirmed
   *  (companion stance list, or `deeppairing stance alias`). An alias match
   *  ASKS, never blocks. Never written through MCP; not part of stanceIdOf. */
  aliases?: string[];
  /** #866 slice 2 — aliases an agent SUGGESTED (`record_stance`). Inert: the
   *  gate never matches on them until a human confirms one into `aliases`. */
  suggestedAliases?: string[];
}

export type StanceAddedVia = "cli" | "mcp";

export type RejectedApproachOrigin = "page_rule_out";
export function isRejectedApproachOrigin(v: unknown): v is RejectedApproachOrigin {
  return v === "page_rule_out";
}

export interface AddStanceParams {
  concept: string;
  reason: string;
  addedVia: StanceAddedVia;
  requestedBy: StanceRequestedBy;
  maxRows: number;
  /** #866 slice 2 — agent-suggested aliases, stored inert in
   *  `suggestedAliases` (merged into an existing row's suggestions). */
  suggestedAliases?: string[];
  /** #866 slice 2 review — HUMAN-confirmed aliases (`deeppairing stance add
   *  --also`, TTY + typed confirmation; never an MCP door). Applied in the
   *  same transaction as the add; the per-stance cap is checked on the
   *  matched row first, so an over-cap add changes nothing (`aliases_full`). */
  confirmedAliases?: string[];
}

/** #866 slice 2 — what a human-door alias edit asks for. */
/** #866 review — four distinct operations, each touching only its own list
 *  and bound (under the lock) to the membership the human saw:
 *  - `add`: confirm a name typed by hand (also promotes a matching suggestion);
 *  - `confirm`: promote a SUGGESTION; stale ("changed") when it is neither a
 *    suggestion nor already an alias (someone dismissed it);
 *  - `remove`: drop a confirmed ALIAS; never touches suggestions;
 *  - `dismiss`: drop a SUGGESTION; never touches aliases, and stale when the
 *    name has since been confirmed (a stale Dismiss must not disable it). */
export interface StanceAliasEdit {
  add?: string[];
  confirm?: string[];
  remove?: string[];
  dismiss?: string[];
}

/** #866 slice 2 — what FileStore.updateStanceAliases did. */
export type StanceAliasEditResult =
  | { status: "updated" | "unchanged"; id: string; aliases: string[]; suggestedAliases: string[] }
  | { status: "not_found"; id: string }
  /** The row the human reviewed was retired, replaced or changed since
   *  (`revision`), or a name is no longer where the human saw it (`membership`). */
  | { status: "changed"; id: string; reason?: "revision" | "membership"; names?: string[] }
  /** More than one row has this id: which one was reviewed can't be told. */
  | { status: "ambiguous"; id: string; count: number }
  /** The edit would exceed MAX_STANCE_ALIASES (checked under the lock). */
  | { status: "too_many"; id: string; count: number; max: number };

export interface StanceAliasEditOptions {
  /** stanceRevisionOf the row the human reviewed. Required by the human doors. */
  expectedRevision?: string;
}

/** What FileStore.addStance did, with the PERSISTED row. `cap_reached` wrote
 *  nothing; `count` is the number of rows the project holds. */
export type AddStanceResult =
  | { status: "recorded" | "exists" | "reason_added"; row: RejectedApproach }
  /** #680 slice 4 — the add landed on a page rule-out row and widened it to
   *  an ordinary stance (its page-only scoping dropped). */
  | { status: "widened"; row: RejectedApproach }
  | { status: "cap_reached"; count: number }
  /** #866 slice 2 review — the matched row's aliases plus `confirmedAliases`
   *  would exceed MAX_STANCE_ALIASES; nothing was written. */
  | { status: "aliases_full"; count: number; max: number };
export interface StanceRetirePreview {
  normalized: RejectedApproach[];
  raw: unknown[];
}

export interface RetireStanceOptions {
  /** Exact raw entries from preferences.json matching the stance ID at
   *  preview time; compared as a raw multiset under the preferences lock. */
  expectedRawRows?: unknown[];
  /** Fallback normalized snapshot when a caller/stub cannot supply raw rows. */
  expectedRows?: RejectedApproach[];
}

export type RetireStanceResult =
  | { status: "retired"; row: RejectedApproach; retired: number; id: string; queueCleanupWarning?: string }
  | { status: "not_found"; id: string }
  | { status: "changed"; id: string };

/** `user` = the door says a human asked (the MCP tool accepts nothing else; the
 *  CLI says so only from a TTY outside Claude Code). `unknown` = the CLI could
 *  not tell. Self-reported either way. */
export type StanceRequestedBy = "user" | "unknown";

export interface CommentResolutionSnapshot {
  id: string;
  resolvedAt?: string | null;
  token?: string;
  /** #727 — how many re-anchors the delivered comment had. An
   *  acknowledgement whose count no longer matches leaves the comment queued
   *  (and marks the unseen moves re-queued). Absent (an older client): no
   *  re-anchor check. */
  reanchors?: number;
}

/** #727 — what FileStore.reanchorComment did. Only `reanchored` wrote. */
export type ReanchorCommentResult =
  | { status: "reanchored"; comment: Comment; requeued: boolean }
  | { status: "not_found" }
  /** The page version is not in this session (or not a page). */
  | { status: "artifact_not_found" }
  | { status: "not_reanchorable"; reason: CommentNotReanchorableReason }
  /** The page version is no longer the chain head; `successor` is the head. */
  | { status: "stale"; successor: { id: string; version: number } }
  /** `expectedReanchors` no longer matches; `comment` is the current row. */
  | { status: "conflict"; comment: Comment };

export interface ReanchorCommentInput {
  artifactId: string;
  htmlAnchor: HtmlAnchor;
  expectedReanchors: number;
}

/**
 * Store interface — implemented by both FileStore (sync) and DaemonClient (async HTTP).
 * Methods use MaybePromise so FileStore can return values directly while DaemonClient
 * returns Promises. Callers should always `await` the result.
 */
export interface IStore {
  /** Authoritative guarded retirement; never emulate with separate reads/writes. */
  retireArtifact(input: RetirementInput): MaybePromise<RetirementOutcome>;
  /** Durable cross-process posting boundary; never substitute an in-memory fallback. */
  readonly reviewPosts: DurableReviewPostStore;
  // Session
  getSessionId(): string;
  getStandaloneReviewState?(): MaybePromise<"open" | "closing" | "ended" | undefined>;
  /**
   * AA7 — optional rename + cross-session reads. Both FileStore and
   * DaemonClient already implement these; lifting to IStore (as
   * optional, MaybePromise) lets callers stop casting `(store as any)`
   * and gives the type system a chance to flag a missed implementor
   * the next time a store is added.
   */
  renameSession?(title: string): MaybePromise<void>;
  /**
   * F1 — record a metric event the daemon's broadcast-tap can't see (because
   * the emitting code runs in the MCP-server process, whose broadcast is a
   * no-op in standalone). Today: real pre-flight blocks. Implemented by
   * DaemonClient (POSTs to the daemon's /metrics sink); FileStore omits it
   * (in a non-daemon deployment the broadcast tap already runs in-process).
   * Fire-and-forget — must never throw into the caller.
   */
  recordMetric?(event:
    | { kind: "preflight_block"; source: "session" | "team" }
    // Phase-1 (D) — near-misses that were ADMITTED (fuzzy signal for the
    // Phase-2 embeddings decision). Same daemon-side truth-point routing as
    // preflight_block: the MCP-server broadcast is a no-op in standalone.
    | { kind: "preflight_near_miss"; source: "session" | "team" }
  ): MaybePromise<void>;
  /**
   * Q2 — hand a REAL pre-flight block to the daemon so it can (a) broadcast
   * `preflight_blocked` to attached tabs and (b) persist it to the project
   * block log. Same structural reason as recordMetric above: the MCP server's
   * broadcast is a no-op in standalone, so pre-Q2 a production block reached
   * no client at all. Implemented by DaemonClient; FileStore omits it (a
   * non-daemon deployment's broadcast tap already runs in-process).
   * Fire-and-forget — must never throw into the caller.
   */
  recordPreflightBlock?(event: unknown): MaybePromise<void>;
  /**
   * #470 — stance exceptions, agent side. Implemented by DaemonClient only (an
   * allowance exists only inside a daemon). Neither can create an allowance:
   * `runStanceOperation` replays a committed operation or consumes allowances
   * the HUMAN granted; `inspectStanceExceptions` is read-only.
   */
  runStanceOperation?(operationId: string, body: Record<string, unknown>): MaybePromise<Record<string, unknown>>;
  inspectStanceExceptions?(callFingerprint: string): MaybePromise<{ candidates: Array<Record<string, unknown>>; inactive: Array<Record<string, unknown>> }>;
  listPastSessions?(): MaybePromise<Array<{
    id: string;
    createdAt: string;
    lastActivity: string;
    summary: string;
    artifactCount: number;
    hasDecisions: boolean;
  }>>;
  loadPastSession?(sessionId: string): MaybePromise<any>;
  searchSessions?(query: string, limit?: number): MaybePromise<Array<{
    sessionId: string;
    sessionTitle: string;
    artifactId: string;
    artifactType: string;
    title: string;
    excerpt: string;
    score: number;
    matchedVia: string[];
  }>>;
  /** Posting-only fresh authorization projection; never a cached hydration fallback. */
  getReviewPostState(): MaybePromise<{
    sessionId: string;
    artifacts: Artifact[];
    /** Human finding triage may remove comments, never authorize a post. */
    findingVerdicts: Comment[];
    postedReviews?: PostedReviewRecord[];
  }>;
  getFullState(options?: { readOnly?: boolean }): MaybePromise<{
    sessionId: string;
    artifacts: Artifact[];
    comments: Comment[];
    decisions: DecisionRecord[];
    planReviews: PlanReviewRecord[];
    autonomyLevel: string;
    detailDensity: string;
    /** Explanation persona (the WHO axis). Optional: a read-only store may omit
     *  it, in which case the UI reads "auto". */
    persona?: string;
    /** Q2 — cross-project publish opt-in, so the companion UI can render (and
     *  flip) it without a second round trip. Optional: read-only stores omit it. */
    globalLedgerPublish?: boolean;
    // G1 (#198b) — human-initiated requests. Optional in the return type so a
    // read-only replay store that omits it still satisfies the interface; the
    // real stores (FileStore + DaemonClient's /api/state) always include it.
    // The browser's stateful `connected` recovery snapshot deliberately
    // requires this array; a future read-only store used on that live path must
    // include `requests: []` even though replay-only implementations may omit it.
    requests?: Request[];
    sessionMemory: { rejectedApproaches: RejectedApproach[]; approvedPatterns: string[] };
    engagementMetrics: {
      avgReviewLatencyMs: number;
      commentDensity: number;
      approvalRate: number;
      reviewsByType: Record<string, { avgLatencyMs: number; count: number }>;
    };
  }>;
  forceFlush(): MaybePromise<void>;

  // Artifacts
  createArtifact(params: CreateArtifactParams): MaybePromise<Artifact>;
  renameArtifact(artifactId: string, title: string): MaybePromise<void>;
  /**
   * G1 (#198c) — stamp `content.retractReason` so the withdrawn (retracted)
   * artifact's status panel renders the reason inline. Optional on the interface
   * so a read-only replay store can skip it; FileStore backs it, DaemonClient
   * proxies it. Called by withdraw_artifact alongside the status flip.
   */
  setRetractReason?(artifactId: string, reason: string): MaybePromise<void>;
  /**
   * U7 — `reason` tag is OPTIONAL but recommended. It explains WHO/WHAT
   * caused the transition so the daemon log can attribute every status
   * change. If a transition would EVER carry the sentinel
   * `comment_side_effect` reason, that's a bug — comments must never
   * change artifact status. Older callers omitting `reason` get tagged
   * `unspecified` so the audit trail still has a value.
   */
  updateArtifactStatus(
    artifactId: string,
    status: ArtifactStatus,
    reason?: StatusTransitionReason,
    options?: { feedbackCommentId?: string; automatic?: boolean },
  ): MaybePromise<void>;

  /**
   * D10 (H2) — joint execution tracking: patch step statuses on an existing
   * PLAN artifact (or, #569, a SPEC's `tasks[]` — stepIndex is the task
   * index) in place (no supersede — execution progress is not a new
   * version). Returns the updated artifact for broadcasting, or null when
   * the artifact is missing, not a plan or spec, or no update touched an
   * existing step/task.
   */
  updatePlanProgress(
    artifactId: string,
    updates: Array<{ stepIndex: number; status: "pending" | "in_progress" | "done" | "skipped"; statusNote?: string }>,
    /** Skeleton plans (parity PR 3) — a fresh LIVE snapshot of the plan's
     *  fenced files (`skelcode-live:` visuals) and its read stamp. Replaces the
     *  previous live snapshot only when newer, and only on a live plan
     *  version; the approved `skelcode:` snapshot and the agent's own visuals
     *  are never touched. */
    opts?: { skeletonVisuals?: unknown[]; skeletonReadAt?: number },
  ): MaybePromise<Artifact | null>;
  /**
   * #171/#175 — set ONE file of a CHANGESET artifact's DISPOSITION in place
   * (human review PROGRESS, stored on the artifact content like plan progress —
   * NOT a decision record). `null` clears the file's state. #175 — the
   * disposition is "reviewed" (looks right) or "needs_changes" (flagged, with an
   * optional `reason` written to content.reviewReasons; legacy "skipped" is only
   * read, never written). Returns the updated artifact for broadcasting, or null
   * when the artifact is missing, not a changeset, or the path isn't part of it.
   * Optional so non-FileStore implementations (a read-only replay store) can skip it.
   */
  setChangesetFileReview?(
    artifactId: string,
    filePath: string,
    state: "reviewed" | "needs_changes" | "skipped" | null,
    reason?: string,
  ): MaybePromise<Artifact | null>;
  getArtifacts(): MaybePromise<Artifact[]>;

  /**
   * V-fix — artifacts whose HUMAN-driven draft→terminal transition
   * (approved / rejected / changes_requested) check_feedback has not yet
   * reported to the agent. Mirrors getUnacknowledgedComments /
   * getResolvedDecisions: read them, report once, then drain via
   * acknowledgeStatusChanges. Agent-driven transitions never appear here.
   */
  getUnacknowledgedStatusChanges(): MaybePromise<Artifact[]>;
  /** V-fix — drain the un-reported flag after check_feedback surfaced them. */
  acknowledgeStatusChanges(ids: string[]): MaybePromise<void>;
  /**
   * #680 slice 3 — mark the file-watch notices (an auto-recorded page version,
   * or a refused save) on these artifacts delivered, after check_feedback
   * reported them. The notices themselves ride on the artifacts (`fileWatch`),
   * so no separate read is needed. Optional: stores without a file watch have
   * nothing to acknowledge.
   */
  acknowledgeFileWatchNotices?(refs: FileWatchNoticeRef[]): MaybePromise<void>;
  /**
   * #680 slice 3 (review P3-7) — VIEW-ONLY hook, implemented by
   * feedbackStoreView (never by FileStore/DaemonClient): select, from this
   * poll's artifact snapshot, the file-watch notices this poll may deliver
   * (claimed against concurrent polls, held back for live subagent consumers).
   * `peek` selects without claiming (the entry gate / wake checks).
   * Absent → check_feedback takes every undelivered notice in the snapshot.
   */
  selectFileWatchNotices?(artifacts: Artifact[], opts?: { peek?: boolean }): MaybePromise<FileWatchNoticeRef[]>;

  // Comments
  addComment(params: AddCommentParams): MaybePromise<Comment>;
  getCommentsForArtifact(artifactId: string): MaybePromise<Comment[]>;
  getUnacknowledgedComments(): MaybePromise<Comment[]>;
  /** A guarded delivery can settle only an ID whose resolution snapshot still matches. */
  acknowledgeComments(ids: string[], delivered?: CommentResolutionSnapshot[]): MaybePromise<void>;
  /** Mark a question comment as answered by linking to the answer comment. */
  markCommentAnswered(commentId: string, answerCommentId: string): MaybePromise<void>;
  /**
   * Mark a human's OWN unanswered question as resolved by the human. Sets
   * `humanResolvedAt` independently from the agent's acknowledgement.
   * A null request withdraws an existing resolve and re-queues a drained
   * comment. Returns false for a missing comment or an already-open thread.
   */
  markCommentHumanResolved(commentId: string, resolvedAt?: string | null): MaybePromise<boolean>;
  /** #727 — append a human re-anchor (compare-and-swap on the count, chain
   *  head re-checked under the session flush lock). Optional: only the
   *  daemon's FileStore serves the companion's re-anchor route. */
  reanchorComment?(commentId: string, input: ReanchorCommentInput): MaybePromise<ReanchorCommentResult>;
  getComment(commentId: string): MaybePromise<Comment | undefined>;
  /**
   * #172 — patch a comment's `suggestion` state machine. Applies `update` over
   * the existing suggestion, records the ledger side-effects of a newly-applied
   * suggestion (a genuine "why" → approved pattern; an insisted override →
   * recorded override), and returns the updated comment (or undefined if the
   * comment has no suggestion). Both FileStore and DaemonClient implement it.
   */
  updateCommentSuggestion(commentId: string, update: SuggestionUpdate): MaybePromise<Comment | undefined>;

  // Decisions
  recordDecisionRequest(params: RecordDecisionParams): MaybePromise<void>;
  /**
   * Resolve a decision. Optional prediction payload carries craft-development
   * signals (confidence + predicted outcome) captured on high-stakes decisions.
   */
  resolveDecision(
    decisionId: string,
    optionId: string,
    reasoning?: string,
    prediction?: { confidence?: "low" | "medium" | "high"; predictedOutcome?: string },
    requestId?: string,
  ): MaybePromise<void>;
  /**
   * #464 (Astra review) — THE authoritative check-and-resolve: the stale-resolve
   * classification (same pick → no-op, different pick / closed elsewhere →
   * conflict with the recorded winner, unknown option → invalid) and the write
   * happen in ONE critical section, so overlapping requests cannot both observe
   * "unanswered" and both write. Every decision-resolve route goes through this;
   * see store/decision-resolve-guard.ts.
   */
  resolveDecisionAtomic(
    decisionId: string,
    optionId: string,
    reasoning?: string,
    prediction?: { confidence?: "low" | "medium" | "high"; predictedOutcome?: string },
    requestId?: string,
  ): MaybePromise<DecisionResolveOutcome>;
  /**
   * #620 — atomic check-and-reject for whole-card decision rejections: verifies
   * backing DecisionRecord, terminal verdict, closed/superseded state, optional
   * reviewedRevision, and requestId identity BEFORE mutating memory; holds
   * feedback waiters until settled durably via settleDecisionRejection.
   */
  rejectDecisionAtomic?(params: {
    decisionId: string;
    feedback: string;
    concept?: string;
    feedbackCommentId: string;
    reviewedRevision?: string;
    requestId?: string;
  }): MaybePromise<DecisionRejectOutcome>;
  settleDecisionRejection?(decisionId: string, committed: boolean): MaybePromise<void>;
  commitDecisionRejection?(decisionId: string): MaybePromise<void>;
  markDecisionRejectionStanceRecorded?(decisionId: string): MaybePromise<void>;
  markDecisionRejectionStanceCollision?(
    decisionId: string,
    collision: DecisionRejectionStanceCollision,
  ): MaybePromise<void>;
  recordDecisionRejectionStance?(params: {
    key: string;
    description: string;
    reason: string;
    sourceArtifactId: string;
    concept?: string;
  }): MaybePromise<DecisionRejectionStanceOutcome>;
  isDecisionRejectionDurable?(decisionId: string): MaybePromise<boolean>;
  /**
   * #484 review — exactly-once announcement of a resolve. A resolve that WROTE
   * the answer marks it unannounced; the route takes the mark only after a
   * SUCCESSFUL flush and publishes `decision_resolved` with the RECORDED winner.
   * A flush that failed (503) leaves the mark, so the next successful retry —
   * same pick or a refused different one — announces it once; later retries
   * get null (no duplicate). Called under the per-store resolve lock.
   */
  takeResolutionAnnouncement(decisionId: string): MaybePromise<ResolutionAnnouncement | null>;
  /**
   * #484 review — settle a resolveDecisionAtomic write once its flush is known:
   * committed → release held feedback waiters; not committed (flush threw) →
   * roll memory back to what disk holds (no delivery, no false "answered", no
   * announcement). Every caller of resolveDecisionAtomic that got `resolved`
   * must call this exactly once.
   */
  settleResolution(decisionId: string, committed: boolean): MaybePromise<void>;
  /** #490 — after a failed flush: is this unsettled resolution durably on disk
   *  anyway (a partial write)? true → the caller settles it as committed. */
  isResolutionDurable(decisionId: string): MaybePromise<boolean>;
  /**
   * #711 gate 1 — the exact-pick ledger path. Publish the approval for this
   * decision's SETTLED pick (never one whose resolve is still unsettled) once
   * the pick is proven on disk: an idempotent add to the project's approved
   * patterns (never a removal), the advisory cross-project mirror, then the
   * `ledgerRecordedAt` stamp. Throws when the ledger can't be written (busy
   * preferences lock); the pick stays saved and ledger-pending. Optional:
   * stores without it fall back to recordApprovedPattern.
   */
  settleDecisionLedger?(decisionId: string): MaybePromise<DecisionLedgerSettlement>;
  getDecisionResponse(decisionId: string): MaybePromise<{ optionId: string; reasoning?: string } | null>;
  getPendingDecisions(): MaybePromise<DecisionRecord[]>;
  getDecision(decisionId: string): MaybePromise<DecisionRecord | undefined>;
  getResolvedDecisions(): MaybePromise<DecisionRecord[]>;
  acknowledgeDecisions(decisionIds: string[]): MaybePromise<void>;

  // Plan Reviews
  recordPlanReview(artifactId: string): MaybePromise<void>;
  resolvePlanReview(artifactId: string, verdict: "approved" | "revised" | "rejected", feedback?: string): MaybePromise<void>;
  getPlanReviewVerdict(artifactId: string): MaybePromise<{ verdict: string; feedback?: string } | null>;
  getPendingPlanReviews(): MaybePromise<PlanReviewRecord[]>;

  // Engagement & Memory
  recordArtifactReviewed(artifactId: string): MaybePromise<void>;
  getEngagementMetrics(): MaybePromise<{
    avgReviewLatencyMs: number;
    commentDensity: number;
    approvalRate: number;
    reviewsByType: Record<string, { avgLatencyMs: number; count: number }>;
    highStakesDecisions?: number;
  }>;
  /**
   * AA1 — typed-object signature replaces the prior 4-arg positional shape
   * (description, reason?, sourceArtifactId?, concept?). The positional
   * form hid bugs at every call site: server.ts:824 was passing
   * `option.description` as the concept arg, dropping the Y5-hoisted
   * `option.concept.name`. The global ledger keyed on that prose
   * description, so cross-project compounding was broken — every
   * project minted unique long keys instead of bucketing under
   * "pay-per-request hosting". Typed object surfaces every field
   * explicitly so the next refactor can't regress the same way.
   *
   * `concept` is the SHORT, ledger-comparable form (e.g. "argon2id for
   * password hashing"); `description` is the prose ("Use argon2id for
   * password hashing — bcrypt rounds=4 is brute-forceable"). Pre-AA1
   * the ledger fell back to description when concept was missing; that
   * fallback stays so legacy callers keep working.
   */
  recordRejectedApproach(params: {
    description: string;
    reason?: string;
    sourceArtifactId?: string;
    concept?: string;
    /** #680 slice 4 — provenance for a stance ruled out on a page. */
    sourceAnchor?: HtmlAnchor;
    /** #680 slice 4 — `page_rule_out` keeps the stance project-local. */
    origin?: RejectedApproachOrigin;
    /** #866 slice 2 — stores that can return the row actually persisted (so a
     *  caller can bind a follow-up edit to exactly that row) do; void otherwise. */
  }): MaybePromise<RejectedApproach | void>;
  /**
   * #620/#625 — add a terminal stance (store/stance-add.ts) as ONE preferences
   * transaction: the normalized-key dedupe (case/whitespace-insensitive, on
   * description or concept), the missing-reason fill, the `maxRows` ceiling
   * (every source) and the insert all run under the lock, and the result
   * describes the row that is actually persisted. Add-only: an existing
   * reason is never replaced. Optional so other IStore implementations need
   * not carry it; FileStore and DaemonClient do.
   */
  addStance?(params: AddStanceParams): MaybePromise<AddStanceResult>;
  /**
   * #620 — retire a project stance by deterministic ID (`stanceIdOf`) as ONE
   * project-local preferences transaction under the preferences lock, dropping
   * any pending rejection mirror backed solely by the retired publishable row.
   */
  previewStanceRetire?(id: string): MaybePromise<StanceRetirePreview>;
  retireStance?(id: string, options?: RetireStanceOptions): MaybePromise<RetireStanceResult>;
  /** #866 slice 2 — HUMAN doors only (companion route, interactive CLI):
   *  add or remove confirmed aliases on the stance(s) with this stanceIdOf.
   *  Never wired to an MCP tool. */
  updateStanceAliases?(id: string, edit: StanceAliasEdit, options?: StanceAliasEditOptions): MaybePromise<StanceAliasEditResult>;
  recordApprovedPattern(params: {
    description: string;
    concept?: string;
  }): MaybePromise<void>;
  /**
   * #408 review (M1) — the verdict route records a rejection BEFORE committing
   * the status (so a busy lock commits nothing). To keep a 409
   * session_review_conflict from leaving a rejection behind, it first asks
   * whether this verdict would conflict with the persisted artifact, and
   * retracts a row it added if a conflict still lands in the ms before flush.
   * Optional: stores without a disk-backed session skip both.
   */
  previewReviewConflict?(artifactId: string, status: string): MaybePromise<Error | null>;
  retractRejectedApproach?(description: string): MaybePromise<void>;
  /**
   * Scope-down a personal rejected-approach the pre-flight gate matched as a
   * false positive. Retires the matching local entry (so it stops blocking in
   * THIS project immediately) and records an `approved` counter-instance in the
   * global ledger (so the derived stance shifts off "avoid" and the same shape
   * stops tripping in future projects). Append-only ledger history is kept.
   * Returns how many local entries were retired.
   */
  overrideRejectedApproach(params: {
    description?: string;
    concept?: string;
  }): MaybePromise<{ retired: number }>;
  getSessionMemory(options?: { readOnly?: boolean }): MaybePromise<{ rejectedApproaches: RejectedApproach[]; approvedPatterns: string[] }>;
  /**
   * III8 — per-project opt-in to PUBLISH this project's rejections /
   * approvals into the cross-project ~/.deeppairing/philosophy ledger.
   * Default is off (opt-in). Reads from the global ledger are always
   * unfiltered — the gate is only on the WRITE path. Optional on the
   * interface so impls that don't honor the gate (test fakes) still
   * compile; real impls (FileStore + DaemonClient) must implement it.
   */
  setGlobalLedgerPublish?(enabled: boolean): MaybePromise<void>;
  getGlobalLedgerPublish?(): MaybePromise<boolean>;
  /**
   * BB4 — cross-project ledger digest, the moat surface AA5 added for the
   * UI. Optional because not every IStore impl can produce one (the
   * shape requires walking projectRoot's sessions dir). Both FileStore
   * (direct) and DaemonClient (via /api/ledger/digest) implement it.
   * Returns the same shape as /api/ledger/digest including
   * `globalLedger` (cross-project totals) so the agent-facing recall
   * tool can render the moat status without making a second call.
   */
  getLedgerDigest?(): MaybePromise<{
    shapedThisProject: number;
    nearMissesThisProject: number;
    blockedThisProject: number;
    sessionsTouched: number;
    topCitedStances: Array<{
      concept: string;
      source: "session" | "team";
      citationCount: number;
      /**
       * EE3/FF4 — cross-project citation count (sum of non-manual
       * instances for this concept across the global ledger). Lets
       * the agent narrate "cited N× here, M× cross-project" so the
       * moat-compounds-across-projects pitch is visible at the wire.
       * Optional for back-compat with pre-EE3 FileStore stubs.
       */
      globalCitationCount?: number;
      sampleArtifactId?: string;
      sampleSessionId?: string;
    }>;
    globalLedger: { concepts: number; projects: number; multiProjectConcepts: number };
  }>;
  /**
   * Filesystem-sensed guardrails for this project (migrations, workflows,
   * infra paths). Used by the MCP server in firstCallHint so the agent
   * knows to escalate for changes in these paths.
   */
  getProjectGuardrails?(): MaybePromise<Array<{ category: string; paths: string[]; rationale: string }>>;
  /**
   * Team-agreed conventions loaded from `.deeppairing/team.json`. Empty
   * array when absent. Surfaced separately from personal philosophy and
   * structural guardrails — never merged. See team-preferences.ts for the
   * three-layer rationale.
   */
  getTeamPreferences?(): MaybePromise<Array<{
    id: string;
    kind: "require" | "prefer" | "avoid";
    concept: string;
    rationale: string;
    scope?: { paths?: string[] };
    addedBy?: string;
    addedAt?: string;
  }>>;

  /**
   * Z1 — sidecar preflight trace persistence (Y1' substrate). Optional on
   * the interface so DaemonClient + FileStore can both implement without
   * forcing every consumer to know the difference. Pre-Z1 these existed
   * only on FileStore and the call sites cast `(store as any)`, which
   * meant DaemonClient (the production daemon-mode store) silently
   * no-op'd trace persistence — every standalone-wrapper user got an
   * invisible breadcrumb.
   */
  recordPreflightTrace?(artifactId: string, trace: PreflightTrace): MaybePromise<void>;
  getPreflightTrace?(artifactId: string, options?: { readOnly?: boolean }): MaybePromise<PreflightTrace | null>;

  /**
   * R1 (#279) — record that a GitHub review LANDED, so a second
   * `post_pr_review` for the same PR can refuse instead of notifying the
   * author twice (round 13: five calls, five reviews). Write-only on the
   * interface; the READ rides `getFullState().postedReviews`, which both
   * stores already serve, so there is no second round-trip on the hot path.
   *
   * REQUIRED, not optional: a store that silently no-op'd this would re-arm
   * the duplicate post — exactly the Z1 failure mode called out above.
   */
  recordPostedReview(record: PostedReviewRecord): MaybePromise<void>;

  /**
   * #176 (Option A) — client-reported Mermaid render failures.
   *
   * `recordRenderFailure` upserts by (artifactId, visualId): a re-report
   * supersedes the prior record and re-arms it for check_feedback. The store
   * secret-scans `error`/`title` AUTHORITATIVELY (mirroring createArtifact's
   * #162 scan) so a credential echoed by a mermaid parser error — or hidden in
   * a title — can never reach the agent's context.
   *
   * `getUnacknowledgedRenderFailures` / `acknowledgeRenderFailures` are the
   * check_feedback drain (report once, then ack), mirroring the comment +
   * status-change pattern. All three are OPTIONAL on the interface so test
   * fakes and read-only stores don't have to implement them; FileStore backs
   * the real record + drain, and DaemonClient proxies the drain (the record
   * path is the browser's public route straight onto the daemon's FileStore).
   */
  recordRenderFailure?(params: {
    artifactId: string;
    visualId: string;
    error: string;
    title?: string;
  }): MaybePromise<void>;
  getUnacknowledgedRenderFailures?(): MaybePromise<RenderFailureRecord[]>;
  acknowledgeRenderFailures?(
    keys: Array<{ artifactId: string; visualId: string }>,
  ): MaybePromise<void>;

  /**
   * #569 pilot task A (#553/#572) — worker-subagent gate stops for THIS
   * session's lead, not yet delivered (see store/worker-stop-notices.ts).
   * `markWorkerStopsDelivered` is the check_feedback drain: report once, then
   * mark. Both OPTIONAL: test fakes and read-only stores skip the lane;
   * FileStore backs it and DaemonClient proxies it.
   */
  getUndeliveredWorkerStops?(): MaybePromise<WorkerStopBatch>;
  markWorkerStopsDelivered?(ids: string[]): MaybePromise<void>;

  /**
   * G1 (#198b) — human-initiated REQUESTS (the request composer). `addRequest`
   * persists a composed request and wakes any live check_feedback long-poll;
   * `getRequests`/`getPendingRequests` read them (pending = unserved); and
   * `markRequestServed` links the fulfilling artifact (the present_* tools'
   * `servedRequestId` param). All optional on the interface so a read-only
   * replay store can skip them. FileStore backs the record + read; DaemonClient
   * proxies `markRequestServed` (the record + read paths are the browser's
   * public routes straight onto the daemon's FileStore, and the agent surfaces
   * read pending requests off `getFullState().requests`).
   */
  addRequest?(params: {
    text: string;
    intent: RequestIntent;
    /** P2 — which surface produced it ("walk_me_through" = a one-click Explain-this). */
    source?: RequestSource;
    /** P2 — the ask's scope as data (artifact / file / line range / item anchor). */
    scope?: RequestScope;
  }): MaybePromise<Request>;
  getRequests?(): MaybePromise<Request[]>;
  getPendingRequests?(): MaybePromise<Request[]>;
  /** Returns whether a request with that id existed and was linked — the caller
   *  uses it to avoid confirming a link that silently no-op'd on a bad id. */
  markRequestServed?(requestId: string, artifactId: string): MaybePromise<boolean>;

  // Autonomy
  setAutonomyLevel(level: "supervised" | "balanced" | "autonomous"): MaybePromise<void>;
  getAutonomyLevel(): MaybePromise<"supervised" | "balanced" | "autonomous">;

  // #139 — detail density (verbosity). Orthogonal to autonomy: this governs
  // how much PROSE rides inside each artifact, not how many artifacts post or
  // whether the agent waits for approval. Optional in the store's persisted
  // shape; absent means "rich" (today's behavior).
  setDetailDensity(density: "rich" | "terse"): MaybePromise<void>;
  getDetailDensity(): MaybePromise<"rich" | "terse">;

  // Explanation persona — the WHO axis, orthogonal to BOTH autonomy (how many
  // artifacts) and detailDensity (how much prose). Governs the AUDIENCE the
  // agent frames prose for, not the count or verbosity. "auto" (the default)
  // lets the agent infer the audience from the work (see first-call-hint's
  // persona block + SKILL Voice); a set value pins the frame. Optional in the
  // interface so a partial/read-only fake store still satisfies it; absent
  // reads as "auto". SCOPE: PER-SESSION — the FileStore persists this in the
  // session's own bucket (sessions/<id>/session-prefs.json), so two sessions in
  // one project hold independent personas and a persona set never touches the
  // project-level preferences.json (the cross-session moat). THIS pair of
  // methods + the FileStore impl are the single swap point if scope changes.
  setPersona?(persona: "auto" | "fluent-engineer" | "new-to-this-code" | "stakeholder"): MaybePromise<void>;
  getPersona?(): MaybePromise<"auto" | "fluent-engineer" | "new-to-this-code" | "stakeholder">;

  // R5 (round-13 LOW) — the cross-project publish opt-in (setGlobalLedgerPublish/
  // getGlobalLedgerPublish) is declared ONCE, above with the III8 doc comment;
  // TypeScript silently accepted a second identical declaration re-added here by
  // Q2, so the two disagreeing doc comments both compiled. Deduped: the III8
  // comment (which also documents the always-unfiltered READ path and the
  // test-fake compile-vs-implement contract) is the surviving one.

  // Feedback polling
  waitForFeedback(timeoutMs?: number): Promise<void>;

  /**
   * N2 (#226 scope 5) — the LIVE companion-UI port. Only the DaemonClient
   * implements it (its port can change under it when the daemon idle-shuts and
   * respawns on a new port after a host sleep / TIME_WAIT). The in-process
   * FileStore has no such notion, so it's optional; callers fall back to the
   * port captured at server start.
   */
  getLivePort?(): number | undefined;
  /**
   * N2 (#226 scope 5) — drain-once notice that a self-heal (recoverDaemon-
   * Connection) re-adopted the daemon on a DIFFERENT port than before. The
   * next check_feedback surfaces this in prose so the agent corrects any old
   * companion URL it already gave the human. Returns null when no port change
   * is pending (the common case).
   */
  consumePortChangeNotice?(): { previousPort: number; newPort: number } | null;
}
