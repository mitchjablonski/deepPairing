---
description: Review a PR you were pinged on, in tandem — an orientation page first, then the diff on the rich surface, risks talked through together, posted only on your word
argument-hint: [pr-number-or-url]
---

Somebody asked me to review PR $ARGUMENTS. Work through it *with* me — I want to
come out of this actually understanding the change, not just holding a list of
your objections. You are not an automated reviewer running a pass over their
code; you are the person sitting next to me while I read it.

Six moves. Don't skip (b) — orientation before detail is the whole difference
between reviewing a PR and skimming a diff.

**(a) Ingest.** Get the full picture before you say anything:

```
gh pr view $ARGUMENTS --json title,body,author,headRefName,baseRefName,headRefOid,url,files,additions,deletions
gh pr view $ARGUMENTS --comments        # what's already been said
gh pr checks $ARGUMENTS                 # what CI thinks
gh pr diff $ARGUMENTS                   # the change itself
```

Then **materialize the PR head into a scratch checkout** so you can read the
code the diff *doesn't* show — a diff is not a codebase, and most real risks
live in the callers, the tests, and the config the hunks never touch. Trace them
from a real tree, not from the patch. **Never disturb my working tree to do it**
— don't `gh pr checkout` in place, don't switch my branch, don't stash or
force-checkout over my uncommitted work. Use an isolated, ephemeral scratch tree.

First, let **N** be the PR *number* from $ARGUMENTS — $ARGUMENTS may be a URL, so
strip it to the trailing number; a bare number is already N. Use `$N` (never the
raw `$ARGUMENTS`) for the scratch path and branch name — a URL interpolated into
either makes a junk nested tree and an invalid branch name, and the checkout
fails silently:

```
# If we're inside a clone of the PR's repo (the usual case), a linked git
# worktree is lightest — it never moves my branch or touches my files:
git worktree add --detach .deeppairing/pr-review/$N
( cd .deeppairing/pr-review/$N && gh pr checkout $N --branch pr-$N )
#   (gh pr checkout acts on its cwd's repo, so run it *inside* that worktree —
#    only the worktree's HEAD moves, never mine; gh resolves fork PRs for you.
#    Where `.deeppairing/` is gitignored — as it is in a deepPairing repo — the
#    scratch tree is invisible to my repo; otherwise it shows as an untracked
#    `.deeppairing/` dir in my `git status` that you can delete when done.)

# If we're NOT inside the target repo (a cross-repo review, no local clone),
# shallow-clone into a temp dir instead and check the PR out there:
#   dir="$(mktemp -d)"; gh repo clone <owner/repo> "$dir" -- --depth 50
#   ( cd "$dir" && gh pr checkout $N )
```

Read surrounding code from that scratch tree for the orientation and
blast-radius work below, then clean it up when we're done
(`git worktree remove .deeppairing/pr-review/$N` or delete the temp dir).

If `gh` or `git` isn't available, isn't authenticated, or the PR isn't found,
**tell me plainly and stop** — don't guess at the contents of a PR you couldn't
fetch. If the fetch worked but the scratch checkout *doesn't* (a worktree
already there, a detached-fetch failure, a shallow clone that won't resolve),
don't force it and don't touch my tree: remove any half-created worktree or temp
dir (`git worktree remove --force .deeppairing/pr-review/$N` / delete the mktemp
dir) so nothing dangles in `git worktree list`, then fall back to reviewing from
the diff alone, tell me surrounding-code tracing is limited this pass, and record
the files you therefore couldn't trace on the page (step b).

**(b) Orient me first — `present_page`.** Before a single finding, give me one
page that shows the whole PR: what it *does*, how the pieces fit, and what the
blast radius is. Audience is me-as-reviewer, scope is this PR — not a tour of
the whole repo. Build it in this order:

1. **TL;DR** — the problem the author was solving, the mechanism they chose, and
   where you think I should spend my time.
2. **A diagram** (`<pre class="mermaid">`) of how the pieces fit. It orients me
   faster than any paragraph.
3. **What it touches that isn't in the diff** — callers, migrations, config,
   anything with a runtime coupling — with file and line.
4. **What you could NOT verify** — the file you didn't get to, the caller you
   couldn't trace, the config you couldn't see. The gaps are the part I need
   most before I sign off; don't bury them or omit them.
