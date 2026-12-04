---
name: deeppairing
description: Use at the start of any coding task in a project that uses deepPairing, before you make a real design decision or hand your human something to review. Runs the deepPairing CLI guide, which explains how to present options and HTML pages in the browser companion, read decisions, reply to page feedback, and respect past rejections.
---

# deepPairing

Run this at the start of the task and follow what it prints:

```bash
node <checkout>/packages/mcp-server/dist/cli/init.js guide
```

If you linked the CLI onto your `PATH` (for example with `pnpm link --global`), run `deeppairing guide` directly. Pre-1.0, `@deeppairing/mcp-server` is not published on npm yet — point `<checkout>` at your built source clone (or use the exact path recorded by `setup-agent`).

The guide is the protocol. It ships with the CLI you are driving, so don't work from memory or from this file.
