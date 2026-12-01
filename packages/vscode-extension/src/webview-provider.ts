import * as vscode from "vscode";
import WebSocket from "ws";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { DAEMON_ORIGIN_META, daemonOrigin, validDaemonPort, webviewHeadTags } from "./webview-csp";
import { DaemonBridge, bridgeSessionId } from "./daemon-bridge";
import { chooseDaemonPort } from "./daemon-choice";
import {
  bindingForDocument, bindingKey, boundIdentity, bindingStillCurrent, isNoResponseError, keepBinding, parseDiscovery, resolveBinding, sidecarCandidates, webviewAuthTag,
  type BindingContext, type BindingDeps, type BindingResult, type DaemonDiscovery, type TokenSidecar,
} from "./daemon-binding";

/**
 * Provides the deepPairing companion UI as a VS Code webview sidebar.
 *
 * Architecture:
 * - Loads the built React app HTML into the webview
 * - Bridges WebSocket messages between the webview and the deepPairing daemon
 * - Discovers the daemon port from .deeppairing/daemon.json
 * - Shows VS Code notifications when decisions/plans arrive
 *
 * Experimental preview. The supported workflow is Claude Code plus the browser
 * companion. See ../README.md for the known limitations.
 */
export class DeepPairingViewProvider implements vscode.WebviewViewProvider {
  private view?: vscode.WebviewView;
  private serverPort = 3847;
  /** #727 — the port read from daemon.json, or null before one is found. Only
   *  a discovered port is ever allowed as a webview frame source. */
  private discoveredPort: number | null = null;
  /** The daemon WebSocket, bridged to the webview (see daemon-bridge.ts). */
  private readonly bridge: DaemonBridge;
  /** Watches each workspace's .deeppairing/daemon.json so we re-discover after activation. */
  private daemonWatchers: vscode.FileSystemWatcher[] = [];
  /** #762 — the daemon.json behind `discoveredPort` (null when none names it). */
  private chosen: DaemonDiscovery | null = null;
  /** #762 — the write binding the current document was rendered with. */
  private binding: BindingResult = { kind: "unavailable", reason: "no-daemon" };
  /** Bumped by every binding refresh; a stale async result is dropped. */
  private bindingGeneration = 0;
  private disposables: vscode.Disposable[] = [];

  constructor(private readonly extensionUri: vscode.Uri) {
    this.bridge = new DaemonBridge({
      createSocket: (url) => new WebSocket(url),
      resolveUrl: () => this.resolveWsUrl(),
      post: (msg) => { void this.view?.webview.postMessage(msg); },
      onDaemonMessage: (msg) => this.notify(msg),
    });
  }

  async resolveWebviewView(
    webviewView: vscode.WebviewView,
    _context: vscode.WebviewViewResolveContext,
    _token: vscode.CancellationToken,
  ): Promise<void> {
    this.view = webviewView;

    // Discover server port
    this.discoverPort();
    this.applyOptions(webviewView.webview);

    // Watch each workspace's daemon.json so we pick up daemons that start
    // after the extension activates, or switch workspaces with different daemons.
    this.watchDaemonFiles(webviewView.webview);

    // Set up message bridge. Every "dp:ready" (first load, a hide/show
    // reload, a rebuild after the daemon moved) reconnects so the daemon
    // replays its snapshot into the fresh document.
    webviewView.webview.onDidReceiveMessage((msg) => {
      if (msg?.type === "dp:ready") {
        // #760 — the companion names its bound session so the daemon replays
        // that session's snapshot (see daemon-bridge.ts).
        this.bridge.ready(bridgeSessionId(msg.sessionId));
      } else if (msg?.type === "dp:disconnect") {
        this.bridge.disconnect();
      }
    });

    this.disposables.push(vscode.workspace.onDidChangeWorkspaceFolders(() => {
      this.onWorkspaceFoldersChanged(webviewView.webview);
    }));

    // #762 — trust granted later: re-evaluate the write binding.
    this.disposables.push(vscode.workspace.onDidGrantWorkspaceTrust(() => {
      void this.refreshBinding(webviewView.webview, true);
    }));

    webviewView.onDidDispose(() => {
      this.bridge.disconnect();
      this.bindingGeneration++;
      for (const w of this.daemonWatchers) w.dispose();
      this.daemonWatchers = [];
      for (const d of this.disposables) d.dispose();
      this.disposables = [];
    });

    // Load the webview HTML once the write binding is known, so a credential
    // does not cost a second document load.
    await this.refreshBinding(webviewView.webview, false);
    webviewView.webview.html = this.getHtml(webviewView.webview);
  }

