import { describe, expect, it } from "vitest";
import { DaemonBridge, bridgeSessionId, withSessionId, type BridgeSocket } from "../src/daemon-bridge";

/** A fake `ws` socket driven by the test (implements the surface the bridge uses). */
class FakeSocket implements BridgeSocket {
  readyState = 0;
  closed = false;
  private handlers: Record<string, Array<(arg?: unknown) => void>> = {};
  constructor(readonly url: string) {}
  on(event: string, fn: (arg?: never) => void): void {
    (this.handlers[event] ??= []).push(fn as (arg?: unknown) => void);
  }
  close(): void { this.closed = true; this.readyState = 2; }
  emit(event: string, arg?: unknown): void {
    if (event === "open") this.readyState = 1;
    if (event === "close") this.readyState = 3;
    for (const fn of this.handlers[event] ?? []) fn(arg);
  }
}

function harness() {
  const sockets: FakeSocket[] = [];
  const posted: unknown[] = [];
  const timers: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  const notified: unknown[] = [];
  const bridge = new DaemonBridge({
    onDaemonMessage: (m) => notified.push(m),
    createSocket: (url) => { const s = new FakeSocket(url); sockets.push(s); return s; },
    resolveUrl: () => Promise.resolve("ws://localhost:29001/ws"),
    post: (m) => posted.push(m),
    setTimer: (fn, ms) => { const t = { fn, ms, cleared: false }; timers.push(t); return t; },
    clearTimer: (t) => { (t as { cleared: boolean }).cleared = true; },
  });
  const flush = () => new Promise((r) => setTimeout(r, 0));
  return { bridge, sockets, posted, timers, notified, flush };
}

describe("#727 DaemonBridge", () => {
  it("dp:ready connects and forwards daemon messages", async () => {
    const h = harness();
    h.bridge.ready();
    await h.flush();
    expect(h.sockets).toHaveLength(1);
    h.sockets[0]!.emit("open");
    h.sockets[0]!.emit("message", Buffer.from(JSON.stringify({ type: "connected", state: {} })));
    expect(h.posted).toEqual([{ type: "dp:connected" }, { type: "dp:message", data: { type: "connected", state: {} } }]);
  });

  it("P2-2: dp:ready on an OPEN socket reconnects (fresh snapshot), never a bare dp:connected", async () => {
    const h = harness();
    h.bridge.ready();
    await h.flush();
    h.sockets[0]!.emit("open");
    h.posted.length = 0;

    // The webview reloaded (hide/show, Reload Webviews) while the socket stayed open.
    h.bridge.ready();
    expect(h.posted).toEqual([]);
    expect(h.sockets[0]!.closed).toBe(true);
    await h.flush();
    expect(h.sockets).toHaveLength(2);
    h.sockets[1]!.emit("open");
    expect(h.posted).toEqual([{ type: "dp:connected" }]);
  });

  it("P3: late events from a replaced socket never reach the new document", async () => {
    const h = harness();
    h.bridge.ready();
    await h.flush();
    const old = h.sockets[0]!;
    old.emit("open");
    h.bridge.ready();
    await h.flush();
    h.posted.length = 0;
    const timersBefore = h.timers.length;

    old.emit("message", Buffer.from(JSON.stringify({ type: "stale" })));
    old.emit("error");
    old.emit("close");
    expect(h.posted).toEqual([]);
    expect(h.timers.length).toBe(timersBefore); // no reconnect scheduled by the old socket
  });

  it("a close on the live socket reports and schedules a backoff reconnect", async () => {
    const h = harness();
    h.bridge.ready();
    await h.flush();
    h.sockets[0]!.emit("open");
    h.posted.length = 0;
    h.sockets[0]!.emit("close");
    expect(h.posted).toEqual([{ type: "dp:disconnected" }]);
    expect(h.timers.at(-1)?.ms).toBe(1000);
    h.timers.at(-1)!.fn();
    await h.flush();
    expect(h.sockets).toHaveLength(2);
  });

  it("disconnect stops reconnects and ignores the closing socket", async () => {
    const h = harness();
    h.bridge.ready();
    await h.flush();
    h.sockets[0]!.emit("open");
    h.posted.length = 0;
    h.bridge.disconnect();
    h.sockets[0]!.emit("close");
    expect(h.posted).toEqual([]);
    expect(h.timers.filter((t) => !t.cleared)).toHaveLength(0);
  });

  it("a dp:ready while the URL is still resolving opens only one socket", async () => {
    const h = harness();
    h.bridge.ready();
    h.bridge.ready();
    await h.flush();
    expect(h.sockets).toHaveLength(1);
  });
});

const frame = (o: unknown) => Buffer.from(JSON.stringify(o));
const SID = "session_proj_1234abcd";
const SESSION_URL = `ws://localhost:29001/ws?sessionId=${SID}`;
const PROJECT_URL = "ws://localhost:29001/ws";

