import { useEffect, useMemo, useState } from "react";
import { buildThreads, sessionCommentsFor } from "../lib/threading";
import { useConnectionStore } from "../stores/connection";
import { useReplayStore } from "../stores/replay";
import { timeAgo } from "../lib/time";
import type { Comment, Artifact } from "@deeppairing/shared";
import { useArtifactStore } from "../stores/artifact";
import { useModal } from "../hooks/useModal";
import { commentAnchorKey } from "../lib/comment-anchor";
import { focusSourcePlanStep, planStepIndex } from "../lib/plan-step-comments";
import { unansweredConversationQuestions } from "../lib/unanswered";
import { suggestionPill } from "../lib/suggestionPill";
import { ReplyModeToggle, type ReplyMode } from "./ReplyModeToggle";
import { WAITING_TONE } from "../lib/waitingTone";
import { useOfflineReason } from "../hooks/useOfflineReason";
import { useUnsavedText } from "../lib/unsavedText";

// W2 — "last opened" timestamp persisted to sessionStorage so we know
// which comments arrived since the user last looked at the rail. Stored
// per session-tab; survives drawer open/close cycles but resets when the
// tab is reloaded (which is when the artifact store rehydrates anyway).
const RAIL_LAST_OPENED_KEY = "dp:rail-last-opened-at";

function loadLastOpenedAt(): number {
  try {
    const raw = sessionStorage.getItem(RAIL_LAST_OPENED_KEY);
    if (!raw) return 0;
    const n = Number(raw);
    return Number.isFinite(n) ? n : 0;
  } catch { return 0; }
}

function saveLastOpenedAt(ms: number): void {
  try { sessionStorage.setItem(RAIL_LAST_OPENED_KEY, String(ms)); } catch {}
}

/**
 * W1 — Conversation rail.
 *
 * Why it exists: comments live on whichever artifact carries them and were
 * only visible when the user opened that artifact. In a multi-artifact
 * session (which the agent often produces all-at-once: findings + plan +
 * code_changes), Q&A scattered across artifacts left the user blind to
 * what was outstanding. This is a single chronological feed of every
 * comment + reply in the session, grouped by artifact and visually
 * threaded by parentCommentId.
 *
 * Click an artifact row → dispatches `dp:focus-artifact` (the same event the
 * `Jump to answer` toast uses) so the artifact panel selects it and
 * scrolls into view.
 */

interface ConversationRailProps {
  onClose: () => void;
  /** #430 PR 1c — open on the Unanswered filter (the Comment-threads button
   *  does, when questions are waiting). Defaults to "all". */
  initialFilter?: FilterMode;
}

// A bare comment ID need not be unique across workers. Don't depend on
// buildThreads retaining the original object references, either.
const questionKey = (comment: Comment) =>
  JSON.stringify([comment.sessionId, comment.target.artifactId, comment.id]);

interface ThreadedRow {
  comment: Comment;
  replies: Comment[];
  artifactId: string;
  unanswered: boolean;
}

/** Pick a short location tag from a comment's target — line range or
 *  finding-anchor — so the user can tell "auth.ts L23" vs "step 2"
 *  vs "freeform message" at a glance. */
function targetLabel(c: Comment, artifact?: Artifact): string {
  const t: any = c.target ?? {};
  if (t.artifactId === "__session__") return "session";
  if (typeof t.lineStart === "number") {
    const file = t.filePath ? `${String(t.filePath).split("/").pop()} ` : "";
    if (typeof t.lineEnd === "number" && t.lineEnd !== t.lineStart) {
      return `${file}L${t.lineStart}–L${t.lineEnd}`;
    }
    return `${file}L${t.lineStart}`;
  }
  if (typeof t.stepIndex === "number") return `step ${t.stepIndex + 1}`;
  if (typeof t.findingIndex === "number") return `finding ${t.findingIndex + 1}`;
  if (artifact) return artifact.type;
  return "comment";
}

type FilterMode = "all" | "unanswered";

