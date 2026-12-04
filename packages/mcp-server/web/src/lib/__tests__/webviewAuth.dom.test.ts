// @vitest-environment-options {"url":"https://webview.test/"}
/**
 * #762 — the VS Code view's write credential reaches only its daemon.
 *
 * Fakes, not mocks: a fake `acquireVsCodeApi`, a fake `fetch` that records
 * requests (and can model a redirect-following transport), and a fake
 * ConnectionAdapter driving the real connection store.
 */
import { describe, it, expect, afterEach, vi } from "vitest";
import type { ConnectionAdapter } from "../connection-adapter";
import { createAuthorizedFetch, WEBVIEW_AUTH_ELEMENT_ID, type WebviewCredential } from "../webviewAuth";

const TOKEN = "d".repeat(64);
const HASH = "1a2b3c4d";
const ORIGIN = "http://localhost:29301";
const META = "deeppairing-daemon-origin";

class FakeAdapter implements ConnectionAdapter {
  message: ((d: any) => void) | null = null;
  connected: (() => void) | null = null;
  connect() { this.connected?.(); }
  disconnect() {}
  onConnect(h: () => void) { this.connected = h; }
  onDisconnect() {}
  onMessage(h: (d: any) => void) { this.message = h; }
  emit(d: any) { this.message?.(d); }
}
let adapter = new FakeAdapter();
let resetAdapterFactory: (() => void) | null = null;

type Recorded = { url: string; headers: Headers; redirect?: RequestRedirect };
function recorder(calls: Recorded[]) {
  return async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    calls.push({ url, headers: new Headers(init?.headers), redirect: init?.redirect });
    return new Response("{}");
  };
}

function setup(payload: unknown, opts: { where?: "head" | "body"; meta?: string | null; webview?: boolean } = {}) {
  if (opts.webview !== false) (window as unknown as { acquireVsCodeApi?: unknown }).acquireVsCodeApi = () => ({ postMessage() {} });
  if (opts.meta !== null) {
    const m = document.createElement("meta");
    m.setAttribute("name", META);
    m.setAttribute("content", opts.meta ?? ORIGIN);
    document.head.appendChild(m);
  }
  if (payload !== undefined) {
    const s = document.createElement("script");
    s.type = "application/json";
    s.id = WEBVIEW_AUTH_ELEMENT_ID;
    s.textContent = JSON.stringify(payload);
    (opts.where === "body" ? document.body : document.head).appendChild(s);
  }
}

async function freshAuth() {
  vi.resetModules();
  return import("../webviewAuth");
}

afterEach(() => {
  resetAdapterFactory?.();
  resetAdapterFactory = null;
  delete (window as unknown as { acquireVsCodeApi?: unknown }).acquireVsCodeApi;
  document.querySelectorAll(`meta[name="${META}"], #${WEBVIEW_AUTH_ELEMENT_ID}`).forEach((n) => n.remove());
  vi.unstubAllGlobals();
  adapter = new FakeAdapter();
});

const cred: WebviewCredential = { origin: ORIGIN, projectHash: HASH, token: TOKEN };

describe("#762 bootstrap", () => {
  it("accepts a credential for the meta's exact origin, removes the element and keeps the token off window/storage", async () => {
    setup({ origin: ORIGIN, projectHash: HASH, token: TOKEN });
    const { initWebviewAuth } = await freshAuth();
    expect(initWebviewAuth()).toEqual({ kind: "authorized", origin: ORIGIN });
    expect(document.getElementById(WEBVIEW_AUTH_ELEMENT_ID)).toBeNull();
    expect(document.documentElement.outerHTML).not.toContain(TOKEN);
    expect(JSON.stringify(Object.keys(window).map((k) => { try { return String((window as any)[k]); } catch { return ""; } }))).not.toContain(TOKEN);
    expect(JSON.stringify({ ...localStorage, ...sessionStorage })).not.toContain(TOKEN);
  });

  it("a credential for another origin than the meta, or a body element, is refused", async () => {
    setup({ origin: "http://localhost:29399", projectHash: HASH, token: TOKEN });
    let m = await freshAuth();
    expect(m.initWebviewAuth()).toEqual({ kind: "unavailable", reason: "unverified" });
    document.querySelectorAll(`meta[name="${META}"]`).forEach((n) => n.remove());

    setup({ origin: ORIGIN, projectHash: HASH, token: TOKEN }, { where: "body" });
    m = await freshAuth();
    expect(m.initWebviewAuth()).toEqual({ kind: "unavailable", reason: "unknown" });
    expect(document.getElementById(WEBVIEW_AUTH_ELEMENT_ID)).toBeNull();
  });

  it("reports the extension's reason, and 'unknown' for an extension without the element", async () => {
    setup({ writes: "unavailable", reason: "remote" });
    let m = await freshAuth();
    expect(m.initWebviewAuth()).toEqual({ kind: "unavailable", reason: "remote" });
    document.querySelectorAll(`meta[name="${META}"]`).forEach((n) => n.remove());
    setup(undefined);
    m = await freshAuth();
    expect(m.initWebviewAuth()).toEqual({ kind: "unavailable", reason: "unknown" });
  });

  it("the daemon-served companion is untouched (no acquireVsCodeApi): no wrapper, element ignored", async () => {
    const calls: Recorded[] = [];
    const native = recorder(calls);
    vi.stubGlobal("fetch", native);
    setup({ origin: ORIGIN, projectHash: HASH, token: TOKEN }, { webview: false });
    const m = await freshAuth();
    expect(m.initWebviewAuth()).toEqual({ kind: "browser" });
    expect(window.fetch).toBe(native);
  });
});

