import fs from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { retirementFeedback, type RetirementInput, type RetirementOutcome } from "./retirement.js";
import {
  classifyStaleResolve,
  classifyClosedDecision,
  findVerifiedDecisionBacking,
  type DecisionRejectOutcome,
  type DecisionResolveOutcome,
  type ResolutionAnnouncement,
} from "./decision-resolve-guard.js";
import path from "node:path";
import crypto from "node:crypto";
import { CommentSchema, effectivePageAnchor } from "@deeppairing/shared";
import { ERROR_CODES } from "../error-codes.js";
import type { Artifact, ArtifactAdmission, ArtifactType, ArtifactStatus, BriefRef, Comment, CommentRuleOut, HtmlAnchor, FileWatchNoticeRef, PageFileWatch, PageFileWatchRecorded, PageFileWatchRefused, CommentSuggestion, SessionAnnotation, TeamPreference, PreflightTrace, Request, RequestIntent, RequestScope, RequestSource } from "@deeppairing/shared";
import { ArtifactSchema, BriefRefSchema, suggestionSummary, isLateCommentableStatus, isClosedArtifactStatus, errorMessage, errorCode, isSkeletonLiveVisualId, isLivePlanVersion, sanitizeSkeletonAnchor, sanitizeHtmlAnchor, readFileWatch, HtmlAnchorSchema, CommentRuleOutSchema } from "@deeppairing/shared";
import { nanoid } from "nanoid";
import { getGlobalStore } from "./global-store.js";
import { capConceptLength } from "./concept-hygiene.js";
import { writeJsonAtomic, writeStringAtomic } from "./atomic-write.js";
import { readPreflightBlocks } from "./preflight-block-log.js";
import { workerStopsFor, loadDeliveredWorkerStops, markWorkerStopsDelivered as markWorkerStopsDeliveredFile, type WorkerStopBatch } from "./worker-stop-notices.js";
import { withFileLock, isFileLockError } from "./file-lock.js";
import {
  mergeArtifactRecords,
  mergeSessionRecords,
  SessionReviewConflictError,
  withSessionFlushLock,
} from "./session-records.js";
import { salvageArray, salvageRecord, salvageLog } from "./salvage.js";
import { senseProjectGuardrails, loadTeamPreferences } from "./project-signals.js";
import type { ProjectGuardrail } from "./project-signals.js";
import { computeEngagementMetrics } from "./engagement-metrics.js";
import { scanForSecrets, scanContentForSecrets } from "../secret-scan.js";
import { listSessions, searchAll, listAllDecisions, groupByFeature, normalizeFeatureId } from "./session-scan.js";
import { ledgerDigest, invalidateLedgerDigestCache } from "./ledger-digest.js";
import { detectAndRecordGateEscape } from "./preflight-residual.js";
import { isCrossTerminalVerdictFlip, stalePageVerdictSuccessor } from "./verdict-guard.js";
import { readPostedReviews, appendPostedReview, type PostedReviewRecord } from "./posted-reviews.js";
import { ReviewPostJournal } from "./review-post-journal.js";
import { reanchorRefusal } from "./comment-reanchor.js";
import { effectiveHumanResolution } from "./comment-resolution.js";
import { findPageSuccessor } from "../daemon/page-successor.js";
import type { IStore, ReanchorCommentInput, ReanchorCommentResult, DecisionRecord, DecisionRejectionStanceCollision, DecisionRejectionStanceOutcome, PlanReviewRecord, RejectedApproach, RenderFailureRecord, StatusTransitionReason, RecordDecisionParams, StanceAddedVia, StanceRequestedBy, AddStanceParams, AddStanceResult, RetireStanceOptions, RetireStanceResult, StanceRetirePreview, StanceAliasEdit, StanceAliasEditOptions, StanceAliasEditResult, RejectedApproachOrigin, CommentResolutionSnapshot, DecisionLedgerSettlement } from "./store-interface.js";
import { isRejectedApproachOrigin, PAGE_RENDER_ISSUES_WAKE_WINDOW_MS } from "./store-interface.js";
import { PAGE_RENDER_ISSUES_VISUAL_ID, pageRenderIssuesWakeKey, parsePageRenderIssues } from "@deeppairing/shared";
import { normalizeConceptKey, cleanStanceAliases, MAX_STANCE_ALIASES } from "../mcp/preflight-validator.js";

import { isPublishableStance, stanceIdOf, stanceRevisionOf } from "./stance-add.js";
import { decisionApprovalKeys } from "./decision-approval.js";
import { PageRevisionFeedbackConflictError, provePageRevisionFeedback, type PageRevisionFeedbackProof } from "./page-revision-feedback.js";

const isStanceAddedVia = (v: unknown): v is StanceAddedVia => v === "cli" || v === "mcp";
const isStanceRequestedBy = (v: unknown): v is StanceRequestedBy => v === "user" || v === "unknown";
import { canonicalizeWorktreePath } from "../git-worktree.js";
import { checkpointFileKey, checkpointReceiptPath, presentationStampPath, reminderRoot } from "../hooks/checkpoint-stamps.js";

export type { DecisionRecord, PlanReviewRecord };
// Re-exported so existing `import { ProjectGuardrail } from "./file-store.js"`
// consumers keep working after the G10 extraction into project-signals.ts.
export type { ProjectGuardrail };

/** #408 — bounded wait for the project preferences.json transaction lock (one
 *  small JSON read + atomic replace). Past this, fail closed with ELOCKED. */
const PREFERENCES_LOCK_TIMEOUT_MS = 1000;

// #583 — validate only fields consulted by thread/debt projection. Existing
// writers permit ancillary evidence that does not satisfy full CommentSchema.
// safeParse is validation only; original rows (including unknown fields) survive.
const RetirementCommentFields = z.object({
  id: z.string().min(1), sessionId: z.string(),
  target: z.object({ artifactId: z.string().min(1) }).passthrough(),
  parentCommentId: z.string().nullable().optional(),
  author: z.enum(["human", "agent"]), intent: z.enum(["comment", "question", "suggestion"]).optional(),
  createdAt: z.string().datetime(), acknowledged: z.boolean(),
  answeredByCommentId: z.string().nullable().optional(),
  humanResolvedAt: z.string().datetime().nullable().optional(),
  humanResolutionToken: z.string().uuid().optional(),
  suggestion: z.object({ state: z.enum(["pending", "countered", "applied", "insisted"]) }).passthrough().optional(),
}).passthrough();
// Earlier daemon versions accepted any string for this stamp. Delivery
// compares the raw value and token, so unrelated rows can still settle.
const DeliveryCommentFields = RetirementCommentFields.extend({
  humanResolvedAt: z.string().nullable().optional(),
  // #727 — delivery compares the re-anchor count, so it must be a list.
  reanchors: z.array(z.object({}).passthrough()).optional(),
});
// Posting reads rows older versions wrote without a session id. Verdict rows
// still have to satisfy the full CommentSchema (readPostingVerdicts).
const PostingCommentFields = DeliveryCommentFields.extend({ sessionId: z.string().optional() });
// Enough to merge a row by id and show it without losing anything: unique ids
// (checked below), a usable target and no other session's owner. Older rows may
// lack the rest. A new verdict saves beside them and leaves them as they were.
export const MergeableCommentFields = z.object({
  id: z.string().min(1), sessionId: z.string().optional(),
  target: z.object({ artifactId: z.string().min(1) }).passthrough(),
}).passthrough();

/** Only fixed guidance crosses the daemon boundary. A failed read alone
 * does not establish permanent loss of verdict history. */
export class FindingHistoryError extends Error {
  constructor(reason: "incomplete" | "unverified") {
    super(reason === "incomplete"
      ? "Cannot verify durable finding verdicts. This session's history is incomplete. You can keep reviewing here, but posting is blocked. " +
        "Recover the missing comments from a session backup, or start a fresh review of the same PR and commit and obtain new approvals. " +
        "Check GitHub for an earlier post before sending again."
      : "Cannot verify durable finding verdicts for this PR review. Refresh the session and check the findings before posting.");
  }
}

function hasCommentIdentityDamage(raw: unknown): boolean {
  const ids = new Set<string>();
  return !Array.isArray(raw) || raw.some((row) => {
    if (typeof row?.id !== "string" || !row.id || ids.has(row.id)) return true;
    ids.add(row.id);
    return false;
  });
}

/** The saved verdict count, or null when it can't vouch for the history. */
export function parseFindingTriageFloor(raw: string): number | null {
  let floor: unknown;
  try { floor = JSON.parse(raw); }
  catch { return null; }
  return typeof floor === "number" && Number.isSafeInteger(floor) && floor >= 0 ? floor : null;
}

export function isFindingTriage(c: Comment): boolean {
  return c.author === "human" && c.parentCommentId == null &&
    c.target.sectionId === "verdict" && c.target.findingIndex != null;
}

/** #486 — one cross-project mirror refused by a busy ledger lock, queued in
 *  `.deeppairing/ledger-mirror-pending.json` for replay. */
interface PendingLedgerMirror {
  kind: "rejected" | "approved" | "override";
  /** The capped ledger key. */
  concept: string;
  /** The local row it mirrors (rejected / approved), for the no-resurrect check. */
  description?: string;
  /** #620 — deterministic stanceIdOf(row) of the local stance row that produced
   *  this rejected mirror, so deferred eligibility and retirement match the
   *  exact row (preserving verified human reason_added updates on mcp rows)
   *  while legacy queue entries without rowId fall back to publishability + row match. */
  rowId?: string;
  /** Per-row lifetime token (`RejectedApproach.instanceId`) so retiring and
   *  re-adding the same public stance ID cannot reactivate an old queued mirror. */
  rowInstanceId?: string;
  /** Stored row's `rejectedAt` timestamp when available, as an additional lifetime check. */
  rowRejectedAt?: string;
  instance: { project: string; sessionId: string; verdict: "rejected" | "approved"; reason?: string; at: string };
  /** The ledger's monotonic removal sequence seen BEFORE the first attempt;
   *  a removal of this concept after it wins over the replay. */
  removalSeq?: number;
}

/** #486 review — bounds on the pending mirror queue. */
const MIRROR_QUEUE_MAX = 200;
const MIRROR_QUEUE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * #193 E2 — artifact types whose rejection captures NO cross-project taste
 * stance. Both are comprehension surfaces, not proposed approaches: the
 * EXPLAINER teaches how existing code already works, and the DEBRIEF accounts
 * for work already done. Rejecting either is a "redo this write-up" gesture, not
 * "never do it this way again" — so the reject-concept ledger (project-local
 * rejectedApproaches AND the global philosophy mirror) must never be written for
 * them. Enforced store-authoritatively in `recordRejectedApproach` and echoed at
 * the HTTP status route so no `ledger_write` is even broadcast.
 */
export const LEDGER_EXEMPT_REJECT_TYPES: ReadonlySet<ArtifactType> = new Set<ArtifactType>([
  "explainer",
  "debrief",
]);

