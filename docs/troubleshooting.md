# Troubleshooting

## E2E daemon port isolation

Playwright assigns each test invocation a best-effort isolated daemon port
window starting at port 33000 or higher. This keeps browser tests out of both the normal
3847–3974 application range and Vitest's 20000–32000 test ranges. The window is
derived once from the GitHub run identity and process ID, then inherited by all
Playwright workers and their daemon children. Explicit
`DEEPPAIRING_PORT_BASE` values are preserved when the resulting window is valid;
invalid or overflowing bases use an isolated derived window. Invalid
`DEEPPAIRING_PORT_SPAN` values normalize to 128. Setting a valid base explicitly
may intentionally select the normal application range.

The derivation reduces interference between concurrent local runs; it does not
reserve ports or guarantee uniqueness. Daemon bind retries remain the backstop
when two processes select the same window.

If something isn't behaving, start with:

```bash
node packages/mcp-server/dist/cli/init.js doctor --fix
```

> Once you've run `pnpm link --global` (or installed the package), this is just
> `deeppairing doctor --fix` — the same command [INSTALL.md](../INSTALL.md#cli) lists.
> Neither a standalone `npx` install nor the Claude Code plugin puts a bare
> `deeppairing` binary on `PATH`: use
> `npx -y -p @deeppairing/mcp-server@0.1.91 deeppairing doctor --fix`
> (standalone — substitute your installed version for `0.1.91`) or
> `node "<installed>/claude-plugin/server/doctor.mjs" --fix` (plugin).

That covers ~80% of first-time install issues. Below are the specific error
codes the daemon and wrapper return — paste one into your search bar and it
should land here.

---

## `daemon_auth_required` — 401 on every internal call

You'll see this in the MCP wrapper's stderr panel as a `[deepPairing]` error
like `Authorization required` or `Missing or invalid Authorization header`.

**What it means:** the daemon expected a `Bearer <token>` header on
`/api/internal/*` and didn't get one. On filesystems that honor POSIX mode
`0600` (ext4/APFS) and on Windows, which relies on the directory’s existing
ACLs, the token lives in `.deeppairing/daemon.json` as `authToken`; on
non-POSIX mounts it moves to a
per-user sidecar file (see cause 3). The wrapper reads it on startup.

**Most likely causes**, in order:

1. **`.deeppairing/daemon.json` was deleted or zeroed** while the daemon was
   running. The daemon's heartbeat rewrites it every 30s — wait a moment,
   then re-run your command. If the file doesn't re-appear, the daemon
   isn't actually running; run `doctor --fix`.
2. **Two daemons collided on the same port** and the wrong one wrote
   `daemon.json`. Run `doctor --fix` — it will evict the squatter.
3. **The filesystem doesn't honor POSIX permission bits** (WSL2 `/mnt/c` v9fs,
   NFS, SMB, some FUSE mounts). The daemon probes mode bits and **still starts**:
   it leaves only non-sensitive discovery fields (`pid`, `instanceId`, `port`,
   `startedAt`, `projectRoot`, `version`) in `.deeppairing/daemon.json` and
   relocates `authToken` to
   `$XDG_RUNTIME_DIR/deeppairing/<projectHash>.json` (falling back to
   `<tmpdir>/deeppairing/<projectHash>.json` at mode `0600`). Check
   `.deeppairing/daemon.log` for `[token]`: if the sidecar path was a symlink
   or owned by another user, the daemon refuses to write the token (`SECURITY`)
   and sidecar auth is unavailable until cleared; if even the runtime directory
   cannot enforce `0600`, it logs a `WARN` and continues. Move the project to a
   local filesystem, or set `DEEPPAIRING_PROJECT_ROOT` to a local path, if you
   want `authToken` kept in `.deeppairing/daemon.json`.

## `project_hash_mismatch` — 403 from the companion UI

You'll see a red toast in the companion UI: *"Project hash mismatch —
your tab is pointed at a daemon serving a different project. Reload the
page to re-bind."*

**What it means:** the daemon's `projectHash` (sha256 of `projectRoot`,
sliced 8 chars) doesn't match the one your browser tab is sending. This
usually means a daemon restart claimed a different `projectRoot` than the
one your tab was bound to — typically because two daemons competed for the
same deterministic port slot (a project-hash collision in `3847-3974`, or a
recycled port after a restart) and the wrong one won.

**Fix:**

