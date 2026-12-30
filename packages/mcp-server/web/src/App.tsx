import { AllowOnceDialogHost } from "./components/AllowOnceDialog";
import { useLayoutEffect, useEffect, useMemo, useRef, useState } from "react";
import { apiGet, apiBase } from "./lib/api";
import { ArtifactPanel, MultiAgentSync } from "./components/ArtifactPanel";
import { IdleHome } from "./components/IdleHome";
import { SessionWrapCard, wrapCardDismissed } from "./components/SessionWrapCard";
import { DemoNextStep } from "./components/DemoNextStep";
import { computePending, isPendingBannerVisible, isSinglePendingInView } from "./lib/pending";
import { computeAttention } from "./lib/attention";
import { attentionHolds } from "./lib/attentionCopy";
import { selectDefaultSession } from "./lib/selectDefaultSession";
import { vscodeWebviewDaemonHost } from "./lib/daemonOrigin";
import { openSessionReplay } from "./lib/session-replay";
import {
  captureSessionTransition,
  isCurrentSessionTransition,
  type SessionTransitionToken,
} from "./lib/session-transition";
import { useAgentRecentlyActive } from "./hooks/useAgentRecentlyActive";
import { useSessionVisits } from "./hooks/useSessionVisits";
import { useAgentWorking } from "./hooks/useAgentWorking";
import { WaitingForClaude } from "./components/WaitingForClaude";
import { TurnIndicator } from "./components/TurnIndicator";
import { NextUpBar } from "./components/NextUpBar";
import { sessionLabelOf } from "./lib/sessionLabel";
import { outageMinutes } from "./lib/outage";
import { useConnectionGraceDriver, useConnectionGraceStore, useTabOffline, useHydrationStalled, HYDRATION_STALLED_TEXT, RELOAD_TITLE, reloadPage } from "./lib/connectionGrace";
import { ReloadConfirmDialog } from "./components/ReloadConfirmDialog";
import { usePreferencesStore } from "./stores/preferences";
import { PendingBanner, NextActionCard, NeedsYouAnnouncer } from "./components/PendingBanner";
import { ResumeQuestionsBanner } from "./components/ResumeQuestionsBanner";
import { RequestComposerBanner, OPEN_REQUEST_COMPOSER_EVENT } from "./components/RequestComposerBanner";
import { KeyboardShortcutHelp } from "./components/KeyboardShortcutHelp";
import { MessageInput } from "./components/MessageInput";
import { DiagnosticsMenu } from "./components/DiagnosticsMenu";
import { CommandPalette } from "./components/CommandPalette";
import { QuickAskModal } from "./components/QuickAskModal";
import { SettingsSheet } from "./components/SettingsSheet";
import { ReplayScrubber } from "./components/ReplayScrubber";
import { ToastLayer } from "./components/ToastLayer";
import { CrossProjectCard } from "./components/CrossProjectCard";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { LedgerDrawer } from "./components/LedgerDrawer";
import { SessionBrowserModal } from "./components/SessionBrowserModal";
import { ProjectDecisionsModal } from "./components/ProjectDecisionsModal";
import { FeaturesModal } from "./components/FeaturesModal";
import { ConversationRail } from "./components/ConversationRail";
import { ProjectSwitcher } from "./components/ProjectSwitcher";
import { ContextBankView } from "./components/ContextBankView";
import { SkillLoadBanner } from "./components/SkillLoadBanner";
import { UnverifiedSessionEntries } from "./components/UnverifiedSessionEntries";
import { ReviewEndedBanner } from "./components/ReviewEndedBanner";
import { WebviewWritesBanner } from "./components/WebviewWritesBanner";
import { SharedSessionBanner } from "./components/SharedSessionBanner";
import { EndReviewControl } from "./components/EndReviewControl";
import { useArtifactStore, scopedPendingArtifacts, scopedVisibleArtifacts } from "./stores/artifact";
import { useReplayStore } from "./stores/replay";
import { useConnectionStore, selectHydratedForBinding, seedWebviewProjectHash } from "./stores/connection";
import { usePreflightBlockStore } from "./stores/preflightBlocks";
import { useCrossProjectStore } from "./stores/crossProject";
import { useContextBankStore } from "./stores/contextBank";
import { useToastStore } from "./stores/toast";
import {
  parseArtifactDeepLink,
  resolveArtifactDeepLink,
  resolveInitialSessionFilter,
} from "./lib/artifactDeepLink";
import { shouldLandOnBank } from "./lib/bank";
import { scrollToAnchorAfterRender } from "./lib/comment-anchor";
import { reviewLifecycle } from "./lib/reviewLifecycle";
import { unansweredConversationQuestions } from "./lib/unanswered";
import { useOverlayStore } from "./stores/overlay";
import { usePollingWhenVisible } from "./hooks/usePollingWhenVisible";
import { useDocumentTitleBadge } from "./hooks/useDocumentTitleBadge";
import { WAITING_TONE } from "./lib/waitingTone";
import { isDemoSessionId } from "@deeppairing/shared";
import { useProvenance } from "./lib/provenance";
import { useIsStandaloneSession } from "./lib/standaloneSession";
import { ProvenanceChip, DemoTag } from "./components/ProvenanceMarker";
import { FocusView } from "./components/FocusView";
import { readFocusViewParams } from "./lib/focusViewParams";
import { handleFocusViewKey } from "./lib/focusViewKeys";

function App() {
  const history = typeof window === "undefined" ? null : new URLSearchParams(window.location.search).get("history");
  return history === null ? <LiveApp /> : <EndedReviewHistory key={history} sessionId={history} />;
}

function EndedReviewHistory({ sessionId }: { sessionId: string }) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const hasArtifacts = useArtifactStore((s) => s.artifacts.length > 0);

  useEffect(() => {
    if (!/^[a-zA-Z0-9_-]+$/.test(sessionId)) {
      setError("Invalid review session ID.");
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    // A history-only tab never starts a live connection that can replace its snapshot.
    void openSessionReplay(sessionId, undefined, { signal: controller.signal }).then((result) => {
      if (controller.signal.aborted) return;
      if (result.status === "opened") {
        const replay = useReplayStore.getState();
        const latest = replay.events.at(-1);
        if (latest) replay.setCursor(latest.at);
      } else {
        setError(result.status === "failed" ? result.message : "The review history couldn't be opened.");
      }
      setLoading(false);
    });
    return () => controller.abort();
  }, [sessionId]);

  return (
    <div className="h-screen bg-surface-primary text-text-primary flex flex-col">
      <header className="px-4 py-3 border-b border-border-default">
        <h1 className="text-sm font-semibold">Review history</h1>
      </header>
      {!loading && !error && <ReplayScrubber readOnly />}
      <main className="flex-1 min-h-0">
        {loading ? <HydrationSkeleton />
          : error ? <p role="alert" className="p-5 text-sm">{error}</p>
          : hasArtifacts ? (
            <ErrorBoundary fallback={<p className="p-5 text-sm">The review artifacts could not be displayed.</p>}>
              <ArtifactPanel />
            </ErrorBoundary>
          ) : <p className="p-5 text-sm text-text-muted">This review contains no artifacts.</p>}
      </main>
    </div>
  );
}

