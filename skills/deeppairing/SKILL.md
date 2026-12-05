---
name: deeppairing
description: Use at the start of any coding task in a project that uses deepPairing, before you make a real design decision or hand your human something to review. Runs the deepPairing CLI guide, which explains how to present options and HTML pages in the browser companion, read decisions, reply to page feedback, and respect past rejections.
---

# deepPairing

Run the guide at the start of the task and follow what it prints. From a project that already has the pinned deepPairing tarballs installed, use the project's CLI.

```bash
npx --no-install deeppairing guide
```

On Windows PowerShell, use `npx.cmd --no-install deeppairing guide` if PowerShell blocks `npx.ps1`.

If you linked the CLI onto your `PATH`, run `deeppairing guide`. If `setup-agent` recorded a guide command, run that exact command. Otherwise use the CLI in your built source checkout.

```bash
node "<checkout>/packages/mcp-server/dist/cli/init.js" guide
```

The guide is the protocol. It ships with the CLI you are driving, so don't work from memory or from this file.
