/**
 * #807 — standalone daemon lifetime verbs: `deeppairing stop` and
 * `deeppairing serve`.
 *
 * Why `serve` exists. `open`, `present` and `resume` start the project's
 * daemon as a fully detached background process (daemon/lifecycle.ts
 * `daemonSpawnOptions`: its own session/process group on POSIX, its own
 * process group with a hidden console on Windows). That survives a harness
 * that signals the tool call's process group, but not one that kills by
 * containment: a Windows job object with KILL_ON_JOB_CLOSE (Node cannot set
 * CREATE_BREAKAWAY_FROM_JOB) or a Linux subreaper/cgroup that collects
 * orphans. No spawn option gets out of those, so detachment cannot be
 * guaranteed. `serve` is the guaranteed path instead: a foreground process the
 * agent runs in the background with its harness's own background-process
 * support. It starts (or adopts) the daemon, loads the review, and keeps the
 * daemon's idle timer fresh, so the daemon lives exactly as long as a process
 * the harness already keeps alive.
 *
 * The decisions live here as pure functions over injected dependencies so the
 * lifecycle can be tested with fakes; standalone-session.ts and init.ts wire
 * the real daemon calls.
 */

import { ERROR_CODES } from "../error-codes.js";

/**
 * #807 — the daemon answers a read with session_not_registered when its
 * session map has no warm store for this review: it idle-shut (60s with no
 * client) or was reaped and has since been respawned cold by this very
 * command. The store is on disk, so a resume (which only loads it and grants
 * nothing) makes the read answerable. This is narrower than keeping the
 * daemon alive while a review is pending: nothing changes for Claude Code
 * sessions, and a daemon nobody is reading from still shuts down.
 */
export function isResumeRequired(err: unknown): boolean {
  return err instanceof Error && "status" in err && err.status === 404 &&
    "code" in err && err.code === ERROR_CODES.session_not_registered;
}

/** Run `read`; if the daemon needs the review resumed, resume once and read again. */
export async function retryAfterResume<T>(read: () => Promise<T>, resume: () => Promise<unknown>): Promise<T> {
  try {
    return await read();
  } catch (err) {
    if (!isResumeRequired(err)) throw err;
  }
  await resume();
  return read();
}

/** How often `serve` refreshes the daemon: well inside its 60s idle window. */
export const SERVE_KEEPALIVE_MS = 20_000;

export interface RunningDaemon { pid: number; port: number; authToken?: string }

/** Two discoveries name the same daemon process (not a replacement on the same port). */
export function sameDaemon(a: RunningDaemon, b: RunningDaemon): boolean {
  return a.pid === b.pid && a.port === b.port;
}

/**
 * The stop request never reached a daemon answer (connection refused or
 * reset, timeout). Distinct from a daemon that answered with a refusal, so a
 * concurrent stop that already freed the listener can be told apart.
 */
export class StopTransportError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "StopTransportError";
  }
}

export type StopRequestOutcome =
  | { status: "stopping"; pid: number }
  | { status: "in_use"; pid: number; liveSessions: number };

export interface StopDeps {
  /** Find this project's live daemon without starting one. */
  findDaemon(): Promise<RunningDaemon | null>;
  /** Ask that daemon to shut down through its cooperative shutdown route. */
  requestStop(daemon: RunningDaemon): Promise<StopRequestOutcome>;
  /** Resolve true once the daemon no longer answers (false on timeout). */
  waitForExit(daemon: RunningDaemon): Promise<boolean>;
}

export interface StopReceipt {
  sessionId?: string;
  stopped: boolean;
  status: "stopped" | "not_running" | "in_use" | "stopping";
  pid?: number;
  liveSessions?: number;
  /** A different daemon now answers for this project; stop left it alone. */
  replacementPid?: number;
  message: string;
}

/**
 * `deeppairing stop`. Idempotent: with nothing running it reports
 * not_running and succeeds. It never kills by pid: it asks the daemon to run
 * its own shutdown (flush, broadcast, exit), and the daemon refuses while a
 * Claude Code session is still registered with it.
 */
