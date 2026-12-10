# Contributing to deepPairing

Thanks for your interest in contributing. deepPairing is a collaborative human-AI development framework, and we welcome contributions of all kinds — bug reports, design feedback, docs, and code.

## Where to start

- **Good first issues** are labelled [`good first issue`](https://github.com/mitchjablonski/deepPairing/issues?q=is%3Aopen+label%3A%22good+first+issue%22). They're scoped to one file or one component and don't require deep familiarity with the daemon architecture.
- **`help wanted`** labels are larger but well-defined — pick one if you want a meaningful contribution and have ~half a day.
- **Architecture / design conversations** start in [Issues](https://github.com/mitchjablonski/deepPairing/issues) (use the feature request template). The Philosophy Ledger trust model, the three-process daemon, and the elicitation-vs-companion-UI tension are all live questions worth thinking out loud about.
- **Don't ship a large refactor without aligning first.** A 500-line "while I was here" diff is hard to review and easy to reject. Open a draft PR with an empty diff + a written design and tag a maintainer.

## Development setup

### Maintainer agent execution

For Mitch's workstation agents, resource-intensive installs, generation, full
builds, full test suites, E2E runs, and benchmarks use the configured remote
execution environment; local WSL counts as local. Local editing, lightweight
Git operations, static inspection, and browser review are fine. External
contributors may follow the local development instructions below.

Maintainer agents use the private operations handoff only through the necessary
private operational transport and follow its current shared-server admission
rules. Never read or echo private key contents, or publish or commit private
connection details or credential material. Before a remote job, verify the
actual host, runtime, commit, and tool versions (including the package manager
pin), and use an isolated checkout, HOME, TEMP, caches, and logs. Bound runtime,
clean up only job-owned processes after they drain, and record the true exit
status. Ordinary jobs require owned ACTIVE status with start time and maximum
runtime, no exclusive job, and deferral if reboot is announced; work above 4
cores or 16 GB requires the heavy LOCK. Exclusive jobs must follow the
handoff's timing and drain procedure. Never remove another operator's markers.

Use required CI gates and completed evidence for the exact commit when
available; do not rerun heavy work solely to change its execution location.
Do not present prior local WSL evidence as remote evidence. If remote execution
is unavailable or unqualified, stop the heavy operation and report it; do not
fall back locally or change global security settings.

```bash
# Clone and install
git clone https://github.com/mitchjablonski/deepPairing.git
cd deepPairing
pnpm install

# Build everything (server + web UI + shared schemas)
pnpm build

# Run the full test suite
pnpm test

# Type check
pnpm typecheck

# Iterate on tests in watch mode
cd packages/mcp-server && npx vitest

# Try the demo end-to-end
node packages/mcp-server/dist/cli/init.js demo
```

Requires Node 20.19+, 22.13+, or 24+ (the locked toolchain's floor — see [INSTALL.md](INSTALL.md#nodejs-support-policy) for the full recommended/tested/deprecated policy). 22 or 24 is recommended and what CI's main job runs; CI also pins the exact Node 20.19.0 floor, but Node 20 overall is deprecated — support is planned for removal no earlier than v0.2.0 (not before January 2027), so new contributors should prefer 22/24. pnpm 10+ required. Measured on 2026-09-27 (Linux, fast network): `pnpm install` took about 6 s with a cold pnpm store and 2 s with a warm one, the build took about 8 s, and the demo took about 2 s. Times vary by machine and network; see [the FAQ](docs/faq.md#whats-the-install-size-cold-clone-time).

### Regenerating the committed plugin bundle

`claude-plugin/server/` is **generated but committed** — the marketplace ships the git repo, so `pnpm build` bundles the server + web UI into that directory and CI's "Plugin bundle staleness gate" fails if the committed copy drifts from a fresh build.

A **warm** local build can produce a bundle CI cannot reproduce (turbo replaying a cache-hit `dist/` so the bundle step never re-runs; a stale vite dep-cache re-hashing `web/assets/*`). So:

> **Any PR that touches bundled source (`packages/shared/src`, `packages/mcp-server/src`, or the web UI), and EVERY release version bump, must regenerate the bundle with `pnpm build:clean` and commit the result.**

```bash
pnpm build:clean   # wipes turbo/vite/tsc caches, then runs the FULL root build
git add claude-plugin/server
```

Never regenerate the bundle with a warm `pnpm build`, and never with `pnpm --filter @deeppairing/mcp-server build` alone (that does **not** rebuild `@deeppairing/shared`; the root turbo build orders shared → mcp-server). `build:clean` is the only path guaranteed to match CI.

**No local build? Commit CI's cold build instead.** When the staleness gate fails, CI uploads the bundle it just built as an artifact named `plugin-bundle-<sha>` (`<sha>` = the pushed head commit; kept 3 days). Download the `plugin-bundle-<sha>` artifact (`gh run download <run> -n plugin-bundle-<sha> -D <dir>`), first confirm `<sha>` equals your branch head (`git rev-parse HEAD`), then replace `claude-plugin/server/` with `<dir>`'s contents and commit. The gate builds the PR merged with `main`, so rebase a branch that is behind `main` first.

### WSL: clock drift

If you develop under WSL2 and see flaky hook, lock or receipt tests (stale-lock or "future-dated receipt" failures), your clock may be stepping backwards. This happens when the Windows Time service is stopped, so the WSL VM clock is re-stepped against the host. Run `deeppairing doctor` (`node packages/mcp-server/dist/cli/init.js doctor`); it samples the wall clock against the monotonic clock for under half a second and warns if it jumps or drifts.

Fix, in an admin PowerShell:

```powershell
Set-Service W32Time -StartupType Automatic; Start-Service W32Time; w32tm /resync
wsl --shutdown
```

On plain Linux, check `timedatectl` and that NTP is active.

## Project structure

```
packages/
  shared/         # Zod schemas, types, fixtures (published as @deeppairing/shared)
  mcp-server/     # MCP server + HTTP/WS daemon + companion web UI
    src/
      mcp/        # MCP protocol handlers (20 tools + 2 prompts)
      http/       # Hono HTTP + WebSocket server
      store/      # File-based persistence (.deeppairing/)
      cli/        # init / demo / doctor / philosophy / sessions / export
      export/     # Markdown export (PR, ADR, full, replay, learnings)
      __tests__/  # Daemon + integration + lifecycle tests
    web/          # Companion React app (Vite + Tailwind 4 + Zustand)
  vscode-extension/  # VS Code sidebar webview
claude-plugin/    # Claude Code plugin (.mcp.json + slash commands + skill)
```

## Code conventions

- TypeScript strict mode, ESM (`"type": "module"`).
- Zod schemas in `packages/shared` are the single source of truth for types.
- New schema fields must be optional for backward compatibility (deepPairing reads `.deeppairing/sessions/` from prior installs).
- Frontend state in Zustand stores; no `Map` types in store state (use `Record<string, T[]>` so Zustand's shallow comparison works).
- **Fakes over mocks** for testing. Build a fake implementation that satisfies the real interface — `FileStore` is the canonical example. Mocks drift; fakes get exercised on every test that touches the boundary.
- Dark-mode-first design system with CSS custom properties.
- Error codes returned over the wire MUST come from `src/error-codes.ts` (`ERROR_CODES`). The drift-protect test in `__tests__/error-codes.test.ts` will fail if a literal sneaks in.

## Testing

- Pure functions (diff, fuzzy search, preflight matcher) get unit tests.
- FileStore changes get round-trip tests with temp directories.
- HTTP routes get Hono `.request()` tests (see `http/__tests__/routes.*.test.ts` (shared setup in `routes.harness.ts`)).
- MCP tools get integration tests via the SDK's `InMemoryTransport` (see `mcp/__tests__/server.test.ts`).
- New error codes need a docs/troubleshooting.md entry if user-facing.

### Released-runtime upgrade gate

`plugin-bundle-boot.test.ts` retains the packaged cold-boot regression and adds
one offline forward-upgrade case: released v0.1.57
(`d9efe325454f96473ec84a4537e38661ffdd9aac`) → the candidate's committed
`claude-plugin/` runtime. v0.1.57 is the first released marketplace runtime after
the #437 boot fix. The baseline in
`packages/mcp-server/src/__tests__/fixtures/plugin-upgrade/v0.1.57/` is a gzip JSON
container of exact Git blobs, not a rebuilt package or a hand-authored old store.
Its manifest records the release URL, commit, generator, Git blob IDs, byte sizes,
and SHA-256 hashes of each file and the archive. The test checks those hashes
before execution. CI needs no historical dependencies, network, or mutable tag.

To reproduce the pinned fixture (only when deliberately updating baseline work):

```bash
git fetch origin tag v0.1.57
node tools/pin-upgrade-baseline.mjs
git diff -- packages/mcp-server/src/__tests__/fixtures/plugin-upgrade
pnpm --filter @deeppairing/mcp-server exec vitest run src/__tests__/plugin-bundle-boot.test.ts
```

The fixed commit in the generator is the authority; fetching a moved tag cannot
change its output. It copies the launcher, standalone and daemon bundles, ESM
marker, plugin manifest, HTML bootstrap shell, and MIT license, preserving
embedded third-party notices. UI assets, hooks and commands are excluded from
this **runtime-subset** fixture; the existing full packaged boot test, hook smoke
and browser E2E gates retain their ownership. This gate does not certify the
cross-project philosophy contents, review-post authorization, every artifact
kind, schema downgrade, corruption salvage, concurrent upgrade behavior, or
crash-orphaned v0.1.57 lock files (#416). The handoff is a clean shutdown, not
a crash-recovery test.
It uses two sessions in a temporary project and home, a bounded non-product port
window, owned child processes, clean shutdown, and a 90-second case budget.
Representative data is generated every run through MCP and public companion
routes, including a whole-decision rejection with description/reason/concept and
matching preflight refusal after upgrade/restart. Only its negative controls
modify retained JSON directly while stopped (altered comment, wiped rejection
memory, and lost rejection reason); each first requires a successful boot/read.

User backup/restore and downgrade expectations are documented in
[Upgrades, backups, and recovery](docs/upgrades-and-recovery.md).

## Commit messages

We don't enforce Conventional Commits, but we do prefer:

- One concept per commit. "Fix bug and refactor" is two commits.
- Subject line ≤ 72 chars, imperative mood ("Add foo" not "Added foo").
- Body explains the **why**, not the what (the diff explains the what).
- Reference the issue/PR/ADR in the trailer if applicable.

Recent commits in `git log` are good examples of the house style.

## Pull request process

1. Fork and create a feature branch.
2. Make your changes with tests.
3. Run `pnpm typecheck && pnpm test && pnpm build` to verify (this is what CI runs). If your change touches bundled source (`packages/*/src` or the web UI) or bumps a version, regenerate the committed bundle with `pnpm build:clean` and `git add claude-plugin/server` — see [Regenerating the committed plugin bundle](#regenerating-the-committed-plugin-bundle). A warm `pnpm build` can pass locally yet fail CI's staleness gate.
4. Open a PR with a clear description: what changed, why, and what you tested.
5. A maintainer aims to leave first-pass feedback within ~5 business days. If we miss that, ping the PR — we're a tiny team and stale PRs do slip occasionally.
6. Squash-merge is the default for feature branches; merge commits are reserved for release branches.

## Reporting issues

Use GitHub Issues with the provided templates. For bugs, include:

- What you expected vs. what happened.
- Steps to reproduce — ideally a minimal repro repo or a deepPairing-internal command sequence.
- Your environment: Node version, OS, Claude Code version, deepPairing commit hash.
- Relevant `.deeppairing/daemon.log` and `.deeppairing/server.log` tail (last ~50 lines).

For security issues, follow [SECURITY.md](SECURITY.md) and open a private GitHub Security Advisory — **not** a public issue.

## Code of conduct

Be kind. Disagreement is welcome; condescension isn't. We extend the same patience to first-time contributors and to people whose review notes you'd rather not hear.