1. **Reload the page.** The browser will pick up the new daemon's hash
   from `/api/daemon-info` and re-bind. This works 9 times out of 10.
2. **If reload still fails:** the daemon you want isn't actually
   listening on the port your browser is hitting. Run `doctor --fix`
   from the directory you actually want to pair on; it will evict the
   squatter and start the right daemon.
3. **If the companion UI fails to load at all:** the daemon is not
   running. Either start it (run any deepPairing tool from Claude Code
   in this project) or run `doctor` to diagnose.

## `session_not_registered` — 404 on internal calls

You'll see this in the wrapper's logs after a daemon restart or eviction.

**What it means:** the wrapper sent a request scoped to a sessionId the
daemon doesn't know about. The daemon's in-memory session map is empty
for that id (most often because the daemon restarted).

**Self-heal:** the wrapper automatically re-registers and retries the
call once on this error (Z1 auto-recover). If you're seeing it
*repeatedly*, the wrapper's `expectedProjectRoot` doesn't match the
daemon's `projectRoot` — the wrapper refuses to silently rebind to a
different project. Restart Claude Code from the right directory.

## "Waiting for Claude" stays forever

The companion UI shows the *Waiting for Claude* panel and never advances
to a real artifact. The page **is** correctly connected to the daemon
(otherwise you'd see the red *Disconnected* banner).

**What it means:** the daemon is running, but no MCP wrapper has
registered a session yet. That means Claude Code hasn't successfully
loaded deepPairing's MCP server.

**Most likely causes:**

1. **Claude Code isn't running in this project.** The *Waiting* panel
   shows the daemon's `projectRoot` — confirm it matches the folder you
   ran `claude` in. If you opened Claude Code in a *different* folder,
   start it again in the right one.
2. **deepPairing isn't installed in this project's `.mcp.json`.** Run
   `init` (or the plugin install path) and restart Claude Code.
3. **The MCP server crashed on startup.** Check Claude Code's MCP
   stderr panel — the wrapper logs to `.deeppairing/server.log` and
   the daemon logs to `.deeppairing/daemon.log`. Doctor's `--fix` mode
   handles common spawn failures.

## An artifact says "isn't supported by this page version — reload to update"

You opened an artifact — often a **debrief** or **explainer**, the
comprehension surfaces — and instead of the rendered card you see a quiet
"reload to update" notice with the artifact's raw text.

**What it means:** the browser tab is running an **older build of the
companion UI than the daemon**. A newer daemon pushed an artifact type this
cached page version doesn't know how to render yet, so it shows the safe
fallback (with whatever text it can) instead of a blank card.

**Fix:** hard-reload the tab (Cmd/Ctrl-Shift-R). The page re-fetches the
current UI bundle from the daemon and renders the artifact normally. If it
persists, the daemon's bundled `dist/web` is stale — rebuild with
`pnpm build:clean`.

## Build / install fails on a fresh clone

* **`pnpm install` fails with peer dependency warnings:** harmless on
  Node 20.19+/22.13+/24+/pnpm 10+ (the source-build floor set by the locked
  toolchain — see [INSTALL.md](../INSTALL.md) for the exact range). The
  build still produces a working dist.
* **`pnpm build` succeeds but `node packages/mcp-server/dist/cli/init.js`
  errors:** check that `pnpm build` actually ran for the
  `@deeppairing/mcp-server` workspace. `pnpm --filter @deeppairing/mcp-server build`
  forces a rebuild.
* **Port already in use:** the daemon prefers its deterministic per-project
  port (derived from the project hash, in the `3847-3974` range) and sweeps
  for the next free slot if that one is busy. If it can't bind, doctor will
  tell you what's holding the ports.

## A browser window opens every time the daemon starts

`DEEPPAIRING_AUTO_OPEN` controls when the daemon opens the companion UI in your
browser:

| Value | Behaviour |
| --- | --- |
| `first` (default) | Open only on a project's first daemon start on this machine, and at most once every 2 minutes across all projects. Reopening many sessions at once opens one tab, not one per project. A start that doesn't open logs the companion URL instead. A launch that fails (no browser available) is retried on the next start, up to 3 times, and the projects that held back for it can open on their next start. An opener still running after 10 seconds counts as handed to the browser, not as a confirmed tab: the log line repeats the URL, and if the opener later exits with an error while the daemon is still running, the daemon tries up to three times to save that failure. These retries never open another tab. If all three writes fail, the project can remain marked as handled. Open the URL from the log manually. |
| `always` | Open on every daemon start, one tab per project. |
| `never` | Never open. The URL is logged. |

Set it where Claude Code passes environment to deepPairing (for example, to restore opening a tab on every start), usually the `env`
block of `~/.claude/settings.json`:

```json
{ "env": { "DEEPPAIRING_AUTO_OPEN": "always" } }
```

`first` keeps its record in `~/.deeppairing/auto-open/state.json`. Deleting that
folder makes every project's next start count as its first again.

For scripted, CI, or agent-driven starts, set `DEEPPAIRING_NO_OPEN=1` in the
daemon's environment (the older `DEEPPAIRING_OPEN_BROWSER=0` also still works).
Both are hard opt-outs: they win over any `DEEPPAIRING_AUTO_OPEN` value.

### Find a pending review when no tab opens

1. In a running project, run `deeppairing url --open` (or `deeppairing port` /
   `deeppairing status`; on a standalone `npx` install without a global binary,
   prefix with `npx -y -p @deeppairing/mcp-server@0.1.91`, substituting your
   installed version), ask the agent for
   the companion URL (`get_companion_url`), or look for the `Companion UI:` URL
   from the current startup in `.deeppairing/daemon.log`. If the project that
   opened the first tab has stopped, use another running project's URL.
   `deeppairing open` starts a fresh standalone review.
2. If **My active threads** covers the page, choose **Esc**. Select the
   project name and arrow in the header to open **Needs you, across projects**.
3. Select the review. For another project, wait for the identity check and
   choose **Open in** followed by the project name. A saved session can open
   in read-only replay. To continue working, resume the original session.
4. Items under **Unreachable projects** stay visible. The project's daemon
   may be slow to respond or stopped. If it's running, wait a couple of
   seconds and choose **refresh** in the inbox. If the project switcher is
   hidden, open **My active threads** and choose **Refresh** there.

`deeppairing doctor` shows the setting in each settings file and the current
shell, plus this project's recorded auto-open state.

## `deepPairing daemon did not become ready within …ms`

The MCP wrapper spawns the daemon on first use and polls for it to answer. On a
**cold start over a slow filesystem** — WSL `/mnt/c` (9P), an NFS-mounted home,
some SMB shares — the daemon's Node/tsx cold start plus the first `.deeppairing/`
writes can outlast the poll window, and you see this on the wrapper's stderr
(it also names the port range it swept).

**It's almost always transient.** Re-run the tool (or restart Claude Code) and
it connects — the daemon it just spawned is usually still finishing startup, and
the second attempt reuses it. The ready window is generous precisely to absorb
these slow-filesystem cold starts, so if it *keeps* timing out the daemon is
genuinely stuck: check `.deeppairing/daemon.log` for a FATAL line, then run
`node packages/mcp-server/dist/cli/init.js doctor --fix`. The durable fix is a
native-filesystem checkout (e.g. under `~` on ext4/APFS) — the cold start there
is a fraction of the 9P time.

## Claude Code's MCP startup times out on `/mnt/c`

Distinct from the daemon-ready timeout above: this is *Claude Code's own* MCP
startup budget, not deepPairing's. On WSL with the project under `/mnt/c`, the
deepPairing MCP server's first handshake can take **21–26s** (9P latency on the
tsx cold start), which can brush that budget — the server shows as failed in
`/mcp` even though nothing is actually wrong.

