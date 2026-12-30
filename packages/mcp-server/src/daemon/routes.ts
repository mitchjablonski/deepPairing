/**
 * Internal API routes for daemon ↔ MCP wrapper communication.
 * These are called by DaemonClient, not by the web UI.
 */
import fs from "node:fs";
import path from "node:path";
import { staleResolveBody, closedResolveBody, classifyClosedDecision, withDecisionResolveLock } from "../store/decision-resolve-guard.js";
import { settlePickLedger } from "../store/decision-approval.js";
import { isFileLockError, lockBusyBody } from "../store/file-lock.js";
import { Hono } from "hono";
import type { Context } from "hono";
import { z } from "zod";
import { FileStore, FindingHistoryError, ParentSupersededError, ReservedVerdictFeedbackIdError, type SessionSnapshotView } from "../store/file-store.js";
import { ERROR_CODES } from "../error-codes.js";
import { cliInvocation } from "../cli-invocation.js";
import type { FileWatchNoticeRef, PreflightTrace } from "@deeppairing/shared";
import { AutonomyLevelSchema, decisionCanAcceptAnswer, DetailDensitySchema, errorMessage, PAGE_HTML_MAX_BYTES, PersonaSchema, SuggestionUpdateBodySchema } from "@deeppairing/shared";
import { validateSuggestionTransition } from "../store/store-interface.js";
import { recordMetricEvent } from "../store/metrics-store.js";
import { projectHashGate } from "../http/guards.js";
import { ReviewPostJournalError, reviewPostIdentitySchema, reviewPostLeaseSchema, reviewPostResultSchema } from "../store/review-post-journal.js";
import { isSessionReviewConflictError } from "../store/session-records.js";
import { REGISTRATION_HEADER, type StanceExceptionRegistry } from "./stance-exceptions.js";
import { ProposalPreconditionSchema, ProposalSnapshotSchema } from "@deeppairing/shared";
import type { RetirementInput } from "../store/retirement.js";
import { isStandaloneSessionForProject, isStandaloneSessionId } from "../standalone-session-id.js";
import { normalizeSessionLabel } from "../session-id.js";
import { presentStandaloneOptions, replayEndedStandaloneOptions } from "./standalone-options.js";
import { presentStandalonePage, replayEndedStandalonePage } from "./standalone-page.js";
import { replayEndedStandaloneRevision, reviseStandalonePage } from "./standalone-revise-page.js";
import { standaloneReplyInputSchema, replyStandaloneComment, replayEndedStandaloneReply } from "./standalone-reply.js";
import { readStandaloneReplaySnapshot, StandaloneCloseoutError, type StandaloneCloseout, type StandaloneReviewState } from "./standalone-closeout.js";
import type { StandaloneReplaySnapshot } from "./standalone-receipts.js";
import { pageRevisionFeedbackIdsSchema } from "../store/page-revision-feedback.js";
import { readPageFeedback, readPageFeedbackWithNotices, type PageFeedbackWaitStatus } from "./page-feedback.js";
import { MAX_PAGE_FEEDBACK_WAIT_MS, waitForPageFeedback, type PageFeedbackPresence } from "./page-feedback-wait.js";
import { decisionFeedback, MAX_DECISION_WAIT_MS, type StandaloneDecisionRead } from "../mcp/tools/decision-feedback.js";

const OpenStandaloneReviewBody = z.object({
  mode: z.enum(["open", "resume"]),
  expectedProjectRoot: z.string().min(1),
}).strict();
const PresentStandaloneOptionsBody = z.object({
  operationId: z.string().uuid().transform((id) => id.toLowerCase()),
  expectedProjectRoot: z.string().min(1),
  args: z.record(z.string(), z.unknown()),
}).strict();
/** Inline HTML travels base64-encoded so the measured body cap is a fixed
 *  function of the 2 MiB page cap (JSON string escaping can grow HTML up to
 *  six-fold; base64 is exactly 4/3). Exactly one of htmlBase64 / path. */
const inlinePageBase64 = z.string().min(1, "htmlBase64 must not be empty.")
  .regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/, "htmlBase64 must be canonical base64.");
const PresentStandalonePageBody = z.object({
  operationId: z.string().uuid().transform((id) => id.toLowerCase()),
  expectedProjectRoot: z.string().min(1),
  args: z.object({
    title: z.string().optional(),
    summary: z.string().optional(),
    concept: z.string().optional(),
    htmlBase64: inlinePageBase64.optional(),
    path: z.string().min(1).optional(),
  }).strict().refine((a) => (a.htmlBase64 === undefined) !== (a.path === undefined), {
    message: "Give exactly one of htmlBase64 or path.",
  }),
}).strict();
const ReviseStandalonePageBody = z.object({
  operationId: z.string().uuid().transform((id) => id.toLowerCase()),
  expectedProjectRoot: z.string().min(1),
  artifactId: z.string().trim().min(1).max(128),
  htmlBase64: inlinePageBase64,
  reason: z.string().trim().min(1).max(4096),
  ackCommentIds: pageRevisionFeedbackIdsSchema.optional(),
}).strict();
const ReadStandaloneDecisionBody = z.object({
  expectedProjectRoot: z.string().min(1),
  decisionId: z.string().min(1),
  waitMs: z.number().int().min(1).max(MAX_DECISION_WAIT_MS).optional(),
}).strict();
const ReplyStandaloneCommentBody = standaloneReplyInputSchema.extend({
  operationId: z.string().uuid().transform((id) => id.toLowerCase()),
  expectedProjectRoot: z.string().min(1),
}).strict();
const ReadStandalonePageFeedbackBody = z.object({
  expectedProjectRoot: z.string().min(1),
  artifactId: z.string().min(1),
  waitMs: z.number().int().min(1).max(MAX_PAGE_FEEDBACK_WAIT_MS).optional(),
}).strict();

const RetirementBody = z.object({
  artifactId: z.string().min(1), expectedVersion: z.number().int().positive(),
  expectedStatus: z.enum(["draft", "reviewing", "approved", "rejected", "revised", "superseded", "retracted", "obsolete"]),
  door: z.enum(["withdraw", "revise"]), mode: z.enum(["retract", "obsolete"]), reason: z.string().trim().min(1),
}).strict();

const ReviewPostOperationBody = z.discriminatedUnion("action", [
  z.object({ action: z.literal("reserve"), identity: reviewPostIdentitySchema, repost: z.boolean() }).strict(),
  z.object({ action: z.literal("sending"), lease: reviewPostLeaseSchema, identity: reviewPostIdentitySchema }).strict(),
  z.object({ action: z.literal("failed"), lease: reviewPostLeaseSchema }).strict(),
  // #344 — the lease is the authority: only the live coordinator that holds it
  // and never invoked send can reach this. Kept distinct from "failed" so an
  // older client's reserved-only release keeps its narrow meaning.
  z.object({ action: z.literal("unsent"), lease: reviewPostLeaseSchema }).strict(),
  z.object({ action: z.literal("unknown"), lease: reviewPostLeaseSchema }).strict(),
  z.object({ action: z.literal("succeeded"), lease: reviewPostLeaseSchema, result: reviewPostResultSchema }).strict(),
]);

// BB8 — wire-input validation for the typed-object signatures AA1
// introduced. AA1's typing protected only in-process callers; routes
// that pass req.body straight through still crashed with TypeError if
// `description` came in as undefined or non-string. A 500 isn't the
// right shape — these are validation errors. Zod gives us a clean 400
// with a structured code the wrapper can act on, plus first-line
// safety against malformed JSON shapes. Mirrors the validation tier
// the public `/api/philosophy/seed` route already does inline.
const RecordRejectedBody = z.object({
  description: z.string().min(1),
  reason: z.string().optional(),
  sourceArtifactId: z.string().optional(),
  concept: z.string().optional(),
});
// #620/#625 — a terminal stance (store/stance-add.ts), one transaction in FileStore.addStance.
const AddStanceBody = z.object({
  concept: z.string().min(1),
  reason: z.string().min(1),
  addedVia: z.enum(["cli", "mcp"]),
  requestedBy: z.enum(["user", "unknown"]),
  maxRows: z.number().int().positive(),
  // #866 slice 2 — inert agent suggestions (record_stance); the store cleans
  // and caps them. Never `aliases`: the strict schema keeps refusing that.
  suggestedAliases: z.array(z.string()).max(12).optional(),
}).strict();
const RecordApprovedBody = z.object({
  description: z.string().min(1),
  concept: z.string().optional(),
});

// S2 — parity: the internal mutating routes (createArtifact / addComment /
// recordDecisionRequest) used to forward `await c.req.json()` straight to the
// store with no validation, so a malformed body (non-string title, etc.) hit a
// `.trim()` and 500'd instead of a clean 400. Bearer-gated and no injection
// sink (the store builds objects field-by-field), so this is robustness, not a
// live vuln — but it brings them up to the same tier as the memory routes.
// `.passthrough()` keeps every optional field the store reads (parentId,
// version, target, intent, …) untouched.
// #162 — a `secretWarnings` key in a create-artifact body still passes
// through here (older wrappers send it) but is IGNORED: FileStore.
// createArtifact scans `content` authoritatively and recomputes, so a
// bearer-authed caller can neither suppress nor forge warnings.
const CreateArtifactBody = z
  .object({
    id: z.string().min(1),
    type: z.string().min(1),
    title: z.string().min(1),
    content: z.record(z.string(), z.unknown()),
    // #206 (I1) — the raw feature tag rides the wire explicitly (the store
    // normalizes it to a slug on arrival). .passthrough() would carry it
    // anyway, but declaring it keeps the internal contract honest.
    feature: z.string().optional(),
    // #533 — the presenting agent's label (normalized by the store).
    presentedBy: z.string().optional(),
    // #572 slice A — a decision's normalized brief pin (the store shape-checks
    // it and omits anything that isn't a BriefRef).
    briefRef: z.unknown().optional(),
  })
  .passthrough();
const AddCommentBody = z
  .object({
    id: z.string().min(1),
    artifactId: z.string().min(1),
    content: z.string(),
    author: z.enum(["human", "agent"]),
  })
  .passthrough();
const RecordDecisionBody = z.record(z.string(), z.unknown()); // must be an object; shape is the store's concern
// R1 (#279) — the landed-review stamp. Mirrors PostedReviewRecord; `.strict()`
// is deliberate here (unlike the .passthrough() bodies above) because this
// record exists only to be MATCHED later — an unknown key is a caller bug, not
// a forward-compatible extension.
const PostedReviewBody = z
  .object({
    pr: z.string().min(1),
    prNumber: z.number().int().nonnegative(),
    owner: z.string().optional(),
    repo: z.string().optional(),
    event: z.enum(["COMMENT", "REQUEST_CHANGES", "APPROVE"]),
    reviewId: z.number(),
    url: z.string(),
    postedAt: z.string().min(1),
    commentCount: z.number().int().nonnegative(),
  })
  .strict();
// #470 — the operation route body. Strict: nothing but the call identity and,
// for a claim, the allowances it names plus the client's own resolution.
const OperationBody = z.object({
  callFingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  admission: z.object({
    exceptionIds: z.array(z.string().min(1)).min(1).max(8),
    toolName: z.string().min(1),
    snapshot: ProposalSnapshotSchema,
    preconditions: z.array(ProposalPreconditionSchema),
    trace: z.record(z.string(), z.unknown()).optional(),
    block: z.record(z.string(), z.unknown()).optional(),
  }).strict().optional(),
}).strict();
// Preference-setter bodies — validated against the SHARED enum schemas so the
// internal route rejects a poison value the same way /api/preferences does.
const AutonomyPostBody = z.object({ level: AutonomyLevelSchema });
const DetailDensityPostBody = z.object({ density: DetailDensitySchema });
const PersonaPostBody = z.object({ persona: PersonaSchema });

async function parseJsonBody<T>(
  c: Context,
  schema: z.ZodType<T>,
): Promise<{ ok: true; data: T } | { ok: false; res: Response }> {
  try {
    return { ok: true, data: schema.parse(await c.req.json()) };
  } catch (err) {
    const message = err instanceof z.ZodError ? err.issues[0]?.message ?? "invalid body" : "invalid JSON";
    return { ok: false, res: c.json({ error: message, code: ERROR_CODES.validation_error }, 400) };
  }
}

// H2-2 (#145) — guard ONLY the JSON parse for the internal routes that
// destructure a bare `await c.req.json()`. A non-JSON / null / array / scalar
// body used to throw (or throw on the subsequent destructure of null / silently
// proceed on a scalar) → an uncaught 500 or a wrong 200; return a clean 400
// instead. This does NOT own field-level validation — each route keeps its own
// downstream checks (FN5 optionId, D10 updates array, …) which still run on a
// successfully-parsed object and still produce their specific messages. Bearer
// auth is enforced by upstream middleware, so this never runs before the gate.
//
// `opts.allowEmpty` (H2-2 review) is for the ONE route (/register) that
// legitimately accepts an EMPTY body — "" ⇒ {} ⇒ 200. A body of literal
// `null` / `42` / `[]` is NOT empty and is still a 400. Reads via c.req.text()
// so empty is distinguishable from malformed (c.req.json() throws on both).
//
// SECURITY / contract note (Fix C): this does NOT strip a `__proto__` own
// property from the parsed object. That is safe TODAY only because every caller
// destructures NAMED fields and never `...spread`s the body nor uses its keys
// as map keys. A future route that spreads the body, or keys a map by it, must
// sanitize itself (see the `Object.create(null)` pattern in global-store.read)
// — do NOT assume this helper made the parsed body prototype-safe.
async function readJsonObject(
  c: Context,
  opts?: { allowEmpty?: boolean },
): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; res: Response }> {
  const invalidJson = () =>
    ({ ok: false as const, res: c.json({ error: "invalid JSON", code: ERROR_CODES.validation_error }, 400) });
  let raw: string;
  try {
    raw = await c.req.text();
  } catch {
    return invalidJson();
  }
  if (opts?.allowEmpty && raw.trim() === "") {
    return { ok: true, body: {} };
  }
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return invalidJson();
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return {
      ok: false,
      res: c.json({ error: "expected a JSON object body", code: ERROR_CODES.validation_error }, 400),
    };
  }
  return { ok: true, body: body as Record<string, unknown> };
}

type SessionMap = Map<string, FileStore>;
type BroadcastFn = (sessionId: string, event: any) => void;
type LogFn = (msg: string) => void;

