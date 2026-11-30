/**
 * #727 — the extension-host side of the webview's daemon connection.
 *
 * Pure (no `vscode` or `ws` import; both are injected) so it is unit-testable.
 *
 * - Every `dp:ready` from the webview (first load, a hide/show reload, "Reload
 *   Webviews", a rebuild after the daemon moved) drops any open socket and
 *   reconnects, so the daemon replays its snapshot to the fresh document. A
 *   bare `dp:connected` on the old socket would show "connected" with nothing
 *   loaded.
 * - Each socket's handlers act only while it is still the current socket, so
 *   late `message`/`close`/`error` events from a replaced socket never reach
 *   the new document or schedule a reconnect.
 * - #760 — `dp:ready` may name the session the companion bound to. The socket
 *   then subscribes to that session (`/ws?…&sessionId=`), so the daemon sends
 *   its full `connected` snapshot, exactly as for a browser tab. A sessionless
 *   socket only ever gets the session list, so a reloaded webview stayed
 *   empty until the next live broadcast. Reconnects keep the last session.
 * - A session-bound socket only receives THAT session's broadcasts, but the
 *   extension's VS Code notifications ("Decision needed", "Plan review") are
 *   project-wide. So while a session is bound, a second, sessionless socket
 *   runs for notifications only; its frames never reach the webview. With no
 *   session bound, the one (sessionless) socket does both, as before.
 * - Backoff resets only after a `connected` frame (the daemon assembled the
 *   snapshot), not on `open`: a refused snapshot (`connection_refused`, then a
 *   1011 close) otherwise retried once a second forever. As in the browser
 *   adapter, a typed `session_review_conflict` refusal latches reconnects off
 *   until the next `ready()` (the webview's Retry or a session switch); other
 *   refusals keep the bounded exponential backoff. The refusal frame is still
 *   forwarded so the companion can say why.
 */

/** The slice of a `ws` WebSocket the bridge uses. */
export interface BridgeSocket {
  readonly readyState: number;
  on(event: "open" | "close" | "error", fn: () => void): void;
  on(event: "message", fn: (data: { toString(): string }) => void): void;
  close(): void;
}

export interface DaemonBridgeDeps {
  createSocket(url: string): BridgeSocket;
  /** The WS URL for the current daemon (may fetch its project hash). */
  resolveUrl(): Promise<string>;
  /** Post to the webview. */
  post(msg: unknown): void;
  /** Called with each parsed daemon message (VS Code notifications). */
  onDaemonMessage?(msg: Record<string, unknown>): void;
  setTimer?(fn: () => void, ms: number): unknown;
  clearTimer?(handle: unknown): void;
}

/** A session id the webview may bind the socket to, or undefined. The webview
 *  is our own bundle, but the value still goes into a URL: accept only a
 *  plain, bounded token. */
export function bridgeSessionId(value: unknown): string | undefined {
  return typeof value === "string" && /^[A-Za-z0-9_.:-]{1,200}$/.test(value) ? value : undefined;
}

/** `url` subscribed to `sessionId` (unchanged when there is none). */
export function withSessionId(url: string, sessionId: string | undefined): string {
  if (!sessionId) return url;
  return `${url}${url.includes("?") ? "&" : "?"}sessionId=${encodeURIComponent(sessionId)}`;
}

const CONNECTING = 0;
const OPEN = 1;

interface ChannelHandlers {
  /** Post to the webview (the session/view channel only). */
  post?(msg: unknown): void;
  /** Each parsed daemon frame. */
  onFrame?(msg: Record<string, unknown>): void;
}

/** One reconnecting daemon socket. Every handler acts only while its socket
 *  is current, and a stopped channel never reconnects. */
class Channel {
  private ws?: BridgeSocket;
  /** Bumped whenever the current socket is dropped; stale async work checks it. */
  private generation = 0;
  private resolving = false;
  private reconnectAttempt = 0;
  private reconnectTimer?: unknown;
  private stopped = false;
  /** A typed review-conflict refusal: no auto-reconnect until replaced. */
  private refused = false;

