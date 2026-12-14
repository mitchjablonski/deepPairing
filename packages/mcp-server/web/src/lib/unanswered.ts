/**
 * #192 — the unanswered-question rule lives in @deeppairing/shared so the SERVER
 * (check_feedback carryover, first-call hint, daemon/context-bank counts) and
 * every UI surface use the exact same definition. This module is the web import
 * path.
 *
 * #430 PR 1c — the shared rule is PER QUESTION (see shared/src/unanswered.ts): a
 * human question is answered only by `answeredByCommentId` or an agent reply
 * after it in its thread, and cleared by `humanResolvedAt`. Counts are counts of
 * QUESTIONS; `threadHasOpenQuestion` is the one, explicitly thread-level, view.
 */
import { collectUnansweredQuestions, type Comment } from "@deeppairing/shared";
import { sessionCommentsFor } from "./threading";
export { countUnansweredQuestions, threadHasOpenQuestion, openQuestionsInThread } from "@deeppairing/shared";

/** Ids of the questions still OPEN across `comments` (pass the whole thread set,
 *  not a pre-filtered slice, so replies are seen) — AskTrigger, the receipt,
 *  LineComments and OpenQuestionSection read this. */
export function unansweredQuestionIds(comments: Comment[]): Set<string> {
  return new Set(collectUnansweredQuestions(comments).map((q) => q.question.id));
}

/** Open questions, oldest first across workers. Follow replies across versions
 *  within a worker, keeping general messages separate from artifact threads. */
export function unansweredConversationQuestions(
  commentsByArtifact: Record<string, Comment[]>,
  sessionThreadOwner: string | null,
): Comment[] {
  const artifactCommentsBySession = new Map<string, Comment[]>();
  for (const [artifactId, comments] of Object.entries(commentsByArtifact)) {
    if (artifactId === "__session__") continue;
    for (const comment of comments) {
      const owned = artifactCommentsBySession.get(comment.sessionId) ?? [];
      owned.push(comment);
      artifactCommentsBySession.set(comment.sessionId, owned);
    }
  }
  const sessionMessages = sessionCommentsFor(commentsByArtifact.__session__ ?? [], sessionThreadOwner);
  return [...artifactCommentsBySession.values(), sessionMessages].flatMap((comments) =>
    collectUnansweredQuestions(comments).map(({ question }) => question),
  ).sort((a, b) => (a.createdAt ?? "").localeCompare(b.createdAt ?? ""));
}