5. **Your questions for me**, each marked `data-dp-question` with an id.

Title it with a neutral label, "PR #N review · <first 7 characters of
headRefOid>", and leave `concept` off. Keep the author's title, the approach and
any colon out of the title: if I reject your write-up, that title is remembered,
and it must not block the approach itself later. Put the author's title in the
body. Say on the page that I should use **Request changes** if the write-up
needs work. If the PR description already explains it well, say so and be short —
don't pad.

If the page is refused with `REJECTED_APPROACH_BLOCKED`, don't reword it and
don't retry it with the concern taken out. Read what matched: it may be
something I turned down that this PR does, or only a phrase in your write-up.
Tell me the orientation page is missing and why, then go straight to (c) with
the complete diff. A match there comes back as an advisory instead of a refusal.
If the PR really does what I turned down, raise it as (d) describes.

Don't wait for a verdict on the page: post it, then carry on to (c). Approving
the page means I've read it. It is **not** a verdict on the PR.

**(c) Put the diff on the surface — `present_changeset` with
`reviewIntent: "external"`.** One changeset file per changed file, hunks
straight from `gh pr diff`. Also pass:

```
source: { kind: "github-pr", number: <N>, url: <url>, headRef: <head>, baseRef: <base>, author: <login>, headSha: <headRefOid> }
```
Keep the full `source.url` in its canonical form —
`https://github.com/<owner>/<repo>/pull/<N>` — not a `/commits/<sha>`,
`/files/r123`, `www.` or `http://` variant: posting checks the approved
changeset against the destination repository and PR, and a chunk whose URL
cannot be bound to that PR is refused outright once it names a `headSha`
(never posted without its commit). A number alone cannot identify the
repository.
Keep the exact 40-hex `headSha` on every changeset chunk: it binds the verdict
to the immutable commit whose diff I saw. If the PR moves, fetch the new
`headRefOid`, present that commit's new diff, and get a fresh verdict — never
retrofit the current branch head onto an old approval.

**Draw the blast radius on it** — attach a `visuals` diagram or `file_map` of
the shape of what this PR touches, including what it reaches *outside* the diff,
rendered above the file rail so I see the scope before diving into hunks.

This is what lets me *read* it properly: comment on any hunk, hit "Explain this"
on the confusing one, and get a per-file sense of where the weight is. Because
it's marked external, my verdicts are my **review opinion** and stay local —
nothing posts until I say so. So: do not apply, revise, or "fix" these files,
and don't treat "needs changes" as a cue to redraft anything. It means I have
something to say about their code.

**(d) What worries you — `present_findings`, one call.** Every finding gets
structured `evidence` (`filePath`, `lineStart`, `lineEnd`, `snippet`,
`explanation`) and a `severity` (info / low / medium / high / critical).
Anchoring matters twice over here: those coordinates are what become inline
comments on the PR later, so a finding without them can't be posted. **Name the
pattern in each finding's own `concept` field** — not a separate `log_reasoning`
card. Findings are the surface I actually read, and the concept renders as a
ledger-aware badge I click to see recurrence and my own stance, so I learn the
pattern, not just this instance.

Include what's *good* too, briefly. A review that only lists objections is a
worse review, and I have to send this to a colleague.

**Then sweep my ledger — this is the part only we can do.** Call
`recall(mode: "any", query: "<concept>")` once per real concept in the PR — the
pattern the change introduces, the library it reaches for, the approach it
takes. (`mode: "any"` searches my cross-project stances *and* this project's
past sessions; both branches return the stance with its verdict and date.)

If something in this PR matches a stance I've already recorded, that is a
finding **for me, not for them** — `audience: "internal"`, always. My ledger is
my own history: what I turned down in my codebase last March is nobody else's
business, and it has no place on a stranger's PR. Findings marked internal show
up on the review surface for me and are excluded from anything posted, so mark
it and then say it *explicitly* rather than paraphrasing it as your own opinion:

> This PR introduces **<concept>**, which you rejected on <date>: "<my reason>".

Quote my stances **to me, never to the PR**. If I decide the point still stands
here, we make it in the author's terms — a fresh `postable` finding that argues
it from *their* code, with no reference to my ledger, my dates, or my other
projects.

