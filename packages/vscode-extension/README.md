# deepPairing VS Code extension — experimental preview

This extension is an experimental preview. There is no parity commitment with
the browser companion, and no date for one.

**Use the browser companion for the full review workflow.** See
[INSTALL.md](../../INSTALL.md) for setup. In the extension, run
**deepPairing: Open Companion** to focus the sidebar.

## Known limitations

- **The sidebar follows the selected session.** When the companion selects
  a session, the extension reconnects with that session ID and receives a
  fresh snapshot. It ignores late messages from the previous socket.
  Notifications can still come from other sessions in the same project.
- **Writes work in trusted local desktop VS Code only**
  ([#762](https://github.com/mitchjablonski/deepPairing/issues/762)). The
  provider builds one binding from a single `daemon.json`: port, pid,
  `startedAt`, project root and hash, plus the token. The token comes from that
  file, or from the per-user token sidecar when the sidecar names the same
  daemon. The binding counts only if `http://localhost:<port>/api/daemon-info`
  reports that same daemon and that daemon accepts the token: one
  authenticated, read-nothing `GET /api/files` (#765). A rejected token makes
  the view read-only and says so. The token reaches only the production document,
  as non-executable JSON in `<head>`. The companion reads it once and keeps it
  in memory. It attaches the token only to requests for that exact origin that
  carry the bound project hash, and it never follows a redirect with it.
  Remote or forwarded workspaces, VS Code for Web, untrusted workspaces and the
  dev document get no token. There, and whenever the daemon can't be verified,
  the view is read-only and a banner says why. A restart, rotated token,
  removed `daemon.json` or daemon switch rebuilds the document with the new
  binding, or with none.
- **A WSL daemon opened from Windows VS Code is read-only.** When the project
  sits on a Windows drive (`/mnt/c/...`) and the daemon runs in WSL, the daemon
  keeps its token in a WSL-only sidecar, because that drive can't hold a 0600
  file. A local Windows VS Code window can't read the sidecar, so the view stays
  read-only and says so. A WSL remote window is also read-only in this slice,
  because remote windows get no credential. Use the browser companion for
  writes in that setup.
- **Reconnects can pause.** The extension retries a dropped connection with
  increasing delays. A **Session review conflict** pauses automatic retries.
  Restart the session writer, inspect the saved artifact, then select
  **Retry connecting**. You can also switch sessions.
- **Pages can't run or take comments on their parts.** The webview's policy
  blocks inline scripts, and a page's frame inherits it. You can read a page
  and give a verdict, but Run, clickable prototypes and commenting on an
  element need the browser companion. The view says so and links to it.
- **Page diagrams need a discovered daemon.** Mermaid blocks in page
  artifacts render in the daemon's sandboxed renderer frame
  (`/mermaid-renderer.html`). The webview CSP allows exactly
  `frame-src http://localhost:<port>/mermaid-renderer.html` for the port read from
  `.deeppairing/daemon.json`, and the webview tells the companion that origin
  through a `deeppairing-daemon-origin` meta tag. With no `daemon.json` the
  webview allows no frames and diagrams show as source with a note
  ([#727](https://github.com/mitchjablonski/deepPairing/issues/727)). A
  daemon too old to serve the renderer page also falls back to source, after
  the renderer's load timeout.
- **Multi-root workspaces follow one daemon.** The webview starts on the
  freshest `daemon.json` and stays on that daemon while its file keeps being
  rewritten (the ~30 s heartbeat). It switches only when that file is removed,
  names another port, or goes stale (90 s) while another daemon is fresh.
  Each switch reloads the webview.
- **Remote workspaces are read-only.** [The #767 checks](https://github.com/mitchjablonski/deepPairing/issues/767#issuecomment-7449841040)
  verified read-only behavior in Remote SSH, Dev Containers, WSL1 and WSL2.
  Codespaces remains unverified. The webview's WebSocket runs in the
  extension host, so it reaches a daemon on the remote side. The renderer
  frame loads inside the webview, on the local machine. The provider sets
  `portMapping` for the daemon port, but that is best-effort: VS Code applies
  it in the webview service worker's fetch handler, which likely doesn't
  cover the frame's navigation or its script loads. In a remote setup the
  frame works only when the daemon port reaches the same local port, either
  because VS Code auto-forwards it (`remote.autoForwardPorts`) or through
  WSL2's localhost forwarding. Otherwise diagrams fall back to source.
- **VS Code for Web is unsupported.** The extension needs Node (`fs` to read
  `daemon.json`, `ws` for the socket), so it doesn't run in a browser-hosted
  VS Code. The companion still prefers a valid daemon-origin meta over its
  own `https:` location, so diagrams wouldn't be the blocker there.

## Package status

The package stays at version `0.0.1`. It is `private: true` and not configured
for publication. It stays in the tree as a preview you can build and try, not as
a finished surface.

## Building it

Build from the repository root:

```bash
pnpm install
pnpm build
```

`pnpm --filter deeppairing-vscode build` on its own is not enough: that script
runs `tsc && node build.mjs`, and `build.mjs` copies the companion web UI only
when `packages/mcp-server/dist/web` already exists, so on a clean clone the
webview renders "Web UI not found". The root build orders shared, then
mcp-server, then the extension, so the web UI exists by the time the extension
step copies it.

## Testing the preview

After the root build, run `pnpm --filter deeppairing-vscode test` from the
repository root. These headless tests cover session changes, daemon selection,
authentication, webview policy and the built assets. They use a simulated
VS Code host. For the separate checks inside VS Code, see
[#767](https://github.com/mitchjablonski/deepPairing/issues/767).

[Issue #345](https://github.com/mitchjablonski/deepPairing/issues/345) records
the support decision behind this preview.
