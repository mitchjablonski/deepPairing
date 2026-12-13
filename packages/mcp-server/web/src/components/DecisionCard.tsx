import { useState, useRef, useEffect } from "react";
import { useDraft, clearDraftIfUnchanged } from "../hooks/useDraft";
// B5 — `m` + LazyMotion (App loads domAnimation) instead of the full
// `motion` component: drops ~40kB gzip of animation features nothing uses
// from the ENTRY bundle. Same animations.
import { AnimatePresence, useIsPresent } from "motion/react";
import { type DecisionRequestEvent, type Artifact, type PlanVisual, type DecisionClosedStatus, type DecisionNonAnswerableStatus, coerceDecisionContent, decisionCanAcceptAnswer, nonAnswerableVerb } from "@deeppairing/shared";
import { useArtifactStore } from "../stores/artifact";
import { SimpleMarkdown } from "./SimpleMarkdown";
import { RepairDecisionModal } from "./RepairDecisionModal";
import { VisualBody } from "./ArtifactVisuals";
import { DecisionDiagramFocus } from "./DecisionDiagramFocus";
import { focusExactArtifact } from "../lib/plan-step-comments";
import { useReplayStore } from "../stores/replay";
import { useCrossProjectStore } from "../stores/crossProject";
import { useConnectionStore } from "../stores/connection";
import { useWriteLock } from "../hooks/useWriteLock";
import { OptionCard } from "./decision/OptionCard";
import { ResolvedDecisionView } from "./decision/ResolvedDecisionView";
import { jumpToFocusComments, useFocusMode } from "../lib/focusMode";
import { DecisionFooter } from "./decision/DecisionFooter";
import { DecisionWorkbench, isGrainComment } from "./decision/DecisionWorkbench";
import { useChainComments } from "../hooks/useChainComments";
import type { InitialResolved } from "./decision/types";
import { SpeechIcon } from "./icons/ArtifactIcons";
import { useOfflineReason } from "../hooks/useOfflineReason";
import { BriefRefChip } from "./decision/BriefRefChip";

interface DecisionCardProps {
  event: DecisionRequestEvent;
  /** decisionId for the new non-blocking API */
  decisionId?: string;
  /** Artifact id — needed for AskTrigger targeting per-option questions */
  artifactId?: string;
  /**
   * Consequentiality — "high"/"medium" render a stakes badge so the human
   * sees which calls are load-bearing. Default: no badge.
   */
  stakes?: "low" | "medium" | "high";
  /** If set (e.g. in replay mode for past decisions), start in the resolved state. */
  initialResolved?: InitialResolved;
  /** For the Re-pair modal: which session this decision was recorded in. */
  sessionId?: string;
  /**
   * #207 (I2) — the WRITE-AXIS lock, derived by DecisionArtifactView via the
   * shared useWriteLock hook (retracted/terminal → "closed", replay →
   * "frozen"). When true the option grid is READABLE but its write affordances
   * are pulled: Select is disabled + labelled read-only, the per-option ask
   * trigger + the "Discuss" workbench entry are withheld, and DecisionFooter's
   * choose/reject/send-back actions are inert — matching the spirit of how a
   * RESOLVED decision withholds the whole interactive surface. Chosen/sent-back
   * confirmation states are preserved. Default false (draft/approved writable).
   */
  writeLocked?: boolean;
  /**
   * #209 (J1) — the agent's withdrawal reason (content.retractReason, stamped in
   * G1). When the card is write-locked because the artifact was RETRACTED, the
   * read-only footer renders "↩ Retracted by agent — <reason>", parity with the
   * plan/status-panel renderer. Absent on non-retracted locks (replay/other).
   */
  retractReason?: string;
  onResolved?: () => void;
  /** #492 — the decision is CLOSED (its artifact was superseded, retracted or
   *  obsoleted): say so in second person, link a newer version, and offer no
   *  Select (the daemon refuses a late answer with 409 decision_closed). */
  closed?: { status: DecisionClosedStatus; supersededBy?: { artifactId: string }; successorStatus?: DecisionNonAnswerableStatus };
}

/**
 * X5 — DecisionCard state machine.
 *
 * Pre-X5 the component used 5+ independent flags (`submitting`, `resolved`,
 * `selectedId`, `pendingOptionId`, `sendBackSent`) with implicit
 * mutual-exclusion contracts. A network error during selection could
 * leave the component in inconsistent state; a rapid double-click during
 * an in-flight POST could fire the request twice because the React
 * `submitting` flag wasn't visible synchronously.
 *
 * Now a single discriminated union enforces the lifecycle. Aux text
 * inputs (`reasoning`, `sendBackText`) are independent — they're inputs to
 * the phase transitions, not phase state. Same for orthogonal UI toggles
 * (`showReasoning`, `showSendBack`, `showRepair`, `horizonRequested`,
 * `focusedIndex`).
 *
 * Race-guard: a useRef mirrors the submission state synchronously so the
 * second tap of a rapid double-click short-circuits BEFORE setPhase
 * flushes. AbortController scopes the in-flight POST to the component
 * lifecycle (unmount cancels).
 */
type DecisionPhase =
  | { kind: "idle" }
  | { kind: "submitting" }
  | { kind: "resolved"; optionId: string }
  | { kind: "sentBack" };

