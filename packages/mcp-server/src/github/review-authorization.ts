/**
 * Q6 (#232) B1 — the AUTHORIZATION gate for posting a review into someone
 * else's GitHub repository.
 *
 * The adversarial review of the first Q6 cut found the sharpest problem in the
 * batch: `post_pr_review` would happily post findings the human had never
 * looked at, and a bare `APPROVE` would post a real approving review on a
 * colleague's PR — with NOTHING gating either except a sentence of prose in
 * review-pr.md telling the agent to wait for the human's word. That was proved
 * inadequate by mutation: strip the sentence, hoist the post step above the
 * discussion phase, and the guidance tests still passed 14/14. Prose is not a
 * gate. An agent that skips a step — or anyone who edits the command file —
 * walks straight through it.
 *
 * So the gate moved into code, and the authority is the one thing the agent
 * cannot forge: THE HUMAN'S RECORDED VERDICT IN THE SESSION STORE. Approving an
 * artifact in the companion UI is a deliberate human act that writes
 * `status: "approved"`. Nothing else counts as permission to write into another
 * person's repository.
 *
 * WHY THIS IS A MODULE AND NOT A CHECK INSIDE THE TOOL: there are TWO doors out
 * of this machine, and both reach the same `gh` call —
 *   • the MCP tool `post_pr_review` (mcp/tools/post-pr-review.ts), and
 *   • the CLI `deeppairing post-pr-review <pr>` (cli/init.ts).
 * A gate on only one of them is not a gate. Both call `authorizeReviewPost`,
 * and neither builds a payload any other way. (This codebase has spent a dozen
 * rounds fighting copy-paste parity drift — see the parity-test regime — so the
 * fix is ONE function with two callers, never two checks kept in sync.)
 *
 * FAIL CLOSED, and deliberately NO ESCAPE HATCH: no `force` flag, no env
 * override, no "the human said so in chat" bypass. If the store does not carry
 * the verdict, the post does not happen. A force flag would recreate the exact
 * hole this closes, because the agent is the one who would pass it.
 *
 * ---------------------------------------------------------------------------
 * R1 (#279) — WHAT ROUND 13 FOUND STILL OPEN, all of it by execution:
 *
 *  1. THE APPROVE HOLE. The external-changeset requirement lived INSIDE
 *     `if (payload.comments.length === 0)`, so an APPROVE carrying one approved
 *     finding skipped it entirely — an approving review was posted with both
 *     changesets still in draft, and again on a PR the human had REJECTED.
 *     The requirement is now unconditional for APPROVE, and a rejected external
 *     changeset refuses outright instead of being quietly excluded.
 *  2. ONE-OF-N. `externals.find(status === "approved")` authorized a whole-PR
 *     APPROVE off one approved chunk of a split PR. ALL live external
 *     changesets must now be approved.
 *  3. EVENT NORMALIZATION AT BOTH DOORS. The MCP tool whitelisted; the CLI
 *     passed `(event as any) || "COMMENT"` straight through, so "bogus",
 *     "MERGE" and lowercase "approve" all reached this function — and
 *     "approve" slipped past the `event === "APPROVE"` comparison, taking the
 *     APPROVE authorization with it. Normalization lives HERE now, in the one
 *     place both doors share, and an unknown event is refused rather than
 *     silently downgraded.
 *  4. THE PRIVATE-STANCE LEAK. See isPostableFinding / `audience` in the shared
 *     Finding schema — internal findings are excluded from the payload here and
 *     in buildGitHubReviewPayload, and cannot make an artifact's status
 *     load-bearing either.
 *  6. IDEMPOTENCY. Five calls posted five reviews. A post is recorded in the
 *     session store on success and a second post to the same PR refuses unless
 *     the human explicitly said "post again" (`repost`).
 *  7. THE SEVERITY GATE. "REQUEST_CHANGES only if high/critical" was prose in
 *     two command files — and a low/style finding duly posted a blocking review
 *     on someone's PR. It is a check now.
 */
import type { Artifact, Comment, Finding, FindingVerdict } from "@deeppairing/shared";
import {
  chainArtifactIds, coerceResearchContent, coerceChangesetContent, isPostableFinding,
  matchFindingVerdict, readFindingVerdict,
} from "@deeppairing/shared";
import { buildGitHubReviewPayload, type GitHubReviewPayload, type GitHubReviewEvent } from "../export/format-markdown.js";
import type { PostedReviewRecord } from "../store/posted-reviews.js";
import { samePrTarget, parsePrNumber } from "../store/posted-reviews.js";

/** Posting authorization reads the same session projection from both callers. */
export interface AuthorizableSession {
  sessionId: string;
  artifacts: Artifact[];
  /** Fresh posting projection. Required when approved findings could be sent. */
  findingVerdicts?: Comment[];
  /** R1 (#279) — reviews already posted FROM this session. Rides getFullState
   *  on both stores (absent on sessions that never posted), so both doors read
   *  the same record with no extra round-trip. */
  postedReviews?: PostedReviewRecord[];
  [k: string]: unknown;
}

export type ReviewAuthorization =
  | { ok: true; payload: GitHubReviewPayload; event: GitHubReviewEvent; reviewedHeadSha?: string; omittedFindings: number; revisionRequestedFindings: number }
  | { ok: false; reason: string };

export function findingOmissionMessage(count: number, revisionRequested: number): string {
  const rejected = count - revisionRequested;
  const rejectedNote = rejected > 0 ? ` Omitted ${rejected} individually rejected finding${rejected === 1 ? "" : "s"}.` : "";
  const revisionNote = revisionRequested > 0
    ? ` Omitted ${revisionRequested} finding${revisionRequested === 1 ? "" : "s"} you asked to revise.` : "";
  return rejectedNote + revisionNote;
}

