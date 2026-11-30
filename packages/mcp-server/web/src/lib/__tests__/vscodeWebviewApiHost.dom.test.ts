// @vitest-environment-options {"url":"https://webview.test/"}
/**
 * #760 — the VS Code webview's REST calls must go to the daemon.
 *
 * In the webview `location.host` is the `vscode-webview:` id, so api.ts used
 * to build every /api URL against it and the webview CSP refused them all:
 * the view never loaded the session list or snapshot. Now, in the webview
 * only (an `acquireVsCodeApi` global), a valid `deeppairing-daemon-origin`
 * meta in `<head>` becomes the default API host. The bridge socket is also
 * bound to the companion's session so the daemon replays its snapshot.
 *
 * Fakes, not mocks: a fake VS Code API object, a fake `fetch` recording the
 * URLs it was asked for, and fresh module instances per case (api.ts resolves
 * its default host once, at module load, like the real page).
 */
import { describe, it, expect, afterEach, vi } from "vitest";
import { DAEMON_ORIGIN_META, parseLoopbackDaemonOrigin, vscodeWebviewDaemonHost } from "../daemonOrigin";

type VsCodeWindow = { acquireVsCodeApi?: () => { postMessage(m: unknown): void } };
const w = window as unknown as VsCodeWindow;

function addMeta(content: string, where: "head" | "body" = "head"): void {
  const m = document.createElement("meta");
  m.setAttribute("name", DAEMON_ORIGIN_META);
  m.setAttribute("content", content);
  (where === "head" ? document.head : document.body).appendChild(m);
}

function asWebview(posted: unknown[] = []): unknown[] {
  w.acquireVsCodeApi = () => ({ postMessage: (m) => posted.push(m) });
  return posted;
}

async function freshApi() {
  vi.resetModules();
  return import("../api");
}

afterEach(() => {
  document.querySelectorAll(`meta[name="${DAEMON_ORIGIN_META}"]`).forEach((m) => m.remove());
  delete w.acquireVsCodeApi;
  vi.unstubAllGlobals();
});

describe("parseLoopbackDaemonOrigin (shared with the Mermaid renderer)", () => {
  it("returns origin and host:port for an exact loopback http origin", () => {
    expect(parseLoopbackDaemonOrigin("http://localhost:29901")).toEqual({ origin: "http://localhost:29901", host: "localhost:29901" });
    expect(parseLoopbackDaemonOrigin(" http://127.0.0.1:29901 ")).toEqual({ origin: "http://127.0.0.1:29901", host: "127.0.0.1:29901" });
    expect(parseLoopbackDaemonOrigin("http://[::1]:29901")).toEqual({ origin: "http://[::1]:29901", host: "[::1]:29901" });
  });

  it("rejects anything else", () => {
    for (const bad of [null, undefined, "", "https://localhost:29901", "http://localhost", "http://localhost:29901/",
      "http://localhost:0", "http://localhost:65536", "http://example.com:29901", "http://user@localhost:29901"]) {
      expect(parseLoopbackDaemonOrigin(bad), String(bad)).toBeNull();
    }
  });
});

describe("#760 api host in the VS Code webview", () => {
  it("a valid head meta makes the daemon origin the API base", async () => {
    asWebview();
    addMeta("http://localhost:29901");
    const api = await freshApi();
    expect(api.apiBase()).toBe("http://localhost:29901");
    expect(api.API_BASE).toBe("http://localhost:29901");
    expect(api.getCurrentHost()).toBe("localhost:29901");
    // Clearing a switched host falls back to the daemon, never the webview id.
    api.setCurrentHost("localhost:29902");
    api.setCurrentHost("");
    expect(api.apiBase()).toBe("http://localhost:29901");
  });

  it("an /api read is built against the daemon, not the webview host", async () => {
    asWebview();
    addMeta("http://127.0.0.1:29901");
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => { urls.push(url); return new Response("{}"); });
    const api = await freshApi();
    await api.apiGet(`${api.apiBase()}/api/active-sessions`);
    expect(urls).toEqual(["http://127.0.0.1:29901/api/active-sessions"]);
  });

  it("an invalid or non-loopback meta leaves the host unchanged", async () => {
    for (const bad of ["http://evil.example:29901", "https://localhost:29901", "http://localhost:29901/x", "localhost:29901"]) {
      document.querySelectorAll(`meta[name="${DAEMON_ORIGIN_META}"]`).forEach((m) => m.remove());
      asWebview();
      addMeta(bad);
      const api = await freshApi();
      expect(api.apiBase(), bad).toBe("http://webview.test");
    }
  });

  it("a meta placed in <body> is ignored", async () => {
    asWebview();
    addMeta("http://localhost:29901", "body");
    expect(vscodeWebviewDaemonHost()).toBeNull();
    const api = await freshApi();
    expect(api.apiBase()).toBe("http://webview.test");
  });

  it("non-webview pages (no acquireVsCodeApi) are unchanged even with a valid meta", async () => {
    addMeta("http://localhost:29901");
    expect(vscodeWebviewDaemonHost()).toBeNull();
    const api = await freshApi();
    expect(api.apiBase()).toBe("http://webview.test");
    expect(api.wsBase()).toBe("ws://webview.test/ws");
  });
});