export function DecisionCard({ event, decisionId, artifactId, stakes, initialResolved, sessionId, writeLocked = false, retractReason, onResolved, closed }: DecisionCardProps) {
  const focusMode = useFocusMode();
  const replaying = useReplayStore((s) => s.active);
  // #465 (state G rule 1) — Select / send-back / reject disable while disconnected.
  const offline = useOfflineReason();
  const resolveDecision = useArtifactStore((s) => s.resolveDecision);
  const submitComment = useArtifactStore((s) => s.submitComment);
  const updateArtifactStatus = useArtifactStore((s) => s.updateArtifactStatus);
  // C2 — consumption receipt: true once the agent's check_feedback drained
  // this resolution (live decisions_acknowledged event, or the persisted
  // acknowledged flag on hydration).
  const effectiveDecisionId = decisionId ?? event.decisionId;
  const agentPickedUp = useArtifactStore((s) =>
    Boolean(effectiveDecisionId && s.acknowledgedDecisions[effectiveDecisionId]),
  );
  // D3 review — per-option Select button refs so keyboard nav can move DOM
  // focus in lockstep with the roving highlight.
  const selectBtnRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const [focusedIndex, setFocusedIndex] = useState(() => {
    // findIndex returns -1 (not undefined) when nothing is recommended, so the
    // old `?? 0` never fired and focusedIndex could be -1 → options[-1] throws
    // on Enter. Default to the first option when there's no recommendation.
    const i = event.options.findIndex((o) => o.recommendation);
    return i < 0 ? 0 : i;
  });
  // D9 (H5 + review) — the draft survives reloads while COMPOSING; on resolve
  // it's stashed as submittedReasoning and the draft is CLEARED — a lingering
  // draft otherwise shadowed the recorded reasoning in the resolved/replay
  // views (you'd see text that was never submitted, e.g. after the decision
  // resolved from the terminal instead).
  const [reasoningDraft, setReasoningDraft] = useDraft(`dec-reason:${decisionId}`);
  const [submittedReasoning, setSubmittedReasoning] = useState<string | null>(null);
  const reasoning = submittedReasoning ?? (reasoningDraft || (initialResolved?.reasoning ?? ""));
  const setReasoning = setReasoningDraft;
  const [showReasoning, setShowReasoning] = useState(false);
  const [phase, setPhase] = useState<DecisionPhase>(
    initialResolved
      ? { kind: "resolved", optionId: initialResolved.optionId }
      : { kind: "idle" },
  );
  const inFlightRef = useRef(false);  // sync race-guard
  // #464 review — a resolution that arrives AFTER mount (a sibling resolved it,
  // a 409 carried the recorded answer, a cross-tab decision_resolved) moves an
  // idle card to resolved, so the winning pick shows and Select is gone.
  const lateResolvedOption = initialResolved?.optionId;
  useEffect(() => {
    if (lateResolvedOption && phase.kind === "idle") setPhase({ kind: "resolved", optionId: lateResolvedOption });
  // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on the arriving resolution; phase is a guard
  }, [lateResolvedOption]);
  const [showRepair, setShowRepair] = useState(false);
  // #174 — the focused "Expand to discuss" workbench. ONE affordance on the
  // otherwise-clean card opens the side-by-side compare + grain-commenting view.
  const [showWorkbench, setShowWorkbench] = useState(false);
  // Resolved-card disclosure: review each option's full detail (description,
  // concept, pros/cons) in place, without the heavyweight Re-pair flow.
  const [showOptions, setShowOptions] = useState(false);
  // DV1 — decision-level "Compare diagrams" bar below the option grid (kept out
  // of the cards to avoid misclick-selects). Shown by DEFAULT — when the agent
  // drew diagrams they're usually the whole point of the comparison; the bar
  // stays as a collapse toggle for anyone who wants the grid alone.
  const [showDiagrams, setShowDiagrams] = useState(true);
  // #173 — the diagram opened in the focused region-commenting dialog. The
  // compare grid stays read-only (its cells are too cramped for reliable
  // drag-select — the #172/#173 pain); expanding a cell opens THIS full-width
  // dialog where the region layer goes live. Null = grid only.
  const [focusedDiagram, setFocusedDiagram] = useState<
    { optionId: string; optionTitle: string; visual: PlanVisual } | null
  >(null);
  /** Q3: horizon-check request state — one request per artifact view. */
  const [horizonRequested, setHorizonRequested] = useState<"3mo" | "1y" | "2y" | null>(null);
  /**
   * Send-back composer visibility (orthogonal to phase). After submit,
   * phase moves to "sentBack" terminal; this toggle just controls
   * whether the inline composer is visible while in idle.
   */
  const [showSendBack, setShowSendBack] = useState(false);
  const [sendBackText, setSendBackText] = useDraft(`dec-sendback:${decisionId}`);
  // #169 (F1/F2) — the HARD-reject gesture ("wrong question — don't do this at
  // all"), distinct from the send-back ("none of these fit — give me a
  // different set"). This one arms the gate against the FRAMING (one entry
  // keyed on the question), so re-proposing the same question blocks while an
  // unrelated edit mentioning an option's noun sails through. Wired to the
  // status:"rejected" endpoint (server records the framing entry).
  const [showReject, setShowReject] = useState(false);
  const [rejectText, setRejectText] = useState("");
  const [rejectConcept, setRejectConcept] = useState("");
  const [rejectSent, setRejectSent] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  // #174 — the Discuss badge count MUST use the SAME predicate the workbench
  // rail uses (isGrainComment), so the card badge and the rail agree. Reusing
  // isGrainComment excludes #173 diagram-REGION comments (they carry optionId
  // but live in the nested diagram view, not the rail) — without this the card
  // could read "Discuss · 1" while the rail was empty. Also excludes the
  // internal revision-request / horizon sectionIds. useChainComments aggregates
  // the version chain so a thread from v1 still counts on v2.
  const decisionComments = useChainComments(artifactId ?? "");
  const discussCount = artifactId ? decisionComments.filter(isGrainComment).length : 0;

  // Derived flags — keep the read sites readable without sprinkling
  // discriminant checks everywhere.
  const submitting = phase.kind === "submitting";
  const resolved = phase.kind === "resolved";
  const selectedId = phase.kind === "resolved" ? phase.optionId : null;
  const sendBackSent = phase.kind === "sentBack";

  const submitSelection = async (optionId: string) => {
    // Sync race-guard: a rapid double-click would otherwise see phase=idle
    // on both calls (React state batches), and both would issue the POST.
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    setPhase({ kind: "submitting" });
    const sentReasoning = reasoningDraft;
    const id = decisionId ?? event.decisionId;
    try {
      await resolveDecision(id, optionId, reasoning.trim() || undefined);
      // Stash what was ACTUALLY submitted (trimmed — matches the record),
      // then clear the draft so it can't shadow future resolved views.
      setSubmittedReasoning(reasoning.trim());
      setReasoningDraft("");
      // #417 review — also retire the SAVED copy: a session switch unmounts
      // this card mid-POST and the unmount persisted the draft.
      clearDraftIfUnchanged(`dec-reason:${decisionId}`, sentReasoning);
      setPhase({ kind: "resolved", optionId });
      onResolved?.();
    } catch {
      // Roll back to idle so the user can retry. No silent stuck state.
      // #464 review — unless the daemon refused because it was ALREADY answered
      // elsewhere: the store now holds that recorded answer, so show it.
      const recorded = useArtifactStore.getState().resolvedDecisions[id];
      setPhase(recorded ? { kind: "resolved", optionId: recorded.optionId } : { kind: "idle" });
    } finally {
      inFlightRef.current = false;
    }
  };

  // eslint-disable-next-line react-hooks/exhaustive-deps -- deliberate: handleSelect must be FRESH in the keyboard effect (field-bug precedent — stale selection state); the re-subscribe per render is the accepted cost
  const handleSelect = async (optionId: string) => {
    // F8 review — ANY select disarms the pending keyboard-commit: without
    // this, a manual click whose POST failed (phase rolls back to idle) left
    // the armed timer alive to commit the ABANDONED option. Idempotent on
    // the expiry path (which already cleared it).
    setArmedSelect(null);
    if (offline) return; // #465 — the keyboard path too, not only the button
    // F12 — no resolving decisions against a replayed frame (the write
    // would land in the historical session's store via owner routing).
    if (useReplayStore.getState().active) return;
    // #207 (I2) — a retracted/terminal or replayed decision is read-only: never
    // resolve it (keyboard Enter / armed-select expiry route through here too).
    if (writeLocked) return;
    if (phase.kind !== "idle") return;
    await submitSelection(optionId);
  };

  // Keyboard navigation
  useEffect(() => {
    const el = containerRef.current;
    if (!el || resolved) return;

    const handler = (e: KeyboardEvent) => {
      // Field bug: typing 'k' or 'j' inside an embedded textarea/input
      // (the "Send back with comment" composer, the "Why this choice?"
      // input) was getting eaten by the option-navigation shortcuts
      // because keystrokes bubble up to the container element. Skip the
      // navigation handler entirely when focus is on an editable.
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName;
      if (
        tag === "INPUT" ||
        tag === "TEXTAREA" ||
        tag === "SELECT" ||
        target?.isContentEditable === true
      ) return;
      // DV1 — bail when focus is on a NESTED interactive control (the
      // "Compare diagrams" bar, the AskTrigger button, …). This is a NATIVE
      // keydown listener, so it fires during native bubbling BEFORE React's
      // synthetic dispatch — a child's React onKeyDown stopPropagation can't
      // cancel it. Without this, Enter on a nested button resolved the focused
      // decision instead of activating it (the same exposure AskTrigger had).
      // D3 review — the SELECT buttons are the exception for NAV keys only:
      // post-D3 every Tab stop in the grid is a BUTTON, so a blanket bail
      // handed j/k to App's global handler, which navigated AWAY from the
      // decision mid-choice. Enter/Space still return here (native activation
      // fires ONE click). Scoped to data-select-option so AskTrigger /
      // ConceptBadge keep their B6 behavior (global j/k untouched there).
      const isSelectBtn = target?.hasAttribute?.("data-select-option") === true;
      const isNavKey = e.key === "j" || e.key === "k" || e.key === "ArrowDown" || e.key === "ArrowUp";
      if ((tag === "BUTTON" || tag === "A") && !(isSelectBtn && isNavKey)) return;

      // UX2 — within the card, j/k move the option highlight and we
      // stopPropagation so App's document-level j/k doesn't ALSO navigate
      // artifacts (which would unmount the card). AT THE BOUNDARY (already on
      // the last/first option) we let the key BUBBLE instead, so a keyboard
      // user can still escape past the decision to the next/prev artifact.
      if (e.key === "ArrowDown" || e.key === "j") {
        if (focusedIndex >= event.options.length - 1) return; // at last → bubble to App nav
        e.preventDefault();
        e.stopPropagation();
        const next = Math.min(focusedIndex + 1, event.options.length - 1);
        setFocusedIndex(next);
        // D3 review — when nav happens FROM a Select button, DOM focus must
        // follow the highlight: otherwise Enter fires the STALE button's
        // native click and selects a different option than the highlighted
        // one (wrong-selection hazard).
        if (isSelectBtn) selectBtnRefs.current[next]?.focus();
      } else if (e.key === "ArrowUp" || e.key === "k") {
        if (focusedIndex <= 0) return; // at first → bubble to App nav
        e.preventDefault();
        e.stopPropagation();
        const next = Math.max(focusedIndex - 1, 0);
        setFocusedIndex(next);
        if (isSelectBtn) selectBtnRefs.current[next]?.focus();
      } else if (e.key === "Enter") {
        e.preventDefault();
        e.stopPropagation();
        if (showReasoning) return; // Let the reasoning input handle Enter
        // #642 item 2 — the card auto-focuses on mount with the Recommended
        // option highlighted, so a bare Enter here used to resolve the decision
        // irreversibly (and feed the ledger) on the most common keystroke
        // after opening it. Enter now ARMS the same 3s confirm the `a`
        // shortcut uses (F8); Esc or a focus move cancels. Deliberate
        // activations stay immediate: clicking (or Enter on) an option's
        // Select button bails above (DV1) and fires its own click, and Enter
        // in the typed "Why" input commits from DecisionFooter.
        if (offline || writeLocked || useReplayStore.getState().active) return;
        const focusedOption = event.options[focusedIndex];
        if (focusedOption) setArmedSelect((a) => (a?.optionId === focusedOption.id ? a : { optionId: focusedOption.id, left: 3 }));
      }
    };

    el.addEventListener("keydown", handler);
    return () => el.removeEventListener("keydown", handler);
    // handleSelect closes over phase/reasoning — it MUST be in the deps or the
    // Enter branch runs a stale closure (the sibling shortcut effect below
    // already lists handleSelect for the same reason).
  }, [focusedIndex, resolved, showReasoning, event.options, handleSelect, offline, writeLocked]);

  // F8 (M4) — keyboard-armed select confirm. null = disarmed.
  const [armedSelect, setArmedSelect] = useState<{ optionId: string; left: number } | null>(null);
  // Latest-ref (the F10/G5 idiom): handleSelect is an inline arrow with new
  // identity every render — keying the tick on it reset the pending timeout
  // on ANY re-render (hover, composer keystrokes, WS traffic), stalling the
  // bar at "3s" indefinitely (review-caught).
  const handleSelectRef = useRef<(optionId: string) => void>(() => {});
  handleSelectRef.current = handleSelect;
  // #623 — false while this card's pane plays its exit animation after you
  // select another artifact. inert stops clicks and keys there, not timers, so
  // an armed select would otherwise resolve the decision you just left.
  // Outside AnimatePresence it is true.
  const isPresent = useIsPresent();

  // The lazy card can mount after focus has moved. Transfer focus only from
  // the selected pane's wrapper, or from the body for a standalone card.
  useEffect(() => {
    const card = containerRef.current;
    if (!card || resolved || !isPresent) return;
    const pane = card.closest("[data-dp-pane]");
    if (document.activeElement !== (pane ?? document.body)) return;
    if (pane && (!artifactId || pane.hasAttribute("inert") ||
      pane.getAttribute("data-artifact-id") !== artifactId ||
      useArtifactStore.getState().selectedArtifactId !== artifactId)) return;
    card.focus({ preventScroll: true });
  }, [artifactId, isPresent, resolved]);

  useEffect(() => {
    if (!armedSelect) return;
    if (!isPresent) {
      setArmedSelect(null);
      return;
    }
    if (armedSelect.left <= 0) {
      const { optionId } = armedSelect;
      setArmedSelect(null);
      handleSelectRef.current(optionId);
      return;
    }
    const t = setTimeout(
      () => setArmedSelect((a) => (a ? { ...a, left: a.left - 1 } : a)),
      1000,
    );
    return () => clearTimeout(t);
  }, [armedSelect, isPresent]);
  // F8 review — focus-move disarms: expiry committing the option captured at
  // arm time while the ring shows another is the D3/U4 wrong-selection
  // hazard. `a` again re-arms at the new focus.
  useEffect(() => {
    setArmedSelect(null);
    // focusedIndex only — arming itself must not immediately disarm.
    // (setState is identity-stable, so the deps are complete — G8's
    // exhaustive-deps agrees.)
  }, [focusedIndex]);
  useEffect(() => {
    if (!armedSelect) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setArmedSelect(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [armedSelect]);

  // UX6 — the global a/r shortcuts (App dispatches dp:artifact-shortcut) did
  // nothing on a decision: only ArtifactStatusActions listened, and a decision
  // renders DecisionCard. Map approve → select the focused option, revise →
  // open the send-back composer.
  useEffect(() => {
    // #207 (I2) — the global a/r (approve/revise) shortcuts do nothing on a
    // read-only decision: no arming a select, no opening the send-back composer.
    if (!artifactId || resolved || writeLocked) return;
    const onShortcut = (evt: Event) => {
      const detail = (evt as CustomEvent).detail as { artifactId?: string; action?: string } | undefined;
      if (!detail || detail.artifactId !== artifactId) return;
      if (detail.action === "approve") {
        // F8 (M4) — decisions are the highest-stakes artifact and got the
        // LEAST confirmation: one `a` keystroke committed the resolution
        // irreversibly (feeding the ledger) while App.tsx's contract and the
        // ? help both promise a 3s confirm.
        // Arm the same countdown the footer uses; Escape/Cancel bails.
        const optionId = event.options[focusedIndex]?.id ?? event.options[0]?.id;
        if (optionId) setArmedSelect({ optionId, left: 3 });
      } else if (detail.action === "revise") {
        // mirror the footer button — the two composers are mutually exclusive
        setShowSendBack(true);
        setShowReasoning(false);
      }
    };
    window.addEventListener("dp:artifact-shortcut", onShortcut);
    return () => window.removeEventListener("dp:artifact-shortcut", onShortcut);
    // (The approve branch only ARMS now — no handleSelect in deps; the tick
    // effect reads it through the latest-ref.)
  }, [artifactId, resolved, writeLocked, focusedIndex, event.options]);

  // Send-back-with-comment: posts a tagged question comment that the
  // server's firstCallHint promotes to "REVISION REQUEST" priority. Agent
  // is told (in the embedded protocol) to call revise_artifact mode=
  // "supersede" rather than just answer_question. Decision artifact stays
  // pending until the agent supersedes it (or the user picks an option
  // anyway).
  //
  // X5 race-guard: same inFlightRef pattern as submitSelection. A rapid
  // double-click on the Send Back button used to fire the comment twice
  // because React state didn't flush before the second tap. The ref
  // short-circuits synchronously.
  const submitSendBack = async () => {
    const text = sendBackText.trim();
    // #207 (I2) — inert on a read-only decision (the footer trigger is withheld,
    // but guard the submit too so no keyboard path can post send-back feedback).
    if (writeLocked) return;
    if (!artifactId || !text || phase.kind !== "idle" || inFlightRef.current) return;
    inFlightRef.current = true;
    const sentDraft = sendBackText;
    try {
      await submitComment(
        artifactId,
        text,
        { sectionId: "decision_revision_requested" } as any,
        { intent: "question" },
      );
      setPhase({ kind: "sentBack" });
      setShowSendBack(false);
      setSendBackText("");
      clearDraftIfUnchanged(`dec-sendback:${decisionId}`, sentDraft); // #417 review, as above
    } catch {
      // UX7d — store surfaced the error toast; keep the composer open + text for
      // retry (don't advance to sentBack) instead of an unhandled rejection.
    } finally {
      inFlightRef.current = false;
    }
  };

  // #169 (F1/F2) — the HARD reject: the human rejects the whole FRAMING with a
  // reason (and, optionally, names the concept — the cross-project ledger key).
  // POSTs status:"rejected" so the server records ONE framing-level entry
  // (routes.ts), which blocks re-proposing the same question but NOT an
  // unrelated edit that happens to mention an option. Same inFlightRef guard as
  // submitSendBack.
  const submitReject = async () => {
    const text = rejectText.trim();
    // #207 (I2) — inert on a read-only decision (defensive; the trigger is gone).
    if (writeLocked) return;
    if (!artifactId || !text || phase.kind !== "idle" || inFlightRef.current) return;
    inFlightRef.current = true;
    // R2 — hoisted out of the call so the cross-project offer below reads the
    // SAME key that was sent (they can't drift).
    const concept = rejectConcept.trim() || undefined;
    try {
      await updateArtifactStatus(artifactId, "rejected", text, concept);
      // R2 — the first-reject CROSS-PROJECT card, wired to the artifact type
      // the product actually teaches with. Q2 built this offer and hung it off
      // ArtifactStatusActions only; a DECISION reject — the demo, the hero
      // image and the README all use decisions — recorded the stance and
      // offered nothing, so the one honest moment to ask "want this on your
      // other projects too?" was spent silently on the most common path.
      // Same shape as ArtifactStatusActions: only when the human NAMED the
      // pattern (the field that just told them it's a cross-project memory
      // key), and the sessionId rides along so the store can decline in a DEMO
      // session, where the preference write is a no-op this one-time card would
      // otherwise burn itself on.
      if (concept) {
        useCrossProjectStore
          .getState()
          .noteStanceRecorded(useConnectionStore.getState().sessionId);
      }
      setRejectSent(true);
      setShowReject(false);
      setRejectText("");
      setRejectConcept("");
    } catch {
      // Store toasted; keep the composer + text for retry.
    } finally {
      inFlightRef.current = false;
    }
  };

  // Q3: file a question-intent comment asking the agent for a horizon
  // prediction. The comment carries intent:"question" + sectionId
  // "horizon_check:request" so check_feedback surfaces it prominently and the
  // agent answers it directly (via answer_question). NOTE: this used to ask the
  // agent to call a `request_horizon_check` tool — removed in III12; the live
  // workflow is a plain question the agent answers. Local state prevents
  // double-firing from a trigger-happy click.
  const requestHorizonCheck = async (horizon: "3mo" | "1y" | "2y") => {
    if (!artifactId || horizonRequested) return;
    // Optimistic for a snappy "✓ Asked", but roll back on a failed POST — else
    // the button is permanently stuck showing success with no way to retry.
    setHorizonRequested(horizon);
    try {
      await submitComment(
        artifactId,
        `Looking ${horizon} out: what's the most likely way this decision causes pain, and what would you watch for? Answer here so it's captured for later.`,
        { sectionId: `horizon_check:request:${horizon}` } as any,
        { intent: "question" },
      );
    } catch {
      setHorizonRequested(null);
    }
  };

  // Resolved state
  if (resolved) {
    return (
      <>
        <ResolvedDecisionView
          event={event}
          selectedId={selectedId}
          reasoning={reasoning}
          agentPickedUp={agentPickedUp}
          sessionId={sessionId}
          decisionId={effectiveDecisionId}
          writeLocked={writeLocked}
          artifactId={artifactId}
          stakes={stakes}
          showOptions={showOptions}
          setShowOptions={setShowOptions}
          horizonRequested={horizonRequested}
          onRequestHorizon={requestHorizonCheck}
          onOpenRepair={() => setShowRepair(true)}
        />

        {showRepair && sessionId && (
          <RepairDecisionModal
            sessionId={sessionId}
            decisionContext={event.context}
            options={event.options}
            chosenOptionId={selectedId ?? ""}
            chosenReasoning={reasoning}
            resolvedAt={initialResolved?.resolvedAt}
            decisionId={decisionId}
            onClose={() => setShowRepair(false)}
          />
        )}
      </>
    );
  }

  // Grid layout: 2 options → 2 cols, 3+ → 3 cols (max 4). Below the narrow
  // breakpoint (900px) everything stacks to a single column so split-screen
  // with Claude Code stays usable.
  // #838 — focus view only (no provider → null → the markup below is unchanged).
  const refined = focusMode !== null;
  const hideRepeatedQuestion = refined && !!event.title && !!focusMode.pageTitle &&
    event.title.trim().toLowerCase() === focusMode.pageTitle.trim().toLowerCase();
  const gridCols =
    event.options.length === 2
      ? "grid-cols-1 min-[900px]:grid-cols-2"
      : event.options.length >= 3
        ? "grid-cols-1 min-[900px]:grid-cols-3"
        : "";

  // #174 — the decision-interaction bundle, threaded into the inline footer AND
  // reused verbatim by the workbench so choose / reject / send-back behave
  // identically in both surfaces (no duplicated state machine).
  const footerProps = {
    options: event.options,
    focusedIndex,
    artifactId,
    stakes,
    showSendBack,
    setShowSendBack,
    sendBackText,
    setSendBackText,
    submitSendBack,
    sendBackSent,
    showReject,
    setShowReject,
    rejectText,
    setRejectText,
    rejectConcept,
    setRejectConcept,
    submitReject,
    rejectSent,
    showReasoning,
    setShowReasoning,
    reasoning,
    setReasoning,
    onSelect: handleSelect,
    // #207 (I2) — one flag threads the write-lock to BOTH DecisionFooter
    // instances (the inline card + the workbench's), so choose/reject/send-back
    // go inert everywhere without duplicating the guard.
    locked: writeLocked,
  };

  return (
    <div
      ref={containerRef}
      tabIndex={0}
      className={`${refined ? "mx-0 sm:mx-3" : "mx-3"} my-3 p-4 bg-accent-violet-dim/25 border border-accent-violet/20 rounded-lg focus:outline-none`}
    >
      {/* #838 (focus view) — the header wraps as whole chips on a phone
          instead of breaking "Let's think this through" word by word. */}
      <div className={`flex items-center gap-2 mb-3${refined ? " flex-wrap gap-y-1.5" : ""}`}>
        <span className="inline-block w-2 h-2 rounded-full bg-accent-violet-strong animate-pulse" />
        <span className={`text-sm font-semibold text-accent-violet${refined ? " whitespace-nowrap" : ""}`}>Let's think this through</span>
        {stakes && stakes !== "low" && (
          <span
            className={`${refined ? "whitespace-nowrap " : ""}text-2xs font-medium uppercase tracking-wide px-1.5 py-0.5 rounded ${
              stakes === "high"
                ? "bg-accent-red-dim text-accent-red"
                : "bg-accent-amber-dim text-accent-amber"
            }`}
            title={stakes === "high" ? "High stakes — the agent flagged this as consequential" : "Medium stakes"}
          >
            {stakes} stakes
          </span>
        )}
        {/* #174 — the ONE affordance the clean card gains: expand into the
            focused discuss workbench (side-by-side compare + grain commenting).
            Kept out of the option grid so it's misclick-safe. Gated on
            artifactId — grain comments need something to anchor to.
            #207 (I2) — WITHHELD on a read-only (retracted/terminal or replayed)
            decision: the workbench's sole purpose is grain-comment composers, so
            hiding the entry matches how a RESOLVED decision keeps the workbench
            unreachable (the resolved early-return never renders it). */}
        {artifactId && !writeLocked && (
          <button
            type="button"
            onClick={() => setShowWorkbench(true)}
            aria-label={
              discussCount > 0
                ? `Expand to discuss — ${discussCount} comment${discussCount === 1 ? "" : "s"}`
                : "Expand to discuss this decision"
            }
            data-dp-discuss={refined ? "" : undefined}
            className={`ml-auto inline-flex items-center gap-1.5 text-2xs font-semibold text-accent-blue bg-accent-blue-dim border border-accent-blue/40 rounded ${refined ? "px-1.5 sm:px-2" : "px-2"} py-1 hover:bg-accent-blue-dim/80 transition-colors press-scale`}
          >
            {/* #838 (focus view) — on a phone Discuss is icon-only (the
                aria-label above names it) so it stays inline in the header row. */}
            <span aria-hidden="true" className="inline-flex items-center"><SpeechIcon className="w-3 h-3" /></span>{refined ? <span className="hidden sm:inline">Discuss</span> : " Discuss"}
            {discussCount > 0 && !refined && (
              <span className="bg-accent-blue-strong text-white rounded-full text-[9px] font-bold px-1.5 py-px">
                {discussCount}
              </span>
            )}
          </button>
        )}
        {/* #838 (focus view) — the count is its own control: it jumps to the
            threads in the Comments section, so on a long page the link between
            the badge and its comments isn't lost. Discuss still opens the
            workbench. */}
        {refined && artifactId && !writeLocked && discussCount > 0 && (
          <button
            type="button"
            onClick={() => jumpToFocusComments()}
            aria-label={`Go to ${discussCount} comment${discussCount === 1 ? "" : "s"} on the options`}
            title="Go to these comments"
            data-testid="focus-discuss-count"
            className="inline-flex items-center bg-accent-blue-strong text-white rounded-full text-[10px] font-bold px-2 py-0.5 hover:brightness-110 press-scale"
          >
            {discussCount}
          </button>
        )}
        {/* #207 (I2) — the nav hint promises keyboard SELECTION; on a read-only
            decision that's a lie, so swap in the quiet read-only affordance (the
            same H3 title/aria wording used on the locked research triad). The
            Discuss button is hidden when locked, so re-add ml-auto to keep the
            note right-aligned. */}
        {writeLocked ? (
          <span
            className="ml-auto text-2xs text-text-muted italic"
            title="Read-only — this artifact was retracted or is being replayed"
            aria-label="Read-only — this artifact was retracted or is being replayed"
          >
            Read-only
          </span>
        ) : (
          <span className={`text-2xs text-text-muted ${artifactId ? "" : "ml-auto"}${refined ? " hidden lg:inline" : ""}`}>↑↓ navigate · Enter selects highlighted (3s, Esc cancels)</span>
        )}
      </div>
      {/* M1.1 — when the agent named the fork with a short `title`, lead with it
          as the card's question heading and demote the full `context` to
          secondary background prose. Absent title → render context as the
          primary text exactly as before. */}
      {event.title ? (
        <>
          {/* #838 — in focus view the page title already asks it. */}
          {!hideRepeatedQuestion && <h3 className="text-base font-semibold text-text-primary mb-2">{event.title}</h3>}
          <SimpleMarkdown text={event.context} className="text-sm text-text-secondary mb-4 space-y-2" />
        </>
      ) : (
        <SimpleMarkdown text={event.context} className="text-sm text-text-primary mb-4 space-y-2" />
      )}

      {/* F8 (M4) — keyboard-select confirm bar (mirrors the footer's). */}
      {armedSelect && (
        <div className="mb-2 space-y-1.5">
          <div className="flex items-center justify-between">
            <span className="text-2xs text-accent-green">
              Will select “{event.options.find((o) => o.id === armedSelect.optionId)?.title ?? armedSelect.optionId}” in {armedSelect.left}s… (Esc to cancel)
            </span>
            <button
              onClick={() => setArmedSelect(null)}
              className="text-2xs text-text-muted hover:text-text-secondary press-scale"
            >
              Cancel
            </button>
          </div>
          <div className="h-0.5 bg-surface-elevated rounded-full overflow-hidden">
            <div
              className="h-full bg-accent-green transition-all duration-1000 ease-linear"
              style={{ width: `${(armedSelect.left / 3) * 100}%` }}
            />
          </div>
        </div>
      )}

      {/* #492 — the closed state, to you, with the way forward. */}
      {closed && (
        <div className="mb-2 px-3 py-2 rounded border border-border-default bg-surface-elevated text-xs text-text-secondary" data-testid="decision-closed">
          {closed.status === "superseded" && closed.successorStatus ? (
            <>This question was revised, and the newer version was {nonAnswerableVerb(closed.successorStatus)} too — there&apos;s nothing to answer here.</>
          ) : closed.status === "superseded" ? (
            <>
              {closed.supersededBy && !replaying ? "This question was revised — answer the new version." : "This version is read-only."}{" "}
              {closed.supersededBy && (
                <button
                  type="button"
                  onClick={() => {
                    const id = closed.supersededBy!.artifactId;
                    if (focusMode || replaying) focusExactArtifact(id);
                    else useArtifactStore.getState().openArtifact(id);
                  }}
                  className="text-accent-blue underline font-medium"
                >
                  Open the new version →
                </button>
              )}
            </>
          ) : closed.status === "retracted" ? (
            <>Claude withdrew this question — there&apos;s nothing to answer here.</>
          ) : (
            <>This question was closed — it was overtaken by new information.</>
          )}
        </div>
      )}

      {/* Options grid */}
      <div data-dp-decision-options={refined ? "" : undefined} className={`grid gap-2 ${gridCols}`}>
        <AnimatePresence>
          {event.options.map((option, idx) => (
            <OptionCard
              key={option.id}
              option={option}
              index={idx}
              focused={idx === focusedIndex}
              submitting={submitting}
              locked={writeLocked}
              offlineReason={offline}
              hideSelect={!!closed}
              artifactId={artifactId}
              onSelect={handleSelect}
              onFocus={setFocusedIndex}
              selectButtonRef={(el) => { selectBtnRefs.current[idx] = el; }}
            />
          ))}
        </AnimatePresence>
      </div>

      {/* DV1 — diagrams live in a SEPARATE full-width bar BELOW the option grid,
          not inside the cards: an in-card toggle is a big misclick target that
          would resolve the decision. This bar is outside every selectable card,
          so it can be full-width + prominent with zero misclick risk. Expanding
          shows each option's diagram(s) in a column that lines up under the
          option above (read-only VisualBody). */}
      {event.options.some((o) => Array.isArray(o.visuals) && o.visuals.length > 0) && (
        <div className="mt-2">
          <button
            type="button"
            onClick={() => setShowDiagrams((v) => !v)}
            aria-expanded={showDiagrams}
            className="w-full flex items-center justify-center gap-2 px-3 py-2.5 rounded-lg text-xs font-semibold border border-accent-blue/40 bg-accent-blue/10 text-accent-blue hover:bg-accent-blue/20 hover:border-accent-blue/60 transition-colors"
          >
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true" className="shrink-0">
              <rect x="1.5" y="6" width="5" height="4" rx="1" />
              <rect x="9.5" y="1.5" width="5" height="4" rx="1" />
              <rect x="9.5" y="10.5" width="5" height="4" rx="1" />
              <path d="M6.5 8H8M8 8V3.5H9.5M8 8V12.5H9.5" />
            </svg>
            {showDiagrams ? "Hide diagrams" : "Compare diagrams"}
            <span aria-hidden="true">{showDiagrams ? "▴" : "▾"}</span>
          </button>
          {showDiagrams && (
            <div className={`mt-2 grid gap-2 ${gridCols}`}>
              {event.options.map((option) => (
                <div key={option.id} className="space-y-2 min-w-0">
                  <div className="text-2xs font-semibold text-text-muted truncate">{option.title}</div>
                  {Array.isArray(option.visuals) && option.visuals.length > 0 ? (
                    option.visuals.map((v) => (
                      <div key={v.id} className="group relative bg-surface-secondary rounded-lg border border-white/[0.06] p-2 space-y-1">
                        {/* #173 — the ONE affordance the compare grid gains: a
                            hover/focus button that opens the diagram full-width
                            in the focused view where region-commenting is live.
                            The grid itself stays read-only (no drag-select in
                            cramped cells). Only shown for a diagram when we have
                            a real artifactId to anchor comments to. Kept in the
                            tab order (focus-visible reveals it) so it's keyboard
                            reachable — the a11y contract. */}
                        {artifactId && v.kind === "diagram" && (
                          <button
                            type="button"
                            onClick={() => setFocusedDiagram({ optionId: option.id, optionTitle: option.title, visual: v })}
                            aria-label={`Expand the ${option.title} option's ${v.title || "diagram"} to comment`}
                            className="absolute top-1.5 right-1.5 z-10 inline-flex items-center gap-1 rounded px-1.5 py-1 text-2xs font-semibold text-white bg-accent-blue-strong shadow-md opacity-0 group-hover:opacity-100 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-focus transition-opacity press-scale"
                          >
                            <span aria-hidden="true">⤢</span> Expand to comment
                          </button>
                        )}
                        {v.title && <div className="text-2xs text-text-muted">{v.title}</div>}
                        {/* artifactId optional on DecisionCard; VisualBody only
                            uses it for comment anchoring, skipped under readOnly. */}
                        <VisualBody artifactId={artifactId ?? ""} visual={v} readOnly />
                        {v.caption && (
                          <div className="text-2xs text-text-secondary leading-relaxed">{v.caption}</div>
                        )}
                      </div>
                    ))
                  ) : (
                    <div className="text-2xs text-text-muted italic px-1">No diagram for this option.</div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* #209 (J1) — a RETRACTED (write-locked) decision surfaces the agent's
          withdrawal reason in its read-only footer, parity with the plan /
          status-panel renderer ("↩ Retracted by agent — <reason>"). Gated on
          writeLocked so it only shows on a closed decision, and on a non-empty
          reason so an unexplained retract stays quiet. */}
      {writeLocked && retractReason && (
        <div className="mt-3 pt-2 border-t border-border-default flex items-start gap-2">
          <span className="text-text-muted text-sm shrink-0" aria-hidden="true">↩</span>
          <div className="space-y-0.5">
            <div className="text-xs text-text-muted font-medium">Retracted by agent</div>
            <div className="text-2xs text-text-muted italic">{retractReason}</div>
          </div>
        </div>
      )}

      {/* X11 — escape-hatch footer (send-back + reasoning composers, tertiary
          affordance row). */}
      <DecisionFooter
            offlineReason={offline} {...footerProps} />

      {/* #174 — the focused discuss workbench. Reuses the same footerProps
          bundle for its decision-level actions, and nests #173's diagram view
          as a zoom target. artifactId is guaranteed truthy here (the Discuss
          affordance only renders when it's set).
          #207 (I2 review) — `showWorkbench` is LOCAL state that survives a WS
          status flip: a workbench opened while writable would otherwise stay
          mounted (grain composers live) after the agent retracts. Gate the
          RENDER on !writeLocked too — matching the resolved-decision precedent
          (the resolved early-return unmounts it) — and thread readOnly through
          as a belt for any future render path. */}
      {showWorkbench && artifactId && !writeLocked && (
        <DecisionWorkbench
          event={event}
          artifactId={artifactId}
          stakes={stakes}
          footerProps={footerProps}
          readOnly={writeLocked}
          onClose={() => setShowWorkbench(false)}
        />
      )}

      {/* #173 — the focused region-commenting dialog for an option's diagram.
          Self-contained + prop-driven (artifactId is guaranteed truthy here —
          the expand affordance only renders when it's set). */}
      {focusedDiagram && artifactId && (
        <DecisionDiagramFocus
          artifactId={artifactId}
          optionId={focusedDiagram.optionId}
          optionTitle={focusedDiagram.optionTitle}
          visual={focusedDiagram.visual}
          onClose={() => setFocusedDiagram(null)}
        />
      )}
    </div>
  );
}

/**
 * D6 (P2) — the decision-artifact wrapper, moved here from ArtifactPanel so
 * the coercion boundary (and with it the Zod runtime) lives in THIS lazy
 * chunk instead of the entry. Behavior is verbatim from the old inline IIFE.
 */
export function DecisionArtifactView({ artifact }: { artifact: Artifact }) {
  // Coercion boundary: options always an array, context/decisionId always
  // strings. (The empty-options bail is AFTER the hooks below — rules-of-hooks.)
  const dc = coerceDecisionContent(artifact.content);
  // decisionId defaults to "" — fall back to the artifact id, not "".
  const effectiveDecisionId = dc.decisionId || artifact.id;

  // Bug3 — a resolved decision must show its chosen option after a COLD reload.
  // On a normal (non-replay) load the resolved record lives in the artifact
  // store (seeded from data.state.decisions on hydrate); in replay it lives in
  // the replay store. Subscribe to both so a cross-tab resolve reflects live.
  const replayActive = useReplayStore((s) => s.active);
  const replayDecisions = useReplayStore((s) => s.decisions);
  const replayCursor = useReplayStore((s) => s.active ? s.cursor : "");
  const liveResolved = useArtifactStore((s) => s.resolvedDecisions[effectiveDecisionId]);

  // #207 (I2) — the WRITE-AXIS lock, via the shared useWriteLock hook
  // (retracted/terminal → "closed", replay → "frozen"). Threaded into
  // DecisionCard so an UNRESOLVED retracted decision's option grid + footer +
  // Discuss entry go read-only. (A resolved decision renders ResolvedDecisionView
  // regardless — out of this residue's scope.)
  const writeLocked = useWriteLock(artifact.status);
  // #492 — a CLOSED decision (superseded / retracted / obsolete, unanswered):
  // the card says so and offers no Select; a superseded one links its newest
  // version (the same live-successor walk every stale-id caller uses).
  // #493 review — walk the version chain (parentId) to the newest successor,
  // as "id|status" (a primitive, so the selector is render-stable). A decision
  // with a successor is superseded even before its own status says so (the
  // revise window), and a successor that is itself closed gets no link.
  const successorKey = useArtifactStore((s) => {
    let latest: Artifact = artifact;
    const seen = new Set<string>([artifact.id]);
    for (;;) {
      const next = s.artifacts.find((a) =>
        a.sessionId === artifact.sessionId && a.parentId === latest.id && !seen.has(a.id) &&
        (!replayCursor || a.createdAt <= replayCursor),
      );
      if (!next) break;
      seen.add(next.id);
      latest = next;
    }
    return latest.id === artifact.id ? null : `${latest.id}|${latest.status}`;
  });
  const [successorId, successorStatus] = successorKey ? successorKey.split("|") : [null, null];
  // #493 review — the shared answerability rule decides whether the newest
  // version is worth linking (rejected / withdrawn / closed / … → no link).
  const successorClosed = !!successorStatus && !decisionCanAcceptAnswer(successorStatus);
  const closedStatus = successorId
    ? ("superseded" as const)
    : (["retracted", "obsolete", "superseded"] as const).find((st) => st === artifact.status);

  // An options-less decision has nothing to render, so bail (after the hooks).
  if (dc.options.length === 0) return null;

  let initialResolved: InitialResolved | undefined;
  if (replayActive) {
    // When viewing a past resolved decision via replay, pull the record so
    // DecisionCard can open in the resolved state with the Re-pair button.
    const record = replayDecisions.find(
      (d) => d.decisionId === effectiveDecisionId || d.artifactId === artifact.id,
    );
    initialResolved = record?.response
      ? {
          optionId: record.response.optionId,
          reasoning: record.response.reasoning,
          resolvedAt: record.resolvedAt,
        }
      : undefined;
  } else if (liveResolved) {
    initialResolved = {
      optionId: liveResolved.optionId,
      reasoning: liveResolved.reasoning,
      resolvedAt: liveResolved.resolvedAt,
    };
  }

  return (
    <>
      {/* #572 slice A — the brief this card is an exception to (text only). */}
      <BriefRefChip artifact={artifact} />
      <DecisionCard
        event={{
          type: "decision_request",
          decisionId: effectiveDecisionId,
          context: dc.context,
          // M1.1 — the short fork-naming title (when present) drives the card
          // header; context becomes the secondary background prose.
          ...(dc.title ? { title: dc.title } : {}),
          options: dc.options,
        }}
        decisionId={effectiveDecisionId}
        artifactId={artifact.id}
        sessionId={artifact.sessionId}
        stakes={dc.stakes}
        initialResolved={initialResolved}
        writeLocked={writeLocked}
        closed={closedStatus && !initialResolved
          ? {
              status: closedStatus,
              ...(successorId && !successorClosed ? { supersededBy: { artifactId: successorId } } : {}),
              ...(successorClosed ? { successorStatus: successorStatus as DecisionNonAnswerableStatus } : {}),
            }
          : undefined}
        retractReason={
          artifact.status === "retracted"
            ? (typeof (artifact.content as { retractReason?: unknown })?.retractReason === "string"
                ? ((artifact.content as { retractReason?: string }).retractReason)
                : undefined)
            : undefined
        }
      />
    </>
  );
}
