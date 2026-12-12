# Security Policy

## Reporting a vulnerability

**Open a private GitHub security advisory:**
https://github.com/mitchjablonski/deepPairing/security/advisories/new

We aim to respond within 5 business days. Please do not file public
issues for vulnerability reports.

We do not maintain a security email mailbox; GitHub Advisories are
the only intake channel. They give us free triage, private patch
coordination, and a real CVE pipeline if one ends up warranted.

## Supported versions

deepPairing is pre-1.0. We support and accept security fixes only on
the `main` branch. Once 1.0 ships we will publish a versioned
support policy here.

## Threat model

deepPairing runs as a local-only MCP server and HTTP daemon. It is
**not** designed for multi-tenant or networked deployment. The threat
model assumes:

- The host machine is trusted (your dev laptop).
- The MCP client (Claude Code) is trusted.
- Other processes on the same machine — including npm packages in
  your project's dependency tree — are **not** trusted.
- Other devices on the same network are **not** trusted.

### What deepPairing protects against

- **Cross-LAN access**: the daemon binds explicitly to `127.0.0.1`
  (`src/daemon/index.ts`, the `serve({ hostname: "127.0.0.1" })` call; the
  loopback predicates live in `src/http/guards.ts` and
  `src/http/origin-policy.ts`). Sibling devices on the same wifi cannot reach
  it. (This bullet used to cite `src/http/server.ts`, a file that has not
  existed for several releases — the routes live in `src/http/routes.ts`.)
- **Cross-Origin browser attacks** (tightened in D5): CORS allows
  cross-origin reads ONLY from `vscode-webview://` origins — a page on
  any other origin (including a different localhost port, e.g. a dev
  server) gets no `Access-Control-Allow-Origin` and cannot read any
  response, including the served HTML that carries the bearer token.
  The WebSocket upgrade requires the Origin to be absent (non-browser),
  the daemon's OWN host:port on a loopback hostname (same-origin +
  loopback — the loopback requirement also defeats DNS rebinding, where
  Origin and Host agree on a non-loopback name), or `vscode-webview://`.
  A malicious page — local or remote — can neither read HTTP responses
  nor subscribe to the event stream.
  **Breaking change note:** external browser tools built against the old
  any-loopback CORS policy will no longer receive CORS headers; use a
  non-browser client (the token file grants local-process access) or the
  companion UI itself.
- **Cross-project session bleed**: every HTTP route that touches a session
  store or mutates anything — and every WebSocket upgrade — requires the
  browser to send `X-Project-Hash` (or `?projectHash=` for WS). The daemon
  refuses requests for a different project's hash even from `localhost`.
  Five exemptions, all of which the middleware in `src/http/routes.ts`
  documents at its own definition:
  - `OPTIONS` (CORS preflight — browsers do not send custom headers on it);
  - any non-`/api` `GET` — the SPA document and `/assets/*`, fetched by plain
    navigation, which cannot carry a custom header;
  - `GET /api/daemon-info` — read-only discovery. The hash gate is
    chicken-and-egg here: the SPA asks this route *for* the hash;
  - `GET /api/projects` — read-only cross-daemon discovery for the project
    switcher, which queries peers whose hash it does not hold yet;
  - `POST /api/demo/run` — the scripted cold-clone demo entry point. Unlike
    the four above it DOES write: it creates a throwaway `demo_<ts>` session.
    It never targets an existing store, which is why the wrong-store threat
    model does not apply, and it is also the one mutation route deliberately
    exempt from the bearer-token gate.
- **Stale-tab routing**: a tab pinned to a daemon that has restarted
  on the same port (different project) gets a 403 on mutations
  rather than silently routing into the wrong store.
