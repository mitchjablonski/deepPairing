---
name: deeppairing
description: Use at the start of any coding task in a project that uses deepPairing, before you make a real design decision or hand your human something to review. Runs the deepPairing CLI guide, which explains how to present options and HTML pages in the browser companion, read decisions, reply to page feedback, and respect past rejections.
---

# deepPairing

Run the guide at the start of the task and follow what it prints.

```bash
npx -y deeppairing guide
```

If the project pinned `deeppairing` as a dev dependency, use its local CLI so the guide matches that version.

```bash
npx --no-install deeppairing guide
```

On Windows PowerShell, use `npx.cmd` in place of `npx` if PowerShell blocks `npx.ps1`.

If you linked the CLI onto your `PATH`, run `deeppairing guide`. If `setup-agent` recorded a guide command, run that exact command. Otherwise use the CLI in your built source checkout.

```bash
node "<checkout>/packages/mcp-server/dist/cli/init.js" guide
```

The guide is the protocol. It ships with the CLI you are driving, so don't work from memory or from this file.
