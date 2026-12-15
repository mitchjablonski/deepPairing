/**
 * Daemon lifecycle management — detect, spawn, and connect to the
 * shared deepPairing HTTP daemon process.
 */
import { spawn, execFileSync, type ChildProcess, type SpawnOptions } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readTokenSidecar } from "./token.js";
import { fileLockStatus, isFileLockError, withAsyncFileLock } from "../store/file-lock.js";
import { projectHashOf, preferredPortFor, BASE_PORT } from "../project-root.js";
import { SERVER_VERSION, compareServerVersions } from "../version.js";
import { cliInvocation } from "../cli-invocation.js";
import { errorMessage } from "@deeppairing/shared";

const __thisDir = path.dirname(fileURLToPath(import.meta.url));

export interface DaemonInfo {
  pid: number;
  port: number;
  startedAt: string;
  /** Identifies the specific daemon startup. Older discovery files can omit it. */
  instanceId?: string;
  /**
   * II1 — shared secret required by every `/api/internal/*` route. Optional
   * because (a) older daemons running an older build won't have minted one
   * yet, and (b) test fixtures sometimes construct DaemonInfo without it.
   * When present, DaemonClient stamps `Authorization: Bearer <token>` on
   * every internal call; absence means the wrapper can't authenticate and
   * should refuse to proceed against that daemon.
   */
  authToken?: string;
  /** Daemon's projectRoot — included for adoption checks; same value as projectHashOf source. */
  projectRoot?: string;
  /**
   * #136 — the SERVER_VERSION the running daemon was built from. Written into
   * daemon.json + advertised on /api/daemon-info. Optional because a daemon
   * from a pre-#136 build won't carry it — and absence is itself the signal
   * that the daemon is stale (it predates the version stamp) so ensureDaemon
   * restarts rather than adopts it.
   */
  version?: string;
}

const DAEMON_FILE = "daemon.json";
// Alias of the (env-overridable) window base — was a stray `3847` literal that
// ignored a DEEPPAIRING_PORT_BASE override in the timeout diagnostics.
export const DEFAULT_PORT = BASE_PORT;
export const MAX_PORT_ATTEMPTS = 10;

/**
 * #136 — wrapper-side loud log for the stale-daemon restart path. This runs in
 * the MCP subprocess (not the daemon), so it has no daemon.log handle; stderr
 * is where Claude Code surfaces MCP-server diagnostics, which is exactly where
 * a user chasing "why is my updated plugin still buggy?" would look.
 */
function logStale(msg: string): void {
  try { process.stderr.write(`${msg}\n`); } catch { /* stderr closed — nothing to do */ }
}

function daemonInfoPath(projectRoot: string): string {
  return path.join(projectRoot, ".deeppairing", DAEMON_FILE);
}

export function readDaemonInfo(projectRoot: string): DaemonInfo | null {
  const infoPath = daemonInfoPath(projectRoot);
  try {
    if (!fs.existsSync(infoPath)) return null;
    const info: DaemonInfo = JSON.parse(fs.readFileSync(infoPath, "utf-8"));
    // III9 — on a non-POSIX project dir (WSL /mnt/c, NFS, SMB) the daemon
    // writes daemon.json WITHOUT the token (it can't hold 0600 there) and
    // stashes the token in a 0600 per-user runtime sidecar. Merge it back so
    // the wrapper can authenticate against /api/internal/*. The pid guard
    // rejects a stale sidecar left by a dead daemon of the same project.
    if (!info.authToken) {
      const sidecar = readTokenSidecar(projectRoot);
      if (sidecar?.authToken && (sidecar.pid === undefined || sidecar.pid === info.pid)) {
        info.authToken = sidecar.authToken;
      }
    }
    return info;
  } catch {
    return null;
  }
}

// II1 — removed wrapper-side writeDaemonInfo: it was overwriting the
// daemon's own daemon.json (which carries the authToken) with a salvage
// record that had no token. The daemon writes the canonical file on
// startup + every 30s heartbeat; wrappers only read.

/**
 * III9 follow-up — headers required to call the AA4-gated public daemon
 * surface (`/api/state` and friends). The `X-Project-Hash` is what the AA4
 * middleware actually checks; the bearer token is added when readable
 * (sidecar-aware, via readDaemonInfo) so the same headers also satisfy the
 * III5 Bearer-gated routes. Sending these lets a caller tell "alive but
 * auth-gated" (200/401/403 — a real HTTP response) apart from a refused
 * connection (the daemon is actually down).
 */
export function daemonAuthHeaders(projectRoot: string): Record<string, string> {
  const headers: Record<string, string> = { "X-Project-Hash": projectHashOf(projectRoot) };
  const info = readDaemonInfo(projectRoot);
  if (info?.authToken) headers.Authorization = `Bearer ${info.authToken}`;
  return headers;
}

/** Probe a port to check if a deepPairing daemon is responding.
 *  III9 — `/api/state` is gated by the AA4 X-Project-Hash middleware, so the
 *  probe must send the project-hash header; otherwise a healthy secured
 *  daemon answers 403 and we'd wrongly conclude it's dead. */
async function probeDaemon(port: number, projectRoot: string, timeoutMs = 1500): Promise<boolean> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const res = await fetch(`http://localhost:${port}/api/state`, {
      signal: controller.signal,
      headers: daemonAuthHeaders(projectRoot),
    });
    clearTimeout(timer);
    return res.ok;
  } catch {
    return false;
  }
}

/** What a peer daemon's /api/daemon-info tells a prober. The count fields are
 *  optional: an older daemon omits them, and a malformed value is dropped. */
export interface DaemonIdentity {
  pid: number;
  projectRoot: string;
  startedAt: string;
  version?: string;
  /** MP1 — drafts waiting on the human (the switcher's "waiting" badge). */
  pendingCount?: number;
  /** #192 — human questions the agent still owes an answer. */
  unansweredQuestionCount?: number;
  /** #848 — the projectHash the peer reports about itself (8 hex). */
  projectHash?: string;
  /** #848 — the peer's companion refuses a deep link whose `project=` hash
   *  is not its own. Only a peer that says so can be an inbox link target. */
  deepLinkProjectGuard?: true;
}

/** #849 — a peer's count is untrusted input: anything on the local machine can
 *  answer on a sweep port. Accept only a non-negative integer of plausible
 *  size; everything else (negative, fractional, string, NaN, huge) collapses
 *  to undefined, which callers treat as "not reported". */
const MAX_PEER_COUNT = 1_000_000;
export function parsePeerCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_PEER_COUNT
    ? value
    : undefined;
}

/**
 * #848 — may an inbox link straight into this peer's companion? Only when the
 * peer (a) says its companion refuses a deep link for another project, and
 * (b) reports a projectHash that AGREES with the hash of the root it reports
 * (and with `expectedHash`, when the caller has one). A consistency check
 * between things the peer says about itself — NOT authentication of the peer:
 * any local process can answer on a sweep port. A legacy peer (no hash, no
 * guard) is never a direct link target; its items stay listed, unlinked.
 */