  /** #762 — VS Code facts that gate the credential (see daemon-binding.ts). */
  private bindingContext(): BindingContext {
    return {
      remoteName: vscode.env.remoteName,
      webUi: vscode.env.uiKind === vscode.UIKind.Web,
      trusted: vscode.workspace.isTrusted,
      dev: process.env.DEEPPAIRING_DEV === "true",
    };
  }

  private bindingDeps(isCurrent?: () => boolean): BindingDeps {
    return {
      isCurrent,
      readDiscovery: (file) => readDiscoveryFile(file),
      readSidecars: (projectRoot) => readSidecarFiles(projectRoot),
      fetchDaemonInfo: async (port) => {
        let res: Response;
        try {
          // `manual`: the daemon never redirects /api/daemon-info, so a 3xx
          // is an answer from something else and must withdraw — with
          // `error` it would reject and pass for "no response".
          res = await fetch(`http://localhost:${port}/api/daemon-info`, {
            redirect: "manual",
            signal: AbortSignal.timeout(1500),
          });
        } catch (err) {
          // Only a timeout or a refused connection is "no response" (which
          // may keep an unchanged binding). Any other failure is treated as
          // an unverified answer, which withdraws.
          if (isNoResponseError(err)) return null;
          return { status: 0, body: null };
        }
        // #766 review — status comes from the headers. A non-2xx answer is
        // a completed rejection: never wait on (or time out reading) its body,
        // which would otherwise pass for silence and keep the binding.
        if (res.status < 200 || res.status >= 300) {
          discardBody(res);
          return { status: res.status, body: null };
        }
        let body: unknown = null;
        try {
          body = await res.json();
        } catch (err) {
          // #765 — headers arrived but the body didn't within the timeout:
          // that is silence too (an unchanged binding is kept), not an
          // answered failure. A body that isn't JSON still withdraws.
          if (isNoResponseError(err)) return null;
          body = null;
        }
        return { status: res.status, body };
      },
      probeToken: async (port, token, projectHash) => {
        let res: Response;
        try {
          res = await fetch(`http://localhost:${port}/api/files`, {
            headers: { Authorization: `Bearer ${token}`, "X-Project-Hash": projectHash },
            // Never follow a redirect with the credential.
            redirect: "manual",
            signal: AbortSignal.timeout(1500),
          });
        } catch (err) {
          if (isNoResponseError(err)) return null;
          return { status: 0 };
        }
        // Decided from the headers alone; the body is never awaited.
        discardBody(res);
        return { status: res.status };
      },
    };
  }

  /**
   * #762 — re-select and verify the write binding for the followed daemon.
   * Rebuilds the document (when `render`) only if the binding changed: a new
   * token, a restart on the same port, the daemon gone, trust granted. A
   * result that arrives after a newer refresh started is dropped, so a
   * workspace or daemon switch mid-verification never applies a stale one.
   */
  private async refreshBinding(webview: vscode.Webview, render: boolean): Promise<void> {
    const generation = ++this.bindingGeneration;
    const chosen = this.chosen;
    const deps = this.bindingDeps(() => generation === this.bindingGeneration && chosen === this.chosen);
    // #764 review — a KNOWN change (restart, rotated/missing token, file
    // gone) withdraws the credential now, not after the probe below.
    if (!bindingStillCurrent(this.binding, chosen, deps)) {
      this.binding = { kind: "unavailable", reason: "unverified" };
      if (render) webview.html = this.getHtml(webview);
    }
    const accepted = this.binding.kind === "bound" ? boundIdentity(this.binding.binding) : undefined;
    const result = await resolveBinding(chosen, this.bindingContext(), deps, accepted);
    if (generation !== this.bindingGeneration || chosen !== this.chosen) return;
    // A heartbeat whose probe got no response must not reload the document twice.
    if (keepBinding(this.binding, result)) return;
    const changed = bindingKey(result) !== bindingKey(this.binding);
    this.binding = result;
    if (changed && render) webview.html = this.getHtml(webview);
  }

  /** Webview options. #727 — `portMapping` for the daemon port is
   *  best-effort: VS Code applies it in the webview service worker's fetch
   *  handler, which likely misses the renderer frame's navigation and script
   *  loads. Remotely the frame works only when the port reaches the same local
   *  port (auto-forwarding, WSL2 localhost); otherwise diagrams fall back to
   *  source. WS traffic goes through the extension host already. */
  private applyOptions(webview: vscode.Webview): void {
    const port = validDaemonPort(this.discoveredPort);
    webview.options = {
      enableScripts: true,
      localResourceRoots: [this.extensionUri],
      portMapping: port === null ? [] : [{ webviewPort: port, extensionHostPort: port }],
    };
  }