- **Atomic writes**: session and ledger writes go through `writeJsonAtomic`
  (`.tmp.PID.TS.RAND` + `renameSync`, `src/store/atomic-write.ts`) so a
  SIGKILL mid-write cannot corrupt the JSON store. This now also covers
  `deeppairing sessions merge` (which had a hand-rolled fixed-name `.tmp`) and
  `.deeppairing/hooks-state.json`, which the hooks write from separate
  short-lived processes. A hooks-state file that is nonetheless found
  unparseable is copied to `hooks-state.json.corrupt-<timestamp>` before the
  log is reset, so a torn write can never silently erase hook history.

### What deepPairing does NOT protect against

- **Malicious npm packages in your dependency tree** can read
  `.deeppairing/sessions/*` directly from disk. Treat any package
  in your `node_modules` as having access to your full
  pair-programming transcript for that project. There is no
  encryption-at-rest.
- **Malicious processes running as your user** can hit the daemon's
  unauthenticated HTTP routes and read or write session state. The
  Origin/hash gates only protect against browser callers; a local
  curl can bypass them with the right headers.
- **Information leakage to LLM providers**: deepPairing hands tool
  results to your MCP client (Claude Code) which forwards them to
  Anthropic's API. Anything in an artifact, comment, or recall
  response leaves your machine. This is the standard cost of using
  an LLM at all; deepPairing does not exfiltrate independently.
