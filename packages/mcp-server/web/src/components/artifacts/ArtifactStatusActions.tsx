import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import { useInFocusView } from "../../lib/focusMode";
import { RESPOND_COMPOSER_TYPES } from "../../lib/respondComposer";
import { useIsPresent } from "motion/react";
import type { Artifact } from "@deeppairing/shared";
import { useArtifactStore, rootArtifactId } from "../../stores/artifact";
import { focusExactArtifact } from "../../lib/plan-step-comments";
import { useDraft, clearDraftIfUnchanged } from "../../hooks/useDraft";
import { useToastStore } from "../../stores/toast";
import { useConnectionStore } from "../../stores/connection";
import { useReplayStore } from "../../stores/replay";
import { useCrossProjectStore } from "../../stores/crossProject";
import { useChainComments } from "../../hooks/useChainComments";
import { summarizeOpenSuggestions, openSuggestionsConfirmLabel } from "../../lib/openSuggestions";
import { WAITING_TONE } from "../../lib/waitingTone";
import { ApproveCountdown } from "./ApproveCountdown";
import { LANE_MARKS } from "../../lib/laneMarks";
import { useOfflineReason } from "../../hooks/useOfflineReason";
import { useUnsavedText } from "../../lib/unsavedText";
import { ApproveRefusalNote, approveRefusalOf, keyApproveRefusal, liveApproveRefusal, type KeyedApproveRefusal } from "./ApproveRefusalNote";

interface ArtifactStatusActionsProps {
  artifact: Artifact;
  /** Hide the plain Approve affordance (and disable auto-approve) when the
   *  parent supplies its own approve path — e.g. PlanArtifact's "Approve with
   *  modifications" while steps are unchecked. Without this, a plain Approve
   *  would silently approve the plan as-is and discard the human's step
   *  deselections. Reject / Request changes / Respond / Ask stay available. */
  hideApprove?: boolean;
  /** #193 E2 — the read-only comprehension lifecycle (the EXPLAINER). Replaces
   *  the verdict triad entirely with an ACKNOWLEDGE footer: one primary "Got it"
   *  (approves under the hood — reuses the status machinery, relabeled) plus a
   *  secondary "Ask more" that focuses the artifact's ask-anything composer.
   *  NO Reject, NO Request-changes — nothing here proposes an approach, so there
   *  is no taste stance to capture and no redraft to demand. */
  acknowledgeMode?: boolean;
  /** Optional report receipt using existing approval status, with correction actions retained. */
  informationalReport?: boolean;
  /** #193 E2 — called when the human clicks "Ask more" in acknowledge mode; the
   *  parent focuses its ask-anything composer. */
  onAskMore?: () => void;
  /** #193 E2 — suppress the reject-concept ("name the pattern") ledger capture
   *  (the DEBRIEF). The debrief keeps Approve / Request-changes / Reject, but a
   *  rejected debrief is an account of finished work, not a proposed approach —
   *  so Reject records NO cross-project taste stance. Reject becomes a one-step
   *  "redo the digest" (the typed reason rides along); the plain rejected status
   *  still lands. The server guards this authoritatively too. */
  suppressRejectConcept?: boolean;
}

const COUNTDOWN_SECONDS = 10;

const KEYBOARD_CONFIRM_SECONDS = 3;

// ---------------------------------------------------------------------------
// E6 — the footer state machine.
// ---------------------------------------------------------------------------
interface FooterState {
  comment: string;
  submitting: boolean;
  rejecting: boolean;
  rejectConcept: string;
  /** #866 slice 2 — "Other names for this?" (comma- or line-separated). */
  rejectAliases: string;
  /** Armed auto/keyboard-approve countdown; null = disarmed. */
  countdown: number | null;
  countdownMax: number;
  /** A cancelled countdown STAYS paused so confidence-auto-arm can't re-fire. */
  countdownPaused: boolean;
  /** #521 — the armed countdown is the confidence AUTO-approve (revocable on
   *  eligibility loss), not the human's `a`/⏎ keymap confirm. */
  countdownAuto: boolean;
  /** B6 — sentinel visibility (user reached the artifact's natural end). */
  atEnd: boolean;
  /** Voluntary expansion (Respond… click, textarea focus, `r` shortcut). */
  forceExpanded: boolean;
  /** B7 — manual Minimize; cleared by reaching the end (rising edge) or any engagement. */
  userCollapsed: boolean;
}

export const INITIAL_FOOTER_STATE: FooterState = {
  comment: "",
  submitting: false,
  rejecting: false,
  rejectConcept: "",
  rejectAliases: "",
  countdown: null,
  countdownMax: COUNTDOWN_SECONDS,
  countdownPaused: false,
  countdownAuto: false,
  atEnd: true,
  forceExpanded: false,
  userCollapsed: false,
};

type FooterAction =
  | { type: "typed"; comment: string }
  | { type: "armCountdown"; seconds: number; auto?: boolean }
  | { type: "cancelCountdown" }
  | { type: "tick" }
  | { type: "beginReject"; concept: string }
  | { type: "cancelReject" }
  | { type: "submitStart" }
  | { type: "submitEnd" }
  | { type: "actionSucceeded" }
  | { type: "respondSucceeded"; sent?: string }
  | { type: "rejectConceptTyped"; concept: string }
  | { type: "rejectAliasesTyped"; aliases: string }
  | { type: "sentinel"; atEnd: boolean }
  | { type: "expand" }
  | { type: "minimize" };

/** The ONE cancellation semantics (B7 review: cancelling is ENGAGEMENT —
 *  without un-collapse, a user who minimized earlier had the panel snap to
 *  compact under their Cancel click). */
function cancelled(s: FooterState): FooterState {
  return { ...s, countdown: null, countdownPaused: true, countdownAuto: false, userCollapsed: false };
}

export function footerReducer(s: FooterState, a: FooterAction): FooterState {
  switch (a.type) {
    case "typed": {
      const next = { ...s, comment: a.comment };
      // Typing cancels an armed countdown (was a dedicated effect).
      return a.comment && s.countdown !== null ? cancelled(next) : next;
    }
    case "armCountdown":
      return {
        ...s,
        countdownPaused: false,
        countdownMax: a.seconds,
        countdown: a.seconds,
        countdownAuto: !!a.auto,
      };
    case "cancelCountdown":
      return cancelled(s);
    case "tick":
      return s.countdown === null ? s : { ...s, countdown: s.countdown - 1 };
    case "beginReject":
      return { ...cancelled(s), rejecting: true, rejectConcept: a.concept, rejectAliases: "" };
    case "cancelReject":
      return s.submitting ? s : { ...s, rejecting: false };
    case "submitStart":
      return { ...cancelled(s), submitting: true };
    case "submitEnd":
      return { ...s, submitting: false };
    case "actionSucceeded":
      // Only on success — a failed action keeps the text to retry. (Terminal
      // actions unmount the interactive footer anyway; the clearing matters
      // for state hygiene, not visibly.)
      return { ...s, comment: "", rejecting: false, rejectConcept: "", rejectAliases: "" };
    case "respondSucceeded":
      // E6 review — Respond keeps an open reject panel AND the user's edited
      // concept (main's behavior): a clarifying comment mid-reject must not
      // discard the hand-tuned ledger key.
      // Sol (#672) — a stale completion never clears text typed since the send.
      if (a.sent !== undefined && s.comment !== a.sent) return s;
      return { ...s, comment: "" };
    case "rejectConceptTyped":
      // E6 review — typing the concept is JUST typing (main: setRejectConcept
      // only). Routing it through beginReject re-ran the cancel semantics —
      // convergent, but the machine should say what it does.
      return { ...s, rejectConcept: a.concept };
    case "rejectAliasesTyped":
      return { ...s, rejectAliases: a.aliases };
    case "sentinel":
      // B7' — reaching the end re-opens a minimized panel (rising edge only:
      // minimizing while AT the end sticks until you scroll away and return).
      // Duplicate notifications bail (matches main's same-value setState):
      // IntersectionObserver only notifies on crossings per spec, but a
      // duplicate must not clear a Minimize or mint a render.
      if (a.atEnd === s.atEnd) return s;
      return a.atEnd
        ? { ...s, atEnd: true, userCollapsed: false }
        : { ...s, atEnd: false };
    case "expand":
      return { ...s, userCollapsed: false, forceExpanded: true };
    case "minimize":
      return { ...s, userCollapsed: true, forceExpanded: false };
  }
}

/** #866 slice 2 — split the reject step's "Other names for this?" text on
 *  commas and new lines; blanks dropped. The server validates each name. */
export function splitRejectAliases(text: string): string[] {
  return text.split(/[,\n]/).map((a) => a.trim()).filter((a) => a.length > 0);
}

/** #866 slice 2 review — the daemon's alias rules that can be checked here
 *  (POST /api/stances/:id/aliases; store/stance-add.ts validateStanceAlias):
 *  length 3–60, at least three letters or digits, no control or invisible
 *  characters, at most 12 distinct names. Checked BEFORE the reject posts its
 *  reason comment, so a bad name never leaves a stray comment. The daemon
 *  still has the final say (secret shapes, recovery paths, the stance's
 *  existing names). */