  // Port discovery reads .deeppairing/daemon.json directly. #762 — it also
  // records WHICH daemon.json names the followed port, so the write binding
  // (daemon-binding.ts) is built from that one file.
  private discoverPort(): void {
    const workspaceFolders = vscode.workspace.workspaceFolders;
    if (!workspaceFolders) {
      this.chosen = null;
      return;
    }

    const candidates: Array<{ port: number; mtimeMs: number; discovery: DaemonDiscovery | null }> = [];
    for (const folder of workspaceFolders) {
      const daemonFile = path.join(folder.uri.fsPath, ".deeppairing", "daemon.json");
      try {
        if (!fs.existsSync(daemonFile)) continue;
        const stat = fs.statSync(daemonFile);
        const info = JSON.parse(fs.readFileSync(daemonFile, "utf-8"));
        if (validDaemonPort(info?.port) === null) continue;
        candidates.push({ port: info.port, mtimeMs: stat.mtimeMs, discovery: parseDiscovery(info, daemonFile, stat.mtimeMs) });
      } catch { /* skip */ }
    }
    // First discovery takes the freshest daemon.json; after that the current
    // daemon is kept while its file is fresh, so multi-root heartbeats don't
    // flip (and rebuild) the view every ~30 s. See daemon-choice.ts.
    const chosen = chooseDaemonPort(this.discoveredPort, candidates, Date.now());
    if (chosen !== null) {
      this.serverPort = chosen;
      this.discoveredPort = chosen;
    }
    // The freshest daemon.json naming the followed port, or none (removed).
    const naming = candidates.filter((c) => c.port === this.discoveredPort);
    const freshest = naming.reduce<(typeof naming)[number] | null>((a, b) => (a && a.mtimeMs >= b.mtimeMs ? a : b), null);
    this.chosen = freshest?.discovery ?? null;
  }

  private watchDaemonFiles(webview: vscode.Webview): void {
    const workspaceFolders = vscode.workspace.workspaceFolders;
    if (!workspaceFolders) return;

    for (const folder of workspaceFolders) {
      const pattern = new vscode.RelativePattern(folder, ".deeppairing/daemon.json");
      const watcher = vscode.workspace.createFileSystemWatcher(pattern);
      const onChange = () => this.onDaemonFilesChanged(webview);
      watcher.onDidCreate(onChange);
      watcher.onDidChange(onChange);
      watcher.onDidDelete(onChange);
      this.daemonWatchers.push(watcher);
    }
  }

  /** #764 review — folders added or removed: watch the new set and
   *  re-discover through the same path as a daemon.json event, so removing
   *  the folder that supplied the followed daemon revokes its credential. */
  private onWorkspaceFoldersChanged(webview: vscode.Webview): void {
    for (const w of this.daemonWatchers) w.dispose();
    this.daemonWatchers = [];
    this.watchDaemonFiles(webview);
    this.onDaemonFilesChanged(webview);
  }

  private onDaemonFilesChanged(webview: vscode.Webview): void {
    const previousOrigin = daemonOrigin(this.discoveredPort);
    this.discoverPort();
    if (daemonOrigin(this.discoveredPort) !== previousOrigin) {
      // Daemon moved (or appeared). The webview's CSP frame-src, port
      // mapping and daemon-origin meta name the old port, so rebuild the
      // document; its fresh "dp:ready" reconnects on the new port.
      // #762 — the old binding is withdrawn at once; the new daemon's is
      // verified below and the document rebuilt again if it binds.
      this.bridge.disconnect();
      this.bindingGeneration++;
      this.binding = { kind: "unavailable", reason: "unverified" };
      this.applyOptions(webview);
      webview.html = this.getHtml(webview);
    }
    // #762 — same port: a restart (new pid/startedAt/token), removal, or
    // just a heartbeat. Only a changed binding rebuilds the document.
    void this.refreshBinding(webview, true);
  }

  // HH5 — fetch the daemon's projectHash so the WS upgrade carries the GG2
  // gate parameter. If it fails (daemon down or pre-GG2 daemon) we fall
  // through to the unhashed connect, the same back-compat behavior.
  // The bridge appends the companion's bound session id (#760), when it has
  // one, so the daemon replays that session's snapshot.
  private async resolveWsUrl(): Promise<string> {
    const port = this.serverPort;
    const info: unknown = await fetch(`http://localhost:${port}/api/daemon-info`)
      .then((res) => (res.ok ? res.json() : null))
      .catch(() => null);
    const hash = (info as { projectHash?: unknown } | null)?.projectHash;
    return typeof hash === "string"
      ? `ws://localhost:${port}/ws?projectHash=${encodeURIComponent(hash)}`
      : `ws://localhost:${port}/ws`;
  }