export function isGuardedDeepLinkTarget(identity: DaemonIdentity | null, expectedHash?: string): boolean {
  if (!identity || identity.deepLinkProjectGuard !== true || !identity.projectHash) return false;
  if (identity.projectHash !== projectHashOf(identity.projectRoot)) return false;
  return expectedHash === undefined || identity.projectHash === expectedHash;
}

/** Ask a running daemon who it is. Returns null if unreachable or not a deepPairing daemon.
 *  II1 — /api/daemon-info does NOT include the authToken (that's the whole point —
 *  the token is delivered via the file-system permission boundary, not over HTTP).
 *  This probe is only for "is something there + what project does it serve", plus
 *  the peer's own waiting counts for the project switcher. */
export async function probeDaemonIdentity(port: number, timeoutMs = 1500): Promise<DaemonIdentity | null> {
  // #848 (Sol/Astra) — the timeout covers the WHOLE exchange, body parsing
  // included: a peer that sends headers and then stalls its body must not hold
  // a click or the whole Promise.all sweep past `timeoutMs`. Redirects are
  // refused — a daemon never redirects this route, so a 3xx is not one.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`http://localhost:${port}/api/daemon-info`, { signal: controller.signal, redirect: "manual" });
    if (!res.ok) return null;
    const data: any = await res.json();
    if (typeof data?.pid !== "number" || typeof data?.projectRoot !== "string") return null;
    // #136 — `version` is optional: a pre-#136 daemon answers /api/daemon-info
    // without it, and absence is meaningful (⇒ stale). Only pass through a
    // string; anything else collapses to undefined ("absent").
    const identity: DaemonIdentity = {
      pid: data.pid,
      projectRoot: data.projectRoot,
      startedAt: data.startedAt,
      version: typeof data.version === "string" ? data.version : undefined,
    };
    // #848 — the hash the peer itself reports (AA4's X-Project-Hash value).
    // Kept so callers can require it to AGREE with the hash of the root it
    // reports: a consistency check between two things the peer says, not
    // authentication of the peer.
    if (typeof data.projectHash === "string" && /^[0-9a-f]{8}$/.test(data.projectHash)) identity.projectHash = data.projectHash;
    // #849 — the counts used to be dropped here, so /api/projects always
    // reported pendingCount 0 for live peers. Only set a key when the peer sent
    // a valid value, so an older peer's identity keeps its old shape.
    const pendingCount = parsePeerCount(data.pendingCount);
    if (pendingCount !== undefined) identity.pendingCount = pendingCount;
    const unansweredQuestionCount = parsePeerCount(data.unansweredQuestionCount);
    if (unansweredQuestionCount !== undefined) identity.unansweredQuestionCount = unansweredQuestionCount;
    if (data.deepLinkProjectGuard === true) identity.deepLinkProjectGuard = true;
    return identity;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * AA3 — cooperative-shutdown call to a squatter daemon.
 *
 * Doctor uses this to ask the squatting daemon to flush + exit cleanly
 * BEFORE falling back to SIGTERM. Confirms the pid before sending the
 * request (defends against PID reuse — the original daemon may have died
 * and the OS recycled the pid into something unrelated).
 *
 * Returns:
 *   "evicted"       — daemon flushed + exited; port should be free.
 *   "pid_mismatch"  — the pid on the daemon's /api/daemon-info no longer
 *                     matches expectedPid; refuse to evict (don't kill
 *                     a recycled pid that isn't ours).
 *   "no_daemon"     — port has no daemon listening.
 *   "refused"       — daemon is running but rejected the evict (older
 *                     daemon, missing the /api/evict route).
 */
export async function evictDaemon(
  port: number,
  expectedPid: number,
  timeoutMs = 2000,
): Promise<"evicted" | "pid_mismatch" | "no_daemon" | "refused"> {
  const id = await probeDaemonIdentity(port, timeoutMs);
  if (!id) return "no_daemon";
  if (id.pid !== expectedPid) return "pid_mismatch";
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const res = await fetch(`http://localhost:${port}/api/evict`, {
      method: "POST",
      // #161 — /api/evict is registered on the daemon's ROOT app AFTER the
      // public sub-app mount, and that sub-app's `use("*")` middleware (the
      // AA4 X-Project-Hash gate + SP1 bearer gate) matches root routes
      // registered after the mount. The confirm-pid header alone therefore
      // 403'd (project_hash_mismatch) against every current daemon — the
      // doctor's cooperative evict silently degraded to its SIGTERM fallback,
      // always. The daemon just told us its projectRoot via /api/daemon-info,
      // and the caller runs as the same uid, so it can resolve the SQUATTER
      // daemon's own hash + bearer token exactly the way DaemonClient does:
      // daemonAuthHeaders → projectHashOf(root) + readDaemonInfo (daemon.json,
      // III9 sidecar-aware). A daemon that still 403s (or predates the route)
      // keeps returning "refused" → the caller's SIGTERM fallback is unchanged.
      headers: {
        ...daemonAuthHeaders(id.projectRoot),
        "X-DeepPairing-Confirm-Pid": String(expectedPid),
      },
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (res.ok) return "evicted";
    return "refused";
  } catch {
    return "refused";
  }
}

/**
 * Check if the daemon is running. Unlike the old version, this probes the
 * actual HTTP port rather than relying solely on the info file — if the
 * daemon is healthy but daemon.json is missing/stale, we still adopt it.
 *
 * N2.1: multi-project support — each project's daemon can bind a different
 * port (3847, 3848, …), so we sweep the range when daemon.json is missing
 * and only adopt a daemon whose /api/daemon-info reports OUR projectRoot.
 */
export async function isDaemonRunning(
  projectRoot: string,
  /** Optional port range override — primarily for tests so we don't hit 3847 in CI.
   *  Default sweep starts at this project's deterministic preferred port (so the
   *  cold sweep finds our own daemon in ~one probe), not the shared 3847 base. */
  range: { start: number; count: number } = { start: preferredPortFor(projectRoot), count: MAX_PORT_ATTEMPTS },
): Promise<DaemonInfo | null> {
  const info = readDaemonInfo(projectRoot);

  // Fast path: info file present — verify PID and probe port.
  if (info) {
    let pidAlive = false;
    try { process.kill(info.pid, 0); pidAlive = true; } catch {}
    if (pidAlive && await probeDaemon(info.port, projectRoot)) return info;
  }

  // Slow path: daemon.json missing or stale. Sweep the candidate port range
  // and adopt only a daemon whose projectRoot matches ours — otherwise we'd
  // latch onto another project's daemon on port 3847.
  for (let attempt = 0; attempt < range.count; attempt++) {
    const port = range.start + attempt;
    const identity = await probeDaemonIdentity(port);
    if (!identity) continue;
    if (identity.projectRoot !== projectRoot) continue;
    // II1 — the daemon's own writeDaemonInfo on startup + heartbeat is the
    // source of truth for `authToken`. Re-read daemon.json after confirming
    // a matching live daemon: it may have appeared between our first read
    // and this point (race during daemon startup) and it carries the token
    // we need to talk to /api/internal/*. Don't OVERWRITE the file from
    // the wrapper side — pre-II1 we wrote a token-less salvage record back,
    // which silently broke wrapper auth the next time it ran.
    const fresh = readDaemonInfo(projectRoot);
    if (fresh && fresh.pid === identity.pid && fresh.port === port) {
      return fresh;
    }
    const adopted: DaemonInfo = {
      pid: identity.pid,
      port,
      startedAt: identity.startedAt,
      projectRoot: identity.projectRoot,
      // #136 — carry the probed version so ensureDaemon's stale-check has it
      // even on the daemon.json-less sweep path.
      version: identity.version,
    };
    // No token available — the caller (waitForDaemon) will poll a few more
    // times before timing out, giving the daemon's heartbeat a window to
    // land daemon.json.
    return adopted;
  }

  // Clean up stale info file now that we've confirmed no daemon is responding.
  if (info) {
    try { fs.unlinkSync(daemonInfoPath(projectRoot)); } catch {}
  }
  return null;
}

/**
 * #168 — readiness ceiling. The old 10s gave up while a genuinely healthy
 * daemon was still cold-booting: a first `tsx`/`node` cold start on a 9P
 * filesystem (WSL /mnt/c) measured ~22s. `waitForDaemon` then threw, the CLI
 * "failed", and the SAME daemon it spawned came up healthy-but-orphaned a
 * moment later — so a retry always "worked", which is the classic
 * fails-then-works-on-retry cold-start bug. 40s is the ceiling; it matches the
 * spawn-suite per-test budgets (vitest.config.ts SPAWN_SUITES: 40–90s) and
 * still fails loud on a genuinely dead daemon, just later.
 */
export const DEFAULT_READINESS_TIMEOUT_MS = 40_000;
/** #168 — after this long with no daemon yet, emit ONE progress line so a cold
 *  boot doesn't look hung (a 30s silent wait reads as a freeze). */
export const READINESS_PROGRESS_AFTER_MS = 5_000;
export const READINESS_PROGRESS_MESSAGE =
  "daemon starting — first run on this filesystem can take ~30s…";

/** #426 — how a spawned daemon child ended. */
export interface ChildExit { code: number | null; signal: NodeJS.Signals | null }

/** Thrown when the spawned daemon exits before it became ready. */
export class DaemonExitedDuringStartupError extends Error {
  constructor(readonly exit: ChildExit) {
    super(
      `deepPairing daemon exited during startup (${exit.signal ? `signal ${exit.signal}` : `exit code ${exit.code}`}) before it became ready.`,
    );
    this.name = "DaemonExitedDuringStartupError";
  }
}

export interface WaitForDaemonOptions {
  timeoutMs?: number;
  pollIntervalMs?: number;
  /** #168 — emitted once, after progressAfterMs, so a cold 9P boot doesn't look
   *  hung. Defaults to a stderr writer (visible in Claude Code's MCP panel). */
  onProgress?: (msg: string) => void;
  progressAfterMs?: number;
  /** #426 — resolves when the daemon child WE spawned exits. The wait then
   *  stops at once (after one last readiness check) instead of polling a dead
   *  process until the ceiling. Absent for waits that adopt a daemon they did
   *  not spawn. */
  childExit?: Promise<ChildExit>;
  /** Injectable seams so the readiness/progress/timeout logic is unit-testable
   *  with fakes (a fake clock + a fake slow-boot probe) — no real daemon spawn. */
  isRunning?: (projectRoot: string) => Promise<DaemonInfo | null>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  describeHolders?: (projectRoot: string) => Promise<string>;
}

function defaultProgress(msg: string): void {
  try { process.stderr.write(`${msg}\n`); } catch { /* stderr closed */ }
}

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Wait for a healthy daemon to appear. #168 — adaptive: raised ceiling +
 *  a single progress line after ~5s + a truthful timeout error. */
export async function waitForDaemon(
  projectRoot: string,
  opts: WaitForDaemonOptions = {},
): Promise<DaemonInfo> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_READINESS_TIMEOUT_MS;
  const pollIntervalMs = opts.pollIntervalMs ?? 200;
  const progressAfterMs = opts.progressAfterMs ?? READINESS_PROGRESS_AFTER_MS;
  const onProgress = opts.onProgress ?? defaultProgress;
  const isRunning = opts.isRunning ?? isDaemonRunning;
  const now = opts.now ?? Date.now;
  const doSleep = opts.sleep ?? realSleep;
  const describeHolders = opts.describeHolders ?? describePortHolders;

  const start = now();
  let progressShown = false;
  let exited: ChildExit | null = null;
  opts.childExit?.then((e) => { exited = e; }, () => { /* never rejects */ });
  while (now() - start < timeoutMs) {
    const info = await isRunning(projectRoot);
    // The listener can answer before the daemon finishes publishing the
    // matching credentials. Registering in this window fails with a 401.
    if (info?.authToken) return info;
    // #426 — our child is gone: one last check above (another wrapper's
    // daemon may have come up meanwhile), then fail NOW with the reason
    // instead of polling a dead process until the ceiling.
    if (exited) throw new DaemonExitedDuringStartupError(exited);
    if (!progressShown && now() - start >= progressAfterMs) {
      progressShown = true;
      onProgress(READINESS_PROGRESS_MESSAGE);
    }
    await (opts.childExit ? Promise.race([doSleep(pollIntervalMs), opts.childExit]) : doSleep(pollIntervalMs));
  }

  const hint = await describeHolders(projectRoot);
  throw new Error(buildReadinessTimeoutMessage({ timeoutMs, projectRoot, hint }));
}

/**
 * #168 — build a TRUTHFUL readiness-timeout error. The old message lied on
 * every clause: it reported `DEFAULT_PORT..+9` (the shared 3847 base) rather
 * than the ports actually probed (this project's DETERMINISTIC preferred port),
 * unconditionally told the user to `check .deeppairing/daemon.log` even before
 * that file exists, and recommended a dead-end `doctor` via the unpublished npm bin.
 * Pure + exported so the truthfulness is unit-testable without a timeout.
 */
export function buildReadinessTimeoutMessage(args: {
  timeoutMs: number;
  projectRoot: string;
  hint: string;
}): string {
  const { timeoutMs, projectRoot, hint } = args;
  const first = preferredPortFor(projectRoot);
  const last = first + MAX_PORT_ATTEMPTS - 1;
  const lines = [
    `deepPairing daemon did not become ready within ${timeoutMs}ms (probed this project's ports ${first}–${last}).`,
    hint,
  ];
  // Only cite the daemon log if it actually exists — a cold first run has none.
  const logPath = path.join(projectRoot, ".deeppairing", "daemon.log");
  if (fs.existsSync(logPath)) {
    lines.push(`See ${logPath} for the daemon's own startup log.`);
  }
  // L1 (#218) — one source of truth for the invocation form (source → resolved
  // node-path; installed → the npx form). Replaces #168's local doctorCommandHint.
  lines.push(`To diagnose: ${cliInvocation("doctor")}`);
  return lines.join("\n");
}

/** Best-effort port-holder description for the timeout error. #168 — sweeps
 *  from this project's DETERMINISTIC preferred port (what isDaemonRunning
 *  actually probes), not the shared 3847 base. */
async function describePortHolders(projectRoot: string): Promise<string> {
  const parts: string[] = [];
  const info = readDaemonInfo(projectRoot);
  if (info) {
    let pidAlive = false;
    try { process.kill(info.pid, 0); pidAlive = true; } catch {}
    parts.push(
      pidAlive
        ? `daemon.json reports PID ${info.pid} on port ${info.port} (started ${info.startedAt}) but it is not responding on /api/state`
        : `daemon.json reports PID ${info.pid} but that process is gone`,
    );
  } else {
    parts.push("No daemon.json found.");
  }
  // Report what's holding each probed port so the user can tell if it's a
  // different project's daemon vs. nothing.
  const sweepStart = preferredPortFor(projectRoot);
  const sweepEnd = sweepStart + MAX_PORT_ATTEMPTS - 1;
  const observations: string[] = [];
  for (let attempt = 0; attempt < MAX_PORT_ATTEMPTS; attempt++) {
    const port = sweepStart + attempt;
    const identity = await probeDaemonIdentity(port);
    if (identity) {
      const mine = identity.projectRoot === projectRoot ? " (this project)" : ` (other project: ${identity.projectRoot})`;
      observations.push(`  :${port} — deepPairing daemon, PID ${identity.pid}${mine}`);
    }
  }
  if (observations.length) {
    parts.push("Ports holding a daemon:");
    parts.push(...observations);
  } else {
    parts.push(`No daemons responding on ${sweepStart}–${sweepEnd}.`);
  }
  return parts.join("\n");
}

/**
 * #807 — the spawn options for the background daemon, pure so a test can pin
 * them without starting a process.
 *
 * Detachment, per platform:
 *   - POSIX: `detached: true` calls setsid(), so the daemon leads its own
 *     session and process group, has no controlling terminal (no SIGHUP when
 *     the shell exits) and is outside the group a harness signals when it
 *     ends a tool call. stdin/stdout are ignored; stderr is a pipe only until
 *     the daemon is adopted (see `release` below), never the caller's stdio.
 *   - Windows: `detached: true` gives the daemon its own process group with no
 *     inherited console, and `windowsHide: true` keeps the console window
 *     that a detached Node child would otherwise open hidden.
 *
 * What this cannot do: escape a harness that kills by containment rather than
 * by process group. On Windows, libuv never sets CREATE_BREAKAWAY_FROM_JOB, so
 * a daemon started inside a harness's job object (KILL_ON_JOB_CLOSE, as an
 * agent shell tool uses) stays in that job and dies when the tool call's job
 * closes, detached or not. On Linux, a harness that is a child subreaper (or
 * that kills a cgroup) collects the orphaned daemon and kills it the same way.
 * Node exposes no way out of either, so detachment alone cannot be guaranteed.
 * That is why `deeppairing serve` exists (cli/standalone-lifecycle.ts): a
 * foreground holder the agent runs as its own background process, so the
 * daemon lives exactly as long as a process the harness already keeps alive.
 */
export function daemonSpawnOptions(
  projectRoot: string,
  env: NodeJS.ProcessEnv = process.env,
  opts: { standalone?: boolean } = {},
): SpawnOptions {
  // #808 — mark a standalone spawn explicitly (and strip an inherited marker
  // otherwise) so the daemon skips Claude Code hook setup in non-Claude projects.
  const childEnv: NodeJS.ProcessEnv = { ...env, DEEPPAIRING_PROJECT_ROOT: projectRoot };
  if (opts.standalone) childEnv.DEEPPAIRING_STANDALONE = "1";
  else delete childEnv.DEEPPAIRING_STANDALONE;
  return {
    cwd: projectRoot,
    detached: true,
    windowsHide: true,
    // A3: capture stderr so we can distinguish "starting" from "dead" and
    // include the bind-failure message in timeout errors. Keep stdin/stdout
    // ignored.
    stdio: ["ignore", "ignore", "pipe"],
    env: childEnv,
  };
}

/** #807 — the spawn seam; tests pass a fake that records its arguments. */
export type DaemonSpawner = (command: string, args: string[], options: SpawnOptions) => ChildProcess;

/** Spawn the daemon as a detached background process. Exported for tests (#807). */
export function spawnDaemon(
  projectRoot: string,
  opts: { standalone?: boolean; startupNonce?: string } = {},
  spawner: DaemonSpawner = spawn,
): { stderrTail: () => string; release: () => void; exited: Promise<ChildExit> } {
  // F4 — this file lives in src/daemon/ (or dist/daemon/) now: the tsc-built
  // entry is two levels up at dist/daemon/index.js. The flat-bundle fallback
  // below is unchanged (esbuild inlines this file beside daemon.js).
  const daemonScript = path.join(__thisDir, "../../dist/daemon/index.js");
  const scriptPath = fs.existsSync(daemonScript)
    ? daemonScript
    : path.join(__thisDir, "daemon.js");

  const env = { ...process.env };
  if (opts.startupNonce) env.DEEPPAIRING_STARTUP_NONCE = opts.startupNonce;
  else delete env.DEEPPAIRING_STARTUP_NONCE;
  const child = spawner("node", [scriptPath], daemonSpawnOptions(projectRoot, env, { standalone: opts.standalone }));

  let stderrBuf = "";
  const onData = (chunk: Buffer) => {
    const text = chunk.toString();
    stderrBuf += text;
    // Cap buffer to avoid unbounded growth.
    if (stderrBuf.length > 4096) stderrBuf = stderrBuf.slice(-4096);
  };
  child.stderr?.on("data", onData);

  // #426 — surface an early death (bind failure exit 2/3, a signal during
  // module load, a missing entry) at once. 'exit' can fire before the last
  // stderr chunk is read, so wait for 'close' (stdio drained) with a short cap
  // — a grandchild holding the pipe must not delay the report.
  let resolveExit!: (e: ChildExit) => void;
  const exited = new Promise<ChildExit>((r) => { resolveExit = r; });
  const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
    const report = () => resolveExit({ code, signal });
    const cap = setTimeout(report, 250);
    cap.unref?.();
    child.once("close", () => { clearTimeout(cap); report(); });
  };
  child.once("exit", onExit);

  child.unref();

  // #168 — THE HANG FIX. `child.unref()` unrefs the child PROCESS handle, but
  // NOT the piped stderr socket: as long as we hold the read end of that pipe
  // referenced, the parent's event loop stays alive and a cold `demo` run hangs
  // after printing (the adopt-a-running-daemon path never spawns, so it exits
  // fine — which is why the hang only showed on a genuinely cold run). We WANT
  // the early-boot stderr for diagnostics, so we keep the pipe until the daemon
  // is adopted (or the wait times out), then release it. The daemon mostly logs
  // to .deeppairing/daemon.log, but it DOES still write stderr post-boot in a
  // few spots (safeHeartbeatTick's "loud but non-fatal" line, the token-sidecar
  // SECURITY refusal), and destroying our read end makes those writes EPIPE. So
  // the daemon entry installs `process.stderr.on("error", …)` (index.ts) to
  // swallow that EPIPE — without it Node would re-raise the write error as an
  // uncaughtException and the daemon we just adopted would exit(1).
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    // #426 — stop watching for exit once adopted (or failed): no listener
    // outlives the wait.
    child.removeListener("exit", onExit);
    try {
      child.stderr?.removeListener("data", onData);
      child.stderr?.destroy();
      (child.stderr as any)?.unref?.();
    } catch { /* pipe already gone */ }
    try { child.unref(); } catch { /* already unref'd */ }
  };
  return { stderrTail: () => stderrBuf, release, exited };
}

