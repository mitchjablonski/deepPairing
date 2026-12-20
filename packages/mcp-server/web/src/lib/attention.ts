import type { Artifact, Comment, Request } from "@deeppairing/shared";
import { isDemoSessionId } from "@deeppairing/shared";
import { isDraftAwaitingReview } from "./pending";
import { unansweredConversationQuestions } from "./unanswered";
import { parseReviewMode } from "./governingBrief";

/**
 * #430 PR 1a — the ONE attention model (docs/design/attention-hierarchy.md §4.1,
 * §4.3). A pure selector: no React, no stores, no window. Nothing renders from
 * it yet (PR 2 adds the Next-up bar); it exists so every later surface reads the
 * same lanes, the same `next`, and the same precedence.
 *
 * It REPRODUCES today's counting rules on purpose — where current surfaces
 * disagree, the rule below is today's, and the follow-up PR that changes it is
 * named at the spot:
 *   - Decide == `isDraftAwaitingReview` == computePending's drafts (and the
 *     server's computeDaemonPendingCount type set) — parity-tested.
 *   - Waiting questions are PER QUESTION (PR 1c): `unansweredConversationQuestions` —
 *     answered only by `answeredByCommentId` or an agent reply after it in its
 *     thread; cleared by `humanResolvedAt`. Two consecutive open questions in
 *     one thread are two items (the retired thread tail-walk said one).
 *   - Agent activity is NOT computed here: the 45s/60s windows are PR 1b, and
 *     the #204 90s resume hysteresis stays its own threshold. Callers pass the
 *     agent state they already derive.
 *   - Read == drafts that are not awaiting review (explainer, reasoning) — the
 *     same split PR 0's sidebar dot uses.
 *   - The `revised` status is Waiting here (the agent owes a revision); its
 *     violet sidebar colour is unchanged until PR 1d.
 *   - `why`/`after` copy (§4.4) lives in lib/attentionCopy (#430 slice 1), the
 *     one module both PendingBanner (bar OFF) and the Next-up bar (bar ON) read.
 *
 * #430 slice 1 (issue comments 6391697159 + Mitch's 6392254571) changes ONE
 * ordering rule and nothing that is counted:
 *   - `next` (and the Decide lane's order) is MOST CONSEQUENTIAL FIRST: the
 *     blocking tier (a decision, or a draft plan / changeset / code_change /
 *     delegate brief) before a non-blocking review, oldest first within a tier,
 *     ties broken by id. This revises design §10 decision 3 (oldest-first).
 *   - A delegate brief is `review-blocking` (the semantic `Review:` marker the
 *     governing-brief strip also reads, `parseReviewMode` — not the strip's
 *     approved/started eligibility), so a DRAFT brief is recognised too.
 *   - Items from a demo/sample session carry `demo: true` — a visible label
 *     only, never a priority, count or routing input.
 */

export type DecideKind = "decision" | "review-blocking" | "review";
export type WaitingKind = "question" | "request" | "revision";
export type FailureKind = "disconnected" | "stale-daemon" | "replay" | "snapshot-unavailable" | "session-conflict";

export interface AttentionItem {
  id: string;
  title: string;
  /** Artifact id the item opens (a question's anchor artifact; a request has none). */
  artifactId?: string;
  /** Questions carry their owner even when they have no artifact pane. */
  ownerSessionId?: string;
  createdAt: string;
  kind: DecideKind | WaitingKind | "read" | "flag" | "held";
  /** Decisions only: the decision content's optional `stakes`. */
  stakes?: "high" | "medium" | "low";
  /** #430 slice 1 — held items only: a hook `ask` — Claude Code put the
   *  question at the TERMINAL, so it is answered there, never here. Such a hold
   *  joins the blocking tier for `next` (Astra condition 3); counts unchanged. */
  terminal?: true;
  /** #430 slice 1 — the item belongs to a demo/sample session (#597's
   *  `isDemoSessionId`, or the client-side sample fixture). Label only. */
  demo?: true;
  /** A review page shown ahead of the blocking diff it introduces. */
  introducesDiff?: true;
  /** Annotations, never a separate Decide item (§4.3). */
  flags?: "possible-secret"[];
  /** #457 D2 (§4.1, §4.6) — the owning session's name, set ONLY when the store
   *  holds more than one session (one session needs no name). */
  sessionLabel?: string;
}

