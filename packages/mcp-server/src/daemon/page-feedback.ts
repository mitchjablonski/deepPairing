import { effectivePageAnchor, isClosedArtifactStatus, readFileWatch, type Artifact, type Comment, type FileWatchNoticeRef, type HtmlAnchor, type PageFileWatchRefused } from "@deeppairing/shared";
import { reanchoredFrom, type ReanchoredFrom } from "../store/comment-reanchor.js";
import type { FileStore } from "../store/file-store.js";
import { effectiveHumanResolution } from "../store/comment-resolution.js";
import { formatRefusedWatchLine } from "../mcp/tools/page-watch-feedback.js";
import { findPageSuccessor } from "./page-successor.js";

export const MAX_COMMENTS = 50;
export const MAX_RESPONSE_BYTES = 64 * 1024;
const MAX_REFUSED_SUMMARY_TITLE_CHARS = 200;

function pageMetadata({ id, version, status }: Artifact) {
  return { id, version, status };
}

type PageFeedbackNote = Pick<Comment, "id" | "content" | "intent" | "parentCommentId" | "followUp" | "ruleOut" | "humanResolvedAt">;
type PageFeedbackComment = PageFeedbackNote & { htmlAnchor: HtmlAnchor; reanchoredFrom?: ReanchoredFrom };

function noteFeedback(comment: Comment, humanResolvedAt: Comment["humanResolvedAt"]): PageFeedbackNote {
  const { id, content, intent, parentCommentId, followUp, ruleOut } = comment;
  return {
    id, content, parentCommentId,
    ...(intent !== undefined && { intent }),
    ...(followUp !== undefined && { followUp }),
    ...(ruleOut !== undefined && { ruleOut }),
    // #714 — the human resolved it themselves (page review queue); present
    // only while resolved, so other entries are unchanged.
    ...(humanResolvedAt ? { humanResolvedAt } : {}),
  };
}

interface PageFeedbackVerdict {
  status: "approved" | "revised" | "rejected";
  at: string;
  commentId?: string;
  reason?: string;
  reasonTruncated?: true;
}

export interface PageFeedbackFileWatchRefused {
  at: string;
  sourcePath: string;
  cause: PageFileWatchRefused["cause"];
  message: string;
  messageTruncated?: true;
  concept?: string;
  summary: string;
}

export interface StandalonePageFeedbackRead {
  sessionId: string;
  artifact: ReturnType<typeof pageMetadata>;
  successor?: ReturnType<typeof pageMetadata>;
  verdict?: PageFeedbackVerdict;
  fileWatchRefused?: PageFeedbackFileWatchRefused;
  notes: PageFeedbackNote[];
  omittedNotes: number;
  comments: PageFeedbackComment[];
  omittedComments: number;
  waitStatus?: PageFeedbackWaitStatus;
  companionSeen?: boolean;
}

export type PageFeedbackWaitStatus = "feedback_available" | "timed_out" | "companion_disconnected" | "session_ended";
export type PageFeedbackSource = Pick<FileStore, "getSessionId" | "getArtifacts" | "getComments">;

function isPendingPageComment(comment: Comment, sessionId: string, artifactId: string): boolean {
  return comment.sessionId === sessionId && comment.author === "human" && !comment.acknowledged &&
    effectivePageAnchor(comment).artifactId === artifactId;
}

function latestPageVerdict(page: Artifact) {
  return page.statusHistory?.slice().reverse().find((entry) =>
    entry.status === "revised" || entry.status === "rejected" || entry.status === "approved" ||
    (entry.status === "obsolete" && "reason" in entry && entry.reason === "ui_dismiss_obsolete"));
}

function boundVerdictComment(store: PageFeedbackSource, artifactId: string, commentId: string | undefined) {
  if (!commentId) return;
  const matches = store.getComments().filter((comment) => comment.id === commentId);
  const comment = matches.length === 1 ? matches[0] : undefined;
  if (comment?.verdictFeedback === true && comment.sessionId === store.getSessionId() &&
    comment.target.artifactId === artifactId && comment.author === "human" &&
    !comment.target.htmlAnchor && (comment.intent === undefined || comment.intent === "comment") &&
    !comment.suggestion && !comment.ruleOut && comment.parentCommentId === null) return comment;
}

function undeliveredRefusedWatch(
  page: Artifact,
  successor: Artifact | undefined,
): { ref: FileWatchNoticeRef; refused?: PageFileWatchRefused } | undefined {
  const refused = readFileWatch(page.fileWatch).refused;
  if (!refused || refused.delivered) return undefined;
  const ref: FileWatchNoticeRef = { artifactId: page.id, refusedAt: refused.at, refusedDigest: refused.digest };
  // Mirror check_feedback (P3-5a): a refusal on a closed or superseded version
  // is consumed without reporting, because the saved version is no longer open.
  const reportable = !isClosedArtifactStatus(page.status) && !successor;
  return { ref, ...(reportable ? { refused } : {}) };
}

/** Passive availability uses the same unread human lane as the payload,
 * including human resolve/reopen notices and replies answering agent asks, plus
 * undelivered refused watched saves on open versions.
 * Agent messages and automatic status advances cannot complete this wait. */
