/**
 * #760 review — connection-store behaviour around the session-bound socket.
 *
 * P3-1: once bound, a frame stamped with ANOTHER session id is a late frame
 * from the socket a switch is replacing; it must not land in this view.
 * P3-2: in the VS Code webview, a project-stream `connected` with no bound
 * session binds to the default session (the bootstrap's own rule).
 *
 * Fakes, not mocks: a fake adapter implementing ConnectionAdapter, and a fake
 * `fetch` answering /api/active-sessions.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { ConnectionAdapter } from "../../lib/connection-adapter";

class FakeAdapter implements ConnectionAdapter {
  message: ((data: any) => void) | null = null;
  switched: string[] = [];
  switchSession(id: string) { this.switched.push(id); }
  connect() {}
  disconnect() {}
  onConnect() {}
  onDisconnect() {}
  onMessage(handler: (data: any) => void) { this.message = handler; }
  emit(data: any) { this.message?.(data); }
}
let adapter = new FakeAdapter();
let resetAdapterFactory: (() => void) | null = null;

const META = "deeppairing-daemon-origin";
type VsWindow = { acquireVsCodeApi?: () => unknown };

const art = (id: string, sessionId: string) => ({
  id, sessionId, parentId: null, agentReasoning: null, type: "research", title: id, status: "draft", version: 1,
  content: {}, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
});

async function freshStores() {
  vi.resetModules();
  const { setAdapterFactoryForTests } = await import("../../lib/connection-adapter");
  setAdapterFactoryForTests(() => adapter);
  resetAdapterFactory = () => setAdapterFactoryForTests(null);
  const { useConnectionStore } = await import("../connection");
  const { useArtifactStore } = await import("../artifact");
  return { useConnectionStore, useArtifactStore };
}

beforeEach(() => { adapter = new FakeAdapter(); });
afterEach(() => {
  resetAdapterFactory?.();
  resetAdapterFactory = null;
  delete (window as unknown as VsWindow).acquireVsCodeApi;
  document.querySelectorAll(`meta[name="${META}"]`).forEach((m) => m.remove());
  vi.unstubAllGlobals();
});

describe("#760 review P3-1 — frames for another session are dropped once bound", () => {
  it("keeps the bound session's frames and unstamped frames, drops a different session's", async () => {
    const { useConnectionStore, useArtifactStore } = await freshStores();
    useConnectionStore.getState().connect("session_A");
    adapter.emit({ type: "artifact_created", sessionId: "session_OLD", artifact: art("late", "session_OLD") });
    adapter.emit({ type: "artifact_created", sessionId: "session_A", artifact: art("mine", "session_A") });
    adapter.emit({ type: "artifact_created", artifact: art("unstamped", "session_A") });
    await vi.waitFor(() => expect(useArtifactStore.getState().artifacts.map((a) => a.id).sort()).toEqual(["mine", "unstamped"]));
    await new Promise((r) => setTimeout(r, 0));
    expect(useArtifactStore.getState().artifacts.some((a) => a.id === "late")).toBe(false);
  });

  it("an unbound (project-stream) tab still receives every session's frames", async () => {
    const { useConnectionStore, useArtifactStore } = await freshStores();
    useConnectionStore.getState().connect();
    adapter.emit({ type: "artifact_created", sessionId: "session_X", artifact: art("x", "session_X") });
    await vi.waitFor(() => expect(useArtifactStore.getState().artifacts.map((a) => a.id)).toEqual(["x"]));
  });
});

describe("#760 review P3-2 — the webview binds a default session on a sessionless connected", () => {
  function stubActiveSessions(urls: string[]) {
    vi.stubGlobal("fetch", async (url: string) => {
      urls.push(url);
      return new Response(JSON.stringify({ sessions: [
        { sessionId: "session_old", title: "", project: "p", artifactCount: 1, live: false },
        { sessionId: "session_live", title: "", project: "p", artifactCount: 2, live: true },
      ] }));
    });
  }

  it("in the webview it switches to the default live session", async () => {
    (window as unknown as VsWindow).acquireVsCodeApi = () => ({ postMessage() {} });
    const m = document.createElement("meta");
    m.setAttribute("name", META);
    m.setAttribute("content", "http://localhost:29901");
    document.head.appendChild(m);
    const urls: string[] = [];
    stubActiveSessions(urls);
    const { useConnectionStore } = await freshStores();
    useConnectionStore.getState().connect();
    adapter.emit({ type: "connected", sessions: [{ sessionId: "session_live", artifactCount: 2 }], projectHash: "h1" });
    await vi.waitFor(() => expect(adapter.switched).toEqual(["session_live"]));
    expect(urls).toEqual(["http://localhost:29901/api/active-sessions"]);
    expect(useConnectionStore.getState().sessionId).toBe("session_live");
  });

  it("a browser tab stays on the project stream", async () => {
    const urls: string[] = [];
    stubActiveSessions(urls);
    const { useConnectionStore } = await freshStores();
    useConnectionStore.getState().connect();
    adapter.emit({ type: "connected", sessions: [{ sessionId: "session_live", artifactCount: 2 }], projectHash: "h1" });
    await new Promise((r) => setTimeout(r, 20));
    expect(adapter.switched).toEqual([]);
    expect(useConnectionStore.getState().sessionId).toBeNull();
  });
});
