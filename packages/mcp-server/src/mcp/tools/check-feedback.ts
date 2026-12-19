import type { ToolContext, ToolResult } from "./types.js";
import { PENDING_DRAFT_TYPES, WAITING_DRAFT_TYPES, ACKNOWLEDGE_ONLY_DRAFT_TYPES } from "./types.js";
import type { Artifact, Comment, Request } from "@deeppairing/shared";
import { commentResolutionSnapshot, effectiveHumanResolution } from "../../store/comment-resolution.js";
import { deliverComment, commentSecretNote, requestSecretNote, requestScopeNote, artifactHumanLabel } from "./check-feedback-delivery.js";
import { decisionFeedback } from "./decision-feedback.js";
import { SERVER_VERSION } from "../../version.js";
import { ERROR_CODES } from "../../error-codes.js";
import { collectUnansweredQuestions, describeRequestIntent, isClosedArtifactStatus, coerceChangesetContent, coercePageContent, errorMessage, undeliveredFileWatchRefs, PAGE_RENDER_ISSUES_VISUAL_ID, parsePageRenderIssues, describePageRenderIssues, effectivePageAnchor } from "@deeppairing/shared";
import { getGlobalStore } from "../../store/global-store.js";
import { AUTONOMY_POLICY_LINE } from "../autonomy-policy.js";
import { formatWorkerStops, workerStopClause, type WorkerStopBatch } from "../../store/worker-stop-notices.js";
import { collectPageWatchNotices } from "./page-watch-feedback.js";
import { openPageAsks, pageAsksFor, type PageAskScan } from "../page-asks.js";
import { sessionOwesDebrief } from "../../debrief-gate.js";
import { cliInvocation } from "../../cli-invocation.js";
import { briefEchoOf } from "../brief-ref.js";
import { decisionApprovalKeys } from "../../store/decision-approval.js";
import {
  LIVE_POLL_GRACE_MS,
  PendingAcks,
  beginConsumer,
  feedbackAckRefusal,
  describeHeld,
  endConsumer,
  feedbackStoreView,
  liveReservations,
  parseFeedbackFilter,
  type FeedbackAckFlush,
  type FeedbackFilter,
  type HeldTally,
  type Reservation,
} from "./feedback-ownership.js";

/**
 * H2-1 — surface a FROZEN cross-project philosophy ledger. v0.1.6 makes the
 * ledger REFUSE writes when its file is corrupt (to preserve months of history),
 * but recordInstance() returns void and every call site swallows in try/catch,
 * so the freeze was invisible: present_* / check_feedback reported success while
 * nothing was being recorded. This is the agent's poll loop, so surface it here.
 *
 * Returns `{ ledgerHealth: {...} }` ONLY when frozen; `{}` when healthy so the
 * common-case structuredContent stays byte-for-byte as before (this is the hot
 * path — no tokens added to the healthy payload). Best-effort: any error
 * reading health degrades to `{}` rather than breaking the poll.
 */
function ledgerHealthField(): { ledgerHealth?: { state: "frozen"; ledgerPath: string; backupPath?: string; remedy: string } } {
  try {
    const health = getGlobalStore().getHealth();
    if (health.state !== "frozen") return {};
    return {
      ledgerHealth: {
        state: "frozen",
        ledgerPath: health.ledgerPath,
        ...(health.backupPath ? { backupPath: health.backupPath } : {}),
        remedy:
          `The cross-project philosophy ledger at ${health.ledgerPath} is corrupt; ` +
          `new approvals/rejections are NOT being recorded until it is repaired. ` +
          (health.backupPath ? `A backup is at ${health.backupPath}. ` : "") +
          "Run `" + cliInvocation("doctor") + "` for the exact one-line fix (move the unreadable file aside so a fresh ledger can start).",
      },
    };
  } catch {
    return {};
  }
}

/**
 * #171/#175 — a changeset's per-file DISPOSITION, surfaced to the agent so it
 * can see which files the human marked look-right vs. flagged for changes (and
 * WHY, via reviewReasons). Returns `{ reviewState, reviewReasons, filesReviewed,
 * filesTotal }` ONLY for a changeset with files; `{}` for every other artifact
 * so the pending-entry shape stays byte-for-byte unchanged for non-changeset
 * drafts. #175 — "needs_changes" joins "reviewed"; legacy "skipped" is still
 * counted as dispositioned (so an old in-flight changeset's count is stable).
 */
function changesetReviewField(a: Artifact): {
  reviewState?: Record<string, "reviewed" | "needs_changes" | "skipped">;
  reviewReasons?: Record<string, string>;
  filesReviewed?: number;
  filesTotal?: number;
} {
  if (a.type !== "changeset") return {};
  const content = a.content as {
    files?: Array<{ path?: string }>;
    reviewState?: Record<string, unknown>;
    reviewReasons?: Record<string, unknown>;
  } | null;
  const files = Array.isArray(content?.files) ? content!.files : [];
  if (files.length === 0) return {};
  const raw = content?.reviewState ?? {};
  const reviewState: Record<string, "reviewed" | "needs_changes" | "skipped"> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v === "reviewed" || v === "needs_changes" || v === "skipped") reviewState[k] = v;
  }
  const rawReasons = content?.reviewReasons ?? {};
  const reviewReasons: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawReasons)) {
    if (typeof v === "string" && v.length > 0) reviewReasons[k] = v;
  }
  const filesReviewed = files.filter((f) => {
    const s = f.path ? reviewState[f.path] : undefined;
    return s === "reviewed" || s === "needs_changes" || s === "skipped";
  }).length;
  const out: {
    reviewState: Record<string, "reviewed" | "needs_changes" | "skipped">;
    reviewReasons?: Record<string, string>;
    filesReviewed: number;
    filesTotal: number;
  } = { reviewState, filesReviewed, filesTotal: files.length };
  if (Object.keys(reviewReasons).length > 0) out.reviewReasons = reviewReasons;
  return out;
}

/**
 * #714 gap 5 — the asks a pending `page` marks (data-dp-decision /
 * data-dp-question) that no human comment is anchored to yet, so the agent can
 * see what its pair still owes. The page text is scanned once per version
 * (linear, memoized by artifact id); comments are read across the version
 * chain, as the companion shows them, so an answer on v1 still answers the
 * same ask on v2. Best-effort: any failure reports nothing rather than
 * breaking the poll.
 */
/** The most open asks listed per page in structuredContent. */
const PAGE_OPEN_ASKS_MAX = 20;

async function pageOpenAsksField(
  a: Artifact,
  allArtifacts: Artifact[],
  store: ToolContext["store"],
): Promise<PageAskScan[]> {
  if (a.type !== "page") return [];
  try {
    const asks = pageAsksFor(a.id, coercePageContent(a.content).html);
    if (asks.length === 0) return [];
    const byId = new Map(allArtifacts.map((x) => [x.id, x] as const));
    const comments = [];
    const seen = new Set<string>();
    for (let cur: Artifact | undefined = a; cur && !seen.has(cur.id) && seen.size < 50; cur = cur.parentId ? byId.get(cur.parentId) : undefined) {
      seen.add(cur.id);
      comments.push(...((await store.getCommentsForArtifact(cur.id)) ?? []));
    }
    // Id-less asks can't be matched here (no DOM, no locator): they are
    // reported as unverifiable, never as answered or as owed.
    // An earlier version's comment counts only through ask continuity, so
    // its version's asks are scanned (memoized per id) from that version's
    // HTML; a version not in this snapshot gives none, and it doesn't count.
    const earlierAsks = (versionId: string) => {
      const v = byId.get(versionId);
      return v && v.type === "page" ? pageAsksFor(v.id, coercePageContent(v.content).html) : undefined;
    };
    return openPageAsks(asks.filter((q) => q.id), comments, { artifactId: a.id, version: a.version }, earlierAsks).concat(
      asks.filter((q) => !q.id),
    );
  } catch {
    return [];
  }
}

/**
 * R5 (round-13 MED) — an EXTERNAL changeset's provenance, surfaced on the
 * pending-artifact entry so a structured-only client can tell "your pair is
 * reviewing a colleague's PR" (nothing to apply) apart from "your pair is
 * reviewing YOUR change" (wait for the landing gate). Returns `{ reviewIntent:
 * "external", pr? }` ONLY for a changeset whose content.reviewIntent === "external"
 * (Q6 #232); `{}` for every other artifact, so the healthy / local-changeset
 * pending entry stays byte-for-byte unchanged (same only-when-present spread
 * discipline every other structured key uses). Never carries diff text.
 */
function changesetExternalField(a: Artifact): {
  reviewIntent?: "external";
  pr?: { number?: number; url?: string };
} {
  if (a.type !== "changeset") return {};
  const content = coerceChangesetContent(a.content);
  if (content.reviewIntent !== "external") return {};
  const pr: { number?: number; url?: string } = {};
  if (typeof content.source?.number === "number") pr.number = content.source.number;
  if (typeof content.source?.url === "string") pr.url = content.source.url;
  return { reviewIntent: "external", ...(Object.keys(pr).length > 0 ? { pr } : {}) };
}

/** R5 — a human-readable "your pair is reviewing PR #N" label for the pending
 *  external changeset(s). Dedupes PR numbers off content.source; degrades to a
 *  generic phrase when the agent didn't supply a number. */
function externalReviewLabel(changesets: Artifact[]): string {
  const numbers = Array.from(
    new Set(
      changesets
        .map((a) => coerceChangesetContent(a.content).source?.number)
        .filter((n): n is number => typeof n === "number"),
    ),
  );
  if (numbers.length === 1) return `Your pair is reviewing PR #${numbers[0]}`;
  if (numbers.length > 1) return `Your pair is reviewing PRs ${numbers.map((n) => `#${n}`).join(", ")}`;
  return "Your pair is reviewing a colleague's PR";
}

/**
 * V-fix — derive the {previousStatus, at} of the LATEST transition from the
 * artifact's statusHistory. The store appends [..., {prev, at}, {current, at}]
 * on each transition, so the last entry is the current status and the
 * second-to-last is what it came from. Defensive: old artifacts may lack
 * statusHistory entirely — fall back to updatedAt with no previousStatus
 * rather than throwing.
 */
function deriveTransition(a: Artifact): { previousStatus?: string; at?: string } {
  const history = (a as { statusHistory?: Array<{ status?: string; at?: string }> }).statusHistory;
  if (!Array.isArray(history) || history.length === 0) {
    return { at: a.updatedAt };
  }
  const last = history[history.length - 1];
  const prev = history.length >= 2 ? history[history.length - 2] : undefined;
  return { previousStatus: prev?.status, at: last?.at ?? a.updatedAt };
}

type WaitForScope = "any" | "comments" | "decision" | "plan_review" | "artifact_status";

/**
 * #188 (PAYDOWN) — the ONE scope→signal mapping. It was duplicated as the
 * pre-poll `hasImmediateFor` closure and the post-wake `scopeSatisfied` IIFE
 * (near-identical copies whose own comments admitted drift risk); this is the
 * single source both call sites now feed with their own freshly-counted signals.
 *
 * GH#152 — a scoped wait says what the agent is HOPING for, but it must NEVER
 * swallow human input. A human COMMENT (or a question, which is a comment with
 * intent='question') is unambiguously actionable feedback, so it satisfies EVERY
 * scope — even one targeting an unrelated artifact (any human comment is
 * triageable; the agent can read it and decide). Status-only transitions
 * (plan/spec approvals) remain scoped — that's the useful part of scoping we
 * keep: the wake still ignores non-comment artifact-status changes.
 */
function scopeHasSignal(
  scope: WaitForScope,
  signals: { comments: number; decisions: number; decidedPlans: number; decidedAny: number },
): boolean {
  switch (scope) {
    case "comments": return signals.comments > 0;
    case "decision": return signals.decisions > 0 || signals.comments > 0;
    case "plan_review": return signals.decidedPlans > 0 || signals.comments > 0;
    case "artifact_status": return signals.decidedAny > 0 || signals.decisions > 0 || signals.comments > 0;
    case "any":
    default:
      return signals.comments > 0 || signals.decisions > 0;
  }
}

/**
 * B3 — check_feedback, extracted from the server.ts switch (it was the last
 * big inline case, ~405 lines). Behavior is unchanged; two B3 additions:
 *
 *   - Comments are read through the TYPED Comment schema (intent,
 *     answeredByCommentId, target.lineStart/findingIndex/suggestion were being
 *     `(c as any)`-read even though the schema declares them).
 *   - Every return carries `structuredContent` mirroring the prose, so clients
 *     that support structured tool output (Claude Code does) can branch on
 *     `{status, suggestedAction, pendingArtifacts, questions, …}` instead of
 *     prose-parsing the status blob — the same fix the error path already got
 *     via `_meta` codes.
 */