export function ConversationRail({ onClose, initialFilter = "all" }: ConversationRailProps) {
  // D8 (M4) — relative timestamps froze at render ("30s ago" forever).
  // 30s tick, TurnIndicator's idiom; drives re-render only while mounted.
  const [, setNowTick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setNowTick((n) => n + 1), 30_000);
    return () => clearInterval(t);
  }, []);
  const { dialogProps } = useModal({ onClose });
  const artifacts = useArtifactStore((s) => s.artifacts);
  const commentsByArtifact = useArtifactStore((s) => s.comments);
  const boundSessionId = useConnectionStore((s) => s.sessionId);
  const replaySessionId = useReplayStore((s) => s.active ? s.sessionId : undefined);
  const sessionThreadOwner = replaySessionId === undefined ? boundSessionId : replaySessionId;
  // A reply on a newer artifact can settle an earlier question. Keep the
  // original artifact groups while calculating status across their versions.
  const openQuestions = useMemo(
    () => new Set(unansweredConversationQuestions(commentsByArtifact, sessionThreadOwner).map(questionKey)),
    [commentsByArtifact, sessionThreadOwner],
  );
  const unansweredQuestions = openQuestions.size;
  // W2 — filter state for the unanswered-only view. Default to "all" so a
  // first-time opener sees the full feed; switching to "unanswered"
  // collapses the list to just the human questions still waiting on a
  // reply, which is the triage surface most users will reach for.
  const [filter, setFilter] = useState<FilterMode>(initialFilter);

  // W2 — capture the previous "last opened" once on mount; we use it to
  // diff which comments arrived since. Then UPDATE the persisted value to
  // now, so the next open's "since" clock starts here. Effectively: while
  // the rail is open, every comment is "unread" relative to the moment we
  // opened it; close + reopen = fresh diff.
  const [previousLastOpenedAt, setPreviousLastOpenedAt] = useState<number>(() => loadLastOpenedAt());
  useEffect(() => { saveLastOpenedAt(Date.now()); }, []);


  // Build the threaded view:
  //   - Group comments by artifactId
  //   - Within each group: top-level comments (no parentCommentId) sorted
  //     newest-first, with their direct replies (parentCommentId === id)
  //     nested under them in chronological order (oldest reply first so
  //     the conversation reads naturally top-down).
  //   - Group order: most-recent activity wins — an artifact whose latest
  //     comment landed 30s ago floats above one with a 5m-old comment.
  //
  // No backend roundtrip: every comment is already in the artifact store
  // (hydrated on connect, broadcast on each comment_added).
  const grouped = useMemo(() => {
    type Group = {
      artifactId: string;
      artifact: Artifact | undefined;
      threads: ThreadedRow[];
      latestAt: number;
    };
    const groups: Group[] = [];
    const artifactById = new Map(artifacts.map((a) => [a.id, a]));

    for (const [artifactId, bucket] of Object.entries(commentsByArtifact)) {
      const comments = artifactId === "__session__" ? sessionCommentsFor(bucket ?? [], sessionThreadOwner) : bucket;
      if (!comments || comments.length === 0) continue;

      // F7 — transitive threads (shared lib): one-level nesting made the
      // rail's OWN Reply output invisible (it targets the last reply →
      // depth-2 → neither root nor rendered; unread counts missed it too).
      const threads: ThreadedRow[] = buildThreads(comments).map(({ root, replies }) => ({
        comment: root,
        replies,
        artifactId,
        unanswered: openQuestions.has(questionKey(root)) || replies.some((reply) => openQuestions.has(questionKey(reply))),
      }));
      // Newest top-level first within the group.
      threads.sort((a, b) => (b.comment.createdAt ?? "").localeCompare(a.comment.createdAt ?? ""));

      const latestAt = comments
        .map((c) => new Date(c.createdAt).getTime())
        .reduce((max, t) => (t > max ? t : max), 0);

      groups.push({ artifactId, artifact: artifactById.get(artifactId), threads, latestAt });
    }

    // Most-recent group wins.
    groups.sort((a, b) => b.latestAt - a.latestAt);
    return groups;
  }, [artifacts, commentsByArtifact, openQuestions, sessionThreadOwner]);

  const totalComments = useMemo(
    () => grouped.reduce((sum, g) => sum + g.threads.length + g.threads.reduce((s, t) => s + t.replies.length, 0), 0),
    [grouped],
  );
  const hasSessionConversation = grouped.some((g) => g.artifactId === "__session__");
  const artifactGroupCount = grouped.length - Number(hasSessionConversation);
  const commentLocation = artifactGroupCount === 0
    ? "in the session conversation"
    : `across ${artifactGroupCount} artifact${artifactGroupCount === 1 ? "" : "s"}${hasSessionConversation ? " and the session conversation" : ""}`;

  // Apply the current filter to the threads inside each group, keeping
  // group order intact. A group with zero threads after filtering drops
  // out of the visible list entirely.
  const visibleGrouped = useMemo(() => {
    if (filter === "all") return grouped;
    return grouped
      .map((g) => ({
        ...g,
        // #430 PR 1c — a THREAD is shown when it holds any open question.
        threads: g.threads.filter((t) => t.unanswered),
      }))
      .filter((g) => g.threads.length > 0);
  }, [grouped, filter]);

  // W2 — count comments whose createdAt is newer than the previous open.
  // Also bubble up per-group new-counts so each artifact header can show
  // a small pip when it has fresh activity.
  const isUnread = (c: Comment) => new Date(c.createdAt).getTime() > previousLastOpenedAt;
  const unreadByGroup = useMemo(() => {
    const map = new Map<string, number>();
    for (const g of grouped) {
      let n = 0;
      for (const t of g.threads) {
        if (isUnread(t.comment)) n++;
        for (const r of t.replies) if (isUnread(r)) n++;
      }
      if (n > 0) map.set(g.artifactId, n);
    }
    return map;
  // eslint-disable-next-line react-hooks/exhaustive-deps -- deliberate freeze: unread counts key on previousLastOpenedAt (the W2 read-marker semantics), not the isUnread closure identity
  }, [grouped, previousLastOpenedAt]);
  const totalUnread = useMemo(
    () => Array.from(unreadByGroup.values()).reduce((a, b) => a + b, 0),
    [unreadByGroup],
  );

  const focusArtifact = (artifactId: string) => {
    // Re-uses the existing focus event the question_answered toast wires.
    window.dispatchEvent(new CustomEvent("dp:focus-artifact", { detail: { artifactId } }));
  };

  // X10 — same as focusArtifact, but carries the comment's anchor through
  // so App.tsx can scroll the artifact to the exact line/step/finding
  // after it mounts. Falls back to a plain artifact-focus when the
  // comment doesn't anchor to anything specific.
  const focusComment = (artifactId: string, target: Comment["target"], artifact: Artifact | undefined) => {
    const stepIndex = planStepIndex(target);
    if (artifact?.type === "plan" && artifact.status === "superseded" &&
        target.artifactId === artifactId && stepIndex != null) {
      focusSourcePlanStep(artifactId, stepIndex);
      return;
    }
    const anchorKey = commentAnchorKey(target);
    window.dispatchEvent(
      new CustomEvent("dp:focus-artifact", {
        detail: { artifactId, anchorKey: anchorKey ?? undefined },
      }),
    );
  };

  return (
    <>
      <div className="fixed inset-0 z-50 bg-black/50 backdrop-blur-sm" onClick={onClose} />
      <div
        {...dialogProps}
        aria-label="Comment threads"
        className="fixed top-0 right-0 bottom-0 z-50 w-[480px] max-w-[92vw]
                   bg-surface-elevated border-l border-border-default shadow-2xl
                   overflow-y-auto focus:outline-none"
      >
        <div className="sticky top-0 flex flex-col gap-2 px-5 py-3 border-b border-border-default bg-surface-elevated z-10">
          <div className="flex items-center justify-between">
            <div>
              <h2 className="text-sm font-bold text-text-primary">
                Comment threads
                {totalUnread > 0 && (
                  <span
                    className="ml-2 inline-flex items-center justify-center min-w-[1.25rem] h-4 px-1.5 rounded-full bg-accent-blue-strong text-white text-[10px] font-semibold"
                    aria-label={`${totalUnread} new since last open`}
                    title={`${totalUnread} new since you last opened the rail`}
                  >
                    {totalUnread > 99 ? "99+" : totalUnread}
                  </span>
                )}
              </h2>
              <div className="text-2xs text-text-muted mt-0.5">
                {totalComments === 0
                  ? "No comment threads yet"
                  : `${totalComments} comment${totalComments === 1 ? "" : "s"} ${commentLocation}`}
                {unansweredQuestions > 0 && (
                  <span className={`ml-2 ${WAITING_TONE.text}`}>
                    · {unansweredQuestions} unanswered question{unansweredQuestions === 1 ? "" : "s"}
                  </span>
                )}
              </div>
            </div>
            <button
              onClick={onClose}
              className="text-text-muted hover:text-text-primary text-2xs"
              title="Close (Esc)"
            >
              Esc
            </button>
          </div>
          {/* W2 filter pills */}
          {totalComments > 0 && (
            <div className="flex items-center gap-1">
              <FilterPill
                active={filter === "all"}
                onClick={() => setFilter("all")}
                label="All"
                count={totalComments}
              />
              <FilterPill
                active={filter === "unanswered"}
                onClick={() => setFilter("unanswered")}
                label="Unanswered"
                count={unansweredQuestions}
                accent
              />
              {/* E3 (L5) — bulk-clear: granular-only clearing was triage
                  friction at volume. Resets the unread clock to now. */}
              {totalUnread > 0 && (
                <button
                  onClick={() => {
                    const now = Date.now();
                    setPreviousLastOpenedAt(now);
                    saveLastOpenedAt(now);
                  }}
                  className="ml-auto text-2xs text-text-muted hover:text-text-primary px-2 py-0.5 rounded hover:bg-surface-hover transition-colors"
                  title="Clear the unread markers on every thread"
                >
                  Mark all read
                </button>
              )}
            </div>
          )}
        </div>

        {visibleGrouped.length === 0 ? (
          <div className="p-8 text-center text-xs text-text-muted">
            {filter === "unanswered"
              ? "No unanswered questions. Switch to All to see the full feed."
              : <>No comments in this session yet. Click <span className="font-mono">+</span> on any line of evidence to start a thread.</>}
          </div>
        ) : (
          <div className="px-3 py-3 space-y-4">
            {visibleGrouped.map((g) => {
              const groupUnread = unreadByGroup.get(g.artifactId) ?? 0;
              const sessionGroup = g.artifactId === "__session__";
              const GroupHeader = sessionGroup ? "div" : "button";
              return (
                <div key={g.artifactId} className="rounded border border-border-default overflow-hidden">
                  <GroupHeader
                    onClick={sessionGroup ? undefined : () => focusArtifact(g.artifactId)}
                    className={`w-full flex items-center justify-between gap-2 px-3 py-2 bg-surface-secondary text-left ${
                      sessionGroup ? "" : "hover:bg-surface-hover transition-colors"
                    }`}
                    title={sessionGroup ? undefined : "Open this artifact"}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 text-2xs uppercase tracking-wide text-text-muted">
                        {sessionGroup
                          ? `${g.threads.length} ${g.threads.length === 1 ? "thread" : "threads"}`
                          : g.artifact?.type ?? "artifact"}
                        {groupUnread > 0 && (
                          <span
                            className="inline-flex items-center justify-center min-w-[1rem] h-3.5 px-1 rounded-full bg-accent-blue-strong text-white text-[9px] font-semibold normal-case tracking-normal"
                            aria-label={`${groupUnread} new`}
                          >
                            {groupUnread > 99 ? "99+" : groupUnread}
                          </span>
                        )}
                      </div>
                      <div className="text-xs text-text-primary truncate">
                        {sessionGroup ? "Session conversation" : g.artifact?.title ?? g.artifactId}
                      </div>
                    </div>
                    <span className="text-[10px] text-text-muted shrink-0">
                      {timeAgo(new Date(g.latestAt).toISOString())}
                    </span>
                  </GroupHeader>

                  {/* Threads in this group */}
                  <div className="divide-y divide-border-subtle">
                    {g.threads.map((t) => (
                      <ThreadEntry
                        key={t.comment.id}
                        thread={t}
                        artifact={g.artifact}
                        sessionThreadOwner={sessionThreadOwner}
                        onFocus={sessionGroup ? undefined : () => focusComment(g.artifactId, t.comment.target, g.artifact)}
                        isUnread={isUnread}
                      />
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </>
  );
}

function ThreadEntry({
  thread,
  artifact,
  sessionThreadOwner,
  onFocus,
  isUnread,
}: {
  thread: ThreadedRow;
  artifact: Artifact | undefined;
  sessionThreadOwner: string | null;
  onFocus?: () => void;
  isUnread: (c: Comment) => boolean;
}) {
  const offline = useOfflineReason(); // #477 — act paths gate on the shared offline condition (#467)
  const { comment, replies, unanswered } = thread;
  const submitComment = useArtifactStore((s) => s.submitComment);
  // F8 (M6, review-hardened) — liveness of the COMMENT's owning session,
  // not the tab's: in the merged view a dead foreign session's question
  // otherwise promised a check-in whenever the TAB was live (the M6 lie,
  // one hop over — F6 owner-routing precedent).
  const boundLive = useConnectionStore(
    (st) => st.activeSessions.find((x) => x.sessionId === comment.sessionId)?.live !== false,
  );
  // W2 — a thread is "fresh" if the parent OR any reply is unread. The
  // parent gets the dot regardless of which row is fresh; per-reply dots
  // make the diff readable when only the agent's answer is new.
  const threadHasUnread = isUnread(comment) || replies.some(isUnread);

  // Inline reply state. The newest agent reply (or the parent comment
  // itself if no replies yet but it's an agent comment) is the natural
  // reply target — that's how the user continues the thread.
  const [replyOpen, setReplyOpen] = useState(false);
  const [replyText, setReplyText] = useState("");
  useUnsavedText(`rail-reply:${comment.id}`, replyText); // #487 review (Fable) — Reload asks before discarding it
  const [replySubmitting, setReplySubmitting] = useState(false);
  // I4 — a reply defaults to a plain comment; the human can flip it to "Ask"
  // so the follow-up carries intent:"question" and re-flags the thread as
  // unanswered (the #130 rule only fires on a question follow-up).
  const [replyMode, setReplyMode] = useState<ReplyMode>("comment");

  // Pick the comment to reply to: the latest reply if any, else the parent.
  const replyTarget = replies.at(-1) ?? comment;

  const closeReply = () => {
    setReplyOpen(false);
    setReplyText("");
    setReplyMode("comment");
  };

  const submitReply = async () => {
    if (offline) return; // #477 — refused offline (the control is disabled too)
    // Session-level replies use the bound session at send time.
    // In replay let submitComment's read-only guard explain the refusal.
    if (!useReplayStore.getState().active && comment.target.artifactId === "__session__" &&
        (!sessionThreadOwner || useConnectionStore.getState().sessionId !== sessionThreadOwner)) return;
    const text = replyText.trim();
    if (!text || replySubmitting) return;
    setReplySubmitting(true);
    try {
      await submitComment(
        comment.target.artifactId,
        text,
        // Inherit the target so the reply lands at the same anchor as
        // the conversation it's continuing. Strip artifactId from
        // target since submitComment re-applies it.
        { ...(replyTarget.target ?? {}), artifactId: undefined } as any,
        // parentCommentId keeps it threaded; intent:"question" (opt-in) makes
        // it re-open the thread as awaiting the agent.
        { parentCommentId: replyTarget.id, ...(replyMode === "question" ? { intent: "question" as const } : {}) },
      );
      closeReply();
    } catch {
      // UX7d — store surfaced the error toast; keep the reply open + text for
      // retry instead of an unhandled rejection.
    } finally {
      setReplySubmitting(false);
    }
  };

  return (
    <div
      className={`px-3 py-2 transition-colors ${
        threadHasUnread ? "bg-accent-blue-dim/10" : ""
      }`}
    >
      <div
        role={onFocus ? "button" : undefined}
        tabIndex={onFocus ? 0 : undefined}
        onClick={onFocus}
        onKeyDown={onFocus && ((e) => {
          // W1 a11y — the precise-anchor jump was mouse-only (bare onClick div).
          // Make it keyboard-operable: Enter/Space activates like a button.
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            onFocus();
          }
        })}
        aria-label={onFocus ? `Open ${targetLabel(comment, artifact)} — jump to this comment` : undefined}
        className={onFocus ? "cursor-pointer hover:bg-surface-hover -mx-3 -my-2 px-3 py-2 rounded focus:outline-none focus:ring-1 focus:ring-accent-blue" : undefined}
        title={onFocus ? "Click to open this artifact" : undefined}
      >
        <CommentRow comment={comment} location={targetLabel(comment, artifact)} unread={isUnread(comment)} />
        {replies.length > 0 && (
          <div className="ml-4 mt-1.5 pl-3 border-l-2 border-border-default space-y-1.5">
            {replies.map((r) => (
              <CommentRow
                key={r.id}
                comment={r}
                location={targetLabel(r, artifact)}
                reply
                unread={isUnread(r)}
              />
            ))}
          </div>
        )}
        {unanswered && (
          <div className={`ml-4 mt-1 text-[10px] ${WAITING_TONE.text}`}>
            {/* F8 (M6) — don't promise a check-in on a dead session. */}
            {boundLive
              ? "⏳ awaiting the agent's answer — next check-in"
              : "⏳ unanswered — the agent exited; it'll be seen if the session resumes"}
          </div>
        )}
      </div>

      {/* Reply affordance — visible whenever there's an agent presence in
          the thread (either parent or any reply). Clicking opens an
          inline composer; submit posts a comment with parentCommentId
          pointing at the latest agent reply (or the parent if it's the
          agent), continuing the thread. */}
      {(comment.author === "agent" || replies.some((r) => r.author === "agent")) && (
        <div className="ml-4 mt-1.5">
          {replyOpen ? (
            <div
              className={`pl-3 border-l-2 space-y-1.5 ${
                replyMode === "question" ? "border-accent-violet/40" : "border-accent-blue/30"
              }`}
            >
              <ReplyModeToggle mode={replyMode} setMode={setReplyMode} />
              <textarea
                rows={2}
                autoFocus
                value={replyText}
                onChange={(e) => setReplyText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                    e.preventDefault();
                    submitReply();
                  }
                  if (e.key === "Escape") {
                    closeReply();
                  }
                }}
                placeholder={
                  replyMode === "question"
                    ? "Ask a follow-up question… (⌘⏎ to send, Esc to cancel)"
                    : "Continue the thread… (⌘⏎ to send, Esc to cancel)"
                }
                disabled={replySubmitting}
                className={`w-full px-2.5 py-1.5 bg-surface-secondary border border-border-default rounded text-2xs text-text-primary
                           placeholder-text-muted focus:outline-none focus:ring-1 resize-none ${
                             replyMode === "question" ? "focus:ring-accent-violet" : "focus:ring-accent-blue"
                           }`}
              />
              <div className="flex gap-1.5">
                <button
                  title={offline ?? undefined}
                  type="button"
                  onClick={submitReply}
                  disabled={(!replyText.trim() || replySubmitting) || !!offline}
                  className={`px-2.5 py-1 text-white text-2xs rounded disabled:bg-surface-elevated disabled:text-text-muted transition-colors ${
                    replyMode === "question"
                      ? "bg-accent-violet-strong hover:bg-accent-violet-strong-hover"
                      : "bg-accent-blue-strong hover:bg-accent-blue/80"
                  }`}
                >
                  {replyMode === "question" ? "Ask" : "Reply"}
                </button>
                <button
                  type="button"
                  onClick={closeReply}
                  className="px-2 py-1 text-2xs text-text-muted hover:text-text-secondary transition-colors"
                >
                  Cancel
                </button>
              </div>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setReplyOpen(true)}
              className="text-2xs text-accent-blue hover:underline opacity-70 hover:opacity-100 transition-opacity"
              title="Reply — continues the thread, agent will see it as a follow-up"
              aria-label="Reply in this thread"
            >
              ↳ Reply
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function CommentRow({
  comment,
  location,
  reply,
  unread,
}: {
  comment: Comment;
  location: string;
  reply?: boolean;
  unread?: boolean;
}) {
  const isAgent = comment.author === "agent";
  const isQuestion = (comment as any).intent === "question";
  const authorLabel = isAgent ? "Agent" : "You";
  // L4 (#202) — a suggested-edit thread carries a negotiation state; the rail
  // otherwise renders a countered suggestion as a plain resolved-looking thread.
  // Show a read-only state chip (same label + palette as SuggestionCard's pill)
  // so PENDING/COUNTERED/APPLIED/INSISTED reads consistently across surfaces.
  const pill = comment.suggestion ? suggestionPill(comment.suggestion) : null;
  return (
    <div>
      <div className="flex items-center gap-1.5 text-[10px] text-text-muted">
        {unread && (
          <span
            className="w-1.5 h-1.5 rounded-full bg-accent-blue shrink-0"
            aria-label="new since last open"
            title="new since you last opened the rail"
          />
        )}
        <span className={`font-semibold ${isAgent ? "text-text-secondary" : "text-accent-blue"}`}>
          {reply && <span className="opacity-60 mr-1">↳</span>}
          {authorLabel}
        </span>
        <span>·</span>
        <span>{timeAgo(comment.createdAt)}</span>
        <span>·</span>
        <span className="font-mono">{location}</span>
        {pill && (
          <span
            data-testid="rail-suggestion-state"
            className={`ml-1 px-1 py-px rounded font-bold tracking-wide text-[9px] ${pill.cls}`}
          >
            {pill.label}
          </span>
        )}
        {isQuestion && (
          <span className="ml-1 px-1 py-px rounded bg-accent-violet-dim text-accent-violet text-[9px]">
            ❓ question
          </span>
        )}
      </div>
      <div className={`mt-0.5 text-xs whitespace-pre-wrap break-words ${reply ? "text-text-secondary" : "text-text-primary"}`}>
        {comment.content}
      </div>
    </div>
  );
}

function FilterPill({
  active,
  onClick,
  label,
  count,
  accent,
}: {
  active: boolean;
  onClick: () => void;
  label: string;
  count: number;
  accent?: boolean;
}) {
  // #430 PR 1d — the accented pill is the Unanswered (waiting-on-agent) filter.
  const accentColor = accent ? WAITING_TONE.text : "text-accent-blue";
  const activeBg = accent ? "bg-accent-blue-dim" : "bg-accent-blue-dim/40";
  return (
    <button
      onClick={onClick}
      className={`flex items-center gap-1 px-2 py-0.5 rounded text-2xs transition-colors ${
        active
          ? `${activeBg} ${accentColor}`
          : "text-text-muted hover:text-text-secondary hover:bg-surface-hover"
      }`}
      aria-pressed={active}
    >
      <span>{label}</span>
      <span className={`text-[10px] ${active ? "opacity-90" : "opacity-60"}`}>{count}</span>
    </button>
  );
}