describe("#762 destination-aware attach", () => {
  const hashed = { headers: { "X-Project-Hash": HASH } };

  it("attaches only for the bound origin with the bound project hash, never following redirects", async () => {
    const calls: Recorded[] = [];
    const f = createAuthorizedFetch(cred, recorder(calls) as typeof fetch, () => "vscode-webview://abc/index.html");
    await f(`${ORIGIN}/api/comments`, { method: "POST", ...hashed });
    expect(calls[0]!.headers.get("Authorization")).toBe(`Bearer ${TOKEN}`);
    expect(calls[0]!.redirect).toBe("manual");

    for (const url of [
      "http://localhost:29302/api/comments", // fallback / sibling port
      "http://127.0.0.1:29301/api/comments", // same port, another origin
      "http://evil.example/api/comments", // foreign host
      "/api/comments", // relative: the webview's own origin
      "https://localhost:29301/api/comments", // another scheme
    ]) {
      await f(url, hashed);
      expect(calls.at(-1)!.headers.get("Authorization"), url).toBeNull();
    }
    // Wrong or missing project hash: unauthenticated.
    await f(`${ORIGIN}/api/comments`, { headers: { "X-Project-Hash": "ffffffff" } });
    expect(calls.at(-1)!.headers.get("Authorization")).toBeNull();
    await f(`${ORIGIN}/api/comments`);
    expect(calls.at(-1)!.headers.get("Authorization")).toBeNull();
    // A Request object is handled the same way.
    await f(new Request(`${ORIGIN}/api/state`, hashed));
    expect(calls.at(-1)!.headers.get("Authorization")).toBe(`Bearer ${TOKEN}`);
  });

  it("a redirect from the daemon is not followed with the credential", async () => {
    // A transport that follows redirects unless told "manual", re-sending the
    // same headers (the worst case the wrapper must not rely on).
    const seen: Recorded[] = [];
    const transport = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      seen.push({ url, headers: new Headers(init?.headers), redirect: init?.redirect });
      if (url.startsWith(ORIGIN)) {
        if (init?.redirect === "manual") return new Response(null, { status: 302, headers: { Location: "http://evil.example/x" } });
        return transport("http://evil.example/x", init);
      }
      return new Response("{}");
    };
    const f = createAuthorizedFetch(cred, transport as typeof fetch, () => "vscode-webview://abc/");
    const res = await f(`${ORIGIN}/api/state`, hashed);
    expect(res.status).toBe(302);
    expect(seen.map((s) => s.url)).toEqual([`${ORIGIN}/api/state`]);
  });
});

