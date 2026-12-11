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

Any agent that v0.1.84 supports is in scope: Claude Code through the plugin,
and Codex, Cursor, GitHub Copilot, OpenCode or another shell-capable agent
through the standalone command-line mode. Both paths use the local browser
companion. No VS Code parity, pricing/incentives experiment, new integration,
or telemetry work is part of this pilot.

### Frozen version

The pilot freezes on release v0.1.84: tag `v0.1.84` at commit
`238628ee1ba237b5f745431253d1f7b7cacb93d5`, and the npm packages
`deeppairing`, `@deeppairing/mcp-server` and `@deeppairing/shared` at 0.1.84.

### Install paths

There are two tested install paths. Record which one each participant used.

- **Claude Code plugin.** The two commands in the README's
  [Get started section](../README.md#get-started): `/plugin marketplace add
  https://github.com/mitchjablonski/deepPairing`, then
  `/plugin install deeppairing@deeppairing`. The marketplace installs from the
  repository's default branch, not from the tag. Record the installed plugin
  version and its source commit. A source commit other than the tag commit is
  a version difference: record it and judge it under the stopping rules below,
  even if the version label still reads 0.1.84.
- **Standalone, for other agents.** From the project's working tree, run
  `npx -y deeppairing@0.1.84 setup-agent --agent <name>`, where `<name>` is
  `codex`, `cursor`, `copilot`, `opencode` or `generic`. Adding `--dry-run`
  prints the change and writes nothing. The command adds a short marked block
  to the agent's instruction file. The block tells the agent to run the
  deepPairing guide at the start of each task.

The standalone path does not hold the version by itself. In v0.1.84 the block
and the guide name the CLI as `npx -y -p @deeppairing/mcp-server deeppairing`,
with no version. Editing the block alone does not pin it, because the guide
prints unpinned commands too. If npm publishes a newer
`@deeppairing/mcp-server` during a participant's window, treat that
participant's standalone results as possibly affected by a version break.
Report them separately, as the stopping rules require.

Because the nested commands are unpinned, they can resolve a newer version
even on enrollment day. A separate `npx` run can also resolve a different
version from the one the agent's launcher used. So check the running daemon
instead, on both paths, at first activation and again during use, for example
at the end interview. The check is read-only:

1. Read `port` from the project's `.deeppairing/daemon.json`.
2. Request `http://127.0.0.1:<port>/api/daemon-info`, for example with
   `curl -s`. This needs no token and changes nothing.
3. A healthy result is one JSON object with `"version":"0.1.84"` and a
   `projectRoot` equal to the participant's project.

This check proves the daemon's version only. A newer launcher normally
restarts an older daemon, but it can adopt the running one if it cannot
re-confirm the daemon's identity, so a matching daemon does not prove the
launcher's version. Also record the launcher itself: the command text in the
deepPairing block, or the installed plugin version. Do not run a separate
`npx` command for this. If the launcher's actual version cannot be
established, treat it as unverifiable and use the pause path below. Record only the version and
whether `projectRoot` matched, not the output, which contains a path.

If the version is not 0.1.84, record the mismatch. If the check cannot run
(no daemon, no answer, or a different `projectRoot`), the version is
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

These differences are part of v0.1.84 itself. They are expected and recorded
per participant, not protocol deviations.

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
  seconds each. A timeout is not approval.
- **Review surfaces.** Standalone agents can present option cards and HTML
  pages, revise pages and reply to comments in the same companion. The other
  artifact types, such as findings, plans, specs and changesets, are only
  available through the Claude Code MCP tools.
- **Slash commands and stances.** `/deeppairing:share`, `/deeppairing:post-pr`
  and `/deeppairing:reject` come from the Claude Code plugin. On any path, a
  participant can record a stance from a terminal with
  `deeppairing stance add <what> -- <why>`. It adds to the same project-local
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
targeting 5-8 engineers, with no public post. Any agent v0.1.84 supports is in
scope. The enrollment and participant windows, observation default,
thresholds and decision order below are unchanged. Still to approve:

- Eligible audience, the recruitment message, the exact participant count,
  and calendar start/end dates.
- This protocol's commit, the frozen v0.1.84 release, the plugin source commit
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

Explain the local deepPairing files participants may see: per project,
`.deeppairing/sessions/*` contains session records and
`.deeppairing/daemon.log` contains daemon logs; generated HTML pages are stored
under `.deeppairing/exports/`; across projects,
`~/.deeppairing/philosophy/v1.json` is the local ledger and
`~/.deeppairing/projects.json` is the project registry. These stay on the
participant's machine unless they choose to send or export them; the pilot
does not collect them. Also disclose that `/deeppairing:share` creates a
self-contained HTML page that includes code diffs by default, and
`/deeppairing:post-pr` posts a GitHub review using the participant's own GitHub
identity. During the pilot, participants should not use either on employer
code unless that is already their normal, permitted practice. For an HTML
export, explicitly ask `/deeppairing:share` to omit code so its `export_session`
call uses `includeCode: false`. The marketplace workflow does not require a
separately installed `dp export html` CLI. This omits code diffs, not all
potentially identifying narrative or metadata: still inspect the generated
page before sharing. The study's no-export default remains unchanged; creating
or collecting an export for the study needs the approved amendment and specific
consent described above. Never use employer/customer code without permission.
The same rules apply to the CLI's `export` and `post-pr-review` commands on
the standalone path.

The plugin path also changes project files. When its daemon starts, v0.1.84
creates `.deeppairing/` if absent and appends a `.deeppairing/` line to an
existing `.gitignore`. It never creates a `.gitignore`. It writes the
checkpoint hook script `.deeppairing/hooks/checkpoint.mjs`. It adds or
replaces that hook's row under `PostToolUse` in `.claude/settings.local.json`,
creating `.claude/` and the file if needed. It takes no backup of that
settings file. The plugin supplies its other hooks itself, so this daemon
writes no other hook script. When hooks run, they record their state in
`.deeppairing/hooks-state.json`.

The standalone path writes more local files. In v0.1.84 the code writes these:

- `setup-agent` edits one instruction file. It goes at the Git top level of
  the directory the command runs in, or in that directory outside a
  repository. The file is `AGENTS.md` for `codex`, `opencode` and `generic`,
  `.cursor/rules/deeppairing.mdc` for `cursor`, and
  `.github/copilot-instructions.md` for `copilot`. It may create the
  `.cursor/rules/` or `.github/` directory.
- It changes only the text between `<!-- deeppairing:start -->` and
  `<!-- deeppairing:end -->`, or appends that block. A Cursor rule without
  frontmatter also gets a short header. Before changing an existing file, it
  copies it to `<file>.deeppairing-backup-<timestamp>` beside it. It writes through a
  temporary `<file>.deeppairing-tmp-<pid>-<random>` file, which a failed write
  removes.
- `setup-agent` writes no MCP configuration, such as `.codex/config.toml` or
  `.cursor/mcp.json`, and nothing under the home directory. A Codex
  `AGENTS.override.md` hides `AGENTS.md`; the command warns but does not edit
  it.
- The first standalone review command starts a local daemon for the project.
  The project is the directory the agent runs commands from; a linked Git
  worktree maps to its main checkout. The daemon creates `.deeppairing/` if
  absent, and appends a `.deeppairing/` line to an existing `.gitignore`. It
  never creates a `.gitignore`.
- Inside `.deeppairing/`, the daemon writes `daemon.json` (port, process ID
  and, on most file systems, a local access token), `daemon.log` and
  `sessions/*`. A recorded rejection or stance writes `preferences.json`. The
  daemon also records the project in `~/.deeppairing/projects.json`.
- Where the file system ignores file modes, the token goes to a per-user file
  instead: `deeppairing/<hash>.json` under `$XDG_RUNTIME_DIR`, or else under
  the system temp directory.
- If the project already has a `.claude/` directory, the standalone daemon
  also installs Claude Code hooks. It writes `stop.mjs`, `checkpoint.mjs`,
  `preflight.mjs` and `stance-allow-ask.sh` under `.deeppairing/hooks/`, and
  adds matching rows to `.claude/settings.local.json`. It takes no backup of
  that settings file. Without `.claude/`, it skips this step.
- `deeppairing doctor --fix` can also change files, for example the
  `.gitignore` line, `daemon.json` or hook settings. Record any use as a
  support event.
- `npx` keeps the downloaded packages in npm's own cache. That cache belongs
  to npm, not deepPairing, so the pilot does not clean it.

Before the pilot, inventory which of these paths already exist and record
whether the plugin is already installed and its relevant preferences. On both
paths, record whether the project's `.deeppairing/preferences.json` existed
before. Recorded rejections and stances are written there. On the plugin
path, also record whether `.deeppairing/`,
`.deeppairing/hooks/checkpoint.mjs`, the `.gitignore` line, `.claude/` and
the checkpoint row in `.claude/settings.local.json` existed before. On the
standalone path, also record whether the instruction file, the deepPairing
block, `.deeppairing/` and its hooks, the `.gitignore` line and
`.claude/settings.local.json` existed before.

Before the pilot touches anything, the participant saves a local snapshot of
each existing file the pilot may change: `.deeppairing/preferences.json` (on
both paths), `.claude/settings.local.json`, the instruction file, `.gitignore`
and any existing deepPairing hook scripts. The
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
each affected store is quiescent, remove only pilot-created records: delete
pilot session files, remove only the pilot's daemon-log entries, and surgically
remove pilot-created ledger/registry entries. Remove exactly the entries the
pilot owns, and nothing else.

- Both paths: in `.deeppairing/preferences.json`, remove only the rows the
  pilot added, such as stances under `rejectedApproaches` and entries under
  `approvedPatterns`. Restore any pre-pilot row the pilot changed from the
  snapshot. Keep every later edit the participant made. Delete the file only
  if the pilot created it and nothing else remains in it.
- Plugin path: the checkpoint row in `.claude/settings.local.json`, the
  `checkpoint.mjs` script, and the `.gitignore` line, each only if the pilot
  added it.
- Standalone path: the deepPairing block; pilot-added hook rows in
  `.claude/settings.local.json` and pilot-written hook scripts; the
  `.gitignore` line; pilot-created `.deeppairing-backup-*` copies once
  checked; and any token file left by a pilot-owned daemon. Delete the
  instruction file only if the pilot created it and it holds nothing but the
  block.
- If the pilot replaced an existing row or script, restore the original from
  the snapshot as described above.
- Remove a directory, such as `.claude/`, `.deeppairing/`, `.cursor/rules/`
  or `.github/`, only if the pilot created it and it is empty once the
  pilot's entries are gone.

Include only pilot-created HTML files under `.deeppairing/exports/` in that inventory and cleanup, after the same
writer/quiescence checks; preserve pre-existing or unrelated exports and never
delete the entire exports directory. Never instruct participants to delete a
whole pre-existing global file or directory. The custodian records completion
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
