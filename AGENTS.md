# Maintainer agent execution policy

For Mitch's workstation agents, resource-intensive installs, generation, full
builds, full test suites, E2E runs, and benchmarks may run in two places: on
Mitch's M5 Pro Mac, or in the configured remote execution environment. Local
WSL is not one of them. Editing, lightweight Git operations, static inspection,
and browser review may run anywhere.

## On the Mac

- Work in your own clone or worktree, never in the primary checkout.
- Run headless. Set `DEEPPAIRING_NO_OPEN=1` and `BROWSER=none`, and open a
  visible browser only when it has a clear benefit over headless.
- Run one full suite at a time across all agents. A full server run uses every
  core, so check `uptime` first and wait if another suite is running.
- Leave live daemons, ports 3847-3974, and the real `~/.deeppairing` alone.
- Stop only the processes you started.
- A Mac result does not stand in for Linux or Windows. Get platform-specific
  evidence from hosted CI or the remote environment, and state where each
  result ran.

## On the remote environment

Use the private operations handoff for connection details, only through the
necessary private operational transport. Never read or echo private key
contents, or publish or commit private connection details or credential
material. Before submitting a remote job, verify the actual host, runtime,
commit, and tool versions, including the repository's package manager pin.
Use an isolated checkout and isolated HOME, TEMP, caches, and logs. Bound job
time, clean up only processes owned by the job after they drain, and capture
its true exit status.

Follow the current shared-server admission rules from the trusted handoff.
Ordinary jobs must own ACTIVE status with their start time and maximum runtime,
have no exclusive job active, and defer if a reboot is announced. Jobs needing
more than 4 cores or 16 GB of memory require the heavy LOCK. Exclusive work
must use the handoff's timing and drain procedure. Never remove another
operator's markers. Do not assume a general runner configuration from
project-specific examples.

## Evidence

Use existing required CI gates and completed evidence for the exact commit
when applicable; avoid redundant heavy reruns solely to change where they ran.
Do not describe local work as server evidence. If work needs the remote
environment and it is unavailable or unqualified, stop that operation and report
it; never silently substitute another machine or change global security settings.

These rules govern Mitch's workstation agents. External contributors may use
the local development instructions in CONTRIBUTING.md.
