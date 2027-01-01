# Installing deepPairing

Three ways in, all giving you the same MCP tools + companion UI. They differ
only in what's set up for you. The [README](README.md#get-started)
has the short version; this page is the detail, the caveats, and the
`init`-vs-plugin comparison.

> **Just want to watch it first?** The
> [sample demo](README.md#try-the-sample-demo-no-build) plays a scripted review
> against a real companion UI. Run `node claude-plugin/server/demo.mjs` from a
> download of this repo; it needs only Node (22 or 24 recommended), with no build
> and no Claude Code. It runs in a temporary sandbox that is deleted when you press Enter;
> see [The sample demo sandbox](#the-sample-demo-sandbox).

All the "from a clone" paths need the build first — that requires **Node 20.19+, 22.13+, or 24+** (pnpm 10+), the floor set by the locked toolchain: `pnpm build` alone only needs Vite 8/rolldown's `^20.19.0 || >=22.12.0`, but `pnpm install` also pulls in eslint (run by `pnpm lint`, which CI runs on every PR), whose locked `^20.19.0 || ^22.13.0 || >=24` is tighter on the 22.x line — so Node 22.12.x and all of Node 23.x are *not* supported by the contributor toolchain even though they'd satisfy Vite alone. This is stricter than the runtime the *prebuilt* plugin below needs (Node 20.11+, see [option 1](#1-marketplace-plugin-recommended)) — building from source and running the shipped bundle have different Node requirements. See [Node.js support policy](#nodejs-support-policy) below for the full recommended/tested/deprecated breakdown:

```bash
git clone https://github.com/mitchjablonski/deepPairing.git
cd deepPairing && pnpm install && pnpm build
```

## Node.js support policy

Node 20 reached end-of-life on 2026-04-30; Node 22 ("Jod") and Node 24
("Krypton") are the current LTS lines. **Node 20 is deprecated: it still works
today (nothing here has been observed to fail on it), but support will be
removed no earlier than v0.2.0 (not before January 2027).** Recommended and
maintained going forward is Node 22 or 24 — migrate before then.

| | Prebuilt plugin (marketplace / `claude-plugin/`) | Source build (contributors) |
|---|---|---|
| **Recommended** | Node 22 or 24 | Node 22 or 24 |
| **Maintained / tested in CI** | Node 22, Node 24 (`plugin-boot` matrix in CI runs the actual shipped `claude-plugin/server/` bundle, no `dist` fallback, on both) | Node 22 (main CI jobs) and exactly the documented floor patch, Node 20.19.0 (`node-floor` CI job: install + build + lint) — that one patch is CI-checked because it's the documented minimum, not because the Node 20 line generally is |
| **Deprecated, removal planned** | Node 20.11+ — unchanged `engines.node` floor, still works (`esbuild` targets `node20` for this bundle and it uses no Node API newer than 20.11: checked against `node:fs/path/http/net/crypto/events/child_process/os/url/perf_hooks/readline/stream`, `fetch`, `structuredClone`), but no longer CI-tested beyond this release's `plugin-boot` matrix (which only covers 22/24) — Node 20 has no more upstream security patches. Loading the plugin on Node 20.x prints a one-line stderr deprecation notice (doesn't fail). | **Node 20.19.1+ only** (any 20.x above the exact floor) — the root `engines`, Vite/rolldown, and eslint all require `^20.19.0`, so 20.11–20.18 is **not** supported here even though it's the plugin's floor; #409/#414 established that split. 20.19.1+ builds (verified) but isn't matrix-tested beyond the exact floor patch 20.19.0, and is deprecated along with the rest of the Node 20 line. |
| **Exact `engines.node`** | `>=20.11.0` (`packages/mcp-server/package.json`, unchanged for now — will be raised to drop the 20.x branch when Node 20 support is actually removed) | `^20.19.0 \|\| ^22.13.0 \|\| >=24` (root `package.json`, unchanged for now, same removal timing) |

Node 20 support — the `20.x` branches of both `engines.node` ranges above —
will be removed no earlier than v0.2.0 (not before January 2027). That's a
target, not a promise it happens exactly then; it won't happen earlier. If
you're on Node 20, plan a move to 22 or 24 before that release.

## 1. Marketplace plugin (recommended)

Inside Claude Code, no build step — this installs the committed, self-contained
server bundle:

```bash
/plugin marketplace add https://github.com/mitchjablonski/deepPairing
/plugin install deeppairing@deeppairing
```

Run the two commands separately. **Use the HTTPS URL form** — it works without
GitHub SSH keys. The `owner/repo` shorthand can resolve to SSH and fail with
`Permission denied (publickey)` on machines without a configured key.

<!-- Marketplace install VERIFIED end-to-end in a real Claude Code client
     (2026-07-04): marketplace add + install + reload registered the MCP
     server, the pairing-protocol skill, the 5 slash commands, and the
     plugin hooks. -->

This adds the slash commands (`/deeppairing:start`, `:delegate`, `:review`, `:stance`,
`:reject`, `:share`, `:review-pr`, `:post-pr`, `:skeleton`, `:skeleton-fill`,
`:doctor`), the proactively-loaded `pairing-protocol` skill, and
— via `claude-plugin/hooks/hooks.json` — the **PreToolUse preflight, Bash
stance-allow, and Stop reminder hooks natively** (active the moment the
plugin loads — no `init`, no `.mcp.json`, no session restart).

### Diagnose a marketplace install

Run `/deeppairing:doctor` in Claude Code, or use the shipped entry from your
project's terminal (replace the example path with your installed plugin path):

```bash
node "/path/to/installed/claude-plugin/server/doctor.mjs"
node "/path/to/installed/claude-plugin/server/doctor.mjs" --fix
```

No npm package, source build, or `dist/` directory is needed. Doctor prints the
project it resolved: `CLAUDE_PROJECT_DIR` takes precedence over
`DEEPPAIRING_PROJECT_ROOT`, then the current directory. Check that path before
accepting repairs. The default run only reports; `--fix` proposes and prompts
for repairs. In a noninteractive shell, `--fix` cancels without writing.

`--fix --yes` accepts project-local repairs such as stale daemon metadata,
gitignore, the checkpoint hook and verified dead session locks. Removing local
Stop, PreToolUse or Bash ask hooks, shared/user hook cleanup, global lock removal
and daemon termination require interactive confirmation and are skipped under
`--yes`. An installed plugin can be disabled for a project: doctor cannot
verify activation, so verify deepPairing is enabled in Claude Code before
approving local hook removal. Otherwise removing those rows disables the gates.
Unrelated hooks are preserved.

Before a settings repair overwrites an existing file, doctor saves its exact
original bytes beside it as `<file>.deeppairing-backup-<uuid>`, prints the backup
path, and refuses the settings mutation if the backup cannot be saved. Backups
do not replace earlier backups. On POSIX, backup mode is restricted to the
source owner's read/write permissions; on Windows, backups inherit the
containing directory's ACLs. Report-only, cancelled and unchanged settings
runs create none. New settings files have no
original to back up. This safeguard applies to both bundled and npm doctor
settings repairs. Both doctors also inspect the philosophy ledger without
writing a corrupt-file snapshot; other store readers retain snapshot behavior.
Clock checks only warn; doctor never changes host time or services, and never
repairs the philosophy ledger automatically.

## 2. Local plugin from a clone

Same as the marketplace plugin, loaded from a local checkout for the current
session only (needs the `--plugin-dir` flag on each launch):

```bash
claude --plugin-dir ./claude-plugin
```

If the marketplace install ever fails to resolve, this path always works.

## 3. From source (`init`) — no plugin

`init` sets up a single project end-to-end, without the plugin:

```bash
node packages/mcp-server/dist/cli/init.js init   # run inside your project
```

It writes `.mcp.json` (so Claude Code auto-loads deepPairing — no launch flag),
installs four hooks into `.claude/settings.local.json` — the PreToolUse
**rejection-gate**, the **Bash stance-allow ask**, the PostToolUse
**checkpoint**, and the **Stop reminder** —
and drops the protocol preamble into `CLAUDE.md`. Installing the rejection-gate
at `init` time (not waiting for the first daemon start) means the gate is live
from your very first session.

> Run this inside **your** project, not inside the deepPairing clone itself:
> the repo already ships a dev `.mcp.json`, so `init` there is a no-op on that
> file (it detects deeppairing is already configured and leaves it alone).

### CLI

For an npm-installed MCP server, use `npx -y -p @deeppairing/mcp-server deeppairing-server`. The old `npx -y @deeppairing/mcp-server` and global `mcp-server` commands still work in this transition release. The next release is planned to remove the generic bin to avoid collisions. Run `npx -y deeppairing init` or `npx -y deeppairing doctor --fix` to migrate the exact launcher generated by older versions. Doctor reports legacy variants for manual editing.

The CLI is on npm. Run `npx -y deeppairing <command>` from any project. To pin
a version in a project, run `npm i -D --save-exact deeppairing`, then run
`npx --no-install deeppairing <command>`. The install alone does not put
`deeppairing` on your shell's PATH. From a source build, invoke the built CLI
by path, or `pnpm link --global` once for the short `deeppairing` command.
Below, `deeppairing` stands for whichever of these forms you use, for example
`npx -y deeppairing demo`:

```bash
deeppairing demo                          # fire the hero flow
deeppairing init                          # set up in this project (interactive)
deeppairing doctor [--fix]                # diagnose / heal install + end-marker issues
deeppairing guide [--json]                # print the standalone CLI pairing protocol
deeppairing setup-agent --agent codex     # install marked block for codex|cursor|copilot|opencode|generic
deeppairing open | resume <id>            # start or reopen a standalone review session
deeppairing present options | page ...    # present options JSON or an HTML page (watched --path or --file)
deeppairing read-decision | read-page-feedback ...  # read verdicts / anchored feedback
deeppairing revise-page | reply-comment ...         # revise an inline page or answer one comment
deeppairing serve --session-id <id>       # hold the review daemon open (run in the background if your harness reaps child processes)
deeppairing stop [--session-id <id>]      # shut the daemon down cleanly when the review is done (idempotent)
deeppairing stance add <what> -- <why>    # record a project stance (or allow/exceptions)
deeppairing url [--open]                  # print (and optionally open) this project's companion URL
deeppairing port                          # bare daemon port to stdout (scriptable; !-friendly in Claude Code)
deeppairing status                        # friendly daemon picture: port, URL, pid, version, running/alive
deeppairing team init                     # scaffold .deeppairing/team.json
deeppairing philosophy export | import f --merge | publish on|off | remove <concept>
deeppairing post-pr-review <pr> --session-id ID  # post the explicitly reviewed session
deeppairing review-posts <session-id>     # inspect / recover an unresolved review post
deeppairing export <full|pr-description|pr-comments|adr|replay|learnings|html> [--redact-code]
```

`review-posts` also ships whole as a standalone operator entry in the plugin
bundle (`node claude-plugin/server/review-posts.mjs --help`), because a
marketplace install has no `deeppairing` binary. Five of its verbs are offline;
`reconcile` reads GitHub and only reads — the entry carries no way to submit a
review. See
[docs/pr-posting-contract.md](docs/pr-posting-contract.md#where-the-operator-commands-live).

## `init` vs. the plugin — what differs

Under the plugin, the per-project `.mcp.json` is unnecessary (the plugin
auto-loads the MCP server) and the hooks already ship with the plugin. The one
thing `init` still does that the plugin does **not** is append the protocol
block to your repo's **`CLAUDE.md`** — so the collaboration protocol survives
even outside the plugin's skill context (e.g. a teammate on the same repo who
hasn't installed the plugin).

### Git worktrees

`init` hooks live in the gitignored `.claude/settings.local.json` and
`.deeppairing/hooks/`, so a fresh `git worktree` (including `isolation: worktree`
subagents) starts with **no** deepPairing hooks: the rejection gate and
guardrails don't run there until you run `deeppairing init` inside that worktree too (it writes the hook rows into the worktree and keeps the ledger shared with the main checkout). Worktrees
share the main checkout's ledger and daemon (since #536), but not its hook
rows. `deeppairing doctor` and the agent's first-call preamble warn when they
see this (report-only; nothing is installed for you). The plugin install is
unaffected, since its hooks ship with the plugin.

### If you run *both* `init` and the plugin

The daemon detects plugin mode and skips writing the Stop/preflight/stance-allow
hooks to `settings.local.json`, to avoid a double-fire. But a manual `init` in
a terminal can't detect the plugin, so running `init` explicitly **will**
double-install those three hooks. Clean up the redundant `settings.local.json`
rows with:

```bash
node "/path/to/installed/claude-plugin/server/doctor.mjs" --fix
```

## The sample demo sandbox

The demo plays a **scripted sample**. No AI agent or model runs; a script plays
the agent's part on synthetic content. In the companion you'll see:

- an agent's proposal, which you reject with a reason;
- the remembered consequence: the same approach, re-proposed in new words, is
  refused by the gate;
- an explainer and a closing debrief that summarise the run.

It opens the companion in your browser, or prints the URL when
`DEEPPAIRING_NO_OPEN=1` is set. **Press Enter (or Ctrl+C) to end it.**

The demo runs in a sandbox:

- **Storage:** a temporary HOME and a synthetic sample project, created under
  your system temp directory and **deleted when the demo ends**.
- **Daemon:** its own daemon on its own port range (`41000-41063`). It never
  starts or contacts the daemon for your projects, and never uses their
  `3847-3974` range.
- **Your data:** it never writes to your projects, their preferences or your
  `~/.deeppairing` cross-project ledger. It sends no telemetry and calls no
  external model.

`node packages/mcp-server/dist/cli/init.js demo` from a source build runs the
same sandboxed demo.

## After install

Before updating an existing install, see [Upgrades, backups, and recovery](docs/upgrades-and-recovery.md)
for a consistent backup, recovery steps, and the supported downgrade boundary.

Either way you get the tools, the companion UI, and an always-on first-call
protocol preamble. Then just work normally — *"Let's analyze the auth module"* —
and Claude routes findings, decisions, plans, and changes through the companion
UI with structured evidence. You comment, pick options, ask "why", and request
revisions; every rejection becomes a hard gate in this project — and (if you've
opted into publishing) an advisory flag on your other projects.

**VS Code extension — experimental preview.** Open the companion in your
browser. The extension in `packages/vscode-extension/` is an experimental
preview with no parity commitment and no date, and it is not part of a supported
install. What it does not do is listed in
[packages/vscode-extension/README.md](packages/vscode-extension/README.md).

If something misbehaves, [docs/troubleshooting.md](docs/troubleshooting.md) is
keyed on the actual error strings, and `deeppairing doctor` diagnoses common
install issues.

**If the daemon is running but no MCP wrapper has registered a session yet** —
the companion UI stays on *Waiting for Claude* and never shows an artifact —
that's the
[“Waiting for Claude” stays forever](docs/troubleshooting.md#waiting-for-claude-stays-forever)
entry: most often Claude Code is running in a different folder than the daemon,
or the MCP server hasn't loaded (if no daemon started at all, the page won't
load). On WSL `/mnt/c` first starts, also see
[Claude Code's MCP startup times out](docs/troubleshooting.md#claude-codes-mcp-startup-times-out-on-mntc).
