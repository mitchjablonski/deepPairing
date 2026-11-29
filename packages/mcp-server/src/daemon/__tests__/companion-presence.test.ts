import { describe, expect, it } from "vitest";
import { CompanionPresence } from "../companion-presence.js";
import { EventEmitter } from "node:events";
import type { WebSocket } from "ws";
import { createDaemon } from "../create-daemon.js";
import { withGlobalStore } from "../../__tests__/global-store-fixture.js";
import { createStandaloneSessionId } from "../../standalone-session-id.js";
import { projectHashOf } from "../../project-root.js";

describe("exact hydrated Companion presence", () => {
  it("offers nonces only on successful exact-session snapshots and authenticates HTTP acknowledgement", async () => {
    const fixture = withGlobalStore("dp-companion-presence-");
    const daemon = createDaemon({ projectRoot: fixture.dir, authToken: "test-token", log: () => {},
      exitProcess: () => {}, releaseListenSocket: () => {}, env: {} });
    class Socket extends EventEmitter {
      readyState = 1;
      frames: Record<string, unknown>[] = [];
      send(bytes: string) { this.frames.push(JSON.parse(bytes)); }
      close() { this.readyState = 3; this.emit("close"); }
      terminate() { this.close(); }
    }
    const sockets: Socket[] = [];
    const connect = (sessionId?: string) => {
      const socket = new Socket();
      sockets.push(socket);
      daemon.wss.emit("connection", socket as unknown as WebSocket,
        { url: sessionId ? `/ws?sessionId=${sessionId}` : "/ws" });
      return socket;
    };
    try {
      const sid = createStandaloneSessionId(fixture.dir);
      const sibling = createStandaloneSessionId(fixture.dir);
      daemon.createSession(sid).forceFlush();
      daemon.createSession(sibling).forceFlush();
      const exact = connect(sid);
      const nonce = exact.frames[0]!.companionPresenceNonce;
      expect(typeof nonce).toBe("string");
      const ack = (target = sid, token = "test-token", hash = projectHashOf(fixture.dir)) => daemon.app.request(
        `/api/companion-presence/${target}/hydrated`, { method: "POST",
          headers: { Authorization: `Bearer ${token}`, "X-Project-Hash": hash, "Content-Type": "application/json" },
          body: JSON.stringify({ nonce }) });
      expect((await ack(sid, "wrong")).status).toBe(401);
      expect((await ack(sid, "test-token", "wrong")).status).toBe(403);
      expect((await ack(sibling)).status).toBe(409);
      const accepted = await ack();
      expect(accepted.status).toBe(200);
      expect(await accepted.json()).toEqual({ hydrated: true });
      exact.close();
      expect((await ack()).status).toBe(409);
      expect(connect().frames.every((frame) => !frame.companionPresenceNonce)).toBe(true);
      expect(connect("not_loaded").frames.every((frame) => !frame.companionPresenceNonce)).toBe(true);
      const broken = daemon.createSession(createStandaloneSessionId(fixture.dir));
      broken.getFullState = () => { throw new Error("snapshot failed"); };
      const refused = connect(broken.getSessionId());
      expect(refused.frames[0]?.type).toBe("connection_refused");
      expect(refused.frames.every((frame) => !frame.companionPresenceNonce)).toBe(true);
    } finally {
      for (const socket of sockets) socket.close();
      for (const store of daemon.sessions.values()) store.dispose();
      daemon.dispose();
      fixture.dispose();
    }
  });

  it("counts only acknowledgement of the exact live snapshot, never a ready socket or sibling", () => {
    const presence = new CompanionPresence(() => 10);
    let open = true;
    const nonce = presence.offer("review_a", () => open);
    expect(presence.snapshot("review_a")).toEqual({ companionSeen: false, connected: false });
    expect(presence.acknowledge("review_b", nonce)).toBe(false);
    expect(presence.acknowledge("review_a", "invented")).toBe(false);
    expect(presence.acknowledge("review_a", nonce)).toBe(true);
    expect(presence.snapshot("review_a")).toEqual({ companionSeen: true, connected: true });
    expect(presence.snapshot("review_b")).toEqual({ companionSeen: false, connected: false });
    open = false;
    expect(presence.acknowledge("review_a", nonce)).toBe(false);
    presence.close(nonce);
    expect(presence.acknowledge("review_a", nonce)).toBe(false);
    expect(presence.snapshot("review_a")).toEqual({ companionSeen: true, connected: false, disconnectedAt: 10 });
  });

  it("reports loss only when the last hydrated tab closes and cancels it only after reconnect hydration", () => {
    let now = 100;
    const presence = new CompanionPresence(() => now);
    const notifications: unknown[] = [];
    const unsubscribe = presence.subscribe("review_a", () => notifications.push(presence.snapshot("review_a")));
    const first = presence.offer("review_a", () => true);
    const second = presence.offer("review_a", () => true);
    const unhydrated = presence.offer("review_a", () => true);
    presence.acknowledge("review_a", first);
    presence.acknowledge("review_a", second);
    presence.close(first);
    expect(presence.snapshot("review_a")).toEqual({ companionSeen: true, connected: true });
    presence.close(second);
    expect(presence.snapshot("review_a")).toEqual({ companionSeen: true, connected: false, disconnectedAt: 100 });
    now = 200;
    presence.close(unhydrated);
    const reconnect = presence.offer("review_a", () => true);
    expect(presence.snapshot("review_a").disconnectedAt).toBe(100);
    presence.acknowledge("review_a", reconnect);
    expect(presence.snapshot("review_a")).toEqual({ companionSeen: true, connected: true });
    unsubscribe();
    const count = notifications.length;
    now = 300;
    presence.close(reconnect);
    presence.close(reconnect);
    expect(notifications).toHaveLength(count);
    expect(presence.snapshot("review_a").disconnectedAt).toBe(300);
  });

  it("rejects a closed or retired snapshot nonce without ever claiming a Companion was seen", () => {
    const presence = new CompanionPresence();
    const closed = presence.offer("review_a", () => false);
    expect(presence.acknowledge("review_a", closed)).toBe(false);
    presence.close(closed);
    const retired = presence.offer("review_a", () => true);
    presence.close(retired);
    expect(presence.acknowledge("review_a", retired)).toBe(false);
    expect(presence.snapshot("review_a")).toEqual({ companionSeen: false, connected: false });
  });
});