/** R1 (#279) — the three events GitHub's review API accepts, and the ONLY three
 *  this product will send. `PENDING` (save a draft review) is deliberately not
 *  offered: it would be a post the human never asked for, sitting on their
 *  colleague's PR under their name. */
const ALLOWED_EVENTS: readonly GitHubReviewEvent[] = ["COMMENT", "REQUEST_CHANGES", "APPROVE"] as const;

/**
 * Statuses meaning THE HUMAN HAS NOT RULED on this artifact.
 *
 * `draft` — presented, never opened. `reviewing` — opened, no verdict yet.
 * `revised` — the human sent it BACK for changes, so the standing version is
 * explicitly not what they want going anywhere.
 *
 * A findings artifact in any of these that carries postable evidence REFUSES the
 * whole post rather than being silently dropped. Silent dropping is the worse
 * failure of the two: the human believes their concern reached the author's PR
 * when it never left the laptop, and they find out in the next standup.
 */
const UNDECIDED_STATUSES = new Set(["draft", "reviewing", "revised"]);

/**
 * Statuses that are a DECIDED "no" (or "not this version") — silently excluded,
 * and the rest of the post proceeds.
 *
 * `rejected` — the human said no; that IS their verdict, honoured by omission.
 * `superseded` — a live v(N+1) stands in its place and is judged on its own
 * status. `retracted` — the agent took it back. `obsolete` — overtaken.
 */
const DECIDED_EXCLUDED_STATUSES = new Set(["rejected", "superseded", "retracted", "obsolete"]);

/** Severity ordering for the REQUEST_CHANGES gate. Absent severity reads as
 *  "info" — the same default buildGitHubReviewPayload renders. */
const SEVERITY_RANK: Record<string, number> = { info: 0, low: 1, medium: 2, high: 3, critical: 4 };

/** Does this evidence entry anchor to a real diff coordinate? Mirrors
 *  buildGitHubReviewPayload's own predicate (structured evidence with filePath
 *  + numeric lineStart). */
function isAnchored(e: unknown): boolean {
  return (
    !!e && typeof e === "object" &&
    !!(e as { filePath?: unknown }).filePath &&
    typeof (e as { lineStart?: unknown }).lineStart === "number"
  );
}

/**
 * The findings on this artifact that WOULD become inline PR comments: postable
 * audience (R1) AND anchored to a diff coordinate.
 *
 * Both filters must match buildGitHubReviewPayload exactly, or the gate and the
 * payload disagree about what is being posted — which is how a "no findings to
 * post" refusal and a review carrying findings can both be true at once.
 */
function outboundFindings(artifact: Artifact): Finding[] {
  return coerceResearchContent(artifact.content).findings.filter(isOutboundFinding);
}

function isOutboundFinding(finding: Finding): boolean {
  return isPostableFinding(finding) && Array.isArray(finding.evidence) && finding.evidence.some(isAnchored);
}

/** Does this findings artifact carry at least one finding that would become an
 *  inline PR comment? A findings artifact with only prose evidence — or, since
 *  R1, only INTERNAL findings — posts nothing, so its status is not
 *  load-bearing and must not be able to block an otherwise-authorized post. */
function hasPostableEvidence(artifact: Artifact): boolean {
  return outboundFindings(artifact).length > 0;
}

// Before triage bypassed ordinary comment deduplication, an identical
// Reject or Needs revision could be swallowed for five seconds after the first.
const LEGACY_VERDICT_DEDUPE_MS = 5_000;

interface FindingVote {
  verdict: FindingVerdict;
  time: number;
  comment: Comment;
}

function sameFindingAnchor(a: Comment, b: Comment): boolean {
  return a.target.artifactId === b.target.artifactId && a.target.findingIndex === b.target.findingIndex;
}

function latestFindingVote(entries: FindingVote[]): { verdict: FindingVerdict } | { reason: string } {
  entries.sort((a, b) => a.time - b.time ||
    Number(a.comment.findingTriageVersion === 1) - Number(b.comment.findingTriageVersion === 1));
  const latest = entries.at(-1)!;
  if (entries.some((vote) => vote.time === latest.time && vote.verdict !== latest.verdict)) {
    return { reason: "conflicting finding verdicts have the same timestamp. Record a fresh verdict before posting." };
  }
  if (latest.verdict === "approved" && latest.comment.findingTriageVersion !== 1 && entries.some((vote) =>
    vote.verdict !== "approved" && latest.time - vote.time < LEGACY_VERDICT_DEDUPE_MS &&
    sameFindingAnchor(vote.comment, latest.comment))) {
    return { reason: "finding verdicts changed within the legacy duplicate-comment window. Record a fresh verdict before posting." };
  }
  return { verdict: latest.verdict };
}

