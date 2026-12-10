# Cross-project inbox: design memo (v0.1.85 design, v0.1.86 build)

**Status:** design. The visual prototype is on `opus/inbox-prototype` (`/?proto=inbox&variant=a|b|c`) and is not for merging.

## Problem

A user who runs agents in three repos has three companion tabs, because each project has its own daemon on its own port. The only cross-project signal today is the project switcher's amber "waiting" badge. We want one list of what needs the human, across every project and session. Each row should name the project, the session or worker, and the artifact, and one click should open that artifact, preferably in the focus view (`?session=…&artifact=…&view=focus`, #838).

## What exists today (on main at `9675fd90`)

| Piece | Evidence | What it gives us |
|---|---|---|
| Peer discovery | `packages/mcp-server/src/daemon/create-daemon.ts:814` (`GET /api/projects`), `:832` (`sweepProjects`) | The daemon probes all 128 ports in its window. Each live peer answers `/api/daemon-info`, so we learn `projectRoot`, `port`, `projectHash`, `label` and `isSelf`. Results are cached for 35s (`:808`), with a 2s floor for `?fresh=1` (`:819`). |
| Disk enrichment in the sweep | `create-daemon.ts:851` → `src/store/context-bank.ts` `summarizeProject` | `lastActivity` and `openDecisionCount` per peer, read from the **peer's disk** rather than from its daemon. |
| Switcher badge | `web/src/components/ProjectSwitcher.tsx:105` (`otherWaiting`), 30s poll at `:73`, fresh read on open at `:77` | It sums `pendingCount` across the other projects. |
| **Bug: the badge is always 0** | `src/daemon/lifecycle.ts:129` `probeDaemonIdentity` returns only `{pid, projectRoot, startedAt, version}`, so `create-daemon.ts:860` never sees `identity.pendingCount` | Verified with two sandboxed daemons: B's `/api/daemon-info` reported `pendingCount: 1` while A's `/api/projects?fresh=1` reported `0` for B. **The existing cross-project signal is dead on main.** The fix is to pass `pendingCount` and `unansweredQuestionCount` through the probe. It should ship as its own small PR before the inbox. |
| Cross-project item data | `src/http/routes.ts:1123` `GET /api/context-bank` → `context-bank.ts:444` `scanProject` | It walks the disk of every project in `~/.deeppairing/projects.json`, live or not, and never contacts another daemon. Per session it returns `openDecisions[]` (with `artifactId` and `title`), `draftReviewCount` (a count only), `unansweredQuestionCount`, and salience. It is hash-gated (verified: 403 without `X-Project-Hash`). |
| **Gap: the bank's "needs you" is not the attention model's** | `context-bank.ts:570` counts only `changeset`/`code_change` as draft reviews; `:585` `needsYou = open.length + draftReviewCount` | Verified: a draft **plan** in a peer reads as `salience: quiet`, `draftReviewCount: 0`. Plans, specs, findings and pages are invisible to the bank. |
| The one attention model | `web/src/lib/attention.ts:195` `computeAttention`, `:316` `orderedPendingArtifacts`, `:162` `byConsequence`, `:133` `BLOCKING_REVIEW`; `web/src/lib/pending.ts:33` `REVIEWABLE_TYPES` (parity with `create-daemon.ts:733` `PENDING_REVIEWABLE`) | It defines Decide (a draft of a reviewable type), the blocking tier (decision, plan, changeset, code_change, delegate brief), and the order: most consequential first, then oldest. |
| projectRoot → port join, and navigation | `web/src/stores/contextBank.ts:105` (also reads `/api/projects`), `:202` `hostForProject`; `ContextBankView.tsx:336` `location.assign(http://localhost:PORT/?session=…)`; `connection.ts:1531` `switchProject` is a full navigation (D5) | The cross-project join and the cross-port navigation pattern already exist. We reuse them. |
| Worker label | `packages/shared/src/schemas/artifact.ts:272` `presentedBy` | It is on disk in `artifacts.json`, so the bank can surface it. |
| Origin policy | `src/http/origin-policy.ts:23` CORS allows `vscode-webview://` only; `:49` WS origin must match its own loopback host; `src/http/guards.ts:83` loopback-Host guard | A companion page **cannot** read another daemon's API from the browser (verified: no `Access-Control-Allow-Origin` for `Origin: http://localhost:<other port>`). Any aggregation has to happen server-side. |

## Data flow (proposed)

