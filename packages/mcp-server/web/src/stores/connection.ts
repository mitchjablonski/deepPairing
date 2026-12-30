import { create } from "zustand";
import { isStandaloneState } from "../lib/standaloneState";
import { createAdapter, type ConnectionAdapter } from "../lib/connection-adapter";
import { apiGet, sessionHeaders, apiBase } from "../lib/api";
import { vscodeWebviewDaemonHost } from "../lib/daemonOrigin";
import { webviewWriteState } from "../lib/webviewAuth";
import { selectDefaultSession } from "../lib/selectDefaultSession";
import { useHookStatusStore } from "./hookStatus";
import { useToastStore } from "./toast";
import { isDraftAwaitingReview } from "../lib/pending";
import { pushDaemonRestartToast, pushStaleDaemonToast } from "../lib/daemon-restart";
import { reloadIfChunkFailedOffline } from "../lib/chunk-error";
import { AGENT_ACTIVE_WINDOW_MS } from "../lib/agentActivity";
import type { Artifact, Comment, Request } from "@deeppairing/shared";
import { artifactThreadScope, isDemoSessionId } from "@deeppairing/shared";
import { useReplayStore } from "./replay";
import { useArtifactStore } from "./artifact";
import { sessionVisits } from "../lib/session-visits";
import { askToNotifyOnFirstAction } from "../lib/askToNotify";
import {
  beginSessionTransition,
  captureSessionTransition,
  isCurrentSessionTransition,
  type SessionTransitionToken,
} from "../lib/session-transition";

type ArtifactStoreState = ReturnType<(typeof import("./artifact"))["useArtifactStore"]["getState"]>;
interface RecoverySnapshot {
  sessionId: string;
  artifacts: Artifact[];
  comments: Comment[];
  requests: Request[];
  decisions: Array<{
    decisionId: string;
    acknowledged?: boolean;
    response?: { optionId?: string; reasoning?: string };
    resolvedAt?: string;
  }>;
}

/** Send a notification when the tab is unfocused, if you've allowed them.
 *
 *  #430 PR 1e review — deliberately NO `tag`, for decisions especially. Under
 *  the Notifications spec, a notification that REPLACES another with the same
 *  tag is shown SILENTLY (no sound, no banner) unless `renotify: true` — and
 *  `renotify` is Chrome-only (Firefox and Safari ignore it). A shared tag would
 *  therefore make a second decision, minutes later, silently overwrite the
 *  first one still in the notification centre: the exact "decision raises no
 *  alert" bug PR 1e fixes. Each alert stays its own notification. */
function notifyIfUnfocused(title: string, body: string) {
  if (typeof Notification === "undefined") return;
  if (document.hasFocus()) return;

  if (Notification.permission === "granted") {
    new Notification(title, { body, icon: "/favicon.ico" });
  }
}

interface ActiveSession {
  sessionId: string;
  title: string;
  label?: string;
  project: string;
  artifactCount: number;
  /** Present only when this session's daemon has an unsaved comment change. */
  commentsUnsaved?: true;
  /** D8 (M8) — wrapper still registered on the daemon. Optional: old daemons omit it. */
  live?: boolean;
  /** #460 — monotonic per-session change counter (status changes + comments
   *  too). Optional: old daemons omit it and MultiAgentSync falls back to
   *  `artifactCount` as the change signal. */
  revision?: number;
  /** #464 review — random per daemon process; the counter restarts on a daemon
   *  restart, so the change signal is (epoch, revision). */
  revisionEpoch?: string;
  /** #711 — present only for a standalone review of this daemon's project
   *  ("open" or "closing"; an ended review leaves the catalog). Drives the
   *  End review control. Old daemons omit it. */
  reviewState?: "open" | "closing";
  /** Present only while more than one connection recently used this session. */
  sharedConnections?: true;
}

/**
 * #711 — a standalone review the daemon still holds but whose End marker
 * (`review-ended.json`) can't be verified. The catalog moves it out of
 * `sessions` (it is never attachable: the exact lookup answers 409
 * `session_marker_invalid`), so without this list it silently vanished from
 * the session bar. It is shown as a read-only entry that opens history.
 */
export interface UnverifiedSession {
  sessionId: string;
  code: string;
}

/** The catalog's `unverifiedSessions`, keeping only well-formed rows. Absent
 *  (old daemons, or nothing damaged) reads as an empty list. */
function parseUnverifiedSessions(raw: unknown): UnverifiedSession[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((row: unknown) => {
    if (row === null || typeof row !== "object") return [];
    const { sessionId, code } = row as { sessionId?: unknown; code?: unknown };
    if (typeof sessionId !== "string" || sessionId.length === 0) return [];
    return [{ sessionId, code: typeof code === "string" ? code : "session_marker_invalid" }];
  });
}

interface SwitchSessionOptions {
  /** Keep the current artifact frame until connected.state replaces it. */
  preserveStateUntilConnected?: boolean;
}

interface ConnectionState {
  connected: boolean;
  /**
   * #430 PR 2 review — the failure states the Next-up bar prefixes (design
   * §4.3 rule 1). Until now they existed only as toasts. Each is set where its
   * toast fires and cleared on the next successful connect.
   *   - staleDaemon: this tab is bound to a replaced daemon (WS mismatch here,
   *     REST project_hash_mismatch in stores/artifact.ts);
   *   - snapshotUnavailable: the daemon refused the initial snapshot;
   *   - sessionConflict: the daemon refused with session_review_conflict.
   */
  staleDaemon: boolean;
  snapshotUnavailable: boolean;
  sessionConflict: boolean;
  /**
   * #711 gate 4 — this tab's standalone review has ended (or its End marker
   * cannot be verified, `code: "session_marker_invalid"`). Set from the
   * daemon's `review_ended` frame — pushed when End completes, or sent on
   * connect after End. Confirmed End stays with this binding across reconnects. A
   * repairable invalid marker is checked anew on each connect. The daemon
   * independently refuses writes while the review is closed or unverifiable.
   */
  reviewEnded: { endedAt?: string; code: "session_ended" | "session_marker_invalid" } | null;
  /** D8 (H4) — epoch ms of the FIRST disconnect of the current outage; null while connected. */
  disconnectedSince: number | null;
  sessionId: string | null;
  projectRoot: string | null;
  /**
   * AA4 — short deterministic identity for projectRoot, advertised by the
   * daemon on /api/daemon-info + the WS `connected` event. sessionHeaders()
   * (lib/api.ts) sends it as `X-Project-Hash` on every mutation; the
   * daemon 403s with project_hash_mismatch if its own hash differs.
   * Closes the stale-tab-after-port-recycling write hole.
   */
  projectHash: string | null;
  autonomyLevel: "supervised" | "balanced" | "autonomous";
  adapter: ConnectionAdapter | null;
  activeSessions: ActiveSession[];
  /** #711 — standalone reviews whose End marker can't be verified. Never
   *  live-selectable; the session bar offers their read-only history. */
  unverifiedSessions: UnverifiedSession[];
  /** U4 — daemon process identity. A different value across reconnects
   *  means the daemon restarted; we re-hydrate from the new instance and
   *  toast the user so they know any in-flight optimistic updates may
   *  have been lost. */
  daemonStartedAt: string | null;
  /** B2 — ms timestamp of the last `agent_activity` heartbeat (the daemon
   *  broadcasts one, throttled, on every internal API call the agent's
   *  wrapper makes). Honest liveness — unlike artifact timestamps, it keeps
   *  ticking during a long edit run between tool calls. */
  agentActivityAt: number | null;
  /** B2 — start of the current activity streak (a gap >60s starts a new
   *  one). Drives the "Agent working · Nm" elapsed label. */
  agentActiveSince: number | null;
  /** C5 — true once the first `connected` payload has been processed: we KNOW
   *  whether this daemon has sessions/artifacts. Until then App shows a
   *  skeleton instead of flashing IdleHome/WaitingForClaude on every refresh
   *  (the app impersonating its own cold start). */
  hydrated: boolean;
  /**
   * #487 review (Sol P2) — WHICH binding (session @ project) the `hydrated`
   * evidence belongs to when a frame is deliberately retained during a switch.
   * A reset or explicit teardown retires that evidence; ordinary socket drops
   * keep it. null = no binding recorded
   * (nothing in this file writes hydrated:true without one).
   */
  hydratedBinding: string | null;

  connect: (sessionId?: string) => void;
  disconnect: () => void;
  switchSession: (sessionId: string, options?: SwitchSessionOptions) => void;
  /** Poll the current daemon's session list. Returns whether the fetch
   *  SUCCEEDED (Bug A — the foreign-owner guard awaits this to confirm a
   *  suspected-foreign session isn't just lagging the 10s poll; a `false`
   *  means the fetch failed and the caller must NOT treat staleness as
   *  authoritative). Fire-and-forget callers (the 10s poll) ignore it. */
  refreshSessions: () => Promise<boolean>;
  /** MP1 — repoint the whole SPA at another project's daemon (host:port). */
  switchProject: (host: string, projectHash: string) => Promise<void>;
}


