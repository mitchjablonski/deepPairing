import type { Artifact } from "@deeppairing/shared";
import { coercePlanContent } from "@deeppairing/shared";
import { CommentTrigger, AskTrigger } from "../CommentThread";
import { ArtifactVisuals } from "../ArtifactVisuals";
import { CommentableCode } from "../CommentableCode";
import { OpenInEditorLink } from "../OpenInEditor";
import { chainArtifactIds, useArtifactStore } from "../../stores/artifact";
import { useChainComments } from "../../hooks/useChainComments";
import { useReplayStore } from "../../stores/replay";
import { useWriteLock } from "../../hooks/useWriteLock";
import { useShallow } from "zustand/react/shallow";
import { ArtifactStatusActions } from "./ArtifactStatusActions";
import { ApproveRefusalNote, keyApproveRefusal, liveApproveRefusal, type KeyedApproveRefusal } from "./ApproveRefusalNote";
import { ExecutionStrip, StepStatusMarker, NON_EXECUTABLE_STATUSES, SupersededProgressCue, RevisionRequestedProgressCue, isClosedWithSuccessor } from "./ExecutionProgress";
import { computeLineDiff } from "../../lib/diff";
import { useEffect, useId, useMemo, useState } from "react";
import { useOfflineReason } from "../../hooks/useOfflineReason";
import { countPlanStepThreads, focusSourcePlanStep, groupPlanStepComments } from "../../lib/plan-step-comments";

/** Clickable badges that link to the finding artifacts that motivated a step */
function MotivatedByBadges({ labels }: { labels: string[] }) {
  // PF2 (verified) — subscribe to research artifacts only, with a length+ids
  // equality bail: the whole-array subscription re-rendered every badge row
  // on ANY artifact event (status flips, comments, unrelated types).
  const artifacts = useArtifactStore(
    useShallow((s) => s.artifacts.filter((a) => a.type === "research")),
  );
  const selectArtifact = useArtifactStore((s) => s.openArtifact);

  return (
    <div className="flex flex-wrap gap-1 mt-1.5">
      <span className="text-[10px] text-text-muted">From:</span>
      {labels.map((label, i) => {
        // Try to find matching research artifact by title
        const match = artifacts.find(
          (a) => a.type === "research" && a.title.toLowerCase().includes(label.toLowerCase()),
        ) ?? artifacts.find((a) => {
          // Defensive: `?.findings?.some` only guards null/undefined — a
          // research artifact whose `findings` is a non-array (string, etc.)
          // would throw "some is not a function" and crash the whole plan
          // detail view. A plan step's `motivatedBy` also legitimately carries
          // non-artifact-id labels (e.g. "REQ-1"), so no-match must degrade to
          // a plain badge, never throw.
          if (a.type !== "research") return false;
          const findings = (a.content as any)?.findings;
          if (!Array.isArray(findings)) return false;
          return findings.some((f: any) => f?.title?.toLowerCase?.().includes(label.toLowerCase()));
        });

        if (match) {
          return (
            <button
              key={i}
              onClick={() => selectArtifact(match.id)}
              className="px-1.5 py-0.5 bg-accent-amber-dim text-accent-amber rounded text-[10px]
                         hover:bg-accent-amber-dim/80 transition-colors cursor-pointer"
              title={`View finding: ${label}`}
            >
              {label} →
            </button>
          );
        }

        return (
          <span key={i} className="px-1.5 py-0.5 bg-accent-amber-dim text-accent-amber rounded text-[10px]">
            {label}
          </span>
        );
      })}
    </div>
  );
}

interface PlanArtifactProps {
  artifact: Artifact;
}

interface BranchStep {
  description: string;
  files?: (string | { filePath: string; description?: string; changeType?: string })[];
  reasoning: string;
}

