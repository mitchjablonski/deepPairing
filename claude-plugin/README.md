# deepPairing — Claude Code plugin

Delegate implementation to Claude Code without losing the decisions that
matter. Its work reaches you as structured artifacts (HTML review pages, findings, specs,
decisions, plans) and a companion web UI
(on a deterministic per-project port in `3847-3974`, derived from the project
path — check `.deeppairing/daemon.json` for the actual one) for inline review and
commenting. Reject an approach and it's checked against later proposals by
words and a short synonym list, not meaning: in this project a matching
`present_*` call is refused with your reason quoted back, and a matching direct
`Edit`/`Write` gets a permission prompt (it asks; it doesn't refuse, and it
fails open). Once you enable cross-project publishing, your other projects get
an advisory nudge, never a block. Details and limits:
[Your taste compounds](../docs/features.md#your-taste-compounds).

## Install

### From the marketplace (recommended)

The plugin ships a self-contained, zero-dependency server bundle in
`server/`, so a marketplace install needs no `pnpm install` or build step:

```bash
# Inside Claude Code:
/plugin marketplace add https://github.com/mitchjablonski/deepPairing
/plugin install deeppairing@deeppairing
```

<!-- Marketplace install VERIFIED end-to-end in a real Claude Code client
     (2026-07-04). -->

The first command registers this repo's `.claude-plugin/marketplace.json`
catalog; the second installs the `deeppairing` plugin from it. `deeppairing@deeppairing`
is `plugin-name@marketplace-name` — both happen to be `deeppairing`.

### From a local checkout (development / self-host)

```bash
# Build once (root turbo build compiles @deeppairing/shared first)
pnpm install
pnpm build

# Load the plugin for this Claude Code session only
claude --plugin-dir ./claude-plugin

# Or install it for every session in this workspace
claude plugin install ./claude-plugin --scope project
```

### How the plugin finds the MCP server

The plugin's `.mcp.json` invokes a small launcher (`server.mjs`) that
resolves the MCP server entry point across three install layouts:

1. **Bundled** — `${CLAUDE_PLUGIN_ROOT}/server/standalone.js`. This is
   what a marketplace install runs. The compiled server lives inside the
   plugin, so it has no external dependencies.
2. **Monorepo dev checkout** —
   `${CLAUDE_PLUGIN_ROOT}/../packages/mcp-server/dist/standalone.js`.
   What you're using when you `claude --plugin-dir ./claude-plugin` from
   this repo after `pnpm build`.
3. **A locally linked package** — `require.resolve("@deeppairing/mcp-server")`.
   This candidate resolves only if Node can resolve the package from the
   plugin directory, for example from a `node_modules` folder in or above
   it. A global link that only puts `deeppairing` on your PATH is not
   enough. The npm CLI (`npx -y deeppairing`) does not install it there.

If none resolve, the launcher prints a clear message naming each path it
tried and the recovery command, so install failures don't show up as
opaque "module not found" errors.

## What you get

**Slash commands**

- `/deeppairing:start` — Opens a session with cross-project philosophy
  pulled in before you propose anything.
- `/deeppairing:delegate [issue-or-text]` — Build a task with a brief card
  only when there is a real fork or escalated risk, quiet progress otherwise,
  and one closing packet at the end.
- `/deeppairing:review <query>` — Search past sessions for a concept,
  artifact, or pattern.
- `/deeppairing:stance <concept>` — List this project's stances, then check
  your cross-project stance on a concept (do you avoid or prefer it?).
- `/deeppairing:reject <what> -- <why>` — Record a stance in this project from
  the terminal. The reason is required and is quoted back when the stance
  fires. It matches words, not meaning; it only adds (retire a stance from
  the companion's gate log).
- `/deeppairing:share [audience]` — Write a teammate-facing summary and export
  the session as a self-contained HTML page (`export_session` with
  `format: "html"` and optional `includeCode: false`).
- `/deeppairing:review-pr <pr>` — Pair-review a pull request. You get one page
  that shows the whole change, then the diff and findings for inline PR comments.
- `/deeppairing:post-pr <pr>` — Post the approved pair findings as inline
  comments on the pull request (via the `gh` CLI).
- `/deeppairing:skeleton <task>` — Plan a feature as a code skeleton of
  fenced stubs plus an architecture diagram. You approve the shape once; each
  step's fill is then gated to its fence, and the finished change still comes
  to you as a changeset.
- `/deeppairing:skeleton-fill [all | step-id]` — Fill an approved skeleton plan's fences (delegates edits inside fences to the bundled `skeleton-filler` agent when available): one step
  then stop (default), one named step, or `all` in order. Skeleton changes still come back to you.

  Approving a skeleton plan in the companion is refused in two cases. If the
  plan changed after your tab rendered it (for example a progress update or a
  live skeleton re-read), the approve is refused and the tab shows the current
  version, so you approve what you actually read. If line or step comments you
  left on the plan have no reply from Claude (or you replied again after
  Claude's answer) and you haven't resolved them, the approve is refused with
  the count; "Approve anyway" approves it regardless.
  The confidence auto-approve never takes that second step for you. Other
  artifact types and plans without skeleton steps are not affected.

- `/deeppairing:doctor [--fix]` — Run the bundled doctor (`server/doctor.mjs`)
  to inspect daemon, hook, ledger, clock, and standalone end-marker health.

**Skill & subagent** (auto-invoked / delegated)

- `pairing-protocol` — Teaches Claude when to use the deepPairing MCP
  tools. Claude reads this on any project where the plugin is active.
- `skeleton-filler` — Fills `SKEL[...]` stubs strictly inside approved fences during `/deeppairing:skeleton-fill` (no shell or Write tool).

**Hooks** (declared in `hooks/hooks.json`, active the moment the plugin loads)

- **PreToolUse preflight** (matcher `Write|Edit|MultiEdit|NotebookEdit`) — runs
  `node "${CLAUDE_PLUGIN_ROOT}/server/preflight.mjs"`. On `Write`/`Edit`/`MultiEdit`,
  it runs the same rejected-approach matcher against the agent's **actual edit**,
  so a rejected approach is stopped (`permissionDecision: "ask"`) before the edit
  lands even when the agent skips the `present_*` protocol, alongside the
  guarded-file backstop (migrations/CI/infra/secrets) and approved skeleton-plan
  fences. On all matched edits including `NotebookEdit`, asks before writes to
  deepPairing's own state and hook files.
- **PreToolUse Bash allowance prompt** (matcher `Bash`) — runs
  `sh "${CLAUDE_PLUGIN_ROOT}/hooks/stance-allow-ask.sh"` to prompt before an
  agent's shell command grants a stance allowance.
- **Stop reminder** — runs `node "${CLAUDE_PLUGIN_ROOT}/server/stop.mjs"`.
  Writes an advisory warning to stderr and exits `0` when draft artifacts or an
  owed debrief remain (non-blocking; it never stops session exit).

All three run natively from `hooks/hooks.json` — no `init`, no `.mcp.json`, no
session restart required.

**MCP server** (bundled via `.mcp.json`)

- 20 tools: `present_findings`, `present_spec`, `present_options`,
  `present_plan`, `present_code_change`, `present_changeset`, `present_debrief`,
  `present_explainer`, `present_page`, `update_plan_progress`, `log_reasoning`, `answer_question`,
  `revise_artifact` (mode: supersede | retract | obsolete),
  `withdraw_artifact` (retract your own draft; refused if it has unanswered feedback),
  `recall` (mode: philosophy | sessions | ledger | project | any),
  `record_stance` (add-only; records a stance you asked for, in your words),
  `post_pr_review`, `export_session`, `check_feedback`,
  `get_companion_url`.
- MCP resources: `deeppairing://onboarding`, `deeppairing://session/current`,
  `deeppairing://artifact/{id}`, `deeppairing://sessions`,
  `deeppairing://session/{id}`.
- MCP prompts: `recall`, `seed`.
- MCP elicitation for quick approvals in-terminal.

**Operator recovery entry** (`server/review-posts.mjs`)

A standalone command you run yourself when a PR review post ends in an
unresolved state — inspect the durable journal, cancel a reservation that never
sent, release an abandoned claim, reconcile against a review you found on the
PR, or acknowledge an uncertain result. A marketplace install has no
`deeppairing` binary, so this ships as its own entry rather than as part of the
CLI:

```bash
# Locate it once (CLAUDE_PLUGIN_ROOT is set for hooks, not for your shell):
find ~/.claude/plugins -name review-posts.mjs -path '*deeppairing*'
# Then, from the project you are recovering:
node "<that path>" --help
```

Five verbs are entirely offline. `reconcile` is the one that reads GitHub
(via `gh`), and it only ever reads: it verifies the review id you give it
against the operation's marker, destination, verdict, commit and comments, and
refuses on any mismatch. **Nothing here can submit a review** — the posting
module is outside this bundle's module graph, not merely unused by it.

It is deliberately **not** an MCP tool and not a daemon route: these verbs
accept duplicate risk on your assertion, and the agent must not be able to make
that assertion for you. See
[docs/pr-posting-contract.md](../docs/pr-posting-contract.md#where-the-operator-commands-live).

**Companion web UI** — a deterministic per-project port in `3847-3974`,
derived from a hash of the project path (check `.deeppairing/daemon.json`
for this project's actual bound port). Auto-opens only on a project's first
start by default (`DEEPPAIRING_AUTO_OPEN=first`, at most one tab every 2 minutes
across projects); set `DEEPPAIRING_AUTO_OPEN=always` to open on every start or
`never` to disable. Run `deeppairing url --open` (or ask Claude via
`get_companion_url`) anytime to find or open the URL. Opt out
entirely with `DEEPPAIRING_NO_OPEN=1` (the legacy
`DEEPPAIRING_OPEN_BROWSER=0` also works). See
[troubleshooting](../docs/troubleshooting.md#a-browser-window-opens-every-time-the-daemon-starts).

## What the plugin sets up automatically

When the deepPairing daemon spawns in a project for the first time, it
runs an idempotent setup pass:

- Creates `.deeppairing/` for session data.
- Adds `.deeppairing/` to `.gitignore` (only if `.gitignore` already exists).
- Installs the PostToolUse **checkpoint** hook (per-edit "present it first"
  nudge) into `.claude/settings.local.json`.

The **Stop**, **PreToolUse preflight**, and **Bash stance-allow** hooks are
NOT written to `settings.local.json` under the plugin — they're declared
natively in the plugin's `hooks/hooks.json` (see *Hooks* above). The daemon
detects plugin mode (via `CLAUDE_PLUGIN_ROOT` / its own bundled layout) and
deliberately skips writing those three, so they don't double-fire.

It does **not** touch `CLAUDE.md` — silently rewriting your repo-level
agent instructions from a backgrounded MCP server would surprise people.
For that, run:

```bash
node packages/mcp-server/dist/cli/init.js init
```

That appends a deepPairing protocol block to `CLAUDE.md` so the agent
follows the collaboration protocol even outside the plugin's skill
context. The plugin's `pairing-protocol` skill already covers most of the
same ground, so this is optional.

> **Running `init` *and* the plugin?** The hooks already ship with the plugin,
> so `init` is only needed for the `CLAUDE.md` block. A manual `init` runs in
> a plain terminal where it can't detect the plugin, so it *will*
> double-install the Stop, preflight, and stance-allow hooks into
> `settings.local.json` (the plugin declares them too). That's noisy, not
> harmful — run
> `node packages/mcp-server/dist/cli/init.js doctor --fix` to remove the redundant `settings.local.json`
> rows.

## What makes this different

deepPairing is pointed at *teaching you*, not replacing you. The agent
names the pattern at play (`concept`) on findings, options cards, and debriefs,
asks you to predict outcomes on high-stakes decisions, records every rejection
with its reason, and checks later proposals against them by words and a
short synonym list, not meaning: a matching `present_*` call is refused in
the project where you rejected it, and (with cross-project publishing on)
other projects get an advisory nudge. Every session compounds, so the NEXT
session in that project starts from what you've already decided.

## See also

- Main repo: https://github.com/mitchjablonski/deepPairing
- `deeppairing.md` in `packages/mcp-server/` — the full collaboration
  protocol the agent follows
