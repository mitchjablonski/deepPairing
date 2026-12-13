import { Hono, type Context } from "hono";
import { nanoid } from "nanoid";
import type { Artifact, Comment, DecisionOption } from "@deeppairing/shared";
import {
  ChangesetReviewBodySchema,
  DecisionOptionNeverSuggestBodySchema,
  DecisionPickBodySchema,
  DecisionRejectBodySchema,
  DecisionResolveBodySchema,
  PageRuleOutBodySchema,
  StatusUpdateBodySchema,
  formatZodIssues,
  isClosedArtifactStatus,
  isLateCommentableStatus,
  checkPageRuleOut,
  PAGE_RULE_OUT_MESSAGES,
} from "@deeppairing/shared";
import { ERROR_CODES } from "../error-codes.js";
import { isFileLockError } from "../store/file-lock.js";
import { LEDGER_EXEMPT_REJECT_TYPES, ParentSupersededError } from "../store/file-store.js";
import { isSessionReviewConflictError } from "../store/session-records.js";
import type { IStore, RejectedApproach } from "../store/store-interface.js";
import { stripLeadingPathToken } from "../store/concept-hygiene.js";
import { isCrossTerminalVerdictFlip, stalePageVerdictSuccessor } from "../store/verdict-guard.js";
import {
  staleResolveBody,
  closedResolveBody,
  classifyClosedDecision,
  findVerifiedDecisionBacking,
  withDecisionResolveLock,
} from "../store/decision-resolve-guard.js";
import { settlePickLedger } from "../store/decision-approval.js";
import { getSessionId, NO_SESSION_RESPONSE, readJsonValue } from "./route-helpers.js";
import { composeOptionRejectReason, recordRejectedOption } from "../store/rejected-option-recorder.js";
import { artifactProposal } from "../mcp/artifact-preflight.js";
import { findRejectedApproachMatch } from "../mcp/preflight-validator.js";
import { isSkeletonPlanContent } from "../export/skeleton-export-drift.js";
import { openLineComments } from "./skeleton-approval-guard.js";
import { stanceIdOf, stanceRevisionOf, validateStanceAliasOps } from "../store/stance-add.js";

/**
 * #866 slice 2 — other names a human typed at a reject step (the companion's
 * reject, `deeppairing decide`'s reject, "Never suggest this"). Shared by
 * every reject route so the checks and the "saved / not saved" outcome are
 * the same everywhere.
 *
 * Validated BEFORE anything is recorded, with the aliases route's own
 * validator (length, hidden characters, secrets, recovery paths, duplicates,
 * the per-stance cap against `currentAliases`); a bad name refuses the reject.
 */
export function prevalidateRejectAliases(
  raw: readonly string[] | undefined,
  currentAliases: readonly string[],
): { ok: true; add: string[] } | { ok: false; error: string } {
  const names = (raw ?? []).filter((a) => a.trim().length > 0);
  if (names.length === 0) return { ok: true, add: [] };
  const v = validateStanceAliasOps(currentAliases, { add: names });
  return v.ok ? { ok: true, add: v.edit.add } : v;
}

export type RejectAliasTarget = { id: string; revision: string };

/** The EXACT stance row a reject recorded (id + revision), from the row the
 *  store returned; null when it returned none (never guessed by description).
 *  Synchronous on purpose: the page verdict branch must not yield its turn. */
export function rejectAliasTarget(saved: unknown): RejectAliasTarget | null {
  if (!saved || typeof saved !== "object" || typeof (saved as RejectedApproach).description !== "string") return null;
  const row = saved as RejectedApproach;
  return { id: stanceIdOf(row), revision: stanceRevisionOf(row) };
}

/**
 * Save the names on the exact row, after the reject itself has committed.
 * Never throws: a race (the row retired, re-created, changed or filled to the
 * cap, checked under the preferences lock) or a failure is reported as
 * `aliasesNotSaved`, and the reject stands.
 */
export async function saveRejectAliases(
  store: Pick<IStore, "updateStanceAliases">,
  target: RejectAliasTarget | null,
  add: readonly string[],
  opts: { what: string; broadcast: (event: unknown) => void; log: (msg: string) => void },
): Promise<{ aliases?: string[]; aliasesNotSaved?: string }> {
  if (add.length === 0) return {};
  const What = opts.what.charAt(0).toUpperCase() + opts.what.slice(1);
  try {
    if (!target || !store.updateStanceAliases) {
      return { aliasesNotSaved: `${What} was saved, but the exact stance it recorded couldn't be identified, so its other names weren't saved. Add them in Ledger > Stances.` };
    }
    const result = await store.updateStanceAliases(target.id, { add: [...add] }, { expectedRevision: target.revision });
    if (result.status === "updated" || result.status === "unchanged") {
      if (result.status === "updated") opts.broadcast({ type: "stance_aliases_updated", id: target.id, aliases: result.aliases });
      return { aliases: result.aliases };
    }
    if (result.status === "too_many") {
      return { aliasesNotSaved: `A stance can have at most ${result.max} other names (this would make ${result.count}). ${What} was saved; add names in Ledger > Stances.` };
    }
    return { aliasesNotSaved: `The stance changed while ${opts.what} was saving, so its other names weren't saved. Add them in Ledger > Stances.` };
  } catch (err) {
    opts.log(`[aliases] saving other names after ${opts.what} failed: ${String(err)}`);
    return {
      aliasesNotSaved: isFileLockError(err)
        ? `${What} was saved, but the stance file was busy, so its other names weren't saved. Add them in Ledger > Stances.`
        : `${What} was saved, but its other names couldn't be saved. Add them in Ledger > Stances.`,
    };
  }
}

/** The persistence surface required by current-session review mutations. */
export type ReviewStore = Pick<
  IStore,
  | "addComment"
  | "getAutonomyLevel"
  | "forceFlush"
  | "getArtifacts"
  | "getCommentsForArtifact"
  | "getDecision"
  | "getSessionId"
  | "getSessionMemory"
  | "previewReviewConflict"
  | "recordRejectedApproach"
  | "resolveDecisionAtomic"
  | "rejectDecisionAtomic"
  | "commitDecisionRejection"
  | "markDecisionRejectionStanceRecorded"
  | "markDecisionRejectionStanceCollision"
  | "recordDecisionRejectionStance"
  | "settleDecisionRejection"
  | "isDecisionRejectionDurable"
  | "isResolutionDurable"
  | "settleDecisionLedger"
  | "settleResolution"
  | "takeResolutionAnnouncement"
  | "resolvePlanReview"
  | "retractRejectedApproach"
  | "setChangesetFileReview"
  | "updateArtifactStatus"
  | "updateStanceAliases"
>;

type StoreGetter = (sessionId?: string) => ReviewStore | null;
type BroadcastFn = (event: unknown, sessionId?: string) => void;
type LogFn = (msg: string) => void;
type TaskStatusFn = (artifactId: string, store: ReviewStore) => Promise<void> | void;

export interface ReviewRoutesDeps {
  getStore: StoreGetter;
  broadcast: BroadcastFn;
  log: LogFn;
  updateTaskStatus: TaskStatusFn;
  withReviewWrite?: (
    c: Context, store: ReviewStore, sid: string | undefined, run: (sid: string | undefined) => Promise<Response>,
  ) => Promise<Response>;
}

function findBackingDecisionArtifact(
  artifacts: Artifact[],
  decisionId: string,
  decision?: { artifactId?: string },
): Artifact | undefined {
  return (decision?.artifactId ? artifacts.find((a) => a.id === decision.artifactId) : undefined) ??
    artifacts.find(
      (a) =>
        a.type === "decision" &&
        ((a.content as { decisionId?: string } | null)?.decisionId === decisionId || a.id === decisionId),
    );
}

/**
 * Mount through createHttpRoutes: this router inherits the parent's onError
 * mappings for ELOCKED -> 503 lock_busy and review conflicts -> 409
 * session_review_conflict. A standalone router has Hono's default 500 handler.
 * Keep that error policy on the parent alongside the shared middleware.
 */
