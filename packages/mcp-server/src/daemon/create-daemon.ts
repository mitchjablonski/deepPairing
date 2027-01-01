/**
 * deepPairing Daemon composition root — the importable factory (#157).
 *
 * Extracted from daemon/index.ts, which was a ~1200-line entry SCRIPT that
 * exported nothing — so no vitest test could import the wiring, and a
 * mutation audit proved it: deleting the #136 version gate, the H1-2/H1-3
 * crash guards, the #151 live-decisions closure, and the GG2 WS-upgrade auth
 * each shipped with the full suite green. This factory owns the COMPOSITION
 * (guards → routes → static UI, the WS upgrade/connection handlers, the
 * watcher/heartbeat/ping/auto-open wiring) so tests can drive the real thing.
 *
 * What deliberately does NOT live here (see daemon/index.ts):
 *   - the port bind loop / listen socket (tests use app.fetch or port 0);
 *   - signal handlers and process.exit (`exitProcess` and
 *     `releaseListenSocket` are REQUIRED deps precisely so a factory-built
 *     daemon can never kill a test runner or hold a runner's port);
 *   - the process-level unhandledRejection/uncaughtException guards.
 *
 * This is a mechanical extraction: the moved code (and its review-history
 * comments) is unchanged except for dependency threading. Ordering that
 * matters — top-level guards BEFORE any sub-app mount, /api routes BEFORE the
 * static-UI catch-all — is preserved exactly and commented at each site.
 */

import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import { WebSocketServer } from "ws";
import type { WebSocket } from "ws";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import path from "node:path";

import { randomBytes, timingSafeEqual } from "node:crypto";
import { ERROR_CODES } from "../error-codes.js";
import { FileStore } from "../store/file-store.js";
import type { LiveDecisionSource } from "../store/session-scan.js";
import { createHttpRoutes } from "../http/routes.js";
import { mountStaticUi } from "../http/static-ui.js";
import { createDaemonRoutes, createActiveSessionRoutes, type SessionMeta } from "./routes.js";
import { StanceExceptionRegistry, type StanceFaultPoint } from "./stance-exceptions.js";
import { CompanionPresence } from "./companion-presence.js";
import { applyTopLevelGuards, isLoopbackHost } from "../http/guards.js";
import { runDemoScript } from "../demo-script.js";
import { recordMetricEvent } from "../store/metrics-store.js";
import { recordBroadcastMetric } from "../store/metrics-tap.js";
import { recordHookGateBlock, recordPreflightBlock } from "../store/preflight-block-log.js";
import { buildPingPayload, decidePing, sendPing } from "../ping.js";
import { collectUnansweredQuestions, errorMessage } from "@deeppairing/shared";
import { SERVER_VERSION } from "../version.js";
import {
  fsHonorsPosixMode,
  tokenPlacement,
  writeTokenSidecar,
  unlinkTokenSidecar,
  readTokenSidecar,
} from "./token.js";
// AA4 — projectHash is the deterministic short identity advertised on
// /api/daemon-info + the WS `connected` event. The browser echoes it
// back in `X-Project-Hash` and any per-session route 403s on mismatch,
// closing the stale-tab-after-port-recycling write hole.
import { projectHashOf, BASE_PORT, PORT_SPAN } from "../project-root.js";
import { corsAllowedOrigin, isAllowedWsOrigin } from "../http/origin-policy.js";
import {
  guardWatcher,
  safeHeartbeatTick,
  type HeartbeatState,
  type ErrorEmittingWatcher,
} from "./watchdog.js";
import { createFileAutoOpenStateStore, decideAutoOpen, describeNoOpen, recordAutoOpenResult, type AutoOpenStateStore } from "./auto-open.js";
import { createSpawnOpener, isUnconfirmedLaunch, OPEN_SETTLE_MS, type OpenBrowser } from "./browser-opener.js";
import { writeJsonAtomic } from "../store/atomic-write.js";
import { summarizeProject, getContextBank, type ContextBank } from "../store/context-bank.js";
import { buildInbox, inboxCountsOnly, COMPANION_TOKEN_HEADER, INBOX_BANK_TTL_MS, type InboxLiveSession, type InboxPeer } from "../store/inbox.js";
import { isSessionReviewConflictError } from "../store/session-records.js";
// Static on purpose — see the note in client.ts (a dynamic import of
// lifecycle.ts broke the plugin bundle's module initialisation order).
import { probeDaemonIdentity, isGuardedDeepLinkTarget, type DaemonIdentity } from "./lifecycle.js";
import { PageWatcher, type PageWatchDeps } from "./page-watch.js";
import { StandaloneCloseout } from "./standalone-closeout.js";
import { reviewEndedOnConnect } from "./socket-review-state.js";
import { isStandaloneSessionForProject } from "../standalone-session-id.js";
import { RemoteReviewGrants } from "./remote-review/grants.js";
import type { RemoteReviewOrigin } from "./remote-review/origin.js";
import { publishOperatorCapability, removeOperatorCapability } from "./remote-review/operator-capability.js";
import { createRemoteOperatorRoutes } from "./remote-review/operator-routes.js";
import { projectRemoteReviewSnapshot } from "./remote-review/projection.js";
import { createRemoteReviewRoutes } from "./remote-review/routes.js";
import { isDraftAwaitingReview } from "../mcp/tools/types.js";

/**
 * Cross-platform "open URL in default browser" without pulling in an npm
 * dep. macOS = open, Linux = xdg-open, Windows = start. Best-effort: failure
 * is logged but non-fatal.
 */
/** Minimal structural type for the accept socket the upgrade handler rides —
 *  matches how index.ts always called it: `(server as any).on?.("upgrade", …)`. */

/** #460 — the broadcast types that change a session's visible state and so
 *  bump its revision. Everything else (agent_activity heartbeats, toasts,
 *  ledger/hook/preference events) leaves it alone. */
const REVISION_EVENTS = new Set<string>([
  "artifact_created",
  "artifact_updated",
  "artifact_content_updated",
  "artifact_renamed",
  "comment_added",
  "comment_updated",
  "question_answered",
  "decision_resolved",
  "decisions_acknowledged",
  "plan_progress_updated",
  "changeset_review_updated",
  "request_added",
  "request_served",
  "secret_warning",
]);
export interface UpgradeCapableServer {
  on?: (event: "upgrade", cb: (request: unknown, socket: unknown, head: unknown) => void) => unknown;
}

export interface CreateDaemonDeps {
  /** The project this daemon serves — everything (store paths, projectHash,
   *  daemon.json, hooks watcher) derives from it. */
  projectRoot: string;
  /** II1 — shared secret minted by the ENTRY (index.ts) at startup; the
   *  factory only wires it into the routes + daemon.json/static-UI injection. */
  authToken: string;
  log: (msg: string) => void;
  /**
   * Process seam — REQUIRED (no default) so constructing a daemon in a test
   * can never kill the test runner. index.ts passes process.exit; every exit
   * the FACTORY initiates (idle auto-shutdown, the AA3 evict route) goes
   * through this. Signal handlers stay in index.ts entirely.
   */
  exitProcess: (code: number) => void;
  /**
   * I5 seam — frees the LISTEN socket. The accept socket is created by
   * index.ts's bind loop (the factory never listens), so releasing it is the
   * entry's job; the factory calls this on its own exit paths (idle shutdown,
   * evict) so the port frees BEFORE the flush, exactly as before.
   */
  releaseListenSocket: (opts?: { closeWs?: boolean }) => void;
  /** Daemon start timestamp; index.ts stamps it once at import time. */
  startedAt?: string;
  /** Parsed once at startup. An omitted origin keeps the local route surface unchanged. */
  remoteReviewOrigin?: RemoteReviewOrigin;
  /** Env consulted by the auto-open (#152) and install-health-ping (R4)
   *  GUARDS — injectable so the guard call sites are testable. */
  env?: NodeJS.ProcessEnv;
  /**
   * #136 — the version this daemon advertises (daemon.json, /api/daemon-info,
   * the R4 ping). Defaults to SERVER_VERSION; overriding it exists ONLY so the
   * version-gate regression test can spawn a REAL daemon that serves an old
   * version (a genuinely old build can't be spawned from current source).
   * Production (index.ts) never passes it.
   */
  version?: string;
  /** H4 — browser opener; injectable so the #152 guard test can observe calls.
   *  #871: may resolve to an unconfirmed launch (see browser-opener.ts). */
  openBrowser?: OpenBrowser;
  /** #871 — the auto-open state (first start per project, machine-wide
   *  coalescing window). Defaults to the file store under ~/.deeppairing. */
  autoOpenState?: AutoOpenStateStore;
  /** #871 — wall clock for the auto-open policy (tests inject one). */
  autoOpenClock?: () => number;
  /** Schedule another attempt to save a late opener failure. */
  scheduleAutoOpenRetry?: (retry: () => void) => void;
  /** #680 slice 3 — overrides for the page file watch (watcher factory,
   *  poll/quiet/rate timings, gate). Tests only; production uses the defaults. */
  pageWatch?: Partial<Pick<PageWatchDeps, "watch" | "pollIntervalMs" | "quietMs" | "minIntervalMs" | "gate">>;
  /** X7/H1-2 — hooks-dir watcher factory; defaults to fs.watch. Injectable so
   *  the guardWatcher wiring test can hand in a fake (real EventEmitter). */
  watch?: (
    dir: string,
    listener: (event: string, filename: string | Buffer | null) => void,
  ) => ErrorEmittingWatcher;
  /** A2 heartbeat cadence — 30s in production; tests shrink it. */
  heartbeatIntervalMs?: number;
  /** #544 — hooks-state stat-poll cadence (the fallback for a watcher that
   *  misses events, e.g. WSL /mnt/c); 0 disables it. 750ms in production. */
  hooksPollIntervalMs?: number;
  /** #470 — clock for allowance ceilings (tests inject one). */
  stanceExceptionClock?: () => number;
  /** #470 — monotonic clock for the 72 h cap (tests inject one). */
  stanceExceptionMonotonic?: () => number;
  /** #470 — test seam: throw at a named point of an admitted operation to
   *  simulate a crash there. Production never passes it. */
  stanceExceptionFault?: (point: StanceFaultPoint, operationId: string) => void;
  /** Test seam: the companion credential (#848). Production mints one in
   *  memory at start; it is never written anywhere. */
  companionToken?: string;
}

export interface Daemon {
  /** Local operator integration only. Omitted when remote review is disabled. */
  remoteReview?: {
    origin: RemoteReviewOrigin;
    grants: RemoteReviewGrants<FileStore>;
    app: Hono;
    enableOperator: (port: number) => void;
  };
  /** The fully-composed Hono app (guards → internal → public → root routes → static UI). */
  app: Hono;
  /** The WS server (noServer: true — it owns no LISTEN socket; see I5). */
  wss: WebSocketServer;
  /** GG2 — wires the authed upgrade path onto the entry's accept socket. */
  attachUpgradeHandler: (server: UpgradeCapableServer) => void;
  /** MP1 — index.ts reports the port its bind loop actually won. */
  setBoundPort: (port: number) => void;
  createSession: (sessionId: string) => FileStore;
  sessions: Map<string, FileStore>;
  sessionMeta: Map<string, SessionMeta>;
  activeSessions: Set<string>;
  /** #470 — the in-memory stance-exception registry (O1: never persisted). */
  stanceExceptions: StanceExceptionRegistry;
  broadcast: (sessionId: string, event: unknown) => void;
  broadcastAll: (event: unknown) => void;
  getClientCount: () => number;
  checkAutoShutdown: () => void;
  /** THROWS on failure — the STARTUP call in index.ts stays fatal (main().catch);
   *  only the periodic heartbeat wraps it in safeHeartbeatTick. */
  writeDaemonInfo: (port: number) => void;
  /** H1-3 — periodic daemon.json rewrite through safeHeartbeatTick. */
  startHeartbeat: (port: number) => ReturnType<typeof setInterval>;
  /** X7 + H1-2 — hooks-state watcher through guardWatcher. */
  startHooksWatcher: () => void;
  /** H4/#152/#871 — auto-open gated on decideAutoOpen (env opt-outs, the
   *  DEEPPAIRING_AUTO_OPEN mode, first start, machine-wide coalescing). The
   *  promise settles (never rejects) once a launch's outcome is recorded. */
  maybeAutoOpenBrowser: (port: number) => Promise<void>;
  /** R4 — install-health ping gated on decidePing(env). */
  scheduleInstallHealthPing: () => void;
  /** Flush every session + remove daemon.json and the III9 token sidecar. */
  cleanup: () => void;
  /** Test teardown ONLY (production exits the process instead): clears the
   *  factory's timers/watcher and closes the WS server so a suite doesn't
   *  leak handles. Never called by index.ts. */
  dispose: () => void;
  /** #680 slice 3 — the page file watch (exposed for tests and diagnostics). */
  pageWatcher: PageWatcher;
  /** #711 — the End coordinator. The human action is POST /api/sessions/:sessionId/end-review (http/routes.ts). */
  standaloneCloseout: StandaloneCloseout;
}

