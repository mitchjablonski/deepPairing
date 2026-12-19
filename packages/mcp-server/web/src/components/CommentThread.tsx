import { Fragment, useEffect, useRef, useState } from "react";
import { buildThreads } from "../lib/threading";
import { formatClockTime as formatTime } from "../lib/time";
import { useDraft, clearDraftIfUnchanged, isDraftSending, markDraftSending, useDraftSending } from "../hooks/useDraft";
import { useDismissOnOutside } from "../hooks/useDismissOnOutside";
import type { Comment, CommentTarget } from "@deeppairing/shared";
import { useArtifactStore, rootArtifactId, commentPriorVersion } from "../stores/artifact";
import { useChainComments } from "../hooks/useChainComments";
import { useSentFlash } from "../hooks/useSentFlash";
import { SimpleMarkdown } from "./SimpleMarkdown";
import { isSessionLive, useConnectionStore } from "../stores/connection";
import { unansweredQuestionIds } from "../lib/unanswered";
// #180 — the SHARED carryover marker. Value import of the PRESENTATIONAL badge
// only (never computeCarryover), so the entry chunk stays free of the Zod
// coercion the read-model needs — the D6 lazy-Zod split. `CarryoverState` is a
// type-only import (erased at build).
import { CarryoverBadge } from "./decision/CarryoverBadge";
import type { CarryoverState } from "./decision/carryover";
import { SpeechIcon } from "./icons/ArtifactIcons";
import { WAITING_TONE } from "../lib/waitingTone";
import { useOfflineReason } from "../hooks/useOfflineReason";
import { useUnsavedText } from "../lib/unsavedText";
import { htmlAnchorKindLabel } from "../lib/htmlAnchorDisplay";

interface CommentThreadProps {
  artifactId: string;
  comments: Comment[];
  // SP4 — Partial<CommentTarget> instead of a hand-rolled subset that drifted
  // from the schema and forced `as any` reads on optionId/sectionId/visualId.
  target?: Partial<CommentTarget>;
  // #164 — the open-question sections reuse this thread inline as the primary
  // "answer this question" surface, so let the caller re-voice the composer as
  // an answer box (placeholder + submit label + a real accessible name on the
  // textarea) instead of the generic "Add a comment…". All optional — omitted
  // everywhere else, so existing call sites are byte-for-byte unchanged.
  placeholder?: string;
  submitLabel?: string;
  textareaLabel?: string;
  // #164 round 2 — when set, the composer grows a SECOND submit button that
  // posts the same input with intent:"question" (the AskTrigger path's
  // semantics: check_feedback's question-priority lane + the awaiting-answer
  // state). The user types once and chooses Answer vs Ask at submit time —
  // no separate popover to reach the ask path.
  secondarySubmitLabel?: string;
  secondarySubmitTitle?: string;
  // Roomier layout for a narrow side-rail (the decision workbench): a taller,
  // auto-growing, larger-text composer stacked above its buttons, and posted
  // comments in readable `text-sm`. Off everywhere else, so the dense inline
  // threads (line comments, plan/spec) stay byte-for-byte unchanged.
  roomy?: boolean;
  // #180 — an optional per-comment carryover resolver. Passed ONLY by the
  // default decision surfaces (the ArtifactPanel decision-comment thread); when
  // it returns a non-`none` state for a comment, the richer CARRIED / STALE /
  // ORPHAN badge renders in place of the generic "from vN" chip (no two
  // conflicting version indicators). Omitted everywhere else, so every other
  // thread — including the workbench's own rail, which shows its marker at the
  // anchor level — is byte-for-byte unchanged.
  carryoverFor?: (comment: Comment) => CarryoverState;
  // #190 A2 — an external prefill signal. A caller (the explainer's
  // suggestedQuestions chips) bumps `nonce` with the chip's `text` to drop that
  // text into the composer and focus it, so a one-click chip seeds the
  // ask-anything box. Optional + nonce-gated so it fires only on a fresh click,
  // never clobbering an in-progress draft on every render. Omitted everywhere
  // else, so existing threads are byte-for-byte unchanged.
  prefill?: { text: string; nonce: number };
  // #193 E2 — a bare focus signal (no text): bump this number to focus + scroll
  // the composer into view WITHOUT touching the draft. The explainer's "Ask
  // more" acknowledge button uses it to jump the reader to the ask-anything box.
  // Nonce-gated like `prefill`, so it fires only on a fresh bump. Omitted
  // everywhere else → existing threads unchanged.
  focusSignal?: number;
  // #204 (UX L2) — a read-only thread: the posted comments stay fully readable
  // (history), but the composer (textarea + submit buttons) is withheld. Set by
  // ArtifactPanel for a retracted/terminal (reviewLifecycle "closed") or replayed
  // ("frozen") artifact, so a draft the agent took back can't invite new writes.
  // Omitted everywhere else → existing threads byte-for-byte unchanged.
  readOnly?: boolean;
  // Focus-on-OPEN. Set by callers that MOUNT this composer in response to the
  // user opening a TARGETED comment (a debrief block's "+ Comment" toggle, the
  // decision workbench rail activating a grain anchor) — the composer appears on
  // a click but the caret wouldn't land in it without a second click. Distinct
  // from `focusSignal` (a per-bump nonce for an ALREADY-mounted composer): this
  // is a boolean the parent drives from its own open/active state, so it fires
  // on mount-while-true — the fresh-mount case focusSignal's seed guard skips.
  // Callers MUST pass a value that is false on artifact load and only true once
  // the user actively opens the target, so it never steals focus on mount/render
  // of a persistent thread. Omitted everywhere else → existing threads unchanged.
  focusOnOpen?: boolean;
  // #885 — on a read-only thread (a superseded plan step), still let the
  // person mark their OWN open question resolved. Resolves only that comment,
  // through the same human resolve path AskTrigger uses; no composer returns.
  resolveOpenQuestions?: boolean;
}

