# Cross-project inbox: visual prototype (do not merge)

Design memo: [`docs/design/cross-project-inbox.md`](../../design/cross-project-inbox.md).

Prototype URL: `/?proto=inbox&variant=a|b|c[&theme=light|dark][&state=empty]`

`App()` returns the lazy-loaded `web/src/components/InboxPrototype.tsx` before `LiveApp` mounts. No store, socket or fetch runs, and every row is fake data. Without `?proto=inbox`, nothing changes.

- **A:** the project switcher's dropdown becomes the inbox, with the project list below it.
- **B:** a dedicated inbox view behind an "Inbox N" header button.
- **C:** a slim persistent left rail that expands to the list. On phones it is a one-line "NEEDS YOU" strip.

The fake data covers four projects: this tab's project, a live peer with two sessions and workers, a live peer on an older daemon (no focus view), and an offline project.

## Screenshots

Each variant is captured at desktop 1440×900 and phone 390×844, in dark and light, plus an empty state for each variant (dark, desktop):

`{a,b,c}-{dark,light}-{desktop,phone}.png` and `{a,b,c}-empty-desktop.png`

They are captured headless by `capture/inbox.capture.mjs` against the vite dev server. No daemon is needed.