describe("#760 project hash seed for the webview bootstrap", () => {
  it("off the webview it is a synchronous no-op (no fetch)", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => { urls.push(url); return new Response("{}"); });
    vi.resetModules();
    const { seedWebviewProjectHash } = await import("../../stores/connection");
    expect(seedWebviewProjectHash()).toBeNull();
    expect(urls).toEqual([]);
  });

  it("in the webview it learns the hash from the daemon's /api/daemon-info", async () => {
    asWebview();
    addMeta("http://localhost:29901");
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      urls.push(url);
      return new Response(JSON.stringify({ projectHash: "abc123" }));
    });
    vi.resetModules();
    const { seedWebviewProjectHash, useConnectionStore } = await import("../../stores/connection");
    const seeding = seedWebviewProjectHash();
    expect(seeding).not.toBeNull();
    await seeding;
    expect(urls).toEqual(["http://localhost:29901/api/daemon-info"]);
    expect(useConnectionStore.getState().projectHash).toBe("abc123");
    // Known hash: nothing more to do.
    expect(seedWebviewProjectHash()).toBeNull();
  });

  it("a probe that never answers is abandoned after the timeout", async () => {
    asWebview();
    addMeta("http://localhost:29901");
    let aborted = false;
    vi.stubGlobal("fetch", (_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => { aborted = true; reject(new DOMException("aborted", "AbortError")); });
    }));
    vi.resetModules();
    const { seedWebviewProjectHash, useConnectionStore } = await import("../../stores/connection");
    const started = Date.now();
    await seedWebviewProjectHash(30);
    expect(aborted).toBe(true);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(useConnectionStore.getState().projectHash).toBeNull();
  });

  it("a failed probe leaves the hash unset", async () => {
    asWebview();
    addMeta("http://localhost:29901");
    vi.stubGlobal("fetch", async () => { throw new TypeError("refused"); });
    vi.resetModules();
    const { seedWebviewProjectHash, useConnectionStore } = await import("../../stores/connection");
    await seedWebviewProjectHash();
    expect(useConnectionStore.getState().projectHash).toBeNull();
  });
});

describe("#760 VSCodeAdapter binds the bridge socket to the session", () => {
  it("dp:ready names the bound session, and switchSession re-sends it", async () => {
    const posted = asWebview();
    vi.resetModules();
    const { VSCodeAdapter, createAdapter } = await import("../connection-adapter");
    const adapter = createAdapter(undefined, "session_p_1234abcd");
    expect(adapter).toBeInstanceOf(VSCodeAdapter);
    adapter.connect();
    expect(posted).toEqual([{ type: "dp:ready", sessionId: "session_p_1234abcd" }]);
    (adapter as InstanceType<typeof VSCodeAdapter>).switchSession("session_p_1234abcd_other");
    expect(posted[1]).toEqual({ type: "dp:ready", sessionId: "session_p_1234abcd_other" });
  });

  it("with no session the ready message stays bare", async () => {
    const posted = asWebview();
    vi.resetModules();
    const { VSCodeAdapter } = await import("../connection-adapter");
    new VSCodeAdapter().connect();
    expect(posted).toEqual([{ type: "dp:ready" }]);
  });
});

