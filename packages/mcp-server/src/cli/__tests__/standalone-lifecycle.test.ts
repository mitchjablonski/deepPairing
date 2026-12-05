/**
 * #807 — standalone daemon lifetime decisions, tested with fakes:
 *   - the background daemon's spawn options (detached on POSIX and Windows,
 *     hidden console, no inherited stdio), via an injected spawner;
 *   - reads transparently resume a review the daemon lost to an idle exit or
 *     a cold respawn, and only for that error;
 *   - `stop` is cooperative, idempotent and leaves a shared daemon running;
 *   - `serve` holds the daemon until it stops, the review ends, or it is
 *     interrupted.
 */
import { describe, it, expect } from "vitest";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { daemonSpawnOptions, spawnDaemon } from "../../daemon/lifecycle.js";
import {
  isResumeRequired, retryAfterResume, serveStandaloneSession, stopStandaloneDaemon, StopTransportError,
  type RunningDaemon, type ServeKeepAlive, type StopDeps, type StopRequestOutcome,
} from "../standalone-lifecycle.js";
import { ERROR_CODES } from "../../error-codes.js";

class FakeChild extends EventEmitter {
  stderr = new PassThrough();
  unrefCalls = 0;
  unref(): void { this.unrefCalls++; }
}

describe("daemon spawn options (#807)", () => {
  it("detaches the daemon on every platform, hides the Windows console and inherits no stdio", () => {
    const options = daemonSpawnOptions("/proj", { PATH: "/bin" });
    expect(options).toMatchObject({
      cwd: "/proj",
      detached: true,
      windowsHide: true,
      stdio: ["ignore", "ignore", "pipe"],
    });
    expect(options.env).toEqual({ PATH: "/bin", DEEPPAIRING_PROJECT_ROOT: "/proj" });
  });

  it("marks a standalone spawn and strips an inherited marker otherwise (#808)", () => {
    expect(daemonSpawnOptions("/proj", { PATH: "/bin" }, { standalone: true }).env)
      .toEqual({ PATH: "/bin", DEEPPAIRING_PROJECT_ROOT: "/proj", DEEPPAIRING_STANDALONE: "1" });
    expect(daemonSpawnOptions("/proj", { PATH: "/bin", DEEPPAIRING_STANDALONE: "1" }).env)
      .toEqual({ PATH: "/bin", DEEPPAIRING_PROJECT_ROOT: "/proj" });
  });

  it("spawnDaemon passes those options to the spawner, unrefs the child and drops the pipe on release", async () => {
    const calls: Array<{ command: string; args: string[]; options: SpawnOptions }> = [];
    const child = new FakeChild();
    const spawner = (command: string, args: string[], options: SpawnOptions) => {
      calls.push({ command, args, options });
      return child as unknown as ChildProcess;
    };
    const handle = spawnDaemon("/proj", {}, spawner);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.command).toBe("node");
    expect(calls[0]!.args[0]).toMatch(/(index|daemon)\.js$/);
    expect(calls[0]!.options).toMatchObject({ cwd: "/proj", detached: true, windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
    expect((calls[0]!.options.env as NodeJS.ProcessEnv).DEEPPAIRING_PROJECT_ROOT).toBe("/proj");
    expect(child.unrefCalls).toBe(1);

    child.stderr.write("booting\n");
    await new Promise((r) => setImmediate(r));
    expect(handle.stderrTail()).toContain("booting");
    handle.release();
    expect(child.stderr.destroyed).toBe(true);
    expect(child.listenerCount("exit")).toBe(0);
  });
});

function daemonError(status: number, code?: string): Error {
  return Object.assign(new Error("[deepPairing] daemon error"), { status, ...(code ? { code } : {}) });
}

describe("reads resume a review the daemon lost (#807)", () => {
  it("recognizes only the session_not_registered 404", () => {
    expect(isResumeRequired(daemonError(404, ERROR_CODES.session_not_registered))).toBe(true);
    expect(isResumeRequired(daemonError(404))).toBe(false);
    expect(isResumeRequired(daemonError(409, ERROR_CODES.session_not_registered))).toBe(false);
    expect(isResumeRequired(daemonError(404, ERROR_CODES.artifact_not_in_session))).toBe(false);
    expect(isResumeRequired("session_not_registered")).toBe(false);
  });

  it("resumes once and reads again after an idle exit or a cold respawn", async () => {
    const events: string[] = [];
    let warm = false;
    const result = await retryAfterResume(
      async () => {
        events.push("read");
        if (!warm) throw daemonError(404, ERROR_CODES.session_not_registered);
        return { waitStatus: "feedback_available" };
      },
      async () => { events.push("resume"); warm = true; },
    );
    expect(result).toEqual({ waitStatus: "feedback_available" });
    expect(events).toEqual(["read", "resume", "read"]);
  });

  it("does not resume a warm read or on any other error", async () => {
    let resumes = 0;
    await expect(retryAfterResume(async () => "ok", async () => { resumes++; })).resolves.toBe("ok");
    await expect(retryAfterResume(async () => { throw daemonError(404, ERROR_CODES.artifact_not_in_session); },
      async () => { resumes++; })).rejects.toMatchObject({ code: ERROR_CODES.artifact_not_in_session });
    expect(resumes).toBe(0);
  });

  it("resumes at most once and surfaces a second failure", async () => {
    let reads = 0;
    let resumes = 0;
    await expect(retryAfterResume(async () => { reads++; throw daemonError(404, ERROR_CODES.session_not_registered); },
      async () => { resumes++; })).rejects.toMatchObject({ status: 404 });
    expect([reads, resumes]).toEqual([2, 1]);
  });

  it("surfaces a failed resume without reading again", async () => {
    let reads = 0;
    await expect(retryAfterResume(async () => { reads++; throw daemonError(404, ERROR_CODES.session_not_registered); },
      async () => { throw new Error("Standalone session does not exist in this project."); })).rejects.toThrow("does not exist");
    expect(reads).toBe(1);
  });
});

/** A fake project daemon: one process that `stop` can end, optionally shared with MCP wrappers. */
class FakeDaemon implements StopDeps {
  running: RunningDaemon | null;
  liveSessions = 0;
  exitsOnStop = true;
  stopRequests = 0;
  constructor(running: RunningDaemon | null) { this.running = running; }
  async findDaemon() { return this.running; }
  async requestStop(daemon: RunningDaemon): Promise<StopRequestOutcome> {
    this.stopRequests++;
    if (this.liveSessions > 0) return { status: "in_use", pid: daemon.pid, liveSessions: this.liveSessions };
    if (this.exitsOnStop) this.running = null;
    return { status: "stopping", pid: daemon.pid };
  }
  async waitForExit() { return this.running === null; }
}

describe("deeppairing stop (#807)", () => {
  it("stops a running daemon, then reports not_running on a repeat (idempotent)", async () => {
    const daemon = new FakeDaemon({ pid: 4242, port: 20001 });
    await expect(stopStandaloneDaemon("review_1", daemon)).resolves.toMatchObject({
      sessionId: "review_1", stopped: true, status: "stopped", pid: 4242,
    });
    await expect(stopStandaloneDaemon("review_1", daemon)).resolves.toMatchObject({
      sessionId: "review_1", stopped: false, status: "not_running",
    });
    expect(daemon.stopRequests).toBe(1);
  });

  it("never asks a daemon to stop when none is running", async () => {
    const daemon = new FakeDaemon(null);
    const receipt = await stopStandaloneDaemon(undefined, daemon);
    expect(receipt).toMatchObject({ stopped: false, status: "not_running" });
    expect(receipt).not.toHaveProperty("sessionId");
    expect(daemon.stopRequests).toBe(0);
  });

  it("leaves a daemon running that Claude Code sessions still use", async () => {
    const daemon = new FakeDaemon({ pid: 4242, port: 20001 });
    daemon.liveSessions = 2;
    await expect(stopStandaloneDaemon(undefined, daemon)).resolves.toMatchObject({
      stopped: false, status: "in_use", liveSessions: 2, pid: 4242,
    });
    expect(daemon.running).not.toBeNull();
  });

  it("reports stopping, not stopped, when the daemon has not exited by the deadline", async () => {
    const daemon = new FakeDaemon({ pid: 4242, port: 20001 });
    daemon.exitsOnStop = false;
    await expect(stopStandaloneDaemon(undefined, daemon)).resolves.toMatchObject({ stopped: false, status: "stopping" });
  });

  describe("a concurrent stop freed the listener first (Sol #811 P2)", () => {
    const original = { pid: 4242, port: 20001 };
    /** Discovery sees `original`; by the POST, `after` is what answers for the project. */
    function racedDaemon(after: RunningDaemon | null) {
      let finds = 0;
      let stopRequests = 0;
      const deps: StopDeps = {
        findDaemon: async () => (finds++ === 0 ? original : after),
        requestStop: async () => {
          stopRequests++;
          throw new StopTransportError("connect ECONNREFUSED");
        },
        waitForExit: async () => { throw new Error("must not wait after a transport failure"); },
      };
      return { deps, stopRequests: () => stopRequests };
    }

    it("reports stopped when the captured daemon is gone", async () => {
      const raced = racedDaemon(null);
      await expect(stopStandaloneDaemon("review_1", raced.deps)).resolves.toMatchObject({
        sessionId: "review_1", stopped: true, status: "stopped", pid: 4242,
      });
      expect(raced.stopRequests()).toBe(1);
    });

    it("reports stopped and never retries against a replacement daemon", async () => {
      const raced = racedDaemon({ pid: 5151, port: 20001 });
      const receipt = await stopStandaloneDaemon(undefined, raced.deps);
      expect(receipt).toMatchObject({ stopped: true, status: "stopped", pid: 4242, replacementPid: 5151 });
      expect(raced.stopRequests()).toBe(1);
    });

    it("keeps the transport error while the captured daemon is still present", async () => {
      const raced = racedDaemon({ ...original });
      await expect(stopStandaloneDaemon(undefined, raced.deps)).rejects.toThrow("connect ECONNREFUSED");
      expect(raced.stopRequests()).toBe(1);
    });

    it("does not treat a daemon's own refusal as a race", async () => {
      // Even with the daemon gone on re-discovery, an answered refusal surfaces.
      let finds = 0;
      const deps: StopDeps = {
        findDaemon: async () => (finds++ === 0 ? original : null),
        requestStop: async () => { throw new Error("Confirm-pid mismatch"); },
        waitForExit: async () => true,
      };
      await expect(stopStandaloneDaemon(undefined, deps)).rejects.toThrow("Confirm-pid mismatch");
    });
  });
});

describe("deeppairing serve (#807)", () => {
  function fakeServe(
    states: ServeKeepAlive[],
    opts: { endedAt?: string; abortAfterSleeps?: number; daemons?: Array<RunningDaemon | null> } = {},
  ) {
    const printed: Array<Record<string, unknown>> = [];
    const sleeps: number[] = [];
    const controller = new AbortController();
    let keepAlives = 0;
    let finds = 0;
    const refreshed: RunningDaemon[] = [];
    const served = { pid: 4242, port: 20001, authToken: "tok" };
    const deps = {
      resume: async () => ({
        receipt: { sessionId: "review_1", companionUrl: "http://localhost:20001/?session=review_1",
          ...(opts.endedAt ? { endedAt: opts.endedAt } : {}) },
        daemon: served,
      }),
      // One discovery per tick. Default: the served daemon throughout.
      findDaemon: async () => {
        const i = finds++;
        return opts.daemons && i < opts.daemons.length ? opts.daemons[i] : served;
      },
      keepAlive: async (daemon: RunningDaemon) => { refreshed.push(daemon); return states[keepAlives++] ?? "alive"; },
      sleep: async (ms: number) => {
        sleeps.push(ms);
        if (opts.abortAfterSleeps !== undefined && sleeps.length >= opts.abortAfterSleeps) controller.abort();
      },
      print: (line: Record<string, unknown>) => { printed.push(line); },
      keepAliveMs: 15_000,
    };
    return { deps, printed, sleeps, controller, refreshed, keepAliveCount: () => keepAlives };
  }

  it("prints the receipt, refreshes the daemon on each tick, and exits when the daemon is stopped", async () => {
    const f = fakeServe(["alive", "alive", "gone"]);
    await expect(serveStandaloneSession(f.deps, f.controller.signal)).resolves.toBe("daemon_stopped");
    expect(f.printed[0]).toMatchObject({ sessionId: "review_1", serving: true, keepAliveMs: 15_000 });
    expect(f.printed.at(-1)).toEqual({ sessionId: "review_1", serving: false, status: "daemon_stopped" });
    expect(f.printed).toHaveLength(2);
    expect(f.keepAliveCount()).toBe(3);
    expect(f.sleeps).toEqual([15_000, 15_000, 15_000]);
  });

  it("pins the served daemon and reports a stop when a replacement takes the port (Sol #811 P2)", async () => {
    const served = { pid: 4242, port: 20001, authToken: "tok" };
    const replacement = { pid: 5151, port: 20001, authToken: "tok2" };
    const f = fakeServe([], { daemons: [{ ...served, authToken: "tok-seen-later" }, replacement] });
    await expect(serveStandaloneSession(f.deps, f.controller.signal)).resolves.toBe("daemon_stopped");
    expect(f.printed.at(-1)).toEqual({ sessionId: "review_1", serving: false, status: "daemon_stopped", replacementPid: 5151 });
    // Only the pinned instance was ever refreshed, with its original token; the replacement never was.
    expect(f.refreshed).toEqual([served]);
  });

  it("reports a stop when the daemon is gone at the next tick", async () => {
    const f = fakeServe([], { daemons: [null] });
    await expect(serveStandaloneSession(f.deps, f.controller.signal)).resolves.toBe("daemon_stopped");
    expect(f.keepAliveCount()).toBe(0);
  });

  it("pins the daemon that produced the receipt when another takes over before the first poll (Sol #811 P2)", async () => {
    // Daemon A (4242) answered resume; B (5151) already owns the port at the first lookup.
    const f = fakeServe([], { daemons: [{ pid: 5151, port: 20001, authToken: "tokB" }] });
    await expect(serveStandaloneSession(f.deps, f.controller.signal)).resolves.toBe("daemon_stopped");
    expect(f.printed[0]).toMatchObject({ serving: true, companionUrl: "http://localhost:20001/?session=review_1" });
    expect(f.printed.at(-1)).toEqual({ sessionId: "review_1", serving: false, status: "daemon_stopped", replacementPid: 5151 });
    expect(f.refreshed).toEqual([]);
  });

  it("exits when the human ends the review", async () => {
    const f = fakeServe(["alive", "ended"]);
    await expect(serveStandaloneSession(f.deps, f.controller.signal)).resolves.toBe("session_ended");
    expect(f.printed.at(-1)).toMatchObject({ serving: false, status: "session_ended" });
  });

  it("does not hold an already ended review", async () => {
    const f = fakeServe([], { endedAt: "2026-12-01T00:00:00.000Z" });
    await expect(serveStandaloneSession(f.deps, f.controller.signal)).resolves.toBe("session_ended");
    expect(f.printed).toEqual([expect.objectContaining({ serving: false, status: "session_ended", endedAt: "2026-12-01T00:00:00.000Z" })]);
    expect(f.sleeps).toEqual([]);
  });

  it("stops holding on interrupt without another keep-alive", async () => {
    const f = fakeServe([], { abortAfterSleeps: 2 });
    await expect(serveStandaloneSession(f.deps, f.controller.signal)).resolves.toBe("interrupted");
    expect(f.keepAliveCount()).toBe(1);
    expect(f.printed.at(-1)).toEqual({ sessionId: "review_1", serving: false, status: "interrupted" });
  });
});