```
companion tab (project A, port pA)
  ├─ GET /api/projects            (ungated, existing)  → live peers: root, port, hash, version, pendingCount  [after the probe fix]
  └─ GET /api/context-bank        (hash-gated, existing; extended) → per project → per session → pending[] items
         └─ daemon A reads every registered project's .deeppairing/sessions/*/artifacts.json from DISK
client joins on projectRoot (samePath) → InboxItem[] → ordered → rendered in the switcher (variant A)
click → same project: select in place (dp:focus-artifact) | other live project: open its focus view in that project's tab
```

**No cross-daemon fetch for item data.** We follow the bank's existing rule: read peers from disk, and use the live sweep only to learn liveness and ports. A wedged peer can't stall the inbox. Host, CORS and WS origin checks don't change. Daemon-to-daemon traffic is still only the identity probe.

The **current project** comes from the tab's live store via `computeAttention`, not from the bank, so the rows for the project you're looking at are always fresh. Peer rows can be stale by up to the cache TTL (see below).

## API change

1. **Fix** `probeDaemonIdentity` to pass `pendingCount` and `unansweredQuestionCount` through. This revives the badge, and it gives a live count to cross-check against the disk list.
2. **Extend** each `BankSession` in `/api/context-bank` with an optional `pending: BankPendingItem[]`:
   `{ artifactId, type, title, createdAt, presentedBy?, stakes?, tier: "blocking" | "review", flags?: ["possible-secret"] }`.
   It is computed with the **same predicate as `isDraftAwaitingReview`**: `status === "draft"` and a type in `PENDING_REVIEWABLE`, plus the delegate-brief marker for the tier. A parity test should pin that, for a peer with no pending writes, `pending.length` equals the peer's daemon `pendingCount`. The field is optional for backward compatibility, and an older daemon simply has none.
3. Optionally, a `?pendingOnly=1` mode that skips one-liner derivation and supersede flagging, and scans only live projects plus a cheap read of offline ones. That way polling the inbox doesn't pay for the whole bank. See the cost question below.

We don't add a new endpoint, a new artifact type or a mutation route, and **we don't put items in `/api/projects`** (see Security).

## What counts as an inbox item