export async function handleCheckFeedback(ctx: ToolContext, args: any): Promise<ToolResult> {
  // #533 — ownership filter, reservations, claims and the crash-safe
  // hand-off. The design and its rationale live in feedback-ownership.ts; in
  // short:
  //   - `{presentedBy?, artifactIds?}` scopes what this poll reads AND acks to
  //     the caller's own artifacts; no filter → the legacy poll, except that a
  //     LIVE filtered consumer's feedback is held back for it (status "held").
  //   - items this poll selects are claimed, so a concurrent poll can't
  //     deliver them too; claims drop when the poll ends, however it ends.
  //   - every acknowledge* the assembly makes is BUFFERED and flushed only
  //     after the full response exists and the call wasn't cancelled. A throw
  //     or cancel anywhere before that leaves the items unacknowledged, so the
  //     next poll re-delivers them with the same ids (at-least-once).
  const filter = parseFeedbackFilter(args);
  const consumer = filter ? beginConsumer(ctx.state, filter) : null;
  const reservations = filter ? [] : liveReservations(ctx.state);
  const pending = new PendingAcks();
  const view = feedbackStoreView(ctx.store, { filter, reservations, pending });

  // A filtered consumer keeps its OWN report-once sets + poll counter, so a
  // subagent's rejection/plan verdict is reported to it even if the
  // coordinator already saw it (a verdict is state, not a consumable).
  let state = ctx.state;
  if (filter) {
    ctx.state.feedbackConsumers ??= {};
    state = ctx.state.feedbackConsumers[consumer!] ??= {
      checkFeedbackPollCount: 0,
      reportedRejectedVerdicts: new Set<string>(),
      reportedPlanVerdicts: new Set<string>(),
    };
  }
  const rejectedBefore = new Set(state.reportedRejectedVerdicts);
  const plansBefore = new Set(state.reportedPlanVerdicts);
  const rollback = () => {
    state.reportedRejectedVerdicts.clear();
    for (const id of rejectedBefore) state.reportedRejectedVerdicts.add(id);
    state.reportedPlanVerdicts.clear();
    for (const id of plansBefore) state.reportedPlanVerdicts.add(id);
  };

  try {
    let assembled: Awaited<ReturnType<typeof assembleCheckFeedback>>;
    let ended = false;
    const reviewHasEnded = async () => {
      ended ||= (await ctx.store.getStandaloneReviewState?.()) === "ended";
      return ended;
    };
    try {
      assembled = await assembleCheckFeedback({ ...ctx, store: view.store, state }, args, reviewHasEnded, (code) => pending.noteRefusal(code));
      if (!ctx.signal?.aborted) await reviewHasEnded();
    } catch (err) {
      // Nothing was acknowledged (the acks are still in the buffer), so this
      // poll's items come back next time with the same ids.
      rollback();
      // The state endpoint also recognizes a cold ended review. Its live
      // feedback endpoints require a loaded store; keep the terminal result.
      if (ended && typeof err === "object" && err !== null &&
        "status" in err && err.status === 404 && "code" in err && err.code === ERROR_CODES.session_not_registered) {
        return annotateResult({
          content: [{ type: "text", text: ENDED_REVIEW_HEADER }],
          structuredContent: { status: "feedback", comments: [], decisions: [] },
        }, {
          filter, reservations, held: view.held, ack: { errors: [], refusal: ERROR_CODES.session_ended },
        });
      }
      throw err;
    }
    if (ctx.signal?.aborted) {
      // The client cancelled (e.g. Esc during the long-poll): this result will
      // never reach the model, so acknowledge nothing — re-deliver next poll.
      rollback();
      return assembled.result;
    }
    const ack: FeedbackAckFlush = ended
      ? { errors: [], refusal: ERROR_CODES.session_ended }
      : await pending.flush(ctx.store);
    return annotateResult(assembled.result, { filter, reservations, held: view.held, ack, endedText: assembled.endedText });
  } finally {
    view.release();
    if (consumer) endConsumer(ctx.state, consumer);
  }
}

const PROCEED = "You may proceed with implementation.";
const PROCEED_WITH_OTHER_WORK = "You may proceed with other work.";

/** A title as one short line: it can't start a line of its own in the report. */
function shortTitle(title: string): string {
  const line = title.replace(/\s+/g, " ").trim();
  return line.length > 80 ? `${line.slice(0, 79)}…` : line;
}

/** Names the newest rejected work. */
function standingRejectedClause(rejected: Artifact[]): string[] {
  if (rejected.length === 0) return [];
  const NAMED = 3;
  const names = rejected.slice(-NAMED).reverse().map((a) => `"${shortTitle(a.title)}" (${a.type}, ${a.id})`).join(", ");
  const more = rejected.length > NAMED ? ` and ${rejected.length - NAMED} more` : "";
  return [`Still REJECTED, do NOT apply: ${names}${more}.`];
}

const STOP_ENDED_REVIEW = "Stop polling this ended review.";
const ENDED_REVIEW_HEADER = `Review ended.\n\nSuggested action: ${STOP_ENDED_REVIEW}`;

/** #533 — the filter echo, the held-back report and the ack-failure note.
 *  Adds nothing to a legacy poll that held nothing back and acked cleanly. */
function annotateResult(
  result: ToolResult,
  o: { filter: FeedbackFilter | null; reservations: Reservation[]; held: HeldTally; ack: FeedbackAckFlush; endedText?: () => string },
): ToolResult {
  const { filter, reservations, held, ack: { errors: ackErrors, refusal } } = o;
  const ended = refusal === ERROR_CODES.session_ended;
  const heldLines: string[] = [];
  const heldStructured: Array<Record<string, unknown>> = [];
  for (const [label, tally] of Object.entries(held)) {
    const { total, text } = describeHeld(tally);
    if (total === 0) continue;
    const r = reservations.find((x) => x.label === label);
    const releaseInSec = r?.releaseInMs == null ? null : Math.max(1, Math.ceil(r.releaseInMs / 1000));
    const when = ended ? ""
      : releaseInSec === null
        ? `while its check_feedback is open, then ${LIVE_POLL_GRACE_MS / 1000}s`
        : `released to you in ${releaseInSec}s if it doesn't poll again`;
    heldLines.push(`${text} held for "${label}"${when ? ` (${when})` : ""}`);
    heldStructured.push({
      label,
      count: total,
      decisions: tally.decisions.size,
      comments: tally.comments.size,
      ...(releaseInSec !== null ? { releaseInSec } : { inFlight: true }),
    });
  }

  const notes: string[] = [];
  if (filter) {
    notes.push(
      `\n\n(Filtered to ${filter.presentedBy ? `presentedBy "${filter.presentedBy}"` : ""}${filter.presentedBy && filter.artifactIds ? " + " : ""}${filter.artifactIds ? `artifacts ${filter.artifactIds.join(", ")}` : ""} — only your own artifacts' feedback is shown${refusal ? "" : " and consumed"}; session directives, requests and other agents' feedback stay for their owner / the coordinator.)`,
    );
  }
  if (heldLines.length > 0) {
    notes.push(
      `\n\n⏸ HELD for a live subagent — not lost, not yours to act on yet: ${heldLines.join("; ")}.${ended ? "" : " Its owner is polling for it; if the owner stops polling, it falls through to this unfiltered poll."}`,
    );
  }
  if (ackErrors.length > 0) {
    notes.push(
      `\n\n⚠️ Acknowledging this delivery failed (${errorMessage(ackErrors[0])})${ended ? "." : " — some items above may be delivered AGAIN on the next check_feedback with the same ids. Skip any id you already acted on."}`,
    );
  }
  if (refusal) {
    notes.push(ended
      ? "\n\nThe review has ended. This is its final feedback. Any unacknowledged items remain saved."
      : "\n\nThe review is closing. Unacknowledged items remain saved and can be delivered again if closeout fails and the review reopens.");
  }
  if (notes.length === 0) return result;

  let text = (ended ? o.endedText?.() : undefined) ?? result.content[0]?.text ?? "";
  let sc = result.structuredContent;
  if (heldStructured.length > 0 && sc) {
    // Never "proceed" while something is held: the coordinator must know a
    // human answer exists that it hasn't seen.
    const heldAction = `Something is held for a live subagent (${heldLines.join("; ")}) — don't treat this as clear; call check_feedback again.`;
    if (!ended && sc.status === "proceed") {
      for (const go of [PROCEED, PROCEED_WITH_OTHER_WORK]) text = text.replace(`Suggested action: ${go}`, () => `Suggested action: ${heldAction}`);
      sc = { ...sc, status: "held", suggestedAction: heldAction };
    }
    sc = { ...sc, heldBackFor: heldStructured.map((h) => h.label), held: heldStructured };
  }
  if (sc && filter) sc = { ...sc, filter };
  if (sc && ackErrors.length > 0) sc = { ...sc, ackFailed: true };
  if (refusal) {
    sc = { ...sc, sessionStatus: refusal };
    if (ended) sc = { ...sc, status: "feedback", suggestedAction: STOP_ENDED_REVIEW };
  }
  const [, ...rest] = result.content;
  return {
    ...result,
    content: [{ type: "text", text: `${text}${notes.join("")}` }, ...rest],
    ...(sc ? { structuredContent: sc } : {}),
  };
}

/** #711 gate 1 — an older daemon's answer for the (new) exact-pick ledger
 *  route: a 404 with no structured error code. */
function isMissingLedgerRoute(err: unknown): boolean {
  if (typeof err !== "object" || err === null || !("status" in err) || err.status !== 404) return false;
  return !("code" in err) || (err as { code?: unknown }).code === undefined;
}

