/**
 * Connection adapter interface.
 * Abstracts the transport layer so the same React app works in both
 * browser (WebSocket) and VS Code webview (message passing).
 */
import { wsBase } from "./api";

/**
 * A daemon refusal of the INITIAL hydration snapshot (`connection_refused`).
 * The daemon completes the upgrade, sends this frame, then closes 1011 — so
 * to a naive reconnect loop a refusal is indistinguishable from a flap, and
 * `onopen` has already reset the backoff. Carries the daemon's own reason and
 * the session it blames so the UI can say WHY and WHICH, rather than dying
 * quietly at one attempt per second.
 */
export interface ConnectionRefusal {
  /** Machine code, e.g. "session_review_conflict". Absent for generic refusals. */
  code?: string;
  /** The daemon's human-readable reason. Absent only from a malformed frame. */
  message?: string;
  /**
   * The session whose state could not be assembled. Absent when the daemon
   * cannot attribute the failure to one session (or predates scoped refusals),
   * in which case the UI must NOT imply the viewed session is the broken one.
   */
  sessionId?: string;
}

export interface ConnectionAdapter {
  connect(): void;
  disconnect(): void;
  onMessage(handler: (data: any) => void): void;
  onConnect(handler: () => void): void;
  onDisconnect(handler: () => void): void;
  /**
   * HH1 — optional. When the connection store learns a new
   * projectHash (or any other URL-shaping field), it can call this
   * to have the adapter rebuild its connect URL and reconnect.
   * Adapters that don't carry per-URL state (VS Code message passing)
   * leave this undefined.
   */
  refreshUrl?(): void;
  /**
   * II3 — optional. Fired when the adapter detects (via the
   * /api/daemon-info probe) that the daemon on this port now serves a
   * DIFFERENT project than the one this tab is bound to. This is the
   * cross-bind footgun: a browser tab pinned to project A's hash whose
   * daemon idle-shut and was replaced by project B's daemon on the same
   * port. The WS upgrade only gives the browser close code 1006 (no
   * readable reason), so the classification comes from the probe, not
   * the close event. The adapter stops its reconnect loop and fires this
   * so the connection store can surface a sticky "reload to re-bind"
   * toast — mirroring the BB10 REST-side guard. Pre-II3 the adapter
   * SILENTLY rebound the tab to the live daemon's hash, so comments and
   * approvals could land in the wrong project.
   */
  onFatalMismatch?(
    handler: (info: { liveProjectRoot?: string; liveHash: string }) => void,
  ): void;
  /**
   * Optional — fired when the daemon REFUSES the initial snapshot
   * (`connection_refused`). Typed review conflicts latch the reconnect loop
   * OFF; unexpected refusals remain recoverable with bounded backoff.
   * Before this the frame was handled nowhere: every refused reconnect
   * completed the upgrade, `onopen` reset the backoff, and the tab retried
   * once a second forever with nothing shown to the human.
   */
  onConnectionRefused?(handler: (info: ConnectionRefusal) => void): void;
  /**
   * Optional — the recovery affordance paired with onConnectionRefused.
   * Clears the refusal latch and reconnects once, so a human who has resolved
   * the underlying conflict is not forced to reload. A still-refusing daemon
   * simply re-latches after one attempt.
   */
  retryAfterRefusal?(): void;
}

/**
 * Browser WebSocket adapter — connects directly to the deepPairing server.
 */
export class WebSocketAdapter implements ConnectionAdapter {
  private ws: WebSocket | null = null;
  private url: string;
  private messageHandler: ((data: any) => void) | null = null;
  private connectHandler: (() => void) | null = null;
  private disconnectHandler: (() => void) | null = null;
  private fatalMismatchHandler:
    | ((info: { liveProjectRoot?: string; liveHash: string }) => void)
    | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private lifecycleGeneration = 0;
  private readonly maxReconnectDelay = 30000;
  /**
   * II3 — set once the probe confirms the live daemon serves a different
   * project. Latches the reconnect loop OFF: `onclose` will not re-arm
   * the timer, so we stop hammering a daemon that will only ever 403 our
   * stale hash. Cleared only by a full reload (the user's "reload to
   * re-bind" action), never silently.
   */
  private fatalMismatch = false;
  private refusalHandler: ((info: ConnectionRefusal) => void) | null = null;
  /**
   * Set once the daemon has REFUSED this connection's initial snapshot with a
   * typed review conflict.
   * Latches the reconnect loop OFF exactly like `fatalMismatch`: the refusal
   * arrives AFTER a successful upgrade, so without this latch `onopen` resets
   * the backoff to zero on every attempt and the tab hammers a session the
   * daemon has already said it will not serve — one attempt per second, with
   * no reason on screen. Cleared only by `retryAfterRefusal()` (the toast's
   * Retry action) or `switchSession()`, never silently.
   */
  private connectionRefused = false;