export interface AttentionInput {
  artifacts: Artifact[];
  /** The selected detail currently shown by the panel, if known. */
  visibleSelectedArtifactId?: string | null;
  /** Per-artifact comment buckets, as the artifact store holds them. */
  comments?: Record<string, Comment[]>;
  requests?: Request[];
  /** #457 D2 — session id → display name (lib/sessionLabel). Missing ids fall
   *  back to the raw id. */
  sessionLabels?: Record<string, string>;
  /** #465 N1 — the tab's bound session. An item from ANY other session is
   *  labelled even when it is the only session contributing (the D6 case: an
   *  empty bound session, one sibling holding the work). */
  boundSessionId?: string | null;
  /** #430 slice 1 — the client-side sample fixture (artifact store
   *  `sampleContent` + `sampleSessionIds`), labelled exactly as
   *  lib/provenance's classifyProvenance labels it: only the fixture's own
   *  sessions (or a session-less preview), never a real session. */
  sample?: { content?: boolean; sessionIds?: readonly string[] };
  system?: {
    disconnected?: boolean;
    staleDaemon?: boolean;
    replay?: boolean;
    replaySessionId?: string | null;
    snapshotUnavailable?: boolean;
    sessionConflict?: boolean;
    /** Unread stance holds (preflight blocks) to keep as a read-only record. */
    holds?: { id: string; title: string; at: string; terminal?: boolean }[];
  };
}

export type PrimaryLane = "decide" | "flag" | "waiting" | "held" | "nothing";
export type SummaryLane = "high-decision" | "decide" | "flags" | "waiting" | "held" | "read";

export interface Attention {
  /** The most consequential Decide item: blocking tier first, then oldest
   *  (#430 slice 1 — Mitch's decision, revising §10 decision 3). */
  next: AttentionItem | null;
  /** Open high decisions beyond Next and the detail already in view. */
  highDecisionCandidates: AttentionItem[];
  /** The count for the "+N high decision" cue. */
  highDecisionsBeyondNext: number;
  lanes: {
    decide: AttentionItem[];
    read: AttentionItem[];
    waiting: AttentionItem[];
    flags: AttentionItem[];
    held: AttentionItem[];
  };
  /** The one-line bar's model: rules 1-3 of §4.3. */
  line: {
    /** Rule 1 — the first active failure, shown whatever else is true. */
    prefix: FailureKind | null;
    /** Rule 2 — first non-empty of decide → flag → waiting → held → nothing. */
    primary: { lane: PrimaryLane; item: AttentionItem | null };
    /** Rule 3 — every other non-empty lane, fixed order, with counts. */
    summary: { lane: SummaryLane; count: number }[];
  };
}

/** Decide kinds: a decision; drafts the agent is BLOCKED on; drafts that owe a
 *  verdict but don't block it (§0 lane table). */
const BLOCKING_REVIEW = new Set(["plan", "changeset", "code_change"]);

/** #430 slice 1 — a delegate brief (`/deeppairing:delegate` move 2): a spec
 *  whose `context` carries the headed `Review:` line. The SAME semantic marker
 *  lib/governingBrief reads (`parseReviewMode`), so the strip and the line can
 *  never disagree about what a brief is. Since #594 a posted brief always
 *  gates the build, so it is blocking. An ordinary spec stays a `review`. */
export function isDelegateBriefArtifact(a: Artifact): boolean {
  if (a.type !== "spec") return false;
  const context = (a.content as { context?: unknown } | null)?.context;
  return parseReviewMode(context) !== undefined;
}

/** Someone else's PR on the review surface: the verdict is an opinion that stays
 *  local, so no work waits on it and it must not outrank the page that explains
 *  it. Mirrored in src/store/pending-items.ts. */
function isExternalChangeset(a: Artifact): boolean {
  return a.type === "changeset" && (a.content as { reviewIntent?: unknown } | null)?.reviewIntent === "external";
}