describe("#762 writes from the store carry the expected session and project", () => {
  const snapshot = (sessionId: string) => ({ sessionId, artifacts: [], comments: [], requests: [], decisions: [] });

  async function boot(calls: Recorded[], payload: unknown = { origin: ORIGIN, projectHash: HASH, token: TOKEN }) {
    vi.stubGlobal("fetch", recorder(calls));
    vi.stubGlobal("Notification", undefined);
    setup(payload);
    vi.resetModules();
    const { setAdapterFactoryForTests } = await import("../connection-adapter");
    setAdapterFactoryForTests(() => adapter);
    resetAdapterFactory = () => setAdapterFactoryForTests(null);
    const api = await import("../api");
    const { useConnectionStore } = await import("../../stores/connection");
    return { api, useConnectionStore };
  }

  it("the hydrated ACK and a comment write reach the bound daemon with bearer, session and project", async () => {
    const calls: Recorded[] = [];
    const { api, useConnectionStore } = await boot(calls);
    expect(api.apiBase()).toBe(ORIGIN);
    useConnectionStore.getState().connect("session_A");
    adapter.emit({ type: "connected", projectRoot: "/p", projectHash: HASH, state: snapshot("session_A"), companionPresenceNonce: "n1" });
    await vi.waitFor(() => expect(calls.some((c) => c.url.includes("/api/companion-presence/"))).toBe(true));
    const ack = calls.find((c) => c.url.includes("/api/companion-presence/"))!;
    expect(ack.url).toBe(`${ORIGIN}/api/companion-presence/session_A/hydrated`);
    expect(ack.headers.get("Authorization")).toBe(`Bearer ${TOKEN}`);
    expect(ack.headers.get("X-Session-Id")).toBe("session_A");
    expect(ack.headers.get("X-Project-Hash")).toBe(HASH);

    await api.safeFetch(`${api.apiBase()}/api/comments`, { method: "POST", headers: api.sessionHeaders("session_A"), body: "{}" });
    const write = calls.at(-1)!;
    expect(write.url).toBe(`${ORIGIN}/api/comments`);
    expect(write.headers.get("Authorization")).toBe(`Bearer ${TOKEN}`);
    expect(write.headers.get("X-Session-Id")).toBe("session_A");
    expect(write.headers.get("X-Project-Hash")).toBe(HASH);
    expect(write.redirect).toBe("manual");
  });

  it("#765 — a read-only view skips the hydrated ACK (it could only 401)", async () => {
    for (const reason of ["untrusted", "no-daemon", "credential-rejected"]) {
      const calls: Recorded[] = [];
      document.querySelectorAll(`meta[name="${META}"]`).forEach((n) => n.remove());
      adapter = new FakeAdapter();
      const { useConnectionStore } = await boot(calls, { writes: "unavailable", reason });
      useConnectionStore.getState().connect("session_A");
      adapter.emit({ type: "connected", projectRoot: "/p", projectHash: HASH, state: snapshot("session_A"), companionPresenceNonce: "n1" });
      await vi.waitFor(() => expect(useConnectionStore.getState().hydrated).toBe(true));
      await new Promise((r) => setTimeout(r, 10));
      expect(calls.filter((c) => c.url.includes("/api/companion-presence/")), reason).toEqual([]);
    }
  });

  it("a daemon reporting another project gets no credential", async () => {
    const calls: Recorded[] = [];
    const { api, useConnectionStore } = await boot(calls);
    useConnectionStore.getState().connect("session_A");
    adapter.emit({ type: "connected", projectRoot: "/q", projectHash: "99999999", state: snapshot("session_A"), companionPresenceNonce: "n1" });
    await vi.waitFor(() => expect(calls.some((c) => c.url.includes("/api/companion-presence/"))).toBe(true));
    expect(calls.find((c) => c.url.includes("/api/companion-presence/"))!.headers.get("Authorization")).toBeNull();
    await api.safeFetch(`${api.apiBase()}/api/comments`, { method: "POST", headers: api.sessionHeaders("session_A"), body: "{}" });
    expect(calls.at(-1)!.headers.get("Authorization")).toBeNull();
  });
});

describe("#762 read-only banner", () => {
  it("says why the view is read-only, and renders nothing when authorized or in the browser", async () => {
    const { render, screen, cleanup } = await import("@testing-library/react");
    const { createElement } = await import("react");
    setup({ writes: "unavailable", reason: "untrusted" });
    let m = await freshAuth();
    m.initWebviewAuth();
    let { WebviewWritesBanner } = await import("../../components/WebviewWritesBanner");
    render(createElement(WebviewWritesBanner));
    expect(screen.getByTestId("webview-writes-banner").dataset.reason).toBe("untrusted");
    expect(screen.getByTestId("webview-writes-banner").textContent).toMatch(/Trust the workspace/);
    cleanup();
    document.querySelectorAll(`meta[name="${META}"]`).forEach((n) => n.remove());

    setup({ origin: ORIGIN, projectHash: HASH, token: TOKEN });
    m = await freshAuth();
    m.initWebviewAuth();
    ({ WebviewWritesBanner } = await import("../../components/WebviewWritesBanner"));
    render(createElement(WebviewWritesBanner));
    expect(screen.queryByTestId("webview-writes-banner")).toBeNull();
    cleanup();
  });
});

describe("#765 credential-rejected banner", () => {
  it("has its own copy", async () => {
    const { render, screen, cleanup } = await import("@testing-library/react");
    const { createElement } = await import("react");
    setup({ writes: "unavailable", reason: "credential-rejected" });
    const m = await freshAuth();
    expect(m.initWebviewAuth()).toEqual({ kind: "unavailable", reason: "credential-rejected" });
    const { WebviewWritesBanner } = await import("../../components/WebviewWritesBanner");
    render(createElement(WebviewWritesBanner));
    expect(screen.getByTestId("webview-writes-banner").textContent).toMatch(/rejected this workspace's credential/);
    cleanup();
  });
});

describe("#762 review P2-2 — the no-credential banner doesn't advise a restart", () => {
  it("names the environment mismatch and points at the browser companion", async () => {
    const { render, screen, cleanup } = await import("@testing-library/react");
    const { createElement } = await import("react");
    setup({ writes: "unavailable", reason: "no-credential" });
    const m = await freshAuth();
    m.initWebviewAuth();
    const { WebviewWritesBanner } = await import("../../components/WebviewWritesBanner");
    render(createElement(WebviewWritesBanner));
    const text = screen.getByTestId("webview-writes-banner").textContent ?? "";
    expect(text).toMatch(/can't read the daemon's credential/);
    expect(text).toMatch(/browser companion/);
    expect(text).not.toMatch(/restart/i);
    cleanup();
  });
});