  // HH1 — track the base separately so we can rebuild this.url whenever
  // the connection store learns projectHash. Pre-HH1 the URL was
  // computed once in the constructor BEFORE the inbound `connected`
  // payload populated projectHash, so every long-lived UI session
  // silently ran on the daemon's back-compat path. The GG2 defense-
  // in-depth was effectively never engaged in real browser sessions.
  private readonly baseUrl: string;

  constructor(url?: string, private sessionId?: string) {
    // MP1 — default to the switchable wsBase() (the currently-selected
    // project's daemon), not the fixed page origin, so a project switch that
    // rebuilds the adapter connects to the chosen daemon.
    this.baseUrl = url ?? (wsBase() || `ws://${window.location.host}/ws`);
    this.url = WebSocketAdapter.appendQuery(this.baseUrl, sessionId);
  }

  /** Reconnect to a different session */
  switchSession(sessionId: string): void {
    // A refusal is scoped to the session that was refused; moving to another
    // one must not inherit its latch.
    this.connectionRefused = false;
    this.sessionId = sessionId;
    this.url = WebSocketAdapter.appendQuery(this.baseUrl, sessionId);
    this.disconnect();
    this.connect();
  }

  /**
   * HH1 — public hook for the connection store to call after the
   * `connected` payload populates projectHash. Rebuilds the URL with
   * the fresh hash and reconnects (so the next WS upgrade carries it).
   * Idempotent: when the URL hasn't changed (already had the hash) it
   * skips the reconnect to avoid flapping. Cheap when called on every
   * `connected` event; the disconnect/connect cycle only fires when
   * the URL actually changed.
   */
  refreshUrl(): void {
    const next = WebSocketAdapter.appendQuery(this.baseUrl, this.sessionId);
    if (next === this.url) return;
    this.url = next;
    this.disconnect();
    this.connect();
  }

  // GG2 — also stamp projectHash on the WS connect URL when the
  // connection store knows it. The daemon's upgrade handler enforces
  // the match (defense-in-depth on top of GG1's 127.0.0.1 bind).
  // Pre-GG2 the URL was just `?sessionId=...` and the daemon accepted
  // any guess; with this every WS upgrade carries the stale-tab
  // guard the AA4 X-Project-Hash middleware already enforces on HTTP.
  private static appendQuery(base: string, sessionId?: string): string {
    const params = new URLSearchParams();
    if (sessionId) params.set("sessionId", sessionId);
    try {
      const projectHash = (window as any).__dpConnectionStore?.getState?.()?.projectHash;
      if (typeof projectHash === "string" && projectHash) {
        params.set("projectHash", projectHash);
      }
    } catch {
      // Connection store not yet available (early mount); the daemon
      // back-compat path accepts the upgrade without a hash.
    }
    const qs = params.toString();
    return qs ? `${base}?${qs}` : base;
  }