function LiveApp() {
  useSessionVisits();
  // #838 — read once: a focus link is a page load, and "Open v2 →" is another.
  // Shared with the full companion: session bootstrap (?session= connect /
  // deep-link replay) and the historical snapshot fetch. Gated OFF before
  // their effects run (not just hidden): bank landing, the global shortcuts,
  // and #841's sidebar session-filter preselect, `?artifact=` resolver +
  // fallback toast, and deferred `[data-dp-pane]` scroll. FocusView validates
  // the owner session and advances its own replay cursor.
  const [focusParams] = useState(() => (typeof window === "undefined" ? null : readFocusViewParams(window.location.search)));
  const [sourcePlanJump, setSourcePlanJump] = useState<{ artifactId: string; anchorKey?: string } | null>(null);
  useEffect(() => {
    // Let the rail restore its opener on unmount before handing focus to the source.
    if (sourcePlanJump?.anchorKey) scrollToAnchorAfterRender(sourcePlanJump.artifactId, sourcePlanJump.anchorKey, true);
  }, [sourcePlanJump]);
  const connected = useConnectionStore((s) => s.connected);
  const everConnected = useConnectionGraceStore((s) => s.everConnected);
  const connect = useConnectionStore((s) => s.connect);
  const sessionId = useConnectionStore((s) => s.sessionId);
  // #569 proposal 1 — live work vs demo/sample, labelled in the session bar.
  const provenance = useProvenance();
  const projectRoot = useConnectionStore((s) => s.projectRoot);
  const activeSessions = useConnectionStore((s) => s.activeSessions);
  const switchSession = useConnectionStore((s) => s.switchSession);
  const refreshSessions = useConnectionStore((s) => s.refreshSessions);
  // C2 review — "drafting" honesty: a heartbeat within the last 60s (a live
  // wrapper pings ≤30s via check_feedback polls). Primitive selector so the
  // shell doesn't re-render per heartbeat — it flips only around the minute
  // boundary, and the routing branch re-evaluates on other renders anyway.
  // D9 review — the render-time recency compute froze once the agent exited
  // (D6 bail suppresses idle re-renders); the shared hook re-fires at the
  // staleness boundary so the closing beat appears when the session wraps.
  const agentRecentlyActive = useAgentRecentlyActive();
  // #465 N2 / #467 review — the one "is this tab offline?" answer (first-connect
  // grace included), shared with the bar and the act buttons.
  useConnectionGraceDriver();
  const tabOffline = useTabOffline();
  const hydrationStalled = useHydrationStalled(); // #477
  // #455 review — the session dot pulses on the SAME source as the pill.
  const agentWorking = useAgentWorking();
  // C5 — no IdleHome/WaitingForClaude flash on refresh: skeleton until the
  // first `connected` payload lands, bounded by a grace timer so a dead
  // daemon still falls through to the real routing (IdleHome is then correct).
  // #487 review (Sol P2) — hydrated FOR THE CURRENT BINDING (session @
  // project): a switch doesn't inherit the previous binding's snapshot.
  const hydrated = useConnectionStore(selectHydratedForBinding);
  const [hydrationGrace, setHydrationGrace] = useState(true);
  useEffect(() => {
    // Review: re-arm whenever hydration is pending (mount AND project switch,
    // which resets `hydrated`), so the skeleton covers both.
    if (hydrated) return;
    setHydrationGrace(true);
    const t = setTimeout(() => setHydrationGrace(false), 4000);
    return () => clearTimeout(t);
  }, [hydrated]);
  // #487 review (Sol P2) — "unknown" is not "known-empty". While CONNECTED but
  // the current binding has no applied snapshot, the main area keeps the
  // skeleton (not WaitingForClaude/IdleHome, which assert an empty session)
  // until the watchdog fires, then an honest still-loading placeholder. The 4s
  // grace still lets a DEAD daemon fall through to the real routing.
  const showHydrationSkeleton = !hydrated && (hydrationGrace || connected);

  const initialDeepLink = useMemo(
    () => parseArtifactDeepLink(typeof window === "undefined" ? "" : window.location.search),
    [],
  );
  /** A `?session=` id this daemon hasn't registered, awaiting hydration (M2). */
  const [pendingDeepLinkReplay, setPendingDeepLinkReplay] = useState<{
    sessionId: string;
    transition: SessionTransitionToken;
  } | null>(null);
  const [deepLinkBootstrapPending, setDeepLinkBootstrapPending] = useState(
    () => initialDeepLink.sessionId !== null,
  );

  const replayOn = useReplayStore((s) => s.active);
  const replaySessionId = useReplayStore((s) => s.sessionId);

  // C2 review — auto-bind an unbound tab when there's EXACTLY ONE active
  // session: an unbound composer posts to the daemon's default store (map
  // insertion order — possibly a dead session) while claiming Sent ✓.
  // Conservative single-session scope so multi-session global tabs keep
  // their aggregate view.
  useEffect(() => {
    const [onlySession] = activeSessions;
    if (
      !deepLinkBootstrapPending &&
      !pendingDeepLinkReplay &&
      !replayOn &&
      connected &&
      sessionId == null &&
      activeSessions.length === 1 &&
      onlySession
    ) {
      switchSession(onlySession.sessionId);
    }
  }, [deepLinkBootstrapPending, pendingDeepLinkReplay, replayOn, connected, sessionId, activeSessions, switchSession]);
  const hasArtifacts = useArtifactStore((s) => s.artifacts.length > 0);
  // #642 item 8 (Sol P2 x2) — does the queue have a row to skip to? Mirrors
  // ArtifactPanel's own visibility rule: superseded rows never show, and
  // replay hides rows created after the cursor (an all-future replay renders
  // the walkthrough, which has no Artifacts nav).
  const allArtifacts = useArtifactStore((s) => s.artifacts);
  // A project tab with no session selected can still comment on loaded cards.
  const siblingSaveWarnings = !replayOn
    ? activeSessions.flatMap((session, index) => {
        if (session.sessionId === sessionId || session.commentsUnsaved !== true ||
            !allArtifacts.some((artifact) => artifact.sessionId === session.sessionId)) return [];
        const label = sessionLabelOf(session, index);
        const position = `Session ${index + 1}`;
        if (label === session.sessionId) return [position];
        const sharedLabel = activeSessions.some((other, otherIndex) =>
          otherIndex !== index && sessionLabelOf(other, otherIndex) === label);
        return [sharedLabel ? `${label} (${position})` : label];
      })
    : [];
  const replayAt = useReplayStore((s) => s.cursor);
  const queueHasRows = useMemo(() => allArtifacts.some((a) => a.status !== "superseded" &&
    !(replayOn && replayAt && a.createdAt > replayAt)), [allArtifacts, replayOn, replayAt]);
  // IV9 — the demo "next step" CTA: a scripted demo session (sessionId
  // `demo_…`, daemon.ts) that has actually fired. D9 (H3) — the wrap card: the
  // bound session's wrapper exited (M8 live flag), the agent is quiet, and there
  // is work to recap. #430 PR 5 — computed once; OFF renders them as rows, ON
  // hands them to the Next-up bar.
  const showDemoCta = connected && !!sessionId?.startsWith("demo_") && hasArtifacts;
  // #455 review — plus the card's OWN conditions (no draft of this session
  // pending, not dismissed), so the bar's "Recap ⌄" token never opens onto an
  // empty card. The card still checks them itself (OFF is unchanged).
  const sessionDraftsClear = useArtifactStore((s) =>
    computePending(s.artifacts.filter((a) => a.sessionId === sessionId)).drafts.length === 0);
  const [, setWrapDismissTick] = useState(0);
  const showWrapCard = hasArtifacts && !agentRecentlyActive && sessionId != null &&
    activeSessions.find((s) => s.sessionId === sessionId)?.live === false &&
    sessionDraftsClear && !wrapCardDismissed(sessionId);
  const nextUpBar = usePreferencesStore((s) => s.nextUpBar); // #430 PR 2 — default off
  // #624/#637 — retain a chosen agent through same-session catalog/hydration
  // changes, but release the panel on All or an actual bound-session switch.
  const filterBinding = JSON.stringify(sessionId);
  const agentFilter = useArtifactStore((s) => s.agentFilter);
  const keepAgentFilterPanel = agentFilter !== "all";
  useLayoutEffect(() => {
    const bind = () => {
      const connection = useConnectionStore.getState();
      useArtifactStore.getState().bindAgentFilter(connection.sessionId, connection.projectRoot);
    };
    bind();
    const stopBinding = useConnectionStore.subscribe(bind);
    const stopPendingOpen = useArtifactStore.subscribe((next, previous) => {
      if (next.artifacts !== previous.artifacts) {
        if (next.pendingOpen) next.fulfillPendingOpen();
        else next.reconcileAgentScope();
      }
    });
    const stopReplay = useReplayStore.subscribe((next, previous) => {
      if (next.active !== previous.active || next.exiting !== previous.exiting || next.cursor !== previous.cursor) {
        useArtifactStore.setState((state) => ({
          navigationEpoch: state.navigationEpoch + 1,
          ...(previous.active && !next.active && previous.sessionId && state.agentFilter === previous.sessionId
            ? { agentFilter: "all" }
            : {}),
        }));
      }
    });
    return () => { stopBinding(); stopReplay(); stopPendingOpen(); };
  }, []);
  const recoverEmptyFilterFocus = useRef(false);
  useEffect(() => {
    if (!recoverEmptyFilterFocus.current) return;
    recoverEmptyFilterFocus.current = false;
    if (document.activeElement === document.body) document.querySelector<HTMLElement>("main")?.focus();
  });
  const hidePanelForHydration = showHydrationSkeleton && !(hydrationStalled && hasArtifacts);
  const mountArtifactPanel = keepAgentFilterPanel || (hasArtifacts && !hidePanelForHydration);
  // M4 — whether each below-header banner is visible, so the header pills can
  // suppress the verbatim duplicate (computed with the banners' OWN predicates
  // so they can't drift). A held terminal lead stays even with no drafts.
  const artifactsList = useArtifactStore((s) => s.artifacts);
  // J2b (#212) — lite-frame step-down. When the ONE pending draft is the card
  // in view, the card is the CTA; the PendingBanner suppresses (below) and the
  // header pill collapses to a bare count. Computed with the SHARED predicate so
  // the banner-gate here and the banner's own self-suppress can't disagree.
  const selectedArtifactId = useArtifactStore((s) => s.selectedArtifactId);
  // A retained selection can outlive its visible detail during hydration,
  // an agent filter change, or a replay cursor move.
  const visibleSelectedArtifactId = selectedArtifactId != null && mountArtifactPanel && !hidePanelForHydration &&
    scopedVisibleArtifacts(artifactsList, agentFilter).some((artifact) => artifact.id === selectedArtifactId)
    ? selectedArtifactId : null;
  const singlePendingInView = isSinglePendingInView(artifactsList, selectedArtifactId);
  const blocks = usePreflightBlockStore((s) => s.blocks);
  const lastSeenAt = usePreflightBlockStore((s) => s.lastSeenAt);
  const pendingNext = useMemo(() => computeAttention({
    artifacts: artifactsList, system: { holds: attentionHolds(blocks, lastSeenAt) },
  }).next, [artifactsList, blocks, lastSeenAt]);
  const pendingBannerVisible = isPendingBannerVisible(
    artifactsList, selectedArtifactId, pendingNext?.kind === "held" && pendingNext.terminal === true,
  );

  // U7 — at-rest signal on the Conversation button: how many human questions
  // are still awaiting the agent. Uses the SHARED predicate (lib/unanswered)
  // that ConversationRail's pill/filter/marker use, so the badge can't drift
  // from the rail. Without it the cross-artifact triage surface gave no hint.
  // C1 — select the derived NUMBER, not the comments record: the record gets
  // a new identity on every comment event, re-rendering the whole App shell;
  // a primitive selector only re-renders when the count actually changes.
  const unansweredCount = useArtifactStore((s) =>
    unansweredConversationQuestions(s.comments, replayOn ? replaySessionId : sessionId).length,
  );
  /**
   * THE CONTEXT BANK — "what am I doing across all my projects".
   *
   * ONE cached read at bootstrap. It feeds the LANDING DECISION below (#848:
   * the header's needs-you number moved to the inbox on the project switcher). The
   * surface itself does one `fresh` read when it opens. Nothing polls — the
   * endpoint is a synchronous disk walk over every registered project.
   */
  const bank = useContextBankStore((s) => s.bank);
  const bankOpen = useContextBankStore((s) => s.open);
  const setBankOpen = useContextBankStore((s) => s.setOpen);
  const loadBank = useContextBankStore((s) => s.load);
  useEffect(() => {
    loadBank();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- bootstrap read; `loadBank` is a stable store action
  }, []);
  /**
   * The alive-surface call: land on the BANK when it carries cross-signal the
   * session view structurally cannot show (more than one project with real
   * work, or more than one live thread here) — and otherwise land exactly where
   * this app has always landed. A deep link (`?session=`) always wins; it still
   * binds the session underneath either way, so the bank is a layer over the
   * app, never a replacement route. Fires ONCE per page load — re-landing on a
   * refetch would yank the surface back over whatever the human opened.
   */
  const [pendingArtifactDeepLink, setPendingArtifactDeepLink] = useState<string | null>(initialDeepLink.artifactId);
  const [deepLinkReplayFailed, setDeepLinkReplayFailed] = useState(false);
  const [artifactLinkNotice, setArtifactLinkNotice] = useState<{
    title: string;
    body: string;
    transition: SessionTransitionToken;
  } | null>(null);
  const [deepLinkScrollTarget, setDeepLinkScrollTarget] = useState<{
    artifactId: string;
    navigationEpoch: number;
  } | null>(null);

  const automaticReplayStarted = useRef(false);
  const stopWatchingAutomaticReplay = useRef<(() => void) | null>(null);
  useEffect(() => () => stopWatchingAutomaticReplay.current?.(), []);
  useEffect(() => {
    if (!pendingDeepLinkReplay || !hydrated || automaticReplayStarted.current) return;
    const { sessionId: target, transition } = pendingDeepLinkReplay;
    if (!isCurrentSessionTransition(transition) || useReplayStore.getState().active) {
      setPendingDeepLinkReplay(null);
      setPendingArtifactDeepLink(null);
      return;
    }
    automaticReplayStarted.current = true;
    // Capture ownership once the fallback snapshot is installed. Defer implicit
    // binding only until replay commits or the reader navigates in that frame.
    // #838 — in the focus view the reader cannot navigate a fallback pane:
    // FocusView pins the selection itself (openArtifact bumps navigationEpoch),
    // so an epoch watcher would cancel the very replay FocusView resolves
    // against. Focus mode owns navigation for the whole replay and never feeds
    // the resolver/fallback bookkeeping; FocusView alone moves the cursor (no
    // focusArtifactId is passed here).
    const { navigationEpoch } = useArtifactStore.getState();
    const ownsNavigation = focusParams
      ? () => true
      : () => useArtifactStore.getState().navigationEpoch === navigationEpoch;
    const stopWatching = () => {
      stopWatchingAutomaticReplay.current = null;
      unwatchNavigation();
    };
    const releasePending = () => {
      stopWatching();
      setPendingDeepLinkReplay(null);
    };
    const unwatchNavigation = focusParams
      ? () => {}
      : useArtifactStore.subscribe(() => {
          if (ownsNavigation()) return;
          releasePending();
          setPendingArtifactDeepLink(null);
        });

    stopWatchingAutomaticReplay.current = stopWatching;
    // Drop the watcher before replay changes the artifact binding itself.
    void openSessionReplay(target, undefined, { ownsNavigation, onCommit: releasePending }).then((result) => {
      releasePending();
      if (focusParams) return;
      if (result.status === "superseded" || result.status === "cancelled") {
        setPendingArtifactDeepLink(null);
      } else if (result.status === "failed" && pendingArtifactDeepLink !== null) {
        if (ownsNavigation()) setDeepLinkReplayFailed(true);
        else setPendingArtifactDeepLink(null);
      }
    });
  }, [pendingDeepLinkReplay, hydrated, pendingArtifactDeepLink, focusParams]);

  const initialSessionFilterAppliedRef = useRef(false);
  useEffect(() => {
    if (focusParams) return; // #838 — the focus view has no sidebar filter.
    if (pendingDeepLinkReplay || initialSessionFilterAppliedRef.current) return;
    const outcome = resolveInitialSessionFilter({
      requestedSessionId: initialDeepLink.sessionId,
      hydrated,
      currentSessionId: sessionId,
      replayActive: replayOn,
      replaySessionId,
      artifacts: allArtifacts,
      currentAgentFilter: agentFilter,
    });
    if (outcome.action === "wait") return;
    initialSessionFilterAppliedRef.current = true;
    if (outcome.action === "select") {
      useArtifactStore.getState().chooseAgentFilter(outcome.sessionId);
    }
  }, [focusParams, pendingDeepLinkReplay, initialDeepLink.sessionId, hydrated, sessionId, replayOn, replaySessionId, allArtifacts, agentFilter]);

  useEffect(() => {
    // #838 — FocusView resolves its own artifact (owner-checked) and renders
    // its own not-found state; no sidebar select or full-companion notice.
    if (focusParams) return;
    if (pendingDeepLinkReplay || !pendingArtifactDeepLink) return;
    const outcome = resolveArtifactDeepLink({
      requestedSessionId: initialDeepLink.sessionId,
      requestedArtifactId: pendingArtifactDeepLink,
      hydrated,
      currentSessionId: sessionId,
      replayActive: replayOn,
      replaySessionId,
      replayFailed: deepLinkReplayFailed,
      artifacts: allArtifacts,
    });
    if (outcome.action === "wait" || outcome.action === "none") return;
    setPendingArtifactDeepLink(null);
    if (outcome.action === "open") {
      if (outcome.replayCursor) {
        const replay = useReplayStore.getState();
        if (!replay.cursor || replay.cursor < outcome.replayCursor) {
          replay.setCursor(outcome.replayCursor);
        }
      }
      useArtifactStore.getState().openArtifact(outcome.artifactId);
      setDeepLinkScrollTarget({
        artifactId: outcome.artifactId,
        navigationEpoch: useArtifactStore.getState().navigationEpoch,
      });
      return;
    }
    if (outcome.reason === "not_found") {
      setArtifactLinkNotice({
        title: outcome.title,
        body: outcome.body,
        transition: captureSessionTransition(replayOn ? replaySessionId : sessionId),
      });
    } else {
      useToastStore.getState().push({ kind: "info", title: outcome.title, body: outcome.body });
    }
  }, [
    focusParams,
    pendingDeepLinkReplay,
    pendingArtifactDeepLink,
    initialDeepLink.sessionId,
    hydrated,
    sessionId,
    replayOn,
    replaySessionId,
    deepLinkReplayFailed,
    allArtifacts,
  ]);

  useEffect(() => {
    if (focusParams) return; // #838 — no sidebar or pane stack to scroll.
    if (!deepLinkScrollTarget || typeof window === "undefined") return;
    const { artifactId: targetArtifactId, navigationEpoch: targetEpoch } = deepLinkScrollTarget;
    let innerRaf = 0;
    const outerRaf = window.requestAnimationFrame(() => {
      innerRaf = window.requestAnimationFrame(() => {
        const current = useArtifactStore.getState();
        if (current.selectedArtifactId !== targetArtifactId || current.navigationEpoch !== targetEpoch) {
          setDeepLinkScrollTarget(null);
          return;
        }
        const sidebarItem = Array.from(document.querySelectorAll<HTMLElement>("[data-artifact-item]"))
          .find((el) => el.getAttribute("data-artifact-item") === targetArtifactId);
        sidebarItem?.scrollIntoView?.({ block: "nearest" });
        const pane = Array.from(document.querySelectorAll<HTMLElement>("[data-dp-pane]"))
          .find((el) => el.getAttribute("data-artifact-id") === targetArtifactId && !el.hasAttribute("inert"));
        if (pane) {
          pane.scrollTop = 0;
          pane.scrollIntoView?.({ block: "nearest" });
        }
        setDeepLinkScrollTarget(null);
      });
    });
    return () => {
      window.cancelAnimationFrame(outerRaf);
      if (innerRaf) window.cancelAnimationFrame(innerRaf);
    };
  }, [deepLinkScrollTarget, focusParams]);

  const bankLandingDecidedRef = useRef(false);
  useEffect(() => {
    // #838 — the focus view never lands on the bank (it renders no bank).
    if (focusParams) return;
    // Once the person has opened it themselves, a late first read must not
    // open it again after they close it.
    if (bankOpen) bankLandingDecidedRef.current = true;
    if (bankLandingDecidedRef.current || !bank || !hydrated) return;
    bankLandingDecidedRef.current = true;
    const deepLinkedSession = initialDeepLink.sessionId;
    if (
      initialDeepLink.artifactId === null &&
      shouldLandOnBank(bank, { deepLinkedSession, currentProjectRoot: projectRoot })
    ) {
      setBankOpen(true);
    }
  }, [bank, bankOpen, hydrated, projectRoot, setBankOpen, focusParams, initialDeepLink.sessionId, initialDeepLink.artifactId]);
  const [showHelp, setShowHelp] = useState(false);
  const [showPalette, setShowPalette] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [showTaste, setShowTaste] = useState(false);
  const isStandalone = useIsStandaloneSession();
  // H1 — replay was UNREACHABLE with a live daemon: SessionBrowser only
  // mounted inside IdleHome (which renders when !connected — and then its
  // own /api/sessions fetch fails too). The palette opens it as an overlay.
  const [showSessions, setShowSessions] = useState(false);
  useEffect(() => {
    const open = () => setShowSessions(true);
    window.addEventListener("dp:open-sessions", open);
    return () => window.removeEventListener("dp:open-sessions", open);
  }, []);
  // #138 — project-wide decisions view. Opened from the header button and the
  // command palette (dp:open-decisions), same overlay pattern as the sessions
  // browser above.
  const [showDecisions, setShowDecisions] = useState(false);
  useEffect(() => {
    const open = () => setShowDecisions(true);
    window.addEventListener("dp:open-decisions", open);
    return () => window.removeEventListener("dp:open-decisions", open);
  }, []);
  // #203 (H2) — the Features view. Opened from the header button and the command
  // palette (dp:open-features), same overlay pattern as decisions/sessions.
  const [showFeatures, setShowFeatures] = useState(false);
  useEffect(() => {
    const open = () => setShowFeatures(true);
    window.addEventListener("dp:open-features", open);
    return () => window.removeEventListener("dp:open-features", open);
  }, []);
  // BB6 — when a PreflightBreadcrumb concept is clicked, open the drawer
  // straight to the ledger tab and highlight the matching row. Cleared on
  // close so a fresh open from the header button shows the default tab.
  const [tasteOpts, setTasteOpts] = useState<{ initialTab?: "ledger"; highlightConcept?: string }>({});
  // CC9 — single close callback so tasteOpts is reset on EVERY close
  // path (Esc, backdrop, drawer's own onClose). Pre-CC9 the Esc path at
  // line ~99 only flipped showTaste=false without clearing tasteOpts;
  // a subsequent reopen via the header button would render with the
  // stale highlight ring/initialTab from the previous deep-link.
  const closeTaste = () => {
    setShowTaste(false);
    setTasteOpts({});
  };
  // W1 — conversation rail visibility. Wired the same way as showTaste:
  // header button toggles, dp:open-conversation event lets toasts open it,
  // Esc closes via the drawer's own keydown.
  const [showConversation, setShowConversation] = useState(false);
  const [conversationFilter, setConversationFilter] = useState<"all" | "unanswered">("all");
  // U3 — themed "ask about this artifact" composer for the `q` shortcut.
  const [askArtifact, setAskArtifact] = useState<{ id: string; title: string } | null>(null);

  // UX4 — the global keydown handler is registered once (stable []), so it reads
  // "is any overlay open?" through this ref. While an overlay is open the
  // artifact shortcuts (j/k/a/r/q) must NOT act on the obscured artifact behind
  // it (e.g. `a` arming an approve on a hidden artifact). overlayCount covers
  // component-internal modals App can't see (FileViewer/RepairDecisionModal/
  // HookStatus) via the overlay-presence store; the booleans cover App-owned
  // overlays. Assigned in render (not an effect) so it's never a frame stale.
  // UM — every overlay now reports through useOverlayStore (via useModal /
  // useOverlayPresence), so the store count is the single source of truth. The
  // old hand-list (`showHelp || showPalette || …`) is gone — a new overlay can
  // no longer silently fail to suppress shortcuts by being forgotten here.
  const overlayCount = useOverlayStore((s) => s.count);
  const overlayOpenRef = useRef(false);
  overlayOpenRef.current = overlayCount > 0;

  // Mermaid resilience — sticky "reload" prompt when a lazy chunk fails to load
  // (daemon rebuilt/restarted → stale tab). See the hook for details.

  // B2 — "(2) Your turn — deepPairing" in the tab title while drafts wait.
  useDocumentTitleBadge();

  // Fetch active sessions on mount, auto-connect to the first one (or to the
  // session named in ?session=... — used by `node packages/mcp-server/dist/cli/init.js demo` to land
  // the user directly on the demo session).
  useEffect(() => {
    const init = async () => {
      try {
        // #760 — the VS Code webview has no injected project hash; learn it
        // before the first gated read (no-op on daemon-served pages).
        const seeding = seedWebviewProjectHash();
        if (seeding) await seeding;
        if (useReplayStore.getState().active) return;
        refreshSessions();
        const requested = initialDeepLink.sessionId;
        try {
          const res = await apiGet(`${apiBase()}/api/active-sessions`);
          const data = await res.json();
          if (useReplayStore.getState().active) return;
          const sessions = data.sessions ?? [];
          if (requested && sessions.some((s: any) => s.sessionId === requested)) {
            connect(requested);
          } else {
            if (sessions.length > 0) {
              const chosen = selectDefaultSession(sessions);
              connect((chosen ?? sessions[0]).sessionId);
            } else {
              connect(); // Fallback: global connection
            }
            /**
             * `?session=` names a session this daemon has NOT registered.
             *
             * Pre-bank that meant "bad link", and the id was silently dropped in
             * favour of the default session. The bank made it the COMMON case:
             * its headline population is dead, on-disk sessions (one rolling
             * session per project, long since unregistered), and the
             * cross-project "switch to that project to act" affordance sends
             * exactly this URL. Landing on the right project and the wrong thread
             * is the whole failure the bank exists to prevent.
             *
             * So an unregistered id is handed to the SAME read-only replay route
             * the in-project row click uses rather than
             * dropped — deferred until after hydration, because the connected
             * payload resets and refills the artifact store and would otherwise
             * clobber the replay it raced.
             */
            if (requested) {
              setPendingDeepLinkReplay({
                sessionId: requested,
                transition: captureSessionTransition(requested),
              });
            }
          }
        } catch {
          if (!useReplayStore.getState().active) connect();
        }
      } finally {
        setDeepLinkBootstrapPending(false);
      }
    };
    init();
  // eslint-disable-next-line react-hooks/exhaustive-deps -- mount-only bind: connect/refreshSessions are stable store actions; re-binding on their identity would re-run the session bootstrap
  }, []);

  /**
   * R2 — COLD-PATH HYDRATION. Round 13's cold-journey lens found both of Q2's
   * flagship fixes inert on a cold page load, for the same structural reason:
   * each was hydrated by a component that only mounts INSIDE the ⋯ diagnostics
   * popover.
   *
   *  - `usePreflightBlockStore.load()` ran from PreflightBlockLog's mount —
   *    but PreflightBlockLog is only mounted while the ⋯ menu is open, and the
   *    menu's own attention dot is driven by `blocks.length`. Circular: the dot
   *    that exists to make you open the menu needed data that only loaded once
   *    you opened it. A real gate block persisted server-side was invisible
   *    after reload, while the DEMO's replayed block survived — round 12's
   *    "the demo teaches what production doesn't keep", one layer down.
   *  - `hydratePublish()` ran from AutonomySlider's mount, same popover. With
   *    `publish` left null, `noteStanceRecorded` bails, so the first-reject
   *    cross-project card could never fire on a cold page.
   *
   * Both hydrations belong at the page's own bootstrap, and this is that site:
   * it runs on mount, after `projectHash` is known — the daemon injects
   * `window.__dpProjectHash` into the served HTML and stores/connection.ts
   * seeds it synchronously at store creation, so the fail-closed
   * X-Project-Hash gate is satisfied on the very first fetch.
   *
   * Keyed on `sessionId` rather than `[]` for one reason: /api/preflight-blocks
   * is PROJECT-scoped and answers at mount regardless, but /api/state is
   * SESSION-scoped and returns the no-session EMPTY_STATE (which carries no
   * `globalLedgerPublish`) until this tab has bound. Binding is async — the
   * bootstrap above fetches /api/active-sessions first — so a mount-only effect
   * would leave `publish` null on exactly the cold load this exists to fix,
   * whenever the browser opened before the tab bound. Re-running when the
   * binding lands closes that; both calls are idempotent (the block store
   * dedupes and merges; hydrateFromServer only writes a real boolean), so the
   * extra pass costs two cheap GETs and cannot clobber a known value with an
   * unknown one. Both are fail-soft inside their stores — a dead daemon leaves
   * the chip idle and the offer unoffered, never a broken shell.
   */
  // #760 review P3-3 — the VS Code webview learns its project hash
  // asynchronously (seedWebviewProjectHash); wait for it there instead of
  // 403ing once. Daemon-served pages have it from the first render.
  const bootstrapProjectHash = useConnectionStore((s) => s.projectHash);
  const awaitingWebviewHash = bootstrapProjectHash == null && vscodeWebviewDaemonHost() !== null;
  useEffect(() => {
    if (awaitingWebviewHash) return;
    void usePreflightBlockStore.getState().load();
    void useCrossProjectStore.getState().hydrateFromServer();
  }, [sessionId, awaitingWebviewHash]);

  // PP3 — poll for new sessions only while the tab is visible AND connected
  // (was a bare 10s setInterval that fired forever, even hidden/disconnected).
  usePollingWhenVisible(refreshSessions, 10000, connected);

  // Global keyboard shortcuts
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      // Skip ALL shortcuts when the user is typing in an editable surface.
      // Belt + suspenders: tag names cover <input>/<textarea>/<select>;
      // contenteditable covers rich-text or CodeMirror-style editors.
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName;
      if (
        tag === "INPUT" ||
        tag === "TEXTAREA" ||
        tag === "SELECT" ||
        target?.isContentEditable === true
      ) return;

      // #838 — the focus view renders one item and none of the full
      // companion's surfaces (queue, palette, settings, help, ask, replay
      // scrubber), so only its own shortcuts apply: a/r on the visible item.
      // Esc is left to the dialogs that are mounted (they handle their own).
      // Navigation never moves the selection off the focused item.
      // UX4's overlay guard applies here too: an open dialog owns the keys,
      // never the review controls behind it.
      if (focusParams) {
        if (!overlayOpenRef.current) handleFocusViewKey(e, sourcePlanJump?.artifactId ?? focusParams.artifactId);
        return;
      }

      if (e.key === "k" && (e.metaKey || e.ctrlKey)) {
        // H1 — palette results select behind the open rail otherwise.
        setShowConversation(false);
        e.preventDefault();
        setShowPalette((v) => !v);
        return;
      }
      if (e.key === "," && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        setShowSettings((v) => !v);
        return;
      }
      if (e.key === "?") {
        e.preventDefault();
        setShowHelp((v) => !v);
      }
      if (e.key === "Escape") {
        setShowHelp(false);
        setShowPalette(false);
        setShowSettings(false);
        closeTaste(); // CC9 — also clears tasteOpts
        setShowConversation(false);
        setShowSessions(false);
        setShowDecisions(false);
        setShowFeatures(false);
        // F9 (L3) — replay is a MODE, and Escape is how modes end everywhere
        // else in the app; there was no keyboard exit at all.
        // Layered (review): overlay-registered surfaces get their own Esc
        // first; replay exits on the NEXT press even if focus escaped the
        // panel (useModal's stopPropagation covers the focused case).
        if (!overlayOpenRef.current) {
          // H1 review — park focus on the landmark here too (the scrubber's
          // Exit button does; the Escape path shouldn't differ).
          (document.querySelector("main") as HTMLElement | null)?.focus?.();
          useReplayStore.getState().exitReplay();
        }
      }

      // UX4 — beyond this point are the ARTIFACT shortcuts (j/k/a/r/q). Suppress
      // them while an overlay/drawer is open (the toggles + Escape above still
      // work) so they don't drive the artifact hidden behind it.
      if (overlayOpenRef.current) return;
      // E3 review — modifier chords are the browser's (Ctrl+J downloads,
      // Cmd+N new window…); a chord must never also drive artifact state.
      if (e.metaKey || e.ctrlKey || e.altKey) return;

      const store = useArtifactStore.getState();

      if (e.key === "j" || e.key === "k") {
        e.preventDefault();
        // F9 review — during replay, match the sidebar's cursor filter so
        // j/k can't select artifacts the replayed frame hides.
        const visible = scopedVisibleArtifacts(store.artifacts);
        if (visible.length === 0) return;
        const currentIdx = visible.findIndex((a) => a.id === store.selectedArtifactId);
        const nextIdx = e.key === "j"
          ? Math.min(currentIdx + 1, visible.length - 1)
          : Math.max(currentIdx - 1, 0);
        const nextArtifact = visible[nextIdx];
        if (nextArtifact) store.openArtifact(nextArtifact.id);
      }

      // E3 (L1) — `n`: next thing waiting on you. Same wrap-around cycle as
      // the TurnIndicator pill; at 15+ artifacts this is the velocity move.
      // #457 D7 (design §7) — Shift+`n` (`N`) goes to the PREVIOUS one, same
      // wrap-around; it was unbound.
      if (e.key === "n" || e.key === "N") {
        const pending = scopedPendingArtifacts(store.artifacts);
        if (pending.length === 0) return;
        e.preventDefault();
        const idx = pending.findIndex((a) => a.id === store.selectedArtifactId);
        const step = e.key === "N" ? -1 : 1;
        const from = idx === -1 && step === -1 ? 0 : idx;
        const nextPending = pending[(from + step + pending.length) % pending.length];
        if (nextPending) store.openArtifact(nextPending.id);
      }

      if (e.key === "a" || e.key === "r") {
        // F9 (L3) — no review actions against a REPLAYED (historical) frame:
        // the rendered state may predate the live artifact, and the write
        // would hit the live store. j/k/n stay enabled (navigation is safe).
        if (useReplayStore.getState().active) return;
        const selected = store.artifacts.find((a) => a.id === store.selectedArtifactId);
        if (!selected || selected.status !== "draft") return;
        e.preventDefault();
        // Dispatch to the active artifact's action panel. The panel arms a
        // confirm affordance (countdown for approve, focus the comment
        // textarea for revise) — never commits silently on a single keystroke.
        window.dispatchEvent(
          new CustomEvent("dp:artifact-shortcut", {
            detail: { artifactId: selected.id, action: e.key === "a" ? "approve" : "revise" },
          }),
        );
      }

      if (e.key === "q") {
        // F9 review — q posts a COMMENT (QuickAskModal submit); same clamp
        // as a/r. "Navigation is safe" — q is not navigation.
        if (useReplayStore.getState().active) return;
        const selected = store.artifacts.find((a) => a.id === store.selectedArtifactId);
        if (!selected) return;
        // #207 (I2 review) — QuickAsk posts an artifact-targeted question that
        // check_feedback delivers, so it must honor the SAME write-axis lock the
        // artifact renderers do: a retracted/terminal ("closed") or replayed
        // ("frozen") selection is read-only. Draft ("review") AND approved
        // ("follow_up", the #187 late-comment lane) both stay askable — a
        // stricter status==="draft" clamp would kill approved follow-ups.
        const lc = reviewLifecycle(selected.status, useReplayStore.getState().active);
        if (lc === "closed" || lc === "frozen") return;
        e.preventDefault();
        // U3 — open the themed ask composer (setter is referentially stable).
        // Was window.prompt, a no-op inside the VS Code webview that embeds this
        // UI (and a jarring native dialog in the browser).
        setAskArtifact({ id: selected.id, title: selected.title });
      }
    };

    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, [focusParams, sourcePlanJump]);

  // O2: the PreflightBlockToast action dispatches this event to open the
  // Ledger drawer. Decoupled so the toast doesn't need a ref to App state.
  // BB6 — also accepts { initialTab, highlightConcept } in detail so the
  // PreflightBreadcrumb's "Considered:" rows can deep-link into the ledger.
  useEffect(() => {
    const openTaste = (evt: Event) => {
      const detail = (evt as CustomEvent).detail as
        | { initialTab?: "ledger"; highlightConcept?: string }
        | undefined;
      setTasteOpts(detail ?? {});
      setShowTaste(true);
    };
    window.addEventListener("dp:open-your-taste", openTaste);
    return () => window.removeEventListener("dp:open-your-taste", openTaste);
  }, []);

  // W1: same decoupling for the conversation rail. Toasts (or future
  // surfaces) can open it via window.dispatchEvent(new CustomEvent("dp:open-conversation")).
  useEffect(() => {
    const openConv = (event: Event) => {
      if (event instanceof CustomEvent && event.detail?.filter === "unanswered") {
        setConversationFilter("unanswered");
      }
      setShowConversation(true);
    };
    window.addEventListener("dp:open-conversation", openConv);
    return () => window.removeEventListener("dp:open-conversation", openConv);
  }, []);

  // Close the rail before scrolling. A source-step jump can select the saved
  // plan version; ordinary focus and deep links keep their current behavior.
  useEffect(() => {
    const focus = (evt: Event) => {
      const detail = (evt as CustomEvent).detail as
        | { artifactId?: string; anchorKey?: string; exact?: boolean }
        | undefined;
      if (!detail?.artifactId) return;
      const { artifactId, anchorKey } = detail;
      setShowConversation(false);
      const store = useArtifactStore.getState();
      if (detail.exact === true) {
        evt.preventDefault();
        store.openArtifactExact(artifactId);
        setSourcePlanJump({ artifactId, anchorKey });
        return;
      } else {
        store.openArtifact(artifactId);
      }
      if (anchorKey) scrollToAnchorAfterRender(artifactId, anchorKey);
    };
    window.addEventListener("dp:focus-artifact", focus);
    return () => window.removeEventListener("dp:focus-artifact", focus);
  }, [focusParams]);

  // #838 — `?view=focus`: one artifact, no sidebar. Every hook above still runs
  // (connection, hydration, deep-link replay, sibling sync); only the shell is
  // swapped. Toasts, dialogs and the offline banner stay reachable.
  if (focusParams) {
    return (
      <FocusView
        key={sourcePlanJump?.artifactId ?? focusParams.artifactId}
        artifactId={sourcePlanJump?.artifactId ?? focusParams.artifactId}
        exactSource={sourcePlanJump !== null}
        sourceOriginId={sourcePlanJump && !sourcePlanJump.anchorKey ? focusParams.artifactId : undefined}
        requestedSessionId={focusParams.sessionId}
        hydrated={hydrated}
        // The full app's own failure points: past the hydration grace with no
        // connection (where it stops showing the skeleton), or connected with
        // a first snapshot that never applied (#477).
        connectionFailed={!hydrated && !connected && !hydrationGrace}
        stalled={hydrationStalled && !hydrated}
        banner={tabOffline ? <DisconnectBanner /> : null}
      >
        <ReloadConfirmDialog />
        <ToastLayer />
        <AllowOnceDialogHost />
      </FocusView>
    );
  }

  return (
    <div className="h-screen bg-surface-primary text-text-primary flex flex-col">
      {/* #430 PR 2 (design §7) — "Jump to next up": the first focusable element
          when the bar is on; visible only while focused. Off: not rendered. */}
      {nextUpBar && (
        <a
          href="#next-up"
          onClick={(e) => {
            e.preventDefault();
            document.getElementById("next-up")?.focus();
          }}
          className="sr-only focus:not-sr-only focus:absolute focus:top-1 focus:left-1 focus:z-50 focus:px-2 focus:py-1 focus:rounded focus:bg-surface-elevated focus:text-text-primary focus:text-xs"
        >
          Jump to next up
        </a>
      )}
      {/* #642 item 8 — with the bar off, the review queue sat ~23 Tab stops
          deep (header, every banner chip and its ✕, Ask). A skip link, visible
          only while focused, lands on the selected row (else the first). The
          chip ✕ buttons stay in the tab order: they are the only keyboard path
          to dismiss. Rendered only while its target (the Artifacts nav inside
          ArtifactPanel) is mounted and shown — the empty / still-hydrating
          routes have no queue to skip to (Sol P2). */}
      {mountArtifactPanel && !hidePanelForHydration && queueHasRows && <a
        href="#review-queue"
        onClick={(e) => {
          e.preventDefault();
          const nav = document.querySelector<HTMLElement>('nav[aria-label="Artifacts"]');
          const row = nav?.querySelector<HTMLElement>('[data-artifact-item][aria-current="true"]') ??
            nav?.querySelector<HTMLElement>("[data-artifact-item]");
          // No row (e.g. a selected agent with nothing in it keeps its empty
          // recovery frame): land on the nav landmark itself (Sol P2 x3).
          (row ?? nav)?.focus();
        }}
        className="sr-only focus:not-sr-only focus:absolute focus:top-1 focus:left-1 focus:z-50 focus:px-2 focus:py-1 focus:rounded focus:bg-surface-elevated focus:text-text-primary focus:text-xs"
      >
        Skip to review queue
      </a>}
      {/* O6: surfaces when the pairing-protocol skill isn't active so the
          plugin-install path doesn't fail silently. Dismissible; auto-hides
          once any artifact arrives. */}
      <SkillLoadBanner />

      {/* Header — pared back to the essentials. Low-frequency chrome
          (theme, font size, content width, editor picker, export) lives in
          the Settings sheet (⌘,). Quick actions live in the Command palette (⌘K). */}
      {/* Q4 (round-12 UX #4) — a real <header> (banner) landmark. <main> was
          the ONLY landmark in the whole app, so the shell header, the session
          bar and every banner strip sat outside the landmark structure
          entirely. Element swap only — classes and layout are untouched. */}
      {/* S2 (round-14) — chrome trim. ~50% of the first screen was chrome before
          a line of code, so the always-present bands (header, session nav, the
          waiting banner) each shed vertical padding WITHOUT losing function —
          every control, count and jump affordance stays. */}
      <header className="flex items-center justify-between gap-2 px-3 sm:px-4 py-1.5 border-b border-border-default bg-surface-secondary">
        <div className="flex items-center gap-2 sm:gap-3 min-w-0">
          <h1 className="text-sm font-bold shrink-0">deepPairing</h1>
          <ProjectSwitcher />
          {/* The bank's door. Sits beside the project switcher because it
              answers the same question one level up: not "which project", but
              "what am I in the middle of, anywhere". The badge is the cross-
              project needs-you total — amber, per the T3 convention, and it
              deliberately EXCLUDES questions the agent still owes you. */}
          <button
            onClick={() => setBankOpen(true)}
            data-testid="open-context-bank"
            className="inline-flex items-center gap-1 px-1.5 sm:px-2 py-1 rounded text-2xs shrink-0 bg-surface-elevated
                       border border-border-default text-text-secondary hover:text-text-primary
                       hover:bg-surface-hover transition-colors"
            title="My active threads — every project, and where each one was left"
            aria-label="Open my active threads"
          >
            <svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M1.5 3.5h9v6h-9zM1.5 3.5 3 1.5h6l1.5 2" />
            </svg>
            {/* #848 (Gemini) — with no count on it any more, the label can
                fold on phones (the icon and aria-label stay), which gives the
                390px header back the room it overlapped into. */}
            <span className="hidden sm:inline">Threads</span>
            {/* #848 — no count here any more. The ONE amber "needs you"
                number is the inbox count on the project switcher: this chip
                counted sessions while the switcher counted items, and two
                amber numbers that disagree was the design review's worst
                case. Threads keeps its job — "where did I leave off". */}
          </button>
          <TurnIndicator
            pendingBannerVisible={pendingBannerVisible}
            pendingCardInView={singlePendingInView}
            // #430 — while the strip/card are up they own "your turn"; the pill
            // stays mounted for agent state (and its live region).
            agentStateOnly={nextUpBar || pendingBannerVisible}
          />
        </div>
        <div className="flex items-center gap-1 shrink-0">
          {/* #430 PR 5 (design §5) — bar ON: the request composer row collapses
              to this button; it opens the same composer (presets + input).
              #668 item 4 (Mitch, 11-18) — bar OFF too: the always-on row cost
              a strip of the 1280×800 screen. */}
          {/* Sol (#674) — also during an outage once connected: the composer
              stays on screen offline (#477), and from `sm` up this is its only
              visible trigger, so a collapsed draft stays reopenable. */}
          {!isStandalone && (connected || everConnected) && (
            <button
              type="button"
              onClick={() => window.dispatchEvent(new CustomEvent(OPEN_REQUEST_COMPOSER_EVENT))}
              data-testid="header-request"
              // #668 item 4 — bar OFF: from `sm` up only. At phone widths the
              // header's shrink-0 right group already fills 320px (the
              // pending-banner-narrow e2e caught a +0.3px overflow), so there
              // the request row keeps its own compact trigger instead.
              className={`enabled:cursor-pointer ${nextUpBar ? "flex" : "hidden sm:flex"} items-center gap-1 px-1.5 py-0.5 rounded text-2xs font-medium text-accent-blue hover:bg-accent-blue-dim/70 transition-colors`}
              title="Request something from Claude (explain, plan, status)"
            >
              {/* #455 review — "Request", not "Ask": "Ask" is AskTrigger's
                  question-on-this-artifact verb across the app. */}
              <span aria-hidden="true">✎</span>
              <span>Request</span>
            </button>
          )}
          {/* #212 (J4) — the top-level Ledger button is GONE. It was a second
              door to the drawer the Diagnostics (⋯) "Ledger" entry already
              opens, so the header carried two affordances for one surface. The
              Diagnostics entry is now THE single ledger entry; the drawer itself
              is unchanged, still reachable from the ⌘K palette + the taste
              toasts (dp:open-your-taste). */}
          {/* #430 PR 1c — THE one unanswered-question count (design §5; the
              header pill's duplicate ❓ badge is gone). With questions open,
              the button opens the rail on its Unanswered filter, where each
              question jumps to its artifact — the old badge's jump, one step. */}
          <button
            onClick={() => {
              setConversationFilter(unansweredCount > 0 ? "unanswered" : "all");
              setShowConversation(true);
            }}
            className="inline-flex items-center gap-1 px-1.5 sm:px-2 py-0.5 rounded text-2xs text-text-muted hover:text-text-secondary hover:bg-surface-hover transition-colors"
            title={unansweredCount > 0
              ? `Comment threads — ${unansweredCount} question${unansweredCount === 1 ? "" : "s"} waiting on the agent; opens the unanswered ones`
              : "Comment threads — every comment + reply across artifacts (read-only)"}
            aria-label={unansweredCount > 0
              ? `Open comment threads rail — ${unansweredCount} unanswered question${unansweredCount === 1 ? "" : "s"}`
              : "Open comment threads rail"}
          >
            <svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M2 3.5h8v4H6.5L4.5 9.5V7.5H2V3.5Z" />
            </svg>
            <span className="hidden min-[1100px]:inline">Comment threads</span>
            {unansweredCount > 0 && (
              <span
                className={`ml-0.5 min-w-[15px] h-[15px] px-1 inline-flex items-center justify-center rounded-full ${WAITING_TONE.dot} text-white text-[9px] font-semibold leading-none`}
                aria-label={`${unansweredCount} unanswered question${unansweredCount === 1 ? "" : "s"}`}
              >
                {unansweredCount}
              </span>
            )}
          </button>
          <span className="hidden sm:inline text-2xs text-text-muted mx-1">·</span>
          {/* #138 — project-wide decisions view: every decision across all
              sessions, in one place. */}
          <button
            onClick={() => setShowDecisions(true)}
            className="inline-flex items-center gap-1 px-1.5 sm:px-2 py-0.5 rounded text-2xs text-text-muted hover:text-text-secondary hover:bg-surface-hover transition-colors"
            title="Decisions — every choice made across all sessions of this project"
            aria-label="Open project decisions"
          >
            <svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M2 3.5h8M2 6h8M2 8.5h5" />
            </svg>
            <span className="hidden min-[1100px]:inline">Decisions</span>
          </button>
          <span className="hidden sm:inline text-2xs text-text-muted mx-1">·</span>
          {/* #203 (H2) — the Features view: every artifact grouped into features
              (by "Milestone N" / "Phase N" title prefixes), across all sessions. */}
          <button
            onClick={() => setShowFeatures(true)}
            className="inline-flex items-center gap-1 px-1.5 sm:px-2 py-0.5 rounded text-2xs text-text-muted hover:text-text-secondary hover:bg-surface-hover transition-colors"
            title="Features — your work grouped into features across all sessions"
            aria-label="Open features view"
          >
            <svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round">
              <rect x="1.5" y="1.5" width="4" height="4" rx="0.5" />
              <rect x="6.5" y="1.5" width="4" height="4" rx="0.5" />
              <rect x="1.5" y="6.5" width="4" height="4" rx="0.5" />
              <rect x="6.5" y="6.5" width="4" height="4" rx="0.5" />
            </svg>
            <span className="hidden min-[1100px]:inline">Features</span>
          </button>
          <span className="hidden sm:inline text-2xs text-text-muted mx-1">·</span>
          {/* #212 (J4) — the standalone "Search" button was a duplicate door to
              the ⌘K command palette (which already unifies search + every quick
              action). Kept as ONE compact palette affordance — the ⌘K hint leads
              so it reads as the shortcut it is, not a separate "search" feature —
              so mouse / non-keyboard users keep the discoverability. The cut is
              the duplicate framing, not the affordance.
              #216 (K2) — J4's `hidden min-[1100px]:inline-flex` made the WHOLE
              affordance vanish below 1100px, and since J4 this is the ONLY door
              to the palette (also the only path to search + quick actions). At
              900px — the VS Code webview width — that left no way in. Fixed like
              the sibling nav buttons above: the ⌘K glyph stays at every width
              (icon-only fallback), only the "Search" label drops below 1100px.
              Restoring the always-visible affordance also de-orphans the "·"
              separator above, which used to dangle before the settings gear when
              the button disappeared. */}
          {/* P2 (round-11 UX #7) — round 10 asked for a LABELED, higher-contrast
              search at narrow widths; #231 only made the icon always-visible and
              left the label at `hidden min-[1100px]:inline` with the same muted
              contrast, so at the ~900px VS Code webview it still read as a faint
              glyph pair rather than an affordance. The label now shows at EVERY
              width and the whole control carries a border + secondary (not muted)
              text — the one search door in the app, legible in the webview. */}
          <button
            onClick={() => setShowPalette(true)}
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-border-default text-2xs text-text-secondary hover:text-text-primary hover:border-accent-blue hover:bg-surface-hover transition-colors"
            title="Command palette — search + quick actions (⌘K)"
            aria-label="Open the command palette"
          >
            {/* #231 (round-10 UX #3) — a magnifier ICON, always visible, so the
                affordance reads as "search" at narrow widths (the ~900px VS Code
                webview) — matching the sibling nav buttons above instead of a lone
                faint ⌘K glyph. P2 — order is now icon → "Search" → ⌘K: the WORD
                leads (it survives at every width) and the shortcut trails it as
                the hint it is. */}
            <svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <circle cx="5" cy="5" r="3.25" />
              <path d="M7.6 7.6 10.5 10.5" />
            </svg>
            <span data-testid="search-label">Search</span>
            <kbd className="hidden sm:inline font-mono bg-surface-elevated px-1 rounded text-[9px]">⌘K</kbd>
          </button>
          <button
            onClick={() => setShowSettings(true)}
            className="p-1 rounded hover:bg-surface-hover text-text-muted hover:text-text-secondary transition-colors"
            title="Settings (⌘,)"
            aria-label="Open settings"
          >
            <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round">
              <circle cx="7" cy="7" r="2" />
              <path d="M7 1v2M7 11v2M1 7h2M11 7h2M2.8 2.8l1.4 1.4M9.8 9.8l1.4 1.4M2.8 11.2l1.4-1.4M9.8 4.2l1.4-1.4" />
            </svg>
          </button>
          <button
            onClick={() => setShowHelp(true)}
            className="px-1.5 py-0.5 rounded text-2xs text-text-muted hover:text-text-secondary hover:bg-surface-hover transition-colors"
            title="Keyboard shortcuts (?)"
            aria-label="Show keyboard shortcuts"
          >
            <kbd className="font-mono">?</kbd>
          </button>
          {/* #189 — the demoted diagnostics: autonomy, gate, hooks, taste stats. */}
          <DiagnosticsMenu onOpenLedger={() => window.dispatchEvent(new CustomEvent("dp:open-your-taste"))} />
        </div>
      </header>

      {/* Session bar — always visible.
          Q4 (round-12 UX #4) — a strip of buttons that switch what the whole
          app is showing is navigation; as a bare div it was nameless and
          landmark-less. <nav aria-label> makes it jumpable and distinguishable
          from the Artifacts nav in the rail. */}
      <nav aria-label="Sessions" className="flex items-center gap-1 px-3 py-1 border-b border-border-default bg-surface-secondary overflow-x-auto shrink-0">
        <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" className="shrink-0 text-text-muted mr-0.5">
          <rect x="1" y="2" width="4" height="3.5" rx="0.5" />
          <rect x="7" y="2" width="4" height="3.5" rx="0.5" />
          <rect x="1" y="7" width="4" height="3" rx="0.5" />
          <rect x="7" y="7" width="4" height="3" rx="0.5" />
        </svg>
        {activeSessions.length === 0 ? (
          <span className="text-2xs text-text-muted">No active sessions — start a Claude Code conversation with deepPairing</span>
        ) : (
          activeSessions.map((s, i) => {
            const isActive = sessionId === s.sessionId;
            // #457 D2 — the same name the Next-up bar uses (lib/sessionLabel).
            const label = sessionLabelOf(s, i);
            // #656 item 7b — the badge showed the TOTAL artifact count, so a
            // fully reviewed session still read "13". Show what's waiting when
            // this session's artifacts are loaded; fall back to the total only
            // when they aren't (an unsynced exited session).
            const loaded = allArtifacts.filter((a) => a.sessionId === s.sessionId);
            const waiting = loaded.length > 0 ? computePending(loaded).total : null;
            return (
              <button
                key={s.sessionId}
                // Already here: switching would reload it and close what you have
                // open. Until it has loaded, a click is still a way to retry.
                onClick={() => { if (!isActive || !hydrated) switchSession(s.sessionId); }}
                className={`flex items-center gap-1.5 px-2.5 py-1 rounded text-2xs transition-all duration-[180ms] shrink-0 press-scale ${
                  isActive
                    ? "bg-accent-blue-dim text-accent-blue font-medium border border-accent-blue/20"
                    : "text-text-secondary hover:text-text-primary hover:bg-surface-hover border border-transparent"
                }`}
                title={`${s.sessionId}${s.project ? `\nProject: ${s.project}` : ""}${waiting !== null ? `\nWaiting for you: ${waiting}` : ""}\nArtifacts: ${s.artifactCount}${s.live === false ? "\nAgent exited — history readable" : ""}`}
              >
                {/* D8 (M8) — honest dots: green only while the wrapper is
                    REGISTERED; an exited session's history stays readable but
                    stops pretending to be live. Old daemons omit `live` —
                    treat undefined as live (no false alarms on mixed versions).
                    #430 PR 5 (design §2.7 item 3, §5) — the bound session's
                    dot pulsed ALWAYS, a false "working" signal. It pulses only
                    while the agent is working — the same source and window
                    as TurnIndicator's "Agent working" (hooks/useAgentWorking). */}
                <span
                  data-testid="session-dot"
                  data-working={isActive && s.live !== false && agentWorking ? "true" : "false"}
                  className={`w-1.5 h-1.5 rounded-full shrink-0 ${s.live === false ? "bg-text-muted/50" : isActive ? `bg-accent-blue-strong${agentWorking ? " animate-pulse" : ""}` : "bg-accent-green"}`}
                />
                <span className="truncate max-w-40">{label}</span>
                {/* #569 proposal 1 — a demo session says so by name, in text. */}
                {isDemoSessionId(s.sessionId) && <DemoTag />}
                {(waiting !== null ? waiting > 0 : s.artifactCount > 0) && (
                  /* R2 (contrast) — `opacity-70` on 9px text: 4.77:1 dark /
                     3.91:1 light on the inactive row, and 3.45 / 3.10 on the
                     SELECTED row where the count inherits accent-blue. At 9px
                     it is the smallest text in the shell, so it needed the
                     opposite of a dimmer. Solid: 8.29 / 8.77 inactive,
                     5.60 / 5.53 selected. */
                  <span data-testid="session-badge"
                    className="text-[9px] bg-surface-elevated px-1 py-0.5 rounded">{waiting ?? s.artifactCount}</span>
                )}
              </button>
            );
          })
        )}
        {/* #711 — damaged-marker standalone reviews: read-only, never a tab. */}
        <UnverifiedSessionEntries />
        {/* #569 proposal 1 — what you are looking at: "● Live · <project>" for
            real work, "Demo" for demo/sample content. Right-aligned, in the
            always-present session bar, far from the composer. */}
        <ProvenanceChip provenance={provenance} className="ml-auto" />
      </nav>

      {siblingSaveWarnings.length > 0 && (
        <p
          role="status"
          data-testid="sibling-comment-save-warning"
          className="shrink-0 break-words border-b border-accent-amber/20 bg-accent-amber-dim/40 px-3 py-1.5 text-xs text-text-primary"
        >
          Some comment changes haven’t been saved in {siblingSaveWarnings.join(", ")}. Copy any new comments before restarting deepPairing.
        </p>
      )}

      {artifactLinkNotice && isCurrentSessionTransition(artifactLinkNotice.transition) && (
        <div data-testid="artifact-link-notice" className="flex shrink-0 items-start gap-3 border-b border-border-default bg-surface-secondary px-3 py-2 text-xs">
          <p role="status" className="min-w-0 flex-1 text-text-secondary">
            <strong className="mr-2 font-medium text-text-primary">{artifactLinkNotice.title}</strong>{" "}
            {artifactLinkNotice.body}
          </p>
          <button
            type="button"
            aria-label="Dismiss artifact link notice"
            onClick={() => setArtifactLinkNotice(null)}
            className="shrink-0 rounded px-1 text-text-secondary hover:text-text-primary focus-visible:ring-1 focus-visible:ring-accent-blue"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* #457 D6 — merge the OTHER live sessions' artifacts at App level. It
          lived inside ArtifactPanel, which mounts only once the BOUND session
          has artifacts: an empty bound session never merged its siblings, so
          the bar said "◇ Nothing needs you" (and the OFF banner/pill/tab title
          stayed silent) while another session held an open decision. */}
      <MultiAgentSync />

      {/* #430 — opt-in preview only: ON, the bar sits under the session tabs
          and replaces the pending/resume banners below; OFF (the default),
          the bar is absent and those existing banners remain. */}
      {nextUpBar && (
        <NextUpBar
          visibleSelectedArtifactId={visibleSelectedArtifactId}
          quietCards={{
            // #430 PR 5 (design §5) — ON only: the demo CTA and the wrap card
            // render inside the bar (inline in its quiet state, else in ⌄).
            demo: showDemoCta ? (dismiss?: () => void) => <DemoNextStep projectRoot={projectRoot} inBar onDismiss={dismiss} /> : null,
            wrap: showWrapCard && sessionId != null ? (
              <ErrorBoundary fallback={null}>
                <SessionWrapCard sessionId={sessionId} inBar onDismiss={() => setWrapDismissTick((n) => n + 1)} />
              </ErrorBoundary>
            ) : null,
          }}
        />
      )}

      {/* Disconnected warning — escalates (D8/H4): a blip and a dead daemon
          looked identical forever; past 60s the pair needs to know to act. */}
      {tabOffline && <DisconnectBanner />}

      {/* #711 gate 4 — the standalone review ended; writes are refused. */}
      <WebviewWritesBanner />
      <ReviewEndedBanner />
      <SharedSessionBanner />
      {/* #711 — End review, for an open standalone review only (asks first). */}
      <EndReviewControl />

      {/* #477 — connected, but the first snapshot never applied: say so, with
          Reload (bar ON carries the same state on its line). */}
      {hydrationStalled && !hydrated && !nextUpBar && (
        <div className="px-3 py-1.5 bg-accent-amber-dim/40 border-b border-accent-amber/15 text-center" role="status" data-testid="hydration-stalled">
          <span className="text-2xs text-accent-amber">
            {HYDRATION_STALLED_TEXT}{" "}
            <button type="button" onClick={reloadPage} title={RELOAD_TITLE} className="underline font-medium">Reload</button>
          </span>
        </div>
      )}

      {/* Replay scrubber — only renders when replay mode is active */}
      <ReplayScrubber />

      {/* O3: the sticky "Accept All" ReviewGate is gone — it read as
          autonomous-agent chrome, not pairing. Bulk approve still lives in
          the Command palette for keyboard users who want it. The per-artifact
          review happens inside ArtifactStatusActions. */}
      {/* #430 PR 3 — with the Next-up bar ON, it absorbs these two banners
          (and TurnIndicator's "your turn"); OFF, they render exactly as before.
          Where each piece went: docs/design/attention-hierarchy.md §5 and the
          PR 3 checklist test (NextUpBarAbsorb.test.tsx). */}
      {/* #430 — bar OFF: the thin "N waiting" queue strip. The next action itself
          is the NextActionCard, pinned in the detail pane (ArtifactPanel); with
          no panel mounted (e.g. a terminal hold and zero artifacts) it mounts
          here so a held ask is never unexplained. NeedsYouAnnouncer is the one
          polite "needs you" announcement the header pill used to carry. */}
      {!nextUpBar && <NeedsYouAnnouncer />}
      {!nextUpBar && <PendingBanner visibleSelectedArtifactId={visibleSelectedArtifactId} />}
      {!nextUpBar && !mountArtifactPanel && <NextActionCard visibleSelectedArtifactId={null} />}

      {/* #192 — questions the human asked that the agent never answered, shown
          only when no agent is live (it exited) with a one-click resume prompt. */}
      {!nextUpBar && <ResumeQuestionsBanner />}

      {/* G1 (#198b) — the request composer: the human can initiate a request to
          the agent (free text + intent preset). A quiet peer of the strips above. */}
      <RequestComposerBanner compact={nextUpBar} headerTrigger />

      {/* Main content.
          III10 — when the WS is connected but no wrapper has registered a
          session, render WaitingForClaude (with explicit project root +
          "try this" hint) instead of IdleHome's empty Ledger panel.
          Pre-III10 a fresh-install user who ran `init` but hadn't yet
          launched Claude saw an empty "Your Ledger" panel with zero
          entries and no indication that the agent wasn't connected.
          The session bar's "No active sessions" hint was below threshold.
          Now the main surface is a directed "do this next" affordance. */}
      {/* IV9 — demo session "next step" CTA. When the active session is
          a scripted demo (sessionId starts with `demo_` per daemon.ts:407),
          surface a one-line card pointing the user at the Claude Code
          plugin install command. The demo fires the rejection-block toast
          in ~5s and then leaves the user with a populated companion UI
          but no obvious "what's next." This card closes the loop. Only
          renders when a demo session is active AND has at least one
          artifact — i.e., the demo has actually fired. */}
      {!nextUpBar && showDemoCta && <DemoNextStep projectRoot={projectRoot} />}

      {/* D9 (H3) — closing beat: the bound session's wrapper exited (M8 live
          flag), the agent is quiet, and artifacts exist to recap. Renders
          above the panel so the session's work stays browsable below it. */}
      {!nextUpBar && showWrapCard && sessionId != null && (
          // D9 review — the card reads unvalidated content casts; a malformed
          // artifact must not blank the whole shell.
          <ErrorBoundary fallback={null}>
            <SessionWrapCard sessionId={sessionId} onDismiss={() => setWrapDismissTick((n) => n + 1)} />
          </ErrorBoundary>
        )}

      {/* H1 (a11y) — a real <main> landmark, focusable-by-script so
          teardown paths (scrubber exit) can park focus somewhere stable. */}
      <main className="flex-1 min-h-0 focus:outline-none" tabIndex={-1}>
        <ErrorBoundary fallback={
          <div className="flex items-center justify-center h-full p-8 text-text-muted text-sm">
            Failed to render — try selecting a different artifact
          </div>
        }>
          {mountArtifactPanel && (
            <div hidden={hidePanelForHydration} className={hidePanelForHydration ? "hidden" : "contents"}>
              <ArtifactPanel key={filterBinding} onAgentFilterChange={(active) => {
                // If Show all unmounts its empty panel, preserve keyboard focus
                // on the stable main landmark, without stealing unrelated focus.
                recoverEmptyFilterFocus.current = !active && !hasArtifacts &&
                  !!document.activeElement?.closest("[data-agents-filter]");
              }} />
            </div>
          )}
          {/* #487 review (Fable) — stalled but artifacts DID arrive (broadcasts
              after a missed snapshot): show them; the stall stays on the
              bar/banner line only. */}
          {hidePanelForHydration
            ? (hydrationStalled
              // #487 review (Sol P2) — past the watchdog the main area says
              // the same honest thing as the banner/bar (not live: the banner
              // or the bar is the one announcement).
              ? <div className="p-5 text-xs text-text-secondary" data-testid="hydration-unknown">
                  {HYDRATION_STALLED_TEXT}{" "}
                  <button type="button" onClick={reloadPage} title={RELOAD_TITLE} className="underline text-accent-blue">Reload</button>
                </div>
              : <HydrationSkeleton />)
            : mountArtifactPanel ? null
            : connected && activeSessions.length > 0 && agentRecentlyActive
              // C2 — a LIVE session with no artifacts yet is the opening beat
              // of every pairing session; pre-C2 it showed IdleHome (a
              // retrospective ledger browser) — misdirection during the first
              // wait. "Drafting" requires a RECENT heartbeat (review catch:
              // /api/active-sessions retains unregistered sessions, so the
              // list alone would claim "Claude is working" forever after it
              // exited — the same unfalsifiable claim C2 removed from the
              // TurnIndicator).
              ? <div className="p-5"><WaitingForClaude variant="drafting" /></div>
              : connected
                ? <div className="p-5"><WaitingForClaude /></div>
                : <IdleHome />}
        </ErrorBoundary>
      </main>

      {/* Free-form message to agent. C2 — also shown during the live
          pre-first-artifact wait: that's exactly when a nudge matters, and it
          was the one moment you couldn't send one. Requires a BOUND sessionId
          (review catch: an unbound tab's message routes to the daemon's
          default store — possibly a dead session — while the UI says Sent ✓). */}
      {/* H1 — the `hasArtifacts ||` arm BYPASSED the bound-session
          requirement the comment above claims: an unbound aggregate tab
          (>=2 sessions; C2 auto-bind skips that case) rendered the composer
          and a send landed in the daemon's default store — the OLDEST
          session, possibly dead — while flashing Sent. Bound tabs and the
          single-session auto-bind are unchanged; unbound-with-sessions gets
          an honest picker hint instead. */}
      {sessionId != null
        ? (hasArtifacts || (connected && activeSessions.length > 0)) && <MessageInput />
        : connected && activeSessions.length > 1 && (
            <div className="px-3 py-2 border-t border-border-default text-xs text-text-muted">
              {activeSessions.length} sessions active — pick one in the session bar to message its agent.
            </div>
          )}

      {/* H1 — past-sessions browser (replay's front door for connected tabs). */}
      {showSessions && <SessionBrowserModal onClose={() => setShowSessions(false)} />}

      {/* #138 — project-wide decisions view (read-only, all sessions). */}
      {showDecisions && <ProjectDecisionsModal onClose={() => setShowDecisions(false)} />}
      {showFeatures && <FeaturesModal onClose={() => setShowFeatures(false)} />}
      {bankOpen && <ContextBankView onClose={() => setBankOpen(false)} />}

      {/* Command palette */}
      {showPalette && <CommandPalette onClose={() => setShowPalette(false)} />}

      {/* Settings sheet */}
      {showSettings && <SettingsSheet onClose={() => setShowSettings(false)} />}

      {/* Keyboard shortcut help overlay */}
      {showHelp && <KeyboardShortcutHelp onClose={() => setShowHelp(false)} />}

      {/* Ledger drawer — the cross-project Philosophy Ledger, read-only */}
      {showTaste && (
        <LedgerDrawer
          initialTab={tasteOpts.initialTab}
          highlightConcept={tasteOpts.highlightConcept}
          onClose={closeTaste}
        />
      )}
      {showConversation && (
        <ConversationRail filter={conversationFilter} onFilterChange={setConversationFilter} onClose={() => setShowConversation(false)} />
      )}

      {/* U3 — themed "ask the agent about this artifact" composer (q shortcut) */}
      {askArtifact && (
        <QuickAskModal
          artifactTitle={askArtifact.title}
          onSubmit={(q) =>
            useArtifactStore.getState().submitComment(askArtifact.id, q, undefined, { intent: "question" })
          }
          onClose={() => setAskArtifact(null)}
        />
      )}

      {/* Ephemeral toast stack — pre-flight blocks, etc. */}
      <ReloadConfirmDialog />
      <ToastLayer />
      {/* #470 — the one "Allow this proposal once" dialog. */}
      <AllowOnceDialogHost />

      {/* Q2 — one-time cross-project opt-in, offered immediately after the
          first "Reject & remember" in this project (and never again). Renders
          null unless that moment has just happened. */}
      <CrossProjectCard />
    </div>
  );
}