- **Global Philosophy Ledger blast radius**: the cross-project ledger
  at `~/.deeppairing/philosophy/v1.json` is shared by every project
  on the host. A malicious package that POSTs to
  `/api/philosophy/seed` could plant `approved: use eval() everywhere`
  as a stance that surfaces in every future deepPairing session
  across every project. Mitigations:
  - The seed route enforces a per-POST size cap — at most 50 lines and 16 KiB
    of UTF-8 per request. It is **not** rate-limited: there is no per-IP or
    per-window limiter, and `routes.ts` says so explicitly ("without needing a
    per-IP rate limiter, which is overkill for a localhost-only daemon"). The
    cap bounds the amplification of a single request, not the number of
    requests a local process can make.
  - Manual seeds are tagged `project="manual"` and visually distinct
    in the LedgerPanel.
  - The ledger file is plain JSON — inspect with
    `cat ~/.deeppairing/philosophy/v1.json` or use the
    `deeppairing doctor --fix` command (`npx -y deeppairing doctor --fix`,
    or a source build's CLI).

- **Stance allowances are human-only by design, not by enforcement.**
  "Allow this proposal once" (#470) is granted only through the
  companion UI or the interactive `deeppairing stance allow` command,
  both reaching the daemon's bearer-gated route; the agent has no tool
  for it, and the narrow `Bash` hook below asks you when the agent's
  shell runs `stance allow` or names the grant route. Whether you see that prompt depends on how Claude Code is running (see the Bash hook below).
  A process running as your user can still script a terminal, get past
  that hook's pattern match (build the words or the URL at runtime,
  encode the command, run a script from a file), or read the bearer token
  from `.deeppairing/daemon.json` (or its runtime sidecar) and call
  `POST /api/preflight-blocks/<id>/exception` itself — the hook only asks
  when the route's path appears literally in the command. The allowance itself lives only in
  the daemon's memory — no file can create one — but the receipts
  (the block-log entry, the artifact badge, the debrief and export
  lists) are **not tamper-evident**, and the `UI`/`CLI` label is a
  self-reported header: it names the door used, never who used it.

- **Terminal-added stances (`/deeppairing:reject`, `deeppairing stance add`)
  only add, and "requested by" is self-reported.** Both write one ordinary
  row to this project's `.deeppairing/preferences.json` through the store
  (the `record_stance` MCP tool goes through the daemon, so the
  `deeppairing-state` Edit/Write prompt below doesn't see it). Neither can
  remove, retire or rewrite a stance; an existing stance is reported, never
  changed (only a missing reason is filled in). A stance that would match
  deepPairing's own recovery commands or buttons is refused, and an add is
  refused once the project has 200 stances (counting every source). The tool is described to the agent as
  human-request only and accepts only `requestedBy: "user"`, but the server
  can't tell who typed the words, so an agent could still add a stance you
  didn't ask for. In this project that stance refuses matching `present_*`
  proposals and puts a permission prompt in front of you on every matching
  Edit/Write/MultiEdit until you retire it. It is **not** mirrored to the
  cross-project ledger, even when this project publishes: rows from
  `record_stance`, and CLI rows added outside an interactive terminal or from
  inside Claude Code, stay local, so they can't tip another project's
  advisory stance. A `deeppairing stance add` that looks like it came from
  your own terminal publishes like a stance from a rejected artifact. That
  "looks like" is a best-effort heuristic, not proof: the CLI checks for a
  TTY on stdin and the absence of `CLAUDECODE=1`, and an agent's shell can
  fake both (for example by running the command under `script -qc` with
  `CLAUDECODE` unset). Each row records which door added it, and
  `/deeppairing:stance` lists them.

## Sensitive surfaces to be aware of

- `~/.deeppairing/philosophy/v1.json` — global cross-project ledger.
- `<project>/.deeppairing/sessions/<id>/` — full session transcript,
  comments, preflight traces. Add to your project's `.gitignore` if
  you don't want sessions committed.
- `<project>/.deeppairing/team.json` — team-shared rules. Intended to
  be committed; review changes in PRs.
- HTTP daemon port (deterministic per-project, in `3847-3974`) —
  localhost-only; per-port one daemon at a time, eviction requires the
  daemon's own pid in `X-DeepPairing-Confirm-Pid`.

### The cross-project inbox (`GET /api/inbox`)

The companion's project switcher lists what is waiting on you in every
project in `~/.deeppairing/projects.json`. This daemon reads those projects
from disk. It never asks another daemon for their items.

- **Scope.** Titles, worker and session labels, roots, project names and
  hashes from other projects are for the companion only. A caller holding
  only the daemon bearer, which is what agent wrappers get from
  `daemon.json`, receives aggregate counts and nothing that identifies a
  project or an item.
- **The companion credential.** The daemon mints a second random token at
  start and keeps it in memory. It is injected only into the `index.html`
  the daemon serves (`window.__dpCompanionToken`), and the page moves it into
  a closure on first use. It is never written to `daemon.json`, the token
  sidecar, the project registry or logs, and it is never returned to a
  wrapper or over MCP. The full rows require the bearer, the project hash
  and this credential.
- **What it does not do.** This credential keeps companion-only data away
  from wrapper clients by design. It is not a defense against code running
  as your user: anything that can reach the loopback port can `GET /` and
  read it from the HTML, just as it can read the bearer from `daemon.json`.
  The VS Code webview loads the extension's copy of the page, so it does not
  get this credential and shows counts only, with a pointer to the browser
  companion.
- **Links to other projects.** A row for another project is a link only
  when that project's live daemon matched the registry by canonical
  identity (`projectHashOf(path.resolve(root))`), reports a `projectHash`
  equal to the hash of the root it reports, and advertises
  `deepLinkProjectGuard`. That flag means its companion drops a deep link
  whose `project=` hash is not its own before anything binds. A daemon that
  reports no hash or a disagreeing one stays listed but is not linked.
- **Click-time check.** Clicking such a row asks the page's own daemon to
  probe that port again with the same rule and the expected hash. The probe
  has a 1.5s budget covering the whole response, body included, and refuses
  redirects. If it passes, the row offers a link the user clicks to open
  the project in a new tab (`rel="noopener noreferrer"`); the page never
  opens the tab by script. If it fails, the row is disabled with a hint
  until the next inbox refresh.
- **What the identity check is.** It checks that the things a peer says
  about itself agree with each other and with the registry. It is not peer
  authentication: any local process can listen on a port in the window and
  answer with matching values. The protection holds only for a destination
  daemon that both advertises and enforces the deep-link check. Older
  daemons are never linked.
- **Cost.** The inbox walks every registered project's session files on
  disk. The result is cached for 35 seconds, longer than the companion's
  30-second poll, so all tabs share one walk per window. Opening the
  dropdown or pressing refresh asks for a fresh read, limited to one walk
  every 2 seconds.
- **No writes to other projects.** The inbox only reads. You act on an item
  in that project's own companion.

### Hooks (what the plugin runs on your machine)

deepPairing installs three Claude Code hooks, all local-only, network-free, and fail-open:

- **PreToolUse (`server/preflight.mjs`)** runs before Edit/Write/MultiEdit/NotebookEdit and
  can raise a prompt for **three** distinct reasons. All three return
  `permissionDecision: "ask"` by default — a prompt you can approve or decline.
  Explicit `DEEPPAIRING_PREFLIGHT_MODE=strict-stop` instead denies a matching
  call and stops continuation with a visible reason. Invalid nonempty mode
  values conservatively use strict-stop on a match with a fixed warning.
  See [mode semantics, recovery, and limits](docs/preflight-modes.md).
  Errors, a missing ledger, or a
  non-matching edit exits 0 (allow), so a hook fault can never stop your work.
  - **Rejected approach.** The proposed change matches an approach you
    previously rejected in this project. Matching is local word matching
    (stemmed words in one line or sentence, a short synonym and abbreviation
    list), not meaning: a paraphrase that shares no words is not caught. A
    match that only appears while removing or replacing the approach ("remove
    X", "don't switch to X") always asks, even under strict-stop. So does a
    match on an alias you confirmed for a stance; an alias never refuses.
    For a `present_*` proposal either match is advice, not a hold: the
    proposal is admitted with a note, and your existing autonomy and
    confidence auto-approval settings still apply.
    Aliases widen the gate, so they are written only through the human doors:
    the companion's route and the interactive `deeppairing stance alias`.
    These are cooperative safeguards, not proof that a human acted. MCP has a
    suggestion-only path (`record_stance`'s `suggestedAliases`, inert until
    confirmed). The companion route is gated by the daemon bearer, which the
    MCP wrapper also holds, so a process with that token can call it. The
    CLI's TTY check and the Bash ask hook make the obvious agent path a human
    prompt, but a scripted pty or a command assembled at runtime gets past
    them (see the Bash hook below).
  - **deepPairing's own state (`deeppairing-state`).** The edit targets
    `.deeppairing/preferences.json` (your stances: an edit there could quietly
    retire one), `.deeppairing/team.json` (your team's committed rules), any
    file under `.deeppairing/hooks/`, at any depth (the scripts that raise
    these prompts, including `stance-allow-ask.sh`), or a Claude Code settings
    file that registers them (`.claude/settings.json` or
    `.claude/settings.local.json`, in the project or your home directory). This one **always asks**. A live
    findings/options/spec/plan doesn't silence it, the 30-minute dedup window
    doesn't apply, and `DEEPPAIRING_GUARDRAIL_BACKSTOP=off` doesn't switch it
    off. It is the only reason NotebookEdit is matched at all. The path check
    resolves paths the way the filesystem does (a symlink is followed before a
    following `..` is applied, so `alias/../preferences.json` is caught when
    `alias` points into `.deeppairing/`), and also lexically; it handles
    relative paths, `.`/`..`, symlinks (including a symlink to a
    file that doesn't exist yet), Windows separators and `\\?\` prefixes,
    trailing dots and spaces, NTFS stream suffixes such as `::$DATA`, and
    case, and it matches a `.deeppairing/` directory at any depth. What it
    does **not** cover: hard links, Windows 8.3 short names (`DEEPPA~1`),
    every write that isn't one of those four tools, and the code these hooks
    run from outside `.deeppairing/`: the plugin's installed copies of
    `server/preflight.mjs` and `hooks/stance-allow-ask.sh` (in Claude Code's
    plugin cache), the plugin's `hooks/hooks.json` that registers them, the
    built matcher core that the init-generated `preflight.mjs` imports
    (`dist/cli/preflight-hook-core.js` in the deepPairing install), and the
    path-matching module that both the init fast path and that core import
    (`dist/guardrail-rules.js`). An agent edit to those files is not asked
    about. Disabling or uninstalling the plugin removes the guard entirely,
    along with every other hook it registers. **Bash writes**
    (`echo > .deeppairing/preferences.json`, `sed -i`, `cp`, `mv`, `tee`) are
    outside it on purpose; the only Bash command any deepPairing hook looks at
    is `stance allow` (below). The same permission-mode caveats as that Bash
    hook apply: you see the prompt in the default, `acceptEdits`, `plan` and
    `auto` modes; `dontAsk` and a `-p` run with no one to answer refuse the
    edit; and `bypassPermissions` skips the prompt, so the edit can land.
  - **Skeleton fence (`skeleton-scope`).** Only while an approved skeleton
    plan's step is `in_progress` in *your* session: an Edit/Write/MultiEdit
    whose result changes code outside that step's `SKEL[id]` fence, or changes
    its markers, or escapes the block the fence sits in. It's a drift guard for
    a cooperative agent, **not a security boundary**: Bash and NotebookEdit
    aren't covered, the containment check is a heuristic, and a fault fails
    open.
  - **Guardrail backstop.** The edit targets a guardrail path — a migration
    directory, CI config (`.github/workflows/`, `.gitlab-ci.yml`, `Jenkinsfile`,
    `.circleci/`), infrastructure (`Dockerfile*`, compose files, `terraform/`,
    `k8s/`, `*.tfvars`), or a secret file (`.env*` other than checked-in
    templates such as `.env.example`/`.env.sample`, `config/secrets*`,
    `config/credentials*`, `config/master.key`) — when no approved, recent,
    non-demo findings, options, spec, or plan covers the edit. Exact normalized
    file paths in `content.visuals[kind=file_map].files[].path` or plan
    `steps[].files` / `steps[].branches[].files` (strings or `FileChange.filePath`)
    authorize across sessions. No prose, glob or directory-prefix inference is
    used. Any invalid entry makes that artifact's declared coverage unusable.
    Eligible declared coverage in the event's session prevents an older
    scopeless sibling from bypassing it. Otherwise an approved scopeless spec or
    plan (never a scopeless findings or options card, #569) can authorize only
    that same usable session; unrelated declarations do not
    veto it. Draft, stale and demo artifacts neither authorize nor veto fallback.
    No producer agent identity is invented when artifacts carry none.
    Those paths match at **any depth**, not only at the repository
    root, so `packages/api/migrations/002_drop_users.sql` in a
    monorepo is guarded like a root-level one; a file whose name merely
    contains a guardrail directory's name (`src/migrations.js`,
    `docs/migrations.md`) is not, though an extension-less file whose entire
    name is `migrations` is indistinguishable from the directory and does
    match. Depth matching explicitly stops at trees nobody edits deliberately:
    nothing under `node_modules/`, `bower_components/`, `vendor/`,
    `third_party/`, `.venv/`, `venv/`, `site-packages/`, `dist/`, `build/`,
    `out/`, `target/`, `coverage/`, `.next/`, `.nuxt/`, `.output/`, `.turbo/`,
    `__pycache__/`, `fixtures/`, `__fixtures__/`, `testdata/`, `test-data/`,
    `__snapshots__/`, `__mocks__/`, `examples/` or `example/` ever prompts. **The trade-off is deliberate:** a genuine
    migration or secret file that lives under one of those paths goes
    unguarded. Spurious prompts are the failure mode that gets a gate like this
    switched off, and this is a protocol backstop rather than a security
    boundary, so the exclusion is scoped for quiet rather than for coverage.
    **Coverage note:** with an `init` install the hook rows are gitignored, so
    a fresh git worktree has none until it is initialised too (the plugin
    install is unaffected); `deeppairing doctor` warns about this.
    By default it asks at most once per guardrail class per 30 minutes (per file
    for migrations and secrets), scoped to the usable event `session_id` and
    existing `agent_id` when provided. Unknown or malformed identity never
    dedups; scoped keys ignore legacy project-wide stamps. Strict stops ignore and never write ask dedup
    stamps, so repeated matching calls remain denied. If the session store is missing, unreadable, or
    every session store present is unparseable, it stays silent (fail-open) —
    a single corrupt session alongside a readable one is skipped, and the
    readable one still decides. It can be switched off entirely with the
    environment variable
    `DEEPPAIRING_GUARDRAIL_BACKSTOP=off`, which leaves the rejected-approach
    prompt untouched. It is a protocol backstop, **not a security boundary** —
    it cannot stop a determined agent or a direct shell write.

    **In default ask mode, declining is not remembered.** A `PreToolUse` hook is never told how you
    answered — allow and decline both come back to it as silence — so the
    30-minute dedup stamp is written when the prompt is *raised*, not when it is
    resolved. If you decline, tell the agent why in the same breath: the hook
    will not ask again for that class (or that file) for 30 minutes, so an
    immediate retry of the same edit goes through without a prompt. The
    rejected-approach gate is the durable half of the mechanism — record the
    rejection there and it sticks across sessions.
- **PreToolUse, `Bash` only (`hooks/stance-allow-ask.sh`)** — a POSIX
  `sh` + `awk` script, so no `node` start per shell command. If the agent's
  `Bash` command contains the words `stance allow`, `stance retire` or
  `stance alias` (any case, any whitespace between), the grant path
  `preflight-blocks/…/exception` or the alias path `api/stances/…/aliases`,
  the hook asks before changing a stance. The prompt for a stance action alone reads
  "The agent is trying to grant a stance allowance, retire a stance, or change the aliases of a stance from the shell. Only allow this if you asked for it." It also asks before `remote invite` creates a read-only link
  and before `deeppairing decide` or a request naming `api/decisions/…`
  answers or rejects a decision card. A compound command gets one
  `permissionDecision: "ask"` naming all matched actions. Before
  matching it decodes JSON escapes and normalises what a shell would: quotes
  and backslashes are dropped, and `$IFS`/`${IFS}` and a backslash-newline
  count as whitespace. For every other command it prints nothing and exits 0.
  A payload with no recognisable command stays silent; a matching command asks
  even if the rest of the payload is malformed. It is a pattern check, not a
  shell parser — see the stance allowance residuals above — and it also asks
  on harmless text containing the words (a `grep`, a commit message). A user
  allow rule such as `Bash(deeppairing:*)` does not skip it. That was checked
  live once, under exactly these conditions: Claude Code v2.1.293, unsandboxed,
  a hostless `-p` run (no Agent SDK host, no `--permission-prompt-tool`), with
  that allow rule in place. The hook's `ask` became a refusal, as the docs say
  a hostless `-p` run does. No other mode was checked live.

  Whether you actually see that prompt depends on how Claude Code is running. What its docs say, mode by mode:

  - **Default, `acceptEdits`, `plan`:** a hook's `"ask"` "prompts the user to confirm"
    ([hooks: PreToolUse decision control](https://code.claude.com/docs/en/hooks#pretooluse-decision-control)).
  - **`auto`:** "A hook's `"ask"` also forces a permission prompt in auto mode: the
    classifier can still deny the tool call, but it can't approve the call silently.
    Before v2.1.211, the classifier could approve a Bash command running outside the
    sandbox without showing the prompt the hook requested" (same page).
  - **`bypassPermissions`:** "Skips permission prompts, except for the actions no mode
    auto-approves" ([permissions: permission modes](https://code.claude.com/docs/en/permissions#permission-modes)),
    so the command can run without a prompt.
  - **`dontAsk`:** "Auto-denies every call that would otherwise prompt" (same page), so
    the command is refused, not asked about. The hooks page doesn't single this mode
    out; read conservatively, `dontAsk` never shows you this prompt.
  - **`-p` (print mode):** prompts go to whoever can answer them. "With the default
    `host`, Claude Code sends them to the Agent SDK host or the `--permission-prompt-tool`
    tool. Pass `none` when nobody can answer, and Claude Code denies them instead"
    ([CLI reference: `--permission-prompts`](https://code.claude.com/docs/en/cli-reference)).
    With no host, the call is denied ([hooks](https://code.claude.com/docs/en/hooks#pretooluse-decision-control)).

  So you get a prompt in the default, `acceptEdits`, `plan` and `auto` modes and a
  refusal where nobody can answer; in `bypassPermissions` it is no protection.

  It reads only its stdin and writes nothing.
- **Stop (`server/stop.mjs`)** runs when the agent finishes a turn. It only
  writes an advisory nudge to stderr (e.g. "pending artifacts need review") and
  always exits 0 — it can never trap the agent in a loop or block a stop.

The preflight and Stop hooks read only local JSON under `.deeppairing/`. Their only write is
`.deeppairing/hooks-state.json` — the small advisory log of hook fires the
companion UI reads, which also carries the guardrail backstop's
"already asked about this" timestamps — written temp-file-plus-rename under a
short-lived `hooks-state.json.lock` (so two hooks firing at once cannot lose
each other's records), with a `hooks-state.json.corrupt-<timestamp>` salvage
copy on the (rare) unparseable read. A lock older than five seconds is broken
automatically, and a hook that cannot take it within half a second writes
anyway rather than dropping the record — the hook never fails the tool call it
is gating. Timestamps in that file and in the session store are bounded on both
sides: a stamp more than five minutes in the future is treated as invalid and
pruned, so a skewed clock or a hand-edited date cannot disarm either gate
indefinitely. The hooks make no network calls and write no files outside the
project's `.deeppairing/` directory.

### Optional read-only remote review

The opt-in remote listener serves only the remote review app. Point a reverse
proxy at that dedicated loopback listener and configure its HTTPS origin on
the daemon. An invitation grants the reader access to one open standalone
review. Treat the invitation URL as a secret until it is redeemed or expires.
Ending the review or using `deeppairing remote revoke <session-id>` clears its
pending invitations and active browser access. Daemon restart clears all remote
review credentials.

Invitation issuance uses a separate per-start capability stored in a private
per-user directory on supported Linux filesystems. The ordinary daemon bearer
cannot issue invitations. The CLI asks for typed confirmation in an
interactive terminal. Claude Code's Bash hook also asks before commands
containing the words `remote invite`, with the permission-mode limits above (a
command that also changes a stance gets one ask naming both). Processes that can run as your OS user can access the
operator capability. Use a separate OS account or a sandbox if you need
isolation from code running as that user. The daemon disables issuance when it
cannot verify private storage, including on native Windows.

### The committed server bundle (`claude-plugin/server/`)

The plugin ships a self-contained JS bundle so it installs with no build step.
That bundle is generated, not hand-written, from `packages/mcp-server/src/` by
`packages/mcp-server/scripts/bundle-plugin.mjs`, and is reproducible:
`pnpm build:clean` wipes all caches and rebuilds it, and CI's "Plugin bundle
staleness gate" fails any PR whose committed bundle differs from a cold build.
You can diff the committed bundle against a fresh `pnpm build:clean` to verify it
matches the published source — there is no opaque binary and no post-install
download.

## Disclosure timeline (template)

For accepted reports we'll confirm within 5 business days, fix on
main within 14 days where feasible, publish a fix advisory at the
same time, and credit the reporter (unless they prefer anonymity).