/**
 * #136 — version verdict for a discovered daemon vs. THIS process's build.
 *   - "same"    → adopt (fast common path, no behavior change).
 *   - "newer"   → adopt, do NOT kill (killing would DOWNGRADE the user; two
 *                 versions legitimately coexist across projects/terminals).
 *   - "older"   → restart (the whole point: an updated plugin must not keep
 *                 serving pre-fix behavior from the old process).
 *   - "absent"  → restart (no version field ⇒ pre-#136 daemon ⇒ definitely stale).
 *   - "unknown" → restart (a version we can't parse — fail loud, don't adopt
 *                 blind). Distinct from "absent" only for clearer logging.
 */
export type DaemonVersionVerdict = "same" | "newer" | "older" | "absent" | "unknown";

export function classifyDaemonVersion(
  runningVersion: string | undefined | null,
  myVersion: string,
): DaemonVersionVerdict {
  if (runningVersion === undefined || runningVersion === null || runningVersion === "") {
    return "absent";
  }
  const cmp = compareServerVersions(runningVersion, myVersion);
  if (Number.isNaN(cmp)) return "unknown";
  if (cmp < 0) return "older";
  if (cmp > 0) return "newer";
  return "same";
}

/** #136 — the three verdicts that mean "the running daemon is stale; restart it". */
function verdictIsStale(v: DaemonVersionVerdict): boolean {
  return v === "older" || v === "absent" || v === "unknown";
}

