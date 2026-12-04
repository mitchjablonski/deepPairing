# Dev Containers attach preflight (#767)

Unexecuted hosted qualification packet, based on Remote SSH proof packet
`0ae6ea22b27ab573f98d7047d19eff769ce48b97`. No product/daemon activation,
auth qualification, or Dev Container creation/rebuild claim is made.

Invoke `bash .github/validation/dev-containers-preflight/run.sh` on a disposable
Ubuntu 24.04 x86-64 hosted runner, non-root, Node 22.13.0, accessible Docker,
and RUNNER_TEMP. Capture the complete invocation stdout/stderr privately in the
workflow, publish only its sanitized JSON verdict, and retain its exit status.
Allow 1500 seconds overall including cleanup; no raw log/artifact upload.

The official packaged Code 1.148.0 installation, package identity, payload,
installer-managed sandbox, X display, and native-library controls reuse
`../remote-ssh-stage1/` unchanged. No sandbox bypass or policy changes.

Dev Containers is pinned to stable `ms-vscode-remote.remote-containers@0.486.0`.
The coordinator verified official Marketplace extensionquery metadata and the
exact Microsoft VSIX manifest: VS Code engine `^1.101.0`, including 1.148.0.
The runner requires exact installed identity, version, engine, and no prerelease
metadata. There is no latest or caller-supplied version fallback.

Official sources:
- https://marketplace.visualstudio.com/items?itemName=ms-vscode-remote.remote-containers
- https://ms-vscode-remote.gallery.vsassets.io/_apis/public/gallery/publisher/ms-vscode-remote/extension/remote-containers/0.486.0/assetbyname/Microsoft.VisualStudio.Services.VsixManifest
- https://code.visualstudio.com/docs/devcontainers/attach-container

The runner starts one uniquely named/labeled, limited (2 CPU, 3 GiB, 512 PID)
Ubuntu container, non-root smoke, with no exposed ports or host mounts.
The real extension attaches through its documented command, selecting only that
unique name or verified ID. The real workspace probe opens `/home/smoke/workspace`
through the documented vscode.openFolder command and a one-time owned request.
The local UI probe reads a synthetic marker through workspace.fs; an independent
container workspace extension reads it through Node fs. Both must report real
`dev-container` or `attached-container` context with matching authorities,
desktop UI, and their required extension kinds. The
container must be non-root and report 1.148.0; the installed server product.json
commit must match the packaged desktop's commit, with executable code-server.

Owned HOME/TMP/cache/config/user-data/extensions and inherited environment
removal avoid workstation/account state. No credentials enter the target.
The runner refuses existing running containers and a generic vscode volume;
an unexpected generic vscode volume after attach also fails. It never deletes
generic/shared volumes. Container/image cleanup references only its own create
result/name. Any unexpected generic resource is left for disposable VM teardown.

Known runtime uncertainty: exact command title, quick-pick/folder-dialog behavior,
new/reloaded Electron window selection, remote probe preseed discovery and
extension-created resources remain untested with this pinned combination.
Unexpected prompts are not auto-accepted. Failure preserves only fixed stage
and boolean outputs. False can mean not reached. The floating Ubuntu base/apt
packages are qualification fixtures rather than reproducible release inputs.

Static checks: Node syntax checks for both .mjs files and both probe .cjs files;
Git whitespace check. No installation, Docker build, desktop launch, or runtime
qualification was performed while preparing this packet.

## Attempt 2: explicit picker transition

Attempt 1 at `c01d5cc`, hosted run `47252891771`, passed the packaged Code,
sandbox, X display, extension pin, Electron and workbench controls. It stopped
at container-select before any remote/window/workspace proof. That result does
not identify whether command execution, list readiness or attachment failed.

The command helper now clicks its sole exact visible command row. The container
picker waits for the complete unique generated name without filling an input
that could still belong to the previous command palette. No default selection
or undocumented remote authority is used. Fixed failure stages container-list,
container-choice and container-attached distinguish target discovery, click and
real remote UI-probe observation. Four allowlisted booleans persist those
milestones immediately; all remain required for success. No labels, names,
authorities, logs, screenshots or arbitrary exception text are published.

## Attempt 3: owned Docker readiness and picker diagnostics

Attempt 2 at `06226b42`, hosted run `47253482756`, clicked the command but did
not witness its target row; it failed at container-list. This offset retains the
45-second list bound. Before the command, Docker inspect and complete-ID listing
run in the sanitized Electron main process. They must prove the exact running
ID, name and owner label, and that its 12-character ID prefix is unambiguous.
The picker searches non-closed isolated application windows for a unique row
containing the complete name, complete ID or that verified short ID as a whole
token. Multiple matching rows fail; there is no default/authority fallback.
The existing independent proof is still read with docker exec on the exact ID.

The additional required gate is dockerOwnedTargetReady. Fixed pickerDiagnostics
booleans record visible picker/rows, whether the command palette remains open,
new/multiple windows, visible dialogs/notifications, name/ID matches and ambiguous
targets. On failure a bounded private scan of owned VS Code logs selects only
fixed Docker CLI/permission/daemon or extension activation categories. UI message
sampling is likewise bounded and private. Unclassified means no recognized
category, not proof of any cause. No diagnostic text, IDs, names or paths are
published. privateLogScanComplete=false denotes missing, truncated or unreadable
log evidence. No runtime validation was performed preparing this offset.

