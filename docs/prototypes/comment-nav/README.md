# Comment navigation in page review: visual prototype (#858, do not merge)

Prototype URL: `/?proto=comment-nav&variant=a|b|c[&active=N][&theme=light|dark]`

The extra states are `variant=a&reply=1` (the reply opens inside the stepper) and `variant=c&state=list` (before the jump).

`App()` returns the lazy-loaded `web/src/components/CommentNavPrototype.tsx` before `LiveApp` mounts. No store, socket or fetch runs. The page is a plain div standing in for the sandboxed frame, and every comment is fake. Without `?proto=comment-nav`, nothing changes.

- **A, stepper:** a floating "‹ 2 of 5 ›" bar (`]` / `[`) scrolls the anchor into view. Reply and Resolve happen in the bar, so the list never moves.
- **B, margin rail:** each comment sits in a right-hand rail level with its anchor. Scrolling the page is the navigation. On a phone, the cards go inline under their block.
- **C, jump and return:** the list stays where it is today. A jump leaves a sticky "Back to comments" chip that restores the list's scroll position, with ‹ › to keep stepping.

The `today-*` shots are the current main build against a real sandboxed daemon, before and after a click on comment 4 in the list.

## Screenshots

Desktop is 1440×900. Phone is 390×844 at 2x. All are dark theme.

- `a-desktop.png`, `a-phone.png`, `a-reply-desktop.png`
- `b-desktop.png`, `b-phone.png`
- `c-desktop.png`, `c-phone.png`, `c-list-desktop.png`
- `today-{desktop,phone}-{before,after}.png`

They are captured headless by `capture/comment-nav.capture.mjs` against the vite dev server. No daemon is needed.