export function createReviewRoutes({
  getStore,
  broadcast,
  log,
  updateTaskStatus,
  withReviewWrite = (_c, _store, sid, run) => run(sid),
}: ReviewRoutesDeps) {
  const app = new Hono();

  const executeDecisionPick = async (
    c: Context,
    params: {
      decisionId: string;
      optionId: string;
      reasoning?: string;
      reviewedRevision?: string;
      requestId?: string;
      requireDecisionRecord?: boolean;
      includeArtifactIdInResponse?: boolean;
    },
  ): Promise<Response> => {
    const sid = getSessionId(c);
    const store = getStore(sid);
    if (!store) return c.json(NO_SESSION_RESPONSE, 409);
    const {
      decisionId,
      optionId,
      reasoning,
      reviewedRevision,
      requestId,
      requireDecisionRecord,
      includeArtifactIdInResponse,
    } = params;

    // F6 — a decision this store doesn't know (no record AND no artifact
    // carrying the decisionId) means the tab is bound to a different session
    // than the one that owns this decision. Fail loudly instead of a 200
    // that resolves nothing (round-4 review: the F2 guard was silently
    // SKIPPED in exactly this case).
    const knownRecord = await store.getDecision(decisionId);
    const knownArtifact = (await store.getArtifacts()).some(
      (a) =>
        a.type === "decision" &&
        ((a.content as { decisionId?: string } | null)?.decisionId === decisionId || a.id === decisionId),
    );
    if (!knownRecord && !knownArtifact) {
      return c.json(
        { error: "decision_not_in_session", code: "decision_not_in_session",
          message: "This decision belongs to a different session than the one this tab is bound to." },
        404,
      );
    }

    // #460 / #464 (Astra review) — check-and-resolve is ONE atomic store
    // operation (FileStore.resolveDecisionAtomic, shared with the internal
    // route): the stale-resolve classification and the write share a
    // synchronous critical section, so overlapping requests can't both see
    // "unanswered" and both write. Same pick → true no-op 200; different pick
    // or a decision closed elsewhere → 409 carrying the recorded winner;
    // unknown option → 400 (F2). #197 (F3) — no prediction from the UI.
    // Serialized per store from the atomic write through its flush — see
    // withDecisionResolveLock.
    return withReviewWrite(c, store, sid, (sid) => withDecisionResolveLock(store, async () => {
      const preDec = await store.getDecision(decisionId);
      const preArts = await store.getArtifacts();
      if (requireDecisionRecord) {
        const verified = findVerifiedDecisionBacking(preArts, decisionId, preDec);
        if (!verified.ok) {
          if (verified.kind === "not_found") {
            return c.json(
              { error: "decision_not_in_session", code: "decision_not_in_session",
                message: "This decision belongs to a different session than the one this tab is bound to." },
              404,
            );
          }
          return c.json({
            error: ERROR_CODES.decision_record_missing,
            code: ERROR_CODES.decision_record_missing,
            decisionId,
            ...(verified.artifactId ? { artifactId: verified.artifactId } : {}),
            ...(verified.wrongType ? { wrongType: verified.wrongType } : {}),
            message: verified.wrongType
              ? `Decision ${decisionId} points to a "${verified.wrongType}" artifact instead of a decision card.`
              : `Decision ${decisionId} has no active decision record backing it.`,
          }, 409);
        }
      }
      if (reviewedRevision !== undefined) {
        const preBacking = findBackingDecisionArtifact(preArts, decisionId, preDec);
        const preClosed = classifyClosedDecision(preBacking, preArts);
        if (
          !preDec?.response &&
          !preClosed &&
          !(preBacking && isCrossTerminalVerdictFlip(preBacking.status, "approved", "ui_decision_resolve")) &&
          preBacking &&
          preBacking.updatedAt !== reviewedRevision
        ) {
          log(`[decision] REFUSED stale revision on ${decisionId}: reviewed=${reviewedRevision} current=${preBacking.updatedAt}`);
          broadcast({ type: "artifact_content_updated", artifact: preBacking }, sid);
          return c.json({
            error: ERROR_CODES.stale_review,
            code: ERROR_CODES.stale_review,
            currentStatus: preBacking.status,
            currentRevision: preBacking.updatedAt,
            decisionId,
            artifactId: preBacking.id,
            message: "This decision card changed after you opened it. Review the current version before deciding.",
          }, 409);
        }
      }
      const outcome = await store.resolveDecisionAtomic(decisionId, optionId, reasoning, undefined, requestId);
      // #484 review — a `resolved` write is settled exactly once: committed after
      // a durable flush, otherwise ROLLED BACK so memory matches disk (the 503 the
      // human saw stays true: no delivery, no false "already answered", no event).
      let committed = false;
      let settled = false; // #711 gate 1 — settled early, before the ledger step
      try {
        // #484 review — an idempotent success (or a refusal naming the winner)
        // reports ONLY what is persisted: an earlier request may have written the
        // answer in memory and then failed its flush (lock busy → 503). Flush
        // first; a failure surfaces as that same error, never as success.
        // #492 — a closed decision (superseded / retracted / obsolete) took no
        // answer: 409 decision_closed, nothing written, nothing broadcast.
        if (outcome.kind === "closed") {
          log(`[decision] REFUSED resolve on closed decision ${decisionId} (${outcome.currentStatus})`);
          return c.json(closedResolveBody(outcome, decisionId), 409);
        }
        if (outcome.kind === "same" || outcome.kind === "conflict") {
          await store.forceFlush();
          // #484 review — this flush may be the FIRST successful persistence of
          // an answer whose original request failed (503): announce the recorded
          // winner once, now. Later retries take nothing (no duplicate event).
          const late = await store.takeResolutionAnnouncement(decisionId);
          if (late) {
            broadcast({ type: "decision_resolved", decisionId, artifactId: late.artifactId, optionId: late.optionId, reasoning: late.reasoning }, sid);
          }
        }
        if (outcome.kind === "same") {
          const sameBody = staleResolveBody(outcome, decisionId);
          return c.json({
            ...sameBody,
            ...(includeArtifactIdInResponse && requestId ? { requestId } : {}),
          });
        }
        if (outcome.kind === "conflict") {
          const body = staleResolveBody(outcome, decisionId);
          log(`[decision] REFUSED stale resolve on ${decisionId}: ${String(body.message)}`);
          if (outcome.artifactId) broadcast({ type: "artifact_updated", artifactId: outcome.artifactId, status: outcome.currentStatus }, sid);
          return c.json(body, 409);
        }
        if (outcome.kind === "invalid_option") {
          return c.json(
            { error: `optionId "${optionId}" is not an option of decision ${decisionId}`, code: ERROR_CODES.validation_error },
            400,
          );
        }

        // Prefer the decision RECORD's artifactId, but fall back to the decision
        // artifact carrying this decisionId when no record is found. The daemon
        // and the MCP server are separate processes sharing the file store (see
        // X6), so the daemon's decisions map can legitimately lag/miss a record
        // the artifact already references — without this fallback the route
        // returns 200 "resolved" yet leaves the artifact stuck in draft, so it
        // keeps showing as "waiting for you" even though the choice was made.
        const decision = outcome.kind === "resolved" ? await store.getDecision(decisionId) : undefined;

        // Flip the decision ARTIFACT to approved so it leaves the "waiting" set.
        // #209 (J1) — when a decision RECORD exists, store.resolveDecision ALREADY
        // advanced its backing artifact to `approved` atomically (single flush, no
        // resolved-but-draft window). Re-flipping here would append a SPURIOUS
        // duplicate statusHistory entry, so the explicit flip is now scoped to the
        // no-record FALLBACK only: the daemon's decisions map can lag/miss a record
        // the artifact already carries (X6), and in that case the store had nothing
        // to advance — so the route is the belt that still leaves the artifact honest.
        let targetArtifactId = decision?.artifactId;
        let fallbackArtifact: Artifact | undefined;
        if (!targetArtifactId) {
          const artifacts = await store.getArtifacts();
          fallbackArtifact = artifacts.find(
            (a) =>
              a.type === "decision" &&
              ((a.content as { decisionId?: string } | null)?.decisionId === decisionId || a.id === decisionId),
          );
          targetArtifactId = fallbackArtifact?.id;
        }
        // P3 — the no-record fallback's SILENT SUCCESS. updateArtifactStatus carries
        // the O3 verdict guard as a store-authoritative backstop: on an artifact
        // already at a DIFFERENT terminal verdict (rejected/revised — e.g. a stale
        // tab still showing the option list after the human rejected the whole
        // framing in another tab) it logs and `return`s without writing, while this
        // route went on to broadcast `decision_resolved` and answer 200
        // {status:"resolved"} — reporting a resolution that never landed. Pre-check
        // the same predicate the verdict route uses and answer 409
        // verdict_already_final instead, re-broadcasting the REAL status so the
        // stale tab refreshes. Only the fallback branch needs this: with a record,
        // store.resolveDecision owns the (identically guarded) advance and this
        // route writes no status at all.
        // #492 — the no-record fallback refuses a closed artifact the same way.
        if (!decision && fallbackArtifact) {
          const closed = classifyClosedDecision(fallbackArtifact, await store.getArtifacts());
          if (closed) return c.json(closedResolveBody(closed, decisionId), 409);
        }
        if (targetArtifactId && !decision && fallbackArtifact) {
          if (isCrossTerminalVerdictFlip(fallbackArtifact.status, "approved", "ui_decision_resolve")) {
            const at = fallbackArtifact.updatedAt;
            log(
              `[decision] REFUSED resolve on ${targetArtifactId}: ` +
              `${fallbackArtifact.status} → approved (reason=ui_decision_resolve) — verdict already final at ${at}`,
            );
            broadcast({ type: "artifact_updated", artifactId: targetArtifactId, status: fallbackArtifact.status }, sid);
            return c.json(
              {
                error: "verdict_already_final",
                code: "verdict_already_final",
                currentStatus: fallbackArtifact.status,
                at,
                message:
                  `This decision was already ${fallbackArtifact.status}${at ? ` at ${at}` : ""} in another tab. ` +
                  `A finalized verdict can't be reversed — this tab has been refreshed to the current state.`,
              },
              409,
            );
          }
        }
        if (targetArtifactId) {
          if (!decision) {
            // No-record fallback only — store.resolveDecision couldn't advance the
            // artifact (it had no record to key off), so the route does it.
            await store.updateArtifactStatus(targetArtifactId, "approved", "ui_decision_resolve");
          }
        }

        // A decision response authorizes its backing artifact. Persist the
        // artifact and decision record together before announcing success; a
        // concurrent proposal rewrite must return the global typed 409 and emit no
        // decision_resolved event.
        try {
          await store.forceFlush();
        } catch (error) {
          // #490 — a disk error AFTER decisions.json landed leaves the answer
          // durable: that is a committed resolve (announced once, success),
          // not a 503 for a decision that is resolved on disk.
          if (!(outcome.kind === "resolved" && await store.isResolutionDurable(decisionId))) throw error;
          log(`[decision] flush failed after ${decisionId}'s answer was persisted — treating as committed: ${String(error)}`);
        }
        committed = true; // #484 review — durable: settle as committed
        // #711 gate 1 — settle now (the finally's call is then a no-op), then
        // publish the pick's ledger approval: only after the pick is proven on
        // disk, still inside this admission permit, so End's marker can never
        // precede it. A busy preferences lock leaves the saved pick
        // ledger-pending (retried by check_feedback / End), never refused.
        let approval: Awaited<ReturnType<typeof settlePickLedger>>["approval"] = null;
        let ledgerPending = false;
        if (outcome.kind === "resolved") {
          await store.settleResolution(decisionId, true);
          settled = true;
          ({ approval, ledgerPending } = await settlePickLedger(store, decisionId, log));
        }

        if (targetArtifactId) {
          // X6 — emission seam: HTTP-side mutations pass null for `server`
          // (the MCP server lives in the daemon's separate process). Today
          // a no-op; future Tasks impl can route via the daemon broadcast.
          await updateTaskStatus(targetArtifactId, store);
        }

        // #484 review — take the announcement mark (so a later retry can't
        // announce again); a store without marks (DaemonClient) announces as
        // before with this request's values, which ARE the winner here.
        const ann = await store.takeResolutionAnnouncement(decisionId);
        broadcast({
          type: "decision_resolved",
          decisionId,
          artifactId: ann?.artifactId ?? targetArtifactId,
          optionId: ann?.optionId ?? optionId,
          reasoning: ann ? ann.reasoning : reasoning,
        }, sid);
        if (approval) {
          broadcast({ type: "ledger_write", kind: "approved", description: approval.description, concept: approval.concept, sourceArtifactId: approval.artifactId }, sid);
        }

        return c.json({
          status: "resolved",
          decisionId,
          ...(includeArtifactIdInResponse && targetArtifactId ? { artifactId: targetArtifactId } : {}),
          ...(includeArtifactIdInResponse ? { optionId } : {}),
          ...(requestId ? { requestId } : {}),
          ...(ledgerPending ? { ledgerPending: true } : {}),
        });
      } finally {
        if (outcome.kind === "resolved" && !settled) await store.settleResolution(decisionId, committed);
      }
    }));
  };

  // Resolve a decision from the web UI
  app.post("/api/decisions/:decisionId", async (c) => {
    const decisionId = c.req.param("decisionId");
    // H2-2 (#145) — see /api/comments: honest generic 400 on a malformed
    // body, Zod field-level errors preserved on a valid-but-wrong-shape body.
    const bodyVal = await readJsonValue(c);
    if (!bodyVal.ok) return bodyVal.res;
    const parsed = DecisionResolveBodySchema.safeParse(bodyVal.value);
    if (!parsed.success) return c.json(formatZodIssues(parsed.error), 400);
    const { optionId, reasoning, reviewedRevision, requestId, requireDecisionRecord } = parsed.data;
    return executeDecisionPick(c, { decisionId, optionId, reasoning, reviewedRevision, requestId, requireDecisionRecord });
  });

  // #620 — dedicated fenced pick route so terminal callers get 404 before any
  // mutation when talking to a legacy daemon that omits /pick.
  app.post("/api/decisions/:decisionId/pick", async (c) => {
    const decisionId = c.req.param("decisionId");
    const bodyVal = await readJsonValue(c);
    if (!bodyVal.ok) return bodyVal.res;
    const parsed = DecisionPickBodySchema.safeParse(bodyVal.value);
    if (!parsed.success) return c.json(formatZodIssues(parsed.error), 400);
    const { optionId, reasoning, reviewedRevision, requestId } = parsed.data;
    return executeDecisionPick(c, {
      decisionId,
      optionId,
      reasoning,
      reviewedRevision,
      requestId,
      requireDecisionRecord: true,
      includeArtifactIdInResponse: true,
    });
  });

  // #620 — whole-card decision rejection behind withDecisionResolveLock.
  // Verifies terminal verdict, closed/superseded state, and optional confirmed
  // revision BEFORE writing status/comment, flushes durably BEFORE recording the
  // framing stance, and makes requestId-keyed retries idempotent.
  app.post("/api/decisions/:decisionId/reject", async (c) => {
    const sid = getSessionId(c);
    const store = getStore(sid);
    if (!store) return c.json(NO_SESSION_RESPONSE, 409);
    const decisionId = c.req.param("decisionId");
    const bodyVal = await readJsonValue(c);
    if (!bodyVal.ok) return bodyVal.res;
    const parsed = DecisionRejectBodySchema.safeParse(bodyVal.value);
    if (!parsed.success) return c.json(formatZodIssues(parsed.error), 400);
    const { feedback, concept: humanConcept, reviewedRevision, requestId, aliases: rawAliases } = parsed.data;

    if (!store.rejectDecisionAtomic) {
      return c.json({
        error: "Decision rejection requires a writable local session store.",
        code: ERROR_CODES.unsupported,
      }, 501);
    }

    const hasAliases = rawAliases?.some((name) => name.trim().length > 0) ?? false;
    // #866 slice 2 review — names on a RETRY of an already-recorded reject
    // (same request id) are never written. A settled retry can't tell whether
    // the first request saved its names, so it says the outcome is unknown;
    // finishing a pending stance says plainly that no names were added.
    const retryAliasOutcome = (kind: "settled" | "pending"): { aliasesNotSaved?: string; aliasesUnconfirmed?: string } => {
      if (!hasAliases) return {};
      return kind === "settled"
        ? { aliasesUnconfirmed: "This reject was already recorded by an earlier attempt, which owns its other names. Check them with `deeppairing stance list`; add any with `deeppairing stance alias <id> add <alias>`." }
        : { aliasesNotSaved: "Finishing an earlier reject's pending stance doesn't add other names. Add them with `deeppairing stance alias <id> add <alias>`." };
    };

    return withReviewWrite(c, store, sid, (sid) => withDecisionResolveLock(store, async () => {
      let aliasAdd: string[] = [];
      if (hasAliases) {
        const decision = await store.getDecision(decisionId);
        const verified = findVerifiedDecisionBacking(await store.getArtifacts(), decisionId, decision);
        // A recorded reject goes straight to the request fence. Its receipt
        // must still work after someone edits the stance's aliases.
        if (verified.ok && verified.backing.status !== "rejected") {
          if (!store.updateStanceAliases) {
            return c.json({ error: "This session can't save other names for a stance.", code: ERROR_CODES.validation_error }, 400);
          }
          const { rejectedApproaches } = await store.getSessionMemory({ readOnly: true });
          const existing = rejectedApproaches.find((row) => row.description === verified.backing.title);
          const validation = prevalidateRejectAliases(rawAliases, existing?.aliases ?? []);
          if (!validation.ok) {
            return c.json({ error: validation.error, code: ERROR_CODES.validation_error }, 400);
          }
          aliasAdd = validation.add;
        }
      }
      const feedbackCommentId = requestId ? `cmt_dec_rej_${requestId}` : `cmt_${nanoid(10)}`;
      const outcome = await store.rejectDecisionAtomic!({
        decisionId,
        feedback,
        concept: humanConcept,
        feedbackCommentId,
        reviewedRevision,
        requestId,
      });

      if (outcome.kind === "not_found") {
        return c.json(
          { error: "decision_not_in_session", code: "decision_not_in_session",
            message: "This decision belongs to a different session than the one this tab is bound to." },
          404,
        );
      }
      if (outcome.kind === "missing_record") {
        return c.json({
          error: ERROR_CODES.decision_record_missing,
          code: ERROR_CODES.decision_record_missing,
          decisionId,
          ...(outcome.artifactId ? { artifactId: outcome.artifactId } : {}),
          ...(outcome.wrongType ? { wrongType: outcome.wrongType } : {}),
          message: outcome.wrongType
            ? `Decision ${decisionId} points to a "${outcome.wrongType}" artifact instead of a decision card.`
            : `Decision ${decisionId} has no active decision record backing it.`,
        }, 409);
      }
      if (outcome.kind === "stale_review") {
        log(`[decision] REFUSED stale revision reject on ${decisionId}: reviewed=${reviewedRevision} current=${outcome.currentRevision}`);
        broadcast({ type: "artifact_content_updated", artifact: outcome.artifact }, sid);
        return c.json({
          error: ERROR_CODES.stale_review,
          code: ERROR_CODES.stale_review,
          currentStatus: outcome.currentStatus,
          currentRevision: outcome.currentRevision,
          decisionId,
          artifactId: outcome.artifactId,
          message: "This decision card changed after you opened it. Review the current version before rejecting.",
        }, 409);
      }
      if (outcome.kind === "closed") {
        log(`[decision] REFUSED reject on closed decision ${decisionId} (${outcome.currentStatus})`);
        return c.json(closedResolveBody(outcome, decisionId), 409);
      }
      if (outcome.kind === "conflict") {
        if (outcome.reason === "request_id_mismatch") {
          return c.json({
            error: ERROR_CODES.request_id_conflict,
            code: ERROR_CODES.request_id_conflict,
            currentStatus: outcome.currentStatus,
            decisionId,
            artifactId: outcome.artifactId,
            at: outcome.at,
            message: "This request ID was already used with a different rejection reason or concept.",
          }, 409);
        }
        if (outcome.resolution || outcome.currentStatus !== "rejected") {
          broadcast({ type: "artifact_updated", artifactId: outcome.artifactId, status: outcome.currentStatus }, sid);
        }
        return c.json({
          error: ERROR_CODES.verdict_already_final,
          code: ERROR_CODES.verdict_already_final,
          currentStatus: outcome.currentStatus,
          decisionId,
          artifactId: outcome.artifactId,
          ...(outcome.resolution ? { resolution: outcome.resolution } : {}),
          at: outcome.at,
          message: outcome.currentStatus === "rejected"
            ? `This decision was already rejected${outcome.at ? ` at ${outcome.at}` : ""} elsewhere.`
            : outcome.resolution
              ? `This decision was already answered${outcome.at ? ` at ${outcome.at}` : ""} elsewhere — it can't be rejected.`
              : `This decision was already ${outcome.currentStatus}${outcome.at ? ` at ${outcome.at}` : ""} elsewhere — it can't be rejected.`,
        }, 409);
      }
      const detectStanceCollision = (
        existing: { description: string; concept?: string; reason?: string } | undefined,
        incoming: { description: string; reason: string; concept?: string },
      ) => {
        if (!existing) return null;
        const existingConcept = existing.concept?.trim() || undefined;
        const incomingConcept = incoming.concept?.trim() || undefined;
        const existingReason = existing.reason?.trim() || undefined;
        const incomingReason = incoming.reason.trim() || undefined;
        const conceptDiffers = !!existingConcept && !!incomingConcept && existingConcept !== incomingConcept;
        const reasonDiffers = !!existingReason && !!incomingReason && existingReason !== incomingReason;
        if (!conceptDiffers && !reasonDiffers) return null;
        return {
          title: incoming.description,
          ...(existingConcept ? { existingConcept } : {}),
          ...(incomingConcept ? { incomingConcept } : {}),
          ...(existingReason ? { existingReason } : {}),
          ...(incomingReason ? { incomingReason } : {}),
        };
      };

      const stanceCollisionResponse = (collision: {
        title: string;
        existingConcept?: string;
        incomingConcept?: string;
        existingReason?: string;
        incomingReason?: string;
      }) =>
        c.json({
          error: ERROR_CODES.stance_collision,
          code: ERROR_CODES.stance_collision,
          rejected: true,
          stanceCollision: collision,
          decisionId,
          artifactId: outcome.artifactId,
          ...(requestId ? { requestId } : {}),
          feedbackCommentId: outcome.feedbackCommentId,
          message: `Decision rejection was saved, but "${collision.title}" collides with an existing remembered stance carrying a different concept or reason.`,
        }, 409);

      const recordStanceBestEffort = async (
        rejectionPayload: { description: string; reason: string; sourceArtifactId: string; concept?: string },
        alreadyRejected: boolean,
        // #866 slice 2 review — a retry of an already-recorded reject (same
        // request id) never adds names: the names the FIRST request carried
        // were the confirmed ones, and they aren't part of the same-request
        // check. Later edits go through `deeppairing stance alias`.
        names: readonly string[],
      ): Promise<Response> => {
        // #866 slice 2 — the exact row this reject's stance landed on.
        let aliasTarget: RejectAliasTarget | null = null;
        try {
          if (store.recordDecisionRejectionStance) {
            const stanceReceiptKey = JSON.stringify([
              store.getSessionId(),
              decisionId,
              outcome.artifactId,
              requestId ?? outcome.feedbackCommentId,
            ]);
            const stanceOut = await store.recordDecisionRejectionStance({
              key: stanceReceiptKey,
              description: rejectionPayload.description,
              reason: rejectionPayload.reason,
              sourceArtifactId: rejectionPayload.sourceArtifactId,
              ...(rejectionPayload.concept ? { concept: rejectionPayload.concept } : {}),
            });
            if (stanceOut.kind === "collision") {
              await store.markDecisionRejectionStanceCollision?.(decisionId, stanceOut.collision);
              return stanceCollisionResponse(stanceOut.collision);
            }
            if (stanceOut.kind === "recorded") aliasTarget = rejectAliasTarget(stanceOut.row);
            if (stanceOut.kind === "recorded" && stanceOut.wroteRow) {
              broadcast({ type: "ledger_write", kind: "rejected", ...rejectionPayload }, sid);
            }
          } else {
            const before = (await store.getSessionMemory()).rejectedApproaches
              .find((r) => r.description === rejectionPayload.description);
            const preCollision = detectStanceCollision(before, rejectionPayload);
            if (preCollision) {
              await store.markDecisionRejectionStanceCollision?.(decisionId, preCollision);
              return stanceCollisionResponse(preCollision);
            }

            const shouldWrite = !before ||
              before.origin === "page_rule_out" ||
              (before.sourceArtifactId !== outcome.artifactId && (!before.concept || !before.reason));
            if (!shouldWrite) aliasTarget = rejectAliasTarget(before);
            if (shouldWrite) {
              aliasTarget = rejectAliasTarget(await store.recordRejectedApproach(rejectionPayload));
              const after = (await store.getSessionMemory()).rejectedApproaches
                .find((r) => r.description === rejectionPayload.description);
              const postCollision = detectStanceCollision(after, rejectionPayload);
              if (postCollision) {
                await store.markDecisionRejectionStanceCollision?.(decisionId, postCollision);
                return stanceCollisionResponse(postCollision);
              }
              broadcast({ type: "ledger_write", kind: "rejected", ...rejectionPayload }, sid);
            }
          }
          await store.markDecisionRejectionStanceRecorded?.(decisionId);
          // #866 slice 2 — the rejection and its stance are committed; the
          // names never fail the request (see saveRejectAliases).
          const aliasOutcome = alreadyRejected
            ? retryAliasOutcome("pending")
            : await saveRejectAliases(store, aliasTarget, names, {
              what: "the rejection", broadcast: (e) => broadcast(e, sid), log,
            });
          return c.json({
            status: "rejected",
            ...(alreadyRejected ? { alreadyRejected: true } : {}),
            decisionId,
            artifactId: outcome.artifactId,
            ...(requestId ? { requestId } : {}),
            feedbackCommentId: outcome.feedbackCommentId,
            ...aliasOutcome,
          });
        } catch (err) {
          const lockBusy = isFileLockError(err);
          const code = lockBusy ? ERROR_CODES.lock_busy : ERROR_CODES.stance_record_failed;
          return c.json({
            error: code,
            code,
            rejected: true,
            stancePending: true,
            decisionId,
            artifactId: outcome.artifactId,
            ...(requestId ? { requestId } : {}),
            feedbackCommentId: outcome.feedbackCommentId,
            message: `Decision rejection was saved, but recording the remembered stance failed. Re-run \`deeppairing decide ${decisionId}\` to finish saving the stance.`,
          }, lockBusy ? 503 : 500);
        }
      };

      if (outcome.kind === "same") {
        if (outcome.stanceCollision) {
          return stanceCollisionResponse(outcome.stanceCollision);
        }
        if (!outcome.stancePending) {
          return c.json({
            status: "rejected",
            alreadyRejected: true,
            decisionId,
            artifactId: outcome.artifactId,
            ...(requestId ? { requestId } : {}),
            feedbackCommentId: outcome.feedbackCommentId,
            ...retryAliasOutcome("settled"),
          });
        }
        return recordStanceBestEffort(outcome.rejection, true, []);
      }

      let committed = false;
      let settled = false;
      try {
        try {
          await (store.commitDecisionRejection ? store.commitDecisionRejection(decisionId) : store.forceFlush());
        } catch (err) {
          if (!(await store.isDecisionRejectionDurable?.(decisionId))) {
            if (isSessionReviewConflictError(err)) {
              await store.settleDecisionRejection?.(decisionId, false);
              settled = true;
              return c.json({
                error: "session_review_conflict",
                code: ERROR_CODES.session_review_conflict,
                message: err.message,
              }, 409);
            }
            throw err;
          }
          log(`[decision] flush failed after ${decisionId}'s rejection was persisted — treating as committed: ${String(err)}`);
        }
        committed = true;
        await store.settleDecisionRejection?.(decisionId, true);
        settled = true;

        await updateTaskStatus(outcome.artifactId, store);
        broadcast({ type: "comment_added", comment: outcome.comment }, sid);
        broadcast({ type: "artifact_updated", artifactId: outcome.artifactId, status: "rejected" }, sid);
      } finally {
        if (!settled) await store.settleDecisionRejection?.(decisionId, committed);
      }

      return recordStanceBestEffort(outcome.rejection, false, aliasAdd);
    }));
  });

  // #549 — the explicit per-option "Never suggest this". Resolving a decision
  // no longer records the unchosen options as rejected stances (check_feedback
  // writes only the approval); the human opts ONE unchosen option into the
  // ledger here. Records through the same recordRejectedOption helper the old
  // implicit path used, so an explicitly rejected option is keyed — and gated —
  // exactly as an auto-recorded one was: session key `${label}: ${title}`,
  // cross-project key the option's concept.
  //
  // Guards (all fail-closed, nothing written):
  //   - the decision must be RESOLVED, with a recorded pick (409
  //     decision_not_resolved). Marking an option on a pending card would let
  //     a later pick of that same option be approved AND rejected — the gate
  //     would then block the approach the human chose. The check and the write
  //     run under withDecisionResolveLock (the #464/#484 resolve serialization)
  //     so a resolve can't land between them.
  //   - the route accepts the decisionId OR the backing artifact id, but always
  //     resolves the REAL decisionId first, so the chosen-option check can't be
  //     skipped by addressing the card by its artifact id.
  //   - the chosen option is refused (400).
  //   - a closed card — superseded (incl. the revise window), retracted, or
  //     obsolete — is refused with #492's 409 decision_closed.
  // Idempotent: recordRejectedApproach dedupes on the description. A repeat
  // KEEPS the first recorded reason (the store only fills a blank one); the
  // response returns the stored reason so the caller can see what was kept.
  app.post("/api/decisions/:decisionId/options/:optionId/never-suggest", async (c) => {
    const sid = getSessionId(c);
    const store = getStore(sid);
    if (!store) return c.json(NO_SESSION_RESPONSE, 409);
    const requestedId = c.req.param("decisionId");
    const optionId = c.req.param("optionId");
    const bodyVal = await readJsonValue(c);
    if (!bodyVal.ok) return bodyVal.res;
    const parsed = DecisionOptionNeverSuggestBodySchema.safeParse(bodyVal.value ?? {});
    if (!parsed.success) return c.json(formatZodIssues(parsed.error), 400);

    // #711 — End admission before the shared resolve lock, as resolve does:
    // never hold the resolve lock while waiting on closeout.
    return withReviewWrite(c, store, sid, (sid) => withDecisionResolveLock(store, async () => {
      const artifacts = await store.getArtifacts();
      const artifact = artifacts.find(
        (a) =>
          a.type === "decision" &&
          ((a.content as { decisionId?: string } | null)?.decisionId === requestedId || a.id === requestedId),
      );
      if (!artifact) {
        return c.json(
          { error: "decision_not_in_session", code: ERROR_CODES.decision_not_in_session,
            message: "This decision belongs to a different session than the one this tab is bound to." },
          404,
        );
      }
      const content = artifact.content as { decisionId?: string; context?: string; title?: string; options?: DecisionOption[] } | null;
      // The REAL decision id — never the artifact id the caller may have sent.
      const decisionId = typeof content?.decisionId === "string" && content.decisionId ? content.decisionId : artifact.id;
      const options = Array.isArray(content?.options) ? content.options : [];
      const option = options.find((o) => o.id === optionId);
      if (!option) {
        return c.json(
          { error: `optionId "${optionId}" is not an option of decision ${decisionId}`, code: ERROR_CODES.validation_error },
          400,
        );
      }
      const closed = classifyClosedDecision(artifact, artifacts);
      if (closed) return c.json(closedResolveBody(closed, decisionId), 409);
      const chosenId = (await store.getDecision(decisionId))?.response?.optionId;
      if (!chosenId) {
        return c.json(
          { error: "decision_not_resolved", code: ERROR_CODES.decision_not_resolved, decisionId,
            message: "Pick an option first — “Never suggest this” is for the options you didn't choose." },
          409,
        );
      }
      // The option the human CHOSE can't also be a "never suggest" stance — that
      // would hard-block the very approach they just approved.
      if (chosenId === optionId) {
        return c.json(
          { error: "You chose this option — it can't also be remembered as rejected.", code: ERROR_CODES.validation_error },
          400,
        );
      }
      // Same label check_feedback keys the approval on (P3): the short title,
      // else the context, else the artifact title.
      const label = content?.title?.trim() || content?.context?.trim() || artifact.title;
      const humanReason = parsed.data.reason?.trim();
      const reason = humanReason || composeOptionRejectReason(option, "");
      const description = `${label}: ${option.title}`;
      const memoryBefore = (await store.getSessionMemory()).rejectedApproaches;
      const alreadyRecorded = memoryBefore.some((r) => r.description === description);
      // #866 slice 2 — other names for this option: the companion reject's
      // checks, before anything is recorded (the cap counts the stance's
      // current names when it already exists).
      let aliasAdd: string[] = [];
      if ((parsed.data.aliases ?? []).some((a) => a.trim().length > 0)) {
        if (!store.updateStanceAliases) {
          return c.json({ error: "This session can't save other names for a stance.", code: ERROR_CODES.validation_error }, 400);
        }
        const v = prevalidateRejectAliases(parsed.data.aliases, memoryBefore.find((r) => r.description === description)?.aliases ?? []);
        if (!v.ok) return c.json({ error: v.error, code: ERROR_CODES.validation_error }, 400);
        aliasAdd = v.add;
      }
      const saved = await recordRejectedOption(store, (event) => broadcast(event, sid), {
        context: label,
        option,
        reason,
        sourceArtifactId: artifact.id,
      });
      const aliasOutcome = await saveRejectAliases(store, rejectAliasTarget(saved), aliasAdd, {
        what: "the rejected option", broadcast: (e) => broadcast(e, sid), log,
      });
      const stored = (await store.getSessionMemory()).rejectedApproaches.find((r) => r.description === description);
      log(`[decision] never-suggest ${decisionId}/${optionId}${alreadyRecorded ? " (already recorded)" : ""}`);
      return c.json({
        status: "recorded",
        description,
        alreadyRecorded,
        ...(stored?.reason ? { reason: stored.reason } : {}),
        ...aliasOutcome,
      });
    }));
  });

  // #680 slice 4 — "Rule this out" on a spot in a page: record a rejected
  // stance from the anchored text, with the human's own reason.
  //   - description = pageRuleOutKey(anchor.quote) (shared, so the companion
  //     shows the exact phrase recorded); reason = the human's text, required,
  //     never composed; sourceArtifactId = this page; sourceAnchor = the anchor
  //     (provenance only); origin = "page_rule_out", which keeps the stance
  //     project-local: it is never mirrored into the cross-project ledger,
  //     even when this project publishes (the phrase is agent-written page
  //     text and may be private).
  //   - The phrase must pass the shared checkPageRuleOut (no_text /
  //     too_short / too_generic, the same messages the companion shows), and
  //     the SAME matcher and page projection the gate uses (artifactProposal +
  //     findRejectedApproachMatch, page-rule-out scoping) must fire on this
  //     page's body, or the stance would never fire (a selection across
  //     paragraphs, a whole container).
  //   - Scope: the gate matches a page rule-out ONLY against page body text
  //     (present_page, a page revise, a file-watch save), forward only — never
  //     other artifact types, titles, or the PreToolUse hook.
  //   - The stance is recorded FIRST (a busy preferences lock commits nothing,
  //     as /api/comments does for the send-back), then an anchored human
  //     comment carrying the reason and a `ruleOut` marker lands on the page.
  //     That comment is how the agent hears about it: check_feedback delivers
  //     it in the page's comment stream, the same lane every page comment uses.
  //   - The page's status doesn't change (an approved page may take a rule-out:
  //     it applies to future pages).
  //   - An anchor from the frame only ever pre-targets the companion UI; this
  //     route runs only on the human's explicit submit there.
  app.post("/api/artifacts/:artifactId/rule-out", async (c) => {
    const sid = getSessionId(c);
    const store = getStore(sid);
    if (!store) return c.json(NO_SESSION_RESPONSE, 409);
    const artifactId = c.req.param("artifactId");
    const bodyVal = await readJsonValue(c);
    if (!bodyVal.ok) return bodyVal.res;
    const parsed = PageRuleOutBodySchema.safeParse(bodyVal.value);
    if (!parsed.success) return c.json(formatZodIssues(parsed.error), 400);
    const anchor = parsed.data.htmlAnchor;
    const reason = parsed.data.reason.trim();

    const artifacts = await store.getArtifacts();
    const page = artifacts.find((a) => a.id === artifactId);
    if (!page) {
      return c.json(
        { error: "artifact_not_in_session", code: ERROR_CODES.artifact_not_in_session,
          message: "This artifact belongs to a different session than the one this tab is bound to." },
        404,
      );
    }
    if (page.type !== "page") {
      return c.json({ error: "Only a page's spots can be ruled out this way.", code: ERROR_CODES.validation_error }, 400);
    }
    if (isClosedArtifactStatus(page.status) && !isLateCommentableStatus(page.status)) {
      return c.json(
        { error: "This version of the page is no longer under review.", code: ERROR_CODES.rule_out_page_closed, status: page.status },
        409,
      );
    }

    const notGateable = (why: string, message: string) =>
      c.json({ error: message, code: ERROR_CODES.rule_out_not_gateable, reason: why }, 400);
    // Same check, same message the companion shows before submit.
    const checked = checkPageRuleOut(anchor.quote);
    if (!checked.ok) return notGateable(checked.reason, PAGE_RULE_OUT_MESSAGES[checked.reason]);
    const description = checked.key;
    // The exact rule the gate will apply to this stance (a page rule-out
    // matches page body text only, forward): it must fire on this page.
    const proposal = artifactProposal("page", page.title, page.content);
    const probe = [{ description, origin: "page_rule_out" as const }];
    if (!proposal || !findRejectedApproachMatch(proposal.text, probe, { rawEditTextFrom: proposal.rawEditTextFrom ?? 0 })) {
      return notGateable(
        "not_on_page",
        `The gate can't find “${description}” within one block of this page, so it would never fire. Select text inside one paragraph, cell or heading.`,
      );
    }

    // #711 — read-only checks above; End admission covers the ledger write,
    // the rule-out comment and their broadcasts.
    return withReviewWrite(c, store, sid, async (sid) => {
      // Idempotent on the description, like never-suggest: a repeat keeps the
      // first recorded reason (the store only fills a blank one) and adds no
      // second rule-out comment.
      const before = (await store.getSessionMemory()).rejectedApproaches.find((r) => r.description === description);
      const alreadyRecorded = !!before;
      // origin page_rule_out: project-local always, never mirrored to the shared ledger.
      await store.recordRejectedApproach({ description, reason, sourceArtifactId: page.id, sourceAnchor: anchor, origin: "page_rule_out" });
      const stored = (await store.getSessionMemory()).rejectedApproaches.find((r) => r.description === description);
      // The reason that is actually recorded (the first one, on a repeat).
      const storedReason = stored?.reason ?? reason;

      // The comment the agent hears about it through. On a repeat, reuse the
      // existing rule-out comment; if there is none (the first attempt's comment
      // never landed) and the row is this page's rule-out, leave one carrying the
      // RECORDED reason; a pre-existing row from elsewhere gets no comment (the
      // agent already holds that stance).
      let comment: Awaited<ReturnType<ReviewStore["addComment"]>> | undefined;
      if (alreadyRecorded) {
        comment = (await store.getCommentsForArtifact(page.id))
          .find((x) => x.author === "human" && x.ruleOut?.description === description);
      }
      const ownsRow = stored?.origin === "page_rule_out" && stored.sourceArtifactId === page.id;
      if (!comment && ownsRow) {
        const newId = `cmt_${nanoid(10)}`;
        const added = await store.addComment({
          id: newId,
          artifactId: page.id,
          content: storedReason,
          author: "human",
          target: { artifactId: page.id, htmlAnchor: anchor },
          intent: "comment",
          parentCommentId: null,
          ruleOut: { description },
        });
        comment = added;
        if (added.id === newId) {
          broadcast({ type: "comment_added", comment: added }, sid);
          broadcast({ type: "feedback_received", commentId: added.id, artifactId: page.id, intent: "comment" }, sid);
        }
      }
      if (!alreadyRecorded) {
        broadcast({ type: "ledger_write", kind: "rejected", description, reason: storedReason, sourceArtifactId: page.id }, sid);
      }
      log(`[page] rule-out ${page.id}${alreadyRecorded ? " (already recorded)" : ""}`);
      return c.json({
        status: "recorded",
        description,
        alreadyRecorded,
        reason: storedReason,
        ...(comment ? { comment } : {}),
      });
    });
  });

  // Approve/revise/reject a plan from the web UI
  app.post("/api/artifacts/:artifactId/status", async (c) => {
    const sid = getSessionId(c);
    const store = getStore(sid);
    if (!store) return c.json(NO_SESSION_RESPONSE, 409);
    // AA7b — getSessionId is on IStore, the cast was dead weight.
    const storeSid = store.getSessionId?.() ?? "(unknown)";
    const artifactId = c.req.param("artifactId");
    // H2-2 (#145) — see /api/comments: honest generic 400 on a malformed
    // body, Zod field-level errors preserved on a valid-but-wrong-shape body.
    const bodyVal = await readJsonValue(c);
    if (!bodyVal.ok) return bodyVal.res;
    const parsed = StatusUpdateBodySchema.safeParse(bodyVal.value);
    if (!parsed.success) {
      log(`[status] REJECTED — body schema invalid for ${artifactId} (header.sid=${sid ?? "(none)"}, store.sid=${storeSid}): ${parsed.error.issues[0]?.message}`);
      return c.json(formatZodIssues(parsed.error), 400);
    }
    const { status, feedback, concept: humanConcept, reason: autoReason, reviewedRevision, acknowledgeOpenComments, reasonCommentId } = parsed.data;
    // #866 slice 2 — "Other names for this?" from the companion's reject step.
    // Blank entries are dropped; an all-blank list is the same as none.
    const rejectAliases = (parsed.data.aliases ?? []).filter((a) => a.trim().length > 0);
    if (rejectAliases.length > 0 && status !== "rejected") {
      return c.json({ error: "aliases can only be named when rejecting", code: ERROR_CODES.validation_error }, 400);
    }

    // U0.6 diagnostic — log the routing decision so we can confirm whether
    // the UI's X-Session-Id matches the store the artifact actually lives
    // in. If they differ (hypothesis A), the mutation lands in the wrong
    // store and the agent's wrapper polling a different session never sees
    // the approval.
    const artsBefore = await store.getArtifacts();
    const target = artsBefore.find((a) => a.id === artifactId);
    // U7 — tag the transition with WHO/WHAT triggered it. This route
    // exclusively serves the companion UI, so we map status → ui_*_button.
    const reason =
      status === "approved" ? "ui_approve_button" :
      status === "revised" ? "ui_revise_button" :
      status === "obsolete" ? "ui_dismiss_obsolete" :
      "ui_reject_button";
    log(
      `[status] header.sid=${sid ?? "(none)"} store.sid=${storeSid} artifactId=${artifactId} ` +
      `targetFound=${!!target} fromStatus=${target?.status ?? "(missing)"} toStatus=${status} reason=${reason}`,
    );

    // F6 — hypothesis A, CONFIRMED in the round-4 review: the U0.6 log above
    // fired with targetFound=false and the route still returned 200 while
    // updateArtifactStatus silently no-op'd. A verdict on an artifact this
    // store doesn't own must FAIL LOUDLY (the UI's safeFetch toasts non-2xx
    // and rolls back the optimistic flip) — never report success for a write
    // that didn't land.
    if (!target) {
      return c.json(
        { error: "artifact_not_in_session", code: "artifact_not_in_session",
          message: "This artifact belongs to a different session than the one this tab is bound to." },
        404,
      );
    }

    // #711 — End admission spans the verdict from its commit-time checks
    // through the ledger record, status write, flush and broadcasts.
    return withReviewWrite(c, store, sid, async (sid) => {
      function stalePageResponse(successorId: string, successorVersion: number | undefined) {
        broadcast({ type: "artifact_updated", artifactId, status: "superseded" }, sid);
        return c.json({
          error: ERROR_CODES.parent_superseded,
          code: ERROR_CODES.parent_superseded,
          currentStatus: "superseded",
          successorId,
          successorVersion,
          message: `This page has been replaced by ${successorId}. Review the newer version before recording a verdict.`,
        }, 409);
      }
      const staleAtRead = stalePageVerdictSuccessor(target, artsBefore, reason);
      if (staleAtRead) return stalePageResponse(staleAtRead.id, staleAtRead.version);

      // #521 — an AUTO (confidence countdown) approval must still be permitted
      // at commit time: the human may have lowered the autonomy level (or the
      // artifact may have been revised) after the countdown armed / the request
      // was dispatched. Typed refusal, no state change. A human click carries no
      // auto reason and is never gated.
      if (autoReason === "auto_confidence") {
        const level = await store.getAutonomyLevel();
        const confidence = (target.content as { confidence?: string } | null)?.confidence;
        if (status !== "approved" || target.type === "debrief" || level === "supervised" || confidence !== "high" || target.status !== "draft") {
          log(`[status] REFUSED auto-approve on ${artifactId}: level=${level} confidence=${confidence ?? "(none)"} status=${target.status}`);
          return c.json(
            {
              error: "auto_approve_not_permitted",
              code: "auto_approve_not_permitted",
              autonomyLevel: level,
              message:
                "Auto-approval is no longer permitted (the autonomy level or the artifact changed). Nothing was approved — review it and approve yourself.",
            },
            409,
          );
        }
      }

      // O3 (#231) — cross-tab last-wins verdict guard. A stale second tab (opened
      // before the verdict, still rendering the draft footer) can POST a DIFFERENT
      // terminal verdict onto an already-final one — silently reversing the human's
      // real decision. Refuse it with a 409 carrying the current truth, and
      // re-broadcast the REAL status so the stale tab refreshes to it (its footer
      // collapses to the passive verdict chip). Draft→terminal and same-verdict
      // re-asserts are unaffected; the store backstops this too. See verdict-guard.ts.
      if (isCrossTerminalVerdictFlip(target.status, status, reason)) {
        const at = target.updatedAt;
        log(
          `[status] REFUSED cross-tab verdict flip on ${artifactId}: ` +
          `${target.status} → ${status} (reason=${reason}) — verdict already final at ${at}`,
        );
        // Refresh the stale tab to the TRUE status (not the attempted one).
        broadcast({ type: "artifact_updated", artifactId, status: target.status }, sid);
        return c.json(
          {
            error: "verdict_already_final",
            code: "verdict_already_final",
            currentStatus: target.status,
            at,
            message:
              `This artifact was already ${target.status}${at ? ` at ${at}` : ""} in another tab. ` +
              `A finalized verdict can't be reversed — this tab has been refreshed to the current state.`,
          },
          409,
        );
      }

      // #686 P2d — skeleton plans only: an approve must bind to the version the
      // human reviewed, and open line/step comments block it. Reject / revise /
      // dismiss are never gated, nor is a same-verdict re-assert.
      if (status === "approved" && target.type === "plan" && target.status !== "approved" && isSkeletonPlanContent(target.content)) {
        const artifactsNow = await store.getArtifacts();
        const live = artifactsNow.find((a) => a.id === artifactId) ?? target;
        // Binding token = the artifact's updatedAt, which every in-place
        // mutation of a draft plan bumps (progress / live skeleton re-reads,
        // rename, status). Absent token (older client) = no check.
        if (reviewedRevision !== undefined && reviewedRevision !== live.updatedAt) {
          log(`[status] REFUSED stale skeleton plan approve on ${artifactId}: reviewed=${reviewedRevision} current=${live.updatedAt}`);
          // Refresh the tab to the current plan (a full-artifact patch, so its
          // next approve carries the current token).
          broadcast({ type: "artifact_content_updated", artifact: live }, sid);
          return c.json({
            error: ERROR_CODES.stale_review,
            code: ERROR_CODES.stale_review,
            currentStatus: live.status,
            currentRevision: live.updatedAt,
            artifact: live,
            message: "This plan changed after you opened it. Review the current version before approving.",
          }, 409);
        }
        // An auto (confidence countdown) approval can never acknowledge open
        // comments on the human's behalf.
        const acknowledged = acknowledgeOpenComments === true && autoReason !== "auto_confidence";
        if (!acknowledged) {
          const open = openLineComments(artifactId, await store.getCommentsForArtifact(artifactId), artifactsNow);
          if (open.length > 0) {
            log(`[status] REFUSED skeleton plan approve on ${artifactId}: ${open.length} open line comment(s)`);
            return c.json({
              error: ERROR_CODES.open_line_comments,
              code: ERROR_CODES.open_line_comments,
              openCount: open.length,
              openCommentIds: open.map((cm) => cm.id),
              message:
                `You have ${open.length} line comment${open.length === 1 ? "" : "s"} on this plan that ${open.length === 1 ? "hasn't" : "haven't"} been answered or resolved. ` +
                "Wait for a reply, resolve them, or approve anyway.",
            }, 409);
          }
        }
      }

      // #408 review — RECORD FIRST, then commit the verdict. The rejected
      // approach is what makes the gate remember; recording it after the status
      // flip meant a busy preferences lock (ELOCKED → 503) left the artifact
      // `rejected` with no memory of it and no artifact_updated broadcast, while
      // the UI rolled its optimistic patch back. Now a lock failure throws here,
      // before anything is committed, and the route's onError answers 503
      // lock_busy — status, plan review and comment all stay unchanged, so the
      // UI rollback is the truth and a retry is clean. (recordRejectedApproach is
      // idempotent on description, so a retry never duplicates the row.)
      // When an artifact is rejected, remember the approach so pre-flight blocks
      // any future re-proposal. reason is the feedback comment (required
      // client-side).
      let rejection: { description: string; reason?: string; sourceArtifactId: string; concept?: string } | null = null;
      if (status === "rejected") {
        const artifact = target;
        // #193 E2 — the comprehension surfaces capture NO taste stance on reject
        // (see LEDGER_EXEMPT_REJECT_TYPES): an explainer teaches existing code, a
        // debrief accounts for finished work — neither proposes an approach. The
        // plain `rejected` status still lands below; here we skip BOTH the
        // ledger write and its `ledger_write` broadcast so nothing misreports a
        // stance being remembered. recordRejectedApproach guards this
        // authoritatively too — this is the belt to its suspenders.
        if (artifact && LEDGER_EXEMPT_REJECT_TYPES.has(artifact.type)) {
          // no-op — status flip only, no cross-project stance
        } else if (artifact && artifact.type !== "decision") {
          // The cross-project ledger key, in priority order:
          //   1. the HUMAN-named concept from the reject prompt (the whole point
          //      — the user phrases the pattern they're rejecting, so a future
          //      paraphrase gets caught), then
          //   2. AA1 — the artifact's own Y5-style concept (code_change carries
          //      one today; spec/plan may in future), then
          //   3. #171 — for a changeset, the changeset TITLE (it carries no
          //      top-level concept). This records exactly ONE framing entry —
          //      NO per-file fan-out, the exact over-block class #195's review
          //      killed; demo isolation is inherited via recordRejectedApproach.
          const artConcept: string | undefined = (artifact.content as any)?.concept?.name;
          // Q2 review H2 — the changeset fallback is the ONE key here that no
          // human ever authored: agents title changesets after the file they
          // touch, so this used to publish "packages/api/src/auth/
          // session-store.ts — swap Redis for a Map" verbatim into the shared
          // ledger, from a UI promising no file paths leave the project. Strip
          // the machine-generated path prefix (see concept-hygiene.ts for why
          // this cannot cost recall — a path-laden key could never match another
          // project's proposal in the first place). Applied ONLY here: a concept
          // the human typed, or one the agent named via Y5, is kept verbatim.
          const changesetFallback =
            artifact.type === "changeset" ? stripLeadingPathToken(artifact.title) : undefined;
          const concept = humanConcept?.trim() || artConcept || changesetFallback || undefined;
          rejection = { description: artifact.title, reason: feedback?.trim() || undefined, sourceArtifactId: artifactId, concept };
        } else if (artifact && artifact.type === "decision") {
          // #169 (+F1) — a WHOLE-CARD decision rejection is the "wrong question /
          // don't do this at all" gesture: the human rejects the FRAMING, not the
          // individual options. So record ONE framing-level entry, NOT one per
          // option. Fanning out per option (an earlier cut) poisoned every
          // option's surface noun project-wide: rejecting "Which cache backend?"
          // (Redis/Memcached/…) then surface-blocked a Redis job-queue edit, a
          // docker `redis:` service, an `lru-cache` import — because the matcher
          // pulls the post-colon noun ("…: Redis" → "redis") and matches it
          // everywhere. Keying on the QUESTION instead means the concept lane
          // catches a re-proposal of the same framing ("cache backend") while an
          // unrelated Redis edit sails through. The per-option-with-a-pick signal
          // lives on the explicit per-option "Never suggest this" (#549) and the
          // "none of these fit" send-back — both of which name specific options.
          //
          // Concept key priority mirrors the non-decision path: (1) the
          // HUMAN-named concept from the reject prompt (F3 — the whole point of
          // the field; earlier this branch discarded it), then (2) the card's
          // M1.1 SHORT title (the fork-naming question — a far tighter framing key
          // than the full-paragraph context), then (3) the context/question.
          // BACKCOMPAT: on a pre-M1 decision (no content.title) this collapses to
          // `humanConcept?.trim() || context || undefined` — byte-identical to
          // before, so no EXISTING ledger entry is re-keyed and the #195
          // one-framing-entry semantics are untouched.
          const content = artifact.content as { context?: string; title?: string } | null;
          const context = content?.context?.trim() || artifact.title;
          const concept = humanConcept?.trim() || content?.title?.trim() || context || undefined;
          rejection = { description: artifact.title, reason: feedback?.trim() || undefined, sourceArtifactId: artifactId, concept };
        }
      }
      // #866 slice 2 — other names the human typed at the reject step become
      // confirmed aliases on the resulting stance. HUMAN authority: this route
      // is bearer-gated like every mutation and no MCP tool reaches it. They
      // are validated HERE, before anything is recorded, with the same
      // validator as POST /api/stances/:id/aliases (length, hidden chars,
      // secrets, recovery paths, duplicates, the per-stance cap against the
      // row's current aliases), so a bad name refuses the whole reject and
      // nothing changes. They are written after the verdict commits (below).
      let aliasAdd: string[] = [];
      if (rejectAliases.length > 0) {
        if (!rejection) {
          return c.json({ error: "This reject records no stance, so it can't take other names.", code: ERROR_CODES.validation_error }, 400);
        }
        const existingRow = (await store.getSessionMemory({ readOnly: true })).rejectedApproaches
          .find((r) => r.description === rejection!.description);
        if (!store.updateStanceAliases) {
          return c.json({ error: "This session can't save other names for a stance.", code: ERROR_CODES.validation_error }, 400);
        }
        const v = prevalidateRejectAliases(rejectAliases, existingRow?.aliases ?? []);
        if (!v.ok) return c.json({ error: v.error, code: ERROR_CODES.validation_error }, 400);
        aliasAdd = v.add;
      }
      // #408 review (M1) — the conflict check comes BEFORE recording: a verdict
      // that will 409 session_review_conflict must leave preferences untouched,
      // exactly as on main (which returned before recording). A predicted
      // conflict skips the record and falls through unchanged, so the flush
      // below still produces the 409 and keeps the human's feedback comment
      // durable, as before.
      let retractOnConflict: string | null = null;
      let recordAfterFlush = false;
      // #866 slice 2 review — the EXACT stance row this reject recorded (id +
      // revision), captured at the record, so the later alias save can never
      // land on a row retired and re-created in between.
      let aliasTarget: { id: string; revision: string } | null = null;
      // Synchronous on purpose: the page branch must not yield its turn.
      const bindAliasTarget = (saved: unknown): RejectAliasTarget | null => (aliasAdd.length === 0 ? null : rejectAliasTarget(saved));
      if (rejection && await store.previewReviewConflict?.(artifactId, status)) {
        recordAfterFlush = true; // predicted 409; if the flush unexpectedly succeeds, record then
      } else if (rejection) {
        const had = (await store.getSessionMemory()).rejectedApproaches
          .some((r) => r.description === rejection!.description);
        if (target.type === "page") {
          // The daemon's FileStore reads and records synchronously. Keep this
          // live check, the ledger write and the status mutation in one turn.
          const current = store.getArtifacts();
          const artifacts = current instanceof Promise ? await current : current;
          const stale = stalePageVerdictSuccessor(artifacts.find((a) => a.id === artifactId), artifacts, reason);
          if (stale) return stalePageResponse(stale.id, stale.version);
          const recorded = store.recordRejectedApproach(rejection);
          // Never await a plain row: that would yield this turn.
          aliasTarget = bindAliasTarget(recorded instanceof Promise ? await recorded : recorded);
        } else {
          aliasTarget = bindAliasTarget(await store.recordRejectedApproach(rejection));
        }
        if (!had) retractOnConflict = rejection.description;
      }

      const feedbackCommentId = feedback && target.type === "page" && (status === "revised" || status === "rejected")
        ? `cmt_${nanoid(10)}` : undefined;
      const addFeedbackComment = (content: string) => store.addComment({
        id: feedbackCommentId ?? `cmt_${nanoid(10)}`,
        artifactId, content, author: "human", verdictFeedback: true,
      });
      let pageFeedbackComment: Comment | undefined;
      try {
        const transition = feedbackCommentId
          ? store.updateArtifactStatus(artifactId, status, reason, { feedbackCommentId })
          : target.type === "page" && status === "approved"
            ? store.updateArtifactStatus(artifactId, status, reason, { automatic: autoReason === "auto_confidence" })
            : store.updateArtifactStatus(artifactId, status, reason);
        if (transition) await transition;
        // FileStore wakes waiters during the verdict update. Its page note
        // must be appended in the same turn before the waiters can resume.
        if (target.type === "page" && feedback) {
          const comment = addFeedbackComment(feedback);
          pageFeedbackComment = comment instanceof Promise ? await comment : comment;
        }
      } catch (err) {
        if (target.type === "page" && err instanceof ParentSupersededError && err.successorId) {
          return stalePageResponse(err.successorId, err.successorVersion);
        }
        throw err;
      }
      // "obsolete" is a dismissal, not a plan-review verdict — don't resolve a
      // plan review with it (and it narrows status to the three verdicts).
      if (status !== "obsolete") {
        await store.resolvePlanReview(artifactId, status, feedback);
      }
      // X6 — see comment above; HTTP-side mutations pass null for `server`.
      await updateTaskStatus(artifactId, store);

      // Preserve the human's explanation even if the artifact verdict races a
      // concurrent proposal rewrite. flush() keeps comments durable while it
      // rejects the unsafe artifact merge below, so the 409 is truthful about
      // the verdict without silently discarding the user's words.
      // #866 slice 2 review — ONE writer for the reason: a retried reject
      // whose reason comment an earlier attempt already posted names it, and
      // that exact comment stands for this verdict (no second copy, however
      // long after the dedupe window). The ledger still records `feedback`.
      const reasonAlreadyStored = !!feedback && !!reasonCommentId && status === "rejected" && target.type !== "page" &&
        (await store.getCommentsForArtifact(artifactId)).some((cm) =>
          cm.id === reasonCommentId && cm.author === "human" && cm.target.artifactId === artifactId &&
          !cm.parentCommentId && cm.content.trim() === feedback.trim());
      if (feedback && !reasonAlreadyStored) {
        const comment = pageFeedbackComment ?? await addFeedbackComment(feedback);
        broadcast({ type: "comment_added", comment }, sid);
      }

      // U0.6 — force the debounced flush so the Stop hook (which reads
      // .deeppairing/sessions/*/artifacts.json directly from disk) sees the
      // new status before its next tick. Without this, a 100ms debounce window
      // can mean the hook reads stale `draft` and traps the agent in a poll
      // loop even though the user just approved.
      // AA7b — forceFlush is required on IStore, no cast needed.
      // F10 review — ordinary disk failures remain log-and-retry because the
      // verdict already landed in memory. A review/content ownership conflict is
      // different: reporting success would authorize content this reviewer never
      // saw. Return 409 before any success broadcast; FileStore freezes its
      // authorization reads until the session is reloaded.
      try {
        await store.forceFlush();
      } catch (err) {
        if (isSessionReviewConflictError(err)) {
          // A concurrent rewrite landed in the ms between the preview and this
          // flush: undo the local rejection row this request added.
          if (retractOnConflict) {
            try { await store.retractRejectedApproach?.(retractOnConflict); }
            catch (retractErr) { console.error(`[deepPairing] could not retract rejection after a review conflict: ${retractErr}`); }
          }
          return c.json({
            error: "session_review_conflict",
            code: ERROR_CODES.session_review_conflict,
            message: err.message,
          }, 409);
        }
        console.error(`[deepPairing] verdict flush failed (verdict landed in memory; debounced flush will retry): ${err}`);
      }

      if (rejection && recordAfterFlush) aliasTarget = bindAliasTarget(await store.recordRejectedApproach(rejection));
      if (rejection) broadcast({ type: "ledger_write", kind: "rejected", ...rejection }, sid);
      broadcast({ type: "artifact_updated", artifactId, status }, sid);

      // #866 slice 2 — the verdict is committed and broadcast; now save the
      // human's other names on the exact row this reject recorded. Nothing
      // here may fail the request: the reject is real and must not be rolled
      // back by the client. A race (the row retired, re-created, changed or
      // filled to the cap) or a throw is reported as `aliasesNotSaved`.
      const aliasOutcome = rejection
        ? await saveRejectAliases(store, aliasTarget, aliasAdd, { what: "the reject", broadcast: (e) => broadcast(e, sid), log })
        : {};

      return c.json({
        status: "updated",
        artifactId,
        ...aliasOutcome,
      });
    });
  });

  // #171/#175 — set ONE file's DISPOSITION: reviewed (looks right) or
  // needs_changes (flagged, with an optional reason), or clear it. This is
  // review PROGRESS persisted on the artifact content — NOT a decision record
  // (only approve/revise/reject write decisions). The whole-changeset action is
  // DERIVED in the UI from the dispositions (all reviewed → Approve; any flagged
  // → Send back the flagged files with their reasons).
  app.post("/api/artifacts/:artifactId/changeset-review", async (c) => {
    const sid = getSessionId(c);
    const store = getStore(sid);
    if (!store) return c.json(NO_SESSION_RESPONSE, 409);
    const artifactId = c.req.param("artifactId");
    // H2-2 (#145) — honest generic 400 on a malformed body; Zod field errors on
    // a valid-but-wrong-shape body.
    const bodyVal = await readJsonValue(c);
    if (!bodyVal.ok) return bodyVal.res;
    const parsed = ChangesetReviewBodySchema.safeParse(bodyVal.value);
    if (!parsed.success) return c.json(formatZodIssues(parsed.error), 400);
    const { filePath, state, reason } = parsed.data;

    // F6 — same cross-session guard as status/rename: a verdict on an artifact
    // this store doesn't own must FAIL LOUDLY (the UI rolls back its optimistic
    // flip), never report success for a write that didn't land.
    const target = (await store.getArtifacts()).find((a) => a.id === artifactId);
    if (!target) {
      return c.json(
        { error: "artifact_not_in_session", code: "artifact_not_in_session",
          message: "This artifact belongs to a different session than the one this tab is bound to." },
        404,
      );
    }
    if (!store.setChangesetFileReview) {
      return c.json({ error: "unsupported", code: "unsupported", message: "This store can't persist changeset review state." }, 409);
    }
    const setFileReview = store.setChangesetFileReview.bind(store);
    // #711 — End admission covers the disposition write, flush and broadcast.
    return withReviewWrite(c, store, sid, async (sid) => {
      const updated = await setFileReview(artifactId, filePath, state, reason);
      if (!updated) {
        // Not a changeset, or the path isn't part of it — the caller's mistake,
        // surfaced honestly rather than a silent 200.
        return c.json(
          { error: "not_a_changeset_file", code: "not_a_changeset_file",
            message: "That artifact is not a changeset, or the file path is not part of it." },
          400,
        );
      }
      // Persist before reporting success. Review dispositions authorize the
      // changeset's file contents, so a concurrent proposal rewrite must surface
      // the global typed 409 and suppress the success broadcast.
      await store.forceFlush();
      // Full-artifact patch: review state lives in content, so the web store must
      // replaceArtifact (like plan_progress_updated), not just patch a status.
      broadcast({ type: "changeset_review_updated", artifact: updated }, sid);
      return c.json({ status: "updated", artifactId });
    });
  });

  return app;
}
