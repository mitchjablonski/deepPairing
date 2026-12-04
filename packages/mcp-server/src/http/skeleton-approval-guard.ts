import type { Artifact, Comment } from "@deeppairing/shared";
import { effectiveHumanResolution } from "../store/comment-resolution.js";

/** #686 P2d — a comment anchored to a line or a step of the plan (not the
 *  whole-artifact thread, a visual region or a requirement). */
function isLineOrStepTarget(target: Comment["target"]): boolean {
  return target.lineNumber != null || target.lineStart != null || target.stepIndex != null || !!target.skeletonAnchor;
}

/**
 * #686 P2d — the human line/step comments on `planId` that are still open,
 * read from the existing comment model (no new read tracking):
 *   - a root (not a reply), human-authored, anchored to a line or a step;
 *   - not a verdict note, a late follow-up or a page rule-out marker;
 *   - no agent reply: no `answeredByCommentId` (answer_question / reply link)
 *     and no agent-authored direct reply in its thread; a suggestion counts
 *     as answered once it left `pending` (applied / countered / insisted);
 *   - not resolved by the human (`humanResolvedAt`, through the same
 *     effective-resolution rule check_feedback uses, so a later human reply
 *     reopens it).
 */
export function openLineComments(
  planId: string,
  comments: readonly Comment[],
  artifacts: readonly Pick<Artifact, "id" | "createdAt">[],
): Comment[] {
  const resolution = effectiveHumanResolution(comments, artifacts);
  const agentReplied = new Set(
    comments.filter((c) => c.author === "agent" && c.parentCommentId).map((c) => c.parentCommentId as string),
  );
  return comments.filter((c) =>
    c.target.artifactId === planId &&
    c.author === "human" &&
    !c.parentCommentId &&
    !c.verdictFeedback &&
    !c.followUp &&
    !c.ruleOut &&
    isLineOrStepTarget(c.target) &&
    !c.answeredByCommentId &&
    !agentReplied.has(c.id) &&
    !(c.suggestion && c.suggestion.state !== "pending") &&
    !resolution(c),
  );
}
