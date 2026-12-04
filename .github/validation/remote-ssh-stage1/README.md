# Remote SSH connection qualification packet (#767)

## Member-level DEB diagnostic offset (three-file delta)

Exact baseline: `6be1a73a`. Hosted run
[47026193898](https://github.com/mitchjablonski/deepPairing/actions/runs/47026193898)
passed apt, pinned package identity/manifest/checksum and unchanged apt sources.
It failed package-installed-payload-mismatch after the separate helper permission
check. Therefore that run already passed the installer-owned helper's regular
file/root ownership/4755 predicate; later unrecorded helper milestones do not
undo that evidence.

Only verify-package.mjs, package-status.mjs and this README differ from baseline.
Copy those three files into the existing reviewed packet for the offset.
No workflows, installation behavior, integrity predicates or policy are changed.

The formerly combined predicate is now split into identical sequential checks:
regular-file type, filesystem owner, filesystem mode, and payload bytes.
Each failure records only a hardcoded member alias: code-executable, code-cli,
sandbox-helper or app-manifest. packageMemberCheck distinguishes
regular-file-type, filesystem-owner, filesystem-mode, byte-mismatch,
read-failure, or package-owner. packageMemberSide identifies installed,
archive-payload, both, or package-database. A failed stat/read/database operation
is caught and classified as read-failure without serializing the exception.

On a predicate failure only, a bounded 20-second/16-MiB private dpkg-deb contents
inspection compares the exact checksum-verified archive metadata for that member.
The primary alias/check is persisted before this optional inspection, so an
unavailable or timed-out listing cannot hide the primary explanation.
Only booleans are published: archive metadata available, archive regular file,
archive root-owned, and whether its type/mode/owner match the installed member.
No archive entry, name, owner, mode, hash, size or log text is published.
False with metadata unavailable means unobserved, not a proven mismatch.

Successful verification clears member diagnostics. Existing sanitization carries
the allowlisted additions through both package-only and later GUI results.
No check has been relaxed; shipped metadata is diagnostic evidence only.
This offset is unexecuted. It aims to produce one deterministic failed predicate
and member before any proposed correction.

## Attempt 5: DEB-only diagnostic offset

Exact baseline: `14902e57`. Hosted run
[47025281309](https://github.com/mitchjablonski/deepPairing/actions/runs/47025281309)
failed at package-install/operation-failed before Electron. The coordinator
verified public HEAD returns 200 and 293756210 bytes for the pinned URL;
that does not prove which hosted download/install/verification operation failed.
Earlier run evidence and the original attempt-4 packet remain unchanged.

This offset adds diagnostics only. It does not relax pre-admission, change
package installation, repair permissions, or change any sandbox policy.
No deterministic behavioral fix is proven by the available source/evidence.

package-status.mjs owns a fixed allowlist of DEB substages and reasons.
install-code.sh marks each operation before it runs and persists positive
milestones immediately after completion. Substages are pre-admission,
download, checksum-manifest, payload, apt, post-install-verify and complete.
The shell failure path emits these independently of any GUI/Node orchestrator
verdict. Later GUI success/failure retains the same sanitized package state.

Reasons distinguish existing Code or VS Code repository files, root/architecture
pre-admission, download, checksum, Debian manifest, payload extraction, source
snapshot, installer options, apt failure, changed apt sources, installed dpkg
identity, installed payload bytes/ownership, package-managed sandbox-helper
permissions, and installed product version. Exceptions at a filesystem/process
operation retain the fixed code for that operation; raw errors remain private.
The labels identify the failed check, not a speculative underlying cause.

Positive booleans persist admission, download, checksum, manifest, payload
extraction, apt completion, unchanged apt sources, installed identity, installed
payload, helper verification and official checksum origin. They can establish
how far package qualification got even when Electron never starts.
All existing package/SSH/non-root/sandbox/remote-proof gates remain required.
No local execution, package download/install or hosted run was performed.

## Attempt 4: standard Microsoft Debian installation

Exact baseline: `656f9896` (attempt 3). Hosted run
[47024119143](https://github.com/mitchjablonski/deepPairing/actions/runs/47024119143)
reported `sandbox-unavailable` at `electron-start`, with Xorg and native
libraries positively verified. Preserve that result as a failed archive-based
launch; it does not qualify Remote SSH activation.

This offset uses Microsoft's documented standard .deb installation on the
disposable Ubuntu-24.04 VM, with a job-owned staged download and no new apt
repository. The official package identity/provenance supplied by the coordinator:

- Microsoft index:
  https://packages.microsoft.com/repos/code/dists/stable/main/binary-amd64/Packages.gz
- Package: `code`; Version: `1.148.0-1795526052`; Architecture: `amd64`.
- SHA-256:
  `da33c10565e17b83f93508a365222f31bba116ab5c9e7bef7f562783943fd513`.
- Exact file:
  https://packages.microsoft.com/repos/code/pool/main/c/code/code_1.148.0-1795526052_amd64.deb

install-code.sh downloads over HTTPS, checks that pinned hash and Debian
identity before invoking sudo apt-get on the local file. It declines the
package's repository/signing-key enrollment and unrelated Copilot CLI enrollment
through its normal debconf options. It snapshots apt sources before/after and
requires unchanged contents. It refuses to replace an existing VS Code install
or package-managed VS Code source files. No repository or signing key is added.

verify-package.mjs rechecks exact installed dpkg identity and package ownership,
compares installed code/chrome-sandbox/app manifest bytes against the verified
package payload, and requires root-owned non-writable-by-group/other files.
The sandbox helper must already have installer-managed mode 4755; this packet
never chmods/chowns/replaces it. The actual installed manifest must report
1.148.0. The launcher uses exactly `/usr/share/code/code`, as the non-root
runner user; @vscode/test-electron/archive downloading is removed.
Public package provenance/helper checks are booleans only and required for a pass.
All previous SSH/workspace/remote-probe, diagnostic and sanitized-output gates
remain; product activation/auth remain explicitly unqualified.

Official guidance:
- https://code.visualstudio.com/docs/setup/linux documents installing the
  official Debian package using apt. The installer offers repository enrollment.
- https://raw.githubusercontent.com/microsoft/vscode/1.148.0/resources/linux/debian/postinst.template
  checks code/add-microsoft-repo=false before writing sources/signing key.
- https://code.visualstudio.com/docs/setup/portable explains archive/portable
  sandbox helper requirements. Its manual helper permission commands are NOT
  used here; only the standard Debian installer manages installed files.

Pitfalls/limits: checksum provenance is the coordinator-verified official
Microsoft HTTPS package index, not a claim of a separately signed .deb.
No package download/install/launch was run during preparation. Download can
fail if Microsoft removes the exact revision; there is no latest fallback.
Package installation has its normal system integration on this disposable VM;
there is no custom AppArmor profile, sysctl, helper chmod, no-sandbox switch,
or account/global policy edit. Standard installation may still fail to launch
under runner policy; retain sandbox-unavailable and stop if so. Hash/manifest/
ownership/permissions failures stop at package-install without repair.
240-second package install/download bound and existing outer watchdog apply.

## Attempt 3: missing-verdict offset

This directory starts from exact attempt-2 commit
`becd732f54738ac59654aebea3946836376e1f76`.
Hosted run [47023348148](https://github.com/mitchjablonski/deepPairing/actions/runs/47023348148)
reported phase `electron-start` with the stale shell fallback reason
`xorg-startup-failed` and default false metrics. The phase was written after
the X wrapper, ldd and extension installation; it is not evidence that Xorg
failed. Missing failure-proof means the orchestrator produced no final
verdict, rather than the regular JavaScript catch path diagnosing Xorg.
The original run, baseline commit and attempt-2 packet remain unchanged.

Small offset:
- Persist fixed milestone booleans at each phase transition, so an abrupt
  orchestrator exit does not erase already-observed readiness.
- Enable `DEBUG=pw:browser` only inside the isolated orchestration. The log
  stays private and is deleted with the job directory. No logging is uploaded.
- A small finalize.mjs reads the latest allowlisted phase, Xorg-ready marker,
  saved booleans and at most 256 KiB of the private log tail when no verdict
  exists. It selects only fixed sandbox/library/native-exit/watchdog/absent
  verdict categories, never text, paths, URLs or matching substrings.
- Publish orchestratorProcessResult from a finite allowlist
  `exit-status-0` through `exit-status-255`, plus verdict-missing and observed
  native-browser-exit booleans. These are the shell's exact status categories,
  not a claim that status 137 proves OOM or any other particular cause.
- The shell's last-resort fallback also honors the Xorg-ready marker and
  cannot call a later missing verdict an Xorg startup failure.

No recovery is attempted from ambiguous evidence. Sandbox restrictions remain
unchanged; no --no-sandbox, AppArmor, sysctl or account/global configuration
change is included. If the next fixed reason identifies sandbox refusal,
review supported runner options with actual evidence before changing anything.
DeepPairing activation/auth remain unqualified. This packet is unexecuted.

## Attempt 2 and preserved first-run evidence

Baseline packet is exactly commit `8b668e8617bdb1eabc20871c3f0e8f1626ea6bb2`.
Hosted run [47022433602](https://github.com/mitchjablonski/deepPairing/actions/runs/47022433602)
failed rapidly with allowlisted `electron-start` after target creation and the
independent verified SSH readiness check. No remote proof was produced.
The coarse stage covered xvfb-run startup, Electron launch, first window and
workbench readiness; it cannot identify which of those failed. Do not reinterpret
that run as a remote activation, product auth, or sandbox diagnosis.
The original temp packet and run are unchanged; this new directory is attempt 2.

Small changes from that baseline:
- Provision the same hosted native prerequisites as the successful
  `codex/767-769-validation` native job: xvfb, xauth, libnss3, libnspr4,
  libatk-bridge2.0-0t64, libsecret-1-0, libxss1, libasound2t64, libgbm1.
  Add only x11-utils for an explicit xdpyinfo control. apt update/install
  have 90/150-second bounds; output remains private. These are packages on
  the disposable hosted runner, not workstation installs or global policy edits.
- Check Xvfb/xauth/xvfb-run/xdpyinfo presence, then require a 10-second
  xdpyinfo check inside the invocation's owned xvfb-run display before Node.
- Check the exact downloaded Electron executable with bounded ldd and reject
  unresolved native libraries; never publish its output.
- Separate Electron app creation, first window and workbench readiness.
  Publish those fixed booleans on success/failure; classify private launch
  error text only into fixed allowlisted reason codes.
- Add --disable-gpu, matching the successful native harness's software graphics
  choice. Keep Chromium's sandbox enabled. Refuse EUID 0 so Playwright cannot
  silently add --no-sandbox via its root-user behavior.

Primary hypothesis is missing Xvfb/xauth or Linux Electron dependencies,
because the successful native job provisioned them explicitly while attempt 1
did not. It remains a hypothesis: no raw first-run diagnostic was available.
Other possibilities include sandbox initialization, a browser process exiting,
or a window/workbench startup failure. Attempt 2 distinguishes those stages
and reasons where observable. If sandbox initialization is actually refused,
report it and consider an officially supported runner label after review;
do not add --no-sandbox, change AppArmor/sysctl, or weaken global configuration.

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
`host-prerequisites` (bounded hosted OS packages),
`target-bootstrap` (container build/create/start), `ssh-readiness`
(verified SSH transport), `xorg-preflight` (required display tools),
`xorg-startup` (owned display and xdpyinfo control),
`electron-dependencies` (bounded ldd check),
`electron-start` (Electron app launch), `electron-window` (first window),
`electron-workbench` (workbench selector),
`remote-extension-discovery` (no remote probe arrived),
`proof-validation` (probe/result did not meet the strict criteria), or
`runner-timeout` (outer watchdog, where no more precise stage was recovered).
These are execution stages, not diagnoses: remote-extension-discovery may
also mean Remote SSH server setup, prompts, or connection failed after the
independent SSH transport readiness check. No raw failure details are exposed.
The additional failureReason is selected from a fixed allowlist:
operation-failed, missing-xorg-tool, xorg-startup-failed,
missing-native-library, native-dependency-check-failed, display-unavailable,
sandbox-unavailable, electron-launch-timeout, electron-launch-failed,
electron-exited, window-not-ready, workbench-not-ready, remote-probe-missing,
invalid-proof, root-user-refused. A reason identifies a recognized private
condition or failed milestone; absence of a recognized condition is not
converted into a specific diagnosis.
Fixed diagnostic booleans are xorgReady, nativeLibrariesResolved,
electronAppCreated, electronWindowCreated, workbenchReady, and
electronExitedBeforeReady. False can mean not reached; only true is positive
evidence. The publisher validates all positive milestones before a pass.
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

## Attempt 6 result

Hosted run 47027077889 reached the installed CLI mode check after the packaged
helper and desktop binary checks. The verifier now accepts write access by the
root group on that root-owned CLI only if the job account is outside the root
group. World-write rejection, package ownership, exact bytes, and the desktop
binary and helper checks still apply.

## Attempt 7 result

Hosted run 47027748447 passed CLI verification and hit the same mode check on
the root-owned application manifest. The same root-group rule now applies to
that data file. The package, desktop binary, sandbox helper, and world-write
checks remain strict.

## Attempt 8 result

Hosted run 47028211542 proved the installed package, sandbox, X display,
Electron window and workbench. It did not produce the remote extension proof.

The next run sets the known Linux platform through the documented
`remote.SSH.remotePlatform` setting. An isolated UI extension checks the
actual remote authority and performs a directory stat over the remote
workspace filesystem. A separate check witnesses the commit-matched server
installation. The existing remote workspace extension proof is still required.
See [Remote SSH setup](https://code.visualstudio.com/docs/remote/ssh) and
[remote extension testing](https://code.visualstudio.com/api/advanced-topics/remote-extensions).

## File transfer prerequisite

Remote SSH requests a client download and transfer for the VS Code Server.
[OpenSSH 9 uses SFTP for scp](https://www.openssh.org/txt/release-9.0), and
[sshd has no default subsystem](https://man.openbsd.org/sshd_config#Subsystem).
The disposable SSH fixture now configures the internal SFTP subsystem and
requires one authenticated round trip of synthetic bytes before desktop launch.

## Product qualification branch

The connection-only run and trigger remain at immutable fixture commit
`8c39a38f` on `codex/767-remote-ssh-stage1`. This branch runs only the separate
product qualification workflow. The product checkout is pinned to
`b2a1709b0777911df8b5d54116ed31b9a5e34830` and built on hosted Ubuntu with the
repository's pnpm pin. The runner verifies the daemon bundle against the product
tree, stages the extension under fixture publisher `dp-validation`, and
matches the packaged product code, web assets, and `ws` runtime files to the
build. The VSIX is installed only on the disposable SSH target.

Require the existing SSH and sandbox positive controls, activation in the remote
workspace extension host, the visible remote read-only notice, an initial page
and a distinct live page, and continuous HTTP and WebSocket header presence
observation with distinct controller traffic. The runner publishes fixed proof
fields and failure stages. Detailed logs and test credentials stay job-owned.
Exposure checks inspect current DOM, direct string globals and storage, and the
captured bootstrap, message and request history. Header values are inspected
privately for the fixture credential across all captured browser origins.
