# deepPairing

deepPairing helps you steer a coding agent before it commits to an approach. Pick an option or reject the whole decision from your terminal. Open the Companion, a local review UI, to inspect evidence, comment on a specific passage and check how the agent revised its plan.

![An HTML autosave rollout plan in the Companion. The revised recovery check is highlighted beside the reviewer's question about when to pause expansion and the agent's reply.](docs/assets/html-review.png)

*Synthetic plan captured in the Companion from a source build of main.*

No account and no telemetry. Review data stays local by default. You can share an export, post a PR review, or [invite a reader to a standalone session](docs/remote-review.md).

## Get started

**Try the scripted sample demo.** It needs only Node. No AI agent or model runs.

```bash
git clone https://github.com/mitchjablonski/deepPairing
node deepPairing/claude-plugin/server/demo.mjs
```

**Install the Claude Code plugin.** Run these inside Claude Code.

```text
/plugin marketplace add https://github.com/mitchjablonski/deepPairing
/plugin install deeppairing@deeppairing
```

**Install the standalone CLI.** For Codex, Cursor, Copilot, OpenCode or another agent with a shell. It needs Node and no clone or build.

```bash
cd /path/to/your/project
npx -y deeppairing setup-agent --agent codex
```

Use `--agent codex|cursor|copilot|opencode|generic`, and add `--dry-run` to preview the change.

Requirements for each path are in the sections below and in [INSTALL.md](INSTALL.md).

## How a review works

Ask your agent to present a deepPairing decision card before it starts implementing. For example, *“Show me two ways to recover an unsaved draft after sign-in. What could another user see on a shared device?”*

**Decide in your terminal.** Once the agent presents an option card, run this from the project root in your own interactive terminal, outside Claude Code and CI. Use deepPairing v0.1.86 or later with the project's daemon running.

```bash
npx -y deeppairing decide
```

If several cards are open, select one first. Check the session and options. Pick a number or press `r` to reject the whole card. A rejection asks for your reason and a label to remember as a project stance. Press Enter at the label prompt to use the card title or context. Review the preview and type `decide` or `reject` to confirm. Use `q` at the option prompt to leave the decision open.

**Record a constraint before a proposal.** To tell the agent what to avoid in this project, save a stance with your reason. Once deepPairing has started in your project (or after `npx -y deeppairing init`), run this example from the project root if drafts must stay private on shared devices.

```bash
npx -y deeppairing stance add "restore drafts across accounts" -- "Only the original author should see an unsaved draft"
```

In Claude Code, use `/deeppairing:reject restore drafts across accounts -- Only the original author should see an unsaved draft` instead. Both commands save a project preference. They leave any open card undecided. Matching uses words and can miss a paraphrase.

**Review in the Companion.** Open the session link to compare options, inspect a diff or ask about a specific line. You can also decide there. The agent reads your feedback and can reply or revise. Check the revision and the closing debrief against your constraint. In this example, look for a test that switches accounts on the same device.

[See a structured decision with two selectable options.](docs/assets/decision-review.png)

### HTML page review

The Companion renders structured findings, plans, diffs, and decisions in its own UI. An agent can also present an HTML document, such as the rollout plan above, or an interactive prototype. These previews render their HTML, CSS, and Mermaid diagrams in a sandboxed frame with network access blocked. The preview's Run control starts the agent's scripts inside the frame. Web requests stay blocked, but running scripts can still make some kinds of outside connection, so only run previews you trust. Around the frame, the Companion adds a section **Outline**, a **Wants from you** prompt strip, block-level **what-changed** diffs across revisions, a filterable **Review queue** (with **Re-anchor** when edits orphan a comment), keyboard and touch shortcuts, and **End review** closeout for standalone sessions.

The screenshot shows an anchored question, the agent's reply, and the changed passage. Standalone CLI reply, revision, and `--wait-ms` feedback commands ship in the npm package.

## Good fit

- Engineers who let a coding agent write most of the code and want to own the decisions that are expensive to reverse, such as a global config singleton, a new queue or a schema change.
- Work where those decisions would otherwise surface in a long diff after code is already built on them.
- Projects where an idea you turned down tends to come back in a later session.

**Poor fit.** One-line fixes and throwaway scripts, where the review costs more than the change. Fully unattended runs where nobody will open the Companion. Teams that need a policy engine or security enforcement.

## Rejected approaches

