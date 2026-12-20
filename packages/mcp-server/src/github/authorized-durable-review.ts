import { readFindingVerdict } from "@deeppairing/shared";
import { authorizeReviewPost, type AuthorizableSession } from "./review-authorization.js";
import { bindReviewPayloadToPreparedTarget, type PreparedPrReviewTarget } from "./post-review.js";
import { canonicalReviewTarget, reviewPostDigest, type ReviewPostIdentity } from "../store/review-post-journal.js";

function stableFindingVotes(state: AuthorizableSession) {
  return (state.findingVerdicts ?? []).flatMap((comment) => {
    const verdict = readFindingVerdict(comment);
    if (!verdict) return [];
    return [{
      id: comment.id,
      sessionId: comment.sessionId,
      artifactId: comment.target.artifactId,
      findingIndex: comment.target.findingIndex,
      createdAt: comment.createdAt,
      findingTriageVersion: comment.findingTriageVersion,
      verdict,
    }];
  }).sort((a, b) => a.id.localeCompare(b.id));
}

/** Rebuild the payload and permission fingerprint from one fresh local snapshot.
 * No remote reads here: head preparation precedes every final local gate. */
export function authorizeDurableReview(
  state: AuthorizableSession,
  options: { event?: unknown; repost: boolean },
  prepared: PreparedPrReviewTarget,
) {
  const target = canonicalReviewTarget(prepared.target);
  if (!target) throw new Error("Prepared review destination is not a canonical GitHub PR");
  const auth = authorizeReviewPost(state, { event: options.event, repost: options.repost, pr: target });
  if (!auth.ok) throw new Error(auth.reason);
  const payload = bindReviewPayloadToPreparedTarget(auth.payload, auth.reviewedHeadSha, prepared);
  const identity: ReviewPostIdentity = {
    target, event: auth.event,
    ...(auth.reviewedHeadSha ? { reviewedHeadSha: auth.reviewedHeadSha } : {}),
    payloadDigest: reviewPostDigest(payload),
    // Detect late changes to the verdicts independently of the payload's
    // text. Background acknowledgments are delivery state, not verdicts.
    authorizationDigest: reviewPostDigest({
      sessionId: state.sessionId, artifacts: state.artifacts, findingVerdicts: stableFindingVotes(state),
    }),
  };
  return { payload, identity, omittedFindings: auth.omittedFindings, revisionRequestedFindings: auth.revisionRequestedFindings };
}
