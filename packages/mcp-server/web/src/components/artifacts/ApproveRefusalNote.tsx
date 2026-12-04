import { ApiError } from "../../lib/api";

/**
 * #686 P2d — the daemon refused a skeleton plan approve. Shown in place, next
 * to the approve control (the optimistic flip was already rolled back):
 *  - stale_review: the plan changed after the tab rendered it; the store has
 *    already swapped in the current version, so a short note is enough.
 *  - open_line_comments: line/step comments are still unanswered. The only
 *    way through is a separate, explicitly worded second step that resends
 *    the approve with the acknowledgement.
 */
export type ApproveRefusal =
  | { kind: "stale_review" }
  | { kind: "open_line_comments"; count: number };

export function approveRefusalOf(err: unknown): ApproveRefusal | null {
  if (!(err instanceof ApiError)) return null;
  if (err.code === "stale_review") return { kind: "stale_review" };
  if (err.code === "open_line_comments") {
    const n = err.details?.openCount;
    return { kind: "open_line_comments", count: typeof n === "number" && n > 0 ? n : 1 };
  }
  return null;
}

export function ApproveRefusalNote({
  refusal,
  onApproveAnyway,
  onDismiss,
  disabled,
}: {
  refusal: ApproveRefusal;
  onApproveAnyway: () => void;
  onDismiss: () => void;
  disabled?: boolean;
}) {
  if (refusal.kind === "stale_review") {
    return (
      <div
        role="status"
        data-testid="approve-refusal-stale"
        className="flex items-center gap-2 p-2.5 rounded border border-accent-amber/40 bg-accent-amber-dim/15 text-2xs text-text-secondary"
      >
        <span>
          <span className="text-accent-amber font-semibold">This plan changed after you opened it.</span>{" "}
          It now shows the current version. Review it before approving.
        </span>
        <button onClick={onDismiss} className="ml-auto text-2xs text-text-muted hover:text-text-secondary">
          OK
        </button>
      </div>
    );
  }
  const n = refusal.count;
  const noun = `${n} comment${n === 1 ? "" : "s"}`;
  return (
    <div
      role="status"
      data-testid="approve-refusal-open-comments"
      className="space-y-1.5 p-2.5 rounded border border-accent-amber/40 bg-accent-amber-dim/15"
    >
      <div className="text-2xs text-text-secondary">
        <span className="text-accent-amber font-semibold">
          Not approved: {noun} on this plan {n === 1 ? "is" : "are"} unanswered.
        </span>{" "}
        Wait for a reply or resolve {n === 1 ? "it" : "them"} first, or approve anyway.
      </div>
      <div className="flex items-center gap-2">
        <button
          onClick={onDismiss}
          disabled={disabled}
          className="text-2xs text-text-muted hover:text-text-secondary"
        >
          Keep reviewing
        </button>
        <button
          onClick={onApproveAnyway}
          disabled={disabled}
          data-testid="approve-anyway-open-comments"
          className="ml-auto px-2.5 py-1 text-2xs font-medium text-accent-amber rounded border border-accent-amber/50
                     hover:bg-accent-amber-dim disabled:opacity-50 transition-all duration-[180ms] ease-out press-scale"
          title="Approve this plan even though your line comments haven't been answered"
        >
          Approve anyway — {noun} unanswered
        </button>
      </div>
    </div>
  );
}