async function assembleCheckFeedback(
  ctx: ToolContext,
  args: any,
  reviewHasEnded: () => Promise<boolean>,
  noteRefusal: (code: NonNullable<ReturnType<typeof feedbackAckRefusal>>) => void = () => {},
): Promise<{ result: ToolResult; endedText?: () => string }> {
  let ended = await reviewHasEnded();
  const { store, server, broadcast, port } = ctx;

  // I7 — the LIVE companion UI URL, from the daemon's real bound port. This is
  // the tool the agent polls in a loop, so carrying the URL in every
  // structuredContent means the real address is always in reach — the agent
  // never has to guess (field report: hallucinated "5173"). Null when the port
  // isn't known so we never emit a bogus URL; the key is then omitted (optional
  // per repo convention — all new structured fields are optional).
  let companionUrl = Number.isFinite(port) && port > 0 ? `http://localhost:${port}` : undefined;

  // N2 (#226 scope 5) — self-heal companion-URL note. If the daemon idle-shut
  // and respawned on a NEW port during this call's store access (TIME_WAIT),
  // the DaemonClient re-adopted it transparently — but any URL the agent
  // already gave the human now points at the dead port. Reflect the LIVE port
  // in companionUrl and, once per port change, return a prose nudge so the
  // agent corrects it. Drain-once: whichever return path executes calls this.
  // Optional store methods → no-op for the in-process FileStore.
  const portRecoveryNote = (): string => {
    const livePort = store.getLivePort?.();
    if (typeof livePort === "number" && livePort > 0) {
      companionUrl = `http://localhost:${livePort}`;
    }
    const notice = store.consumePortChangeNotice?.() ?? null;
    if (!notice) return "";
    return (
      `\n\n⚠️ The daemon restarted on a new port — the companion UI is now at ${companionUrl} ` +
      `(was http://localhost:${notice.previousPort}). If you already gave the human the old URL, correct it: send them ${companionUrl}.`
    );
  };

  // BB3 — `waitFor` scopes which feedback signal counts as "ready".
  // The agent can pin its poll to the artifact it just presented
  // (e.g. waitFor='decision' after present_options) so an unrelated
  // comment elsewhere doesn't wake the poll prematurely. Default
  // 'any' preserves the historical broad behavior.
  const waitForRaw = typeof args?.waitFor === "string" ? args.waitFor : "any";
  const waitForScope: WaitForScope =
    (["any", "comments", "decision", "plan_review", "artifact_status"] as const).includes(
      waitForRaw as any,
    )
      ? (waitForRaw as any)
      : "any";

  // If no immediate feedback exists, long-poll for up to 30 seconds
  const unackComments = await store.getUnacknowledgedComments();
  const resolvedDecs = await store.getResolvedDecisions();
  // #176 — a pending client-reported render failure is actionable feedback
  // (the human is looking at a broken diagram), so it must satisfy the entry
  // gate exactly like a human comment — otherwise check_feedback would sit in
  // the 30s long-poll while a fix is already owed. Optional method → [].
  const pendingRenderFailuresAtGate = (await store.getUnacknowledgedRenderFailures?.()) ?? [];
  // #569 pilot task A — a new worker stop is actionable for the lead in every
  // poll shape (like a human comment): it satisfies the entry gate, so the
  // poll doesn't sit in the 30s wait first. A one-time salvage notice (corrupt
  // delivered-ids file) can come back from either read; keep whichever did.
  const workerStopsAtGate: WorkerStopBatch = (await store.getUndeliveredWorkerStops?.()) ?? { stops: [] };
  let workerStopsNotice = workerStopsAtGate.notice;
  const allArtsForScope = await store.getArtifacts();
  const decidedPlans = allArtsForScope.filter(
    (a) => a.type === "plan" && (a.status === "approved" || a.status === "revised" || a.status === "rejected"),
  );
  const decidedAny = allArtsForScope.filter(
    (a) => a.status === "approved" || a.status === "revised" || a.status === "rejected",
  );

  // #680 slice 3 (review P3-A) — the entry gate PEEKS the same claim lane the
  // delivery uses (no claim taken): a notice held for a live subagent, or
  // claimed by a concurrent poll, must not make this poll skip its wait and
  // return empty-handed on every call.
  const pageWatchAtGate = store.selectFileWatchNotices
    ? await store.selectFileWatchNotices(allArtsForScope, { peek: true })
    : undeliveredFileWatchRefs(allArtsForScope);

  // #188 — the scope→signal decision lives in the shared scopeHasSignal (see
  // its GH#152 note); here we feed it the PRE-poll snapshot counts.
  // #176 — a pending render failure satisfies EVERY scope (like a human
  // comment): a broken diagram the human sees is always triageable.
  const hasImmediate =
    scopeHasSignal(waitForScope, {
      comments: unackComments.length,
      decisions: resolvedDecs.length,
      decidedPlans: decidedPlans.length,
      decidedAny: decidedAny.length,
    }) || pendingRenderFailuresAtGate.length > 0 || workerStopsAtGate.stops.length > 0
    // #680 slice 3 — a page version the file watch recorded (or a save it
    // refused) is news for the agent, so the poll returns it without waiting.
    || collectPageWatchNotices(allArtsForScope, pageWatchAtGate).prose !== "";

  if (!ended && !hasImmediate) {
    // Check if there are draft artifacts — if so, wait for human action
    const allArts = allArtsForScope;
    const hasDrafts = allArts.some(
      (a) => a.status === "draft" && (PENDING_DRAFT_TYPES as readonly string[]).includes(a.type),
    );
    if (hasDrafts) {
      // Send progress heartbeats during the wait to keep the connection alive
      const progressToken = ctx.progressToken;
      let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
      if (progressToken != null) {
        let tick = 0;
        heartbeatTimer = setInterval(() => {
          tick++;
          server.notification({
            method: "notifications/progress",
            params: { progressToken, progress: tick, total: 3, message: "Waiting for human review..." },
          });
        }, 10000);
      }

      // Long-poll: wait up to 30s for feedback to arrive.
      // H1-4 — try/finally so the heartbeat interval is ALWAYS cleared.
      // DaemonClient.waitForFeedback re-throws on network-down/5xx; if the
      // daemon dies mid-poll the await throws, and without finally the
      // clearInterval was skipped — the interval then fired server.notification
      // on a dead progressToken every 10s forever. The throw still propagates
      // (the handler's caller decides), but the timer never outlives the wait.
      try {
        await store.waitForFeedback(30000);
        ended = await reviewHasEnded();
      } finally {
        if (heartbeatTimer) clearInterval(heartbeatTimer);
      }
    }
  }

  const parts: Array<string | { live: string; ended: string }> = [];
  // The ACK can discover closeout after assembly. Keep lifecycle guidance
  // separate from the human's actual messages so only our own wording changes.
  const guidance = (live: string, ended = "") => parts.push({ live, ended });

  // O3 (#231) — ONE post-wake snapshot of the store lanes the rest of the poll
  // reads. Pre-O3 the handler re-fetched each of these 2-6× per poll; in prod
  // (DaemonClient) every read is an un-memoized HTTP round-trip (getFullState
  // re-serializes the whole session each time). Between here and the drains
  // below, check_feedback performs NO artifact/comment/decision MUTATION — it
  // only ACKNOWLEDGES, which never changes membership nor any field these reads
  // surface (getUnacknowledgedComments is captured pre-ack; carryover keys on
  // answeredByCommentId, not `acknowledged`) — so a single snapshot is
  // byte-identical to the old repeated reads. Pinned by
  // check-feedback-golden-parity.test.ts; measured by
  // check-feedback-read-amplification.test.ts. `getFullState` is captured lazily
  // at its first use below so the scoped early-return path never pays for it.
  const newComments = (await store.getUnacknowledgedComments()).map((comment) => ({ ...comment }));
  const newResolved = await store.getResolvedDecisions();
  const postWakeArtifacts = await store.getArtifacts();
  const postWakeRenderFailures = (await store.getUnacknowledgedRenderFailures?.()) ?? [];
  const postWakeWorkerStops: WorkerStopBatch = (await store.getUndeliveredWorkerStops?.()) ?? { stops: [] };
  workerStopsNotice ??= postWakeWorkerStops.notice;
  const hasNewFeedback = newComments.length > 0 || newResolved.length > 0;
  if (hasNewFeedback) {
    ctx.state.checkFeedbackPollCount = 0;
  } else {
    ctx.state.checkFeedbackPollCount++;
  }

  // CC5 — respect waitFor scope post-wake. BB3 added the entry-guard
  // branching but waitForFeedback still wakes on ANY feedback signal,
  // and the response below assembles ALL comments + decisions. So an
  // agent calling waitFor='decision' could be woken by an unrelated
  // comment, fall through, and get a response stuffed with comments
  // it explicitly said it wasn't waiting for. Re-check the scope with
  // the fresh post-wake data; if it's narrow and unsatisfied, return
  // a focused "still waiting" status instead of dumping out-of-scope
  // chatter at the agent.
  if (!ended && waitForScope !== "any") {
    // O3 — reuse the post-wake artifact snapshot (was a redundant getArtifacts).
    const decidedPlansPostWake = postWakeArtifacts.filter(
      (a) => a.type === "plan" && (a.status === "approved" || a.status === "revised" || a.status === "rejected"),
    );
    const decidedAnyPostWake = postWakeArtifacts.filter(
      (a) => a.status === "approved" || a.status === "revised" || a.status === "rejected",
    );
    // GH#152 — same scopeHasSignal mapping as the pre-poll gate: any new
    // unacknowledged comment (incl. questions) satisfies every scope. Once we
    // fall through, the main assembly below REPORTS and acknowledges the comment
    // (never a comments:[] dump) AND still surfaces the "decision/plan still
    // pending" WAITING line + suggestedAction — so the agent sees BOTH "the
    // human commented, act on it" and "your artifact is still awaiting a
    // verdict." Fed the FRESH post-wake counts.
    const scopeSatisfied = scopeHasSignal(waitForScope, {
      comments: newComments.length,
      decisions: newResolved.length,
      decidedPlans: decidedPlansPostWake.length,
      decidedAny: decidedAnyPostWake.length,
    });
    // #176 — a render failure that woke this poll must also fall through to the
    // reporting path, never be stranded by a narrow scope's early-return.
    // O3 — reuse the post-wake render-failure snapshot (was a redundant read).
    const newRenderFailures = postWakeRenderFailures;
    // Belt-and-suspenders: even if some future scope logic forgets comments,
    // NEVER early-return (and strand human input with a comments:[] payload)
    // while unacknowledged comments (or render failures) exist. Fall through to
    // the reporting path.
    // #569 pilot task A — nor while a worker stop is waiting for the lead.
    if (!scopeSatisfied && newComments.length === 0 && newRenderFailures.length === 0 && postWakeWorkerStops.stops.length === 0) {
      const portNote = portRecoveryNote();
      return { endedText: () => ENDED_REVIEW_HEADER, result: {
        content: [{
          type: "text",
          text: `Still waiting on '${waitForScope}'. Nothing arrived during the 30s poll — no comments, and nothing matching that scope. Call check_feedback again with the same waitFor (or waitFor='any' to also wake on other artifact-status changes).${portNote}`,
        }],
        structuredContent: {
          status: "waiting",
          waitFor: waitForScope,
          suggestedAction: `Nothing arrived yet. Call check_feedback again with waitFor='${waitForScope}' (or 'any' to also wake on other artifact-status changes).`,
          companionUrl,
          serverVersion: SERVER_VERSION,
          pendingArtifacts: [],
          questions: [],
          comments: [],
          decisions: [],
          rejected: [],
          statusChanges: [],
        },
      } };
    }
  }

  // --- Session status preamble ---
  // O3 — reuse the post-wake snapshots (were redundant getArtifacts /
  // getUnacknowledgedComments reads; allComments == the same pre-ack set).
  const allArtifacts = postWakeArtifacts;
  const totalArtifacts = allArtifacts.length;
  const approvedCount = allArtifacts.filter((a) => a.status === "approved").length;
  const pendingCount = allArtifacts.filter((a) => a.status === "draft" && (PENDING_DRAFT_TYPES as readonly string[]).includes(a.type)).length;
  const allComments = newComments;
  const totalComments = allComments.length;
  // O3 — read autonomy ONCE; the engagement-hint block below reuses this.
  const autonomyLabel = await store.getAutonomyLevel();

  // M2 — unanswered human questions in THIS poll (artifact-scoped questions the
  // agent owes an answer). Computed here so suggestedAction can LEAD with them
  // (the delivery loop that populates structuredQuestions runs later).
  const openQuestionCount = allComments.filter(
    (c) =>
      c.author === "human" &&
      c.intent === "question" &&
      !c.answeredByCommentId &&
      c.target.artifactId !== "__session__",
  ).length;

  // FN2 — artifacts the human REJECTED that check_feedback hasn't reported
  // yet. Without this, suggestedAction falls through to "you may proceed"
  // right after a human rejects a code_change/spec/research (only plans had
  // verdict reporting). Comment-independent (a feedback-less reject still
  // triggers it) and reported exactly once via the reportedRejectedVerdicts set.
  //
  // #169 — `decision` belongs here too. A PICKED decision flips to `approved`
  // (its verdict rides the getResolvedDecisions path below), but a WHOLE-CARD
  // rejection ("none of these") sets status=rejected with NO resolved-decision
  // record — so it had no verdict surface at all and suggestedAction reported
  // "You may proceed with implementation." the instant the human rejected the
  // framing. Including it here gives a rejected decision the same "Do NOT apply /
  // address the rejection" posture every other rejected type gets.
  const freshlyRejected = allArtifacts.filter(
    (a) =>
      a.status === "rejected" &&
      // #171 — changeset joins the verdict-reported set (same #195 bug class:
      // without it, a rejected changeset would fall through to "You may
      // proceed" the instant the human rejects the approach).
      // #190 — `debrief` joins for the same reason: a rejected debrief (the human
      // says "this doesn't reflect what we built") must get the "Do NOT apply /
      // address the rejection" posture, not "You may proceed".
      // #190 A2 — `explainer` joins too: a rejected explainer ("this walk-through
      // is wrong / misleading") must get "Do NOT apply", not "You may proceed".
      // #680 — a rejected `page` likewise gets "Do NOT apply".
      // `plan` too: a rejected plan is closed, so the sent-back-plan clause
      // skips it and nothing else stopped "You may proceed".
      ["code_change", "spec", "research", "decision", "changeset", "debrief", "explainer", "page", "plan"].includes(a.type) &&
      !ctx.state.reportedRejectedVerdicts.has(a.id),
  );
  for (const a of freshlyRejected) ctx.state.reportedRejectedVerdicts.add(a.id);

  // O3 (#231) — ONE getFullState for the whole poll. Pre-O3 this was called 3×
  // (pendingRequests, hasUnansweredQuestions, carryover), each re-serializing the
  // entire session in prod. All three consumers key on immutable fields
  // (requests, comment content, answeredByCommentId), so one best-effort snapshot
  // is byte-identical. `null` on failure → each consumer keeps its own fallback.
  let fullState: Awaited<ReturnType<typeof store.getFullState>> | null = null;
  try {
    fullState = await store.getFullState();
  } catch {
    // Non-fatal — full state is best-effort; each consumer degrades below.
  }

  // G1 (#198b) — pending (unserved) human-initiated requests. Best-effort read
  // off full state so it works for BOTH FileStore (direct) and DaemonClient
  // (its /state includes `requests`); an old store without the key yields [].
  const pendingRequests: Request[] = fullState
    ? (fullState.requests ?? []).filter((r) => !r.servedByArtifactId)
    : [];

  // Find oldest pending artifact age
  let oldestPendingAge = "";
  const pendingArts = allArtifacts.filter((a) => a.status === "draft" && (PENDING_DRAFT_TYPES as readonly string[]).includes(a.type));
  const [oldestPending] = pendingArts;
  if (oldestPending) {
    const oldestMs = Date.now() - new Date(oldestPending.createdAt).getTime();
    const mins = Math.floor(oldestMs / 60000);
    const secs = Math.floor((oldestMs % 60000) / 1000);
    oldestPendingAge = mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;
  }

  // Q3 — the SUGGESTED ACTION is assembled at the BOTTOM of this handler, not
  // here. It used to be computed at this point, before most of the body's own
  // state existed, which is how the round-12 self-contradiction happened: with
  // a sent-back changeset (status `revised`) plus a carried-over question in the
  // same payload the prose reported both — and then "Suggested action: You may
  // proceed with implementation." A selector that cannot see the body it
  // summarizes will eventually disagree with it. See the assembly block below;
  // the preamble is `unshift`ed so the emitted prose ORDER is unchanged.

  // B3 — structured mirrors of the blocks below, populated as we format.
  const structuredQuestions: Array<Record<string, unknown>> = [];
  const structuredComments: Array<Record<string, unknown>> = [];
  const structuredDecisions: Array<Record<string, unknown>> = [];
  // #172 — suggested edits the agent owes a response on.
  const structuredSuggestions: Array<Record<string, unknown>> = [];
  // R5 (round-13 MED) — the COMMENT-ONLY lane. Fresh human comments (not
  // questions, not suggestions) delivered this poll on an artifact whose verdict
  // already STANDS (closed/approved). The suggested-action assembly reads this to
  // avoid the self-contradiction the round-13 audit re-found: a comment on an
  // APPROVED artifact ("this needs a jitter, redo before merge") printed verbatim
  // beside "You may proceed with implementation." Derived from the SAME delivered
  // set the "Human comments (N)" prose block renders, so the payload agrees with
  // itself (Q3's invariant).
  const commentOnlyOnClosed: Array<{ id: string; artifactId: string; status: string | undefined }> = [];

  // Unacknowledged comments (reuse the single drain snapshot fetched above)
  const sessionMessages = allComments.filter((c) => c.target.artifactId === "__session__");
  const artifactComments = allComments.filter((c) => c.target.artifactId !== "__session__");
  const ackDeliveredComments = (comments: Comment[]) => store.acknowledgeComments(
    comments.map((c) => c.id),
    comments.map(commentResolutionSnapshot),
  );

  // Session-level directives (free-form messages from human)
  if (sessionMessages.length > 0) {
    await ackDeliveredComments(sessionMessages);
    const formatted = sessionMessages.map((c) => `- ${c.content}${commentSecretNote(c)}`).join("\n");
    const directive = `🎯 Human directive:\n${formatted}`;
    guidance(`${directive}\n\nAdjust your approach based on this guidance.`, directive);
    for (const c of sessionMessages) {
      structuredComments.push({ id: c.id, artifactId: "__session__", kind: "directive", content: c.content });
    }
  }

  // Artifact-specific comments — split questions (unanswered) out first
  // since they carry a response obligation the agent can honor with
  // answer_question. Regular comments / suggestions follow.
  // B3 — Comment is fully typed (intent/answeredByCommentId/target fields);
  // the (c as any) reads this block carried were vestigial.
  const artifactCommentsSorted = artifactComments.slice().sort((a, b) => {
    const aIsQ = a.intent === "question" && !a.answeredByCommentId ? 0 : 1;
    const bIsQ = b.intent === "question" && !b.answeredByCommentId ? 0 : 1;
    return aIsQ - bIsQ;
  });
  if (artifactCommentsSorted.length > 0) {
    await ackDeliveredComments(artifactCommentsSorted);
    const effectiveResolution = effectiveHumanResolution(fullState?.comments ?? allComments, fullState?.artifacts ?? postWakeArtifacts);
    const questionLines: string[] = [];
    const suggestionLines: string[] = [];
    const otherLines: string[] = [];
    // O3 — reuse the post-wake artifact snapshot (was a redundant getArtifacts).
    const artsForTargets = postWakeArtifacts;
    // #188 (PAYDOWN) — the per-lane delivery branches (suggestion state-machine,
    // del-side removed line, cross-file anchors, questionIndex, requirementId,
    // optionId, sectionId/grain, region, followUp) now live ONCE in
    // deliverComment (check-feedback-delivery.ts), consumed by both the questions
    // and comments paths. This loop is the thin dispatch: it routes each
    // delivery into its prose block + structured array and tracks whether any
    // delivered question/comment was a late follow-up (#187 — drives the one
    // guidance paragraph below).
    let anyFollowUp = false;
    for (const c of artifactCommentsSorted) {
      const humanResolvedAt = effectiveResolution(c);
      const delivery = deliverComment(humanResolvedAt === c.humanResolvedAt ? c : { ...c, humanResolvedAt }, artsForTargets);
      if (delivery.isFollowUp) anyFollowUp = true;
      switch (delivery.bucket) {
        case "suggestion":
          suggestionLines.push(delivery.prose);
          structuredSuggestions.push(delivery.structured);
          break;
        case "question":
          questionLines.push(delivery.prose);
          structuredQuestions.push(delivery.structured);
          break;
        case "comment":
          otherLines.push(delivery.prose);
          structuredComments.push(delivery.structured);
          // R5 — a fresh HUMAN comment on an artifact whose verdict already
          // stands (closed/approved) is the comment-only lane's input. It must
          // stop "you may proceed" from riding alongside it. isClosedArtifactStatus
          // includes `approved`, so a follow-up on an approved changeset counts;
          // an unknown/absent target status (undefined) does not (unknown ids stay
          // live). Agent-authored replies never contribute (author gate).
          if (c.author === "human") {
            // #727 — a re-anchored comment belongs to the version it moved onto.
            const onArtifactId = effectivePageAnchor(c).artifactId;
            const targetStatus = artsForTargets.find((x) => x.id === onArtifactId)?.status;
            if (isClosedArtifactStatus(targetStatus)) {
              commentOnlyOnClosed.push({ id: c.id, artifactId: onArtifactId, status: targetStatus });
            }
          }
          break;
      }
    }
    if (questionLines.length > 0) {
      const heading = `Human questions (${questionLines.length})`;
      guidance(`${heading} — answer these before proceeding:\n${questionLines.join("\n")}`, `${heading} at End:\n${questionLines.join("\n")}`);
    }
    if (suggestionLines.length > 0) {
      const heading = `🔧 Suggested edits (${suggestionLines.length})`;
      guidance(`${heading} — you MUST respond to each (apply / apply-with-extension / counter). An unanswered suggestion stays PENDING in the UI as visible debt:\n${suggestionLines.join("\n")}`, `${heading} at End:\n${suggestionLines.join("\n")}`);
    }
    if (otherLines.length > 0) {
      parts.push(`Human comments (${otherLines.length}):\n${otherLines.join("\n")}`);
    }
    // #187 — one guidance paragraph, appended ONLY when at least one follow-up
    // comment/question was delivered above (anyFollowUp set from deliverComment's
    // isFollowUp). Absent otherwise → normal delivery is byte-for-byte unchanged.
    if (anyFollowUp) {
      guidance(
        `ℹ️ The [follow-up ...] item(s) above are FOLLOW-UP FEEDBACK on an already-APPROVED artifact — NOT a review reopening. The review outcome stands; do not treat this as a rejection or a request to re-run the review. Address it as new input: answer it (answer_question / a reply comment), or present a new artifact or revision if it genuinely warrants one.`,
      );
    }
  }

  // #192 (serving H1) — CARRYOVER: unanswered human questions from EARLIER in
  // this project's session that the normal drain above won't re-report because a
  // PRIOR run already acknowledged them (acknowledge ≠ answered). The session
  // store is per-project and reloads across runs, so a question asked after a
  // run ended — e.g. on a debrief/explainer ask-anything thread just as the
  // agent stopped polling — lives on and must be answerable on the NEXT run
  // without the human re-raising it. Read-only: uses the SAME per-question rule
  // predicate (collectUnansweredQuestions) every UI surface uses, does NOT
  // re-acknowledge anything, and is spread into structuredContent ONLY when
  // non-empty so the healthy hot-path payload stays byte-for-byte unchanged.
  // Scope = same-session-chain (the project's one deterministic session id) —
  // documented; cross-*project* questions are out of scope.
  const structuredCarryover: Array<Record<string, unknown>> = [];
  try {
    // O3 — reuse the single fullState snapshot (was a 3rd getFullState). When it
    // was unavailable, carryover is skipped exactly as the old catch did.
    const carryover = fullState ? collectUnansweredQuestions(fullState.comments ?? []) : [];
    // Don't double-report a comment already delivered in THIS poll — questions
    // (structuredQuestions) AND directives/comments (structuredComments, which
    // includes the __session__ directive drain). Belt-and-suspenders alongside
    // the __session__ exclusion below.
    const deliveredIds = new Set<string>();
    for (const q of structuredQuestions) {
      const id = (q.commentId ?? q.id) as string | undefined;
      if (id) deliveredIds.add(id);
    }
    for (const q of structuredComments) {
      const id = (q.id ?? q.commentId) as string | undefined;
      if (id) deliveredIds.add(id);
    }
    const older = carryover.filter(
      (q) =>
        // FIX 1 — target/dedupe the ACTUAL open-question comment (the per-question rule
        // landing, which for a reply-question is NOT the thread root).
        !deliveredIds.has(q.question.id) &&
        // HUNCH — a __session__ question is drained as a DIRECTIVE above (and
        // acknowledged); collecting it here too would double-surface it in the
        // same poll. Session directives never carry over as questions.
        q.artifactId !== "__session__",
    );
    if (older.length > 0) {
      for (const q of older) {
        const entry = {
          commentId: q.question.id,
          artifactId: q.artifactId,
          content: String(q.question.content ?? "").slice(0, 200),
        };
        structuredCarryover.push(entry);
        // #225 (N1, item 2) — carried-over questions ALSO join structuredContent
        // .questions. Pre-this they landed ONLY in prose (the "↩️ carried over"
        // block) and the `unansweredCarryover` array — so a STRUCTURED-ONLY client
        // (one that branches on `.questions` and never prose-parses) never saw an
        // open question re-raised from a prior run. They're the same answer_question
        // obligation as a fresh question, so the primary lane must carry them too;
        // `carryover: true` distinguishes them for a client that cares. `older`
        // already excludes everything delivered NEW this poll (deliveredIds), so
        // there is no double-listing within `questions`. Spread-discipline holds:
        // this runs ONLY when older.length > 0, so the healthy hot-path payload
        // (empty structuredQuestions) is byte-for-byte unchanged.
        structuredQuestions.push({ ...entry, carryover: true as const });
      }
      // FIX 4 — carry the secret-warning note the normal drain appends, so a
      // carried-over question that may contain a pasted credential is flagged.
      // X4 — lead with the artifact's HUMAN LABEL (type + title) so the agent
      // echoes what it IS, not the bare `art_…` id the human never sees; the raw
      // id stays in brackets for machine correlation.
      const artsById = new Map<string, { type: string; title: string }>(
        (fullState?.artifacts ?? []).map((a) => [a.id, { type: a.type, title: a.title }]),
      );
      const lines = older.map(
        (q) => {
          const label = q.artifactId ? artifactHumanLabel(artsById.get(q.artifactId)) : "the session";
          const idTag = q.artifactId ? ` [${q.artifactId}]` : "";
          return `  • ${label}${idTag} — comment ${q.question.id}: "${String(q.question.content ?? "").slice(0, 120)}"${commentSecretNote(q.question)}`;
        },
      );
      const heading = `↩️ ${older.length} unanswered question${older.length === 1 ? "" : "s"} carried over from earlier`;
      guidance(
        `${heading} — the human asked ${older.length === 1 ? "it" : "them"} before (possibly a previous run) and ${older.length === 1 ? "it is" : "they are"} still open. Answer each with answer_question (commentId = the question's id) before new work:\n${lines.join("\n")}`,
        `${heading} and still unanswered at End:\n${lines.join("\n")}`,
      );
    }
  } catch {
    // Non-fatal — carryover is best-effort; the normal drain already ran.
  }

  // FN2 — explicit rejection verdict for non-plan/non-decision artifacts
  // (those don't have a dedicated verdict path). The reason is in the
  // human-comments block above; this makes the verdict unmissable so the
  // agent doesn't apply a rejected change.
  if (freshlyRejected.length > 0) {
    const list = freshlyRejected.map((a) => `"${shortTitle(a.title)}" (${a.type})`).join(", ");
    const rejection = `❌ REJECTED (${freshlyRejected.length}): ${list}\nThe human rejected ${freshlyRejected.length === 1 ? "this" : "these"} — do NOT apply.`;
    guidance(`${rejection} Revise the approach or propose a different one (see their comment above for why).`, rejection);
  }

  // G1 (#198b) — pending human REQUESTS prose block. Placed AFTER the carryover
  // + REJECTED blocks (so it ranks after unanswered questions and after the
  // rejection posture, matching the suggestedAction ordering). Requests do NOT
  // drain like comments — they persist until the agent serves them (passes
  // servedRequestId on the fulfilling present_* call), so they re-surface each
  // poll like a WAITING line until served.
  if (pendingRequests.length > 0) {
    const requests = pendingRequests.map(
      (r) => `- 📨 REQUEST [${r.id}] — ${describeRequestIntent(r.intent)}: ${r.text}${requestSecretNote(r)}${requestScopeNote(r)}`,
    );
    const lines = pendingRequests.map(
      (r, index) => `${requests[index]}\n    → Serve it with the matching present_* tool, passing servedRequestId:"${r.id}" so it links back and clears here.`,
    );
    guidance(
      `📨 Human requests (${pendingRequests.length}) — the human ASKED for ${pendingRequests.length === 1 ? "this" : "these"}. Serve with the matching present_* tool (explain→present_explainer, plan→present_plan/present_spec, status→present_debrief):\n${lines.join("\n")}`,
      `📨 Human requests (${pendingRequests.length}) still open at End:\n${requests.join("\n")}`,
    );
  }

  // Resolved decisions (acknowledge so they don't repeat)
  // O3 — reuse the post-wake resolved-decisions snapshot (newResolved); no
  // acknowledge ran between the snapshot and here, so it is the same set.
  const resolved = newResolved;
  if (resolved.length > 0) {
    // #408 review — RECORD, THEN ACK. Acking first meant a busy preferences
    // lock (ELOCKED from recordApprovedPattern) failed the whole tool AFTER
    // the decision was acked: the next check_feedback never mentioned the pick
    // and its approval was never written. Now each decision is acked only once
    // its ledger write succeeds; a failed one stays un-acked and is
    // re-delivered (and re-recorded — the write dedupes on description) by the
    // next call. (#549 — the pick writes only the approval now.)
    const formattedDecisions: string[] = [];
    const recordedIds: string[] = [];
    const deferred: string[] = [];
    ended = await reviewHasEnded();
    for (const d of resolved) {
      // #711 gate 1 — a pick the resolve route already recorded (after its
      // pick was durable, inside its admission permit) needs only the ack.
      if (!ended && d.ledgerRecordedAt && !d.ledgerPending) {
        recordedIds.push(d.decisionId);
      } else if (!ended) {
        try {
          const settled = await recordDecisionLedger(d);
          // An unsettled pick is not deliverable yet (its resolve may still
          // roll back): neither reported nor acked; the next poll sees it.
          if (!settled) continue;
          recordedIds.push(d.decisionId);
        } catch (err) {
          // #711 gate 1 — End's cutoff landed after the ended check above: the
          // backfill is refused (typed). Never fail the read or report a
          // ledger failure — the saved choice is still delivered below, left
          // un-acked, and the typed refusal reaches the caller even when no
          // acknowledgement is left to carry it.
          const refusal = feedbackAckRefusal(err);
          if (!refusal) {
            deferred.push(`- Decision "${d.title?.trim() || d.context}": the human's pick is saved, but recording it in the project ledger failed (${errorMessage(err)}).`);
            continue;
          }
          noteRefusal(refusal);
        }
      }
      const feedback = decisionFeedback(d);
      const decisionLabel = d.title?.trim() || d.context;
      // #549 — the unchosen options as NON-ENFORCING context: the human didn't
      // pick them this time, and that is all it says. No stance is recorded and
      // the gate won't block them; worded so it can't read as a rejection.
      const notChosen = d.options.filter((o) => o.id !== d.response?.optionId).map((o) => `"${o.title}"`);
      const notChosenNote = feedback.selectedTitle !== undefined && notChosen.length > 0
        ? `\n    Not picked this time: ${notChosen.join(", ")}. This is context only, not a rejection — no stance was recorded and they stay open to propose later.`
        : "";
      // #572 slice A — the brief pin, read from the SAVED decision artifact
      // (same session) and resolved only against that exact brief id. Missing
      // brief → "version unknown"; missing decision artifact → no echo, the
      // choice is still delivered. Context only: it authorizes nothing.
      const brief = briefEchoOf(postWakeArtifacts.find((a) => a.id === d.artifactId && a.type === "decision"), postWakeArtifacts);
      const briefNote = brief ? `\n    ${brief.line} (the link saved on this card; context, not an acceptance).` : "";
      formattedDecisions.push(`- Decision "${decisionLabel}": selected "${feedback.selectedTitle ?? feedback.selectedOptionId}"${feedback.reasoning ? ` (reasoning: ${feedback.reasoning})` : ""}${notChosenNote}${briefNote}`);
      structuredDecisions.push({ ...feedback, ...(brief ? { briefRef: brief.echo } : {}) });
    }
    if (recordedIds.length > 0) await store.acknowledgeDecisions(recordedIds);
    if (formattedDecisions.length > 0) parts.push(`Decision selections:\n${formattedDecisions.join("\n")}`);
    if (deferred.length > 0) {
      guidance(
        `⏳ Decision ledger writes deferred (${deferred.length}):\n${deferred.map((line) => `${line} It will be delivered again on the next check_feedback — call it again shortly.`).join("\n")}`,
        `Decision ledger writes incomplete at End (${deferred.length}):\n${deferred.join("\n")}`,
      );
    }
  }

  /** → false when the pick is still unsettled (not deliverable yet). */
  async function recordDecisionLedger(d: (typeof resolved)[number]): Promise<boolean> {
    // #711 gate 1 — the exact-pick path: the store publishes the approval of
    // THIS settled pick only once it is proven on disk, idempotently, and
    // stamps it. Feedback writes a decision approval through the generic
    // approved-pattern endpoint only against a daemon that predates that path
    // (version skew, below). Key rationale (P3 label, AA1
    // concept, #549 approval-only): decision-approval.ts.
    if (typeof store.settleDecisionLedger === "function") {
      let out: Awaited<ReturnType<NonNullable<typeof store.settleDecisionLedger>>>;
      try {
        out = await store.settleDecisionLedger(d.decisionId);
      } catch (err) {
        // Version skew: an older daemon has no exact-pick ledger route and
        // answers Hono's bare 404 (no structured code — unlike a 404
        // session_not_registered). Fall back to the pre-#748 flow.
        if (!isMissingLedgerRoute(err)) throw err;
        return recordGenericApproval(d);
      }
      if (out.kind === "unsettled") return false;
      if (out.kind === "recorded") {
        broadcast({ type: "ledger_write", kind: "approved", description: out.description, concept: out.concept, sourceArtifactId: d.artifactId });
      }
      return true;
    }
    return recordGenericApproval(d);
  }

  /** The pre-#748 late write: stores without the exact-pick path (in-memory
   *  fakes) and daemons that predate its route. */
  async function recordGenericApproval(d: (typeof resolved)[number]): Promise<boolean> {
    // #549 — unchosen options add NO ledger rows; an option the human wants
    // gone goes through the per-option "Never suggest this" control.
    const approval = decisionApprovalKeys(d);
    if (!approval) return true;
    await store.recordApprovedPattern(approval);
    broadcast({
      type: "ledger_write",
      kind: "approved",
      description: approval.description,
      concept: approval.concept,
      sourceArtifactId: d.artifactId,
    });
    return true;
  }

  // Plan review verdicts
  const pendingPlans = await store.getPendingPlanReviews();
  // O3 — reuse the post-wake artifact snapshot (was a redundant getArtifacts).
  const planArtifacts = postWakeArtifacts.filter((a) => a.type === "plan");
  const reviewedPlans: string[] = [];
  // Q3 — TO READ / PLAN VERDICTS get structuredContent mirrors (the N1 class:
  // a prose-only line is invisible to a client that branches on the structured
  // payload). Spread only when non-empty, so the healthy payload's top-level key
  // set is byte-for-byte unchanged.
  const structuredPlanVerdicts: Array<Record<string, unknown>> = [];
  // Q3 — plan verdicts the human returned as NOT-approved. Feeds the suggested
  // action so a sent-back plan can never coexist with "you may proceed".
  const sentBackPlans: Array<{ id: string; title: string; verdict: string }> = [];
  // B3 — only verdicts NOT yet counted flip structuredContent.status to
  // 'feedback'; the prose below still repeats every verdict (pre-existing
  // behavior, kept), but the machine-readable status decays after one report.
  let freshPlanVerdicts = 0;
  // Q3 (N+1) — read the verdicts OFF THE SNAPSHOT. This loop used to call
  // store.getPlanReviewVerdict(a.id) once per plan artifact — every revision
  // INCLUDING superseded ones — and in production the store is a DaemonClient,
  // so each of those was its own HTTP round-trip (`GET /plan-reviews/:id/
  // verdict`). getFullState() already returns `planReviews` and we captured it
  // above, so the whole lane is now ONE read regardless of plan count. The
  // per-artifact reads survive ONLY as the degraded path for when the snapshot
  // was unavailable (fullState === null), so behavior is identical either way.
  // Measured by check-feedback-read-amplification.test.ts (N=3 plans, so an
  // N+1 shape can't hide behind a single-plan fixture again).
  const planVerdictFromSnapshot = fullState
    ? new Map((fullState.planReviews ?? []).map((p) => [p.artifactId, p]))
    : null;
  for (const a of planArtifacts) {
    const verdict = planVerdictFromSnapshot
      ? (() => {
          const rec = planVerdictFromSnapshot.get(a.id);
          // Same shape getPlanReviewVerdict returns: null unless a verdict landed.
          return rec?.verdict ? { verdict: rec.verdict as string, feedback: rec.feedback } : null;
        })()
      : await store.getPlanReviewVerdict(a.id);
    if (!verdict) continue;
    reviewedPlans.push(`- Plan "${a.title}": ${verdict.verdict}${verdict.feedback ? ` (feedback: ${verdict.feedback})` : ""}`);
    structuredPlanVerdicts.push({
      artifactId: a.id,
      title: a.title,
      verdict: verdict.verdict,
      ...(verdict.feedback ? { feedback: verdict.feedback } : {}),
    });
    // Q3 review (Q3-1) — the clause must DECAY. `planArtifacts` includes
    // SUPERSEDED revisions and plan-review records never clear, so the
    // commonest plan flow (request-changes on v1 → revise → v2 approved) left
    // v1's `revised` verdict re-asserting "NOT an approval, re-present before
    // implementing" on EVERY subsequent poll — forever, and blocking every other
    // suggestion behind it. A verdict only speaks while its artifact is still
    // OPEN: once v1 is superseded (or otherwise closed) the obligation moved to
    // the successor. Same shared predicate as everywhere else in this handler.
    if (verdict.verdict !== "approved" && !isClosedArtifactStatus(a.status)) {
      sentBackPlans.push({ id: a.id, title: a.title, verdict: verdict.verdict });
    }
    if (!ctx.state.reportedPlanVerdicts.has(a.id)) {
      ctx.state.reportedPlanVerdicts.add(a.id);
      freshPlanVerdicts++;
    }
  }
  if (reviewedPlans.length > 0) {
    parts.push(`Plan reviews:\n${reviewedPlans.join("\n")}`);
  }

  // V-fix — the observable per-artifact resolution signal. Drain the
  // HUMAN-driven draft→terminal transitions (approved / rejected /
  // changes_requested), report each ONCE by id, then acknowledge. This is
  // the signal the agent was missing: after revise_artifact(supersede) mints
  // a v2 draft and the human approves it, the agent could previously only
  // INFER the approval from an aggregate count moving — now it sees
  // "art_X is now approved". Read-then-ack (same ordering as comments /
  // decisions above) so it reports exactly once. Agent-driven transitions
  // (supersede/retract/obsolete) never set the flag, so they never appear.
  const changed = await store.getUnacknowledgedStatusChanges();
  const structuredStatusChanges = changed.map((a) => {
    const { previousStatus, at } = deriveTransition(a);
    return { id: a.id, type: a.type, title: a.title, status: a.status, previousStatus, at };
  });
  // Q3 — the SEND-BACK. "Request changes" in the companion UI POSTs status
  // `revised` (+ the composed feedback as a verdict comment), which is the door
  // the round-12 self-contradiction came through: `revised` is neither `draft`
  // (so it left pendingArts) nor `rejected` (so it missed freshlyRejected), and
  // the suggested action fell all the way back to "You may proceed with
  // implementation." while the very same payload printed the human's send-back
  // note.
  //
  // Q3 review (MED 4) — and the obligation is DURABLE, not one-poll. Deriving it
  // from the DRAINED status-change lane meant poll 1 said "address the
  // send-back" and poll 2 said "you may proceed" while the changeset still sat
  // there `revised` — the same one-poll hole the carried-over question path
  // exists to close. So the clause reads the STATE (`status === "revised"` on
  // the post-wake snapshot), not the event. It self-clears without a drain:
  // revise_artifact(supersede) flips the parent to `superseded`, which is closed.
  // Union with the drained set so a status change reported this poll can never
  // fall between the two reads.
  const sentBackById = new Map<string, Artifact>();
  for (const a of postWakeArtifacts) if (a.status === "revised") sentBackById.set(a.id, a);
  for (const a of changed) if (a.status === "revised") sentBackById.set(a.id, a);
  const sentBackArtifacts = Array.from(sentBackById.values());
  if (changed.length > 0) {
    await store.acknowledgeStatusChanges(changed.map((a) => a.id));
    const lines = structuredStatusChanges.map((s) => {
      const marker = s.status === "approved" ? "✅ RESOLVED" : s.status === "rejected" ? "❌ RESOLVED" : "🔔 RESOLVED";
      const from = s.previousStatus ? ` (was ${s.previousStatus})` : "";
      return `${marker}: ${s.id} (${s.type}) "${shortTitle(s.title)}" — ${s.status}${from}`;
    });
    parts.push(`Human review verdicts (${changed.length}) — resolved BY ID:\n${lines.join("\n")}`);
  }

  // #176 (Option A) — client-reported Mermaid RENDER FAILURES. The browser is
  // the only place a version-matched mermaid parse runs, so when a diagram
  // genuinely fails to render there (after the #163 repair pass), it POSTs a
  // report back. Surface it so the agent learns its diagram is broken — the
  // human is looking at a fallback/broken diagram right now. Report ONCE, then
  // acknowledge (drain), mirroring the status-change path above. NO source /
  // secret ever rides here: the store redacted a secret-shaped error/title
  // before persisting. Old stores without the drain simply yield [].
  // O3 — reuse the post-wake render-failure snapshot (was a redundant read); no
  // acknowledge ran between the snapshot and here.
  const renderFailures = postWakeRenderFailures;
  // #714 gap 12 — a `page`'s render issues (script errors, assets that didn't
  // load, CSP blocks) ride the same lane under a reserved visual id; they are
  // worded as page issues, not as a broken diagram. The error is the
  // companion's bounded, redacted summary (no URLs; the store secret-scans it).
  const isPageIssue = (f: { visualId: string }) => f.visualId === PAGE_RENDER_ISSUES_VISUAL_ID;
  const diagramFailures = renderFailures.filter((f) => !isPageIssue(f));
  const pageRenderIssues = renderFailures.filter(isPageIssue);
  const structuredRenderFailures = renderFailures.map((f) => ({
    artifactId: f.artifactId,
    visualId: f.visualId,
    ...(isPageIssue(f) ? { kind: "page" } : {}),
    ...(f.title ? { title: f.title } : {}),
    // A page entry carries only the closed grammar; anything else is withheld.
    error: isPageIssue(f) && !parsePageRenderIssues(f.error) ? "[page render issues withheld]" : f.error,
  }));
  if (renderFailures.length > 0) {
    await store.acknowledgeRenderFailures?.(
      renderFailures.map((f) => ({ artifactId: f.artifactId, visualId: f.visualId })),
    );
  }
  if (diagramFailures.length > 0) {
    const lines = diagramFailures.map((f) => {
      const name = f.title ? `"${f.title}"` : `visual ${f.visualId}`;
      return `- ${name} (${f.visualId}) on artifact ${f.artifactId} failed to render: ${f.error}`;
    });
    guidance(
      `🖼️ Diagram render failures (${diagramFailures.length}) — the human sees a broken/repaired diagram:\n${lines.join("\n")}\nFix the Mermaid source and re-present the affected visual (revise_artifact).`,
      `🖼️ Diagram render failures (${diagramFailures.length}):\n${lines.join("\n")}`,
    );
  }
  if (pageRenderIssues.length > 0) {
    // Worded from the PARSED closed grammar only (kinds, counts, class names,
    // tag+attribute, directives): no page text ever reaches the agent here.
    const lines = pageRenderIssues.map((f) => {
      const parsed = parsePageRenderIssues(f.error);
      const what = parsed ? `the page reported ${describePageRenderIssues(parsed)}` : "the page reported render issues (details unavailable)";
      return `- ${f.title ? `"${f.title}"` : "page"} (${f.artifactId}): ${what}`;
    });
    guidance(
      `🧯 Page render issues (${pageRenderIssues.length}) — your pair's review frame reported problems with your page:\n${lines.join("\n")}\n` +
        "The frame has no network: inline images, media and fonts as data: URIs (relative and external paths can't load), and fix script errors. Revise the page so it renders as you intended.",
      `🧯 Page render issues (${pageRenderIssues.length}):\n${lines.join("\n")}`,
    );
  }

  // #680 slice 3 — the page FILE WATCH: a version recorded automatically from
  // the page's source file after a save (with the page comments whose text is
  // gone: orphaned), or a save it refused (rejection memory / unreadable file).
  // Reported once, then acknowledged (buffered like the other lanes). Read off
  // the post-wake artifact snapshot: the notices ride on the artifacts.
  // Review P3-7 — the view's claim lane (when present) picks the notices this
  // poll may deliver: claimed against a concurrent poll, held back for a live
  // subagent consumer, exactly like comments.
  const pageWatchRefs = store.selectFileWatchNotices
    ? await store.selectFileWatchNotices(postWakeArtifacts)
    : undeliveredFileWatchRefs(postWakeArtifacts);
  const pageWatch = collectPageWatchNotices(postWakeArtifacts, pageWatchRefs, fullState?.comments ?? allComments);
  if (pageWatch.prose) guidance(pageWatch.prose, pageWatch.endedProse);
  if (pageWatch.refs.length > 0) await store.acknowledgeFileWatchNotices?.(pageWatch.refs);

  // #569 pilot task A (#553/#572) — a WORKER SUBAGENT this session's lead
  // spawned was stopped (strict-stop deny) or held (ask) by a stance. Claude
  // Code doesn't relay that to the lead, so say it here: session-scoped (an
  // unresolved "hook" firing goes to no one), delivered once, and never
  // authorising. Spread only when non-empty, so a poll with nothing new stays
  // byte-identical. Marked delivered through the buffered ack, i.e. only after
  // this whole result is built and the call wasn't cancelled.
  // The post-wake snapshot; nothing between there and here marks stops.
  const workerStops = postWakeWorkerStops.stops;
  if (workerStops.length > 0) {
    guidance(formatWorkerStops(workerStops), formatWorkerStops(workerStops, { historical: true }));
    await store.markWorkerStopsDelivered?.(workerStops.map((w) => w.id));
  }
  if (workerStopsNotice) parts.push(workerStopsNotice);

  // Check for draft artifacts still awaiting human review
  // #714 gap 5 — the asks each pending page still has open (spread on its
  // pendingArtifacts entry and named in one prose line, only when present).
  const pageOpenAsks = new Map<string, PageAskScan[]>();
  for (const a of pendingArts) {
    if (a.type !== "page") continue;
    const open = await pageOpenAsksField(a, postWakeArtifacts, store);
    if (open.length > 0) pageOpenAsks.set(a.id, open);
  }
  for (const [id, open] of pageOpenAsks) {
    const page = pendingArts.find((a) => a.id === id)!;
    const clipAsk = (t: string) => (t.length > 100 ? `${t.slice(0, 99)}…` : t);
    const owed = open.filter((q) => q.id);
    const unverifiable = open.length - owed.length;
    const lines: Array<{ text: string; guidance: string }> = [];
    if (owed.length > 0) {
      const named = owed
        .slice(0, 5)
        .map((q) => `#${q.id} (${q.kind}) "${clipAsk(q.text)}"`)
        .join("; ");
      lines.push({
        text: `📝 Page "${page.title}" has ${owed.length} open ask${owed.length === 1 ? "" : "s"} your pair hasn't answered yet: ${named}${owed.length > 5 ? `; and ${owed.length - 5} more` : ""}.`,
        guidance: " They answer by commenting on the ask in the companion.",
      });
    }
    if (unverifiable > 0) {
      lines.push({
        text: `${unverifiable} ask${unverifiable === 1 ? " has" : "s have"} no id on page "${page.title}", so ${unverifiable === 1 ? "its answer" : "their answers"} can't be checked here`,
        guidance: " — add ids, or check the companion.",
      });
    }
    guidance(lines.map((line) => line.text + line.guidance).join("\n"), lines.map((line) => line.text).join("\n"));
  }

  // O3 — reuse the post-wake artifact snapshot (was a redundant getArtifacts).
  const draftArtifacts = postWakeArtifacts.filter(
    (a) => a.status === "draft" && (WAITING_DRAFT_TYPES as readonly string[]).includes(a.type),
  );
  // #570 — explainer/debrief reading is informational, not a pending verdict.
  // Debriefs retain correction actions; questions flow independently of this set.
  const verdictDrafts = draftArtifacts.filter(
    (a) => !(ACKNOWLEDGE_ONLY_DRAFT_TYPES as readonly string[]).includes(a.type),
  );
  const readOnlyDrafts = draftArtifacts.filter(
    (a) => (ACKNOWLEDGE_ONLY_DRAFT_TYPES as readonly string[]).includes(a.type),
  );
  // #158 — a draft the secret scanner flagged carries the warning inline so
  // the agent knows the human is reviewing something that may contain a
  // pasted credential. Labels only (e.g. "AWS access key id") — never the
  // matched value.
  const nameDraft = (a: Artifact): string =>
    `"${a.title}" (${a.type}${a.secretWarnings?.length ? " — ⚠ possible secret detected" : ""})`;
  if (verdictDrafts.length > 0) {
    const waiting = verdictDrafts.map(nameDraft).join(", ");
    guidance(
      `⏳ WAITING: ${verdictDrafts.length} artifact(s) still under review: ${waiting}\nThe human is reviewing in the companion UI. Call check_feedback again to pick up their response.`,
      `Artifacts awaiting a verdict at End (${verdictDrafts.length}): ${waiting}`,
    );
  }
  // Q3 (the N1 class, re-opened by P3) — the 📖 TO READ line was PROSE-ONLY, so
  // a structured-only client (one that branches on structuredContent and never
  // prose-parses — the whole point of B3's mirror) could not see that an
  // explainer was sitting unread. It leaves PENDING_DRAFT_TYPES by design, so
  // `pendingArtifacts` will never carry it; it needs a lane of its own. Spread
  // only when non-empty → the healthy payload's key set is unchanged.
  const structuredToRead = readOnlyDrafts.map((a) => ({
    id: a.id,
    type: a.type,
    title: a.title,
    ...(a.secretWarnings?.length ? { secretWarnings: a.secretWarnings.map((w) => w.label) } : {}),
  }));
  if (readOnlyDrafts.length > 0) {
    const toRead = readOnlyDrafts.map(nameDraft).join(", ");
    guidance(
      `📖 TO READ: ${readOnlyDrafts.length} read-only artifact(s) the human hasn't acknowledged yet: ${toRead}\nThese await no verdict — they're explanations, not proposals. The human clicks "Got it" (or asks a follow-up) when they've read them. Don't block on these.`,
      `Read-only artifacts unacknowledged at End (${readOnlyDrafts.length}): ${toRead}`,
    );
  }

  // P3 — the pending-decision nag, made non-self-contradicting. A round-11
  // dogfood payload reported a decision SELECTION and "⏳ WAITING: 1
  // decision(s) pending" in the same breath, which reads as the SAME decision
  // being both resolved and pending. Two things caused that read, both fixed
  // here:
  //   (a) the line was ANONYMOUS — a count with no names — so a genuinely
  //       DIFFERENT still-open decision (a re-ask, or an option set the human
  //       never picked from) was indistinguishable from the one just
  //       delivered. It now NAMES each pending decision (short M1.1 title when
  //       present, else the context, bounded) with its dec_ id.
  //   (b) the orphan class: getPendingDecisions excludes records whose artifact
  //       is superseded/retracted/rejected/obsolete, but NOT `approved` — so a
  //       decision record left response-less while its artifact reached a
  //       terminal state by any other path (the /api/decisions no-record
  //       fallback, a straight Approve on the card) nagged FOREVER. Filter both
  //       the just-delivered ids and any record whose backing artifact is no
  //       longer open, so a delivered selection can never also be counted
  //       pending.
  // `resolved` is this poll's delivered set (drained + acknowledged above).
  //
  // Q3 — (c) the THIRD expression of "open artifact". This filter read openness
  // as `draft || reviewing`, which DISAGREED with the store that produced the
  // record: FileStore.isArtifactClosed treats `revised` as still open (a
  // sent-back artifact is live work), so getPendingDecisions handed back a
  // record that this line then silently dropped. One payload, two notions of
  // "pending decision". Both now call the ONE shared `isClosedArtifactStatus`
  // (@deeppairing/shared), so the store, the cross-session scanner and this
  // handler are literally the same predicate. `undefined` (an artifact this
  // session doesn't carry) is not closed — unknown ids stay pending, exactly as
  // the store's own stance says.
  //
  // Q3 — and the RESULT is computed ONCE, then fed to all three consumers: this
  // prose line, `structuredContent.pendingDecisions`, and the suggested action.
  // The prose and the count can no longer disagree because there is nothing left
  // to disagree with.
  const deliveredDecisionIds = new Set(resolved.map((d) => d.decisionId));
  const statusById = new Map(postWakeArtifacts.map((a) => [a.id, a.status]));
  const pendingDec = (await store.getPendingDecisions()).filter(
    (d) => !deliveredDecisionIds.has(d.decisionId) && !isClosedArtifactStatus(statusById.get(d.artifactId)),
  );
  const decisionLabelOf = (d: { title?: string; context: string }): string => {
    const label = d.title?.trim() || d.context;
    return label.length > 80 ? `${label.slice(0, 79)}…` : label;
  };
  const structuredPendingDecisions = pendingDec.map((d) => ({
    decisionId: d.decisionId,
    artifactId: d.artifactId,
    title: decisionLabelOf(d),
  }));
  if (pendingDec.length > 0) {
    const named = pendingDec.map((d) => `"${decisionLabelOf(d)}" (${d.decisionId})`).join(", ");
    guidance(
      `⏳ WAITING: ${pendingDec.length} decision(s) pending: ${named}. The human will select in the companion UI. Call check_feedback again to pick up their choice.`,
      `Unanswered decisions at End (${pendingDec.length}): ${named}.`,
    );
  }
  if (pendingPlans.length > 0) {
    guidance(
      `⏳ WAITING: ${pendingPlans.length} plan review(s) pending. The human will review in the companion UI. Call check_feedback again to pick up their verdict.`,
      `Plan reviews awaiting a verdict at End (${pendingPlans.length}).`,
    );
  }

  // Session memory is delivered once on the very first tool call (see
  // firstCallHint in server.ts). Intentionally NOT repeated here — mixing
  // WAITING signals with past-violation warnings creates contradictory
  // imperatives ("keep polling" vs "fix the violation now"). Pre-flight
  // validation in present_* tools is the enforcement point.

  // Autonomy preference reminder — non-default levels only.
  // #148 — `supervised` is DELIBERATELY silent here, not an oversight:
  // supervised IS the protocol preamble's default full ceremony, so there is
  // nothing to remind the agent of, and the healthy poll payload stays
  // byte-minimal (a standing contract — see check-feedback-ledger-health
  // .test.ts). The standing per-level guidance now also rides in the
  // first-call hint (first-call-hint.ts), sharing AUTONOMY_POLICY_LINE with
  // this block so the two surfaces can't drift. Do not "fix" this by echoing
  // the level for supervised.
  // O3 — reuse the autonomy level read once above (was a redundant read).
  const autonomy = autonomyLabel;
  if (autonomy !== "supervised") {
    guidance(`Human autonomy preference: ${autonomy}. ${
      autonomy === "balanced"
        ? AUTONOMY_POLICY_LINE.balanced
        : AUTONOMY_POLICY_LINE.autonomous
    }`);
  }

  // Engagement hint (only in balanced/autonomous mode, after some reviews)
  const metrics = await store.getEngagementMetrics();
  if (autonomy !== "supervised" && metrics.avgReviewLatencyMs > 0) {
    const avgSecs = Math.round(metrics.avgReviewLatencyMs / 1000);
    const hint = avgSecs < 30
      ? `Human reviewing quickly (avg ${avgSecs}s) — safe to present more artifacts without batching.`
      : avgSecs > 300
        ? `Human taking longer on reviews (avg ${Math.round(avgSecs / 60)}m) — consider batching related findings together.`
        : null;
    if (hint) {
      guidance(`Engagement: ${hint}`);
    }
  }

  // Escalation hint after repeated empty polls
  if (ctx.state.checkFeedbackPollCount >= 3 && pendingCount > 0) {
    guidance(`⚠️ No human response after ${ctx.state.checkFeedbackPollCount} checks (~${ctx.state.checkFeedbackPollCount * 30}s). The human may not have the companion UI open.\nMention in your response: "Please open http://localhost:${port} to review the artifacts." Then continue polling with check_feedback.`);
  }

  // M1 — poll give-up ceiling. The escalation above is unbounded ("continue
  // polling"); after ~6 consecutive empty polls, offer a SANCTIONED exit so the
  // agent isn't stuck spinning forever. Only appears at high pollCount (the
  // healthy/early payloads are byte-unchanged). This is TRUE thanks to #192 E1:
  // artifacts persist and open questions carry over to the next run.
  if (ctx.state.checkFeedbackPollCount >= 6 && pendingCount > 0) {
    guidance(`🛑 After ${ctx.state.checkFeedbackPollCount} empty polls you don't have to keep spinning. It's fine to STOP here: summarize what's still pending (the ${pendingCount} artifact${pendingCount === 1 ? "" : "s"} under review) in your reply and end the run. Nothing is lost — the artifacts persist and any unanswered questions carry over to your NEXT run (they resurface on your first check_feedback and in the first-call hint). Keep polling only if you'd rather wait.`);
  }

  // ------------------------------------------------------------------
  // Q3 — SUGGESTED ACTION. Assembled HERE, at the bottom, from the SAME
  // computed state the prose blocks above were built from.
  //
  // The bug this replaces (round-12, executed repro): the selector ran near the
  // top of the handler off `pendingArts`/`freshlyRejected` alone, so anything
  // discovered later in the body was invisible to it. Send the changeset back
  // ("Request changes" → status `revised`) and the payload printed the human's
  // send-back note AND "1 unanswered question carried over … answer before new
  // work" AND "Suggested action: You may proceed with implementation."
  //
  // The rule now, and the thing to preserve if you edit this: EVERY prose lane
  // that states an obligation must contribute a clause here, or be named in the
  // documented EXEMPT SET below with the reason. "You may proceed" is a
  // FALLBACK — emitted only when nothing blocking was found — never a base
  // string that riders get bolted onto.
  //
  // BLOCKING lanes (the full audit; three of these came out of the Q3 review):
  //   session directives · fresh questions · carried-over questions ·
  //   freshly-rejected artifacts · pending drafts by type · SUGGESTED EDITS ·
  //   SEND-BACKS (artifact `revised`) · NOT-approved plan verdicts ·
  //   still-pending decision records · render failures.
  // ADVISORY lanes (TRUE alongside "you may proceed", so they do NOT suppress
  // it): the owes-debrief nudge, pending human requests, the "human also
  // commented" note.
  //
  // Two properties every blocking clause must have, both learned the hard way:
  //   DECAY — it must clear when the obligation is discharged. A clause that
  //     can't clear pins `hasBlocking` true forever and queues every other
  //     suggestion behind it (Q3-1: a superseded plan's old `revised` verdict).
  //   DURABILITY — it must survive past the poll that discovered it, if the
  //     obligation does. Deriving a clause from a DRAINED event gives a
  //     one-poll truth (MED 4: the send-back). Prefer reading STATE.
  //
  // Final order (the pre-Q3 order, with the new lanes slotted by priority):
  //   [directive] [questions] [carried] [base] [suggested edits] [send-back]
  //   [plan send-back] [pending-decisions] [render]
  //   [comment rider] [debrief rider] [request rider]
  const leadingClauses: string[] = [];
  const blockingClauses: string[] = [];
  const advisoryClauses: string[] = [];

  // The pending/rejected cascade — the primary posture, unchanged.
  let baseClause: string | null = null;
  // Q3 review (LOW 8) — the SAFETY-CRITICAL clause, tracked separately so the
  // felt-weight cap below can never truncate it. Everything else in the list is
  // "here is work you owe"; this one is "do not ship the thing you were about
  // to ship", and it must survive any amount of competing noise.
  let safetyClause: string | null = null;
  if (freshlyRejected.length > 0) {
    baseClause = `Do NOT apply — the human REJECTED ${freshlyRejected.map((a) => `"${shortTitle(a.title)}"`).join(", ")}. Revise the approach or propose an alternative.`;
    safetyClause = baseClause;
  } else if (pendingArts.some((a) => a.type === "code_change")) {
    baseClause = "Wait for the code change review before applying the edit.";
  } else if (pendingArts.some((a) => a.type === "changeset")) {
    // R5 (round-13 MED) — external-review-aware. When EVERY pending changeset is
    // a colleague's PR on the review surface (Q6 reviewIntent:"external"),
    // "applying the edits" is wrong: the human is REVIEWING someone else's code,
    // nothing here is on their disk, and the agent must NOT edit/revise/"fix"
    // these files. The mode itself forbids it (server.ts:320) — the suggested
    // action was contradicting the tool contract. A MIXED set (some external,
    // some local) keeps the local "wait to apply" posture, since local edits
    // genuinely await the landing gate.
    const pendingChangesets = pendingArts.filter((a) => a.type === "changeset");
    const externalPending = pendingChangesets.filter(
      (a) => coerceChangesetContent(a.content).reviewIntent === "external",
    );
    baseClause =
      externalPending.length > 0 && externalPending.length === pendingChangesets.length
        ? `${externalReviewLabel(externalPending)} — this is someone else's code, so there is nothing to apply. Wait for their per-file verdict; do NOT edit, revise, or "fix" these files. The session's output is a posted review (post_pr_review), not a code change.`
        : "Wait for the changeset review — the human is reviewing each file — before applying the edits.";
  } else if (pendingArts.some((a) => a.type === "decision")) {
    baseClause = "Wait for decision selection before proceeding.";
  } else if (pendingArts.some((a) => a.type === "plan")) {
    baseClause = "Wait for plan approval before implementing.";
  } else if (pendingArts.some((a) => a.type === "spec")) {
    baseClause = "Wait for spec approval before planning implementation.";
  } else if (pendingArts.some((a) => a.type === "research")) {
    baseClause = "Wait for findings review before proposing solutions.";
  } else if (pendingArts.some((a) => a.type === "page")) {
    baseClause = "Wait for the page review before acting on it.";
  }
  // Q3 review (LOW 7) — there was an `explainer` branch here. It has been dead
  // since P3 pulled `explainer` out of PENDING_DRAFT_TYPES: `pendingArts` filters
  // on that set, so the predicate can never be true. A draft explainer is
  // reported by the 📖 TO READ line (and now `structuredContent.toRead`), which
  // is deliberately NOT an obligation — "Don't block on these." Deleted rather
  // than left as a comment that looks live.

  // Q3 review (Q3-2) — SUGGESTED EDITS. The body says "you MUST respond to each
  // … an unanswered suggestion stays PENDING in the UI as visible debt", which
  // is the strongest obligation any lane states, and the selector had no branch
  // for it: the executed INSISTED case printed that paragraph beside "You may
  // proceed with implementation." It drains after one poll, so the ONE payload
  // that carries it is the contradicting one — there is no second chance. Ranked
  // first among the blocking clauses, mirroring the body order (questions →
  // suggested edits → comments).
  if (structuredSuggestions.length > 0) {
    blockingClauses.push(
      `Respond to the ${structuredSuggestions.length} suggested edit${structuredSuggestions.length === 1 ? "" : "s"} below (answer_question with suggestionState "applied" + appliedInVersion, or "countered") — an unanswered suggestion stays PENDING in the UI as visible debt.`,
    );
  }

  // Q3 — the send-back lane the old selector had no branch for at all.
  if (sentBackArtifacts.length > 0) {
    const named = sentBackArtifacts.map((a) => `"${a.title}" (${a.type})`).join(", ");
    blockingClauses.push(
      `The human SENT BACK ${named} for changes — read their feedback above and present a revision (revise_artifact), do NOT treat this as approved.`,
    );
  }
  // Q3 — a plan the human returned as revised/rejected. Deduped against the
  // send-back lane: the /status route flips the artifact AND resolves the plan
  // review in one call, so both lanes see the same event; only one clause ships.
  const sentBackArtifactIds = new Set(sentBackArtifacts.map((a) => a.id));
  const planOnlySendBacks = sentBackPlans.filter((p) => !sentBackArtifactIds.has(p.id));
  if (planOnlySendBacks.length > 0) {
    const named = planOnlySendBacks.map((p) => `"${p.title}" (${p.verdict})`).join(", ");
    blockingClauses.push(
      `The human returned ${named} — the plan review above is NOT an approval. Address the feedback and re-present before implementing.`,
    );
  }
  // Q3 — a still-open decision record. Same predicate as the ⏳ WAITING line
  // above; a payload can no longer say "1 decision(s) pending" and "you may
  // proceed" in the same breath. Skipped when the base clause already says it.
  if (pendingDec.length > 0 && baseClause !== "Wait for decision selection before proceeding.") {
    blockingClauses.push(
      `${pendingDec.length} decision${pendingDec.length === 1 ? " is" : "s are"} still awaiting your pair's selection (see the ⏳ WAITING line) — don't build on an unpicked option.`,
    );
  }
  // Q3 — a diagram the human is staring at, broken. The body already says "fix
  // the Mermaid source and re-present"; the suggestion said "proceed".
  if (diagramFailures.length > 0) {
    blockingClauses.push(
      `${diagramFailures.length} diagram${diagramFailures.length === 1 ? "" : "s"} failed to render for the human — fix the Mermaid source and re-present (revise_artifact).`,
    );
  }
  if (pageRenderIssues.length > 0) {
    blockingClauses.push(
      `${pageRenderIssues.length} page${pageRenderIssues.length === 1 ? " doesn't" : "s don't"} render cleanly for the human (see 🧯 Page render issues) — fix and revise the page.`,
    );
  }

  // GH#152 — when the human COMMENTED while an artifact is still awaiting its
  // verdict (e.g. commented on a decision instead of picking an option), the
  // suggestedAction must carry BOTH signals: act on the comment AND keep
  // waiting for the pending verdict. An ADVISORY rider: it never stands alone
  // (it only fires with pendingArts, which already set a base clause).
  if (newComments.length > 0 && pendingArts.length > 0) {
    advisoryClauses.push("The human also left a comment — read it below and consider replying (answer_question or a reply comment), then call check_feedback again.");
  } else if (commentOnlyOnClosed.length > 0) {
    // R5 (round-13 MED) — the COMMENT-ONLY lane. With nothing pending, a fresh
    // human comment on an already-approved artifact used to fall through to the
    // "You may proceed" fallback — printed beside the comment itself. It is a
    // BLOCKING clause so `hasBlocking` flips and "proceed" is suppressed: the
    // payload can no longer show the remark and "ship it" in one breath. Framed
    // as follow-up input (matching the #187 guidance below), NOT a reopened
    // review — the verdict stands, but "proceed" must not.
    const n = commentOnlyOnClosed.length;
    const left = `The human left ${n === 1 ? "a comment" : `${n} comments`} on`;
    // Say what the human decided: "approved" must never describe rejected work.
    // A rejection outranks any other closed status in the same poll.
    const rejected = commentOnlyOnClosed.some((c) => c.status === "rejected");
    const allRejected = commentOnlyOnClosed.every((c) => c.status === "rejected");
    const allApproved = commentOnlyOnClosed.every((c) => c.status === "approved");
    blockingClauses.push(
      rejected
        ? `${left} ${allRejected ? "a REJECTED artifact" : "closed artifacts, including one the human REJECTED"} (see "Human comments" below) — read ${n === 1 ? "it; it" : "them; they"} may hold the reason for the rejection. The rejection stands: do NOT apply the rejected work. Answer (answer_question) or propose a different approach.`
        : `${left} ${allApproved ? "an already-approved artifact" : "a closed artifact"} (see "Human comments" below) — read ${n === 1 ? "it" : "them"} and address as new input (answer_question, or present a revision if it genuinely warrants one) before treating this as done. This is follow-up feedback, not a reopened review.`,
    );
  }

  // H1 — debrief-owed reinforcement. Heuristic (documented): nag ONLY when the
  // run is WINDING DOWN — no pending drafts to review, nothing freshly rejected
  // to revise, and NO question the agent still owes an answer on — AND the
  // session presented substantive code work (a changeset/code_change) but has
  // no debrief yet. This keeps it off the mid-flight path (where the base clause
  // is a "wait for review" instruction) and only fires at the natural end-of-run
  // moment the debrief rule targets.
  //
  // The "no unanswered question" gate is on PERSISTED state, not this poll's
  // `openQuestionCount` (which counts UNACKNOWLEDGED questions — those drain
  // after one poll even if never answered, so a stale-but-open question would
  // wrongly let the nag fire on the next poll). We use the same
  // collectUnansweredQuestions per-question rule (answeredByCommentId) every other
  // surface uses, so the nag genuinely waits until questions are ANSWERED.
  // J2a (#210) — ceremony scales with task size. The nag fires only when the
  // session SHAPE owes a debrief: a changeset, 2+ code_changes, or a decision
  // moment. A trivial single-file surgical fix (exactly one code_change, no
  // changeset, no decision) closes with its own self-summarizing code_change —
  // no separate debrief owed, so no nag. Same predicate the Stop hook applies
  // (debrief-gate.ts). This subsumes the old hasCodeWork + !hasDebrief gate.
  // ADVISORY: "wrap up with a debrief" is true alongside "you may proceed".
  const shapeOwesDebrief = sessionOwesDebrief(allArtifacts);
  // O3 — reuse the single fullState snapshot; fall back to this-poll's
  // unacknowledged count when full state was unavailable.
  const hasUnansweredQuestions = fullState
    ? collectUnansweredQuestions(fullState.comments ?? []).length > 0
    : openQuestionCount > 0;
  const owesDebrief =
    pendingArts.length === 0 &&
    freshlyRejected.length === 0 &&
    !hasUnansweredQuestions &&
    shapeOwesDebrief;
  if (owesDebrief) {
    advisoryClauses.push("You presented code this run but no present_debrief yet — when the feature wraps, end with ONE present_debrief so your pair gets the walk-through.");
  }

  // G1 (#198b) — pending human requests. Ordering (documented + pinned by
  // check-feedback-request.test.ts): a request ranks AFTER unanswered questions
  // AND AFTER freshlyRejected's safety-critical "Do NOT apply" posture, so it
  // rides last among the advisory clauses.
  if (pendingRequests.length > 0) {
    advisoryClauses.push(`The human sent ${pendingRequests.length} request${pendingRequests.length === 1 ? "" : "s"} — serve ${pendingRequests.length === 1 ? "it" : "them"} (see "Human requests" below) with the matching present_* artifact.`);
  }

  // #569 pilot task A — a worker subagent was gate-stopped (deny) or held
  // (ask). BLOCKING and ranked with the leading clauses (only the directive
  // and fresh questions go ahead of it), so the cap can't drop it and
  // "You may proceed" can't print beside "Don't advance work that depends on
  // it". One-poll, like the render-failure clause: the notice is delivered once.
  const workerClause = workerStopClause(workerStops);
  if (workerClause) leadingClauses.push(workerClause);

  // #192 / Q3 — questions carried over from an EARLIER run are the same
  // answer_question obligation as a fresh one, and the body already tells the
  // agent to "answer each … before new work". The selector never saw them: this
  // is the other half of the round-12 repro (the poll printed the carried
  // question and then "You may proceed with implementation.").
  if (structuredCarryover.length > 0) {
    leadingClauses.push(
      `Answer the ${structuredCarryover.length} question${structuredCarryover.length === 1 ? "" : "s"} carried over from earlier (answer_question with the commentId in the "↩️ carried over" block below) before new work.`,
    );
  }

  // M2 — questions LEAD the suggestedAction: when the human left open questions,
  // answering them comes before any rejection/comment guidance (which stays,
  // just after). Unshifted so it sits at the very front, ahead of carryover.
  if (openQuestionCount > 0) {
    leadingClauses.unshift(`Answer the ${openQuestionCount} open question${openQuestionCount === 1 ? "" : "s"} first (reply with answer_question).`);
  }

  // Q3 review (MED 5) — the 🎯 SESSION DIRECTIVE. The body says "Adjust your
  // approach based on this guidance"; executed, a directive of "stop — do not
  // touch auth" arrived beside "You may proceed with implementation." A
  // session-level directive re-steers the WHOLE run rather than answering one
  // artifact, so it outranks even the question queue — unshifted last, to the
  // very front. It drains after one poll (same as any __session__ comment), so
  // like the suggested-edits lane there is exactly one payload in which the
  // agent can be told; getting it wrong there is getting it wrong permanently.
  if (sessionMessages.length > 0) {
    leadingClauses.unshift(
      `The human sent ${sessionMessages.length === 1 ? "a directive" : `${sessionMessages.length} directives`} (🎯 above) — re-read ${sessionMessages.length === 1 ? "it" : "them"} and adjust your approach before anything else.`,
    );
  }

  // The FALLBACK, not a base: "proceed" ships only when no lane above owed
  // anything. Advisory clauses keep it (they're compatible with proceeding).
  //
  // Q3 review (LOW 6) — the DOCUMENTED EXEMPT SET: prose lanes that deliberately
  // contribute NO clause, so a future audit doesn't have to re-derive why.
  //   - "⏳ WAITING: N plan review(s) pending" (getPendingPlanReviews). It is
  //     redundant with the `plan` base clause in every reachable state: a plan
  //     review record is minted by present_plan alongside a DRAFT plan artifact,
  //     and the record only clears when the /status route resolves it — which it
  //     does in the same call that moves the artifact out of draft. There is no
  //     production path that leaves a pending review without a pending draft, so
  //     a clause here could only ever duplicate "Wait for plan approval before
  //     implementing." (An orphaned record whose artifact went closed is already
  //     filtered by the store's isArtifactClosed.)
  //   - "📖 TO READ" (acknowledge-only drafts). Not an obligation by
  //     construction — the line itself says "Don't block on these."
  //   - the ledger-health / port-recovery / escalation / give-up notices, which
  //     are operational notices about the TOOLING, not work the human is owed.
  const orderedClauses = [
    ...leadingClauses,
    ...(baseClause ? [baseClause] : []),
    ...blockingClauses,
    ...advisoryClauses,
  ];
  const hasBlocking = leadingClauses.length > 0 || baseClause !== null || blockingClauses.length > 0;
  // Q3 review (LOW 8) — FELT WEIGHT. A payload can now legitimately owe five or
  // six things at once, and a six-sentence "Suggested action:" reads like the
  // enterprise review board round 5 warned about. Keep the top THREE (the list
  // is already in priority order) and point at the body for the rest — every
  // clause's full text is in a prose block below, so nothing is lost, and the
  // agent's FIRST move is still the highest-priority one.
  const SUGGESTION_CLAUSE_CAP = 3;
  let cappedClauses = orderedClauses;
  if (orderedClauses.length > SUGGESTION_CLAUSE_CAP) {
    let kept = orderedClauses.slice(0, SUGGESTION_CLAUSE_CAP);
    // The "Do NOT apply — the human REJECTED …" posture is never truncated: a
    // directive + a question + a carried question could otherwise push it past
    // the cap, which is the one trade this cap must not make. It takes the last
    // kept slot when it would have fallen off.
    if (safetyClause && !kept.includes(safetyClause)) {
      kept = [...orderedClauses.slice(0, SUGGESTION_CLAUSE_CAP - 1), safetyClause];
    }
    const remaining = orderedClauses.length - kept.length;
    cappedClauses = remaining > 0 ? [...kept, `(+${remaining} more below.)`] : kept;
  }
  // The verdict above is announced once, but a rejection is final: rejected
  // work can't be revised, only followed by something new. Reading STATE, so a
  // later poll never turns it back into a plain go-ahead.
  const standingRejected = allArtifacts.filter((a) => a.status === "rejected");
  const suggestedAction = hasBlocking
    ? cappedClauses.join(" ")
    : [standingRejected.length > 0 ? PROCEED_WITH_OTHER_WORK : PROCEED, ...standingRejectedClause(standingRejected), ...advisoryClauses].join(" ");

  // The preamble is UNSHIFTED (it used to be the first push): the emitted prose
  // order is identical, the state it summarizes is now complete.
  const sessionSummary = `Session: ${totalArtifacts} artifact${totalArtifacts !== 1 ? "s" : ""} (${approvedCount} approved, ${pendingCount} pending) | ${totalComments} new comment${totalComments !== 1 ? "s" : ""} | ${autonomyLabel} mode | deepPairing v${SERVER_VERSION}`;
  parts.unshift({
    live: `${sessionSummary}${oldestPendingAge ? `\nOldest pending: ${oldestPendingAge}` : ""}\nSuggested action: ${suggestedAction}`,
    ended: `${sessionSummary} | Review ended\nSuggested action: ${STOP_ENDED_REVIEW}`,
  });

  // B3 — the machine-readable mirror. status: feedback (something to act on),
  // waiting (drafts/decisions/plans pending), or proceed.
  // V-fix — a HUMAN status change (e.g. approving a v2 draft) IS actionable:
  // the agent can now build against the approved artifact, so it should flip
  // status to 'feedback'/proceed rather than stay 'waiting'. Fold
  // changed.length into the signal alongside comments/rejected/plan verdicts.
  const hasActionableFeedback =
    hasNewFeedback || freshlyRejected.length > 0 || freshPlanVerdicts > 0 || changed.length > 0 ||
    // #176 — a broken diagram the human is staring at is actionable: the agent
    // should fix + re-present, not sit in 'waiting'.
    renderFailures.length > 0 ||
    // G1 (#198b) — a pending human request is something to act on (serve it).
    pendingRequests.length > 0 ||
    // #569 pilot task A — a worker was stopped: never "proceed" beside it.
    workerStops.length > 0;
  // Q3 review (Q3-3) — `status` is part of the audit, not outside it. It derived
  // from the narrow `hasActionableFeedback` alone (which knows nothing about
  // carried-over questions, still-open decision records, durable send-backs or
  // suggested edits), and M3 spreads `suggestedAction` into structuredContent
  // ONLY when status === "proceed" — so the two guaranteed each other's worst
  // case: a payload could carry status:"proceed" AND, in the same object, a
  // suggestedAction full of blocking obligations. Executed in three states.
  // `hasBlocking` is the SAME boolean the prose clause list is built from, so
  // the structured status and the suggested action can no longer disagree: if
  // anything is owed, this is not "proceed".
  const status = hasActionableFeedback ? "feedback" : hasBlocking || pendingCount > 0 ? "waiting" : "proceed";
  // N2 (#226 scope 5) — reflect any mid-call daemon self-heal to a new port in
  // companionUrl (below) and capture the one-line prose nudge for the text.
  // No-op (empty string, companionUrl unchanged) unless the port actually moved.
  const portNote = portRecoveryNote();
  const structuredContent = {
    status,
    // M3 — busy-poll dedup: the full suggestedAction can run long on busy polls
    // and it ALREADY rides the prose preamble ("Suggested action: …") verbatim.
    // On a busy poll (waiting/feedback) drop the machine-readable echo — `status`
    // + the structured lists carry the actionable signal, and the prose keeps
    // the full text. On the healthy 'proceed' hot path the default is short and
    // the byte-for-byte payload contract keeps it (see check-feedback-test-
    // helpers HEALTHY_CHECK_FEEDBACK_KEYS).
    ...(status === "proceed" ? { suggestedAction } : {}),
    companionUrl,
    serverVersion: SERVER_VERSION,
    summary: {
      totalArtifacts,
      approved: approvedCount,
      pending: pendingCount,
      newComments: totalComments,
      autonomy: autonomyLabel,
    },
    // #158 — nest secretWarnings (labels only, never values) INSIDE the
    // per-artifact entry, spread only when the scanner matched: the healthy
    // payload's top-level key set — and the entry shape for clean artifacts —
    // stays byte-for-byte as before (contract lock in
    // check-feedback-ledger-health.test.ts).
    pendingArtifacts: pendingArts.map((a) => ({
      id: a.id,
      type: a.type,
      title: a.title,
      ...(a.secretWarnings?.length
        ? { secretWarnings: a.secretWarnings.map((w) => w.label) }
        : {}),
      // #171 — surface a changeset's per-file review progress so the agent can
      // see which files the human has reviewed/skipped (and where your comments
      // concentrate). Spread only for changesets that carry state, so every
      // other pending entry stays byte-for-byte unchanged.
      ...changesetReviewField(a),
      // R5 (round-13 MED) — external-review provenance (reviewIntent + PR),
      // spread only for a Q6 external changeset so a local/other pending entry
      // stays byte-for-byte unchanged. Lets a structured-only client render the
      // "reviewing a colleague's PR — nothing to apply" posture.
      ...changesetExternalField(a),
      // #714 gap 5 — a pending page's still-unanswered asks, spread only when
      // there are some, so every other entry stays byte-for-byte unchanged.
      // Capped at PAGE_OPEN_ASKS_MAX per page; id-less asks carry
      // verifiable:false (their answers can't be checked server-side).
      ...(pageOpenAsks.has(a.id)
        ? {
            openAsks: pageOpenAsks.get(a.id)!.slice(0, PAGE_OPEN_ASKS_MAX).map((q) => ({
              ...(q.id ? { id: q.id } : { verifiable: false as const }),
              kind: q.kind,
              text: q.text,
            })),
            ...(pageOpenAsks.get(a.id)!.length > PAGE_OPEN_ASKS_MAX
              ? { openAsksOmitted: pageOpenAsks.get(a.id)!.length - PAGE_OPEN_ASKS_MAX }
              : {}),
          }
        : {}),
    })),
    questions: structuredQuestions,
    comments: structuredComments,
    decisions: structuredDecisions,
    // #172 — spread ONLY when there are suggestions to act on, so the healthy /
    // no-suggestion poll payload stays byte-for-byte (contract lock in
    // check-feedback-ledger-health.test.ts).
    ...(structuredSuggestions.length > 0 ? { suggestions: structuredSuggestions } : {}),
    rejected: freshlyRejected.map((a) => ({ id: a.id, type: a.type, title: a.title })),
    statusChanges: structuredStatusChanges,
    // #192 — spread `unansweredCarryover` ONLY when older unanswered questions
    // exist, so the healthy poll payload's top-level key set stays byte-for-byte
    // (contract lock in check-feedback-ledger-health.test.ts / the golden SHA).
    ...(structuredCarryover.length > 0 ? { unansweredCarryover: structuredCarryover } : {}),
    // #176 — spread `renderFailures` ONLY when a diagram broke, so the healthy
    // poll payload's top-level key set stays byte-for-byte (contract lock in
    // check-feedback-ledger-health.test.ts). Never carries source or a secret.
    ...(structuredRenderFailures.length > 0 ? { renderFailures: structuredRenderFailures } : {}),
    // #680 slice 3 — spread ONLY when the page file watch has news.
    ...(pageWatch.structured.length > 0 ? { pageFileWatch: pageWatch.structured } : {}),
    // #569 pilot task A — spread `workerStops` ONLY when a worker was newly
    // stopped, so the healthy payload's key set stays byte-for-byte.
    ...(workerStops.length > 0
      ? {
          workerStops: workerStops.map((w) => ({
            id: w.id,
            ...(w.agentType ? { agentType: w.agentType } : {}),
            ...(w.targetPath ? { targetPath: w.targetPath } : {}),
            concept: w.concept,
            decision: w.decision,
            at: w.at,
          })),
        }
      : {}),
    // Q3 — the three PROSE-ONLY lanes get their structured mirrors (the N1 class:
    // a client that branches on structuredContent instead of prose-parsing was
    // blind to all three). Same only-when-present spread discipline as every key
    // above, so the healthy payload is byte-for-byte unchanged:
    //   toRead        — the 📖 TO READ line (acknowledge-only drafts; these are
    //                   deliberately absent from `pendingArtifacts`),
    //   planVerdicts  — the "Plan reviews:" block,
    //   pendingDecisions — the ⏳ WAITING decision line, from the SAME computed
    //                   `pendingDec` the prose and the suggested action use.
    ...(structuredToRead.length > 0 ? { toRead: structuredToRead } : {}),
    ...(structuredPlanVerdicts.length > 0 ? { planVerdicts: structuredPlanVerdicts } : {}),
    ...(structuredPendingDecisions.length > 0 ? { pendingDecisions: structuredPendingDecisions } : {}),
    // G1 (#198b) — spread `requests` ONLY when the human has an unserved request,
    // so the healthy poll payload's top-level key set stays byte-for-byte (same
    // contract lock as renderFailures/unansweredCarryover above).
    ...(pendingRequests.length > 0
      ? {
          requests: pendingRequests.map((r) => ({
            id: r.id,
            text: r.text,
            intent: r.intent,
            // P2 — the UI-supplied provenance + scope ride the SAME only-when-present
            // spread discipline as the keys above: a plain composer request's entry
            // stays byte-identical, while a walk-me-through request carries the exact
            // file/line/artifact the explainer must be scoped (and linked) to.
            ...(r.source ? { source: r.source } : {}),
            ...(r.scope ? { scope: r.scope } : {}),
          })),
        }
      : {}),
    // H2-1 — spreads `ledgerHealth` ONLY when the global ledger is frozen;
    // spreads nothing (byte-for-byte-unchanged payload) when healthy.
    ...ledgerHealthField(),
  };

  // Q3 (dead weight) — there used to be a `parts.length === 1` special case here
  // returning `${preamble}${portNote}`. `["x"].join("\n\n") === "x"`, so it was
  // byte-identical to the fallthrough below and only existed to say so. Deleted.
  const text = (ended: boolean) => parts
    .map((part) => typeof part === "string" ? part : ended ? part.ended : part.live)
    .filter((part) => !ended || part !== "")
    .join("\n\n") + (ended ? "" : portNote);
  return {
    result: { content: [{ type: "text", text: text(false) }], structuredContent },
    endedText: () => text(true),
  };
}