function excludedFindingIndices(
  state: AuthorizableSession,
  approved: Artifact,
  findings: Finding[],
  verdicts: Comment[],
): { indices: Set<number>; revisionRequested: number } | { reason: string } {
  const lineage = new Set(chainArtifactIds(state.artifacts, approved.id));
  const eligible = new Set(findings.flatMap((finding, index) => isOutboundFinding(finding) ? [index] : []));
  const findingsByVersion = new Map([[approved.id, findings]]);
  const votes = new Map<number, FindingVote[]>();
  const ambiguousVotes = new Map<string, FindingVote[]>();
  const refusal = (reason: string) => ({
    reason: `Refusing to post findings from "${approved.title}" (${approved.id}): ${reason}`,
  });

  for (const comment of verdicts) {
    const sourceId = comment.target?.artifactId;
    if (!sourceId || !lineage.has(sourceId)) continue;
    const verdict = readFindingVerdict(comment);
    if (!verdict) continue;

    let sourceFindings = findingsByVersion.get(sourceId);
    if (!sourceFindings) {
      const source = state.artifacts.find((artifact) => artifact.id === sourceId);
      sourceFindings = source?.type === "research" ? coerceResearchContent(source.content).findings : [];
      findingsByVersion.set(sourceId, sourceFindings);
    }

    const indexAtSource = comment.target.findingIndex;
    if (indexAtSource == null || comment.sessionId !== state.sessionId ||
        !Number.isInteger(indexAtSource) || !sourceFindings[indexAtSource]) {
      return refusal("a finding verdict has an invalid session or finding anchor. Re-review the findings before posting.");
    }
    const match: ReturnType<typeof matchFindingVerdict> = sourceId === approved.id
      ? { index: indexAtSource }
      : matchFindingVerdict(sourceFindings, indexAtSource, findings);
    const exact = match.index !== undefined && eligible.has(match.index) ? match.index : undefined;
    const ambiguous = match.ambiguousIndices?.some((index) => eligible.has(index));
    if (exact === undefined && !ambiguous) continue;
    const time = Date.parse(comment.createdAt);
    if (!Number.isFinite(time)) return refusal("a finding verdict has an unreadable timestamp. Re-review the findings before posting.");
    const entry = { verdict, time, comment };
    if (exact !== undefined) {
      const entries = votes.get(exact) ?? [];
      entries.push(entry);
      votes.set(exact, entries);
    } else {
      // Resolve withdrawals on the original anchor before deciding whether a
      // verdict that withholds a finding could apply to several replacements.
      const key = JSON.stringify([sourceId, indexAtSource]);
      const entries = ambiguousVotes.get(key) ?? [];
      entries.push(entry);
      ambiguousVotes.set(key, entries);
    }
  }

  for (const entries of ambiguousVotes.values()) {
    const result = latestFindingVote(entries);
    if ("reason" in result) return refusal(result.reason);
    if (result.verdict !== "approved") {
      return refusal("an earlier rejection or revision request has an ambiguous match across revisions. Resolve the duplicate findings before posting.");
    }
  }
  const indices = new Set<number>();
  let revisionRequested = 0;
  for (const [index, entries] of votes) {
    const result = latestFindingVote(entries);
    if ("reason" in result) return refusal(result.reason);
    if (result.verdict !== "approved") indices.add(index);
    if (result.verdict === "revised") revisionRequested++;
  }
  return { indices, revisionRequested };
}

/** The session's external-review changesets — a colleague's PR on the review
 *  surface (Q6's reviewIntent). */
function externalChangesets(artifacts: Artifact[]): Artifact[] {
  return artifacts.filter(
    (a) => a.type === "changeset" && coerceChangesetContent(a.content).reviewIntent === "external",
  );
}

const CLOSED_CHANGESET_STATUSES = new Set(["superseded", "retracted", "obsolete"]);
const FULL_GIT_SHA = /^[0-9a-fA-F]{40}$/;

/**
 * #369 HIGH-A/HIGH-B — does this chunk still make a LIVE CLAIM on a PR identity?
 *
 * `superseded` / `retracted` / `obsolete` are the three ways a chunk is taken
 * off the board, and they are the product's OWN prescribed recovery: present the
 * wrong PR, retract it, present the right one. `rejected` and `revised` are NOT
 * here on purpose — those are the human's VERDICT on this PR, which is very much
 * a standing claim on its identity, and `draft`/`reviewing` are simply open.
 *
 * This is the same membership `reviewedHeadFor` (:290) and the SHA-provenance
 * check (:537) already read from `CLOSED_CHANGESET_STATUSES`; the two findings
 * below were the sites that had NOT been converted to it, and each one turned a
 * recoverable mistake into a permanent, unexitable refusal for the whole
 * session. Note the deliberate non-use of shared's `isClosedArtifactStatus`:
 * that predicate counts `approved` as closed (it answers "can the human still
 * act on this?"), and an approved chunk is the most standing claim there is.
 */
function isStandingChunk(artifact: Artifact): boolean {
  return !CLOSED_CHANGESET_STATUSES.has(artifact.status);
}

type ParsedPr = NonNullable<ReturnType<typeof parsePrNumber>>;

function samePrIdentity(target: ParsedPr, reviewed: ParsedPr): boolean {
  return target.number === reviewed.number &&
    (!target.owner || (!!reviewed.owner && target.owner.toLowerCase() === reviewed.owner.toLowerCase())) &&
    (!target.repo || (!!reviewed.repo && target.repo.toLowerCase() === reviewed.repo.toLowerCase()));
}

interface ExternalTargetScope {
  matching: Artifact[];
  /** A parseable source URL for another PR. */
  other: Array<{ artifact: Artifact; reviewed: ParsedPr }>;
  /** A source that claims the target URL but contradicts it with source.number. */
  contradictory: Artifact[];
  /** Legacy/malformed source provenance cannot establish a target identity. */
  unknown: Artifact[];
}

/** Partition external-review chunks by the requested PR. Unrelated PRs are
 * valid session history, not contaminants of the target review. */
