import { COMMENT_REANCHOR_MAX, type Artifact, type Comment, type HtmlAnchor } from "@deeppairing/shared";

/**
 * #727 — why a comment can't be re-anchored (409 comment_not_reanchorable):
 *  - `reply`: only a thread's root carries the pin;
 *  - `agent_comment`: only the human's own comments are pins;
 *  - `not_anchored`: it never pointed at a spot on a page;
 *  - `rule_out`: a "Rule this out" comment names the stance's own text;
 *  - `suggestion`: suggestions have their own review and delivery state;
 *  - `resolved`: the human (effectively) resolved it;
 *  - `cap_reached`: it was already re-anchored COMMENT_REANCHOR_MAX times;
 *  - `page_closed`: the page version is closed (approved, rejected, …) with
 *    no newer version to move it onto (store check, under the lock).
 */
export type CommentNotReanchorableReason = "reply" | "agent_comment" | "not_anchored" | "rule_out" | "suggestion" | "resolved" | "cap_reached" | "page_closed";

/** The read-only refusal, or undefined when the comment may move. `resolved`
 *  is the EFFECTIVE resolution (effectiveHumanResolution), not the raw stamp. */
export function reanchorRefusal(comment: Comment, resolved: Comment["humanResolvedAt"]): CommentNotReanchorableReason | undefined {
  if (comment.parentCommentId) return "reply";
  if (comment.author !== "human") return "agent_comment";
  if (!comment.target.htmlAnchor) return "not_anchored";
  if (comment.ruleOut) return "rule_out";
  if (comment.intent === "suggestion" || comment.suggestion !== undefined) return "suggestion";
  if (resolved) return "resolved";
  if ((comment.reanchors?.length ?? 0) >= COMMENT_REANCHOR_MAX) return "cap_reached";
  return undefined;
}

export interface ReanchoredFrom {
  htmlAnchor?: HtmlAnchor;
  version?: number;
}

/**
 * #727 — the spot a re-anchored comment moved FROM by its latest re-anchor:
 * the previous re-anchor, else the original `target`. `version` comes from
 * the entry (or the original anchor), falling back to the target artifact's
 * own version. Undefined when the comment was never re-anchored.
 */
export function reanchoredFrom(comment: Comment, artifacts: readonly Pick<Artifact, "id" | "version">[]): ReanchoredFrom | undefined {
  const list = Array.isArray(comment.reanchors) ? comment.reanchors : [];
  if (list.length === 0) return undefined;
  const prev = list.length > 1 ? list[list.length - 2] : undefined;
  if (prev) return { htmlAnchor: prev.htmlAnchor, version: prev.version };
  return originalAnchor(comment, artifacts);
}

/** The comment's original anchor and the version it was made on. */
export function originalAnchor(comment: Comment, artifacts: readonly Pick<Artifact, "id" | "version">[]): ReanchoredFrom {
  const anchor = comment.target.htmlAnchor;
  const version = anchor?.version ?? artifacts.find((a) => a.id === comment.target.artifactId)?.version;
  return { ...(anchor ? { htmlAnchor: anchor } : {}), ...(version != null ? { version } : {}) };
}

/** Did the human re-anchor this comment onto page version `version` or later?
 *  A file-watch orphan entry recorded for that version is then stale. */
export function reanchoredAtOrAfter(comment: Comment | undefined, version: number): boolean {
  const list = Array.isArray(comment?.reanchors) ? comment!.reanchors! : [];
  const last = list[list.length - 1];
  return !!last && typeof last.version === "number" && last.version >= version;
}
