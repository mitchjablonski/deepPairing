import { useEffect, useRef, useState } from "react";
import { apiBase, safeFetch, sessionHeaders } from "../lib/api";
import { useOfflineReason } from "../hooks/useOfflineReason";
import { useConnectionStore } from "../stores/connection";
import { useReplayStore } from "../stores/replay";
import { useToastStore } from "../stores/toast";

export const END_REVIEW_CONFIRM_TEXT =
  "End this review? It becomes read-only: no more pages, options or revisions from the agent, and no more comments, " +
  "choices or verdicts from you. Pending comments stay readable but are not handled, cards you haven't answered stay " +
  "unanswered, and ending grants no approval.";

/**
 * #711 — the human End review action for the bound standalone review.
 *
 * Shown only while the daemon's catalog reports this tab's session as an OPEN
 * standalone review (`reviewState: "open"`), and never on a read-only view
 * (an ended review or a replayed frame). Misclick-safe: the first click only
 * opens an inline confirm; nothing is sent until "End review", which is
 * disabled while the request is in flight or the tab is offline. Escape
 * cancels. A typed failure (closing, lock busy, writes still settling) is a
 * toast naming the review, and the confirm stays open (Cancel refocused) so
 * you can retry. The confirm and in-flight state belong to the session they
 * were opened for: switching sessions neither carries "Ending…" over nor
 * closes the other review's confirm. On success the daemon's
 * `review_ended` frame drives ReviewEndedBanner; the response sets the same
 * state in case that frame was missed.
 */
export function EndReviewControl() {
  const sessionId = useConnectionStore((s) => s.sessionId);
  const reviewEnded = useConnectionStore((s) => s.reviewEnded);
  const reviewState = useConnectionStore((s) =>
    s.sessionId ? s.activeSessions.find((a) => a.sessionId === s.sessionId)?.reviewState : undefined);
  const reviewTitle = useConnectionStore((s) =>
    s.sessionId ? s.activeSessions.find((a) => a.sessionId === s.sessionId)?.title : undefined);
  const replayOn = useReplayStore((s) => s.active);
  const offline = useOfflineReason();
  // Keyed by session id, so the state never leaks onto another review.
  const [openFor, setOpenFor] = useState<string | null>(null);
  const [submittingFor, setSubmittingFor] = useState<string | null>(null);
  const open = sessionId !== null && openFor === sessionId;
  const submitting = sessionId !== null && submittingFor === sessionId;
  const openerRef = useRef<HTMLButtonElement | null>(null);
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  const refocus = useRef(false);

  useEffect(() => {
    if (!open && refocus.current) {
      refocus.current = false;
      openerRef.current?.focus();
    }
  }, [open]);

  if (!sessionId || reviewState !== "open" || reviewEnded || replayOn) return null;

  const cancel = () => {
    if (submitting) return;
    refocus.current = true;
    setOpenFor(null);
  };

  const confirm = async () => {
    if (submitting || offline) return;
    const target = sessionId;
    const label = reviewTitle && reviewTitle !== target ? `“${reviewTitle}”` : target;
    setSubmittingFor(target);
    try {
      const res = await safeFetch(`${apiBase()}/api/sessions/${encodeURIComponent(target)}/end-review`, {
        method: "POST",
        headers: sessionHeaders(target),
      });
      let endedAt: string | undefined;
      try {
        const body = await res.json() as { endedAt?: unknown };
        if (typeof body?.endedAt === "string") endedAt = body.endedAt;
      } catch { /* the review_ended frame still carries it */ }
      const conn = useConnectionStore.getState();
      if (conn.sessionId === target && !conn.reviewEnded) {
        useConnectionStore.setState({ reviewEnded: { ...(endedAt ? { endedAt } : {}), code: "session_ended" } });
      }
      setOpenFor((current) => (current === target ? null : current));
    } catch (err) {
      useToastStore.getState().push({
        kind: "error",
        title: `Couldn't end the review ${label}`,
        body: `${err instanceof Error ? err.message : "Try again."} The review is still open.`,
        ttl: 8000,
      });
      // Back to a focusable control inside the confirm, so Escape works.
      if (useConnectionStore.getState().sessionId === target) setTimeout(() => cancelRef.current?.focus(), 0);
    } finally {
      setSubmittingFor((current) => (current === target ? null : current));
    }
  };

  return (
    <div
      className="px-3 py-1 border-b border-border-subtle flex flex-wrap items-center justify-end gap-2"
      data-testid="end-review-control"
      onKeyDown={(e) => {
        if (open && e.key === "Escape" && !e.defaultPrevented) {
          e.preventDefault();
          cancel();
        }
      }}
    >
      {!open ? (
        <button
          ref={openerRef}
          type="button"
          onClick={() => setOpenFor(sessionId)}
          title="End this review and make it read-only (asks first)"
          className="px-1.5 py-0.5 rounded text-2xs text-text-muted hover:text-accent-red hover:bg-accent-red-dim/40 transition-colors cursor-pointer"
        >
          End review…
        </button>
      ) : (
        <div role="group" aria-label="End review" className="w-full flex flex-wrap items-center justify-end gap-2" data-testid="end-review-confirm">
          <p className="text-2xs text-text-secondary flex-1 min-w-48">{END_REVIEW_CONFIRM_TEXT}</p>
          <button
            ref={cancelRef}
            type="button"
            onClick={cancel}
            aria-disabled={submitting}
            autoFocus
            className="px-2 py-1 text-2xs text-text-muted hover:text-text-secondary cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => void confirm()}
            disabled={submitting || !!offline}
            title={offline ?? undefined}
            aria-busy={submitting}
            className="px-2 py-1 text-2xs text-text-inverse bg-accent-red hover:bg-accent-red/80 rounded press-scale cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {submitting ? "Ending…" : "End review"}
          </button>
        </div>
      )}
    </div>
  );
}
