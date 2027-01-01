/**
 * The operator review-post surface: five offline verbs plus one GET-only
 * recovery verb. All six ship in the marketplace plugin bundle through
 * `cli/review-posts-entry.ts`, and none of them can submit a review.
 *
 * `reconcile` is the only one that touches the network. It imports the remote
 * read from `github/read-review.ts` rather than `github/post-review.ts` —
 * that boundary is what keeps `postPreparedPrReview` and the payload builder
 * out of the operator bundle while still shipping the verb, so an operator who
 * has independently identified the remote review can record that verified
 * outcome instead of being pushed toward accepting duplicate risk.
 */
import { ReviewPostJournal, reviewPostDigest } from "../store/review-post-journal.js";
import { readReviewForReconciliation } from "../github/read-review.js";
import { verifyReconciledReview } from "../github/reconcile-review-post.js";

/**
 * Shared usage text for both `claude-plugin/server/review-posts.mjs --help`
 * and `deeppairing review-posts --help`.
 */
export function reviewPostsHelpText(
  formatInvocation: (suffix: string) => string,
  options: { checksSessionDirectory?: boolean } = {},
): string {
  const { checksSessionDirectory = true } = options;
  const run = (suffix: string) => `  ${formatInvocation(suffix)}`;
  return [
    "deepPairing review-post recovery — offline operator commands.",
    "",
    "Acts on the project rooted at CLAUDE_PROJECT_DIR, else DEEPPAIRING_PROJECT_ROOT,",
    "else the current directory. Run it from the project whose review you are recovering.",
    ...(checksSessionDirectory
      ? [
          "It names that project on stderr and refuses a session id it cannot find there,",
          "rather than answering a typo with an empty list. A session whose artifacts are",
          "damaged is still reachable — only the directory has to exist.",
        ]
      : []),
    "",
    "Offline — these never open a network connection:",
    "  <session-id> [list]                     list durable operations (JSON; no tokens, no review text)",
    "  <session-id> inspect                    redacted file/claim metadata, readable even when history is not",
    "  <session-id> cancel-reserved <op-id>    fence a reserved operation that never authorized a send",
    "  <session-id> release-claim <digest> --all-writers-stopped",
    "  <session-id> acknowledge-unknown <op-id> <digest> --all-writers-stopped --accept-duplicate-risk",
    "",
    "Read-only GitHub — needs `gh` installed and authenticated:",
    "  <session-id> reconcile <op-id> <remote-review-id>",
    "                                          verify the review YOU identified on the PR and",
    "                                          record it locally. GET only; it cannot send a review",
    "                                          and cannot turn missing evidence into a retry.",
    "",
    "Examples:",
    run("s_1a2b3c"),
    run("s_1a2b3c inspect"),
    run("s_1a2b3c cancel-reserved 8c1f…"),
    run("s_1a2b3c reconcile 8c1f… 2145678"),
    "",
    "Digests come from the `operationDigest` field of `list` and the `claim.digest`",
    "field of `inspect`. Both assertion flags are your statement, not a check this",
    "can make: stop every writer (Claude Code sessions and the daemon) first.",
    "An acknowledgement records that you accept duplicate risk — it is not evidence",
    "the uncertain review was absent, and reconciling later is strictly better",
    "information: find the review on the PR first if you can.",
    "",
    "Nothing here can submit a review. `reconcile` reads the review id you give it,",
    "checks the correlation marker, destination, verdict, reviewed commit, body and",
    "every inline comment, and refuses on any mismatch — leaving the operation",
    "blocked rather than guessing.",
  ].join("\n");
}

