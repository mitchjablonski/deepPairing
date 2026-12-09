# #838 focus view: visual prototype (do not merge)

This is a visuals-only proposal for #838: a chromeless page that shows one artifact. The page has the artifact, its comments and its real review controls. It has no sidebar, queue strip, project switcher or session bar.

Prototype URL: `/?session=<sid>&artifact=<id>&view=focus&variant=a|b|c|c2|c3|c4`

The code is one new component, `web/src/components/FocusView.tsx`, plus two small edits:

- `App.tsx` returns `<FocusView>` after every `LiveApp` hook has run, so connection, hydration and sibling sync work as they do today. Only the shell is skipped.
- `ArtifactPanel.tsx` exports `statusColors`, and `ArtifactDetail` gains a `hideHeader` prop.

The body is the real `ArtifactDetail`, so Approve, Request changes, Respond, Ask and option Select are the live actions.

## Variants

| | Description |
|---|---|
| **A, minimal** | A thin top bar holds the icon, title, status pill and "Open in full companion ↗" (on phones, "Full view ↗"). Below it is the artifact, as in the companion's detail pane. |
| **B, guided** | A, plus one amber "NEEDS YOU" line. It reuses the next-action card's lane and "After:" copy (`lib/attentionCopy`) and adds an imperative ask ("Pick one of 3 options"). At the right is a quiet "2 other items waiting" link (on phones, "+2 waiting") into the full companion. |
| **C, document** | A centered reading column, about 760px wide, on a sheet, like a shared doc. It has a small breadcrumb, the type label, a large title, the status and the ask. The existing sticky review footer is pinned to the bottom of the viewport. |

## Settled state (B)

When the artifact stops waiting on you, the "NEEDS YOU" line is replaced by a banner:

- **Superseded:** "The agent replaced this with v2. The new version is waiting for you. Your comments carried over." It has an **Open v2 →** button, which opens the same focus view on the newest version in the `parentId` chain.
- **Approved or picked:** "You picked an option. The agent has it from here." It has an "N other items waiting →" link, or says "Nothing else is waiting for you."

The banner component exists for all three variants, but only B's settled shots are committed.

## Synthetic state

Everything is in one session, "Auth refactor", seeded through the daemon's internal API:

- a draft **plan** with a Mermaid flowchart visual and 4 steps;
- a draft high-stakes **decision** with 3 options;
- a draft research artifact, so that "2 other items waiting" is real.

For the settled shots, the decision is resolved to option 1, and a v2 plan is posted with `parentId` set, which supersedes v1.

The shots are dark theme with reduced motion: desktop is 1440×900 at DPR 1, phone is 390×844 at DPR 2. They were captured with headless Chromium against a sandboxed daemon, with a temp HOME and project and the port window moved to 24300+. See the header of `capture/proto838.capture.mjs` to rerun.

## Images

| Variant | Plan, desktop | Plan, phone | Decision, desktop | Decision, phone |
|---|---|---|---|---|
| A | `a-plan-desktop.png` | `a-plan-phone.png` | `a-decision-desktop.png` | `a-decision-phone.png` |
| B | `b-plan-desktop.png` | `b-plan-phone.png` | `b-decision-desktop.png` | `b-decision-phone.png` |
| C | `c-plan-desktop.png` | `c-plan-phone.png` | `c-decision-desktop.png` | `c-decision-phone.png` |
| B settled | `b-settled-superseded-desktop.png` | `b-settled-superseded-phone.png` | `b-settled-approved-desktop.png` | `b-settled-approved-phone.png` |

## Round 2: building on C

Mitch preferred C. Round 2 has three doc variants, and each one fixes C's weak spots a different way. They share the same base:

- **A sheet that lifts off the canvas in dark mode.** The canvas is `#0a0b10` and the sheet is `#1a1d28`, with a 10% white edge and a deep shadow. In light mode the canvas is `#e9ebf0` and the sheet is white. The sticky review bar takes the sheet's tone.
- **"Needs you" inside the sheet header, under the title.** It reads "Needs you · Pick one of 3 options · After: …" and uses the next-action card's copy.
- **A breadcrumb row** with "2 other items waiting" and "Open in full companion ↗".

| | Description |
|---|---|
| **C2, doc + ask** | C with the shared base: the sheet lifts off the canvas, the ask sits in the header, and the waiting link is in the breadcrumb. The column is ~800px. |
| **C3, wide-breakout doc** | The sheet is ~1140px wide, and prose (header, reasoning, steps, comments) sits on a 720px measure. Diagrams and the decision card (the options row) break out to the full width. The sticky review bar spans the sheet. |
| **C4, doc with margin notes** | The C2 column plus a 300px right margin on desktop (≥1024px). Step and option threads sit beside their anchor, like Google Docs, with a dashed connector, pushed down so they never overlap. On phones each thread collapses inline under its step or option. Option threads are hidden from the bottom thread so they don't show twice. |

Fixture change for round 2: anchored threads. Step 2 has a comment and Claude's reply, step 3 has a question, the recommended option has a comment and a reply, and the store option has a comment. All variants show these threads in their own way.

Settled states are shown for **C3**, the pick.

| Variant | Plan, desktop | Plan, phone | Decision, desktop | Decision, phone | Light desktop |
|---|---|---|---|---|---|
| C2 | `c2-plan-desktop.png` | `c2-plan-phone.png` | `c2-decision-desktop.png` | `c2-decision-phone.png` | `c2-plan-desktop-light.png`, `c2-decision-desktop-light.png` |
| C3 | `c3-plan-desktop.png` | `c3-plan-phone.png` | `c3-decision-desktop.png` | `c3-decision-phone.png` | `c3-plan-desktop-light.png`, `c3-decision-desktop-light.png` |
| C4 | `c4-plan-desktop.png` | `c4-plan-phone.png` | `c4-decision-desktop.png` | `c4-decision-phone.png` | |
| C3 settled | `c3-settled-superseded-desktop.png` | `c3-settled-superseded-phone.png` | `c3-settled-approved-desktop.png` | `c3-settled-approved-phone.png` | |

The C4 phone shots are scrolled to the first inline thread. The capture script runs round 2 by default; `ROUND=1` reproduces round 1, and `SETTLED=c3` limits the settled shots.

Round-2 prototype edits:

- `OptionCard` gets a `data-comment-anchor="option:<id>"` attribute.
- The decision options grid gets `data-dp-decision-options`.
- `ArtifactDetail` gains `hideAnchoredInThread`.
- C3's breakout is scoped CSS (`:has()` on the visual, options and sticky-bar markers).

## Known limits

- **`?artifact=` without `view=focus` is not implemented.** That is the full-companion deep link. "Open in full companion" already sends it, but today it just lands on the session.
- **No `artifactUrl` plumbing.** MCP and CLI are untouched.
- **The footer differs in A.** A's plan shot shows the expanded footer, while B and C show the compact one. This is the existing footer's own fit heuristic, not a variant choice.
- **C3's "VISUALS (1)" heading breaks out with its diagram**, so it sits left of the prose measure. This is a side effect of the CSS-only breakout.
- **C4's option threads stack in the margin.** The three options form one horizontal row, so their threads stack beside it rather than each sitting next to its own card.
- **The decision card's phone header wraps awkwardly** ("Let's think this through" beside the HIGH STAKES pill). This happens on `main` too, and it is not addressed here.
- **No tests, and the plugin bundle is not regenerated.** CI's staleness gate will fail, which is intended for a prototype that must not merge.
- **This is not usability validation.** These are screenshots only.