/**
 * #136 — `deeppairing doctor` staleness verdict for a daemon that serves THIS
 * project. Pure so it's unit-testable without spinning a daemon: given the
 * running daemon's version and this plugin's version, report whether the daemon
 * is stale and a human-readable line. "newer" is explicitly NOT stale (the user
 * legitimately runs a newer daemon elsewhere; doctor must not tell them to
 * restart it).
 */
export function describeDaemonVersionHealth(
  runningVersion: string | undefined,
  pluginVersion: string,
): { stale: boolean; verdict: DaemonVersionVerdict; message: string } {
  const verdict = classifyDaemonVersion(runningVersion, pluginVersion);
  if (verdict === "same") {
    return { stale: false, verdict, message: `Daemon version v${runningVersion} matches this plugin (v${pluginVersion}).` };
  }
  if (verdict === "newer") {
    return {
      stale: false,
      verdict,
      message: `Daemon is running v${runningVersion}, NEWER than this plugin (v${pluginVersion}) — not stale (you likely run a newer deepPairing in another project). Left as-is.`,
    };
  }
  const runningLabel =
    verdict === "absent" ? "an unversioned build (pre-0.1.4)" :
    verdict === "unknown" ? `an unparseable version ("${runningVersion}")` :
    `v${runningVersion}`;
  return {
    stale: true,
    verdict,
    message:
      `Daemon on this port is running ${runningLabel}, but this plugin is v${pluginVersion}. ` +
      `A plugin update does NOT restart a running daemon, so it keeps serving old code — every shipped fix stays invisible until it restarts.`,
  };
}