  constructor(
    private readonly deps: DaemonBridgeDeps,
    private readonly sessionId: string | undefined,
    private readonly handlers: ChannelHandlers,
  ) {}

  start(): void {
    if (this.stopped || this.resolving || this.refused) return;
    if (this.ws && (this.ws.readyState === CONNECTING || this.ws.readyState === OPEN)) return;
    const gen = this.generation;
    this.resolving = true;
    void this.deps.resolveUrl().then(
      (url) => {
        if (gen !== this.generation) return;
        this.resolving = false;
        if (!this.stopped) this.open(withSessionId(url, this.sessionId));
      },
      () => {
        if (gen !== this.generation) return;
        this.resolving = false;
        this.scheduleReconnect();
      },
    );
  }

  stop(): void {
    this.stopped = true;
    this.generation++;
    this.resolving = false;
    this.clearReconnect();
    const ws = this.ws;
    this.ws = undefined;
    try { ws?.close(); } catch { /* already gone */ }
  }

  private open(url: string): void {
    let ws: BridgeSocket;
    try {
      ws = this.deps.createSocket(url);
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    ws.on("open", () => {
      if (this.ws !== ws) return;
      this.handlers.post?.({ type: "dp:connected" });
    });
    ws.on("message", (data) => {
      if (this.ws !== ws) return;
      let parsed: unknown;
      try { parsed = JSON.parse(data.toString()); } catch { return; }
      if (parsed && typeof parsed === "object") {
        const frame = parsed as Record<string, unknown>;
        // Reset the backoff only once the daemon delivered its snapshot.
        if (frame.type === "connected") this.reconnectAttempt = 0;
        if (frame.type === "connection_refused" && frame.code === "session_review_conflict") {
          this.refused = true;
          this.clearReconnect();
        }
      }
      this.handlers.post?.({ type: "dp:message", data: parsed });
      if (parsed && typeof parsed === "object") this.handlers.onFrame?.(parsed as Record<string, unknown>);
    });
    ws.on("close", () => {
      if (this.ws !== ws) return;
      this.ws = undefined;
      this.handlers.post?.({ type: "dp:disconnected" });
      this.scheduleReconnect();
    });
    ws.on("error", () => {
      if (this.ws !== ws) return;
      ws.close();
    });
  }

  private clearReconnect(): void {
    if (this.reconnectTimer !== undefined) (this.deps.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>)))(this.reconnectTimer);
    this.reconnectTimer = undefined;
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.refused) return;
    this.clearReconnect();
    this.reconnectAttempt++;
    const delay = Math.min(1000 * Math.pow(2, this.reconnectAttempt - 1), 30000);
    const set = this.deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.reconnectTimer = set(() => {
      this.reconnectTimer = undefined;
      if (!this.stopped) this.start();
    }, delay);
  }
}

export class DaemonBridge {
  /** The webview's channel (session-bound when a session is). */
  private view?: Channel;
  /** #760 — project-wide notifications while `view` is session-bound. */
  private notifications?: Channel;

  constructor(private readonly deps: DaemonBridgeDeps) {}

  /** The webview (re)loaded or switched session: reconnect so the daemon
   *  replays its snapshot. `sessionId` is the session it bound to, if any. */
  ready(sessionId?: string): void {
    const sid = bridgeSessionId(sessionId);
    this.stopAll();
    const notify = (msg: Record<string, unknown>) => this.deps.onDaemonMessage?.(msg);
    this.view = new Channel(this.deps, sid, {
      post: (msg) => this.deps.post(msg),
      ...(sid ? {} : { onFrame: notify }),
    });
    this.view.start();
    if (sid) {
      this.notifications = new Channel(this.deps, undefined, { onFrame: notify });
      this.notifications.start();
    }
  }

  /** Stop: close every socket and never auto-reconnect until ready(). */
  disconnect(): void {
    this.stopAll();
  }

  private stopAll(): void {
    this.view?.stop();
    this.notifications?.stop();
    this.view = undefined;
    this.notifications = undefined;
  }
}
