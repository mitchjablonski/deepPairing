import path from "node:path";
import { z } from "zod";
import type { Comment } from "@deeppairing/shared";
import { ArtifactSchema, CommentSchema, effectivePageAnchor } from "@deeppairing/shared";
import { writeJsonAtomic } from "../store/atomic-write.js";
import { withFileLock } from "../store/file-lock.js";
import { withSessionFlushLock } from "../store/session-records.js";
import type { FileStore } from "../store/file-store.js";
import type { ToolResult, BroadcastFn } from "../mcp/tools/types.js";
import { formatProseStyleWarnings } from "../mcp/tool-helpers.js";
import { ERROR_CODES } from "../error-codes.js";
import { operationDigest, readRegularJsonFile, readSessionRecord, receiptDigestSchema, standaloneOperationConflict,
  standaloneOperationKey, type StandaloneCloseoutSnapshot, type StandaloneReplaySnapshot } from "./standalone-receipts.js";

export const standaloneReplyInputSchema = z.object({
  artifactId: z.string().trim().min(1).max(128), commentId: z.string().trim().min(1).max(128),
  answer: z.string().trim().min(1).max(4096),
}).strict();
type ReplyInput = z.infer<typeof standaloneReplyInputSchema>;
const receiptSchema = z.object({ version: z.literal(1), fingerprint: receiptDigestSchema,
  artifactId: z.string().min(1), commentId: z.string().min(1), parentDigest: receiptDigestSchema,
  replyDigest: receiptDigestSchema, reanchorCount: z.number().int().nonnegative(),
  anchorDigest: receiptDigestSchema, committed: z.literal(true).optional() }).strict();
type Receipt = z.infer<typeof receiptSchema>;
const parentDigest = (parent: Record<string, unknown> | Comment) => operationDigest([
  parent.id, parent.sessionId, parent.target, parent.parentCommentId, parent.author, parent.content, parent.createdAt, parent.intent,
]);
const replyDigest = (reply: Record<string, unknown> | Comment) => operationDigest([
  reply.id, reply.sessionId, reply.target, reply.parentCommentId, reply.author, reply.content, reply.createdAt,
]);
const directory = (root: string, sessionId: string) => path.join(root, ".deeppairing", "sessions", sessionId);
const receiptPath = (root: string, sessionId: string, operationId: string) => path.join(directory(root, sessionId), `reply-comment-${operationId}.json`);
const replyId = (root: string, sessionId: string, operationId: string) => `cmt_${standaloneOperationKey(root, sessionId, "reply_comment", operationId)}`;
const save = (file: string, receipt: Receipt) => writeJsonAtomic(file, receipt, 2, { mode: 0o600 });

function verify(root: string, sessionId: string, operationId: string, receipt: Receipt,
  record: (file: string, key: string, id: string) => Record<string, unknown> | undefined,
  commentPosition: (id: string) => number | undefined): Record<string, unknown> | undefined {
  const reply = record("comments.json", "id", replyId(root, sessionId, operationId));
  if (!reply) {
    if (receipt.committed) throw new Error("Standalone reply is missing its durable answer.");
    return;
  }
  const parent = record("comments.json", "id", receipt.commentId);
  const page = ArtifactSchema.safeParse(record("artifacts.json", "id", receipt.artifactId));
  const parsedParent = CommentSchema.safeParse(parent);
  if (!page.success || page.data.type !== "page" || page.data.sessionId !== sessionId ||
    !parsedParent.success || !CommentSchema.safeParse(reply).success || !parent ||
    parent.sessionId !== sessionId || parent.author !== "human" || parentDigest(parent) !== receipt.parentDigest ||
    reply.sessionId !== sessionId || reply.author !== "agent" || reply.parentCommentId !== receipt.commentId ||
    replyDigest(reply) !== receipt.replyDigest || operationDigest(reply.target) !== operationDigest(parent.target) ||
    typeof reply.content !== "string" || operationDigest({ artifactId: receipt.artifactId, commentId: receipt.commentId, answer: reply.content }) !== receipt.fingerprint) {
    throw new Error("Standalone reply does not match its durable receipt.");
  }
  const history = parsedParent.data.reanchors ?? [];
  const historicalAnchor = effectivePageAnchor({ ...parsedParent.data, reanchors: history.slice(0, receipt.reanchorCount) });
  if (history.length < receipt.reanchorCount || historicalAnchor.artifactId !== receipt.artifactId ||
    operationDigest(historicalAnchor) !== receipt.anchorDigest) throw new Error("Standalone reply's effective page proof changed.");
  const linked = typeof parent.answeredByCommentId === "string"
    ? record("comments.json", "id", parent.answeredByCommentId) : undefined;
  // FileStore appends replies under the flush lock in the same atomic write
  // that changes the parent link. Merges preserve existing disk positions.
  // Wall-clock timestamps are display data and may move backwards.
  const replyIndex = commentPosition(String(reply.id));
  const linkedIndex = commentPosition(String(linked?.id));
  if (!linked || !CommentSchema.safeParse(linked).success || linked.author !== "agent" || linked.sessionId !== sessionId ||
    linked.parentCommentId !== parent.id || operationDigest(linked.target) !== operationDigest(parent.target) ||
    replyIndex === undefined || linkedIndex === undefined || linkedIndex < replyIndex) {
    throw new Error("Standalone reply is missing its atomic answered link or a valid newer answer.");
  }
  // The atomic comments write committed reply + link + exact delivery together.
  // Later replies, moves and reopen notices own their newer mutable state.
  return reply;
}

