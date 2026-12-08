# #430 attention hierarchy: visual prototype (do not merge)

This is a visuals-only proposal for #430: one primary "what needs you now" surface. It builds on #691 ("In view" / "Next"). The branch is current `main` with #691's head merged in, plus one prototype commit that changes only `App.tsx` and `PendingBanner.tsx`. There are no schema changes and no changes to selection, ordering, counts or review controls.

## Synthetic state

All shots use the E4 seed from `packages/mcp-server/e2e/attention-evidence.walkthrough.ts`, in the default mode (Next-up bar OFF, dark theme):

- three sessions: Auth refactor, Billing migration and Docs cleanup;
- five waiting drafts;
- the lead item is "Auth refactor plan".

Each width has two states:

1. **lead in view:** you land with the lead plan as the visible detail;
2. **other item open:** you open "Auth audit", so the lead is elsewhere.

The shots were captured with headless Playwright against a sandboxed daemon, using the harness's `AttentionDaemon`. To rerun, copy `capture/` into `packages/mcp-server/` (the spec into `e2e/`) and see the header of `capture/proto430.capture.ts`.

## Changes

1. **The banner becomes the one primary surface.**
   - Row 1 reads "NEEDS YOU NOW", then an **In view** / **Next** pill (#691's cue, made visible), then the lane, the full title and the session.
   - Row 2 is always unwrapped. It reads **Why:** (what waits on it) and **After you respond:** (Approve → … / Request changes → …).
   - When the lead is the visible detail, row 2 ends with "Respond below ↓".
   - Before this change, all of this was one truncated row, and the after line was cut off at 1440px.
2. **The other waiting items are demoted to secondary.**
   - "5 items waiting for you" becomes a muted "5 waiting:" label beside the chips.
   - The chips, ✕ dismiss and "+N more" move from amber to neutral. Their actions and the two-step dismiss are unchanged.
   - Amber is now reserved for the single next action.
3. **The duplicate header pill is removed while the banner is up.**
   - The header's "Your turn" pill was a second needs-you signal one band above the banner.
   - It is hidden while the banner shows, and returns when the banner is suppressed (for example, the single pending item is in view).
   - With the Next-up bar ON it still shows agent state, as before.
   - Agent reach (exited or offline) is already carried by the banner's "Why" copy.

## Attention-signal inventory (default mode, bar OFF)

| Signal | Where | Proposal | Why |
|---|---|---|---|
| Lead line: lane, title, why, after | `PendingBanner.tsx` | **Primary** (expanded to two rows, never truncated) | The one place that already says what, why and what happens next. |
| In view / Next cue (#691) | `PendingBanner.tsx` | **Primary** (as a pill) | Answers "is this the thing on screen?" |
| "N items waiting for you" count | `PendingBanner.tsx` | Secondary (muted "N waiting:") | The count is context, not the action. |
| Waiting chips, ✕ dismiss, +N more, +N high decision | `PendingBanner.tsx` | Secondary (neutral color; the high-decision token stays red) | A queue jump list. Keeping it amber competed with the lead. |
| Header "Your turn" pill | `TurnIndicator.tsx`, `App.tsx` | **Removed while the banner is up** | It duplicated the banner one band higher. |
| Agent working / exited / up to date pill | `TurnIndicator.tsx` | Secondary (unchanged when nothing waits) | Agent state, not a request of you. |
| Tab title "(N) Your turn" | `hooks/useDocumentTitleBadge.ts` | Secondary (unchanged) | Off-screen signal for other tabs. |
| Threads badge (cross-project needs-you) | `App.tsx` header | Secondary (unchanged) | Answers "anywhere else?", one level up. |
| Session tabs with per-session counts, Live · project | Session bar (`App.tsx`) | Secondary (unchanged) | Navigation and provenance. |
| Sidebar status marks, Agents filter | `ArtifactPanel.tsx` | Secondary (unchanged) | Per-row queue state. |
| Detail header "Draft, awaiting review" chip, Live chip | `ArtifactPanel.tsx` | Secondary (unchanged; a candidate to neutralize next) | Restates the lead when it is in view. |
| Review controls (Respond, Ask, Approve, Request changes, Reject) | Artifact detail | Unchanged | Out of scope: no behavior change. |
| Opt-in Next-up bar | `NextUpBar.tsx` | Unchanged (OFF here) | Already a single line. This applies its idea to the default path. |

## Images

| State | main | #691 applied | #430 prototype |
|---|---|---|---|
| Desktop 1440×900, lead in view | `main/desktop-1-lead-in-view.png` | `691/desktop-1-lead-in-view.png` | `430-prototype/desktop-1-lead-in-view.png` |
| Desktop 1440×900, other item open | `main/desktop-2-other-item-open.png` | `691/desktop-2-other-item-open.png` | `430-prototype/desktop-2-other-item-open.png` |
| Narrow 420×900, lead in view | `main/narrow-1-lead-in-view.png` | `691/narrow-1-lead-in-view.png` | `430-prototype/narrow-1-lead-in-view.png` |
| Narrow 420×900, other item open | `main/narrow-2-other-item-open.png` | `691/narrow-2-other-item-open.png` | `430-prototype/narrow-2-other-item-open.png` |

## Known limits

- **Copy-asserting tests are not updated.** 20 tests in `PendingBanner.test.tsx` assert the old copy, and they fail on this branch.
- **The plugin bundle is not regenerated**, so CI's staleness gate will fail. That is intended for a prototype that must not merge.
- **The narrow header overlap is unchanged.** At 420px, the overlap between Threads and the icon exists on `main` too, and it is not addressed here.
- **This is not usability validation.** These are screenshots only: no screen-reader or human task evidence.
