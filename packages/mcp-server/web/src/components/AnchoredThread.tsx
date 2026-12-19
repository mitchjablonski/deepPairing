import { useId, useMemo, useState } from "react";
import type { Comment } from "@deeppairing/shared";
import { buildThreads } from "../lib/threading";
import { useReplayStore } from "../stores/replay";
import { CommentThread } from "./CommentThread";

/** A finding's bare verdict ("Approved — finding #2") repeats the verdict chip. */
const BARE_VERDICT = /^(Approved|Needs revision|Rejected) — finding #\d+$/;

/** The comments on one part that are worth showing under it. */
export function visibleAnchoredComments(comments: Comment[]): Comment[] {
  return buildThreads(comments).flatMap(({ root, replies }) =>
    replies.length === 0 && root.target?.sectionId === "verdict" && BARE_VERDICT.test(root.content)
      ? []
      : [root, ...replies],
  );
}

/**
 * The conversation on one part of an artifact (a finding, passage, plan step or
 * requirement), open under that part so the agent's replies can be read without
 * finding the comment button first. Read-only: writing stays with the part's
 * own Ask and Comment buttons.
 */
export function AnchoredThread({
  artifactId,
  comments,
  label,
  keepVerdicts = false,
}: {
  artifactId: string;
  comments: Comment[];
  /** What the comments are on, shown on the toggle. */
  label: string;
  /** Show bare verdicts too: there is no verdict chip for this part. */
  keepVerdicts?: boolean;
}) {
  const [open, setOpen] = useState(true);
  const bodyId = useId();
  // Replay refuses writes, so it offers none (as plan steps do, #885).
  const replaying = useReplayStore((s) => s.active);
  const shown = useMemo(() => (keepVerdicts ? comments : visibleAnchoredComments(comments)), [comments, keepVerdicts]);
  if (shown.length === 0) return null;
  const count = `${shown.length} comment${shown.length === 1 ? "" : "s"}`;
  return (
    <div className="mt-2 pt-2 border-t border-border-subtle" data-testid="anchored-thread">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        aria-controls={open ? bodyId : undefined}
        title={label}
        className="inline-flex items-center max-w-full min-h-[24px] text-2xs text-text-muted hover:text-text-secondary"
      >
        {/* The part is named: a finding and its excerpt can each have a thread here. */}
        <span className="min-w-0 truncate">{`${open ? "Hide" : "Show"} ${count} on ${label}`}</span>
      </button>
      {open && (
        <div id={bodyId} className="mt-1 max-h-96 overflow-y-auto">
          <CommentThread artifactId={artifactId} comments={shown} readOnly resolveOpenQuestions={!replaying} />
        </div>
      )}
    </div>
  );
}
