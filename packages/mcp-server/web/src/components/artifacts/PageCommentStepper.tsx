import { forwardRef, useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import type { Comment, HtmlAnchor } from "@deeppairing/shared";
import { htmlAnchorKindLabel } from "../../lib/htmlAnchorDisplay";
import { stateLabel, type QueueEntry } from "../../lib/pageReviewQueue";
import { PinDot } from "./PageReviewQueue";

/**
 * #858 variant A — the floating comment stepper: "Comment N of M" with the
 * current comment, ‹ › (also `[` / `]`), Reply and Resolve, and "← List"
 * back to where you were in the list. It reads and moves the page's ONE
 * current comment (stores/commentNav) through its props, so the list's
 * highlight (and later the margin rail's) follows it.
 *
 * Docked, never over what it points at: the bar is sticky to the bottom of
 * the review area, and the page asks the frame to scroll the pin into the
 * upper part of the frame you can see ABOVE the bar. On a phone that makes
 * it a full-width bottom bar within thumb reach. Replying happens in the bar
 * itself, so nothing is ever inserted above the comment list.
 */

export interface PageCommentStepperProps {
  entry: QueueEntry;
  anchor: HtmlAnchor;
  /** Every reply in the comment's thread, oldest first ("Thread" shows them). */
  thread: readonly Comment[];
  /** 1-based position in the step order; 0 = not in the current filter. */
  position: number;
  total: number;
  onStep: (dir: 1 | -1) => void;
  onClose: () => void;
  /** Shown when the stepper was opened from the list. */
  onBackToList?: () => void;
  /** Bring the frame into view (it is scrolled away); omitted → hidden. */
  onShowOnPage?: () => void;
  /** The Resolve / Reopen action for this comment, if it has one. */
  action?: { kind: "resolve" | "reopen"; label: string; title: string } | null;
  onResolve?: () => void;
  /** Post a threaded reply. Omitted → read-only page, no Reply. */
  onReply?: (text: string) => Promise<void>;
  /** The bar changed height (Reply opened / closed): re-place the pin. */
  onResize?: () => void;
  offlineReason?: string | null;
}

const BTN =
  "shrink-0 px-2 py-1 rounded border border-border-default text-2xs text-text-secondary hover:bg-surface-elevated focus:outline-none focus-visible:ring-2 focus-visible:ring-accent-blue pointer-coarse:min-h-[max(44px,2.75rem)] pointer-coarse:min-w-[max(44px,2.75rem)] disabled:opacity-50 disabled:cursor-not-allowed";

export const PageCommentStepper = forwardRef<HTMLDivElement, PageCommentStepperProps>(function PageCommentStepper(
  { entry, anchor, thread, position, total, onStep, onClose, onBackToList, onShowOnPage, action, onResolve, onReply, onResize, offlineReason = null },
  ref,
) {
  const id = useId();
  const [replying, setReplying] = useState(false);
  const [threadOpen, setThreadOpen] = useState(false);
  const [text, setText] = useState("");
  // The comment a reply is being sent for (null = none in flight).
  const [sendingFor, setSendingFor] = useState<string | null>(null);
  const textRef = useRef<HTMLTextAreaElement>(null);
  const replyBtnRef = useRef<HTMLButtonElement>(null);
  const restoreReplyFocus = useRef(false);
  const commentId = entry.comment.id;
  // The live comment and text, for a send that completes after you moved on.
  const live = useRef({ commentId, text });
  live.current = { commentId, text };
  // A different comment: its own reply box and thread, closed.
  useEffect(() => {
    setReplying(false);
    setThreadOpen(false);
    setText("");
  }, [commentId]);
  const firstRender = useRef(true);
  useEffect(() => {
    if (firstRender.current) {
      firstRender.current = false;
      return;
    }
    onResize?.();
    if (replying) textRef.current?.focus?.({ preventScroll: true });
    else if (restoreReplyFocus.current) replyBtnRef.current?.focus?.({ preventScroll: true });
    restoreReplyFocus.current = false;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [replying, threadOpen]);
  const closeReply = () => {
    restoreReplyFocus.current = true;
    setReplying(false);
  };

  const sending = sendingFor === commentId;
  const send = async () => {
    const body = text.trim();
    if (!body || sendingFor !== null || !onReply || offlineReason) return;
    // Fenced to what was sent: a completion clears the box only if you are
    // still on this comment and haven't changed the text since.
    const sentFor = commentId;
    const sentText = text;
    setSendingFor(sentFor);
    try {
      await onReply(body);
      if (live.current.commentId === sentFor && live.current.text === sentText) {
        setText("");
        closeReply();
      }
    } catch {
      // The store surfaced the error; keep the text for a retry.
    } finally {
      setSendingFor((f) => (f === sentFor ? null : f));
    }
  };
  const onKeyDown = (e: ReactKeyboardEvent) => {
    if (e.key !== "Escape" || e.defaultPrevented) return;
    e.preventDefault();
    e.stopPropagation();
    if (replying) closeReply();
    else if (threadOpen) setThreadOpen(false);
    else onClose();
  };

  const quote = anchor.quote.trim();
  const chip = stateLabel(entry.state);
  return (
    <div
      ref={ref}
      role="region"
      aria-labelledby={`${id}-title`}
      onKeyDown={onKeyDown}
      className="sticky bottom-0 z-30 mt-3 -mx-0.5 rounded-t-lg sm:rounded-lg border border-accent-blue/40 bg-surface-elevated shadow-[0_-4px_16px_rgba(0,0,0,0.25)] px-3 py-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] space-y-1.5"
      data-testid="page-comment-stepper"
      data-comment-id={commentId}
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
        <div className="flex items-center gap-1" role="group" aria-label="Step through comments">
          <button type="button" onClick={() => onStep(-1)} disabled={total === 0} aria-label="Previous comment" aria-keyshortcuts="[" title="Previous comment ( [ )" className={BTN} data-testid="page-stepper-prev">
            ‹
          </button>
          <button type="button" onClick={() => onStep(1)} disabled={total === 0} aria-label="Next comment" aria-keyshortcuts="]" title="Next comment ( ] )" className={BTN} data-testid="page-stepper-next">
            ›
          </button>
        </div>
        <span id={`${id}-title`} className="text-xs font-semibold text-text-primary tabular-nums" data-testid="page-stepper-position">
          {position > 0 ? `Comment ${position} of ${total}` : `Not in this filter · ${total} ${total === 1 ? "comment" : "comments"}`}
        </span>
        <span className="flex-1" />
        {onBackToList && (
          <button type="button" onClick={onBackToList} title="Back to where you were in the comment list" className={BTN} data-testid="page-stepper-list">
            ← List
          </button>
        )}
        <button type="button" onClick={onClose} aria-label="Close the comment stepper" title="Close (Esc)" className={BTN} data-testid="page-stepper-close">
          ✕
        </button>
      </div>
      <div className="flex items-start gap-2 min-w-0">
        <PinDot n={entry.index + 1} state={entry.state} />
        <div className="flex-1 min-w-0 space-y-0.5">
          <div className="flex flex-wrap items-center gap-x-2 text-2xs text-text-muted">
            <span className="font-semibold text-text-secondary" title={chip.title}>{chip.text}</span>
            <span>{htmlAnchorKindLabel(anchor.kind)}</span>
            {quote && <span className="italic truncate max-w-[24ch] sm:max-w-[40ch]">“{quote}”</span>}
            {entry.replies > 0 && <span>· {entry.replies} {entry.replies === 1 ? "reply" : "replies"}</span>}
          </div>
          <p
            className={`text-xs text-text-primary break-words ${threadOpen ? "whitespace-pre-wrap" : "line-clamp-2 sm:line-clamp-3"}`}
            data-testid="page-stepper-text"
          >
            {entry.comment.content}
          </p>
        </div>
      </div>
      {threadOpen && (
        <ol
          className="max-h-[40vh] overflow-y-auto space-y-1.5 pl-7 pr-1"
          aria-label={`Replies to comment ${entry.index + 1}`}
          data-testid="page-stepper-thread"
        >
          {thread.length === 0 ? (
            <li className="text-2xs text-text-muted italic">No replies yet.</li>
          ) : (
            thread.map((r) => (
              <li key={r.id} className="text-xs border-l-2 border-border-default pl-2" data-testid="page-stepper-thread-reply">
                <span className="block text-2xs font-semibold text-text-muted">{r.author === "agent" ? "Agent" : "You"}</span>
                <span className="block text-text-primary whitespace-pre-wrap break-words">{r.content}</span>
              </li>
            ))
          )}
        </ol>
      )}
      <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => setThreadOpen((o) => !o)}
            aria-expanded={threadOpen}
            title={threadOpen ? "Hide the thread" : "Read the whole comment and every reply"}
            className={BTN}
            data-testid="page-stepper-thread-toggle"
          >
            {threadOpen ? "Hide thread" : `Thread${entry.replies > 0 ? ` (${entry.replies})` : ""}`}
          </button>
          {onShowOnPage && (
            <button type="button" onClick={onShowOnPage} title="Scroll up to the page, where this comment's spot is" className={BTN} data-testid="page-stepper-show">
              ↑ Show on page
            </button>
          )}
          <span className="flex-1" />
          {onReply && !replying && (
            <button
              ref={replyBtnRef}
              type="button"
              onClick={() => setReplying(true)}
              disabled={!!offlineReason}
              title={offlineReason ?? "Reply in this comment's thread"}
              className={BTN}
              data-testid="page-stepper-reply"
            >
              Reply
            </button>
          )}
          {action && onResolve && (
            <button
              type="button"
              onClick={() => {
                if (!offlineReason) onResolve();
              }}
              disabled={!!offlineReason}
              title={offlineReason ?? action.title}
              className={BTN}
              data-testid={action.kind === "resolve" ? "page-stepper-resolve" : "page-stepper-reopen"}
            >
              {action.label}
            </button>
          )}
      </div>
      {replying && onReply && (
        <div className="space-y-1.5" data-testid="page-stepper-reply-box">
          <textarea
            ref={textRef}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                void send();
              }
            }}
            rows={2}
            aria-label={`Reply to comment ${entry.index + 1}`}
            placeholder="Reply… (Ctrl/⌘+Enter to send, Esc to cancel)"
            className="w-full resize-y rounded border border-border-default bg-surface-primary px-2 py-1.5 text-xs text-text-primary focus:outline-none focus-visible:ring-2 focus-visible:ring-accent-blue"
          />
          <div className="flex justify-end gap-1.5">
            <button type="button" onClick={closeReply} className={BTN} data-testid="page-stepper-reply-cancel">
              Cancel
            </button>
            <button
              type="button"
              onClick={() => void send()}
              disabled={!text.trim() || sendingFor !== null || !!offlineReason}
              title={offlineReason ?? undefined}
              className={`${BTN} border-accent-blue bg-accent-blue-dim/40 text-text-primary`}
              data-testid="page-stepper-reply-send"
            >
              {sending ? "Sending…" : "Send reply"}
            </button>
          </div>
        </div>
      )}
    </div>
  );
});