function Avatar({ author }: { author: string }) {
  const isHuman = author === "human";
  return (
    <div
      className={`w-5 h-5 rounded-full flex items-center justify-center text-2xs font-bold shrink-0 ${
        isHuman
          ? "bg-accent-blue-strong text-white"
          : "bg-accent-violet-dim text-accent-violet"
      }`}
    >
      {isHuman ? "Y" : "A"}
    </div>
  );
}


function CommentBubble({ comment, fromVersion, roomy, questionOpen }: { comment: Comment; fromVersion?: number; roomy?: boolean; questionOpen?: boolean }) {
  const isHuman = comment.author === "human";
  const refs = (comment as any).codeReferences as Array<{
    filePath: string;
    lineStart: number;
    lineEnd: number;
    snippet?: string;
  }> | undefined;

  return (
    <div className="flex gap-2">
      <Avatar author={comment.author} />
      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-1.5 mb-0.5">
          <span className={`text-xs font-semibold ${isHuman ? "text-accent-blue" : "text-text-muted"}`}>
            {isHuman ? "You" : "Agent"}
          </span>
          {comment.target.filePath && comment.target.lineStart && (
            <span className="font-mono text-2xs text-accent-blue/60">
              {comment.target.filePath}:{comment.target.lineStart}
              {comment.target.lineEnd && comment.target.lineEnd !== comment.target.lineStart
                ? `-${comment.target.lineEnd}` : ""}
            </span>
          )}
          {/* #680 slice 2 — a comment pointed at a spot on a page names the
              kind and the quoted text (or the locator when there's no text). */}
          {comment.target.htmlAnchor && (
            <span
              data-testid="comment-html-anchor"
              className="text-2xs text-accent-blue/70 truncate min-w-0"
              title={comment.target.htmlAnchor.locator}
            >
              {htmlAnchorKindLabel(comment.target.htmlAnchor.kind)}
              {comment.target.htmlAnchor.quote.trim()
                ? ` · “${comment.target.htmlAnchor.quote.trim().slice(0, 80)}”`
                : ` · ${comment.target.htmlAnchor.locator.slice(0, 80)}`}
            </span>
          )}
          {/* #160 — the daemon's comment-create scan flagged a secret shape in
              this body. Inline chip (labels only — NEVER the matched value),
              reusing the SecretWarningBanner's amber tokens rather than a
              second banner: a comment is a small surface, the banner is the
              artifact's. The title carries the kind(s) + line for detail. */}
          {comment.secretWarnings && comment.secretWarnings.length > 0 && (
            <span
              data-testid="comment-secret-chip"
              title={comment.secretWarnings
                .map((w) => `${w.label}${w.line ? ` (line ${w.line})` : ""}`)
                .join(", ")}
              className="inline-flex items-center gap-0.5 px-1 py-px rounded border border-accent-amber/40 bg-accent-amber-dim/50 text-2xs text-accent-amber shrink-0"
            >
              <span aria-hidden="true">⚠</span>
              <span>possible secret</span>
            </span>
          )}
          {/* Bug2 — this comment was posted on an EARLIER version of the
              artifact (aggregated onto the current version via the chain). Tag
              it subtly so the merged thread stays legible. */}
          {fromVersion != null && (
            <span
              // Full text-muted (not /80): the aggregated-thread chip renders on
              // bg-surface-elevated (the decision workbench rail), where /80
              // measured 3.54:1 — under AA. Full muted is 4.73/5.48 (dark/light).
              className="text-2xs text-text-muted italic"
              title="Posted on an earlier version of this artifact"
            >
              from v{fromVersion}
            </span>
          )}
          <span className="text-2xs text-text-muted ml-auto">{formatTime(comment.createdAt)}</span>
          {!isHuman && comment.acknowledged && (
            <span className="text-text-muted text-2xs" title="Acknowledged">✓</span>
          )}
          {/* Read-only delivery signal on YOUR comments, derived purely from the
              agent's drain queue (`acknowledged`). We NEVER set acknowledged
              here — that's the agent's check_feedback path. */}
          {/* #714 gap 7 — two different agent acts, said differently: a page
              revision that NAMED this comment addressed (standalone
              revise-page --ack-comment-id stamps addressedIn), versus the MCP
              check_feedback drain, which only means the agent read it. */}
          {isHuman && comment.addressedIn
            ? (
              <span
                className="text-text-muted text-2xs"
                title={`The agent revised the page and named this comment as addressed in v${comment.addressedIn.version}`}
                data-testid="comment-addressed-in"
              >
                ✓ addressed in v{comment.addressedIn.version}
              </span>
            )
            : isHuman && (comment.acknowledged
            ? (
              <span className="text-text-muted text-2xs" title="The agent has read this comment (check_feedback); that alone doesn't mean it acted on it">
                ✓ seen by agent
              </span>
            )
            : (
              <span className="text-accent-blue text-2xs" title="Delivered to the session — the agent will see it the next time it checks in">
                {/* U8 — only a QUESTION leaves the agent owing a reply; a plain
                    comment/suggestion is just delivered, so don't imply the
                    agent is on the hook for it. */}
                {/* #430 PR 1c — a question is only "awaiting agent" while it is
                    OPEN under the shared thread-aware rule; once the agent has
                    replied in its thread (or you resolved it) say so. */}
                {comment.intent !== "question"
                  ? "delivered"
                  : comment.humanResolvedAt
                    ? "resolved by you"
                    : questionOpen === false
                      ? "✓ answered"
                      : isSessionLive(comment.sessionId) ? "delivered · awaiting agent" : "delivered · agent exited"}
              </span>
            ))}
        </div>
        {/* Render markdown (the agent writes **bold**, `code`, lists) instead of
            plain text — pre-this it showed the literal asterisks. */}
        <SimpleMarkdown text={comment.content} className={`${roomy ? "text-sm leading-relaxed" : "text-xs"} text-text-primary space-y-1`} />

        {/* Code reference blocks */}
        {refs && refs.length > 0 && (
          <div className="mt-1.5 space-y-1">
            {refs.map((ref, i) => (
              <div key={i} className="bg-surface-code rounded p-1.5 font-mono text-2xs">
                <div className="text-text-muted mb-0.5">
                  {ref.filePath}:{ref.lineStart}-{ref.lineEnd}
                </div>
                {ref.snippet && (
                  <pre className="whitespace-pre overflow-x-auto text-text-secondary">{ref.snippet}</pre>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

export function CommentThread({
  artifactId,
  comments,
  target,
  placeholder,
  submitLabel,
  textareaLabel,
  secondarySubmitLabel,
  secondarySubmitTitle,
  roomy,
  carryoverFor,
  prefill,
  focusSignal,
  readOnly = false,
  focusOnOpen = false,
  resolveOpenQuestions = false,
}: CommentThreadProps) {
  const offline = useOfflineReason(); // #467 review — replies/Ask gate like every act button
  // D9 (H5) — keyed per artifact+anchor so each thread keeps its own draft.
  // Bug1 — key off the STABLE chain-root id, not the per-version artifactId: a
  // supersede advances the selection to v2's new id and remounts this thread,
  // so a draft keyed on v1's id would be orphaned. rootArtifactId(v1)===
  // rootArtifactId(v2), so the in-progress draft survives the auto-advance.
  const artifacts = useArtifactStore((s) => s.artifacts);
  const rootId = rootArtifactId(artifacts, artifactId);
  const draftKey = `comment:${rootId}:${JSON.stringify(target ?? {})}`;
  // Sol (#672) — a read-only thread has no composer, so it must not hold a
  // writer on the shared draft key: while a reviewable draft is in review,
  // Respond owns `comment:<root>:{}` and this hidden instance's debounce,
  // pagehide and unmount flushes would overwrite it with a stale value. A
  // throwaway key keeps the hook unconditional; when the thread becomes
  // editable (e.g. approved) the re-key loads the live saved draft.
  const [input, setInput] = useDraft(readOnly ? `readonly:${draftKey}` : draftKey);
  const submitting = useDraftSending(draftKey);
  const submitComment = useArtifactStore((s) => s.submitComment);
  const markQuestionResolved = useArtifactStore((s) => s.markQuestionResolved);
  // #885 — once this tab's bound review has ended, the daemon refuses every
  // write for that owner (#711), and an optimistic resolve would briefly drop
  // the waiting question. Hide the action for that owner only; a comment owned
  // by a different, still-live session keeps it.
  const reviewEnded = useConnectionStore((s) => s.reviewEnded);
  const boundSession = useConnectionStore((s) => s.sessionId);
  const ownerEnded = (c: Comment) => reviewEnded !== null && (!c.sessionId || c.sessionId === boundSession);
  const composerRef = useRef<HTMLTextAreaElement>(null);

  // #190 A2 — fire on a fresh prefill click (nonce change), not on every render.
  const lastPrefillNonce = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (!prefill || prefill.nonce === lastPrefillNonce.current) return;
    lastPrefillNonce.current = prefill.nonce;
    setInput(prefill.text);
    composerRef.current?.focus?.();
  }, [prefill, setInput]);

  // #193 E2 — bare focus signal (no draft mutation): focus + scroll the composer
  // when the caller bumps `focusSignal`. Nonce-gated so it fires per bump only.
  // Seed the ref with the FIRST value (not undefined): otherwise an initial
  // signal of 0 slips past both the `== null` and the `=== lastFocusSignal.current`
  // guards on mount and steals focus into this composer — the class-ending fix
  // for any consumer that starts its counter at 0 (call sites still gate too).
  const lastFocusSignal = useRef<number | undefined>(focusSignal);
  useEffect(() => {
    if (focusSignal == null || focusSignal === lastFocusSignal.current) return;
    lastFocusSignal.current = focusSignal;
    composerRef.current?.focus?.();
    composerRef.current?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
  }, [focusSignal]);

  // Focus-on-OPEN — place the caret when the caller opens a targeted comment.
  // Unlike the two nonce effects above, this fires on mount-while-`focusOnOpen`
  // is true (the composer is mounted BY the open, so there's no prior render to
  // transition from) AND on any false→true flip (re-opening an already-mounted
  // rail anchor). Callers gate `focusOnOpen` on their own user-driven open state
  // (false on artifact load), so this never steals focus on a persistent thread.
  // `.focus?.()` optional-chained for jsdom (AutonomySlider.tsx convention).
  useEffect(() => {
    if (!focusOnOpen) return;
    composerRef.current?.focus?.();
    composerRef.current?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
  }, [focusOnOpen]);


  // #164 round 2 — intent is set only by the explicit Ask button; the primary
  // path (button, ⌘⏎) posts a plain comment. NOTE: callers must invoke via an
  // arrow (`() => handleSubmit()`), never pass the handler to onClick directly
  // — a MouseEvent arg would be truthy and silently flip the intent.
  const handleSubmit = async (intent?: "question") => {
    if (readOnly || offline || !input.trim() || isDraftSending(draftKey)) return;
    // One send per draft, even if End or a reopen remounts this composer.
    const release = markDraftSending(draftKey);
    const sent = input;
    try {
      await submitComment(
        artifactId,
        input.trim(),
        target,
        intent === "question" ? { intent } : undefined,
      );
      // Retire the matching saved and mounted draft, including a remounted
      // composer, without clearing a different key or newer input.
      clearDraftIfUnchanged(draftKey, sent);
    } catch {
      /* store surfaced the error toast */
    } finally {
      release();
    }
  };

  // Render the full thread: root comments plus their replies nested beneath.
  // Pre-this, CommentThread rendered ONLY roots, so an agent reply (which
  // carries parentCommentId) was invisible on the artifact even though the
  // conversation rail showed it — a question would appear with no answer.
  // F7 — transitive threads: one-level nesting made depth-2 replies (the
  // Reply button's own output!) invisible. Shared with the rail.
  const threads = buildThreads(comments);
  const openQuestionIds = unansweredQuestionIds(comments);

  // Bug2 — a comment whose target artifact differs from the one being viewed
  // was posted on an earlier version (aggregated via the chain). Surface its
  // version number so the merged thread reads honestly.
  const fromVersion = (c: Comment): number | undefined =>
    commentPriorVersion(artifacts, c, artifactId);

  const resolveControl = (c: Comment) =>
    resolveOpenQuestions && c.author === "human" && c.intent === "question" && openQuestionIds.has(c.id) && !ownerEnded(c) ? (
      <div className="ml-7">
        <button
          type="button"
          onClick={() => void markQuestionResolved(c.id).catch(() => {})}
          disabled={!!offline}
          title={offline ?? "Mark this question resolved — stops it counting as waiting on the agent"}
          className="inline-flex items-center min-h-[24px] px-1.5 rounded text-2xs text-accent-blue hover:underline disabled:text-text-muted disabled:no-underline"
        >
          Mark resolved
        </button>
      </div>
    ) : null;

  return (
    <div className="space-y-3">
      {threads.map(({ root: comment, replies }) => {
        // #180 — the carryover marker SUBSUMES the "from vN" chip: when a comment
        // carries a state, show the richer badge and suppress the chip so there
        // aren't two version indicators. `none` (or no resolver) → chip as before.
        const co = carryoverFor?.(comment);
        const carried = co != null && co.kind !== "none";
        return (
          <div key={comment.id} className="space-y-2">
            {carried && <CarryoverBadge state={co} />}
            <CommentBubble comment={comment} fromVersion={carried ? undefined : fromVersion(comment)} roomy={roomy} questionOpen={openQuestionIds.has(comment.id)} />
            {resolveControl(comment)}
            {replies.length > 0 && (
              <div className="ml-7 space-y-2 border-l border-border-subtle pl-3">
                {replies.map((reply) => {
                  const rco = carryoverFor?.(reply);
                  const rCarried = rco != null && rco.kind !== "none";
                  // Fragment (not a wrapper div) so a reply with no carryover
                  // marker renders EXACTLY as before — the parent's space-y-2
                  // still targets the bubbles as direct children.
                  return (
                    <Fragment key={reply.id}>
                      {rCarried && <CarryoverBadge state={rco} />}
                      <CommentBubble comment={reply} fromVersion={rCarried ? undefined : fromVersion(reply)} roomy={roomy} questionOpen={openQuestionIds.has(reply.id)} />
                      {resolveControl(reply)}
                    </Fragment>
                  );
                })}
              </div>
            )}
          </div>
        );
      })}

      {/* #204 (UX L2) — history stays readable; the composer is withheld on a
          read-only (retracted/terminal or replayed) artifact. */}
      {readOnly ? (
        threads.length === 0 ? (
          <p className="text-2xs text-text-muted italic">No comments — this artifact is read-only.</p>
        ) : null
      ) : (
      <div className={roomy ? "flex flex-col gap-2" : "flex gap-1.5 items-end"}>
        <textarea
          ref={composerRef}
          rows={roomy ? 4 : 2}
          placeholder={placeholder ?? "Add a comment… (⌘⏎ to send, Enter for newline)"}
          aria-label={textareaLabel}
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              handleSubmit();
            }
          }}
          disabled={submitting}
          className={`flex-1 px-2.5 py-1.5 bg-surface-secondary border border-border-default rounded text-text-primary
                     placeholder-text-muted focus:outline-none focus:ring-1 focus:ring-accent-blue disabled:opacity-50
                     ${roomy ? "text-sm leading-relaxed resize-y min-h-[6.5rem]" : "text-xs resize-none"}`}
        />
        <div className={roomy ? "flex gap-1.5 justify-end" : "contents"}>
        {secondarySubmitLabel && (
          <button
            onClick={() => handleSubmit("question")}
            disabled={(!input.trim() || submitting) || !!offline}
            title={offline ?? (secondarySubmitTitle)}
            className="px-2.5 py-1.5 bg-accent-violet-dim text-accent-violet text-xs rounded
                       hover:bg-accent-violet-dim/80 disabled:bg-surface-elevated disabled:text-text-muted
                       transition-colors shrink-0"
          >
            {secondarySubmitLabel}
          </button>
        )}
        <button
          title={offline ?? undefined}
          onClick={() => handleSubmit()}
          disabled={(!input.trim() || submitting) || !!offline}
          className="px-2.5 py-1.5 bg-accent-blue-strong text-white text-xs rounded
                     hover:bg-accent-blue/80 disabled:bg-surface-elevated disabled:text-text-muted
                     transition-colors shrink-0"
        >
          {submitLabel ?? "Send"}
        </button>
        </div>
      </div>
      )}
    </div>
  );
}

/**
 * Inline "ask why" trigger. Sibling to CommentTrigger but submits the comment
 * with intent: "question", which:
 *   1) is surfaced to the agent via check_feedback's question-priority lane
 *   2) renders as a pulsing dot in the UI until the agent answers
 *
 * Target acts the same way as CommentTrigger — lets the human pin the
 * question to a specific finding / step / evidence / option.
 */
export function AskTrigger({
  artifactId,
  target,
  scopedComments,
  threadShown = false,
  variant = "inline",
  fullWidth = false,
}: {
  artifactId: string;
  target: {
    lineNumber?: number;
    findingIndex?: number;
    evidenceIndex?: number;
    stepIndex?: number;
    alternativeIndex?: number;
    optionId?: string;
    sectionId?: string;
    visualId?: string;
    // D8 — stable requirement identity + answerable open questions.
    requirementId?: string;
    questionIndex?: number;
  };
  /** Preselected threads for a caller whose anchor is scoped to one version. */
  scopedComments?: Comment[];
  /** See CommentTrigger: the answers are already open under this part. */
  threadShown?: boolean;
  /** "inline" = compact icon-button; "pill" = small labelled pill */
  variant?: "inline" | "pill";
  /** Stretch to fill its container — pairs with CommentTrigger's fullWidth so
   *  the two actions sit as equal halves of a wide bar. Pill variant only. */
  fullWidth?: boolean;
}) {
  const offline = useOfflineReason(); // #467 review — replies/Ask gate like every act button
  const [open, setOpen] = useState(false);
  const [question, setQuestion] = useState("");
  useUnsavedText(`ask:${artifactId}`, question); // #487 review (Fable) — Reload asks before discarding it
  const [sending, setSending] = useState(false);
  const { sent, flash } = useSentFlash();
  const submitComment = useArtifactStore((s) => s.submitComment);
  const markQuestionResolved = useArtifactStore((s) => s.markQuestionResolved);

  // Most anchors still aggregate across versions. Plan steps pass the threads
  // selected by their source version and step.
  const chainComments = useChainComments(artifactId);
  const artifactComments = scopedComments ?? chainComments;
  const matching = artifactComments.filter((c) => {
    if (c.intent !== "question") return false;
    if (scopedComments) return true;
    if (target.findingIndex != null && c.target.findingIndex !== target.findingIndex) return false;
    // A requirement's stable ID wins over its historical array position. Old
    // requirement targets without an ID (and plan/task targets) stay positional.
    if (target.requirementId != null) {
      if (c.target.requirementId != null && c.target.requirementId !== target.requirementId) return false;
      if (c.target.requirementId == null && target.stepIndex != null && c.target.stepIndex !== target.stepIndex) return false;
    } else if (target.stepIndex != null && c.target.stepIndex !== target.stepIndex) {
      return false;
    }
    // D8 review — without these arms all open questions share
    // sectionId="open-question", so one asked question pulsed on EVERY row.
    if (target.questionIndex != null && c.target.questionIndex !== target.questionIndex) return false;
    if (target.evidenceIndex != null && c.target.evidenceIndex !== target.evidenceIndex) return false;
    if (target.alternativeIndex != null && c.target.alternativeIndex !== target.alternativeIndex) return false;
    if (target.optionId != null && c.target.optionId !== target.optionId) return false;
    if (target.sectionId != null && c.target.sectionId !== target.sectionId) {
      const legacyRequirementSection =
        target.requirementId != null && c.target.requirementId == null &&
        target.sectionId === "requirement" &&
        (c.target.sectionId == null || c.target.sectionId === "requirement");
      if (!legacyRequirementSection) return false;
    }
    if (target.visualId != null && c.target.visualId !== target.visualId) return false;
    if (target.lineNumber != null && c.target.lineNumber !== target.lineNumber) return false;
    return true;
  });
  // #430 PR 1c — the ONE thread-aware rule (lib/unanswered): a question waits
  // until an agent reply exists in ITS thread or the human resolved it. The
  // flat `!answeredByCommentId` check here kept pulsing after a threaded reply.
  // Computed over the whole chain so replies (which may carry other targets)
  // are seen.
  const openIds = unansweredQuestionIds(artifactComments);
  const unanswered = matching.filter((q) => openIds.has(q.id)).length;
  const answeredQuestions = matching.filter((q) => q.answeredByCommentId);
  /** The answer to show: the out-of-band answer, else the agent's threaded reply. */
  const answerFor = (q: Comment): Comment | undefined =>
    (q.answeredByCommentId ? artifactComments.find((c) => c.id === q.answeredByCommentId) : undefined) ??
    artifactComments.find((c) => c.author === "agent" && c.parentCommentId === q.id);

  const send = async () => {
    if (offline) return; // #467 review — offline: refuse (the button is disabled too)
    const trimmed = question.trim();
    if (!trimmed || sending) return;
    setSending(true);
    try {
      await submitComment(artifactId, trimmed, target, { intent: "question" });
      // only clear/close on success — same U4 fix as FileViewer: the store
      // rolls back + toasts + re-throws, so on failure keep the text and the
      // open popover for retry instead of stranding `sending=true` forever.
      setQuestion("");
      flash();
      setOpen(false);
    } catch {
      /* store surfaced the error; keep the draft + popover for retry */
    } finally {
      setSending(false);
    }
  };

  const classes =
    variant === "pill"
      ? `inline-flex items-center gap-1 text-2xs transition-colors font-medium ${
          fullWidth ? "w-full justify-center px-3 py-1.5 rounded-md" : "px-2 py-0.5 rounded"
        }`
      : "inline-flex items-center gap-1 text-xs px-1.5 py-0.5 rounded transition-colors";

  const tint = unanswered > 0
    ? `${WAITING_TONE.chip} ${WAITING_TONE.chipHover} animate-pulse` // #430 PR 1d — waiting on the agent
    : matching.length > 0
      ? "bg-accent-violet-dim/40 text-accent-violet hover:bg-accent-violet-dim/60"
      : "bg-surface-elevated text-text-muted hover:bg-surface-hover hover:text-accent-violet";

  const rootRef = useRef<HTMLDivElement>(null);
  useDismissOnOutside(rootRef, open, () => setOpen(false));

  return (
    <div ref={rootRef} className={fullWidth ? "flex-1 min-w-0" : undefined}>
      <button
        onClick={() => setOpen(!open)}
        title={unanswered > 0 ? `${unanswered} unanswered question` : "Ask the agent about this"}
        aria-label={unanswered > 0 ? `Ask the agent — ${unanswered} unanswered question` : "Ask the agent about this"}
        className={`${classes} ${tint}`}
      >
        {/* Q4 — decorative; the button's aria-label already says "Ask the
            agent about this". Without aria-hidden a screen reader reads the
            label and then a stray "question mark". */}
        <span className="text-[10px] font-semibold" aria-hidden="true">?</span>
        {variant === "pill" && <span>{sent ? "Asked" : "Ask why"}</span>}
        {matching.length > 0 && <span>{matching.length}</span>}
      </button>

      {open && (
        <div className="mt-1.5 p-2.5 bg-surface-elevated border border-border-default rounded-lg shadow-lg max-w-sm space-y-2">
          {/* Prior questions + answers on this target */}
          {!threadShown && matching.length > 0 && (
            <div className="space-y-2 pb-2 border-b border-border-subtle">
              {matching.map((q) => {
                const answer = answerFor(q);
                return (
                  <div key={q.id} className="text-2xs">
                    <div className="font-medium text-accent-violet">
                      ? {q.content}
                    </div>
                    {answer ? (
                      <div className="mt-1 pl-3 border-l-2 border-accent-violet/30">
                        <SimpleMarkdown text={answer.content} className="text-text-secondary space-y-1" />
                      </div>
                    ) : q.humanResolvedAt ? (
                      <div className="mt-0.5 pl-3 text-text-muted italic">resolved by you</div>
                    ) : q.author === "human" && openIds.has(q.id) ? (
                      <div className="mt-0.5 pl-3 flex items-center gap-2">
                        <span className="text-text-muted italic">awaiting answer</span>
                        <button
                          type="button"
                          onClick={() => void markQuestionResolved(q.id).catch(() => {})}
                          title="Mark this question resolved — stops it counting as waiting on the agent"
                          className="text-2xs text-accent-blue hover:underline"
                        >
                          Mark resolved
                        </button>
                      </div>
                    ) : openIds.has(q.id) ? (
                      <div className="mt-0.5 pl-3 text-text-muted italic">awaiting answer</div>
                    ) : (
                      <div className="mt-0.5 pl-3 text-text-muted italic">answered in the thread</div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          <div className="flex gap-1.5">
            <input
              type="text"
              autoFocus
              placeholder="Ask the agent to explain..."
              value={question}
              onChange={(e) => setQuestion(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  send();
                }
                if (e.key === "Escape") {
                  // Handled here: an enclosing surface (the page composer)
                  // must not also act on this Escape.
                  e.preventDefault();
                  setOpen(false);
                  setQuestion("");
                }
              }}
              disabled={sending}
              className="flex-1 px-2 py-1 bg-surface-primary border border-border-default rounded text-2xs text-text-primary placeholder-text-muted focus:outline-none focus:ring-1 focus:ring-accent-violet"
            />
            <button
              title={offline ?? undefined}
              onClick={send}
              disabled={(!question.trim() || sending) || !!offline}
              className="px-2 py-1 bg-accent-violet-strong text-white text-2xs rounded hover:bg-accent-violet-strong-hover disabled:opacity-50 press-scale"
            >
              Ask
            </button>
          </div>
          <div className="text-[9px] text-text-muted">
            The agent will answer on its next turn
          </div>

          {/* If there are answered questions, show a hint the user can collapse */}
          {!threadShown && answeredQuestions.length > 0 && !unanswered && (
            <div className="text-[9px] text-text-muted italic">
              {answeredQuestions.length} previous answer{answeredQuestions.length !== 1 ? "s" : ""} above
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** Inline comment trigger — click to start a comment on a specific location.
 *  variant="pill" renders a labelled call-to-action (e.g. "Comment on this
 *  diagram") instead of the compact icon — used where the bare top-right icon
 *  is too easy to miss (notably the visual blocks). */
export function CommentTrigger({
  artifactId,
  target,
  existingCount,
  scopedComments,
  readOnly = false,
  resolveOpenQuestions = false,
  threadShown = false,
  variant = "inline",
  label,
  fullWidth = false,
}: {
  artifactId: string;
  target: Partial<CommentTarget>;
  existingCount: number;
  /** Preselected threads for a caller whose anchor is scoped to one version. */
  scopedComments?: Comment[];
  readOnly?: boolean;
  /** #885 — with readOnly, keep Mark resolved on the person's own open questions. */
  resolveOpenQuestions?: boolean;
  /** The thread is already open under this part (AnchoredThread), so the
   *  popover holds only the composer instead of repeating it. */
  threadShown?: boolean;
  variant?: "inline" | "pill";
  label?: string;
  /** Stretch the pill to fill its container — a prominent, hard-to-miss CTA
   *  for large blocks (visuals). Only meaningful with variant="pill". */
  fullWidth?: boolean;
}) {
  const [open, setOpen] = useState(false);
  // Bug2 — aggregate the version chain so a line/finding comment posted on v1
  // still surfaces (count + popover thread) on v2.
  const allComments = useChainComments(artifactId);
  const comments = scopedComments ?? allComments.filter((c) => {
    if (target.lineNumber != null) return c.target.lineNumber === target.lineNumber;
    if (target.evidenceIndex != null) {
      return c.target.findingIndex === target.findingIndex && c.target.evidenceIndex === target.evidenceIndex;
    }
    if (target.findingIndex != null) return c.target.findingIndex === target.findingIndex;
    // D8 review — no arm meant the badge said "1" but the popover thread was
    // EMPTY (your answer vanished on reopen, inviting a repost).
    if (target.questionIndex != null) return c.target.questionIndex === target.questionIndex;
    if (target.requirementId != null) return c.target.requirementId === target.requirementId;
    if (target.stepIndex != null) return c.target.stepIndex === target.stepIndex;
    if (target.visualId != null) return c.target.visualId === target.visualId;
    // #571 — a bare section grain (a spec edge path, `spec:edge-path:<i>`).
    // Last, so every richer anchor above keeps precedence; optionId must agree
    // so a decision-part sectionId can never borrow another option's thread.
    if (target.sectionId != null) {
      return c.target.sectionId === target.sectionId && c.target.optionId === target.optionId;
    }
    return false;
  });

  const classes =
    variant === "pill"
      ? `inline-flex items-center gap-1.5 text-2xs rounded-md font-medium transition-colors ${
          fullWidth ? "w-full justify-center px-3 py-1.5" : "px-2 py-1"
        }`
      : "inline-flex items-center gap-1 text-xs px-1.5 py-0.5 rounded transition-colors";
  const tint =
    existingCount > 0
      ? "bg-accent-blue-dim text-accent-blue hover:bg-accent-blue-dim/80"
      : "bg-surface-elevated text-text-muted hover:bg-surface-hover hover:text-text-secondary";

  const rootRef = useRef<HTMLDivElement>(null);
  useDismissOnOutside(rootRef, open, () => setOpen(false));

  return (
    <div ref={rootRef} className={fullWidth ? "flex-1 min-w-0" : undefined}>
      <button
        onClick={() => setOpen(!open)}
        title={label ?? (readOnly ? "View comments" : "Add a comment here")}
        aria-label={label ?? (readOnly ? "View comments" : "Add a comment")}
        aria-expanded={readOnly ? open : undefined}
        data-view-step-notes={readOnly ? "" : undefined}
        className={`${classes} ${tint}`}
      >
        {/* Q4 (round-12 UX #5) — the inline variant is a glyph-ONLY control, so
            this emoji was both the whole affordance and a tofu risk. Inline SVG
            + aria-hidden: the button's own aria-label is the accessible name,
            and the glyph no longer double-announces as "speech balloon". */}
        <span className="inline-flex items-center text-[10px]" aria-hidden="true"><SpeechIcon className="w-3 h-3" /></span>
        {variant === "pill" && <span>{label ?? (readOnly ? "View comments" : "Comment")}</span>}
        {existingCount > 0 && <span>{existingCount}</span>}
      </button>

      {open && (
        <div className="mt-1 p-2.5 bg-surface-elevated border border-border-default rounded-lg shadow-lg max-w-sm">
          <CommentThread
            artifactId={artifactId}
            comments={threadShown ? [] : comments}
            target={target}
            readOnly={readOnly}
            resolveOpenQuestions={readOnly && resolveOpenQuestions}
            // The popover mounts only when the user clicks this trigger, so the
            // composer that just appeared should hold the caret — no second
            // click. (Mirrors AskTrigger's own `autoFocus` textarea.)
            focusOnOpen={!readOnly}
          />
        </div>
      )}
    </div>
  );
}