## Attempt 4: documented fixture-origin acknowledgement

Attempt 3 proved the owned Docker target from Electron and observed picker rows
and a dialog, but no target row. Microsoft's documented attachment warning is
"Attaching to a container may execute arbitrary code. Only attach to a container
if you trust its origin." with a "Got It" button:
https://code.visualstudio.com/assets/docs/devcontainers/containers/attach-containers-trust.png

This offset acknowledges only the sole visible dialog containing that exact
message and exact button, at most once and only after dockerOwnedTargetReady.
Click and disappearance each have a five-second bound inside the existing list
deadline. trustWarningSeen and trustWarningAcknowledged are fixed diagnostics.
Unknown dialogs remain unhandled. All unique-target and remote-host proofs,
workspace trust settings, sandbox controls and failure gates remain unchanged.
No local runtime execution was performed preparing this offset.

The two authority witnesses accept exactly `dev-container` and
`attached-container`, and publish only that enum or `unobserved`. The additional
required remoteAuthoritiesMatch gate requires both independent witnesses to
report the same allowed value; publisher validation repeats the enum/equality
check. Other remotes, including Kubernetes and Apple container types, fail.
The official 0.486.0 manifest registers both supported container authorities;
Microsoft's attachment issue shows the attached-container authority:
https://github.com/microsoft/vscode-remote-release/issues/11979
The exact manifest source is linked above. All owned-ID, remote URI, workspace
marker and server-commit checks remain required.

## Attempt 6: separate fixture startup and server progress

The exact rerun of `e3dd2bef`, run `47255631451` attempt 2, acknowledged the
documented warning and clicked the exact target ID row, then reached the
150-second container-attached limit without the local UI attached marker.
That result does not establish whether selection was accepted, server setup
progressed, or the fixture UI extension registered/activated.

This diagnostic-only offset lists the fixture UI extension through the isolated
official Code CLI, and records separate module-load/activation/Desktop-UI-kind
witnesses before any remote folder exists. During the same 150-second wait it
samples exact owned-container server installation and running server-main
processes for the packaged desktop commit, as well as workspace probe startup
and whether the exact selected picker target remains visible/selected. Only
fixed booleans are published; server process arguments stay inside the container.
No Enter retry, extra acceptance, extended timeout, authority fallback, or
probe-independent advance past the strict attachment gate is introduced.
All existing target, authority equality, remote UI/workspace marker, and server
commit proof gates remain required. The observations determine which supported
recovery, if any, is justified in a later offset. No runtime was run locally.

## Attempt 7: officially install the UI fixture VSIX

Attempt 6 proved the exact server installed/running and the container workspace
probe activated. UI fixture registration, module loading and activation remained
false: the unpacked copy was absent from the official extension registry.

Before desktop orchestration, package-ui-probe.mjs stages only the reviewed tiny
UI extension manifest/source and repository MIT license in the owned root. It
uses the existing product flow pinned to @vscode/vsce 4.1.0, with a 90-second
packager bound and 120-second outer packaging bound. ZIP inspection rejects any
unexpected/duplicate member; fixed approved package.json/source/LICENSE members
are compared byte-for-byte in memory, without filesystem extraction. No product
or daemon build is introduced.

The official Code CLI installs that VSIX into the same isolated user-data and
extensions directories. Its exact dp.container-ui-probe@0.0.1 registration is now
required before Electron launch. Install/list bounds are 60/30 seconds inside
the existing desktop orchestration bound. The new outer packaging phase adds
at most 120 seconds; allow adequate workflow cleanup headroom beyond the sum
of phase limits. All remote target, trust-warning, authority, sandbox and proof
gates remain unchanged. Packaging/install diagnostics remain private and only
the existing registration booleans and fixed package/install stages are emitted.
No installation, packaging or runtime qualification was performed locally.

## Attempt 8: open the exact folder from the real workspace host

Attempt 7 passed official UI VSIX registration, attachment and Desktop UI probe
activation, and witnessed attached-container workspace host and commit-matched
server. Both workspace marker checks remained false. This offset changes only
the folder-opening operation, replacing typed folder-picker navigation with the
documented vscode.openFolder command in the actual container workspace probe.

The orchestrator writes one fixed request in the exact owned container. The
workspace extension checks remote kind, workspace extension kind, non-root UID,
regular owned request and its fixed content. It retains context.extensionUri's
scheme/authority and changes only its path to /home/smoke/workspace (clearing
query/fragment). It synchronously removes the request and writes an exclusive
acknowledgement before dispatch with forceReuseWindow, preventing repeat after
the documented extension-host restart. Acknowledgement records consumption,
not successful opening. Both independent real workspace markers and matching
allowed authorities remain mandatory after the request.

Official command/options and pinned outgoing URI transformation sources:
- https://code.visualstudio.com/api/references/commands#commands
- https://raw.githubusercontent.com/microsoft/vscode/1.148.0/src/vs/workbench/api/node/extensionHostProcess.ts
- https://raw.githubusercontent.com/microsoft/vscode/1.148.0/src/vs/workbench/services/extensions/common/rpcProtocol.ts

No fabricated authority, folder picker fallback, setting or sandbox change is
introduced. The request acknowledgement has a 20-second bound; existing remote
proof validation retains its 90-second bound. No local runtime/tests/build,
staging or push was performed preparing this offset.