function decideKind(a: Artifact): DecideKind {
  if (a.type === "decision") return "decision";
  if (isExternalChangeset(a)) return "review";
  if (isDelegateBriefArtifact(a)) return "review-blocking";
  return BLOCKING_REVIEW.has(a.type) ? "review-blocking" : "review";
}

/** #430 slice 1 — consequence tiers for `next`. 0: blocking (the agent stops
 *  for it). 1: a question owed to the agent — dp has no agent-to-human question
 *  lane today (your own questions are the agent's turn, Waiting), so no Decide
 *  item lands here; the slot is kept so the order is written down once.
 *  2: a non-blocking review. Informational items (Read) are never in Decide. */
const TIER: Record<DecideKind, number> = { decision: 0, "review-blocking": 0, review: 2 };

/** Tier, then oldest, then id — deterministic on timestamp ties. */
const tierOf = (it: AttentionItem): number =>
  it.kind === "held" ? (it.terminal ? 0 : 9) : (TIER[it.kind as DecideKind] ?? 9);
const byConsequence = (x: AttentionItem, y: AttentionItem, at = (it: AttentionItem) => it.createdAt ?? "") =>
  tierOf(x) - tierOf(y)
  || at(x).localeCompare(at(y))
  || x.id.localeCompare(y.id);

/** A revised page keeps its first version's place in the queue, so the page that
 *  explains a diff still comes before it. Only explicit supersessions count. */
function queuedAt(a: Artifact, byId: Map<string, Artifact>): string {
  let first = a;
  const seen = new Set<string>();
  while (first.type === "page" && first.parentId && !seen.has(first.id)) {
    seen.add(first.id);
    const parent = byId.get(first.parentId);
    if (parent?.type !== "page" || parent.status !== "superseded") break;
    first = parent;
  }
  return first.createdAt ?? "";
}

/** Same rule as lib/provenance's classifyProvenance ("demo" or "sample"). */
function isDemoSession(sid: string | undefined, sample: AttentionInput["sample"]): boolean {
  if (sample?.content && (!sid || (sample.sessionIds ?? []).includes(sid))) return true;
  return isDemoSessionId(sid);
}

function stakesOf(a: Artifact): AttentionItem["stakes"] {
  const s = (a.content as { stakes?: unknown } | null)?.stakes;
  return s === "high" || s === "medium" || s === "low" ? s : undefined;
}

const hasSecret = (a: Artifact): boolean =>
  ((a as { secretWarnings?: unknown[] }).secretWarnings?.length ?? 0) > 0;

/** Oldest first; ties keep input order (Array.prototype.sort is stable). */
const byOldest = (x: { createdAt: string }, y: { createdAt: string }) =>
  (x.createdAt ?? "").localeCompare(y.createdAt ?? "");

/** Fixed prefix precedence when several failures coincide: the one that most
 *  limits what the human can do first. */
const FAILURE_ORDER: [keyof NonNullable<AttentionInput["system"]>, FailureKind][] = [
  ["disconnected", "disconnected"],
  ["staleDaemon", "stale-daemon"],
  ["sessionConflict", "session-conflict"],
  ["snapshotUnavailable", "snapshot-unavailable"],
  ["replay", "replay"],
];

/** A page may introduce a blocking diff without itself being blocking.
 * Insert it once at the first paired diff's slot, after ranking. A pairwise
 * sort override would be intransitive with a third, unrelated blocker. */
