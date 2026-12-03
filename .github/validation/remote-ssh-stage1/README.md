# Remote SSH connection qualification packet (#767)

Review-only, unexecuted stage 1. No DeepPairing code is loaded; this does not
qualify product activation, write auth, Mermaid, webview assets, or reconnect.
Only a minimal `extensionKind: workspace` probe runs in the actual remote host.
A successful result requires `vscode.env.remoteName === "ssh-remote"`, the actual
workspace directory as seen by the remote host, desktop UI, workspace extension kind, exact VS Code
version, and the remote-owned proof file retrieved through verified SSH.

## Proposed placement and invocation

Place `workflow.yml` at `.github/workflows/remote-ssh-stage1.yml`; put all other
packet files at `.github/validation/remote-ssh-stage1/` (preserve `probe/`).
The workflow runs only on a push to `codex/767-remote-ssh-stage1`, not on
main, PRs, dispatch, or a schedule. Keep it only on that one-shot qualification
branch; do not land it on main to launch it. It checks out the exact triggering
SHA without persisted credentials.

**Review gate: obtain independent review approval before pushing this branch.**
That is the authorization boundary for launching the hosted qualification,
not a repository requirement. Staging/review may proceed before that approval.
No checkout/install/job/push has been run while preparing this packet.

Remote SSH is pinned to stable **0.128.0**. The coordinator verified Microsoft
Marketplace embedded metadata listing that exact stable release dated
26 August 2026. Microsoft's exact published VSIX manifest also reports
publisher `ms-vscode-remote`, name `remote-ssh`, version `0.128.0`,
VS Code engine `^1.133.0`, and no PreRelease property. That declared range
includes 1.148.0; runtime compatibility still requires this qualification.
There is no dispatch input or latest/range fallback.
The official VS Code CLI installs that version; the packet requires its
installed package manifest version to match. Compatibility with VS Code
1.148.0 is still unqualified and fails closed if unavailable/incompatible.
Dependency versions:
VS Code 1.148.0, Node 22.13.0, @vscode/test-electron 2.5.2,
playwright-core 1.56.1. Transitive npm and Remote SSH dependency packages are
not fully locked in this first qualification packet.

Runner: ubuntu-24.04, Docker daemon, ssh/ssh-keygen, Xvfb/xauth and the usual
Electron libraries. Official hosted inventory has Docker/OpenSSH/Xvfb; actual
runtime is unqualified. Node is explicitly selected by setup-node. Target is
Ubuntu 24.04 with openssh-server, glibc and server prerequisites. Its base image
tag and apt package versions float; this is a connection qualification, not
a reproducible release gate. Future promotion should pin reviewed image digest.

Limits: 20-minute workflow job, 18-minute step, 1000-second overall script,
240-second image build, 540-second GUI orchestration, 180-second proof wait.
Target: 2 CPUs, 3 GiB RAM, 512 PIDs. Only SSH is exposed, bound to runner loopback
on an ephemeral port. Both keypairs belong exclusively to the job. Known-hosts
is built from the job-generated host public key; StrictHostKeyChecking=yes,
IdentitiesOnly=yes, BatchMode=yes, no agent forwarding, no inherited SSH config.
The target never receives the client private key. Only the container's remote
HOME is used by VS Code Server. Runner HOME/TMP/cache/user-data/extensions are
isolated. Inherited token environment is dropped before Electron launches.
The isolated fixture disables workspace trust prompts; account/global settings
are untouched. Chromium sandbox is not disabled by this packet.

All detailed npm/build/VS Code/SSH diagnostics remain in the owned temp directory
and are deleted by the EXIT trap. No upload step, raw logs, URLs, authorities,
key material, token fingerprints, screenshots, or arbitrary error messages are
published. The workflow captures all script output privately, then publish.mjs
validates and reserializes only whitelisted booleans and pinned version strings.
Failure prints false qualification flags plus one allowlisted failure-stage
code; the capture is deleted on exit. Codes are `install-preflight`
(runner/dependency prerequisites or exact VS Code/extension installation),
`target-bootstrap` (container build/create/start), `ssh-readiness`
(verified SSH transport), `electron-start` (Xvfb/Electron/workbench startup),
`remote-extension-discovery` (no remote probe arrived),
`proof-validation` (probe/result did not meet the strict criteria), or
`runner-timeout` (outer watchdog, where no more precise stage was recovered).
These are execution stages, not diagnoses: remote-extension-discovery may
also mean Remote SSH server setup, prompts, or connection failed after the
independent SSH transport readiness check. No raw failure details are exposed.
Container and owned image are removed before temp deletion, with 8-second
limits per Docker cleanup and a 3-second limit on owned-directory deletion.
Timeout TERM triggers
Electron close; the outer timeout bounds cleanup. No unrelated process or image
cleanup is used.

## Explicit unvalidated assumptions / likely first failure points

- Official Remote SSH 0.128.0 compatibility with VS Code 1.148.0 must still be
  qualified; no compatibility claim is made from the release metadata alone.
- Preseeding the minimal extension directory in
  `~/.vscode-server/extensions/dp.remote-ssh-probe-0.0.1` is expected to be
  discovered on first remote server startup; this has not been exercised.
- Remote SSH's fresh-profile first connection must honor the pinned SSH config
  without a separate interactive license/download dialog. A dialog yields no
  proof and fails the bounded job; it must not be auto-accepted by broad UI code.
- `--folder-uri vscode-remote://ssh-remote+dp-smoke/home/smoke/workspace` is the
  official documented form, but its behavior with this exact Electron/extension
  combination remains unexecuted.
- Default Electron sandbox support on the hosted runner is unqualified. Do not
  silently add --no-sandbox; report a startup failure for review.
- Microsoft download/Marketplace/container-registry/Ubuntu mirror egress is
  required. No external SSH service, hosted product, account login, or secret
  repository credentials are required.

## Evidence inspected

Previous exact harness:
`18d819addc8b776b4f929b038fc637a6f7e53bb4:packages/vscode-extension/e2e-vscode/harness.mjs`.
Previous hosted wrapper:
`codex/767-769-validation:.github/workflows/deeppairing-validation.yml`.
This packet borrows downloaded VS Code + Playwright Electron + isolated
user-data, but adds an actual SSH authority and remote workspace extension.

Official references:
- https://code.visualstudio.com/docs/remote/troubleshooting
- https://code.visualstudio.com/api/advanced-topics/remote-extensions
- https://code.visualstudio.com/docs/remote/faq#_license-and-privacy
- https://code.visualstudio.com/license
- https://marketplace.visualstudio.com/items?itemName=ms-vscode-remote.remote-ssh
- https://ms-vscode-remote.gallery.vsassets.io/_apis/public/gallery/publisher/ms-vscode-remote/extension/remote-ssh/0.128.0/assetbyname/Microsoft.VisualStudio.Services.VsixManifest
- https://github.com/actions/runner-images/blob/main/images/ubuntu/Ubuntu2404-Readme.md

Official terms allow development/testing and private use on owned machines,
VMs and containers. This is a private job-owned disposable; nothing republishes
VS Code Server or alters the Remote SSH extension. The Marketplace agreement
body itself was not retrievable via the browser tool; review the installed
extension's terms before the approved branch push if required by the operator.
