import type { Comment, CommentTarget } from "@deeppairing/shared";
import { useArtifactStore } from "../stores/artifact";
import { scrollToAnchorAfterRender } from "./comment-anchor";
import { buildThreads } from "./threading";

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

export function focusSourcePlanStep(artifactId: string, stepIndex: number): void {
  const anchorKey = `step:${stepIndex}`;
  const handledByCompanion = !window.dispatchEvent(new CustomEvent("dp:focus-artifact", {
    detail: { artifactId, anchorKey, exact: true },
    cancelable: true,
  }));
  // A history-only tab shows the same artifact panel without the live rail
  // listener. Select its saved version directly.
  if (!handledByCompanion) {
    useArtifactStore.getState().openArtifactExact(artifactId);
    scrollToAnchorAfterRender(artifactId, anchorKey, true);
  }
}