function withReviewPages(ranked: AttentionItem[], artifacts: Artifact[]): AttentionItem[] {
  const pairs = new Map<string, { diff: Artifact; pageId: string }>();
  for (const a of artifacts) {
    if (a.type !== "changeset" || a.status !== "draft" || isExternalChangeset(a)) continue;
    const pageId = (a.content as { reviewPageId?: unknown } | null)?.reviewPageId;
    if (typeof pageId === "string" && pageId) pairs.set(a.id, { diff: a, pageId });
  }
  if (!pairs.size) return ranked;
  // As in resolveToLiveId, follow only explicit supersessions. A fork,
  // missing version or change of worker is not a reliable review link.
  const pages = new Map<string, Artifact>();
  const successor = new Map<string, Artifact | null>();
  for (const page of artifacts) {
    if (page.type !== "page") continue;
    pages.set(page.id, page);
    if (page.parentId) successor.set(page.parentId, successor.has(page.parentId) ? null : page);
  }
  function livePage({ diff, pageId }: { diff: Artifact; pageId: string }): string | undefined {
    const seen = new Set<string>();
    let page = pages.get(pageId);
    while (page && diff.sessionId && page.sessionId === diff.sessionId && page.presentedBy === diff.presentedBy) {
      if (page.status === "draft") return page.id;
      if (page.status !== "superseded" || seen.has(page.id)) break;
      seen.add(page.id);
      page = successor.get(page.id) ?? undefined;
    }
    return undefined;
  }
  const items = new Map(ranked.map((item) => [item.id, item]));
  const moved = new Set<string>();
  const ordered: AttentionItem[] = [];
  for (const item of ranked) {
    if (moved.has(item.id)) continue;
    const pair = pairs.get(item.id);
    const pageId = pair && livePage(pair);
    if (pageId && !moved.has(pageId)) {
      const intro = items.get(pageId);
      if (intro) {
        ordered.push({ ...intro, introducesDiff: true });
        moved.add(pageId);
      }
    }
    ordered.push(item);
  }
  return ordered;
}