export function hasPageFeedback(store: PageFeedbackSource, artifactId: string): boolean {
  const sessionId = store.getSessionId();
  const artifacts = store.getArtifacts();
  const page = artifacts.find((a) => a.id === artifactId && a.type === "page" && a.sessionId === sessionId);
  if (!page) return false;
  if (undeliveredRefusedWatch(page, findPageSuccessor(page, artifacts))?.refused !== undefined) return true;
  const entry = latestPageVerdict(page);
  // Older approvals did not distinguish manual clicks from countdowns;
  // keep their status readable without treating it as human-only evidence.
  if (entry && !("automatic" in entry && entry.automatic === true) && "reason" in entry && (
    (entry.status === "approved" && entry.reason === "ui_approve_button" && "automatic" in entry && entry.automatic === false) ||
    (entry.status === "revised" && entry.reason === "ui_revise_button") ||
    (entry.status === "rejected" && entry.reason === "ui_reject_button")) &&
    (!entry.feedbackCommentId || boundVerdictComment(store, artifactId, entry.feedbackCommentId))) return true;
  return store.getComments().some((comment) => isPendingPageComment(comment, sessionId, artifactId));
}

function bytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value));
}

function wholeEnd(text: string, end: number): number {
  return end > 0 && /[\uD800-\uDBFF]/.test(text[end - 1]!) && /[\uDC00-\uDFFF]/.test(text[end] ?? "") ? end - 1 : end;
}

/** Find the longest prefix that fits after JSON escaping, keeping surrogate pairs whole. */
function fitVerdictReason(result: StandalonePageFeedbackRead, verdict: PageFeedbackVerdict, reason: string): void {
  verdict.reason = reason;
  if (bytes(result) <= MAX_RESPONSE_BYTES) return;
  verdict.reasonTruncated = true;
  let low = 0;
  let high = Math.min(reason.length, MAX_RESPONSE_BYTES);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    verdict.reason = reason.slice(0, wholeEnd(reason, mid));
    if (bytes(result) <= MAX_RESPONSE_BYTES) low = mid;
    else high = mid - 1;
  }
  verdict.reason = reason.slice(0, wholeEnd(reason, low));
  if (bytes(result) > MAX_RESPONSE_BYTES) delete verdict.reason;
}

function clipSurrogateSafe(text: string, maxUnits: number): string {
  if (text.length <= maxUnits) return text;
  if (maxUnits <= 0) return "";
  return `${text.slice(0, wholeEnd(text, Math.max(0, maxUnits - 1)))}…`;
}

function fitSummaryFallback(result: StandalonePageFeedbackRead, refusedOut: PageFeedbackFileWatchRefused, rawSummary: string): void {
  let low = 0;
  let high = Math.min(rawSummary.length, MAX_RESPONSE_BYTES);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    refusedOut.summary = rawSummary.slice(0, wholeEnd(rawSummary, mid));
    if (bytes(result) <= MAX_RESPONSE_BYTES) low = mid;
    else high = mid - 1;
  }
  refusedOut.summary = rawSummary.slice(0, wholeEnd(rawSummary, low));
}

/** Bound the serialized refusal message and summary (including long page titles) within MAX_RESPONSE_BYTES. */
function fitRefusedNotice(
  result: StandalonePageFeedbackRead,
  refusedOut: PageFeedbackFileWatchRefused,
  page: Artifact,
  refused: PageFileWatchRefused,
  ended: boolean,
): void {
  refusedOut.message = refused.message;
  refusedOut.summary = formatRefusedWatchLine(page, refused, ended);
  if (bytes(result) <= MAX_RESPONSE_BYTES) return;

  const summaryPage = page.title.length > MAX_REFUSED_SUMMARY_TITLE_CHARS
    ? { ...page, title: clipSurrogateSafe(page.title, MAX_REFUSED_SUMMARY_TITLE_CHARS) }
    : page;
  refusedOut.summary = formatRefusedWatchLine(summaryPage, refused, ended);
  if (bytes(result) <= MAX_RESPONSE_BYTES) return;

  refusedOut.messageTruncated = true;
  const emptySummary = formatRefusedWatchLine(summaryPage, { ...refused, message: "" }, ended);
  refusedOut.message = "";
  refusedOut.summary = emptySummary;
  if (bytes(result) > MAX_RESPONSE_BYTES) {
    if (refused.message.length === 0) delete refusedOut.messageTruncated;
    fitSummaryFallback(result, refusedOut, emptySummary);
    if (bytes(result) > MAX_RESPONSE_BYTES) delete refusedOut.messageTruncated;
    return;
  }

  let low = 0;
  let high = Math.min(refused.message.length, MAX_RESPONSE_BYTES);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const prefix = refused.message.slice(0, wholeEnd(refused.message, mid));
    refusedOut.message = prefix;
    refusedOut.summary = formatRefusedWatchLine(summaryPage, { ...refused, message: prefix }, ended);
    if (bytes(result) <= MAX_RESPONSE_BYTES) low = mid;
    else high = mid - 1;
  }
  const prefix = refused.message.slice(0, wholeEnd(refused.message, low));
  refusedOut.message = prefix;
  refusedOut.summary = formatRefusedWatchLine(summaryPage, { ...refused, message: prefix }, ended);
  if (bytes(result) > MAX_RESPONSE_BYTES) delete refusedOut.messageTruncated;
}

