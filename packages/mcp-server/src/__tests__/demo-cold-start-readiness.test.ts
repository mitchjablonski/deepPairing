/**
 * #168 — cold-start readiness: adaptive wait + progress line + truthful timeout.
 *
 * The old `waitForDaemon` gave up at a hardcoded 10s while a healthy daemon was
 * still cold-booting (~22s measured on WSL /mnt/c 9P), so a cold demo run
 * "failed" then "worked on retry". These tests drive the REAL `waitForDaemon`
 * with a fake clock + a fake slow-boot probe (fakes-not-mocks: plain functions
 * satisfying the injected seams) — no real daemon spawn — and pin the truthful
 * timeout message the old code lied on (wrong port range, phantom daemon.log,
 * the dead-end npm-bin `doctor` invocation).
 */
import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  waitForDaemon,
  withDaemonPublication,
  probeAfterStartupTimeout,
  buildReadinessTimeoutMessage,
  DEFAULT_READINESS_TIMEOUT_MS,
  READINESS_PROGRESS_MESSAGE,
  MAX_PORT_ATTEMPTS,
  DaemonExitedDuringStartupError,
  type DaemonInfo,
} from "../daemon/lifecycle.js";
import { preferredPortFor } from "../project-root.js";
import { lockBootMatches, fileLockStatus, withAsyncFileLock } from "../store/file-lock.js";
import { SERVER_VERSION } from "../version.js";