  connect(): void {
    if (this.connectionRefused) return;
    if (this.ws && this.ws.readyState <= 1) return;
    // An explicit connect supersedes any backoff owned by the prior socket.
    // Clearing here also prevents that timer from later erasing a successor's
    // reconnectTimer handle.
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const socket = new WebSocket(this.url);
    this.ws = socket;
    const generation = ++this.lifecycleGeneration;

    socket.onopen = () => {
      if (this.ws !== socket || this.lifecycleGeneration !== generation) return;
      this.connectHandler?.();
    };

    socket.onmessage = (event) => {
      if (this.ws !== socket || this.lifecycleGeneration !== generation) return;
      try {
        const data = JSON.parse(event.data);
        // A refusal is a transport-level verdict, not session content: it
        // never reaches the artifact reducer. Latch and surface it here.
        if (data?.type === "connection_refused") {
          this.handleRefusal(data);
          return;
        }
        // A completed upgrade is not successful hydration. Reset only after
        // the daemon has assembled and delivered the initial snapshot.
        if (data?.type === "connected") this.reconnectAttempt = 0;
        this.messageHandler?.(data);
      } catch { /* ignore malformed */ }
    };

    socket.onclose = () => {
      // A replaced socket may deliver `close` after its successor has opened
      // and sent state. It no longer owns adapter lifecycle: in particular it
      // must not invalidate the successor's connection generation or arm a
      // second reconnect timer.
      if (this.ws !== socket || this.lifecycleGeneration !== generation) return;
      this.ws = null;
      this.disconnectHandler?.();
      // The handler is public and may synchronously install a successor.
      if (this.lifecycleGeneration !== generation || this.ws !== null) return;
      // II3 — a confirmed cross-project mismatch latches the loop OFF.
      // Don't re-arm: the daemon on this port serves a different project
      // and will only ever 403 our stale hash. The user must reload to
      // re-bind (the toast the store pushes on onFatalMismatch).
      if (this.fatalMismatch) return;
      // A daemon refusal latches the loop OFF the same way. The daemon has
      // already told us it cannot serve this session; retrying it once a
      // second changes nothing and hides the reason. The store has surfaced a
      // sticky toast with Retry, which is the only way back in.
      if (this.connectionRefused) return;
      // Auto-reconnect with exponential backoff: 1s, 2s, 4s, 8s, 16s, 30s...
      this.reconnectAttempt++;
      const delay = Math.min(
        1000 * Math.pow(2, this.reconnectAttempt - 1),
        this.maxReconnectDelay,
      );
      // HH4 — stale-tab probe. After 3 consecutive failed connects, the
      // daemon is likely either down OR has restarted on the same port
      // serving a different project (so the GG2 gate keeps 403'ing our
      // cached projectHash). A failed WS upgrade only gives us close code
      // 1006 (no readable reason), so we classify via /api/daemon-info:
      //   - probe fails entirely  → genuine outage; keep reconnecting.
      //   - probe ok, hash matches → same project; keep reconnecting.
      //   - probe ok, hash differs → cross-bind; II3 fires onFatalMismatch
      //     and clears the timer below instead of silently rebinding.
      if (this.reconnectAttempt >= 3) {
        void this.probeDaemonAndMaybeRefresh(generation);
      }
      this.reconnectTimer = setTimeout(() => {
        if (this.lifecycleGeneration !== generation) return;
        this.reconnectTimer = null;
        // Another caller may already have installed a successor while this
        // current-socket reconnect was waiting in backoff.
        if (this.ws === null) this.connect();
      }, delay);
    };

    socket.onerror = () => {
      if (this.ws !== socket || this.lifecycleGeneration !== generation) return;
      socket.close();
    };
  }

  disconnect(): void {
    this.lifecycleGeneration++;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const socket = this.ws;
    // Retire identity before close(): browser delivery is asynchronous, but
    // controllable/test transports may invoke onclose synchronously.
    this.ws = null;
    socket?.close();
  }

  onMessage(handler: (data: any) => void): void {
    this.messageHandler = handler;
  }

  onConnect(handler: () => void): void {
    this.connectHandler = handler;
  }

  onDisconnect(handler: () => void): void {
    this.disconnectHandler = handler;
  }

  onFatalMismatch(
    handler: (info: { liveProjectRoot?: string; liveHash: string }) => void,
  ): void {
    this.fatalMismatchHandler = handler;
  }

  onConnectionRefused(handler: (info: ConnectionRefusal) => void): void {
    this.refusalHandler = handler;
  }

  /**
   * Recovery affordance for a latched refusal — a single deliberate attempt.
   * Fail-safe by construction: the tab is never stuck (the human can retry
   * once they have cleared the conflict, and reload still works), and a daemon
   * that refuses again simply re-latches after one attempt instead of
   * resuming the loop.
   */
  retryAfterRefusal(): void {
    if (!this.connectionRefused) return;
    this.connectionRefused = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.reconnectAttempt = 0;
    this.connect();
  }

