/**
 * #727 / #760 — the daemon origin an embedder (the VS Code extension) names.
 *
 * In the VS Code webview the companion document is the extension's bundled
 * copy at a `vscode-webview:` origin, not a page the daemon served, so
 * neither relative URLs nor `location.host` reach the daemon. The extension
 * names the daemon it trusts in `<meta name="deeppairing-daemon-origin">`.
 * Only an exact loopback `http://host:port` (no path, credentials, query or
 * trailing slash) is accepted, and only from `<head>`.
 *
 * Dependency-free so both api.ts (module init) and the Mermaid renderer can
 * share one parser.
 */

/** Meta tag the VS Code extension sets to the daemon origin it trusts. */
export const DAEMON_ORIGIN_META = "deeppairing-daemon-origin";

const LOOPBACK_DAEMON_ORIGIN = /^http:\/\/((?:localhost|127\.0\.0\.1|\[::1\]):([1-9][0-9]{0,4}))$/;

/** The exact loopback daemon origin and its `host:port`, or null. */
export function parseLoopbackDaemonOrigin(
  daemonOrigin: string | null | undefined,
): { origin: string; host: string } | null {
  const origin = daemonOrigin?.trim() ?? "";
  const m = LOOPBACK_DAEMON_ORIGIN.exec(origin);
  if (!m || Number(m[2]) > 65535) return null;
  return { origin, host: m[1]! };
}

/** The embedder's daemon-origin meta, read from `<head>` only. */
export function readDaemonOriginMeta(): string | null {
  if (typeof document === "undefined") return null;
  return document.querySelector(`head > meta[name="${DAEMON_ORIGIN_META}"]`)?.getAttribute("content") ?? null;
}

/** Whether the companion is running inside the VS Code view. */
export function inVsCodeWebview(): boolean {
  return typeof window !== "undefined"
    && typeof (window as unknown as { acquireVsCodeApi?: unknown }).acquireVsCodeApi === "function";
}

/** #760 — the daemon `host:port` the VS Code webview's REST calls must use,
 *  or null off the webview (no `acquireVsCodeApi`) or without a valid meta.
 *  The webview document is rebuilt whenever the followed daemon's port
 *  changes (webview-provider.ts), so reading this once at startup is enough. */
export function vscodeWebviewDaemonHost(): string | null {
  if (!inVsCodeWebview()) return null;
  return parseLoopbackDaemonOrigin(readDaemonOriginMeta())?.host ?? null;
}