/** #680 slice 4 — an anchor in its parsed (capped, unknown-keys-dropped) form, or undefined. */
function parseHtmlAnchor(raw: unknown): HtmlAnchor | undefined {
  if (raw === undefined || raw === null) return undefined;
  const parsed = HtmlAnchorSchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

/** #680 slice 4 — `{ sourceAnchor }` when the stored value is a valid anchor, else `{}`. */
function withSourceAnchor(raw: unknown): { sourceAnchor?: HtmlAnchor } {
  const sourceAnchor = parseHtmlAnchor(raw);
  return sourceAnchor ? { sourceAnchor } : {};
}

/** #680 slice 2 — drop `htmlAnchor` unless the comment is on a `page`. */
function pageOnlyHtmlAnchor<T extends Record<string, unknown> | undefined>(target: T, artifactType: string | undefined): T {
  if (!target || !("htmlAnchor" in target) || artifactType === "page") return target;
  const { htmlAnchor: _dropped, ...rest } = target as Record<string, unknown>;
  return rest as unknown as T;
}

export class ReservedVerdictFeedbackIdError extends Error {
  constructor() {
    super("This comment ID is reserved for page verdict feedback.");
    this.name = "ReservedVerdictFeedbackIdError";
  }
}

/**
 * #680 slice 3 (review P2-2) — a supersede-create (`requireUnsupersededParent`)
 * found its parent already replaced: closed, or already the parent of another
 * version. Two writers (revise_artifact and the page file watch) raced to
 * version the same artifact; the loser creates nothing. `successorId` is the
 * version that won, when there is one.
 */
export class ParentSupersededError extends Error {
  readonly code = "parent_superseded" as const;
  constructor(readonly parentId: string, readonly successorId: string | undefined, readonly successorVersion: number | undefined, readonly successorFromFile: boolean) {
    super(`${parentId} was already replaced${successorId ? ` by ${successorId}${successorVersion ? ` (v${successorVersion})` : ""}` : ""}; nothing was created.`);
    this.name = "ParentSupersededError";
  }
}

/**
 * File-based store for deepPairing artifacts, comments, and decisions.
 * Stores data in .deeppairing/ directory within the project root.
 * In-memory cache with debounced disk flush.
 */
/** Read accessors of a load-only session snapshot. Mutators are deliberately absent. */
export type SessionSnapshotView = Pick<FileStore,
  "getSessionId" | "getArtifacts" | "getComments" | "getCommentsForArtifact" | "getDecision" | "getSessionMemory" | "getFullState">;

/** #620 — Narrow project-preferences view for CLI `stance list` / `stance retire`:
 *  never creates a session directory, loads session files, or replays mirrors. */
export type ProjectPreferencesStoreView = Pick<FileStore, "getSessionMemory" | "previewStanceRetire" | "retireStance" | "updateStanceAliases" | "dispose">;

type MemoryReadOptions = { readOnly?: boolean } | { readOnly: true; preferencesSnapshot: unknown };

/** #866 slice 2 — a cleaned alias list as an optional field (absent when empty). */
function withAliasList<K extends "aliases" | "suggestedAliases">(key: K, raw: unknown): Partial<Record<K, string[]>> {
  const list = cleanStanceAliases(raw);
  return list.length ? ({ [key]: list } as Partial<Record<K, string[]>>) : {};
}

/** #866 slice 2 review — the aliases a row would have with `confirmed` added
 *  (case-insensitive, first spelling kept), uncapped so the caller can refuse. */
function aliasesWith(row: RejectedApproach | undefined, confirmed: readonly string[]): string[] {
  return cleanStanceAliases([...(row?.aliases ?? []), ...confirmed], Number.MAX_SAFE_INTEGER);
}

/** #866 slice 2 review — put human-confirmed aliases on a row; a confirmed
 *  name leaves the inert suggestion list. True when the row changed. */
function applyConfirmedAliases(row: RejectedApproach, confirmed: readonly string[]): boolean {
  if (confirmed.length === 0) return false;
  const aliases = aliasesWith(row, confirmed);
  const lower = new Set(aliases.map((a) => a.toLowerCase()));
  const suggestions = (row.suggestedAliases ?? []).filter((a) => !lower.has(a.toLowerCase()));
  const changed = !isDeepStrictEqual(row.aliases ?? [], aliases) || !isDeepStrictEqual(row.suggestedAliases ?? [], suggestions);
  row.aliases = aliases;
  if (suggestions.length) row.suggestedAliases = suggestions; else delete row.suggestedAliases;
  return changed;
}

/** #866 slice 2 — merge agent suggestions into a row's inert suggestion list,
 *  skipping ones already confirmed. True when the row changed. */
function mergeSuggestedAliases(row: RejectedApproach, suggested: readonly string[]): boolean {
  if (suggested.length === 0) return false;
  const confirmed = new Set((row.aliases ?? []).map((a) => a.toLowerCase()));
  const before = row.suggestedAliases ?? [];
  const next = cleanStanceAliases([...before, ...suggested.filter((a) => !confirmed.has(a.toLowerCase()))]);
  if (isDeepStrictEqual(before, next)) return false;
  row.suggestedAliases = next;
  return true;
}

export class FileStore implements IStore {
  private static readonly sessionSnapshot = Symbol("sessionSnapshot");
  private static readonly preferencesOnly = Symbol("preferencesOnly");
  private readonly snapshotOnly: boolean;
  private basePath: string;
  private projectHint: string;
  private guardrails: ProjectGuardrail[];
  private teamPreferences: TeamPreference[];
  private artifacts: Artifact[] = [];
  private comments: Comment[] = [];
  private decisions: Map<string, DecisionRecord> = new Map();
  private planReviews: Map<string, PlanReviewRecord> = new Map();
  // #176 (Option A) — client-reported Mermaid render failures, keyed in-array by
  // (artifactId, visualId). Backed by render-failures.json (written only when
  // non-empty, like metrics.json), so a clean session's dir is byte-unchanged.
  private renderFailures: RenderFailureRecord[] = [];
  // G1 (#198b) — human-initiated REQUESTS to the agent, backed by requests.json
  // (written only when non-empty, like render-failures.json). Session-scoped and
  // reloaded across runs so a request survives a daemon restart.
  private requests: Request[] = [];
  // R1 (#279) — reviews this session has already POSTED to GitHub, backed by
  // posted-reviews.json (written only on the first post, so a session that
  // never posted has a byte-unchanged directory). Read by the authorization
  // gate to refuse a duplicate post; never sent anywhere.
  private postedReviews: PostedReviewRecord[] = [];
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private rejectionReconcileTimer: ReturnType<typeof setTimeout> | null = null;
  private rejectionReconcilePending = false;
  private static readonly REJECTION_RECONCILE_DELAYS_MS = [50, 100, 250, 500];
  private sessionId: string;
  /**
   * Demo isolation — `demo_`-prefixed sessions are the daemon's scripted,
   * throwaway demo (`POST /api/demo/run` + runDemoScript; the prefix is the
   * load-bearing demo marker across the daemon: broadcast tap, metrics guard,
   * session eviction). Field bug: the demo walked its scripted rejection
   * through this REAL store, so (a) recordRejectedApproach mirrored the
   * demo's example stance into the user's real ~/.deeppairing philosophy
   * ledger whenever the project had publish on — and non-idempotently, since
   * each run's fresh demo_<ts> sessionId defeats the II6 dedupe (6 runs → 6
   * duplicate instances the advisory tier then cited in real sessions) — and
   * (b) the scripted rejection landed in the project's preferences.json,
   * arming the REAL preflight with demo-fiction. Demo sessions therefore keep
   * preferences purely in memory (demoPreferences below) and never mirror
   * into the global ledger. Derived from the sessionId prefix (not a
   * constructor flag) so no future call site can construct a demo session
   * that leaks.
   */
  private readonly isDemoSession: boolean;
  /** In-memory preferences for demo sessions — never read from or written to
   *  the project's preferences.json. Null for real sessions. */
  private demoPreferences: Record<string, unknown> | null = null;
  private autonomyLevel: "supervised" | "balanced" | "autonomous" = "supervised";
  // #139 / X1 — detail density (verbosity). Default "terse" == plain-by-default,
  // so a preferences.json with no `detailDensity` field loads as terse. Terse
  // shortens PROSE only (never a review surface, never Evidence, never artifact
  // count); rich is the explicit opt-in for fuller explanatory prose.
  private detailDensity: "rich" | "terse" = "terse";
  // Explanation persona (the WHO axis) — orthogonal to autonomy (how many) and
  // detailDensity (how much). Default "auto" == let the agent infer the audience
  // from the work, so a session with no `persona` set reads as "auto" and
  // contributes nothing to the hint. A set value pins the audience frame.
  //
  // SCOPE: PER-SESSION. Persisted in this session's OWN bucket
  // (`sessions/<id>/session-prefs.json`), NOT the project-level
  // preferences.json — the v0.1.44 session split made each Claude session its
  // own bucket, so an override set in one session never leaks to another and
  // never touches the project moat (rejectedApproaches / guardrails /
  // globalLedgerPublish all stay in projectRoot/.deeppairing/preferences.json,
  // which persona does not read or write). See readSessionPrefs/writeSessionPrefs
  // below — that pair is the single swap point if the scope ever changes again.
  private persona: "auto" | "fluent-engineer" | "new-to-this-code" | "stakeholder" = "auto";

  // Immutable snapshots identify local changes independently of filesystem mtimes.
  private recordBaselines: Record<string, string> = {};
  private observedRecordFiles = new Set<string>();
  /** Posting reads do not refresh the hydration cache. Detect a verdict
   * disappearing between two such reads even if this writer never added it. */
  private observedFindingVerdicts = new Map<string, string>();
  private backedUpCorruption: Record<string, string> = {};
  private damagedCommentsAtLoad?: Buffer;

  // BB2 — held for FileStore.invalidateLedgerDigestCache, which is keyed
  // by projectRoot so all sessions in this project bust the same cache.
  // BB4 — also read by the recall mode='ledger' handler to call
  // FileStore.ledgerDigest(projectRoot) for the agent-facing moat surface.
  readonly projectRoot: string;

  constructor(
    projectRoot: string,
    sessionId?: string,
    mode?: typeof FileStore.sessionSnapshot | typeof FileStore.preferencesOnly,
  ) {
    this.snapshotOnly = mode === FileStore.sessionSnapshot;
    const preferencesOnly = mode === FileStore.preferencesOnly;
    const noSessionDir = this.snapshotOnly || preferencesOnly;
    this.projectRoot = projectRoot;
    this.basePath = path.join(projectRoot, ".deeppairing");
    // Project hint for the global philosophy ledger — basename only so the
    // ledger stays portable across machines (never store absolute paths).
    this.projectHint = path.basename(projectRoot);
    // J6: sense filesystem signals for guardrails (migrations, workflows,
    // infra, secrets). The agent gets these on first tool call so it knows
    // to escalate for changes in those paths even when global autonomy is
    // "autonomous" — zero user configuration.
    this.guardrails = noSessionDir ? [] : senseProjectGuardrails(projectRoot);
    // N6.2: load committable team preferences from .deeppairing/team.json.
    // Cached for the lifetime of the FileStore — the file is meant to be
    // edited via PR, so a session reload is the right reload point.
    this.teamPreferences = noSessionDir ? [] : loadTeamPreferences(this.basePath);
    this.sessionId = sessionId ?? `session_${Date.now()}`;
    // Prevent path traversal via sessionId
    if (this.sessionId.includes("..") || this.sessionId.includes("/") || this.sessionId.includes("\\")) {
      throw new Error("Invalid session ID");
    }
    this.isDemoSession = this.sessionId.startsWith("demo_");
    if (this.isDemoSession) this.demoPreferences = {};
    if (!noSessionDir) this.ensureDir();
    if (!preferencesOnly) {
      this.load();
      if (!this.snapshotOnly) {
        this.captureRecordBaselines();
        if (this.hasPotentialUncommittedDecisionRejections()) {
          this.reconcileUncommittedDecisionRejectionsUnderLock();
        }
      } else {
        this.reconcileUncommittedDecisionRejectionsInMemory();
      }
      this.loadPreferences();
      this.loadSessionPrefs();
    }
    // #486 — a mirror queued by an earlier process (a daemon that restarted
    // before its retries succeeded) is replayed once this store is up.
    if (!noSessionDir && !this.isDemoSession && fs.existsSync(this.ledgerMirrorPendingPath())) {
      this.scheduleMirrorReplay(0, 0);
    }
  }

  private ensureDir(): void {
    const sessionDir = path.join(this.basePath, "sessions", this.sessionId);
    fs.mkdirSync(sessionDir, { recursive: true });
  }

  private sessionDir(): string {
    return path.join(this.basePath, "sessions", this.sessionId);
  }

  private loadPreferences(): void {
    const prefsPath = path.join(this.basePath, "preferences.json");
    const prefs = FileStore.salvageRecord(
      // G6 — labels are the once-per-process suppression KEY: session-scope
      // them (F10's sid:file format) so a second corrupt session still logs.
      `${this.sessionId}:preferences.json`, this.loadJsonFile<unknown>(prefsPath, {}), {} as Record<string, any>);
    // FAIL CLOSED: this dial arms the auto-approve countdown, so an
    // unrecognized value (a poisoned file, or one written before the route was
    // enum-validated) must land on `supervised` (MOST supervision), never
    // survive as garbage that ArtifactStatusActions reads as "not supervised"
    // and arms auto-approve. Enum-guard the load like the density field below;
    // the `supervised` default (set at the field declaration) is the fallback,
    // so an invalid file self-heals to fail-safe on next write.
    if (
      prefs.autonomyLevel === "supervised" ||
      prefs.autonomyLevel === "balanced" ||
      prefs.autonomyLevel === "autonomous"
    ) {
      this.autonomyLevel = prefs.autonomyLevel;
    }
    // #139 / X1 — absent field keeps the "terse" default (plain-by-default;
    // an existing preferences.json written before this feature has no
    // `detailDensity`, so it also reads as terse).
    if (prefs.detailDensity === "rich" || prefs.detailDensity === "terse") {
      this.detailDensity = prefs.detailDensity;
    }
    // NOTE: persona is NOT loaded here — it is PER-SESSION, so it loads from the
    // session's own bucket in loadSessionPrefs() (called from the constructor),
    // never from the project-level preferences.json.
  }

  // Explanation persona is PER-SESSION: it lives in the session's own bucket
  // (sessions/<id>/session-prefs.json), so it neither reads from nor writes to
  // the project-level preferences.json (which holds the cross-session moat).
  private loadSessionPrefs(): void {
    // Demo sessions keep persona in memory only (default "auto") — nothing to
    // load, and nothing written to disk (see setPersona).
    if (this.isDemoSession) return;
    const prefs = this.readSessionPrefs();
    // Absent `persona` keeps the "auto" default (a session created before this
    // feature has no session-prefs.json, so it reads as "auto").
    if (
      prefs.persona === "auto" ||
      prefs.persona === "fluent-engineer" ||
      prefs.persona === "new-to-this-code" ||
      prefs.persona === "stakeholder"
    ) {
      this.persona = prefs.persona;
    }
  }

  private load(): void {
    const dir = this.sessionDir();
    this.artifacts = FileStore.salvageArray<Artifact>(
      `${this.sessionId}:artifacts.json`, this.loadJsonFile<unknown>(path.join(dir, "artifacts.json"), []), "id");
    this.comments = FileStore.salvageArray<Comment>(
      `${this.sessionId}:comments.json`, this.loadJsonFile<unknown>(path.join(dir, "comments.json"), []), "id");
    const decArr = FileStore.salvageArray<DecisionRecord>(
      `${this.sessionId}:decisions.json`, this.loadJsonFile<unknown>(path.join(dir, "decisions.json"), []), "decisionId");
    this.decisions = new Map(decArr.map((d) => [d.decisionId, d]));
    const planArr = FileStore.salvageArray<PlanReviewRecord>(
      `${this.sessionId}:plan-reviews.json`, this.loadJsonFile<unknown>(path.join(dir, "plan-reviews.json"), []), "artifactId");
    this.planReviews = new Map(planArr.map((p) => [p.artifactId, p]));
    // #176 — rehydrate render failures. The salvage key is a synthetic
    // artifactId+visualId compound so a hand-edited duplicate collapses on load;
    // the compound is stripped back off before the record lands in memory.
    const rawFailures = this.loadJsonFile<unknown>(path.join(dir, "render-failures.json"), []);
    const keyedFailures = (Array.isArray(rawFailures) ? (rawFailures as RenderFailureRecord[]) : []).map((r) => ({
      ...r,
      __key: `${r?.artifactId} ${r?.visualId}`,
    }));
    this.renderFailures = FileStore.salvageArray<RenderFailureRecord & { __key: string }>(
      `${this.sessionId}:render-failures.json`,
      keyedFailures,
      "__key",
    ).map(({ __key, ...r }) => r);
    // G1 (#198b) — rehydrate human-initiated requests (id-keyed, salvage-tolerant).
    this.requests = FileStore.salvageArray<Request>(
      `${this.sessionId}:requests.json`, this.loadJsonFile<unknown>(path.join(dir, "requests.json"), []), "id");
    // R1 (#279) — rehydrate the posted-review record so the duplicate-post
    // refusal survives a daemon restart (the round-13 repeat was five calls in
    // one session, but a restart between them must not re-arm the post).
    this.postedReviews = readPostedReviews(this.projectRoot, this.sessionId);
    // AA3 — rehydrate reviewLatencies. Pre-AA3 they were in-memory only,
    // dropped on every daemon idle-shutdown — review-latency metrics
    // would silently reset to zero and the engagement view in YourTaste
    // looked broken. Now they round-trip through metrics.json on flush.
    // F10 (G1) — the ONE load D1 missed: any parseable non-array ({}, "hi")
    // landed here as-is, and the .push in recordArtifactReviewed then threw
    // on EVERY human approve/reject (500s, and the corrupt file never
    // self-healed because flush only writes when length > 0). Latency
    // entries carry no id field, so this is an element-shape salvage rather
    // than salvageArray.
    const rawMetrics = this.loadJsonFile<unknown>(path.join(dir, "metrics.json"), []);
    if (Array.isArray(rawMetrics)) {
      const kept = rawMetrics.filter(
        (e): e is { type: string; latencyMs: number } =>
          !!e && typeof e === "object" &&
          typeof (e as { type?: unknown }).type === "string" &&
          typeof (e as { latencyMs?: unknown }).latencyMs === "number" &&
          Number.isFinite((e as { latencyMs: number }).latencyMs),
      );
      if (kept.length !== rawMetrics.length) {
        FileStore.salvageLog(`${this.sessionId}:metrics.json`, `dropped ${rawMetrics.length - kept.length} malformed latency entr(ies)`);
      }
      this.reviewLatencies = kept;
    } else {
      if (rawMetrics != null) {
        FileStore.salvageLog(`${this.sessionId}:metrics.json`, `expected an array, got ${typeof rawMetrics} — using []`);
      }
      this.reviewLatencies = [];
    }
    this.flushedLatencyCount = this.reviewLatencies.length;
  }

  private findBackingDecisionArtifactForReconcile(
    artifacts: readonly Artifact[],
    decisionId: string,
    dec: DecisionRecord,
  ): Artifact | undefined {
    if (dec.artifactId) {
      const byId = artifacts.find((a) => a.id === dec.artifactId);
      if (byId && byId.type === "decision") {
        const contentDecisionId = (byId.content as { decisionId?: unknown } | null)?.decisionId;
        if (typeof contentDecisionId !== "string" || !contentDecisionId.trim() || contentDecisionId === decisionId) {
          return byId;
        }
      }
    }
    return artifacts.find(
      (a) => a.type === "decision" && (a.content as { decisionId?: unknown } | null)?.decisionId === decisionId,
    );
  }

  private findUncommittedDecisionRejections(
    artifacts: readonly Artifact[],
    decisions: readonly DecisionRecord[],
  ): Array<{ decisionId: string; feedbackCommentId: string; artifactId?: string }> {
    const uncommitted: Array<{ decisionId: string; feedbackCommentId: string; artifactId?: string }> = [];
    for (const dec of decisions) {
      const rej = dec.rejection;
      if (!rej) continue;
      const backing = this.findBackingDecisionArtifactForReconcile(artifacts, dec.decisionId, dec);
      const historyLinked = !!backing && backing.status === "rejected" &&
        (backing.statusHistory ?? []).some(
          (h) => h.status === "rejected" && h.feedbackCommentId === rej.feedbackCommentId,
        );
      if (!historyLinked) {
        uncommitted.push({
          decisionId: dec.decisionId,
          feedbackCommentId: rej.feedbackCommentId,
          ...(backing ? { artifactId: backing.id } : dec.artifactId ? { artifactId: dec.artifactId } : {}),
        });
      }
    }
    return uncommitted;
  }

  private hasPotentialUncommittedDecisionRejections(): boolean {
    return this.findUncommittedDecisionRejections(this.artifacts, [...this.decisions.values()]).length > 0;
  }

  private reconcileUncommittedDecisionRejectionsInMemory(): void {
    const uncommitted = this.findUncommittedDecisionRejections(this.artifacts, [...this.decisions.values()]);
    if (uncommitted.length === 0) return;
    for (const item of uncommitted) {
      const dec = this.decisions.get(item.decisionId);
      if (dec?.rejection?.feedbackCommentId === item.feedbackCommentId) {
        delete dec.rejection;
      }
    }
    this.comments = this.comments.filter((c) => {
      if (!c.verdictFeedback) return true;
      return !uncommitted.some((o) =>
        o.feedbackCommentId === c.id && (!o.artifactId || c.target.artifactId === o.artifactId),
      );
    });
  }

  /**
   * #620 — Reconcile torn decision-rejection prefixes ONLY under `.flush.lock`
   * against fresh disk collections so a second writable store opening during a live
   * commit never deletes another writer's committed feedback.
   */
  private reconcileUncommittedDecisionRejectionsLocked(): void {
    const dir = this.sessionDir();
    const diskArtifacts = FileStore.salvageArray<Artifact>(
      `${this.sessionId}:artifacts.json`, this.loadJsonFile<unknown>(path.join(dir, "artifacts.json"), [], { readOnly: true }), "id",
    );
    // Repair can rewrite comments directly, before the first regular flush.
    // Leave the decision marker pending if its feedback cannot be read safely.
    this.rejectionReconcilePending = true;
    const cmtPath = path.join(dir, "comments.json");
    let rawComments: unknown = [];
    let commentBytes: string | undefined;
    try {
      commentBytes = fs.readFileSync(cmtPath, "utf8");
      rawComments = JSON.parse(commentBytes);
    } catch (error) {
      if (error instanceof SyntaxError) rawComments = null;
      else if (errorCode(error) !== "ENOENT" || this.observedRecordFiles.has("comments.json")) throw error;
    }
    const diskComments = FileStore.salvageArray<Comment>(
      `${this.sessionId}:comments.json`, rawComments, "id",
    );
    const diskDecisions = FileStore.salvageArray<DecisionRecord>(
      `${this.sessionId}:decisions.json`, this.loadJsonFile<unknown>(path.join(dir, "decisions.json"), [], { readOnly: true }), "decisionId",
    );

    this.rejectionReconcilePending = false;
    const uncommitted = this.findUncommittedDecisionRejections(diskArtifacts, diskDecisions);

    if (uncommitted.length === 0) {
      // Live commit finished before we took the lock: refresh clean in-memory
      // views/baselines from committed disk without touching unrelated local edits.
      if (JSON.stringify(this.artifacts) === (this.recordBaselines["artifacts.json"] ?? "[]")) {
        this.artifacts = diskArtifacts;
        this.recordBaselines["artifacts.json"] = JSON.stringify(diskArtifacts);
      }
      if (JSON.stringify(this.comments) === (this.recordBaselines["comments.json"] ?? "[]")) {
        this.comments = diskComments;
        this.recordBaselines["comments.json"] = JSON.stringify(diskComments);
      }
      if (JSON.stringify([...this.decisions.values()]) === (this.recordBaselines["decisions.json"] ?? "[]")) {
        this.decisions = new Map(diskDecisions.map((d) => [d.decisionId, d]));
        this.recordBaselines["decisions.json"] = JSON.stringify(diskDecisions);
      }
      return;
    }

    // Re-arm pending until ALL repair writes succeed so an interruption between
    // comments.json and decisions.json does not look completed.
    this.rejectionReconcilePending = true;

    const isOrphanComment = (c: Comment) =>
      c.verdictFeedback === true &&
      uncommitted.some((o) => o.feedbackCommentId === c.id && (!o.artifactId || c.target.artifactId === o.artifactId));

    // Step 1: Clean scoped orphan comments FIRST (before removing the rejection marker).
    if (hasCommentIdentityDamage(rawComments) || diskComments.some(isOrphanComment)) {
      // Match the original feedback id before assigning any replacement ids.
      const cleanedDiskComments = this.commentsForRewrite(cmtPath, rawComments, commentBytes, isOrphanComment);
      if (fs.existsSync(cmtPath) || this.observedRecordFiles.has("comments.json")) {
        writeJsonAtomic(cmtPath, cleanedDiskComments);
        this.observedRecordFiles.add("comments.json");
        delete this.backedUpCorruption[cmtPath];
        this.damagedCommentsAtLoad = undefined;
      }
      const prevBaseComments = (JSON.parse(this.recordBaselines["comments.json"] ?? "[]") as Comment[])
        .filter((c) => !isOrphanComment(c));
      const localComments = this.comments.filter((c) => !isOrphanComment(c));
      this.comments = mergeSessionRecords(prevBaseComments, localComments, cleanedDiskComments, (c) => c.id);
      this.recordBaselines["comments.json"] = JSON.stringify(cleanedDiskComments);
    } else if (this.comments.some(isOrphanComment)) {
      const prevBaseComments = (JSON.parse(this.recordBaselines["comments.json"] ?? "[]") as Comment[])
        .filter((c) => !isOrphanComment(c));
      const localComments = this.comments.filter((c) => !isOrphanComment(c));
      this.comments = mergeSessionRecords(prevBaseComments, localComments, diskComments, (c) => c.id);
      this.recordBaselines["comments.json"] = JSON.stringify(diskComments);
    }

    this.decisionRejectionRepairFault?.("after_comments");

    // Step 2: Remove the uncommitted rejection marker from decisions.json LAST.
    const stripUncommitted = (list: DecisionRecord[]) => list.map((d) => {
      const match = uncommitted.find(
        (u) => u.decisionId === d.decisionId && d.rejection?.feedbackCommentId === u.feedbackCommentId,
      );
      if (!match) return d;
      const copy = structuredClone(d);
      delete copy.rejection;
      return copy;
    });
    const cleanedDiskDecisions = stripUncommitted(diskDecisions);
    const decPath = path.join(dir, "decisions.json");
    if (fs.existsSync(decPath) || this.observedRecordFiles.has("decisions.json")) {
      writeJsonAtomic(decPath, cleanedDiskDecisions);
      this.observedRecordFiles.add("decisions.json");
      delete this.backedUpCorruption[decPath];
    }
    const prevBaseDecisions = stripUncommitted(
      JSON.parse(this.recordBaselines["decisions.json"] ?? "[]") as DecisionRecord[],
    );
    const localDecisions = stripUncommitted([...this.decisions.values()]);
    const mergedDecisions = mergeSessionRecords(prevBaseDecisions, localDecisions, cleanedDiskDecisions, (d) => d.decisionId);
    this.decisions = new Map(mergedDecisions.map((d) => [d.decisionId, d]));
    this.recordBaselines["decisions.json"] = JSON.stringify(cleanedDiskDecisions);
    this.rejectionReconcilePending = false;
  }

  private reconcileUncommittedDecisionRejectionsUnderLock(attempt = 0): void {
    if (this.disposed || this.snapshotOnly) return;
    try {
      withFileLock(
        path.join(this.sessionDir(), ".flush.lock"),
        () => this.reconcileUncommittedDecisionRejectionsLocked(),
        { label: "Session flush lock", timeoutMs: 0 },
      );
    } catch (err) {
      if (isFileLockError(err)) {
        this.rejectionReconcilePending = true;
        this.scheduleRejectionReconcile(attempt);
      }
      // Lock/I/O error on background open check: never queue unlocked deletions.
    }
  }

  private scheduleRejectionReconcile(attempt: number): void {
    if (this.disposed || this.snapshotOnly || this.rejectionReconcileTimer) return;
    const delays = FileStore.REJECTION_RECONCILE_DELAYS_MS;
    const delay = delays[Math.min(attempt, delays.length - 1)]!;
    const timer = setTimeout(() => {
      this.rejectionReconcileTimer = null;
      if (!this.disposed && this.rejectionReconcilePending) {
        this.reconcileUncommittedDecisionRejectionsUnderLock(attempt + 1);
      }
    }, delay);
    timer.unref?.();
    this.rejectionReconcileTimer = timer;
  }

  // D1 — the salvage helpers (disk trust boundary) live in salvage.ts since
  // the G10 decomposition. These statics are byte-compatible delegates so
  // every existing FileStore.salvage* call site keeps working unchanged.
  private static salvageLog = salvageLog;
  static salvageArray = salvageArray;
  static salvageRecord = salvageRecord;

  /** Load a JSON file with graceful error handling and best-effort backup. */
  private loadJsonFile<T>(filePath: string, fallback: T, options?: { readOnly?: boolean }): T {
    const trackComments = !options?.readOnly && !this.snapshotOnly && path.basename(filePath) === "comments.json";
    let commentBytes: Buffer | undefined;
    let bytes: string | undefined;
    try {
      if (!fs.existsSync(filePath)) {
        return fallback;
      }
      if (trackComments) commentBytes = fs.readFileSync(filePath);
      bytes = commentBytes?.toString("utf8") ?? fs.readFileSync(filePath, "utf-8");
      if (!options?.readOnly) this.observedRecordFiles.add(path.basename(filePath));
      const raw = JSON.parse(bytes);
      if (commentBytes && hasCommentIdentityDamage(raw)) this.damagedCommentsAtLoad = commentBytes;
      return raw;
    } catch (err) {
      if (errorCode(err) === "ENOENT") {
        return fallback;
      }
      if (options?.readOnly) {
        // Parse errors can quote file contents. Keep paths and values out of previews.
        const label = path.basename(filePath) === "preferences.json" ? "preferences.json" : "stored JSON";
        console.error(`[deepPairing] Could not read ${label} in read-only mode.`);
        return fallback;
      }
      console.error(`[deepPairing] Corrupted file ${filePath}: ${errorMessage(err)}`);
      if (this.snapshotOnly) return fallback;
      // Comments get an exclusive backup under the flush lock before any
      // rewrite. Reopening a damaged session does not create more backups.
      if (trackComments) {
        if (err instanceof SyntaxError) this.damagedCommentsAtLoad = commentBytes;
        return fallback;
      }
      try {
        fs.copyFileSync(filePath, filePath + ".corrupt");
        if (err instanceof SyntaxError && bytes !== undefined) this.backedUpCorruption[filePath] = bytes;
      } catch { /* best-effort backup */ }
      return fallback;
    }
  }

  private flushFailureLogged = false;
  private flushRetryDelay = 100;
  private pendingCommentSaveFailure = false;
  private readonly pendingCommentSaveFailureListeners = new Set<(failed: boolean) => void>();
  private reviewConflict: SessionReviewConflictError | null = null;
  private disposed = false;

  hasPendingCommentSaveFailure(): boolean {
    return this.pendingCommentSaveFailure;
  }

  onPendingCommentSaveFailureChange(listener: (failed: boolean) => void): () => void {
    this.pendingCommentSaveFailureListeners.add(listener);
    return () => { this.pendingCommentSaveFailureListeners.delete(listener); };
  }

  private setPendingCommentSaveFailure(failed: boolean): void {
    if (this.disposed || this.pendingCommentSaveFailure === failed) return;
    this.pendingCommentSaveFailure = failed;
    for (const listener of [...this.pendingCommentSaveFailureListeners]) {
      try { listener(failed); } catch { /* Notification failures cannot affect the save. */ }
    }
  }

  private hasUnflushedComments(): boolean {
    try { return JSON.stringify(this.comments) !== (this.recordBaselines["comments.json"] ?? "[]"); }
    catch { return true; } // Unserializable input has not been saved either.
  }

  private assertAuthorizationReadable(): void {
    if (this.reviewConflict) throw this.reviewConflict;
  }

  /** A load-only snapshot never writes its session (#711). */
  private assertWritable(): void {
    if (this.snapshotOnly) throw new Error(`FileStore snapshot for session ${this.sessionId} is read-only`);
  }

  private scheduleFlush(delay = 100): void {
    this.assertWritable();
    if (this.disposed) throw new Error(`FileStore for session ${this.sessionId} is disposed`);
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      // C3 — a throwing timer callback is an UNCAUGHT EXCEPTION that kills
      // the whole node process. This debounced flush can race directory
      // removal (demo-session eviction rm -rf's the session dir; tests remove
      // tmpdirs) and ENOENT out of writeFileSync. Losing one best-effort
      // flush is fine; taking down the daemon is not.
      let retry = false;
      try {
        this.flush();
        this.flushFailureLogged = false;
        this.flushRetryDelay = 100;
      } catch (err) {
        // Swallow — the next mutation reschedules. ENOENT is the EXPECTED
        // teardown/eviction race (the session dir was rm'd out from under a
        // pending flush — demo-session eviction, test tmpdir cleanup); it's
        // benign and NOT logged: a stray console.error firing after a test's
        // env is torn down trips vitest's rpc-teardown error (flake #134), and
        // there is nothing actionable. But log GENUINE failures (EACCES,
        // ENOSPC, …) once per streak — a bare swallow of those turns a real
        // write failure into silent permanent data loss.
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        retry = code === "ELOCKED";
        if (code !== "ENOENT" && !this.flushFailureLogged) {
          this.flushFailureLogged = true;
          console.error(`[deepPairing] debounced flush failed for session ${this.sessionId}:`, err);
        }
      }
      this.flushTimer = null;
      if (retry) {
        const maxDelay = 2000;
        this.flushRetryDelay = Math.min(this.flushRetryDelay * 2, maxDelay);
        // Do not interrupt someone over a brief lock wait. Once retries
        // reach the backoff ceiling the lock may be stuck indefinitely.
        if (this.flushRetryDelay === maxDelay && !this.pendingCommentSaveFailure && this.hasUnflushedComments()) {
          this.setPendingCommentSaveFailure(true);
        }
        this.scheduleFlush(this.flushRetryDelay);
      }
    }, delay);
    // Retry while the daemon is alive, but do not keep a shutting-down process
    // alive forever behind an abandoned lock. dispose() cancels this timer too.
    if (delay > 100) this.flushTimer.unref?.();
  }

  private captureRecordBaselines(): void {
    const records: Record<string, unknown[]> = {
      "artifacts.json": this.artifacts, "comments.json": this.comments,
      "decisions.json": [...this.decisions.values()], "plan-reviews.json": [...this.planReviews.values()],
      "requests.json": this.requests, "render-failures.json": this.renderFailures,
    };
    for (const [file, values] of Object.entries(records)) this.recordBaselines[file] = JSON.stringify(values);
  }

  // #583 — discovering unknown feedback forbids later timer flushes from
  // laundering it through generic salvage. Pending input stays in memory until
  // a readable disk+local snapshot can be reconciled without dropping records.
  private retirementFeedbackBlocked = false;
  /** An uncertain attempt must announce its truth once a retry confirms persistence. */
  private unannouncedRetirements = new Map<string, string | undefined>();

  private validateRetirementComments(raw: unknown, fields: z.ZodTypeAny = RetirementCommentFields): Comment[] {
    if (!Array.isArray(raw) || raw.some((c: unknown) => !fields.safeParse(c).success) ||
      new Set(raw.map((c: Comment) => c.id)).size !== raw.length ||
      // A schema that requires an owner has already refused a missing one.
      raw.some((c: Comment) => c.sessionId !== undefined && c.sessionId !== this.sessionId)) {
      throw Object.assign(new Error("Retirement feedback remains unreadable; original comments were not overwritten."), { code: "ERETIREMENTFEEDBACKUNKNOWN" });
    }
    // Validation only: preserve original records/unknown fields, never normalize.
    return raw as Comment[];
  }

  private isMergeable(raw: unknown): boolean {
    try { this.validateRetirementComments(raw, MergeableCommentFields); return true; } catch { return false; }
  }

  /** Preserve the exact cold snapshot and block posting before a rewrite. */
  private preserveDamagedComments(filePath: string, bytes: string | undefined): void {
    const original = this.damagedCommentsAtLoad;
    if (this.retirementFeedbackBlocked || !original || bytes !== original.toString("utf8") ||
        !fs.readFileSync(filePath).equals(original)) {
      throw new Error("Comment history changed or became unreadable since opening. Reopen the session before saving.");
    }
    const digest = crypto.createHash("sha256").update(original).digest("hex");
    const firstBackup = `${filePath}.corrupt-${digest}`;
    for (const backup of [firstBackup, `${firstBackup}-recovery`]) {
      if (!fs.existsSync(backup)) {
        try { fs.copyFileSync(filePath, backup, fs.constants.COPYFILE_EXCL); }
        catch (error) { if (errorCode(error) !== "EEXIST") throw error; }
      }
      try {
        if (!this.matchesCommentBackup(backup, original)) continue;
      } catch {
        // An unreadable candidate is never proof. Leave it alone and try
        // the bounded alternate before refusing the rewrite.
        continue;
      }
      const floor = this.readFindingTriageFloor();
      if (floor !== null) {
        // A nonnumeric floor remains incomplete even after new votes arrive.
        writeJsonAtomic(path.join(this.sessionDir(), "finding-verdict-count.json"), { incomplete: true, priorCount: floor });
      }
      // A manual restore need not honor the flush lock. If it raced the
      // backup or marker write, retain the block and leave the restore alone.
      if (!fs.readFileSync(filePath).equals(original)) {
        throw new Error("Comment history changed during recovery. Reopen the session before saving.");
      }
      return;
    }
    throw new Error("Cannot verify the backups of the damaged comment history. The original was not replaced.");
  }

  private matchesCommentBackup(backup: string, original: Buffer): boolean {
    const entry = fs.lstatSync(backup);
    if (!entry.isFile() || entry.size !== original.length) return false;
    const fd = fs.openSync(backup, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    try {
      const opened = fs.fstatSync(fd);
      if (!opened.isFile() || opened.size !== original.length) return false;
      const bytes = Buffer.allocUnsafe(original.length);
      return fs.readSync(fd, bytes, 0, bytes.length, 0) === bytes.length && bytes.equals(original);
    } finally { fs.closeSync(fd); }
  }

  private recoverCommentIds(raw: unknown, omit?: (c: Comment) => boolean): Comment[] {
    const ids = new Set<string>();
    const kept: Comment[] = [];
    for (const row of Array.isArray(raw) ? raw : []) {
      const unique = typeof row?.id === "string" && row.id.length > 0 && !ids.has(row.id);
      if (unique) ids.add(row.id);
      if (row?.target && omit?.(row)) continue;
      if (unique) kept.push(row);
      else if (typeof row?.target?.artifactId === "string" && row.target.artifactId) {
        kept.push({ ...row, id: `cmt_recovered_${crypto.randomUUID()}` });
      }
    }
    return kept;
  }

  private commentsForRewrite(filePath: string, raw: unknown, bytes: string | undefined, omit?: (c: Comment) => boolean): Comment[] {
    if (!hasCommentIdentityDamage(raw)) {
      const rows = raw as Comment[];
      return omit ? rows.filter(c => !omit(c)) : rows;
    }
    this.preserveDamagedComments(filePath, bytes);
    return this.recoverCommentIds(raw, omit);
  }

  private flushRecords<T>(
    file: string, local: T[], key: (value: T) => string, salvage: (raw: unknown) => T[],
    optional = false,
    merge: (baseline: T[], local: T[], disk: T[], key: (value: T) => string) => T[] = mergeSessionRecords,
  ): T[] {
    const baseline = this.recordBaselines[file] ?? "[]";
    if (file === "comments.json" && this.retirementFeedbackBlocked) {
      const filePath = path.join(this.sessionDir(), file);
      const diskBytes = fs.readFileSync(filePath, "utf8");
      const disk = this.validateRetirementComments(JSON.parse(diskBytes));
      const before = JSON.parse(baseline) as Comment[];
      // A cold load can retain duplicate IDs. If the original rows are
      // unchanged, keep the repaired disk rows and validate only the new
      // suffix against them. Never deduplicate a collision with a new note.
      const repairedPrefix = !this.isMergeable(before) && JSON.stringify(local.slice(0, before.length)) === baseline;
      const merged = this.validateRetirementComments(repairedPrefix
        ? [...disk, ...local.slice(before.length)]
        : mergeSessionRecords(before, this.validateRetirementComments(local), disk, (c) => c.id));
      const bytes = JSON.stringify(merged, null, 2);
      if (diskBytes !== bytes) writeStringAtomic(filePath, bytes);
      // Install recovered external input even when the old local array was clean.
      // Baselines advance only after the merged snapshot is durably present.
      this.comments = merged;
      this.recordBaselines[file] = JSON.stringify(merged);
      this.observedRecordFiles.add(file);
      delete this.backedUpCorruption[filePath];
      this.retirementFeedbackBlocked = false;
      this.damagedCommentsAtLoad = undefined;
      // The runtime file discriminator above establishes the Comment collection.
      return merged as unknown as T[];
    }
    const serialized = JSON.stringify(local);
    const dirty = serialized !== baseline;
    if (!dirty) return local;
    const filePath = path.join(this.sessionDir(), file);
    let raw: unknown;
    let diskBytes: string | undefined;
    try {
      diskBytes = fs.readFileSync(filePath, "utf8");
      raw = JSON.parse(diskBytes);
      this.observedRecordFiles.add(file);
    } catch (err) {
      // An unchanged corrupt file already backed up during load may be repaired.
      // New corruption or I/O failures must not destroy an unknown disk update.
      const knownCorruption = err instanceof SyntaxError && diskBytes !== undefined &&
        this.backedUpCorruption[filePath] === diskBytes;
      if (errorCode(err) === "ENOENT" && this.observedRecordFiles.has(file)) {
        throw Object.assign(
          new Error(`Previously observed session collection disappeared: ${filePath}`),
          { code: "ESESSIONFILEMISSING", path: filePath },
        );
      }
      if (file === "comments.json" && err instanceof SyntaxError && diskBytes !== undefined) raw = null;
      else {
        if (errorCode(err) !== "ENOENT" && !knownCorruption) throw err;
        raw = [];
      }
    }
    if (file === "comments.json") raw = this.commentsForRewrite(filePath, raw, diskBytes);
    const merged = merge(JSON.parse(baseline) as T[], local, salvage(raw), key);
    const mergedBytes = JSON.stringify(merged, null, 2);
    if (dirty && (!optional || merged.length > 0 || diskBytes !== undefined) && diskBytes !== mergedBytes) {
      writeStringAtomic(filePath, mergedBytes);
      this.observedRecordFiles.add(file);
    }
    // Advance only AFTER a successful write. A failed flush retains its delta.
    this.recordBaselines[file] = JSON.stringify(merged);
    if (file === "comments.json") this.damagedCommentsAtLoad = undefined;
    delete this.backedUpCorruption[filePath];
    return merged;
  }

  /** Report when this flush verified a durable comments snapshot. A clean
   * skip cannot clear the warning, and transactions can still roll back. */
  private flushComments(label: string): boolean {
    const confirmsSave = this.pendingCommentSaveFailure && (this.retirementFeedbackBlocked || this.hasUnflushedComments());
    this.comments = this.flushRecords("comments.json", this.comments, (comment) => comment.id,
      (raw) => FileStore.salvageArray<Comment>(label, raw, "id"));
    return confirmsSave;
  }

  private flush(pageFeedback?: { parentId: string; proof: PageRevisionFeedbackProof }): void {
    this.assertWritable();
    // A conflicted writer still holds the stale in-memory verdict that caused
    // the safety failure. Never write its artifacts again: only a newly created
    // FileStore may reload the persisted artifact and resume authorization.
    // Independent human input is different. Comments and requests remain
    // durable even while the artifact lane is frozen. Decision records and
    // plan reviews can authorize artifact content, so they freeze with it.
    const reviewConflict = this.reviewConflict;
    try {
      withSessionFlushLock(path.join(this.sessionDir(), ".flush.lock"), () => {
        if (this.rejectionReconcilePending) {
          this.reconcileUncommittedDecisionRejectionsLocked();
        }
        // An ACK retry must validate the raw collections before the ordinary
        // merge can salvage a corrupt or duplicate selected row.
        if (pageFeedback) this.readDurablePageRevisionFeedback(pageFeedback.parentId, pageFeedback.proof, false);
        let firstFailure: unknown = reviewConflict;
        let artifactWriteBlocked = !!reviewConflict;
        const attempt = (write: () => void): void => {
          try {
            write();
          } catch (error) {
            if (firstFailure === null || firstFailure === undefined) firstFailure = error;
          }
        };

        if (!artifactWriteBlocked) {
          attempt(() => {
            try {
              this.artifacts = this.flushRecords("artifacts.json", this.artifacts, (r) => r.id,
                (raw) => FileStore.salvageArray<Artifact>(`${this.sessionId}:artifacts.json (external)`, raw, "id"), false,
                mergeArtifactRecords);
            } catch (error) {
              artifactWriteBlocked = true;
              if (error instanceof SessionReviewConflictError) {
                this.reviewConflict = error;
              }
              throw error;
            }
          });
        }
        attempt(() => {
          if (this.flushComments("comments.json (external)")) this.setPendingCommentSaveFailure(false);
        });
        // Decision responses and plan-review verdicts are coupled to artifact
        // authorization. Do not persist either after an artifact ownership
        // conflict; a fresh store must reconcile the proposal before that
        // authority can become durable.
        if (!artifactWriteBlocked) {
          attempt(() => {
            this.decisions = new Map(this.flushRecords("decisions.json", [...this.decisions.values()], (r) => r.decisionId,
              (raw) => FileStore.salvageArray<DecisionRecord>("decisions.json (external)", raw, "decisionId")).map((r) => [r.decisionId, r]));
          });
          attempt(() => {
            this.planReviews = new Map(this.flushRecords("plan-reviews.json", [...this.planReviews.values()], (r) => r.artifactId,
              (raw) => FileStore.salvageArray<PlanReviewRecord>("plan-reviews.json (external)", raw, "artifactId")).map((r) => [r.artifactId, r]));
          });
        }
        attempt(() => {
          this.requests = this.flushRecords("requests.json", this.requests, (r) => r.id,
            (raw) => FileStore.salvageArray<Request>("requests.json (external)", raw, "id"), true);
        });
        attempt(() => {
          this.renderFailures = this.flushRecords("render-failures.json", this.renderFailures,
            (r) => JSON.stringify([r.artifactId, r.visualId]), (raw) => {
              const keyed = (Array.isArray(raw) ? raw : []).map((r) => ({
                ...r, __key: JSON.stringify([r?.artifactId, r?.visualId]),
              }));
              return FileStore.salvageArray<RenderFailureRecord & { __key: string }>(
                "render-failures.json (external)", keyed, "__key").map(({ __key, ...r }) => r);
            }, true);
        });
        // Metrics lack stable IDs: append only this writer's new observations.
        const metricsPath = path.join(this.sessionDir(), "metrics.json");
        if (!artifactWriteBlocked && this.reviewLatencies.length > this.flushedLatencyCount) {
          attempt(() => {
            const raw = this.loadJsonFile<unknown>(metricsPath, []);
            const disk = Array.isArray(raw) ? raw.filter((r) => r && typeof r.type === "string" && Number.isFinite(r.latencyMs)) : [];
            const merged = [...disk, ...this.reviewLatencies.slice(this.flushedLatencyCount)];
            writeJsonAtomic(metricsPath, merged);
            this.reviewLatencies = merged;
            this.flushedLatencyCount = merged.length;
          });
        }
        if (firstFailure !== null && firstFailure !== undefined) throw firstFailure;
      });
    } catch (error) {
      if (error instanceof SessionReviewConflictError) this.reviewConflict = error;
      // A forced flush can cancel the timer for the same pending edits. Check
      // after all lanes and lock cleanup so another lane's failure doesn't
      // warn about comments that were already saved.
      if (!isFileLockError(error) && this.hasUnflushedComments()) this.setPendingCommentSaveFailure(true);
      throw error;
    }
  }

  private flushedLatencyCount = 0;

  /** Force an immediate flush — call before process exit */
  forceFlush(pageFeedback?: { parentId: string; proof: PageRevisionFeedbackProof }): void {
    this.assertWritable();
    if (this.disposed) throw new Error(`FileStore for session ${this.sessionId} is disposed`);
    const hadScheduledFlush = this.flushTimer !== null;
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    try {
      this.flush(pageFeedback);
      this.flushRetryDelay = 100;
    } catch (error) {
      // Restore an interrupted comment save, but never retry a guarded page
      // revision through the ordinary timer without its feedback proof.
      if (hadScheduledFlush && isFileLockError(error) && this.hasUnflushedComments()) {
        if (pageFeedback) this.setPendingCommentSaveFailure(true);
        else this.scheduleFlush();
      }
      throw error;
    }
  }

  /** Cancel any pending debounced flush WITHOUT writing — for teardown or
   *  session eviction, so a timer can't fire against a dir that's about to be
   *  (or has been) removed. Unlike forceFlush(), this deliberately discards the
   *  pending write; the caller is disposing the store. Idempotent. */
  dispose(): void {
    this.disposed = true;
    this.pendingCommentSaveFailureListeners.clear();
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.rejectionReconcilePending = false;
    if (this.rejectionReconcileTimer) {
      clearTimeout(this.rejectionReconcileTimer);
      this.rejectionReconcileTimer = null;
    }
    if (this.mirrorReplayTimer) {
      clearTimeout(this.mirrorReplayTimer);
      this.mirrorReplayTimer = null;
    }
  }

  getSessionId(): string {
    return this.sessionId;
  }

  // --- Artifacts ---

  createArtifact(params: {
    id: string;
    type: ArtifactType;
    title: string;
    content: Record<string, unknown>;
    agentReasoning?: string;
    relatedArtifactIds?: string[];
    parentId?: string | null;
    version?: number;
    feature?: string | null;
    presentedBy?: string | null;
    briefRef?: BriefRef;
    requireUnsupersededParent?: boolean;
  }): Artifact {
    // #338 (F1) — a frozen writer refuses BEFORE any side effect. Pre-this a
    // createArtifact on a conflicted store pushed the record into memory,
    // wrote checkpoint receipts + the code-change hint, and returned a normal
    // artifact: a success receipt for a write flush() then discarded (the
    // artifact lane stays blocked), so every present_* after a freeze reported
    // success for a dropped artifact. Same contract as the guarded readers —
    // the caller gets the typed conflict and creates nothing.
    this.assertAuthorizationReadable();
    // #680 slice 3 (review P2-2) — the supersede compare-and-swap. Checked here,
    // synchronously, at the one create choke point, so no interleaving of
    // revise_artifact and the page file watch can mint two v(N+1) drafts on one
    // parent: the parent must still be open AND have no other version yet.
    if (params.requireUnsupersededParent && params.parentId) {
      const parent = this.artifacts.find((a) => a.id === params.parentId);
      const child = this.artifacts.filter((a) => a.parentId === params.parentId).pop();
      if (!parent || child || ["superseded", "retracted", "rejected", "obsolete"].includes(parent.status)) {
        throw new ParentSupersededError(
          params.parentId,
          child?.id,
          child?.version,
          child !== undefined && readFileWatch(child.fileWatch).recorded?.fromArtifactId === params.parentId,
        );
      }
    }
    const now = new Date().toISOString();
    // #206 (I1) — normalize the raw feature tag to a stable slug at the single
    // create choke point (parity with the secret scan below). An empty/
    // unsluggable tag yields undefined → the field is OMITTED from the stored
    // artifact, keeping clean JSON byte-identical to pre-#206.
    const featureId = normalizeFeatureId(params.feature)?.slug;
    const presentedBy =
      typeof params.presentedBy === "string" && params.presentedBy.trim()
        ? params.presentedBy.trim().slice(0, 80)
        : undefined;
    // #572 slice A — the brief pin, shape-checked (never capped or rewritten:
    // the tool normalized it once). A non-BriefRef value from a passthrough
    // wire body is dropped rather than persisted.
    const briefRef = params.briefRef !== undefined ? BriefRefSchema.safeParse(params.briefRef) : undefined;
    // #162 — the store scans AUTHORITATIVELY, mirroring addComment. Pre-#162
    // the tool handlers pre-scanned and passed `secretWarnings` in, and this
    // method trusted the param — so a bearer-authed caller POSTing straight to
    // /api/internal/.../artifacts with a secret in `content` and no warnings
    // persisted unwarned (and could equally forge warnings onto clean
    // content). Now every create path — present_* handlers, revise_artifact's
    // supersede, the demo script, direct internal-route POSTs — converges on
    // this one scan; anything a caller claims (still possible via the
    // internal route's .passthrough() body) is ignored and recomputed.
    // Handlers that broadcast `secret_warning` read the result back off the
    // returned artifact, so there is exactly ONE scan per artifact.
    const secretWarnings = scanContentForSecrets(params.content);
    const artifact: Artifact = {
      id: params.id,
      sessionId: this.sessionId,
      type: params.type,
      version: params.version ?? 1,
      parentId: params.parentId ?? null,
      title: params.title,
      status: "draft",
      content: params.content,
      agentReasoning: params.agentReasoning ?? null,
      relatedArtifactIds: params.relatedArtifactIds,
      // V4/#158 — persist scanner matches ONLY when present so the stored
      // JSON for clean artifacts stays byte-identical to before.
      ...(secretWarnings.length > 0 ? { secretWarnings } : {}),
      // #206 (I1) — same omit-when-empty discipline for the feature tag.
      ...(featureId ? { featureId } : {}),
      // #533 — the presenter label, same omit-when-empty discipline.
      ...(presentedBy ? { presentedBy } : {}),
      // #572 slice A — same omit-when-absent discipline.
      ...(briefRef?.success ? { briefRef: structuredClone(briefRef.data) } : {}),
      createdAt: now,
      updatedAt: now,
    };
    this.artifacts.push(artifact);
    if (params.type === "code_change") this.touchCodeChangeMarker(now);
    this.writeCodeCheckpoints(artifact);
    // #176 — a revise (supersede) mints this v2 with parentId set; the parent's
    // render-failure records now describe a version the human no longer sees, so
    // clear them. The re-presented diagram will report afresh if it's still broken.
    if (params.parentId) this.clearRenderFailuresFor(params.parentId);
    this.scheduleFlush();
    return artifact;
  }

  /**
   * #470 — create an artifact admitted under a stance allowance, carrying its
   * operation stamp. Daemon-only: the stamp is attached synchronously after
   * the create, before any flush can run, so child and stamp land in ONE
   * write. createArtifact builds its record field by field, so the ordinary
   * create path (and its passthrough wire body) can never attach a stamp.
   */
  createAdmittedArtifact(params: Parameters<FileStore["createArtifact"]>[0], admission: ArtifactAdmission): Artifact {
    const artifact = this.createArtifact(params);
    artifact.admission = structuredClone(admission);
    return artifact;
  }

  /** #470 — replace an admitted artifact's operation stamp (follow-up
   *  progress, completedAt). No-op for an unknown or unstamped artifact. */
  setArtifactAdmission(artifactId: string, admission: ArtifactAdmission): void {
    this.assertAuthorizationReadable();
    const art = this.artifacts.find((a) => a.id === artifactId);
    if (!art?.admission) return;
    art.admission = structuredClone(admission);
    this.scheduleFlush();
  }

  /** #470 — has a comment with this exact id been recorded (any artifact)? */
  hasComment(commentId: string): boolean {
    return this.comments.some((c) => c.id === commentId);
  }

  /** #470 — is a plan review recorded for this artifact? */
  hasPlanReview(artifactId: string): boolean {
    this.assertAuthorizationReadable();
    return this.planReviews.has(artifactId);
  }

  /**
   * Compatibility hint for older installed checkpoint hooks. Current hooks
   * use file/session receipts and deliberately ignore this global timestamp.
   */
  private touchCodeChangeMarker(at: string): void {
    try {
      // atomic (temp+rename) so a concurrent checkpoint read can't see a torn
      // file; basePath already exists (constructor). Best-effort — never let a
      // marker write break artifact creation.
      writeJsonAtomic(path.join(this.basePath, "last-code-change.json"), { at });
    } catch {
      /* hint only */
    }
  }

  /** Local reminder receipts, separate from the legacy project-wide hint. */
  private checkpointFiles(artifact: Artifact): string[] {
    if (this.isDemoSession || !artifact.content || typeof artifact.content !== "object") return [];
    const content = artifact.content as { filePath?: unknown; files?: { path?: unknown }[]; reviewIntent?: unknown };
    if (content.reviewIntent === "external") return [];
    const files = artifact.type === "code_change" ? [content.filePath]
      : artifact.type === "changeset" && Array.isArray(content.files) ? content.files.map(f => f?.path) : [];
    return [...new Set(files.filter((f): f is string => typeof f === "string" && f.trim().length > 0)
      // #532 — canonical across git worktrees: a worktree path keys on the same
      // repo-relative path in the main checkout, matching the checkpoint hook.
      .map(f => canonicalizeWorktreePath(path.resolve(this.projectRoot, f)).path))];
  }

  private codeCheckpointPath(filePath: string): string {
    return checkpointReceiptPath(this.basePath, this.sessionId, filePath);
  }

  private writeCodeCheckpoints(artifact: Artifact): void {
    const ttlMs = artifact.type === "changeset" ? 10 * 60 * 1000 : 60 * 1000;
    const expiresAt = new Date(Date.parse(artifact.createdAt) + ttlMs).toISOString();
    for (const filePath of this.checkpointFiles(artifact)) {
      try {
        const markerPath = this.codeCheckpointPath(filePath);
        fs.mkdirSync(path.dirname(markerPath), { recursive: true });
        writeJsonAtomic(markerPath, { version: 1, at: artifact.createdAt, expiresAt,
          sessionId: this.sessionId, artifactId: artifact.id, filePath });
      } catch { /* best-effort reminder: absent receipts cause a nag */ }
      this.writePresentationStamp(artifact, filePath);
    }
  }

  /**
   * #788 — the presentation boundary for the checkpoint hook's once-per-file
   * reminder. Unlike the receipt it is never consumed, so a reminder recorded
   * before this presentation resets even if the receipt expires unclaimed. It
   * lives beside (not inside) `code-checkpoints/`, which stays receipt-only.
   */
  private writePresentationStamp(artifact: Artifact, filePath: string): void {
    const stampPath = presentationStampPath(this.basePath, this.sessionId, filePath);
    try {
      fs.mkdirSync(path.dirname(stampPath), { recursive: true });
      writeJsonAtomic(stampPath, { version: 1, at: artifact.createdAt, sessionId: this.sessionId,
        artifactId: artifact.id, filePath });
    } catch {
      // Fail loud: a stale stamp would let an old reminder keep the hook quiet
      // after this review. Removing it changes what the hook saw, so it reminds.
      try { fs.unlinkSync(stampPath); } catch { /* absent or unwritable */ }
      // With no old stamp to remove (a first write failing), what the hook saw
      // is unchanged, so delete the reminder records this presentation should
      // have reset: those whose recorded lineage candidates include this
      // session. A parent presentation still resets a child's record (the
      // child's candidates include the parent); unrelated owners are untouched.
      // Deleting a reminder can only cause one extra reminder, never silence.
      this.clearCheckpointReminders(filePath);
    }
  }

  /**
   * #788 — best-effort, narrow cleanup after a failed presentation stamp. It
   * never recurses, refuses symlinked/junction components under the reminder
   * root, verifies every target resolves inside that root, and unlinks only
   * regular files that parse as reminder records for this file whose lineage
   * includes this session. Never throws; receipts are not touched.
   */
  private clearCheckpointReminders(filePath: string): void {
    try {
      const root = reminderRoot(this.basePath);
      if (!isRealDirectory(root)) return; // absent, or itself a link
      const realRoot = fs.realpathSync(root);
      const inside = (target: string) => {
        const rel = path.relative(realRoot, fs.realpathSync(target));
        return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
      };
      const key = checkpointFileKey(filePath);
      for (const owner of fs.readdirSync(root)) {
        try {
          const fileDir = path.join(root, owner, key);
          if (!isRealDirectory(path.join(root, owner)) || !isRealDirectory(fileDir) || !inside(fileDir)) continue;
          for (const name of fs.readdirSync(fileDir)) {
            if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
            const record = path.join(fileDir, name);
            try {
              if (!fs.lstatSync(record).isFile() || !inside(record)) continue;
              const r: unknown = JSON.parse(fs.readFileSync(record, "utf8"));
              if (!isReminderRecordFor(r, filePath, this.sessionId)) continue;
              fs.unlinkSync(record);
            } catch { /* best-effort: skip this record */ }
          }
        } catch { /* best-effort: skip this owner */ }
      }
    } catch { /* best-effort */ }
  }

  private revokeCodeCheckpoints(artifact: Artifact): void {
    for (const filePath of this.checkpointFiles(artifact)) {
      try {
        const markerPath = this.codeCheckpointPath(filePath);
        const marker = JSON.parse(fs.readFileSync(markerPath, "utf8"));
        // Superseding an older artifact must not erase its successor's receipt.
        if (marker.artifactId === artifact.id) fs.unlinkSync(markerPath);
      } catch { /* already consumed or unavailable */ }
    }
  }

  renameArtifact(artifactId: string, title: string): void {
    this.assertAuthorizationReadable();
    const art = this.artifacts.find((a) => a.id === artifactId);
    if (art) {
      art.title = title;
      art.updatedAt = new Date().toISOString();
      this.scheduleFlush();
    }
  }

  /** G1 (#198c) — stamp the withdrawal reason onto the artifact's content so the
   *  status panel renders "↩ Retracted by agent — <reason>" inline (the reason
   *  also rides an agent comment for thread history). In-content patch, same
   *  mechanism update_plan_progress / changeset review use. No-op on a missing
   *  artifact. */
  setRetractReason(artifactId: string, reason: string): void {
    this.assertAuthorizationReadable();
    const art = this.artifacts.find((a) => a.id === artifactId);
    if (art) {
      (art.content as Record<string, unknown>).retractReason = reason;
      art.updatedAt = new Date().toISOString();
      this.scheduleFlush();
    }
  }

  /** #583 — locked disk+pending predicate, then one synchronous retirement.
   * Atomic files are independent: a failed write retains the delta for retry. */
  retireArtifact(input: RetirementInput): RetirementOutcome {
    this.assertAuthorizationReadable();
    if (this.disposed) throw new Error(`FileStore for session ${this.sessionId} is disposed`);
    if (!input.artifactId || !Number.isInteger(input.expectedVersion) || input.expectedVersion < 1 || !input.reason.trim() ||
      !["withdraw", "revise"].includes(input.door) || !["retract", "obsolete"].includes(input.mode) ||
      (input.door === "withdraw" && input.mode !== "retract")) {
      return { kind: "ineligible", message: "Invalid retirement request." };
    }
    return withSessionFlushLock(path.join(this.sessionDir(), ".flush.lock"), () => {
      // Unlike flushRecords, read even when local state is clean. Do not let
      // salvage/fallback turn damaged feedback or authority into an empty set.
      const read = <T extends { id: string }>(file: string): T[] => {
        const filePath = path.join(this.sessionDir(), file);
        let raw: unknown;
        try { raw = JSON.parse(fs.readFileSync(filePath, "utf8")); }
        catch (error) {
          if (errorCode(error) === "ENOENT" && !this.observedRecordFiles.has(file)) return [];
          throw error;
        }
        if (!Array.isArray(raw) || raw.some((r: unknown) => !r || typeof r !== "object" || typeof (r as { id?: unknown }).id !== "string")) {
          throw new Error(`Unreadable retirement collection: ${file}`);
        }
        this.observedRecordFiles.add(file);
        return raw as T[];
      };
      let persistedArtifact: Artifact | undefined;
      try {
        const disk = read<Artifact>("artifacts.json");
        if (disk.some((a) => !ArtifactSchema.safeParse(a).success) || new Set(disk.map((a) => a.id)).size !== disk.length) throw new Error("Unreadable retirement artifact authority");
        persistedArtifact = disk.find((a) => a.id === input.artifactId);
        this.artifacts = mergeArtifactRecords(JSON.parse(this.recordBaselines["artifacts.json"] ?? "[]") as Artifact[], this.artifacts, disk, (a) => a.id);
      } catch (error) {
        if (error instanceof SessionReviewConflictError) this.reviewConflict = error;
        throw error;
      }
      const artifact = this.artifacts.find((a) => a.id === input.artifactId && a.sessionId === this.sessionId);
      if (!artifact) return { kind: "not_found", message: `No artifact with id ${input.artifactId} in this session.` };
      if (artifact.version !== input.expectedVersion) return { kind: "stale", message: "Artifact version changed; check_feedback before retrying." };
      const reason = input.door === "withdraw" ? "agent_withdraw" : input.mode === "obsolete" ? "agent_obsolete" : "agent_retract";
      const status = input.mode === "obsolete" ? "obsolete" : "retracted";
      const transitionKey = JSON.stringify([artifact.id, artifact.version, reason, input.reason]);
      const history = (artifact as { statusHistory?: Array<{ status: string; at: string; reason?: string }> }).statusHistory ?? [];
      const last = history.at(-1);
      const content = artifact.content as Record<string, unknown> | null;
      const replay = artifact.status === status && last?.status === status && last.reason === reason && content?.retractReason === input.reason;
      // Matching replay precedes expected-status mismatch; never mutate history again.
      if (!replay && artifact.status !== input.expectedStatus) return { kind: "stale", message: "Artifact status changed; check_feedback before retrying." };
      const disarmed = input.door === "revise" && input.mode === "retract" && artifact.type === "research" &&
        (artifact.status === "approved" || (replay && history.at(-2)?.status === "approved")) &&
        this.artifacts.some((a) => a.sessionId === this.sessionId && a.type === "changeset" && (a.content as { reviewIntent?: unknown } | null)?.reviewIntent === "external");
      if (!replay && !(input.door === "withdraw" ? artifact.status === "draft" : artifact.status === "draft" || artifact.status === "reviewing" || disarmed)) {
        return { kind: "ineligible", message: input.door === "withdraw" ? `${artifact.id} is ${artifact.status}, not a draft — withdrawal only applies to your own draft.` : `${artifact.id} is ${artifact.status}, too late to ${input.mode}. Approved findings can be un-armed only in an external PR-review session.` };
      }
      let warning: string | undefined;
      let persistedCommentIds = new Set<string>();
      try {
        const disk = this.validateRetirementComments(read<Comment>("comments.json"));
        persistedCommentIds = new Set(disk.map((c) => c.id));
        this.validateRetirementComments(this.comments);
        this.comments = this.validateRetirementComments(mergeSessionRecords(JSON.parse(this.recordBaselines["comments.json"] ?? "[]") as Comment[], this.comments, disk, (c) => c.id));
        this.retirementFeedbackBlocked = false;
      } catch {
        this.retirementFeedbackBlocked = true;
        if (!disarmed && !replay) return { kind: "feedback_unknown", message: "Feedback could not be read safely; retirement refused. Nothing was acknowledged." };
        warning = "Feedback could not be read safely; the root history marker was not written. Feedback remains owed.";
      }
      if (!disarmed && !replay) {
        const debt = retirementFeedback(this.comments, artifact.id);
        if (debt.unansweredQuestions || debt.openSuggestions || debt.undrainedComments) return debt;
      }
      this.feedbackNotifyHolds++;
      const priorNotify = this.feedbackNotifyPending;
      let committed = false;
      let pendingMarkerId: string | undefined;
      try {
        if (!replay) {
          this.setRetractReason(artifact.id, input.reason);
          this.updateArtifactStatus(artifact.id, status, reason);
        }
        // Artifact reason/status/history are one atomic-file unit. Do not flush
        // unrelated sidecars or recursively acquire the session lock.
        this.artifacts = this.flushRecords("artifacts.json", this.artifacts, (a) => a.id,
          (raw) => FileStore.salvageArray<Artifact>("retirement artifacts", raw, "id"), false, mergeArtifactRecords);
        let marker: Comment | undefined;
        let markerAdded = false;
        if (!warning) {
          const at = (artifact.statusHistory ?? []).at(-1)?.at;
          const markerId = `cmt_retire_${crypto.createHash("sha256").update(JSON.stringify([this.sessionId, artifact.id, artifact.version, input.door, input.mode, at, input.reason])).digest("hex").slice(0, 32)}`;
          marker = this.comments.find((c) => c.id === markerId);
          if (!marker) marker = this.addComment({ id: markerId, artifactId: artifact.id, author: "agent", content: input.door === "withdraw" ? "Withdrawn." : `${disarmed ? "Un-armed" : input.mode === "obsolete" ? "Overcome by new information" : "Retracted"}: ${input.reason}` });
          markerAdded = !persistedCommentIds.has(marker.id) || this.unannouncedRetirements.get(transitionKey) === marker.id;
          if (markerAdded) pendingMarkerId = marker.id;
          // Root only: no parentCommentId, so a lifecycle marker never answers a question.
          if (this.flushComments("retirement comments")) this.setPendingCommentSaveFailure(false);
        }
        const repaired = replay && (persistedArtifact?.status !== status || markerAdded || this.unannouncedRetirements.has(transitionKey));
        this.unannouncedRetirements.delete(transitionKey);
        committed = true;
        return { kind: replay ? "already_retired" : "committed", artifact: this.artifacts.find((a) => a.id === artifact.id)!, marker, disarmed, warning, repaired, markerAdded };
      } catch (error) {
        // Applied delta stays pending, exactly like existing status/flush semantics.
        // Never re-arm an artifact because a later comments write failed.
        if (error instanceof SessionReviewConflictError) this.reviewConflict = error;
        this.unannouncedRetirements.set(transitionKey, pendingMarkerId);
        this.scheduleFlush();
        return { kind: "persist_uncertain", message: "Retirement was applied in memory, but persistence is uncertain. Retry this exact request; do not assume it was undone or post the finding." };
      } finally {
        this.feedbackNotifyPending = priorNotify;
        this.feedbackNotifyHolds--;
        if (committed) this.notifyFeedbackWaiters();
      }
    });
  }

  updateArtifactStatus(
    artifactId: string,
    status: ArtifactStatus,
    reason: StatusTransitionReason = "unspecified",
    options?: { feedbackCommentId?: string; automatic?: boolean },
  ): void {
    // #338 (F1) — refuse on a frozen writer before the verdict flip, the
    // checkpoint revoke, the metrics sample, and the feedback-waiter release.
    // The second half of a revision (parent → superseded) and any later
    // verdict must not land in memory when this store can never persist them.
    this.assertAuthorizationReadable();
    const art = this.artifacts.find((a) => a.id === artifactId);
    if (art) {
      const successor = stalePageVerdictSuccessor(art, this.artifacts, reason);
      if (successor) {
        throw new ParentSupersededError(artifactId, successor.id, successor.version,
          readFileWatch(successor.fileWatch).recorded?.fromArtifactId === artifactId);
      }
      // O3 (#231) — cross-tab last-wins verdict guard (backstop). The HTTP
      // verdict route pre-checks this and returns a 409, but guard it here too
      // so NO path (a future caller, the daemon-internal route) can silently
      // reverse an already-final human verdict: refuse a human verdict flip from
      // one terminal verdict state to a DIFFERENT one (approved↔rejected↔revised).
      // Agent lifecycle transitions (supersede/retract/obsolete/revise/elicit)
      // carry non-human reasons and are never guarded; draft→terminal and
      // same-verdict re-asserts pass through untouched. See verdict-guard.ts.
      if (isCrossTerminalVerdictFlip(art.status, status, reason)) {
        console.error(
          `[deepPairing] refused cross-tab verdict flip on ${artifactId}: ` +
          `${art.status} → ${status} (reason=${reason}). A human verdict is already ` +
          `final; the stale tab keeps its current status. Reopen is not a supported gesture.`,
        );
        return;
      }
      const wasDraft = art.status === "draft";
      const now = new Date().toISOString();
      const fromStatus = art.status;
      art.status = status;
      if (["rejected", "revised", "superseded", "retracted", "obsolete"].includes(status)) {
        try { this.revokeCodeCheckpoints(art); } catch { /* reminder hint only */ }
      }
      art.updatedAt = now;
      // Append to statusHistory so replay can reconstruct the trail faithfully.
      // Lazy-init so older sessions opt into the richer format on first
      // transition — old records keep working via the fallback in timeline.ts.
      const history = art.statusHistory ?? [];
      if (history.length === 0 && art.createdAt) {
        history.push({ status: "draft", at: art.createdAt });
      }
      // U7 — append `reason` so the audit trail records WHO/WHAT caused the
      // transition. A future timeline view shows these tags inline; the
      // daemon log already does, so silent transitions surface immediately.
      const feedbackCommentId = options?.feedbackCommentId;
      const bindFeedback = feedbackCommentId && (
        (art.type === "page" && ((status === "revised" && reason === "ui_revise_button") || (status === "rejected" && reason === "ui_reject_button"))) ||
        (art.type === "decision" && status === "rejected" && reason === "ui_reject_button")
      ) && !this.comments.some((comment) => comment.id === feedbackCommentId) &&
        this.verdictFeedbackReservations(feedbackCommentId).length === 0;
      const event = { status, at: now, reason, ...(bindFeedback ? { feedbackCommentId } : {}),
        ...(options?.automatic !== undefined ? { automatic: options.automatic } : {}) };
      history.push(event);
      art.statusHistory = history;

      // U7 — sentinel alarm. Comments must NEVER drive status. If a caller
      // ever tags a transition `comment_side_effect`, scream loudly so the
      // bug surfaces in dev/test instead of riding to prod.
      if (reason === "comment_side_effect") {
        console.error(
          `[deepPairing] BUG: comment_side_effect transition fired for ` +
          `artifact ${artifactId} (${fromStatus} → ${status}). ` +
          `Comments must never change artifact status.`,
        );
      }

      // FN4 — only count HUMAN reviews. An agent self-superseding/retracting/
      // obsoleting its own still-draft artifact (agent_*), or the demo script,
      // is not a review — counting it inflated avgReviewLatency/reviewsByType
      // with agent-paced, non-human samples.
      const agentDriven = reason.startsWith("agent_") || reason === "demo_script";
      if (wasDraft && status !== "draft" && !agentDriven) {
        // V-fix — flag this HUMAN-driven draft→terminal transition as an
        // UN-reported status change so the next check_feedback can surface
        // it BY ID (the field bug: the agent could only infer a v2-draft
        // approval from an aggregate count moving). Set in the exact same
        // human-review branch as the metrics record; agent-driven
        // (supersede/retract/obsolete) transitions deliberately skip it —
        // the agent caused those, so reporting them back is noise.
        (art as { statusChangeUnreported?: boolean }).statusChangeUnreported = true;
        // F10 (split-state) — the status/history mutation above already
        // happened; a metrics throw here used to 500 the route AFTER the
        // in-memory flip, so the UI rolled back + toasted failure while a
        // LATER flush persisted the phantom approval. Metrics must never
        // block a review verdict.
        try {
          this.recordArtifactReviewed(artifactId);
        } catch (err) {
          console.error(`[deepPairing] metrics recording failed (verdict unaffected): ${err}`);
        }
      }
      this.scheduleFlush();
      this.notifyFeedbackWaiters();
    }
  }

  /** D10 (H2) — patch plan step statuses in place. See store-interface.ts. */
  updatePlanProgress(
    artifactId: string,
    updates: Array<{ stepIndex: number; status: "pending" | "in_progress" | "done" | "skipped"; statusNote?: string }>,
    opts?: { skeletonVisuals?: unknown[]; skeletonReadAt?: number },
  ): Artifact | null {
    this.assertAuthorizationReadable();
    const art = this.artifacts.find((a) => a.id === artifactId);
    if (!art || (art.type !== "plan" && art.type !== "spec")) return null;
    // #569 (#507 S1) — a spec's `tasks[]` track execution exactly like a
    // plan's `steps[]`; stepIndex is the task index.
    const content = art.content as { steps?: Array<Record<string, unknown>>; tasks?: Array<Record<string, unknown>> };
    const items = art.type === "plan" ? content.steps : content.tasks;
    if (!Array.isArray(items)) return null;
    let touched = false;
    for (const u of updates) {
      const step = items[u.stepIndex];
      if (!step) continue; // out-of-range indexes are the caller's bug, not a crash
      step.status = u.status;
      if (u.statusNote !== undefined) step.statusNote = u.statusNote;
      touched = true;
    }
    if (!touched) return null;
    // Skeleton plans (parity PR 3) — progress read from the code. The server's
    // fresh LIVE snapshot (`skelcode-live:` visuals only) replaces the previous
    // live snapshot; the APPROVED `skelcode:` snapshot (what the human
    // reviewed) and the agent's own visuals are never touched (#609 review).
    //   - Live plans only, enforced HERE under the synchronous write (a
    //     supersede landing between the tool's read and this write can't let a
    //     closed version be rewritten): the latest version in its lineage, not
    //     superseded / rejected / retracted / obsolete.
    //   - Atomic per plan: the whole live set is swapped in one assignment, and
    //     only when its read stamp (`skeleton.readAt`) is newer than the stored
    //     one — so of two concurrent progress calls the NEWER disk read wins,
    //     not the later writer. The step updates above always apply.
    if (art.type === "plan" && Array.isArray(opts?.skeletonVisuals) && isLivePlanVersion(art, this.artifacts)) {
      const plan = art.content as { visuals?: unknown[] };
      const current = Array.isArray(plan.visuals) ? plan.visuals : [];
      const incoming = opts.skeletonVisuals.filter((v) => !!v && typeof v === "object" && isSkeletonLiveVisualId((v as { id?: unknown }).id));
      const stampOf = (vs: unknown[]) =>
        vs.reduce<number>((m, v) => {
          const r = (v as { skeleton?: { readAt?: unknown } }).skeleton?.readAt;
          return typeof r === "number" && r > m ? r : m;
        }, -Infinity);
      const stored = current.filter((v) => !!v && typeof v === "object" && isSkeletonLiveVisualId((v as { id?: unknown }).id));
      const readAt = typeof opts.skeletonReadAt === "number" ? opts.skeletonReadAt : stampOf(incoming);
      const newer = stored.length === 0 || readAt > stampOf(stored);
      if (newer) {
        const next = [...current.filter((v) => !(v && typeof v === "object" && isSkeletonLiveVisualId((v as { id?: unknown }).id))), ...incoming];
        if (next.length > 0) plan.visuals = next;
        else delete plan.visuals;
      }
    }
    // #162 — statusNote is free text, and this is the ONLY path that mutates
    // artifact content after creation (revise/supersede creates a NEW
    // artifact; renameArtifact touches the title; updateArtifactStatus is
    // status-only). A secret pasted into a note must trip the same
    // authoritative scan createArtifact runs. Recompute-and-replace over the
    // whole content: deterministic, so unchanged fields keep their warnings
    // and a cleaned note honestly clears its own. Key stays OMITTED (never an
    // empty array) so clean stored JSON is unchanged.
    const secretWarnings = scanContentForSecrets(art.content);
    if (secretWarnings.length > 0) {
      art.secretWarnings = secretWarnings;
    } else {
      delete art.secretWarnings;
    }
    art.updatedAt = new Date().toISOString();
    this.scheduleFlush();
    return art;
  }

  /** #171 — mark ONE file of a changeset reviewed/skipped, in place. See
   *  store-interface.ts. Human-driven review PROGRESS (not a decision record):
   *  it lives on the artifact content so it rides getArtifacts()/check_feedback
   *  and the WS full-artifact patch — the same in-content pattern
   *  updatePlanProgress uses. Reversible: passing `null` clears the file's
   *  state (e.g. un-checking "File looks right"). */
  setChangesetFileReview(
    artifactId: string,
    filePath: string,
    state: "reviewed" | "needs_changes" | "skipped" | null,
    reason?: string,
  ): Artifact | null {
    this.assertAuthorizationReadable();
    const art = this.artifacts.find((a) => a.id === artifactId);
    if (!art || art.type !== "changeset") return null;
    const content = art.content as {
      files?: Array<{ path?: string }>;
      reviewState?: Record<string, "reviewed" | "needs_changes" | "skipped">;
      reviewReasons?: Record<string, string>;
    };
    // Only accept a path that's actually part of the changeset — a review flag
    // for a phantom file is the caller's bug, not something to persist.
    if (!Array.isArray(content.files) || !content.files.some((f) => f.path === filePath)) return null;
    const reviewState = content.reviewState ?? {};
    const reviewReasons = content.reviewReasons ?? {};
    if (state === null) {
      delete reviewState[filePath];
      delete reviewReasons[filePath];
    } else {
      reviewState[filePath] = state;
      // #175 — a reason belongs only to a needs_changes flag; any other
      // disposition clears a stale reason so it can't leak into a later send-back.
      if (state === "needs_changes" && reason && reason.trim()) {
        reviewReasons[filePath] = reason.trim();
      } else {
        delete reviewReasons[filePath];
      }
    }
    content.reviewState = reviewState;
    content.reviewReasons = reviewReasons;
    art.updatedAt = new Date().toISOString();
    this.scheduleFlush();
    return art;
  }

  getArtifacts(): Artifact[] {
    this.assertAuthorizationReadable();
    return this.artifacts;
  }

  // --- Comments ---

  /**
   * U0.1 — server-side dedupe window. Field bug: a single comment posted
   * ~13 times in a row because the client's `if (sending) return` guard read
   * stale React state during rapid Enter presses, and there was no
   * server-side gate. Two duplicates within DEDUPE_WINDOW_MS for the same
   * (artifact, author, content, parent) tuple collapse to one — we return
   * the original comment so the caller's optimistic UI still gets a record.
   *
   * 5 seconds is the sweet spot: catches every rapid-fire mode I've seen
   * (double-Enter, retry-on-timeout, websocket loop), short enough that a
   * user genuinely posting the same content twice on purpose isn't blocked
   * (wait 6s and try again).
   */
  private static readonly DEDUPE_WINDOW_MS = 5000;

  /**
   * F3 — the dedupe must distinguish comments anchored to DIFFERENT parts of
   * the same artifact. Pre-F3 the key was only (author, artifactId, content,
   * parent), so two terse same-content comments ("why?", "fix this") posted on
   * different lines / findings / steps / visuals within the 5s window silently
   * collapsed to one — real human input lost (and not even broadcast). Fold the
   * target's discriminating fields into the key. artifactId is compared
   * separately, so it's excluded here.
   */
  private static targetKey(target: Record<string, unknown> | undefined): string {
    const t = target ?? {};
    // Every anchor field in CommentTargetSchema (comment.ts) except artifactId,
    // which is compared separately. Listing them all — including ones the UI
    // doesn't construct today (lineNumber) — guarantees no two distinct anchors
    // ever collapse. `?? ""` (nullish, not ||) so index 0 stays distinct.
    return [
      "lineNumber", "lineStart", "lineEnd", "filePath",
      "findingIndex", "evidenceIndex", "stepIndex", "alternativeIndex",
      "optionId", "sectionId", "visualId",
      // D8 review — added with the schema fields; without them two
      // same-content answers ("yes") on DIFFERENT open questions inside the
      // dedupe window collapsed into one (the exact F3 class this key exists
      // to prevent).
      "requirementId", "questionIndex",
    ].map((f) => `${f}=${t[f] ?? ""}`).join("|")
      // #140 — two same-text comments on DIFFERENT regions of the same visualId
      // must NOT collapse. Key off the region's labels (the stable anchor; ids
      // are render-unique). A label-less region falls back to its rounded rect
      // so distinct blank-area drags still stay distinct.
      + `|region=${FileStore.regionKey(t.region)}`
      // #680 slice 2 — two same-text comments on DIFFERENT spots of one page
      // (two cells both saying "why?") must not collapse either.
      + `|html=${FileStore.htmlAnchorKey(t.htmlAnchor)}`;
  }

  private static htmlAnchorKey(anchor: unknown): string {
    if (!anchor || typeof anchor !== "object") return "";
    const a = anchor as { kind?: unknown; locator?: unknown; quote?: unknown; prefix?: unknown; suffix?: unknown };
    return JSON.stringify([a.kind ?? "", a.locator ?? "", a.quote ?? "", a.prefix ?? "", a.suffix ?? ""]);
  }

  private static regionKey(region: unknown): string {
    if (!region || typeof region !== "object") return "";
    const r = region as { x?: number; y?: number; w?: number; h?: number; labels?: unknown };
    const labels = Array.isArray(r.labels)
      ? r.labels.filter((l): l is string => typeof l === "string").map((l) => l.trim().replace(/\s+/g, " ").toLowerCase())
      : [];
    if (labels.length > 0) return [...labels].sort().join(",");
    const round = (n: unknown) => (typeof n === "number" && Number.isFinite(n) ? Math.round(n * 100) : "");
    return `rect:${round(r.x)},${round(r.y)},${round(r.w)},${round(r.h)}`;
  }

  private verdictFeedbackReservations(commentId: string): Artifact[] {
    return this.artifacts.flatMap((artifact) => (artifact.type === "page" || artifact.type === "decision")
      ? (artifact.statusHistory ?? []).filter((entry) => entry.feedbackCommentId === commentId).map(() => artifact)
      : []);
  }

  addComment(params: {
    id: string;
    artifactId: string;
    content: string;
    author: "human" | "agent";
    target?: Record<string, unknown>;
    intent?: "comment" | "question" | "suggestion";
    parentCommentId?: string | null;
    codeReferences?: Array<{ filePath: string; lineStart: number; lineEnd: number; snippet?: string }>;
    suggestion?: CommentSuggestion;
    ruleOut?: CommentRuleOut;
    verdictFeedback?: boolean;
  }): Comment {
    const now = Date.now();
    const parentKey = params.parentCommentId ?? "";
    const newTargetKey = FileStore.targetKey(params.target);
    const targetArtifact = params.artifactId && params.artifactId !== "__session__"
      ? this.artifacts.find((a) => a.id === params.artifactId) : undefined;
    const reservations = this.verdictFeedbackReservations(params.id);
    const owner = reservations[0];
    const linkedVerdictFeedback = reservations.length === 1 && owner?.id === targetArtifact?.id &&
      owner?.sessionId === this.sessionId && params.verdictFeedback === true && params.author === "human" &&
      (params.intent === undefined || params.intent === "comment") && !params.parentCommentId &&
      !params.target?.htmlAnchor && !params.suggestion && !params.ruleOut &&
      !this.comments.some((comment) => comment.id === params.id);
    if (reservations.length && !linkedVerdictFeedback) throw new ReservedVerdictFeedbackIdError();
    // A repeated triage action can reverse an intervening verdict. A text
    // match inside the ordinary comment dedupe window is not a retry ID.
    const findingTriage = params.author === "human" && params.parentCommentId == null &&
      params.target?.sectionId === "verdict" && params.target.findingIndex != null;
    const dupe = !findingTriage && this.comments.find((c) => {
      if (c.author !== params.author) return false;
      if (c.target.artifactId !== params.artifactId) return false;
      if (c.content !== params.content) return false;
      // Only the server-allocated verdict note can satisfy its history link.
      if (linkedVerdictFeedback || c.verdictFeedback) return false;
      if ((c.parentCommentId ?? "") !== parentKey) return false;
      // F3 — only a dupe if it targets the SAME anchor (line/finding/step/etc).
      if (FileStore.targetKey(c.target as Record<string, unknown>) !== newTargetKey) return false;
      // #680 slice 4 review — a page rule-out comment and a plain note never
      // collapse into each other (same text, same spot): the marker is part of
      // the identity, or an explicit rule-out could be absorbed by an earlier
      // unmarked note (stance recorded, pin and agent notice missing). Two
      // rule-outs of the same phrase still dedupe.
      if ((c.ruleOut?.description ?? "") !== (params.ruleOut?.description ?? "")) return false;
      const t = new Date(c.createdAt).getTime();
      return Number.isFinite(t) && now - t < FileStore.DEDUPE_WINDOW_MS;
    });
    if (dupe) {
      // Return the existing comment so the caller's response/broadcast logic
      // still wires the UI to a valid record. The duplicate POST silently
      // resolves to the original — invisible to the user, gold for the field
      // bug we're closing.
      return dupe;
    }

    // #160 — scan the comment body for secret shapes at the single choke-point
    // every comment creator converges on (web POST /api/comments, verdict-
    // feedback comments, agent comments via the daemon's internal route). The
    // scanner's own threat model has named comment bodies since V4, but only
    // artifacts were ever scanned — a key pasted into a comment landed on disk
    // and flowed into agent context (check_feedback) with zero warning.
    // Labels/pattern/line only, NEVER the matched value.
    const secretWarnings = scanForSecrets(params.content);
    const ruleOutParsed = params.ruleOut ? CommentRuleOutSchema.safeParse(params.ruleOut) : null;
    // #187 — STORE-AUTHORITATIVE follow-up flag. A HUMAN comment landing on an
    // already-CLOSED-but-commentable (approved) artifact is a late follow-up on a
    // standing verdict, not review feedback. The store owns the artifact status,
    // so it stamps the flag here (mirroring the #162 secret-scan choke-point) —
    // the client can neither forge it (a tab claiming followUp on a draft) nor
    // suppress it (a tab hiding it on an approved artifact). Only "approved"
    // qualifies (isLateCommentableStatus), so a SEND-BACK/REJECT verdict-feedback
    // comment — posted the instant status flips to revised/rejected — is NEVER
    // mis-stamped. Agent comments are excluded: the lane is about human input.
    // #187 — `verdictFeedback` excludes the ONE trap the status enum can't catch:
    // an APPROVE-WITH-FEEDBACK note (status is ALREADY `approved` when the status
    // handler posts it), which is a review verdict, not a late follow-up. That
    // flag is server-only (the status handler sets it; the public comment route
    // never forwards it and the internal daemon route strips it).
    const isFollowUp =
      params.author === "human" &&
      !params.verdictFeedback &&
      !!targetArtifact &&
      isLateCommentableStatus(targetArtifact.status);
    // #680 slice 4 — store-authoritative: the marker is kept only on a human
    // comment on a page, and only when the stance it names really is in this
    // project's rejection memory as THIS page's rule-out (origin page_rule_out,
    // sourceArtifactId = this page), so no writer (the internal comment route
    // is passthrough) can label a plain comment as a recorded stance.
    const ruleOut =
      ruleOutParsed?.success &&
      params.author === "human" &&
      targetArtifact?.type === "page" &&
      this.normalizeRejectedApproaches(this.readPreferences().rejectedApproaches ?? [])
        .some((r) =>
          r.description === ruleOutParsed.data.description &&
          r.origin === "page_rule_out" &&
          r.sourceArtifactId === params.artifactId)
        ? ruleOutParsed.data
        : undefined;
    const comment: Comment = {
      id: params.id,
      sessionId: this.sessionId,
      // #609 review LOW — the browser-supplied skeleton anchor is capped and
      // shape-checked here, the single choke point every comment converges on.
      // #680 slice 2 — same choke point for a page anchor: a valid htmlAnchor
      // is kept in its parsed (capped, unknown-keys-dropped) form, an invalid
      // one is dropped, never persisted.
      // Page-only: an htmlAnchor names a spot inside a `page` artifact's HTML,
      // so it is stripped from a comment on any other artifact (or the session).
      // The validated owner is stamped LAST, so a conflicting
      // `target.artifactId` can never override the id the store checked.
      target: { ...pageOnlyHtmlAnchor(sanitizeHtmlAnchor(sanitizeSkeletonAnchor(params.target)), targetArtifact?.type), artifactId: params.artifactId },
      parentCommentId: params.parentCommentId ?? null,
      author: params.author,
      content: params.content,
      intent: params.intent,
      // #160 — spread so the field is simply absent on clean comments
      // (back-compat: stored JSON for clean comments stays byte-identical).
      ...(secretWarnings.length > 0 ? { secretWarnings } : {}),
      // FN1 — persist attached code evidence (answer_question). Spread so the
      // field is simply absent when there's none (back-compat with stored data).
      ...(params.codeReferences && params.codeReferences.length > 0
        ? { codeReferences: params.codeReferences }
        : {}),
      // #172 — persist the first-class suggested edit. Spread so a plain comment
      // stays byte-identical on disk.
      ...(params.suggestion ? { suggestion: params.suggestion } : {}),
      // #680 slice 4 — the rule-out marker, server-set; dropped when malformed or
      // when the comment isn't a human comment on a page.
      ...(ruleOut ? { ruleOut } : {}),
      ...(linkedVerdictFeedback ? { verdictFeedback: true as const } : {}),
      ...(findingTriage ? { findingTriageVersion: 1 as const } : {}),
      // #187 — spread so a normal draft-review comment is byte-identical on disk.
      ...(isFollowUp ? { followUp: true } : {}),
      answeredByCommentId: null,
      acknowledged: params.author === "agent",
      createdAt: new Date(now).toISOString(),
    };
    if (findingTriage && !this.isDemoSession) {
      this.assertWritable();
      if (this.disposed) throw new Error(`FileStore for session ${this.sessionId} is disposed`);
      // A separate CLI can post immediately after the UI receives this
      // response. Commit before returning or waking observers. Keep unrelated
      // pending comments and concurrent writers via the existing locked merge.
      const save = () => {
        const { merged, baseline, filePath, diskBytes, damagedBytes } = this.readDurableComments(true, MergeableCommentFields);
        if (merged.some((c) => c.id === comment.id)) {
          throw new Error("Finding verdict ID already exists. Refresh before trying again.");
        }
        if (damagedBytes !== undefined) this.preserveDamagedComments(filePath, damagedBytes);
        // Missing history must stop *posting*, never the person's next vote.
        // Carry any shortfall forward. Leave a malformed marker untouched so
        // it continues to block posting even after a restart.
        const floor = this.readFindingTriageFloor();
        if (floor === null) {
          this.writeDurableComments([...merged, comment], filePath, diskBytes);
          return;
        }
        // A warm writer can also know about legacy votes with no marker.
        // Preserve evidence of their absence without resurrecting deleted rows.
        const knownIds = new Set(this.observedFindingVerdicts.keys());
        for (const rows of [baseline, merged]) {
          for (const row of rows) if (isFindingTriage(row)) knownIds.add(row.id);
        }
        const count = Math.max(floor, knownIds.size);
        // Reserve the lower bound first. The atomic comments rename is the
        // commit point: no fallible sidecar write after the vote goes live.
        // A crash in between (or a failed rollback) blocks posting until
        // reconciled, rather than treating the missing verdict as permission.
        const floorPath = path.join(this.sessionDir(), "finding-verdict-count.json");
        writeJsonAtomic(floorPath, count + 1);
        try {
          this.writeDurableComments([...merged, comment], filePath, diskBytes);
        } catch (error) {
          writeJsonAtomic(floorPath, count);
          throw error;
        }
      };
      let committed = false;
      try {
        withSessionFlushLock(path.join(this.sessionDir(), ".flush.lock"), () => {
          save();
          committed = true;
        });
      } catch (error) {
        if (!committed) throw error;
        // The vote is already on disk. Returning a failed save would roll
        // back the chip and invite a duplicate retry. Leave the lock alone:
        // later writes must still establish ownership in the normal way.
        console.error("[deepPairing] Finding verdict saved, but the session lock could not be released. " +
          "Restart deepPairing if later changes to this session fail to save.", errorCode(error));
      }
    } else {
      this.comments.push(comment);
      this.scheduleFlush();
    }
    if (params.author === "human") this.notifyFeedbackWaiters();
    return comment;
  }

  getCommentsForArtifact(artifactId: string): Comment[] {
    return this.comments.filter((c) => c.target.artifactId === artifactId);
  }

  /** #192 — ALL comments, in-memory (no disk read). Mirrors getArtifacts() so the
   *  daemon's per-poll unanswered-question count can avoid getFullState()'s
   *  preferences.json re-read (the PP4 anti-pattern the pendingCount path
   *  deliberately dodges). */
  getComments(): Comment[] {
    return this.comments;
  }

  getUnacknowledgedComments(): Comment[] {
    return this.comments.filter((c) => !c.acknowledged).map((c) => ({ ...c }));
  }

  // The daemon observes a pickup only when an acknowledgement actually lands.
  // Report it once per batch, after any guarded write has succeeded.
  acknowledgeComments(ids: string[], delivered?: CommentResolutionSnapshot[], onPickup?: () => void): void {
    let pickedUp = false;
    if (delivered !== undefined) {
      const selected = new Set(ids);
      const snapshots = new Map(delivered.map((snapshot) => [snapshot.id, snapshot]));
      this.updateDurableComments((comments) => {
        for (const comment of comments) {
          const snapshot = snapshots.get(comment.id);
          if (!snapshot || !selected.has(comment.id) || snapshot.resolvedAt !== comment.humanResolvedAt ||
              snapshot.token !== comment.humanResolutionToken) continue;
          const count = Array.isArray(comment.reanchors) ? comment.reanchors.length : 0;
          // #727 — a snapshot without the field comes from an older client:
          // no re-anchor check (its ack lands, as it did before).
          if (snapshot.reanchors === undefined || snapshot.reanchors === count) {
            if (!comment.acknowledged) pickedUp = true;
            comment.acknowledged = true;
            if (count > 0) comment.reanchorsSeen = count;
            continue;
          }
          // #727 — the comment was delivered at `snapshot.reanchors`, then
          // moved before this ack settled: it stays queued, and the moves the
          // agent hasn't seen are marked as re-queued (it did read it).
          const seen = Math.max(0, Math.min(snapshot.reanchors, count));
          comment.reanchors = comment.reanchors!.map((entry, i) => (i >= seen ? { ...entry, requeued: true as const } : entry));
          if (seen > 0) comment.reanchorsSeen = seen;
        }
      });
      if (pickedUp) onPickup?.();
      return;
    }
    for (const c of this.comments) {
      if (!ids.includes(c.id)) continue;
      if (!c.acknowledged) pickedUp = true;
      c.acknowledged = true;
      const count = Array.isArray(c.reanchors) ? c.reanchors.length : 0;
      if (count > 0) c.reanchorsSeen = count;
    }
    this.scheduleFlush();
    if (pickedUp) onPickup?.();
  }

  /** Run guarded settlement against the latest comment state under the same lock
   * as other writers, and expose the update only after its atomic disk write. */
  private updateDurableComments<T>(update: (comments: Comment[]) => T): T {
    return this.updateDurableCommentsIf((comments) => ({ result: update(comments), write: true }));
  }

  /** As updateDurableComments, but writes only when `update` says so (#727:
   *  a refused re-anchor writes nothing, not even other buffered rows). */
  private updateDurableCommentsIf<T>(update: (comments: Comment[]) => { result: T; write: boolean }): T {
    if (this.disposed) throw new Error(`FileStore for session ${this.sessionId} is disposed`);
    return withSessionFlushLock(path.join(this.sessionDir(), ".flush.lock"), () => {
      const { merged, filePath, diskBytes } = this.readDurableComments(true, DeliveryCommentFields);
      const comments = merged.map((comment) => ({ ...comment }));
      const { result, write } = update(comments);
      if (write) this.writeDurableComments(comments, filePath, diskBytes, { clearRetirementBlock: false });
      return result;
    });
  }

  /** #727 — caller holds the session flush lock. This session's artifacts as
   *  durable on disk, plus any this store holds that are not flushed yet. */
  private readArtifactsUnderLock(): Artifact[] {
    let disk: Artifact[] = [];
    try {
      const raw: unknown = JSON.parse(fs.readFileSync(path.join(this.sessionDir(), "artifacts.json"), "utf8"));
      if (!Array.isArray(raw)) throw new Error("Unreadable page artifact history.");
      disk = raw.filter((a) => ArtifactSchema.safeParse(a).success) as Artifact[];
    } catch (error) {
      if (errorCode(error) !== "ENOENT") throw error;
    }
    const byId = new Map(disk.map((a) => [a.id, a]));
    for (const a of this.artifacts) if (!byId.has(a.id)) byId.set(a.id, a);
    return [...byId.values()];
  }

  /** Caller holds the session flush lock. Validate raw input before merging. */
  private readDurablePageRevisionFeedback(
    parentId: string,
    proof: PageRevisionFeedbackProof,
    allowBuffered: boolean,
  ) {
    const artifacts: unknown = JSON.parse(fs.readFileSync(path.join(this.sessionDir(), "artifacts.json"), "utf8"));
    if (!Array.isArray(artifacts) || artifacts.some((a) => !ArtifactSchema.safeParse(a).success)) {
      throw new Error("Unreadable page revision artifact history.");
    }
    const { disk, local, baseline, merged, filePath, diskBytes } = this.readDurableComments(allowBuffered, DeliveryCommentFields);
    // Only genuinely new buffered rows may supplement disk. A previously
    // persisted row that disappeared or changed must fail both checks.
    const observed = new Set([...baseline, ...disk].map((c) => c.id));
    const comparable = allowBuffered ? [...disk, ...local.filter((c) => !observed.has(c.id))] : disk;
    const current = provePageRevisionFeedback(artifacts as Artifact[], comparable, this.sessionId, parentId, proof.commentIds, merged);
    if (current?.digest !== proof.digest) throw new PageRevisionFeedbackConflictError("Page revision feedback no longer matches its receipt.");
    return { artifacts: artifacts as Artifact[], merged, filePath, diskBytes, current };
  }

  private readDurableComments(allowBuffered: boolean, fields: z.ZodTypeAny = RetirementCommentFields) {
    const forFindingWrite = fields === MergeableCommentFields;
    const file = "comments.json";
    const filePath = path.join(this.sessionDir(), file);
    let diskBytes: string | undefined;
    try { diskBytes = fs.readFileSync(filePath, "utf8"); }
    catch (error) {
      if (forFindingWrite && this.damagedCommentsAtLoad && errorCode(error) === "ENOENT") {
        throw new Error("Comment history changed or became unreadable since opening. Reopen the session before saving.");
      }
      // Only the triage writer reserves the missing votes in its durable
      // lower bound. No other caller can continue after observed file loss.
      if (errorCode(error) !== "ENOENT" || !allowBuffered || (this.observedRecordFiles.has(file) && !forFindingWrite)) throw error;
    }
    const knownDamage = diskBytes !== undefined && diskBytes === this.damagedCommentsAtLoad?.toString("utf8");
    const canRecover = forFindingWrite && knownDamage && !this.retirementFeedbackBlocked;
    const validate = (read: () => unknown) => {
      let raw: unknown;
      try { return this.validateRetirementComments(raw = read(), fields); }
      catch (error) {
        // The strict operation still fails. A delivery ACK or posting check
        // can race the first note's timer, so leave cold recovery available
        // for the exact damaged file opened by this writer. Changed damage
        // or ambiguous local edits still require reconciliation.
        if (!knownDamage && !this.isMergeable(raw)) this.retirementFeedbackBlocked = true;
        throw error;
      }
    };
    let recovering = false;
    const disk = validate(() => {
      let raw: unknown;
      try { raw = JSON.parse(diskBytes ?? "[]"); }
      catch (error) {
        if (!canRecover || !(error instanceof SyntaxError)) throw error;
        recovering = true;
        return []; // Unparseable bytes stay in the backup; there are no parsed rows to keep.
      }
      if (canRecover && Array.isArray(raw) && hasCommentIdentityDamage(raw)) {
        const recovered = this.recoverCommentIds(raw);
        if (recovered.length === raw.length) {
          recovering = true;
          return recovered;
        }
      }
      return raw;
    });
    const before = this.recordBaselines[file] ?? "[]";
    const baseline = JSON.parse(before) as Comment[];
    const local = recovering ? this.comments : validate(() => this.comments);
    // Only append genuinely new comments during recovery. A local change to a
    // damaged row cannot safely be matched after its id has been replaced.
    if (recovering && JSON.stringify(local.slice(0, baseline.length)) !== before) {
      throw new Error("Cannot recover damaged comment history over pending changes to earlier comments.");
    }
    const merged = this.validateRetirementComments(recovering
      ? [...disk, ...local.slice(baseline.length)]
      : mergeSessionRecords(baseline, local, disk, (c) => c.id), fields);
    return { disk, local, baseline, merged, filePath, diskBytes, damagedBytes: recovering ? diskBytes : undefined };
  }

  /** Validate the bound selection under the same lock used by disk writers. */
  preparePageRevisionFeedback<T>(parentId: string, proof: PageRevisionFeedbackProof, create: (parent: Artifact) => T): T {
    this.assertAuthorizationReadable();
    return withSessionFlushLock(path.join(this.sessionDir(), ".flush.lock"), () => {
      const { artifacts, merged, filePath, diskBytes, current } = this.readDurablePageRevisionFeedback(parentId, proof, true);
      const counts = new Map(merged.map((comment) => [comment.id, comment.reanchors?.length ?? 0]));
      if (proof.commentIds.some((id, i) => {
        const expected = proof.reanchorCounts?.[i] ?? 0;
        return (current.reanchorCounts?.[i] ?? 0) !== expected || counts.get(id) !== expected;
      })) {
        throw new PageRevisionFeedbackConflictError("The selected page feedback moved during review. Read it before retrying the revision.");
      }
      const parent = artifacts.find((artifact) => artifact.id === parentId);
      if (!parent || artifacts.some((artifact) => artifact.parentId === parentId)) {
        throw new PageRevisionFeedbackConflictError("Page revision predecessor already has a durable successor.");
      }
      // Persist any buffered input before the artifact lane can commit the
      // successor. This is the verified selection with its original ACK bits.
      this.writeDurableComments(merged, filePath, diskBytes);
      return create(parent);
    });
  }

  private writeDurableComments(comments: Comment[], filePath: string, diskBytes: string | undefined, { clearRetirementBlock = true } = {}): void {
    const bytes = JSON.stringify(comments, null, 2);
    if (bytes !== diskBytes) writeStringAtomic(filePath, bytes);
    this.comments = comments;
    this.recordBaselines["comments.json"] = JSON.stringify(comments);
    this.damagedCommentsAtLoad = undefined;
    this.observedRecordFiles.add("comments.json");
    delete this.backedUpCorruption[filePath];
    if (clearRetirementBlock) this.retirementFeedbackBlocked = false;
    this.setPendingCommentSaveFailure(false);
  }

  /** Keep the warm read unchanged until the exact acknowledgement is durable. */
  acknowledgePageRevisionFeedback(
    parentId: string,
    proof: PageRevisionFeedbackProof,
    verifyRevision: (artifacts: readonly Artifact[]) => void,
  ): Comment[] {
    this.assertAuthorizationReadable();
    if (this.disposed) throw new Error(`FileStore for session ${this.sessionId} is disposed`);
    return withSessionFlushLock(path.join(this.sessionDir(), ".flush.lock"), () => {
      const { artifacts, merged, filePath, diskBytes } = this.readDurablePageRevisionFeedback(parentId, proof, false);
      verifyRevision(artifacts);
      const selected = new Map(proof.commentIds.map((id, i) => [id, proof.reanchorCounts?.[i] ?? 0]));
      const acknowledged: Comment[] = [];
      // #714 gap 7 — also record WHICH revision addressed each comment, so the
      // companion can say "Addressed in vN" rather than the drain's "seen".
      // verifyRevision proved exactly one durable successor.
      const successor = artifacts.find((artifact) => artifact.parentId === parentId);
      const addressedIn = successor
        ? { artifactId: successor.id, version: successor.version, ...(successor.createdAt ? { at: successor.createdAt } : {}) }
        : undefined;
      const updated = merged.map((comment) => {
        const count = comment.reanchors?.length ?? 0;
        // An older receipt cannot consume a move made after it selected this
        // comment. Legacy receipts could only have observed the original pin.
        if (selected.get(comment.id) !== count) return comment;
        // Keep the NEWEST addressing revision: a later revision that explicitly
        // re-addresses a reopened thread advances the stamp, while a same-receipt
        // retry (equal version) or recovery of an older receipt never rolls it back.
        // Page lineage versions are strictly increasing, so version order is lineage order.
        const advances = addressedIn && (!comment.addressedIn || addressedIn.version > comment.addressedIn.version);
        const row = {
          ...comment, acknowledged: true,
          ...(advances && { addressedIn }),
          ...(count > 0 && { reanchorsSeen: count }),
        };
        acknowledged.push(row);
        return row;
      });
      this.writeDurableComments(updated, filePath, diskBytes);
      return acknowledged;
    });
  }

  getComment(commentId: string): Comment | undefined {
    return this.comments.find((c) => c.id === commentId);
  }

  /**
   * #172 — patch a comment's suggestion state machine. Records the ledger
   * side-effects when — and only when — a suggestion first gets an
   * `appliedInVersion` stamp:
   *
   *   - APPLIED (verbatim/extension of the HUMAN's edit, no counter) + a genuine
   *     "why" note → the why becomes an approved pattern (a durable preference).
   *   - INSISTED (the human overrode the agent's counter) → the override is
   *     recorded regardless of a note, using the human's reason when present.
   *   - APPLIED with a `counter` present (the human took the AGENT's counter) →
   *     nothing recorded: the human's original edit did not win.
   *
   * All ledger writes go through recordApprovedPattern, which already honors
   * demo-session isolation (#193, in-memory only) and the global-ledger publish
   * gate — so a demo run stays in-memory and no global write happens beyond what
   * the existing gate allows.
   */
  updateCommentSuggestion(commentId: string, update: import("./store-interface.js").SuggestionUpdate): Comment | undefined {
    const comment = this.comments.find((c) => c.id === commentId);
    if (!comment?.suggestion) return undefined;
    const prev = comment.suggestion;
    const prevAppliedVersion = prev.appliedInVersion;

    const next: CommentSuggestion = {
      ...prev,
      ...(update.state !== undefined ? { state: update.state } : {}),
      ...(update.appliedInVersion !== undefined ? { appliedInVersion: update.appliedInVersion } : {}),
      ...(update.counter !== undefined ? { counter: update.counter } : {}),
    };
    comment.suggestion = next;

    // A human take-counter / insist re-queues the comment so the agent's next
    // check_feedback poll picks up the new obligation.
    if (update.resetAcknowledged) {
      comment.acknowledged = false;
      this.notifyFeedbackWaiters();
    }

    // Ledger: fire once, at the moment the edit first ships in a version.
    const newlyApplied = next.appliedInVersion != null && prevAppliedVersion == null;
    if (newlyApplied) {
      // A genuine "why" is any content that isn't the auto-generated summary the
      // composer falls back to when the note is left blank.
      const summary = suggestionSummary(comment.target.filePath, next.lineStart, next.lineEnd);
      const why = comment.content.trim();
      const hasWhy = why.length > 0 && why !== summary;

      if (next.state === "insisted") {
        // The human overrode the agent's counter — record the override with
        // their reason (the why note), or a generic override line when blank.
        this.recordApprovedPattern({
          description: hasWhy
            ? why
            : `Human insisted on their exact edit at ${summary.replace(/^Suggested edit to /, "")}`,
        });
      } else if (!next.counter && hasWhy) {
        // The human's own edit was applied (verbatim or with extension) and they
        // told us why → a durable preference.
        this.recordApprovedPattern({ description: why });
      }
      // else: took-the-counter (counter present) or no why → this-edit-only, no
      // ledger entry.
    }

    this.scheduleFlush();
    return comment;
  }

  // --- Status changes (V-fix) ---

  /**
   * V-fix — artifacts whose HUMAN-driven draft→terminal transition
   * (approved / rejected / changes_requested) check_feedback has not yet
   * reported. Mirrors getUnacknowledgedComments / getResolvedDecisions:
   * the caller reports them once, then acknowledgeStatusChanges drains the
   * flag. Agent-driven transitions never set the flag, so they never
   * appear here. Old artifacts lacking the field simply don't match.
   */
  getUnacknowledgedStatusChanges(): Artifact[] {
    this.assertAuthorizationReadable();
    return this.artifacts.filter(
      (a) => (a as { statusChangeUnreported?: boolean }).statusChangeUnreported === true,
    );
  }

  /**
   * V-fix — clear the un-reported flag for the given artifact ids after
   * check_feedback has surfaced them once. Mirrors acknowledgeComments /
   * acknowledgeDecisions exactly (same loop + same debounced flush).
   */
  acknowledgeStatusChanges(ids: string[], onPickup?: () => void): void {
    // #338 (P2) — the flag lives on the artifact record, a frozen lane: an
    // acknowledgement this writer can never persist must refuse up front, or
    // the route returns 200 while disk keeps reporting the notice.
    this.assertAuthorizationReadable();
    let pickedUp = false;
    for (const a of this.artifacts) {
      if (ids.includes(a.id)) {
        const notice = a as { statusChangeUnreported?: boolean };
        if (notice.statusChangeUnreported === true) pickedUp = true;
        notice.statusChangeUnreported = false;
      }
    }
    this.scheduleFlush();
    if (pickedUp) onPickup?.();
  }

  /**
   * #680 slice 3 — set (or clear, with `undefined`) one of a page artifact's
   * file-watch notices (see PageFileWatchSchema). Written only by the daemon's
   * page watch. Unknown ids are a no-op.
   */
  setPageFileWatch(artifactId: string, key: "recorded" | "refused", notice: PageFileWatchRecorded | PageFileWatchRefused | undefined): void {
    this.assertAuthorizationReadable();
    const art = this.artifacts.find((a) => a.id === artifactId);
    if (!art) return;
    const current = readFileWatch(art.fileWatch);
    const next: PageFileWatch = { ...current };
    if (notice === undefined) delete next[key];
    else (next as Record<string, unknown>)[key] = structuredClone(notice);
    if (next.recorded === undefined && next.refused === undefined) delete (art as { fileWatch?: unknown }).fileWatch;
    else art.fileWatch = next;
    this.scheduleFlush();
    if (key === "refused" && notice !== undefined && !notice.delivered) this.notifyFeedbackWaiters();
  }

  /**
   * #680 slice 3 — check_feedback reported these artifacts' file-watch notices:
   * mark each undelivered one delivered (mirrors acknowledgeStatusChanges).
   */
  acknowledgeFileWatchNotices(refs: FileWatchNoticeRef[]): void {
    this.assertAuthorizationReadable();
    // Review P3-4 — only the exact notice a ref names (its `at`, and a
    // refusal's digest) is marked delivered; a newer one stays undelivered.
    for (const r of refs) {
      const a = this.artifacts.find((x) => x.id === r?.artifactId);
      if (!a || a.fileWatch === undefined) continue;
      const fw = readFileWatch(a.fileWatch);
      if (fw.recorded && !fw.recorded.delivered && r.recordedAt !== undefined && fw.recorded.at === r.recordedAt) {
        fw.recorded = { ...fw.recorded, delivered: true };
      }
      if (fw.refused && !fw.refused.delivered && r.refusedAt !== undefined && fw.refused.at === r.refusedAt && fw.refused.digest === r.refusedDigest) {
        fw.refused = { ...fw.refused, delivered: true };
      }
      a.fileWatch = fw;
    }
    this.scheduleFlush();
  }

  // --- Render failures (#176, Option A) ---

  /**
   * #176 — record a client-reported Mermaid render failure, upserting by
   * (artifactId, visualId). The browser dedupes per MOUNT, but that ref is
   * per-component-instance, so a remount (scroll a still-broken diagram out of
   * view and back, a virtualized-list recycle) spawns a fresh instance that
   * re-POSTs the SAME error. The store is the only place that can dedupe across
   * remounts: re-arm for check_feedback ONLY when this is a genuinely-new
   * failure — the record didn't exist, was still pending (unacknowledged), or
   * the error CHANGED. A re-report of an ALREADY-acknowledged, UNCHANGED error
   * leaves the record acknowledged (just refreshes `at`) so the agent isn't
   * re-notified about a diagram it already heard was broken.
   *
   * AUTHORITATIVE secret scan (mirrors createArtifact's #162 scan): a mermaid
   * PARSER error commonly echoes the offending source line — which can carry a
   * node-label secret — and a title is agent-authored text. Either that trips
   * the scanner is REDACTED before it's stored (and thus before it can reach
   * the agent via check_feedback). The scanner is a detector, not a surgical
   * redactor, so on any hit we drop the whole field to a safe placeholder — the
   * agent still learns WHICH visual broke, just not the sensitive detail.
   *
   * Redaction is BEST-EFFORT on the same precision-over-recall `scanForSecrets`
   * (~14 vendor-prefixed shapes) that guards artifact content: a non-prefixed
   * secret echoed in an error (a `postgres://` URL, a bare high-entropy token)
   * is NOT caught here. The PRIMARY mitigations live upstream — the client
   * sends only the error's FIRST line (mermaid's `Parse error on line N:`), so
   * the echoed source excerpt on the following lines is dropped, and the wire
   * never carries full source. Broadening the scanner is a separate repo-wide
   * decision, deliberately out of scope.
   */
  recordRenderFailure(params: { artifactId: string; visualId: string; error: string; title?: string }): void {
    if (params.visualId === PAGE_RENDER_ISSUES_VISUAL_ID) {
      this.recordPageRenderIssues(params);
      return;
    }
    const safeError = scanForSecrets(params.error).length > 0
      ? "[render error withheld — a secret-shaped value was detected in it]"
      : params.error;
    const safeTitle = params.title && scanForSecrets(params.title).length > 0 ? undefined : params.title;
    const at = new Date().toISOString();
    const existing = this.renderFailures.find(
      (r) => r.artifactId === params.artifactId && r.visualId === params.visualId,
    );
    if (existing) {
      // Re-arm only for a genuinely-new failure: still pending, or the error
      // changed. A remount re-POSTing the SAME already-acknowledged error must
      // NOT re-deliver — refresh the timestamp and leave it acknowledged.
      const isNewFailure = !existing.acknowledged || existing.error !== safeError;
      existing.error = safeError;
      existing.title = safeTitle;
      existing.at = at;
      if (isNewFailure) {
        existing.acknowledged = false;
        this.scheduleFlush();
        this.notifyFeedbackWaiters();
      } else {
        this.scheduleFlush();
      }
      return;
    }
    this.renderFailures.push({
      artifactId: params.artifactId,
      visualId: params.visualId,
      ...(safeTitle ? { title: safeTitle } : {}),
      error: safeError,
      at,
      acknowledged: false,
    });
    this.scheduleFlush();
    // Wake any parked check_feedback long-poll (same as a human comment) so the
    // agent hears about the broken diagram promptly, not on the next 30s tick.
    this.notifyFeedbackWaiters();
  }

  /**
   * #714 gap 12 — a page's render issues (reserved visual id). The error is
   * the closed page-issues grammar (the route refuses anything else; a
   * non-conforming text from any other writer is dropped here too). Arming is
   * keyed on the SET of issue kinds/keys, never counts, and capped at one
   * wake per page artifact per PAGE_RENDER_ISSUES_WAKE_WINDOW_MS:
   *  - same key: the text (counts) is refreshed; no re-arm, no wake;
   *  - new key, outside the window: re-armed and waiters woken now;
   *  - new key, inside the window: re-armed at the window's end (hidden from
   *    the unacknowledged list until then), with one deferred wake.
   * A key change while the record is still pending only updates it.
   */
  private recordPageRenderIssues(params: { artifactId: string; visualId: string; error: string; title?: string }): void {
    const parsed = parsePageRenderIssues(params.error);
    // Outside the grammar, or secret-shaped (a class name is the one
    // page-chosen token the grammar admits): not recorded.
    if (!parsed || scanForSecrets(params.error).length > 0) return;
    const wakeKey = pageRenderIssuesWakeKey(parsed);
    const now = Date.now();
    const at = new Date(now).toISOString();
    const existing = this.renderFailures.find((r) => r.artifactId === params.artifactId && r.visualId === params.visualId);
    if (!existing) {
      this.renderFailures.push({
        artifactId: params.artifactId,
        visualId: params.visualId,
        ...(params.title ? { title: params.title } : {}),
        error: params.error,
        at,
        acknowledged: false,
        wakeKey,
        lastWakeAt: at,
      });
      this.scheduleFlush();
      this.notifyFeedbackWaiters();
      return;
    }
    existing.error = params.error;
    if (params.title) existing.title = params.title;
    existing.at = at;
    const pending = !existing.acknowledged;
    if (existing.wakeKey === wakeKey || pending) {
      existing.wakeKey = wakeKey;
      this.scheduleFlush();
      return;
    }
    existing.wakeKey = wakeKey;
    existing.acknowledged = false;
    const last = existing.lastWakeAt ? Date.parse(existing.lastWakeAt) : NaN;
    const armAt = Number.isFinite(last) ? last + PAGE_RENDER_ISSUES_WAKE_WINDOW_MS : now;
    if (armAt <= now) {
      delete existing.armAt;
      existing.lastWakeAt = at;
      this.scheduleFlush();
      this.notifyFeedbackWaiters();
      return;
    }
    existing.armAt = new Date(armAt).toISOString();
    existing.lastWakeAt = existing.armAt;
    this.scheduleFlush();
    const timer = setTimeout(() => {
      if (!this.disposed) this.notifyFeedbackWaiters();
    }, armAt - now);
    (timer as { unref?: () => void }).unref?.();
  }

  getUnacknowledgedRenderFailures(): RenderFailureRecord[] {
    const now = Date.now();
    return this.renderFailures.filter((r) => !r.acknowledged && !(r.armAt && Date.parse(r.armAt) > now));
  }

  acknowledgeRenderFailures(keys: Array<{ artifactId: string; visualId: string }>): void {
    for (const r of this.renderFailures) {
      if (keys.some((k) => k.artifactId === r.artifactId && k.visualId === r.visualId)) {
        r.acknowledged = true;
      }
    }
    this.scheduleFlush();
  }

  /**
   * #569 pilot task A (#553/#572) — this session's worker-subagent gate stops
   * not yet delivered to the lead. Reads the project block log (written by
   * the daemon's hooks-state watcher) plus this session's delivered-ids file.
   * Historical reads leave both files untouched. Demo sessions have no real workers.
   */
  getUndeliveredWorkerStops({ readOnly = false } = {}): WorkerStopBatch {
    if (this.isDemoSession) return { stops: [] };
    const entries = readPreflightBlocks(this.projectRoot, { readOnly });
    // A corrupt delivered-ids file is backed up and rebuilt as "seen = every
    // stop of this session in the log now" (no burst of old re-deliveries).
    const seen = loadDeliveredWorkerStops(this.sessionDir(), () =>
      workerStopsFor(entries, this.sessionId, []).map((s) => s.id),
      { readOnly },
    );
    const stops = workerStopsFor(entries, this.sessionId, seen.ids);
    return seen.notice ? { stops, notice: seen.notice } : { stops };
  }

  /** #569 pilot task A — wake a parked check_feedback long-poll: the daemon's
   *  hooks-state watcher just logged a worker stop for this session. */
  notifyWorkerStop(): void {
    this.notifyFeedbackWaiters();
  }

  /** Remember these stops as delivered (atomic, capped; survives restart).
   *  Its own file, outside the debounced flush, like annotations.json. */
  markWorkerStopsDelivered(ids: string[]): void {
    if (this.isDemoSession) return;
    markWorkerStopsDeliveredFile(this.sessionDir(), Array.isArray(ids) ? ids : []);
  }

  // --- G1 (#198b) — human-initiated requests ------------------------------
  /** Persist a human-composed request. `notifyFeedbackWaiters` wakes a live
   *  agent's check_feedback long-poll exactly like a new human comment does. */
  addRequest(params: { text: string; intent: RequestIntent; source?: RequestSource; scope?: RequestScope }): Request {
    // #204 (code lens F1) — scan the request's free text at the single choke-point
    // every request creator converges on (mirroring the #160 comment scan). A
    // request is HUMAN-authored text that flows into agent context via
    // check_feedback and lands on disk — the SAME risk the comment/artifact/
    // render-failure scans already cover — yet it was the last human-text ingress
    // that bypassed the store-authoritative scan. Labels/pattern/line only, NEVER
    // the matched value.
    const secretWarnings = scanForSecrets(params.text);
    const request: Request = {
      id: `req_${nanoid(10)}`,
      text: params.text,
      intent: params.intent,
      createdAt: new Date().toISOString(),
      // #204 — spread so the field is simply absent on clean requests (back-compat:
      // stored JSON for clean requests stays byte-identical, and old persisted
      // requests without the field load unchanged).
      ...(secretWarnings.length > 0 ? { secretWarnings } : {}),
      // P2 (round-11 MED 3) — the request's PROVENANCE + SCOPE as data. Spread
      // so both keys are simply ABSENT on a plain composer request: stored JSON
      // for every pre-P2-shaped request stays byte-identical, and old persisted
      // requests without them load unchanged.
      ...(params.source ? { source: params.source } : {}),
      ...(params.scope && Object.keys(params.scope).length > 0 ? { scope: params.scope } : {}),
    };
    this.requests.push(request);
    this.scheduleFlush();
    this.notifyFeedbackWaiters();
    return request;
  }

  getRequests(): Request[] {
    return this.requests;
  }

  /** Unserved requests — the agent still owes a response (drives the check_feedback
   *  priority line + the first-call obligations inventory + the composer's
   *  unserved badge). */
  getPendingRequests(): Request[] {
    return this.requests.filter((r) => !r.servedByArtifactId);
  }

  /** Link a request to the artifact that fulfilled it (idempotent — a re-serve
   *  updates the link). Returns false (no write) when the id isn't found, so the
   *  caller doesn't claim a link that didn't happen. */
  markRequestServed(requestId: string, artifactId: string): boolean {
    const req = this.requests.find((r) => r.id === requestId);
    if (!req) return false;
    req.servedByArtifactId = artifactId;
    this.scheduleFlush();
    return true;
  }

  /** #176 — drop every render-failure record for a superseded artifact id. A
   *  revise (present a new version) mints a fresh artifact, so the OLD one's
   *  broken-diagram records are stale — clear them so a resolved diagram can't
   *  keep haunting check_feedback. No-op when the id has no records. */
  private clearRenderFailuresFor(artifactId: string): void {
    const before = this.renderFailures.length;
    this.renderFailures = this.renderFailures.filter((r) => r.artifactId !== artifactId);
    if (this.renderFailures.length !== before) this.scheduleFlush();
  }

  /** Commit one standalone answer and its exact delivery/link in one durable transaction. */
  replyStandaloneComment(input: { artifactId: string; commentId: string; answer: string; replyCommentId: string },
    prepare: (parent: Comment, reply: Comment) => void): Comment {
    this.assertAuthorizationReadable();
    return this.updateDurableCommentsIf((comments) => {
      const artifacts = z.array(ArtifactSchema).parse(JSON.parse(fs.readFileSync(path.join(this.sessionDir(), "artifacts.json"), "utf8")));
      if (new Set(artifacts.map((a) => a.id)).size !== artifacts.length || artifacts.some((a) => a.sessionId !== this.sessionId)) {
        throw new Error("Standalone reply artifact history is ambiguous.");
      }
      const page = artifacts.find((a) => a.id === input.artifactId && a.sessionId === this.sessionId && a.type === "page");
      const parent = comments.find((c) => c.id === input.commentId);
      if (!page || !parent || !CommentSchema.safeParse(parent).success || parent.sessionId !== this.sessionId ||
        parent.author !== "human" || effectivePageAnchor(parent).artifactId !== page.id) {
        throw Object.assign(new Error("Supply an exact human comment on the requested effective page."), { code: "validation_error" });
      }
      if (parent.intent === "suggestion" || parent.suggestion) {
        throw Object.assign(new Error("Suggestions use their separate review flow."), { code: ERROR_CODES.suggestion_reply_unsupported });
      }
      if (comments.some((c) => c.id === input.replyCommentId)) throw new Error("Standalone reply identity already exists without a verified receipt.");
      const secretWarnings = scanForSecrets(input.answer);
      const reply: Comment = { id: input.replyCommentId, sessionId: this.sessionId, target: { ...parent.target },
        parentCommentId: parent.id, author: "agent", content: input.answer, answeredByCommentId: null,
        acknowledged: true, createdAt: new Date().toISOString(),
        ...(secretWarnings.length ? { secretWarnings } : {}) };
      prepare(parent, reply);
      comments.push(reply);
      parent.answeredByCommentId = reply.id;
      parent.acknowledged = true;
      return { result: reply, write: true };
    });
  }

  markCommentAnswered(commentId: string, answerCommentId: string): void {
    const parent = this.comments.find((c) => c.id === commentId);
    if (parent) {
      parent.answeredByCommentId = answerCommentId;
      this.scheduleFlush();
    }
  }

  markCommentHumanResolved(commentId: string, resolvedAt?: string | null): boolean {
    let requeued = false;
    const changed = this.updateDurableComments((comments) => {
      const comment = comments.find((c) => c.id === commentId);
      if (!comment || (resolvedAt === null && (!comment.humanResolvedAt || !Number.isFinite(Date.parse(comment.humanResolvedAt))))) return false;
      // #714 — null withdraws the resolve (Reopen); undefined stamps now.
      comment.humanResolvedAt = resolvedAt === null ? null : resolvedAt ?? new Date().toISOString();
      comment.humanResolutionToken = crypto.randomUUID();
      // #725 — a reopen the agent already drained is re-queued, so its next
      // check_feedback sees it again (marked REOPENED BY THE HUMAN).
      if (resolvedAt === null && comment.acknowledged) {
        comment.acknowledged = false;
        requeued = true;
      }
      return true;
    });
    if (requeued) this.notifyFeedbackWaiters();
    return changed;
  }

  /**
   * #727 — append the human's re-anchor of an orphaned page comment. Runs
   * against the durable comments under the session flush lock (like Resolve
   * and Reopen), so the compare-and-swap on `expectedReanchors` and the
   * chain-head check see the latest state. `target` is never rewritten. A
   * comment the agent already read is put back in its queue (`requeued`).
   */
  reanchorComment(commentId: string, input: ReanchorCommentInput): ReanchorCommentResult {
    let requeued = false;
    const result = this.updateDurableCommentsIf((comments) => {
      const refuse = (r: ReanchorCommentResult) => ({ result: r, write: false });
      const comment = comments.find((c) => c.id === commentId);
      if (!comment) return refuse({ status: "not_found" });
      // Head and status from durable artifacts (another writer may have
      // flushed a newer version), plus this store's unflushed ones.
      const artifacts = this.readArtifactsUnderLock();
      const memory = this.artifacts.find((a) => a.id === input.artifactId);
      const disk = artifacts.find((a) => a.id === input.artifactId);
      const page = memory ?? disk;
      if (!page || page.type !== "page" || page.sessionId !== this.sessionId) return refuse({ status: "artifact_not_found" });
      const successor = findPageSuccessor(page, artifacts);
      if (successor) return refuse({ status: "stale", successor: { id: successor.id, version: successor.version } });
      if (isClosedArtifactStatus(page.status) || (disk && isClosedArtifactStatus(disk.status))) {
        return refuse({ status: "not_reanchorable", reason: "page_closed" });
      }
      const count = Array.isArray(comment.reanchors) ? comment.reanchors.length : 0;
      if (count !== input.expectedReanchors) return refuse({ status: "conflict", comment: { ...comment } });
      const refusal = reanchorRefusal(comment, effectiveHumanResolution(comments, artifacts)(comment));
      if (refusal) return refuse({ status: "not_reanchorable", reason: refusal });
      const parsed = HtmlAnchorSchema.parse({ ...input.htmlAnchor, version: page.version });
      if (comment.acknowledged) {
        comment.acknowledged = false;
        requeued = true;
      }
      comment.reanchors = [...(comment.reanchors ?? []), {
        htmlAnchor: parsed,
        artifactId: page.id,
        version: page.version,
        at: new Date().toISOString(),
        ...(requeued ? { requeued: true as const } : {}),
      }];
      return { result: { status: "reanchored", comment: { ...comment }, requeued } as ReanchorCommentResult, write: true };
    });
    // A pending comment can become newly available on another page even if
    // it has never been acknowledged.
    if (result.status === "reanchored") this.notifyFeedbackWaiters();
    return result;
  }

  // --- Decisions ---

  // C6c review — the interface narrowed options to DecisionOption[] but this
  // inline param type still said any[], leaving the WRITE site unenforced.
  recordDecisionRequest(params: RecordDecisionParams): void {
    // #338 (F1) — decisions.json is a frozen lane; refuse instead of holding
    // a memory-only record the caller believes was persisted.
    this.assertAuthorizationReadable();
    this.decisions.set(params.decisionId, {
      ...params,
      createdAt: new Date().toISOString(),
    });
    this.scheduleFlush();
  }

  resolveDecision(
    decisionId: string,
    optionId: string,
    reasoning?: string,
    prediction?: { confidence?: "low" | "medium" | "high"; predictedOutcome?: string },
    requestId?: string,
  ): void {
    this.assertAuthorizationReadable();
    const dec = this.decisions.get(decisionId);
    if (!dec) return;
    // F2 — reject an optionId that isn't one of this decision's options. The
    // public/internal HTTP routes pass optionId straight through unvalidated; if
    // a malformed/buggy client sent an unknown id we'd set a response that
    // check_feedback then acknowledges (consuming the decision) but can't match
    // to an option, silently dropping the ledger learning. Fail-closed: leave it
    // pending so it re-surfaces rather than vanishing.
    const opts = (dec as { options?: Array<{ id?: string }> }).options;
    if (Array.isArray(opts) && opts.length > 0 && !opts.some((o) => o?.id === optionId)) {
      return;
    }
    dec.response = {
      optionId,
      reasoning,
      ...(requestId ? { requestId } : {}),
      confidence: prediction?.confidence,
      predictedOutcome: prediction?.predictedOutcome,
    };
    dec.resolvedAt = new Date().toISOString();
    // #209 (J1) — the resolution and the status advance land in ONE store call
    // so there is no observable window where the decision is resolved-but-draft.
    // The human actively PICKED an option — that IS the approval — so the backing
    // decision artifact advances to the terminal `approved` state, and every
    // status-derived surface (header pill, sidebar dot, Features chip,
    // pendingCount/TurnIndicator, getPendingDecisions) follows automatically off
    // an honest status. This is the SINGLE unification point for the two
    // resolution paths: the public /api/decisions route AND the daemon-internal
    // /resolve route both funnel through here, so neither can leave the artifact
    // stranded in draft. Only advance a still-open (draft/reviewing) artifact:
    // never clobber one already closed (retracted/superseded/…) or already
    // approved. updateArtifactStatus schedules the SAME debounced flush, so the
    // response and the status persist together (atomic to any on-disk reader).
    // Q3 review (LOW 11) — this `draft || reviewing` test is NOT the closed-set
    // predicate wearing a different hat, and must not be "unified" into it. The
    // closed set answers "can the human still act on this record?"; this answers
    // the narrower "may I ADVANCE this artifact to approved right now?", for
    // which `revised` is deliberately excluded — a sent-back artifact is still
    // OPEN (isClosedArtifactStatus says so, correctly) but resolving a decision
    // must not silently overwrite the human's request-changes verdict with an
    // approval. Different question, different answer, on purpose.
    const backing = this.artifacts.find((a) => a.id === dec.artifactId);
    if (backing && (backing.status === "draft" || backing.status === "reviewing")) {
      this.updateArtifactStatus(dec.artifactId, "approved", "ui_decision_resolve");
    }
    this.scheduleFlush();
    this.notifyFeedbackWaiters();
  }

  /**
   * #464 (Astra review) — check-and-resolve in ONE synchronous critical
   * section: no await separates the stale-resolve classification from the
   * write, so of two overlapping resolves exactly one writes and the other sees
   * its answer (a same-pick no-op, or a conflict carrying the winner). See
   * store/decision-resolve-guard.ts for the outcomes.
   */
  resolveDecisionAtomic(
    decisionId: string,
    optionId: string,
    reasoning?: string,
    prediction?: { confidence?: "low" | "medium" | "high"; predictedOutcome?: string },
    requestId?: string,
  ): DecisionResolveOutcome {
    this.assertAuthorizationReadable();
    const dec = this.decisions.get(decisionId);
    if (!dec) return { kind: "no_record" };
    const backing = this.artifacts.find((a) => a.id === dec.artifactId) ??
      this.artifacts.find((a) =>
        a.type === "decision" &&
        ((a.content as { decisionId?: string } | null)?.decisionId === decisionId || a.id === decisionId));
    const stale = classifyStaleResolve(dec, backing, optionId, reasoning, requestId);
    if (stale) return stale;
    // #492 — a closed (superseded / retracted / obsolete) decision takes no
    // new answer; in the same critical section, so it's race-free.
    const closed = classifyClosedDecision(backing, this.artifacts);
    if (closed) return closed;
    // F2 — fail-closed on an option the decision doesn't have (resolveDecision
    // would silently ignore it).
    const opts = (dec as { options?: Array<{ id?: string }> }).options;
    if (Array.isArray(opts) && opts.length > 0 && !opts.some((o) => o?.id === optionId)) {
      return { kind: "invalid_option" };
    }
    // #484 review — snapshot what this write changes, so a failed flush can put
    // memory back exactly where disk is (settleResolution(…, false)).
    const prevDecision = structuredClone(dec);
    const prevBacking = backing ? structuredClone(backing) : undefined;
    // Hold feedback waiters until the write is durable: a check_feedback long
    // poll woken now would deliver an answer the flush may still refuse.
    this.feedbackNotifyHolds++;
    // #490 — this write's OWN wake-up (resolveDecision / updateArtifactStatus
    // notify internally) must not count as "another event queued one": restore
    // the flag after the write, so an uncommitted settle wakes nobody.
    const otherNotifyPending = this.feedbackNotifyPending;
    this.resolveDecision(decisionId, optionId, reasoning, prediction, requestId);
    this.feedbackNotifyPending = otherNotifyPending;
    const written = this.decisions.get(decisionId)!;
    // #711 gate 1 — the durable ledger intent rides the pick's own write: on
    // disk exactly when the pick is, so a restart can tell an owed approval
    // (pick on disk, flag set) from none at all (pick never landed). Cleared
    // by settleDecisionLedger; a rolled-back write restores prevDecision.
    if (decisionApprovalKeys(written)) {
      written.ledgerPending = true;
      delete written.ledgerRecordedAt;
    }
    const backingNow = backing ? this.artifacts.find((a) => a.id === backing.id) : undefined;
    this.pendingResolutions.set(decisionId, {
      prevDecision,
      prevBacking,
      writtenResponse: written.response,
      backingStatus: backingNow?.status,
      backingHistoryLength: ((backingNow as { statusHistory?: unknown[] } | undefined)?.statusHistory ?? []).length,
    });
    // #484 review — written, not yet announced (see takeResolutionAnnouncement).
    this.unannouncedResolutions.add(decisionId);
    return { kind: "resolved", ...(dec.artifactId ? { artifactId: dec.artifactId } : {}) };
  }

  /** #484 review — resolutions written by resolveDecisionAtomic whose flush
   *  hasn't settled yet, with what they replaced. */
  private pendingResolutions = new Map<string, {
    prevDecision: DecisionRecord;
    prevBacking: Artifact | undefined;
    writtenResponse: DecisionRecord["response"];
    backingStatus: Artifact["status"] | undefined;
    backingHistoryLength: number;
  }>();
  private feedbackNotifyHolds = 0;
  private feedbackNotifyPending = false;

  /**
   * #484 review — settle a resolveDecisionAtomic write once its flush is known.
   * committed → release held feedback waiters. NOT committed (the flush threw:
   * lock busy → 503, review conflict) → roll memory back to exactly what disk
   * still holds, so getResolvedDecisions / check_feedback never deliver an
   * answer the human was told didn't complete, and a later different pick isn't
   * refused as "already answered". The rollback restores only what THIS write
   * still owns (an artifact another writer changed since is left alone), and no
   * announcement remains for it. Runs under the per-store resolve lock.
   */
  settleResolution(decisionId: string, committed: boolean): void {
    const pending = this.pendingResolutions.get(decisionId);
    if (!pending) return;
    this.pendingResolutions.delete(decisionId);
    if (!committed) {
      const dec = this.decisions.get(decisionId);
      if (dec && dec.response === pending.writtenResponse) {
        for (const k of Object.keys(dec)) delete (dec as unknown as Record<string, unknown>)[k];
        Object.assign(dec, pending.prevDecision);
      }
      if (pending.prevBacking) {
        const art = this.artifacts.find((a) => a.id === pending.prevBacking!.id);
        const history = ((art as { statusHistory?: unknown[] } | undefined)?.statusHistory ?? []).length;
        if (art && art.status === pending.backingStatus && history === pending.backingHistoryLength) {
          for (const k of Object.keys(art)) delete (art as unknown as Record<string, unknown>)[k];
          Object.assign(art, pending.prevBacking);
        }
      }
      this.unannouncedResolutions.delete(decisionId);
      // #711 gate 1 — nothing to undo in the ledger: a pick's approval is
      // published only after the pick is proven on disk (settleDecisionLedger),
      // and an approval string is never deleted as compensation (another
      // review may share it).
      // #490 — a partial flush may have landed the backing artifact (written
      // before decisions.json) while the decision didn't: re-flush so disk
      // converges back to this rolled-back state once the store can write.
      try { this.scheduleFlush(); } catch { /* disposed: nothing to converge */ }
    }
    // #490 — wake waiters only for something real: this write COMMITTED, or
    // another event queued a wake-up during the hold. A rolled-back write is
    // not news (it was a spurious wake for every long-polling agent).
    this.feedbackNotifyHolds = Math.max(0, this.feedbackNotifyHolds - 1);
    if (committed) this.feedbackNotifyPending = true;
    if (this.feedbackNotifyHolds === 0 && this.feedbackNotifyPending) {
      this.feedbackNotifyPending = false;
      this.notifyFeedbackWaiters();
    }
  }

  /** #620 — whole-card decision rejections written by rejectDecisionAtomic whose flush hasn't settled yet. */
  private pendingRejections = new Map<string, {
    prevDecision: DecisionRecord;
    prevBacking: Artifact;
    writtenRejection: NonNullable<DecisionRecord["rejection"]>;
    feedbackCommentId: string;
    insertedComment?: Comment;
    backingStatus: Artifact["status"];
    backingHistoryLength: number;
    prevPlanReview: PlanReviewRecord | undefined;
    prevLatencyLen: number;
  }>();

  rejectDecisionAtomic(params: {
    decisionId: string;
    feedback: string;
    concept?: string;
    feedbackCommentId: string;
    reviewedRevision?: string;
    requestId?: string;
  }): DecisionRejectOutcome {
    this.assertAuthorizationReadable();
    const verified = findVerifiedDecisionBacking(this.artifacts, params.decisionId, this.decisions.get(params.decisionId));
    if (!verified.ok) {
      return verified.kind === "not_found"
        ? { kind: "not_found" }
        : { kind: "missing_record", ...(verified.artifactId ? { artifactId: verified.artifactId } : {}), ...(verified.wrongType ? { wrongType: verified.wrongType } : {}) };
    }
    const { decision: dec, backing } = verified;

    // Two-card requestId / commentId collision check BEFORE any mutation.
    const requestOwnedElsewhere = !!params.requestId && Array.from(this.decisions.values()).some(
      (d) => d.decisionId !== params.decisionId &&
        (d.rejection?.requestId === params.requestId || d.rejection?.feedbackCommentId === params.feedbackCommentId),
    );
    const reservationOwnedElsewhere = this.verdictFeedbackReservations(params.feedbackCommentId)
      .some((a) => a.id !== backing.id);
    const commentOwnedElsewhere = this.comments.some(
      (c) => c.id === params.feedbackCommentId && c.target.artifactId !== backing.id,
    );
    if (requestOwnedElsewhere || reservationOwnedElsewhere || commentOwnedElsewhere) {
      return {
        kind: "conflict",
        reason: "request_id_mismatch",
        artifactId: backing.id,
        currentStatus: backing.status,
        at: backing.updatedAt,
      };
    }

    const content = backing.content as { context?: string; title?: string } | null;
    const context = content?.context?.trim() || backing.title;
    const concept = params.concept?.trim() || content?.title?.trim() || context || undefined;
    const rejection = {
      description: backing.title,
      reason: params.feedback,
      sourceArtifactId: backing.id,
      ...(concept ? { concept } : {}),
    };

    if (backing.status === "rejected") {
      const linkedComment = this.comments.find(
        (cm) => cm.id === params.feedbackCommentId && cm.target.artifactId === backing.id && cm.verdictFeedback === true,
      );
      const historyLinked = (backing.statusHistory ?? []).some(
        (h) => h.status === "rejected" && h.feedbackCommentId === params.feedbackCommentId,
      );
      const rec = dec.rejection;
      const sameRequest = !!params.requestId && (
        rec?.requestId === params.requestId ||
        rec?.feedbackCommentId === params.feedbackCommentId ||
        historyLinked ||
        !!linkedComment
      );
      if (sameRequest) {
        // Strict 3-way match: require persisted DecisionRecord.rejection, linked statusHistory, AND linked verdict comment.
        const threeWayComplete = !!rec &&
          rec.requestId === params.requestId &&
          rec.feedbackCommentId === params.feedbackCommentId &&
          rec.feedback === params.feedback &&
          (rec.concept ?? undefined) === (concept ?? undefined) &&
          historyLinked &&
          !!linkedComment &&
          linkedComment.content === params.feedback;
        if (threeWayComplete) {
          return {
            kind: "same",
            artifactId: backing.id,
            feedbackCommentId: params.feedbackCommentId,
            stancePending: rec.stancePending === true,
            ...(rec.stanceCollision ? { stanceCollision: rec.stanceCollision } : {}),
            rejection: {
              description: backing.title,
              reason: rec.feedback,
              sourceArtifactId: backing.id,
              ...(rec.concept ? { concept: rec.concept } : {}),
            },
          };
        }
        return {
          kind: "conflict",
          reason: "request_id_mismatch",
          artifactId: backing.id,
          currentStatus: "rejected",
          at: backing.updatedAt,
        };
      }
      return {
        kind: "conflict",
        reason: "already_rejected",
        artifactId: backing.id,
        currentStatus: "rejected",
        at: backing.updatedAt,
      };
    }

    if (dec.response?.optionId || isCrossTerminalVerdictFlip(backing.status, "rejected", "ui_reject_button")) {
      const resolution = dec.response
        ? {
            optionId: dec.response.optionId,
            ...(dec.response.reasoning ? { reasoning: dec.response.reasoning } : {}),
            ...(dec.response.requestId ? { requestId: dec.response.requestId } : {}),
            ...(dec.resolvedAt ? { resolvedAt: dec.resolvedAt } : {}),
          }
        : undefined;
      return {
        kind: "conflict",
        reason: "verdict_already_final",
        artifactId: backing.id,
        currentStatus: backing.status,
        at: resolution?.resolvedAt ?? backing.updatedAt,
        ...(resolution ? { resolution } : {}),
      };
    }

    const closed = classifyClosedDecision(backing, this.artifacts);
    if (closed) {
      return { ...closed, artifactId: backing.id };
    }

    if (params.reviewedRevision !== undefined && backing.updatedAt !== params.reviewedRevision) {
      return {
        kind: "stale_review",
        artifactId: backing.id,
        currentStatus: backing.status,
        currentRevision: backing.updatedAt,
        artifact: backing,
      };
    }

    if (this.comments.some((c) => c.id === params.feedbackCommentId)) {
      return {
        kind: "conflict",
        reason: "request_id_mismatch",
        artifactId: backing.id,
        currentStatus: backing.status,
        at: backing.updatedAt,
      };
    }

    const prevDecision = structuredClone(dec);
    const prevBacking = structuredClone(backing);
    const existingPlanReview = this.planReviews.get(backing.id);
    const prevPlanReview = existingPlanReview ? structuredClone(existingPlanReview) : undefined;
    const prevLatencyLen = this.reviewLatencies.length;

    this.feedbackNotifyHolds++;
    const otherNotifyPending = this.feedbackNotifyPending;
    let insertedComment: Comment | undefined;
    try {
      this.updateArtifactStatus(backing.id, "rejected", "ui_reject_button", { feedbackCommentId: params.feedbackCommentId });
      const addedComment = this.addComment({
        id: params.feedbackCommentId,
        artifactId: backing.id,
        content: params.feedback,
        author: "human",
        verdictFeedback: true,
      });
      insertedComment = addedComment;
      if (addedComment.id !== params.feedbackCommentId || addedComment.verdictFeedback !== true) {
        throw new Error("Verdict feedback comment could not be linked to decision rejection.");
      }
      const liveArt = this.artifacts.find((a) => a.id === backing.id) ?? backing;
      const writtenRejection: NonNullable<DecisionRecord["rejection"]> = {
        ...(params.requestId ? { requestId: params.requestId } : {}),
        feedbackCommentId: params.feedbackCommentId,
        feedback: params.feedback,
        ...(concept ? { concept } : {}),
        rejectedAt: liveArt.updatedAt,
        stancePending: true,
      };
      dec.rejection = writtenRejection;
      this.resolvePlanReview(backing.id, "rejected", params.feedback);
      this.feedbackNotifyPending = otherNotifyPending;

      this.pendingRejections.set(params.decisionId, {
        prevDecision,
        prevBacking,
        writtenRejection,
        feedbackCommentId: params.feedbackCommentId,
        insertedComment,
        backingStatus: liveArt.status,
        backingHistoryLength: (liveArt.statusHistory ?? []).length,
        prevPlanReview,
        prevLatencyLen,
      });
      return {
        kind: "rejected",
        artifactId: backing.id,
        feedbackCommentId: params.feedbackCommentId,
        comment: addedComment,
        rejection,
      };
    } catch (err) {
      this.rollbackPendingRejection(params.decisionId, {
        prevDecision,
        prevBacking,
        insertedComment,
        backingStatus: this.artifacts.find((a) => a.id === backing.id)?.status ?? backing.status,
        backingHistoryLength: (this.artifacts.find((a) => a.id === backing.id)?.statusHistory ?? []).length,
        prevPlanReview,
        prevLatencyLen,
      });
      this.feedbackNotifyPending = otherNotifyPending;
      this.feedbackNotifyHolds = Math.max(0, this.feedbackNotifyHolds - 1);
      throw err;
    }
  }

  private rollbackPendingRejection(
    decisionId: string,
    pending: {
      prevDecision: DecisionRecord;
      prevBacking: Artifact;
      writtenRejection?: NonNullable<DecisionRecord["rejection"]>;
      insertedComment?: Comment;
      backingStatus: Artifact["status"];
      backingHistoryLength: number;
      prevPlanReview: PlanReviewRecord | undefined;
      prevLatencyLen: number;
    },
  ): void {
    const dec = this.decisions.get(decisionId);
    if (dec && (!pending.writtenRejection || dec.rejection === pending.writtenRejection)) {
      for (const k of Object.keys(dec)) delete (dec as unknown as Record<string, unknown>)[k];
      Object.assign(dec, pending.prevDecision);
    }
    const art = this.artifacts.find((a) => a.id === pending.prevBacking.id);
    const history = ((art as { statusHistory?: unknown[] } | undefined)?.statusHistory ?? []).length;
    if (art && art.status === pending.backingStatus && history === pending.backingHistoryLength) {
      for (const k of Object.keys(art)) delete (art as unknown as Record<string, unknown>)[k];
      Object.assign(art, pending.prevBacking);
    }
    if (pending.insertedComment) {
      this.comments = this.comments.filter((c) => c !== pending.insertedComment);
    }
    if (pending.prevPlanReview) {
      this.planReviews.set(pending.prevBacking.id, pending.prevPlanReview);
    } else {
      this.planReviews.delete(pending.prevBacking.id);
    }
    if (this.reviewLatencies.length > pending.prevLatencyLen) {
      this.reviewLatencies.length = Math.max(this.flushedLatencyCount, pending.prevLatencyLen);
    }
  }

  settleDecisionRejection(decisionId: string, committed: boolean): void {
    const pending = this.pendingRejections.get(decisionId);
    if (!pending) return;
    this.pendingRejections.delete(decisionId);
    if (!committed) {
      this.rollbackPendingRejection(decisionId, pending);
      try { this.scheduleFlush(); } catch { /* disposed */ }
    }
    this.feedbackNotifyHolds = Math.max(0, this.feedbackNotifyHolds - 1);
    if (committed) this.feedbackNotifyPending = true;
    if (this.feedbackNotifyHolds === 0 && this.feedbackNotifyPending) {
      this.feedbackNotifyPending = false;
      this.notifyFeedbackWaiters();
    }
  }

  private decisionRejectionCommitFault: ((stage: "after_decisions" | "after_comments") => void) | null = null;
  private decisionRejectionRepairFault: ((stage: "after_comments") => void) | null = null;

  /** Test hook: inject a crash/lock failure between core collection writes in commitDecisionRejection. */
  setDecisionRejectionCommitFaultForTest(fault: ((stage: "after_decisions" | "after_comments") => void) | null): void {
    this.decisionRejectionCommitFault = fault;
  }

  /** Test hook: inject a crash/interruption between comments.json and decisions.json repair writes. */
  setDecisionRejectionRepairFaultForTest(fault: ((stage: "after_comments") => void) | null): void {
    this.decisionRejectionRepairFault = fault;
  }

  /**
   * #620 — persist decisions.json -> comments.json -> artifacts.json under .flush.lock
   * with conflict preflight and compensating disk restore on partial failure so a failed
   * comments or artifacts write never leaves a phantom rejected status after restart.
   */
  commitDecisionRejection(_decisionId: string): void {
    this.assertWritable();
    if (this.disposed) throw new Error(`FileStore for session ${this.sessionId} is disposed`);
    const hadScheduledFlush = this.flushTimer !== null;
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    try {
      if (this.reviewConflict) throw this.reviewConflict;

      try {
        withSessionFlushLock(path.join(this.sessionDir(), ".flush.lock"), () => {
          if (this.reviewConflict) throw this.reviewConflict;
          const dir = this.sessionDir();

          // Preflight-verify artifacts merge before writing decisions/comments.
          const artPath = path.join(dir, "artifacts.json");
          let artDiskBytes: string | undefined;
          let artRaw: unknown = [];
          try {
            artDiskBytes = fs.readFileSync(artPath, "utf8");
            artRaw = JSON.parse(artDiskBytes);
          } catch (err) {
            const knownCorruption = err instanceof SyntaxError && artDiskBytes !== undefined &&
              this.backedUpCorruption[artPath] === artDiskBytes;
            if (errorCode(err) === "ENOENT" && this.observedRecordFiles.has("artifacts.json")) {
              throw Object.assign(new Error(`Previously observed session collection disappeared: ${artPath}`), { code: "ESESSIONFILEMISSING", path: artPath });
            }
            if (errorCode(err) !== "ENOENT" && !knownCorruption) throw err;
          }
          mergeArtifactRecords(
            JSON.parse(this.recordBaselines["artifacts.json"] ?? "[]") as Artifact[],
            this.artifacts,
            FileStore.salvageArray<Artifact>(`${this.sessionId}:artifacts.json (external)`, artRaw, "id"),
            (r) => r.id,
          );

          const snapDisk = (file: string) => {
            const filePath = path.join(dir, file);
            let bytes: string | undefined;
            let exists = false;
            try {
              bytes = fs.readFileSync(filePath, "utf8");
              exists = true;
            } catch (err) {
              if (errorCode(err) !== "ENOENT") throw err;
            }
            return {
              filePath,
              exists,
              bytes,
              baseline: this.recordBaselines[file],
              observed: this.observedRecordFiles.has(file),
            };
          };
          const restoreDisk = (file: string, snap: ReturnType<typeof snapDisk>) => {
            if (snap.exists && snap.bytes !== undefined) {
              writeStringAtomic(snap.filePath, snap.bytes);
            } else if (!snap.exists) {
              fs.rmSync(snap.filePath, { force: true });
            }
            if (snap.baseline !== undefined) this.recordBaselines[file] = snap.baseline;
            else delete this.recordBaselines[file];
            if (snap.observed) this.observedRecordFiles.add(file);
            else this.observedRecordFiles.delete(file);
          };

          const decSnap = snapDisk("decisions.json");
          const cmtSnap = snapDisk("comments.json");
          let commentsConfirmed = false;
          try {
            this.decisions = new Map(
              this.flushRecords("decisions.json", [...this.decisions.values()], (r) => r.decisionId,
                (raw) => FileStore.salvageArray<DecisionRecord>("decisions.json (external)", raw, "decisionId"))
                .map((r) => [r.decisionId, r]),
            );
            this.decisionRejectionCommitFault?.("after_decisions");
            commentsConfirmed = this.flushComments("comments.json (external)");
            this.decisionRejectionCommitFault?.("after_comments");
            this.artifacts = this.flushRecords("artifacts.json", this.artifacts, (r) => r.id,
              (raw) => FileStore.salvageArray<Artifact>(`${this.sessionId}:artifacts.json (external)`, raw, "id"),
              false, mergeArtifactRecords);
          } catch (err) {
            try { restoreDisk("comments.json", cmtSnap); } catch { /* best-effort compensate */ }
            try { restoreDisk("decisions.json", decSnap); } catch { /* best-effort compensate */ }
            throw err;
          }
          if (commentsConfirmed) this.setPendingCommentSaveFailure(false);

          // Non-critical sidecars flush after all 3 core files succeeded.
          try {
            this.planReviews = new Map(
              this.flushRecords("plan-reviews.json", [...this.planReviews.values()], (r) => r.artifactId,
                (raw) => FileStore.salvageArray<PlanReviewRecord>("plan-reviews.json (external)", raw, "artifactId"))
                .map((r) => [r.artifactId, r]),
            );
          } catch {
            try { this.scheduleFlush(); } catch { /* disposed */ }
          }
          const metricsPath = path.join(dir, "metrics.json");
          if (this.reviewLatencies.length > this.flushedLatencyCount) {
            try {
              const raw = this.loadJsonFile<unknown>(metricsPath, []);
              const disk = Array.isArray(raw) ? raw.filter((r) => r && typeof r.type === "string" && Number.isFinite(r.latencyMs)) : [];
              const merged = [...disk, ...this.reviewLatencies.slice(this.flushedLatencyCount)];
              writeJsonAtomic(metricsPath, merged);
              this.reviewLatencies = merged;
              this.flushedLatencyCount = merged.length;
            } catch {
              try { this.scheduleFlush(); } catch { /* disposed */ }
            }
          }
        });
      } catch (error) {
        if (error instanceof SessionReviewConflictError) this.reviewConflict = error;
        throw error;
      }
    } finally {
      if (hadScheduledFlush && !this.disposed && !this.snapshotOnly && !this.flushTimer) {
        try { this.scheduleFlush(); } catch { /* disposed */ }
      }
    }
  }

  private persistDecisionRejectionSettlement(
    decisionId: string,
    mutate: (rejection: NonNullable<DecisionRecord["rejection"]>) => void,
  ): void {
    this.assertWritable();
    this.assertAuthorizationReadable();
    if (this.disposed) throw new Error(`FileStore for session ${this.sessionId} is disposed`);
    const dec = this.decisions.get(decisionId);
    if (!dec?.rejection) return;
    const prevRejection = structuredClone(dec.rejection);
    mutate(dec.rejection);
    try {
      withSessionFlushLock(path.join(this.sessionDir(), ".flush.lock"), () => {
        this.assertAuthorizationReadable();
        this.decisions = new Map(
          this.flushRecords(
            "decisions.json",
            [...this.decisions.values()],
            (r) => r.decisionId,
            (raw) => FileStore.salvageArray<DecisionRecord>("decisions.json (external)", raw, "decisionId"),
          ).map((r) => [r.decisionId, r]),
        );
      });
    } catch (error) {
      const live = this.decisions.get(decisionId);
      if (live) live.rejection = prevRejection;
      if (error instanceof SessionReviewConflictError) this.reviewConflict = error;
      throw error;
    }
  }

  markDecisionRejectionStanceRecorded(decisionId: string): void {
    this.persistDecisionRejectionSettlement(decisionId, (rej) => {
      delete rej.stancePending;
      delete rej.stanceCollision;
      rej.stanceRecordedAt = new Date().toISOString();
    });
  }

  markDecisionRejectionStanceCollision(decisionId: string, collision: DecisionRejectionStanceCollision): void {
    this.persistDecisionRejectionSettlement(decisionId, (rej) => {
      delete rej.stancePending;
      rej.stanceCollision = collision;
    });
  }

  isDecisionRejectionDurable(decisionId: string): boolean {
    const pending = this.pendingRejections.get(decisionId);
    if (!pending) return false;
    try {
      const arts = JSON.parse(fs.readFileSync(path.join(this.sessionDir(), "artifacts.json"), "utf8")) as Artifact[];
      const comments = JSON.parse(fs.readFileSync(path.join(this.sessionDir(), "comments.json"), "utf8")) as Comment[];
      const decs = JSON.parse(fs.readFileSync(path.join(this.sessionDir(), "decisions.json"), "utf8")) as DecisionRecord[];
      const artOnDisk = Array.isArray(arts) ? arts.find((a) => a?.id === pending.prevBacking.id) : undefined;
      const artDurable = !!artOnDisk && artOnDisk.status === "rejected" &&
        (artOnDisk.statusHistory ?? []).some((h) => h.status === "rejected" && h.feedbackCommentId === pending.feedbackCommentId);
      const commentDurable = Array.isArray(comments) && comments.some(
        (cm) => cm?.id === pending.feedbackCommentId && cm.target?.artifactId === pending.prevBacking.id &&
          cm.verdictFeedback === true && cm.content === pending.writtenRejection.feedback,
      );
      const decOnDisk = Array.isArray(decs) ? decs.find((d) => d?.decisionId === decisionId) : undefined;
      const decDurable = decOnDisk?.rejection?.feedbackCommentId === pending.feedbackCommentId &&
        (!pending.writtenRejection.requestId || decOnDisk.rejection.requestId === pending.writtenRejection.requestId) &&
        decOnDisk.rejection.feedback === pending.writtenRejection.feedback;
      const durable = artDurable && commentDurable && decDurable;
      if (durable) { try { this.scheduleFlush(); } catch { /* disposed */ } }
      return durable;
    } catch {
      return false;
    }
  }

  /**
   * #490 — after a FAILED flush, did this resolution land on disk anyway? A
   * flush writes collections in sequence (artifacts → … → decisions → plan
   * reviews → requests …); a disk error AFTER decisions.json (ENOSPC on a later
   * file) leaves the answer durable while the flush throws. The route must then
   * treat the request as committed (announce once, succeed) — not 503 a
   * decision that is resolved on disk. Reads the file directly; any read
   * problem means "not proven durable" (→ roll back).
   */
  isResolutionDurable(decisionId: string): boolean {
    const pending = this.pendingResolutions.get(decisionId);
    const written = pending?.writtenResponse;
    if (!written) return false;
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(this.sessionDir(), "decisions.json"), "utf8")) as DecisionRecord[];
      const onDisk = Array.isArray(raw) ? raw.find((d) => d?.decisionId === decisionId)?.response : undefined;
      const durable = !!onDisk &&
        onDisk.optionId === written.optionId &&
        (onDisk.reasoning ?? null) === (written.reasoning ?? null) &&
        (onDisk.requestId ?? null) === (written.requestId ?? null);
      // The flush that just failed left the LATER collections memory-only;
      // committing here schedules no write of its own, so re-flush to converge
      // them once the store can write (the rollback path does the same).
      if (durable) { try { this.scheduleFlush(); } catch { /* disposed */ } }
      return durable;
    } catch {
      return false;
    }
  }

  /**
   * #711 gate 1 — the exact-pick ledger path (IStore.settleDecisionLedger).
   *
   * Invariants, in order:
   *   1. Only a SETTLED pick: a resolve still in pendingResolutions may yet be
   *      rolled back, so it is reported `unsettled` and nothing is written.
   *   2. Proven on disk: the stored decisions.json row must carry this exact
   *      pick before the ledger is touched. A settled pick that only lives in
   *      memory is flushed first (a flush failure throws: nothing published).
   *      So preferences.json can never hold an approval for a pick a restart
   *      would not find.
   *   3. Idempotent and add-only: the row is added if absent and NEVER removed
   *      here or as compensation elsewhere — two reviews of one project can
   *      share the string, and one's failure must not erase the other's row.
   *   4. A busy preferences lock throws with the record still `ledgerPending`
   *      (or, for a legacy record, still unstamped): retryable, never a lost
   *      or refused pick. check_feedback and the standalone End closeout retry.
   *   5. The advisory cross-project mirror is sent after the local row and
   *      before the stamp. Delivery limit: it is at-least-once per settlement,
   *      not exactly-once — if the process stops after the mirror call and
   *      before the stamp reaches disk, the restarted store settles the pick
   *      again (the local add is a no-op) and mirrors one duplicate approved
   *      instance. Conversely a stamp on disk implies the mirror was already
   *      attempted: one refused by a busy global ledger is queued durably and
   *      replayed (#486); one that fails even to queue (a disk error) is
   *      logged and dropped, as for every advisory mirror. Not mirrored at all:
   *      demo sessions and projects without the publish opt-in (III8).
   * An acknowledged record without the flag predates the stamp: check_feedback
   * already recorded it when it acked it, so it is `settled` (re-adding could
   * resurrect a row the human retired from the Ledger).
   */
  settleDecisionLedger(decisionId: string): DecisionLedgerSettlement {
    this.assertAuthorizationReadable();
    const dec = this.decisions.get(decisionId);
    if (!dec?.response) return { kind: "settled" };
    if (this.pendingResolutions.has(decisionId)) return { kind: "unsettled" };
    // Stamped (or stamped and acked: an older plugin's generic write may have
    // left the flag behind) — nothing more to publish.
    if (dec.ledgerRecordedAt && (dec.acknowledged || !dec.ledgerPending)) return { kind: "settled" };
    if (dec.acknowledged && !dec.ledgerPending) return { kind: "settled" };
    const keys = decisionApprovalKeys(dec);
    if (!keys) {
      if (dec.ledgerPending) { delete dec.ledgerPending; this.scheduleFlush(); }
      return { kind: "settled" };
    }
    const optionId = dec.response.optionId;
    if (!this.isPickOnDisk(decisionId, optionId)) {
      this.forceFlush();
      if (!this.isPickOnDisk(decisionId, optionId)) {
        throw new Error(`Decision ${decisionId}'s choice is not on disk yet; its ledger approval stays pending.`);
      }
    }
    // The flush above may have swapped in fresh record objects (session-record
    // merge): stamp the LIVE record, re-read after it, never the stale `dec`.
    // Synchronous from the disk proof to here, so it is still the proven pick.
    const live = this.decisions.get(decisionId);
    if (live?.response?.optionId !== optionId) {
      throw new Error(`Decision ${decisionId}'s choice changed while it was being proven; its ledger approval stays pending.`);
    }
    this.addApprovedPatternLocal(keys.description);
    try {
      this.mirrorApprovedPattern(keys.description, keys.concept);
    } catch (err) {
      FileStore.logLedgerMirrorFailure("approved", err); // advisory: never fail a saved pick
    }
    live.ledgerRecordedAt = new Date().toISOString();
    delete live.ledgerPending;
    // Land the stamp now when the disk takes it; otherwise the scheduled flush
    // retries (and End flushes before its marker). Best-effort: the approval
    // row is already durable, and an unflushed stamp is only re-derived.
    try { this.forceFlush(); } catch { try { this.scheduleFlush(); } catch { /* disposed */ } }
    return { kind: "recorded", ...keys, artifactId: live.artifactId };
  }

  /**
   * #711 gate 1 — settle every owed approval: picks with `ledgerPending`,
   * and unacked picks a pre-#711 daemon saved with no stamp (their
   * check_feedback write never ran). The standalone End closeout calls this after writers
   * drain and before its final flush and marker; a throw (busy preferences
   * lock) fails that End attempt, retryably. Check the shared End budget before
   * each owed pick, and announce completed writes even if a later one fails.
   */
  reconcileDecisionLedgers(
    checkDeadline: () => void,
    onRecorded?: (recorded: Extract<DecisionLedgerSettlement, { kind: "recorded" }>) => void,
  ): void {
    this.assertAuthorizationReadable();
    for (const dec of this.decisions.values()) {
      if (!dec.response) continue;
      const legacyOwed = !dec.acknowledged && !dec.ledgerRecordedAt;
      if (!dec.ledgerPending && !legacyOwed) continue;
      checkDeadline();
      const out = this.settleDecisionLedger(dec.decisionId);
      if (out.kind === "unsettled") throw new Error(`Decision ${dec.decisionId}'s choice is still settling; retry.`);
      if (out.kind === "recorded") onRecorded?.(out);
    }
  }

  /** #711 gate 1 — does decisions.json hold exactly this pick? Any read
   *  problem means "not proven". */
  private isPickOnDisk(decisionId: string, optionId: string): boolean {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(this.sessionDir(), "decisions.json"), "utf8")) as DecisionRecord[];
      const row = Array.isArray(raw) ? raw.find((d) => d?.decisionId === decisionId) : undefined;
      return row?.response?.optionId === optionId;
    } catch {
      return false;
    }
  }

  /** #484 review — decisions whose answer was written by resolveDecisionAtomic
   *  but not yet announced after a successful flush. In-memory on purpose: an
   *  answer that never flushed doesn't survive a restart either. */
  private unannouncedResolutions = new Set<string>();

  takeResolutionAnnouncement(decisionId: string): ResolutionAnnouncement | null {
    if (!this.unannouncedResolutions.has(decisionId)) return null;
    const dec = this.decisions.get(decisionId);
    const response = dec?.response;
    this.unannouncedResolutions.delete(decisionId);
    if (!dec || !response) return null;
    return {
      optionId: response.optionId,
      ...(response.reasoning ? { reasoning: response.reasoning } : {}),
      ...(response.requestId ? { requestId: response.requestId } : {}),
      ...(response.confidence ? { confidence: response.confidence } : {}),
      ...(response.predictedOutcome ? { predictedOutcome: response.predictedOutcome } : {}),
      ...(dec.artifactId ? { artifactId: dec.artifactId } : {}),
    };
  }

  getDecisionResponse(decisionId: string): { optionId: string; reasoning?: string } | null {
    this.assertAuthorizationReadable();
    return this.decisions.get(decisionId)?.response ?? null;
  }

  /** An artifact whose review can never resolve normally any more — it was
   *  superseded by a newer version, retracted, rejected, marked obsolete, or
   *  (P3) already APPROVED. A pending decision/plan-review record pointing at
   *  such an artifact is an orphan and must NOT keep reporting as "waiting" (it
   *  would block check_feedback forever). A record with no backing artifact is
   *  left as-is (artifacts are never deleted in production; only their status
   *  changes), so unknown ids stay pending rather than vanishing.
   *
   *  P3 — `approved` was the omission, and it was live in three surfaces: the
   *  check_feedback WAITING nag, the project decisions modal's permanent amber
   *  "Awaiting your decision", and the Features open-items count. A record only
   *  reaches this branch UNRESOLVED (getPendingDecisions/getPendingPlanReviews
   *  filter on `!response` / `!verdict` first), and the normal paths always
   *  write the resolution: resolveDecision records the response in the SAME
   *  call that advances the artifact to approved, and the /status route calls
   *  resolvePlanReview alongside every non-obsolete verdict. So nothing
   *  legitimately-open is dropped here — only genuine orphans, whose artifact
   *  went terminal by another path (the /api/decisions no-record fallback, a
   *  straight Approve on the card) and which the human can no longer act on.
   *  Q3 — the status SET itself no longer lives here. THIS QUESTION ("can the
   *  human still act on the record hanging off this artifact?") was expressed
   *  three times (here; CLOSED_ARTIFACT_STATUSES in session-scan.ts; and —
   *  disagreeing on `revised` — check_feedback's `openArtifactIds`, which read
   *  openness as `draft || reviewing` and so DROPPED a pending decision this
   *  method kept). Those three now call the ONE shared `isClosedArtifactStatus`
   *  (@deeppairing/shared); the session-scan parity pin in
   *  list-all-decisions.test.ts stays as the guard.
   *
   *  Q3 review (LOW 11) — scoped claim, deliberately. `draft || reviewing` also
   *  appears in resolveDecision above, and that one is a DIFFERENT semantic —
   *  "may I advance this artifact to approved right now?", which excludes
   *  `revised` on purpose. It is not a fourth copy and must not be folded in;
   *  see the note at that call site. */
  private isArtifactClosed(artifactId: string): boolean {
    const art = this.artifacts.find((a) => a.id === artifactId);
    if (!art) return false;
    return isClosedArtifactStatus(art.status);
  }

  getPendingDecisions(): DecisionRecord[] {
    this.assertAuthorizationReadable();
    return Array.from(this.decisions.values()).filter(
      (d) => !d.response && !this.isArtifactClosed(d.artifactId),
    );
  }

  getDecision(decisionId: string): DecisionRecord | undefined {
    this.assertAuthorizationReadable();
    return this.decisions.get(decisionId);
  }

  getResolvedDecisions(): DecisionRecord[] {
    this.assertAuthorizationReadable();
    // #711 gate 1 — a pick whose resolve is still unsettled (its flush may yet
    // fail and roll it back) is not deliverable: an early check_feedback must
    // not report — or record a ledger approval for — a tentative choice.
    return Array.from(this.decisions.values()).filter(
      (d) => d.response && !d.acknowledged && !this.pendingResolutions.has(d.decisionId),
    );
  }

  acknowledgeDecisions(decisionIds: string[], onPickup?: () => void): void {
    // #338 (P2) — refuse BEFORE mutating, not via the route's later guarded read.
    this.assertAuthorizationReadable();
    let pickedUp = false;
    for (const id of decisionIds) {
      const dec = this.decisions.get(id);
      if (dec?.response && !dec.acknowledged && !this.pendingResolutions.has(id)) pickedUp = true;
      if (dec) dec.acknowledged = true;
    }
    this.scheduleFlush();
    if (pickedUp) onPickup?.();
  }

  // --- Plan Reviews ---

  recordPlanReview(artifactId: string): void {
    this.assertAuthorizationReadable();
    this.planReviews.set(artifactId, {
      artifactId,
      createdAt: new Date().toISOString(),
    });
    this.scheduleFlush();
  }

  resolvePlanReview(artifactId: string, verdict: "approved" | "revised" | "rejected", feedback?: string): void {
    this.assertAuthorizationReadable();
    const review = this.planReviews.get(artifactId);
    if (review) {
      review.verdict = verdict;
      review.feedback = feedback;
      review.resolvedAt = new Date().toISOString();
      this.scheduleFlush();
      this.notifyFeedbackWaiters();
    }
  }

  getPlanReviewVerdict(artifactId: string): { verdict: string; feedback?: string } | null {
    this.assertAuthorizationReadable();
    const review = this.planReviews.get(artifactId);
    if (!review?.verdict) return null;
    return { verdict: review.verdict, feedback: review.feedback };
  }

  getPendingPlanReviews(): PlanReviewRecord[] {
    this.assertAuthorizationReadable();
    return Array.from(this.planReviews.values()).filter(
      (p) => !p.verdict && !this.isArtifactClosed(p.artifactId),
    );
  }

  // --- Engagement Metrics ---

  private reviewLatencies: { type: string; latencyMs: number }[] = [];

  /** Record that an artifact was reviewed (status changed from draft) */
  recordArtifactReviewed(artifactId: string): void {
    const art = this.artifacts.find((a) => a.id === artifactId);
    if (art) {
      const latencyMs = Date.now() - new Date(art.createdAt).getTime();
      this.reviewLatencies.push({ type: art.type, latencyMs });
    }
  }

  getEngagementMetrics(): {
    avgReviewLatencyMs: number;
    commentDensity: number;
    approvalRate: number;
    reviewsByType: Record<string, { avgLatencyMs: number; count: number }>;
    highStakesDecisions: number;
  } {
    // G10 — the FN4/K2 computation is a pure function of session state;
    // extracted to engagement-metrics.ts. This method just feeds it.
    return computeEngagementMetrics({
      artifacts: this.artifacts,
      comments: this.comments,
      decisions: this.decisions.values(),
      reviewLatencies: this.reviewLatencies,
    });
  }

  // --- Session Memory (persists across sessions) ---

  /**
   * Record a rejected approach so it's never proposed again.
   * Stored in .deeppairing/preferences.json under "rejectedApproaches".
   * Records are enriched objects; legacy string[] entries are migrated on next write.
   */
  /**
   * III8 — true when this project has opted in to PUBLISH its rejected /
   * approved instances into the cross-project ~/.deeppairing/philosophy/
   * ledger. Default is false (opt-in). Reads from the global ledger are
   * always unfiltered — users still get cross-project context they've
   * accumulated from any project they opted in for.
   *
   * Failure mode this closes: any project the user opens with deepPairing
   * could previously seed avoid-stances ("validate untrusted input",
   * "use parameterized queries") that every other project then cited.
   * Single-write poisoning by a malicious dependency that triggers
   * recordRejectedApproach via the agent. With opt-in publish, the
   * malicious dep can only poison its own project's ledger, not the
   * global one.
   *
   * Reads `globalLedgerPublish` from preferences.json. Set via the
   * one-time `init` prompt (or `node packages/mcp-server/dist/cli/init.js philosophy publish on/off`).
   */
  private globalLedgerPublishEnabled(options?: { readOnly?: boolean }): boolean {
    return this.readPreferences(options).globalLedgerPublish === true;
  }

  /**
   * III8 — flip the per-project publish opt-in. Used by the `init`
   * prompt, by the `node packages/mcp-server/dist/cli/init.js philosophy publish on/off` command,
   * and by tests that want to exercise the cross-project mirror path.
   * Idempotent. Persists to preferences.json.
   */
  setGlobalLedgerPublish(enabled: boolean): void {
    this.mutatePreferences((prefs) => {
      if (prefs.globalLedgerPublish === enabled) return false;
      prefs.globalLedgerPublish = enabled;
      return true;
    });
  }

  getGlobalLedgerPublish(options?: { readOnly?: boolean }): boolean {
    return this.globalLedgerPublishEnabled(options);
  }

  recordRejectedApproach(params: {
    description: string;
    reason?: string;
    sourceArtifactId?: string;
    concept?: string;
    sourceAnchor?: HtmlAnchor;
    origin?: RejectedApproachOrigin;
  }): RejectedApproach | undefined {
    const { description, reason, sourceArtifactId, concept } = params;
    const origin = isRejectedApproachOrigin(params.origin) ? params.origin : undefined;
    // #680 slice 4 — provenance only; kept in its parsed (capped) form or dropped.
    const sourceAnchor = parseHtmlAnchor(params.sourceAnchor);
    // #193 E2 — STORE-AUTHORITATIVE ledger guard (mirrors the #187 follow-up
    // stamping: the store owns the invariant so the client can neither forge
    // nor suppress it). The comprehension artifacts are NOT proposed approaches:
    // an EXPLAINER teaches how existing code works, a DEBRIEF accounts for work
    // already done. Rejecting either captures NO taste-stance — there is no
    // approach being weighed — so we refuse to write a cross-project ledger key
    // (or the project-local rejectedApproaches entry) for them. The plain
    // `rejected` STATUS still lands (updateArtifactStatus ran earlier); only the
    // stance capture is suppressed. Resolved from the source artifact's type so
    // the guard holds no matter which route reaches here (the HTTP status route
    // guards too, but this is the last word).
    if (sourceArtifactId) {
      const src = this.artifacts.find((a) => a.id === sourceArtifactId);
      if (src && LEDGER_EXEMPT_REJECT_TYPES.has(src.type)) return;
      // INTENTIONAL fail-open: an unresolvable sourceArtifactId (not in the
      // in-memory set) does NOT block the write — it records, matching the
      // gate's fail-open convention. Today the only caller is the HTTP /status
      // route, which resolves-and-short-circuits the exempt types BEFORE
      // calling us, so an exempt artifact never reaches here with an
      // unresolvable id. Do NOT "harden" this into fail-closed: a future
      // pre-load reject path (one that records before the artifact is in
      // `this.artifacts`) would then silently drop every stance. If such a path
      // is ever added, thread the type explicitly rather than flipping this.
    }
    // Phase-1 (D) — before recording, check whether this rejection is a "gate
    // escape": the human is re-flagging an artifact the gate ADMITTED, with
    // ZERO lexical overlap against everything the gate weighed. That's the
    // embeddings-justifying signal. Best-effort telemetry; never blocks the
    // write. Only meaningful when the rejection points at a source artifact.
    if (sourceArtifactId) {
      try {
        const trace = this.getPreflightTrace(sourceArtifactId);
        detectAndRecordGateEscape({
          projectRoot: this.projectRoot,
          rejectedConcept: concept?.trim() || description.trim(),
          reason,
          trace,
        });
      } catch {
        // Telemetry only — never let it interfere with the rejection.
      }
    }
    // #408 review — the project-local record lands FIRST. If the preferences
    // lock is busy this throws before anything is written anywhere, so a
    // failed rejection never leaves a cross-project instance behind without
    // the local row the preflight gate actually reads.
    let savedRow: RejectedApproach | null = null;
    this.mutatePreferences((prefs) => {
      const rejected = this.normalizeRejectedApproaches(prefs.rejectedApproaches ?? []);
      // Dedupe on the EXACT description. P3 note (deliberate, not an oversight):
      // this means a pre-P3 decision key ("<background paragraph>: Redis") and its
      // post-P3 equivalent ("Cache backend: Redis") can coexist as two rows for
      // the same stance in a long-lived project. That is the conservative choice —
      // deduping on the post-colon noun instead would silently MERGE genuinely
      // different stances that happen to share a noun ("Deploy: Railway" vs
      // "Logging: Railway"), and merging is lossy where a duplicate is only
      // cosmetic. The gate is unaffected either way: both rows match the same
      // proposals (same specificNoun, same concept), so the extra row costs a
      // little display/near-miss noise, never a wrong block. If the duplicate ever
      // bothers a user, `deeppairing philosophy remove <concept>` drops it.
      const existing = rejected.find((r) => r.description === description);
      if (existing) {
        // Enrich incrementally — each new signal (reason, concept, source) is
        // additive so we never overwrite prior context with a blank update.
        let changed = false;
        if (reason && !existing.reason) { existing.reason = reason; changed = true; }
        if (concept && !existing.concept) { existing.concept = concept; changed = true; }
        if (sourceArtifactId && !existing.sourceArtifactId) { existing.sourceArtifactId = sourceArtifactId; changed = true; }
        if (sourceAnchor && !existing.sourceAnchor) { existing.sourceAnchor = sourceAnchor; changed = true; }
        // #680 slice 4 review — an ORDINARY rejection (artifact reject,
        // never-suggest, send-back…) landing on a page rule-out row WIDENS it to
        // an ordinary stance: drop the page-only scoping, so options, findings
        // and every other proposal naming the phrase are gated too, and the row
        // becomes publishable under this project's opt-in like any other.
        if (origin !== "page_rule_out" && existing.origin === "page_rule_out") { delete existing.origin; changed = true; }
        if (!existing.instanceId) { existing.instanceId = nanoid(10); changed = true; }
        if (changed) {
          existing.rejectedAt = existing.rejectedAt ?? new Date().toISOString();
          prefs.rejectedApproaches = rejected;
        }
        savedRow = { ...existing };
        return changed;
      }
      const row: RejectedApproach = {
        description,
        reason: reason || undefined,
        concept: concept || undefined,
        rejectedAt: new Date().toISOString(),
        instanceId: nanoid(10),
        sourceArtifactId,
        ...(sourceAnchor ? { sourceAnchor } : {}),
        ...(origin ? { origin } : {}),
      };
      rejected.push(row);
      prefs.rejectedApproaches = rejected;
      savedRow = { ...row };
      return true;
    });

    // Mirror into the user-global philosophy ledger. The session-scoped
    // preferences.json remains the source of truth for THIS project's
    // pre-flight; the global ledger is additive context for future sessions
    // across all projects.
    // AA1 — concept (when present) is the cross-project ledger key, NOT
    // description. Pre-AA1 server.ts:824 was passing `option.description`
    // as the concept arg, so the global ledger keyed on prose strings
    // and never compounded across projects. Typed-object signature here
    // makes the next refactor's regression visible.
    // III8 — gate on the per-project publish opt-in. Reads still work,
    // local preferences.json was already updated above; only the global
    // mirror is gated.
    // Demo isolation — a demo session's scripted rejection must NEVER reach
    // the real cross-project ledger. NOTE: the three `!this.isDemoSession`
    // gates (here + approved + override) are the BELT — the in-memory
    // demoPreferences layer (which never carries the publish flag) is the
    // suspenders, so removing just these gates stays green today. They are
    // deliberate defense-in-depth, not dead code: they keep the invariant
    // even if demo prefs ever get seeded from disk. Don't strip them.
    const conceptKey = concept?.trim() || description.trim();
    // #680 slice 4 — a page rule-out is project-local ALWAYS: its phrase is
    // agent-written page text that may be private, so it never reaches the
    // shared ledger, even in a project that opted in to publishing.
    // #866 slice 2 — the row actually persisted, so a caller can bind a
    // follow-up edit to exactly this row (stanceIdOf + stanceRevisionOf).
    const persisted = (savedRow as RejectedApproach | null) ?? undefined;
    if (origin === "page_rule_out") return persisted;
    if (conceptKey && !this.isDemoSession && this.globalLedgerPublishEnabled()) {
      try {
        // Q2 review H2 — publish the MINIMUM that makes the stance usable
        // elsewhere: the concept, the reason, and the attribution. `description`
        // (the artifact TITLE) is deliberately NO LONGER published. It was a
        // second unbounded agent-authored string riding into a shared file —
        // and agents title artifacts after the file they touched, which is how
        // "packages/api/src/auth/session-store.ts — swap Redis for a Map"
        // reached the ledger from a UI promising no file paths leave the
        // project. It also had no reader anywhere in the codebase: write-only
        // data whose only effect was to widen the disclosure surface. Dropping
        // it makes the consent copy true as written. The field stays on the
        // TYPE so existing ledgers that carry it still parse.
        //
        // The cap is the other half: a ledger key is a short phrase you could
        // say out loud, and an unbounded one published into a shared file is
        // both a storage and a disclosure hazard. Applied at EVERY publish site
        // or an approval and its rejection would bucket under different keys.
        const rowRef = savedRow as RejectedApproach | null;
        this.mirrorToLedger(
          "rejected",
          conceptKey,
          description,
          reason,
          rowRef ? { rowId: stanceIdOf(rowRef), rowInstanceId: rowRef.instanceId, rowRejectedAt: rowRef.rejectedAt } : undefined,
        );
      } catch (err) {
        // Non-fatal — a failed mirror doesn't break the session — but never
        // silent (#406). A busy lock is queued and retried (#486).
        FileStore.logLedgerMirrorFailure("rejected", err);
      }
    }
    return persisted;
  }

  /**
   * #620 — Atomic check-dedupe-collision-record under `preferences.json.lock`
   * for whole-card decision rejections:
   *  - Retains a durable per-request `appliedDecisionRejections[key]` receipt
   *    across stance retirement so pending-retry never resurrects a retired row.
   *  - Detects conflicting concept/reason for an existing matching title under the
   *    same lock and mirrors ONLY newly accepted/enriched writes (never collisions).
   */
  recordDecisionRejectionStance(params: {
    key: string;
    description: string;
    reason: string;
    sourceArtifactId: string;
    concept?: string;
  }): DecisionRejectionStanceOutcome {
    const { key, description, reason, sourceArtifactId, concept } = params;
    const src = this.artifacts.find((a) => a.id === sourceArtifactId);
    if (src && LEDGER_EXEMPT_REJECT_TYPES.has(src.type)) {
      return { kind: "already_applied" };
    }
    try {
      const trace = this.getPreflightTrace(sourceArtifactId);
      detectAndRecordGateEscape({
        projectRoot: this.projectRoot,
        rejectedConcept: concept?.trim() || description.trim(),
        reason,
        trace,
      });
    } catch {
      // Telemetry only — never interferes with rejection.
    }

    let outcome: DecisionRejectionStanceOutcome = { kind: "already_applied" };
    let shouldMirror = false;
    let mirroredRow: RejectedApproach | null = null;

    this.mutatePreferences((prefs) => {
      const rawApplied = prefs.appliedDecisionRejections;
      const appliedMap: Record<string, {
        status?: unknown;
        collision?: DecisionRejectionStanceCollision;
        at?: string;
      }> = rawApplied && typeof rawApplied === "object" && !Array.isArray(rawApplied)
        ? { ...(rawApplied as Record<string, { status?: unknown; collision?: DecisionRejectionStanceCollision; at?: string }>) }
        : {};
      const priorReceipt = appliedMap[key];
      if (priorReceipt?.status === "collision" && priorReceipt.collision) {
        outcome = { kind: "collision", collision: priorReceipt.collision };
        return false;
      }
      if (priorReceipt?.status === "recorded") {
        outcome = { kind: "already_applied" };
        return false;
      }

      const now = new Date().toISOString();
      const rejected = this.normalizeRejectedApproaches(prefs.rejectedApproaches ?? []);
      const existing = rejected.find((r) => r.description === description);
      if (existing) {
        const existingConcept = existing.concept?.trim() || undefined;
        const incomingConcept = concept?.trim() || undefined;
        const existingReason = existing.reason?.trim() || undefined;
        const incomingReason = reason.trim() || undefined;
        const conceptDiffers = !!existingConcept && !!incomingConcept && existingConcept !== incomingConcept;
        const reasonDiffers = !!existingReason && !!incomingReason && existingReason !== incomingReason;
        if (conceptDiffers || reasonDiffers) {
          const collision: DecisionRejectionStanceCollision = {
            title: description,
            ...(existingConcept ? { existingConcept } : {}),
            ...(incomingConcept ? { incomingConcept } : {}),
            ...(existingReason ? { existingReason } : {}),
            ...(incomingReason ? { incomingReason } : {}),
          };
          appliedMap[key] = { status: "collision", collision, at: now };
          prefs.appliedDecisionRejections = appliedMap;
          outcome = { kind: "collision", collision };
          return true;
        }

        let wroteRow = false;
        if (reason && !existing.reason) { existing.reason = reason; wroteRow = true; }
        if (concept && !existing.concept) { existing.concept = concept; wroteRow = true; }
        if (sourceArtifactId && !existing.sourceArtifactId) { existing.sourceArtifactId = sourceArtifactId; wroteRow = true; }
        if (existing.origin === "page_rule_out") { delete existing.origin; wroteRow = true; }
        if (!existing.instanceId) { existing.instanceId = nanoid(10); wroteRow = true; }
        if (wroteRow) {
          existing.rejectedAt = existing.rejectedAt ?? now;
          prefs.rejectedApproaches = rejected;
        }
        appliedMap[key] = { status: "recorded", at: now };
        prefs.appliedDecisionRejections = appliedMap;
        mirroredRow = { ...existing };
        shouldMirror = wroteRow;
        outcome = { kind: "recorded", wroteRow, row: mirroredRow };
        return true;
      }

      const row: RejectedApproach = {
        description,
        reason: reason || undefined,
        concept: concept || undefined,
        rejectedAt: now,
        instanceId: nanoid(10),
        sourceArtifactId,
      };
      rejected.push(row);
      prefs.rejectedApproaches = rejected;
      appliedMap[key] = { status: "recorded", at: now };
      prefs.appliedDecisionRejections = appliedMap;
      mirroredRow = { ...row };
      shouldMirror = true;
      outcome = { kind: "recorded", wroteRow: true, row: mirroredRow };
      return true;
    });

    const mirrorRow = mirroredRow as RejectedApproach | null;
    if (shouldMirror && mirrorRow) {
      const conceptKey = mirrorRow.concept?.trim() || mirrorRow.description.trim();
      if (conceptKey && !this.isDemoSession && this.globalLedgerPublishEnabled()) {
        try {
          this.mirrorToLedger(
            "rejected",
            conceptKey,
            description,
            reason,
            { rowId: stanceIdOf(mirrorRow), rowInstanceId: mirrorRow.instanceId, rowRejectedAt: mirrorRow.rejectedAt },
          );
        } catch (err) {
          FileStore.logLedgerMirrorFailure("rejected", err);
        }
      }
    }
    return outcome;
  }

  /**
   * #620/#625 — a terminal stance (`stance add`, `/deeppairing:reject`), as ONE
   * preferences transaction. The normalized-key dedupe, the missing-reason
   * fill, the `maxRows` ceiling and the insert all run under the preferences
   * lock, so two concurrent adds of the same (or a case-variant) stance can't
   * both insert, and each caller gets back the row that is actually persisted.
   * Validation is the caller's (store/stance-add.ts validateStanceInput).
   *
   * Publishing (when this project publishes): a NEW row only when its
   * requester is verified (isPublishableStance), keyed on its concept; a
   * reason fill only under the existing row's CONCEPT, never its description
   * (an artifact title can carry a file path — Q2 review H2), and only when it
   * changed the row.
   */
  addStance(params: AddStanceParams): AddStanceResult {
    const { concept, reason, addedVia, requestedBy, maxRows } = params;
    const confirmed = cleanStanceAliases(params.confirmedAliases, Number.MAX_SAFE_INTEGER);
    // A human-confirmed name is not also kept as an inert suggestion.
    const confirmedLower = new Set(confirmed.map((a) => a.toLowerCase()));
    const suggested = cleanStanceAliases(params.suggestedAliases).filter((a) => !confirmedLower.has(a.toLowerCase()));
    const key = normalizeConceptKey(concept);
    let result: AddStanceResult | null = null;
    this.mutatePreferences((prefs) => {
      const rejected = this.normalizeRejectedApproaches(prefs.rejectedApproaches ?? []);
      const existing = rejected.find(
        (r) => normalizeConceptKey(r.description) === key || (typeof r.concept === "string" && normalizeConceptKey(r.concept) === key),
      );
      // #866 slice 2 review — the alias cap is checked on the MATCHED row
      // before anything changes, so an over-cap add writes nothing (no reason
      // fill, no page rule-out widening).
      if (confirmed.length > 0) {
        const would = aliasesWith(existing, confirmed);
        if (would.length > MAX_STANCE_ALIASES && would.length > (existing?.aliases?.length ?? 0)) {
          result = { status: "aliases_full", count: would.length, max: MAX_STANCE_ALIASES };
          return false;
        }
      }
      if (existing) {
        // #680 slice 4 review — a terminal stance add on a page rule-out row
        // widens it to an ordinary stance (see recordRejectedApproach) instead
        // of answering "exists": it changes what the row gates.
        if (existing.origin === "page_rule_out") {
          // Fully ordinary: the same explicit fields a fresh add stores
          // (concept, addedVia, requestedBy), so every lane — concept↔concept
          // included — treats it exactly like a fresh `stance add`. The
          // existing reason is kept (an existing reason is never replaced).
          delete existing.origin;
          mergeSuggestedAliases(existing, suggested);
          applyConfirmedAliases(existing, confirmed);
          existing.concept = concept;
          existing.addedVia = addedVia;
          existing.requestedBy = requestedBy;
          if (!existing.reason) existing.reason = reason;
          existing.rejectedAt = existing.rejectedAt ?? new Date().toISOString();
          existing.instanceId = nanoid(10);
          prefs.rejectedApproaches = rejected;
          result = { status: "widened", row: { ...existing } };
          return true;
        }
        if (existing.reason) {
          // #866 slice 2 — suggestions are inert (never matched), so merging
          // them into an existing row changes nothing it gates. Written
          // losslessly: only that row's raw entry changes.
          const suggestedChanged = mergeSuggestedAliases(existing, suggested);
          const aliasesChanged = applyConfirmedAliases(existing, confirmed);
          const changed = (suggestedChanged || aliasesChanged) && this.writeSuggestedAliasesRaw(prefs, existing, key, aliasesChanged);
          result = { status: "exists", row: { ...existing } };
          return changed;
        }
        mergeSuggestedAliases(existing, suggested);
        applyConfirmedAliases(existing, confirmed);
        // Same rule as recordRejectedApproach's dedupe: fill a missing reason,
        // never replace one. The reason is display-only, so what the row
        // matches doesn't change; its concept and provenance stay as they were.
        existing.reason = reason;
        existing.rejectedAt = existing.rejectedAt ?? new Date().toISOString();
        existing.instanceId = existing.instanceId ?? nanoid(10);
        prefs.rejectedApproaches = rejected;
        result = { status: "reason_added", row: { ...existing } };
        return true;
      }
      if (rejected.length >= maxRows) { result = { status: "cap_reached", count: rejected.length }; return false; }
      const row: RejectedApproach = { description: concept, concept, reason, rejectedAt: new Date().toISOString(), instanceId: nanoid(10), addedVia, requestedBy, ...(confirmed.length ? { aliases: confirmed } : {}), ...(suggested.length ? { suggestedAliases: suggested } : {}) };
      rejected.push(row);
      prefs.rejectedApproaches = rejected;
      result = { status: "recorded", row: { ...row } };
      return true;
    });
    // Assigned inside the lock callback; re-read through a cast so control flow
    // analysis doesn't keep the initial `null` narrowing.
    const out = result as AddStanceResult | null;
    if (!out) throw new Error("addStance: the preferences transaction produced no result");
    if (this.isDemoSession || !this.globalLedgerPublishEnabled()) return out;
    let mirror: { key: string; description: string; rowId: string; rowInstanceId?: string; rowRejectedAt?: string } | null = null;
    if ((out.status === "recorded" || out.status === "widened") && isPublishableStance(addedVia, requestedBy)) {
      // A widened page rule-out publishes like a new stance: keyed on the
      // phrase the human just typed, never on anything the agent wrote.
      mirror = {
        key: concept,
        description: concept,
        rowId: stanceIdOf(out.row),
        rowInstanceId: out.row.instanceId,
        rowRejectedAt: out.row.rejectedAt,
      };
    } else if (out.status === "reason_added" && out.row.origin !== "page_rule_out" && out.row.concept?.trim() && isPublishableStance(addedVia, requestedBy)) {
      mirror = {
        key: out.row.concept.trim(),
        description: out.row.description,
        rowId: stanceIdOf(out.row),
        rowInstanceId: out.row.instanceId,
        rowRejectedAt: out.row.rejectedAt,
      };
    }
    if (mirror) {
      try {
        this.mirrorToLedger("rejected", mirror.key, mirror.description, reason, {
          rowId: mirror.rowId,
          rowInstanceId: mirror.rowInstanceId,
          rowRejectedAt: mirror.rowRejectedAt,
        });
      } catch (err) {
        FileStore.logLedgerMirrorFailure("rejected", err);
      }
    }
    return out;
  }

  /** #408 review (M1) — would committing `status` on this artifact conflict
   *  with the persisted record (a concurrent proposal rewrite)? Same rule the
   *  flush applies (mergeArtifactRecords), evaluated read-only BEFORE the
   *  verdict route records anything. Also surfaces a frozen writer. */
  previewReviewConflict(artifactId: string, status: string): Error | null {
    if (this.reviewConflict) return this.reviewConflict;
    const local = this.artifacts.find((a) => a.id === artifactId);
    const baseline = (JSON.parse(this.recordBaselines["artifacts.json"] ?? "[]") as Artifact[])
      .find((a) => a.id === artifactId);
    if (!local || !baseline) return null;
    let disk: Artifact | undefined;
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(this.sessionDir(), "artifacts.json"), "utf8"));
      disk = FileStore.salvageArray<Artifact>(`${this.sessionId}:artifacts.json (preview)`, raw, "id")
        .find((a) => a.id === artifactId);
    } catch {
      return null; // unreadable/absent: the real flush decides
    }
    if (!disk) return null;
    try {
      mergeArtifactRecords([baseline], [{ ...local, status } as Artifact], [disk], (r) => r.id);
      return null;
    } catch (err) {
      return err instanceof Error ? err : new Error(String(err));
    }
  }

  /** #408 review (M1) — remove a project-local rejected-approach row by exact
   *  description (compensation for a verdict that 409'd after recording). No
   *  ledger mirror, no counter-instance: this undoes, it does not override. */
  retractRejectedApproach(description: string): void {
    this.mutatePreferences((prefs) =>
      this.removeRejectedApproachRows(prefs, (r) => r.description === description).removed.length > 0);
  }

  /**
   * #855 — remove rejected-approach rows from preferences.json WITHOUT
   * rewriting the rows that stay. Every remover (companion retire, verdict
   * compensation, CLI `stance retire`) goes through here instead of writing
   * back `normalizeRejectedApproaches(...)` output: that read-path normalizer
   * drops empty-description rows, migrates legacy strings and strips fields it
   * doesn't know (ones a newer deepPairing wrote), so a retire used to silently
   * rewrite stances nobody touched.
   *
   * Each RAW entry is matched on its normalized view (so matching sees exactly
   * what the gate and the UI see); a matching entry is removed, and every other
   * entry, including ones the normalizer would hide, is put back as the very
   * value that was read, so it serializes byte for byte as before.
   *
   * Call it inside a `mutatePreferences` callback and return
   * `removed.length > 0` from that callback. When nothing matches, or when
   * `rejectedApproaches` is absent or not an array, it changes nothing, so the
   * transaction writes nothing (a corrupt preferences.json reads as `{}` after
   * loadJsonFile backs it up to `.corrupt`, so it always lands here as "absent").
   *
   * Returns the normalized views of the removed rows and of the visible rows
   * that stay (for callers that reason about the survivors).
   */
  private removeRejectedApproachRows(
    prefs: Record<string, any>,
    matches: (row: RejectedApproach) => boolean,
  ): { removed: RejectedApproach[]; kept: RejectedApproach[] } {
    const raw: unknown = prefs.rejectedApproaches;
    if (!Array.isArray(raw)) return { removed: [], kept: [] };
    const removed: RejectedApproach[] = [];
    const kept: RejectedApproach[] = [];
    const keepRaw: unknown[] = [];
    for (const entry of raw) {
      // Same normalizer as the read path; undefined = a row it hides (empty
      // description), which can never match and is kept untouched.
      const view = this.normalizeRejectedApproaches([entry])[0];
      if (view && matches(view)) {
        removed.push(view);
        continue;
      }
      if (view) kept.push(view);
      keepRaw.push(entry);
    }
    if (removed.length > 0) prefs.rejectedApproaches = keepRaw;
    return { removed, kept };
  }

  /** Migrate legacy string[] into RejectedApproach[] so downstream code sees one shape. */
  private normalizeRejectedApproaches(raw: unknown): RejectedApproach[] {
    if (!Array.isArray(raw)) return [];
    return raw.map((entry) =>
      typeof entry === "string"
        ? { description: entry }
        : {
            description: String((entry as any)?.description ?? ""),
            reason: (entry as any)?.reason,
            rejectedAt: (entry as any)?.rejectedAt,
            sourceArtifactId: (entry as any)?.sourceArtifactId,
            concept: (entry as any)?.concept,
            // #620 — carried through so a later write (another rejection, a
            // retire of a different row) doesn't strip a stance's provenance.
            ...(isStanceAddedVia((entry as any)?.addedVia) ? { addedVia: (entry as any).addedVia } : {}),
            ...(isStanceRequestedBy((entry as any)?.requestedBy) ? { requestedBy: (entry as any).requestedBy } : {}),
            ...(typeof (entry as { instanceId?: unknown } | null)?.instanceId === "string" && (entry as { instanceId: string }).instanceId
              ? { instanceId: (entry as { instanceId: string }).instanceId }
              : {}),
            // #680 slice 4 — same: a later write must not strip a page stance's anchor.
            ...withSourceAnchor((entry as { sourceAnchor?: unknown } | null)?.sourceAnchor),
            ...(isRejectedApproachOrigin((entry as { origin?: unknown } | null)?.origin) ? { origin: "page_rule_out" as const } : {}),
            // #866 slice 2 — kept so a later write doesn't strip them.
            ...withAliasList("aliases", (entry as { aliases?: unknown } | null)?.aliases),
            ...withAliasList("suggestedAliases", (entry as { suggestedAliases?: unknown } | null)?.suggestedAliases),
          },
    ).filter((r) => r.description);
  }

  /**
   * Record an approved pattern the human prefers.
   * Stored in .deeppairing/preferences.json under "approvedPatterns".
   */
  recordApprovedPattern(params: { description: string; concept?: string }): void {
    const { description, concept } = params;
    // AA1 — symmetric with recordRejectedApproach: concept (when present)
    // is the cross-project ledger key. Pre-AA1 the approved path passed
    // raw description strings into the global ledger, so an "argon2id for
    // password hashing" approval in project A never bucketed with the
    // same approval in project B.
    // III8 — same per-project publish opt-in gate as the rejected path.
    // Demo isolation — same never-mirror gate as the rejected path.
    // #408 review — local record first (a busy lock throws before the mirror).
    this.addApprovedPatternLocal(description);
    this.mirrorApprovedPattern(description, concept);
  }

  /** The local, idempotent, add-only half of recordApprovedPattern. */
  private addApprovedPatternLocal(description: string): void {
    this.mutatePreferences((prefs) => {
      const approved: string[] = prefs.approvedPatterns ?? [];
      if (approved.includes(description)) return false;
      approved.push(description);
      prefs.approvedPatterns = approved;
      return true;
    });
  }

  /** The cross-project half of recordApprovedPattern. #711 gate 1 — split out
   *  so settleDecisionLedger can order it after the local row. */
  private mirrorApprovedPattern(description: string, concept: string | undefined): void {
    const conceptKey = concept?.trim() || description.trim();
    if (conceptKey && !this.isDemoSession && this.globalLedgerPublishEnabled()) {
      try {
        // Q2 review H2 — same minimum-payload + cap rule as the rejected path.
        this.mirrorToLedger("approved", conceptKey, description);
      } catch (err) {
        // Non-fatal, but never silent (#406). A busy lock is queued (#486).
        FileStore.logLedgerMirrorFailure("approved", err);
      }
    }
  }

  /**
   * Scope-down (override) a personal rejected-approach that the pre-flight gate
   * matched as a false positive. The gate is fuzzy by design, so wrong blocks
   * are guaranteed — this is the safety valve that keeps a wrong block from
   * being permanent.
   *
   * Two writes, mirroring recordRejectedApproach in reverse:
   *   1) Retire the matching local entry from preferences.json so the block
   *      clears in THIS project immediately (the pre-flight reads this list).
   *   2) Record an `approved` counter-instance in the global ledger so the
   *      DERIVED stance shifts off "avoid" (deriveStance counts approvals vs
   *      rejections) and the same shape stops tripping in future projects.
   *      Append-only history is preserved — we never delete the concept's
   *      instance log, so "the story of why" survives and a later genuine
   *      rejection can swing the stance back.
   *
   * The global write is gated on the same publish opt-in as the rejection
   * mirror: if you never published the rejection, there's nothing to counter
   * globally and the local retire alone suffices.
   *
   * Matches local entries by exact description OR concept, covering both the
   * surface- and concept-via blocks the matcher can produce. Returns the
   * number of local entries retired.
   */
  overrideRejectedApproach(params: { description?: string; concept?: string }): { retired: number } {
    const { description, concept } = params;
    // Demo isolation — same never-mirror gate as the record paths.
    // #408 review — local retire first (a busy lock throws before the mirror).
    let retired = 0;
    // #680 slice 4 — retiring only page rule-outs (never published) writes no
    // global counter-approval either: the phrase stays project-local.
    let onlyPageRuleOuts = false;
    // #855 — removes only the matching rows; every other row is written back
    // exactly as it was read (removeRejectedApproachRows).
    const retireLocal = () => this.mutatePreferences((prefs) => {
      const { removed: gone } = this.removeRejectedApproachRows(
        prefs,
        (r) => !!((description && r.description === description) || (concept && r.concept === concept)),
      );
      retired = gone.length;
      onlyPageRuleOuts = gone.length > 0 && gone.every((r) => r.origin === "page_rule_out");
      return retired > 0;
    });

    const conceptKey = concept?.trim() || description?.trim() || "";
    // #486 / #488 review — retire the local row and drop any queued rejection
    // mirror for it together (under the queue lock), so a replay can't land it
    // afterwards. Whether a counter-approval is needed is NOT inferred from
    // the queue — an entry can survive a crash after its append landed — but
    // decided by the ledger itself under its lock: the counter is appended
    // only if the concept was published at all (onlyIfConceptExists), and a
    // waiting replay re-checks the (now retired) local row before appending.
    if (conceptKey && !this.isDemoSession) {
      this.cancelQueuedRejections({ concept: capConceptLength(conceptKey), description }, retireLocal);
    } else {
      retireLocal();
    }
    if (conceptKey && !this.isDemoSession && !onlyPageRuleOuts && this.globalLedgerPublishEnabled()) {
      try {
        // Q2 review LOW — the stored reason said "not my taste", the label of a
        // button that no longer exists. It is written into the user's own data
        // and read back in the Ledger drawer, so it has to match what they
        // clicked: "Retire this stance". Same minimum-payload + cap rule.
        this.mirrorToLedger("override", conceptKey, description, "Retired by you — the gate was blocking something you wanted");
      } catch (err) {
        // Non-fatal — losing a ledger append doesn't break the override; the
        // local retire below is what clears the block in this project. Never
        // silent (#406).
        FileStore.logLedgerMirrorFailure("override", err);
      }
    }
    return { retired };
  }

  private static isPublishableRow(r: RejectedApproach): boolean {
    return r.origin !== "page_rule_out" && isPublishableStance(r.addedVia, r.requestedBy);
  }

  private static rowMatchesQueuedRejection(
    r: RejectedApproach,
    e: Pick<PendingLedgerMirror, "concept" | "description">,
  ): boolean {
    const conceptKey = r.concept?.trim() || r.description.trim();
    if (!conceptKey || capConceptLength(conceptKey) !== e.concept) return false;
    if (e.description === undefined) return true;
    return (
      r.description === e.description ||
      (r.concept === e.description && normalizeConceptKey(r.description) === normalizeConceptKey(e.description))
    );
  }

  private static queuedEntryPredatesRow(
    entry: Pick<PendingLedgerMirror, "instance">,
    r: RejectedApproach,
  ): boolean {
    if (!r.rejectedAt || !entry.instance?.at) return false;
    const entryAt = Date.parse(entry.instance.at);
    const rowAt = Date.parse(r.rejectedAt);
    return Number.isFinite(entryAt) && Number.isFinite(rowAt) && entryAt < rowAt;
  }

  private static canonicalRejectedApproach(r: RejectedApproach): Record<string, unknown> {
    return {
      description: r.description,
      reason: r.reason ?? null,
      rejectedAt: r.rejectedAt ?? null,
      sourceArtifactId: r.sourceArtifactId ?? null,
      concept: r.concept ?? null,
      sourceAnchor: r.sourceAnchor ?? null,
      origin: r.origin ?? null,
      addedVia: r.addedVia ?? null,
      requestedBy: r.requestedBy ?? null,
      instanceId: r.instanceId ?? null,
    };
  }

  private static rejectedApproachSetsEqual(a: RejectedApproach[], b: RejectedApproach[]): boolean {
    if (a.length !== b.length) return false;
    return a.every((row, i) =>
      isDeepStrictEqual(
        FileStore.canonicalRejectedApproach(row),
        FileStore.canonicalRejectedApproach(b[i]!),
      ),
    );
  }

  private rawMatchingStanceRows(prefs: Record<string, unknown>, targetId: string): StanceRetirePreview {
    const rawList: unknown = prefs.rejectedApproaches;
    if (!Array.isArray(rawList)) return { normalized: [], raw: [] };
    const normalized: RejectedApproach[] = [];
    const raw: unknown[] = [];
    for (const entry of rawList) {
      const view = this.normalizeRejectedApproaches([entry])[0];
      if (view && stanceIdOf(view) === targetId) {
        normalized.push(view);
        raw.push(entry);
      }
    }
    return { normalized, raw };
  }

  private static rawMultisetsEqual(a: unknown[], b: unknown[]): boolean {
    if (a.length !== b.length) return false;
    const matched = new Array<boolean>(b.length).fill(false);
    for (const itemA of a) {
      const idx = b.findIndex((itemB, i) => !matched[i] && isDeepStrictEqual(itemA, itemB));
      if (idx === -1) return false;
      matched[idx] = true;
    }
    return true;
  }

  /**
   * #866 slice 2 — add or remove HUMAN-confirmed aliases on THE row with
   * this stanceIdOf, in one preferences transaction. Called only from the
   * human doors (the companion's bearer-gated route and the interactive
   * `deeppairing stance alias`); no MCP tool reaches it. Inputs are validated
   * by the caller (validateStanceAliasEdit). Bound to the reviewed row like
   * retire: refused (nothing written) when the row is gone, duplicated, or no
   * longer at `options.expectedRevision`, and when the edit would pass
   * MAX_STANCE_ALIASES, all checked under the preferences lock. Lossless:
   * only the matching raw entry changes (a legacy string row becomes an object), and
   * every other entry is written back as read. Add/confirm/remove/dismiss are
   * distinct (see StanceAliasEdit): remove never touches suggestions, dismiss
   * never touches aliases, and a name no longer where the human saw it is a
   * stale "changed".
   */
  updateStanceAliases(id: string, edit: StanceAliasEdit, options?: StanceAliasEditOptions): StanceAliasEditResult {
    const targetId = id.trim().toLowerCase();
    const list = (v: string[] | undefined) => cleanStanceAliases(v ?? [], Number.MAX_SAFE_INTEGER);
    const lower = (v: string[]) => new Set(v.map((a) => a.toLowerCase()));
    const add = list(edit.add);
    const confirm = list(edit.confirm);
    const remove = lower(list(edit.remove));
    const dismiss = lower(list(edit.dismiss));
    let result: StanceAliasEditResult = { status: "not_found", id: targetId };
    this.mutatePreferences((prefs) => {
      const rawList: unknown = prefs.rejectedApproaches;
      if (!Array.isArray(rawList)) return false;
      // #866 review — bind to the ONE row the human reviewed, under the lock.
      const matches: Array<{ index: number; view: RejectedApproach }> = [];
      for (let i = 0; i < rawList.length; i++) {
        const view = this.normalizeRejectedApproaches([rawList[i]])[0];
        if (view && stanceIdOf(view) === targetId) matches.push({ index: i, view });
      }
      if (matches.length === 0) return false;
      if (matches.length > 1) { result = { status: "ambiguous", id: targetId, count: matches.length }; return false; }
      const { index, view } = matches[0]!;
      if (options?.expectedRevision !== undefined && stanceRevisionOf(view) !== options.expectedRevision) {
        result = { status: "changed", id: targetId, reason: "revision" };
        return false;
      }
      const before = { aliases: view.aliases ?? [], suggestedAliases: view.suggestedAliases ?? [] };
      const active = lower(before.aliases);
      const suggested = lower(before.suggestedAliases);
      // #866 review — membership the human saw, checked under the lock. A
      // Dismiss of a name since confirmed, or a Confirm of a suggestion since
      // dismissed, is stale: nothing is written and the caller refreshes.
      const stale = [
        ...[...dismiss].filter((a) => active.has(a)),
        ...confirm.filter((a) => !suggested.has(a.toLowerCase()) && !active.has(a.toLowerCase())),
      ];
      if (stale.length) {
        result = { status: "changed", id: targetId, reason: "membership", names: stale };
        return false;
      }
      // `remove` touches only aliases; `dismiss` only suggestions.
      // Uncapped here so the cap is a refusal, never a silent drop.
      const aliases = cleanStanceAliases([...before.aliases.filter((a) => !remove.has(a.toLowerCase())), ...add, ...confirm], Number.MAX_SAFE_INTEGER);
      if (aliases.length > MAX_STANCE_ALIASES && aliases.length > before.aliases.length) {
        result = { status: "too_many", id: targetId, count: aliases.length, max: MAX_STANCE_ALIASES };
        return false;
      }
      const confirmed = lower(aliases);
      const suggestions = before.suggestedAliases.filter((a) => !dismiss.has(a.toLowerCase()) && !confirmed.has(a.toLowerCase()));
      const unchanged = isDeepStrictEqual(before.aliases, aliases) && isDeepStrictEqual(before.suggestedAliases, suggestions);
      result = { status: unchanged ? "unchanged" : "updated", id: targetId, aliases, suggestedAliases: suggestions };
      if (unchanged) return false;
      const entry: Record<string, unknown> = typeof rawList[index] === "string"
        ? { description: rawList[index] }
        : { ...(rawList[index] as Record<string, unknown>) };
      if (aliases.length) entry.aliases = aliases; else delete entry.aliases;
      if (suggestions.length) entry.suggestedAliases = suggestions; else delete entry.suggestedAliases;
      rawList[index] = entry;
      return true;
    });
    return result;
  }

  /** #866 slice 2 — put `row.suggestedAliases` onto the FIRST raw entry with
   *  this concept key (the one addStance's `find` picked), leaving every other
   *  raw entry as read. */
  private writeSuggestedAliasesRaw(prefs: Record<string, any>, row: RejectedApproach, key: string, withAliases = false): boolean {
    const rawList: unknown = prefs.rejectedApproaches;
    if (!Array.isArray(rawList)) return false;
    for (let i = 0; i < rawList.length; i++) {
      const view = this.normalizeRejectedApproaches([rawList[i]])[0];
      if (!view) continue;
      if (normalizeConceptKey(view.description) !== key && !(typeof view.concept === "string" && normalizeConceptKey(view.concept) === key)) continue;
      const entry: Record<string, unknown> = typeof rawList[i] === "string" ? { description: rawList[i] } : { ...(rawList[i] as Record<string, unknown>) };
      entry.suggestedAliases = row.suggestedAliases ?? [];
      // #866 slice 2 review — `stance add --also` on an existing stance.
      if (withAliases) {
        if (row.aliases?.length) entry.aliases = row.aliases; else delete entry.aliases;
      }
      rawList[i] = entry;
      return true;
    }
    return false;
  }

  previewStanceRetire(id: string): StanceRetirePreview {
    const targetId = id.trim().toLowerCase();
    const prefs = this.readPreferences({ readOnly: true });
    const { normalized, raw } = this.rawMatchingStanceRows(prefs, targetId);
    return { normalized: structuredClone(normalized), raw: structuredClone(raw) };
  }

  /**
   * #620 / #855 — retire a stance by deterministic `stanceIdOf` (`deeppairing
   * stance retire <id>`) as ONE project-local preferences transaction using
   * lossless `removeRejectedApproachRows`. When `options.expectedRawRows` is
   * provided, verifies under the preferences lock that the live raw matching
   * multiset matches what was previewed (catching extra metadata changes and
   * legacy string-vs-object replacements); falls back to normalized
   * `expectedRows` only for stubs without raw preview support. Otherwise refuses
   * without writing `preferences.json` or touching the mirror queue.
   */
  retireStance(id: string, options?: RetireStanceOptions): RetireStanceResult {
    const targetId = id.trim().toLowerCase();
    let matchedRow: RejectedApproach | null = null;
    let retired = 0;
    let changed = false;
    let onlyPageRuleOuts = false;
    let retiredPublishable: RejectedApproach[] = [];
    let survivingPublishable: RejectedApproach[] = [];
    let queueCleanupError: unknown = null;
    const retireLocal = () => this.mutatePreferences((prefs) => {
      const { normalized: currentMatches, raw: currentRaw } = this.rawMatchingStanceRows(prefs, targetId);
      if (currentMatches.length === 0) return false;
      if (options?.expectedRawRows !== undefined) {
        if (!FileStore.rawMultisetsEqual(currentRaw, options.expectedRawRows)) {
          changed = true;
          return false;
        }
      } else if (options?.expectedRows !== undefined) {
        if (!FileStore.rejectedApproachSetsEqual(currentMatches, options.expectedRows)) {
          changed = true;
          return false;
        }
      }
      const { removed: gone, kept: keep } = this.removeRejectedApproachRows(
        prefs,
        (r) => stanceIdOf(r) === targetId,
      );
      if (gone.length === 0) return false;
      retired = gone.length;
      matchedRow = { ...gone[0]! };
      onlyPageRuleOuts = gone.every((r) => r.origin === "page_rule_out");
      retiredPublishable = gone.filter(FileStore.isPublishableRow);
      survivingPublishable = keep.filter(FileStore.isPublishableRow);
      return true;
    });
    if (!this.isDemoSession) {
      this.cancelQueuedRejections(
        () => {
          if (retired === 0 || onlyPageRuleOuts) return null;
          return (e) => {
            if (e.rowId !== undefined) return e.rowId === targetId;
            if (retiredPublishable.length === 0) return false;
            return (
              retiredPublishable.some((r) => FileStore.rowMatchesQueuedRejection(r, e)) &&
              !survivingPublishable.some((s) => FileStore.rowMatchesQueuedRejection(s, e))
            );
          };
        },
        retireLocal,
        (err) => { queueCleanupError = err; },
      );
    } else {
      retireLocal();
    }
    if (changed) return { status: "changed", id: targetId };
    const row = matchedRow as RejectedApproach | null;
    if (!row || retired === 0) return { status: "not_found", id: targetId };
    return {
      status: "retired",
      row,
      retired,
      id: targetId,
      ...(queueCleanupError && !onlyPageRuleOuts
        ? { queueCleanupWarning: errorMessage(queueCleanupError, "pending ledger mirror queue cleanup failed") }
        : {}),
    };
  }

  /**
   * Get session memory context for the agent.
   * Returns rejected approaches and approved patterns from previous sessions.
   */
  getSessionMemory(options?: MemoryReadOptions): { rejectedApproaches: RejectedApproach[]; approvedPatterns: string[] } {
    // Seed has already bounded and checked the input. Never reopen it by path.
    const prefs = options?.readOnly && "preferencesSnapshot" in options
      ? FileStore.salvageRecord<{ rejectedApproaches?: unknown; approvedPatterns?: string[] }>("preferences.json", options.preferencesSnapshot, {})
      : this.readPreferences(options);
    return {
      rejectedApproaches: this.normalizeRejectedApproaches(prefs.rejectedApproaches ?? []),
      approvedPatterns: prefs.approvedPatterns ?? [],
    };
  }

  getProjectGuardrails(): ProjectGuardrail[] {
    return this.guardrails;
  }

  getTeamPreferences(): TeamPreference[] {
    return this.teamPreferences;
  }

  private readPreferences(options?: { readOnly?: boolean }): Record<string, any> {
    // Demo isolation — demo sessions read their own in-memory copy, never the
    // project's real preferences.json (whose rejectedApproaches feed the REAL
    // preflight, and whose globalLedgerPublish flag arms the global mirror).
    if (this.demoPreferences) return this.demoPreferences;
    const prefsPath = path.join(this.basePath, "preferences.json");
    return FileStore.salvageRecord("preferences.json", this.loadJsonFile<unknown>(prefsPath, {}, options), {} as Record<string, any>);
  }

  /**
   * #408 — the ONLY way to change project preferences.json. The read, the
   * mutation and the atomic replace run as one cross-process transaction under
   * `preferences.json.lock` (the shared file-lock.ts boundary), because the
   * daemon is not the file's only writer: `philosophy publish on|off` and the
   * init prompt open their own FileStore in a CLI process. Without the lock a
   * CLI publish flip overlapping a daemon rejection erased one of them.
   *
   * `mutate` edits the freshly read record in place and returns true when it
   * changed something (false skips the write). Readers stay lock-free: the
   * preflight/stop hooks read the atomically-replaced file directly. A busy
   * lock past PREFERENCES_LOCK_TIMEOUT_MS throws ELOCKED to the caller (HTTP
   * route / CLI), never a silent drop. Reentrant, so a mutator that ever nests
   * another in the same process runs inline instead of timing out.
   */
  private mutatePreferences(mutate: (prefs: Record<string, any>) => boolean): void {
    // Demo isolation — a demo run must leave preferences.json byte-identical;
    // its in-memory copy is process-private, so it needs no lock.
    if (this.demoPreferences) {
      mutate(this.demoPreferences);
      return;
    }
    fs.mkdirSync(this.basePath, { recursive: true });
    const prefsPath = path.join(this.basePath, "preferences.json");
    withFileLock(`${prefsPath}.lock`, () => {
      const prefs = this.readPreferences();
      if (!mutate(prefs)) return;
      // II4 — preferences.json holds the rejected-approach memory used by every
      // preflight. A torn write here silently wipes the moat, so use the atomic
      // helper instead of the raw writeFileSync this used to do.
      writeJsonAtomic(prefsPath, prefs);
    }, { label: "Project preferences lock", timeoutMs: PREFERENCES_LOCK_TIMEOUT_MS, reentrant: true });
  }

  // --- #486 — durable cross-project mirror ---
  //
  // The mirror into the cross-project ledger is advisory and must not block
  // the local commit, but a busy ledger lock (ELOCKED past its 1 s bound) used
  // to DROP it. Now a refused mirror is appended to a small project-local
  // queue, `.deeppairing/ledger-mirror-pending.json`, and replayed:
  //   - on a bounded backoff in this process (2 s, 5 s, 15 s, 60 s, unref'd);
  //   - opportunistically after any later mirror that succeeds;
  //   - when a FileStore for the project next starts (daemon restart), so a
  //     queued mirror survives the process that queued it.
  // A queue rather than only an in-memory retry: the in-memory version loses
  // the mirror on exactly the restart the issue cares about, and the file is
  // tiny and project-scoped, like preferences.json.
  //
  // Invariants:
  //   - idempotent: an entry keeps the timestamp of its FIRST attempt, and the
  //     ledger write is `exactOnce` on (project, sessionId, verdict, at), so a
  //     replay that already landed — or two concurrent replayers — never adds
  //     a duplicate instance;
  //   - never resurrects: a queued rejection is replayed only while its local
  //     row still exists (a retire removes the row, and cancelQueuedRejections
  //     drops the entry); a queued approval only while the pattern is still
  //     approved; nothing is replayed once the publish opt-in is off;
  //   - #416 locks: the queue has its own lock, always taken BEFORE the ledger
  //     lock (never the reverse), and a pass stops at the first busy ledger
  //     lock, so it waits at most one bound;
  //   - `ledger_write` broadcasts are unchanged: routes emit them for the
  //     LOCAL record, which is committed before any of this.
  private mirrorReplayTimer: ReturnType<typeof setTimeout> | null = null;
  private static readonly MIRROR_REPLAY_DELAYS_MS = [2_000, 5_000, 15_000, 60_000];

  private ledgerMirrorPendingPath(): string {
    return path.join(this.basePath, "ledger-mirror-pending.json");
  }

  /**
   * #488 review — is this mirror still eligible, judged from DISK (another
   * process — the CLI, a sibling session — may have changed it)? Runs inside
   * the ledger lock as a precondition, immediately before the append, so a
   * withdrawal or retire that completed while a writer waited for the lock
   * always wins.
   */
  private mirrorStillEligible(
    entry: Pick<PendingLedgerMirror, "kind" | "concept" | "description" | "rowId" | "rowInstanceId" | "rowRejectedAt" | "instance">,
  ): boolean {
    const prefs = FileStore.salvageRecord(
      "preferences.json", this.loadJsonFile<unknown>(path.join(this.basePath, "preferences.json"), {}), {} as Record<string, unknown>);
    if (prefs.globalLedgerPublish !== true) return false;
    if (entry.kind === "rejected") {
      const rejected = this.normalizeRejectedApproaches(prefs.rejectedApproaches ?? []);
      if (entry.rowId) {
        return rejected.some((r) =>
          r.origin !== "page_rule_out" &&
          stanceIdOf(r) === entry.rowId &&
          (entry.rowInstanceId !== undefined
            ? r.instanceId === entry.rowInstanceId
            : !FileStore.queuedEntryPredatesRow(entry, r)) &&
          (entry.rowRejectedAt === undefined || r.rejectedAt === entry.rowRejectedAt));
      }
      return rejected.some((r) =>
        FileStore.isPublishableRow(r) &&
        FileStore.rowMatchesQueuedRejection(r, entry) &&
        !FileStore.queuedEntryPredatesRow(entry, r));
    }
    if (entry.kind === "approved" && entry.description !== undefined) {
      return Array.isArray(prefs.approvedPatterns) && (prefs.approvedPatterns as unknown[]).includes(entry.description);
    }
    return true; // a retire's counter: gated by onlyIfConceptExists instead
  }

  private mirrorOptions(entry: PendingLedgerMirror, replay: boolean) {
    return {
      exactOnce: true,
      precondition: () => this.mirrorStillEligible(entry),
      ...(entry.kind === "override" ? { onlyIfConceptExists: true } : {}),
      ...(replay ? { replayedFromSeq: entry.removalSeq ?? 0 } : {}),
    };
  }

  private mirrorToLedger(
    kind: "rejected" | "approved" | "override",
    conceptKey: string,
    description: string | undefined,
    reason?: string,
    rowMeta?: { rowId?: string; rowInstanceId?: string; rowRejectedAt?: string },
  ): void {
    const concept = capConceptLength(conceptKey);
    // Captured BEFORE the attempt: a removal that lands after this point must
    // win over a later replay of this mirror (monotonic, not a clock).
    const removalSeq = getGlobalStore().removalSeq();
    const instance = {
      project: this.projectHint,
      sessionId: this.sessionId,
      verdict: (kind === "rejected" ? "rejected" : "approved") as "rejected" | "approved",
      ...(reason ? { reason } : {}),
      at: new Date().toISOString(),
    };
    const entry: PendingLedgerMirror = {
      kind,
      concept,
      ...(description ? { description } : {}),
      ...(rowMeta?.rowId ? { rowId: rowMeta.rowId } : {}),
      ...(rowMeta?.rowInstanceId ? { rowInstanceId: rowMeta.rowInstanceId } : {}),
      ...(rowMeta?.rowRejectedAt ? { rowRejectedAt: rowMeta.rowRejectedAt } : {}),
      instance,
      removalSeq,
    };
    let outcome: string;
    try {
      outcome = getGlobalStore().recordInstance(concept, instance, this.mirrorOptions(entry, false));
    } catch (err) {
      // Busy lock, or an unreadable removal record: keep the mirror for later.
      if (!isFileLockError(err)) FileStore.logLedgerMirrorFailure(kind, err);
      this.queueLedgerMirror(entry);
      return;
    }
    if (outcome === "refused") { this.queueLedgerMirror(entry); return; } // corrupt/unwritable ledger
    // The ledger lock was just free — a good moment to drain anything queued.
    if (fs.existsSync(this.ledgerMirrorPendingPath())) this.replayLedgerMirrorsSafe();
  }


  /** Read the queue, applying its bounds. Malformed entries and entries cut
   *  by the size/age caps are never dropped silently: the file is backed up
   *  (`.corrupt-<ts>`) or the cut is logged. */
  private readPendingMirrors(): PendingLedgerMirror[] {
    const file = this.ledgerMirrorPendingPath();
    const raw = this.loadJsonFile<unknown>(file, []);
    if (!Array.isArray(raw)) return [];
    const valid = raw.filter((e): e is PendingLedgerMirror =>
      !!e && typeof e === "object" && typeof (e as PendingLedgerMirror).concept === "string" &&
      ["rejected", "approved", "override"].includes((e as PendingLedgerMirror).kind) &&
      !!(e as PendingLedgerMirror).instance && typeof (e as PendingLedgerMirror).instance.at === "string");
    if (valid.length !== raw.length) {
      const backup = `${file}.corrupt-${Date.now()}`;
      try { fs.copyFileSync(file, backup); } catch { /* best effort */ }
      console.error(`[deepPairing] ${raw.length - valid.length} malformed queued ledger mirror(s) skipped; the queue was backed up to ${backup}.`);
    }
    const cutoff = Date.now() - MIRROR_QUEUE_MAX_AGE_MS;
    const fresh = valid.filter((e) => !(Date.parse(e.instance.at) < cutoff));
    if (fresh.length !== valid.length) {
      console.error(`[deepPairing] dropped ${valid.length - fresh.length} queued ledger mirror(s) older than 30 days.`);
    }
    if (fresh.length > MIRROR_QUEUE_MAX) {
      console.error(`[deepPairing] the ledger mirror queue is capped at ${MIRROR_QUEUE_MAX}; dropped the ${fresh.length - MIRROR_QUEUE_MAX} oldest.`);
      return fresh.slice(-MIRROR_QUEUE_MAX);
    }
    return fresh;
  }

  private writePendingMirrors(entries: PendingLedgerMirror[]): void {
    const file = this.ledgerMirrorPendingPath();
    if (entries.length === 0) {
      try { fs.unlinkSync(file); } catch (err) {
        if (errorCode(err) !== "ENOENT") throw err;
      }
      return;
    }
    writeJsonAtomic(file, entries);
  }

  private withMirrorQueue<T>(run: () => T): T {
    fs.mkdirSync(this.basePath, { recursive: true });
    return withFileLock(`${this.ledgerMirrorPendingPath()}.lock`, run, {
      label: "Ledger mirror queue lock", timeoutMs: PREFERENCES_LOCK_TIMEOUT_MS, reentrant: true,
    });
  }

  private queueLedgerMirror(entry: PendingLedgerMirror): void {
    try {
      this.withMirrorQueue(() => {
        const entries = this.readPendingMirrors();
        entries.push(entry);
        this.writePendingMirrors(entries);
      });
    } catch (err) {
      FileStore.logLedgerMirrorFailure(entry.kind, err);
      return;
    }
    console.error(`[deepPairing] cross-project ledger mirror (${entry.kind}) for "${entry.concept}" is queued: the ledger is busy; it will be retried.`);
    if (!this.mirrorReplayTimer) this.scheduleMirrorReplay(0);
  }

  private scheduleMirrorReplay(attempt: number, delay = FileStore.MIRROR_REPLAY_DELAYS_MS[attempt]): void {
    if (this.disposed || delay === undefined) return;
    const timer = setTimeout(() => {
      this.mirrorReplayTimer = null;
      const remaining = this.replayLedgerMirrorsSafe();
      if (remaining > 0) this.scheduleMirrorReplay(attempt + 1);
    }, delay);
    timer.unref?.();
    this.mirrorReplayTimer = timer;
  }

  /** Never throws; returns how many mirrors are still queued (0 if unknown). */
  private replayLedgerMirrorsSafe(): number {
    try {
      return this.replayLedgerMirrors();
    } catch (err) {
      if (errorCode(err) !== "ENOENT") console.error(`[deepPairing] ledger mirror replay failed:`, err);
      return isFileLockError(err) ? 1 : 0;
    }
  }

  /**
   * Replay queued mirrors. Returns how many remain queued (the ledger was
   * busy again). Public for tests and for a caller that wants to drain now.
   */
  replayLedgerMirrors(): number {
    if (this.isDemoSession || !fs.existsSync(this.ledgerMirrorPendingPath())) return 0;
    return this.withMirrorQueue(() => {
      const entries = this.readPendingMirrors();
      const keep: PendingLedgerMirror[] = [];
      let stopped = false;
      for (const entry of entries) {
        if (stopped) { keep.push(entry); continue; }
        // Eligibility (consent, local row) is checked under the ledger lock by
        // the precondition; the entry is dequeued only on an append that
        // LANDED or a validated, intentional no-op.
        let outcome: string;
        try {
          outcome = getGlobalStore().recordInstance(entry.concept, entry.instance, this.mirrorOptions(entry, true));
        } catch (err) {
          // Busy ledger lock, or e.g. an unreadable removal record: keep it
          // (and everything after it) for the next pass.
          if (!isFileLockError(err)) FileStore.logLedgerMirrorFailure(entry.kind, err);
          stopped = true; keep.push(entry); continue;
        }
        if (outcome === "refused") {
          // The ledger would not take the write (corrupt/unwritable) — never
          // acknowledge it; keep it until the ledger is repaired.
          console.error(`[deepPairing] the cross-project ledger refused a queued mirror for "${entry.concept}"; it stays queued.`);
          stopped = true; keep.push(entry); continue;
        }
      }
      this.writePendingMirrors(keep);
      return keep.length;
    });
  }


  /** Drop queued REJECTED mirrors for a concept/description being retired.
   *  Returns how many were dropped. */
  /** Drop queued REJECTED mirrors for a concept/description being retired —
   *  under the queue lock, together with `retireLocal`, so a replay cannot
   *  slip in between and drop the entry itself (which would make the retire
   *  think nothing was queued and publish a stray counter-approval).
   *  Returns how many were dropped, or "unknown" if the queue lock was busy. */
  private cancelQueuedRejections(
    matcher: { concept: string; description?: string } | (() => ((entry: PendingLedgerMirror) => boolean) | null),
    retireLocal: () => void,
    onCleanupError?: (err: unknown) => void,
  ): number | "unknown" {
    if (!fs.existsSync(this.ledgerMirrorPendingPath())) { retireLocal(); return 0; }
    let cancelled: number | "unknown" = "unknown";
    let localCommitted = false;
    const commitLocal = () => { retireLocal(); localCommitted = true; };
    try {
      this.withMirrorQueue(() => {
        commitLocal(); // first: a busy preferences lock must not cancel anything
        const matches = typeof matcher === "function"
          ? matcher()
          : (e: PendingLedgerMirror) =>
              e.concept === matcher.concept ||
              (matcher.description !== undefined && e.description === matcher.description);
        if (!matches) { cancelled = 0; return; }
        const entries = this.readPendingMirrors();
        const keep = entries.filter((e) => !(e.kind === "rejected" && matches(e)));
        if (keep.length !== entries.length) this.writePendingMirrors(keep);
        cancelled = entries.length - keep.length;
      });
    } catch (err) {
      if (localCommitted) {
        onCleanupError?.(err);
        console.error("[deepPairing] retired locally, but could not clean up the ledger mirror queue:", err);
        return "unknown";
      }
      // Only a busy QUEUE lock before local retire lets us still commit local;
      // anything else (a busy preferences lock → 503) propagates unchanged.
      if (!isFileLockError(err) || err.path !== `${this.ledgerMirrorPendingPath()}.lock`) throw err;
      onCleanupError?.(err);
      console.error("[deepPairing] could not check the ledger mirror queue (busy) — the retire's cross-project counter is skipped:", err);
      commitLocal();
    }
    return cancelled;
  }

  private static logLedgerMirrorFailure(verdict: string, err: unknown): void {
    console.error(`[deepPairing] cross-project ledger mirror (${verdict}) was not recorded:`, err);
  }

  // --- Session annotations (learner's replay notes) ---

  /**
   * Annotations live in a separate annotations.json file per session. They
   * never reach the agent — they're the human re-reading their own past
   * work. Keeping the channel separate prevents "learning notes" from
   * accidentally becoming agent context.
   */
  private annotationsPath(): string {
    return path.join(this.sessionDir(), "annotations.json");
  }

  getAnnotations(): SessionAnnotation[] {
    return this.loadJsonFile<SessionAnnotation[]>(this.annotationsPath(), []);
  }

  addAnnotation(params: { targetEventId: string; note: string; tags?: string[] }): SessionAnnotation {
    const annotation: SessionAnnotation = {
      id: `ann_${nanoid(10)}`,
      sessionId: this.sessionId,
      targetEventId: params.targetEventId,
      note: params.note,
      tags: params.tags,
      createdAt: new Date().toISOString(),
    };
    const existing = this.getAnnotations();
    existing.push(annotation);
    writeJsonAtomic(this.annotationsPath(), existing);
    return annotation;
  }

  deleteAnnotation(annotationId: string): boolean {
    const existing = this.getAnnotations();
    const next = existing.filter((a) => a.id !== annotationId);
    if (next.length === existing.length) return false;
    writeJsonAtomic(this.annotationsPath(), next);
    return true;
  }

  /**
   * #472 — load-only annotations read, for the HTTP GET route. The regular
   * constructor calls `ensureDir()` as a side effect of preparing a session
   * for WRITES; routing a read through `new FileStore(projectRoot, sessionId)`
   * meant a syntactically valid but nonexistent sessionId silently created
   * `.deeppairing/sessions/<id>/` and then reported an empty result as if the
   * session existed. This reads the sidecar file directly — no instance, no
   * mkdir — and reports which of three outcomes applies: absent session,
   * valid session (legacy-empty or populated), or a real read failure (a
   * corrupt/non-array annotations.json), so the caller can tell "nothing to
   * show" apart from "couldn't read this" instead of flattening both to 200.
   */
  static readAnnotationsIfSessionExists(
    projectRoot: string,
    sessionId: string,
  ):
    | { ok: true; exists: true; annotations: SessionAnnotation[] }
    | { ok: true; exists: false }
    | { ok: false; message: string } {
    const sessionDir = path.join(projectRoot, ".deeppairing", "sessions", sessionId);
    if (!fs.existsSync(sessionDir)) return { ok: true, exists: false };
    const annotationsFile = path.join(sessionDir, "annotations.json");
    // A valid session with no annotations.json yet (never annotated) keeps
    // the legacy empty-array behavior — this is NOT a read failure.
    if (!fs.existsSync(annotationsFile)) return { ok: true, exists: true, annotations: [] };
    try {
      const raw = fs.readFileSync(annotationsFile, "utf-8");
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) {
        return { ok: false, message: `annotations.json did not contain an array (got ${typeof parsed})` };
      }
      return { ok: true, exists: true, annotations: parsed as SessionAnnotation[] };
    } catch (err) {
      return { ok: false, message: errorMessage(err, "Failed to read annotations") };
    }
  }

  // --- Posted reviews (R1 #279) ---

  /** Fresh journal reads and short disk claims are shared with CLI processes. */
  get reviewPosts(): ReviewPostJournal {
    return new ReviewPostJournal(this.projectRoot, this.sessionId);
  }

  /**
   * R1 (#279) — record that a review LANDED on a PR. Called only after `gh`
   * returned success, by whichever door posted; the authorization gate reads
   * it back through getFullState and refuses a second post to the same PR
   * unless the human said "post again".
   *
   * Written straight through (writeJsonAtomic) rather than via the debounced
   * flush, like annotations: the fact it records already happened in the
   * outside world, so it must be on disk before the tool returns — a crash
   * between the post and the flush would re-arm a duplicate.
   */
  recordPostedReview(record: PostedReviewRecord): void {
    this.postedReviews = appendPostedReview(this.projectRoot, this.sessionId, record);
  }

  /**
   * R1 (#279) F1 — RE-READ the sidecar, don't trust the cache.
   *
   * The idempotency store is shared by TWO processes with TWO separate
   * FileStore instances over the same directory: the daemon holds a long-lived
   * per-session FileStore (daemon/routes.ts), while `deeppairing post-pr-review`
   * runs in its own process and constructs its own. When the CLI door posts, it
   * appends to posted-reviews.json — but the daemon's in-memory `postedReviews`,
   * loaded once at hydration, never learns of it, so a subsequent MCP post to
   * the same PR would be authorized as a first post (a duplicate). The sidecar
   * IS the shared source of truth the design intends; this makes the read honour
   * that. Cheap (one small JSON read per authorize), and fail-open: a missing or
   * unreadable file returns [], which can only ALLOW a duplicate, never refuse a
   * legitimate post — while the verdict checks it feeds stay fail-closed.
   */
  getPostedReviews(): PostedReviewRecord[] {
    this.postedReviews = readPostedReviews(this.projectRoot, this.sessionId);
    return this.postedReviews;
  }

  // --- Ledger digest (BB4) ---

  /**
   * BB4 — agent-facing wrapper around the static ledgerDigest. Pairs the
   * project-scoped digest with global-ledger totals (filtered for AA9
   * synthetic project="manual" markers, same as /api/ledger/digest).
   * Lets the recall mode='ledger' tool open with "your ledger has shaped
   * N proposals" without two round trips.
   */
  getLedgerDigest() {
    const project = FileStore.ledgerDigest(this.projectRoot);
    const entries = getGlobalStore().query({ limit: 10000 });
    const projects = new Set<string>();
    // FF4 — same concept→cross-project-citation map the HTTP route uses
    // (EE3) so the agent-facing path also surfaces "cited N× here, M×
    // cross-project" via recall mode='ledger'. Pre-FF4 this method
    // returned topCitedStances unaugmented; the wire endpoint had the
    // augmentation but agents in standalone mode (no daemon) lost it.
    const globalCitationByConcept = new Map<string, number>();
    for (const e of entries) {
      const realCount = e.instances.filter((i) => i.project !== "manual").length;
      if (realCount > 0) globalCitationByConcept.set(e.concept, realCount);
      for (const inst of e.instances) {
        if (inst.project !== "manual") projects.add(inst.project);
      }
    }
    const multiProjectConcepts = entries.filter(
      (e) => new Set(e.instances.filter((i) => i.project !== "manual").map((i) => i.project)).size > 1,
    ).length;
    const topCitedStancesWithGlobal = project.topCitedStances.map((s) => ({
      ...s,
      globalCitationCount: globalCitationByConcept.get(s.concept) ?? s.citationCount,
    }));
    return {
      ...project,
      topCitedStances: topCitedStancesWithGlobal,
      globalLedger: {
        concepts: entries.length,
        projects: projects.size,
        multiProjectConcepts,
      },
    };
  }

  // --- Preflight traces (Y1') ---

  /**
   * Y1' — sidecar storage for preflight consult traces. One JSON file per
   * session, keyed by artifactId. Kept off the artifact body because
   * traces describe a one-time consult event (council architecture
   * round 2: Artifact stays the immutable creative payload, trace
   * evolves separately if needed).
   */
  private preflightTracesPath(): string {
    return path.join(this.sessionDir(), "preflight-traces.json");
  }

  recordPreflightTrace(artifactId: string, trace: PreflightTrace): void {
    const map = FileStore.salvageRecord(
      "preflight-traces.json", this.loadJsonFile<unknown>(this.preflightTracesPath(), {}), {} as Record<string, PreflightTrace>);
    map[artifactId] = trace;
    // Z4 — atomic write. Pre-Z4 a SIGKILL during this rewrite (which
    // fires per `present_*` and twice for `revise_artifact`) could
    // truncate the file mid-write — the next read fell back to {} and
    // ALL prior trace history vanished silently. writeJsonAtomic uses
    // the .tmp + renameSync pattern so readers see either the old map
    // or the new map, never a half-written byte stream.
    writeJsonAtomic(this.preflightTracesPath(), map);
    // BB2 — bust the ledgerDigest cache so the YourTaste drawer's next
    // poll reflects this new trace immediately.
    FileStore.invalidateLedgerDigestCache(this.projectRoot);
  }

  getPreflightTrace(artifactId: string, options?: { readOnly?: boolean }): PreflightTrace | null {
    const map = FileStore.salvageRecord(
      "preflight-traces.json", this.loadJsonFile<unknown>(this.preflightTracesPath(), {}, options), {} as Record<string, PreflightTrace>);
    return map[artifactId] ?? null;
  }

  // --- Autonomy Level ---

  setAutonomyLevel(level: "supervised" | "balanced" | "autonomous"): void {
    // Persist first: a busy lock (ELOCKED) must not leave memory ahead of disk.
    this.mutatePreferences((prefs) => {
      prefs.autonomyLevel = level;
      return true;
    });
    this.autonomyLevel = level;
  }

  getAutonomyLevel(): "supervised" | "balanced" | "autonomous" {
    return this.autonomyLevel;
  }

  // --- Detail Density (#139) ---

  setDetailDensity(density: "rich" | "terse"): void {
    // Persist first: a busy lock (ELOCKED) must not leave memory ahead of disk.
    this.mutatePreferences((prefs) => {
      prefs.detailDensity = density;
      return true;
    });
    this.detailDensity = density;
  }

  getDetailDensity(): "rich" | "terse" {
    return this.detailDensity;
  }

  // --- Explanation persona (the WHO axis) ---
  //
  // SCOPE: PER-SESSION. Persisted in this session's own bucket
  // (sessions/<id>/session-prefs.json) via readSessionPrefs/writeSessionPrefs —
  // NOT the project-level preferences.json. Two sessions in the same project
  // hold independent personas, and a persona set never touches the project moat.
  // This pair (plus the mirror field + loadSessionPrefs above) is the single
  // swap point if the scope ever changes again.

  setPersona(persona: "auto" | "fluent-engineer" | "new-to-this-code" | "stakeholder"): void {
    this.persona = persona;
    // Demo sessions keep persona in memory only — never write to disk (keeps a
    // demo run's on-disk footprint unchanged), mirroring the demoPreferences
    // discipline for the project prefs.
    if (this.isDemoSession) return;
    const prefs = this.readSessionPrefs();
    prefs.persona = persona;
    this.writeSessionPrefs(prefs);
  }

  getPersona(): "auto" | "fluent-engineer" | "new-to-this-code" | "stakeholder" {
    return this.persona;
  }

  // Per-session preferences bucket (currently just `persona`). Separate from the
  // project-level readPreferences/writePreferences on purpose: this file lives
  // under the SESSION dir, so it never carries — or risks clobbering — the
  // cross-session moat (rejectedApproaches / approvedPatterns / guardrails /
  // globalLedgerPublish) that project preferences.json owns.
  private sessionPrefsPath(): string {
    return path.join(this.sessionDir(), "session-prefs.json");
  }

  private readSessionPrefs(): Record<string, unknown> {
    return FileStore.salvageRecord(
      // Session-scope the salvage suppression key (F10's sid:file format).
      `${this.sessionId}:session-prefs.json`,
      this.loadJsonFile<unknown>(this.sessionPrefsPath(), {}),
      {} as Record<string, unknown>,
    );
  }

  private writeSessionPrefs(prefs: Record<string, unknown>): void {
    writeJsonAtomic(this.sessionPrefsPath(), prefs);
  }

  // --- Feedback notification (for long-poll) ---

  private feedbackWaiters: Array<() => void> = [];
  private reviewEndWaiters = new Set<() => void>();

  /** Register a waiter until feedback arrives, the budget expires, or the caller leaves. */
  waitForFeedback(timeoutMs = 30000, signal?: AbortSignal, wakeOn?: "review_end"): Promise<void> {
    if (signal?.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", finish);
        this.reviewEndWaiters.delete(finish);
        const index = this.feedbackWaiters.indexOf(finish);
        if (index !== -1) this.feedbackWaiters.splice(index, 1);
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      this.feedbackWaiters.push(finish);
      if (wakeOn === "review_end") this.reviewEndWaiters.add(finish);
      signal?.addEventListener("abort", finish, { once: true });
    });
  }

  /** Exact decision readers recheck under the resolve lock after this wake. */
  notifyStandaloneReviewEnded(): void {
    for (const finish of this.reviewEndWaiters) finish();
  }

  /** Notify all waiters that feedback has arrived */
  private notifyFeedbackWaiters(): void {
    // #484 review — while a resolve's flush is unsettled, defer the wake-up
    // (settleResolution releases it).
    if (this.feedbackNotifyHolds > 0) { this.feedbackNotifyPending = true; return; }
    const waiters = this.feedbackWaiters;
    this.feedbackWaiters = [];
    for (const resolve of waiters) resolve();
  }

  // --- Full state (for web UI hydration) ---

  /** Legacy sessions can legitimately have no comments file. Once this
   * writer has acknowledged triage, a fresh CLI must detect a lost file
   * even without a previous read in this process. Called under flush lock. */
  private readFindingTriageFloor(): number | null {
    let raw: string;
    try { raw = fs.readFileSync(path.join(this.sessionDir(), "finding-verdict-count.json"), "utf8"); }
    catch (error) {
      if (errorCode(error) === "ENOENT") return 0;
      throw error;
    }
    return parseFindingTriageFloor(raw);
  }

  /** Caller holds the session flush lock. A pending or lost local verdict
   * cannot be reconciled by guessing which writer saw the human last. */
  private readPostingVerdicts(): Comment[] {
    try {
      const { disk, baseline, local, diskBytes } = this.readDurableComments(true, PostingCommentFields);
      if (diskBytes !== undefined) this.observedRecordFiles.add("comments.json");
      const rows = disk.filter(isFindingTriage);
      const floor = this.readFindingTriageFloor();
      if (floor === null || rows.length < floor) throw new FindingHistoryError("incomplete");
      const identity = (c: Comment) => JSON.stringify([
        c.target.artifactId, c.target.findingIndex, c.target.evidenceIndex, c.target.lineStart, c.content, c.createdAt, c.findingTriageVersion,
      ]);
      const persisted = new Map(rows.map((c) => [c.id, identity(c)]));
      for (const [id, prior] of this.observedFindingVerdicts) {
        if (prior !== persisted.get(id)) throw new Error("Previously observed finding verdict changed");
      }
      for (const c of rows) {
        if (!CommentSchema.safeParse(c).success || (c.target.findingIndex ?? -1) < 0) {
          throw new Error("Malformed finding verdict");
        }
      }
      for (const collection of [baseline, local]) {
        for (const c of collection) {
          if (isFindingTriage(c) && identity(c) !== persisted.get(c.id)) throw new Error("Unsettled finding verdict");
        }
      }
      this.observedFindingVerdicts = persisted;
      return rows;
    } catch (error) {
      if (error instanceof FindingHistoryError) throw error;
      throw new FindingHistoryError("unverified");
    }
  }

  /** Read permission-bearing state under the cooperating writers' claim without
   * flushing or changing the live cache/baselines. UI hydration stays cheap. */
  getReviewPostState() {
    if (this.disposed) throw new Error(`FileStore for session ${this.sessionId} is disposed`);
    this.assertAuthorizationReadable();
    if (this.isDemoSession) throw new Error("Demo sessions cannot authorize PR review posting");
    try {
      return withSessionFlushLock(path.join(this.sessionDir(), ".flush.lock"), () => {
        const baseline: Artifact[] = JSON.parse(this.recordBaselines["artifacts.json"] ?? "[]");
        let raw: unknown;
        try {
          raw = JSON.parse(fs.readFileSync(path.join(this.sessionDir(), "artifacts.json"), "utf8"));
          this.observedRecordFiles.add("artifacts.json");
        } catch (error) {
          // A new, never-persisted session may have only pending local artifacts.
          // Losing an observed collection must never restore its cached approvals.
          if (errorCode(error) !== "ENOENT" || this.observedRecordFiles.has("artifacts.json")) throw error;
          raw = [];
        }
        if (!Array.isArray(raw) || raw.some(value => !ArtifactSchema.safeParse(value).success)) {
          throw new Error("Cannot authorize a PR review from malformed persisted artifacts");
        }
        const disk = raw as Artifact[];
        if (new Set(disk.map(value => value.id)).size !== disk.length) {
          throw new Error("Cannot authorize a PR review from duplicate persisted artifacts");
        }
        const before = new Map(baseline.map(value => [value.id, value]));
        const persisted = new Map(disk.map(value => [value.id, value]));
        for (const local of this.artifacts) {
          const remote = persisted.get(local.id);
          if (!remote) continue;
          const base = before.get(local.id);
          // Posting has stricter conflict semantics than ordinary last-flush-wins
          // persistence: a pending approval cannot override another writer's
          // revocation, including obsolete/retracted/superseded statuses.
          if (base && base.status !== local.status && base.status !== remote.status && local.status !== remote.status) {
            throw new SessionReviewConflictError(local.id);
          }
          if (!base && (["content", "version", "type", "parentId", "status"] as const).some(
            field => JSON.stringify(local[field]) !== JSON.stringify(remote[field]),
          )) {
            throw new SessionReviewConflictError(local.id);
          }
        }
        const artifacts = mergeArtifactRecords(baseline, this.artifacts, disk, value => value.id);
        return JSON.parse(JSON.stringify({
          sessionId: this.sessionId, artifacts, findingVerdicts: this.readPostingVerdicts(),
          postedReviews: this.reviewPosts.readLegacyHistory(),
        })) as { sessionId: string; artifacts: Artifact[]; findingVerdicts: Comment[]; postedReviews: PostedReviewRecord[] };
      });
    } catch (error) {
      if (error instanceof SessionReviewConflictError) this.reviewConflict = error;
      throw error;
    }
  }

  getFullState(options?: { readOnly?: boolean }) {
    this.assertAuthorizationReadable();
    return {
      sessionId: this.sessionId,
      artifacts: this.artifacts,
      comments: this.comments,
      decisions: Array.from(this.decisions.values()),
      planReviews: Array.from(this.planReviews.values()),
      // G1 (#198b) — requests ride the full-state hydration so the web UI and
      // the agent surfaces (check_feedback carryover, first-call obligations)
      // read them the same way. Empty by default → byte-compatible for sessions
      // that never used the composer.
      requests: this.requests,
      // R1 (#279) — the posted-review record rides full-state hydration so BOTH
      // doors (the MCP tool via getFullState, the CLI via loadSession) see the
      // same "already posted" fact with no extra round-trip. Spread-when-present
      // keeps the payload byte-identical for every session that never posted.
      // Read through getPostedReviews (NOT the cached field): the daemon holds
      // one long-lived FileStore per session, so a post made by the CLI's OWN
      // separate FileStore lands in the sidecar the daemon's in-memory copy
      // never saw — getPostedReviews re-reads it (R1 F1 cross-door fix).
      ...(() => { const pr = this.getPostedReviews(); return pr.length > 0 ? { postedReviews: pr } : {}; })(),
      autonomyLevel: this.autonomyLevel,
      detailDensity: this.detailDensity,
      // Explanation persona (the WHO axis) rides full-state hydration so the
      // companion UI can show + flip it without a second round trip. "auto" by
      // default → byte-compatible for every session that never set a persona.
      persona: this.persona,
      // Q2 — the cross-project publish opt-in rides full-state hydration so
      // the companion UI can SHOW it (and the first-reject card can decide
      // whether to offer the enable). Reads from the global ledger are always
      // on; this flag gates WRITES only.
      globalLedgerPublish: this.globalLedgerPublishEnabled(options),
      sessionMemory: this.getSessionMemory(options),
      engagementMetrics: this.getEngagementMetrics(),
    };
  }

  // --- Static methods for multi-session access ---
  // G10 — the cross-session read helpers (listSessions / searchAll) and the
  // AA5 ledger digest with its BB2 cache now live in session-scan.ts and
  // ledger-digest.ts. The statics below are byte-compatible delegates so every
  // FileStore.* call site — HTTP routes, CLI, tests — keeps working unchanged.

  static listSessions = listSessions;

  static loadSession(projectRoot: string, sessionId: string) {
    const store = new FileStore(projectRoot, sessionId);
    return store.getFullState();
  }

  /** Load the replay payload from an existing session without opening a writer. */
  static readSessionSnapshot(projectRoot: string, sessionId: string): ReturnType<FileStore["getFullState"]> | null {
    return FileStore.openSessionSnapshot(projectRoot, sessionId)?.getFullState() ?? null;
  }

  /** The same load-only reader as readSessionSnapshot, exposed through its read
   * accessors only: no mkdir, mirror replay, corruption backup or flush. */
  static openSessionSnapshot(projectRoot: string, sessionId: string): SessionSnapshotView | null {
    if (!/^[a-zA-Z0-9_-]+$/.test(sessionId)) return null;
    const dir = path.join(projectRoot, ".deeppairing", "sessions", sessionId);
    if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) return null;
    const store = new FileStore(projectRoot, sessionId, FileStore.sessionSnapshot);
    // Bound getters only: a cast cannot reach a FileStore mutator through this view.
    return Object.freeze({
      getSessionId: () => store.getSessionId(),
      getArtifacts: () => store.getArtifacts(),
      getComments: () => store.getComments(),
      getCommentsForArtifact: (artifactId: string) => store.getCommentsForArtifact(artifactId),
      getDecision: (decisionId: string) => store.getDecision(decisionId),
      getSessionMemory: () => store.getSessionMemory(),
      getFullState: () => store.getFullState(),
    });
  }

  /** Narrow project-preferences store for CLI `stance list` / `stance retire`:
   *  no session dir, no session file loads, and no background mirror replay. */
  static openPreferencesStore(projectRoot: string): ProjectPreferencesStoreView {
    const store = new FileStore(projectRoot, "preferences", FileStore.preferencesOnly);
    return Object.freeze({
      getSessionMemory: (options?: MemoryReadOptions) => store.getSessionMemory(options),
      previewStanceRetire: (id: string) => store.previewStanceRetire(id),
      retireStance: (id: string, options?: RetireStanceOptions) => store.retireStance(id, options),
      updateStanceAliases: (id: string, edit: StanceAliasEdit, options?: StanceAliasEditOptions) => store.updateStanceAliases(id, edit, options),
      dispose: () => store.dispose(),
    });
  }

  static searchAll = searchAll;

  /** #138 — project-wide decisions (every session's decisions.json, flattened
   *  newest-first, with a partial-data report). See session-scan.ts. */
  static listAllDecisions = listAllDecisions;

  /** #203 (H2) — the derived Features read-model: every artifact across every
   *  session grouped into features by title-prefix + parentId chains. See
   *  session-scan.ts. */
  static groupByFeature = groupByFeature;

  // BB2 — targeted cache invalidation for the digest below.
  static invalidateLedgerDigestCache = invalidateLedgerDigestCache;

  /** AA5 — project-wide preflight-trace digest; see ledger-digest.ts. */
  static ledgerDigest = ledgerDigest;
}

/** #788 — a directory that is not itself a symlink or junction. */
function isRealDirectory(p: string): boolean {
  try {
    const st = fs.lstatSync(p);
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

/** #788 — a checkpoint-hook reminder record for `filePath` whose recorded
 *  lineage candidates (the `presentations` keys) include `sessionId`. */
function isReminderRecordFor(value: unknown, filePath: string, sessionId: string): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as { version?: unknown; filePath?: unknown; presentations?: unknown };
  const seen = r.presentations;
  return r.version === 1 && r.filePath === filePath &&
    !!seen && typeof seen === "object" && !Array.isArray(seen) &&
    Object.prototype.hasOwnProperty.call(seen, sessionId);
}
