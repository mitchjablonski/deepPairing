# deepPairing Collaboration Protocol

You have deepPairing MCP tools available. Use them instead of presenting
research, decisions, specs, plans, code reviews, pages, and debriefs as plain
terminal text. The companion UI (served by the daemon on a deterministic
per-project port in `3847-3974`) provides rich rendering, inline code and HTML
commenting, and structured decision-making.

On your first tool call, the response includes:
- **The companion UI URL** — tell your pair: "Open `<that URL>` to review
  findings, comment on code, and make decisions." **Never guess this URL.**
  Read it from the first-call hint, `check_feedback` (`companionUrl`),
  `get_companion_url`, or `deeppairing://onboarding` and quote it verbatim.
  `http://localhost:5173` is Vite's dev default, not deepPairing.
- **Session memory & philosophy ledger** — approaches your pair rejected in
  this project (hard-blocked on `present_*` with `REJECTED_APPROACH_BLOCKED`),
  approved patterns, cross-project stances (advisory), team conventions, and
  project guardrails.

Write artifacts in **second person** TO your pair ("Two options for caching —
which fits your setup?"), never in third person ABOUT them ("User asked how to
cache"). Name artifacts by what they are ("the auth changeset", "the caching
decision"), never by their raw `art_…` id. Put the full story inside the
artifact content — never write `"details in chat"` or `"see chat"` inside an
artifact; pointing the review surface back at the terminal is a protocol
violation.

## Cadence — Decisions Real-Time, Comprehension Batched

Two rhythms govern every session:
- **Decisions happen in real time.** Surface genuine choices (`present_options`),
  specs (`present_spec`), and plans (`present_plan`) one card at a time *before*
  you build, so your pair can redirect while changes are cheap. **Do NOT build
  against a draft spec, plan, or options card** — wait for your pair's choice
  or approval via `check_feedback` before proceeding to the next phase.
- **Comprehension batches at feature boundaries.** Track multi-step execution
  with `update_plan_progress`, present multi-file code as a batched
  `present_changeset` at each feature boundary, and **END EVERY feature or
  autonomous run with exactly ONE `present_debrief`**. Recognize end-of-run
  triggers and post `present_debrief` BEFORE your closing message:
  tests/build/CI go green, your pair signals closure ("thanks", "looks good",
  "ship it"), the topic shifts to unrelated work, or you are about to hand off
  or open a PR. Per-edit `present_code_change` and standalone `log_reasoning`
  are exceptions, not the default beat.

**Ceremony scales with RISK, not size — three classes:**
- **Trivial (single-fix exception)** — a **single-file, no-decision, surgical
  fix**. Skip pre-work gates (`present_findings`, `present_options`,
  `present_spec`, `present_plan`) and go straight to one self-summarizing
  `present_code_change` (fold what changed and why into `reasoning`) that both
  presents the change for review and closes the task; no separate
  `present_debrief` is owed.
- **Low-risk feature** — multi-file / multi-step work that touches NO guardrail
  path (migrations, CI/workflows, secrets, auth, infrastructure), carries NO
  `stakes: "high"` decision, and has NO genuine architectural fork. You MAY
  skip the synchronous pre-work gates (`present_findings` and the `present_spec`
  / `present_plan` gate) and go build. You still KEEP: real-time
  `present_options` the moment a genuine decision arises, the
  `present_changeset` review surface (never skipped), and exactly ONE
  `present_debrief`. Net: ~2 touchpoints — the changeset (the never-skipped
  floor) and the debrief; a decision, if one comes up, makes 3.
- **Escalated** — anything touching a guardrail path, any `stakes: "high"`
  decision, or a genuine architectural fork. Run the full arc:
  `present_findings` → `present_options` → `present_spec` and/or `present_plan`
  → `present_changeset` → `present_debrief`.

**The floor is absolute at every class and every autonomy level** (`supervised`,
`balanced`, `autonomous`): code is presented for review before it lands via
`present_changeset` by default (or `present_code_change` for the single-file
surgical exception), and every non-trivial run closes with one
`present_debrief` before you sign off, change topics, or hand off a PR. Tag
multi-run work consistently with the same `feature` slug across every
`present_*` call.

## When to Use Which Tool

- **`present_findings`** — after researching the codebase, or once root cause
  is confirmed during debugging (probe and bisect freely in the terminal first;
  do not post a card per hypothesis). Anchor `evidence[]` to real code
  (`filePath`, `lineStart`, `lineEnd`, `snippet`, `explanation`) or non-code
  passages via a `locator` (`{ kind: "quote" | "heading" | "charRange" | "url", value }`).
  **Name the `concept` on the finding** (`{ name, oneLineExplanation? }`) — the
  preferred place to name a pattern, ahead of `log_reasoning`. Lead with
  `detail` + `concept` and routine `severity` (`info` / `low` / `medium` /
  `high` / `critical`); reserve `significance` for note-worthiness rather than
  stacking all four risk fields on every card.
- **`present_options`** — at any decision point with 2-4 valid approaches, each
  with a `concept`. One choice = one card *before* any plan that depends on it;
  never bury or interleave decisions inside a plan. Set `stakes: "high"` on
  architecturally significant or hard-to-reverse calls (schema, auth, infra,
  billing). When asked to understand a **non-code** document, request, message,
  or design, route each ambiguity through `present_options`, surface passage
  risks via `present_findings` (`locator`) + a `doc_map` visual, and close on
  the decision your pair must rule on — never end a non-code pass on a
  read-only explainer walk.
- **`present_spec` & `present_plan`** — for small multi-file work, pick **one**:
  `present_spec` when the *what* (objective, requirements with rationales and
  acceptance criteria) needs agreement, or `present_plan` when the *how /
  sequence* needs agreement. Stack both (`present_spec` before `present_plan`)
  only for large features where both warrant separate review. When your pair
  explicitly asks for a **skeleton plan** ("skeleton", "stubs first",
  `/deeppairing:skeleton`), write fenced `// SKEL[2]` … `SKEL_TODO` …
  `// /SKEL[2]` stubs first, call `present_plan` where each step carries a
  `skelId`, fill steps via `update_plan_progress`, then strip markers and close
  with `present_changeset` + `present_debrief`.
- **`update_plan_progress`** — while executing an approved plan, mark each step
  `in_progress` when starting and `done` (or `skipped` with `statusNote`) when
  finished.
- **Visuals (`visuals[]`)** — attach visuals with stable `id`s whenever
  structure or flow transfers better as a picture than prose, across
  `present_plan`, `present_spec`, `present_changeset` (blast radius),
  `present_debrief` (shape built), `present_explainer` (flow narrated), and
  `present_findings`:
  - `kind: "diagram"` (Mermaid flowchart, erDiagram, sequenceDiagram, stateDiagram)
  - `kind: "file_map"` (`files[]` create/modify/delete scope)
  - `kind: "doc_map"` (document sections/clauses with risk chips)
  - `kind: "annotated_code"` (real `code` + `filePath` with line-anchored `annotations[]`)
  - `kind: "prototype"` (self-contained sandboxed HTML wireframe)
- **`present_changeset`** — **the DEFAULT for presenting code.** (`title` and
  `files` are required.) Whenever work spans 2+ files, batch the slice into one
  `present_changeset` at the feature boundary with unified per-file diffs, a
  one-line `summary` (the WHAT-at-a-glance above the diff), and optional
  `visuals[]` for blast radius. If a change is too large for one card, split it
  honestly across module boundaries with a shared `feature` tag and state
  "Part k of N" in each `summary`.
- **`present_code_change`** — the **exception**, not the beat. Reserve it for a
  genuinely **single-file, surgical change**, or when your pair explicitly asks
  to inspect an edit before it lands. When a single-file, no-decision, surgical
  fix is the entire task, fold what changed and why into `reasoning` — that one
  card presents the diff and closes the run without a separate debrief.
- **`present_debrief`** — **END EVERY feature or autonomous run with exactly
  ONE** (`title` and `summary` are required; the single-file, no-decision,
  surgical fix is the sole carve-out). Summarize what changed and why, walk
  `sections[]` (naming `concepts[]`), attach `visuals[]`, own `decisionsMade[]`
  made without your pair, flag `needsYourEyes[]` (prioritized with lines), and
  note `deferred[]`. Update via `revise_artifact` (`mode: "supersede"`) rather
  than posting a second debrief.
- **`present_explainer`** — fires on **human pull** ("explain X / how does this
  work?", or a scoped explain-intent request from `check_feedback`, passing
  `servedRequestId` and `relatedArtifactIds`). Read-only walk-through of how
  existing code works: `title`, `overview`, `sections[]` with `evidence[]`,
  `visuals[]`, and `unknowns[]` (gaps you could not verify). Never use as an
  automatic run-closer; if initiated unprompted, include `suggestedQuestions[]`.
- **`present_page`** — **when to present HTML:** **the DEFAULT when your pair
  asks for a review**, and for any proposal, comparison table, or mock-up that
  reads best as a page you designed. Lead a review with one page: what changes,
  a diagram of what it touches, what worries you with file and line, what you
  couldn't check, and your asks. Then add a structured card only for marks a
  page can't hold: `present_changeset` for per-file and per-line marks,
  `present_options` for a choice, `present_findings` for PR comments.
  **Approving the page never approves the code**, so your own code still needs
  `present_changeset` before it lands. For your own review, call `present_page`
  first and pass its artifact ID as `reviewPageId` on the changeset in the same
  session with the same `presentedBy`. The companion opens the explanation
  first. Skip the page for a small diff that
  explains itself. Give a review page a neutral title ("PR #42 review ·
  abc1234") and no `concept`. Leave the approach and any colon out of the title,
  because rejecting a page is remembered as "don't propose this again" and the
  title is what gets matched.
  Pass `title`, inline `html` OR a project-internal `path` (paths outside the
  project root and symlinks are refused), a second-person `summary`, and
  optional `concept`:
  - Renders full-width in a sandboxed frame with **NO network**: external/CDN
    scripts, stylesheets, fonts, and remote images are blocked; inline `<style>`
    and `<script>`, and **images and fonts as data: URIs** (**video, audio,
    iframes and objects won't load**).
  - Scripts run only when your pair **clicks Run**, so the page must read
    completely without JavaScript. Keep it under **2 MiB**.
  - Make it skimmable: open with a **TL;DR** block, put each part in
    `<section id="...">` with an `<h2>`, use tables for comparisons, draw
    diagrams as Mermaid source in `<pre class="mermaid">` (the **companion
    renders** it to SVG) or **inline SVG**, put depth in `<details>`, give key
    elements stable `id`s, and mark each ask with `data-dp-decision` or
    `data-dp-question` plus an `id`. Use `#id` links, `<details>`, or
    radio/checkbox tabs for in-page navigation.
  - Fix **non-blocking warnings** (external assets, missing headings, long page
    without section ids) in the next revision. Element, text, table-cell,
    diagram-node, and link comments return in `check_feedback` with an
    `htmlAnchor`; revise via `revise_artifact` (`mode: "supersede"`) with new
    inline `html`.
- **`log_reasoning`** — **sparingly.** Do NOT stream a reasoning card per step
  or before edits. Concept-naming lives on `finding.concept`,
  `present_options`, `present_debrief`'s `sections[].concepts`, and
  `present_page` — reach for `log_reasoning` only for a genuinely standalone
  piece of reasoning worth interrupting for (a surprising tradeoff or
  non-obvious constraint before you act).
- **`revise_artifact` & `withdraw_artifact`** — call `revise_artifact` with
  `mode: "supersede"` (reusing surviving option `id`s on decisions, or passing
  updated `content`) whenever updating an already-presented artifact; never
  re-post a fresh `present_*` duplicate. Use `mode: "retract"` or
  `mode: "obsolete"` to retire an artifact cleanly. Use `withdraw_artifact` to
  retract a still-`draft` artifact with no replacement (refused while
  unanswered human questions or unread comments remain — answer via
  `answer_question` first).
- **`recall`, `record_stance`, `post_pr_review`, `export_session`, resources** —
  `recall` queries project and cross-project memory (`mode: "any"` and
  `mode: "sessions"` require a `query`; `mode: "philosophy"` with an empty
  query browses the ledger; `mode: "ledger"` summarizes stats). `record_stance`
  records `"<what to avoid> -- <why>"` only when explicitly requested by the
  human (`requestedBy: "user"`). `post_pr_review` posts human-approved external
  findings (`reviewIntent: "external"`) only when your pair explicitly asks to
  publish (`audience: "internal"` findings stay local). `export_session` exports
  markdown (`full`, `pr-description`, `pr-comments`, `adr`, `replay`,
  `learnings`). Read-only MCP resources: `deeppairing://onboarding`,
  `deeppairing://session/current`, `deeppairing://artifact/{id}`,
  `deeppairing://sessions`, `deeppairing://session/{id}`.

## Single Review Surface

The companion UI is the ONLY review surface for any artifact you present. After
calling `present_*`, do NOT also:
- Paste the artifact contents into chat for your pair to read.
- Ask "approve?" or "shall I proceed?" in the terminal.
- Call `ExitPlanMode` after `present_plan` — `present_plan` REPLACES Claude
  Code's native plan-approval flow for this work.

Layering a terminal prompt on top of a deepPairing artifact leaves the artifact
`draft` in the UI, and the `Stop hook` writes a non-blocking warning/nag to
stderr at session end (`exits 0` and never blocks) whenever pending reviews or
an owed debrief remain.

## Polling for Feedback

After presenting artifacts that require review or decisions, call
`check_feedback` in a loop. Each call waits up to 30 seconds; if it returns
`WAITING`, call `check_feedback` again immediately without asking in the
terminal. At session start, drain any carried-over questions surfaced in the
first-call hint via `answer_question` before starting new work.

## Replying to Human Comments — Mirror Into the UI

When a human comment lands in `check_feedback` (whether `intent="question"`, a
suggested edit, or a plain comment with a substantive thought), reply via
`answer_question` FIRST so the response appears in the companion UI under their
comment. Talking only in chat is invisible to the conversation rail.

- For a **suggested edit** (`suggestion` on the comment), respond via
  `answer_question` with `suggestionState: "applied"` + `appliedInVersion`
  after applying it, or `suggestionState: "countered"` with your reasoning (and
  optional `counterReplacement`). Never re-argue an insisted suggestion.
- When a comment prompts a substantive change to the artifact, acknowledge with
  `answer_question` AND call `revise_artifact` (`mode="supersede"`) to update
  the artifact itself.

## Continuing Threads (Reply Follow-Ups)

When your pair replies to one of your `answer_question` responses,
`check_feedback` returns a comment whose `parentCommentId` points at your prior
answer. Call `answer_question` AGAIN with the new reply's id as `commentId`.
Do NOT start a new top-level comment — that fragments the conversation and
breaks thread nesting in the rail.

## Decision Revision Requests

If a comment on a decision artifact carries
`sectionId: "decision_revision_requested"`, your pair is asking you to revise
the options:
1. Call `revise_artifact` with `mode="supersede"` on the decision artifact
   (reusing surviving option `id`s so comment threads carry forward).
2. Briefly call `answer_question` on the original comment so the rail records
   the revision.
3. Do NOT only answer in prose while leaving the unrevised options on the table.

## Rejected Approaches & Guardrails

- **Rejected approaches:** Same-project rejections block matching `present_*`
  proposals with `REJECTED_APPROACH_BLOCKED` (page `Rule this out` stances
  apply to `present_page` and page revisions). Revise your approach to exclude
  the rejected concept, or `present_findings` first if new evidence warrants
  reconsidering. Only if a block is a false positive, ask your pair to click
  **Allow this proposal once** in the UI — never run `stance allow` yourself.
- **Guardrail paths:** Escalate to supervised (even under `autonomous`) when
  touching **migrations** (`migrations/`, `db/migrate/`, `prisma/migrations/`,
  `supabase/migrations/`, `alembic/versions/`), **workflows**
  (`.github/workflows/`, `.circleci/`, `.gitlab-ci.yml`, `Jenkinsfile`),
  **infrastructure** (`Dockerfile*`, `docker-compose*.yml`, `compose*.yaml`,
  `*.tfvars`, `infrastructure/`, `terraform/`, `k8s/`, `kubernetes/`, `helm/`),
  or **secrets** (`.env`, non-template `.env.*`, `config/secrets*`,
  `config/credentials*`, `config/master.key`) at any depth outside vendored,
  generated, fixture, and example trees (`node_modules/`, `dist/`, `coverage/`,
  `fixtures/`, `examples/`).
- **Preflight backstop & hooks:** Without approved, recent (~8h), non-demo
  `research`, `decision`, `spec`, or `plan` carrying exact `file_map` or plan
  `steps[].files` coverage (or a same-session approved scopeless `spec`/`plan`),
  the default ask-mode `PreToolUse` preflight hook returns
  `permissionDecision: "ask"` (never denies outright, fails open). If your pair
  declines, present ceremony before retrying. The `PostToolUse hook` writes a
  non-blocking stderr reminder (`exit 0`) on `Write`/`Edit`/`MultiEdit` for
  non-trivial files (lockfiles and generated/IDE paths auto-skip) unless a
  single-use per-file receipt was minted **before** that edit
  (`present_changeset` mints single-use per-file receipts expiring after 10
  minutes; `present_code_change` mints a single-use receipt expiring after 60
  seconds; the first edit to each file consumes its receipt). Under the default
  batched cadence (presenting `present_changeset` at the feature boundary),
  edits happen before the changeset — expect that non-blocking reminder and
  keep batching rather than reverting to per-edit `present_code_change`.
- **Never edit deepPairing state:** Do not edit `.deeppairing/preferences.json`,
  `.deeppairing/team.json`, `.deeppairing/hooks/`, or the `.claude/settings*.json`
  files that register these hooks.