export function readPageFeedbackWithNotices(
  store: PageFeedbackSource,
  artifactId: string,
  wait?: { waitStatus: PageFeedbackWaitStatus; companionSeen: boolean },
  opts?: { ended?: boolean },
): { result: StandalonePageFeedbackRead | "metadata_too_large" | undefined; fileWatchRef?: FileWatchNoticeRef } {
  const sessionId = store.getSessionId();
  const artifacts = store.getArtifacts();
  const page = artifacts.find((a) => a.id === artifactId && a.type === "page" && a.sessionId === sessionId);
  if (!page) return { result: undefined };

  const ended = opts?.ended === true;
  const successor = findPageSuccessor(page, artifacts);
  const undelivered = undeliveredRefusedWatch(page, successor);
  const fileWatchRefused: PageFeedbackFileWatchRefused | undefined = undelivered?.refused
    ? {
        at: undelivered.refused.at,
        sourcePath: undelivered.refused.sourcePath,
        cause: undelivered.refused.cause,
        message: "",
        ...(undelivered.refused.concept ? { concept: undelivered.refused.concept } : {}),
        summary: "",
      }
    : undefined;
  const event = latestPageVerdict(page);
  const reasonComment = boundVerdictComment(store, artifactId, event?.feedbackCommentId);
  const complete = !wait || !event?.feedbackCommentId || !!reasonComment;
  const verdict: PageFeedbackVerdict | undefined = complete && event && !("automatic" in event && event.automatic === true) &&
    ((wait && event.status === "approved" && "automatic" in event && event.automatic === false) || event.status === "revised" || event.status === "rejected")
    ? { status: event.status, at: event.at }
    : undefined;

  const comments = store.getComments();
  const pending = comments.filter((comment) =>
    isPendingPageComment(comment, sessionId, artifactId) && comment.id !== reasonComment?.id);
  const effectiveResolution = effectiveHumanResolution(comments, artifacts);
  pending.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
  const anchoredCount = pending.filter((comment) => effectivePageAnchor(comment).htmlAnchor).length;
  const result: StandalonePageFeedbackRead = {
    sessionId,
    artifact: pageMetadata(page),
    ...(successor && { successor: pageMetadata(successor) }),
    ...(verdict && { verdict }),
    ...(fileWatchRefused && { fileWatchRefused }),
    notes: [],
    omittedNotes: pending.length - anchoredCount,
    comments: [],
    omittedComments: anchoredCount,
    ...wait,
  };
  // Reserve the envelope, refusal, and verdict before either lane. Omission
  // counts only shrink, so this accounting stays conservative for every result.
  if (bytes(result) > MAX_RESPONSE_BYTES) return { result: "metadata_too_large" };
  if (fileWatchRefused && undelivered?.refused) {
    fitRefusedNotice(result, fileWatchRefused, page, undelivered.refused, ended);
  }
  if (verdict && reasonComment) {
    verdict.commentId = reasonComment.id;
    if (bytes(result) > MAX_RESPONSE_BYTES) delete verdict.commentId;
    fitVerdictReason(result, verdict, reasonComment.content);
    if (bytes(result) > MAX_RESPONSE_BYTES) delete verdict.reasonTruncated;
  }
  let responseBytes = bytes(result);
  let items = verdict ? 1 : 0;
  for (const comment of pending) {
    if (items === MAX_COMMENTS) break;
    if (comment.content.length > MAX_RESPONSE_BYTES - responseBytes) continue;
    const anchor = effectivePageAnchor(comment).htmlAnchor;
    const feedback = noteFeedback(comment, effectiveResolution(comment));
    const from = anchor ? reanchoredFrom(comment, artifacts) : undefined;
    const anchored = anchor && { ...feedback, htmlAnchor: anchor, ...(from && { reanchoredFrom: from }) };
    const lane = anchored ? result.comments : result.notes;
    const item = anchored || feedback;
    const added = bytes(item) + (lane.length ? 1 : 0);
    if (responseBytes + added > MAX_RESPONSE_BYTES) continue;
    if (anchored) result.comments.push(anchored);
    else result.notes.push(feedback);
    items++;
    responseBytes += added;
  }
  result.omittedNotes -= result.notes.length;
  result.omittedComments -= result.comments.length;
  return { result, ...(undelivered?.ref ? { fileWatchRef: undelivered.ref } : {}) };
}

export function readPageFeedback(
  store: PageFeedbackSource,
  artifactId: string,
  wait?: { waitStatus: PageFeedbackWaitStatus; companionSeen: boolean },
  opts?: { ended?: boolean },
): StandalonePageFeedbackRead | "metadata_too_large" | undefined {
  return readPageFeedbackWithNotices(store, artifactId, wait, opts).result;
}
