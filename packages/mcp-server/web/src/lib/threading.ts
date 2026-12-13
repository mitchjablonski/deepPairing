/**
 * #192 — thread grouping now lives in @deeppairing/shared so the SERVER reuses
 * the exact same definition (the unanswered-question queue). This module stays
 * as the web import path so every ConversationRail/TurnIndicator/etc. import is
 * unchanged; the implementation is shared.
 */
import type { Comment } from "@deeppairing/shared";
export { threadRootId, buildThreads, type Thread } from "@deeppairing/shared";

/** Session-level messages share a target ID. Only show history for the chosen session. */
export function sessionCommentsFor(comments: Comment[], sessionId: string | null): Comment[] {
  if (sessionId === null) return [];
  // Without an owner, a message cannot be attributed to the current session.
  return comments.filter((comment) => comment.sessionId === sessionId);
}