/** #338 (F4) — the generic-500 arm of the two daemon `onError` handlers. The
 *  conflict mapping above it replaced Hono's default handler, which printed
 *  the stack; without this the next daemon-side bug would vanish into a bare
 *  `{error:"Internal server error"}`. The log line carries the route and the
 *  stack; the RESPONSE stays generic so no internal detail crosses the wire. */
function unexpectedRouteError(log: LogFn, c: Context, error: unknown): Response {
  const detail = error instanceof Error ? (error.stack ?? error.message) : String(error);
  log(`[route-error] ${c.req.method} ${c.req.path} → 500: ${detail}`);
  return c.json({ error: "Internal server error" }, 500);
}

/** #406/#408 review — a busy cross-process lock is an operational state, not
 *  a bug: answer 503 `lock_busy` (naming the lock and `deeppairing doctor`)
 *  instead of a generic 500, and leave a line in daemon.log. */
function lockBusyRouteError(log: LogFn, c: Context, error: NodeJS.ErrnoException & { path?: string }): Response {
  log(`[route-error] ${c.req.method} ${c.req.path} → 503 lock_busy: ${error.message}`);
  return c.json(lockBusyBody(error), 503);
}

/**
 * Y3' — sentinel returned by `requireStore()` when the session isn't
 * registered. The caller pattern is `const r = requireStore(c, sid); if
 * (!r.ok) return r.response;` — same shape across every route. 404 with
 * a structured code field (ERROR_CODES.session_not_registered) so DaemonClient (or any
 * future caller) can act on it without parsing prose.
 *
 * Pre-Y3' the helper silently `createSession()`-d on miss, which reopened
 * the U0.6 orphan-session class through the internal seam: a wrapper that
 * died and respawned with a slightly different sessionId, or a stale
 * webview reconnect, would mint an empty FileStore and clobber the merge
 * baseline. Now the only legitimate creator is /register; everything else
 * 404s loud.
 */
type StoreLookup = { ok: true; store: FileStore } | { ok: false; response: Response };

export interface SessionMeta {
  title: string;
  /** The displayed label: `explicitLabel` when set, else `derivedLabel`. */
  label?: string;
  /** #857 — from the latest registration's DEEPPAIRING_SESSION_LABEL. Wins. */
  explicitLabel?: string;
  /** #857 — the Claude Code session name a wrapper derived. Never beats explicit. */
  derivedLabel?: string;
  project: string;
  registeredAt: string;
  /**
   * Per-session-split — last time this session's wrapper touched an internal
   * route (register or any agent tool call). With >1 session bucket for a
   * project (concurrent Claude conversations), the companion picks the
   * most-recently-active session as its DEFAULT view instead of map-insertion
   * order. Optional so pre-split fixtures/daemons that never set it are
   * tolerated (the selector falls back to registeredAt / insertion order).
   */
  lastActivity?: string;
}

/**
 * S1 — the two root-app session READS (the multi-session companion UI uses
 * these to merge artifacts across sessions). Factored out of daemon.ts so the
 * X-Project-Hash gate is wired together with the handlers in ONE testable unit:
 * previously they lived as bare app.use/app.get on daemon.ts's import-time app,
 * untestable, so a reorder/typo could silently un-gate the full-state read.
 * /api/live-session returns getFullState() — every artifact, comment, decision —
 * so a stale tab on a daemon serving a DIFFERENT project must not read it.
 */
export function createActiveSessionRoutes(
  sessions: SessionMap,
  sessionMeta: Map<string, SessionMeta>,
  daemonHash: string | undefined,
  /** D8 (M8) — registered-wrapper set for the honest `live` flag. Optional so
   *  route-logic fixtures don't thread it (undefined ⇒ every session reports live). */
  activeSessions?: Set<string>,
  /** #338 (F4) — daemon log sink for unexpected route errors. Optional so
   *  route-logic fixtures don't thread it (undefined ⇒ silent). */
  logFn?: LogFn,
  /** #460 — per-session change counter (bumped by the daemon's broadcast on
   *  every state-changing event). Optional: without it the field is omitted and
   *  clients fall back to `artifactCount` as the change signal. `epoch` (#464
   *  review) is random per daemon process: the counter restarts at 0 on a
   *  daemon restart and could climb back to a value a tab cached, so clients
   *  compare (epoch, revision), never the bare number. */
  sessionRevisions?: { epoch: string; counts: Map<string, number> },
  /** #711 gate 5 — the durable End state of a standalone review owned by this
   *  project (undefined for every other session). Throws on a damaged marker. */
  reviewState?: (sessionId: string) => StandaloneReviewState | undefined,
  /** Whether more than one connection recently used this session. */
  hasSharedConnections?: (sessionId: string) => boolean,
): Hono {
  const app = new Hono();
  app.onError((error, c) => {
    if (error instanceof StandaloneCloseoutError) return c.json({ error: error.message, code: error.code }, 409);
    if (isFileLockError(error)) return lockBusyRouteError(logFn ?? (() => {}), c, error);
    if (isSessionReviewConflictError(error)) {
      return c.json({ error: "session_review_conflict", code: ERROR_CODES.session_review_conflict, message: error.message }, 409);
    }
    return unexpectedRouteError(logFn ?? (() => {}), c, error);
  });
  const gate = projectHashGate(daemonHash);
  app.use("/api/active-sessions", gate);
  app.use("/api/live-session/*", gate);

  app.get("/api/active-sessions", (c) => {
    // #711 gate 5 — End is decided by the durable marker, not by membership in
    // the live map. This catalog only walks the live map, so `endedSessions`
    // lists WARM ended reviews (store still installed); cold ended reviews are
    // simply absent and reach history through /api/sessions. A review whose
    // marker cannot be verified fails closed and is never attachable.
    const endedSessions: Array<{ sessionId: string; title: string; endedAt: string }> = [];
    const unverifiedSessions: Array<{ sessionId: string; code: string }> = [];
    const list = Array.from(sessions.entries()).flatMap(([id, store]) => {
      const meta = sessionMeta.get(id);
      let review: StandaloneReviewState | undefined;
      try {
        review = reviewState?.(id);
      } catch (error) {
        if (error instanceof StandaloneCloseoutError) unverifiedSessions.push({ sessionId: id, code: error.code });
        else logFn?.(`[active-sessions] omitted standalone review ${id}: ${errorMessage(error)}`);
        return [];
      }
      if (review?.state === "ended") {
        endedSessions.push({ sessionId: id, title: meta?.title ?? id, endedAt: review.endedAt });
        return [];
      }
      return [{
        sessionId: id,
        title: meta?.title ?? id,
        ...(meta?.label ? { label: meta.label } : {}),
        project: meta?.project ?? "",
        artifactCount: store.getArtifacts().length,
        // A tab may comment on a sibling's card without subscribing to its
        // socket. Let the existing session poll report that owner's save state.
        ...(store.hasPendingCommentSaveFailure() ? { commentsUnsaved: true } : {}),
        // D8 (M8) — honest liveness. The data map deliberately retains
        // unregistered sessions (readable history); the UI needs to know
        // which still have a REGISTERED wrapper so dead sessions stop
        // wearing a live green dot forever. Fixtures without the set report
        // live (matches old-daemon behavior the client also tolerates).
        live: activeSessions ? activeSessions.has(id) : true,
        // Per-session-split — the default-view selector picks the
        // most-recently-active LIVE session when a project has >1 bucket.
        // Falls back to registeredAt for pre-activity sessions.
        lastActivity: meta?.lastActivity ?? meta?.registeredAt,
        // #460 — the sibling change signal (status changes + comments too).
        ...(sessionRevisions ? { revision: sessionRevisions.counts.get(id) ?? 0, revisionEpoch: sessionRevisions.epoch } : {}),
        ...(review ? { reviewState: review.state } : {}),
        ...(hasSharedConnections?.(id) ? { sharedConnections: true } : {}),
      }];
    });
    return c.json({
      sessions: list,
      ...(endedSessions.length ? { endedSessions } : {}),
      ...(unverifiedSessions.length ? { unverifiedSessions } : {}),
    });
  });

  // A6a — serve a single live session's state directly from the in-memory store
  // so the companion UI's MultiAgentSync can merge artifacts across sessions.
  app.get("/api/live-session/:sessionId", (c) => {
    const sessionId = c.req.param("sessionId");
    const store = sessions.get(sessionId);
    if (!store) return c.json({ error: "unknown_session" }, 404);
    let review: StandaloneReviewState | undefined;
    try {
      review = reviewState?.(sessionId);
    } catch (error) {
      // A damaged marker is the typed 409; any other unreadable review is not live.
      if (error instanceof StandaloneCloseoutError) throw error;
      return c.json({ error: "unknown_session" }, 404);
    }
    if (review?.state === "ended") {
      return c.json({ error: "This standalone review has ended.", code: ERROR_CODES.session_ended, endedAt: review.endedAt }, 409);
    }
    return c.json(store.getFullState());
  });

  return app;
}

