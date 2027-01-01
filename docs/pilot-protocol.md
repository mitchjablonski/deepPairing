# Decision-level pairing pilot (proposed)

Status: **preparation only; not approved to recruit or collect data**.
Tracks [#434](https://github.com/mitchjablonski/deepPairing/issues/434).
Merging this document does not approve the study or close that issue.

## Question and scope

Does deepPairing help engineers retain ownership of consequential decisions
without adding more review work than it removes? This is a small formative
pilot, not a product-market-fit test or a causal productivity experiment.

Recruit 5-8 adult engineers outside the project's building/review-agent loop
who already use a supported coding agent on established codebases and expect
at least two relevant follow-up tasks in the next fortnight. Recruitment is by
direct, individual asks in the maintainer's personal network; there is no
public post. Suitable tasks include refactors, migrations, and unfamiliar-code
comprehension. Participants must
have permission to use the tool on the chosen project; synthetic or personal
projects are acceptable and recorded as such. Do not solicit employer code.

The pilot covers agents supported by the approved release. Use Claude Code
through the plugin and Codex, Cursor, GitHub Copilot, OpenCode or another shell-capable agent
through the standalone command-line mode. Both paths use the local browser
companion. No VS Code parity, pricing/incentives experiment, new integration,
or telemetry work is part of this pilot.

### Frozen version

Follow the [enrollment decision on #434](https://github.com/mitchjablonski/deepPairing/issues/434#issuecomment-7720296282).
Before the first participant enrolls, Mitch confirms the then-current
release against the approval record. Record its tag, full commit and exact
versions of `deeppairing`, `@deeppairing/mcp-server` and `@deeppairing/shared`.
If the current release differs from the one reviewed for approval, pause
and reconcile the change with Mitch before enrollment. Hold the same
release across the cohort. A later release does not move that pin.

Below, `<version>` means the approved npm version without the tag's leading
`v`. For example, [v0.1.92](https://github.com/mitchjablonski/deepPairing/releases/tag/v0.1.92)
uses `0.1.92` at commit `5b63f3a166fe3e58bf37a2f02880aa695fd1d120`.
That release illustrates the checks. The pilot version remains undecided
until the approval and enrollment checks are complete.

### Install paths

Recheck both install paths against the selected release before use. Record
which one each participant used.

- **Claude Code plugin.** The two commands in the README's
  [Get started section](../README.md#get-started): `/plugin marketplace add
  https://github.com/mitchjablonski/deepPairing`, then
  `/plugin install deeppairing@deeppairing`. The marketplace installs from the
  repository's default branch. Use the active installation's local records
  to establish the installed plugin version and source commit. Note that
  `claude-plugin/.claude-plugin/plugin.json` carries the product version,
  whereas `.claude-plugin/marketplace.json`'s `metadata.version` is not the
  release version, and no file inside the plugin tree records the release
  commit SHA. If the commit
  is missing or uncertain, mark it unverifiable and pause. Neither a matching
  label nor the current branch or tag proves which revision was installed.
  Record any difference from the tag commit and apply the stopping rules.
- **Standalone, for other agents.** From the project's working tree, run
  `npx -y deeppairing@<version> setup-agent --agent <name>`, replacing both
  placeholders before running. The agent name is
  `codex`, `cursor`, `copilot`, `opencode` or `generic`. Use `--dry-run`
  to preview the target and change without editing the instruction file.
  The command adds a short marked block
  to the agent's instruction file. The block tells the agent to run the
  deepPairing guide at the start of each task.

For a published install with [#864](https://github.com/mitchjablonski/deepPairing/pull/864),
`setup-agent` pins the guide command by default. The guide also pins the
CLI invocation for that task. Omit `--track-latest` from both commands.
Check the actual instruction block and the guide the agent used. The block
should invoke `npx -y -p @deeppairing/mcp-server@<version> deeppairing guide`.
The guide header and the package version in its example invocation should
both match the approved release. An older block or an unpinned skill can
still resolve a different version. Pause if the agent used a different or
unverifiable launcher. Follow the stopping rules for any version break.

On both paths, verify the running daemon separately at first activation and
again during use, for example at the end interview. Keep this check local.
Never copy the discovery file, which can contain a token, or the response
into a study record.

1. Read only `port` from `.deeppairing/daemon.json` at the daemon's project
   root. For a linked Git worktree, look in the main checkout even if
   the active worktree also has a `.deeppairing/` directory.
2. Request `http://127.0.0.1:<port>/api/daemon-info` locally. This needs
   no token and changes nothing.
3. Confirm that the returned `version` matches the approved version and
   `projectRoot` matches the intended project (the main checkout for a linked
   Git worktree).

This check proves the daemon's version only. A newer launcher normally
restarts an older daemon, but it can adopt the running one if it cannot
re-confirm the daemon's identity, so a matching daemon does not prove the
launcher's version. Record only the version identifiers and match results.
A separate `npx` run cannot establish what the agent used.

If any version differs from the approved release, record the mismatch.
If the check cannot run or the project root differs, the version is
unverifiable. In either case, pause and agree a version hold or a documented
deviation before any further outreach or enrollment.

For every participant, record the agent, the agent's own version, the install
path, and the deepPairing version and source commit. Other install methods,
such as `deeppairing init` or a hand-written MCP configuration, are outside
the tested paths; record any use as a deviation.

The gate matches lexically. On the Claude Code path, a matching direct edit
asks the user for approval, and cross-project matches are advisory. These are
workflow expectations, not a claim that the tool enforces project policy.

### What differs outside Claude Code

Check these differences against the selected release. Record expected
differences per participant separately from protocol deviations.

- **Hooks and the edit gate.** The PreToolUse prompt before a matching direct
  edit, the Stop hook and the checkpoint hook are Claude Code hooks. Other
  agents get none of them, so their direct file edits are never checked
  against past rejections.
- **Rejection memory.** For standalone agents, the same lexical matcher checks
  what they present through deepPairing, including saves of a watched page. A
  match is refused with the human's reason quoted back. Outside those
  presentations, past rejections are advisory only.
- **Reading feedback.** `check_feedback` is an MCP tool on the Claude Code
  path. Standalone agents read answers with `deeppairing read-decision` and
  `deeppairing read-page-feedback`, repeating `--wait-ms` waits of at most 30
  seconds each. A timeout is not approval. A passive feedback read does
  not acknowledge a comment. For activation, look for the agent's answer
  or an accurate readback of the feedback on either path.
- **Review surfaces.** Standalone agents can present option cards and HTML
  pages, revise pages and reply to comments in the same companion. The other
  artifact types, such as findings, plans, specs and changesets, are only
  available through the Claude Code MCP tools.
- **Slash commands and stances.** `/deeppairing:share`, `/deeppairing:post-pr`
  and `/deeppairing:reject` come from the Claude Code plugin. On any path, a
  participant can record a stance from a terminal with
  `npx -y -p @deeppairing/mcp-server@<version> deeppairing stance add <what> -- <why>`
  (omitting `--track-latest`). Neither install path puts a bare `deeppairing`
  binary on `PATH`. It adds to the same project-local
  list the gate reads, and needs the project's `.deeppairing/` to exist.
- **Daemon lifetime.** Some agent harnesses end background processes when a
  shell call returns. The guide tells such agents to run `deeppairing serve`
  as a background holder. Record a dropped companion link from this cause as
  a support event.

## Approval gate (must be completed before outreach)

Mitch approves the following in a dated decision recorded on #434; private
details remain outside GitHub.

Already decided on #434: the maintainer (Mitch) is both the facilitator and
the data custodian. Recruitment is direct asks in his personal network,
targeting 5-8 engineers, with no public post. The supported agents above are
in scope. The enrollment and participant windows, observation default,
thresholds and decision order below are unchanged. Still to approve:

- Eligible audience, the recruitment message, the exact participant count,
  and calendar start/end dates.
- This protocol's commit, the proposed release to freeze, the plugin source commit
  to accept, how the standalone version is held during windows, metrics, and
  thresholds below. Thresholds are frozen at approval; do not tune them after
  seeing participant data.
- Plain-language consent text, minimal-data collection method, restricted
  storage location/access list, deletion date, and contact/withdrawal method.
- Whether any live observation is allowed; default is participant-written
  sanitized notes, no screen/audio recording, logs, transcripts, or exports.

Although #434 permits opt-in local exports, this protocol deliberately uses a
stricter default: the study does not request or collect local exports. Any
change requires an approved protocol amendment and specific participant
consent before collection.

Until every item is approved, agents may prepare documents and review them
but must not contact participants, collect responses, or schedule outreach.
Actual recruitment is conducted by the maintainer (Mitch), as facilitator.
No agent contacts participants unless he separately authorizes a specific
agent-mediated action.

## Procedure and stopping rules

1. Freeze the protocol and product version before the first participant.
   The cohort has a 14-calendar-day enrollment window, then enrollment stops.
   Each enrolled participant has 14 calendar days from their first session.
   If fewer than five enroll, report recruitment failure/inconclusive; do not
   extend or substitute internal agents for participants.
2. Obtain consent and assign a random participant code. Before showing the
   demo, record their normal chat/plan workflow, a recent comparable task,
   and its decision/review difficulties. Mark recollections as self-report;
   no matched or randomized control is implied. Record the agent, its
   version and the install path, and take the standalone footprint inventory
   described under consent and data handling.
3. Invite one real task. Start the activation clock when installation begins
   (the plugin commands, or the `npx` setup command);
   stop at the first artifact reviewed with feedback answered or acknowledged
   by the agent. Record elapsed time, estimated hands-on time, dependency
   waits, errors, and assistance separately. Seeded demos do not activate.
   Assistance is allowed and recorded; assisted completion is not unassisted.
4. After that session, use is optional. Do not assign return tasks or send
   usage reminders. At a single pre-agreed end-of-window interview, ask what
   opportunities arose, whether they chose the tool again, and when they
   reverted to ordinary chat/plan mode. Missing responses remain missing.
5. Summarize within seven days of the last window ending. No automatic
   extension or recurring monitoring. At most one neutral scheduling message
   may arrange the agreed interview; it must not ask the participant to use
   the product again.

A participant can stop at any time. Pause the study immediately for suspected
data exposure, unintended code changes, or a material consent deviation;
notify Mitch privately and resume only after explicit approval. Support
blockers that prevent evaluation are recorded, not silently excluded. If a
security/correctness fix requires an upgrade, safety takes priority: record
the version break and report the affected results separately. Do not pool
different materially changed experiences to meet thresholds.

## Measurements and evidence labels

Use the [blank templates](pilot-templates.md). There is no background data
collection. Do not treat existing local approval-rate or review-latency
counters as proof of usefulness, active reading time, or voluntary retention.

| Measure | Definition |
| --- | --- |
| Activation | One real artifact reviewed and feedback acknowledged/answered in the initial session; record failures and assistance. |
| Voluntary repeat | Participant chose deepPairing on a distinct task on a later day without a usage request/reminder; reopening the demo or resuming the initial task does not count. |
| Opportunity | Number of naturally occurring suitable later tasks, including those done without the tool. Zero and unknown are separate values. |
| Decision value | Specific choice/correction/comprehension outcome with a sanitized description of what changed; generic satisfaction or approval counts do not qualify. |
| Burden | Reading/review minutes, interruptions and support events per task, plus an end-of-window 1-5 ceremony rating (1 negligible, 3 tolerable, 5 outweighs benefit). Separate observed timing from estimates. |
| Alternatives/friction | When/why the participant used ordinary chat/plan mode instead; confusing or unused surfaces, repeated setup, and unresolved feedback. |

Tag every entry **observed**, **participant-reported**, or **inferred**.
Observed means the approved facilitator directly witnessed the event;
participant-written notes and recall remain participant-reported. An inferred
claim cannot satisfy a decision-value threshold. Even an observed correction
does not establish that rework would otherwise have occurred. Record avoided
rework/time as participant estimates, never as measured causal savings.

The value measure is **perceived decision value**, not independently
established or causal value. A qualifying event must name a concrete before
and after: the decision, correction, or comprehension gap before using the
tool, and the specific choice, changed/corrected understanding, or next step
afterward. Generic usefulness, satisfaction, approval, or an unspecified
claim of saved time does not qualify. Two human scorers independently code
each sanitized event as qualifies / does not qualify / insufficient detail
using this rubric. The maintainer is scorer A. Scorer B is a second human who
sees only the sanitized event text needed for coding, and only if the
participant's consent covers that minimum access. No agent scores events. If
no second human scorer is available, the decision-value coding is
inconclusive, and so is the gate outcome. Otherwise, report raw agreement and disagreements, with disagreements
resolved conservatively as not qualifying unless both scorers agree it
qualifies. With observation off (the default), events are participant-reported
perceptions. Report an event as observed only when the approved facilitator
directly witnessed it; do not imply observed value when it was not observed.
For gates, count each participant at most once, even if they report multiple
qualifying events.

## Predeclared interpretation (requires approval)

Let **N** be the fixed total enrolled cohort count, frozen when enrollment
closes. All four numerical gates below use this same N, never a smaller
respondent or survivor denominator. Non-response and abandonment without a
withdrawal stay in N and do not count as successes. Never invent zero-minute
times for missing observations; report counts with denominators.

Let **O** count participants known to have at least one suitable follow-up
task. A confirmed zero-opportunity participant is not in O; unknown opportunity
is also not in O but is reported separately. Both remain in N and neither
counts as a repeat success. This deliberately measures adoption in the selected
audience, not only willingness to return among those who found an opportunity.

An interpretable cohort needs N >= 5, **O >= max(5, ceil(0.60 x N))**, and
completed end interviews for at least five members of O. Otherwise the result
is **inconclusive**, regardless of favorable anecdotes. This coverage minimum
makes the N-wide repeat gate attainable. Also report repeat count/O as a
secondary descriptive measure; it cannot replace the N-wide gate.

**Any data withdrawal makes the gate outcome inconclusive.** Delete/exclude
that person's observations as promised; do not shrink N and rerun gates on
the survivors. Remaining consented qualitative findings may still inform a
future study. Retain/disclose only consent-permitted anonymous cohort counts;
if even those counts cannot be retained or safely disclosed, report them as
unavailable and do not evaluate gates. Withdrawal is not a product failure.

Thresholds (frozen at approval; formulas use the fixed enrolled N):

- At least ceil(0.70 x N) activate; report how many do so unassisted and within
  20 elapsed minutes. The time target is diagnostic, not an exclusion rule.
- At least ceil(0.60 x N) voluntarily return on a distinct later-day task.
- At least ceil(0.50 x N) describe a concrete decision-value event, separating
  observed and participant-reported successes in the report.
- At least ceil(0.60 x N) complete the burden question and rate ceremony 1 or
  2. Missing answers do not satisfy this gate.
- No unresolved safety/privacy incident.

Apply this decision order after checking interpretability:

1. **Inconclusive** if any participant withdraws data, coverage/interview
   minimums are unmet, no second human scorer was available, a material version/protocol break prevents comparison,
   or evidence conflicts without a coherent interpretation. Do not proceed to
   another outcome or recompute N in these cases.
2. **Go** if every numerical gate passes and there is no unresolved
   safety/privacy incident. Go means continue a larger validation phase, not
   claim PMF.
3. **Pivot/stop** if interpretable results show participants with at least one
   qualifying perceived decision-value event below `ceil(0.30 x N)`, or at
   least `ceil(0.50 x N)` participants rate ceremony burden 4 or 5. Report
   counterexamples rather than adding features by default.
4. **Narrow** if the result is interpretable, Go and Pivot/stop do not apply,
   and at least three participants report a qualifying decision-value event in
   the same task category that was predeclared at approval. Test only that
   specific workflow hypothesis next.
5. **Pivot/stop** for any other interpretable result that does not meet Go or
   Narrow. Do not relabel an outcome after seeing subgroups. The task-category
   list and thresholds are frozen at approval; exploratory categories cannot
   establish Narrow.

Synthetic boundary examples (not pilot results): with N=5, the Pivot value
line is 2 participants, so 1 participant with a qualifying event triggers
Pivot/stop and 2 do not; three 4-5 burden ratings trigger Pivot/stop. With
exactly two participants with qualifying events, no burden trigger, and fewer
than three in one predeclared category, the fallback is Pivot/stop. Three
participants with qualifying events in one predeclared category and no burden
trigger yield Narrow if at least one other Go gate fails; if all Go gates pass,
Go takes precedence. A withdrawal yields Inconclusive before any of these
checks.
Go still requires every original gate. Do not retrospectively change a gate
or remove a dropout to obtain a Go. Exploratory subgroups must be labeled
exploratory and cannot count as proof.

Per-agent results are exploratory descriptive data only. Every gate and the
decision order stay N-wide across all agents. An agent is never a gate, a
Narrow category or a reason to change N. Report capability differences by
agent as context, not as failures. Suppress or combine any agent group small
enough to identify a participant.

Protocol dry-run examples (synthetic, not pilot results): N=5, O=5 requires
3 repeaters; N=10, O=5 is inconclusive before checking gates; N=10, O=6 can
satisfy the repeat gate with 6 repeaters. With any withdrawal, none of those
cohorts receives a Go by recomputing N. Unknown/missing responses are never
imputed as successful activation, return, value, or low burden.

## Consent and data handling

Before consent, explain purpose, duration, voluntary participation, requested
fields, storage/access, deletion/withdrawal dates, and the limited reporting
plan, including whether anonymous enrollment/withdrawal counts may be retained
after individual records are deleted. Participation is not a condition of
product support. Obtain separate
opt-in for any observation; declining it is not a disqualifier. Do not record
screens/audio or ask for raw source, paths, secrets, prompts, transcripts,
session exports, repository URLs, or employer/customer names.

Use sanitized task categories and participant codes in working notes. Store
contact/consent records separately from observations in approved restricted
storage, not the repository, GitHub, Agora, or agent prompts. Default access:
the maintainer (Mitch) only, as facilitator and custodian. The second human
scorer sees only the sanitized event text needed for coding, under consent.
No agent receives participant records in any form, and there is no exception.
Agents may receive only non-identifying aggregates that Mitch has approved. Consent must explain that ordinary use of their coding
agent still sends content to that agent's model provider; local deepPairing
storage is not a promise that agent input never leaves the machine.

Explain the local deepPairing files listed in the
[Local file inventory](#local-file-inventory) below. In particular,
`.deeppairing/preflight-blocks.json`, `.deeppairing/preflight-residual.json`,
`.deeppairing/preferences.json`, `.deeppairing/ledger-mirror-pending.json`,
`.deeppairing/feature-overrides.json`, `.deeppairing/prompts/`, and
`.deeppairing/sessions/*` can hold text the participant typed (for example,
the participant's stance, typed rejection reasons, a copy of a refused proposal
including code, queued ledger text, renamed feature titles, saved prompts, and
review comments). These files stay
on the participant's machine unless they choose to send or export them; the
pilot does not collect them. Also disclose that `/deeppairing:share` creates a
self-contained HTML page that includes code diffs by default, and
`/deeppairing:post-pr` posts a GitHub review using the participant's own GitHub
identity. During the pilot, participants should not use either on employer
code unless that is already their normal, permitted practice. For an HTML
export, explicitly ask `/deeppairing:share` to omit code so its `export_session`
call uses `format: "html"` and `includeCode: false` (without `format: "html"`,
`export_session` returns Markdown inline and writes no file). The marketplace workflow does not require a
separately installed `dp export html` CLI. This omits code diffs, not all
potentially identifying narrative or metadata: still inspect the generated
page before sharing. The study's no-export default remains unchanged; creating
or collecting an export for the study needs the approved amendment and specific
consent described above. Never use employer/customer code without permission.
The same rules apply to the CLI's `export` and `post-pr-review` commands on
the standalone path.

### Local file inventory

Verify this table against the selected release before finalizing consent. For
linked worktrees, inventory and snapshot both the active worktree and the main
checkout before setup, and apply the same cleanup rules in each affected
location. Keep paths private.

| Path | Install path | When written | Holds participant's words | Cleanup |
| --- | --- | --- | --- | --- |
| `.deeppairing/sessions/*` | Both | Session records, artifacts, decisions, comments, and per-session metrics | **Yes** (comments, verdicts, decision text, review notes) | Delete only pilot session directories after writers stop. |
| `.deeppairing/daemon.json` | Both | While the local daemon runs (port, PID, and inline `authToken` on POSIX-mode / Windows filesystems) | No | Removed on clean daemon stop; delete only if left by a pilot-owned daemon. |
| `.deeppairing/daemon.log` | Both | Daemon startup and runtime logs | No | Remove only pilot-owned log entries (or delete if pilot-created). |
| `.deeppairing/server.log` | Plugin | MCP server wrapper logs | No | Remove only pilot-owned log entries (or delete if pilot-created). |
| `.deeppairing/metrics.json` | Both | Local activity counters (written when counted events occur) | No | Delete only if pilot-created; otherwise preserve. |
| `.deeppairing/preferences.json` | Both | When a rejection, stance, or approved pattern is recorded | **Yes** (stance concepts, reasons, aliases) | Remove only pilot-added rows; restore changed rows from snapshot; delete only if pilot-created and empty. |
| `.deeppairing/preflight-blocks.json` | Both | When a stance/preflight block fires | **Yes** (the participant's stance and typed reason, plus a copy of the refused proposal, which can include code) | Remove only pilot-added entries; restore from snapshot or delete if pilot-created and empty. |
| `.deeppairing/preflight-residual.json` | Both | When the participant manually rejects an artifact the lexical gate admitted with zero token overlap | **Yes** (concept and **the reason the participant typed**) | Remove only pilot-added entries; restore from snapshot or delete if pilot-created and empty. |
| `.deeppairing/feature-overrides.json` | Both | When the participant renames or regroups a feature in the companion UI | **Yes** (participant-typed feature titles) | Remove only pilot-added overrides; restore from snapshot or delete if pilot-created and empty. |
| `.deeppairing/ledger-mirror-pending.json` | Both | When a cross-project Philosophy Ledger write fails or contends and is queued for retry | **Yes** (queued stance/rejection text) | Remove only pilot-queued entries; restore from snapshot or delete if pilot-created and empty. |
| `.deeppairing/prompts/` | Both | When the participant saves a prompt from the companion UI (`*.md`) | **Yes** (saved prompt/decision text) | Delete only pilot-created prompt files; remove directory only if pilot-created and empty. |
| `.deeppairing/exports/` | Both | When HTML exports are generated (`/deeppairing:share` or CLI `export`) | **Yes** (narrative, metadata, and code diffs unless `includeCode: false`) | Delete only pilot-created HTML files; preserve unrelated exports and the directory if pre-existing. |
| `.deeppairing/hooks/` | Both (`checkpoint.mjs` on plugin; all four hooks on standalone only if `.claude/` exists) | Daemon/plugin hook installation | No | Delete only pilot-added hook scripts; restore replaced scripts from snapshot. |
| `.deeppairing/hooks-state.json` | Both (when hooks run) | Hook execution state | No | Restore from snapshot if pre-existing, or delete if pilot-created. |
| `.deeppairing/checkpoint-reminders/` | Both (when checkpoint hook runs) | Per-session/file checkpoint reminder stamps | No | Delete only pilot session subdirectories; remove directory only if pilot-created and empty. |
| `.deeppairing/last-code-change.json` | Plugin | Compatibility timestamp written only when a single-file code-change card (`present_code_change`) is presented (not `present_changeset`) | No | Restore from snapshot if pre-existing and updated, or delete if pilot-created. |
| `.deeppairing/skeleton-scopes/` | Plugin | While a skeleton plan (`present_plan` with `skelId` steps) is progressed via `update_plan_progress` | Plan title and declared repo-relative file paths | Delete only pilot plan scope files; remove directory only if pilot-created and empty. |
| `.deeppairing/daemon-start.lock`, `.deeppairing/daemon-publish.lock` (and transient `*.lock`) | Both | Temporarily during daemon startup/publish or locked writes | No (PID/host/timestamps only) | Normally removed automatically; clear dead pilot-owned locks with `doctor --fix` (never delete `.review-post.lock` blindly). |
| `~/.deeppairing/philosophy/v1.json` | Both | Cross-project Philosophy Ledger | **Yes** (promoted stances/reasons) | Surgically remove only pilot-created entries; never delete the pre-existing file. |
| `~/.deeppairing/projects.json` | Both | Local project registry | Project path/name metadata | Surgically remove only the pilot's project entry; never delete the pre-existing file. |
| `~/.deeppairing/auto-open/state.json` | Both | First auto-open record per project (unless `DEEPPAIRING_NO_OPEN=1`) | Project path/timestamp metadata | Surgically remove only the pilot's entry (or leave at participant's choice); never delete pre-existing global files. |
| Non-POSIX token sidecar (`$XDG_RUNTIME_DIR/deeppairing/<hash>.json` or `<tmpdir>/deeppairing/<hash>.json`) | Both (non-POSIX mounts only) | Daemon auth token when filesystem ignores POSIX mode bits | No | Delete only if left by a pilot-owned daemon. |

**Files not created by a pilot session:** `.deeppairing/team.json` is
read-only if already present (created manually or via `deeppairing team init`,
outside the tested pilot install paths), and `.deeppairing/seed-skips.json` is
read-only opaque SHA-256 skip hashes (no writer exists in the product).

**General rule for anything unlisted:** if `.deeppairing/` did not exist before
the pilot, the participant may delete the entire `.deeppairing/` folder once all
pilot writers have stopped. If `.deeppairing/` already existed, compare it
against the pre-pilot snapshot and remove or restore only what the pilot added
or changed.

Path-specific behavior outside `.deeppairing/`:

On the plugin path, daemon startup creates `.deeppairing/` if absent, writes
the files marked *Plugin* or *Both* in the
[Local file inventory](#local-file-inventory), and appends a `.deeppairing/`
line to an existing `.gitignore`. It never creates a `.gitignore`. It adds or
replaces the `checkpoint.mjs` row under `PostToolUse` in
`.claude/settings.local.json`, creating `.claude/` and the file if needed, and
takes no backup of that settings file. The plugin supplies its other hooks
itself, so this daemon writes no other hook script. The plugin wrapper also
checks and installs the checkpoint hook after registering with a daemon, even
one already running. In a linked worktree this can change the active worktree
while the daemon uses the main checkout.

The standalone path also writes local files.

- `setup-agent` edits one instruction file at the active Git worktree root.
  Outside a repository or if Git cannot resolve the root, it can fall back
  to the current directory. Confirm the actual target before making changes.
  The file is `AGENTS.md` for `codex`, `opencode` and `generic`,
  `.cursor/rules/deeppairing.mdc` for `cursor`, and
  `.github/copilot-instructions.md` for `copilot`. It may create the
  `.cursor/rules/` or `.github/` directory.
- It changes only the text between `<!-- deeppairing:start -->` and
  `<!-- deeppairing:end -->`, or appends that block. A Cursor rule without
  frontmatter also gets a short header. Before changing an existing file, it
  copies it to `<file>.deeppairing-backup-<timestamp>` beside it (an up-to-date
  rerun leaves the file unchanged and creates no backup). It writes through a
  temporary `<file>.deeppairing-tmp-<pid>-<random>` file, which a failed write
  removes.
- `setup-agent` writes no MCP configuration, such as `.codex/config.toml` or
  `.cursor/mcp.json`, and nothing under the home directory. A Codex
  `AGENTS.override.md` hides `AGENTS.md`; the command warns but does not edit
  it.
- The first standalone review command starts a local daemon for the project.
  The project is the directory the agent runs commands from; a linked Git
  worktree maps to its main checkout. The daemon creates `.deeppairing/` if
  absent, writes the files marked *Both* in the
  [Local file inventory](#local-file-inventory), and appends a `.deeppairing/`
  line to an existing `.gitignore`. It never creates a `.gitignore`.
- If the project already has a `.claude/` directory, the standalone daemon
  also installs Claude Code hooks. It writes `stop.mjs`, `checkpoint.mjs`,
  `preflight.mjs` and `stance-allow-ask.sh` under `.deeppairing/hooks/`, and
  adds matching rows to `.claude/settings.local.json`. It takes no backup of
  that settings file. Without `.claude/`, it skips this step.
- `doctor --fix` (run via
  `npx -y -p @deeppairing/mcp-server@<version> deeppairing doctor --fix` on the
  standalone path, or `node "<installed>/claude-plugin/server/doctor.mjs" --fix`
  on the plugin path) can also change files, for example the
  `.gitignore` line, `daemon.json` or hook settings. Record any use as a
  support event.
- `npx` keeps the downloaded packages in npm's own cache. That cache belongs
  to npm, not deepPairing, so the pilot does not clean it.

Before the pilot, record whether `.deeppairing/` and each applicable path in
the [Local file inventory](#local-file-inventory) already existed, plus
whether the plugin is already installed and its relevant preferences. On the
plugin path, also record whether the `.gitignore` line, `.claude/` and the
checkpoint row in `.claude/settings.local.json` existed before. On the
standalone path, also record whether the instruction file, the deepPairing
block, the `.gitignore` line and `.claude/settings.local.json` existed before.

Before the pilot touches anything, the participant saves a local snapshot of
each existing file the pilot may change (from the
[Local file inventory](#local-file-inventory), plus
`.claude/settings.local.json`, the instruction file, `.gitignore` and any
existing deepPairing hook scripts). The
snapshot stays on the participant's machine and is never collected. At
offboarding, use it only to restore a replaced row, block or script
surgically, keeping any later changes the participant made. Never restore a
whole file over newer edits.

Before backing up, restoring, editing, or deleting any affected local store, confirm
that it has no active writers. This includes a
pre-existing or shared deepPairing daemon that may still hold pilot session
state or pending writes. Stop only pilot-owned daemons/processes; do not
terminate pre-existing or unrelated processes. If a shared writer remains,
ask whether the participant can safely and voluntarily stop it. If they
cannot or decline, defer all local file operations for that store and record
an exception and follow-up rather than changing a live store. Once quiescent,
the participant locally backs up any pre-existing global ledger or registry
records that could be affected. Uninstall the plugin only if
it was installed for this pilot. If it was installed before the pilot, do not
require uninstalling that pre-existing workflow: restore its pre-pilot
state/preferences or leave it installed at the participant's choice. Once
each affected store is quiescent, follow the cleanup column in the
[Local file inventory](#local-file-inventory) to remove exactly the records the
pilot owns, and nothing else:

- Plugin path: also remove the checkpoint row in `.claude/settings.local.json`
  and the `.gitignore` line, each only if the pilot added it.
- Standalone path: also remove the deepPairing block; pilot-added hook rows in
  `.claude/settings.local.json`; the `.gitignore` line; and pilot-created
  `.deeppairing-backup-*` copies once checked. Delete the instruction file only
  if the pilot created it and it holds nothing but the block.
- If the pilot replaced an existing row or script, restore the original from
  the snapshot as described above.
- Remove a directory, such as `.claude/`, `.cursor/rules/` or `.github/`, only
  if the pilot created it and it is empty once the pilot's entries are gone.
  For `.deeppairing/`, follow the unlisted-file rule in the
  [Local file inventory](#local-file-inventory).

Never instruct participants to delete a whole pre-existing global file or
directory. The custodian records completion
and any records that could not be isolated. Local snapshots and backups stay
on the participant's machine, and the pilot never collects them.

Set the deletion deadline to 30 days after the last participant window closes
and tell participants the exact date. Honor withdrawal requests before public
aggregation by deleting their identifiable records and excluding observations.
Document how to request withdrawal without publishing contact details here.
After publication, explain that irreversibly aggregated data cannot be
individually removed. Delete working notes, contact maps and consent records by
the approved deadline; the custodian records completion privately. Retain only
the approved, non-identifying aggregate report.

Before publishing, the custodian checks for indirect identification: no
participant-level rows, distinctive incidents, employer/project details, or
verbatim quotes by default. Suppress/combine small subgroup details. Obtain
Mitch's approval of the aggregate summary before putting it on GitHub; raw
exports do not become safe merely because identifiers were removed.

## Deliverables and issue closure

This PR delivers only the protocol and templates. #434 stays open pending
approval, actual pilot execution, and a reviewed aggregate report (or an
explicitly recorded stop/inconclusive outcome after the approved attempt).
Follow-ups should address repeated evidence, linked to [UI #430](https://github.com/mitchjablonski/deepPairing/issues/430),
[onboarding #431](https://github.com/mitchjablonski/deepPairing/issues/431), and
[positioning #432](https://github.com/mitchjablonski/deepPairing/issues/432).
Neither unfilled templates nor agent-generated participant simulations count
as external validation.