export function computeAttention(input: AttentionInput): Attention {
  const artifacts = input.artifacts;
  const system = input.system ?? {};

  const ranked: AttentionItem[] = [];
  const read: AttentionItem[] = [];
  const flags: AttentionItem[] = [];
  const revisions: AttentionItem[] = [];
  for (const a of artifacts) {
    const secret = hasSecret(a);
    if (isDraftAwaitingReview(a)) {
      ranked.push({
        id: a.id, title: a.title, artifactId: a.id, createdAt: a.createdAt, kind: decideKind(a),
        ...(a.type === "decision" && stakesOf(a) ? { stakes: stakesOf(a) } : {}),
        ...(secret ? { flags: ["possible-secret"] as "possible-secret"[] } : {}),
      });
    } else if (a.status === "draft") {
      // Not awaiting review (explainer, reasoning): for you to read.
      read.push({ id: a.id, title: a.title, artifactId: a.id, createdAt: a.createdAt, kind: "read" });
    } else if (a.status === "revised") {
      revisions.push({ id: a.id, title: a.title, artifactId: a.id, createdAt: a.createdAt, kind: "revision" });
    }
    // A possible-secret warning is a System flag on ANY artifact (it has no
    // resolve action and can sit on non-drafts, so it is never a Decide item).
    // PR 2: a flag on a superseded/retracted artifact is permanent (the banner
    // has no resolve action), so with Decide empty it would hold the primary
    // slot forever. That matches the doc today; decide in PR 2 whether a flag
    // on a dead artifact belongs in the summary only.
    if (secret) flags.push({ id: a.id, title: a.title, artifactId: a.id, createdAt: a.createdAt, kind: "flag" });
  }
  const byId = new Map(artifacts.map((a) => [a.id, a]));
  ranked.sort((x, y) => byConsequence(x, y, (it) => queuedAt(byId.get(it.id)!, byId)));
  const decide = withReviewPages(ranked, artifacts);
  read.sort(byOldest);
  flags.sort(byOldest);

  const displayedSessionId = (system.replay ? system.replaySessionId : input.boundSessionId) ?? null;
  const questions: AttentionItem[] = unansweredConversationQuestions(input.comments ?? {}, displayedSessionId)
    .map((c) => ({
      id: c.id,
      title: c.content,
      artifactId: c.target?.artifactId || undefined,
      ownerSessionId: c.sessionId,
      createdAt: c.createdAt,
      kind: "question",
    }));
  const requests: AttentionItem[] = (input.requests ?? [])
    .filter((r) => !r.servedByArtifactId)
    .map((r) => ({ id: r.id, title: r.text, createdAt: r.createdAt, kind: "request" }));
  const waiting = [...questions, ...requests, ...revisions].sort(byOldest);

  const held: AttentionItem[] = (system.holds ?? [])
    .map((h): AttentionItem => ({ id: h.id, title: h.title, createdAt: h.at, kind: "held", ...(h.terminal ? { terminal: true as const } : {}) }))
    .sort(byOldest);

  // #430 slice 1 — `next` is the most consequential item: the Decide head, or
  // a terminal-held hook `ask` (blocking tier too), oldest first between them.
  // Compare holds against the original blocker, never the page's date or tier.
  const lead = [...ranked.slice(0, 1), ...held.filter((h) => h.terminal)].sort((x, y) => byConsequence(x, y))[0];
  const next = (lead?.kind === "held" ? lead : decide[0]) ?? null;
  const highDecisionCandidates = decide.filter(
    (d) => d !== next && d.kind === "decision" && d.stakes === "high" && !!d.artifactId &&
      d.artifactId !== input.visibleSelectedArtifactId,
  );
  const highDecisionsBeyondNext = highDecisionCandidates.length;

  // Rule 1 — failure prefix.
  const prefix = FAILURE_ORDER.find(([key]) => system[key] === true)?.[1] ?? null;

  // Rule 2 — the primary slot.
  const primary: Attention["line"]["primary"] =
    next ? { lane: next.kind === "held" ? "held" : "decide", item: next }
    : flags.length ? { lane: "flag", item: flags[0]! }
    : waiting.length ? { lane: "waiting", item: waiting[0]! }
    : held.length ? { lane: "held", item: held[0]! }
    : { lane: "nothing", item: null };

  // Rule 3 — the summary. `Decide N` is the queue size and shows whenever Decide
  // is non-empty (the worked table's first row: `+N high decision · Decide N`);
  // every OTHER lane is omitted only when it holds the primary slot.
  const summary: Attention["line"]["summary"] = [];
  if (next && highDecisionsBeyondNext > 0) {
    summary.push({ lane: "high-decision", count: highDecisionsBeyondNext });
  }
  if (decide.length) summary.push({ lane: "decide", count: decide.length });
  if (flags.length && primary.lane !== "flag") summary.push({ lane: "flags", count: flags.length });
  if (waiting.length && primary.lane !== "waiting") summary.push({ lane: "waiting", count: waiting.length });
  if (held.length && primary.lane !== "held") summary.push({ lane: "held", count: held.length });
  if (read.length) summary.push({ lane: "read", count: read.length });

  // #430 slice 1 — demo/sample provenance, a label on the item (never a
  // priority: `next` was chosen above without it).
  const sessionOfArtifact = new Map(artifacts.map((a) => [a.id, a.sessionId] as const));
  for (const it of [...decide, ...read, ...flags, ...waiting]) {
    if (!it.artifactId || !sessionOfArtifact.has(it.artifactId)) continue;
    if (isDemoSession(sessionOfArtifact.get(it.artifactId) || undefined, input.sample)) it.demo = true;
  }

  // #457 D2 — name the session on every item when more than one is merged.
  // #465 N1 — …and on any item outside the displayed session, even when that
  // sibling is the only session contributing.
  const sessionIds = new Set(artifacts.map((a) => a.sessionId).filter(Boolean));
  const multi = sessionIds.size > 1;
  if (multi || displayedSessionId) {
    const sessionOf = new Map(artifacts.map((a) => [a.id, a.sessionId] as const));
    for (const it of [...decide, ...read, ...flags, ...waiting]) {
      const sid = it.ownerSessionId ?? (it.artifactId ? sessionOf.get(it.artifactId) : undefined);
      if (sid && (multi || sid !== displayedSessionId)) it.sessionLabel = input.sessionLabels?.[sid] ?? sid;
    }
  }

  return {
    next,
    highDecisionCandidates,
    highDecisionsBeyondNext,
    lanes: { decide, read, waiting, flags, held },
    line: { prefix, primary, summary },
  };
}

/** The pending draft members in the canonical Decide order. Holds may lead
 * `next`, but never enter artifact navigation or the draft count. Callers that
 * already computed attention can reuse it without duplicating its ranking. */
export function orderedPendingArtifacts(
  artifacts: Artifact[],
  attention: Attention = computeAttention({ artifacts }),
): Artifact[] {
  const byId = new Map(artifacts.map((a) => [a.id, a]));
  return attention.lanes.decide.flatMap((item) => {
    const artifact = byId.get(item.artifactId ?? item.id);
    return artifact ? [artifact] : [];
  });
}