  /**
   * Latch typed review conflicts and hand all refusals to the store. Generic
   * snapshot failures keep the normal bounded recovery policy.
   */
  private handleRefusal(
    data: { code?: unknown; message?: unknown; sessionId?: unknown },
  ): void {
    const code = typeof data?.code === "string" ? data.code : undefined;
    if (code === "session_review_conflict") {
      if (this.connectionRefused) return;
      this.connectionRefused = true;
      if (this.reconnectTimer) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }
    }
    this.refusalHandler?.({
      code,
      message: typeof data?.message === "string" ? data.message : undefined,
      sessionId: typeof data?.sessionId === "string" && data.sessionId
        ? data.sessionId
        : undefined,
    });
  }

  /**
   * HH4 / II3 — when reconnects keep failing, probe /api/daemon-info to
   * learn the live daemon's identity, then branch on the result:
   *
   *   (a) probe fails entirely → the daemon is genuinely down. Do
   *       nothing; the reconnect timer keeps trying (real outage).
   *   (b) probe ok AND liveHash === cachedHash → same project, the WS
   *       is just flapping (e.g. daemon restart on the same port for the
   *       same project). Allow the reconnect loop to proceed.
   *   (c) probe ok AND liveHash !== cachedHash → CROSS-BIND. The daemon
   *       on this port now serves a different project. Pre-II3 (HH4) we
   *       SILENTLY rebound the tab to the live hash — switching the tab
   *       to a different project so comments/approvals could land in the
   *       wrong place. Now: set the fatalMismatch latch, stop the
   *       reconnect loop, and fire onFatalMismatch so the store surfaces
   *       a sticky "reload to re-bind" toast (mirrors the BB10 REST
   *       guard). We never setState/refreshUrl here.
   *
   * Localhost-only fetch; on (a) we fall through silently so the
   * existing reconnect timer still fires.
   */
  private async probeDaemonAndMaybeRefresh(generation: number): Promise<void> {
    let body: any;
    try {
      const host = this.baseUrl.replace(/^ws/, "http").replace(/\/ws$/, "");
      const res = await fetch(`${host}/api/daemon-info`);
      // (a) daemon down / not answering — genuine outage. Keep reconnecting.
      if (!res.ok) return;
      body = await res.json();
    } catch {
      // (a) Probe failed entirely (daemon down, fetch rejected). The
      // reconnect timer continues; we'll try again next cycle.
      return;
    }
    if (this.lifecycleGeneration !== generation || this.ws !== null) return;

    const liveHash = typeof body?.projectHash === "string" ? body.projectHash : null;
    if (!liveHash) return;
    const store = (window as any).__dpConnectionStore;
    const cachedHash = store?.getState?.()?.projectHash ?? null;

    // (b) Same project — let the reconnect loop proceed unchanged.
    if (cachedHash === liveHash) return;

    if (this.lifecycleGeneration !== generation || this.ws !== null) return;

    // (c) Cross-bind. Latch the loop OFF and surface the mismatch instead
    // of silently rebinding to a different project.
    this.fatalMismatch = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.fatalMismatchHandler?.({
      liveProjectRoot:
        typeof body?.projectRoot === "string" ? body.projectRoot : undefined,
      liveHash,
    });
  }
}

/** The page's own origin (`window.origin`; `location.origin` where a DOM
 *  shim lacks it). */
function ownOrigin(): string {
  if (typeof window === "undefined") return "";
  return window.origin || window.location?.origin || "";
}

/**
 * #727 — may a window `message` be a VS Code host message? VS Code's webview
 * shell relays host messages with `postMessage(msg, window.origin)` from a
 * same-origin frame, so they carry the webview's own origin. Child frames the
 * companion creates (the Mermaid renderer, page/prototype frames) are
 * sandboxed without allow-same-origin (origin "null") and post to the parent
 * too; nothing but the webview's own origin may pass, or a `dp:message` from
 * one would inject a fake daemon event. (Not `event.source === window.parent`:
 * VS Code's preload rewrites `window.parent`.)
 */
export function isVSCodeHostMessage(
  event: { origin: string },
  selfOrigin: string = ownOrigin(),
): boolean {
  return selfOrigin !== "" && selfOrigin !== "null" && event.origin === selfOrigin;
}

/**
 * VS Code webview adapter — communicates via postMessage with the extension host.
 * The extension host bridges to the real WebSocket.
 *
 * #760 — `dp:ready` names the bound session (when there is one) so the bridge
 * subscribes its socket to that session and the daemon replays the session's
 * snapshot, as it does for a browser tab. A sessionless socket only ever got
 * the session list, so after hide/show or Reload Webviews the view stayed
 * empty. `switchSession` re-sends `dp:ready` for the new session.
 */
export class VSCodeAdapter implements ConnectionAdapter {
  private vscode: any;
  private messageHandler: ((data: any) => void) | null = null;
  private connectHandler: (() => void) | null = null;
  private disconnectHandler: (() => void) | null = null;
  private refusalHandler: ((info: ConnectionRefusal) => void) | null = null;
  private listening = false;
  /** A typed review-conflict refusal: the bridge has latched its reconnects
   *  off for this session; `retryAfterRefusal` or `switchSession` re-arm it. */
  private connectionRefused = false;

  constructor(private sessionId?: string) {
    // acquireVsCodeApi is injected by VS Code into webviews
    this.vscode = (window as any).acquireVsCodeApi?.();
  }

