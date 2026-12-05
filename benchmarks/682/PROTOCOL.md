# #682 protocol v3: anchor task only (frozen)

This file is the frozen protocol for the #682 anchor-task benchmark. It supersedes protocol v2 on
issue #682 and folds in Sol's 12-05 review: an identical opening message, a reserved
clarification, frozen ceilings, and clock definitions. Changing anything here after the first
trial requires a new protocol version on the issue.

Scope: Mitch decided on 12-05 to run Task 1 only. Task 2 (retention) is out of scope.

## Setup
- **Agent:** Gemini, from its own session, with no MCP. It uses only each tool's documented
  CLI and guide.
- **deepPairing:** installed from the CI tarball pair (`install-tarballs-<sha>`) at a pinned
  main SHA. Hashes are verified with `sha256sum -c SHA256SUMS`.
- **lavish-axi:** installed through its documented `npx` route, with the version pinned and
  recorded.
- **Clean starts:** each trial begins with a fresh agent conversation and a clean temp project
  copied from `fixture.html`.
- **Order:** three trials per tool, counterbalanced as A B B A A B (A = deepPairing,
  B = lavish-axi).

## Reviewer script
1. **Pointing.** The reviewer points at the target edge on the rendered diagram: the edge
   label element if the surface can anchor to it, otherwise the `Exporter` node. Record
   which target was used, and whether the surface could isolate the edge, as observations.
2. **Opening message.** It is identical for both tools, with no quoting:
   `route this through the cache instead`.
3. **Clarification 1,** sent only if the revision misses. This is the only place the label
   is quoted: `the "nightly export" edge`.
4. **Clarification 2,** sent only if it still misses: `the edge from Scheduler to Exporter`.
5. **After clarification 2,** a further miss ends the trial as a wrong revision.

## Ceilings (frozen)
- **Wall clock:** 15 minutes per trial, measured from when the reviewer submits the opening
  message: the same event that starts the warmed-review clock (see Clocks).
- **Agent turns:** at most 6 per trial. A turn is one agent response that ends with a
  revision or a question to the reviewer.
- **Hitting either ceiling** ends the trial as a **timeout**.

## Outcomes
Each scheduled trial has exactly one outcome:
- **hit:** `score.mjs` reports `targetHit: true`;
- **wrong revision:** a miss after clarification 2;
- **timeout:** a ceiling was reached;
- **setup failure:** install or first render failed. Record the error verbatim.

All three scheduled trials per tool (six in total) stay in the denominator. Timeouts and setup failures are
reported separately from wrong revisions. Collateral is reported for every revision, whether
it hit or missed.

## Counts (each recorded separately)
- Typed characters: opening message, clarification 1 and clarification 2.
- Gestures: clicks and selections, counting **failed gestures** (missed or rejected anchors)
  as well as successful ones.
- Agent turns.
- Wall time to the correct revision.

## Clocks
- **Install-to-first-review** (once per tool, not per trial) runs from the first install
  command until the fixture first renders in the review surface.
- **Warmed review** (per trial) starts when the reviewer submits the opening message. It
  stops when the revision that `score.mjs` scores as a hit is presented, or when the trial
  ends for any other reason.

## Reporting
Post the following on #682:
- tool versions and commits, agent and model, OS, Node and npm;
- per-trial outcome, counts and `score.mjs` JSON;
- sanitized screenshots.

Never include credentials or raw agent transcripts. Claims stay directional: three paired
trials on one task support nothing beyond "in our test…".