interface PlanStep {
  description: string;
  // Optional per the schema — a step may touch no files (e.g. "run tests").
  files?: (string | { filePath: string; description?: string; changeType?: string })[];
  reasoning: string;
  // D10 (H2) — execution tracking, written by update_plan_progress.
  status?: "pending" | "in_progress" | "done" | "skipped";
  statusNote?: string;
  motivatedBy?: string[];
  // Skeleton plans — the SKEL[id] fence this step fills.
  skelId?: string;
  preview?: { before: string; after: string; filePath: string };
  condition?: string;
  branches?: BranchStep[];
}

function PlanStepPreview({ step, artifactId, stepIndex, readOnly }: { step: PlanStep; artifactId: string; stepIndex: number; readOnly: boolean }) {
  const diff = useMemo(() => {
    if (!step.preview?.before || !step.preview?.after) return null;
    return computeLineDiff(step.preview.before, step.preview.after);
    // PF2 (verified) — key on the STRINGS: plan_progress_updated replaces the
    // whole artifact, so [step.preview] (object identity) recomputed every
    // step's diff on every progress broadcast.
  }, [step.preview?.before, step.preview?.after]);

  if (!step.preview) return null;

  // If we have a diff, show unified view
  if (diff) {
    return (
      <div className="mt-2 font-mono text-[13px] leading-[20px] bg-surface-code rounded overflow-hidden">
        <div className="px-2 py-1 bg-surface-elevated text-[11px] text-text-muted border-b border-border-subtle">
          {step.preview.filePath}
        </div>
        {diff.map((line, i) => (
          <div
            key={i}
            className={`flex ${
              line.type === "removed"
                ? "bg-accent-red-dim/30"
                : line.type === "added"
                  ? "bg-accent-green-dim/30"
                  : ""
            }`}
          >
            <span className={`w-5 shrink-0 text-center py-0.5 select-none text-[11px] font-bold ${
              line.type === "removed" ? "text-accent-red" : line.type === "added" ? "text-accent-green" : "text-text-muted"
            }`}>
              {line.type === "removed" ? "-" : line.type === "added" ? "+" : " "}
            </span>
            <span className={`px-2 py-0.5 whitespace-pre flex-1 overflow-x-auto ${
              line.type === "removed" ? "text-accent-red line-through opacity-70" : line.type === "added" ? "text-text-primary" : "text-text-secondary"
            }`}>
              {line.content || " "}
            </span>
          </div>
        ))}
      </div>
    );
  }

  // Fallback: just show the after code
  return (
    <div className="mt-2">
      <CommentableCode
        code={step.preview.after || step.preview.before}
        lineStart={1}
        filePath={step.preview.filePath}
        artifactId={artifactId}
        targetContext={{ stepIndex }}
        readOnly={readOnly}
      />
    </div>
  );
}