export function createDaemonRoutes(
  sessions: SessionMap,
  sessionMeta: Map<string, SessionMeta>,
  createSession: (sessionId: string) => FileStore,
  broadcast: BroadcastFn,
  logFn?: LogFn,
  /**
   * Y3' — daemon's projectRoot (the directory it was spawned for). When a
   * wrapper registers with `expectedProjectRoot` set, /register refuses
   * with 403 if it doesn't match. Defends against the port-adoption foot-
   * gun: wrapper for project A connects to daemon serving project B
   * (because daemon-A failed to spawn / port collision) and silently
   * writes A's artifacts into B's store.
   */
  daemonProjectRoot?: string,
  /**
   * II1 — shared-secret token required on every `/api/internal/*` route.
   * Pre-II1 the internal routes were completely unauthenticated. A malicious
   * npm package run by the user's normal dev workflow could curl localhost
   * and `POST /api/internal/sessions/{id}/register` then inject fake
   * "human-approved" artifacts or poison the rejection memory. The
   * X-Project-Hash gate fired on public routes only; internal was wide open.
   *
   * Daemon generates this on startup (`crypto.randomBytes(32).hex`), writes
   * it into `.deeppairing/daemon.json` with mode 0600, and only the same
   * uid can read it. Wrappers (DaemonClient) read it from the same file and
   * send it as `Authorization: Bearer <token>`. Other local processes
   * without read access to daemon.json get a 401 — closing the entire
   * local-process-as-attacker class without adding any UX friction.
   *
   * Optional so test fixtures that don't care about auth (which is most of
   * them — the auth concern is at the daemon boundary, not the route logic)
   * skip the check by passing undefined.
   */
  authToken?: string,
  /**
   * C-3 — the set of sessions with a LIVE registered wrapper, distinct from
   * the `sessions` data map (which deliberately retains a session's store
   * after unregister so the companion UI can keep reading it). /register adds,
   * /unregister removes. The daemon's idle-shutdown keys on this set + the UI
   * client count — NOT on `sessions.size`, which is monotonic and so kept the
   * daemon alive forever (one leaked node process per project ever opened).
   * Optional so route-logic test fixtures don't have to thread it.
   */
  activeSessions?: Set<string>,
  /**
   * #470 — the daemon's in-memory stance-exception registry. Optional so
   * route-logic fixtures don't thread it. These INTERNAL routes only ever
   * register wrappers, inspect (read-only) and run admitted operations; none of
   * them can grant (A1 — granting is the public human route's job alone).
   */
  stanceExceptions?: StanceExceptionRegistry,
  refreshCompanionLink?: () => number,
  /**
   * #680 slice 3 — told when a session's wrapper registers or leaves (and the
   * session is no longer live), so the page file watch starts or stops with it.
   */
  onSessionLifecycle?: (sessionId: string, event: "registered" | "unregistered") => void,
  standaloneCloseout?: StandaloneCloseout,
  pageFeedbackPresence?: PageFeedbackPresence,
) {
  // U0.6 — same diagnostic seam as routes.ts. Wrapper-side mutations log
  // here; we want both UI clicks and agent-driven status updates in one log.
  const log: LogFn = logFn ?? (() => {});
  const app = new Hono();
  app.onError((error, c) => {
    if (error instanceof StandaloneCloseoutError) {
      return c.json({ error: error.message, code: error.code }, 409);
    }
    if (isFileLockError(error)) return lockBusyRouteError(log, c, error);
    if (isSessionReviewConflictError(error)) {
      return c.json({ error: "session_review_conflict", code: ERROR_CODES.session_review_conflict, message: error.message }, 409);
    }
    return unexpectedRouteError(log, c, error);
  });

  // II1 — auth gate. Runs before any handler. When the route construction
  // didn't supply an authToken (test fixtures), the gate is a no-op so the
  // existing route tests don't have to thread the token.
  if (authToken) {
    app.use("/api/internal/*", async (c, next) => {
      const auth = c.req.header("Authorization");
      const expected = `Bearer ${authToken}`;
      if (auth !== expected) {
        log(`[internal-auth] 401 — bad/missing Authorization header path=${c.req.path}`);
        return c.json(
          {
            error: "Missing or invalid Authorization header. Internal routes require the daemon's shared secret.",
            code: ERROR_CODES.daemon_auth_required,
          },
          401,
        );
      }
      await next();
    });
  }

  // B2 — agent-activity heartbeat. Every internal request IS the agent's
  // wrapper doing something (check_feedback polls, artifact writes, comment
  // acks), so it's the honest liveness signal the TurnIndicator was previously
  // guessing at from artifact timestamps (which go quiet during a long edit
  // run). Broadcast a throttled `agent_activity` per session; the UI shows
  // "Agent working · Nm" from it. Runs AFTER the bearer gate above (Hono
  // middleware order) and skips failed requests so unauthenticated probes
  // can't light the indicator.
  const lastActivityBroadcastAt = new Map<string, number>();
  const AGENT_ACTIVITY_THROTTLE_MS = 5_000;
  const handledStandaloneActivity = new WeakSet<Context>();
  /** #857 — admitted writes that are metadata only and never signal activity. */
  const silentActivity = new WeakSet<Context>();
  function noteActivity(sid: string): void {
    const now = Date.now();
    // Per-session-split — stamp lastActivity on EVERY successful internal
    // request (not throttled) so the companion's default-view selector always
    // reflects the truly-most-recent session. Cheap: a single Map write.
    const meta = sessionMeta.get(sid);
    if (meta) meta.lastActivity = new Date(now).toISOString();
    if (now - (lastActivityBroadcastAt.get(sid) ?? 0) < AGENT_ACTIVITY_THROTTLE_MS) return;
    lastActivityBroadcastAt.set(sid, now);
    broadcast(sid, { type: "agent_activity", at: new Date(now).toISOString() });
  }
  function standaloneStateForStore(store: FileStore) {
    const sid = store.getSessionId();
    if (standaloneCloseout && daemonProjectRoot && isStandaloneSessionForProject(sid, daemonProjectRoot)) {
      return standaloneCloseout.state(sid);
    }
  }
  /** Only real use counts: a presentation, or feedback actually handed over. */
  function noteConnectionUse(c: Context, sid: string, delivered?: unknown): void {
    if (delivered !== undefined && !(Array.isArray(delivered) && delivered.length > 0)) return;
    stanceExceptions?.noteWork(sid, c.req.header(REGISTRATION_HEADER));
  }
  app.use("/api/internal/sessions/*", async (c, next) => {
    await next();
    // Exact standalone reads are silent. Guarded writers signal only while
    // they hold admission, before End could commit.
    if (c.res.status >= 400 || handledStandaloneActivity.has(c) || silentActivity.has(c) || (c.req.method === "POST" &&
      /^\/api\/internal\/sessions\/[a-zA-Z0-9_-]+\/(?:open-review|read-decision|read-page-feedback|present-options|present-page|revise-page|reply-comment)$/.test(c.req.path))) return;
    const sid = c.req.path.match(/^\/api\/internal\/sessions\/([a-zA-Z0-9_-]+)(\/|$)/)?.[1];
    if (!sid) return;
    const store = sessions.get(sid);
    if (store) {
      // Preserve a successful read or project-setting write even when its
      // review marker is unreadable; neither revives the ended review.
      // Only a verifiably open review can signal agent activity.
      try {
        const review = standaloneStateForStore(store);
        if (review && review.state !== "open") return;
      } catch { return; }
    }
    noteActivity(sid);
  });

  /**
   * Y3' — lookup helper. Returns the store or a 404 response. Only
   * /register may call createSession; every other route uses this.
   */
  function requireStore(c: Context, sessionId: string): StoreLookup {
    const store = sessions.get(sessionId);
    if (!store) {
      log(`[internal] 404 — session not registered: sid=${sessionId} path=${c.req.path}`);
      const message = isStandaloneSessionId(sessionId)
        ? `Standalone review ${sessionId} is not loaded. Use ${cliInvocation(`resume ${sessionId}`)} to reopen it.`
        : `Session ${sessionId} is not registered. The wrapper must POST /api/internal/sessions/:sessionId/register before any other call.`;
      return {
        ok: false,
        response: c.json(
          {
            error: message,
            code: ERROR_CODES.session_not_registered,
          },
          404,
        ),
      };
    }
    return { ok: true, store };
  }

  async function withStandaloneWrite(c: Context, sessionId: string, run: () => Response | Promise<Response>,
    replayEnded?: () => Response | undefined): Promise<Response> {
    const release = standaloneCloseout?.admitWrite(sessionId);
    if (standaloneCloseout && !release) {
      if (standaloneCloseout.state(sessionId).state === "ended") {
        return replayEnded?.() ?? c.json({ error: "This standalone review has ended.", code: ERROR_CODES.session_ended }, 409);
      }
      return c.json({ error: "This standalone review is closing. Retry after closeout settles.", code: ERROR_CODES.session_closing }, 409);
    }
    try {
      const response = await run();
      if (response.status < 400) {
        if (!silentActivity.has(c)) noteActivity(sessionId);
        handledStandaloneActivity.add(c);
      }
      return response;
    } finally {
      release?.();
    }
  }

  function withSessionWrite(c: Context, store: FileStore, run: () => Response | Promise<Response>): Response | Promise<Response> {
    return withSessionIdWrite(c, store.getSessionId(), run);
  }

  function withSessionIdWrite(c: Context, sessionId: string, run: () => Response | Promise<Response>): Response | Promise<Response> {
    if (!standaloneCloseout || !daemonProjectRoot || !isStandaloneSessionForProject(sessionId, daemonProjectRoot)) return run();
    return withStandaloneWrite(c, sessionId, run);
  }

  // --- Session lifecycle ---

  function installSession(sessionId: string, meta: { title?: string; project?: string; label?: unknown; derivedLabel?: unknown }): FileStore {
    let store = sessions.get(sessionId);
    if (!store) {
      store = createSession(sessionId);
      sessions.set(sessionId, store);
    }
    // #857 — the latest registration owns the explicit label; a derived label
    // (same Claude session, same transcript) carries over unless the
    // registration brings its own (`null` replays a clear).
    const explicitLabel = normalizeSessionLabel(meta.label);
    const derivedLabel = meta.derivedLabel === null ? undefined
      : typeof meta.derivedLabel === "string" ? normalizeSessionLabel(meta.derivedLabel)
      : sessionMeta.get(sessionId)?.derivedLabel;
    const label = explicitLabel ?? derivedLabel;
    sessionMeta.set(sessionId, {
      title: meta.title ?? sessionId,
      ...(label ? { label } : {}),
      ...(explicitLabel ? { explicitLabel } : {}),
      ...(derivedLabel ? { derivedLabel } : {}),
      project: meta.project ?? "",
      registeredAt: new Date().toISOString(),
      lastActivity: new Date().toISOString(),
    });
    return store;
  }

  function reviewDir(projectRoot: string, sessionId: string): string {
    return path.join(projectRoot, ".deeppairing", "sessions", sessionId);
  }

  function verifyStandaloneDirectory(c: Context, projectRoot: string, sessionId: string, expectedProjectRoot = projectRoot): Response | undefined {
    if (expectedProjectRoot !== projectRoot || !isStandaloneSessionForProject(sessionId, projectRoot)) {
      return c.json({
        error: "This standalone session does not belong to the daemon's project.", code: ERROR_CODES.project_mismatch,
      }, 403);
    }
    if (!fs.lstatSync(reviewDir(projectRoot, sessionId), { throwIfNoEntry: false })?.isDirectory()) {
      return c.json({
        error: "Standalone session does not exist in this project.", code: ERROR_CODES.session_not_registered,
      }, 404);
    }
  }

  if (authToken && daemonProjectRoot && standaloneCloseout) {
    app.get("/api/internal/sessions/:sessionId/review-state", (c) => {
      const sessionId = c.req.param("sessionId");
      const invalid = verifyStandaloneDirectory(c, daemonProjectRoot, sessionId);
      if (invalid) return invalid;
      const { state } = standaloneCloseout.state(sessionId);
      handledStandaloneActivity.add(c);
      return c.json({ state });
    });
  }

  // A shell command can disappear before it receives its response. Give it a
  // browser link without leaving a wrapper registered or granting stance authority.
  if (authToken && daemonProjectRoot && refreshCompanionLink) {
    const projectRoot = daemonProjectRoot;
    function resumeRequired(c: Context, sessionId: string, command: string): Response {
      return c.json({
        error: `Resume this standalone session with "deeppairing resume ${sessionId}", then retry ${command}.`,
        code: ERROR_CODES.session_not_registered,
      }, 404);
    }
    function requireWarmStandaloneStore(c: Context, expectedProjectRoot: string, sessionId: string, command: string): StoreLookup {
      const invalid = verifyStandaloneDirectory(c, projectRoot, sessionId, expectedProjectRoot);
      if (invalid) return { ok: false, response: invalid };
      const store = sessions.get(sessionId);
      if (!store) return { ok: false, response: resumeRequired(c, sessionId, command) };
      return { ok: true, store };
    }
    function endedReceipt(c: Context, sessionId: string,
      read: (snapshot: () => StandaloneReplaySnapshot) => object | null): Response | undefined {
      try {
        const result = read(() => readStandaloneReplaySnapshot(projectRoot, sessionId));
        // These three routes are already excluded from the activity middleware.
        if (result) return c.json(result);
      } catch {
        return c.json({ error: "The saved standalone operation could not be verified. Check the review's session files.",
          code: ERROR_CODES.session_review_conflict }, 409);
      }
    }
    app.post("/api/internal/sessions/:sessionId/open-review", async (c) => {
      const parsed = await parseJsonBody(c, OpenStandaloneReviewBody);
      if (!parsed.ok) return parsed.res;
      const sessionId = c.req.param("sessionId");
      if (parsed.data.expectedProjectRoot !== daemonProjectRoot || !isStandaloneSessionForProject(sessionId, daemonProjectRoot)) {
        return c.json({ error: "This standalone session does not belong to the daemon's project.", code: ERROR_CODES.project_mismatch }, 403);
      }
      const dir = reviewDir(projectRoot, sessionId);
      const existing = fs.lstatSync(dir, { throwIfNoEntry: false });
      if (parsed.data.mode === "resume" && !existing?.isDirectory()) {
        return c.json({ error: "Standalone session does not exist in this project.", code: ERROR_CODES.session_not_registered }, 404);
      }
      if (parsed.data.mode === "open" && (existing || sessions.has(sessionId))) {
        return c.json({ error: "Standalone session already exists. Resume it instead." }, 409);
      }
      if (parsed.data.mode === "resume") {
        const state = standaloneCloseout?.state(sessionId);
        if (state?.state === "ended") return c.json({ sessionId, endedAt: state.endedAt });
        if (state?.state === "closing") {
          return c.json({ error: "This standalone review is closing. Retry after closeout settles.", code: ERROR_CODES.session_closing }, 409);
        }
      }
      if (!sessions.has(sessionId) || !sessionMeta.has(sessionId)) installSession(sessionId, {});
      refreshCompanionLink();
      // A resumed standalone review re-arms the file watch for its live
      // file-backed pages (e.g. after a daemon restart). No wrapper lease.
      try { onSessionLifecycle?.(sessionId, "registered"); } catch { /* never blocks the link */ }
      return c.json({ sessionId });
    });
    app.post("/api/internal/sessions/:sessionId/present-options", async (c) => {
      const parsed = await parseJsonBody(c, PresentStandaloneOptionsBody);
      if (!parsed.ok) return parsed.res;
      const sessionId = c.req.param("sessionId");
      const invalid = verifyStandaloneDirectory(c, projectRoot, sessionId, parsed.data.expectedProjectRoot);
      if (invalid) return invalid;
      return withStandaloneWrite(c, sessionId, async () => {
        const store = sessions.get(sessionId) ?? installSession(sessionId, {});
        const port = refreshCompanionLink();
        const result = await presentStandaloneOptions(daemonProjectRoot, store, parsed.data.operationId, parsed.data.args, port,
          (event) => broadcast(sessionId, event));
        return c.json(result);
      }, () => endedReceipt(c, sessionId, (snapshot) =>
        replayEndedStandaloneOptions(projectRoot, sessionId, parsed.data.operationId, parsed.data.args, snapshot)));
    });
    app.post("/api/internal/sessions/:sessionId/present-page", async (c) => {
      const parsed = await parseJsonBody(c, PresentStandalonePageBody);
      if (!parsed.ok) return parsed.res;
      const sessionId = c.req.param("sessionId");
      const invalid = verifyStandaloneDirectory(c, projectRoot, sessionId, parsed.data.expectedProjectRoot);
      if (invalid) return invalid;
      const { htmlBase64, ...rest } = parsed.data.args;
      let html: string | undefined;
      if (htmlBase64 !== undefined) {
        const bytes = Buffer.from(htmlBase64, "base64");
        if (bytes.length > PAGE_HTML_MAX_BYTES) {
          return c.json({
            error: `The page is ${bytes.length} bytes, over the ${PAGE_HTML_MAX_BYTES}-byte page cap. Trim it, and use a new request ID for the changed input.`,
            code: ERROR_CODES.body_too_large,
          }, 413);
        }
        html = bytes.toString("utf8");
      }
      const input = { ...rest, ...(html !== undefined ? { html } : {}) };
      return withStandaloneWrite(c, sessionId, async () => {
        const store = sessions.get(sessionId) ?? installSession(sessionId, {});
        const port = refreshCompanionLink();
        // A replay emits no artifact event, so resync the watch on cold retries.
        try { onSessionLifecycle?.(sessionId, "registered"); } catch { /* never blocks the present */ }
        const result = await presentStandalonePage(projectRoot, store, parsed.data.operationId,
          input, port, (event) => broadcast(sessionId, event));
        return c.json(result);
      }, () => endedReceipt(c, sessionId, (snapshot) =>
        replayEndedStandalonePage(projectRoot, sessionId, parsed.data.operationId, input, snapshot)));
    });
    app.post("/api/internal/sessions/:sessionId/reply-comment", async (c) => {
      const parsed = await parseJsonBody(c, ReplyStandaloneCommentBody);
      if (!parsed.ok) return parsed.res;
      const { expectedProjectRoot, operationId, ...input } = parsed.data;
      const sessionId = c.req.param("sessionId");
      const invalid = verifyStandaloneDirectory(c, projectRoot, sessionId, expectedProjectRoot);
      if (invalid) return invalid;
      const store = sessions.get(sessionId);
      if (!store && (standaloneCloseout?.state(sessionId).state ?? "open") === "open") {
        return resumeRequired(c, sessionId, "reply-comment");
      }
      return withStandaloneWrite(c, sessionId, () => {
        if (!store) return resumeRequired(c, sessionId, "reply-comment");
        return c.json(replyStandaloneComment(projectRoot, store, operationId, input, (event) => broadcast(sessionId, event)));
      }, () => endedReceipt(c, sessionId, (snapshot) =>
        replayEndedStandaloneReply(projectRoot, sessionId, operationId, input, snapshot)));
    });
    app.post("/api/internal/sessions/:sessionId/revise-page", async (c) => {
      const parsed = await parseJsonBody(c, ReviseStandalonePageBody);
      if (!parsed.ok) return parsed.res;
      const { expectedProjectRoot, operationId, artifactId, htmlBase64, reason, ackCommentIds } = parsed.data;
      const sessionId = c.req.param("sessionId");
      const invalid = verifyStandaloneDirectory(c, projectRoot, sessionId, expectedProjectRoot);
      if (invalid) return invalid;
      const store = sessions.get(sessionId);
      if (!store && (standaloneCloseout?.state(sessionId).state ?? "open") === "open") {
        return resumeRequired(c, sessionId, "revise-page");
      }
      const bytes = Buffer.from(htmlBase64, "base64");
      if (bytes.length > PAGE_HTML_MAX_BYTES) {
        return c.json({
          error: `The page is ${bytes.length} bytes, over the ${PAGE_HTML_MAX_BYTES}-byte page cap. Trim it, and use a new request ID for the changed input.`,
          code: ERROR_CODES.body_too_large,
        }, 413);
      }
      // Keep request identity exact even for a caller outside the CLI.
      // The UTF-8 round trip rejects invalid bytes and noncanonical encodings.
      const html = bytes.toString("utf8");
      if (Buffer.from(html, "utf8").toString("base64") !== htmlBase64) {
        return c.json({ error: "The page must be valid UTF-8 HTML encoded as canonical base64." }, 400);
      }
      const input = { artifactId, html, reason, ackCommentIds };
      return withStandaloneWrite(c, sessionId, async () => {
        if (!store) return resumeRequired(c, sessionId, "revise-page");
        const result = await reviseStandalonePage(projectRoot, store, operationId, input,
          (event) => broadcast(sessionId, event));
        return c.json(result);
      }, () => endedReceipt(c, sessionId, (snapshot) =>
        replayEndedStandaloneRevision(projectRoot, sessionId, operationId, input, snapshot)));
    });
    // #711 gate 6 — an ended review's exact reads come from disk only. The
    // strict replay reader proves the history End validated; the load-only
    // session snapshot renders it. No store, watch, lease or activity is
    // touched, so warm and cold ended reviews answer byte-for-byte alike.
    function endedSnapshot(c: Context, sessionId: string): { view: SessionSnapshotView } | { response: Response } | undefined {
      if (standaloneCloseout?.state(sessionId).state !== "ended") return;
      let view: SessionSnapshotView | null;
      try {
        readStandaloneReplaySnapshot(projectRoot, sessionId);
        view = FileStore.openSessionSnapshot(projectRoot, sessionId);
      } catch {
        return { response: c.json({ error: "The ended standalone review's history could not be verified. Check the review's session files.",
          code: ERROR_CODES.session_review_conflict }, 409) };
      }
      if (!view) {
        return { response: c.json({ error: "Standalone session does not exist in this project.", code: ERROR_CODES.session_not_registered }, 404) };
      }
      return { view };
    }
    type DecisionSource = Pick<SessionSnapshotView, "getDecision" | "getArtifacts" | "getSessionMemory">;
    function exactDecision(source: DecisionSource, sessionId: string, decisionId: string) {
      const decision = source.getDecision(decisionId);
      const artifacts = decision ? source.getArtifacts() : [];
      const artifact = decision && artifacts.find((a) =>
        a.sessionId === sessionId && a.type === "decision" && a.id === decision.artifactId &&
        (a.content as { decisionId?: string } | null)?.decisionId === decisionId);
      return decision && artifact ? { decision, artifact, artifacts } : undefined;
    }
    function settledDecision({ decision, artifact, artifacts }: NonNullable<ReturnType<typeof exactDecision>>) {
      if (decision.response) return "resolved" as const;
      if (!decisionCanAcceptAnswer(artifact.status) || classifyClosedDecision(artifact, artifacts)) return "closed" as const;
    }
    function decisionRead(source: DecisionSource, sessionId: string, found: NonNullable<ReturnType<typeof exactDecision>>,
      waitStatus: StandaloneDecisionRead["waitStatus"]): StandaloneDecisionRead {
      return {
        ...decisionFeedback(found.decision),
        sessionId,
        artifactStatus: found.artifact.status,
        recordedRejections: source.getSessionMemory().rejectedApproaches
          .filter((entry) => entry.sourceArtifactId === found.artifact.id)
          .map(({ description, reason }) => ({ description, reason })),
        ...(waitStatus === undefined ? {} : { waitStatus }),
      };
    }
    app.post("/api/internal/sessions/:sessionId/read-decision", async (c) => {
      const signal = c.req.raw.signal;
      const parsed = await parseJsonBody(c, ReadStandaloneDecisionBody);
      if (!parsed.ok) return parsed.res;
      const { expectedProjectRoot, decisionId, waitMs } = parsed.data;
      const deadline = performance.now() + (waitMs ?? 0);
      const sessionId = c.req.param("sessionId");
      const invalid = verifyStandaloneDirectory(c, projectRoot, sessionId, expectedProjectRoot);
      if (invalid) return invalid;
      const readEnded = (): Response => {
        const ended = endedSnapshot(c, sessionId);
        // End never reverts: a marker that vanished mid-request is damaged history.
        if (!ended) {
          return c.json({ error: "The standalone review's End marker disappeared. Review its session files before retrying.",
            code: ERROR_CODES.session_marker_invalid }, 409);
        }
        if ("response" in ended) return ended.response;
        const found = exactDecision(ended.view, sessionId, decisionId);
        if (!found) {
          return c.json({ error: "Decision does not exist in this standalone session.", code: ERROR_CODES.decision_not_in_session }, 404);
        }
        return c.json(decisionRead(ended.view, sessionId, found, waitMs === undefined ? undefined : settledDecision(found) ?? "session_ended"));
      };
      if (standaloneCloseout?.state(sessionId).state === "ended") return readEnded();
      const lookup = requireWarmStandaloneStore(c, expectedProjectRoot, sessionId, "read-decision");
      if (!lookup.ok) return lookup.response;
      const { store } = lookup;
      let idleRefreshed = false;
      while (!signal.aborted) {
        // Inspect the choice after resolve/flush. Arm inside the lock so a
        // committed choice cannot fall between the snapshot and subscription.
        const read = await withDecisionResolveLock(store, async () => {
          if (signal.aborted) return null;
          // The marker check and waiter registration are synchronous. Once
          // ended, the answer comes from disk, never from this warm store.
          if (standaloneCloseout?.state(sessionId).state === "ended") return { ended: true as const };
          const found = exactDecision(store, sessionId, decisionId);
          if (!found) return null;
          let waitStatus: StandaloneDecisionRead["waitStatus"];
          if (waitMs !== undefined) {
            const remaining = deadline - performance.now();
            waitStatus = settledDecision(found);
            if (waitStatus === undefined && remaining > 0) {
              // Give an accepted wait a fresh idle interval without a wrapper lease.
              if (!idleRefreshed) {
                refreshCompanionLink();
                idleRefreshed = true;
              }
              return { wake: store.waitForFeedback(Math.ceil(remaining), signal, "review_end") };
            }
            waitStatus ??= "timed_out";
          }
          return { result: decisionRead(store, sessionId, found, waitStatus) };
        });
        if (signal.aborted) break;
        if (!read) {
          return c.json({ error: "Decision does not exist in this standalone session.", code: ERROR_CODES.decision_not_in_session }, 404);
        }
        if ("ended" in read) return readEnded();
        if (read.result) return c.json(read.result);
        // Do not hold the lock while waiting for the browser to resolve.
        await read.wake;
      }
      return c.body(null, 408);
    });
    app.post("/api/internal/sessions/:sessionId/read-page-feedback", async (c) => {
      const signal = c.req.raw.signal;
      const parsed = await parseJsonBody(c, ReadStandalonePageFeedbackBody);
      if (!parsed.ok) return parsed.res;
      const { expectedProjectRoot, artifactId, waitMs } = parsed.data;
      const deadline = performance.now() + (waitMs ?? 0);
      const sessionId = c.req.param("sessionId");
      const invalid = verifyStandaloneDirectory(c, projectRoot, sessionId, expectedProjectRoot);
      if (invalid) return invalid;
      const render = (result: ReturnType<typeof readPageFeedback>): Response => {
        if (!result) return c.json({ error: "Page does not exist in this standalone session.", code: ERROR_CODES.artifact_not_in_session }, 404);
        if (result === "metadata_too_large") return c.json({ error: "Page feedback metadata exceeds the response cap.", code: ERROR_CODES.body_too_large }, 413);
        return c.json(result);
      };
      const readEnded = (companionSeen: boolean, captured?: ReturnType<typeof readPageFeedback>): Response => {
        const ended = endedSnapshot(c, sessionId);
        if (!ended) return c.json({ error: "The standalone review's End marker disappeared. Review its session files before retrying.", code: ERROR_CODES.session_marker_invalid }, 409);
        if ("response" in ended) return ended.response;
        // A wait can consume a refusal just before End commits. Its snapshot
        // then omits that notice, so keep the already captured delivery after
        // validating End. The wait captured and bounded the ended wording
        // before consumption, without changing the ordinary live response.
        if (captured && captured !== "metadata_too_large") {
          return render(captured);
        }
        return render(readPageFeedback(ended.view, artifactId, waitMs === undefined ? undefined
          : { waitStatus: "session_ended", companionSeen }, { ended: true }));
      };
      const consumeFileWatchRef = (store: FileStore, fileWatchRef: FileWatchNoticeRef): "ok" | "ended" | "unadmitted" => {
        const release = standaloneCloseout?.admitWrite(sessionId);
        if (standaloneCloseout && !release) {
          return standaloneCloseout.state(sessionId).state === "ended" ? "ended" : "unadmitted";
        }
        try {
          store.acknowledgeFileWatchNotices([fileWatchRef]);
          return "ok";
        } finally {
          release?.();
        }
      };
      const readLive = (store: FileStore, wait?: { waitStatus: PageFeedbackWaitStatus; companionSeen: boolean }): Response => {
        const { result, fileWatchRef } = readPageFeedbackWithNotices(store, artifactId, wait);
        if (fileWatchRef && consumeFileWatchRef(store, fileWatchRef) === "ended") {
          return readEnded(wait?.companionSeen ?? pageFeedbackPresence?.snapshot(sessionId).connected ?? false);
        }
        return render(result);
      };
      if (standaloneCloseout?.state(sessionId).state === "ended") {
        return readEnded(pageFeedbackPresence?.snapshot(sessionId).connected ?? false);
      }
      const lookup = requireWarmStandaloneStore(c, expectedProjectRoot, sessionId, "read-page-feedback");
      if (!lookup.ok) return lookup.response;
      if (waitMs === undefined) return readLive(lookup.store);
      const result = await waitForPageFeedback({
        store: lookup.store, artifactId, deadline, signal, presence: pageFeedbackPresence,
        isEnded: () => standaloneCloseout?.state(sessionId).state === "ended",
        onWait: () => { refreshCompanionLink(); },
        consumeNotice: (ref) => consumeFileWatchRef(lookup.store, ref),
      });
      if (result.kind === "aborted") return c.body(null, 408);
      if (result.kind === "ended") return readEnded(result.companionSeen);
      // An End that committed while this await resumed still wins the result.
      if (standaloneCloseout?.state(sessionId).state === "ended") {
        return readEnded(result.result && result.result !== "metadata_too_large" ? result.result.companionSeen ?? false : false,
          "consumedEndedResult" in result ? result.consumedEndedResult : undefined);
      }
      return render(result.result);
    });
  }

  app.post("/api/internal/sessions/:sessionId/register", async (c) => {
    const sessionId = c.req.param("sessionId");
    // H2-2 review — /register is the one route that legitimately accepts an
    // empty body (wrapper may POST nothing) → {}. But a literal `null`/`42`
    // parsed successfully and then `body.expectedProjectRoot` threw a
    // TypeError (500) or a scalar body silently 200'd. allowEmpty keeps ""⇒{}
    // while rejecting non-object bodies.
    const parsedReg = await readJsonObject(c, { allowEmpty: true });
    if (!parsedReg.ok) return parsedReg.res;
    const body = parsedReg.body as { expectedProjectRoot?: string; title?: string; project?: string; label?: unknown; derivedLabel?: unknown };
    // Y3' — project binding handshake. When the wrapper provides
    // `expectedProjectRoot`, refuse if it doesn't match the daemon's own
    // root. Both response and the 403 echo `projectRoot` so the wrapper
    // can sanity-check what daemon it's actually talking to.
    if (
      typeof body.expectedProjectRoot === "string" &&
      daemonProjectRoot &&
      body.expectedProjectRoot !== daemonProjectRoot
    ) {
      log(
        `[register] 403 — project mismatch: sid=${sessionId} ` +
        `wrapper.expected=${body.expectedProjectRoot} daemon.actual=${daemonProjectRoot}`,
      );
      return c.json(
        {
          error: `Daemon serves ${daemonProjectRoot}, not ${body.expectedProjectRoot}. The wrapper likely adopted the wrong daemon (port collision); restart it.`,
          code: ERROR_CODES.project_mismatch,
          projectRoot: daemonProjectRoot,
        },
        403,
      );
    }
    // Standalone reviews are opened or resumed without a wrapper registration.
    // Inspect the exact review before any store, lease or watcher can be installed.
    if (isStandaloneSessionId(sessionId)) {
      if (daemonProjectRoot) {
        if (!isStandaloneSessionForProject(sessionId, daemonProjectRoot)) {
          return c.json({ error: "This standalone session does not belong to the daemon's project.", code: ERROR_CODES.project_mismatch }, 403);
        }
        const directory = path.join(daemonProjectRoot, ".deeppairing", "sessions", sessionId);
        if (!fs.lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) {
          return c.json({ error: "Standalone session does not exist in this project.", code: ERROR_CODES.session_not_registered }, 404);
        }
        const state = standaloneCloseout?.state(sessionId).state;
        if (state === "ended") {
          return c.json({ error: "This standalone review has ended.", code: ERROR_CODES.session_ended }, 409);
        }
        if (state === "closing") {
          return c.json({ error: "This standalone review is closing. Retry after closeout settles.", code: ERROR_CODES.session_closing }, 409);
        }
      }
      return c.json({
        error: `Standalone reviews cannot register a wrapper. Use ${cliInvocation(`resume ${sessionId}`)} to read this review.`,
        code: ERROR_CODES.session_not_registered,
      }, 409);
    }
    const store = installSession(sessionId, body);
    // C-3 — mark this session's wrapper as live so idle-shutdown holds off.
    activeSessions?.add(sessionId);
    // #470 (§5) — the daemon ISSUES the registration: an id embedding its
    // instance, and a per-registration secret the wrapper echoes on every call.
    const registration = stanceExceptions?.register(sessionId, { split: (body as { splitMode?: unknown }).splitMode === true });
    try { onSessionLifecycle?.(sessionId, "registered"); } catch { /* never blocks registration */ }
    return c.json({
      status: "registered",
      sessionId,
      projectRoot: daemonProjectRoot,
      state: store.getFullState(),
      ...(registration ?? {}),
    });
  });

  // Rename a session
  app.post("/api/internal/sessions/:sessionId/rename", async (c) => {
    const sessionId = c.req.param("sessionId");
    const parsed = await readJsonObject(c);
    if (!parsed.ok) return parsed.res;
    const { title } = parsed.body as { title: string };
    return withSessionIdWrite(c, sessionId, () => {
      const meta = sessionMeta.get(sessionId);
      if (meta) meta.title = title;
      broadcast(sessionId, { type: "session_renamed", sessionId, title });
      return c.json({ status: "renamed" });
    });
  });

  // #857 — update the DERIVED display label after registration (the wrapper
  // derives it from the Claude Code session name, which can appear or change
  // later). Memory-only display metadata, normalized like the register-time
  // label, and ranked below an explicit label.
  app.post("/api/internal/sessions/:sessionId/label", async (c) => {
    const sessionId = c.req.param("sessionId");
    const parsed = await readJsonObject(c);
    if (!parsed.ok) return parsed.res;
    const label = normalizeSessionLabel((parsed.body as { label?: unknown }).label);
    // An unknown session 404s with session_not_registered, so the wrapper
    // re-registers (replaying its label) instead of labeling nothing.
    const r = requireStore(c, sessionId);
    if (!r.ok) return r.response;
    // Metadata only: admitted like any session write, but it is not agent
    // activity, so it must not reorder the companion's session list.
    silentActivity.add(c);
    return withSessionWrite(c, r.store, () => {
      // A wrapper whose registration a newer split registration evicted no
      // longer speaks for the session.
      const token = c.req.header(REGISTRATION_HEADER);
      if (stanceExceptions && token && stanceExceptions.resolveToken(token)?.sessionId !== sessionId) {
        return c.json({ status: "ignored" });
      }
      const meta = sessionMeta.get(sessionId);
      if (meta) {
        if (label) meta.derivedLabel = label;
        else delete meta.derivedLabel;
        // An explicit label from any registration always wins.
        const shown = meta.explicitLabel ?? meta.derivedLabel;
        if (shown) meta.label = shown;
        else delete meta.label;
      }
      return c.json({ status: "labeled" });
    });
  });

  app.post("/api/internal/sessions/:sessionId/unregister", async (c) => {
    const sessionId = c.req.param("sessionId");
    return withSessionIdWrite(c, sessionId, () => {
      const store = sessions.get(sessionId);
      if (store) store.forceFlush();
      // Don't delete from the data map — the session's store stays so the web UI
      // can keep reading it. But DO drop it from the active set: with the wrapper
      // gone, the daemon may idle-shut once the UI client also disconnects.
      // #470 (§5) — "ended" means the registration is absent from the live map.
      // #499 review P2 — with a registry, the session stays active while ANY of
      // its registrations is live: a late shutdown from an evicted wrapper, or
      // one of two fallback-mode wrappers leaving, must not mark it inactive.
      const stillLive = stanceExceptions ? stanceExceptions.unregister(sessionId, c.req.header(REGISTRATION_HEADER)) : false;
      if (!stillLive) {
        activeSessions?.delete(sessionId);
        try { onSessionLifecycle?.(sessionId, "unregistered"); } catch { /* never blocks unregistration */ }
      }
      return c.json({ status: "unregistered" });
    });
  });

  // AA2 — DaemonClient hits this after auto-recovering from a 404
  // session_not_registered. Wrapper-side recovery is invisible to the
  // browser otherwise — the WS keeps streaming on the same socket so the
  // companion UI never knows its optimistic state may be stale. Broadcasting
  // `daemon_resumed` lets the connected clients refetch full state.
  app.post("/api/internal/sessions/:sessionId/recovered", async (c) => {
    const sessionId = c.req.param("sessionId");
    const r = requireStore(c, sessionId);
    if (!r.ok) return r.response;
    return withSessionWrite(c, r.store, () => {
      log(`[recovered] sid=${sessionId} — wrapper auto-re-registered after a 404`);
      broadcast(sessionId, { type: "daemon_resumed", sessionId });
      return c.json({ status: "broadcast" });
    });
  });

  // --- Artifacts ---

  app.post("/api/internal/sessions/:sessionId/artifacts", async (c) => {
    const sessionId = c.req.param("sessionId");
    const r = requireStore(c, sessionId);
    if (!r.ok) return r.response;
    const parsed = await parseJsonBody(c, CreateArtifactBody);
    if (!parsed.ok) return parsed.res;
    return withSessionWrite(c, r.store, () => {
      let artifact: ReturnType<typeof r.store.createArtifact>;
      try {
        artifact = r.store.createArtifact(parsed.data as Parameters<typeof r.store.createArtifact>[0]);
      } catch (err) {
        // #680 slice 3 (review P2-2) — the supersede compare-and-swap lost.
        if (err instanceof ParentSupersededError) {
          return c.json({
            error: err.message,
            code: ERROR_CODES.parent_superseded,
            parentId: err.parentId,
            ...(err.successorId ? { successorId: err.successorId } : {}),
            ...(err.successorVersion ? { successorVersion: err.successorVersion } : {}),
            successorFromFile: err.successorFromFile,
          }, 409);
        }
        throw err;
      }
      noteConnectionUse(c, r.store.getSessionId());
      broadcast(r.store.getSessionId(), { type: "artifact_created", artifact });
      return c.json({ artifact });
    });
  });

  app.get("/api/internal/sessions/:sessionId/artifacts", (c) => {
    const r = requireStore(c, c.req.param("sessionId"));
    if (!r.ok) return r.response;
    return c.json({ artifacts: r.store.getArtifacts() });
  });

  // V-fix — HUMAN-driven status-change drain (mirrors comments/unacknowledged
  // + comments/acknowledge). check_feedback reads these once then acks so the
  // agent gets an observable per-artifact "art_X is now approved" signal.
  app.get("/api/internal/sessions/:sessionId/artifacts/status-changes", (c) => {
    const r = requireStore(c, c.req.param("sessionId"));
    if (!r.ok) return r.response;
    return c.json({ artifacts: r.store.getUnacknowledgedStatusChanges() });
  });

  app.post("/api/internal/sessions/:sessionId/artifacts/status-changes/acknowledge", async (c) => {
    const r = requireStore(c, c.req.param("sessionId"));
    if (!r.ok) return r.response;
    // NIT — a non-JSON/null body used to make c.req.json() throw → 500. Return
    // a clean 400 instead.
    const body = await c.req.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return c.json({ error: "Expected a JSON body with { ids: string[] }", code: ERROR_CODES.validation_error }, 400);
    }
    const { ids } = body as { ids?: unknown };
    return withSessionWrite(c, r.store, () => {
      r.store.acknowledgeStatusChanges(Array.isArray(ids) ? ids : []);
      noteConnectionUse(c, r.store.getSessionId(), ids ?? []);
      return c.json({ status: "acknowledged" });
    });
  });

  // #680 slice 3 — file-watch notice acknowledgement (mirrors status-changes
  // acknowledge above). The notices themselves ride on the artifact records.
  app.post("/api/internal/sessions/:sessionId/artifacts/file-watch/acknowledge", async (c) => {
    const r = requireStore(c, c.req.param("sessionId"));
    if (!r.ok) return r.response;
    const body = await c.req.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return c.json({ error: "Expected a JSON body with { refs: FileWatchNoticeRef[] }", code: ERROR_CODES.validation_error }, 400);
    }
    const { refs } = body as { refs?: unknown };
    const str = (v: unknown) => (typeof v === "string" ? v : undefined);
    const clean = (Array.isArray(refs) ? refs : [])
      .filter((x): x is Record<string, unknown> => !!x && typeof x === "object" && typeof (x as { artifactId?: unknown }).artifactId === "string")
      .map((x) => ({
        artifactId: x.artifactId as string,
        ...(str(x.recordedAt) !== undefined ? { recordedAt: str(x.recordedAt) } : {}),
        ...(str(x.refusedAt) !== undefined ? { refusedAt: str(x.refusedAt) } : {}),
        ...(str(x.refusedDigest) !== undefined ? { refusedDigest: str(x.refusedDigest) } : {}),
      }));
    return withSessionWrite(c, r.store, () => {
      r.store.acknowledgeFileWatchNotices(clean);
      return c.json({ status: "acknowledged" });
    });
  });

  // #176 (Option A) — render-failure drain (mirrors status-changes above).
  // check_feedback reads pending client-reported diagram failures once, then
  // acks so the agent gets the "visual X on artifact Y failed to render" signal
  // exactly once. The RECORD path is the browser's PUBLIC /api/render-failures
  // route straight onto the daemon's FileStore — no internal record route.
  app.get("/api/internal/sessions/:sessionId/render-failures", (c) => {
    const r = requireStore(c, c.req.param("sessionId"));
    if (!r.ok) return r.response;
    return c.json({ failures: r.store.getUnacknowledgedRenderFailures?.() ?? [] });
  });

  app.post("/api/internal/sessions/:sessionId/render-failures/acknowledge", async (c) => {
    const r = requireStore(c, c.req.param("sessionId"));
    if (!r.ok) return r.response;
    const body = await c.req.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return c.json({ error: "Expected a JSON body with { keys: [{artifactId, visualId}] }", code: ERROR_CODES.validation_error }, 400);
    }
    const { keys } = body as { keys?: unknown };
    const clean = Array.isArray(keys)
      ? keys.filter((k): k is { artifactId: string; visualId: string } => {
          const o = k as Record<string, unknown> | null;
          return !!o && typeof o === "object" &&
            typeof o.artifactId === "string" && typeof o.visualId === "string";
        })
      : [];
    return withSessionWrite(c, r.store, () => {
      r.store.acknowledgeRenderFailures?.(clean);
      return c.json({ status: "acknowledged" });
    });
  });

  // #569 pilot task A (#553/#572) — the worker-stop drain. check_feedback reads
  // this session's undelivered worker-subagent gate stops, then marks them
  // delivered, so the lead hears each one exactly once. A notice, never a
  // grant: nothing here changes a stance or an allowance.
  app.get("/api/internal/sessions/:sessionId/worker-stops", (c) => {
    const r = requireStore(c, c.req.param("sessionId"));
    if (!r.ok) return r.response;
    const sessionId = r.store.getSessionId();
    if (!standaloneCloseout || !daemonProjectRoot || !isStandaloneSessionForProject(sessionId, daemonProjectRoot)) {
      return c.json(r.store.getUndeliveredWorkerStops?.() ?? { stops: [] });
    }
    let release: (() => void) | undefined;
    try {
      release = standaloneCloseout.admitWrite(sessionId);
    } catch (error) {
      if (!(error instanceof StandaloneCloseoutError) || error.code !== ERROR_CODES.session_marker_invalid) throw error;
    }
    if (!release) {
      handledStandaloneActivity.add(c);
      return c.json(r.store.getUndeliveredWorkerStops?.({ readOnly: true }) ?? { stops: [] });
    }
    try {
      const response = c.json(r.store.getUndeliveredWorkerStops?.() ?? { stops: [] });
      noteActivity(sessionId);
      handledStandaloneActivity.add(c);
      return response;
    } finally {
      release();
    }
  });

  app.post("/api/internal/sessions/:sessionId/worker-stops/delivered", async (c) => {
    const r = requireStore(c, c.req.param("sessionId"));
    if (!r.ok) return r.response;
    const body = await c.req.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return c.json({ error: "Expected a JSON body with { ids: string[] }", code: ERROR_CODES.validation_error }, 400);
    }
    const { ids } = body as { ids?: unknown };
    const clean = Array.isArray(ids) ? ids.filter((x): x is string => typeof x === "string").slice(0, 200) : [];
    return withSessionWrite(c, r.store, () => {
      r.store.markWorkerStopsDelivered?.(clean);
      return c.json({ status: "delivered" });
    });
  });

  app.post("/api/internal/sessions/:sessionId/artifacts/:artifactId/retire", async (c) => {
    const sessionId = c.req.param("sessionId");
    const r = requireStore(c, sessionId);
    if (!r.ok) return r.response;
    const parsed = await parseJsonBody(c, RetirementBody);
    if (!parsed.ok) return parsed.res;
    if (parsed.data.artifactId !== c.req.param("artifactId")) return c.json({ error: "artifactId mismatch", code: ERROR_CODES.validation_error }, 400);
    // An exact retry can repair the durable retirement marker, so it also needs admission.
    return withSessionWrite(c, r.store, () => {
      const result = r.store.retireArtifact(parsed.data as RetirementInput);
      if (result.kind === "committed" || (result.kind === "already_retired" && result.repaired)) {
        const owner = r.store.getSessionId();
        broadcast(owner, { type: "artifact_content_updated", artifact: result.artifact });
        broadcast(owner, { type: "artifact_updated", artifactId: result.artifact.id, status: result.artifact.status });
        if (result.marker && result.markerAdded) broadcast(owner, { type: "comment_added", comment: result.marker });
      }
      return c.json(result);
    });
  });

  app.post("/api/internal/sessions/:sessionId/artifacts/:artifactId/status", async (c) => {
    const sessionId = c.req.param("sessionId");
    const artifactId = c.req.param("artifactId");
    const r = requireStore(c, sessionId);
    if (!r.ok) return r.response;
    const bodyR = await readJsonObject(c);
    if (!bodyR.ok) return bodyR.res;
    const { status, reason } = bodyR.body as {
      status: Parameters<typeof r.store.updateArtifactStatus>[1];
      reason?: Parameters<typeof r.store.updateArtifactStatus>[2];
    };
    if (reason === "agent_retract" || reason === "agent_obsolete" || reason === "agent_withdraw") {
      return c.json({ error: "Use the guarded retirement operation", code: ERROR_CODES.validation_error }, 400);
    }
    return withSessionWrite(c, r.store, () => {
      const owner = r.store.getSessionId();
      const target = r.store.getArtifacts().find((a) => a.id === artifactId);
      log(
        `[status:internal] sid=${owner} artifactId=${artifactId} ` +
        `targetFound=${!!target} fromStatus=${target?.status ?? "(missing)"} ` +
        `toStatus=${status} reason=${reason ?? "unspecified"}`,
      );
      r.store.updateArtifactStatus(artifactId, status, reason);
      r.store.forceFlush();
      broadcast(owner, { type: "artifact_updated", artifactId, status, reason: reason ?? "unspecified" });
      return c.json({ status: "updated" });
    });
  });

  // D10 (H2) — agent marks plan step (or, #569, spec task) execution; UI
  // renders the live strip.
  app.post("/api/internal/sessions/:sessionId/artifacts/:artifactId/plan-progress", async (c) => {
    const sessionId = c.req.param("sessionId");
    const artifactId = c.req.param("artifactId");
    const r = requireStore(c, sessionId);
    if (!r.ok) return r.response;
    const bodyR = await readJsonObject(c);
    if (!bodyR.ok) return bodyR.res;
    const { updates, skeletonVisuals, skeletonReadAt } = bodyR.body as { updates?: unknown; skeletonVisuals?: unknown; skeletonReadAt?: unknown };
    if (!Array.isArray(updates)) return c.json({ error: "updates must be an array" }, 400);
    // D10 review — mirror the handler's validation (junk statuses would
    // persist, then silently vanish on the next restart when coercePlanStep
    // drops them). Bearer-authed callers only, but symmetry keeps it honest.
    const VALID = new Set(["pending", "in_progress", "done", "skipped"]);
    const clean = updates.filter(
      (u: any) => Number.isInteger(u?.stepIndex) && u.stepIndex >= 0 && VALID.has(u?.status),
    );
    // Skeleton plans (parity PR 3) — the MCP side's fresh LIVE code snapshot;
    // the store accepts only `skelcode-live:` visuals, only on a live plan
    // version, and only when this read is newer than the stored one.
    return withSessionWrite(c, r.store, () => {
      const artifact = r.store.updatePlanProgress(
        artifactId,
        clean,
        Array.isArray(skeletonVisuals)
          ? { skeletonVisuals, ...(typeof skeletonReadAt === "number" && Number.isFinite(skeletonReadAt) ? { skeletonReadAt } : {}) }
          : undefined,
      );
      // D10 review — not-found is a DOMAIN result, not a transport error:
      // DaemonClient.request throws on non-2xx, so a 404 here surfaced as an
      // opaque throw instead of the handler's crafted isError message (and the
      // client's null path was dead code). 200 + null, like :456's comment read.
      if (!artifact) return c.json({ artifact: null });
      // PF1 (verified): forceFlush here was 216ms of SYNC disk I/O per step
      // update ON THE HOT PATH — the broadcast below reads memory, nothing
      // downstream reads disk (unlike the status route, whose Stop hook DOES),
      // and updatePlanProgress already scheduleFlush'd. Progress is
      // reconstructible; the debounced flush is plenty.
      // Carries the FULL artifact: step statuses live in content, and the web
      // store patches content in place (artifact_updated only patches status).
      broadcast(r.store.getSessionId(), { type: "plan_progress_updated", artifact });
      return c.json({ artifact });
    });
  });

  app.post("/api/internal/sessions/:sessionId/artifacts/:artifactId/rename", async (c) => {
    const sessionId = c.req.param("sessionId");
    const r = requireStore(c, sessionId);
    if (!r.ok) return r.response;
    const parsed = await readJsonObject(c);
    if (!parsed.ok) return parsed.res;
    const { title } = parsed.body as { title: string };
    const artifactId = c.req.param("artifactId");
    return withSessionWrite(c, r.store, () => {
      r.store.renameArtifact(artifactId, title);
      // #686 P2d — carry the bumped updatedAt (a skeleton plan's approve token).
      const updatedAt = r.store.getArtifacts().find((a) => a.id === artifactId)?.updatedAt;
      broadcast(r.store.getSessionId(), { type: "artifact_renamed", artifactId, title, ...(updatedAt ? { updatedAt } : {}) });
      // Same shape as the companion's rename response (http/routes.ts).
      return c.json({ status: "renamed", ...(updatedAt ? { updatedAt } : {}) });
    });
  });

  // G1 (#198c) — stamp a withdrawn artifact's reason onto its content so the
  // status panel renders it inline. The withdraw_artifact tool reaches here via
  // DaemonClient after the status flip.
  app.post("/api/internal/sessions/:sessionId/artifacts/:artifactId/retract-reason", async (c) => {
    const sessionId = c.req.param("sessionId");
    const r = requireStore(c, sessionId);
    if (!r.ok) return r.response;
    const parsed = await readJsonObject(c);
    if (!parsed.ok) return parsed.res;
    const { reason } = parsed.body as { reason?: string };
    if (typeof reason !== "string" || reason.length === 0) {
      return c.json({ error: "reason is required", code: ERROR_CODES.validation_error }, 400);
    }
    const artifactId = c.req.param("artifactId");
    return withSessionWrite(c, r.store, () => {
      r.store.setRetractReason?.(artifactId, reason);
      // Full-artifact patch (the reason lives in content) — same shape as plan
      // progress / changeset review, so the panel repaints live.
      const art = r.store.getArtifacts().find((a) => a.id === artifactId);
      if (art) broadcast(r.store.getSessionId(), { type: "artifact_content_updated", artifact: art });
      return c.json({ status: "stamped" });
    });
  });

  // R1 (#279) — stamp a LANDED GitHub review into the session's posted-review
  // sidecar, so the authorization gate can refuse a duplicate post (round 13:
  // five calls, five reviews on one PR). Write-only; the read rides /state.
  // Zod-validated like every sibling internal route — a malformed body must
  // 400, not write a record the gate then can't match.
  app.post("/api/internal/sessions/:sessionId/posted-reviews", async (c) => {
    const r = requireStore(c, c.req.param("sessionId"));
    if (!r.ok) return r.response;
    const parsed = await parseJsonBody(c, PostedReviewBody);
    if (!parsed.ok) return parsed.res;
    return withSessionWrite(c, r.store, () => {
      r.store.recordPostedReview(parsed.data as Parameters<typeof r.store.recordPostedReview>[0]);
      return c.json({ status: "recorded" });
    });
  });

  // --- Comments ---

  // Journal transitions are synchronous local commits, not GitHub requests.
  // Upstream bearer/project gates and requireStore bind this to one session.
  app.post("/api/internal/sessions/:sessionId/review-post-operations", async c => {
    const r = requireStore(c, c.req.param("sessionId"));
    if (!r.ok) return r.response;
    const parsed = await parseJsonBody(c, ReviewPostOperationBody);
    if (!parsed.ok) return parsed.res;
    return withSessionWrite(c, r.store, () => {
      const body = parsed.data;
      const journal = r.store.reviewPosts;
      try {
        switch (body.action) {
          case "reserve": return c.json(journal.reserve(body.identity, body.repost));
          case "sending": journal.markSending(body.lease, body.identity); break;
          case "failed": journal.failBeforeSending(body.lease); break;
          case "unsent": journal.releaseUnsent(body.lease); break;
          case "unknown": journal.markUnknown(body.lease); break;
          case "succeeded": journal.succeed(body.lease, body.result); break;
        }
        return c.json({ status: "recorded" });
      } catch (err) {
        if (!(err instanceof ReviewPostJournalError)) throw err;
        return c.json({ error: err.message, code: ERROR_CODES.review_post_conflict, reason: err.reason }, 409);
      }
    });
  });

  app.post("/api/internal/sessions/:sessionId/comments", async (c) => {
    const sessionId = c.req.param("sessionId");
    const r = requireStore(c, sessionId);
    if (!r.ok) return r.response;
    const parsed = await parseJsonBody(c, AddCommentBody);
    if (!parsed.ok) return parsed.res;
    const params = parsed.data as Parameters<typeof r.store.addComment>[0];
    // params already has intent/parentCommentId when the MCP wrapper sends them
    // #187 — `verdictFeedback` is a SERVER-ONLY suppression flag (set only by the
    // status handler's own verdict note). AddCommentBody is `.passthrough()`, so
    // strip it here: no client (even a bearer-holding one) may suppress the
    // store's late-follow-up stamp by smuggling it through this route.
    delete (params as { verdictFeedback?: boolean }).verdictFeedback;
    const requestedId = params.id;
    return withSessionWrite(c, r.store, () => {
      let comment: ReturnType<FileStore["addComment"]>;
      try {
        comment = r.store.addComment(params);
      } catch (error) {
        if (error instanceof ReservedVerdictFeedbackIdError) {
          return c.json({ error: error.message, code: ERROR_CODES.validation_error }, 409);
        }
        throw error;
      }
      // U0.1 — a deduplicated comment has already been broadcast.
      if (comment.id === requestedId) broadcast(r.store.getSessionId(), { type: "comment_added", comment });
      return c.json({ comment });
    });
  });

  app.get("/api/internal/sessions/:sessionId/comments/unacknowledged", (c) => {
    const r = requireStore(c, c.req.param("sessionId"));
    if (!r.ok) return r.response;
    return c.json({ comments: r.store.getUnacknowledgedComments() });
  });

  app.post("/api/internal/sessions/:sessionId/comments/acknowledge", async (c) => {
    const r = requireStore(c, c.req.param("sessionId"));
    if (!r.ok) return r.response;
    // NIT — clean 400 on a malformed/null body instead of a 500 from json().
    const body = await c.req.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return c.json({ error: "Expected a JSON body with { ids: string[] }", code: ERROR_CODES.validation_error }, 400);
    }
    const { ids, delivered } = body as { ids?: unknown; delivered?: unknown };
    const snapshots = z.array(z.object({
      id: z.string(),
      resolvedAt: z.string().nullable().optional(),
      token: z.string().uuid().optional(),
      // #727 — the delivered re-anchor count (absent = 0).
      reanchors: z.number().int().nonnegative().optional(),
    })).optional().safeParse(delivered);
    if (!snapshots.success) {
      return c.json({ error: "Invalid delivered comment resolution state", code: ERROR_CODES.validation_error }, 400);
    }
    return withSessionWrite(c, r.store, () => {
      r.store.acknowledgeComments(Array.isArray(ids) ? ids : [], snapshots.data);
      noteConnectionUse(c, r.store.getSessionId(), ids ?? []);
      return c.json({ status: "acknowledged" });
    });
  });

  app.get("/api/internal/sessions/:sessionId/artifacts/:artifactId/comments", (c) => {
    const r = requireStore(c, c.req.param("sessionId"));
    if (!r.ok) return r.response;
    return c.json({ comments: r.store.getCommentsForArtifact(c.req.param("artifactId")) });
  });

  app.get("/api/internal/sessions/:sessionId/comments/:commentId", (c) => {
    const r = requireStore(c, c.req.param("sessionId"));
    if (!r.ok) return r.response;
    const comment = r.store.getComment(c.req.param("commentId"));
    return c.json({ comment: comment ?? null });
  });

  app.post("/api/internal/sessions/:sessionId/comments/:commentId/answered", async (c) => {
    const r = requireStore(c, c.req.param("sessionId"));
    if (!r.ok) return r.response;
    const parsed = await readJsonObject(c);
    if (!parsed.ok) return parsed.res;
    const { answerCommentId } = parsed.body as { answerCommentId: string };
    return withSessionWrite(c, r.store, () => {
      r.store.markCommentAnswered(c.req.param("commentId"), answerCommentId);
      // F1 — record the metric here because the MCP wrapper's broadcast is a no-op.
      if (daemonProjectRoot) {
        try { recordMetricEvent(daemonProjectRoot, { kind: "question_answered" }); } catch {}
      }
      return c.json({ status: "marked" });
    });
  });

  // #172 — agent-side suggestion state transitions (apply / counter / stamp the
  // insist). The MCP tool (answer_question) reaches here via DaemonClient.
  // F2 — STRICT Zod at the boundary (parity with every sibling internal route):
  // a hostile shape (`state:"obliterated"`, non-string reason, NaN version) is a
  // 400 that persists nothing. F1-defense — re-run the transition guard here so
  // a raw internal call can't counter-after-insist even if it bypasses the tool.
  app.post("/api/internal/sessions/:sessionId/comments/:commentId/suggestion", async (c) => {
    const r = requireStore(c, c.req.param("sessionId"));
    if (!r.ok) return r.response;
    const parsed = await parseJsonBody(c, SuggestionUpdateBodySchema);
    if (!parsed.ok) return parsed.res;
    const commentId = c.req.param("commentId");
    return withSessionWrite(c, r.store, () => {
      const existing = r.store.getComment(commentId);
      if (!existing?.suggestion) return c.json({ comment: null });
      const verdict = validateSuggestionTransition(existing.suggestion, parsed.data);
      if (!verdict.ok) return c.json({ error: verdict.message, code: verdict.code }, 409);
      const comment = r.store.updateCommentSuggestion(commentId, parsed.data);
      if (comment) broadcast(r.store.getSessionId(), { type: "comment_updated", comment });
      return c.json({ comment: comment ?? null });
    });
  });

  // G1 (#198b) — the agent links a fulfilling artifact to a human REQUEST. The
  // present_* tools reach here via DaemonClient.markRequestServed. No content
  // beyond the artifact id; the request record's servedByArtifactId is set so
  // the composer flips the request to a served state and it drops out of the
  // pending obligations.
  app.post("/api/internal/sessions/:sessionId/requests/:requestId/served", async (c) => {
    const r = requireStore(c, c.req.param("sessionId"));
    if (!r.ok) return r.response;
    const parsed = await readJsonObject(c);
    if (!parsed.ok) return parsed.res;
    const { artifactId } = parsed.body as { artifactId?: string };
    if (typeof artifactId !== "string" || artifactId.length === 0) {
      return c.json({ error: "artifactId is required", code: ERROR_CODES.validation_error }, 400);
    }
    const requestId = c.req.param("requestId");
    return withSessionWrite(c, r.store, () => {
      const linked = r.store.markRequestServed?.(requestId, artifactId) ?? false;
      // Broadcast only a real link, so a bad id doesn't fabricate a served pip.
      if (linked) broadcast(r.store.getSessionId(), { type: "request_served", requestId, artifactId });
      return c.json({ status: linked ? "served" : "not_found", linked });
    });
  });

  // F1 — sink for metric events the MCP server knows about but the daemon's
  // broadcast-tap can't see (the wrapper's broadcast is a no-op in standalone).
  // Today: real pre-flight blocks (the demo's synthetic block is daemon-side and
  // intentionally NOT counted). Whitelisted by kind so it can't be abused to
  // forge arbitrary counters.
  app.post("/api/internal/sessions/:sessionId/metrics", async (c) => {
    const r = requireStore(c, c.req.param("sessionId"));
    if (!r.ok) return r.response;
    const body = await c.req.json().catch(() => null);
    return withSessionWrite(c, r.store, () => {
      if (daemonProjectRoot && body?.kind === "preflight_block") {
        try {
          recordMetricEvent(daemonProjectRoot, {
            kind: "preflight_block",
            source: body.source === "team" ? "team" : "session",
          });
        } catch {}
      }
      // Phase-1 (D) — admitted near-misses, routed here from the MCP-server
      // process (whose broadcast is a no-op in standalone). Whitelisted by kind
      // so the sink can't be abused to forge arbitrary counters.
      if (daemonProjectRoot && body?.kind === "preflight_near_miss") {
        try {
          recordMetricEvent(daemonProjectRoot, {
            kind: "preflight_near_miss",
            source: body.source === "team" ? "team" : "session",
          });
        } catch {}
      }
      return c.json({ ok: true });
    });
  });

  /**
   * Q2 — sink for a REAL pre-flight block, routed from the MCP-server process.
   *
   * Structural gap this closes: the MCP server's `broadcast` is a no-op in
   * standalone (standalone.ts passes `noop`, because the daemon broadcasts on
   * its own mutations) — so `broadcast(result.block.broadcastEvent)` inside
   * preflightRejectedApproaches reached NOBODY on the production install path.
   * The gate's most distinctive moment fired invisibly; only the daemon-side
   * DEMO ever produced the hero toast. Handing the event here fans it out to
   * attached tabs and lands it in the durable block log (the create-daemon
   * broadcast tap owns that write, so there is exactly one persistence site).
   *
   * Whitelisted on `type` so this can't be used to inject arbitrary events
   * into a session's WS stream.
   */
  app.post("/api/internal/sessions/:sessionId/preflight-block", async (c) => {
    const sessionId = c.req.param("sessionId");
    const r = requireStore(c, sessionId);
    if (!r.ok) return r.response;
    const body = await c.req.json().catch(() => null);
    if (!body || body.type !== "preflight_blocked") {
      return c.json({ ok: false, reason: "not_a_preflight_block" }, 400);
    }
    return withSessionWrite(c, r.store, () => {
      // #470 — the daemon recomputes every stance-exception field (registration
      // from the issued token, digest, eligibility); the caller's copies are dropped.
      broadcast(sessionId, stanceExceptions ? stanceExceptions.prepareBlockEvent(sessionId, c.req.header(REGISTRATION_HEADER), body) : body);
      return c.json({ ok: true });
    });
  });

  // --- #470 Stance exceptions (agent side: inspect + the operation route) ---

  // §6 step 2 — read-only. Never consumes; lists only the CALLING
  // registration's active allowances for this call fingerprint.
  app.get("/api/internal/sessions/:sessionId/stance-exceptions", (c) => {
    const sessionId = c.req.param("sessionId");
    const r = requireStore(c, sessionId);
    if (!r.ok) return r.response;
    if (!stanceExceptions) return c.json({ candidates: [], inactive: [] });
    const fingerprint = c.req.query("fingerprint") ?? "";
    return c.json(stanceExceptions.inspect(sessionId, c.req.header(REGISTRATION_HEADER), fingerprint));
  });

  // §7 — the ONE authoritative operation route: replay/complete (no body
  // admission) or claim + create + follow-ups, all inside the session's queue.
  // Refusals are domain results (200 + status), like the plan-progress route.
  app.post("/api/internal/sessions/:sessionId/operations/:operationId", async (c) => {
    const sessionId = c.req.param("sessionId");
    const r = requireStore(c, sessionId);
    if (!r.ok) return r.response;
    const parsed = await parseJsonBody(c, OperationBody);
    if (!parsed.ok) return parsed.res;
    if (!stanceExceptions) return c.json({ status: "none" });
    const registry = stanceExceptions;
    // #711 — admit before enqueue: an admitted operation keeps its permit while
    // queued and through create, follow-ups, flushes and broadcasts, so End
    // waits for it; one arriving after the cutoff is refused before any write.
    return withSessionWrite(c, r.store, async () => {
      const outcome = await registry.runOperation(
        r.store.getSessionId(), r.store, c.req.header(REGISTRATION_HEADER), c.req.param("operationId"),
        parsed.data.callFingerprint, parsed.data.admission,
      );
      if (outcome.status === "inconsistent") return c.json(outcome, 409);
      return c.json(outcome);
    });
  });

  app.post("/api/internal/sessions/:sessionId/comments/:commentId/mark-resolved", async (c) => {
    const r = requireStore(c, c.req.param("sessionId"));
    if (!r.ok) return r.response;
    // H2-2 review — was `.catch(() => ({}))`: a literal `null` body parsed OK
    // then `const { resolvedAt } = null` threw a TypeError → 500. The real
    // client always sends an object (`{resolvedAt}`), so no empty-body affordance.
    const parsed = await readJsonObject(c);
    if (!parsed.ok) return parsed.res;
    const stamp = z.string().datetime().nullable().optional().safeParse(parsed.body.resolvedAt);
    if (!stamp.success) {
      return c.json({ error: "Expected resolvedAt to be an ISO timestamp or null", code: ERROR_CODES.validation_error }, 400);
    }
    const resolvedAt = stamp.data;
    return withSessionWrite(c, r.store, () => {
      const changed = r.store.markCommentHumanResolved(c.req.param("commentId"), resolvedAt);
      return c.json({ status: resolvedAt === null ? (changed ? "reopened" : "unchanged") : "resolved", changed });
    });
  });

  // --- Decisions ---

  app.post("/api/internal/sessions/:sessionId/decisions", async (c) => {
    const r = requireStore(c, c.req.param("sessionId"));
    if (!r.ok) return r.response;
    const parsed = await parseJsonBody(c, RecordDecisionBody);
    if (!parsed.ok) return parsed.res;
    return withSessionWrite(c, r.store, () => {
      // The wire body is deliberately loose (RecordDecisionBody = z.record;
      // present_options' upstream validator owns the real shape check) — the
      // C6c-typed param surface makes that laundering explicit.
      r.store.recordDecisionRequest(parsed.data as unknown as Parameters<typeof r.store.recordDecisionRequest>[0]);
      return c.json({ status: "recorded" });
    });
  });

  app.post("/api/internal/sessions/:sessionId/decisions/:decisionId/resolve", async (c) => {
    const sessionId = c.req.param("sessionId");
    const r = requireStore(c, sessionId);
    if (!r.ok) return r.response;
    const parsed = await readJsonObject(c);
    if (!parsed.ok) return parsed.res;
    const { optionId, reasoning, confidence, predictedOutcome } = parsed.body as {
      optionId?: unknown;
      reasoning?: string;
      confidence?: "low" | "medium" | "high";
      predictedOutcome?: string;
    };
    const decisionId = c.req.param("decisionId");
    // FN5 — require a non-empty optionId. Without this, a missing optionId
    // no-ops resolveDecision but the F2 guard (undefined !== undefined → false)
    // skipped its 400, so the route returned 200 "resolved" + broadcast
    // optionId:undefined while nothing was resolved.
    if (typeof optionId !== "string" || optionId.length === 0) {
      return c.json({ error: "optionId is required", code: ERROR_CODES.validation_error }, 400);
    }
    // #464 (Astra review) — the same ATOMIC check-and-resolve as the public
    // route (FileStore.resolveDecisionAtomic): same pick → true no-op 200;
    // different pick / closed elsewhere → 409 carrying the recorded winner;
    // unknown option → 400 (F2, FN5's fail-closed sibling). A missing record
    // stays a no-op (nothing to resolve), as before.
    // Serialized per store from the atomic write through its flush — see
    // withDecisionResolveLock.
    return withSessionWrite(c, r.store, () => withDecisionResolveLock(r.store, async () => {
      const prediction = confidence || predictedOutcome ? { confidence, predictedOutcome } : undefined;
      const outcome = r.store.resolveDecisionAtomic(decisionId, optionId, reasoning, prediction);
      // #484 review — a `resolved` write is settled exactly once: committed after
      // a durable flush, otherwise ROLLED BACK so memory matches disk (the 503 the
      // human saw stays true: no delivery, no false "already answered", no event).
      let committed = false;
      let settled = false; // #711 gate 1 — settled early, before the ledger step
      try {
        // #484 review — report only what is persisted (see the public route).
        // #492 — closed decision: 409 decision_closed, nothing written.
        if (outcome.kind === "closed") return c.json(closedResolveBody(outcome, decisionId), 409);
        if (outcome.kind === "same" || outcome.kind === "conflict") {
          await r.store.forceFlush();
          // #484 review — first successful persistence of an answer whose own
          // request failed: announce the recorded winner once (see public route).
          const late = r.store.takeResolutionAnnouncement(decisionId);
          if (late) {
            broadcast(sessionId, { type: "decision_resolved", decisionId, artifactId: late.artifactId, optionId: late.optionId, reasoning: late.reasoning, confidence: late.confidence, predictedOutcome: late.predictedOutcome });
          }
        }
        if (outcome.kind === "same") return c.json(staleResolveBody(outcome, decisionId));
        if (outcome.kind === "conflict") return c.json(staleResolveBody(outcome, decisionId), 409);
        if (outcome.kind === "invalid_option") {
          return c.json({ error: `optionId "${optionId}" is not an option of decision ${decisionId}`, code: ERROR_CODES.validation_error }, 400);
        }
        // #209 (J1) — carry the backing artifactId so the web's decision_resolved
        // handler can flip the status pill to `approved` in an open tab (the store
        // already advanced it on disk; this closes the live-update gap that left
        // this path — unlike the public route — broadcasting no artifactId at all).
        const artifactId = r.store.getDecision(decisionId)?.artifactId;
        // A response and its backing artifact are one authorization write. Flush
        // before the daemon claims success; app.onError maps a concurrent proposal
        // rewrite to the shared session_review_conflict 409, with no broadcast.
        try {
          await r.store.forceFlush();
        } catch (error) {
          // #490 — see the public route: a durably persisted answer is committed.
          if (!r.store.isResolutionDurable(decisionId)) throw error;
        }
        committed = true; // #484 review — durable: settle as committed
        // #711 gate 1 — settle now (the finally's call is then a no-op), then
        // publish the pick's ledger approval: only after the pick is proven on
        // disk, still inside this admission permit, so End's marker can never
        // precede it. A busy preferences lock leaves the saved pick
        // ledger-pending (retried by check_feedback / End), never refused.
        r.store.settleResolution(decisionId, true);
        settled = true;
        const { approval, ledgerPending } = await settlePickLedger(r.store, decisionId, log);
        r.store.takeResolutionAnnouncement(decisionId); // #484 review — announced now; a retry won't repeat it
        broadcast(sessionId, { type: "decision_resolved", decisionId, artifactId, optionId, reasoning, confidence, predictedOutcome });
        if (approval) {
          broadcast(sessionId, { type: "ledger_write", kind: "approved", description: approval.description, concept: approval.concept, sourceArtifactId: approval.artifactId });
        }
        return c.json({ status: "resolved", ...(ledgerPending ? { ledgerPending: true } : {}) });
      } finally {
        if (outcome.kind === "resolved" && !settled) await r.store.settleResolution(decisionId, committed);
      }
    }));
  });

  app.get("/api/internal/sessions/:sessionId/decisions/pending", (c) => {
    const r = requireStore(c, c.req.param("sessionId"));
    if (!r.ok) return r.response;
    return c.json({ decisions: r.store.getPendingDecisions() });
  });

  app.get("/api/internal/sessions/:sessionId/decisions/resolved", (c) => {
    const r = requireStore(c, c.req.param("sessionId"));
    if (!r.ok) return r.response;
    return c.json({ decisions: r.store.getResolvedDecisions() });
  });

  app.post("/api/internal/sessions/:sessionId/decisions/acknowledge", async (c) => {
    const r = requireStore(c, c.req.param("sessionId"));
    if (!r.ok) return r.response;
    // NIT — clean 400 on a malformed/null body instead of a 500 from json().
    const body = await c.req.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return c.json({ error: "Expected a JSON body with { ids: string[] }", code: ERROR_CODES.validation_error }, 400);
    }
    const { ids } = body as { ids?: unknown };
    return withSessionWrite(c, r.store, () => {
      r.store.acknowledgeDecisions(Array.isArray(ids) ? ids : []);
      noteConnectionUse(c, r.store.getSessionId(), ids ?? []);
      // Only a real decision record can produce a receipt in the companion.
      const known = (Array.isArray(ids) ? ids : []).filter((id: string) => r.store.getDecision(id));
      if (known.length > 0) {
        broadcast(r.store.getSessionId(), { type: "decisions_acknowledged", decisionIds: known });
      }
      return c.json({ status: "acknowledged" });
    });
  });

  app.get("/api/internal/sessions/:sessionId/decisions/:decisionId", (c) => {
    const r = requireStore(c, c.req.param("sessionId"));
    if (!r.ok) return r.response;
    return c.json({ decision: r.store.getDecision(c.req.param("decisionId")) });
  });

  app.get("/api/internal/sessions/:sessionId/decisions/:decisionId/response", (c) => {
    const r = requireStore(c, c.req.param("sessionId"));
    if (!r.ok) return r.response;
    return c.json({ response: r.store.getDecisionResponse(c.req.param("decisionId")) });
  });

  // --- Plan Reviews ---

  app.post("/api/internal/sessions/:sessionId/plan-reviews", async (c) => {
    const r = requireStore(c, c.req.param("sessionId"));
    if (!r.ok) return r.response;
    const parsed = await readJsonObject(c);
    if (!parsed.ok) return parsed.res;
    const { artifactId } = parsed.body as { artifactId: string };
    return withSessionWrite(c, r.store, () => {
      r.store.recordPlanReview(artifactId);
      return c.json({ status: "recorded" });
    });
  });

  app.post("/api/internal/sessions/:sessionId/plan-reviews/:artifactId/resolve", async (c) => {
    const r = requireStore(c, c.req.param("sessionId"));
    if (!r.ok) return r.response;
    const parsed = await readJsonObject(c);
    if (!parsed.ok) return parsed.res;
    const { verdict, feedback } = parsed.body as {
      verdict: Parameters<typeof r.store.resolvePlanReview>[1];
      feedback?: string;
    };
    return withSessionWrite(c, r.store, () => {
      r.store.resolvePlanReview(c.req.param("artifactId"), verdict, feedback);
      return c.json({ status: "resolved" });
    });
  });

  app.get("/api/internal/sessions/:sessionId/plan-reviews/pending", (c) => {
    const r = requireStore(c, c.req.param("sessionId"));
    if (!r.ok) return r.response;
    return c.json({ reviews: r.store.getPendingPlanReviews() });
  });

  app.get("/api/internal/sessions/:sessionId/plan-reviews/:artifactId/verdict", (c) => {
    const r = requireStore(c, c.req.param("sessionId"));
    if (!r.ok) return r.response;
    return c.json(r.store.getPlanReviewVerdict(c.req.param("artifactId")));
  });

  // --- Feedback long-poll ---

  app.get("/api/internal/sessions/:sessionId/wait-feedback", async (c) => {
    const r = requireStore(c, c.req.param("sessionId"));
    if (!r.ok) return r.response;
    const timeout = parseInt(c.req.query("timeout") ?? "30000", 10);
    const review = standaloneStateForStore(r.store);
    if (!review) await r.store.waitForFeedback(timeout);
    else if (review.state !== "ended") await r.store.waitForFeedback(timeout, undefined, "review_end");
    return c.json({ status: "complete" });
  });

  // --- State & metrics ---

  app.get("/api/internal/sessions/:sessionId/state", (c) => {
    const r = requireStore(c, c.req.param("sessionId"));
    if (!r.ok) return r.response;
    return c.json(r.store.getFullState(standaloneCloseout?.readOptions(r.store.getSessionId())));
  });

  app.get("/api/internal/sessions/:sessionId/review-post-state", (c) => {
    const r = requireStore(c, c.req.param("sessionId"));
    if (!r.ok) return r.response;
    try {
      return c.json(r.store.getReviewPostState());
    } catch (error) {
      // Other exceptions still go through the daemon's generic error handler.
      if (!(error instanceof FindingHistoryError)) throw error;
      return c.json({ error: error.message, code: ERROR_CODES.review_post_conflict }, 409);
    }
  });

  app.get("/api/internal/sessions/:sessionId/metrics", (c) => {
    const r = requireStore(c, c.req.param("sessionId"));
    if (!r.ok) return r.response;
    return c.json(r.store.getEngagementMetrics());
  });

  app.post("/api/internal/sessions/:sessionId/flush", (c) => {
    const r = requireStore(c, c.req.param("sessionId"));
    if (!r.ok) return r.response;
    return withSessionWrite(c, r.store, () => {
      r.store.forceFlush();
      return c.json({ status: "flushed" });
    });
  });

  // --- Memory ---

  app.get("/api/internal/sessions/:sessionId/memory", (c) => {
    const r = requireStore(c, c.req.param("sessionId"));
    if (!r.ok) return r.response;
    return c.json(r.store.getSessionMemory(standaloneCloseout?.readOptions(r.store.getSessionId())));
  });

  app.post("/api/internal/sessions/:sessionId/memory/rejected", async (c) => {
    const r = requireStore(c, c.req.param("sessionId"));
    if (!r.ok) return r.response;
    // BB8 — Zod-validate the wire body. Pre-BB8, missing/non-string
    // `description` reached FileStore.recordRejectedApproach which did
    // `description.trim()` → TypeError → 500. The wrapper then saw an
    // opaque error instead of an actionable validation_error.
    let parsed: z.infer<typeof RecordRejectedBody>;
    try {
      parsed = RecordRejectedBody.parse(await c.req.json());
    } catch (err) {
      const message = err instanceof z.ZodError ? err.issues[0]?.message ?? "invalid body" : "invalid JSON";
      return c.json({ error: message, code: ERROR_CODES.validation_error }, 400);
    }
    return withSessionWrite(c, r.store, () => {
      r.store.recordRejectedApproach(parsed);
      // FN3 — record the metric HERE (daemon-side truth point). Decision-resolution
      // ledger writes come through this route via DaemonClient; the MCP wrapper's
      // broadcast is a no-op, so the broadcast-tap never saw them (ledgerWrites
      // sat ~0 in prod). Mirrors the /metrics + /answered F1 pattern. Exclude
      // demo sessions, matching the broadcast tap's demo guard.
      if (daemonProjectRoot && !c.req.param("sessionId").startsWith("demo_")) {
        try { recordMetricEvent(daemonProjectRoot, { kind: "ledger_write", verdict: "rejected" }); } catch {}
      }
      return c.json({ status: "recorded" });
    });
  });

  app.post("/api/internal/sessions/:sessionId/memory/stance", async (c) => {
    const r = requireStore(c, c.req.param("sessionId"));
    if (!r.ok) return r.response;
    let parsed: z.infer<typeof AddStanceBody>;
    try {
      parsed = AddStanceBody.parse(await c.req.json());
    } catch (err) {
      const message = err instanceof z.ZodError ? err.issues[0]?.message ?? "invalid body" : "invalid JSON";
      return c.json({ error: message, code: ERROR_CODES.validation_error }, 400);
    }
    return withSessionWrite(c, r.store, () => {
      const result = r.store.addStance(parsed);
      if ((result.status === "recorded" || result.status === "reason_added" || result.status === "widened") && daemonProjectRoot && !c.req.param("sessionId").startsWith("demo_")) {
        try { recordMetricEvent(daemonProjectRoot, { kind: "ledger_write", verdict: "rejected" }); } catch {}
      }
      return c.json(result);
    });
  });

  // #711 gate 1 — check_feedback's exact-pick ledger path: publish the owed
  // approval of a SETTLED pick (ledger-pending, or a record resolved before
  // the stamp existed) only once the pick is proven on disk. A session write
  // (refused with the typed closeout code after End's cutoff) serialized with
  // the resolves; a busy preferences lock surfaces as the typed lock error and
  // the pick stays saved and pending.
  app.post("/api/internal/sessions/:sessionId/decisions/:decisionId/ledger", async (c) => {
    const sessionId = c.req.param("sessionId");
    const r = requireStore(c, sessionId);
    if (!r.ok) return r.response;
    const decisionId = c.req.param("decisionId");
    return withSessionWrite(c, r.store, () => withDecisionResolveLock(r.store, async () => {
      const out = r.store.settleDecisionLedger(decisionId);
      if (out.kind === "recorded") {
        if (daemonProjectRoot && !sessionId.startsWith("demo_")) {
          try { recordMetricEvent(daemonProjectRoot, { kind: "ledger_write", verdict: "approved" }); } catch {}
        }
      }
      return c.json(out);
    }));
  });

  app.post("/api/internal/sessions/:sessionId/memory/approved", async (c) => {
    const r = requireStore(c, c.req.param("sessionId"));
    if (!r.ok) return r.response;
    let parsed: z.infer<typeof RecordApprovedBody>;
    try {
      parsed = RecordApprovedBody.parse(await c.req.json());
    } catch (err) {
      const message = err instanceof z.ZodError ? err.issues[0]?.message ?? "invalid body" : "invalid JSON";
      return c.json({ error: message, code: ERROR_CODES.validation_error }, 400);
    }
    // #711 gate 1 — the explicit generic approval write stays a session write:
    // refused with the typed closeout code once End's cutoff starts. (Decision
    // picks no longer come through here from standalone feedback — they use
    // the exact-pick /decisions/:id/ledger path.)
    return withSessionWrite(c, r.store, () => {
      r.store.recordApprovedPattern(parsed);
      if (daemonProjectRoot && !c.req.param("sessionId").startsWith("demo_")) {
        try { recordMetricEvent(daemonProjectRoot, { kind: "ledger_write", verdict: "approved" }); } catch {}
      }
      return c.json({ status: "recorded" });
    });
  });

  // Scope-down a personal rejected-approach the pre-flight gate matched as a
  // false positive (mirror of recordRejectedApproach in reverse). Exists for
  // IStore symmetry; the human-facing path is the public /api/philosophy/override.
  app.post("/api/internal/sessions/:sessionId/memory/override", async (c) => {
    const r = requireStore(c, c.req.param("sessionId"));
    if (!r.ok) return r.response;
    const body = await c.req.json().catch(() => ({}));
    const result = await r.store.overrideRejectedApproach({
      description: typeof body?.description === "string" ? body.description : undefined,
      concept: typeof body?.concept === "string" ? body.concept : undefined,
    });
    return c.json({ status: "overridden", ...result });
  });

  // III8 — per-project opt-in to publish to the global ledger. The wrapper
  // (or a future UI surface) calls these to flip the gate that controls
  // whether recordRejectedApproach / recordApprovedPattern mirror into
  // ~/.deeppairing/philosophy/v1.json. Default is off (opt-in).
  app.post("/api/internal/sessions/:sessionId/memory/global-publish", async (c) => {
    const r = requireStore(c, c.req.param("sessionId"));
    if (!r.ok) return r.response;
    const body = await c.req.json().catch(() => ({}));
    const enabled = body?.enabled === true;
    r.store.setGlobalLedgerPublish?.(enabled);
    return c.json({ status: "set", enabled });
  });

  app.get("/api/internal/sessions/:sessionId/memory/global-publish", (c) => {
    const r = requireStore(c, c.req.param("sessionId"));
    if (!r.ok) return r.response;
    const enabled = r.store.getGlobalLedgerPublish?.(standaloneCloseout?.readOptions(r.store.getSessionId())) ?? false;
    return c.json({ enabled });
  });

  // --- Preflight traces (Z1 — daemon-mode persistence for Y1') ---
  // Pre-Z1, persistPreflightTrace silently no-op'd when called against
  // DaemonClient because the method wasn't on the daemon's wire surface
  // — every standalone-wrapper user got the broadcast but never the
  // sidecar write, so a refresh lost the breadcrumb. These two routes
  // close the production-mode silent failure.

  app.post("/api/internal/sessions/:sessionId/preflight-traces/:artifactId", async (c) => {
    const r = requireStore(c, c.req.param("sessionId"));
    if (!r.ok) return r.response;
    const parsed = await readJsonObject(c);
    if (!parsed.ok) return parsed.res;
    const { trace } = parsed.body as { trace: PreflightTrace };
    return withSessionWrite(c, r.store, () => {
      r.store.recordPreflightTrace?.(c.req.param("artifactId"), trace);
      return c.json({ status: "recorded" });
    });
  });

  app.get("/api/internal/sessions/:sessionId/preflight-traces/:artifactId", (c) => {
    const r = requireStore(c, c.req.param("sessionId"));
    if (!r.ok) return r.response;
    const trace = r.store.getPreflightTrace?.(c.req.param("artifactId"), standaloneCloseout?.readOptions(r.store.getSessionId())) ?? null;
    return c.json({ trace });
  });

  // --- Project context (guardrails + team preferences) ---

  app.get("/api/internal/sessions/:sessionId/guardrails", async (c) => {
    const r = requireStore(c, c.req.param("sessionId"));
    if (!r.ok) return r.response;
    // AA7b — typed optional-chain replaces the (r.store as any) cast.
    // Side-bug noted in the deep dive: pre-AA7b the call was unawaited
    // on a MaybePromise return — guardrails could be a Promise that
    // serialized as `{}`. Now async + awaited.
    const guardrails = (await r.store.getProjectGuardrails?.()) ?? [];
    return c.json({ guardrails });
  });

  app.get("/api/internal/sessions/:sessionId/team-preferences", async (c) => {
    const r = requireStore(c, c.req.param("sessionId"));
    if (!r.ok) return r.response;
    const preferences = (await r.store.getTeamPreferences?.()) ?? [];
    return c.json({ preferences });
  });

  // --- Autonomy ---

  app.get("/api/internal/sessions/:sessionId/autonomy", (c) => {
    const r = requireStore(c, c.req.param("sessionId"));
    if (!r.ok) return r.response;
    return c.json({ level: r.store.getAutonomyLevel() });
  });

  app.post("/api/internal/sessions/:sessionId/autonomy", async (c) => {
    const r = requireStore(c, c.req.param("sessionId"));
    if (!r.ok) return r.response;
    // MUST validate the enum (not just "is an object"): this dial arms the
    // auto-approve countdown, so a garbage value reaching the store fails OPEN
    // toward LESS supervision. Zod-parse against the SAME schema
    // /api/preferences uses → clean 400, nothing written.
    const parsed = await parseJsonBody(c, AutonomyPostBody);
    if (!parsed.ok) return parsed.res;
    r.store.setAutonomyLevel(parsed.data.level);
    return c.json({ status: "updated" });
  });

  // --- Detail density (#139) — verbosity of artifact prose ---

  app.get("/api/internal/sessions/:sessionId/detail-density", (c) => {
    const r = requireStore(c, c.req.param("sessionId"));
    if (!r.ok) return r.response;
    return c.json({ density: r.store.getDetailDensity() });
  });

  app.post("/api/internal/sessions/:sessionId/detail-density", async (c) => {
    const r = requireStore(c, c.req.param("sessionId"));
    if (!r.ok) return r.response;
    // Validate the enum against the shared schema (single source of truth) →
    // 400 on an invalid value, nothing written.
    const parsed = await parseJsonBody(c, DetailDensityPostBody);
    if (!parsed.ok) return parsed.res;
    r.store.setDetailDensity(parsed.data.density);
    return c.json({ status: "updated" });
  });

  // --- Explanation persona (the WHO axis) — the audience prose is framed for ---

  app.get("/api/internal/sessions/:sessionId/persona", (c) => {
    const r = requireStore(c, c.req.param("sessionId"));
    if (!r.ok) return r.response;
    // "auto" when the store predates the field / has no accessor.
    return c.json({ persona: r.store.getPersona?.() ?? "auto" });
  });

  app.post("/api/internal/sessions/:sessionId/persona", async (c) => {
    const r = requireStore(c, c.req.param("sessionId"));
    if (!r.ok) return r.response;
    // Validate the enum against the shared schema (single source of truth) →
    // 400 on an invalid value, nothing written.
    const parsed = await parseJsonBody(c, PersonaPostBody);
    if (!parsed.ok) return parsed.res;
    return withSessionWrite(c, r.store, () => {
      r.store.setPersona?.(parsed.data.persona);
      return c.json({ status: "updated" });
    });
  });

  // --- Active sessions list ---

  app.get("/api/internal/sessions", (c) => {
    const list = Array.from(sessions.entries()).flatMap(([id, store]) => {
      // #711 gate 5 — an ended or unverifiable standalone review is not live.
      try {
        if (standaloneStateForStore(store)?.state === "ended") return [];
      } catch { return []; }
      const meta = sessionMeta.get(id);
      return [{
        sessionId: id,
        title: meta?.title ?? id,
        ...(meta?.label ? { label: meta.label } : {}),
        project: meta?.project ?? "",
        artifactCount: store.getArtifacts().length,
        registeredAt: meta?.registeredAt,
      }];
    });
    return c.json({ sessions: list });
  });

  return app;
}