When you reject an approach with a reason, deepPairing saves it as a stance for this project. Later presentations are checked against your stances with local word matching, and a match is refused with your reason quoted back. Choose **Allow this proposal once** to let that exact proposal through and keep the stance. **Retire this stance** deletes it after confirmation. To manage project stances from the terminal, use `/deeppairing:reject <what> -- <why>` in Claude Code or run `deeppairing stance add <what> -- <why>`, `deeppairing stance list`, `deeppairing stance retire <id>`, and `deeppairing stance seed --dry-run` (previews candidates from `CLAUDE.md`, `AGENTS.md`, and accepted ADRs without writing anything; skips one-word names such as `"Never use Redis"`, and plain-prose passwords without a key/value shape may still show) (project-local; use `deeppairing philosophy remove` for published cross-project advisories) with the [standalone CLI](#standalone-cli).

The check uses local word matching. A rephrased proposal can get through and an unrelated one can be caught. Standalone agents get stance checks when they present. Claude Code's default hook asks before a matching `Write`, `Edit` or `MultiEdit`. If the hook breaks, it lets the edit through. `bypassPermissions` skips the prompt and `dontAsk` refuses the call. A `-p` run with nobody to answer also refuses the call. `DEEPPAIRING_PREFLIGHT_MODE=strict-stop` denies a matching edit. A match that only appears while removing or replacing the approach ("remove X", "don't switch to X") asks in every mode, and a presentation like that is admitted with a note instead of refused. The stance check leaves `Bash` and notebook edits unchecked. You can give a stance other names (aliases) in the companion or with `deeppairing stance alias`; an alias match asks and never refuses, and the agent can only suggest aliases (either via `record_stance` or as opt-in chips at reject time). A separate narrow Bash hook asks before a stance allowance command. It also asks before `stance retire` and `stance alias`. These cooperative checks provide no security boundary.

The plugin's hooks also ask before writes to migrations, CI config, infrastructure and secret files (`.env`) without approved recent coverage, and before agent edits to deepPairing's state files. `DEEPPAIRING_GUARDRAIL_BACKSTOP=off` switches off the guarded-file backstop while state-file protection stays active. The Companion shows the reason when Claude Code's dialog omits it. [Your taste compounds](docs/features.md#your-taste-compounds), [preflight modes](docs/preflight-modes.md), and [what the hooks do](SECURITY.md#hooks-what-the-plugin-runs-on-your-machine) cover the rules and limits. [SECURITY.md](SECURITY.md) covers the threat model.

## What you get

- **Inline review.** Plans tick off as the work lands. You can comment on a region of a diagram.
- **Skeleton plans.** `/deeppairing:skeleton` plans work as `SKEL`-fenced stubs plus a Mermaid architecture diagram, `/deeppairing:skeleton-fill` gates edits to each approved fence, and `pr-description` exports include the step table, diagram, and exterior-drift check.
- **Quiet delegation.** `/deeppairing:delegate` briefs you only when there is a real fork or escalated risk, and summarizes what landed with one closing debrief.
- **A record.** A project-wide view of what was chosen and why, plus session replay.
- **Sharing.** Export a session as a self-contained HTML page (`default-src 'none'` CSP, host-path scrubbing, diffs by default within page caps, and possible-secret warnings before shipping) from the Companion menu, `/deeppairing:share`, or `deeppairing export html`. To leave code out, untick **Include code in the page**, pass `includeCode: false` to `/deeppairing:share`, or pass `--redact-code`. Exporting is something you choose to do.
- **PR review.** `/deeppairing:review-pr <N>` brings a colleague's GitHub PR into the Companion: one orientation page first, then the diff and findings. Your verdict stays local until you run `/deeppairing:post-pr`, which posts it to GitHub.
- **Cross-project stances.** Off until you turn on cross-project publishing. Stances from other projects only nudge and never block. See the caveats in the [feature tour](docs/features.md).
- **VS Code preview.** The browser Companion is the primary UI. A VS Code view is an experimental preview with Mermaid diagram rendering for HTML pages/plans; trusted local desktop workspaces can write from it while remote workspaces are read-only. [#767](https://github.com/mitchjablonski/deepPairing/issues/767) records the tested remote environments.

The [feature tour](docs/features.md) has screenshots, and the FAQ explains [how this compares to plan mode and similar tools](docs/faq.md#how-is-this-different-from-plan-mode).

## Claude Code plugin

You need Claude Code and Node on your `PATH`. Node 22 or 24 is recommended. Node 20.11+ still works and is deprecated, per the [Node.js support policy](INSTALL.md#nodejs-support-policy). The plugin ships a prebuilt server, so you need no clone, pnpm or build.

1. **Start Claude Code in your project.** On its first start, the local daemon opens the Companion in your browser on a per-project port in `3847-3974`, recorded in `.deeppairing/daemon.json`. Later restarts stay quiet by default (`DEEPPAIRING_AUTO_OPEN=first`). Run `deeppairing url --open` (or `deeppairing port`) or `/deeppairing:start` anytime to find or open the URL.
2. **Ask for real work,** for example *"Analyze the auth module and propose options."* The Companion shows *Waiting for Claude* until Claude presents something.
3. **Review in the Companion.**
4. **Claude reads your feedback with `check_feedback`.** If Claude hasn't responded, tell it to *"check feedback"*.

If something is stuck, run `/deeppairing:doctor` (or `deeppairing doctor`) — it checks daemon, hook, ledger, clock, and standalone end-marker health — and see [docs/troubleshooting.md](docs/troubleshooting.md).

The Companion names each Claude Code session after the session's own name: the name you give it with `/rename` (or its agent name), otherwise the title Claude Code generates. The wrapper scans a bounded window of the local session transcript (its start and end, then newly appended lines). It may JSON-parse lines that look like name records, but keeps only those name fields, and it refreshes the label when the session is renamed. The name stays in the local daemon's memory and doesn't count as agent activity. To override it, for example from a harness, set `DEEPPAIRING_SESSION_LABEL` in the wrapper environment. An explicit label always takes precedence over a derived name. It accepts up to 80 characters after whitespace normalization, and control and bidirectional-formatting characters are removed. The latest wrapper registration for the session determines its label. Supply the same label when launching a fresh wrapper. Standalone CLI reviews use their existing labels.

## Standalone CLI

Other agents drive the same review loop through the `deeppairing` CLI with no MCP setup. `deeppairing guide` prints the protocol, so the instructions always match the version you run. Connecting and authenticating each agent stays with that agent and your setup of it.

**Install.** The CLI is on npm. Run it with `npx -y deeppairing guide`. It needs Node 20.11 or later, and Node 22 or 24 is recommended. To pin a version in your project, run `npm i -D --save-exact deeppairing`, then call it with `npx --no-install deeppairing guide`. Below, `deeppairing` stands for `npx -y deeppairing`, or `npx --no-install deeppairing` for that pinned local install.

To build from source instead, use a clone with pnpm 10.33.0 and Node 22.13+ within the 22 line, 24+, or the deprecated 20.x line from 20.19.0. [INSTALL.md](INSTALL.md) lists the exact source floor. Run the CLI as `node <clone>/packages/mcp-server/dist/cli/init.js <command>`. `dist/standalone.js` is the MCP server entry.

**Point your agent at the guide.** Run this in your project.

```bash
deeppairing setup-agent --agent codex      # or cursor, copilot, opencode, generic; --dry-run to preview, --track-latest to unpin
```

It adds a short marked block telling the agent to run `deeppairing guide` at the start of a task. The block goes in `AGENTS.md` for Codex, OpenCode, and `generic`, `.cursor/rules/deeppairing.mdc` for Cursor, and `.github/copilot-instructions.md` for Copilot. Reruns replace the block in place, an existing file is backed up first, and nothing outside the block changes. It writes at the root of the Git repository you run it in, or the worktree root in a linked worktree, and prints the absolute path it wrote. For a published npm install, both the written block and the printed guide pin the CLI version you ran (`npx -y -p @deeppairing/mcp-server@<version> deeppairing guide`) so mid-task releases cannot shift the contract underneath it; pass `--track-latest` to resolve npm `latest` at each fresh `guide` entry (each rendered `guide` run still prints version-pinned commands for that task), or re-run `setup-agent` from a newer CLI version to upgrade the pin. `deeppairing doctor` notes any pinned block older than the running CLI as informational. To use a project-local `npm install -D --save-exact deeppairing` binary, change the command in the block to `npx --no-install deeppairing guide`. For a source build, the block contains an absolute path to your clone, so keep that file out of commits.

The optional [deepPairing skill](skills/deeppairing/SKILL.md) also points the agent to the guide. It runs `npx -y deeppairing guide`. A project that installed `deeppairing` locally can run its pinned CLI with `npx --no-install deeppairing guide` instead. For a source build, `setup-agent` records the absolute path to `dist/cli/init.js`.

**The loop from the CLI.** `deeppairing open` prints a session ID and the Companion URL, and a later process continues with `deeppairing resume <id>`. The agent presents with `deeppairing present options`, which takes a JSON file of 2 to 4 options, or `deeppairing present page`, which takes a watched HTML path inside the project or an inline file. It reads your answers with `deeppairing read-decision` and `deeppairing read-page-feedback`, and finishes when you click **End review** in the Companion. A presentation that matches a rejected approach is refused with `rejected_approach_blocked` and your reason.

**Edit prompts are Claude Code only.** The prompt before a matching `Write` or `Edit` comes from a Claude Code hook. Standalone agents get rejected approaches checked when they present.

## Try the sample demo (no build)

The demo plays a scripted sample on synthetic content, including a reworded proposal that the check refuses because it shares key terms with a rejected approach. No AI agent or model runs, and it needs only Node.

```bash
# From a download of this repo (git clone or a ZIP)
node claude-plugin/server/demo.mjs

# From an installed plugin
find ~/.claude/plugins -name demo.mjs -path '*deeppairing*'
node "<that path>"
```

**Press Enter or Ctrl+C to end it.** It runs in a temporary sandbox that is deleted when it ends. It doesn't touch your projects, their daemons or your cross-project ledger. See [sandbox details](INSTALL.md#the-sample-demo-sandbox).

## More

[FAQ](docs/faq.md) · [Architecture](docs/architecture.md) · [Contributing](CONTRIBUTING.md)

## Status

Pre-1.0. See the [latest release](https://github.com/mitchjablonski/deepPairing/releases/latest). Install the plugin from this repo, or the CLI from npm. The standalone CLI was verified with live acceptance by a Gemini agent, plus public npm and hosted browser checks ([#681](https://github.com/mitchjablonski/deepPairing/issues/681#issuecomment-7503188466)).

## License

[MIT](LICENSE)