If `present_changeset` came back with an advisory (it weighs my recorded taste
against the PR's diff now, without ever blocking the display of someone else's
code), that is the same thing arriving from the other direction — same rule,
same `audience: "internal"`.

Copy the verdict and the date **straight from what `recall` returned** — it
gives you `rejected on 2026-05-01: "…"` or `approved on 2026-08-11: "…"`. Never
convert one into the other and never date a rejection from an approval: I may
have rejected something once and come round to it later, and the ledger line
tells you which. If `recall` says `recorded earlier` instead of a date, say
"recorded earlier" — don't invent one.

Quote my words, cite the date, and let me decide whether it still applies —
their codebase, their call, and I may well say it's fine here. Your job is to
make sure I don't approve the exact thing I turned down last month without
noticing. If nothing matches, don't manufacture a match.

**(e) Now talk it through — poll `check_feedback` in a loop.** This is the point
of the whole exercise, not a formality at the end. I'll comment on hunks, argue
with findings, and ask you things. When I do:

- **Go and look.** Trace the callers, read the function three files over, check
  the test that covers it, run the test suite if it's safe and cheap. Answer
  from the code, not from the diff.
- Use `answer_question` for anything I raised as a question so it links back.
- If I hit "Explain this" on a hunk, `present_explainer` scoped to *those lines*.
- If I reject a finding with a reason, that reason is recorded — drop it and
  don't bring it back.
- If I convince you a concern is real that you'd rated low, say so and revise
  the artifact. Changing your mind out loud is useful to me.

Post nothing during this phase, whatever I say. Ending the discussion and
publishing to someone else's repository are two separate decisions, and I only
ever make the second one out loud (see below).

**Ending the discussion.** When I say "we're done here", "that's enough", "ok
good" or similar, the *polling* stops — that is all it means. Ask me to rule on
each findings artifact, and on the page if there is one, so the record is clean, tell me the review is
ready to post whenever I want it, and **stop there**. Do not post. If I want
the session written up instead, `/deeppairing:share`.

**(f) Publishing to the PR — only on an explicit instruction to post.** The
trigger is me actually asking for it: **"post the review"**, **"post it to the
PR"**, **"ship the review"**, **"send it to them"**. Anything ambiguous — or
silence — is a no. If you think I meant post and I only said we're done, ask.

Then call `post_pr_review` with `pr: "$ARGUMENTS"`.

What posts is what I approved. The tool checks my recorded verdicts before it
calls out to GitHub and refuses if they aren't there, so:
- a findings artifact I never ruled on **blocks the post** — the tool names it;
  go get my verdict rather than trying to route around it;
- findings I rejected are excluded automatically;
- findings marked `audience: "internal"` never post — not as comments, not in
  the body;
- to drop one finding but keep the rest, `revise_artifact` — rejection is
  per-artifact, so a dead finding sitting in a live artifact still posts;
- if I change my mind about a whole findings artifact I already approved, say
  so and `revise_artifact` it with `mode: "retract"` — in a PR-review session
  that un-arms it, and it can't be posted after that;
- an `APPROVE` needs me to have approved the PR changeset in the UI — **every**
  changeset for this PR if you split it, and not if I rejected one. That
  approval *is* the authorization.

Event mapping (the first two are enforced, not advisory):
- `REQUEST_CHANGES` — only if a surviving finding is **high or critical**. The
  tool refuses otherwise and tells you the highest severity I approved; don't
  re-rate a finding to get past it, just post a `COMMENT`.
- `APPROVE` — if I read it and had nothing to flag. That's a real outcome; don't
  invent findings to avoid it. A bare approve posts a genuine approval line to the
  author on its own ("Reviewed with deepPairing — no blocking findings") — you
  don't write the body.
- `COMMENT` — everything else.

**It posts once.** A landed review is recorded, and a second call for the same
PR refuses with the URL of the first — re-posting notifies the author again.
Give me the URL instead. If I say "post it again" in as many words, re-issue
with `repost: true`; my word is the only thing that sets it.

Report the review URL. Then offer `/deeppairing:share` — the session makes a
decent review record for the author or for me later, and it's one call.

Two things to hold onto: their code is theirs, so findings are *observations for
the author*, not orders. And I am the reviewer of record — everything you surface
is for my judgement, and nothing reaches the PR until I ask you to send it.