function result(sessionId: string, operationId: string, receipt: Receipt, reply: Record<string, unknown>, replayed: boolean): ToolResult {
  const proseStyleWarnings = formatProseStyleWarnings("answer", String(reply.content));
  return { content: [{ type: "text", text: `Answered ${receipt.commentId}.${proseStyleWarnings}` }],
    structuredContent: { requestId: operationId, sessionId, artifactId: receipt.artifactId, commentId: receipt.commentId,
      replyCommentId: reply.id, ...(proseStyleWarnings ? { proseStyleWarnings: proseStyleWarnings.trim() } : {}),
      ...(replayed ? { replayed: true } : {}) } };
}

export function replayEndedStandaloneReply(root: string, sessionId: string, operationId: string, input: ReplyInput,
  readSnapshot: () => StandaloneReplaySnapshot): ToolResult | null {
  const raw = readRegularJsonFile(receiptPath(root, sessionId, operationId));
  if (raw === undefined) return null;
  const receipt = receiptSchema.parse(raw);
  if (receipt.fingerprint !== operationDigest(input)) return standaloneOperationConflict("reply input");
  if (!receipt.committed) return null;
  const snapshot = readSnapshot();
  const reply = verify(root, sessionId, operationId, receipt, snapshot.record, snapshot.commentPosition);
  const page = snapshot.artifact(receipt.artifactId);
  if (page?.type !== "page" || page.sessionId !== sessionId || !reply) throw new Error("Standalone reply page is missing.");
  return result(sessionId, operationId, receipt, reply, true);
}

export function replyStandaloneComment(root: string, store: FileStore, operationId: string, input: ReplyInput,
  broadcast: BroadcastFn): ToolResult {
  const sessionId = store.getSessionId();
  const file = receiptPath(root, sessionId, operationId);
  const announce = (reply: Record<string, unknown>) => {
    const parent = store.getComment(input.commentId);
    broadcast({ type: "comment_added", comment: reply as unknown as Comment });
    if (parent) broadcast({ type: "comment_updated", comment: parent });
    if (parent?.intent === "question") broadcast({ type: "question_answered", questionId: parent.id,
      answerId: String(reply.id), artifactId: parent.target.artifactId, answerExcerpt: String(reply.content).slice(0, 120) });
  };
  return withFileLock(path.join(directory(root, sessionId), ".standalone-reply.lock"), () => {
    const fingerprint = operationDigest(input);
    const raw = readRegularJsonFile(file);
    if (raw !== undefined) {
      const receipt = receiptSchema.parse(raw);
      if (receipt.fingerprint !== fingerprint) return standaloneOperationConflict("reply input");
      const reply = withSessionFlushLock(path.join(directory(root, sessionId), ".flush.lock"), () => {
        const comments = z.array(z.record(z.string(), z.unknown())).parse(
          readRegularJsonFile(path.join(directory(root, sessionId), "comments.json")) ?? []);
        const byId = new Map<string, { record: Record<string, unknown>; position: number }>();
        for (const [position, comment] of comments.entries()) {
          const id = z.string().min(1).parse(comment.id);
          if (byId.has(id)) throw new Error("Standalone review history has conflicting records.");
          byId.set(id, { record: comment, position });
        }
        return verify(root, sessionId, operationId, receipt, (name, key, id) => name === "comments.json"
          ? byId.get(id)?.record
          : readSessionRecord(directory(root, sessionId), name, key, id), (id) => byId.get(id)?.position);
      });
      if (reply) {
        if (!receipt.committed) {
          save(file, { ...receipt, committed: true });
          announce(reply);
        }
        return result(sessionId, operationId, receipt, reply, true);
      }
    }
    let prepared!: Receipt;
    try {
      const reply = store.replyStandaloneComment({ ...input, replyCommentId: replyId(root, sessionId, operationId) }, (parent, reply) => {
        prepared = { version: 1, fingerprint, artifactId: input.artifactId, commentId: input.commentId,
          parentDigest: parentDigest(parent), replyDigest: replyDigest(reply), reanchorCount: parent.reanchors?.length ?? 0,
          anchorDigest: operationDigest(effectivePageAnchor(parent)) };
        save(file, prepared);
      });
      save(file, { ...prepared, committed: true });
      announce({ ...reply });
      return result(sessionId, operationId, prepared, { ...reply }, false);
    } catch (error) {
      if (error instanceof Error && "code" in error && [ERROR_CODES.validation_error, ERROR_CODES.suggestion_reply_unsupported].includes(error.code as typeof ERROR_CODES.validation_error)) {
        return { isError: true, content: [{ type: "text", text: error.message }], structuredContent: { code: error.code } };
      }
      throw error;
    }
  });
}

export function planStandaloneReplyRecovery(root: string, store: FileStore, operationId: string,
  snapshot: StandaloneCloseoutSnapshot): (() => void) | undefined {
  const file = receiptPath(root, store.getSessionId(), operationId);
  const receipt = receiptSchema.parse(readRegularJsonFile(file));
  const reply = verify(root, store.getSessionId(), operationId, receipt, snapshot.record, snapshot.commentPosition);
  const page = snapshot.artifact(receipt.artifactId);
  if (page?.type !== "page" || page.sessionId !== store.getSessionId()) throw new Error("Standalone reply page is missing.");
  if (reply && !receipt.committed) return () => save(file, { ...receipt, committed: true });
}
