import { forwardRef, useCallback, useEffect, useId, useImperativeHandle, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from "react";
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

/** What the page can ask of the dock (Escape from outside it). */
export interface PageCommentStepperControl {
  /** Close the innermost open layer (the reply box, then the thread) and
   *  return true; false when only the dock itself is left to close. Focus
   *  moves to the layer's button only when `restoreFocus` (Escape pressed
   *  inside the dock); from the list or the page it stays where it is. */
  dismissInner: (restoreFocus?: boolean) => boolean;
  /** Put focus on the bar's first action for this comment: Reply, else
   *  Resolve / Reopen, else the thread toggle (opened from the rail by
   *  keyboard, whose button went away). */
  focusEntry: () => void;
}

export interface PageCommentStepperProps {
  /** Imperative handle for the page's own Escape routing. */
  controlRef?: RefObject<PageCommentStepperControl | null>;
  /** The most the dock may grow to (px): about two thirds of the review
   *  scroller, so its controls always stay on screen. */
  maxHeight?: number | null;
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
  /** The reviewer expanded or collapsed part of the bar: re-place the pin. */
  onResize?: () => void;
  offlineReason?: string | null;
  /** The reply box opened / closed (also closed when the bar goes). */
  onReplyingChange?: (open: boolean) => void;
}

const BTN =
  "shrink-0 px-2 py-1 rounded border border-border-default text-2xs text-text-secondary hover:bg-surface-elevated focus:outline-none focus-visible:ring-2 focus-visible:ring-accent-blue pointer-coarse:min-h-[max(44px,2.75rem)] pointer-coarse:min-w-[max(44px,2.75rem)] disabled:opacity-50 disabled:cursor-not-allowed";

type RemovedWriteFocus = { kind: "reply" | "resolve"; element: HTMLElement };

/** A ref cleanup sees focus before React removes the control from the DOM. */
function useWriteControlRef<T extends HTMLElement>(
  kind: RemovedWriteFocus["kind"],
  removedFocusRef: RefObject<RemovedWriteFocus | null>,
  controlRef?: RefObject<T | null>,
) {
  return useCallback((element: T | null) => {
    if (controlRef) controlRef.current = element;
    if (!element) return;
    return () => {
      if (element.contains(element.ownerDocument.activeElement)) {
        removedFocusRef.current = { kind, element };
      }
      if (controlRef) controlRef.current = null;
    };
  }, [kind, removedFocusRef, controlRef]);
}

export const PageCommentStepper = forwardRef<HTMLDivElement, PageCommentStepperProps>(function PageCommentStepper(
  { entry, anchor, thread, position, total, onStep, onClose, onBackToList, onShowOnPage, action, onResolve, onReply, onResize, offlineReason = null, controlRef, maxHeight = null, onReplyingChange },
  ref,
) {
  const id = useId();
  const [replying, setReplying] = useState(false);
  // null = automatic: open once there's a reply to read.
  const [threadPick, setThreadPick] = useState<boolean | null>(null);
  const threadOpen = threadPick ?? thread.length > 0;
  const [text, setText] = useState("");
  // The comment a reply is being sent for (null = none in flight).
  const [sendingFor, setSendingFor] = useState<string | null>(null);
  const textRef = useRef<HTMLTextAreaElement>(null);
  const replyBoxRef = useRef<HTMLDivElement>(null);
  const replyBtnRef = useRef<HTMLButtonElement>(null);
  const resolveBtnRef = useRef<HTMLButtonElement>(null);
  const threadBtnRef = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef<"reply" | "thread" | null>(null);
  const commentId = entry.comment.id;
  // The draft's revision: bumped by every edit and every move to another
  // comment. A send's completion clears the box only if the revision it was
  // sent at is still current, so text typed (or re-typed) since is kept.
  const draftRev = useRef(0);
  // A different comment: close the reply box and restore automatic thread visibility.
  useEffect(() => {
    draftRev.current++;
    setReplying(false);
    setThreadPick(null);
    setText("");
  }, [commentId]);
  const replyOpen = replying && !!onReply;
  const removedFocusRef = useRef<RemovedWriteFocus | null>(null);
  const attachReplyButton = useWriteControlRef("reply", removedFocusRef, replyBtnRef);
  const attachResolveButton = useWriteControlRef("resolve", removedFocusRef, resolveBtnRef);
  const attachReplyBox = useWriteControlRef("reply", removedFocusRef, replyBoxRef);
  useLayoutEffect(() => {
    const removed = removedFocusRef.current;
    removedFocusRef.current = null;

    if (!onReply) {
      if (restoreFocus.current === "reply") restoreFocus.current = null;
      if (replying) setReplying(false);
    }

    if (!removed || removed.element.isConnected) return;
    const lostAction = removed.kind === "reply" ? !onReply : !action || !onResolve;
    const doc = removed.element.ownerDocument;
    if (lostAction && doc.activeElement === doc.body) {
      threadBtnRef.current?.focus({ preventScroll: true });
    }
  });
  const firstRender = useRef(true);
  useEffect(() => {
    if (firstRender.current) {
      firstRender.current = false;
      return;
    }
    onResize?.();
    if (replyOpen) textRef.current?.focus?.({ preventScroll: true });
    else if (restoreFocus.current === "reply") {
      const button = replyBtnRef.current;
      if (button && button.ownerDocument.activeElement === button.ownerDocument.body) {
        button.focus({ preventScroll: true });
      }
    }
    if (restoreFocus.current === "thread") threadBtnRef.current?.focus?.({ preventScroll: true });
    restoreFocus.current = null;
    // An automatic change in thread visibility must leave focus and the page where they are.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [replyOpen, threadPick]);
  const closeReply = (restore = true) => {
    restoreFocus.current = restore ? "reply" : null;
    setReplying(false);
  };
  const closeThread = () => {
    restoreFocus.current = "thread";
    setThreadPick(false);
  };
  /** One dismissal order everywhere: reply box, then thread, then the dock. */
  const dismissInner = (restore = true): boolean => {
    if (replyOpen) closeReply(restore);
    // A thread that opened by itself isn't a layer to dismiss first.
    else if (threadPick === true) closeThread();
    else return false;
    if (!restore) restoreFocus.current = null;
    return true;
  };
  const focusEntry = () => {
    const usable = (b: HTMLButtonElement | null) => (b && !b.disabled ? b : null);
    (usable(replyBtnRef.current) ?? usable(resolveBtnRef.current) ?? threadBtnRef.current)?.focus?.({ preventScroll: true });
  };
  useImperativeHandle(controlRef, () => ({ dismissInner, focusEntry }));
  // While this reply box is open the general message box steps back (one
  // place to reply to a comment); it comes back when this one closes.
  const onReplyingRef = useRef(onReplyingChange);
  onReplyingRef.current = onReplyingChange;
  useEffect(() => {
    if (!replyOpen) return;
    onReplyingRef.current?.(true);
    return () => onReplyingRef.current?.(false);
  }, [replyOpen]);

  const sending = sendingFor === commentId;
  const send = async () => {
    const body = text.trim();
    if (!body || sendingFor !== null || !onReply || offlineReason) return;
    const sentFor = commentId;
    const sentRev = draftRev.current;
    const sentBox = replyBoxRef.current;
    setSendingFor(sentFor);
    try {
      await onReply(body);
      if (draftRev.current === sentRev) {
        setText("");
        // Sending and dismissing are separate. The unchanged draft was sent
        // even if End removed its editor. Only the original editor may close.
        if (sentBox && replyBoxRef.current === sentBox) {
          closeReply(sentBox.contains(sentBox.ownerDocument.activeElement));
        }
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
    if (!dismissInner()) onClose();
  };

  const quote = anchor.quote.trim();
  const chip = stateLabel(entry.state);
  return (
    <div
      ref={ref}
      role="region"
      aria-labelledby={`${id}-title`}
      onKeyDown={onKeyDown}
      // A flex column capped to the scroller: the header (step, List, close)
      // and the actions stay put; only the comment and thread body scrolls.
      style={{ maxHeight: maxHeight && maxHeight > 0 ? `${maxHeight}px` : "60vh" }}
      className="sticky bottom-0 z-30 mt-3 -mx-0.5 flex flex-col gap-1.5 rounded-t-lg sm:rounded-lg border border-accent-blue/40 bg-surface-elevated shadow-[0_-4px_16px_rgba(0,0,0,0.25)] px-3 py-2 pb-[max(0.5rem,env(safe-area-inset-bottom))]"
      data-testid="page-comment-stepper"
      data-comment-id={commentId}
    >
      <div className="shrink-0 flex flex-wrap items-center gap-x-2 gap-y-1.5">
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
      <div key={commentId} className="min-h-0 flex-1 overflow-y-auto space-y-1.5 pr-1" data-testid="page-stepper-body">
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
          className="space-y-1.5 pl-7"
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
      </div>
      <div className="shrink-0 flex flex-wrap items-center gap-1.5">
          <button
            ref={threadBtnRef}
            type="button"
            onClick={() => (threadOpen ? closeThread() : setThreadPick(true))}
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
          {onReply && !replyOpen && (
            <button
              ref={attachReplyButton}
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
              ref={attachResolveButton}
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
      {replyOpen && (
        <div ref={attachReplyBox} className="shrink-0 space-y-1.5" data-testid="page-stepper-reply-box">
          <textarea
            ref={textRef}
            value={text}
            onChange={(e) => {
              draftRev.current++;
              setText(e.target.value);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                void send();
              }
            }}
            rows={2}
            // Resizable, but never taller than a third of the dock's cap, so
            // Cancel and Send stay on screen; longer text scrolls inside it.
            style={{ maxHeight: maxHeight && maxHeight > 0 ? `${Math.max(48, Math.floor(maxHeight / 3))}px` : "20vh" }}
            aria-label={`Reply to comment ${entry.index + 1}`}
            placeholder="Reply… (Ctrl/⌘+Enter to send, Esc to cancel)"
            className="w-full resize-y overflow-y-auto rounded border border-border-default bg-surface-primary px-2 py-1.5 text-xs text-text-primary focus:outline-none focus-visible:ring-2 focus-visible:ring-accent-blue"
          />
          <div className="flex justify-end gap-1.5">
            <button type="button" onClick={() => closeReply()} className={BTN} data-testid="page-stepper-reply-cancel">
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