function scopeExternalChangesets(artifacts: Artifact[], ref: string): ExternalTargetScope {
  const target = parsePrNumber(ref);
  const scope: ExternalTargetScope = { matching: [], other: [], contradictory: [], unknown: [] };

  for (const artifact of artifacts) {
    const source = coerceChangesetContent(artifact.content).source;
    const reviewed = source?.url ? parsePrNumber(source.url) : null;
    if (!target || !reviewed?.owner || !reviewed.repo) {
      scope.unknown.push(artifact);
      continue;
    }
    if (samePrIdentity(target, reviewed)) {
      if (source?.number !== undefined && source.number !== reviewed.number) scope.contradictory.push(artifact);
      else scope.matching.push(artifact);
    } else {
      scope.other.push({ artifact, reviewed });
    }
  }
  return scope;
}

/**
 * #369 HIGH-A — how many DISTINCT pull requests does this session's history
 * identify? More than one means an approved findings artifact cannot be attributed
 * to a PR (findings record no PR of their own), so posting it anywhere could
 * publish another PR's findings — hence the refusal at the call site.
 *
 * Findings do not record a PR identity of their own. Closing a changeset cannot
 * prove that already-approved findings belonged to the surviving PR, so history
 * remains relevant whenever findings would be posted. The safe exit is a fresh,
 * single-PR review session rather than guessing reassociation.
 */
function knownPrIdentityCount(artifacts: Artifact[]): number {
  const identities = new Set<string>();
  for (const artifact of artifacts) {
    const url = coerceChangesetContent(artifact.content).source?.url;
    const parsed = url ? parsePrNumber(url) : null;
    if (parsed?.owner && parsed.repo) {
      identities.add(`${parsed.owner.toLowerCase()}/${parsed.repo.toLowerCase()}#${parsed.number}`);
    }
  }
  return identities.size;
}

/** The PERSISTED `source.headSha`, read raw. The coercer intentionally drops a
 * malformed optional field for legacy readability, but the authorization
 * boundary must tell "never recorded" from "recorded something broken". */
function rawHeadSha(artifact: Artifact): unknown {
  const rawSource = artifact.content && typeof artifact.content === "object"
    ? (artifact.content as { source?: unknown }).source
    : undefined;
  return rawSource && typeof rawSource === "object"
    ? (rawSource as { headSha?: unknown }).headSha
    : undefined;
}

/** Did this chunk record SHA provenance at all — valid or not? A chunk that
 * claims a reviewed commit is never "legacy". */
function hasShaProvenance(artifact: Artifact): boolean {
  return rawHeadSha(artifact) !== undefined;
}

/**
 * #343 follow-up (#369 MEDIUM-C, confirmed on the #375 build) — a standing
 * chunk that RECORDED a reviewed commit but whose `source.url` cannot be bound
 * to the requested PR (a `/commits/<sha>` or `/files/r123` sub-page link,
 * `www.` or `http://`, a garbage URL, no URL at all) must not post at all.
 *
 * Before this check, `targetExternals = fullScope.matching` dropped such a
 * chunk BEFORE reviewedHeadFor ran, so a COMMENT or REQUEST_CHANGES went out
 * with no `commit_id` — and GitHub applies an unbound inline comment to the
 * PR's CURRENT head, which is exactly the line-misplacement #343 exists to
 * stop. The chunk's SHA is a fact, but WHICH PR it describes is not: binding
 * it would be guessing the identity, and taking a sibling matching chunk's SHA
 * instead would be borrowing a commit for a chunk that never proved it belongs
 * here. So the honest answer is a refusal that names the exact exit. Legacy
 * chunks with no SHA at all keep their narrow COMMENT compatibility (see
 * reviewedHeadFor); this only bites once a chunk claims a commit.
 */
function unboundShaProvenanceRefusal(artifact: Artifact, event: GitHubReviewEvent, ref: string): string {
  const raw = rawHeadSha(artifact);
  const url = coerceChangesetContent(artifact.content).source?.url;
  const shaNote = typeof raw === "string" && FULL_GIT_SHA.test(raw)
    ? `records reviewed head SHA ${raw.toLowerCase().slice(0, 12)}`
    : `records a malformed reviewed head SHA`;
  const urlNote = !parsePrNumber(ref)
    ? `the requested PR reference (${ref}) is neither a PR number nor a full pull-request URL, so nothing can be bound to it`
    : url
      ? `its source.url (${url}) is not a full canonical pull-request URL the gate can bind to ${ref}`
      : `it has no source.url, so the gate cannot bind it to ${ref}`;
  return (
    `Refusing to post a ${event}: "${artifact.title}" (${artifact.id}) ${shaNote}, but ${urlNote}. ` +
    `Posting without commit_id would let GitHub pin these inline comments to the PR's current head, which may not be the code your pair reviewed. ` +
    `Re-present that exact diff with source.url as https://github.com/<owner>/<repo>/pull/<number> (no /commits, /files or www. variants) ` +
    `and the exact 40-hex headSha from \`gh pr view --json headRefOid\`, get your pair's verdict again, then post. ` +
    `The gate never guesses which PR an unbindable source describes and never borrows another chunk's commit for it.`
  );
}

/** #343 — derive the ONE immutable commit represented by the supplied standing
 * target chunks. This reads the raw persisted value as well as the coercer:
 * coercion intentionally drops malformed optional fields for legacy
 * readability, but the authorization boundary must distinguish "old/missing"
 * from "someone supplied a broken SHA" and fail closed.
 *
 * COMMENT/REQUEST_CHANGES compatibility is intentionally narrow: a wholly
 * legacy session (all missing) remains postable without commit_id. Once any
 * standing chunk claims SHA provenance, every standing chunk must carry the
 * same valid SHA. APPROVE always requires that complete provenance. */