/** #487 review — the session @ project a snapshot was applied for. */
export function bindingKey(s: { sessionId: string | null; projectRoot: string | null }): string {
  return `${s.sessionId ?? ""}@${s.projectRoot ?? ""}`;
}
/** #487 review — `hydrated`, but only as evidence for the CURRENT binding. An
 *  ordinary same-binding reconnect keeps it; a switch to another session or
 *  project does not inherit it. */
export function selectHydratedForBinding(s: { hydrated: boolean; hydratedBinding: string | null; sessionId: string | null; projectRoot: string | null }): boolean {
  return s.hydrated && (s.hydratedBinding === null || s.hydratedBinding === bindingKey(s));
}
export const useConnectionStore = create<ConnectionState>((set, get) => {
  // Expose on window so artifact store can read sessionId without circular import
  const storeRef = { getState: () => get() };
  if (typeof window !== "undefined") (window as any).__dpConnectionStore = storeRef;

  // Q5: last time we surfaced a "feedback received" signal. Debounces the
  // toast during comment bursts so the user who comments on five findings
  // in quick succession sees ONE pair-tempo pip, not five.
  let lastFeedbackToastAt = 0;
  const FEEDBACK_TOAST_DEBOUNCE_MS = 8000;

  // #339 — asynchronous message handling must never outlive the connection or
  // selected-session identity it was created for. Separate monotonic counters
  // are intentional: A -> B -> A is still a different session generation.
  let connectionGeneration = 0;
  let sessionGeneration = 0;
  let snapshotGeneration = 0;
  let catalogGeneration = 0;
  let catalogRequest = 0;
  let appliedCatalogRequest = 0;
  let pendingRecovery: {
    connection: number;
    session: number;
    transition: SessionTransitionToken;
    sessionId: string;
    messages: any[];
    controller: AbortController;
    timeout?: ReturnType<typeof setTimeout>;
    unsubscribe: () => void;
  } | null = null;
  const RECOVERY_TIMEOUT_MS = 10_000;
  const recoveryMutationTypes = new Set([
    "artifact_created", "artifact_updated", "plan_progress_updated",
    "changeset_review_updated", "artifact_content_updated", "comment_added",
    "comment_updated", "request_added", "request_served", "artifact_renamed",
    "decision_resolved", "decisions_acknowledged",
  ]);

  const isCurrent = (connection: number, session: number) =>
    connection === connectionGeneration && session === sessionGeneration;

  let commentSaveToastId: string | null = null;
  const updateCommentSaveWarning = (unsaved: boolean) => {
    const toasts = useToastStore.getState();
    if (unsaved) {
      if (toasts.toasts.some((toast) => toast.id === commentSaveToastId)) return;
      commentSaveToastId = toasts.push({
        kind: "error",
        title: "Some comment changes haven’t been saved.",
        body: "Copy any new comments before restarting deepPairing.",
        ttl: 0,
      });
    } else if (!unsaved && commentSaveToastId !== null) {
      toasts.dismiss(commentSaveToastId);
      commentSaveToastId = null;
    }
  };

  useReplayStore.subscribe((state, previous) => {
    if (state.active && !previous.active) updateCommentSaveWarning(false);
  });

  const hydrateArtifactState = (store: ArtifactStoreState, state: RecoverySnapshot) => {
    const visit = isDemoSessionId(state.sessionId) ? null : sessionVisits.plan({
      projectRoot: get().projectRoot, sessionId: state.sessionId,
      currentSelection: useArtifactStore.getState().selectedArtifactId,
      reentry: useReplayStore.getState().exiting,
    });
    const beforeInstall = useArtifactStore.getState();
    const pendingOpen = beforeInstall.pendingOpen;
    const retainOpen = pendingOpen && !useReplayStore.getState().active && !pendingOpen.replay &&
      useReplayStore.getState().cursor === pendingOpen.cursor && beforeInstall.selectedArtifactId === pendingOpen.id &&
      beforeInstall.navigationEpoch === pendingOpen.epoch && JSON.stringify(beforeInstall.filterBinding) === pendingOpen.binding;
    useArtifactStore.setState({ installingSnapshot: true });
    store.reset();
    const artifacts = state.artifacts ?? [];
    useArtifactStore.setState({ threadScope: artifactThreadScope(artifacts, state.sessionId) });
    for (const artifact of artifacts) store.addArtifact(artifact);
    const provisionalSelectionId = useArtifactStore.getState().selectedArtifactId;
    for (const comment of state.comments ?? []) store.addComment(comment);
    store.setRequests?.(state.requests ?? []);
    const decisions = state.decisions ?? [];
    const ackedIds = decisions
      .filter((d) => d.acknowledged && d.decisionId)
      .map((d) => d.decisionId);
    if (ackedIds.length > 0) store.markDecisionsAcknowledged(ackedIds);
    for (const d of decisions) {
      if (d?.decisionId && d?.response?.optionId) {
        store.recordResolvedDecision(d.decisionId, {
          optionId: d.response.optionId,
          reasoning: d.response.reasoning,
          resolvedAt: d.resolvedAt,
        });
      }
    }
    // This entire batch is synchronous: no human event can interleave. Keep
    // addArtifact's existing insertion/unread behavior, but replace its implicit
    // first-arrival selection only when no valid persisted intent was restored.
    const restored = visit
      ? store.restoreSelection({ savedId: visit.selection, pendingOnly: visit.reentry })
      : store.restoreSelection();
    if (!restored) store.selectDefaultOnHydration(provisionalSelectionId);
    // Preserve only an actual explicit current Open, never a provisional pane.
    if (retainOpen) useArtifactStore.setState({ selectedArtifactId: pendingOpen.id });
    if (visit) {
      const current = useArtifactStore.getState();
      const unread = sessionVisits.commit(visit, current.artifacts, current.selectedArtifactId);
      if (unread) useArtifactStore.setState({ unreadIds: sessionVisits.mergeUnread(current.unreadIds, current.artifacts, unread) });
      // A valid legacy choice seeds selection, never an observation boundary.
      if (restored && visit.selection === undefined) {
        sessionVisits.select(current.selectedArtifactId, current.artifacts.find((a) => a.id === current.selectedArtifactId)?.sessionId);
      }
    } else sessionVisits.suspend(); // successfully installed demo snapshot only
    useArtifactStore.setState({ installingSnapshot: false });
    useArtifactStore.getState().fulfillPendingOpen();
    useArtifactStore.getState().reconcileAgentScope();
  };

  // #339 — the transport snapshot contract. Every door that REPLACES the
  // artifact store with a session snapshot — the ordinary stateful `connected`
  // frame, the replay-exit `connected` frame and the `daemon_resumed` HTTP
  // refetch — accepts only a COMPLETE snapshot: the bound session's id plus all
  // four collections that hydrateArtifactState installs (the daemon's
  // FileStore.getFullState always emits them, and the web bundle ships inside
  // the daemon that serves it, so a shorter frame is a truncated or malformed
  // one, never an older daemon). An incomplete frame is refused as a whole:
  // the current same-session frame stays on screen instead of being replaced
  // by a partial one. Stateless `connected` frames (no `state`, e.g. the
  // daemon's global-client greeting) are not snapshots and never reach this
  // check. The VS Code webview adapter (#345, separately owned) forwards no
  // state today, so it rides the stateless path; when it does forward one,
  // that snapshot must satisfy this same predicate to replace the frame.
  const isCompleteRecoverySnapshot = (value: unknown, sessionId: string): value is RecoverySnapshot => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
    const state = value as Record<string, unknown>;
    return state.sessionId === sessionId &&
      Array.isArray(state.artifacts) && Array.isArray(state.comments) &&
      Array.isArray(state.requests) && Array.isArray(state.decisions);
  };

  // #339 — a refused snapshot must not be silent (the pre-fix failure mode was
  // a blank panel with no explanation). One toast per burst: a flapping daemon
  // re-sends its greeting on every reconnect, and eight identical toasts would
  // be N1's flood. Same window as FEEDBACK_TOAST_DEBOUNCE_MS.
  let lastIncompleteSnapshotToastAt = 0;
  const reportIncompleteSnapshot = (connection: number, session: number) => {
    const now = Date.now();
    if (now - lastIncompleteSnapshotToastAt < FEEDBACK_TOAST_DEBOUNCE_MS) return;
    lastIncompleteSnapshotToastAt = now;
    void import("./toast").then(({ useToastStore }) => {
      if (!isCurrent(connection, session)) return;
      useToastStore.getState().push({
        kind: "error",
        title: "Session snapshot was incomplete — keeping the current view",
        body: "The daemon sent a partial session state, so nothing on screen was replaced. Reload the page if this view looks stale.",
        ttl: 8000,
      });
    });
  };

  const cancelPendingRecovery = () => {
    const recovery = pendingRecovery;
    if (!recovery) return;
    pendingRecovery = null;
    if (recovery.timeout !== undefined) clearTimeout(recovery.timeout);
    recovery.unsubscribe();
    recovery.controller.abort();
  };

  const drainRecoveryMessages = (recovery: NonNullable<typeof pendingRecovery>) => {
    if (
      !isCurrent(recovery.connection, recovery.session) ||
      !isCurrentSessionTransition(recovery.transition) ||
      get().sessionId !== recovery.sessionId
    ) return;
    for (const message of recovery.messages.splice(0)) {
      handleMessage(message, recovery.connection, recovery.transition);
    }
  };

  // B2 — draft-notification dedupe + burst suppression. Dedupe is by ARTIFACT
  // ID (not event type): in daemon mode the MCP-side broadcast is a no-op, so
  // decision_request/plan_review_request never reach the browser and drafts
  // arrive only as artifact_created — but in standalone/test wiring BOTH can
  // fire for the same artifact, and the id-set collapses them. The 5s burst
  // window keeps an agent presenting several artifacts back-to-back (or a
  // supersede re-broadcast) from firing N OS notifications — the tab-title
  // badge carries the true count.
  //
  // #430 PR 1e (docs/design/attention-hierarchy.md §2.8) — the burst window was
  // type-blind, so a DECISION arriving right after a finding got no alert at
  // all: the one draft that blocks the agent was the one you didn't hear
  // about. Decisions bypass the burst window (still deduped by id) and don't
  // restart it, so the drafts around them are throttled exactly as before.
  const notifiedArtifactIds = new Set<string>();
  let lastDraftNotifyAt = 0;
  const notifyDraft = (artifactId: string | undefined, body: string, opts?: { decision?: boolean }) => {
    if (artifactId) {
      if (notifiedArtifactIds.has(artifactId)) return;
      notifiedArtifactIds.add(artifactId);
    }
    if (!opts?.decision) {
      const now = Date.now();
      if (now - lastDraftNotifyAt < 5_000) return;
      lastDraftNotifyAt = now;
    }
    notifyIfUnfocused("deepPairing — your turn", body);
  };

  // #168 — hero-toast dedupe. The demo (and a sleep/blip reconnect on any
  // session) can re-deliver a preflight_blocked a client already saw: the
  // daemon stashes the demo's block and REPLAYS it on connect (`replayed:true`),
  // and the toast store has no dedupe of its own — so a reconnect would fire the
  // hero toast a second time. Track seen block identities and skip the toast for
  // an already-seen block; the event data itself is still processed (idempotent).
  // KEY: an explicit event id if one ever exists, else a content composite
  // (source + concept + proposal + via + rejectedAt). This is the key #195's
  // PreflightBlockLog should reuse so a replayed event doesn't double-append.
  const seenPreflightBlockKeys = new Set<string>();
  interface BlockEventLike {
    id?: string; blockId?: string; source?: string;
    match?: { concept?: string; proposal?: string; via?: string; rejectedAt?: string; blockId?: string };
  }
  const preflightBlockKey = (d: BlockEventLike): string => {
    const explicit = d.id ?? d.blockId ?? d.match?.blockId;
    if (explicit) return `id:${explicit}`;
    const m = d.match ?? {};
    return [d.source ?? "session", m.concept ?? "", m.proposal ?? "", m.via ?? "", m.rejectedAt ?? ""].join("|");
  };

  function handleMessage(
    data: any,
    messageConnection = connectionGeneration,
    recoveryTransition?: SessionTransitionToken,
  ) {
    const inboundSid = data.type === "connected" ? data.state?.sessionId : undefined;
    const currentSid = get().sessionId;
    const reviewEndedAtReceipt = get().reviewEnded;
    const isNewDaemon =
      data.type === "connected" &&
      get().daemonStartedAt != null &&
      data.daemonStartedAt != null &&
      get().daemonStartedAt !== data.daemonStartedAt;
    // A late `connected(A)` from before switchSession(B) is obsolete even if
    // its dynamic-import callback has not started yet. A genuinely new daemon
    // is the exception: its advertised session is authoritative (AA4).
    if (
      typeof inboundSid === "string" &&
      currentSid != null &&
      inboundSid !== currentSid &&
      !isNewDaemon
    ) return;
    // #760 review P3-1 — a session-bound socket only ever receives frames
    // stamped with ITS session id (broadcast/broadcastAll/sendHookGate all
    // stamp the recipient's binding). So once this tab is bound, any other
    // string sessionId is a late frame from the socket a switch is replacing
    // (switchSession publishes the new id before the adapter swaps sockets).
    // `connected` keeps its own new-daemon rule above; unbound tabs
    // (project stream, sessionId null) are unaffected.
    if (
      data.type !== "connected" &&
      typeof data.sessionId === "string" &&
      currentSid != null &&
      data.sessionId !== currentSid
    ) return;
    if (typeof inboundSid === "string" && inboundSid !== currentSid) {
      sessionGeneration++;
    }
    const messageSession = sessionGeneration;
    if (
      pendingRecovery &&
      pendingRecovery.connection === messageConnection &&
      pendingRecovery.session === messageSession &&
      isCurrentSessionTransition(pendingRecovery.transition) &&
      recoveryMutationTypes.has(data.type)
    ) {
      pendingRecovery.messages.push(data);
      return;
    }
    // #711 gate 4 — End is session state, not an artifact mutation: apply it
    // synchronously, and only for the session this tab is bound to.
    if (data.type === "review_ended") {
      if (typeof data.sessionId === "string" && data.sessionId === get().sessionId) {
        set({
          reviewEnded: {
            ...(typeof data.endedAt === "string" ? { endedAt: data.endedAt } : {}),
            code: data.code === "session_marker_invalid" ? "session_marker_invalid" : "session_ended",
          },
        });
      }
      return;
    }
    // Import artifact store lazily to avoid circular deps
    import("./artifact").then(({ useArtifactStore, snapshotRollbacks, restoreRollbacks }) => {
      if (!isCurrent(messageConnection, messageSession)) return;
      if (recoveryTransition && !isCurrentSessionTransition(recoveryTransition)) return;
      // Replay can begin while the artifact-store import is pending. Its
      // historical frame remains protected until live hydration completes.
      if (recoveryMutationTypes.has(data.type) && useReplayStore.getState().active) return;
      const store = useArtifactStore.getState();

      switch (data.type) {
        case "connected": {
          // #501 review (Astra P2) — a (re)connect may have missed receipt
          // broadcasts; re-read the durable gate log. Only once it has loaded
          // before: the first load belongs to the log itself.
          void import("./preflightBlocks").then(({ usePreflightBlockStore }) => {
            if (!isCurrent(messageConnection, messageSession)) return;
            if (usePreflightBlockStore.getState().loaded) void usePreflightBlockStore.getState().load();
          });
          const supersededRecovery = pendingRecovery;
          const connectedSnapshot = ++snapshotGeneration;
          cancelPendingRecovery();
          // U4 — daemon-restart detection. If we've connected before, compare
          // the daemon's startedAt against what we stored. A different value
          // means a NEW daemon process took over the port; in-flight UI state
          // (optimistic mutations the prior daemon never flushed) is now
          // unreachable, and we need to fully rehydrate from the new daemon's
          // store. The toast tells the user so they know to retry anything
          // they thought they'd done in the last few seconds.
          const previousStartedAt = get().daemonStartedAt;
          const previousSessionId = get().sessionId;
          const newStartedAt: string | null = data.daemonStartedAt ?? null;
          const daemonRestarted =
            previousStartedAt != null &&
            newStartedAt != null &&
            previousStartedAt !== newStartedAt;

          // AA4 — when the daemon process changed, the OLD sessionId is
          // meaningless to the new daemon. Pre-AA4 we kept it cached in
          // the store; sessionHeaders() then sent the stale id on the
          // next mutation. Now: drop the cached sid on a detected
          // restart and let the daemon's new state.sessionId (if any)
          // become authoritative. Belt-and-suspenders alongside the
          // X-Project-Hash check on the daemon side.
          const connectedSid = data.state?.sessionId ?? null;
          const sessionId = daemonRestarted
            ? connectedSid // discard stale local sid; trust the new daemon
            : (connectedSid ?? get().sessionId);

          const previousProjectRoot = get().projectRoot;
          const previousProjectHash = get().projectHash;
          const projectChanged =
            (previousProjectRoot !== null && typeof data.projectRoot === "string" && previousProjectRoot !== data.projectRoot) ||
            (previousProjectHash !== null && typeof data.projectHash === "string" && previousProjectHash !== data.projectHash);
          // The End frame can arrive while the snapshot import is pending.
          // Drop old project evidence without clearing a fresh frame for this socket.
          const clearReviewEnded = sessionId !== previousSessionId ||
            (projectChanged && get().reviewEnded === reviewEndedAtReceipt);
          if (sessionId !== previousSessionId || projectChanged) updateCommentSaveWarning(false);
          const catalogSourceChanged = projectChanged || daemonRestarted;
          if (catalogSourceChanged) catalogGeneration++;
          set({
            sessionId,
            ...(catalogSourceChanged ? {
              activeSessions: get().activeSessions.map(({ commentsUnsaved: _oldWarning, ...session }) => session),
            } : {}),
            ...(clearReviewEnded ? { reviewEnded: null } : {}),
            projectRoot: data.projectRoot ?? null,
            // AA4 — capture the daemon's projectHash so api.ts can echo
            // it on every mutation as X-Project-Hash.
            projectHash: data.projectHash ?? null,
            autonomyLevel: data.state?.autonomyLevel ?? "supervised",
            daemonStartedAt: newStartedAt,
          });

          // HH1 — close the GG2 regression. The first WS upgrade
          // happened BEFORE projectHash was known, so the URL was
          // built without it and the daemon accepted on back-compat.
          // Now that the hash has arrived, ask the adapter to rebuild
          // its URL with the hash appended and reconnect — the next
          // upgrade carries the gate parameter the daemon expects.
          // Idempotent: refreshUrl is a no-op when the URL hasn't
          // changed, so this doesn't flap on subsequent connected
          // events that carry the same hash.
          const adapter = get().adapter;
          if (adapter?.refreshUrl) adapter.refreshUrl();

          // #760 review P3-2 — VS Code webview only. A project-stream
          // `connected` (no snapshot) with no bound session means the
          // bootstrap could not bind (e.g. its first read failed against a
          // stale daemon.json). Bind now with the bootstrap's own default
          // rule; switchSession re-sends dp:ready and the bridge replays the
          // chosen session's snapshot. Browser tabs keep their behaviour.
          if (
            !data.state &&
            Array.isArray(data.sessions) &&
            get().sessionId == null &&
            vscodeWebviewDaemonHost() !== null
          ) {
            void get().refreshSessions().then(() => {
              if (get().adapter !== adapter || get().sessionId != null) return;
              const chosen = selectDefaultSession(get().activeSessions);
              if (chosen) get().switchSession(chosen.sessionId);
            });
          }

          // A reconnect while browsing history must not replace the historical
          // frame. During replay exit, however, this is the awaited live state.
          const replay = useReplayStore.getState();
          if (data.state && (!replay.active || replay.exiting)) {
            if (connectedSnapshot !== snapshotGeneration) return;
            // #339 — one contract for both the ordinary and the replay-exit
            // hydration: only a complete snapshot for the bound session may
            // replace the frame (see isCompleteRecoverySnapshot). Pre-fix the
            // ordinary branch hydrated from ANY `state` object, so a truncated
            // frame such as `{sessionId, artifacts: []}` emptied the store AND
            // discarded the recovery buffer it had just superseded.
            const completeSnapshot =
              typeof connectedSid === "string" &&
              get().sessionId === connectedSid &&
              isCompleteRecoverySnapshot(data.state, connectedSid);
            let applied = false;
            if (completeSnapshot) {
              const previousArtifactState = useArtifactStore.getState();
              const previousRollbacks = snapshotRollbacks();
              try {
                hydrateArtifactState(store, data.state);
                applied = true;
                if (replay.exiting) useReplayStore.getState().completeExit();
              } catch {
                // A malformed nested entry can still throw after the reset.
                // Restore the previous frame (during replay exit: the historical
                // one, under its write lock — the bounded exit timeout surfaces
                // the retry path). #424 review — and the rollback chains its
                // optimistic values still need.
                useArtifactStore.setState(previousArtifactState);
                restoreRollbacks(previousRollbacks);
              }
            }
            if (applied) {
              // A complete snapshot is authoritative: it already contains
              // everything the superseded recovery had buffered.
              set({ hydrated: true, hydratedBinding: bindingKey(get()) });
              if (typeof data.commentsUnsaved === "boolean" && isCurrent(messageConnection, messageSession)) {
                updateCommentSaveWarning(data.commentsUnsaved);
              }
              // #712 — acknowledge only the exact snapshot we actually applied.
              // Old daemons omit this nonce; replay/refused/stale frames never
              // reach here. HTTP keeps the WebSocket receive-only.
              // #765 — a read-only VS Code view (no credential: remote,
              // untrusted, no daemon...) would only collect a 401; skip it.
              if (typeof data.companionPresenceNonce === "string" &&
                  webviewWriteState().kind !== "unavailable" &&
                  isCurrent(messageConnection, messageSession) && get().connected &&
                  get().sessionId === connectedSid) {
                void fetch(`${apiBase()}/api/companion-presence/${encodeURIComponent(connectedSid)}/hydrated`, {
                  method: "POST", headers: sessionHeaders(connectedSid),
                  body: JSON.stringify({ nonce: data.companionPresenceNonce }),
                }).catch(() => {});
              }
            } else if (previousSessionId !== get().sessionId) {
              // A NEW daemon (AA4) advertised a different session and its
              // snapshot was refused: the old frame belongs to a session this
              // tab is no longer bound to, so keeping it would be the mixed-
              // frame lie, and there is no valid state for the new session
              // yet. The buffer (if any) was for the old session; drain is a
              // guarded no-op there.
              store.reset();
              reportIncompleteSnapshot(messageConnection, messageSession);
            } else {
              // Refused (incomplete) or failed (malformed nested entry)
              // replacement for the SAME session: the valid frame stays, and
              // the same-session events buffered behind the superseded
              // recovery are still valid against it — apply them instead of
              // dropping them with the snapshot that never landed. `hydrated`
              // is left as it was: a refused first frame keeps the skeleton
              // rather than impersonating an empty session. Replay exit keeps
              // its own bounded failure signal, so no toast there.
              if (supersededRecovery) drainRecoveryMessages(supersededRecovery);
              if (!replay.exiting) reportIncompleteSnapshot(messageConnection, messageSession);
            }
          } else if (!data.state) {
            // A stateless reconnect (no snapshot on the wire) supersedes the
            // HTTP recovery request but not the same-session events buffered
            // behind it. We now KNOW this daemon's answer for the tab (no
            // session), so the skeleton can lift.
            if (supersededRecovery) drainRecoveryMessages(supersededRecovery);
            set({ hydrated: true, hydratedBinding: bindingKey(get()) });
          } else {
            // Replay is active and not exiting: the historical frame stays
            // under its write lock; the live snapshot is deliberately not
            // installed (exiting replay performs its own hydration).
            set({ hydrated: true, hydratedBinding: bindingKey(get()) });
          }

          if (daemonRestarted) {
            // #182 — a PERSISTENT, dismissible "reload to reconnect" toast, NOT
            // the old expiring info toast. A restart under an open tab leaves
            // this page running the pre-restart JS bundle with a now-stale
            // bearer token: the WS re-attached so reads + live broadcasts still
            // work, but every WRITE 401s until a hard reload re-mints the token
            // and reloads the bundle. Rehydrating above keeps reads honest;
            // this tells the human the one thing that actually fixes writes.
            // Deduped by newStartedAt (in pushDaemonRestartToast) so the
            // reconnect loop's retries and the 401-on-write identity check
            // never double-toast the same restart.
            pushDaemonRestartToast(newStartedAt);
          }
          break;
        }

        case "artifact_created":
          store.addArtifact(data.artifact);
          if (!isDemoSessionId(get().sessionId ?? "") && data.artifact?.sessionId === get().sessionId) {
            const current = useArtifactStore.getState();
            if (!current.sampleContent && sessionVisits.matches(get().sessionId, get().projectRoot)) {
              const unread = sessionVisits.observe(current.artifacts, current.selectedArtifactId);
              if (unread) useArtifactStore.setState({ unreadIds: sessionVisits.mergeUnread(current.unreadIds, current.artifacts, unread) });
            }
          }
          // B2 — the turn-handoff has to reach a BACKGROUNDED tab for EVERY
          // reviewable draft. Pre-B2 only decision_request/plan_review_request
          // notified — and in daemon mode (the only production wiring) the
          // MCP-side broadcast of those is a NO-OP, so in practice NOTHING
          // notified. artifact_created is the daemon-broadcast event every
          // draft flows through, so it's the one honest trigger; notifyDraft
          // dedupes by artifact id against the dedicated events below (which
          // still fire in standalone/test wiring).
          if (data.artifact && isDraftAwaitingReview(data.artifact)) {
            const label =
              {
                decision: "Decision needed",
                plan: "Plan ready for review",
                code_change: "Code change ready for review",
                spec: "Spec ready for review",
                research: "Findings ready for review",
                page: "Page ready for review",
              }[data.artifact.type as string] ?? "Ready for review";
            notifyDraft(data.artifact.id, `${label}: ${data.artifact.title ?? ""}`, {
              decision: data.artifact.type === "decision",
            });
          }
          break;

        case "decisions_acknowledged":
          // C2 — the agent consumed these resolutions (check_feedback ack).
          if (Array.isArray(data.decisionIds)) {
            store.markDecisionsAcknowledged(data.decisionIds);
          }
          break;

        case "agent_activity": {
          // B2 — throttled heartbeat from the daemon on every internal API
          // call the agent's wrapper makes. A gap >60s starts a new activity
          // streak (check_feedback polls ~30s, so a live agent pings at least
          // that often); agentActiveSince drives "Agent working · Nm".
          // #430 PR 1b/1e review — the streak gap IS the shared activity window,
          // so "Agent working · Nm" and the pill agree on "still working".
          const now = Date.now();
          const prev = get().agentActivityAt;
          set({
            agentActivityAt: now,
            agentActiveSince:
              prev !== null && now - prev < AGENT_ACTIVE_WINDOW_MS ? (get().agentActiveSince ?? now) : now,
          });
          break;
        }

        case "artifact_updated":
          store.updateArtifact(data.artifactId, data.status);
          break;

        case "plan_progress_updated":
          // D10 (H2) — full-artifact patch: step statuses live in content.
          useArtifactStore.getState().replaceArtifact(data.artifact);
          break;

        case "changeset_review_updated":
          // #171 — full-artifact patch: per-file review state lives in content
          // (same shape as plan progress).
          useArtifactStore.getState().replaceArtifact(data.artifact);
          break;

        case "artifact_content_updated":
          // G1 (#198c) — full-artifact patch (e.g. a withdrawn artifact's
          // content.retractReason). Same replace-in-place shape as above.
          useArtifactStore.getState().replaceArtifact(data.artifact);
          break;

        case "comment_added":
          store.addComment(data.comment);
          break;

        case "comment_updated":
          store.updateComment(data.comment);
          break;

        // G1 (#198b) — the request composer's live updates.
        case "request_added":
          if (data.request) {
            useArtifactStore.setState((s) => ({
              requests: s.requests.some((r) => r.id === data.request.id)
                ? s.requests.map((r) => (r.id === data.request.id ? data.request : r))
                : [...s.requests, data.request],
            }));
          }
          break;

        case "request_served":
          store.applyRequestServed?.(data.requestId, data.artifactId);
          break;

        case "artifact_renamed":
          // #424 review — through the authoritative path, so an in-flight local
          // rename's rollback can't revert another tab's broadcast title.
          // #686 P2d — with the server's new updatedAt (a skeleton plan's approve token).
          useArtifactStore.getState().applyArtifactRename(data.artifactId, data.title, typeof data.updatedAt === "string" ? data.updatedAt : undefined);
          break;

        // B2 — these only reach the browser in standalone/test wiring (the
        // daemon-mode MCP broadcast is a no-op); artifact_created above is the
        // production trigger. Routed through notifyDraft so the same artifact
        // can't notify twice when both events DO fire.
        case "decision_request":
          notifyDraft(
            data.artifactId,
            `Decision needed: ${data.context ?? "the agent needs you to choose an approach"}`,
            { decision: true },
          );
          break;

        case "plan_review_request":
          notifyDraft(data.artifactId, `Plan ready for review: ${data.title ?? "Implementation plan"}`);
          break;

        case "preference_changed":
          if (data.autonomyLevel) {
            set({ autonomyLevel: data.autonomyLevel });
          }
          // Q2 — the cross-project publish opt-in can now be flipped from two
          // surfaces (the Autonomy popover and the first-reject card) and from
          // another tab. Mirror it so no surface shows a stale On/Off.
          if (typeof data.globalLedgerPublish === "boolean") {
            const value = data.globalLedgerPublish;
            import("./crossProject").then(({ useCrossProjectStore }) => {
              if (!isCurrent(messageConnection, messageSession)) return;
              useCrossProjectStore.getState().hydratePublish(value);
            });
          }
          break;

        case "decision_resolved":
          if (data.artifactId) {
            store.updateArtifact(data.artifactId, "approved");
          }
          // Bug3 — a cross-tab resolve must reflect without a reload. The
          // broadcast carries decisionId + optionId (+ reasoning); record it
          // so a remounting DecisionCard opens resolved.
          if (data.decisionId && data.optionId) {
            store.recordResolvedDecision(data.decisionId, {
              optionId: data.optionId,
              reasoning: data.reasoning,
              resolvedAt: new Date().toISOString(),
            });
          }
          break;

        case "comment_save_status":
          if (typeof data.sessionId === "string" && data.sessionId === get().sessionId &&
              typeof data.unsaved === "boolean" && !useReplayStore.getState().active) {
            updateCommentSaveWarning(data.unsaved);
          }
          break;

        case "feedback_received": {
          // This acknowledges the comment entering the session. The agent's
          // liveness elsewhere says nothing about this comment's recipient.
          const now = Date.now();
          if (now - lastFeedbackToastAt < FEEDBACK_TOAST_DEBOUNCE_MS) break;
          lastFeedbackToastAt = now;
          const frameSessionId: unknown = data.sessionId;
          const recipientId = typeof frameSessionId === "string" ? frameSessionId : currentSid;
          const sessionLevel = data.artifactId === "__session__";

          import("./toast").then(({ useToastStore }) => {
            if (!isCurrent(messageConnection, messageSession)) return;
            const { sessionId, activeSessions, reviewEnded } = get();
            const standalone = isStandaloneState({
              sessionId: recipientId,
              activeSessions,
              reviewEnded: recipientId === sessionId ? reviewEnded : undefined,
            });
            // #817 — standalone feedback reads are artifact-scoped.
            const undeliverable = standalone && sessionLevel;
            const recipient = activeSessions.find((session) => session.sessionId === recipientId);
            const guidance = recipient?.live === true
              ? "The agent can read it on its next check."
              : recipient?.live === false
                ? "Resume this session to continue with the agent."
                : undefined;
            useToastStore.getState().push({
              kind: "info",
              title: undeliverable
                ? "Saved to message history"
                : standalone
                  ? "✓ Saved to this review"
                  : "Feedback added to this session",
              body: undeliverable
                ? "Use the artifact’s review controls to respond to the agent."
                : standalone ? undefined : guidance,
              ttl: 4000,
            });
          });
          break;
        }

        case "preflight_blocked": {
          // O2: the rejection-block hero toast. This is THE distinctive
          // deepPairing moment — the UI treats it as such.
          // #168 — dedupe: a replayed/reconnect re-delivery of a block already
          // seen must NOT re-fire the hero toast (or re-append the log). Skip
          // the whole case for a seen key. #169's PreflightBlockLog store ALSO
          // dedupes on its own key — belt-and-suspenders, independent lanes.
          const blockKey = preflightBlockKey(data);
          if (seenPreflightBlockKeys.has(blockKey)) break;
          seenPreflightBlockKeys.add(blockKey);
          const match = data.match ?? {};
          const source: "session" | "team" = data.source === "team" ? "team" : "session";
          const concept = match.concept ?? match.description ?? "this approach";
          const via = match.via ?? "surface";
          // #544 — a PreToolUse hook firing: Claude Code's terminal prompt is
          // waiting on you and doesn't show why, so this toast is the why.
          const hookLane = data.lane === "hook"
            ? {
                lane: "hook" as const,
                decision: data.decision === "deny" ? ("deny" as const) : ("ask" as const),
                toolName: typeof data.toolName === "string" ? data.toolName : undefined,
                targetPath: typeof data.targetPath === "string" ? data.targetPath : undefined,
                guardrail: typeof data.guardrail === "string" ? data.guardrail : undefined,
                // #553 — a worker subagent's firing (absent on older daemons).
                agentId: typeof data.agentId === "string" ? data.agentId : undefined,
                agentType: typeof data.agentType === "string" ? data.agentType : undefined,
              }
            : undefined;
          // Only a hook firing loads the copy/announcer modules; a present_*
          // block's toast path is unchanged.
          const hookModules = hookLane
            ? Promise.all([import("../lib/hookGate"), import("./preferences"), import("./announce")])
            : Promise.resolve(null);
          void Promise.all([import("./toast"), hookModules]).then(([{ useToastStore }, mods]) => {
            if (!isCurrent(messageConnection, messageSession)) {
              seenPreflightBlockKeys.delete(blockKey);
              return;
            }
            const [hookGateMod, prefsMod, announceMod] = mods ?? [];
            const hookCopy = hookLane && hookGateMod
              ? hookGateMod.hookGateCopy({ ...hookLane, source, concept, reason: match.reason, addedBy: match.addedBy })
              : undefined;
            // One announcement per moment: with the next-up bar on, its single
            // announcer speaks and the toast stays quiet (the #470 rule).
            const barOn = !!hookCopy && !!prefsMod?.usePreferencesStore.getState().nextUpBar;
            if (hookCopy && barOn) announceMod?.announce(hookCopy.announcement);
            const title = hookCopy
              ? hookCopy.title
              : source === "team"
                ? "Blocked by team policy"
                : "Blocked by your taste";
            useToastStore.getState().push({
              kind: "preflight-block",
              title,
              ...(barOn ? { quiet: true } : {}),
              // body not used for preflight-block; render from hero
              hero: {
                source,
                concept,
                description: match.description,
                proposal: match.proposal,
                reason: match.reason,
                via,
                addedBy: match.addedBy,
                rejectedAt: match.rejectedAt,
                projectCount: match.projectCount,
                // #470 — which durable block this is, and whether the daemon
                // says it can be allowed once.
                blockId: typeof data.blockId === "string" ? data.blockId : undefined,
                eligible: typeof data.eligible === "boolean" ? data.eligible : undefined,
                ineligibleReason: typeof data.ineligibleReason === "string" ? data.ineligibleReason : undefined,
                ...(hookLane ?? {}),
              },
              // #544 — an ask waits on your answer in the terminal: give it time.
              ttl: hookLane?.decision === "ask" ? 30000 : 12000,
              action: {
                label: "Open the Ledger",
                onClick: () => window.dispatchEvent(new CustomEvent("dp:open-your-taste")),
              },
            });
          });
          // #169 — persist the block moment past the 12s toast so the gate
          // firing survives in a header log (PreflightBlockLog).
          import("./preflightBlocks").then(({ usePreflightBlockStore }) => {
            if (!isCurrent(messageConnection, messageSession)) return;
            usePreflightBlockStore.getState().pushBlock({
              source,
              concept,
              proposal: match.proposal,
              reason: match.reason,
              via,
              addedBy: match.addedBy,
              rejectedAt: match.rejectedAt,
              projectCount: match.projectCount,
              // Q2 review item 11 — the daemon stamps the durable log entry's
              // id (and its server clock) onto the wire event before fanning
              // out, so the SAME firing arriving live and via hydrate() is one
              // record, not two. Absent on a demo replay (never persisted) and
              // on any pre-Q2 daemon, where the store falls back to its
              // content key.
              serverId: data.blockId,
              at: data.at,
              // #470 — stance-exception fields (absent on older daemons).
              toolName: data.toolName,
              eligible: typeof data.eligible === "boolean" ? data.eligible : undefined,
              ineligibleReason: data.ineligibleReason,
              supersedesAllowanceId: data.supersedesAllowanceId,
              preconditions: Array.isArray(data.preconditions) ? data.preconditions : undefined,
              description: match.description,
              ...(hookLane ?? {}),
            });
          });
          break;
        }

        // #470 — "Allow this proposal once" receipts. The daemon writes the
        // receipt (and, on a grant, seenAt so Held drops the block); open tabs
        // follow here. Each moment is spoken ONCE: through the bar's single
        // announcer when the bar is on (the toast then stays quiet), else by
        // the toast's own polite role.
        case "stance_exception_granted":
        case "stance_exception_updated": {
          const allowance = data.allowance;
          const blockId = typeof data.blockId === "string" ? data.blockId : undefined;
          if (!allowance || !blockId) break;
          void Promise.all([import("./preflightBlocks"), import("../lib/stanceException")])
            .then(([blocksMod, notifyMod]) => {
              if (!isCurrent(messageConnection, messageSession)) return;
              const store = blocksMod.usePreflightBlockStore.getState();
              const before = store.blocks.find((b) => b.serverId === blockId || b.id === blockId);
              const previous = before?.allowance?.state;
              store.applyReceipt(blockId, allowance, typeof data.seenAt === "string" ? data.seenAt : undefined);
              const concept = before?.concept ?? data.stance?.concept ?? data.stance?.description ?? "your stance";
              if (data.type === "stance_exception_granted") {
                // One announcement per allowance, shared with this tab's own
                // HTTP result (order-independent; #501 review).
                notifyMod.announceGrantOnce(String(allowance.id), concept, { cli: allowance.grantedVia === "cli", blockId });
                return;
              }
              let text: string | null = null;
              if (allowance.state === "used" && previous !== "used") {
                text = `Claude used your allowance: ${typeof data.artifactTitle === "string" ? data.artifactTitle : "the allowed proposal"}.`;
              } else if (allowance.state === "changed" && previous !== "changed") {
                text = "The proposal you allowed changed. A new block is waiting.";
              }
              if (!text) return;
              notifyMod.notifyStanceMoment(text, { blockId });
            });
          break;
        }

        case "ledger_write":
          // O7: taste compounds as the user works — surface each write so
          // the Philosophy Ledger stops being "visible on demand" and
          // becomes felt in the moment it grows. The "ledger is empty" note and
          // the ledger's counts update too, not only at the next proposal.
          import("./ledger").then(({ useLedgerStore }) => {
            if (!isCurrent(messageConnection, messageSession)) return;
            if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("dp:ledger-write"));
            void useLedgerStore.getState().refetch();
          });
          import("./toast").then(({ useToastStore }) => {
            if (!isCurrent(messageConnection, messageSession)) return;
            const verb = data.kind === "approved" ? "prefer" : "avoid";
            /**
             * R2 — name the KEY, not the artifact title. Every `ledger_write`
             * carries both: `concept` is the cross-project memory key (the one
             * the human typed into the field that told them it was one), and
             * `description` is the artifact's title, which for a changeset is
             * whatever the agent named after the file it touched. The toast
             * quoted `description`, so the human who had just typed "global
             * mutable state for config" was shown "packages/api/src/config.ts
             * — hoist the settings object" and told THAT was now their stance.
             * Prefer the concept; fall back to the description only when a
             * write carries no concept at all.
             */
            const key = String(
              (typeof data.concept === "string" && data.concept.trim()) ||
                data.description ||
                "this approach",
            );
            const trimmed = key.length > 60 ? key.slice(0, 57) + "…" : key;
            useToastStore.getState().push({
              kind: "info",
              // R2 — the 🧭 lived in this string and rendered as tofu wherever a
              // colour-emoji font is missing (Q4 fixed the same defect on the
              // preflight hero's 🛡). Named SVG mark instead.
              icon: "compass",
              title: `Added to your Ledger: ${verb} — ${trimmed}`,
              body: typeof data.reason === "string" && data.reason.trim()
                ? `"${data.reason.trim()}"`
                : undefined,
              ttl: 5000,
              action: {
                label: "Open the Ledger",
                onClick: () => window.dispatchEvent(new CustomEvent("dp:open-your-taste")),
              },
            });
          });
          break;

        case "stance_overridden":
          // A taste stance was scoped down (override of a false-positive block).
          // The acting tab already toasted its own confirmation; here we just
          // keep OTHER tabs' ledger view consistent by refreshing the digest.
          import("./ledger").then(({ useLedgerStore }) => {
            if (!isCurrent(messageConnection, messageSession)) return;
            void useLedgerStore.getState().refetch();
          });
          break;

        case "question_answered":
          // O7: link the user back to their question so a flurry of comment
          // threads doesn't bury the one reply they were waiting on.
          import("./toast").then(({ useToastStore }) => {
            if (!isCurrent(messageConnection, messageSession)) return;
            const excerpt = String(data.answerExcerpt ?? "").trim();
            const body = excerpt ? `"${excerpt}${excerpt.length >= 120 ? "…" : ""}"` : undefined;
            const artifactId = data.artifactId;
            useToastStore.getState().push({
              kind: "success",
              title: "❓→✓ Your question was answered",
              body,
              ttl: 6000,
              action: artifactId
                ? {
                    label: "Jump to answer",
                    onClick: () =>
                      window.dispatchEvent(
                        new CustomEvent("dp:focus-artifact", { detail: { artifactId } }),
                      ),
                  }
                : undefined,
            });
          });
          break;

        case "daemon_resumed":
          // AA2 — wrapper auto-recovered from a 404 session_not_registered
          // (daemon restarted while the wrapper was alive). The WS kept
          // streaming on the same socket so the browser never knew its
          // optimistic state may be stale; the daemon broadcasts this so
          // we can refetch full state + toast the user.
          // #182 KNOWN ASYMMETRY: this path still uses the old expiring info
          // toast, NOT the persistent reload prompt the `connected`-restart path
          // now uses — because here the SAME socket kept streaming, so the tab's
          // bundle/token aren't necessarily stale. If a write DOES 401 after a
          // resume, toastApiError's 401 identity check is the safety net that
          // upgrades it to the reload toast. Left intentionally.
          {
            // Surface the restart even if replay owns the artifact store or
            // the best-effort state fetch fails. The success toast below is a
            // separate claim and appears only after complete hydration.
            void import("./toast").then(({ useToastStore }) => {
              if (!isCurrent(messageConnection, messageSession)) return;
              useToastStore.getState().push({
                kind: "info",
                title: "Daemon restarted — checking session state",
                body: "The wrapper reconnected. Anything submitted in the last few seconds may need to be retried.",
                ttl: 8000,
              });
            });
            // Replay owns the shared artifact store. A live recovery must not
            // replace a historical frame or invalidate pending annotations;
            // exiting replay performs its own authoritative live hydration.
            if (useReplayStore.getState().active) break;
            const expectedSessionId = data.sessionId ?? get().sessionId;
            if (typeof expectedSessionId !== "string") break;
            const previousMessages =
              pendingRecovery &&
              pendingRecovery.sessionId === expectedSessionId &&
              isCurrent(pendingRecovery.connection, pendingRecovery.session) &&
              isCurrentSessionTransition(pendingRecovery.transition)
                ? pendingRecovery.messages
                : [];
            cancelPendingRecovery();
            const recoveryConnection = messageConnection;
            const recoverySession = messageSession;
            const recoverySnapshot = ++snapshotGeneration;
            const controller = new AbortController();
            const recovery: NonNullable<typeof pendingRecovery> = {
              connection: recoveryConnection,
              session: recoverySession,
              transition: beginSessionTransition(expectedSessionId),
              sessionId: expectedSessionId,
              messages: previousMessages,
              controller,
              unsubscribe: () => {},
            };
            pendingRecovery = recovery;
            recovery.unsubscribe = useArtifactStore.subscribe(() => {
              // Optimistic/local mutations are not WebSocket messages and
              // cannot be replayed safely. Preserve them by abandoning the
              // older snapshot, then apply any WS messages already buffered.
              if (pendingRecovery !== recovery) return;
              cancelPendingRecovery();
              drainRecoveryMessages(recovery);
            });
            recovery.timeout = setTimeout(() => {
              if (pendingRecovery !== recovery) return;
              cancelPendingRecovery();
              drainRecoveryMessages(recovery);
            }, RECOVERY_TIMEOUT_MS);
            fetch(`${apiBase()}/api/state`, {
              headers: { ...sessionHeaders(), "X-Session-Id": expectedSessionId },
              signal: controller.signal,
            })
            .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`state fetch failed: ${r.status}`))))
            .then((fresh) => {
              if (
                pendingRecovery !== recovery ||
                recoverySnapshot !== snapshotGeneration ||
                !isCurrent(recoveryConnection, recoverySession) ||
                !isCurrentSessionTransition(recovery.transition)
              ) return;
              if (!isCompleteRecoverySnapshot(fresh, expectedSessionId)) {
                cancelPendingRecovery();
                drainRecoveryMessages(recovery);
                return;
              }
              if (recovery.timeout !== undefined) clearTimeout(recovery.timeout);
              recovery.unsubscribe();
              pendingRecovery = null;
              const previousArtifactState = useArtifactStore.getState();
              const previousRollbacks = snapshotRollbacks();
              try {
                hydrateArtifactState(store, fresh);
              } catch {
                useArtifactStore.setState(previousArtifactState);
                restoreRollbacks(previousRollbacks); // #424 review — with the frame
                drainRecoveryMessages(recovery);
                return;
              }
              drainRecoveryMessages(recovery);
              import("./toast").then(({ useToastStore }) => {
                if (
                  !isCurrent(recoveryConnection, recoverySession) ||
                  !isCurrentSessionTransition(recovery.transition)
                ) return;
                useToastStore.getState().push({
                  kind: "info",
                  title: "Daemon recovered — session state refetched",
                  body: "The deepPairing daemon restarted; the wrapper auto-re-registered. Anything you submitted in the last few seconds may need to be retried.",
                  ttl: 8000,
                });
              });
            })
              .catch(() => {
                if (pendingRecovery !== recovery) return;
                cancelPendingRecovery();
                drainRecoveryMessages(recovery);
              });
          }
          break;

        case "preflight_trace_recorded":
          // Y1' — bridge the WS event to a window CustomEvent so the
          // PreflightBreadcrumb component (mounted per-artifact) can
          // pick it up without subscribing to the whole connection store.
          if (data.artifactId && data.trace) {
            window.dispatchEvent(
              new CustomEvent("dp:preflight-trace", {
                detail: { artifactId: data.artifactId, trace: data.trace },
              }),
            );
          }
          break;

        case "hook_fired":
          // X7 — every Stop / Checkpoint hook fire (pass or nag) is broadcast
          // by the daemon's file watcher. Push into the dedicated store so
          // <HookStatus> can render without an HTTP roundtrip per fire.
          if (data.fire) {
            useHookStatusStore.getState().pushFire(data.fire);
          }
          break;

        case "daemon_evicting":
          // BB9 — AA3's /api/evict route broadcasts this to every connected
          // tab when another project's `doctor --fix` cooperatively shuts
          // the daemon down (cross-project port collision). Pre-BB9 the
          // browser silently lost its WS — no banner, no explanation, the
          // user's tab just stopped receiving updates while their session
          // was still on screen. Now we push a destructive toast so the
          // user knows to close the tab or restart Claude Code in this
          // project. Setting connected=false stops the optimistic-state
          // feedback loop.
          import("./toast").then(({ useToastStore }) => {
            if (!isCurrent(messageConnection, messageSession)) return;
            const otherProject = typeof data.projectRoot === "string" ? data.projectRoot : "another project";
            // #807 — `deeppairing stop` ends a standalone review's daemon on purpose.
            const stopped = data.reason === "standalone_stopped";
            useToastStore.getState().push({
              kind: "error",
              title: "Daemon shut down",
              body: stopped
                ? "The agent stopped this review's daemon. Ask it to resume the session to reconnect."
                : `${otherProject}'s doctor evicted the daemon to claim this port. Close this tab or restart Claude Code in this project to reconnect.`,
              ttl: 0,
            });
          });
          set({ connected: false });
          break;
      }
    });
  }

  return {
    connected: false,
    disconnectedSince: null,
    staleDaemon: false,
    snapshotUnavailable: false,
    sessionConflict: false,
    reviewEnded: null,
    sessionId: null,
    projectRoot: null,
    agentActivityAt: null,
    agentActiveSince: null,
    hydrated: false,
    hydratedBinding: null,
    // II2.2 — seed projectHash from the daemon's HTML injection
    // (window.__dpProjectHash) so the VERY FIRST WS connect URL and mutation
    // fetch carry X-Project-Hash. Otherwise the fail-closed gate 403s the
    // first WS upgrade, the `connected` payload that would populate this
    // never arrives, and the tab is deadlocked. The WS `connected` handler
    // still overwrites this if the daemon reports a different hash.
    projectHash:
      typeof window !== "undefined" && typeof (window as any).__dpProjectHash === "string"
        ? (window as any).__dpProjectHash
        : null,
    autonomyLevel: "supervised",
    adapter: null,
    activeSessions: [],
    unverifiedSessions: [],
    daemonStartedAt: null,

    connect: (sessionId?: string) => {
      if (get().adapter) return;
      sessionVisits.beginBinding();

      let thisConnection = connectionGeneration;
      const adapter = createAdapter(undefined, sessionId);
      if (sessionId !== undefined && sessionId !== get().sessionId) {
        updateCommentSaveWarning(false);
        sessionVisits.leave();
        beginSessionTransition(sessionId);
        // A fresh binding may follow explicit teardown, which retains the old
        // same-session last-known frame. Retire that frame synchronously BEFORE
        // publishing a different identity or opening its adapter: App may show
        // received artifacts after a missed snapshot, and a deferred reset could
        // also erase a fast replacement snapshot. Same-binding reconnects and
        // deliberate replay retention continue through their existing paths.
        useArtifactStore.getState().reset();
        set({ hydrated: false, hydratedBinding: null, agentActivityAt: null, agentActiveSince: null, reviewEnded: null });
      }
      set({ adapter, ...(sessionId !== undefined ? { sessionId } : {}) });

      adapter.onConnect(() => {
        if (get().adapter !== adapter) return;
        // #339 — a chunk that failed to load during the outage poisoned this
        // document's module map. Recheck the asset origin, which need not be
        // this selected API daemon. Normal connection/hydration continues;
        // the bounded probe may decline to reload and must not strand it.
        reloadIfChunkFailedOffline();
        thisConnection = ++connectionGeneration;
        // Confirmed End is durable. Keep writes closed while a same-session
        // socket reconnects, but allow a repaired invalid marker to recover.
        set((state) => ({
          connected: true, disconnectedSince: null, staleDaemon: false, snapshotUnavailable: false, sessionConflict: false,
          reviewEnded: state.reviewEnded?.code === "session_ended" ? state.reviewEnded : null,
        }));
        askToNotifyOnFirstAction();
        // X7: hydrate hook fire history once. Subsequent fires arrive via
        // the `hook_fired` broadcast handler; load() is idempotent enough
        // to call again on reconnect, so we don't gate it on `loaded`.
        useHookStatusStore.getState().load();
      });

      adapter.onMessage((data) => {
        if (get().adapter !== adapter) return;
        handleMessage(data, thisConnection);
      });

      adapter.onDisconnect(() => {
        if (get().adapter !== adapter) return;
        // A socket drop (including refreshUrl's project-hash reconnect) is a
        // transport generation change, not a user navigation. Connection,
        // session and snapshot generations below still fence every async WS /
        // recovery callback and cancel its buffer. Do not invalidate the
        // separate semantic transition token here: a same-session Features /
        // Decisions click may have its authoritative HTTP snapshot in flight,
        // and abandoning that user action leaves its modal silently stuck.
        // Genuine navigation and teardown still invalidate explicitly in
        // switchSession() and disconnect().
        connectionGeneration++;
        sessionGeneration++;
        snapshotGeneration++;
        cancelPendingRecovery();
        // D8 (H4) — stamp WHEN the outage started (first flip only) so the
        // banner can escalate: a 30-second blip and a dead daemon looked
        // identical forever.
        set((st) => ({
          connected: false,
          disconnectedSince: st.disconnectedSince ?? Date.now(),
        }));
      });

      // II3 — the WS adapter detected (via /api/daemon-info) that the
      // daemon on this port now serves a DIFFERENT project than the one
      // this tab is bound to. Pre-II3 the adapter silently rebound the
      // tab to the live daemon's hash — switching the tab to another
      // project so comments/approvals could land in the wrong place.
      // Now it stops the reconnect loop and fires this; we surface a
      // sticky "reload to re-bind" toast mirroring the BB10 REST-side
      // guard (see stores/artifact.ts toastApiError). Reload is the only
      // safe recovery: it refetches the live daemon's hash and rebinds
      // the tab deliberately.
      adapter.onFatalMismatch?.(() => {
        if (get().adapter !== adapter) return;
        set({ connected: false, staleDaemon: true });
        // #430 PR 5 — the one shared stale-daemon toast (lib/daemon-restart):
        // same wording and dedup as the REST path, so the two never stack.
        // Deferred one microtask, as before, so a teardown in the same tick
        // (disconnect / adapter swap) drops it.
        void Promise.resolve().then(() => {
          if (get().adapter !== adapter) return;
          pushStaleDaemonToast();
        });
      });

      adapter.onConnectionRefused?.((info) => {
        if (get().adapter !== adapter) return;
        const transition = captureSessionTransition(get().sessionId);
        set((state) => ({ connected: false, disconnectedSince: state.disconnectedSince ?? Date.now() }));
        const named = info.sessionId ?? null;
        const mine = get().sessionId;
        const scope = !named
          ? "The daemon did not say which session is affected."
          : mine && named !== mine
            ? `The blocked session is ${named} — not ${mine}, which this tab is showing.`
            : `Affected session: ${named}.`;
        import("./toast").then(({ useToastStore }) => {
          if (get().adapter !== adapter || !isCurrentSessionTransition(transition)) return;
          if (info.code !== "session_review_conflict") {
            set({ snapshotUnavailable: true });
            useToastStore.getState().push({
              kind: "error",
              title: "Session state temporarily unavailable",
              body: "The daemon could not assemble the initial session snapshot. Automatic reconnect will continue with bounded backoff.",
              ttl: 8_000,
            });
            return;
          }
          set({ sessionConflict: true });
          useToastStore.getState().push({
            kind: "error",
            title: "Session review conflict",
            body: `The persisted session state changed after review and must be inspected before reconnecting. ${scope} Reconnect attempts are paused — restart that session writer, review the persisted artifact, then retry or switch sessions.`,
            ttl: 0,
            action: {
              label: "Retry connecting",
              onClick: () => {
                if (get().adapter !== adapter || !isCurrentSessionTransition(transition)) return;
                adapter.retryAfterRefusal?.();
              },
            },
          });
        });
      });

      adapter.connect();
    },

    disconnect: () => {
      const { adapter } = get();
      if (adapter) {
        beginSessionTransition(get().sessionId);
        connectionGeneration++;
        sessionGeneration++;
        snapshotGeneration++;
        cancelPendingRecovery();
        adapter.disconnect();
        // A fresh adapter must earn its own applied-state evidence. Ordinary
        // socket reconnects use onDisconnect above and keep the valid frame.
        set({ connected: false, adapter: null, hydrated: false, hydratedBinding: null });
      }
    },

    switchSession: (sessionId: string, options?: SwitchSessionOptions) => {
      const { adapter } = get();
      if (adapter && "switchSession" in adapter) {
        const sameSession = sessionId === get().sessionId;
        if (!sameSession) {
          updateCommentSaveWarning(false);
          sessionVisits.leave();
        }
        const transition = beginSessionTransition(sessionId);
        sessionGeneration++;
        snapshotGeneration++;
        cancelPendingRecovery();
        // Publish the new identity before the async reset, then open the
        // replacement socket only after that reset has completed. This keeps a
        // fast hydration from being erased by a late import continuation.
        // Retire evidence alongside a semantic frame reset. Otherwise A -> B
        // -> A revives A's old key after its artifacts were cleared. Replay's
        // preserveStateUntilConnected path deliberately retains the actual
        // frame; its existing binding still identifies that retained evidence.
        set((state) => ({
          sessionId, agentActivityAt: null, agentActiveSince: null,
          reviewEnded: sameSession && state.reviewEnded?.code === "session_ended" ? state.reviewEnded : null,
          ...(!options?.preserveStateUntilConnected ? { hydrated: false, hydratedBinding: null } : {}),
        }));
        void import("./artifact").then(({ useArtifactStore }) => {
          if (
            get().adapter !== adapter ||
            get().sessionId !== sessionId ||
            !isCurrentSessionTransition(transition)
          ) return;
          if (!options?.preserveStateUntilConnected) {
            useArtifactStore.getState().reset();
          }
          (adapter as any).switchSession(sessionId);
        });
      }
    },

    refreshSessions: () => {
      // MP1 — use the switchable base so this reflects the SELECTED project.
      // Bug A — return the promise (resolving true/false) so the foreign-owner
      // guard can AWAIT a fresh fetch before blocking. The internal catch keeps
      // fire-and-forget callers (the 10s poll) free of unhandled rejections.
      const base = apiBase();
      const generation = catalogGeneration;
      const request = ++catalogRequest;
      const currentSource = () => generation === catalogGeneration && base === apiBase();
      return apiGet(`${base}/api/active-sessions`)
        .then(async (r) => {
          // #624 — retain the last valid catalog if this response is unreadable.
          const data = r.ok ? await r.json() : null;
          if (!currentSource()) return false;
          // A newer valid response already answered this refresh for our callers.
          if (request < appliedCatalogRequest) return true;
          if (!Array.isArray(data?.sessions) || !data.sessions.every((session: unknown) =>
            session !== null && typeof session === "object" && "sessionId" in session &&
            typeof session.sessionId === "string" && session.sessionId.length > 0,
          )) return false;
          const next: ActiveSession[] = data.sessions;
          appliedCatalogRequest = request;
          // D6 (P1) — equality bail. An unconditional set minted a new array
          // identity every 10s poll, re-rendering the ENTIRE App subtree at
          // idle. Compare all rendered fields (id alone would freeze the
          // session bar's title / artifact-count badges).
          const prev = get().activeSessions;
          const same =
            prev.length === next.length &&
            prev.every((p, i) => {
              const n = next[i];
              if (!n) return false; // unreachable: lengths compared above
              return (
                p.sessionId === n.sessionId &&
                p.title === n.title &&
                p.label === n.label &&
                p.project === n.project &&
                p.artifactCount === n.artifactCount &&
                p.commentsUnsaved === n.commentsUnsaved &&
                // #460 — the sibling change signal must propagate too.
                p.revision === n.revision &&
                p.revisionEpoch === n.revisionEpoch &&
                // D8 — every RENDERED field must be here (D6 review's drift
                // warning); live drives the session-bar dot.
                p.live === n.live &&
                // #711 — drives the End review control.
                p.reviewState === n.reviewState &&
                p.sharedConnections === n.sharedConnections
              );
            });
          if (!same) set({ activeSessions: next });
          // #711 — same equality bail for the damaged-marker list.
          const nextUnverified = parseUnverifiedSessions(data.unverifiedSessions);
          const prevUnverified = get().unverifiedSessions;
          const sameUnverified =
            prevUnverified.length === nextUnverified.length &&
            prevUnverified.every((p, i) => p.sessionId === nextUnverified[i]?.sessionId && p.code === nextUnverified[i]?.code);
          if (!sameUnverified) set({ unverifiedSessions: nextUnverified });
          return true;
        })
        .catch(() => currentSource() && request < appliedCatalogRequest);
    },

    // Carry the selected project's hash so a new occupant of the same port
    // can report the mismatch on arrival (main.tsx).
    switchProject: async (host: string, projectHash: string) => {
      // D5 — FULL NAVIGATION, not in-page repointing. The target daemon
      // serves its own HTML with ITS bearer token + projectHash injected.
      // The old in-page switch left the tab holding daemon A's token against
      // daemon B: reads only worked because reads were origin-open (the
      // exposure D5 closes), and bearer-gated mutations were silently
      // 401ing already. Navigation makes every flow same-origin again.
      if (typeof window !== "undefined") {
        window.location.assign(`http://${host}/?project=${encodeURIComponent(projectHash)}`);
      }
    },
  };
});

