import type { Comment, CommentTarget } from "@deeppairing/shared";
import { useArtifactStore } from "../stores/artifact";
import { scrollToAnchorAfterRender } from "./comment-anchor";
import { buildThreads } from "./threading";
import { threadHasOpenQuestion } from "./unanswered";

export function planStepIndex(target: CommentTarget): number | undefined {
  if (target.lineStart != null || target.lineNumber != null || target.findingIndex != null) return;
  return target.stepIndex;
}

/** Plan steps are positional within a saved version. Replies inherit their root's scope. */
export function groupPlanStepComments(comments: Comment[]): Map<string, Map<number, Comment[]>> {
  const byVersion = new Map<string, Map<number, Comment[]>>();
  for (const { root, replies } of buildThreads(comments)) {
    const stepIndex = planStepIndex(root.target);
    if (root.parentCommentId || stepIndex == null) continue;
    const artifactId = root.target.artifactId;
    let steps = byVersion.get(artifactId);
    if (!steps) {
      steps = new Map();
      byVersion.set(artifactId, steps);
    }
    const stepComments = steps.get(stepIndex);
    if (stepComments) stepComments.push(root, ...replies);
    else steps.set(stepIndex, [root, ...replies]);
  }
  return byVersion;
}

const OPEN_SUGGESTION_STATES = new Set(["pending", "countered"]);

/**
 * #885 — whether a plan step thread still waits on the agent. Unanswered: an
 * open question (the shared unanswered rule), an open suggested edit, or a
 * plain human note with no agent message after it that was not resolved or
 * addressed.
 */
export function planThreadIsOpen(root: Comment, replies: Comment[]): boolean {
  if (threadHasOpenQuestion(root, replies)) return true;
  const thread = [root, ...replies];
  if (thread.some((c) => c.suggestion && OPEN_SUGGESTION_STATES.has(c.suggestion.state))) return true;
  let waitingNote = false;
  for (const c of thread) {
    if (c.author === "agent") waitingNote = false;
    else if ((c.intent ?? "comment") === "comment" && !c.humanResolvedAt && !c.addressedIn) waitingNote = true;
  }
  return waitingNote;
}

/**
 * Where a step thread stands, in words that never claim the person agreed:
 * an agent reply (even a counterproposal) is "replied", not settled. Only the
 * person's own Mark resolved counts as "resolved".
 */
export type PlanThreadState = "unanswered" | "replied" | "resolved";

export function planThreadState(root: Comment, replies: Comment[]): PlanThreadState {
  if (planThreadIsOpen(root, replies)) return "unanswered";
  const thread = [root, ...replies];
  // Resolution is per comment: only when the person resolved EVERY note of
  // their own in the thread does the thread read as resolved by them. One
  // resolved follow-up question never stands in for an unresolved root.
  const human = thread.filter((c) => c.author === "human");
  if (human.length > 0 && human.every((c) => c.humanResolvedAt)) return "resolved";
  return "replied";
}

export interface PlanStepThreadCounts { total: number; unanswered: number; replied: number; resolved: number }

/** Per-state thread counts for one step's notes (roots plus their replies). */
export function countPlanStepThreads(notes: Comment[]): PlanStepThreadCounts {
  const counts: PlanStepThreadCounts = { total: 0, unanswered: 0, replied: 0, resolved: 0 };
  for (const { root, replies } of buildThreads(notes)) {
    counts.total += 1;
    counts[planThreadState(root, replies)] += 1;
  }
  return counts;
}

/**
 * Select one exact saved version (never the live successor) and optionally
 * scroll to an anchor on it. The live app handles the event (closing the rail,
 * following in Focus view); a history-only tab has no listener, so select here.
 */
export function focusExactArtifact(artifactId: string, anchorKey?: string): void {
  const handledByCompanion = !window.dispatchEvent(new CustomEvent("dp:focus-artifact", {
    detail: { artifactId, anchorKey, exact: true },
    cancelable: true,
  }));
  if (!handledByCompanion) {
    useArtifactStore.getState().openArtifactExact(artifactId);
    if (anchorKey) scrollToAnchorAfterRender(artifactId, anchorKey, true);
  }
}

export function focusSourcePlanStep(artifactId: string, stepIndex: number): void {
  focusExactArtifact(artifactId, `step:${stepIndex}`);
}
