# #838 focus view: visual prototype (do not merge)

This is a visuals-only proposal for #838: a chromeless page that shows one artifact. The page has the artifact, its comments and its real review controls. It has no sidebar, queue strip, project switcher or session bar.

Prototype URL: `/?session=<sid>&artifact=<id>&view=focus&variant=a|b|c`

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

## Known limits

- **`?artifact=` without `view=focus` is not implemented.** That is the full-companion deep link. "Open in full companion" already sends it, but today it just lands on the session.
- **No `artifactUrl` plumbing.** MCP and CLI are untouched.
- **The footer differs in A.** A's plan shot shows the expanded footer, while B and C show the compact one. This is the existing footer's own fit heuristic, not a variant choice.
- **The decision card's phone header wraps awkwardly** ("Let's think this through" beside the HIGH STAKES pill). This happens on `main` too, and it is not addressed here.
- **No tests, and the plugin bundle is not regenerated.** CI's staleness gate will fail, which is intended for a prototype that must not merge.
- **This is not usability validation.** These are screenshots only.
