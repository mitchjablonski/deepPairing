import type { Artifact, Comment } from "@deeppairing/shared";
import { effectiveHumanResolution } from "../store/comment-resolution.js";

/** #686 P2d — a comment anchored to a line or a step of the plan (not the
 *  whole-artifact thread, a visual region or a requirement). */
function isLineOrStepTarget(target: Comment["target"]): boolean {
  return target.lineNumber != null || target.lineStart != null || target.stepIndex != null || !!target.skeletonAnchor;
}

/** Suggestion states that carry an agent response: `applied` (resolved into
 *  a version, possibly the agent's counter the human took) and `countered`
 *  (the agent proposed a different edit). `pending` and `insisted` (the human
 *  overrode the counter, so the agent owes applying it) are still open. */
const AGENT_RESPONDED_SUGGESTION_STATES = new Set(["applied", "countered"]);

function time(value: string | null | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * #686 P2d — the human line/step comments on `planId` that are still open,
 * read from the existing comment model (no new read tracking):
 *   - a root (not a reply), human-authored, anchored to a line or a step;
 *   - not a verdict note, a late follow-up or a page rule-out marker;
 *   - no agent response that still stands. A response is an agent-authored
 *     reply anywhere in the thread or the `answeredByCommentId` answer (its
 *     time, else the root's, as effectiveHumanResolution falls back), and a
 *     human reply in the thread strictly AFTER the latest response reopens
 *     it (a tie keeps the answer). A suggestion also counts as answered in a
 *     state that carries an agent response (applied / countered);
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
  const byId = new Map(comments.map((c) => [c.id, c]));
  const replies = new Map<string, Comment[]>();
  for (const c of comments) {
    if (!c.parentCommentId) continue;
    const list = replies.get(c.parentCommentId);
    if (list) list.push(c);
    else replies.set(c.parentCommentId, [c]);
  }
  const answered = (root: Comment): boolean => {
    if (root.suggestion && AGENT_RESPONDED_SUGGESTION_STATES.has(root.suggestion.state)) return true;
    const rootAt = time(root.createdAt) ?? 0;
    let agentAt: number | undefined;
    let humanAt: number | undefined;
    if (root.answeredByCommentId) {
      agentAt = time(byId.get(root.answeredByCommentId)?.createdAt) ?? rootAt;
    }
    const seen = new Set([root.id]);
    const pending = [...(replies.get(root.id) ?? [])];
    while (pending.length) {
      const reply = pending.pop()!;
      if (seen.has(reply.id) || reply.sessionId !== root.sessionId) continue;
      seen.add(reply.id);
      const at = time(reply.createdAt) ?? rootAt;
      if (reply.author === "agent") agentAt = Math.max(agentAt ?? at, at);
      else humanAt = Math.max(humanAt ?? at, at);
      for (const nested of replies.get(reply.id) ?? []) pending.push(nested);
    }
    return agentAt !== undefined && (humanAt === undefined || humanAt <= agentAt);
  };
  return comments.filter((c) =>
    c.target.artifactId === planId &&
    c.author === "human" &&
    !c.parentCommentId &&
    !c.verdictFeedback &&
    !c.followUp &&
    !c.ruleOut &&
    isLineOrStepTarget(c.target) &&
    !answered(c) &&
    !resolution(c),
  );
}
