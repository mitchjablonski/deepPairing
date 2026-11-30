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
  const bridge = new DaemonBridge({
    createSocket: (url) => { const s = new FakeSocket(url); sockets.push(s); return s; },
    resolveUrl: () => Promise.resolve("ws://localhost:29001/ws"),
    post: (m) => posted.push(m),
    setTimer: (fn, ms) => { const t = { fn, ms, cleared: false }; timers.push(t); return t; },
    clearTimer: (t) => { (t as { cleared: boolean }).cleared = true; },
  });
  const flush = () => new Promise((r) => setTimeout(r, 0));
  return { bridge, sockets, posted, timers, flush };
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

describe("#760 DaemonBridge session binding", () => {
  it("dp:ready with a session subscribes the socket to it, and reconnects keep it", async () => {
    const h = harness();
    h.bridge.ready("session_proj_1234abcd");
    await h.flush();
    expect(h.sockets[0]!.url).toBe("ws://localhost:29001/ws?sessionId=session_proj_1234abcd");
    h.sockets[0]!.emit("open");
    h.sockets[0]!.emit("close");
    h.timers.at(-1)!.fn();
    await h.flush();
    expect(h.sockets[1]!.url).toBe("ws://localhost:29001/ws?sessionId=session_proj_1234abcd");
  });

  it("a later dp:ready without a session goes back to the project stream", async () => {
    const h = harness();
    h.bridge.ready("session_proj_1234abcd");
    await h.flush();
    h.bridge.ready();
    await h.flush();
    expect(h.sockets[1]!.url).toBe("ws://localhost:29001/ws");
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