  /** VS Code notifications for decisions and plan reviews. */
  private notify(parsed: Record<string, unknown>): void {
    const show = (text: string) => {
      vscode.window.showInformationMessage(text, "Open Companion").then((action) => {
        if (action === "Open Companion") {
          vscode.commands.executeCommand("deeppairing.companion.focus");
        }
      });
    };
    if (parsed.type === "decision_request") {
      show(`deepPairing: Decision needed — ${parsed.context ?? "choose an approach"}`);
    } else if (parsed.type === "plan_review_request") {
      show(`deepPairing: Plan review — ${parsed.title ?? "review implementation plan"}`);
    }
  }

  private getHtml(webview: vscode.Webview): string {
    // In development, point to the Vite dev server
    const isDev = process.env.DEEPPAIRING_DEV === "true";

    if (isDev) {
      return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  ${daemonOriginMetaTag(this.discoveredPort)}
  ${webviewAuthTag({ kind: "unavailable", reason: "dev" })}
  <title>deepPairing</title>
</head>
<body>
  <div id="root"></div>
  <script type="module" src="http://localhost:3848/src/main.tsx"></script>
</body>
</html>`;
    }

    // Production: load built web UI assets
    const webDistPath = vscode.Uri.joinPath(this.extensionUri, "web-dist", "index.html");
    try {
      let html = fs.readFileSync(webDistPath.fsPath, "utf-8");
      const webDistUri = webview.asWebviewUri(
        vscode.Uri.joinPath(this.extensionUri, "web-dist"),
      );

      // Rewrite asset paths to use VS Code webview URIs
      // Vite outputs paths like ./assets/xxx or /assets/xxx
      html = html.replace(/(href|src)="\.?\/?assets\//g, `$1="${webDistUri}/assets/`);
      html = html.replace(/(href|src)="\//g, `$1="${webDistUri}/`);

      // Content-Security-Policy for the webview, plus (#727) frame-src and the
      // daemon-origin meta for the Mermaid renderer frame, exact port only.
      // #762 — and the write binding, as non-executable JSON. Only a binding
      // for the exact port this document names carries a credential.
      const binding = bindingForDocument(this.binding, this.discoveredPort);
      const head = `<head>\n${webviewHeadTags(webview.cspSource, this.discoveredPort)}\n${webviewAuthTag(binding)}`;
      html = html.replace("<head>", () => head);

      return html;
    } catch {
      return `<!DOCTYPE html>
<html lang="en">
<body style="color: #888; font-family: system-ui; padding: 20px;">
  <h3>deepPairing</h3>
  <p>Web UI not found. Build it first:</p>
  <code style="display:block;background:#1c1f2b;padding:8px;border-radius:6px;margin:8px 0;color:#4f7df7">cd packages/mcp-server && pnpm build</code>
  <p style="margin-top:12px">Or open the companion UI in your browser: <a href="http://localhost:${this.serverPort}">localhost:${this.serverPort}</a></p>
</body>
</html>`;
    }
  }
}

/** Dev mode has no CSP; it still needs the daemon-origin hint. */
function daemonOriginMetaTag(port: number | null): string {
  const origin = daemonOrigin(port);
  return origin ? `<meta name="${DAEMON_ORIGIN_META}" content="${origin}">` : "";
}

/** #762 — re-read one daemon.json for the binding's identity re-check. */
function readDiscoveryFile(file: string): DaemonDiscovery | null {
  try {
    const stat = fs.statSync(file);
    return parseDiscovery(JSON.parse(fs.readFileSync(file, "utf-8")), file, stat.mtimeMs);
  } catch {
    return null;
  }
}

/** #762 — the daemon's token sidecar (III9), only from a regular file this
 *  user owns (all candidates, in order; tokenFor picks the one naming the
 *  followed daemon): the sidecar lives in a shared tmp directory when
 *  XDG_RUNTIME_DIR is unset, so a symlink or another user's file is refused. */
function readSidecarFiles(projectRoot: string): TokenSidecar[] {
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  const out: TokenSidecar[] = [];
  for (const file of sidecarCandidates(projectRoot, process.env.XDG_RUNTIME_DIR, os.tmpdir())) {
    try {
      const st = fs.lstatSync(file);
      if (!st.isFile() || (uid !== undefined && st.uid !== uid)) continue;
      const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf-8"));
      if (parsed && typeof parsed === "object") out.push(parsed as TokenSidecar);
    } catch { /* next candidate */ }
  }
  return out;
}

/** #766 review — drop a response body without awaiting it (a stalled body
 *  must not delay or reclassify an answer already decided by its status). */
function discardBody(res: Response): void {
  try {
    void res.body?.cancel().catch(() => {});
  } catch { /* already consumed or locked */ }
}