describe("#760 review P2-2 VSCodeAdapter surfaces refused snapshots", () => {
  const host = (data: unknown) => window.dispatchEvent(new MessageEvent("message", { origin: location.origin, data: { type: "dp:message", data } }));

  it("ignores a queued old-session refusal before latching and still handles the new session's refusal", async () => {
    const posted = asWebview();
    vi.resetModules();
    const { VSCodeAdapter } = await import("../connection-adapter");
    const adapter = new VSCodeAdapter("session_a");
    const got: unknown[] = [];
    const refusals: unknown[] = [];
    adapter.onMessage((data) => got.push(data));
    adapter.onConnectionRefused((info) => refusals.push(info));
    adapter.connect();
    const queued = Promise.resolve().then(() => {
      host({ type: "connection_refused", code: "session_review_conflict", sessionId: "session_a", message: "old review" });
      host({ type: "connection_refused", sessionId: "session_a", message: "old snapshot unavailable" });
    });
    adapter.switchSession("session_b");
    await queued;
    expect(refusals).toEqual([]);
    expect(got).toEqual([]);
    adapter.retryAfterRefusal();
    expect(posted).toEqual([{ type: "dp:ready", sessionId: "session_a" }, { type: "dp:ready", sessionId: "session_b" }]);

    const current = { type: "connection_refused", code: "session_review_conflict", sessionId: "session_b", message: "current review" };
    host(current);
    host(current);
    expect(refusals).toEqual([{ code: current.code, sessionId: "session_b", message: current.message }]);
    expect(got).toEqual([]);
    adapter.retryAfterRefusal();
    adapter.retryAfterRefusal();
    expect(posted).toEqual([
      { type: "dp:ready", sessionId: "session_a" },
      { type: "dp:ready", sessionId: "session_b" },
      { type: "dp:ready", sessionId: "session_b" },
    ]);
  });

  it.each([
    { bound: undefined, named: "session_a", expected: "session_a" },
    { bound: "session_b", named: undefined, expected: undefined },
    { bound: "session_b", named: "", expected: undefined },
  ])("preserves unbound or unscoped refusal behavior ($bound, $named)", async ({ bound, named, expected }) => {
    const posted = asWebview();
    vi.resetModules();
    const { VSCodeAdapter } = await import("../connection-adapter");
    const adapter = new VSCodeAdapter(bound);
    const refusals: unknown[] = [];
    adapter.onConnectionRefused((info) => refusals.push(info));
    adapter.connect();
    host({ type: "connection_refused", code: "session_review_conflict", sessionId: named, message: "review" });
    expect(refusals).toEqual([{ code: "session_review_conflict", sessionId: expected, message: "review" }]);
    adapter.retryAfterRefusal();
    adapter.retryAfterRefusal();
    expect(posted).toEqual(bound
      ? [{ type: "dp:ready", sessionId: bound }, { type: "dp:ready", sessionId: bound }]
      : [{ type: "dp:ready" }, { type: "dp:ready" }]);
  });

  it("a review-conflict refusal reaches onConnectionRefused (not the reducer) and Retry re-sends dp:ready once", async () => {
    const posted = asWebview();
    vi.resetModules();
    const { VSCodeAdapter } = await import("../connection-adapter");
    const adapter = new VSCodeAdapter("session_a");
    const got: unknown[] = [];
    const refusals: unknown[] = [];
    adapter.onMessage((d) => got.push(d));
    adapter.onConnectionRefused((r) => refusals.push(r));
    adapter.connect();
    host({ type: "connection_refused", code: "session_review_conflict", sessionId: "session_a", message: "review" });
    host({ type: "connection_refused", code: "session_review_conflict", sessionId: "session_a", message: "review" });
    expect(got).toEqual([]);
    expect(refusals).toEqual([{ code: "session_review_conflict", sessionId: "session_a", message: "review" }]);

    adapter.retryAfterRefusal();
    adapter.retryAfterRefusal(); // not latched any more: no second ready
    expect(posted).toEqual([{ type: "dp:ready", sessionId: "session_a" }, { type: "dp:ready", sessionId: "session_a" }]);
  });

  it("a generic refusal is reported without latching (the bridge keeps its bounded backoff)", async () => {
    const posted = asWebview();
    vi.resetModules();
    const { VSCodeAdapter } = await import("../connection-adapter");
    const adapter = new VSCodeAdapter("session_a");
    const refusals: unknown[] = [];
    adapter.onConnectionRefused((r) => refusals.push(r));
    adapter.connect();
    host({ type: "connection_refused", sessionId: "session_a", message: "temporarily unavailable" });
    expect(refusals).toEqual([{ code: undefined, sessionId: "session_a", message: "temporarily unavailable" }]);
    adapter.retryAfterRefusal();
    expect(posted).toHaveLength(1);
  });
});