export function createDaemon(deps: CreateDaemonDeps): Daemon {
  // #848 — the companion credential: held in memory, injected only into the
  // served index.html (static-ui.ts). Wrappers get the bearer from daemon.json
  // and never see this, so companion-only reads (other projects' pending
  // titles) separate the companion from wrapper clients BY CONSTRUCTION. Not
  // a defense against same-uid code, which can GET / — see SECURITY.md.
  const companionToken = deps.companionToken ?? randomBytes(32).toString("hex");
  const {
    projectRoot,
    authToken: daemonAuthToken,
    log,
    exitProcess,
    releaseListenSocket,
    startedAt = new Date().toISOString(),
    remoteReviewOrigin,
    env = process.env,
    version = SERVER_VERSION,
    openBrowser = createSpawnOpener(),
    autoOpenState = createFileAutoOpenStateStore(),
    autoOpenClock = Date.now,
    scheduleAutoOpenRetry = (retry) => { setTimeout(retry, 250).unref(); },
    watch = (dir, listener) => fs.watch(dir, listener),
    heartbeatIntervalMs = 30_000,
    hooksPollIntervalMs = 750,
    stanceExceptionClock,
    pageWatch: pageWatchOverrides,
    stanceExceptionMonotonic,
    stanceExceptionFault,
  } = deps;

  const daemonProjectHash = projectHashOf(projectRoot);
  // MP1 — the actual bound port, set once index.ts's bind loop succeeds.
  // Factory-scoped so route handlers defined before the server starts can read
  // it at call time (e.g. /api/projects, to advertise the serving daemon).
  let boundPort = 0;
  const dpDir = path.join(projectRoot, ".deeppairing");
  const daemonInfoFile = path.join(dpDir, "daemon.json");
  // #425 review — per-instance identity stamped into daemon.json. The pid alone
  // can't prove ownership: in-process daemons (tests, the factory seam) share a
  // pid, and pids get reused. cleanup() unlinks daemon.json only while it still
  // names THIS instance — a daemon that lost the port, or bound a fallback,
  // must never delete the live daemon's discovery file.
  const instanceId = randomBytes(12).toString("hex");
  let operatorSecret: string | undefined;
  let remoteReview: Daemon["remoteReview"];

  // --- Session management ---

  const sessions = new Map<string, FileStore>();
  const sessionMeta = new Map<string, SessionMeta>();
  // C-3 — sessions with a LIVE registered wrapper (added on /register, removed
  // on /unregister), distinct from the `sessions` data map which is retained
  // after unregister so the UI can keep reading. Idle-shutdown keys on this set
  // + the client count; `sessions.size` is monotonic and never reaches 0, which
  // is why the daemon used to leak a process per project forever.
  const activeSessions = new Set<string>();
  const standaloneCloseout: StandaloneCloseout = new StandaloneCloseout(projectRoot, (sessionId) => sessions.get(sessionId),
    undefined, (sessionId, endedAt) => {
      remoteReview?.grants.revoke(sessionId);
      // The marker is already durable. Each notification is best-effort.
      // #711 gate 4 — tabs open on this review learn End from this push, not
      // by polling; a tab that connects later reads the marker on connect.
      try {
        broadcast(sessionId, { type: "review_ended", sessionId, endedAt, code: ERROR_CODES.session_ended });
      } catch (error) {
        log(`[end-review] Failed to notify companion tabs: ${errorMessage(error)}`);
      }
      try {
        sessions.get(sessionId)?.notifyStandaloneReviewEnded();
      } catch (error) {
        log(`[end-review] Failed to wake decision readers: ${errorMessage(error)}`);
      }
      try {
        pageWatcher.stopSession(sessionId);
      } catch (error) {
        log(`[end-review] Failed to stop page watches: ${errorMessage(error)}`);
      }
    }, (sessionId) => pageWatcher.drainQueuedSaves(sessionId),
    // #711 gate 1 — an approval End's reconcile recorded is announced like a
    // resolve's: one `ledger_write` per pick (the broadcast tap counts it).
    (sessionId, recorded) => {
      broadcast(sessionId, { type: "ledger_write", kind: "approved", description: recorded.description, concept: recorded.concept, sourceArtifactId: recorded.artifactId });
    });
  const demoRuns = new Map<string, () => void>();
  // #470 — active allowances live ONLY here (O1). A restart ends every grant:
  // each registrationId embeds this instanceId.
  const stanceExceptions = new StanceExceptionRegistry({
    instanceId,
    projectRoot,
    broadcast: (sessionId, event) => broadcast(sessionId, event),
    getStore: (sessionId) => sessions.get(sessionId),
    now: stanceExceptionClock,
    monotonic: stanceExceptionMonotonic,
    log,
    fault: stanceExceptionFault,
  });

  // #680 slice 3 — the file watch behind live file-backed page artifacts. It
  // re-syncs on every artifact-changing broadcast (below), on registration,
  // and stops a session's watches when its wrapper leaves.
  const pageWatcher: PageWatcher = new PageWatcher({
    projectRoot,
    getStore: (sessionId) => sessions.get(sessionId),
    broadcast: (sessionId, event) => broadcast(sessionId, event),
    // #679 — a standalone (CLI) review has no wrapper lease; its pages are
    // watched while the daemon holds the session and its review has not ended.
    isSessionLive: (sessionId) => {
      if (!isStandaloneSessionForProject(sessionId, projectRoot)) return activeSessions.has(sessionId);
      try {
        return sessions.has(sessionId) && standaloneCloseout.state(sessionId).state !== "ended";
      } catch (error) {
        log(`[page-watch] session ineligible: ${errorMessage(error)}`);
        return false;
      }
    },
    admitWatchedWrite: (sessionId) => isStandaloneSessionForProject(sessionId, projectRoot)
      ? standaloneCloseout.admitWatchedWrite(sessionId)
      : undefined,
    log,
    ...(pageWatchOverrides ?? {}),
  });
  const PAGE_WATCH_SYNC_EVENTS = new Set<string>(["artifact_created", "artifact_updated", "artifact_content_updated", "daemon_resumed"]);
  const pageWatchSyncPending = new Set<string>();
  function schedulePageWatchSync(sessionId: string): void {
    if (sessionId.startsWith("demo_") || pageWatchSyncPending.has(sessionId)) return;
    pageWatchSyncPending.add(sessionId);
    // Deferred: a broadcast fires mid-mutation; sync reads the settled store.
    queueMicrotask(() => {
      pageWatchSyncPending.delete(sessionId);
      try { pageWatcher.sync(sessionId); } catch (err) { log(`[page-watch] sync failed: ${errorMessage(err)}`); }
    });
  }

  // #711 — reconciliation completes half-applied operations, which writes the
  // session. A standalone review admits it like any other writer: a closing or
  // ended review (or an unreadable marker) skips it, and an exact replay of the
  // operation can still finish it while the review is open.
  function reconcileAdmittedOperations(sessionId: string, store: FileStore): void {
    if (!isStandaloneSessionForProject(sessionId, projectRoot)) {
      void stanceExceptions.reconcile(sessionId, store);
      return;
    }
    let release: (() => void) | undefined;
    try {
      release = standaloneCloseout.admitWrite(sessionId);
    } catch {
      release = undefined;
    }
    if (!release) {
      log(`[stance-exception] reconcile skipped for ${sessionId}: the standalone review is not open`);
      return;
    }
    void stanceExceptions.reconcile(sessionId, store)
      .catch((error: unknown) => log(`[stance-exception] reconcile ${sessionId} failed: ${errorMessage(error)}`))
      .finally(release);
  }

  function createSession(sessionId: string): FileStore {
    log(`Creating session: ${sessionId}`);
    const store = new FileStore(projectRoot, sessionId);
    sessions.set(sessionId, store);
    store.onPendingCommentSaveFailureChange((unsaved) => {
      if (disposed || sessions.get(sessionId) !== store) return;
      broadcast(sessionId, { type: "comment_save_status", unsaved });
    });
    // #470 (§7) — startup reconciliation: finish any admitted operation a
    // crash left without completedAt, through the session's operation queue.
    if (!sessionId.startsWith("demo_")) reconcileAdmittedOperations(sessionId, store);
    // R1: count session starts so "N sessions deep" stats become real.
    // Demo sessions are excluded — they're throwaway proof of the hook,
    // not pairing work worth measuring.
    if (!sessionId.startsWith("demo_")) {
      try { recordMetricEvent(projectRoot, { kind: "session_started" }); } catch {}
    }
    return store;
  }

  // U0.6 — Default session resolver for the public web UI. Returns the first
  // active session if one exists; returns NULL otherwise. Crucially, this no
  // longer creates a session on demand — that was the source of orphan
  // `session_${Date.now()}` directories that appeared whenever the UI loaded
  // before any MCP wrapper had registered. Now: no wrapper, no session.
  function getDefaultStoreOrNull(): FileStore | null {
    const first = sessions.values().next().value;
    return first ?? null;
  }

  // --- Session-scoped WebSocket broadcast ---

  const wsClients = new Map<string, Set<WebSocket>>();
  // Also keep a global set for the "all sessions" view
  const globalClients = new Set<WebSocket>();

  // #168 — money-shot replay. The demo's hero moment (`preflight_blocked` at
  // t+5s) is a transient broadcast, NOT part of a session's persisted state, so
  // a tab opened after t+5s (the human clicks the printed URL a few seconds
  // late) reconnects, gets the artifact/ledger state via `connected`, and MISSES
  // the block toast — the entire point of the demo. We stash the last
  // preflight_blocked per DEMO session and replay it to any late-joining WS
  // client. Only demo sessions (throwaway) and only this one event type — real
  // pairing toasts are live signals we must never resurrect on reconnect.
  const demoReplayEvents = new Map<string, Record<string, unknown>>();
  /** #460 — monotonic per-session revision (see broadcast()), with a random
   *  per-process epoch (#464 review: the counter restarts on a daemon restart). */
  const sessionRevisions = new Map<string, number>();
  const revisionEpoch = randomBytes(6).toString("hex");

  function broadcast(sessionId: string, event: any): void {
    let outgoing = event;
    if (PAGE_WATCH_SYNC_EVENTS.has(event?.type)) schedulePageWatchSync(sessionId);
    // #460 — the per-session CHANGE signal /api/active-sessions publishes. A
    // tab bound to session A only receives A's broadcasts, so it learns that a
    // SIBLING changed from this counter in the 10s session poll and re-fetches
    // that sibling. Bumped only for events that change what a session's
    // artifacts/comments/requests say (status changes and comments included,
    // which the artifact count misses); heartbeats and toasts never bump it.
    if (REVISION_EVENTS.has(event?.type)) {
      sessionRevisions.set(sessionId, (sessionRevisions.get(sessionId) ?? 0) + 1);
    }

    // Q2: the gate firing must OUTLIVE the toast. Persist FIRST, before the
    // fan-out, so the durable entry's server-assigned id can ride the wire with
    // the event. Q2 review item 11 — that id is the whole point: pre-fix the
    // client deduped on `rejectedAt`, which a real `preflight_blocked` payload
    // never carries (it isn't in the match shape), so identity silently fell
    // through to client-vs-server timestamp equality — and a block that arrived
    // live WHILE hydrate() was in flight appended twice and inflated the unread
    // count. One server id, generated at the one persistence site, settles it.
    // Demo sessions are refused inside recordPreflightBlock, so the demo keeps
    // its id-less event and its replay path is untouched.
    try {
      const entry = recordPreflightBlock(projectRoot, sessionId, event);
      if (entry) outgoing = { ...event, blockId: entry.id, at: entry.at };
      // #470 — the in-memory binding a grant is made from (never the file).
      stanceExceptions.noteBlock(entry, event);
    } catch {
      // Losing the record must never break a broadcast.
    }

    if (sessionId.startsWith("demo_") && outgoing?.type === "preflight_blocked") {
      demoReplayEvents.set(sessionId, outgoing);
    }
    const data = JSON.stringify({ ...outgoing, sessionId });

    // Send to session-specific clients
    const sessionClients = wsClients.get(sessionId);
    if (sessionClients) {
      for (const ws of sessionClients) {
        try { ws.send(data); } catch { sessionClients.delete(ws); }
      }
    }

    // Send to global (all-sessions) clients
    for (const ws of globalClients) {
      try { ws.send(data); } catch { globalClients.delete(ws); }
    }

    // R1: local telemetry. Broadcast is the canonical point where every
    // daemon-side metric-worthy event passes through, so we tap it once here
    // (the pure mapping lives in store/metrics-tap.ts so it's unit-testable).
    try {
      recordBroadcastMetric(projectRoot, sessionId, event);
    } catch {
      // Telemetry must never break a broadcast.
    }

  }

  /**
   * B1 — broadcast an event to EVERY connected client exactly once. The naive
   * "loop sessions calling broadcast(sid, …)" pattern delivered N_sessions + 1
   * copies to each global (no-session) client — broadcast() already fans out to
   * globalClients — and recorded the metric N times. Session clients get the
   * event stamped with their own sessionId (matching the old per-session sends);
   * global clients get it once with sessionId: null.
   */
  function broadcastAll(event: any): void {
    for (const [sid, sessionClients] of wsClients) {
      const data = JSON.stringify({ ...event, sessionId: sid });
      for (const ws of sessionClients) {
        try { ws.send(data); } catch { sessionClients.delete(ws); }
      }
    }
    const globalData = JSON.stringify({ ...event, sessionId: null });
    for (const ws of globalClients) {
      try { ws.send(globalData); } catch { globalClients.delete(ws); }
    }
    try {
      recordBroadcastMetric(projectRoot, "__all__", event);
    } catch {
      // Telemetry must never break a broadcast.
    }
  }

  function getClientCount(): number {
    let count = globalClients.size;
    for (const clients of wsClients.values()) count += clients.size;
    return count;
  }

  // --- Auto-shutdown ---
  // (The 30s cadence `setInterval(checkAutoShutdown, 30000)` stays in
  // index.ts — timers that only exist to run forever belong to the entry.)

  let shutdownTimer: ReturnType<typeof setInterval> | null = null;
  let disposed = false;

  // #168 — demo-aware idle grace. A `deeppairing demo` run creates a demo
  // session but registers NO wrapper (activeSessions stays empty) and, once the
  // CLI exits, holds NO WS client — so the plain idle check would shut the
  // daemon down 60s later and the printed URL would die (connection refused) if
  // the human clicked it even a minute late. We chose a SERVER-SIDE grace over
  // holding the CLI open: bug #168.2 requires the `demo` command to EXIT cleanly
  // (a foreground hold reintroduces exactly the pinned-loop feel we just fixed),
  // and the grace keeps the command's fire-and-forget shape while giving the
  // daemon a demo-aware lifetime. 10 minutes is comfortably longer than "click
  // the link I just printed" without leaking a daemon for the rest of the day.
  const DEMO_IDLE_GRACE_MS = 10 * 60_000;

  function demoGraceActive(nowMs = Date.now()): boolean {
    // Key off the `demo_` sessionId prefix — the same demo-session marker #193
    // established (FileStore.isDemoSession = sessionId.startsWith("demo_")) and
    // that the replay stash below and the /api/demo/run eviction already use.
    for (const [sessionId, meta] of sessionMeta.entries()) {
      if (!sessionId.startsWith("demo_")) continue;
      const createdAt = Date.parse(meta.registeredAt);
      if (Number.isNaN(createdAt)) continue;
      if (nowMs - createdAt < DEMO_IDLE_GRACE_MS) return true;
    }
    return false;
  }

  function checkAutoShutdown(): void {
    // WebSocket close callbacks can arrive after dispose() has cleared the
    // timers. They must not re-arm idle cleanup against released stores.
    if (disposed) return;
    // #168 — while a freshly-created demo session is inside its grace window,
    // hold the daemon open even with no clients so a late click on the printed
    // URL still connects. The 30s cadence (index.ts) re-invokes this, so once
    // the grace expires the normal 60s idle shutdown proceeds on the next tick.
    const keepStandaloneAlive = () => demoGraceActive() || !!remoteReview?.grants.hasLiveAccess();
    if (activeSessions.size === 0 && getClientCount() === 0 && keepStandaloneAlive()) {
      if (shutdownTimer) { clearTimeout(shutdownTimer); shutdownTimer = null; }
      return;
    }
    if (activeSessions.size === 0 && getClientCount() === 0) {
      if (!shutdownTimer) {
        log("No active sessions or clients — will shut down in 60s if still idle");
        shutdownTimer = setTimeout(() => {
          // #168 — the callback MUST re-check the demo grace too, not just
          // idleness. A timer armed while idle can fire AFTER a `deeppairing
          // demo` run created an in-grace session in the intervening window
          // (warm-adopt path: no cold spawn, no WS client) — without this
          // check it would exitProcess(0) despite just printing "URL stays
          // live ~10 minutes". /api/demo/run also calls checkAutoShutdown() to
          // disarm this timer immediately, but this guard is the backstop for
          // any arm/fire race the eager disarm doesn't cover.
          if (activeSessions.size === 0 && getClientCount() === 0 && !keepStandaloneAlive()) {
            log("Auto-shutting down (idle)");
            // I5 — same close gap as the signal handlers: free the port before
            // the flush so an incoming daemon can rebind immediately.
            releaseListenSocket();
            cleanup();
            exitProcess(0);
          }
          shutdownTimer = null;
        }, 60000);
      }
    } else if (shutdownTimer) {
      clearTimeout(shutdownTimer);
      shutdownTimer = null;
    }
  }

  // --- Build the HTTP app ---

  const app = new Hono();
  if (remoteReviewOrigin) {
    const grants = new RemoteReviewGrants({
      projectRoot,
      getOpenIncarnation: (sessionId) => {
        const store = sessions.get(sessionId);
        return store && standaloneCloseout.state(sessionId).state === "open" ? store : undefined;
      },
    });
    remoteReview = {
      origin: remoteReviewOrigin,
      grants,
      enableOperator: (port) => {
        if (operatorSecret) return;
        const secret = randomBytes(32).toString("hex");
        try {
          publishOperatorCapability(projectRoot, instanceId, { port, secret });
          operatorSecret = secret;
        } catch {
          log("[remote-review] Terminal invitations are unavailable because private operator storage could not be verified.");
        }
      },
      app: createRemoteReviewRoutes({
        origin: remoteReviewOrigin,
        grants,
        readSnapshot: (sessionId, store) => projectRemoteReviewSnapshot(sessionId, store.getArtifacts()),
      }),
    };
    // The remote namespace belongs only to the separate listener. Refuse it
    // here rather than letting it fall through to the local SPA.
    app.use("*", async (c, next) => {
      if (c.req.path === "/remote" || c.req.path.startsWith("/remote/")) return c.notFound();
      return next();
    });
  }

  // CORS for localhost
  app.use("/*", cors({
      // D5 — vscode-webview:// ONLY (see origin-policy.ts). Loopback-origin
      // reflection let any local web page read responses cross-origin —
      // including the served HTML with the injected bearer token.
      origin: (origin) => corsAllowedOrigin(origin) as unknown as string,
    }));

  // Top-level guards (body-size cap + DNS-rebinding Host check) applied to the
  // ROOT app BEFORE any sub-app mount, so coverage is order-independent rather
  // than depending on the sub-app middleware leaking upward by mount order.
  // The body cap MEASURES the stream (chunked-safe), unlike the prior
  // header-only check. See http/guards.ts. This call site is the ONLY 64KB cap
  // covering the root-level routes (/api/evict, /api/demo/run, the internal
  // routes) — regression-pinned by create-daemon.test.ts.
  applyTopLevelGuards(app, { maxBodyBytes: 64 * 1024 });
  if (remoteReview) {
    app.route("/api/remote-review", createRemoteOperatorRoutes({
      projectRoot,
      origin: remoteReview.origin,
      grants: remoteReview.grants,
      daemonToken: daemonAuthToken,
      getOperatorSecret: () => operatorSecret,
      getSessionTitle: (sessionId) => sessionMeta.get(sessionId)?.title,
    }));
  }

  const companionPresence = new CompanionPresence();
  // Browser hydration acknowledgement only: no durable application mutation,
  // wrapper registration or activity stamp. The nonce names one live socket.
  app.post("/api/companion-presence/:sessionId/hydrated", async (c) => {
    if (c.req.header("Authorization") !== `Bearer ${daemonAuthToken}`) {
      return c.json({ error: "Authorization required" }, 401);
    }
    if (c.req.header("X-Project-Hash") !== daemonProjectHash) {
      return c.json({ error: "Project mismatch" }, 403);
    }
    const sessionId = c.req.param("sessionId");
    const body = await c.req.json().catch(() => null);
    if (typeof body?.nonce !== "string" || !companionPresence.acknowledge(sessionId, body.nonce)) {
      return c.json({ error: "Snapshot connection is no longer current" }, 409);
    }
    return c.json({ hydrated: true });
  });

  // Mount internal daemon routes (for MCP wrappers).
  // II1 — pass authToken so every /api/internal/* requires Authorization.
  const daemonRoutes = createDaemonRoutes(
    sessions, sessionMeta, createSession, broadcast, log, projectRoot, daemonAuthToken, activeSessions, stanceExceptions,
    () => {
      // A CLI can attach just before an already-armed timer fires. Give the
      // returned link a fresh normal idle interval without a wrapper lease.
      if (shutdownTimer) clearTimeout(shutdownTimer);
      shutdownTimer = null;
      checkAutoShutdown();
      return boundPort;
    },
    (sessionId, event) => {
      if (event === "registered") schedulePageWatchSync(sessionId);
      // Teardown mirrors eligibility: sync stops the session's watches unless
      // it is still live without the wrapper (a loaded standalone review).
      else pageWatcher.sync(sessionId);
    },
    standaloneCloseout,
    companionPresence,
  );
  app.route("/", daemonRoutes);

  // Mount public web UI routes (for browser)
  // Pass a session-lookup function so each request routes to the correct store.
  // Returns null when no session matches AND none exist — routes treat null as
  // "no active session" rather than silently spawning one. This is the
  // U0.6 prevention layer: the UI can't accidentally create orphan sessions
  // just by loading localhost:3847 before Claude Code is up.
  const publicRoutes = createHttpRoutes(
    (sessionId?: string) => {
      if (sessionId) {
        const store = sessions.get(sessionId);
        // AA4 — when the browser explicitly sent X-Session-Id, NEVER fall
        // back to the default store. Pre-AA4 a stale-tab sessionId from a
        // pre-restart daemon would route into the new daemon's first
        // arbitrary session via getDefaultStoreOrNull. Now we return null
        // and the route degrades to the no_active_session response,
        // surfacing the desync instead of silently corrupting state.
        // The X-Project-Hash check (added to createHttpRoutes) catches
        // the cross-project case earlier with a louder 403; this is the
        // belt-and-suspenders for clients that don't yet send the hash.
        return store ?? null;
      }
      return getDefaultStoreOrNull();
    },
    projectRoot,
    (event, sessionId) => {
      // Session-scoped broadcast for public routes
      if (sessionId) {
        broadcast(sessionId, event);
      } else {
        // No-session fallback: one copy per client (the old loop-over-sessions
        // duplicated to global clients N times and multi-counted metrics).
        broadcastAll(event);
      }
    },
    log,
    // III5 — pass the daemon's bearer token so /api/prompts requires
    // Authorization. The browser receives this token via the
    // window.__deepPairingToken injection in the index.html serve path
    // (see static-serve block below).
    daemonAuthToken,
    // #151 — snapshot every registered session's IN-MEMORY decisions +
    // artifacts so GET /api/decisions reflects a decision the instant it is
    // recorded/resolved, not after the debounced flush lands on disk. The
    // `sessions` map deliberately retains stores after /unregister — those
    // in-memory copies are still at least as fresh as their files, so live-
    // wins-by-sessionId stays correct for them too. A single failing store is
    // skipped (that session falls back to the disk scan) rather than losing
    // the live view for every other session.
    (): LiveDecisionSource[] => {
      const out: LiveDecisionSource[] = [];
      for (const [sessionId, store] of sessions.entries()) {
        try {
          const state = store.getFullState(standaloneCloseout.readOptions(sessionId));
          out.push({ sessionId, decisions: state.decisions, artifacts: state.artifacts });
        } catch (err) {
          log(`[decisions] live snapshot failed for ${sessionId}, using disk: ${err}`);
        }
      }
      return out;
    },
    stanceExceptions,
    standaloneCloseout,
  );
  app.route("/", publicRoutes);

  // N2.1: daemon identity endpoint so multi-project clients can verify they're
  // adopting the right daemon before trusting a port (avoids cross-project
  // adoption when daemon.json has been deleted). Includes projectRoot + port.
  // MP1 — count items waiting on the human across ALL of this daemon's sessions.
  // This is exactly "your turn": draft reviewable artifacts you must Approve/
  // Revise/Reject/Dismiss. Mirrors the web lib/pending.ts rule so the cross-
  // project badge matches the in-app PendingBanner. Advertised on
  // /api/daemon-info so the discovery sweep can show a per-project "agent
  // waiting" count without the browser polling every daemon.
  //
  // A human's own unanswered question is deliberately NOT counted: that's the
  // AGENT's turn (you asked, it owes the answer), and TurnIndicator already
  // surfaces it as a violet "waiting on the agent" badge. Counting it here made
  // the "waiting on YOU" badge stay lit on something you can't action — see the
  // matching exclusion in lib/pending.ts.
  // #175 — `changeset` joins the set (a draft changeset awaits your review),
  // matching lib/pending.ts's REVIEWABLE_TYPES and the MCP PENDING_DRAFT_TYPES so
  // the in-app "waiting on you" count and this cross-project daemon badge agree.
  // P3 — `explainer` LEFT the set (it briefly joined in #190): it is
  // acknowledge-only ("Got it" / "Ask more", no verdict), so a badge lit on an
  // unread walk-through claimed work was owed that isn't. Mirrors
  // PENDING_DRAFT_TYPES + lib/pending.ts's REVIEWABLE_TYPES.
  // #570 — informational debriefs, like explainers, do not await a verdict.
  // A parity test pins this set to the server/web pending classifiers.
  // #680 — a draft `page` awaits a verdict too.
  // #849 — the set + predicate now live in ONE place (mcp/tools/types.ts
  // isDraftAwaitingReview), shared with the context bank's "needs you" count.
  // #711 — a review whose End marker is durable owes nothing, even while its
  // warm store stays installed. state() throws on a damaged marker, which the
  // callers' per-store catch turns into a skip (fail closed, like the catalog).
  function endedStandalone(store: FileStore): boolean {
    const sessionId = store.getSessionId();
    return isStandaloneSessionForProject(sessionId, projectRoot) && standaloneCloseout.state(sessionId).state === "ended";
  }

  function computeDaemonPendingCount(): number {
    let n = 0;
    for (const store of sessions.values()) {
      try {
        if (endedStandalone(store)) continue;
        // PP4 — getArtifacts() is the in-memory array; getFullState() additionally
        // re-read preferences.json from disk per session (via getSessionMemory) +
        // ran getEngagementMetrics — all unused here, and this runs per
        // /api/daemon-info poll across every session.
        for (const a of store.getArtifacts()) {
          if (isDraftAwaitingReview(a)) n++;
        }
      } catch { /* skip a store that can't render state */ }
    }
    return n;
  }

  // #192 (serving H1) — enumerate unanswered human questions across all of this
  // daemon's sessions, using the SAME per-question predicate every UI surface and
  // the first-call hint / check_feedback carryover use (collectUnansweredQuestions
  // — the queue's single definition). This is the INVERSE of pendingCount: those
  // are the AGENT's turn (a question the human asked, still owed an answer). The
  // cross-project switcher and the "waiting for Claude" affordance read it so a
  // question outliving its run stays visible.
  function computeDaemonUnansweredCount(): number {
    let n = 0;
    for (const store of sessions.values()) {
      try {
        if (endedStandalone(store)) continue;
        // PP4 — getComments() is the in-memory array; getFullState() would
        // additionally re-read preferences.json from disk per session on every
        // /api/daemon-info poll (the sibling pendingCount path dodges this too).
        n += collectUnansweredQuestions(store.getComments()).length;
      } catch { /* skip a store that can't render state */ }
    }
    return n;
  }

  function localDaemonIdentity(): DaemonIdentity {
    // AA4 — projectHash is the value the browser must send back in
    // X-Project-Hash for any X-Session-Id'd request. Advertised here so a
    // future client can verify before sending mutations.
    // MP1 — pendingCount drives the cross-project "agent waiting" badge.
    // #136 — advertise the running daemon's SERVER_VERSION so a freshly-updated
    // wrapper's ensureDaemon can tell "this daemon is running OLD code" and
    // restart it instead of silently adopting the stale process. This is the
    // authoritative source (daemon.json mirrors it for a no-HTTP probe).
    // #848 — deepLinkProjectGuard: this daemon's companion strips a deep link
    // whose `project=` is not its hash (web/src/main.tsx), so an inbox in
    // another project may link here directly.
    return { pid: process.pid, projectRoot, projectHash: daemonProjectHash, startedAt, version, pendingCount: computeDaemonPendingCount(), deepLinkProjectGuard: true };
  }

  app.get("/api/daemon-info", (c) => {
    return c.json({ ...localDaemonIdentity(), unansweredQuestionCount: computeDaemonUnansweredCount() });
  });

  // MP1 (multi-project spike) — discover every live deepPairing daemon so the
  // SPA can offer a one-page project switcher. The browser can't quickly sweep
  // 128 ports itself, so the daemon does it server-side (reusing the same
  // probeDaemonIdentity used by `deeppairing list`) and returns the peers
  // together with the serving daemon. This is a read-only endpoint (no session data),
  // so it's exempt from the X-Project-Hash gate like /api/daemon-info.
  // B1 — the sweep is expensive (PORT_SPAN=128 parallel probes, and every live
  // peer daemon answers /api/daemon-info), and every visible tab polls this
  // endpoint. Uncached that's ~1,500 socket attempts/min per tab, cross-traffic
  // multiplying across daemons. Cache the sweep daemon-side so all tabs share one
  // sweep per TTL window; a switcher badge lagging ≤15s is imperceptible.
  // D6 (P3) — TTL 35s > the 30s browser poll: review-caught, TTL == poll is a
  // knife-edge race (the cache is stamped at sweep COMPLETION; sub-second
  // sweeps made hit/miss a coin flip). 35s makes every poll deterministically
  // ride the cache (sweep cadence settles at 60s). Freshness where it matters
  // comes from the ?fresh=1 bypass the dropdown-open refresh sends.
  const PROJECTS_SWEEP_TTL_MS = 35_000;
  type ProjectsSweep = { at: number; payload: ReturnType<typeof projectsPayload> };
  let projectsSweepCache: ProjectsSweep | null = null;
  // Single-flight: concurrent requests during a sweep share the same promise
  // instead of each launching their own 128-probe fan-out.
  let projectsSweepInFlight: Promise<ProjectsSweep> | null = null;

  async function readProjectsSweep(fresh: boolean): Promise<ProjectsSweep["payload"]> {
    // fresh=1 bypasses the TTL but still rides a <2s-old result — CORS blocks
    // cross-origin READS, not request execution, so without this floor a
    // drive-by page could force back-to-back 128-probe sweeps.
    const maxAge = fresh ? 2_000 : PROJECTS_SWEEP_TTL_MS;
    let sweep = projectsSweepCache;
    // A poll arriving during an explicit refresh should share its result,
    // even if the old sweep is still within the normal cache window.
    if (projectsSweepInFlight) {
      sweep = await projectsSweepInFlight;
    } else if (!sweep || Date.now() - sweep.at >= maxAge) {
      projectsSweepInFlight = sweepProjects().finally(() => {
        projectsSweepInFlight = null;
      });
      sweep = await projectsSweepInFlight;
    }
    // A sweep may have completed before the listener bound. Refresh just the
    // local entry, keeping the peer snapshot and its original cache deadline.
    if (sweep.payload.selfPort !== boundPort) {
      sweep.payload = projectsPayload(sweep.payload.projects);
    }
    return sweep.payload;
  }

  app.get("/api/projects", async (c) => {
    const payload = await readProjectsSweep(c.req.query("fresh") === "1");
    return c.json(payload);
  });

  // #848 — the companion credential check (constant-time).
  function hasCompanionToken(header: string | undefined): boolean {
    if (!header) return false;
    const a = Buffer.from(header);
    const b = Buffer.from(companionToken);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  /** Bearer + this daemon's hash, checked here rather than inherited from
   *  mount-order middleware. Null when both pass. */
  function inboxGate(c: Context): Response | null {
    if (c.req.header("Authorization") !== `Bearer ${daemonAuthToken}`) {
      return c.json({ error: "Authorization required to read the inbox.", code: ERROR_CODES.daemon_auth_required }, 401);
    }
    if (c.req.header("X-Project-Hash") !== daemonProjectHash) {
      return c.json({ error: "Project mismatch", code: ERROR_CODES.project_hash_mismatch }, 403);
    }
    return null;
  }

  // #848 — the CROSS-PROJECT INBOX (store/inbox.ts). A derived read over the
  // context bank's DISK scan (item data — no daemon-to-daemon fetch) and the
  // /api/projects sweep above (which projects are live, on which port). The
  // bank walk is cached for INBOX_BANK_TTL_MS (> the 30s poll) and the sweep
  // for 35s, so polls share one walk per window; a poll that lands after
  // expiry DOES re-walk (see store/__tests__/inbox-cost.test.ts).
  //
  // SCOPE (Sol, #869): other projects' titles, worker labels, roots, names and
  // hashes are COMPANION-ONLY. Bearer + hash alone (what a wrapper holds) gets
  // aggregate counts; the full rows also need the companion credential.
  app.get("/api/inbox", async (c) => {
    const refused = inboxGate(c);
    if (refused) return refused;
    const fresh = c.req.query("fresh") === "1";
    let peers: InboxPeer[] = [];
    try {
      peers = (await readProjectsSweep(fresh)).projects;
    } catch (err) {
      // No sweep = every peer reads as offline; the list itself still renders.
      log(`[inbox] project sweep failed: ${err}`);
    }
    let bank: ContextBank;
    try {
      // INBOX_BANK_TTL_MS (35s) outlives the 30s poll: one walk per window
      // for every tab, measured at ~130-175ms for 30 projects x 50 sessions.
      bank = getContextBank({ fresh, ttlMs: INBOX_BANK_TTL_MS });
    } catch (err) {
      log(`[inbox] bank read failed, using this project only: ${err}`);
      bank = { generatedAt: new Date().toISOString(), projects: [], totals: { projects: 0, sessions: 0, openDecisions: 0, needsYou: 0, waitingOnAgent: 0, staleProjects: 0 }, staleAfterDays: 21 };
    }
    const selfSessions: InboxLiveSession[] = [];
    for (const [sessionId, store] of sessions.entries()) {
      try {
        const meta = sessionMeta.get(sessionId);
        // Only an explicit or #857-derived session label (never meta.title, which
        // SessionNameLatch auto-latches from the first artifact's title and would
        // violate inbox.ts's no-artifact-title rule or shadow a narrated debrief).
        // Explicit/derived labels stay memory-only (routes.ts); peers are read from
        // disk without daemon-to-daemon calls (inbox.ts), so peers only populate
        // sessionLabel when narrated.
        const named = meta?.label && meta.label.trim() && meta.label !== sessionId ? meta.label : "";
        const label = named.trim().slice(0, 200);
        selfSessions.push({
          sessionId,
          ...(label ? { label } : {}),
          artifacts: store.getArtifacts(),
          unansweredQuestionCount: collectUnansweredQuestions(store.getComments()).length,
          ended: endedStandalone(store),
        });
      } catch {
        // A store that can't render (damaged end marker) falls back to its disk row.
      }
    }
    const inbox = buildInbox({
      bank,
      peers,
      self: { projectRoot, projectHash: daemonProjectHash, port: boundPort, version, sessions: selfSessions },
      portWindow: { base: BASE_PORT, span: PORT_SPAN },
    });
    if (hasCompanionToken(c.req.header(COMPANION_TOKEN_HEADER))) return c.json({ scope: "full", ...inbox });
    return c.json(inboxCountsOnly(inbox));
  });

  // #848 — click-time identity check for a peer row. The browser cannot read
  // another daemon's /api/daemon-info cross-origin (CORS), so it asks its own
  // daemon to probe that one port right now: still the expected project, and
  // still enforcing the deep-link project check? Companion-only, like the rows
  // it serves; one loopback probe of one in-window port per click.
  app.get("/api/inbox/verify", async (c) => {
    const refused = inboxGate(c);
    if (refused) return refused;
    if (!hasCompanionToken(c.req.header(COMPANION_TOKEN_HEADER))) {
      return c.json({ error: "Companion credential required.", code: ERROR_CODES.daemon_auth_required }, 403);
    }
    const port = Number(c.req.query("port"));
    const hash = c.req.query("hash") ?? "";
    if (!Number.isInteger(port) || port < BASE_PORT || port >= BASE_PORT + PORT_SPAN || !/^[0-9a-f]{8}$/.test(hash)) {
      return c.json({ verified: false });
    }
    // Match the localhost URL the user will open, even on dual-stack hosts.
    const identity = await probeDaemonIdentity(port, 1500);
    const verified = isGuardedDeepLinkTarget(identity, hash);
    return c.json({ verified });
  });

  function discoveredProject(port: number, identity: DaemonIdentity, isSelf: boolean) {
    const root = identity.projectRoot;
    const segs = root.split(/[\\/]/).filter(Boolean);
    // Switcher activity and open decisions come from a best-effort disk scan
    // for every project, so peers need only answer the identity request.
    const bank = summarizeProject(root);
    return {
      projectRoot: root,
      projectHash: projectHashOf(root),
      port,
      label: segs[segs.length - 1] ?? root,
      isSelf,
      // An older peer may omit its pending count or version.
      pendingCount: identity.pendingCount ?? 0,
      ...(typeof identity.version === "string" ? { version: identity.version } : {}),
      // Only advertise guarded deep links when the reported hash agrees.
      ...(isGuardedDeepLinkTarget(identity) ? { deepLinkProjectGuard: true as const } : {}),
      lastActivity: bank.lastActivity,
      openDecisionCount: bank.openDecisionCount,
    };
  }

  function projectsPayload(entries: ReturnType<typeof discoveredProject>[]) {
    const projects = entries.filter((entry) => !entry.isSelf && entry.port !== boundPort);
    if (boundPort) projects.push(discoveredProject(boundPort, localDaemonIdentity(), true));
    projects.sort((a, b) => a.label.localeCompare(b.label) || a.port - b.port);
    return { projects, selfPort: boundPort, selfHash: daemonProjectHash };
  }

  async function sweepProjects(): Promise<ProjectsSweep> {
    const probes: Array<Promise<{ port: number; identity: DaemonIdentity | null }>> = [];
    for (let port = BASE_PORT; port < BASE_PORT + PORT_SPAN; port++) {
      if (port === boundPort) continue;
      // Match the daemon listener (index.ts). Otherwise all 128 requests
      // spend part of their 300 ms budget resolving localhost and potentially
      // trying IPv6 before reaching the IPv4-only listener.
      probes.push(probeDaemonIdentity(port, 300, "127.0.0.1").then((identity) => ({ port, identity })));
    }
    const results = await Promise.all(probes);
    const entries = results.flatMap(({ port, identity }) =>
      identity ? [discoveredProject(port, identity, false)] : []);
    const payload = projectsPayload(entries);
    const sweep = { at: Date.now(), payload };
    projectsSweepCache = sweep;
    return sweep;
  }

  // AA3 — cooperative shutdown endpoint. The doctor's project-mismatch
  // remediation calls this BEFORE falling back to SIGTERM, so the squatter
  // daemon can:
  //   - flush its in-memory metrics (reviewLatencies → metrics.json)
  //   - broadcast `daemon_evicting` to its WS clients (the OTHER project's
  //     companion UI knows it's about to lose its socket)
  //   - exit cleanly so its process supervisor doesn't auto-respawn
  //     immediately, giving this project's daemon a window to claim the port
  //
  // Guards:
  //   - Localhost-only (the daemon already binds 127.0.0.1, but explicit).
  //   - X-DeepPairing-Confirm-Pid must match this process's pid. Defends
  //     against an attacker on the local machine probing the port and
  //     issuing the call against a stale PID — they'd need the actual
  //     current pid, which they get from /api/daemon-info.
  app.post("/api/evict", async (c) => {
    const confirmPid = c.req.header("X-DeepPairing-Confirm-Pid");
    if (confirmPid !== String(process.pid)) {
      return c.json(
        { error: `Confirm-pid ${confirmPid ?? "(none)"} does not match daemon pid ${process.pid}`, code: ERROR_CODES.evict_pid_mismatch },
        403,
      );
    }
    log(`[evict] requested for pid=${process.pid} project=${projectRoot} — flushing + broadcasting + exiting`);
    shutDownCooperatively("evicted_by_doctor");
    return c.json({ status: "evicting", pid: process.pid });
  });

  /**
   * The cooperative shutdown both /api/evict and the standalone stop route
   * use: broadcast, free the port, flush, exit after a short grace.
   */
  function shutDownCooperatively(reason: "evicted_by_doctor" | "standalone_stopped"): void {
    // Broadcast to every active session so the OTHER project's UI can
    // surface a banner instead of just losing its WS connection.
    for (const sid of sessions.keys()) {
      broadcast(sid, { type: "daemon_evicting", reason, projectRoot, pid: process.pid });
    }
    // I5 — release the HTTP LISTEN port NOW so THIS project's incoming daemon
    // (the doctor's project-mismatch remediation is racing to bind) doesn't hit
    // EADDRINUSE while we flush + hold the 250ms broadcast grace. closeWs:false —
    // the daemon_evicting frames above still need the WS clients open; freeing
    // the HTTP accept socket leaves already-upgraded connections untouched.
    releaseListenSocket({ closeWs: false });
    // Cleanup persists everything (forceFlush per session, including the
    // AA3 reviewLatencies → metrics.json round-trip).
    cleanup();
    // 250ms grace so broadcasts make it onto the wire before the process
    // dies. Fire the response first so the caller sees the success.
    evictTimer = setTimeout(() => exitProcess(0), 250);
  }

  // #807 — `deeppairing stop`: end this project's daemon when a standalone
  // review is done. Registered after the public sub-app mount, so (like
  // /api/evict, #161) the AA4 X-Project-Hash gate and the bearer gate already
  // run for it; the confirm-pid header guards a recycled pid the same way.
  // It never stops a daemon that a Claude Code (MCP) wrapper is still
  // registered with: those sessions keep their normal idle lifetime, and the
  // caller is told the daemon was left running.
  app.post("/api/standalone/stop", (c) => {
    const confirmPid = c.req.header("X-DeepPairing-Confirm-Pid");
    if (confirmPid !== String(process.pid)) {
      return c.json(
        { error: `Confirm-pid ${confirmPid ?? "(none)"} does not match daemon pid ${process.pid}`, code: ERROR_CODES.evict_pid_mismatch },
        403,
      );
    }
    if (activeSessions.size > 0) {
      log(`[standalone-stop] refused: ${activeSessions.size} live MCP session(s) still use this daemon`);
      return c.json({ status: "in_use", pid: process.pid, liveSessions: activeSessions.size });
    }
    if (evictTimer) return c.json({ status: "stopping", pid: process.pid });
    log(`[standalone-stop] requested for pid=${process.pid} project=${projectRoot} — flushing + broadcasting + exiting`);
    shutDownCooperatively("standalone_stopped");
    return c.json({ status: "stopping", pid: process.pid });
  });

  // O1a: skill-load detection. Two signals inform whether the agent is likely
  // wired up to actually call deepPairing tools:
  //   (a) Config signal — CLAUDE.md has the deepPairing marker, which means
  //       `node packages/mcp-server/dist/cli/init.js init` has run.
  //   (b) Runtime signal — any session has created an artifact recently, which
  //       proves the agent is picking up the pairing-protocol skill (since only
  //       MCP tool calls create artifacts).
  // Either signal flips `pairingProtocolSkillLikelyLoaded` to true. The UI uses
  // this to decide whether to show a "Claude isn't using deepPairing" banner.
  app.get("/api/skill-status", (c) => {
    const claudeMdPath = path.join(projectRoot, "CLAUDE.md");
    let claudeMdHasMarker = false;
    try {
      if (fs.existsSync(claudeMdPath)) {
        claudeMdHasMarker = fs.readFileSync(claudeMdPath, "utf-8").includes("<!-- deepPairing -->");
      }
    } catch {}

    // Runtime signal: scan live sessions for a recent artifact.
    const RECENT_WINDOW_MS = 10 * 60 * 1000;
    const now = Date.now();
    let recentArtifactActivity = false;
    let latestArtifactAt: string | null = null;
    for (const store of sessions.values()) {
      const artifacts = store.getArtifacts();
      for (const a of artifacts) {
        const t = new Date(a.createdAt).getTime();
        if (!Number.isFinite(t)) continue;
        if (!latestArtifactAt || t > new Date(latestArtifactAt).getTime()) {
          latestArtifactAt = a.createdAt;
        }
        if (now - t < RECENT_WINDOW_MS) {
          recentArtifactActivity = true;
        }
      }
    }

    const likely = claudeMdHasMarker || recentArtifactActivity;
    const evidence = likely
      ? claudeMdHasMarker
        ? recentArtifactActivity
          ? "CLAUDE.md carries the deepPairing marker AND the agent has created an artifact in the last 10 min"
          : "CLAUDE.md carries the deepPairing marker"
        : "the agent has created an artifact in the last 10 min (skill appears active)"
      : "no CLAUDE.md marker AND no artifact created in the last 10 min";

    return c.json({
      claudeMdHasMarker,
      recentArtifactActivity,
      latestArtifactAt,
      pairingProtocolSkillLikelyLoaded: likely,
      evidence,
    });
  });

  // P1: scripted demo session that proves the hook (concept-aware rejection
  // block) in under a minute. Creates a fresh session, walks it through a
  // rejection, then fires the hero preflight_blocked broadcast — all without
  // requiring Claude Code to be connected. This is the PMF-thesis validator:
  // a fresh-install user must SEE the block fire, not just read about it.
  app.post("/api/demo/run", (c) => {
    if (!isAllowedWsOrigin(c.req.header("Origin"), c.req.header("Host"))) {
      return c.json({ error: "Demo requests must come from the companion UI." }, 403);
    }
    // S5 — bound demo-session minting. This route is intentionally unauthenticated
    // (the cold-clone hero demo), so a loop could otherwise accumulate unbounded
    // in-memory sessions. Evict the oldest demo sessions to keep at most a handful.
    const MAX_DEMO_SESSIONS = 5;
    const sessionRoot = path.resolve(dpDir, "sessions");
    // Include previous daemon runs so restarting does not reset the disk cap.
    const diskIds = fs.existsSync(sessionRoot) ? fs.readdirSync(sessionRoot).filter(id => /^demo_\d+(?:_[a-f0-9]+)?$/.test(id)) : [];
    const demoIds = [...new Set([...diskIds, ...Array.from(sessions.keys()).filter(id => /^demo_\d+(?:_[a-f0-9]+)?$/.test(id))])].sort();
    while (demoIds.length >= MAX_DEMO_SESSIONS) {
      const oldest = demoIds.shift()!;
      demoRuns.get(oldest)?.();
      demoRuns.delete(oldest);
      sessions.get(oldest)?.dispose();
      const demoDir = path.resolve(sessionRoot, oldest);
      if (path.dirname(demoDir) !== sessionRoot) throw new Error("Invalid demo session path");
      fs.rmSync(demoDir, { recursive: true, force: true });
      sessions.delete(oldest);
      sessionMeta.delete(oldest);
      activeSessions.delete(oldest);
      demoReplayEvents.delete(oldest); // #168 — don't leak the stashed hero event
    }
    const sessionId = `demo_${Date.now()}_${randomBytes(4).toString("hex")}`;
    const store = createSession(sessionId);
    sessionMeta.set(sessionId, {
      title: "deepPairing demo",
      project: "demo",
      registeredAt: new Date().toISOString(),
    });
    demoRuns.set(sessionId, runDemoScript({ sessionId, store, broadcast }).cancel);
    // #168 — disarm any idle-shutdown timer already armed before this request:
    // the new demo session is inside its grace, so the daemon must not shut
    // down. checkAutoShutdown() sees demoGraceActive() and clears the timer
    // immediately rather than letting it fire and no-op (which also relies on
    // the callback's own !demoGraceActive() backstop above).
    checkAutoShutdown();
    return c.json({ sessionId, startedAt: new Date().toISOString() });
  });

  // S1 — the two root-app session reads + their X-Project-Hash gate, factored into
  // a testable builder (see daemon-routes.ts). Without the gate, a stale tab on a
  // daemon serving a DIFFERENT project could read this project's session list +
  // full state. Mounted on "/" like the other route groups.
  app.route("/", createActiveSessionRoutes(sessions, sessionMeta, daemonProjectHash, activeSessions, log, { epoch: revisionEpoch, counts: sessionRevisions },
    (sessionId) => isStandaloneSessionForProject(sessionId, projectRoot) ? standaloneCloseout.state(sessionId) : undefined,
    (sessionId) => stanceExceptions.hasSharedConnections(sessionId)));

  // --- Serve static web UI ---
  // Extracted to http/static-ui.ts so the bootstrap-injection contract (the
  // II2.2/II2.3 seam) is testable without booting this server. Registered after
  // the /api routes so they win the match.

  const __thisDir = path.dirname(fileURLToPath(import.meta.url));
  // F4 — this file lives one level deep (src/daemon/ resp. dist/daemon/), same
  // depth as the old daemon/index.ts home of this block, so the path math is
  // unchanged. The FLAT bundle candidate (web/ beside daemon.js in
  // claude-plugin/server) is unchanged too — esbuild emits a single ESM file at
  // the server root and import.meta.url resolves to THAT file for all inlined
  // modules.
  // E1 — two layouts: monorepo dist (../dist/web from src/, i.e. dist/web from
  // the compiled file) and the self-contained plugin bundle (web/ BESIDE the
  // bundled daemon.js). Mirrors daemon-lifecycle's daemon.js spawn fallback.
  const monorepoWebDist = path.join(__thisDir, "../../dist/web");
  const webDistCandidates = [monorepoWebDist, path.join(__thisDir, "web")];
  const webDistPath = webDistCandidates.find((p) => fs.existsSync(p)) ?? monorepoWebDist;

  mountStaticUi(app, {
    webDistPath,
    authToken: daemonAuthToken,
    projectHash: daemonProjectHash,
    companionToken,
    log,
  });

  // --- daemon.json / cleanup ---

  function cleanup(): void {
    if (operatorSecret) {
      removeOperatorCapability(projectRoot, instanceId, operatorSecret);
      operatorSecret = undefined;
    }
    // #680 slice 3 — no file-watch record may land after the final flush.
    try { pageWatcher.dispose(); } catch {}
    // Flush acknowledged writes even if a closeout is still draining. This
    // synchronous cleanup cannot interleave with the final marker commit.
    for (const [sessionId, store] of sessions) {
      try {
        if (endedStandalone(store)) continue;
        store.forceFlush();
      } catch (error) {
        // One corrupt/conflicted session must not strand every later session
        // or keep stale daemon discovery credentials on disk during shutdown.
        log(`[cleanup] failed to flush session ${sessionId}: ${errorMessage(error)}`);
      }
    }
    // Remove daemon info file — only if it still names THIS instance. The
    // field-exact re-read sits immediately before the unlink.
    try {
      const info = JSON.parse(fs.readFileSync(daemonInfoFile, "utf-8")) as { pid?: unknown; instanceId?: unknown };
      if (info?.pid === process.pid && info?.instanceId === instanceId) fs.unlinkSync(daemonInfoFile);
    } catch { /* absent, unreadable or not ours: leave it */ }
    // III9 — and the token sidecar, if we relocated the token off a non-POSIX
    // project dir (no-op when the token lived in daemon.json). Same rule: the
    // sidecar carries this daemon's own bearer token, which proves ownership.
    try {
      if (readTokenSidecar(projectRoot)?.authToken === daemonAuthToken) unlinkTokenSidecar(projectRoot);
    } catch {}
  }

  /** III3 — write `obj` to `file`, opening at mode 0600 so the TOCTOU window
   *  a chmod-after-write would leave never opens, then chmod defensively. Does
   *  NOT verify/throw on leaked bits — the caller decides where the secret-
   *  bearing file goes based on a measured FS-capability probe (III9). */
  function writeFile0600(file: string, obj: unknown): void {
    // H2-3 (#146) — was O_TRUNC + writeFileSync: NON-atomic. It truncated the
    // live file to 0 bytes FIRST, then wrote. An ENOSPC mid-write (the exact
    // failure the heartbeat guard now TOLERATES instead of exiting) left
    // daemon.json truncated to 0 bytes — dropping pid/port AND, where the token
    // lives in-repo, the authToken; DaemonClient's recovery re-read then
    // JSON.parse("")-threw. writeJsonAtomic writes a sibling temp then renames,
    // so a failed write leaves the previous valid file intact (never truncated).
    //
    // SECURITY: daemon.json can carry the bearer token, so it must be 0600. The
    // temp is created at mode 0600 BEFORE any content is written (a default-umask
    // temp then renamed would leak the token world-readable for the pre-rename
    // window, and rename preserves the SOURCE mode → the file would stay 0644).
    // O_EXCL|O_NOFOLLOW in the writer also preserves S1's refusal to follow a
    // pre-planted symlink at the (now random) temp path.
    writeJsonAtomic(file, obj, 2, { mode: 0o600 });
  }

  // III9 — token placement is decided once (the project dir's FS capability
  // can't change mid-process) and reused by every heartbeat write, so the
  // chmod probe runs a single time rather than every 30s.
  let tokenPlacementCached: "in-repo" | "sidecar" | null = null;
  function resolveTokenPlacement(): "in-repo" | "sidecar" {
    if (tokenPlacementCached) return tokenPlacementCached;
    tokenPlacementCached = tokenPlacement({
      platform: process.platform,
      // Windows mode bits are advisory; skip the probe and treat as in-repo.
      dirHonorsMode: process.platform === "win32" ? true : fsHonorsPosixMode(dpDir),
    });
    return tokenPlacementCached;
  }

  function writeDaemonInfo(port: number): void {
    // II1 — the bearer token lets DaemonClient call /api/internal/*. It must
    // land in a file only the same uid can read. III9 — WHERE that file lives
    // depends on whether the project's .deeppairing/ filesystem honors 0600.
    // #136 — stamp the running daemon's version into daemon.json so a wrapper's
    // ensureDaemon can read it WITHOUT an HTTP round-trip and decide whether to
    // adopt (same/newer) or restart (older/absent) the running daemon. Absence
    // of this field on a discovered daemon ⇒ pre-#136 build ⇒ definitely stale.
    const discovery = { pid: process.pid, instanceId, port, startedAt, projectRoot, version };
    try {
      fs.mkdirSync(dpDir, { recursive: true });

      if (resolveTokenPlacement() === "in-repo") {
        // ext4/APFS/Windows — original path: token lives in daemon.json @0600.
        writeFile0600(daemonInfoFile, { ...discovery, authToken: daemonAuthToken });
        return;
      }

      // III9 — the project dir is non-POSIX (WSL /mnt/c v9fs, NFS, SMB, FUSE):
      // chmod won't stick, so daemon.json can't safely hold the token. Split
      // discovery (non-sensitive — pid/port/projectRoot, no secret) from the
      // secret, and relocate the token to a guaranteed-POSIX per-user runtime
      // file. The daemon now STARTS here instead of dying, and the token still
      // lands somewhere only this uid can read.
      writeFile0600(daemonInfoFile, discovery); // token-less; world-readable is fine
      const sidecar = writeTokenSidecar(projectRoot, { authToken: daemonAuthToken, pid: process.pid, port });
      if (sidecar.refused) {
        // S1 — the sidecar dir/file was a symlink or owned by another uid; we
        // fail-closed (didn't write the token) rather than leak it. Loud, because
        // benign setups don't hit this — the per-user runtime dir is 0700.
        log(`[token] SECURITY: refused to write the bearer token to ${sidecar.path} — the sidecar path is a symlink or owned by another user (possible token-capture attempt). Sidecar auth is unavailable until this is cleared.`);
        process.stderr.write(`[deepPairing daemon] SECURITY: token sidecar path ${sidecar.path} is unsafe (symlink/foreign-owned); refused to write.\n`);
      } else if (sidecar.honored) {
        // Log once (placement is decided once; heartbeats re-enter here but the
        // path doesn't change). Cheap and useful for `doctor` post-mortems.
        log(`[token] .deeppairing is non-POSIX (chmod 0600 ignored) — bearer token relocated to ${sidecar.path} (mode 0600). Discovery (pid/port) stays in .deeppairing/daemon.json.`);
      } else {
        // Even the runtime dir couldn't enforce 0600 (very unusual). Degrade,
        // don't die: same-uid is the whole trust boundary on a single-dev box.
        log(`[token] WARN: no filesystem here honors 0600 (token file ${sidecar.path} = mode ${sidecar.mode.toString(8)}). Continuing — the bearer token is readable by same-uid processes on this machine.`);
      }
    } catch (err) {
      // A genuine write failure (unwritable dir, full disk) — surface to stderr
      // too so the wrapper's process-supervision sees it on cold start.
      const msg = errorMessage(err);
      log(`FATAL: writeDaemonInfo failed: ${msg}`);
      process.stderr.write(`[deepPairing daemon] FATAL: ${msg}\n`);
      throw err;
    }
  }

  // --- WebSocket server + authed upgrade path ---

  // WebSocket server (noServer: true — it rides index.ts's accept socket via
  // attachUpgradeHandler; it owns no LISTEN socket of its own, see I5).
  // The socket is send-only (every browser write is an HTTP route behind End
  // admission), so no inbound frame is legitimately large: cap them.
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });

  // GG2 — auth the WebSocket upgrade. Pre-GG2 the upgrade handler did
  // ZERO checks: no Origin, no X-Project-Hash, accepted any sessionId
  // from the URL. Combined with the (pre-GG1) 0.0.0.0 bind that meant
  // anyone on the LAN who guessed a sessionId got a real-time stream
  // of every artifact + comment + trace for that session. Even with
  // GG1's bind to 127.0.0.1, this is still defense-in-depth: a
  // malicious site the user visits could (with the right Origin) try
  // to upgrade against the daemon. Two checks:
  //   1. Origin must be missing (curl/test path) OR localhost.
  //      Browsers always send Origin on upgrade; cross-origin pages
  //      can't lie about it.
  //   2. X-Project-Hash query param (or header) must match the
  //      daemon's projectHash when the daemon was constructed with
  //      a projectRoot. Test fixtures without projectRoot get the
  //      back-compat path (no hash check).
  function attachUpgradeHandler(server: UpgradeCapableServer): void {
    server.on?.("upgrade", (request: any, socket: any, head: any) => {
      // With remote review enabled, enforce the same loopback Host boundary
      // for local HTTP and WebSocket requests. The remote listener has no upgrades.
      if (remoteReviewOrigin && !isLoopbackHost(request.headers?.host)) {
        socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
        socket.destroy();
        return;
      }
      if (!request.url?.startsWith("/ws")) {
        socket.destroy();
        return;
      }
      // Origin guard. D5 — same-origin or vscode-webview ONLY: WebSocket
      // ignores CORS, so this check is the ONLY thing between a hostile page
      // on another loopback port and a live artifact stream. The old
      // any-loopback policy let exactly that page in.
      const origin = request.headers?.origin as string | undefined;
      if (!isAllowedWsOrigin(origin, request.headers?.host as string | undefined)) {
        log(`[ws-upgrade] reject: disallowed Origin "${origin ?? "<none>"}" (host=${request.headers?.host ?? "<none>"})`);
        socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
        socket.destroy();
        return;
      }
      // Project-hash guard. Skip when the daemon wasn't constructed
      // with a projectRoot (test fixtures, plugin install with bad
      // cwd) — there's nothing to compare against.
      if (daemonProjectHash) {
        const url = new URL(request.url, "http://localhost");
        const sentHash =
          url.searchParams.get("projectHash") ||
          (request.headers?.["x-project-hash"] as string | undefined);
        // II2 — was back-compat-permissive: clients with no projectHash
        // fell through. Every shipped browser + the VSCode extension
        // now send it (HH1/HH4/HH5), so absence is now a signal of a
        // stale or hostile caller. Fail-closed.
        if (!sentHash || sentHash !== daemonProjectHash) {
          log(`[ws-upgrade] reject: project-hash ${sentHash ? "mismatch" : "missing"} (sent=${sentHash ?? "<none>"} daemon=${daemonProjectHash})`);
          socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
          socket.destroy();
          return;
        }
      }
      wss.handleUpgrade(request, socket, head, (ws) => {
        wss.emit("connection", ws, request);
      });
    });
  }

  wss.on("connection", (ws, request) => {
    // Parse sessionId from query: /ws?sessionId=xxx
    const url = new URL(request.url ?? "/ws", "http://localhost");
    const sessionId = url.searchParams.get("sessionId");

    if (sessionId) {
      // Subscribe to a specific session
      let clients = wsClients.get(sessionId);
      if (!clients) { clients = new Set(); wsClients.set(sessionId, clients); }
      let refusalDeadline: ReturnType<typeof setTimeout> | null = null;
      let cleanedUp = false;
      let presenceNonce: string | undefined;
      const cleanup = () => {
        if (refusalDeadline) {
          clearTimeout(refusalDeadline);
          refusalDeadline = null;
        }
        if (cleanedUp) return;
        cleanedUp = true;
        if (presenceNonce) companionPresence.close(presenceNonce);
        clients!.delete(ws);
        if (clients!.size === 0) wsClients.delete(sessionId);
        checkAutoShutdown();
      };

      // Install the terminal handlers BEFORE registration and before any
      // snapshot access. A frozen FileStore can throw from getFullState(), and
      // a peer can disappear while the refusal is being written; neither path
      // may leave an unhandled socket error or a ghost subscriber behind.
      ws.on("error", (err: any) => {
        log(`[ws] session client error (session=${sessionId}): ${err?.code ?? errorMessage(err)}`);
        cleanup();
        try { ws.terminate(); } catch {}
      });
      ws.on("close", cleanup);
      clients.add(ws);

      // Send session state on connect. U4 — include `daemonStartedAt` so
      // the client can detect a daemon-restart on reconnect (a different
      // daemon process means stale in-memory state, force re-hydrate).
      // #711 gate 4 — read the End marker once, synchronously with the
      // subscription above: a tab connecting after End (or on a damaged End
      // marker) learns it on connect; a tab connected while closing hears the
      // review_ended broadcast instead. Marker read only — no writable store.
      const ended = reviewEndedOnConnect(standaloneCloseout, projectRoot, sessionId);
      const store = sessions.get(sessionId);
      if (store) {
        try {
          // AA4 — include projectHash so the browser can echo it in
          // X-Project-Hash and the per-session routes can verify.
          const state = store.getFullState(standaloneCloseout.readOptions(sessionId));
          if (isStandaloneSessionForProject(sessionId, projectRoot)) {
            presenceNonce = companionPresence.offer(sessionId, () => !cleanedUp && ws.readyState === 1);
          }
          ws.send(JSON.stringify({ type: "connected", state, projectRoot, projectHash: daemonProjectHash, daemonStartedAt: startedAt,
            commentsUnsaved: store.hasPendingCommentSaveFailure(),
            ...(presenceNonce ? { companionPresenceNonce: presenceNonce } : {}) }));
        } catch (error) {
          const knownConflict = isSessionReviewConflictError(error);
          log(knownConflict
            ? `[ws] initial snapshot refused: session review conflict (session=${sessionId}): ${errorMessage(error)}`
            : `[ws] initial snapshot failed (session=${sessionId}): ${errorMessage(error)}`);
          cleanup();
          // Name the offending session in the frame. Without it the companion
          // can only say "something is wrong" — it cannot tell the human WHICH
          // session to go unblock, and a global refusal (below) would read as
          // if the session the tab is looking at were the broken one.
          const refusal = knownConflict
            ? { type: "connection_refused", code: ERROR_CODES.session_review_conflict, sessionId, message: "Session state requires review before reconnecting." }
            : { type: "connection_refused", sessionId, message: "Session state is temporarily unavailable." };
          refusalDeadline = setTimeout(() => {
            log(`[ws] initial snapshot refusal timed out (session=${sessionId}); terminating client`);
            try { ws.terminate(); } catch {}
          }, 1000);
          refusalDeadline.unref?.();
          try {
            ws.send(JSON.stringify(refusal), (sendError) => {
              if (sendError) {
                log(`[ws] initial snapshot refusal send failed (session=${sessionId}): ${errorMessage(sendError)}`);
                try { ws.terminate(); } catch {}
                return;
              }
              try { ws.close(1011, "Initial snapshot unavailable"); } catch { try { ws.terminate(); } catch {} }
            });
          } catch (sendError) {
            log(`[ws] initial snapshot refusal send failed (session=${sessionId}): ${errorMessage(sendError)}`);
            try { ws.terminate(); } catch {}
          }
          return;
        }
      } else if (ended) {
        // An ended review this daemon has not loaded still hydrates, from the
        // read-only snapshot reader (never a writable store), so the tab shows
        // what was reviewed alongside End.
        try {
          const state = FileStore.readSessionSnapshot(projectRoot, sessionId);
          if (state) ws.send(JSON.stringify({ type: "connected", state, projectRoot, projectHash: daemonProjectHash, daemonStartedAt: startedAt }));
        } catch (error) {
          log(`[ws] ended review snapshot unavailable (session=${sessionId}): ${errorMessage(error)}`);
        }
      }
      if (ended) {
        try { ws.send(JSON.stringify(ended)); } catch (error) {
          log(`[ws] review_ended send failed (session=${sessionId}): ${errorMessage(error)}`);
        }
      }

      // #168 — replay the demo's hero `preflight_blocked` to a late joiner. A
      // client that connected BEFORE t+5s never has a replay stashed yet (it
      // gets the live broadcast instead), so this can't double-fire the toast;
      // one connecting AFTER gets it here and the demo's point survives. The
      // `replayed` flag is informational — the UI keys on `type`.
      if (sessionId.startsWith("demo_")) {
        const replay = demoReplayEvents.get(sessionId);
        if (replay) {
          ws.send(JSON.stringify({ ...replay, sessionId, replayed: true }));
        }
      }

    } else {
      // Global client — sees all sessions
      let refusalDeadline: ReturnType<typeof setTimeout> | null = null;
      let cleanedUp = false;
      const cleanup = () => {
        if (refusalDeadline) {
          clearTimeout(refusalDeadline);
          refusalDeadline = null;
        }
        if (cleanedUp) return;
        cleanedUp = true;
        globalClients.delete(ws);
        checkAutoShutdown();
      };
      // As on the session path, install handlers before any fallible store
      // read so a frozen session cannot turn a global reconnect into a daemon
      // crash or a leaked subscriber.
      ws.on("error", (err: any) => {
        log(`[ws] global client error: ${err?.code ?? errorMessage(err)}`);
        cleanup();
        try { ws.terminate(); } catch {}
      });
      ws.on("close", cleanup);
      globalClients.add(ws);

      // Send list of active sessions. Track WHICH session's store is being
      // read so a throw can name it: a global client subscribes to every
      // session, and one frozen session must not present itself to the human
      // as an unattributable, project-wide outage.
      let failingSessionId: string | undefined;
      try {
        const sessionList: Array<{ sessionId: string; artifactCount: number }> = [];
        for (const [id, store] of sessions.entries()) {
          failingSessionId = id;
          sessionList.push({ sessionId: id, artifactCount: store.getArtifacts().length });
        }
        // Past every store read: a failure from here on (serialise, send) is
        // not attributable to one session, so the refusal names none.
        failingSessionId = undefined;
        // U4 — include `daemonStartedAt` so global clients also detect a
        // daemon restart and re-hydrate session listings on reconnect.
        ws.send(JSON.stringify({ type: "connected", sessions: sessionList, projectRoot, projectHash: daemonProjectHash, daemonStartedAt: startedAt }));
      } catch (error) {
        const knownConflict = isSessionReviewConflictError(error);
        const blame = failingSessionId ? ` (session=${failingSessionId})` : "";
        log(knownConflict
          ? `[ws] global initial snapshot refused: session review conflict${blame}: ${errorMessage(error)}`
          : `[ws] global initial snapshot failed${blame}: ${errorMessage(error)}`);
        cleanup();
        const scope = failingSessionId ? { sessionId: failingSessionId } : {};
        const refusal = knownConflict
          ? { type: "connection_refused", code: ERROR_CODES.session_review_conflict, ...scope, message: "Session state requires review before reconnecting." }
          : { type: "connection_refused", ...scope, message: "Session state is temporarily unavailable." };
        refusalDeadline = setTimeout(() => {
          log("[ws] global initial snapshot refusal timed out; terminating client");
          try { ws.terminate(); } catch {}
        }, 1000);
        refusalDeadline.unref?.();
        try {
          ws.send(JSON.stringify(refusal), (sendError) => {
            if (sendError) {
              log(`[ws] global initial snapshot refusal send failed: ${errorMessage(sendError)}`);
              try { ws.terminate(); } catch {}
              return;
            }
            try { ws.close(1011, "Initial snapshot unavailable"); } catch { try { ws.terminate(); } catch {} }
          });
        } catch (sendError) {
          log(`[ws] global initial snapshot refusal send failed: ${errorMessage(sendError)}`);
          try { ws.terminate(); } catch {}
        }
        return;
      }
    }

    log(`WebSocket client connected (session: ${sessionId ?? "global"}, total: ${getClientCount()})`);
  });

  // II5 — listen at the wss level too. The 'wss.on("error")' fires for
  // listening-side errors (EADDRINUSE in test fixtures, malformed upgrade
  // frames the per-client handler never sees). Without this, the same
  // unhandled-emit crash mode applies one level up.
  wss.on("error", (err: any) => {
    log(`[wss] server error: ${err?.code ?? errorMessage(err)}`);
  });

  // --- Heartbeat / hooks watcher / auto-open / ping ---
  // Each is a start-method (not run at construction) so index.ts preserves
  // the exact startup ordering: writeDaemonInfo → heartbeat → watcher →
  // "Daemon running" log → auto-open → ping.

  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  function startHeartbeat(port: number): ReturnType<typeof setInterval> {
    // A2: daemon.json is written on startup (index.ts calls writeDaemonInfo
    // directly — FATAL there) AND on this recurring heartbeat so a
    // missing/stale info file self-heals without user intervention.
    // PP4 note: the 30s rewrite looks like idle churn, but the periodic write is
    // load-bearing on two paths a stat-and-skip would silently break — (1) on
    // non-POSIX FS (WSL /mnt/c) the bearer token lives in an EPHEMERAL runtime/
    // tmp sidecar that the rewrite refreshes so it doesn't age out (else
    // DaemonClient auth dies after days); (2) the VS Code extension picks the
    // daemon.json with the freshest mtime as the "active" project. Left as-is.
    //
    // H1-3 — the periodic tick is wrapped (safeHeartbeatTick logs + continues)
    // so a transient ENOSPC/EACCES/EBUSY at a 30s tick can't uncaughtException
    // → exit(1) a healthy daemon. The STARTUP writeDaemonInfo(port) stays
    // UNWRAPPED on purpose in index.ts: a boot-time failure is fatal/loud
    // (main().catch).
    // H2-3 — thread a consecutive-failure counter so a PERSISTENT write failure
    // (a full disk / permanent EACCES leaves daemon.json stale-or-truncated and
    // nothing notices) escalates LOUDLY to stderr after N ticks. Still
    // non-fatal — the startup/periodic fatal asymmetry above is preserved.
    const heartbeatState: HeartbeatState = { consecutiveFailures: 0 };
    const heartbeat = setInterval(
      () =>
        safeHeartbeatTick(
          () => writeDaemonInfo(port),
          log,
          heartbeatState,
          (msg) => process.stderr.write(msg + "\n"),
        ),
      heartbeatIntervalMs,
    );
    heartbeat.unref?.();
    heartbeatTimer = heartbeat;
    return heartbeat;
  }

  let hooksWatcher: ErrorEmittingWatcher | null = null;
  let hooksPollTimer: ReturnType<typeof setInterval> | null = null;
  /** #544 — enough for the 50-fire log plus slack; oldest ids leave first. */
  const GATE_SEEN_CAP = 64;

  function startHooksWatcher(): void {
    // X7 — watch .deeppairing/hooks-state.json for new hook fires; broadcast
    // each fire to every connected client so the HookStatus pill updates
    // live. The hook scripts append to that file on every fire (pass or
    // nag); we read the latest entry on each change.
    let lastFireSeen = 0;
    // #544 — gate firings (a fire carrying `id` + `gate`) are tracked by id,
    // not by the timestamp watermark: the preflight and checkpoint hooks run
    // side by side on the same Write, so a gate fire stamped a millisecond
    // BEFORE a sibling's can land after it, and the watermark would skip it.
    // Bounded: the file keeps at most 50 fires, so an id evicted after 64
    // newer ones is no longer in it (and recordHookGateBlock dedupes by id in
    // the durable log as a second guard).
    const gateFiresSeen = new Set<string>();
    const noteGateSeen = (id: string) => {
      gateFiresSeen.add(id);
      while (gateFiresSeen.size > GATE_SEEN_CAP) {
        const oldest = gateFiresSeen.values().next().value;
        if (oldest === undefined) break;
        gateFiresSeen.delete(oldest);
      }
    };
    const hooksStatePath = path.join(projectRoot, ".deeppairing", "hooks-state.json");
    const broadcastNewFires = () => {
      try {
        if (!fs.existsSync(hooksStatePath)) return;
        const raw = JSON.parse(fs.readFileSync(hooksStatePath, "utf-8"));
        const fires = Array.isArray(raw?.fires) ? raw.fires : [];
        for (const f of fires) {
          if (f?.gate && typeof f.id === "string" && !gateFiresSeen.has(f.id)) {
            noteGateSeen(f.id);
            broadcastHookGate(f);
          }
          const t = new Date(f.at).getTime();
          if (!Number.isFinite(t) || t <= lastFireSeen) continue;
          lastFireSeen = t;
          // Hook fires are global (not session-scoped). broadcastAll sends to
          // every session client + every global client exactly once (the old
          // per-session broadcast() loop handed global tabs N_sessions + 1
          // copies and multi-counted the metric).
          // #544 review (Sol P2) — the project-wide status pill gets the
          // summary only: the gate detail (stance, reason, target, Claude
          // session) is routed to its own session's tabs by sendHookGate.
          const { gate: _gate, ...summary } = (f ?? {}) as Record<string, unknown>;
          void _gate;
          broadcastAll({ type: "hook_fired", fire: summary });
        }
      } catch { /* swallow — observability isn't load-bearing */ }
    };
    // #544 — the gate-log entry + live toast for one hook firing. Persist
    // first so the durable id rides the wire (the Q2 rule for present_*
    // blocks); a Write's ask belongs to whichever tab is open, so it goes to
    // every client. Never resurrected for a fire older than the daemon.
    const broadcastHookGate = (f: Record<string, unknown>) => {
      try {
        const entry = recordHookGateBlock(projectRoot, f, (claude) => matchClaudeSession(claude));
        if (!entry) return;
        // #569 pilot task A — a WORKER stop for a resolved session wakes that
        // session's parked check_feedback, so the lead hears it promptly.
        if (entry.agentId && entry.sessionId !== "hook") sessions.get(entry.sessionId)?.notifyWorkerStop();
        sendHookGate(entry.sessionId, {
          type: "preflight_blocked",
          lane: "hook",
          decision: entry.decision,
          toolName: entry.toolName,
          targetPath: entry.targetPath,
          guardrail: entry.guardrail,
          // #553 — a worker subagent's firing names its agent type; it routes
          // like any other (its session_id is the parent's).
          agentId: entry.agentId,
          agentType: entry.agentType,
          source: entry.source,
          blockId: entry.id,
          at: entry.at,
          eligible: false,
          ineligibleReason: entry.ineligibleReason,
          match: {
            concept: entry.concept,
            description: entry.description,
            reason: entry.reason,
            via: entry.via,
            addedBy: entry.addedBy,
          },
        });
      } catch { /* the hook's decision never depends on this */ }
    };
    // Seed lastFireSeen from current state so we don't replay every old fire.
    try {
      if (fs.existsSync(hooksStatePath)) {
        const raw = JSON.parse(fs.readFileSync(hooksStatePath, "utf-8"));
        const fires = Array.isArray(raw?.fires) ? raw.fires : [];
        for (const f of fires) {
          if (f?.gate && typeof f.id === "string") noteGateSeen(f.id);
          const t = new Date(f.at).getTime();
          if (Number.isFinite(t) && t > lastFireSeen) lastFireSeen = t;
        }
      }
    } catch {}
    try {
      // Watch the directory rather than the file directly — file may not
      // exist yet, and atomic-rename writes recreate the inode.
      const hooksDir = path.dirname(hooksStatePath);
      fs.mkdirSync(hooksDir, { recursive: true });
      const watcher = watch(hooksDir, (_event, filename) => {
        if (filename === "hooks-state.json" || filename === path.basename(hooksStatePath)) {
          broadcastNewFires();
        }
      });
      // H1-2 — the change callback above is try/caught, but the watcher's own
      // 'error' channel was NOT: an emitted 'error' with no listener THROWS →
      // uncaughtException → exit(1). Routine triggers on Linux/WSL2: inotify
      // watch-limit exhaustion, or hooksDir being removed. guardWatcher logs
      // once and degrades (closes the watcher, daemon lives on).
      guardWatcher(watcher, log);
      hooksWatcher = watcher;
    } catch (err) {
      log(`Hook-state watcher failed to start: ${err}`);
    }
    // #544 — the stat-only poll beside the watcher. fs.watch misses events on
    // some filesystems (WSL /mnt/c over 9P) and guardWatcher closes a watcher
    // that errors; either way a gate toast must still arrive within ~1s. One
    // stat per tick; the file is read only when its mtime or size moved, and
    // ids already handled are skipped by the seen set.
    if (hooksPollIntervalMs > 0 && !hooksPollTimer) {
      let lastStat = "";
      try {
        const st = fs.statSync(hooksStatePath);
        lastStat = `${st.mtimeMs}:${st.size}`;
      } catch { /* not there yet */ }
      hooksPollTimer = setInterval(() => {
        try {
          const st = fs.statSync(hooksStatePath);
          const sig = `${st.mtimeMs}:${st.size}`;
          if (sig === lastStat) return;
          lastStat = sig;
          broadcastNewFires();
        } catch { /* missing file: nothing to do */ }
      }, hooksPollIntervalMs);
      hooksPollTimer.unref?.();
    }
  }

  /** #544 — the deepPairing session a hook's Claude session id belongs to:
   *  split-mode ids end in `_<claude session id>` (see session-id.ts). */
  function matchClaudeSession(claude: string): string | undefined {
    const suffix = `_${claude}`;
    for (const id of sessions.keys()) if (id.endsWith(suffix)) return id;
    for (const id of wsClients.keys()) if (id.endsWith(suffix)) return id;
    return undefined;
  }

  /** #544 — a hook gate whose Claude session resolved to a deepPairing
   *  session goes ONLY to that session's tabs (if any are open) and the
   *  all-sessions tabs, stamped with that session — never to another
   *  session's tabs because its own has none open (#552 review, Sol P2). A
   *  gate with no resolvable session ("hook": no session_id, or no
   *  deepPairing session for it yet) goes to every tab. Never re-persisted. */
  function sendHookGate(sessionId: string, event: Record<string, unknown>): void {
    if (sessionId === "hook") {
      broadcastAll(event);
      return;
    }
    const data = JSON.stringify({ ...event, sessionId });
    const own = wsClients.get(sessionId);
    for (const ws of own ?? []) {
      try { ws.send(data); } catch { own!.delete(ws); }
    }
    for (const ws of globalClients) {
      try { ws.send(data); } catch { globalClients.delete(ws); }
    }
  }

  function maybeAutoOpenBrowser(port: number): Promise<void> {
    // H4: auto-open the companion UI. Hard opt-outs: DEEPPAIRING_NO_OPEN=1
    // (#152 — scripted/CI/agent-driven starts) and DEEPPAIRING_OPEN_BROWSER=0
    // (legacy; CI, VS Code extension mode) — see auto-open.ts for why this is
    // an env var and not TTY sniffing. #871: in `first` mode only a project's
    // first start opens, at most once per ~2 minutes machine-wide, so
    // reopening many sessions doesn't open a tab per daemon. Only this fresh
    // process hits this code path (an adopted daemon never does).
    const url = `http://localhost:${port}`;
    const decision = decideAutoOpen({
      env,
      projectHash: daemonProjectHash,
      projectRoot,
      store: autoOpenState,
      now: autoOpenClock,
    });
    if (decision.open) {
      const record = (outcome: "opened" | "handed-off" | "failed", error?: string) =>
        recordAutoOpenResult({ store: autoOpenState, projectHash: daemonProjectHash, decision, outcome, ...(error ? { error } : {}) });
      return openBrowser(url).then(
        (result) => {
          if (!isUnconfirmedLaunch(result)) {
            record("opened");
            return;
          }
          // The opener outlived the settle window. Probably the browser has
          // it, but no tab is confirmed: say so, keep the manual route in the
          // same line, and treat it as handed off (no blind retry).
          record("handed-off");
          log(`Companion UI: ${url} (browser opener still running after ${Math.round(OPEN_SETTLE_MS / 1000)}s; if no tab appeared, open this URL)`);
          // A late exit resolves it: exit 0 confirms; a non-zero exit is the
          // reported failure after all — it undoes the hand-off (bounded retry,
          // coalesced projects released). Nothing awaits this; an opener that
          // never exits leaves the launch handed off.
          void result.lateExit.then(
            () => record("opened"),
            (err) => {
              log(`Browser opener failed after ${Math.round(OPEN_SETTLE_MS / 1000)}s: ${err}. Companion UI: ${url}`);
              const failure = String(err);
              // Retry only this attempt's failure record, never the opener or handoff.
              const saveFailure = (retriesLeft: number): void => {
                if (disposed || record("failed", failure)) return;
                if (retriesLeft > 0) {
                  scheduleAutoOpenRetry(() => saveFailure(retriesLeft - 1));
                } else {
                  log(`Could not save the late browser opener failure after 3 attempts. Open the companion manually: ${url}`);
                }
              };
              saveFailure(2);
            },
          );
        },
        (err) => {
          // A failed ATTEMPT, not a suppression: `first` retries next start.
          log(`Failed to auto-open browser: ${err}. Companion UI: ${url}`);
          record("failed", String(err));
        },
      );
    }
    log(describeNoOpen(decision, url));
    return Promise.resolve();
  }

  let pingTimer: ReturnType<typeof setTimeout> | null = null;
  let evictTimer: ReturnType<typeof setTimeout> | null = null;

  function scheduleInstallHealthPing(): void {
    // R4: opt-in install-health ping. 60s after bind so skill status has
    // had a chance to stabilize (either CLAUDE.md marker is visible or an
    // artifact has landed, or nothing ever will). Aggregate-only payload:
    // no projectRoot, no content, no identifiers. Gated on explicit env.
    const pingDecision = decidePing(env);
    if (pingDecision.shouldSend) {
      pingTimer = setTimeout(() => {
        // Compute skill-loaded signal the same way /api/skill-status does,
        // so the aggregate matches what the UI surfaces.
        const claudeMdPath = path.join(projectRoot, "CLAUDE.md");
        let claudeMdHasMarker = false;
        try {
          if (fs.existsSync(claudeMdPath)) {
            claudeMdHasMarker = fs.readFileSync(claudeMdPath, "utf-8").includes("<!-- deepPairing -->");
          }
        } catch {}
        const now = Date.now();
        const RECENT_WINDOW_MS = 10 * 60 * 1000;
        let recentArtifactActivity = false;
        for (const store of sessions.values()) {
          for (const a of store.getArtifacts()) {
            const t = new Date(a.createdAt).getTime();
            if (Number.isFinite(t) && now - t < RECENT_WINDOW_MS) {
              recentArtifactActivity = true;
              break;
            }
          }
          if (recentArtifactActivity) break;
        }
        const payload = buildPingPayload({
          // V-fix — was a stale hardcoded "0.1.0" (never bumped); the
          // install-health ping now reports the real running app version
          // from the single SERVER_VERSION constant.
          version,
          skillLikelyLoaded: claudeMdHasMarker || recentArtifactActivity,
          recentArtifactActivity,
        });
        void sendPing(pingDecision.url!, payload).then((r) => {
          log(`Install-health ping: ${r.ok ? "ok" : `failed (${r.error ?? r.status})`}`);
        });
      }, 60_000);
      pingTimer.unref?.();
    } else {
      log(`Install-health ping: skipped (${pingDecision.reason})`);
    }
  }

  function dispose(): void {
    disposed = true;
    for (const cancel of demoRuns.values()) cancel();
    demoRuns.clear();
    for (const [id, store] of sessions) if (id.startsWith("demo_")) store.dispose();
    if (shutdownTimer) { clearTimeout(shutdownTimer); shutdownTimer = null; }
    if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
    if (pingTimer) { clearTimeout(pingTimer); pingTimer = null; }
    if (evictTimer) { clearTimeout(evictTimer); evictTimer = null; }
    try { hooksWatcher?.close?.(); } catch {}
    hooksWatcher = null;
    pageWatcher.dispose();
    if (hooksPollTimer) { clearInterval(hooksPollTimer); hooksPollTimer = null; }
    try { wss.close(); } catch {}
  }

  return {
    ...(remoteReview ? { remoteReview } : {}),
    app,
    wss,
    attachUpgradeHandler,
    setBoundPort: (port: number) => { boundPort = port; },
    createSession,
    sessions,
    sessionMeta,
    activeSessions,
    stanceExceptions,
    broadcast,
    broadcastAll,
    getClientCount,
    checkAutoShutdown,
    writeDaemonInfo,
    startHeartbeat,
    startHooksWatcher,
    maybeAutoOpenBrowser,
    scheduleInstallHealthPing,
    cleanup,
    dispose,
    pageWatcher,
    standaloneCloseout,
  };
}