export const REJECT_ALIAS_MAX = 60;
export const REJECT_ALIASES_PER_STANCE = 12;
const REJECT_ALIAS_HIDDEN = /[\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Zl}\p{Zp}]/u;
export function checkRejectAliases(names: readonly string[]): string | null {
  const seen = new Set<string>();
  for (const raw of names) {
    if (REJECT_ALIAS_HIDDEN.test(raw.replace(/[\t\n\r]/g, " "))) {
      return "An other name contains control or invisible characters. Type it again as plain text.";
    }
    const name = raw.replace(/\s+/g, " ").trim();
    if (name.length < 3 || (name.match(/[a-z0-9]/gi)?.length ?? 0) < 3) {
      return `"${name}" is too short for an other name (at least three letters or digits).`;
    }
    if (name.length > REJECT_ALIAS_MAX) {
      return `An other name is ${name.length} characters; keep it to a short phrase (at most ${REJECT_ALIAS_MAX}).`;
    }
    seen.add(name.toLowerCase());
  }
  if (seen.size > REJECT_ALIASES_PER_STANCE) {
    return `A stance can have at most ${REJECT_ALIASES_PER_STANCE} other names (this would make ${seen.size}).`;
  }
  return null;
}

/** #866 slice 2 — the "Other names" field. Its own component so its useId()
 *  runs only while the reject panel is open: the footer's hooks, and every
 *  id generated after them, stay exactly as they were (the #838 guard). */
function RejectAliasesField({ value, invalid, disabled, onChange, onCancel }: {
  value: string;
  invalid: boolean;
  disabled?: boolean;
  onChange: (value: string) => void;
  onCancel: () => void;
}) {
  const id = useId();
  return (
    <div className="mt-1 space-y-1">
      <label htmlFor={id} className="block text-[10px] text-text-muted">
        Other words you or the agent might use for the same approach, separated by commas or new lines. An other name never refuses: a matching proposal gets a note naming this stance, and a matching edit can prompt you in Claude Code. Your existing auto-approval settings still apply.
      </label>
      <textarea
        id={id}
        aria-invalid={invalid ? true : undefined}
        disabled={disabled || undefined}
        rows={2}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") { e.preventDefault(); onCancel(); }
        }}
        placeholder="e.g. “config singleton, shared settings object”"
        className="w-full px-2 py-1 bg-surface-secondary border border-border-default rounded text-xs text-text-primary
                   placeholder-text-muted focus:outline-none focus:ring-1 focus:ring-accent-red resize-y"
      />
    </div>
  );
}

/** Sol (#670) — the confirm ignores activation for this long after arming. */
const DISMISS_CONFIRM_DELAY_MS = 400;

