# Real-VS-Code webview harness (#727 / #728)

`harness.mjs` drives a downloaded VS Code (Electron) with Playwright's
`_electron`, loads this extension via `--extensionDevelopmentPath`, starts real
built daemons in a relocated port window (`DEEPPAIRING_PORT_BASE`, default
24000), seeds `page` artifacts containing a Mermaid block over the daemon's
internal HTTP routes, and inspects the nested `vscode-webview://` frames.

It is not part of any test suite and adds no repo dependencies. Its deps
(`playwright-core`, `@vscode/test-electron`) are resolved from `$HARNESS_DEPS`.

## Checks

| name | what it asserts |
|---|---|
| `render` | a page artifact seeded while the view is open arrives live and its Mermaid block becomes a rendered `<svg>` (`.dp-mermaid-render[data-dp-mermaid=rendered] svg`) via the `http://localhost:<port>/mermaid-renderer.html` frame; host messages arrive with `event.origin === window.origin`. Also records whether an artifact seeded *before* the view opened is shown. |
| `hideshow-snapshot` | after hiding the view (Explorer) and showing it again, and after `Developer: Reload Webviews`, the previously shown artifact comes back. |
| `hideshow-reconnect` | after each of those reloads, a newly seeded artifact still arrives and renders (the bridge reconnected). |
| `portmove-single` | restarting the daemon on a new port rebuilds the webview (CSP `frame-src` + daemon-origin meta name the new port) and a new artifact renders through the new port's renderer frame. |
| `multiroot-stable` | a two-folder `.code-workspace`, each folder with its own daemon: the webview document is not rebuilt for `OBSERVE_MS` (default 130 s) while both `daemon.json` files heartbeat. A stamp is set in the webview window and must survive; `framenavigated` on webview frames is counted. |
| `multiroot-portmove` | restarting the followed daemon on a new port rebuilds and reconnects the view (records whether it follows the moved daemon or switches to the other folder). |

## Running on the shared build box

`box/` holds the scripts used on the RLF build box (Windows host, Linux work in
its WSL). Each is piped over stdin after `box/guard.sh`, which hard-exits on
`C:\RLF\LOCK` or a live exclusive marker, writes and self-checks a
`C:\RLF\ACTIVE\dp-opus-728-*` presence marker, removes it on exit, and points
HOME/caches into the job dir:

```sh
(echo 'export JOB=/root/dp-opus-728 BRANCH=<branch> SHA=<main sha> MAXRT=900'; cat box/guard.sh box/setup.sh) \
  | ssh <box> "wsl -e bash -l -s"          # node 22 tarball, corepack pnpm, clone, install, build
(echo 'export JOB=/root/dp-opus-728 MAXRT=900'; cat box/guard.sh box/setup-deps.sh) | ssh <box> "wsl -e bash -l -s"
(echo 'export JOB=/root/dp-opus-728 BRANCH=<branch> MAXRT=1200 RUNTAG=r1'; cat box/guard.sh box/run.sh) | ssh <box> "wsl -e bash -l -s"
```

Box WSL lacks some Electron libraries (libnss3, libnspr4, libatk-bridge2.0,
libsecret-1, libXss). `setup-deps.sh` downloads those `.deb`s with
`apt-get download` and extracts them into `$JOB/sysroot` with `dpkg-deb -x`;
`run.sh` adds that to `LD_LIBRARY_PATH`. Nothing is installed system-wide.

Outputs land in `$JOB/out/<RUNTAG>-<utc>/`: `results.json`, `harness.log`,
screenshots, VS Code stdout, daemon logs, and the VS Code user-data dir (its
`logs/` has the extension host log).