export async function stopStandaloneDaemon(sessionId: string | undefined, deps: StopDeps): Promise<StopReceipt> {
  const base = sessionId ? { sessionId } : {};
  const daemon = await deps.findDaemon();
  if (!daemon) {
    return { ...base, stopped: false, status: "not_running", message: "No deepPairing daemon is running for this project." };
  }
  let outcome: StopRequestOutcome;
  try {
    outcome = await deps.requestStop(daemon);
  } catch (err) {
    // Sol #811 P2: a concurrent stop may free the listener between our
    // discovery and our POST. Re-check the captured instance: still there
    // means a real failure (keep the error); gone or replaced means it
    // stopped. Never retry against a replacement.
    if (!(err instanceof StopTransportError)) throw err;
    const now = await deps.findDaemon();
    if (now && sameDaemon(now, daemon)) throw err;
    if (now) {
      return {
        ...base, stopped: true, status: "stopped", pid: daemon.pid, replacementPid: now.pid,
        message: `The daemon exited (another stop finished first). A different daemon (pid ${now.pid}) now runs for this project; it was left alone.`,
      };
    }
    return { ...base, stopped: true, status: "stopped", pid: daemon.pid, message: "The daemon exited (another stop finished first)." };
  }
  if (outcome.status === "in_use") {
    return {
      ...base, stopped: false, status: "in_use", pid: outcome.pid, liveSessions: outcome.liveSessions,
      message: `The daemon was left running: ${outcome.liveSessions} Claude Code session(s) still use it. It shuts down by itself once they end and it is idle.`,
    };
  }
  if (await deps.waitForExit({ ...daemon, pid: outcome.pid })) {
    return { ...base, stopped: true, status: "stopped", pid: outcome.pid, message: "The daemon flushed its state and exited." };
  }
  return {
    ...base, stopped: false, status: "stopping", pid: outcome.pid,
    message: "The daemon accepted the stop but is still answering. Run deeppairing stop again in a few seconds.",
  };
}

export type ServeKeepAlive = "alive" | "gone" | "ended";

export interface ServeDeps {
  /**
   * Start or adopt the daemon and load the review (the `resume` verb),
   * returning the receipt and the identity of the daemon that produced it.
   */
  resume(): Promise<{ receipt: { sessionId: string; companionUrl: string; endedAt?: string }; daemon: RunningDaemon }>;
  /** Find this project's live daemon without starting one. */
  findDaemon(): Promise<RunningDaemon | null>;
  /** Refresh that exact daemon's idle timer (never start one). */
  keepAlive(daemon: RunningDaemon): Promise<ServeKeepAlive>;
  /** Wait `ms`, resolving early when `signal` aborts. */
  sleep(ms: number, signal: AbortSignal): Promise<void>;
  /** Print one JSON line on stdout. */
  print(line: Record<string, unknown>): void;
  keepAliveMs?: number;
}

export type ServeExitStatus = "daemon_stopped" | "session_ended" | "interrupted";

/**
 * `deeppairing serve --session-id ID`. Prints the resume receipt (with
 * "serving": true) as soon as the review is loaded, then holds until the
 * daemon stops (`deeppairing stop`, or anything else that ends it), the human
 * ends the review, or the process is interrupted. It prints one final JSON
 * line with "serving": false and the reason. Interrupting serve does not stop
 * the daemon: it returns to its normal 60s idle shutdown.
 */
export async function serveStandaloneSession(deps: ServeDeps, signal: AbortSignal): Promise<ServeExitStatus> {
  // Sol #811 P2: pin the daemon instance that produced this receipt (and its
  // companion URL), not whatever a later lookup finds. If another daemon takes
  // the project's port at any point, serve reports the stop instead of
  // silently holding the replacement open behind a stale URL.
  const { receipt, daemon: pinned } = await deps.resume();
  if (receipt.endedAt) {
    deps.print({ ...receipt, serving: false, status: "session_ended" });
    return "session_ended";
  }
  const done = (status: ServeExitStatus, extra: Record<string, unknown> = {}): ServeExitStatus => {
    deps.print({ sessionId: receipt.sessionId, serving: false, status, ...extra });
    return status;
  };
  const keepAliveMs = deps.keepAliveMs ?? SERVE_KEEPALIVE_MS;
  deps.print({ ...receipt, serving: true, keepAliveMs });
  while (!signal.aborted) {
    await deps.sleep(keepAliveMs, signal);
    if (signal.aborted) break;
    const current = await deps.findDaemon();
    if (!current) return done("daemon_stopped");
    if (!sameDaemon(current, pinned)) return done("daemon_stopped", { replacementPid: current.pid });
    // The token is stable for the pinned process: refresh with the original.
    const state = await deps.keepAlive(pinned);
    if (state === "gone") return done("daemon_stopped");
    if (state === "ended") return done("session_ended");
  }
  return done("interrupted");
}

/** Abortable sleep for the real `serve` loop. */
export function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(() => { signal.removeEventListener("abort", onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(timer); resolve(); };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