export default App;


/** C5 — lightweight placeholder while the first WS `connected` payload loads.
 *  Prevents a mid-session refresh from flashing the ledger/onboarding surfaces
 *  before snapping to the artifact panel. */
function HydrationSkeleton() {
  return (
    <div className="p-5 space-y-3 animate-pulse" role="status" aria-label="Loading session">
      <div className="h-4 w-48 rounded bg-surface-elevated" />
      <div className="h-24 rounded bg-surface-elevated" />
      <div className="h-24 rounded bg-surface-elevated/70" />
      <div className="h-24 rounded bg-surface-elevated/40" />
    </div>
  );
}

/**
 * D8 (H4) — escalating disconnect banner. Under 60s: a blip, keep calm.
 * Past 60s: the daemon is probably down — say so and hand over the doctor
 * command (the daemon-reliability rule: surface failures loudly, give a
 * recovery command).
 */
function DisconnectBanner() {
  const disconnectedSince = useConnectionStore((s) => s.disconnectedSince);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(t);
  }, []);
  const outageMs = disconnectedSince ? now - disconnectedSince : 0;
  const prolonged = outageMs >= 60_000;
  // #465 N3 — say it is THIS TAB that lost the daemon, never Claude.
  return (
    <div className="px-3 py-1.5 bg-accent-red-dim/30 border-b border-accent-red/15 text-center" role="status">
      {prolonged ? (
        <span className="text-2xs text-accent-red">
          This tab has been offline for {outageMinutes(outageMs)} min — the deepPairing daemon may be down. Run{" "}
          <code className="bg-surface-elevated px-1 py-0.5 rounded">node packages/mcp-server/dist/cli/init.js doctor --fix</code> in the project, then reload.
        </span>
      ) : (
        <span className="text-2xs text-accent-red">
          This tab lost its connection to the deepPairing daemon — reconnecting…
        </span>
      )}
    </div>
  );
}
