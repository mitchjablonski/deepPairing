# Pilot templates (blank; no participant data)

Use only after the [protocol approval gate](pilot-protocol.md#approval-gate-must-be-completed-before-outreach).
Copy working forms to the approved private storage, never fill them in this
repository or send them through agents by default. All fields below are blank
placeholders, not observations or claims that the pilot has started.

## Approval record

- Approved protocol commit, product tag and full release commit:
- Approved npm versions for `deeppairing`, `@deeppairing/mcp-server`
  and `@deeppairing/shared`:
- [Enrollment check](pilot-protocol.md#frozen-version) before the first
  participant, including date, release match and any approved amendment:
- Accepted plugin source commit(s) for the marketplace path:
- How the standalone version is held during windows; npm releases checked:
- Approved by/date; reference to #434 decision (no private details):
- Facilitator and custodian: the maintainer (Mitch); access list (private):
- Enrollment window; participant windows; analysis/publication dates:
- Recruitment channel (decided: direct asks, no public post); approved
  message and exact count (private):
- Restricted storage and withdrawal contact (private):
- Exact deletion deadline and custodian confirmation procedure:
- Approved consent text; optional observation scope:
- Thresholds frozen at approval; predeclared task categories for Narrow:
- Any protocol amendment after approval and rationale (before data use):

## Consent checklist (private, separate from observations)

- Purpose, duration, requested fields, and voluntary participation explained:
- Existing model-provider data flow for the participant's agent explained:
- Local files explained per the
  [Local file inventory](pilot-protocol.md#local-file-inventory), including
  participant-text files (`preflight-blocks.json` — which can hold a copy of
  the refused proposal, including code — `preflight-residual.json`,
  `preferences.json`, `ledger-mirror-pending.json`, `feature-overrides.json`,
  `prompts/`, `sessions/*`):
- Local files stay on participant's machine unless they choose to send/export;
  pilot does not collect them; stricter no-local-export default vs #434 explained:
- `/deeppairing:share` creates HTML with diffs by default; HTML export
  explicitly requests code omission via `export_session` with
  `format: "html"` and `includeCode: false`, without requiring a separate CLI; remaining narrative/
  metadata inspected before sharing; study exports still require an approved
  amendment and specific consent; `/deeppairing:post-pr` uses participant's
  GitHub identity:
- Employer-code restriction and not using share/post-pr (or the CLI's
  `export`/`post-pr-review`) on employer code unless normally permitted
  explained:
- Linked worktrees, if applicable: inventory, snapshot and cleanup in both
  the active worktree and main checkout explained. The plugin can install
  its checkpoint hook even when attaching to an existing daemon.
- Plugin path: `.deeppairing/hooks/checkpoint.mjs`, its row in
  `.claude/settings.local.json`, the `.gitignore` line, and plugin-only entries
  in the [Local file inventory](pilot-protocol.md#local-file-inventory)
  (including `last-code-change.json` on single-file `present_code_change` cards
  only, `server.log`, and `skeleton-scopes/`) explained:
- Standalone path only: the instruction file and block `setup-agent` writes,
  its `.deeppairing-backup-*` copy, the `.gitignore` line, the Claude Code
  hooks installed when `.claude/` exists, and the shared entries in the
  [Local file inventory](pilot-protocol.md#local-file-inventory) explained:
- Capability differences for the participant's agent explained as expected,
  not as failures:
- Withdrawal/end cleanup confirms each affected store has no active writers
  before backup/restore/edit/delete, including a pre-existing shared daemon;
  only pilot-owned processes may be stopped; if a shared writer cannot be
  safely and voluntarily stopped, defer that store's cleanup and record the
  exception; inventory/remove only pilot-created records and HTML exports,
  preserving unrelated/pre-existing exports and the exports directory;
  remove a directory only if the pilot created it and it is then empty;
  restore replaced rows/scripts surgically from the local snapshot, never a
  whole file over newer edits; preserve pre-existing global
  files; keep a pre-existing plugin install at participant's choice or restore
  its pre-pilot state/preferences:
- No raw code/transcripts/recordings requested; storage/access explained:
- Second human scorer sees only the sanitized event text needed for coding;
  no agent receives participant records; consent to that minimum access:
- Local pre-pilot snapshot of files the pilot may change, kept on the
  participant's machine and never collected, explained:
- Withdrawal method, aggregation cutoff and exact deletion date supplied:
- Permission to retain/disclose anonymous cohort counts after withdrawal:
- Aggregate-only publication plan and separate observation opt-in explained:
- Participant consent/date; observation consent or decline/date:
- Participant has permission to use the chosen project; no employer identity:

## Participant/task observation (private)

- Random participant code; window start/end; product version and source
  commit:
- Agent; agent version; install path (Claude Code plugin / standalone `npx`):
- Standalone `--agent` value and instruction filename only:
- Linked worktree involved (yes / no). Repeat the relevant inventory and
  cleanup checks for each affected location using labels only:
- Plugin footprint inventory before the pilot (existed / absent / n/a) —
  `.deeppairing/` and each applicable path from the
  [Local file inventory](pilot-protocol.md#local-file-inventory), plus
  `.gitignore` line, `.claude/`, and checkpoint row in
  `.claude/settings.local.json` (compare unlisted files against snapshot if
  `.deeppairing/` pre-existed):
- Plugin footprint after the pilot (added / removed / left at participant's
  choice / could not isolate):
- Standalone footprint inventory before the pilot (existed / absent / n/a) —
  instruction file, deepPairing block, `.deeppairing/` and each applicable path
  from the [Local file inventory](pilot-protocol.md#local-file-inventory), plus
  `.gitignore` line, `.claude/`, `.claude/settings.local.json`, and participant
  local backups (compare unlisted files against snapshot if `.deeppairing/`
  pre-existed):
- Standalone footprint after the pilot (added / removed / left at
  participant's choice / could not isolate):
- Newer npm release during this window: yes / no / unknown:
- Standalone setup launcher (`deeppairing`) version used (or unknown / n/a):
- Standalone task package (`@deeppairing/mcp-server`) pin in the instruction
  block, guide header version and guide invocation pin (or unknown / n/a):
- Installed plugin version, actual source commit and match to approved
  revision (or unknown / n/a):
- Version checks only record versions, revisions and match results.
  Keep paths, command output, discovery files and tokens out of these notes.
- Running daemon at first activation (`/api/daemon-info`): version;
  `projectRoot` matched yes / no; unverifiable:
- Running daemon during use or at end interview (`/api/daemon-info`):
  version; `projectRoot` matched yes / no; unverifiable:
- Version mismatch or unverifiable; agreed hold or documented deviation:
- Pilot-added `preferences.json` rows removed; changed rows restored from
  the snapshot; later participant edits kept:
- Local pre-pilot snapshot taken by participant (not collected): yes / no:
- Capability differences observed for this agent (expected, not deviations):
- Suitable task category; real / synthetic / personal:
- Baseline workflow and recent comparable task (self-report, not control):
- Activation attempted / completed / abandoned / missing:
- Activation elapsed minutes / hands-on estimate / dependency waits:
- Assistance: none / type and count; support blocker and resolution:
- Feedback delivery: answered / acknowledged / pending / unknown:
- Concrete decision-value event (sanitized); observed / reported / inferred:
- Before-state and specific after-state; scorer A (maintainer) / B (second
  human) independent rubric codes:
- Second human scorer available and consented: yes / no (no makes the coding
  inconclusive):
- Scorer agreement / disagreement and conservative resolution:
- Review/reading minutes and measurement method; interruption count/method:
- Participant estimate of avoided rework, explicitly counterfactual:
- Later natural task opportunities: count / zero / unknown:
- Distinct later-day voluntary reuse: yes / no / unknown; evidence source:
- Any usage prompting or other protocol deviation:
- When/why ordinary chat or plan mode was used instead:
- Confusing/unused surfaces; repeated setup/support needs:
- End interview completed / missing; ceremony rating 1-5 / missing:
- Safety/privacy concern (details handled privately, not copied here):
- Withdrawal/data exclusion status; missing fields and reasons if known:

## Aggregate report (privacy-reviewed before publication)

- Protocol commit, product version(s), observation window:
- Participants by agent and install path, small groups suppressed/combined:
- Fixed enrolled N (frozen at enrollment close; all four gates use N):
- Withdrawals: any / none / unavailable; any makes gate outcome inconclusive:
- Anonymous cohort-count retention/disclosure permitted; otherwise unavailable:
- O (known >=1 opportunity), confirmed zero, unknown, and missing interviews:
- Coverage: O >= max(5, ceil(0.60 x N)); >=5 members of O interviewed:
- Abandonment/non-response stay in N; no survivor-denominator recomputation:
- Activation count/N; unassisted count; within-20-minute count; missing times:
- Voluntary repeat count/N and count/known-opportunity participants:
- Decision-value count/N, split observed/reported; inferred claims separate:
- Perceived-value event rubric; independent human scorer agreement and
  disagreements; inconclusive if no second human scorer:
- Low-burden (1-2) count/N; rating distribution and missing answers:
- Review-time/interruptions summary, sources, missingness, comparability limits:
- Baseline comparison limitations; no causal time-savings claim:
- Most useful workflows; counterexamples and reversion reasons:
- Each predeclared gate: pass / fail / not evaluated, with counts; apply
  Inconclusive -> Go -> Pivot/stop -> Narrow -> Pivot/stop precedence; do not
  evaluate gates after withdrawal or insufficient opportunity coverage:
- Outcome: go / narrow / pivot-stop / inconclusive; rationale:
- Version changes, protocol deviations, exploratory analyses:
- Per-agent results: exploratory descriptive only; not gates, not a Narrow
  category, no change to N:
- Small-sample/selection/self-report limitations; no PMF claim:
- Evidence-linked follow-ups to #430/#431/#432 or bounded new issues:
- Custodian privacy check and Mitch's publication approval:
- Private deletion completion recorded by custodian; date only here:

Publish aggregate findings only. Do not append completed participant forms,
contact/consent records, uniquely identifying examples or quotes. A simulated
dry run can test this template but must be labeled synthetic and excluded from
every pilot result and success count.