/**
 * H1 — liveness of a comment/artifact's OWNING session (the F6/F8 owner
 * precedent), readable inside render maps without a per-row hook. Unknown
 * sessions default LIVE (never false-alarm during registration transients).
 */
export function isSessionLive(sessionId: string | undefined): boolean {
  if (!sessionId) return true;
  return (
    useConnectionStore.getState().activeSessions.find((s) => s.sessionId === sessionId)?.live !==
    false
  );
}

// #569 review — a REAL session becoming active ends the client-side sample
// (SessionBrowser.loadDemo), not only reset(): the "Demo" label must never
// outlive the fixture onto real work. Labelling state only.
useConnectionStore.subscribe((state, prev) => {
  const sid = state.sessionId;
  if (!sid || sid === prev.sessionId || isDemoSessionId(sid)) return;
  const artifacts = useArtifactStore.getState();
  if (artifacts.sampleContent && !artifacts.sampleSessionIds.includes(sid)) artifacts.setSampleContent(false);
});

/**
 * #760 — the VS Code webview document is the extension's bundled copy, so it
 * carries no `window.__dpProjectHash` injection, and the II2 gate 403s every
 * hash-less read (/api/active-sessions included). Before the bootstrap's first
 * read, learn the hash from `/api/daemon-info` (the hash-exempt discovery
 * route, same one the HH4 probe uses) on the extension-named daemon. Returns
 * null off the webview or once a hash is known; a failed probe keeps today's
 * behaviour.
 */
export function seedWebviewProjectHash(timeoutMs = 3000): Promise<void> | null {
  // Synchronous null when there is nothing to do, so daemon-served pages
  // bootstrap without even a microtask of delay.
  if (useConnectionStore.getState().projectHash || vscodeWebviewDaemonHost() === null) return null;
  return probeProjectHash(timeoutMs);
}

async function probeProjectHash(timeoutMs: number): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${apiBase()}/api/daemon-info`, { signal: controller.signal });
    if (!res.ok) return;
    const body = await res.json();
    const hash = typeof body?.projectHash === "string" && body.projectHash ? body.projectHash : null;
    if (hash && !useConnectionStore.getState().projectHash) useConnectionStore.setState({ projectHash: hash });
  } catch {
    // Daemon down or slow: the bootstrap falls back exactly as before.
  } finally {
    clearTimeout(timer);
  }
}
