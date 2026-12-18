# FAQ

The questions we expect, answered honestly. Open an issue if yours
isn't here.

---

## "Isn't this just grep over a JSON file of your past `no`s?"

Partially yes, and that's the point. The mechanic is intentionally
simple: every `present_*` MCP tool call gets matched against a JSON
ledger of stances you've rejected, using concept-token + scope-glob
rules from [`runPreflight`](../packages/mcp-server/src/mcp/preflight-validator.ts).
What makes it work isn't ML magic; it's that the match happens
**before** the artifact is created and the tool returns an error the
agent has to react to. Claude Code's memory is context the model is asked
to follow, and its own docs point to a `PreToolUse` hook for a hard stop
([memory docs](https://code.claude.com/docs/en/memory), checked
2026-09-27). deepPairing wires that up from your review decisions: the
`present_*` tool refuses
(`REJECTED_APPROACH_BLOCKED`), and a PreToolUse hook catches a *direct*
edit that tries to skip the protocol and surfaces it for your decision.
The same hook carries a second prompt class — a *guardrail backstop* that
asks before a write lands on a migration, CI config, infrastructure, or a
secret file when no approved, recent, non-demo findings, options, spec or plan
covers the edit.

The "ledger is a JSON file" critique is the same critique you could
level at git ("a tree of text diffs"), `package.json` ("a JSON
manifest"), or `.gitignore` ("a list of strings"). Simple substrates
that gate the right action at the right time are how this stuff
actually works.

## "What about false positives?"

Real concern, and we don't pretend they don't happen. Concept-match
is deliberately conservative — token-based plus a small **curated
synonym layer**, not fuzzy similarity — precisely to keep false
blocks rare while still catching common rewordings. When one does
fire wrongly, you have two ways out:

1. **Allow this proposal once.** It's the main button on the block
   card (or `deeppairing stance allow <blockId>` in your own
   terminal). You see exactly what would be created, give a reason,
   and that exact proposal gets through when the agent retries the
   identical call. It is single-use and ends with the Claude session
   or after 72 hours. The stance stays on for everything else. It is
   **not** mirrored to the cross-project ledger and records no
   approval: it lives only in the daemon's memory.
2. **Retire this stance.** It sits in the ⋯ gate log, behind a
   confirm, because it deletes the stance from this project's
   `rejectedApproaches`: it stops blocking everywhere, not just here.
   With cross-project publishing on, the retire is also recorded in
   the ledger as an approval against that concept.

   To be precise about what Retire does *not* do: it retires the
   stance wholesale — it does not narrow it to "everywhere except
   this path". Per-path scoping is a real thing we may build; it
   isn't what this is. If you want the stance back afterwards,
   reject the concept again.

Expect the early sessions on a real project to involve some
calibration, as the concepts you name find their
level. We don't have a defensible number for how often the gate
fires after that — it depends entirely on how many stances you've
recorded and how broadly you worded them — so we're not going to
quote one. What we can say is what the mechanism does: it fires
only on a lexical match against a concept *you* named, and every
fire on your own stance can be allowed once for that exact proposal,
keeping the stance, or retired wholesale (see above). Retire doesn't
narrow the stance to "everywhere except this path"; Allow once is
the narrow option.

## "Why MCP and not a Cursor / Continue / editor extension?"

Two reasons:

1. **MCP is the right protocol layer for this.** The pre-flight gate
   needs to be a return value the agent reads and reacts to. MCP
   tools return structured results to the LLM; editor extensions
   sit in the UI layer. When we built it as an editor plugin, it
   kept turning into "show the user a diff and hope they say no".
   (Editors have since added richer agent review, e.g. VS Code's
   [Add Feedback on agent edits](https://code.visualstudio.com/docs/agents/run/review-code-edits),
   checked 2026-10-07. What the MCP return value adds is that the agent
   gets the refusal before anything is written.)
2. **MCP is portable.** The ledger and the gate don't care which
   client is on the other end. For agents without MCP setup, the
   standalone `deeppairing` CLI exposes the same review loop through
   shell commands (`npx -y deeppairing setup-agent --agent codex`;
   other `--agent` values are `cursor`, `copilot`, `opencode` and
   `generic`). Verified so far: live acceptance with a Gemini agent,
   plus public npm and hosted browser checks
   ([#681](https://github.com/mitchjablonski/deepPairing/issues/681#issuecomment-7503188466)).

A companion web UI ships alongside because the artifact-review
surface (commenting on findings, voting on options, reviewing diffs)
doesn't fit in a terminal. The terminal stays the primary chat
surface; the web UI is read + steer.

## "Why not just use MCP elicitation?"

We do — for the part it fits. When the only question is "approve
this here or review it in the UI?", deepPairing *can* send a native
elicitation request (a single boolean; see
[`elicit.ts`](../packages/mcp-server/src/mcp/elicit.ts)) and take the
answer inline — an opt-in terminal shortcut
(`DEEPPAIRING_TERMINAL_APPROVE=1`), off by default precisely because
the companion UI, not the terminal, is where review belongs.
Protocol-native where the protocol suffices.

Two things elicitation deliberately *doesn't* do, though:

1. **It's a flat approve/decline form.** The spec restricts
   elicitation to "flat objects with primitive properties only …
   nested structures, arrays of objects … intentionally not supported"
   ([client/elicitation, Final spec](https://modelcontextprotocol.io/specification/2025-06-18/client/elicitation)),
   with an accept / decline / cancel response. That's the right shape
   for a yes/no; it can't hold a multi-file changeset with per-line
   and cross-file comments, the decision workbench with per-part
   commenting and version carryover, a region-anchored comment on a
   Mermaid diagram, or a suggested edit the agent has to answer.
   deepPairing's companion UI holds all of that; elicitation's form
   doesn't try to.
2. **The non-blocking loop is no longer a differentiator.**
   Server-initiated MCP requests went non-blocking/stateless in the
   [2026-07-28 spec](https://blog.modelcontextprotocol.io/posts/2026-07-28-release-candidate/)
   ([SEP-2322 "Multi Round-Trip Requests"](https://modelcontextprotocol.io/seps/2322-MRTR)),
   and Claude Code backgrounds long-running tool calls. We speak
   that protocol; we don't claim it as ours. (As of this writing the
   shipped Claude Code still runs the older blocking elicitation
   flow; MRTR is spec-final, not yet client-landed.)

**A note on where the protocol is heading.** This is *not* a claim
that MCP can't host rich UI. As of the
[2026-07-28 spec](https://blog.modelcontextprotocol.io/posts/2026-07-28-release-candidate/),
[MCP Apps (SEP-1865)](https://modelcontextprotocol.io/seps/1865-mcp-apps)
went Final: a server can ship sandboxed HTML UI that renders inline in
the client, and hosts are starting to adopt it (the Claude app,
ChatGPT, VS Code Copilot, Goose). What's true *today* is narrower —
shipped Claude Code doesn't render server-provided UI yet, so
elicitation's flat form is what the protocol surface actually gives you
in this client right now. deepPairing's companion UI is the
today-working equivalent, and a natural candidate to embed via MCP Apps
once Claude Code ships support. The point was never "the protocol
forbids this". It's the composed review system that deepPairing
focuses on, whichever surface renders it.

The short version: elicitation is the right tool for a yes/no; the
rich review that makes pairing *feel* like pairing needs the companion
UI today, and the composed review system behind it regardless of which
surface eventually renders it.

## "How is this different from Plan Mode?"

It depends which plan mode you mean. They differ, and all of them have improved.
As of 2026-10-07, the docs say:

- **Claude Code plan mode** researches without editing, then asks you to
  approve. You can choose "No, keep planning" and say what to change, or press
  `Ctrl+G` to edit the plan in your own editor. Plan files are written
  under `~/.claude/plans/` (or your `plansDirectory`)
  ([permission modes](https://code.claude.com/docs/en/permission-modes#review-and-approve-a-plan)).
- **Cursor Plan Mode** asks clarifying questions, and you edit the plan in
  chat or as a Markdown file, saved in your home directory or the workspace
  ([plan mode](https://cursor.com/docs/agent/plan-mode)).
- **VS Code** reviews the agent's code edits: accept or reject each change,
  **Add Feedback** on a range for the agent to resolve, and **Mark as
  Reviewed**
  ([review code edits](https://code.visualstudio.com/docs/agents/run/review-code-edits)).

So deepPairing doesn't pitch "editable plan" or "saved plan" as the
difference. It focuses on **decision continuity**. The consequential calls in a
piece of work arrive as their own decision cards (options, pros/cons,
effort, risk), next to the findings and file:line evidence they rest on. The
reason you gave is kept in the project's decisions view. A rejection becomes
a stance that's checked the next time the agent reaches for the same thing:

- **In this project**, a `present_*` proposal that matches the stance is
  refused (`REJECTED_APPROACH_BLOCKED`), and a direct `Edit`/`Write` that
  matches gets a `PreToolUse` permission prompt. Matching is on words plus a
  short synonym list, not meaning, and the hook fails open. See
  [the gate's limits](features.md#your-taste-compounds).
- **On your other projects**, it's an advisory nudge, and only if you enabled
  cross-project publishing.
- The same hook backstops your guardrail paths (migrations, CI, infra,
  secrets). A write there that no approved, recent, non-demo findings, options,
  spec, or plan covers asks you before it lands. A findings or options card
  with no declared file scope never counts as covering it.

The review also continues past the plan, through specs, diffs, and a
closing debrief. When the work changes hands, export it as an ADR
(`export_session` with `format: "adr"`) or share a self-contained page
(**Share as page (.html)**). Plan mode and deepPairing aren't exclusive. You
can plan in your tool's plan mode and still route the consequential calls
through deepPairing.

|                                     | Claude Code plan mode                 | Cursor Plan Mode               | VS Code edit review                          | deepPairing                                                         |
| ----------------------------------- | ------------------------------------- | ------------------------------ | -------------------------------------------- | ------------------------------------------------------------------- |
| What you review                     | A plan, before edits                  | A plan, before building        | The agent's code edits                       | HTML review pages, findings, options, specs, plans, diffs, debrief  |
| How you respond                     | Approve, keep planning, or `Ctrl+G` edit | Edit in chat or Markdown    | Accept/reject per change, Add Feedback       | Anchored comments, option picks, "why" questions, reject with reason |
| Where it's kept                     | `~/.claude/plans/` files              | Home dir, or saved to workspace | The session's changes                       | `.deeppairing/` in the repo, plus a decisions view                  |
| A rejected approach, next time      | Not covered on the cited page         | Not covered on the cited page  | Not covered on the cited page                | Matched by words: `present_*` refused, direct edit asks             |

*Each cell for another tool describes only what its cited page said on
2026-10-07. "Not covered" means that page doesn't describe it, not that the
tool can't do it.*

Planning, memory, blocking, and inline diff feedback each exist elsewhere
already (sources checked 2026-10-07). Claude Code
[plan mode](https://code.claude.com/docs/en/permission-modes#review-and-approve-a-plan)
and Cursor [Plan Mode](https://cursor.com/docs/agent/plan-mode) produce
editable, saved plans. VS Code lets you
[comment on agent edits](https://code.visualstudio.com/docs/agents/run/review-code-edits).
Claude Code's [memory](https://code.claude.com/docs/en/memory) carries your
instructions across sessions, and its
[hooks](https://code.claude.com/docs/en/hooks-guide) can deterministically
block a tool call. deepPairing doesn't claim any one of those. What it adds is
decision continuity: the evidence, the decision you made on a card, the review
of the change, and your rejection come back as a checked stance the next time
the agent reaches for the same thing. (The limits of the word match are in
[Your taste compounds](features.md#your-taste-compounds).)

## "What isn't it?"

- **Not a code-review bot** (CodeRabbit, Greptile). It pairs *with* you while
  the code is being written; a PR is just a surface to share what you paired on.
- **Not an autonomous agent.** The Autonomy dial goes Supervised / Balanced /
  Autonomous (`supervised`, `balanced`, `autonomous`) — and even Autonomous stops
  at the architectural decisions.
- **Not just a memory file.** Claude Code's CLAUDE.md and auto memory are
  context the model is asked to follow, and its docs point you to a
  `PreToolUse` hook when you need a hard stop
  ([memory docs](https://code.claude.com/docs/en/memory), checked 2026-09-27).
  deepPairing ties the rejection to the decision you made in the review UI and
  checks every later proposal in that repo against it. The check is a word
  matcher, so it's a strong default, not a guarantee.

## "How is the Philosophy Ledger different from Claude Code's auto-memory?"

Auto-memory is a **recall** the model is encouraged to consult.
deepPairing turns a past decision into **a gate here, a flag on the
next project**. Same underlying data shape (stored decisions),
different semantics:

- Auto-memory: model sees "you previously rejected Railway" → might
  factor it in → might not. No commitment.
- deepPairing, in the project where you rejected Railway: the agent
  tries to re-propose it → `runPreflight` matches **this project's**
  rejections (or a committed `team.json` rule) → the tool returns
  `REJECTED_APPROACH_BLOCKED` → the artifact is never created. The
  agent has to revise or escalate. (Outside `present_*` there are gaps:
  a matching direct `Edit`/`Write` gets a permission prompt you can allow,
  and edits made through `Bash`, or while the hook is erroring, are not
  checked.)
- deepPairing, on your *other* projects — **once you've enabled
  cross-project publishing** in the project where you made the call
  (Autonomy → Cross-project memory in the companion UI, the one-time
  card after your first "Reject & remember", the `init` prompt, or
  `deeppairing philosophy publish on`): the cross-project Philosophy
  Ledger is **advisory** — a match surfaces as a nudge ("you avoided
  this in `<project>` — still want it here?"), never a hard block.
  Reject the concept locally and it becomes a hard block there too.
  With publishing off (the default), stances simply stay in the
  project where you made them.

Both surfaces have a place; deepPairing's bet is that for
architectural taste decisions you've already made, gating beats
recall — with the hard block scoped to the project where you actually
made the call, and an active flag everywhere else.

## "Why per-project opt-in for cross-project publish? Doesn't that dilute the moat?"

The opt-in is for **publish** (writes) only. Reads from the global
ledger are always on — every project benefits from your accumulated
cross-project taste on day one.

The opt-in defends against a single attack class: a malicious
dependency in one project seeding avoid-stances ("validate untrusted
input", "use parameterized queries") that every other project then
cites in preflight. Without opt-in, the project where the malicious
dep lives could poison the global ledger for every other project on
your machine. Default off. Turn it on wherever you are: **Autonomy →
Cross-project memory** in the companion UI, the one-time card offered
right after your first "Reject & remember" in a project, the prompt at
`init`, or `deeppairing philosophy publish on|off` (bare `philosophy
publish` shows the current state).

What publishing actually writes to `~/.deeppairing`, per stance: the
stance itself, the reason you typed, this project's folder name, and
the session id. No code and no diffs — and nothing leaves your
machine either way. One caveat worth stating plainly: a stance is
*your* wording, so if you name a file in it, that name is part of the
stance and travels with it. (We do strip a machine-generated path
prefix from the one key nobody authors by hand — a changeset reject
falls back to the changeset's title, and agents title those after the
file they touched.) Turning publishing back off stops future writes;
it does not withdraw stances already published — use `deeppairing
philosophy remove <concept>` for that.

The narrative trade-off: cross-project reads are a real advantage,
but publishing is now opt-in. And to be precise about what's actually
defensible — the cross-project ledger isn't the moat. Rich cross-session
recall is table stakes now (Copilot/Cursor memory, CodeRabbit
Learnings). What deepPairing focuses on is decision continuity: the
composed review system, and the in-loop pre-execution gate that acts on a
stance (matched by words, not meaning) the moment the agent
re-proposes it — a refused `present_*` call, or a `PreToolUse`
permission prompt before a direct edit lands, in the project where you made the call. We think honesty
about the trust model beats a frictionless poisoning surface.

## "Does it phone home? What's stored where?"

Nothing leaves your machine that you didn't already send to Anthropic.

- **No telemetry.** No analytics endpoints; no usage tracking.
- **No account.** No login; no server we run.
- **Local-only daemon.** Binds explicitly to `127.0.0.1` on its
  per-project port (in `3847-3974`); sibling devices on the same wifi
  can't reach it.
- **Storage on your disk only.** Sessions at
  `.deeppairing/sessions/{id}/`; cross-project ledger at
  `~/.deeppairing/philosophy/v1.json`. Plain JSON; inspect with
  `cat` or `jq`. Remove a stance you no longer hold with
  `node packages/mcp-server/dist/cli/init.js philosophy remove <concept>` (or the ✕ on the
  stance in the Ledger drawer) — the ledger is backed up to a
  timestamped `.removed-<ts>` copy before the delete, so it's
  reversible; no hand-editing required.

The only network egress deepPairing performs is what your MCP client
(Claude Code) does anyway — sending tool results to Anthropic's API.
See [SECURITY.md](../SECURITY.md) for the threat model in full.

## "What's the install size? Cold-clone time?"

- **Plugin (the supported path):** no build. The committed server bundle
  starts with plain `node`. Once the repo is fetched (1.1–1.4 s on a fast
  connection), the daemon and MCP server are up in about 0.4 s on Linux and
  about 1.1 s on Windows.
- **Source build (the developer path):** from a cold pnpm store, install took
  6.0 s (506 packages downloaded), the build took 8.3 s and the demo took 1.9 s.
  With a warm store, install took 2.1 s.

The figures come from 2026-09-27, on Linux (WSL2 ext4, Node 20.20, 16 cores)
and Windows (Node 24.18), using throwaway directories. A slow network, a slow disk, or a first start on
WSL `/mnt/c` takes noticeably longer. If your numbers are dramatically worse,
please open an issue.

**Indicative only.** Once the plugin is installed, its server, the daemon and
the companion are ready in about half a second on Linux and in under 2 s on
Windows. Times vary by machine: an independent re-run on the same kind of setup
was 20–40% slower.

The ranges below are exactly what three runs measured on 2026-09-27, using
throwaway `HOME` and project directories. Your times depend on your network,
disk and machine.

| Step | Linux (WSL2 ext4, Node 20.20) | Windows (Node 24.18, project on a `\\wsl.localhost` share) |
|---|---|---|
| Fetch the repo (what `/plugin marketplace add` downloads) | 1.1–1.4 s | not measured |
| Plugin server and daemon up, MCP `initialize` answered | 406–428 ms | 1047–1113 ms |
| Companion page served | 467–489 ms | 1234–1307 ms |
| First artifact visible in the companion | 487–514 ms | 1349–1482 ms |
| A companion comment reaches Claude's `check_feedback` | 509–538 ms | 1644–1741 ms |
| Sample demo from the shipped bundle (`node claude-plugin/server/demo.mjs`) until the companion is ready | 0.76–1.14 s | 2.8–4.5 s, one 48 s outlier (sandbox temp dir on the `\\wsl.localhost` share) |
| Source build, cold pnpm store: clone, install, build, demo | 1.4 + 6.0 + 8.3 + 1.9 ≈ 18 s | not measured |
| Source build, warm pnpm store | 1.3 + 2.1 + 8.3 + 1.9 ≈ 14 s | not measured |

How these were measured:

- **Plugin rows:** the times are from launching the plugin's `server.mjs` with
  plain `node`. A scripted MCP client stood in for Claude Code and an HTTP
  client stood in for the browser. A separate headless-browser check confirmed
  that the companion renders the artifact.
- **What they leave out:** installing the plugin inside Claude Code, Claude
  Code's own start-up, and the model's thinking time.
- **Cold install:** it downloaded 506 packages on a fast connection. A slow
  network adds to it.
- **WSL `/mnt/c`:** a first start there is much slower; see
  [troubleshooting](troubleshooting.md#claude-codes-mcp-startup-times-out-on-mntc).

## "Is it stable enough for daily use?"

Pre-1.0 honest answer: it works for the team that built it on real
projects, but it's not battle-tested. Over 3,000 tests, an explicit threat
model in SECURITY.md, a fully-live accessibility gate (axe, zero
disabled rules), strict TypeScript throughout, atomic writes on the
data plane, structured error codes — the foundations are solid. The next ~weeks are about
real-user signals telling us where the false-positive rate, the
companion-UI ergonomics, and the agent-protocol seams are
under-baked.

If you try it, the most useful feedback is "the rejection-block
fired on something it shouldn't have" — that's the signal that
shapes the next milestone.

## "How do I understand what the agent actually changed?"

Every feature or autonomous run ends with a **debrief** artifact: the
narrative of what changed and why, the calls the agent made without you
(each with the alternative it weighed), what still needs your eyes, what
it deferred, and an ask-anything thread. It's the comprehension surface —
the point is to *understand* the change, not just approve a diff. For the
other direction — understanding code that already exists ("how does auth
work here?") — the agent narrates a read-only **explainer**: an ordered
walk-through with each section anchored to the real code. When you ask for a
review (such as a PR, design, or doc), the agent leads with an HTML page.

## "Where's the roadmap?"

Open in [Issues](https://github.com/mitchjablonski/deepPairing/issues)
once we have ~10 active users. Pre-launch we're deliberately not
publishing one; council reviews kept landing "wait for real-user
signals before prioritizing the next bundle." The deferred items
from the launch reviews — opaque cursor refactor, second prompt,
secret-shape redaction (not just warning), three-process daemon
collapse — are in the issue tracker tagged `post-launch`.

## "Does it work with [Cursor / Cline / Continue / etc.]?"

Yes, through the standalone CLI. Run
`npx -y deeppairing setup-agent --agent codex` in your project. Other
`--agent` values are `cursor`, `copilot`, `opencode` and `generic`. It adds a short marked block to that agent's
instruction file (`AGENTS.md`, `.cursor/rules/deeppairing.mdc`, or
`.github/copilot-instructions.md`) telling the agent how to run
the guide, which prints the review protocol. No MCP
setup is needed. Verified so far: live acceptance with a Gemini agent,
plus public npm and hosted browser checks
([#681](https://github.com/mitchjablonski/deepPairing/issues/681#issuecomment-7503188466)).
Connecting and authenticating each agent stays with that agent.

Claude Code has the fullest integration (plugin, hooks and the stance
gate). The MCP server itself is host-agnostic, but we have only
verified it in Claude Code; other MCP clients (Cline, Continue and
similar) are unverified. Reports of it working or breaking are welcome.

The companion web UI is independent of the host: once any client
registers a session with the daemon, the UI renders the artifacts and
broadcasts events normally.

## "I want to contribute. Where do I start?"

[CONTRIBUTING.md](../CONTRIBUTING.md). TL;DR: `good first issue` label
on the issue tracker; design discussions in Issues before
large refactors; fakes over mocks for tests; one concept per commit.