describe("#913 daemon startup claims", () => {
  it("checks the unrounded boot estimate for startup locks and their guards", () => {
    const owner = { bootId: "uptime-boot:120", startupBootMs: 7_229_900 };
    const adjacent = (file: string) => lockBootMatches(file, owner, "uptime-boot:121", 7_230_100);
    expect(adjacent("daemon-start.lock")).toBe(true);
    expect(adjacent("daemon-publish.lock.break")).toBe(true);
    expect(adjacent("preferences.json.lock")).toBe(false);
    // A small wall-clock correction must not invalidate an exact match.
    expect(lockBootMatches("daemon-start.lock", owner, owner.bootId, 7_225_000)).toBe(true);
    expect(lockBootMatches("daemon-start.lock", owner, "uptime-boot:121", 7_280_000)).toBe(false);
    expect(lockBootMatches("daemon-start.lock", { bootId: owner.bootId }, "uptime-boot:121", 7_230_100)).toBe(false);
    expect(lockBootMatches("daemon-start.lock", owner, "linux-uuid", 7_230_100)).toBe(false);
  });

  it("adopts only a current, stable, authenticated listener on the final read-only probe", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dp-final-probe-"));
    const dir = path.join(root, ".deeppairing");
    fs.mkdirSync(dir);
    const file = path.join(dir, "daemon.json");
    const info = { ...infoAt(29123), version: SERVER_VERSION, projectRoot: root };
    fs.writeFileSync(file, JSON.stringify(info));
    try {
      let status = 200;
      vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
        if (url.endsWith("/api/daemon-info")) return Response.json(info);
        if (!url.endsWith("/api/internal/sessions")) return new Response(null, { status: 404 });
        return new Response(null, { status: new Headers(init.headers).get("Authorization") === "Bearer fixture" ? status : 401 });
      });
      expect(await probeAfterStartupTimeout(root)).toEqual(info);
      status = 401;
      expect(await probeAfterStartupTimeout(root)).toBeNull();
      status = 200;
      fs.writeFileSync(path.join(dir, "daemon-start.lock"), "busy");
      expect(await probeAfterStartupTimeout(root)).toBeNull();
      expect(fs.existsSync(file)).toBe(true);
    } finally {
      vi.unstubAllGlobals();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps ownership across awaits, then fences late children even after a failed launch", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dp-startup-lock-"));
    const file = path.join(tmp, "daemon-start.lock");
    const opts = { label: "Startup", timeoutMs: 1_000 };
    let previous = "";
    try {
      await expect(withAsyncFileLock(file, async (nonce) => {
        previous = nonce;
        await expect(withAsyncFileLock(file, async () => "unexpected", { ...opts, timeoutMs: 0 }))
          .rejects.toMatchObject({ code: "ELOCKED" });
        expect(fileLockStatus(file, nonce)).toBe("owned");
        throw new Error("failed launch");
      }, opts)).rejects.toThrow("failed launch");
      expect(fileLockStatus(file, previous)).toBe("released");
      await withAsyncFileLock(file, async (nonce) => {
        expect(fileLockStatus(file, previous)).toBe("replaced");
        expect(fileLockStatus(file, nonce)).toBe("owned");
      }, opts);
      expect(fs.existsSync(file)).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("waits for an orphan's in-flight publication before a new launcher probes", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dp-publish-"));
    const dir = path.join(root, ".deeppairing");
    fs.mkdirSync(dir);
    const file = path.join(dir, "daemon-start.lock");
    const opts = { label: "Startup", timeoutMs: 1_000 };
    let finish!: () => void;
    const blocked = new Promise<void>((resolve) => { finish = resolve; });
    const events: string[] = [];
    let child!: Promise<void>;
    let firstNonce = "";
    try {
      await withAsyncFileLock(file, async (nonce) => {
        firstNonce = nonce;
        child = withDaemonPublication(root, nonce, async () => {
          events.push("binding");
          await blocked;
          events.push("published");
        });
      }, opts);
      await withAsyncFileLock(file, async (nonce) => {
        const probe = withDaemonPublication(root, nonce, async () => { events.push("probe"); });
        expect(events).toEqual(["binding"]);
        finish();
        await Promise.all([child, probe]);
        expect(events).toEqual(["binding", "published", "probe"]);
        await expect(withDaemonPublication(root, firstNonce, async () => "late"))
          .rejects.toThrow("startup lock replaced");
      }, opts);
    } finally {
      finish();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

/** A fake clock whose sleep() advances virtual time — deterministic, instant. */
function fakeClock() {
  let t = 0;
  return {
    now: () => t,
    sleep: async (ms: number) => { t += ms; },
  };
}

const infoAt = (port: number): DaemonInfo => ({
  pid: 4242,
  authToken: "fixture",
  port,
  startedAt: new Date(0).toISOString(),
});

describe("#168 waitForDaemon — adaptive readiness", () => {
  it("waits for the matching credential when the listener appears first (#913)", async () => {
    const clock = fakeClock();
    const ready = infoAt(29123);
    const info = await waitForDaemon("/proj", {
      isRunning: async () => clock.now() ? ready : { ...ready, authToken: undefined },
      now: clock.now, sleep: clock.sleep,
    });
    expect(info).toEqual(ready);
    expect(clock.now()).toBeGreaterThan(0);
  });

  it("adopts a daemon that boots at ~22s (would have thrown under the old 10s ceiling)", async () => {
    const clock = fakeClock();
    const bootAtMs = 22_000;
    const isRunning = async () => (clock.now() >= bootAtMs ? infoAt(29123) : null);

    const info = await waitForDaemon("/proj", {
      isRunning,
      now: clock.now,
      sleep: clock.sleep,
      pollIntervalMs: 500,
      onProgress: () => {},
      timeoutMs: DEFAULT_READINESS_TIMEOUT_MS, // 40s — the fix
    });
    expect(info.port).toBe(29123);
  });

  it("PRE-FIX shape: the same 22s boot times out under the old 10s ceiling", async () => {
    const clock = fakeClock();
    const isRunning = async () => (clock.now() >= 22_000 ? infoAt(29123) : null);
    await expect(
      waitForDaemon("/proj", {
        isRunning,
        now: clock.now,
        sleep: clock.sleep,
        pollIntervalMs: 500,
        onProgress: () => {},
        describeHolders: async () => "No daemon.json found.",
        timeoutMs: 10_000, // the OLD hardcoded ceiling
      }),
    ).rejects.toThrow(/did not become ready within 10000ms/);
  });

  it("emits exactly one progress line after ~5s so a cold boot doesn't look hung", async () => {
    const clock = fakeClock();
    const isRunning = async () => (clock.now() >= 15_000 ? infoAt(1) : null);
    const progress: string[] = [];
    await waitForDaemon("/proj", {
      isRunning,
      now: clock.now,
      sleep: clock.sleep,
      pollIntervalMs: 500,
      progressAfterMs: 5_000,
      onProgress: (m) => progress.push(m),
    });
    expect(progress).toEqual([READINESS_PROGRESS_MESSAGE]);
  });

  it("skips the progress line when the daemon is already up (fast adopt)", async () => {
    const clock = fakeClock();
    const isRunning = async () => infoAt(1); // ready on the first probe
    const progress: string[] = [];
    await waitForDaemon("/proj", { isRunning, now: clock.now, sleep: clock.sleep, onProgress: (m) => progress.push(m) });
    expect(progress).toEqual([]);
  });
});

describe("#168 buildReadinessTimeoutMessage — truthful on every clause", () => {
  it("reports THIS project's actual probed port range, not the shared 3847 base", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dp-timeout-msg-"));
    const first = preferredPortFor(root);
    const last = first + MAX_PORT_ATTEMPTS - 1;
    const msg = buildReadinessTimeoutMessage({ timeoutMs: 40_000, projectRoot: root, hint: "No daemon.json found." });
    expect(msg).toContain(`probed this project's ports ${first}–${last}`);
    // The test port window is ~20000-32000, so the hardcoded 3847 (the old bug)
    // must NOT appear.
    expect(first).not.toBe(3847);
    expect(msg).not.toContain("3847");
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("does NOT cite daemon.log before it exists, and DOES once it does", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dp-timeout-log-"));
    const cold = buildReadinessTimeoutMessage({ timeoutMs: 40_000, projectRoot: root, hint: "x" });
    expect(cold).not.toContain("daemon.log");

    const logPath = path.join(root, ".deeppairing", "daemon.log");
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    fs.writeFileSync(logPath, "boot\n");
    const warm = buildReadinessTimeoutMessage({ timeoutMs: 40_000, projectRoot: root, hint: "x" });
    expect(warm).toContain(logPath);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("recommends a path-form doctor command, never the dead-end npx form", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dp-timeout-dr-"));
    const msg = buildReadinessTimeoutMessage({ timeoutMs: 40_000, projectRoot: root, hint: "x" });
    expect(msg).toContain("doctor");
    // Needle assembled from fragments so this assertion doesn't itself trip the
    // dead-end guard (no-npx-deeppairing.test.ts).
    expect(msg).not.toContain(["npx", "deeppairing", "doctor"].join(" "));
    fs.rmSync(root, { recursive: true, force: true });
  });
});

// L1 (#218) — #168's local doctorCommandHint was folded into the shared
// cli-invocation helper (one source of truth for source-vs-installed form).
// The buildReadinessTimeoutMessage tests above still pin the diagnostic's
// truthfulness; cli-invocation.test.ts pins the helper's per-layout output.

describe("#426 waitForDaemon — the spawned child's exit ends the wait", () => {
  it("rejects at the next poll once the child exits, naming the code/signal", async () => {
    const clock = fakeClock();
    let polls = 0;
    const err = await waitForDaemon("/proj", {
      isRunning: async () => { polls++; return null; },
      now: clock.now,
      sleep: clock.sleep,
      onProgress: () => {},
      childExit: Promise.resolve({ code: 2, signal: null }),
    }).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(DaemonExitedDuringStartupError);
    expect((err as Error).message).toContain("exit code 2");
    expect(clock.now()).toBeLessThan(1_000); // not the 40 s ceiling
    expect(polls).toBeLessThanOrEqual(2);

    const bySignal = await waitForDaemon("/proj", {
      isRunning: async () => null, now: clock.now, sleep: clock.sleep, onProgress: () => {},
      childExit: Promise.resolve({ code: null, signal: "SIGTERM" }),
    }).then(() => null, (e: unknown) => e as Error);
    expect(bySignal?.message).toContain("signal SIGTERM");
  });

  it("still adopts a daemon that is ready at the final check (e.g. another wrapper's)", async () => {
    const clock = fakeClock();
    let exited = false;
    const info = await waitForDaemon("/proj", {
      isRunning: async () => (exited ? infoAt(29124) : null),
      now: clock.now,
      sleep: async (ms) => { await clock.sleep(ms); exited = true; },
      onProgress: () => {},
      childExit: new Promise((r) => setTimeout(() => r({ code: 0, signal: null }), 0)),
    });
    expect(info.port).toBe(29124);
  });
});
