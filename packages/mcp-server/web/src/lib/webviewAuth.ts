/**
 * #762 — the VS Code view's write credential, attached only to its daemon.
 *
 * The daemon injects its bearer token (`window.__deepPairingToken`) only into
 * HTML it serves. In the VS Code webview the document is the extension's
 * bundled copy, so the extension passes a verified binding instead: a
 * non-executable `<script type="application/json" id="deeppairing-webview-auth">`
 * in `<head>` (see the extension's daemon-binding.ts) holding
 * `{ origin, projectHash, token }`, or `{ writes: "unavailable", reason }`
 * when this context gets no credential (remote, untrusted, dev, unverified).
 *
 * Read once at startup, then the element is removed. The token lives only in
 * this module's closure: never on `window`, in storage, URLs, logs or
 * messages. It is attached by a fetch wrapper, never by `sessionHeaders()`:
 *  - only when the request's resolved origin is exactly the bound daemon
 *    origin (which must also be the extension's daemon-origin meta), so a
 *    switched host, fallback port or sibling project never receives it;
 *  - only when the request already carries the bound project's
 *    `X-Project-Hash` (a wrong-project request fails closed, unauthenticated);
 *  - with `redirect: "manual"`, so a redirect is never followed with it.
 * The daemon-served companion is untouched: no `acquireVsCodeApi`, no wrapper.
 */
import { parseLoopbackDaemonOrigin, readDaemonOriginMeta } from "./daemonOrigin";

export const WEBVIEW_AUTH_ELEMENT_ID = "deeppairing-webview-auth";

export interface WebviewCredential {
  origin: string;
  projectHash: string;
  token: string;
}

export type WebviewWriteState =
  /** Not the VS Code webview (the daemon-served companion). */
  | { kind: "browser" }
  /** The webview holds a credential for this daemon origin. */
  | { kind: "authorized"; origin: string }
  /** The webview is read-only; `reason` says why. */
  | { kind: "unavailable"; reason: string };

const KNOWN_REASONS = new Set(["remote", "untrusted", "dev", "no-daemon", "no-credential", "credential-rejected", "unverified"]);

function isVSCodeWebview(): boolean {
  return typeof window !== "undefined" &&
    typeof (window as unknown as { acquireVsCodeApi?: unknown }).acquireVsCodeApi === "function";
}

/**
 * Read (and remove) the extension's binding element. Only a `<head>` element
 * counts; any element with the id elsewhere is removed and ignored. A
 * credential is accepted only for the exact loopback origin the daemon-origin
 * meta names.
 */
export function readWebviewAuthBootstrap(): { state: WebviewWriteState; credential: WebviewCredential | null } {
  if (!isVSCodeWebview() || typeof document === "undefined") return { state: { kind: "browser" }, credential: null };
  const el = document.querySelector(`head > script#${WEBVIEW_AUTH_ELEMENT_ID}[type="application/json"]`);
  const text = el?.textContent ?? null;
  document.querySelectorAll(`#${WEBVIEW_AUTH_ELEMENT_ID}`).forEach((n) => n.remove());
  // No element: an extension that predates #762.
  if (text === null) return { state: { kind: "unavailable", reason: "unknown" }, credential: null };
  let payload: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === "object") payload = parsed as Record<string, unknown>;
  } catch { /* malformed: unavailable below */ }

  const meta = parseLoopbackDaemonOrigin(readDaemonOriginMeta());
  if (
    typeof payload.token === "string" && /^[A-Za-z0-9_-]{32,256}$/.test(payload.token) &&
    typeof payload.projectHash === "string" && /^[0-9a-f]{8}$/.test(payload.projectHash) &&
    typeof payload.origin === "string" && meta !== null && payload.origin === meta.origin
  ) {
    const credential = { origin: meta.origin, projectHash: payload.projectHash, token: payload.token };
    return { state: { kind: "authorized", origin: meta.origin }, credential };
  }
  const reason = typeof payload.reason === "string" && KNOWN_REASONS.has(payload.reason) ? payload.reason : "unverified";
  return { state: { kind: "unavailable", reason }, credential: null };
}

/** The request's URL resolved against the page, or null. */
function resolvedUrl(input: RequestInfo | URL, base: string): URL | null {
  try {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    return new URL(raw, base);
  } catch {
    return null;
  }
}

/** A fetch that adds the bearer only for the bound daemon (see the module
 *  comment). Exported for tests; `initWebviewAuth` installs it. */
export function createAuthorizedFetch(
  credential: WebviewCredential,
  nativeFetch: typeof fetch,
  base: () => string = () => (typeof location !== "undefined" ? location.href : "http://invalid/"),
): typeof fetch {
  return (input: RequestInfo | URL, init?: RequestInit) => {
    const url = resolvedUrl(input, base());
    if (!url || url.origin !== credential.origin) return nativeFetch(input, init);
    const headers = new Headers(typeof Request !== "undefined" && input instanceof Request ? input.headers : undefined);
    new Headers(init?.headers).forEach((value, key) => headers.set(key, value));
    if (headers.get("X-Project-Hash") !== credential.projectHash) return nativeFetch(input, init);
    headers.set("Authorization", `Bearer ${credential.token}`);
    return nativeFetch(input, { ...init, headers, redirect: "manual" });
  };
}

let state: WebviewWriteState = { kind: "browser" };
let initialized = false;

/** Read the bootstrap once and, with a credential, install the wrapper. */
export function initWebviewAuth(): WebviewWriteState {
  if (initialized) return state;
  initialized = true;
  const boot = readWebviewAuthBootstrap();
  state = boot.state;
  if (boot.credential && typeof window !== "undefined" && typeof window.fetch === "function") {
    window.fetch = createAuthorizedFetch(boot.credential, window.fetch.bind(window));
  }
  return state;
}

/** Whether this page can write, and if not, why. */
export function webviewWriteState(): WebviewWriteState {
  return state;
}