/**
 * #136 — block until the daemon we SIGTERM'd is provably down: the process has
 * exited AND the port refuses connections, so the fresh spawn can rebind
 * without EADDRINUSE. Mirrors the e2e teardown barrier (e2e/daemon-harness.ts).
 * Bounded: SIGTERM's graceful path (releaseListenSocket → flush → exit) frees
 * the port fast, but a wedged daemon can't hang the wrapper — after the grace
 * window we escalate to SIGKILL once, then give the kernel a moment to reap.
 * Injectable clock/kill/probe keep it unit-testable with fakes.
 */
async function portRefusesConnections(port: number, timeoutMs = 400): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    let settled = false;
    const done = (refuses: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(refuses);
    };
    socket.once("connect", () => done(false));
    // Only an active refusal proves the port is free; any other error (or a
    // timed-out connect against a wedged accept backlog) is treated as
    // still-bound. The outer deadline bounds total wait, so pessimism is free.
    socket.once("error", (err: NodeJS.ErrnoException) =>
      done(err.code === "ECONNREFUSED" || err.code === "ECONNRESET"),
    );
    socket.setTimeout(timeoutMs, () => done(false));
  });
}

function pidIsGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
}

/**
 * M3-F1 (#221) — a process's START-TIME, used as an anti-PID-recycle token.
 *
 * A raw pid is reusable: the OS can recycle a dead daemon's integer into an
 * unrelated LIVE process inside our SIGTERM grace window, and a blind
 * `SIGKILL(pid)` would then land on that innocent (the reviewer's executed
 * repro killed a throwaway `sleep 600` that had inherited the recycled pid).
 * The (pid, start-time) pair is stable-and-unique for the life of a process,
 * so capturing the start-time at identity-confirm and re-checking it UNCHANGED
 * immediately before the SIGKILL proves we are still signalling the exact same
 * process — not a recycled impostor.
 *
 * Returns an OPAQUE string token (never parsed for meaning, only compared for
 * equality), or `null` when the start-time can't be read. Callers treat `null`
 * (unverifiable) as "do not escalate": fail-safe, never signal a process whose
 * identity we can't pin.
 *
 * Linux: `/proc/<pid>/stat` field 22 (starttime, in clock ticks since boot).
 * The comm field (2nd) may itself contain spaces AND parens, so we split only
 * AFTER the last ')'. It is kernel-maintained and readable regardless of the
 * daemon's event-loop state, so this works even on a daemon too wedged to
 * answer HTTP. macOS/BSD fallback: `ps -p <pid> -o lstart=`.
 */