function reviewedHeadFor(
  artifacts: Artifact[],
  event: GitHubReviewEvent,
): { ok: true; headSha?: string } | { ok: false; reason: string } {
  const standing = artifacts.filter((a) => !CLOSED_CHANGESET_STATUSES.has(a.status));
  const valid: Array<{ artifact: Artifact; sha: string }> = [];
  const missing: Artifact[] = [];
  const malformed: Artifact[] = [];
  let closedWithShaProvenance: Artifact | undefined;

  for (const artifact of artifacts) {
    const rawSha = rawHeadSha(artifact);
    if (CLOSED_CHANGESET_STATUSES.has(artifact.status)) {
      if (rawSha !== undefined) closedWithShaProvenance ??= artifact;
      continue;
    }
    if (rawSha === undefined) {
      missing.push(artifact);
    } else if (typeof rawSha !== "string" || !FULL_GIT_SHA.test(rawSha)) {
      malformed.push(artifact);
    } else {
      valid.push({ artifact, sha: rawSha.toLowerCase() });
    }
  }

  if (malformed.length > 0) {
    return {
      ok: false,
      reason:
        `Refusing to post: malformed reviewed head SHA on ${malformed.map((a) => `"${a.title}" (${a.id})`).join(", ")}. ` +
        `Capture the exact 40-hex headRefOid from GitHub, present that commit's diff, and get a fresh human verdict; the current PR head is never guessed as an old approval's commit.`,
    };
  }

  if (valid.length === 0) {
    if (event !== "APPROVE") {
      if (!closedWithShaProvenance) return { ok: true };
      return {
        ok: false,
        reason:
          `Refusing to post without an immutable reviewed head SHA: an earlier version, ` +
          `"${closedWithShaProvenance.title}" (${closedWithShaProvenance.id}), recorded SHA provenance, ` +
          `but no standing target changeset does now. This is a refresh-required revision, not a wholly legacy session. ` +
          `Fetch headRefOid, present that exact diff, and get fresh verdicts; never attach an old approval to the PR's mutable current head.`,
      };
    }
    return {
      ok: false,
      reason:
        `Refusing to post an APPROVE: ${standing.length === 0 ? "no standing external changeset" : missing.map((a) => `"${a.title}" (${a.id})`).join(", ")} ` +
        `records the immutable reviewed head SHA. Legacy session files remain readable, but an unknown commit cannot authorize an approval. ` +
        `Fetch headRefOid, present that exact diff as a fresh external changeset, and get your pair's verdict again; never substitute the PR's current head for an old approval.`,
    };
  }

  if (missing.length > 0) {
    return {
      ok: false,
      reason:
        `Refusing to post: mixed immutable-SHA provenance across the standing external changesets. ` +
        `${valid.map(({ artifact }) => `"${artifact.title}" (${artifact.id})`).join(", ")} name a reviewed commit, but ` +
        `${missing.map((a) => `"${a.title}" (${a.id})`).join(", ")} do not. Present every chunk from one exact head SHA and get fresh verdicts.`,
    };
  }

  const bySha = new Map<string, Artifact[]>();
  for (const entry of valid) bySha.set(entry.sha, [...(bySha.get(entry.sha) ?? []), entry.artifact]);
  if (bySha.size !== 1) {
    const detail = [...bySha.entries()]
      .map(([sha, chunks]) => `${sha.slice(0, 12)} (${chunks.map((a) => a.id).join(", ")})`)
      .join("; ");
    return {
      ok: false,
      reason:
        `Refusing to post: the standing external changesets describe different reviewed commits: ${detail}. ` +
        `A review is one verdict on one immutable PR head; present every chunk from the same commit and get fresh human verdicts.`,
    };
  }
  return { ok: true, headSha: valid[0]!.sha };
}

/**
 * R1 (#279) fix 3 — normalize the event at the ONE door both callers share.
 *
 * Accepts absent/empty as COMMENT (the documented default at both doors) and
 * uppercases before comparing, so "approve" is APPROVE and gets the APPROVE
 * authorization instead of sliding past a `=== "APPROVE"` test into a
 * no-questions-asked post. Anything else is REFUSED, not coerced: "MERGE" is
 * not a review event, and quietly turning it into a COMMENT would post
 * something nobody asked for.
 *
 * R1 F2 — a non-STRING event is refused before it is ever stringified. The
 * contract is a string enum; `["approve"]` and `{ toString: () => "approve" }`
 * both String()-coerce to "approve", and while the full APPROVE authorization
 * would still run on the result (so this is a contract violation, not a
 * bypass), the honest answer to "the event isn't a string" is to say so, not to
 * silently accept whatever its coercion happens to spell.
 */
function normalizeEvent(raw: unknown): { ok: true; event: GitHubReviewEvent } | { ok: false; reason: string } {
  if (raw === undefined || raw === null || (typeof raw === "string" && raw.trim() === "")) {
    return { ok: true, event: "COMMENT" };
  }
  if (typeof raw !== "string") {
    return {
      ok: false,
      reason:
        `Refusing to post: the review event must be a string (one of COMMENT, REQUEST_CHANGES, APPROVE), ` +
        `not a ${Array.isArray(raw) ? "array" : typeof raw}. Pass the event as a plain string.`,
    };
  }
  const normalized = raw.trim().toUpperCase();
  const match = ALLOWED_EVENTS.find((e) => e === normalized);
  if (!match) {
    return {
      ok: false,
      reason:
        `Refusing to post: "${raw}" is not a review event. GitHub reviews are one of ` +
        `COMMENT, REQUEST_CHANGES, APPROVE — and each means something different on someone else's PR, ` +
        `so this is not guessed at. Re-issue the call with the one you meant ` +
        `(REQUEST_CHANGES only when a surviving finding is high or critical; APPROVE only when your pair approved the PR changeset).`,
    };
  }
  return { ok: true, event: match };
}