  connect(): void {
    if (!this.vscode) return;
    if (this.listening) {
      this.postReady();
      return;
    }
    this.listening = true;

    window.addEventListener("message", (event) => {
      if (!isVSCodeHostMessage(event)) return;
      const msg = event.data;
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "dp:connected") {
        this.connectHandler?.();
        // Forward the initial state
        if (msg.state) {
          this.messageHandler?.({ type: "connected", state: msg.state });
        }
      } else if (msg.type === "dp:disconnected") {
        this.disconnectHandler?.();
      } else if (msg.type === "dp:message") {
        // As in WebSocketAdapter: a refusal is a transport verdict, never
        // session content. Surface it instead of reducing it.
        if (msg.data?.type === "connection_refused") {
          this.handleRefusal(msg.data);
          return;
        }
        this.messageHandler?.(msg.data);
      }
    });

    // Tell extension host we're ready
    this.postReady();
  }

  /** Bind to another session: the bridge reconnects subscribed to it. */
  switchSession(sessionId: string): void {
    this.connectionRefused = false;
    this.sessionId = sessionId;
    if (this.listening) this.postReady();
  }

  onConnectionRefused(handler: (info: ConnectionRefusal) => void): void {
    this.refusalHandler = handler;
  }

  /** One deliberate retry after a latched refusal (the toast's action). A
   *  fresh `dp:ready` makes the bridge drop its latch and reconnect once; a
   *  daemon that refuses again simply re-latches. */
  retryAfterRefusal(): void {
    if (!this.connectionRefused) return;
    this.connectionRefused = false;
    if (this.listening) this.postReady();
  }

  /** Mirrors WebSocketAdapter.handleRefusal: typed review conflicts latch
   *  (the bridge stops reconnecting too); other refusals keep the bridge's
   *  bounded backoff. Every refusal reaches the store. */
  private handleRefusal(data: { code?: unknown; message?: unknown; sessionId?: unknown }): void {
    // #761 review — host messages are already queued when a switch happens:
    // the bridge can drop the old socket but cannot retract a refusal it
    // already posted. A refusal naming a session other than the one bound
    // now belongs to the replaced socket; it must neither latch nor reach the
    // store (which would show A's conflict on B). WebSocketAdapter needs no
    // equivalent: switchSession bumps its lifecycle generation, and onmessage
    // drops frames from the replaced socket before parsing. An UNBOUND
    // adapter has no binding to protect: the bridge has already latched on a
    // named conflict, so dropping it here would strand the view with no
    // toast and no Retry. Only a bound adapter fences named refusals.
    const refusedSid = typeof data?.sessionId === "string" ? data.sessionId : "";
    if (this.sessionId && refusedSid && refusedSid !== this.sessionId) return;
    const code = typeof data?.code === "string" ? data.code : undefined;
    if (code === "session_review_conflict") {
      if (this.connectionRefused) return;
      this.connectionRefused = true;
    }
    this.refusalHandler?.({
      code,
      message: typeof data?.message === "string" ? data.message : undefined,
      sessionId: typeof data?.sessionId === "string" && data.sessionId ? data.sessionId : undefined,
    });
  }

  private postReady(): void {
    this.vscode?.postMessage(this.sessionId ? { type: "dp:ready", sessionId: this.sessionId } : { type: "dp:ready" });
  }

  disconnect(): void {
    this.vscode?.postMessage({ type: "dp:disconnect" });
  }

  onMessage(handler: (data: any) => void): void {
    this.messageHandler = handler;
  }

  onConnect(handler: () => void): void {
    this.connectHandler = handler;
  }

  onDisconnect(handler: () => void): void {
    this.disconnectHandler = handler;
  }
}

export type AdapterFactory = (url?: string, sessionId?: string) => ConnectionAdapter;

let adapterFactoryForTests: AdapterFactory | null = null;

/**
 * Test-only override for `createAdapter` (#781). Never called from production
 * code paths; tests must reset it with `setAdapterFactoryForTests(null)` in `afterEach`.
 */
export function setAdapterFactoryForTests(factory: AdapterFactory | null): void {
  adapterFactoryForTests = factory;
}

/**
 * Get the appropriate adapter based on environment.
 */
export function createAdapter(url?: string, sessionId?: string): ConnectionAdapter {
  if (adapterFactoryForTests) {
    return adapterFactoryForTests(url, sessionId);
  }
  if ((window as any).acquireVsCodeApi) {
    return new VSCodeAdapter(sessionId);
  }
  return new WebSocketAdapter(url, sessionId);
}