describe("#760 DaemonBridge session binding", () => {
  it("dp:ready with a session subscribes the view socket to it, and reconnects keep it", async () => {
    const h = harness();
    h.bridge.ready(SID);
    await h.flush();
    const view = h.sockets.find((s) => s.url === SESSION_URL)!;
    expect(view).toBeDefined();
    view.emit("open");
    view.emit("close");
    // The view socket's reconnect timer (the notification socket never closed).
    h.timers.filter((t) => !t.cleared).at(-1)!.fn();
    await h.flush();
    expect(h.sockets.filter((s) => s.url === SESSION_URL)).toHaveLength(2);
  });

  it("a later dp:ready without a session goes back to one project socket", async () => {
    const h = harness();
    h.bridge.ready(SID);
    await h.flush();
    h.bridge.ready();
    await h.flush();
    expect(h.sockets.slice(0, 2).every((s) => s.closed)).toBe(true);
    expect(h.sockets.slice(2).map((s) => s.url)).toEqual([PROJECT_URL]);
  });

  it("only plain bounded session tokens are accepted", () => {
    expect(bridgeSessionId("session_p_1234abcd_0f3e-aa")).toBe("session_p_1234abcd_0f3e-aa");
    for (const bad of [undefined, null, 7, "", "a b", "x&projectHash=evil", "../x", "s".repeat(201)]) {
      expect(bridgeSessionId(bad), String(bad)).toBeUndefined();
    }
  });

  it("withSessionId appends to an existing query", () => {
    expect(withSessionId("ws://localhost:1/ws?projectHash=h", "s1")).toBe("ws://localhost:1/ws?projectHash=h&sessionId=s1");
    expect(withSessionId("ws://localhost:1/ws", undefined)).toBe("ws://localhost:1/ws");
  });
});

describe("#760 review P2-1 project-wide notifications", () => {
  it("while a session is bound, a sessionless socket feeds notify() and never the webview", async () => {
    const h = harness();
    h.bridge.ready(SID);
    await h.flush();
    const view = h.sockets.find((s) => s.url === SESSION_URL)!;
    const project = h.sockets.find((s) => s.url === PROJECT_URL)!;
    expect(h.sockets).toHaveLength(2);
    project.emit("open");
    project.emit("message", frame({ type: "decision_request", sessionId: "session_other" }));
    expect(h.posted).toEqual([]);
    expect(h.notified).toEqual([{ type: "decision_request", sessionId: "session_other" }]);

    // The view socket's frames reach the webview but are not notified twice.
    view.emit("open");
    view.emit("message", frame({ type: "decision_request", sessionId: SID }));
    expect(h.posted).toEqual([{ type: "dp:connected" }, { type: "dp:message", data: { type: "decision_request", sessionId: SID } }]);
    expect(h.notified).toHaveLength(1);
  });

  it("with no session, the single socket does both", async () => {
    const h = harness();
    h.bridge.ready();
    await h.flush();
    expect(h.sockets).toHaveLength(1);
    h.sockets[0]!.emit("message", frame({ type: "plan_review_request" }));
    expect(h.notified).toEqual([{ type: "plan_review_request" }]);
    expect(h.posted).toEqual([{ type: "dp:message", data: { type: "plan_review_request" } }]);
  });

  it("the notification socket reconnects with backoff, silently, and stops on disconnect", async () => {
    const h = harness();
    h.bridge.ready(SID);
    await h.flush();
    const project = h.sockets.find((s) => s.url === PROJECT_URL)!;
    project.emit("open");
    project.emit("close");
    expect(h.posted).toEqual([]);
    expect(h.timers.at(-1)?.ms).toBe(1000);
    h.timers.at(-1)!.fn();
    await h.flush();
    const again = h.sockets.filter((s) => s.url === PROJECT_URL);
    expect(again).toHaveLength(2);
    // A stale frame from the replaced notification socket is ignored.
    project.emit("message", frame({ type: "decision_request" }));
    expect(h.notified).toEqual([]);

    h.bridge.disconnect();
    expect(again[1]!.closed).toBe(true);
    expect(h.sockets.find((s) => s.url === SESSION_URL)!.closed).toBe(true);
    // The one timer that fired above is spent; nothing else is pending.
    expect(h.timers.slice(1).filter((t) => !t.cleared)).toHaveLength(0);
  });
});

describe("#760 review P2-2 refused snapshots", () => {
  it("backoff resets only after a connected frame, not on open", async () => {
    const h = harness();
    h.bridge.ready();
    await h.flush();
    for (const expected of [1000, 2000, 4000]) {
      const s = h.sockets.at(-1)!;
      s.emit("open");
      s.emit("message", frame({ type: "connection_refused", sessionId: SID, message: "temporarily unavailable" }));
      s.emit("close");
      expect(h.timers.at(-1)?.ms).toBe(expected);
      h.timers.at(-1)!.fn();
      await h.flush();
    }
    const s = h.sockets.at(-1)!;
    s.emit("open");
    s.emit("message", frame({ type: "connected", sessions: [] }));
    s.emit("close");
    expect(h.timers.at(-1)?.ms).toBe(1000);
  });

  it("a session_review_conflict refusal is forwarded and latches reconnects until the next ready()", async () => {
    const h = harness();
    h.bridge.ready(SID);
    await h.flush();
    const view = h.sockets.find((s) => s.url === SESSION_URL)!;
    view.emit("open");
    const refusal = { type: "connection_refused", code: "session_review_conflict", sessionId: SID, message: "review" };
    view.emit("message", frame(refusal));
    const timersBefore = h.timers.length;
    view.emit("close");
    expect(h.posted).toEqual([{ type: "dp:connected" }, { type: "dp:message", data: refusal }, { type: "dp:disconnected" }]);
    expect(h.timers.length).toBe(timersBefore);

    // Retry (or a session switch) is a fresh ready().
    h.bridge.ready(SID);
    await h.flush();
    expect(h.sockets.filter((s) => s.url === SESSION_URL)).toHaveLength(2);
  });
});