/**
 * Decide whether this session authorizes posting a review, and if so build the
 * payload from ONLY what the human approved.
 *
 * Whole-card and commit verdicts establish eligibility. Recorded human
 * finding triage can reduce that payload. Conversation cannot authorize it.
 */
export function authorizeReviewPost(
  state: AuthorizableSession,
  opts: {
    /** RAW, straight off either door — normalized and whitelisted in here. */
    event: unknown;
    /** The PR this post targets ("42", "#42", or a URL). Enables the
     *  already-posted check; omitted only by callers with no ref to give. */
    pr?: string;
    /** The human said "post it again". The agent must never set this on its
     *  own initiative — see post-pr.md / review-pr.md. */
    repost?: boolean;
  },
): ReviewAuthorization {
  // (0) THE EVENT ITSELF. Before any verdict is read: an event this product
  // does not send cannot be authorized by anything.
  const normalized = normalizeEvent(opts.event);
  if (!normalized.ok) return { ok: false, reason: normalized.reason };
  const event = normalized.event;

  // (0b) R1 fix 6 — ALREADY POSTED. Round 13 called post_pr_review five times
  // and got five separate reviews on the same PR, each notifying the author.
  // A review is not idempotent on GitHub's side and nothing here made it so.
  // The record is the session store's, written on success by whichever door
  // posted, so a retry from the OTHER door sees it too.
  const alreadyPosted = opts.pr && !opts.repost
    ? (state.postedReviews ?? []).find((r) => samePrTarget(r, opts.pr!))
    : undefined;
  if (alreadyPosted) {
    return {
      ok: false,
      reason:
        `Refusing to post: this session already posted a ${alreadyPosted.event} review on ${alreadyPosted.pr}` +
        (alreadyPosted.url ? ` — ${alreadyPosted.url}` : "") +
        ` (${alreadyPosted.postedAt}). Posting again would notify the author a second time with a second review. ` +
        `Tell your pair it is already up and link them to it. If they say "post again", re-issue this call with repost: true — ` +
        `that flag is THEIR word, never your own initiative.`,
    };
  }

  const findingsArtifacts = state.artifacts.filter((a) => a.type === "research" && hasPostableEvidence(a));

  // (a) NOTHING UNRULED MAY POST. One unreviewed findings artifact refuses the
  // whole post and names itself, so the human knows exactly what to go and rule
  // on.
  const unruled = findingsArtifacts.filter((a) => UNDECIDED_STATUSES.has(a.status));
  if (unruled.length > 0) {
    const names = unruled.map((a) => `"${a.title}" (${a.id}, ${a.status})`).join(", ");
    return {
      ok: false,
      reason:
        `Refusing to post: your pair has not given a verdict on ${unruled.length === 1 ? "this findings artifact" : "these findings artifacts"} yet — ${names}. ` +
        `Posting now would put un-reviewed findings on someone else's PR under their name. ` +
        `Wait for them to approve it in the companion UI (or reject it, or send it back), then call post_pr_review again. ` +
        `Keep polling check_feedback until then.`,
    };
  }

  // Everything left is DECIDED. Approved artifacts post; rejected/superseded/
  // retracted/obsolete are honoured by omission.
  const approved = findingsArtifacts.filter((a) => a.status === "approved");
  const decidedNo = findingsArtifacts.filter((a) => DECIDED_EXCLUDED_STATUSES.has(a.status));

  // A verdict belongs to the requested PR. A session may legitimately review
  // several PRs, so only matching chunks determine this target's verdict and
  // immutable SHA. Legacy source-less chunks remain usable for COMMENT when
  // approved findings authorize an actual payload, but can never grant an
  // APPROVE because they establish neither repository nor commit identity.
  let targetExternals = externalChangesets(state.artifacts);
  let closedShaLineage: Artifact[] = [];
  if (opts.pr) {
    const fullScope = scopeExternalChangesets(targetExternals, opts.pr);
    const standing = targetExternals.filter(isStandingChunk);
    const standingScope = scopeExternalChangesets(standing, opts.pr);
    // Closed chunks stop governing a bare verdict, but approved findings have
    // no PR identity of their own. In that case historical contradictory or
    // unknown provenance remains an ambiguity boundary: closure cannot prove
    // that those findings were reassociated with the surviving PR.
    const contradictory = standingScope.contradictory[0] ??
      (approved.length > 0 ? fullScope.contradictory[0] : undefined);
    if (contradictory) {
      const artifact = contradictory;
      return {
        ok: false,
        reason: isStandingChunk(artifact)
          ? `Refusing to post: "${artifact.title}" (${artifact.id}) has a source.number that contradicts its source.url. Present one coherent PR identity and get your pair's verdict again.`
          : `Refusing to post findings: this session's historical changeset identity is contradictory, and findings artifacts do not record which pull request they belong to. Review and post one PR per fresh session; the gate cannot guess that closing a changeset reassigned already-approved findings.`,
      };
    }
    if (approved.length > 0 && knownPrIdentityCount(targetExternals) > 1) {
      return {
        ok: false,
        reason:
          `Refusing to post findings: this session's changeset history identifies more than one pull request, ` +
          `but findings artifacts do not record which one they belong to. Posting them to ${opts.pr} could publish another PR's findings. ` +
          `Review and post one PR per session, using its full pull-request URL.`,
      };
    }
    if (fullScope.matching.length === 0 && fullScope.other.length > 0) {
      const { artifact, reviewed } = fullScope.other[0]!;
      return {
        ok: false,
        reason:
          `Refusing to post: "${artifact.title}" identifies https://github.com/${reviewed.owner}/${reviewed.repo}/pull/${reviewed.number}, ` +
          `not the requested PR ${opts.pr}. Present the requested PR with its full source.url and get your pair's verdict before posting.`,
      };
    }
    const unknownApproveChunk = event === "APPROVE"
      ? standingScope.unknown[0] ?? (approved.length > 0 ? fullScope.unknown[0] : undefined)
      : undefined;
    if (unknownApproveChunk) {
      const artifact = unknownApproveChunk;
      return {
        ok: false,
        reason:
          `Refusing to post an APPROVE: "${artifact.title}" (${artifact.id}) has no full, valid PR source URL, ` +
          `so the gate cannot prove whether it is another part of ${opts.pr} or whether the approved findings belong to it. ` +
          `${isStandingChunk(artifact)
            ? `Present every relevant chunk with its full source.url and get your pair's verdict again.`
            : `Because findings artifacts do not record a PR identity, closing this chunk cannot prove reassociation. Review and post one PR per fresh session.`}`,
      };
    }
    // #343 — SHA-AWARE UNKNOWN PROVENANCE never posts unbound. See
    // unboundShaProvenanceRefusal. (An APPROVE with a standing unknown chunk
    // was already refused above, so this is the COMMENT/REQUEST_CHANGES half
    // of the same no-silent-downgrade boundary.)
    //
    // #369 HIGH-B rider — `contradictory` joins `unknown` here. Both buckets say
    // the same thing about identity: the gate cannot prove WHICH PR the chunk
    // describes (no bindable url / a source.number that fights its source.url).
    // That equivalence was invisible while the contradictory fallback above
    // refused every such chunk outright; once closed ones stop refusing, the
    // SHA they carry has to land in the lineage below or it is silently dropped
    // — which is #369 MEDIUM-C's exact failure mode (a COMMENT going out with no
    // commit_id, pinned by GitHub to the PR's mutable current head). `other` is
    // deliberately NOT here: a coherent chunk for a DIFFERENT pull request is
    // not this review's lineage, and its commit is not this target's provenance.
    const identityUnproven = [...fullScope.unknown, ...fullScope.contradictory];
    const shaAwareUnknown = identityUnproven.filter(hasShaProvenance);
    const standingUnbound = shaAwareUnknown.find(isStandingChunk);
    if (standingUnbound) {
      return { ok: false, reason: unboundShaProvenanceRefusal(standingUnbound, event, opts.pr) };
    }
    // What remains is CLOSED identity-unproven chunks that once recorded a
    // commit. They never supply a SHA (their identity is still unproven), but
    // they are lineage: if no standing target chunk names a commit now, that is
    // a refresh-required revision, not a wholly legacy session — the same rule
    // reviewedHeadFor already applies to closed MATCHING chunks.
    closedShaLineage = shaAwareUnknown;
    targetExternals = fullScope.matching;
  }

  // (c) A BARE APPROVE IS A REAL VERDICT ON SOMEONE ELSE'S PR — and so is an
  // APPROVE that happens to carry inline comments.
  //
  // R1 fix 1 — THIS CHECK USED TO LIVE INSIDE the zero-comments branch below,
  // which meant one approved finding was enough to skip it: round 13 posted an
  // approving review with both external changesets still in DRAFT, and then
  // posted another on a PR the human had explicitly REJECTED. The event is what
  // makes this a verdict, not the comment count, so the event is what gates it.
  if (event === "APPROVE") {
    const externals = targetExternals;

    // The human's "no" on the PR itself is not an exclusion — it is the
    // opposite verdict, and an APPROVE contradicts it outright.
    const refused = externals.filter((a) => a.status === "rejected" || a.status === "revised");
    if (refused.length > 0) {
      const first = refused[0]!;
      return {
        ok: false,
        reason:
          `Refusing to post an APPROVE: your pair ${first.status === "rejected" ? "REJECTED" : "sent back for changes"} ` +
          `"${first.title}" (${first.id}) — that is their verdict on this PR, recorded in the companion UI. ` +
          `An approving review would publish the opposite of what they decided. ` +
          `If they have changed their mind, they re-approve the changeset in the UI first; nothing else counts.`,
      };
    }

    // R1 fix 2 — ALL of them, not `find(...)`. A PR split across three
    // changesets had one approved chunk authorize the whole-PR APPROVE; the
    // human had approved a third of the diff and GitHub was told they approved
    // all of it. (One changeset per PR is still the right default — see
    // review-pr.md — but the gate must not depend on the agent honouring it.)
    const live = externals.filter((a) => !DECIDED_EXCLUDED_STATUSES.has(a.status));
    const unapproved = live.filter((a) => a.status !== "approved");
    if (live.length === 0 || unapproved.length > 0) {
      const pending = unapproved[0];
      return {
        ok: false,
        reason: externals.length === 0
          ? `Refusing to post an APPROVE: nothing in this session records your pair approving this PR. ` +
            `An APPROVE is a real approving review on someone else's repository, and the agent cannot authorize it. ` +
            `Put the PR's diff on the review surface first (present_changeset with reviewIntent: "external") and let them approve it there — that approval IS the authorization.`
          : live.length === 0
            ? `Refusing to post an APPROVE: every external changeset in this session is closed (superseded/retracted/obsolete), so nothing standing records your pair approving this PR. ` +
              `Put the current diff on the review surface and let them approve it there — that approval IS the authorization.`
            : `Refusing to post an APPROVE: your pair has not approved the PR changeset — they have ` +
              `approved ${live.length - unapproved.length} of ${live.length} changeset${live.length === 1 ? "" : "s"} for this PR` +
              (pending ? ` ("${pending.title}" (${pending.id}) is ${pending.status})` : "") +
              `. An APPROVE covers the WHOLE pull request, so every part of it they are reviewing has to carry their approval. ` +
              `Get their verdict on the rest first — their approval in the companion UI is what authorizes an approving review on someone else's PR.`,
      };
    }
  }

  const reviewedHead = reviewedHeadFor([...targetExternals, ...closedShaLineage], event);
  if (!reviewedHead.ok) return { ok: false, reason: reviewedHead.reason };

  // Once the existing gates have passed, triage may only remove findings.
  // Reuse the projected cards for the body, inline comments, and severity gate.
  const verdicts = state.findingVerdicts;
  if (approved.length > 0 && !Array.isArray(verdicts)) {
    return { ok: false, reason: "Refusing to post: current finding verdicts are unavailable. Reopen the session in an up-to-date daemon and try again." };
  }
  const outgoing: Artifact[] = [];
  // A card's title can name any finding on it, so it may head the review only
  // when every finding on the card is going out with it.
  let heading: string | undefined;
  let omittedFindings = 0;
  let revisionRequestedFindings = 0;
  for (const artifact of approved) {
    const content = coerceResearchContent(artifact.content);
    const selection = excludedFindingIndices(state, artifact, content.findings, verdicts ?? []);
    if ("reason" in selection) return { ok: false, reason: selection.reason };
    if (selection.indices.size === 0) {
      if (content.findings.every(isOutboundFinding)) heading ??= artifact.title;
      outgoing.push(artifact);
      continue;
    }
    omittedFindings += selection.indices.size;
    revisionRequestedFindings += selection.revisionRequested;
    const findings = content.findings.filter((_, index) => !selection.indices.has(index));
    if (findings.some(isOutboundFinding)) {
      outgoing.push({ ...artifact, content: { ...artifact.content, findings } });
    }
  }

  // Private decisions must not supply the outbound title.
  const headed = outgoing.map((artifact) => ({ ...artifact, title: heading ?? "" }));
  const payload = buildGitHubReviewPayload({ ...state, artifacts: headed, decisions: [] } as never, { event });
  if (reviewedHead.headSha) payload.commit_id = reviewedHead.headSha;

  const omission = findingOmissionMessage(omittedFindings, revisionRequestedFindings);
  if (payload.comments.length === 0) {
    if (event === "APPROVE") {
      return { ok: true, payload, event, reviewedHeadSha: reviewedHead.headSha, omittedFindings, revisionRequestedFindings };
    }

    // Zero comments on a non-APPROVE event. As in the first Q6 cut, except it
    // now also names an EXCLUDED artifact rather than looking like the findings
    // simply vanished.
    const excludedNote = decidedNo.length > 0
      ? ` (${decidedNo.length} findings artifact${decidedNo.length === 1 ? " was" : "s were"} excluded — ${decidedNo.map((a) => `"${a.title}" is ${a.status}`).join(", ")})`
      : "";
    return {
      ok: false,
      reason:
        `No approved findings with structured evidence (filePath + lineStart) in this session — nothing to post as ` +
        `${event === "REQUEST_CHANGES" ? "the inline comments a REQUEST_CHANGES owes the author" : "inline review comments"}${excludedNote}.` +
        omission + ` Use present_findings with structured Evidence objects and let your pair approve them` +
        (event === "REQUEST_CHANGES" ? "" : `, or pass event: "APPROVE" once they've approved the PR changeset`) +
        `.`,
    };
  }

  // R1 fix 7 — THE SEVERITY GATE, mechanical at last.
  //
  // "REQUEST_CHANGES only if a surviving finding is high/critical" was written
  // in review-pr.md, in post-pr.md, and in SKILL.md — three copies of a rule
  // nothing enforced — and round 13 duly posted a BLOCKING review on a
  // colleague's PR off a single low-severity style nit. REQUEST_CHANGES is the
  // one event that stops a merge; it needs a finding that earns it.
  if (event === "REQUEST_CHANGES") {
    const outbound = outgoing.flatMap(outboundFindings);
    const blocking = outbound.filter((f) => SEVERITY_RANK[f.severity ?? "info"]! >= SEVERITY_RANK.high!);
    if (blocking.length === 0) {
      const highest = outbound.reduce(
        (acc, f) => (SEVERITY_RANK[f.severity ?? "info"]! > SEVERITY_RANK[acc]! ? (f.severity ?? "info") : acc),
        "info" as string,
      );
      const severityScope = omittedFindings > 0 ? "among the outgoing findings" : "your pair approved";
      return {
        ok: false,
        reason:
          `Refusing to post a REQUEST_CHANGES: the highest severity ${severityScope} is "${highest}", and REQUEST_CHANGES blocks the author's merge.` +
          omission + ` Post these as event: "COMMENT" instead — the findings land as the same inline comments, without holding up their PR. ` +
          `If something here really is high or critical, say so to your pair, raise the severity in a revision, and get their verdict on that.`,
      };
    }
  }

  return {
    ok: true,
    payload,
    event,
    omittedFindings,
    revisionRequestedFindings,
    ...(reviewedHead.headSha ? { reviewedHeadSha: reviewedHead.headSha } : {}),
  };
}