export function readProcessStartTime(pid: number): string | null {
  try {
    if (process.platform === "linux") {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf-8");
      const rparen = stat.lastIndexOf(")");
      if (rparen === -1) return null;
      // After ')': index 0 = field 3 (state) … starttime = field 22 = index 19.
      const rest = stat.slice(rparen + 1).trim().split(/\s+/);
      const starttime = rest[19];
      return starttime && starttime.length ? starttime : null;
    }
    const out = execFileSync("ps", ["-p", String(pid), "-o", "lstart="], {
      encoding: "utf-8",
      timeout: 2000,
    }).trim();
    return out.length ? out : null;
  } catch {
    return null;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function waitForPortRelease(
  port: number,
  pid: number,
  opts: {
    graceMs?: number;
    killWaitMs?: number;
    kill?: (pid: number, sig: NodeJS.Signals) => void;
    /**
     * M3 (#221) — loud forensics on the SIGKILL escalation. The dogfood saw
     * daemons die with ZERO log, which made diagnosis impossible. Every path
     * that signals a process now logs pid+port+reason BEFORE the signal.
     * Defaults to a no-op so the pure-unit callers stay quiet; ensureDaemon
     * wires `logStale` (stderr) through.
     */
    log?: (msg: string) => void;
    /**
     * M3 (#221) — the projectRoot we believe owns this daemon (ours). Used to
     * recognise a foreign takeover of the port before escalating: if the port
     * now answers as a DIFFERENT project, our SIGTERM'd daemon already released
     * and a squatter/fresh owner bound it — we must never SIGKILL across that.
     */
    expectedProjectRoot?: string;
    /** Injectable identity probe (defaults to the real HTTP one) — testable with fakes.
     *  Used ONLY for forensic logging in the gone-pid branch, never as a SIGKILL gate. */
    probeIdentity?: (port: number) => Promise<{ pid: number; projectRoot: string } | null>;
    /** Injectable pid-liveness check (defaults to the real process.kill(pid,0)) — testable with fakes. */
    pidGone?: (pid: number) => boolean;
    /**
     * M3-F1 (#221) — the target daemon's process START-TIME captured at
     * identity-confirm (before the SIGTERM), the anti-PID-recycle baseline.
     * The SIGKILL escalation only fires if the live start-time still matches
     * this. `undefined`/`null` here ⇒ no verifiable baseline ⇒ NEVER escalate
     * (fail-safe: a raw pid alone is not proof of identity).
     */
    targetStartTime?: string | null;
    /** Injectable start-time reader (defaults to the real /proc reader) — testable with fakes. */
    readStartTime?: (pid: number) => string | null;
  } = {},
): Promise<void> {
  const graceMs = opts.graceMs ?? 6000;
  const killWaitMs = opts.killWaitMs ?? 2000;
  const kill = opts.kill ?? ((p, s) => { try { process.kill(p, s); } catch { /* already gone */ } });
  const log = opts.log ?? (() => {});
  const probeIdentity = opts.probeIdentity ?? probeDaemonIdentity;
  const pidGone = opts.pidGone ?? pidIsGone;
  const readStartTime = opts.readStartTime ?? readProcessStartTime;

  const isDown = async (): Promise<boolean> =>
    pidGone(pid) && (await portRefusesConnections(port));

  const graceDeadline = Date.now() + graceMs;
  while (Date.now() < graceDeadline) {
    if (await isDown()) return;
    await sleep(50);
  }

  // M3-F1 (#221) — the graceful window elapsed WITHOUT a clean release. Before
  // the blind SIGKILL(pid) the pre-M3 code issued, prove we are still about to
  // signal the EXACT process we SIGTERM'd. A raw pid is NOT proof: the OS can
  // recycle a dead daemon's integer into an unrelated LIVE process inside the
  // grace window (the reviewer's executed repro killed a throwaway `sleep 600`
  // that inherited the recycled pid). Two guards, precisely scoped:
  //
  //   (1) pid GONE → there is nothing of OURS left to signal; the integer is
  //       free and may already have been recycled. Never signal. (A forensic
  //       HTTP probe of who, if anyone, now holds the port is logged — for
  //       diagnostics only, it does NOT gate anything.)
  //   (2) pid ALIVE → verify its process START-TIME still equals the baseline
  //       captured at identity-confirm. UNCHANGED ⇒ provably our original
  //       daemon, wedged (ignored SIGTERM) ⇒ escalate. CHANGED or UNREADABLE
  //       (or no baseline) ⇒ the pid was recycled into a different process, or
  //       we can't prove otherwise ⇒ NEVER signal, log the refusal.
  //
  // No HTTP re-confirm gates the SIGKILL itself: a genuinely wedged daemon may
  // be too stuck to answer HTTP, and gating on a reply would defeat the very
  // escalation this exists for. /proc/<pid>/stat is kernel-maintained and stays
  // readable through an event-loop wedge, so the start-time check is the right
  // instrument.
  if (pidGone(pid)) {
    const takeover = await probeIdentity(port);
    log(
      `[deepPairing] waitForPortRelease: SIGTERM'd daemon pid ${pid} on :${port} has exited; ` +
      (takeover
        ? `port now served by pid ${takeover.pid} for ${takeover.projectRoot} — NOT escalating (the pid is free and may have been recycled).`
        : `no daemon answers there — NOT escalating a pid that is gone (and may be recycled).`),
    );
    return;
  }
  const liveStart = readStartTime(pid);
  if (opts.targetStartTime == null || liveStart == null || liveStart !== opts.targetStartTime) {
    log(
      `[deepPairing] waitForPortRelease: NOT escalating to SIGKILL on pid ${pid} (:${port})` +
      `${opts.expectedProjectRoot ? ` for ${opts.expectedProjectRoot}` : ""} — ` +
      `cannot prove it is still our SIGTERM'd daemon ` +
      `(start-time baseline=${opts.targetStartTime ?? "unreadable"}, now=${liveStart ?? "unreadable"}). ` +
      `The pid may have been recycled into an unrelated process; leaving it alone.`,
    );
    return;
  }
  // Provably our original daemon, still alive with an UNCHANGED start-time →
  // wedged (ignored SIGTERM). Escalate ONCE to SIGKILL (bounded fallback), then
  // wait a little longer for the kernel to release the LISTEN slot.
  log(
    `[deepPairing] waitForPortRelease: daemon pid ${pid} on :${port}` +
    `${opts.expectedProjectRoot ? ` (project ${opts.expectedProjectRoot})` : ""}` +
    ` did not exit on SIGTERM within ${graceMs}ms and its start-time is unchanged ` +
    `(confirmed our own wedged daemon, not a recycled pid) — escalating to SIGKILL.`,
  );
  kill(pid, "SIGKILL");
  const killDeadline = Date.now() + killWaitMs;
  while (Date.now() < killDeadline) {
    if (await isDown()) return;
    await sleep(50);
  }
  // Give-up is silent-return (the caller falls through to spawn, which its own
  // waitForDaemon backstops); a leftover socket would surface there as a bind
  // rescan, not a wrapper hang.
}

/**
 * M3 (#221) — why a startup lock cannot establish daemon identity.
 *
 * The batch brief asked whether a `.deeppairing/daemon.lock` (pid+port) would
 * let a spawner tell "my project's daemon" from "a squatter on my slot" WITHOUT
 * a network probe. It would not add safety, and here is the reasoning kept next
 * to the code it would have touched:
 *
 *   - daemon.json IS already the project-scoped pid+port+projectRoot record. It
 *     lives under THIS project's `.deeppairing/`, so it can only ever describe
 *     OUR own daemon. A squatter on our deterministic slot has its OWN
 *     daemon.json in ITS OWN project dir — the two never alias. So the "is this
 *     my daemon?" question a lock would answer is already answered locally.
 *   - The genuinely dangerous question — "who is the process CURRENTLY BOUND to
 *     port P?" — is inherently cross-process and cannot be answered by any file
 *     inside our project dir. Only that port's own `/api/daemon-info` can say,
 *     and that is exactly the identity re-probe every kill path here already
 *     performs (projectRoot guard). A lock file cannot see a foreign squatter's
 *     identity, so it cannot make the SIGTERM/SIGKILL decision any safer.
 *   - The collision experiment (scratchpad, span=1) proved the automatic path
 *     already refuses to signal a foreign daemon on every branch: adopt on
 *     foreign-root, adopt on probe-timeout, fail-to-bind rather than kill on a
 *     full collision. The residual gap was purely FORENSIC (an unlogged SIGKILL
 *     escalation) + a pid-recycle window in waitForPortRelease — both closed
 *     above with logging + a process-START-TIME anti-recycle guard (kernel
 *     /proc, not a network probe), not a lock.
 *
 * #913 uses a separate short-lived startup lock for this project's wrappers.
 * It grants no authority to signal a process or adopt a foreign listener.
 */

/**
 * #136 — decide + act on a running daemon that matched OUR projectRoot. Returns
 * whether the caller should adopt `existing` as-is or fall through to spawn a
 * fresh daemon:
 *   - "adopt"     → version is same/newer, or we couldn't re-confirm the
 *                   daemon's identity (never kill what we can't identify).
 *   - "restarted" → the stale daemon was SIGTERM'd (graceful flush + port
 *                   release) and is gone; the caller must spawn fresh.
 *
 * Deps are injectable so the branching is testable with fakes (no real spawn /
 * real kill / real sockets). Defaults wire the production implementations.
 */
export async function resolveStaleDaemon(
  existing: DaemonInfo,
  myVersion: string,
  projectRoot: string,
  deps: {
    probeIdentity?: (port: number) => Promise<{ pid: number; projectRoot: string; startedAt: string; version?: string } | null>;
    kill?: (pid: number, sig: NodeJS.Signals) => void;
    /** M3-F1 (#221) — 3rd arg carries the anti-recycle start-time baseline captured before the SIGTERM. */
    waitForRelease?: (port: number, pid: number, startTime?: string | null) => Promise<void>;
    log?: (msg: string) => void;
    /** M3-F1 (#221) — injectable start-time reader for the anti-recycle baseline (defaults to the real /proc reader). */
    readStartTime?: (pid: number) => string | null;
  } = {},
): Promise<"adopt" | "restarted"> {
  const probeIdentity = deps.probeIdentity ?? probeDaemonIdentity;
  const kill = deps.kill ?? ((p, s) => { try { process.kill(p, s); } catch { /* already gone */ } });
  const log = deps.log ?? (() => {});
  const readStartTime = deps.readStartTime ?? readProcessStartTime;
  // M3-F1 (#221) — thread the loud log, our projectRoot, and the anti-recycle
  // start-time baseline into the release wait: the SIGKILL escalation is
  // forensically logged AND only fires when the target's start-time is unchanged
  // (never SIGKILL a pid the OS recycled into an unrelated process).
  const waitForRelease =
    deps.waitForRelease ??
    ((port, pid, startTime) =>
      waitForPortRelease(port, pid, {
        log,
        expectedProjectRoot: projectRoot,
        targetStartTime: startTime,
        readStartTime,
      }));

  const verdict = classifyDaemonVersion(existing.version, myVersion);
  if (!verdictIsStale(verdict)) {
    if (verdict === "newer") {
      // Adopt but WARN — this plugin is older than the daemon it's talking to.
      // Killing would downgrade the user; two versions coexist legitimately.
      log(
        `[deepPairing] daemon on :${existing.port} is running v${existing.version} which is NEWER than this plugin (v${myVersion}); adopting it (a newer daemon serves a different project/terminal — refusing to downgrade).`,
      );
    }
    return "adopt";
  }

  // Stale (older/absent/unknown). Re-confirm identity over HTTP BEFORE any
  // SIGTERM: never kill a foreign daemon (different projectRoot) or a recycled
  // pid, and never kill a daemon we can't identify (probe failed ⇒ it may have
  // already died / glitched ⇒ fail-safe adopt, don't hang).
  const identity = await probeIdentity(existing.port);
  if (!identity) {
    log(
      `[deepPairing] daemon on :${existing.port} looked stale (v${existing.version ?? "absent"}) but its identity could not be re-confirmed; adopting rather than signalling an unidentified process.`,
    );
    return "adopt";
  }
  if (identity.pid !== existing.pid || identity.projectRoot !== projectRoot) {
    // Foreign or recycled — the projectRoot guard is the safety net that stops
    // us ever SIGTERM'ing another project's daemon.
    log(
      `[deepPairing] refusing to restart daemon on :${existing.port}: identity drifted since discovery ` +
      `(expected pid ${existing.pid} for ${projectRoot}, now pid ${identity.pid} for ${identity.projectRoot}). Adopting instead.`,
    );
    return "adopt";
  }

  // /api/daemon-info is AUTHORITATIVE (daemon.json can lag a same-second restart
  // — the process writes the file on startup, not atomically with the version
  // it serves). Re-classify against the live version so a daemon.json that
  // merely looked old can't trigger a false-positive kill of an already-current
  // daemon.
  const liveVerdict = classifyDaemonVersion(identity.version, myVersion);
  if (!verdictIsStale(liveVerdict)) {
    log(
      `[deepPairing] daemon on :${existing.port} looked stale in daemon.json (v${existing.version ?? "absent"}) but its live /api/daemon-info reports v${identity.version ?? "absent"} (${liveVerdict}); adopting — not restarting a current daemon.`,
    );
    return "adopt";
  }

  const runningLabel = identity.version ?? (liveVerdict === "absent" ? "pre-0.1.4 (no version)" : "unknown");
  // M3 (#221) — the loud pre-signal line. Name the exact target (pid, port,
  // projectRoot) and the reason BEFORE the SIGTERM so any future "daemon died"
  // incident is diagnosable from the log alone. The identity is HTTP-reconfirmed
  // as OURS (pid + projectRoot) at this point — see the guards above.
  log(
    `[deepPairing] restarting stale daemon: pid ${existing.pid} on :${existing.port} for project ${projectRoot} ` +
    `was running v${runningLabel}, plugin is v${myVersion} — sending SIGTERM (identity HTTP-reconfirmed as ours). ` +
    `A running Node process keeps serving old code after a plugin update; every shipped fix would be invisible until this restart.`,
  );
  // M3-F1 (#221) — capture the target's process START-TIME NOW, while it is the
  // HTTP-reconfirmed OURS process still running (pid can't have been recycled in
  // the window between the confirm above and this line). waitForPortRelease
  // re-checks it UNCHANGED before any SIGKILL escalation, so a pid the OS
  // recycles into an unrelated process during the SIGTERM grace window can never
  // catch the kill. A null baseline (unreadable) ⇒ escalation is skipped
  // (fail-safe); the graceful SIGTERM below still runs.
  const targetStartTime = readStartTime(existing.pid);
  // SIGTERM triggers the daemon's graceful path (releaseListenSocket → flush
  // pending session state → exit 0), so no in-flight review data is lost.
  kill(existing.pid, "SIGTERM");
  await waitForRelease(existing.port, existing.pid, targetStartTime);
  return "restarted";
}

function startupLockPath(projectRoot: string): string {
  return path.join(projectRoot, ".deeppairing", "daemon-start.lock");
}

/**
 * A detached child can outlive its launcher. Hold a child-owned claim from
 * the nonce check through publication, so a replacement launcher either
 * sees the old child's completed startup or supersedes it before it binds.
 * Only the launcher takes the outer startup lock. The child never waits
 * for it, and discovery releases this inner lock before spawning.
 */
export function withDaemonPublication<T>(
  projectRoot: string,
  startupNonce: string,
  run: () => Promise<T>,
): Promise<T> {
  return withAsyncFileLock(
    path.join(projectRoot, ".deeppairing", "daemon-publish.lock"),
    async () => {
      const status = fileLockStatus(startupLockPath(projectRoot), startupNonce);
      if (status !== "owned") throw new Error(`Daemon startup lock ${status} before publication.`);
      return run();
    },
    { label: "Daemon publication", timeoutMs: DEFAULT_READINESS_TIMEOUT_MS, busyHint: `Run ${cliInvocation("doctor")} to inspect it.` },
  );
}

/** Last chance after lock contention. Never signal, spawn or delete a
 * discovery record outside the lock. Verify one consistent snapshot. */
export async function probeAfterStartupTimeout(projectRoot: string): Promise<DaemonInfo | null> {
  const info = readDaemonInfo(projectRoot);
  if (!info?.authToken || info.projectRoot !== projectRoot) return null;
  const peer = await probeDaemonIdentity(info.port);
  if (!peer || peer.projectRoot !== projectRoot || peer.pid !== info.pid || peer.startedAt !== info.startedAt ||
      verdictIsStale(classifyDaemonVersion(peer.version, SERVER_VERSION))) return null;
  // Public GET /api/state checks the project hash but accepts a stale
  // bearer. The internal session list requires it even with no sessions.
  try {
    const res = await fetch(`http://localhost:${info.port}/api/internal/sessions`, {
      signal: AbortSignal.timeout(1500), redirect: "error",
      headers: { "X-Project-Hash": projectHashOf(projectRoot), Authorization: `Bearer ${info.authToken}` },
    });
    await res.body?.cancel();
    if (!res.ok) return null;
  } catch {
    return null;
  }
  const fresh = readDaemonInfo(projectRoot);
  if (!fresh || fresh.projectRoot !== projectRoot || fresh.pid !== info.pid || fresh.port !== info.port || fresh.startedAt !== info.startedAt ||
      fresh.instanceId !== info.instanceId || fresh.authToken !== info.authToken ||
      fs.existsSync(startupLockPath(projectRoot))) return null;
  return info;
}

/**
 * #913 — serialize discovery, version resolution and startup per project.
 * Two concurrent misses otherwise spawn two daemons: the second binds a
 * neighbouring port and both overwrite the same discovery and token files.
 * Every waiter probes again after ownership changes.
 */
export async function ensureDaemon(
  projectRoot: string,
  opts: { onProgress?: (msg: string) => void; standalone?: boolean } = {},
): Promise<DaemonInfo> {
  const dir = path.dirname(daemonInfoPath(projectRoot));
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    return await withAsyncFileLock(
      startupLockPath(projectRoot),
      (nonce) => ensureDaemonUnderLock(projectRoot, opts, nonce),
      // Budget for discovery and stale-daemon retirement before readiness.
      { label: "Daemon startup", timeoutMs: 2 * DEFAULT_READINESS_TIMEOUT_MS, busyHint: `Run ${cliInvocation("doctor")} to inspect it. If no session for this project is starting and the lock is stale, ${cliInvocation("doctor --fix")} offers to remove it after you confirm.` },
    );
  } catch (error) {
    if (isFileLockError(error)) {
      const ready = await probeAfterStartupTimeout(projectRoot);
      if (ready) return ready;
    }
    throw error;
  }
}

async function ensureDaemonUnderLock(
  projectRoot: string,
  opts: { onProgress?: (msg: string) => void; standalone?: boolean },
  startupNonce: string,
): Promise<DaemonInfo> {
  // A1: probe before spawn — adopts a live daemon even if daemon.json is missing.
  // II1 — returns DaemonInfo (not just port) so the caller can pick up
  // the authToken needed to talk to /api/internal/*. Old `: number` return
  // shape was a strict subset of what wrappers need now.
  const existing = await withDaemonPublication(projectRoot, startupNonce, () => isDaemonRunning(projectRoot));
  if (existing) {
    // #136 — version-gate the adoption. A plugin update leaves a NEW MCP
    // subprocess reattaching to the OLD daemon still on the port; without this
    // check it would serve pre-fix behavior indefinitely. resolveStaleDaemon
    // adopts same/newer (fast path), and SIGTERM-restarts older/absent after
    // confirming the daemon is really ours.
    const outcome = await resolveStaleDaemon(existing, SERVER_VERSION, projectRoot, { log: logStale });
    if (outcome === "adopt") {
      return existing.authToken ? existing : waitForDaemon(projectRoot, { onProgress: opts.onProgress });
    }
    // "restarted" — the stale daemon is down + its port is free; fall through
    // to spawn a fresh one below.
  }

  // Spawn daemon
  const { stderrTail, release, exited } = spawnDaemon(projectRoot, { standalone: opts.standalone, startupNonce });

  // Wait for it to be ready — or for our child to die (#426).
  try {
    const info = await waitForDaemon(projectRoot, { onProgress: opts.onProgress, childExit: exited });
    // #168 — daemon adopted: release the stderr pipe so it stops pinning the
    // parent event loop (otherwise a cold `demo`/wrapper start never exits).
    release();
    return info;
  } catch (err) {
    const tail = stderrTail().trim();
    // Capture the diagnostic tail FIRST, then release the pipe.
    release();
    if (tail) {
      throw new Error(`${errorMessage(err)}\nDaemon stderr:\n${tail}`);
    }
    throw err;
  }
}