| Counted (the human's turn) | Not counted |
|---|---|
| A draft decision, plan, changeset, code_change or delegate brief (**blocking an agent**) | Unanswered questions **you** asked (the agent's turn). They get a muted footer count ("2 questions you asked are waiting on agents"), the same split as `context-bank.ts:56` and `pending.ts`. |
| A draft spec, research or page (**review when you can**) | Read-lane drafts (explainer, debrief, reasoning), `revised` (the agent owes a revision), requests, and preflight holds (answered in the terminal) |
| A possible-secret flag, as an annotation on the item | Ended standalone reviews (#711). The daemon excludes them (`create-daemon.ts:737`) and the bank must too. |

Demo or sample sessions are labelled and never hidden (the bank's `fixtureLike` rule).

## Ordering

1. Actionable before offline: rows from projects with a live daemon come first, and offline projects get their own trailing group.
2. Then the blocking tier before review (`byConsequence`'s `TIER`).
3. Then oldest first within a tier, meaning the agent that has waited longest. Ties break on project label, then id.

High stakes is **not** a sort key, which matches `computeAttention`; a "high stakes" label on the row covers it. The current project is not pulled to the top. It is marked "here" and sorts with the rest, so the list answers "what needs me" rather than "what's in this tab".

## States

- **Empty:** "Nothing needs you", plus what was checked ("3 projects, 5 sessions checked · 1 project offline"), so an empty list is believable. The badge disappears, never showing an amber 0.
- **Offline project** (in the registry, but no daemon in the sweep): its items are shown from disk, greyed, with no pointer cursor, and the row says "Offline — start Claude Code in docs-site to act". Only a project's own daemon can write to it (the `ContextBankView.tsx:326` precedent).
- **Stale (older) daemon:** the sweep's `version` predates the focus view, so the row says "older daemon (v0.1.80) · opens the full companion". The link drops `view=focus`, and on a pre-#841 daemon it drops `artifact` too.
- **Stale data:** the header shows "updated 12s ago · refresh". A refresh calls `?fresh=1` on both endpoints, which stay behind their 2s floors. When a row's artifact has already settled by the time you click it, the focus view shows its settled banner ("Claude has it from here"), which is honest and needs no extra work.
- **Port reuse race:** between the sweep and the click, a port can come to serve a different project. The link carries `&project=<hash>`, and the target tab checks it against its injected hash. On a mismatch it shows "This port now serves <label>" instead of a wrong "not found".
- **Degraded project** (the sessions directory is unreadable): a single row says the project couldn't be read. It is never silently dropped.

## Security notes (for the Codex review)

1. **Keep `/api/projects` free of session data.** It is exempt from the `X-Project-Hash` gate *because* it returns no session data (`routes.ts:368`). Titles, session names and worker labels are session data, so they go behind the hash gate in `/api/context-bank`. Existing residual: `/api/projects` already exposes counts, `lastActivity` and absolute `projectRoot` paths ungated. Local processes can read it, browser pages can't (CORS), and the probe fix adds two more counts.
2. **Cross-project read authority.** A project's hash is non-secret (`/api/daemon-info` hands it out), and that one hash unlocks every registered project's pending titles. The bank already does this for decision titles. Any same-uid process can read the files directly (the accepted residual in `origin-policy.ts`). **But `vscode-webview://` passes CORS**, so any VS Code webview that can reach loopback can read the cross-project bank with the hash. Proposal: require the **bearer** on `GET /api/context-bank`. The SPA and the VS Code companion already hold the token, so the cost is small.
3. **No new daemon-to-daemon HTTP.** Item data comes from disk, and Host, CORS and WS origin guards are unchanged.
4. **Navigation is built on the client from validated parts.** The host is the literal `localhost`. The port is an integer from the sweep, checked against `[PORT_BASE, PORT_BASE + PORT_SPAN)`. The ids go through `encodeURIComponent`. A server-supplied URL string is never followed. A crafted `artifacts.json` in a registered project (titles and ids are file-controlled) must not inject markup: React-escaped text only, no `dangerouslySetInnerHTML`.
5. **Opening a peer tab.** `window.open(url, "dp-" + hash)` reuses one tab per project, so no composer draft is lost to a navigation. Question: can we keep the named-target reuse **and** `noopener`? If we can't, the peer page gets a cross-origin `window.opener`, a reverse-tabnabbing surface between our own pages. That is low risk, but it should be a decision rather than an accident.
6. **Cost.** Today the bank never polls (`stores/contextBank.ts` header). The inbox wants a 30s poll per visible tab: a synchronous disk walk over every registered project, shared across tabs by a 20s TTL. A drive-by page can trigger requests but can't read the responses, and the 2s `fresh` floor holds. Is that enough, or should `pendingOnly` also cap the number of projects and sessions?

## Variants (prototype)

| | Where it lives | Notes |
|---|---|---|
| **A, switcher becomes the inbox** | The existing switcher button: amber count, then on click an inbox list above the project list | No new chrome, and it is where the prior memo says the aggregator belongs. On phones it opens as a sheet. |
| **B, dedicated view** | An "Inbox N" header button opens a full-page list grouped by tier, with explicit "Pick an option ↗" buttons | It is the most legible and has room for the offline and older-daemon notes, but it is a whole view to enter and leave. |
| **C, slim persistent rail** | A 44px left rail of project tiles with counts, which expands to a 288px list. On phones it becomes a one-line "NEEDS YOU 5" strip. | Always visible, but it adds persistent chrome next to the session sidebar, against the S2 chrome trim. |

Cursors are honest throughout: `→` means it opens here; `↗` means it opens another project's tab or the full companion; offline rows have no pointer and say why. Nothing sits near the composer.

**Recommendation: A**, with C's phone strip as the phone treatment if A's sheet feels heavy. A turns a badge people already see into the list, adds no persistent chrome, and keeps the aggregator in ProjectSwitcher as decided. **Reconcile it with the Threads button** (`App.tsx:953`), which has its own amber cross-project needs-you total. Two amber numbers side by side that disagree (Threads counts sessions, the inbox counts items) is the worst outcome. The inbox count should become the one amber number, and Threads should keep its role ("where did I leave off") without an amber badge.

## Build order (v0.1.86)

1. Probe fix plus a test (revives the badge).
2. The bank's `pending[]`, a parity test against `pendingCount`, and the exclusion of ended standalone sessions.
3. Bearer on `/api/context-bank` (if Codex agrees).
4. Variant A in ProjectSwitcher, the client join and ordering in a pure `lib/inbox.ts` (testable without a DOM), and the `project=` mismatch check in the target tab.
5. Reconcile the Threads badge.