Raise Claude Code's MCP startup timeout with the **`MCP_TIMEOUT`** environment
variable (milliseconds) before launching:

```bash
MCP_TIMEOUT=60000 claude
```

As with the timeout above, a native-ext4 checkout (e.g. under `~`) erases the
latency class entirely and is the durable fix.

## WSL Claude Code reports `node: command not found`

On Windows with Claude Code installed inside WSL, `/plugin marketplace add` and
`/plugin install deeppairing@deeppairing` can succeed even when Node.js is only
installed on the Windows side (`node.exe`). When the plugin starts its MCP
server or hooks inside WSL, Linux spawns `"command": "node"` and fails with
`env: 'node': No such file or directory` / `node: command not found` (exit
`127`).

Install Node 22 or 24 inside WSL so `which node` resolves from your WSL shell.

## Some comment changes haven’t been saved

Copy any new comments from the affected session before restarting deepPairing.
A note can appear in the companion before the daemon finishes writing it to
disk. If you commented on another session’s card, check the notice below
Sessions for the affected session name. That notice updates on the next
session refresh.

Check that the project has free disk space and that the daemon can write to
the session directory. Dismissing a warning does not save anything. If the
problem persists, copy pending text first, then stop the daemon and other
writers and preserve the session files before attempting manual repairs.
After reopening, compare the thread with your copy before resubmitting.
If GitHub posting stays blocked, follow the [verdict recovery guidance](pr-posting-contract.md#verdicts-on-single-findings).

## session_review_conflict

Two session writers raced: one changed reviewed artifact identity while another
recorded review authority (a verdict, decision response, plan review, or
per-file changeset disposition). deepPairing refuses to combine those writes,
freezes review-authority reads and the artifact, decision, plan-review, and
review-metrics write lanes in that writer, and returns a structured HTTP 409.
Independent comments, requests, and render-failure records continue to persist,
but the affected artifact cannot be authorized from the frozen process. This is
failure isolation across collections, not a cross-file transaction guarantee.

Once a writer is frozen, every later write into those lanes is refused up
front with the same 409, before any in-memory change, checkpoint receipt, or
broadcast: creating an artifact (`present_*`), revising one
(`revise_artifact`), any status transition, plan progress, per-file changeset
review, decision or plan-review records, and the consume-once acknowledgements
of status changes and resolved decisions (a refused acknowledgement leaves the
notice reported on disk, so a fresh writer surfaces it again rather than losing
it). A `present_*` or `revise_artifact`
call that returns this error created nothing, and the artifact it tried to
revise is exactly as it was on disk — no v2, no `superseded` flip, no comment.
The first conflict is different only in when it is detected: the verdict route
records its feedback comment before the flush that discovers the conflict, so
that comment survives.

A rejection that meets this 409 follows the failed-verdict contract, not the
rejection guarantee. Its feedback comment may be preserved (first conflict) or
refused with the verdict (already frozen), but in neither case is a
cross-project rejection stance recorded — `recordRejectedApproach` runs only
after a successful verdict flush. After restarting the writer, reject the
reloaded artifact again if you want that stance remembered.

If the companion UI encounters this conflict while loading, it names the
affected session and pauses automatic reconnects instead of retrying the frozen
writer in a loop. Restart that session writer, inspect the persisted artifact,
then reload the page or deliberately switch to another healthy session.

Stop and restart the session writer so it reloads the persisted artifact, then
review that exact version again before authorizing it. Do not delete or replace
`artifacts.json` to bypass the conflict; preserve it for inspection. If the file
is corrupt, restore or hand-repair the preserved data before retrying —
deepPairing will not automatically overwrite unknown artifact history.

## review_post_conflict

A durable review-post operation or its journal prevents another post. Preserve
`review-post-operations.json`, `.review-post-protocol-v1`, and any
`.review-post.lock` in the affected session. Do not delete them, use `repost` to
bypass them, or repeat a GitHub POST after an uncertain response.

An unresolved `sending` or `unknown` operation may already have reached GitHub.
Run the operator entry to inspect operation IDs and states. **The invocation
depends on how deepPairing is installed** — a marketplace install has no
`deeppairing` binary:

```bash
# Marketplace / --plugin-dir plugin install: locate the entry once...
find ~/.claude/plugins -name review-posts.mjs -path '*deeppairing*'
# ...then, from the project you are recovering:
node "<that path>" <session-id>

# Source checkout, from the repo:
node claude-plugin/server/review-posts.mjs <session-id>
# (equivalently: node packages/mcp-server/dist/cli/init.js review-posts <session-id>)
```

Pass `--help` to `review-posts.mjs` for the full verb list (in `v0.1.91`, the
`deeppairing review-posts --help` subcommand treats `--help` as a session id
and prints `[]` rather than help); `review-posts.mjs --help` prints its own
absolute path in every example, and names the project it is acting on so a run
from the wrong directory can't be mistaken for an empty journal. Five of its
verbs are entirely offline; `reconcile` is the one that reads GitHub, and it
only ever reads.

Only a `reserved` operation can be cancelled, with
`<entry> <session-id> cancel-reserved <operation-id>`.
Inspect the remote review and reconcile its identity before posting again.
Use `<entry> <session-id> reconcile <operation-id> <remote-review-id>`
only after identifying the review on GitHub. Reconciling contacts GitHub, so it
needs `gh` installed and authenticated — but it is GET-only and ships in the
plugin entry alongside the offline verbs. This performs read-only verification
of the operation marker, destination, verdict, reviewed commit, body and inline
comments, then records the receipt locally. A mismatch or unavailable API leaves
the operation blocked; recovery never sends another review.
A `reserved` operation has not authorized a send; explicit cancellation must
fence its original caller. A retained disk lock needs all writers stopped and
inspection before any manual repair; age or a dead-looking PID is not proof
that stealing it is safe. Corrupt history requires recovery, not a reset.

Use `<entry> <session-id> inspect` for redacted file metadata, validation
errors, and the current claim digest even when normal history cannot be read.
Explicit offline claim release and acknowledgement of duplicate risk are described
in the [operator recovery contract](pr-posting-contract.md#offline-operator-inspection-and-acknowledgement).
They require all writers stopped, preserve journal history, and never send a review.
An acknowledgement is not evidence that an uncertain review was absent.

## lock_busy

HTTP 503. A write to a file that several processes share could not take that
file's cross-process lock within its bounded wait, so **the write did not
happen**. The files are the project's `.deeppairing/preferences.json`, the
cross-project ledger `~/.deeppairing/philosophy/v1.json`, and a session's
records. The companion UI rolls its change back. Retry once the other writer
finishes; brief contention clears by itself.

The response's `lockPath` names the lock. Its body records the owner's
platform, host, boot ID, PID namespace, PID and start time. A lock whose owner
has died in this same operating-system instance is recovered automatically on
the next write. The lock stays in place, and `lock_busy` persists, in any of
these cases:

- its owner is still running;
- it belongs to another OS instance (for example, Windows versus WSL on the same
  machine, or a container);
- its body is unreadable, for example because an older version wrote it.

To inspect it:

```bash
deeppairing doctor          # lists every *.lock with owner pid, liveness and age
deeppairing doctor --fix    # removes only locks whose owner is provably dead
```

(Without a global `deeppairing` binary, run
`npx -y -p @deeppairing/mcp-server@0.1.91 deeppairing doctor` on standalone
installs — substituting your installed version — or
`node "<installed>/claude-plugin/server/doctor.mjs"` on plugin installs.)

`doctor --fix` also removes stranded breaker guards (`<lock>.break`,
`<lock>.break.recover`) whose owner is provably dead. It never removes a lock
or guard with a live or unverifiable owner, and it never touches
`.review-post.lock` (see `review_post_conflict`).

Known residual cases, described in
[session persistence](session-persistence.md#known-residual-cases):

- A reject can return 503 after its status was saved. Rejecting again records
  the approach.
- With cross-project publish on, a millisecond review-conflict race can leave a
  ledger entry behind.
- On Windows, sleep or a clock step can make a lock's owner "unknown". The lock
  then stays until `doctor` or a manual delete removes it. If doctor
reports a live owner, stop that daemon or CLI command first. Remove a lock by
hand only after you have stopped every deepPairing daemon and CLI writer for
the project.
- On hosts without process start times (Windows and macOS), if a launcher dies
  mid-startup and the OS reuses its PID, `.deeppairing/daemon-start.lock` can
  still read `alive`. Once that startup lock is older than 10 minutes (normal
  startup holds it for under 2 minutes), `deeppairing doctor` flags it and prints
  manual steps (close every session for the project, delete the named lock by
  hand, and start again); `doctor --fix` never deletes it automatically.

## Still stuck?

### Diagnosing an intermittent browser-test failure

Playwright keeps a screenshot and local trace for each failed E2E test under
`packages/mcp-server/test-results/`. CI uploads the screenshots plus bounded,
credential-redacted browser and daemon diagnostics for seven days. Raw trace
archives stay local because they can contain synthetic Authorization headers;
do not attach a trace publicly without inspecting it for credentials first.

Prefer the first failed readiness assertion and its browser/daemon timestamps
over increasing a timeout or adding a sleep. Re-run the failing spec by itself,
then before and after its preceding spec to distinguish a cold-start problem
from shared fixture or teardown state.

Open an issue with:

* The output of `doctor --fix` (it's verbose on purpose).
* The last ~30 lines of `.deeppairing/daemon.log`.
* The error string from Claude Code's MCP panel.