/** Explicit operator controls; never sends a GitHub request or steals a live lock. */
export function reviewPostsCommand(projectRoot: string, args: string[]): string {
  const usage = "Usage: review-posts <session-id> [list | inspect | cancel-reserved <operation-id> | release-claim <digest> --all-writers-stopped | acknowledge-unknown <operation-id> <digest> --all-writers-stopped --accept-duplicate-risk]";
  const [sessionId, action = "list", operationId, ...extra] = args;
  if (!sessionId || sessionId.startsWith("-")) throw new Error(usage);
  const journal = new ReviewPostJournal(projectRoot, sessionId);
  if (action === "release-claim") {
    if (!operationId || extra.length !== 1 || extra[0] !== "--all-writers-stopped") throw new Error(usage);
    journal.releaseClaim(operationId, true);
    return "Released only the inspected claim after your all-writers-stopped assertion. Journal/history unchanged; inspect unresolved operations before restarting writers.";
  }
  if (action === "acknowledge-unknown") {
    if (!operationId || extra.length !== 3 || extra[1] !== "--all-writers-stopped" || extra[2] !== "--accept-duplicate-risk") throw new Error(usage);
    journal.acknowledgeUnknown(operationId, extra[0]!, true, true);
    return `Recorded operator acknowledgement for ${operationId}; this does NOT prove the review was absent. History is preserved. No review was sent. A new attempt requires explicit human repost authorization and current verdict/SHA checks.`;
  }
  if (extra.length || !["list", "inspect", "cancel-reserved"].includes(action) ||
      (["list", "inspect"].includes(action) && operationId !== undefined) || (action === "cancel-reserved" && !operationId)) throw new Error(usage);
  if (action === "inspect") return JSON.stringify(journal.inspect(), null, 2);
  if (action === "cancel-reserved") {
    journal.cancelReserved(operationId!);
    return `Cancelled reserved operation ${operationId}. Its original caller can no longer begin a send. Re-check human authorization before a new post.`;
  }
  let operations;
  try { operations = journal.list(); journal.readLegacyHistory(); }
  catch { return JSON.stringify({ blocked: true, inspection: journal.inspect() }, null, 2); }
  // Do not print fencing-token digests, raw review text, or auth fingerprints.
  return JSON.stringify(operations.map(op => ({
    id: op.id, target: op.identity.target, event: op.identity.event,
    reviewedHeadSha: op.identity.reviewedHeadSha, state: op.state,
    createdAt: op.createdAt, updatedAt: op.updatedAt,
    operationDigest: reviewPostDigest(op),
    ...(op.operatorAcknowledgement ? { operatorAcknowledgement: op.operatorAcknowledgement } : {}),
    ...(op.unsentRelease ? { unsentRelease: op.unsentRelease } : {}),
    ...(op.result ? { result: op.result } : {}),
  })), null, 2);
}

/** This explicit recovery command performs GETs only, followed by a local
 * journal commit. It cannot turn a missing or mismatched review into a retry. */
export async function reconcileReviewPostCommand(projectRoot: string, args: string[]): Promise<string> {
  const [sessionId, action, operationId, rawReviewId, ...extra] = args;
  if (!sessionId || action !== "reconcile" || !operationId || !rawReviewId || extra.length || !/^[1-9][0-9]*$/.test(rawReviewId)) {
    throw new Error("Usage: review-posts <session-id> reconcile <operation-id> <remote-review-id>");
  }
  const reviewId = Number(rawReviewId);
  if (!Number.isSafeInteger(reviewId)) throw new Error("Invalid remote review ID");
  const journal = new ReviewPostJournal(projectRoot, sessionId);
  const operation = journal.list().find(op => op.id === operationId);
  if (!operation || !["sending", "unknown", "abandoned", "succeeded"].includes(operation.state)) {
    throw new Error("No matching possibly sent operation to reconcile");
  }
  const remote = await readReviewForReconciliation(operation.identity.target, reviewId);
  const result = verifyReconciledReview(operation, remote.review, remote.comments);
  if (result.id !== reviewId) throw new Error("Remote response did not identify the selected review");
  journal.reconcileSucceeded(operationId, operation.identity, result);
  return `Recorded verified review ${result.htmlUrl} for operation ${operationId}. No review was posted by recovery.`;
}