export function PlanArtifact({ artifact }: PlanArtifactProps) {
  const offline = useOfflineReason(); // #487 review — act paths gate on the shared offline condition (#467)
  // Coercion boundary: `content.steps` is a guaranteed array and
  // `estimatedChanges` is a number OR a string (M1.3), so the renderer can
  // trust the shape and branch on the type below.
  const content = coercePlanContent(artifact.content);
  // Local PlanStep adds the UI-only condition/branches the coercer preserves.
  const steps = content.steps as unknown as PlanStep[];
  const comments = useChainComments(artifact.id);
  const artifacts = useArtifactStore((s) => s.artifacts);
  const stepCommentsByVersion = useMemo(() => groupPlanStepComments(comments), [comments]);
  const earlierNotesId = useId();
  const earlierNotes = useMemo(
    () => chainArtifactIds(artifacts, artifact.id).slice(1).flatMap((id) => {
      const source = artifacts.find((a) => a.id === id);
      const steps = stepCommentsByVersion.get(id);
      // #885 — every parentId ancestor is a genuine predecessor, whatever
      // status it ended in (superseded, revised, retracted, ...).
      if (source?.type !== "plan" || !steps) return [];
      const sourceSteps = coercePlanContent(source.content).steps;
      const headings = sourceSteps.map(({ description }) => description.trim().replace(/[ \t\r\n]+/g, " "));
      const headingCounts = new Map<string, number>();
      for (const heading of headings) {
        headingCounts.set(heading, (headingCounts.get(heading) ?? 0) + 1);
      }
      return Array.from(steps, ([stepIndex, notes]) => {
        const heading = headings[stepIndex] ?? "";
        const repeatedHeading = (headingCounts.get(heading) ?? 0) > 1;
        const reasoning = !heading || repeatedHeading ? sourceSteps[stepIndex]?.reasoning.trim() : undefined;
        return { source, stepIndex, heading, reasoning, ...countPlanStepThreads(notes) };
      });
    }),
    [artifact.id, artifacts, stepCommentsByVersion],
  );
  // #885 — unanswered threads apart from the rest: an all-resolved source must
  // not read as pending, and an agent reply (even a counterproposal) is only
  // "replied", never settled. Only the person's own resolve says "resolved".
  const earlierSum = (key: "total" | "unanswered" | "replied" | "resolved") =>
    earlierNotes.reduce((sum, note) => sum + note[key], 0);
  const updateArtifactStatus = useArtifactStore((s) => s.updateArtifactStatus);

  // Step acceptance state (only editable when draft)
  const [checkedSteps, setCheckedSteps] = useState<boolean[]>(
    () => steps.map(() => true),
  );

  // UX7c — reconcile to steps.length if the same artifact's steps change in
  // place (normally a revision supersedes into a new id + remounts, but an
  // in-place content update would otherwise leave new steps `undefined` →
  // struck-through/skipped). Preserve existing checks; default new steps to on.
  useEffect(() => {
    setCheckedSteps((prev) =>
      prev.length === steps.length ? prev : steps.map((_, i) => prev[i] ?? true),
    );
  // eslint-disable-next-line react-hooks/exhaustive-deps -- deliberate: re-sync checkbox state only when the step COUNT changes (in-place content updates preserve checks — see comment above)
  }, [steps.length]);

  const toggleStep = (index: number) => {
    if (artifact.status !== "draft") return;
    // #686 P2d — a refusal was for the previous step selection.
    setDeltaRefusal(null);
    setCheckedSteps((prev) => {
      const next = [...prev];
      next[index] = !next[index];
      return next;
    });
  };

  const replayActive = useReplayStore((st) => st.active);
  const hasUnchecked = checkedSteps.some((c) => !c);
  // #207 (I2 review) — the WRITE AXIS, via the shared useWriteLock hook: a
  // retracted (→ "closed") or replayed (→ "frozen") plan withholds its composers
  // (visuals + per-step ask/comment). Draft ("review") stays writable; approved
  // ("follow_up") STAYS late-commentable (the #187 lane — comments on an
  // approved/executing plan are new input, not a reopened review). Posted history
  // stays readable.
  const writeLocked = useWriteLock(artifact.status);

  // C1 — mirror ArtifactStatusActions.handleAction: a submitting guard (a
  // double-click double-POSTed) and a catch (the store re-throws after
  // toasting; unhandled it surfaced as a console rejection while the button
  // sat there looking untouched).
  const [approvingDeltas, setApprovingDeltas] = useState(false);
  // #686 P2d — a refused skeleton plan approve (stale view / open line comments).
  // #792 — keyed to the revision it answers: a live WS revision (or another
  // artifact in this pane) retires it along with its "Approve anyway".
  const [keyedDeltaRefusal, setDeltaRefusal] = useState<KeyedApproveRefusal | null>(null);
  const deltaRefusal = liveApproveRefusal(keyedDeltaRefusal, artifact);
  useEffect(() => {
    setDeltaRefusal((k) => (k && !liveApproveRefusal(k, artifact) ? null : k));
  // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on the artifact identity/revision only
  }, [artifact.id, artifact.updatedAt]);
  const handleApproveWithDeltas = async (acknowledgeOpenComments = false) => {
    if (offline) return; // #487 review — refused offline (the control is disabled too)
    if (approvingDeltas) return;
    const reviewedRevision = artifact.updatedAt;
    setDeltaRefusal(null);
    const accepted = checkedSteps.map((c, i) => c ? i : -1).filter((i) => i >= 0);
    const rejected = checkedSteps.map((c, i) => !c ? i : -1).filter((i) => i >= 0);

    const feedbackMsg = hasUnchecked
      ? `Plan approved with modifications: accepted steps [${accepted.join(",")}], removed steps [${rejected.join(",")}]`
      : undefined;

    setApprovingDeltas(true);
    try {
      await updateArtifactStatus(artifact.id, "approved", feedbackMsg, undefined, undefined, {
        inlineRefusal: true,
        reviewedRevision,
        ...(acknowledgeOpenComments ? { acknowledgeOpenComments: true } : {}),
      });
    } catch (err) {
      setDeltaRefusal(keyApproveRefusal(err, artifact.id, reviewedRevision));
      // store already toasted; keep the panel usable
    } finally {
      setApprovingDeltas(false);
    }
  };

  // Parity PR 4 — reshape: a newer version of a skeleton plan is a skeleton
  // CHANGE, so it reads as one and says fills are paused until approval.
  const isSkeletonPlan = steps.some((st) => typeof st?.skelId === "string" && st.skelId.length > 0);
  const reshaped = isSkeletonPlan && !!artifact.parentId && artifact.status === "draft";
  // #610 review L1 — "you approved" only when the previous version WAS approved.
  const parentWasApproved = useArtifactStore((st) => {
    if (!reshaped) return false;
    const parent = st.artifacts.find((a) => a.id === artifact.parentId);
    return !!parent && (parent.status === "approved" || !!parent.statusHistory?.some((h) => h.status === "approved"));
  });

  return (
    <div className="space-y-4">
      {reshaped && (
        <div
          role="note"
          data-skel-reshape="true"
          className="rounded-md border border-accent-amber/50 bg-accent-amber-dim/30 px-3 py-2 text-xs text-text-primary space-y-0.5"
        >
          <div className="font-semibold">
            {parentWasApproved
              ? `Skeleton change (v${artifact.version}): Claude reshaped the skeleton you approved.`
              : `Skeleton change (v${artifact.version}): Claude revised this skeleton before you approved it.`}
          </div>
          <div className="text-text-secondary">
            Re-review the new shape below. Fills are paused: until you approve this version, any edit to this plan&apos;s files asks you first.
          </div>
          {artifact.agentReasoning && <div className="text-text-muted italic">Why: {artifact.agentReasoning}</div>}
        </div>
      )}
      {/* Visuals frame the plan — diagrams / file maps / prototypes the human
          can comment on directly. Self-hides when the plan has none.
          #207 (I2 review) — composers withheld when the plan is retracted/
          terminal or replayed. */}
      <ArtifactVisuals artifactId={artifact.id} visuals={content.visuals ?? []} readOnly={writeLocked} skeletonSteps={steps} />

      {earlierNotes.length > 0 && (
        <section aria-label="Earlier plan step notes" className="space-y-1 text-xs text-text-secondary">
          <div data-testid="earlier-notes-summary">
            {replayActive
              // Replay draws the final comment snapshot, so a state breakdown
              // would show later replies and resolutions as current. Neutral count.
              ? <>Earlier notes ({earlierSum("total")})</>
              : <>
                Earlier notes: <span className={earlierSum("unanswered") > 0 ? "text-text-primary font-medium" : undefined}>{earlierSum("unanswered")} unanswered</span>
                {earlierSum("replied") > 0 && <> · {earlierSum("replied")} replied</>}
                {earlierSum("resolved") > 0 && <> · {earlierSum("resolved")} resolved by you</>}
              </>}
          </div>
          <div className="grid gap-2 sm:grid-cols-2">
            {earlierNotes.map(({ source, stepIndex, heading, reasoning, unanswered, replied, resolved }, index) => {
              const status = replayActive ? "" : [
                unanswered > 0 ? String(unanswered) + " unanswered" : "",
                replied > 0 ? String(replied) + " replied" : "",
                resolved > 0 ? String(resolved) + " resolved by you" : "",
              ].filter(Boolean).join(" · ");
              const detailsId = earlierNotesId + "-" + index;
              return (
                <button
                  key={source.id + ":" + stepIndex}
                  type="button"
                  aria-label={"View on v" + source.version + ", step " + (stepIndex + 1)}
                  aria-describedby={heading || reasoning || status ? detailsId : undefined}
                  onClick={() => focusSourcePlanStep(source.id, stepIndex)}
                  className="flex min-h-[44px] min-w-0 flex-col justify-center rounded border border-border-default bg-surface-elevated px-2.5 py-1.5 text-left hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-accent-blue"
                >
                  <span className="font-medium text-accent-blue">View on v{source.version} · step {stepIndex + 1}</span>
                  {(heading || reasoning || status) && (
                    <span id={detailsId} className="w-full">
                      {heading && <span className="line-clamp-2 break-words text-text-primary">{heading}</span>}
                      {reasoning && <span className="line-clamp-2 break-words text-text-primary">{reasoning}</span>}
                      {status && <span className="block text-text-secondary">{status}</span>}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </section>
      )}

      {steps.length > 0 && (
        <div className="space-y-3">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-semibold text-text-muted uppercase tracking-wide">
              Implementation Steps ({steps.length})
            </h3>
            {/* M1.3 — estimatedChanges is number|string. A number renders as
                "~N file changes"; a non-empty string (agents pass prose) renders
                verbatim. Empty/zero renders nothing. */}
            {(typeof content.estimatedChanges === "number"
              ? content.estimatedChanges > 0
              : typeof content.estimatedChanges === "string" && content.estimatedChanges.trim().length > 0) && (
              <span className="text-xs text-text-muted">
                {typeof content.estimatedChanges === "number"
                  ? `~${content.estimatedChanges} file changes`
                  : content.estimatedChanges}
              </span>
            )}
          </div>

          {/* D10 (H2) — the joint checklist strip. After approval the build
              phase was pure dead air; the agent now marks steps via
              update_plan_progress and this renders live. Only shows once
              ANY step carries a status (old plans stay untracked). */}
          {isClosedWithSuccessor(artifact.status) && steps.some((st) => st.status) && (
            <SupersededProgressCue noun="step" />
          )}
          {artifact.status === "revised" && steps.some((st) => st.status) && (
            <RevisionRequestedProgressCue noun="step" />
          )}
          {!NON_EXECUTABLE_STATUSES.includes(artifact.status) &&
            steps.some((st) => st.status) && (
            <ExecutionStrip items={steps} sessionId={artifact.sessionId} noun="step" />
          )}

          {steps.map((step, i) => {
            const stepComments = stepCommentsByVersion.get(artifact.id)?.get(i) ?? [];
            // A locked version (superseded, retracted, replayed) keeps its step
            // notes readable; outside replay the person can still resolve their
            // own open question there (#885) — only that comment, never a transfer.
            const showReadOnlyNotes = writeLocked && stepComments.length > 0;
            return (
              <div
                key={i}
                // X10 — landing target for `dp:focus-artifact` events that
                // carry a step-level anchor. See lib/comment-anchor.ts.
                data-comment-anchor={`step:${i}`}
                className="p-3 bg-surface-secondary rounded-lg border border-white/[0.06] hover:border-white/[0.1] transition-all duration-[180ms] ease-out"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="flex items-start gap-2 flex-1 min-w-0">
                    {/* #189 — partial-acceptance toggle (draft only). Renders as a
                        NEUTRAL numbered circle, NOT a pre-filled checkmark: a
                        draft plan is proposed work, none of it done, so a row of
                        blue check-marks read as "already completed". Included =
                        the plain numbered marker (same shape update_plan_progress
                        fills with a ✓ once a step is genuinely DONE); excluded =
                        struck + muted. The include/exclude semantics are
                        unchanged — only the glyph. */}
                    {artifact.status === "draft" ? (
                      <button
                        onClick={() => toggleStep(i)}
                        aria-pressed={checkedSteps[i]}
                        aria-label={checkedSteps[i]
                          ? `Step ${i + 1} — included; click to skip`
                          : `Step ${i + 1} — skipped; click to include`}
                        className={`shrink-0 w-5 h-5 rounded-full border flex items-center justify-center mt-0.5 text-xs font-bold transition-colors ${
                          checkedSteps[i]
                            ? "bg-accent-blue-dim text-accent-blue border-transparent hover:brightness-110"
                            : "bg-surface-elevated text-text-muted border-border-default line-through hover:border-text-muted"
                        }`}
                        title={checkedSteps[i] ? "Included — click to skip this step" : "Skipped — click to include this step"}
                      >
                        {i + 1}
                      </button>
                    ) : (
                      <StepStatusMarker index={i} status={step.status} />
                    )}
                    <div className={`flex-1 min-w-0 ${!checkedSteps[i] && artifact.status === "draft" ? "opacity-40 line-through" : ""}`}>
                      <p className="prose-field text-sm text-text-primary font-medium">
                        {step.skelId && (
                          <span
                            className="mr-1.5 rounded px-1 py-px font-mono text-2xs text-accent-blue bg-accent-blue-dim align-middle"
                            title={`Fills the SKEL[${step.skelId}] fence. While this step is in progress, edits outside it ask you first.`}
                          >
                            SKEL[{step.skelId}]
                          </span>
                        )}
                        {step.description}
                      </p>
                      <p className="prose-field text-xs text-text-muted mt-0.5">
                        {step.reasoning}
                      </p>
                      {step.statusNote && (
                        <p className="text-2xs text-accent-amber mt-0.5">{step.statusNote}</p>
                      )}

                      {/* Motivated by badges */}
                      {step.motivatedBy && step.motivatedBy.length > 0 && (
                        <MotivatedByBadges labels={step.motivatedBy} />
                      )}

                      {/* File list — `files` is optional in the schema (a step
                          like "run tests" touches none), so guard the access:
                          an unguarded `step.files.length` throws and crashes the
                          whole plan panel ("Failed to render") for a perfectly
                          valid plan. */}
                      {step.files && step.files.length > 0 && (
                        <div className="flex flex-wrap gap-1 mt-1.5">
                          {step.files.map((f, fIdx) => {
                            const filePath = typeof f === "string" ? f : f.filePath;
                            const desc = typeof f === "string" ? null : f.description;
                            const changeType = typeof f === "string" ? null : f.changeType;
                            const changeIcon = changeType === "create" ? "+" : changeType === "delete" ? "-" : "~";
                            return (
                              <span
                                key={fIdx}
                                className="inline-flex items-center gap-1 px-1.5 py-0.5 bg-surface-elevated text-text-secondary rounded text-[11px] font-mono"
                                title={desc ?? undefined}
                              >
                                {changeType && <span className="text-text-muted">{changeIcon}</span>}
                                {filePath}
                                <OpenInEditorLink filePath={filePath} line={1} />
                              </span>
                            );
                          })}
                        </div>
                      )}

                      {/* Before/after preview — unified diff when both exist */}
                      {step.preview && (
                        <PlanStepPreview step={step} artifactId={artifact.id} stepIndex={i} readOnly={writeLocked} />
                      )}

                      {/* Conditional branches */}
                      {step.condition && step.branches && step.branches.length > 0 && (
                        <div className="mt-2 ml-2 border-l-2 border-accent-amber/40 pl-3 space-y-2">
                          <div className="flex items-center gap-1.5">
                            <span className="px-1.5 py-0.5 bg-accent-amber-dim text-accent-amber text-2xs font-medium rounded">
                              If
                            </span>
                            <span className="text-xs text-text-secondary">{step.condition}</span>
                          </div>
                          {step.branches.map((branch, bi) => (
                            <div key={bi} className="p-2 bg-surface-elevated/50 rounded border border-white/[0.04]">
                              <p className="prose-field text-xs text-text-primary font-medium">{branch.description}</p>
                              <p className="prose-field text-2xs text-text-muted mt-0.5">{branch.reasoning}</p>
                              {branch.files && branch.files.length > 0 && (
                                <div className="flex flex-wrap gap-1 mt-1">
                                  {branch.files.map((f, fi) => {
                                    const fp = typeof f === "string" ? f : f.filePath;
                                    return (
                                      <span key={fi} className="px-1.5 py-0.5 bg-surface-elevated text-text-secondary rounded text-[11px] font-mono">
                                        {fp}
                                      </span>
                                    );
                                  })}
                                </div>
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                  {(!writeLocked || showReadOnlyNotes) && (
                    <div className="flex items-center gap-1 shrink-0">
                      {!writeLocked && (
                        <AskTrigger
                          artifactId={artifact.id}
                          target={{ stepIndex: i }}
                          scopedComments={stepComments}
                        />
                      )}
                      <CommentTrigger
                        artifactId={artifact.id}
                        target={{ stepIndex: i }}
                        existingCount={stepComments.length}
                        scopedComments={stepComments}
                        readOnly={writeLocked}
                        resolveOpenQuestions={writeLocked && !replayActive}
                      />
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Custom approve-with-step-deltas for plans. U3 — this is ADDITIVE: it
          used to REPLACE the whole action footer when any step was unchecked,
          so the human couldn't reject / request revision / respond / ask while
          a step was deselected. Now it sits above the standard actions, which
          always render. */}
      {/* F12 review — this custom approve is store-gated but the affordance
          sat right next to the read-only chip; hide it during replay. */}
      {artifact.status === "draft" && hasUnchecked && !replayActive && (
        <div className="pt-3 border-t border-border-default">
          <div className="flex items-center gap-2 mb-2">
            <span className="text-2xs text-accent-amber">
              {checkedSteps.filter((c) => !c).length} step{checkedSteps.filter((c) => !c).length > 1 ? "s" : ""} will be skipped
            </span>
          </div>
          <button
            title={offline ?? undefined}
            onClick={() => handleApproveWithDeltas()}
            disabled={(approvingDeltas) || !!offline}
            className="px-3 py-1.5 bg-accent-green text-white text-xs font-medium rounded
                       hover:bg-accent-green/80 disabled:opacity-50 transition-all duration-[180ms] ease-out press-scale"
          >
            {approvingDeltas ? "Approving…" : "Approve with modifications"}
          </button>
          {deltaRefusal && (
            <div className="mt-2">
              <ApproveRefusalNote
                refusal={deltaRefusal}
                disabled={approvingDeltas || !!offline}
                onDismiss={() => setDeltaRefusal(null)}
                onApproveAnyway={() => handleApproveWithDeltas(true)}
              />
            </div>
          )}
        </div>
      )}
      {/* While steps are unchecked, the approve path is "Approve with
          modifications" above — suppress the plain Approve so it can't silently
          approve the plan as-is and discard the deselections. */}
      <ArtifactStatusActions
        artifact={artifact}
        hideApprove={artifact.status === "draft" && hasUnchecked}
      />
    </div>
  );
}