export function ArtifactStatusActions({
  artifact,
  hideApprove = false,
  acknowledgeMode = false,
  informationalReport = false,
  onAskMore,
  suppressRejectConcept = false,
}: ArtifactStatusActionsProps) {
  // F12 — replay renders HISTORICAL artifacts through the live components,
  // and F6 owner-routing means a footer click would write a verdict into a
  // long-exited session's store. The whole footer goes read-only.
  const replayActive = useReplayStore((s) => s.active);
  // #623 — false while this footer's pane plays its exit animation after you
  // select another artifact. The pane is inert then, and every status write
  // below also refuses, so a stray Enter or a countdown reaching zero can't
  // change the artifact you just left. Outside AnimatePresence it is true.
  const isPresent = useIsPresent();
  const presentRef = useRef(isPresent);
  presentRef.current = isPresent;
  const updateArtifactStatus = useArtifactStore((s) => s.updateArtifactStatus);
  const submitComment = useArtifactStore((s) => s.submitComment);
  // #885 — the newer version a superseded footer links back to.
  // In replay, only a successor that already exists at the cursor (the one
  // openArtifactExact will accept), never one from later in the history.
  const replayCursor = useReplayStore((s) => (s.active ? s.cursor : ""));
  const successor = useArtifactStore((s) => s.artifacts.find((a) =>
    a.parentId === artifact.id && a.sessionId === artifact.sessionId && !(replayCursor && a.createdAt > replayCursor)));
  const autonomyLevel = useConnectionStore((s) => s.autonomyLevel);
  const commentRef = useRef<HTMLTextAreaElement>(null);

  // Reject-concept capture: rejecting is the highest-value teaching moment, so
  // we name the PATTERN being rejected (the cross-project ledger key) instead
  // of letting the moat key on the artifact title. Clicking Reject reveals a
  // field pre-filled with the agent's own concept (when it named one), editable.
  const agentConcept = (artifact.content as { concept?: { name?: string } } | null)?.concept?.name;

  // E6 — the footer machine is a REDUCER (was 10 useState + 8 effects, three
  // of which existed only to cancel the countdown when some OTHER state
  // changed). The cross-state rules are transitions now:
  //   - typing cancels an armed countdown (was its own effect)
  //   - reaching the end clears a manual Minimize — rising edge, B7' (was its
  //     own effect)
  //   - EVERY countdown cancellation (user Cancel, typing, submit-start,
  //     hideApprove suppression) shares ONE semantics: pause + clear +
  //     un-collapse (the B7 engagement rule)
  // Remaining effects are IO only: interval tick + approve-at-zero, the
  // IntersectionObserver, focus-after-expand, and the shortcut listener.
  const [state, dispatch] = useReducer(footerReducer, INITIAL_FOOTER_STATE);
  // #465 (state G rule 1) — act buttons disable while this tab is disconnected.
  const offline = useOfflineReason();
  const {
    comment, submitting, rejecting, rejectConcept, rejectAliases,
    countdown, countdownMax, countdownPaused, countdownAuto,
    atEnd, forceExpanded, userCollapsed,
  } = state;
  // #487 review — the footer comment isn't a useDraft; register it so the
  // "still loading" Reload warns before discarding it.
  useUnsavedText(`footer:${artifact.id}`, comment);

  // H1 (#202) — the approve gate. Approving while the human's own suggested
  // edits sit pending/countered silently abandons their proposal (the asymmetry
  // with withdraw_artifact the round-4 UX lens flagged). Every FINALIZING
  // approve path — the button, ⌘⏎-on-empty, and the `a`/⏎ keymap's countdown —
  // routes through the gate: it shows a one-line inline confirm naming the open
  // states instead of committing. Confirming ("Approve anyway") proceeds — the
  // human's explicit call, never a hard-block. A ref keeps the countdown-tick
  // effect reading the freshest summary without re-subscribing.
  const chainComments = useChainComments(artifact.id);
  const openSug = useMemo(() => summarizeOpenSuggestions(chainComments), [chainComments]);
  const openSugRef = useRef(openSug);
  openSugRef.current = openSug;
  const [approveConfirm, setApproveConfirm] = useState(false);
  // #866 slice 2 review — an "Other names" problem found before anything posts.
  const [aliasError, setAliasError] = useState<string | null>(null);
  // #866 slice 2 review — the reject reason already posted as a comment by a
  // reject whose status half then failed; a retry with the same text must not
  // post it again.
  // `id` is the server's comment id: the status call names it so the route
  // writes no second copy (one writer for the reason, #866 round 4).
  const postedRejectReasonRef = useRef<{ text: string; id?: string } | null>(null);
  // #686 P2d — the daemon refused a skeleton plan approve (stale view / open
  // line comments); shown in place next to the approve control.
  // #792 — keyed to the revision it answers, so a live revision hides it.
  const [keyedApproveRefusal, setApproveRefusal] = useState<KeyedApproveRefusal | null>(null);
  const approveRefusal = liveApproveRefusal(keyedApproveRefusal, artifact);
  const noteApproveRefusal = (err: unknown, activatedRevision: string) => {
    const refusal = keyApproveRefusal(err, artifact.id, activatedRevision);
    if (!refusal) return;
    setApproveRefusal(refusal);
    // A refused countdown commit must not sit at 0: disarm (and pause) it.
    dispatch({ type: "cancelCountdown" });
  };
  // #543 — Reject / Request changes stay ENABLED on an untouched draft (a
  // disabled-and-faint button hid the verb). Clicking one with no reason
  // records which verb asked, focuses the field and shows the inline prompt;
  // the prompt clears itself as soon as a reason exists.
  const [reasonAsk, setReasonAsk] = useState<null | "reject" | "revise">(null);
  // #668 #1 — obsolete can't be undone, so the pane's Dismiss is two-step,
  // like the PendingBanner chip and the changeset's own Dismiss. Switching
  // artifacts drops an armed confirm.
  const [confirmDismiss, setConfirmDismiss] = useState(false);
  // Sol (#670) — the confirm must be a SEPARATE activation: it renders after
  // "Keep it" (which takes the trigger's place and focus) and stays inert for a
  // beat, so a rapid double-click on the trigger can't commit.
  const [confirmReady, setConfirmReady] = useState(false);
  // The trigger's width at arm time: "Keep it" reserves it, so the destructive
  // confirm starts beyond the trigger's original hit area on the SAME row (a
  // bottom-anchored footer that grew a row would shift content up under it).
  const [dismissTriggerWidth, setDismissTriggerWidth] = useState<number | undefined>(undefined);
  const dismissTriggerRef = useRef<HTMLButtonElement | null>(null);
  const keepItRef = useRef<HTMLButtonElement | null>(null);
  const restoreDismissFocusRef = useRef(false);
  const boundSessionId = useConnectionStore((s) => s.sessionId);
  const confirmDismissRef = useRef(false);
  confirmDismissRef.current = confirmDismiss;
  // The identity that was armed; the write must still match it.
  const armedDismissRef = useRef<{ id: string; version: number; sessionId: string | null } | null>(null);
  // Disarm on any change of pane, binding or eligibility (status/version).
  useEffect(() => {
    setConfirmDismiss(false);
  }, [artifact.id, artifact.status, artifact.version, boundSessionId]);
  // Sol (#670) — Dismiss and approve are competing verdicts: while the
  // confirmation is open no approve countdown may run, whatever armed it
  // (`a`, empty ⌘⏎, confidence auto-arm). The arm sites refuse too.
  useEffect(() => {
    if (confirmDismiss && countdown !== null) dispatch({ type: "cancelCountdown" });
  }, [confirmDismiss, countdown]);
  useEffect(() => {
    if (!confirmDismiss) { setConfirmReady(false); return; }
    keepItRef.current?.focus({ preventScroll: true });
    const t = setTimeout(() => setConfirmReady(true), DISMISS_CONFIRM_DELAY_MS);
    return () => clearTimeout(t);
  }, [confirmDismiss]);
  useEffect(() => {
    if (confirmDismiss || !restoreDismissFocusRef.current) return;
    restoreDismissFocusRef.current = false;
    dismissTriggerRef.current?.focus({ preventScroll: true });
  }, [confirmDismiss]);

  // #668 item 3 — Ask lives beside Respond for the types where Respond is the
  // single artifact-level composer (see RESPOND_COMPOSER_TYPES).
  const showAsk = RESPOND_COMPOSER_TYPES.has(artifact.type) && !acknowledgeMode;
  // Sol (#672) — Respond is now the single artifact-level editor for these
  // types, so it owns the Comments thread's saved draft (same chain-root key,
  // same compare-and-clear): an existing unsent draft loads here, and Respond
  // text survives reloads and supersede auto-advance like the thread's did.
  const chainRootId = useArtifactStore((st) => rootArtifactId(st.artifacts, artifact.id));
  // Owned only while Respond is actually the live editor (a draft, not in
  // replay). Once the artifact leaves review the Comments thread's composer
  // takes the key back, so the two never hold it at the same time.
  const ownsCommentDraft = showAsk && artifact.status === "draft" && !replayActive;
  const respondDraftKey = ownsCommentDraft ? `comment:${chainRootId}:{}` : `respond-unowned:${artifact.id}`;
  const [savedRespondDraft, setSavedRespondDraft] = useDraft(respondDraftKey);
  // Sol (#672) P1 — these run BEFORE the status/replay early returns below,
  // so a mounted draft turning approved (or replay starting) keeps the same
  // hook order.
  // Load a saved draft into an empty editor (mount, key change); then mirror
  // edits back so a reload or remount finds them.
  useEffect(() => {
    if (!ownsCommentDraft) return;
    if (savedRespondDraft && !comment) dispatch({ type: "typed", comment: savedRespondDraft });
  // eslint-disable-next-line react-hooks/exhaustive-deps -- seed on key change only
  }, [respondDraftKey, ownsCommentDraft]);
  useEffect(() => {
    if (ownsCommentDraft && comment !== savedRespondDraft) setSavedRespondDraft(comment);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- mirror the editor into the draft
  }, [comment, ownsCommentDraft]);


  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null);

  // B6 — end-of-artifact sentinel drives compact-while-floating (see the
  // render). atEnd defaults TRUE so test envs without IntersectionObserver
  // (and short artifacts) keep the full footer.
  const sentinelRef = useRef<HTMLDivElement>(null);
  const refinedFocus = useInFocusView(); // #838 — focus view only
  useEffect(() => {
    const el = sentinelRef.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver(([entry]) => {
      if (entry) dispatch({ type: "sentinel", atEnd: entry.isIntersecting });
    });
    io.observe(el);
    return () => io.disconnect();
  }, []);

  const mustExpand = countdown !== null || rejecting || comment.trim().length > 0;
  const expanded = mustExpand || (!userCollapsed && (atEnd || forceExpanded));

  // Focus must happen AFTER the expanded render commits (the textarea doesn't
  // exist while compact). An effect keyed on forceExpanded is deterministic
  // where a requestAnimationFrame race isn't (and rAF never fires in jsdom).
  const wantFocusRef = useRef(false);
  // F10 (G5) — the shortcut listener's deps deliberately exclude `comment`
  // (re-subscribing per keystroke); a ref keeps the read fresh.
  const hasCommentRef = useRef(false);
  hasCommentRef.current = comment.trim().length > 0;
  // #623 — the approved chip takes focus only when approving removed the
  // focused control from THIS footer. The footer root records that as it
  // detaches, which React does before removing its DOM, so the focused element
  // is still in place to check. A disabled control counts too: approving with
  // a note disables the buttons while the comment posts, and a browser may
  // already have dropped that focus to <body>. Page load, j/k, or the agent
  // approving while focus sits elsewhere all leave this false.
  const footerHeldFocusRef = useRef(false);
  const lastFooterFocusRef = useRef<Element | null>(null);
  const trackFooterFocus = useCallback((el: HTMLDivElement | null) => {
    if (!el) return;
    return () => {
      const active = document.activeElement;
      const last = lastFooterFocusRef.current;
      footerHeldFocusRef.current =
        (!!active && active !== document.body && el.contains(active)) ||
        ((active === document.body || active === null) &&
          !!last && el.contains(last) && (last as HTMLButtonElement).disabled === true);
    };
  }, []);
  const noteFooterFocus = (e: { target: EventTarget }) => {
    lastFooterFocusRef.current = e.target as Element;
  };
  // The footer also detaches when the artifact moves to a status with no chip
  // (reviewing, rejected, revised, retracted, obsolete, superseded) or a draft
  // goes read-only in replay. Clear the flag after that commit, so a later move
  // to approved can't claim focus the footer gave up long before. Layout
  // effects run after the detach in the same commit. No deps: it must see
  // every commit, and the check is cheap.
  const footerRendered = artifact.status === "draft" && !replayActive;
  useLayoutEffect(() => {
    if (!footerRendered && artifact.status !== "approved") footerHeldFocusRef.current = false;
  });
  useEffect(() => {
    if (forceExpanded && wantFocusRef.current) {
      wantFocusRef.current = false;
      commentRef.current?.focus();
      commentRef.current?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
    }
  }, [forceExpanded]);
  const askForReason = (verb: "reject" | "revise") => {
    if (offline) return;
    setReasonAsk(verb);
    expandAndFocus();
  };
  const expandAndFocus = () => {
    wantFocusRef.current = true;
    dispatch({ type: "expand" });
    // Already expanded (e.g. atEnd) → the effect won't re-fire; focus directly.
    commentRef.current?.focus();
  };

  // F8 (M3) — the ? help and the arm comment BOTH promised "Esc to cancel";
  // no Escape path existed (App's handler only closes overlays). Scoped to
  // an armed countdown so it can't swallow overlay Escapes.
  const countdownArmed = countdown !== null && !countdownPaused;
  useEffect(() => {
    if (!countdownArmed) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        dispatch({ type: "cancelCountdown" });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // Derived boolean, not [countdown, paused] — the tick decrements countdown
    // every second and re-attaching the window listener per tick is waste.
  }, [countdownArmed]);

  const confidence = (artifact.content as any)?.confidence;
  const shouldAutoApprove =
    // F12 review — without this the countdown armed INVISIBLY during replay
    // (the chip hides the bar) and phantom-toasted a refusal ~10s later.
    !replayActive && !informationalReport &&
    artifact.status === "draft" &&
    confidence === "high" &&
    autonomyLevel !== "supervised" &&
    !countdownPaused &&
    !hideApprove; // parent owns approval (e.g. unchecked plan steps) — don't auto-approve as-is

  useEffect(() => {
    if (shouldAutoApprove && countdown === null && !comment) {
      dispatch({ type: "armCountdown", seconds: COUNTDOWN_SECONDS, auto: true });
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps -- E6 reducer: typing-cancels-countdown is a transition, not a dep — see the reducer header
  }, [shouldAutoApprove]);

  // #521 — eligibility is re-read from CURRENT state at commit time (props via
  // refs, autonomy level straight from the store) so a revocation between the
  // last render and the tick can't slip through.
  const eligibilityRef = useRef({ status: artifact.status, confidence, hideApprove, replayActive, informationalReport });
  eligibilityRef.current = { status: artifact.status, confidence, hideApprove, replayActive, informationalReport };
  const autoEligibleNow = () => {
    const e = eligibilityRef.current;
    return (
      !e.replayActive && !e.informationalReport &&
      e.status === "draft" &&
      e.confidence === "high" &&
      useConnectionStore.getState().autonomyLevel !== "supervised" &&
      !e.hideApprove
    );
  };

  // #521 — any eligibility input revoked (level lowered, confidence changed,
  // status left draft, hideApprove, replay) cancels an armed AUTO countdown
  // immediately. The human's own keymap countdown is never revoked here.
  useEffect(() => {
    if (!shouldAutoApprove && countdownAuto && countdown !== null) dispatch({ type: "cancelCountdown" });
  // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on the eligibility transition; countdown/auto are guards
  }, [shouldAutoApprove]);

  // #465 — an armed auto-approve must not fire into a dead connection.
  useEffect(() => {
    if (offline && countdown !== null) dispatch({ type: "cancelCountdown" });
  // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on the offline transition; countdown is a guard
  }, [offline]);

  // U3 — if approval gets suppressed mid-countdown (e.g. the user unchecks a
  // plan step after pressing `a`), cancel the armed countdown. Otherwise it
  // would tick to 0 and approve the plan as-is, discarding the deselection —
  // exactly the footgun hideApprove exists to prevent.
  useEffect(() => {
    if (hideApprove && countdown !== null) dispatch({ type: "cancelCountdown" });
    // #686 P2d — the same for an open approve prompt: "Approve anyway" would
    // approve the plan as-is and discard the human's step deselections.
    if (hideApprove) { setApproveRefusal(null); setApproveConfirm(false); }
  // eslint-disable-next-line react-hooks/exhaustive-deps -- E6 reducer: the cancel keys on the hideApprove transition; the countdown !== null read is a guard, not an input
  }, [hideApprove]);

  // #792 — a live revision (or a different artifact in this pane) retires a
  // refusal shown for the previous one, so it can't resurface later.
  useEffect(() => {
    setApproveRefusal((k) => (k && !liveApproveRefusal(k, artifact) ? null : k));
  // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on the artifact identity/revision only
  }, [artifact.id, artifact.updatedAt]);

  useEffect(() => {
    if (countdown === null || countdown <= 0 || countdownPaused) {
      if (intervalRef.current) { clearInterval(intervalRef.current); intervalRef.current = null; }
      // The !hideApprove guard is belt-and-suspenders: the effect above already
      // cancels on hideApprove, but never auto-approve while approval is suppressed.
      if (countdown !== null && countdown <= 0 && !countdownPaused && !hideApprove) {
        // H1 (#202) — the countdown is how the `a`/⏎ keymap AND confidence
        // auto-approve commit. Route BOTH through the open-suggestion gate: with
        // an open suggestion the window elapsing surfaces the confirm instead of
        // silently approving.
        if (!presentRef.current || (countdownAuto && !autoEligibleNow())) {
          // #521 — revoked before commit: abort, no approval.
          // #623 — the same for a pane that is leaving: you moved on.
          dispatch({ type: "cancelCountdown" });
        } else if (openSugRef.current.total > 0) {
          setApproveConfirm(true);
        } else if (countdownAuto) {
          // #521 — fire-and-forget, so the daemon's commit-time refusal must be
          // caught here. One calm info toast (not an error): the human changed
          // the level, so the draft quietly staying a draft deserves a line,
          // but nothing went wrong. The store already rolled back.
          const activatedRevision = artifact.updatedAt;
          updateArtifactStatus(artifact.id, "approved", undefined, undefined, "auto_confidence", { inlineRefusal: true }).catch((err) => {
            noteApproveRefusal(err, activatedRevision);
            if ((err as { code?: string } | null)?.code === "auto_approve_not_permitted") {
              useToastStore.getState().push({
                kind: "info",
                title: "Auto-approve was cancelled",
                body: "The autonomy level changed, so this wasn't approved. Review it when you're ready.",
              });
            }
          });
        } else {
          const activatedRevision = artifact.updatedAt;
          updateArtifactStatus(artifact.id, "approved", undefined, undefined, undefined, {
            inlineRefusal: true,
            reviewedRevision: artifact.type === "plan" ? activatedRevision : undefined,
          }).catch((err) => noteApproveRefusal(err, activatedRevision));
        }
      }
      return;
    }
    intervalRef.current = setInterval(() => {
      dispatch({ type: "tick" });
    }, 1000);
    return () => { if (intervalRef.current) clearInterval(intervalRef.current); };
  // eslint-disable-next-line react-hooks/exhaustive-deps -- E6 reducer: tick keys on armed-state only; each countdown change re-runs with a fresh closure, and updates flow through dispatch
  }, [countdown, countdownPaused]);

  useEffect(() => {
    const handler = (evt: Event) => {
      const detail = (evt as CustomEvent).detail as { artifactId: string; action: "approve" | "revise" } | undefined;
      if (!detail || detail.artifactId !== artifact.id) return;
      if (artifact.status !== "draft") return;
      if (!presentRef.current) return; // #623 — a leaving pane takes no shortcuts
      if (confirmDismissRef.current) return; // Sol (#670) — Dismiss confirmation open

      // F10 (G5) — a typed note must never be silently dropped: the zero-tick
      // approves via updateArtifactStatus directly (no submitComment), so
      // arming with text pending lost the note while the visible button
      // promised 'Approve with note'. With a note, `a` behaves like the
      // revise branch instead: expand + focus so the user finishes the
      // thought and clicks the action that carries it. (The confidence
      // auto-arm already gates on !comment for the same reason.)
      if (detail.action === "approve" && !hideApprove && !hasCommentRef.current) {
        // H1 (#202) — the `a`/⏎ keymap must hit the same open-suggestion gate.
        // With a suggestion open, surface the confirm immediately rather than
        // arming a countdown that would only reveal it at zero.
        if (openSugRef.current.total > 0) {
          setApproveConfirm(true);
          return;
        }
        // Arm the same countdown UI used for confidence-auto-approve, but
        // shorter. User can press Esc (via Cancel) to bail.
        dispatch({ type: "armCountdown", seconds: KEYBOARD_CONFIRM_SECONDS });
      } else {
        // Request Revision (needs a reason), OR an approve shortcut while the
        // parent owns approval (hideApprove) — either way, focus the comment
        // textarea instead of approving as-is.
        // B6 review — while the footer floats COMPACT the textarea is
        // unmounted, so commentRef is null and this was a silent no-op (the
        // `r` shortcut died on exactly the long artifacts that float). Expand
        // first; the forceExpanded effect focuses after the commit.
        wantFocusRef.current = true;
        dispatch({ type: "expand" });
        commentRef.current?.focus();
        commentRef.current?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
      }
    };
    window.addEventListener("dp:artifact-shortcut", handler);
    return () => window.removeEventListener("dp:artifact-shortcut", handler);
  }, [artifact.id, artifact.status, hideApprove]);

  // B7 review semantics (cancel = engagement) live in the reducer's
  // `cancelled()` — shared by user Cancel, typing, submit-start, hideApprove.
  const cancelCountdown = () => dispatch({ type: "cancelCountdown" });

  // F12 — replay: replace the mutating footer with a read-only chip.
  // Terminal statuses fall through to their passive chips below (they don't
  // mutate). This sits above the draft footer so no approve/reject/dismiss
  // affordance renders against a historical frame.
  if (replayActive && artifact.status === "draft") {
    return (
      <div className="flex items-center gap-2 pt-2 border-t border-border-default">
        <span className="text-xs text-text-muted font-medium">⏸ Replay — read-only</span>
        <span className="text-2xs text-text-muted">exit replay to review</span>
      </div>
    );
  }

  if (artifact.status === "approved") {
    return (
      <div
        // H1 (a11y) — the approve paths unmount the focused control (Cancel
        // button / textarea) when this chip replaces the footer; focus fell
        // to <body> and keyboard users re-tabbed from the top. The chip is
        // focusable-by-script and takes focus on mount IF the footer held it.
        ref={(el) => {
          if (!el || !footerHeldFocusRef.current) return;
          // Review — ONE-SHOT: inline refs re-attach on every render, and
          // re-focusing whenever activeElement is <body> yanked focus (and
          // scroll) back to the chip on any WS-driven re-render.
          footerHeldFocusRef.current = false;
          // Only the open artifact's chip may claim it: the previous pane stays
          // mounted through its exit animation and re-renders on store changes.
          // Taking focus there loses it to <body> again when that pane unmounts.
          if (
            useArtifactStore.getState().selectedArtifactId === artifact.id &&
            (document.activeElement === document.body || document.activeElement === null)
          ) {
            // #623 — the chip is already in view where the button was; never scroll.
            el.focus({ preventScroll: true });
          }
        }}
        tabIndex={-1}
        className="flex items-center gap-2 pt-2 border-t border-border-default animate-approved rounded p-2 focus:outline-none"
      >
        <span className="text-accent-green text-sm">&#10003;</span>
        {/* #193 E2 — in acknowledge mode "approved" reads as "read + understood",
            not a verdict. The chip says "Read" — the SAME word the header chip
            uses (statusLabelFor), so the acknowledged state reads coherently in
            both places (the button that got here is "Got it"). */}
        <span className="text-xs text-accent-green font-medium">{acknowledgeMode ? "Read" : "Approved"}</span>
      </div>
    );
  }

  if (artifact.status === "rejected") {
    return (
      <div className="flex items-center gap-2 pt-2 border-t border-border-default">
        <span className="text-accent-red text-sm">&#10007;</span>
        <span className="text-xs text-accent-red font-medium">Rejected</span>
      </div>
    );
  }

  if (artifact.status === "superseded") {
    return (
      <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-border-default">
        <span className="text-xs text-text-muted italic">Superseded by newer version</span>
        {/* #885 — the way back from a read-only earlier version. */}
        {successor && (
          <button
            type="button"
            onClick={() => focusExactArtifact(successor.id)}
            className="inline-flex items-center min-h-[24px] px-1.5 rounded text-xs text-accent-blue hover:underline hover:bg-surface-hover"
          >
            Open v{successor.version} →
          </button>
        )}
      </div>
    );
  }

  if (artifact.status === "revised") {
    return (
      <div className="flex items-center gap-2 pt-2 border-t border-border-default">
        {/* UX7b → #430 PR 4 — the same glyph as the sidebar row and header
            chip (the Waiting lane's ◌, lib/laneMarks), so "revised" reads
            consistently across surfaces. */}
        {/* F8 (L4) + #430 PR 1d — the panel dot's colour: revised = agent's
            turn = the one waiting blue. */}
        <span aria-hidden="true" className={`${WAITING_TONE.text} text-sm`}>{LANE_MARKS.waiting.glyph}</span>
        <span className={`text-xs ${WAITING_TONE.text} font-medium`}>Revision requested</span>
        <span className="text-2xs text-text-muted ml-1">awaiting agent</span>
      </div>
    );
  }

  if (artifact.status === "reviewing") {
    return (
      <div className="flex items-center gap-2 pt-2 border-t border-border-default">
        <span className="inline-block w-2 h-2 rounded-full bg-accent-blue animate-pulse" />
        <span className="text-xs text-accent-blue font-medium">Under review</span>
      </div>
    );
  }

  if (artifact.status === "retracted") {
    const reason = (artifact.content as any)?.retractReason;
    return (
      <div className="pt-2 border-t border-border-default space-y-1">
        <div className="flex items-center gap-2">
          <span className="text-text-muted text-sm">↩</span>
          <span className="text-xs text-text-muted font-medium">Retracted by agent</span>
        </div>
        {reason && (
          <div className="text-2xs text-text-muted italic pl-5">{reason}</div>
        )}
      </div>
    );
  }

  if (artifact.status === "obsolete") {
    return (
      <div className="flex items-center gap-2 pt-2 border-t border-border-default">
        <span className="text-text-muted text-sm">⊘</span>
        <span className="text-xs text-text-muted font-medium">Overcome by new information</span>
      </div>
    );
  }

  const handleAction = async (
    action: "approved" | "revised" | "rejected",
    opts?: { bypassSuggestionGate?: boolean; acknowledgeOpenComments?: boolean },
  ) => {
    if (submitting || offline) return; // Keyboard paths can still reach this while the buttons are disabled.
    if (!presentRef.current) return; // #623 — never act on a pane that is leaving
    // #686 P2d — the parent owns approval while it hides Approve (Plan's
    // "Approve with modifications"); no path here may approve the plan as-is.
    if (action === "approved" && hideApprove) return;
    // H1 (#202) — gate a FINALIZING approve behind the inline confirm when the
    // human's own suggestions are still open. Reject/Request-changes are never
    // gated (they don't abandon a proposal). "Approve anyway" passes the bypass.
    if (action === "approved" && !opts?.bypassSuggestionGate && openSugRef.current.total > 0) {
      setApproveConfirm(true);
      return;
    }
    // Bind this activation (including an explicit Approve anyway) before a
    // note POST can wait while a live plan refresh changes the store.
    const activatedRevision = artifact.updatedAt;
    const reviewedRevision = action === "approved" && artifact.type === "plan" ? activatedRevision : undefined;
    // #866 slice 2 review — check the other names before ANYTHING posts.
    if (action === "rejected" && !suppressRejectConcept) {
      const aliasProblem = checkRejectAliases(splitRejectAliases(rejectAliases));
      setAliasError(aliasProblem);
      if (aliasProblem) return;
    }
    setApproveConfirm(false);
    setApproveRefusal(null);
    dispatch({ type: "submitStart" });
    let commentPosted = false;
    try {
      const trimmedComment = comment.trim();
      // The page status route owns this reason and binds its comment to the
      // verdict. A separate Respond would duplicate the same submission.
      // #866 slice 2 review — a reject carrying other names: the status route
      // owns the reason too, so a refused name stores no comment at all (it
      // refuses before writing anything) and a corrected retry stores one.
      const rejectNames = action === "rejected" && !suppressRejectConcept ? splitRejectAliases(rejectAliases) : [];
      const statusOwnsReason = (artifact.type === "page" && action !== "approved") || rejectNames.length > 0;
      const reasonAlreadyPosted = action === "rejected" && postedRejectReasonRef.current?.text === trimmedComment;
      if (trimmedComment && !statusOwnsReason && !reasonAlreadyPosted) {
        const sessionAtComment = useConnectionStore.getState().sessionId;
        // #866 round 5 — a reject takes the reason comment's id from the POST
        // receipt itself (never a search of the store, which a same-session
        // reset can empty while the POST is in flight). Other actions keep the
        // exact two-argument call.
        let postedId: string | undefined;
        if (action === "rejected") {
          await submitComment(artifact.id, trimmedComment, undefined, { onPosted: (id) => { postedId = id; } });
        } else {
          await submitComment(artifact.id, trimmedComment);
        }
        commentPosted = true;
        if (action === "rejected") postedRejectReasonRef.current = { text: trimmedComment, ...(postedId ? { id: postedId } : {}) };
        // #407 review — the tab SWITCHED sessions while the comment was in the
        // air (it still went to this artifact's session). The status half must
        // not follow: it would post this artifact's id under the NEW binding.
        // Keyed on session IDENTITY, not the store generation: a same-session
        // reconnect also reloads the store, and there the status must still go
        // (review round 3 — the generation check silently dropped it). Say so
        // out loud rather than fail silently; the draft stays for a retry.
        if (useConnectionStore.getState().sessionId !== sessionAtComment) {
          useToastStore.getState().push({
            kind: "error",
            title: `${action === "approved" ? "Approval" : action === "rejected" ? "Rejection" : "Request for changes"} not applied`,
            body: "You switched sessions while your comment was sending. The comment was posted; the status change was not. Switch back to apply it.",
          });
          return;
        }
      }
      // On reject, carry the human-named pattern as the ledger key (empty →
      // server falls back to the agent's concept, then the title).
      // #193 E2 — a debrief reject (suppressRejectConcept) records NO stance, so
      // never send a concept; the server refuses it too, but don't even offer it.
      const concept = action === "rejected" && !suppressRejectConcept ? rejectConcept.trim() || undefined : undefined;
      if (action === "approved") {
        await updateArtifactStatus(artifact.id, action, trimmedComment || undefined, concept, undefined, {
          inlineRefusal: true,
          reviewedRevision,
          ...(opts?.acknowledgeOpenComments ? { acknowledgeOpenComments: true } : {}),
        });
      } else {
        // #866 slice 2 — the other names the human typed at the reject step
        // (never on a debrief reject, which records no stance).
        const aliases = rejectNames;
        // #866 round 4 — the reason comment this reject already posted (this
        // attempt or an earlier one whose status half failed): named, so the
        // route records the reason without storing a second copy.
        const posted = action === "rejected" && trimmedComment && postedRejectReasonRef.current?.text === trimmedComment
          ? postedRejectReasonRef.current.id : undefined;
        // Callers without names or a posted reason keep the exact four-argument call shape.
        if (aliases.length > 0 || posted) {
          await updateArtifactStatus(artifact.id, action, trimmedComment || undefined, concept, undefined, {
            ...(aliases.length > 0 ? { aliases } : {}),
            ...(posted ? { reasonCommentId: posted } : {}),
          });
        } else {
          await updateArtifactStatus(artifact.id, action, trimmedComment || undefined, concept);
        }
      }
      // Q2 — a reject that CARRIED A CONCEPT is the moment a cross-project
      // memory key was just created (and the human was just told so by the
      // field's own label). Offer the cross-project opt-in here, once, and
      // never again — see stores/crossProject.ts for why this is the only
      // honest moment for it. Gated on `concept` so a debrief reject (which
      // records no stance) can't trigger a card about stances.
      if (action === "rejected" && concept) {
        // Q2 review H3 — the sessionId rides along so the store can decline the
        // offer in a DEMO session, where the preference write is a no-op the
        // one-time card would otherwise burn itself on.
        useCrossProjectStore
          .getState()
          .noteStanceRecorded(useConnectionStore.getState().sessionId);
      }
      postedRejectReasonRef.current = null;
      dispatch({ type: "actionSucceeded" }); // only on success — a failed action keeps the text to retry
      retireRespondDraft(); // Sol (#672) — the note went with the action
    } catch (err) {
      if (action === "approved" && approveRefusalOf(err)) {
        noteApproveRefusal(err, activatedRevision);
        // #686 P2d — the note already went out as a comment; a retry ("Approve
        // anyway") must not post it again.
        if (commentPosted) {
          dispatch({ type: "typed", comment: "" });
          retireRespondDraft();
        }
      }
      // The store mutations re-throw AFTER toasting a user-facing error. Swallow
      // here so the click handler doesn't reject — but the `finally` MUST run so
      // the panel re-enables; otherwise a single failed Approve/Reject disables
      // every action forever (the U3 "approve doesn't land" class of bug).
    } finally {
      dispatch({ type: "submitEnd" });
    }
  };

  // Reject is two-step: the first click reveals the "name the pattern" field
  // (pre-filled with the agent's concept); the confirm click does the reject.
  // #193 E2 — a debrief reject captures no stance, so there's no pattern to
  // name: skip the second step and reject in one click (the typed reason rides
  // along as "redo the digest" feedback).
  const beginReject = () =>
    suppressRejectConcept
      ? handleAction("rejected")
      : dispatch({ type: "beginReject", concept: agentConcept ?? "" });

  /**
   * "Respond" — post the comment to the artifact WITHOUT changing status.
   * This is the pairing-primary action: a pair doesn't approve, they reply.
   * The agent picks the comment up via check_feedback and may iterate
   * (often via revise_artifact with mode='supersede'). Approve/Revise/Reject
   * remain as explicit terminal actions.
   */
  // A successful write that carried the editor's text retires the saved copy
  // (compare-and-clear, so newer text typed meanwhile survives). Terminal
  // actions can unmount this footer before the mirror effect runs.
  const retireRespondDraft = () => { if (ownsCommentDraft) clearDraftIfUnchanged(respondDraftKey, comment); };

  const handleRespond = async (intent?: "question") => {
    const rawComment = comment;
    const trimmedComment = comment.trim();
    if (!trimmedComment || !presentRef.current) return;
    dispatch({ type: "submitStart" });
    try {
      // #668 item 3 — "Ask" moved here from the (now read-only while drafting)
      // Comments thread: same post, tagged as a question the agent owes an answer.
      if (intent === "question") await submitComment(artifact.id, trimmedComment, undefined, { intent });
      else await submitComment(artifact.id, trimmedComment);
      // Sol (#672) P2 — fence on the RAW text sent (whitespace edits count).
      dispatch({ type: "respondSucceeded", sent: rawComment }); // only clears on success
      if (ownsCommentDraft) clearDraftIfUnchanged(respondDraftKey, rawComment);
    } catch {
      // store already toasted; keep the panel usable (see handleAction)
    } finally {
      dispatch({ type: "submitEnd" });
    }
  };

  /**
   * "Dismiss — overcome by new information": close a still-open artifact that
   * the discussion moved past, without approving or rejecting it. Mirrors the
   * agent's `revise_artifact mode="obsolete"` so it leaves the review queue.
   * Any typed comment rides along as the reason.
   */
  const armDismiss = () => {
    // An armed approve countdown must not resolve the artifact while you're
    // deciding whether to dismiss it.
    if (countdown !== null) dispatch({ type: "cancelCountdown" });
    armedDismissRef.current = { id: artifact.id, version: artifact.version, sessionId: useConnectionStore.getState().sessionId };
    setDismissTriggerWidth(dismissTriggerRef.current?.offsetWidth || undefined);
    setConfirmDismiss(true);
  };
  const cancelDismiss = () => {
    restoreDismissFocusRef.current = true;
    setConfirmDismiss(false);
  };
  const handleDismissObsolete = async () => {
    if (!confirmReady) return;
    setConfirmDismiss(false);
    if (!presentRef.current) return; // #623
    // Recheck at commit: still this draft, online, idle.
    const live = useArtifactStore.getState().artifacts.find((a) => a.id === artifact.id);
    const armed = armedDismissRef.current;
    armedDismissRef.current = null;
    if (offline || submitting || live?.status !== "draft") return;
    // Sol (#670) — still the exact draft (id + version) and binding that was armed.
    if (!armed || armed.id !== live.id || armed.version !== live.version ||
      armed.sessionId !== useConnectionStore.getState().sessionId) return;
    dispatch({ type: "submitStart" });
    try {
      await updateArtifactStatus(artifact.id, "obsolete", comment.trim() || undefined);
      dispatch({ type: "actionSucceeded" }); // only clears on success
      retireRespondDraft(); // Sol (#672) — the note went with the action
    } catch {
      // store already toasted; keep the panel usable (see handleAction)
    } finally {
      dispatch({ type: "submitEnd" });
    }
  };

  /**
   * #193 E2 — "Got it": acknowledge the read-only comprehension artifact. Marks
   * it approved under the hood (reusing the exact status machinery), which drains
   * it from the "waiting on you" queue — the artifact WAS the human's turn (read
   * it), and clicking Got it hands the turn back. No comment, no verdict semantics.
   */
  const handleAcknowledge = async () => {
    if (!presentRef.current) return; // #623
    dispatch({ type: "submitStart" });
    try {
      await updateArtifactStatus(artifact.id, "approved");
      dispatch({ type: "actionSucceeded" });
      retireRespondDraft(); // Sol (#672) — the note went with the action
    } catch {
      // store already toasted; keep the panel usable (see handleAction)
    } finally {
      dispatch({ type: "submitEnd" });
    }
  };

  // #193 E2 — the EXPLAINER's acknowledge footer: a lightened, verdict-free bar.
  // "Got it" (approves) + "Ask more" (focuses the ask-anything composer). Sits in
  // the same sticky slot as the verdict footer but carries no textarea, no
  // reject, no request-changes — the read-only teaching artifact is the human's
  // to READ, then dismiss, not to adjudicate.
  if (acknowledgeMode) {
    return (
      <>
        <div ref={sentinelRef} aria-hidden className="h-px" />
        {/* #403 — data-dp-sticky-chrome: pinned over the pane, so a diagram
            popover measures it out of its usable bounds (DiagramRegionLayer). */}
        <div ref={trackFooterFocus} onFocus={noteFooterFocus} data-dp-sticky-chrome="" className="sticky bottom-0 z-10 -mb-1 pb-1 bg-surface-primary pt-3 border-t border-border-default">
          <div className="flex items-center gap-2 pb-1">
            <button
              onClick={handleAcknowledge}
              disabled={submitting || !!offline}
              className="px-3 py-1.5 text-xs font-medium text-accent-green rounded border border-accent-green/40
                         hover:bg-accent-green-dim disabled:opacity-50 transition-all duration-[180ms] ease-out press-scale"
              title={offline ?? "Mark this walk-through read — hands the turn back to the agent"}
            >
              &#10003; Got it
            </button>
            {onAskMore && (
              <button
                onClick={onAskMore}
                className="px-2.5 py-1 text-2xs font-medium text-text-secondary rounded border border-border-default
                           hover:text-text-primary hover:bg-surface-hover transition-all duration-[180ms] ease-out press-scale"
                title="Ask a follow-up — jumps to the ask-anything box"
              >
                Ask more
              </button>
            )}
            <span className="text-2xs text-text-muted ml-auto" aria-hidden>
              Read-only — nothing to approve or reject
            </span>
          </div>
        </div>
      </>
    );
  }

  return (
    // B2 — STICKY at the bottom of the scrolling detail pane. On a long
    // artifact (10 findings, a multi-file plan) the review actions — and worse,
    // the ARMED AUTO-APPROVE COUNTDOWN — sat several screens below the fold: a
    // timer could tick to commit while invisible. Sticky keeps the decision the
    // human must make (and any running countdown) always on screen. Works
    // because this is a direct child of each renderer root inside the
    // overflow-y-auto pane (no intermediate overflow ancestor).
    <>
      {/* B6 — end-of-artifact sentinel: visible ⇒ the user reached the bottom
          ⇒ show the full panel. While it's off-screen the footer floats in
          compact form. */}
      <div ref={sentinelRef} aria-hidden className="h-px" />
      {/* #403 — pinned over the pane: a diagram popover keeps clear of it. */}
      <div ref={trackFooterFocus} onFocus={noteFooterFocus} data-dp-sticky-chrome="" className="sticky bottom-0 z-10 -mb-1 pb-1 bg-surface-primary pt-3 border-t border-border-default space-y-2" /* solid bg: content ghosted readably through the old /95+blur edge */>
      {/* H1 (#202) — the open-suggestion approve gate. Shown in place of a silent
          commit; naming the open states so the human knows what approving
          abandons. "Approve anyway" is their explicit call (bypasses the gate);
          "Keep reviewing" dismisses. */}
      {approveRefusal && !hideApprove && (
        <ApproveRefusalNote
          refusal={approveRefusal}
          disabled={submitting || !!offline}
          onDismiss={() => setApproveRefusal(null)}
          onApproveAnyway={() => handleAction("approved", { bypassSuggestionGate: true, acknowledgeOpenComments: true })}
        />
      )}
      {approveConfirm && openSug.total > 0 && !hideApprove && (
        <div
          data-testid="approve-open-suggestions-confirm"
          className="space-y-1.5 p-2.5 rounded border border-accent-amber/40 bg-accent-amber-dim/15"
        >
          <div className="text-2xs text-text-secondary">
            <span className="text-accent-amber font-semibold">⚠ {openSuggestionsConfirmLabel(openSug)}</span>
            {openSug.files.length > 0 && (
              <span className="text-text-muted">
                {" "}
                on <span className="font-mono text-text-secondary">{openSug.files.join(", ")}</span>
              </span>
            )}
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={() => handleAction("approved", { bypassSuggestionGate: true })}
              disabled={submitting || !!offline}
              data-testid="approve-anyway"
              // Q4 (round-12 UX #3) — the amber lane's worst measured pair, and
              // the only one that failed in the DARK theme: literal white on
              // dark's #d4a72c is 2.24:1. `text-text-inverse` is the token the
              // other four solid-amber buttons already use and it flips with
              // the theme — 8.41:1 dark, 6.31:1 light. Amber never got the
              // `-strong` role split blue/violet have, so the fg token is the
              // whole defence here.
              className="px-2.5 py-1 text-2xs font-medium text-text-inverse bg-accent-amber rounded
                         hover:bg-accent-amber/85 disabled:opacity-50 transition-all duration-[180ms] ease-out press-scale"
              title={offline ?? (informationalReport ? "Acknowledge even though your suggestions are still open" : "Approve even though your suggestions are still open")}
            >
              {informationalReport ? "Got it anyway" : "Approve anyway"}
            </button>
            <button
              onClick={() => setApproveConfirm(false)}
              disabled={submitting}
              className="text-2xs text-text-muted hover:text-text-secondary"
            >
              Keep reviewing
            </button>
          </div>
        </div>
      )}
      {!expanded ? (
        // B6 — slim floating bar: Approve stays one click (the bound approve),
        // everything needing a reason expands + focuses the textarea.
        <div className="flex items-center gap-2 pb-2">
          {!hideApprove && (
            <button
              onClick={() => handleAction("approved")}
              disabled={submitting || !!offline}
              className="enabled:cursor-pointer px-2.5 py-1 text-2xs font-medium text-accent-green rounded border border-accent-green/30
                         hover:bg-accent-green-dim disabled:opacity-50 transition-all duration-[180ms] ease-out press-scale"
              title={offline ?? (informationalReport ? "Acknowledge this report" : "Approve as-is")}
            >
              {informationalReport ? "Got it" : "Approve"}
            </button>
          )}
          {/* #838 (focus view) — Request changes is its own button on the
              slim bar; Respond… covers the rest. */}
          {refinedFocus && !hideApprove && !informationalReport && (
            <button
              onClick={() => askForReason("revise")}
              disabled={submitting || !!offline}
              className="enabled:cursor-pointer px-2.5 py-1 text-2xs font-medium text-accent-amber rounded border border-accent-amber/40
                         hover:bg-accent-amber-dim disabled:opacity-50 transition-all duration-[180ms] ease-out press-scale"
              title={offline ?? "Ask for changes — opens the review box to say what"}
            >
              Request changes
            </button>
          )}
          {refinedFocus ? (
            <button
              onClick={expandAndFocus}
              className="px-2.5 py-1 text-2xs font-medium text-text-secondary rounded border border-border-default
                         hover:text-text-primary hover:bg-surface-hover transition-all duration-[180ms] ease-out press-scale"
              title="Respond, ask, or reject — opens the full review panel"
            >
              Respond…
            </button>
          ) : (
          <button
            onClick={expandAndFocus}
            className="px-2.5 py-1 text-2xs font-medium text-text-secondary rounded border border-border-default
                       hover:text-text-primary hover:bg-surface-hover transition-all duration-[180ms] ease-out press-scale"
            title="Respond, request changes, or reject — opens the full review panel"
          >
            {/* #193 E2 (M6) — verb-lexicon coherence: the slim bar now names the
                SAME cased verbs the expanded panel's buttons carry (Respond /
                Request changes / Reject), so one control doesn't advertise two
                different verb sets. */}
            Respond / Request changes / Reject…
          </button>
          )}
          <span className={`text-2xs text-text-muted ml-auto${refinedFocus ? " hidden sm:inline" : ""}`} aria-hidden>
            ▼ full review at the end
          </span>
        </div>
      ) : (
      <>
      {/* Auto-proceed countdown bar — #430 PR 5: the shared ApproveCountdown. */}
      {countdown !== null && countdown > 0 && !countdownPaused && (
        <ApproveCountdown countdown={countdown} countdownMax={countdownMax} onHold={cancelCountdown} informationalReport={informationalReport} />
      )}

      {/* Comment/response textarea. Submitting it as a "Respond" (the primary
          action) keeps the artifact in draft — the agent picks the comment
          up and iterates. Approve/Revise/Reject are secondary terminal
          actions. Cmd+Enter sends a Respond when there's text, or an Approve
          when the field is empty (fast-path for "looks good"). */}
      <textarea
        ref={commentRef}
        /* R2 — the hint splits by ARMED INTENT. The reject flow reuses this
           same textarea for its reason, so while the "what pattern are you
           rejecting?" panel was open the placeholder still advertised
           "empty ⌘⏎ = approve" — the opposite verdict, one keystroke away,
           printed inside the reject composer. The shortcut itself is disarmed
           below too: an empty ⌘⏎ with Reject armed does nothing rather than
           approving the thing you were mid-way through rejecting. */
        placeholder={
          rejecting
            ? "Why are you rejecting this?…  (⌘⏎ to send)"
            : `Respond to the agent on this artifact…  (⌘⏎ to send · empty ⌘⏎ = approve in ${KEYBOARD_CONFIRM_SECONDS}s)`
        }
        value={comment}
        readOnly={rejecting && submitting}
        // B6 review — once the user engages the panel, latch it open:
        // otherwise select-all-delete while scrolled mid-artifact flipped
        // `expanded` false and unmounted the textarea UNDER their cursor.
        onFocus={() => dispatch({ type: "expand" })}
        onChange={(e) => dispatch({ type: "typed", comment: e.target.value })}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            if (submitting) return;
            if (comment.trim()) {
              handleRespond();
            } else if (!hideApprove && !rejecting) {
              // R2 — never approve out from under an armed Reject (see the
              // placeholder note above).
              // #656 item 6 (Mitch, 11-14) — an empty ⌘⏎ approved INSTANTLY,
              // while `a`, decision Enter and changeset approve-all all get a
              // cancellable window. Take the same path as `a`: the
              // open-suggestion confirm first, else arm the keyboard countdown
              // (typing or Cancel/Esc disarms it).
              // Sol P2 — the same act-eligibility guards handleAction has:
              // never arm an approval while offline (the countdown's zero tick
              // writes via the store directly) or on a leaving pane.
              if (offline || !presentRef.current) return;
              if (confirmDismissRef.current) return; // Sol (#670) — Dismiss confirmation open
              if (openSugRef.current.total > 0) setApproveConfirm(true);
              else dispatch({ type: "armCountdown", seconds: KEYBOARD_CONFIRM_SECONDS });
            }
          }
        }}
        rows={2}
        aria-invalid={reasonAsk !== null && !comment.trim() ? true : undefined}
        className="w-full px-3 py-2 bg-surface-secondary border border-border-default rounded text-xs text-text-primary resize-none
                   placeholder-text-muted focus:outline-none focus:ring-1 focus:ring-accent-violet"
      />

      {reasonAsk !== null && !comment.trim() && (
        <div role="status" data-testid="reason-ask" className="text-2xs text-accent-amber">
          {reasonAsk === "reject"
            ? "Add a short reason to reject — it's what the agent learns from."
            : "Add a short reason to request changes — it's what the agent redrafts from."}
        </div>
      )}

      {/* Let the actions wrap to the available pane width, even beside a sidebar. */}
      <div className="flex flex-wrap items-center gap-2">
        <button
          onClick={() => void handleRespond()}
          disabled={(submitting || !comment.trim()) || !!offline}
          className="enabled:cursor-pointer px-3 py-1.5 bg-accent-violet-strong text-white text-xs font-medium rounded
                     hover:bg-accent-violet-strong-hover disabled:bg-surface-elevated disabled:text-text-muted
                     transition-all duration-[180ms] ease-out press-scale"
          title={offline ?? "Send the comment; the agent will iterate (keeps artifact in draft)"}
        >
          Respond
        </button>
        {showAsk && (
          <button
            type="button"
            onClick={() => void handleRespond("question")}
            disabled={(submitting || !comment.trim() || rejecting) || !!offline}
            className="px-2.5 py-1.5 bg-accent-violet-dim text-accent-violet text-xs rounded
                       hover:bg-accent-violet-dim/80 disabled:bg-surface-elevated disabled:text-text-muted transition-colors"
            title={offline ?? "Post as a question — the agent owes you an answer before it moves on"}
          >
            Ask
          </button>
        )}

        <span className="text-2xs text-text-muted">or</span>

        {/* Secondary terminal actions as outline pills */}
        <div className="flex min-w-0 max-w-full flex-wrap gap-1.5">
          {!hideApprove && (
            <button
              onClick={() => handleAction("approved")}
              disabled={submitting || !!offline}
              className="enabled:cursor-pointer px-2.5 py-1 text-2xs font-medium text-accent-green rounded border border-accent-green/30
                         hover:bg-accent-green-dim disabled:opacity-50 transition-all duration-[180ms] ease-out press-scale"
              title={offline ?? (informationalReport ? "Acknowledge this report and send any note" : comment.trim() ? "Approve and send this comment" : "Approve as-is")}
            >
              {informationalReport ? (comment.trim() ? "Got it with note" : "Got it") : comment.trim() ? "Approve with note" : "Approve"}
            </button>
          )}
          <button
            onClick={() => (comment.trim() ? handleAction("revised") : askForReason("revise"))}
            disabled={submitting || !!offline}
            className="enabled:cursor-pointer px-2.5 py-1 text-2xs font-medium text-accent-amber rounded border border-accent-amber/30
                       hover:bg-accent-amber-dim disabled:opacity-50 disabled:cursor-not-allowed transition-all duration-[180ms] ease-out press-scale"
            title={offline ?? (comment.trim() ? "Request changes — agent will redraft" : "Request changes — you'll add a short reason first")}
          >
            Request changes
          </button>
          <button
            onClick={() => (comment.trim() ? beginReject() : askForReason("reject"))}
            disabled={(submitting || rejecting) || !!offline}
            className="enabled:cursor-pointer px-2.5 py-1 text-2xs font-medium text-accent-red rounded border border-accent-red/30
                       hover:bg-accent-red-dim disabled:opacity-50 disabled:cursor-not-allowed transition-all duration-[180ms] ease-out press-scale"
            title={offline ?? (
              !comment.trim()
                ? "Reject — you'll add a short reason first"
                : suppressRejectConcept
                  // #193 E2 — a debrief reject is "redo this write-up", not a
                  // remembered rule: no cross-project stance is recorded.
                  ? "Reject — asks for a redo of this digest (records no cross-project rule)"
                  : "Reject and remember this pattern across sessions"
            )}
          >
            Reject
          </button>
        </div>

        {/* B7 — collapse back to the slim bar. Lives in the action row
            (right-aligned) so it isn't crowded against the message composer
            below the pane. Hidden while something mandates the full panel
            (countdown/reject/typed text) — a dead control lies. Scrolling
            back to the end re-opens automatically. */}
        {!mustExpand && (
          <button
            type="button"
            onClick={() => dispatch({ type: "minimize" })}
            className="ml-auto text-2xs text-text-muted hover:text-text-secondary transition-colors shrink-0"
            title={`Collapse to the slim bar (${informationalReport ? "Got it" : "Approve"} stays one click; reaching the end re-opens)`}
          >
            Minimize ▾
          </button>
        )}
      </div>

      {/* Reject confirm: name the pattern (the cross-project ledger key) so a
          future paraphrase gets caught — not just this artifact's title.
          #193 E2 — never shown when reject captures no stance (debrief):
          beginReject rejects in one step there, so this panel stays closed. */}
      {rejecting && !suppressRejectConcept && (
        <div className="space-y-1.5 p-2.5 rounded border border-accent-red/30 bg-accent-red-dim/15">
          <label htmlFor="reject-concept" className="block text-2xs font-medium text-text-secondary">
            What pattern are you rejecting?{" "}
            <span className="font-normal text-text-muted">
              This is the key later proposals are matched against, by words and a short synonym list, not meaning. Name it in the words the agent would reuse.
            </span>
          </label>
          <input
            id="reject-concept"
            autoFocus
            value={rejectConcept}
            readOnly={submitting}
            onChange={(e) => dispatch({ type: "rejectConceptTyped", concept: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === "Enter") { e.preventDefault(); handleAction("rejected"); }
              if (e.key === "Escape") { e.preventDefault(); dispatch({ type: "cancelReject" }); }
            }}
            placeholder="e.g. “global mutable state for config”"
            className="w-full px-2 py-1 bg-surface-secondary border border-border-default rounded text-xs text-text-primary
                       placeholder-text-muted focus:outline-none focus:ring-1 focus:ring-accent-red"
          />
          {agentConcept && (
            <div className="text-[10px] text-text-muted">
              Pre-filled from the agent’s named concept — edit it to match how <em>you’d</em> phrase the rule.
            </div>
          )}
          {/* #866 slice 2 — other names for the same approach, in the human's
              own words. Collapsed by default; a match on one asks, never blocks. */}
          <details className="text-2xs" data-testid="reject-aliases">
            <summary className="cursor-pointer select-none text-text-muted hover:text-text-secondary w-fit">
              Other names for this? (optional)
            </summary>
            <RejectAliasesField
              value={rejectAliases}
              disabled={submitting}
              invalid={!!aliasError}
              onChange={(v) => { setAliasError(null); dispatch({ type: "rejectAliasesTyped", aliases: v }); }}
              onCancel={() => dispatch({ type: "cancelReject" })}
            />
          </details>
          {aliasError && (
            <div role="alert" className="text-[10px] text-accent-red">
              {aliasError} Nothing was sent.
            </div>
          )}
          <div className="flex items-center gap-2">
            <button
              onClick={() => handleAction("rejected")}
              disabled={submitting || !!offline}
              className="px-2.5 py-1 text-2xs font-medium text-white bg-accent-red rounded
                         hover:bg-accent-red/80 disabled:opacity-50 transition-all duration-[180ms] ease-out press-scale"
              title={offline ?? "Reject and remember this pattern in this project (shared with your other projects as an advisory nudge only if cross-project publishing is on)"}
            >
              Reject &amp; remember
            </button>
            <button
              onClick={() => dispatch({ type: "cancelReject" })}
              disabled={submitting}
              className="text-2xs text-text-muted hover:text-text-secondary"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {/* Tertiary — close as overcome by new information (neither approve nor
          reject). Mirrors the agent's revise_artifact mode="obsolete". */}
      {confirmDismiss ? (
        <div
          className="flex items-center gap-2 whitespace-nowrap"
          role="group"
          aria-label="Confirm dismiss"
          onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); cancelDismiss(); } }}
        >
          {/* "Keep it" takes the trigger's place (and focus), so a repeat
              click where the trigger was cancels instead of committing. */}
          <button
            ref={keepItRef}
            type="button"
            onClick={cancelDismiss}
            style={dismissTriggerWidth ? { minWidth: dismissTriggerWidth } : undefined}
            data-testid="dismiss-keep-it"
            className="enabled:cursor-pointer text-left text-2xs text-text-muted hover:text-text-secondary"
          >
            Keep it
          </button>
          {/* The destructive target sits AFTER the trigger's reserved width on
              the same row, so no repeat at the trigger's spot can reach it. */}
          <div className="flex items-center gap-2" data-testid="dismiss-confirm-row">
          <button
            type="button"
            onClick={() => void handleDismissObsolete()}
            disabled={!confirmReady || submitting || !!offline}
            aria-disabled={!confirmReady || undefined}
            className="enabled:cursor-pointer text-2xs text-text-secondary underline disabled:opacity-50"
            title={offline ?? undefined}
          >
            Dismiss? (can&apos;t be undone)
          </button>
          {comment.trim() && (
            <span className="text-2xs text-text-muted" data-testid="dismiss-note-hint">Your note is sent as the reason.</span>
          )}
          </div>
        </div>
      ) : (
        <button
          ref={dismissTriggerRef}
          type="button"
          onClick={armDismiss}
          disabled={submitting || !!offline}
          className="enabled:cursor-pointer text-2xs text-text-muted hover:text-text-secondary disabled:opacity-50 transition-colors"
          title={offline ?? "This was valid but the discussion moved past it — close it without approving or rejecting"}
        >
          Dismiss — overcome by new information
        </button>
      )}

      {/* #668 item 4 (Mitch, 11-18) — the default hint only repeated the
          textarea placeholder ("empty ⌘⏎ = approve in 3s"); the reason ask
          appears on click. Keep the line only where it says something the
          placeholder doesn't: an armed Reject, or a report that acknowledges. */}
      {!comment.trim() && (rejecting || informationalReport) && (
        <div className="text-2xs text-text-muted">
          {/* R2 — split by ARMED INTENT, same as the textarea placeholder above.
              Clearing the reason while the reject panel is open used to leave
              BOTH hints advertising "⌘⏎ on empty input approves" — the opposite
              verdict, one keystroke away, printed underneath an open reject
              composer. With Reject armed the shortcut is disarmed, so the hint
              now says what the keystroke actually does. */}
          {rejecting
            ? "Reject needs a reason — ⌘⏎ won't approve while a reject is armed"
            : `⌘⏎ on empty input acknowledges after ${KEYBOARD_CONFIRM_SECONDS}s (Esc cancels) · Reject / Request changes need a reason (redo the digest)`}
        </div>
      )}
      </>
      )}
      </div>
    </>
  );
}
