/**
 * #913 follow-up — a stale `daemon-start.lock` on a host without process
 * start times (PID reuse unprovable) is REPORTED with manual recovery steps.
 * Nothing removes it automatically (Astra, #917 review: a removal could race
 * a fresh launcher's claim). Real temp files, no mocks.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  STALE_STARTUP_LOCK_MS,
  isSuspectStaleStartupLock,
  staleStartupLockSteps,
  type LockReport,
} from "../store/file-lock.js";

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "dp-stale-start-")); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const winOwner = { pid: 4242, platform: "win32", hostname: "h", bootId: "uptime-boot:1", pidNamespace: "host", processStartTime: null };
const report = (over: Partial<LockReport> = {}): LockReport => ({
  path: path.join(dir, "daemon-start.lock"),
  kind: "lock",
  state: "alive",
  ageMs: STALE_STARTUP_LOCK_MS + 1,
  owner: winOwner,
  ...over,
});

describe("isSuspectStaleStartupLock", () => {
  it("flags an old startup lock whose owner has no process start time", () => {
    expect(isSuspectStaleStartupLock(report())).toBe(true);
  });

  it("never flags a young lock, the publication lock, a dead owner, or a Linux owner with a start time", () => {
    expect(isSuspectStaleStartupLock(report({ ageMs: STALE_STARTUP_LOCK_MS - 1 }))).toBe(false);
    expect(isSuspectStaleStartupLock(report({ ageMs: null }))).toBe(false);
    expect(isSuspectStaleStartupLock(report({ path: path.join(dir, "daemon-publish.lock") }))).toBe(false);
    expect(isSuspectStaleStartupLock(report({ state: "dead" }))).toBe(false);
    // Foreign or unreadable owners keep their existing diagnostics.
    expect(isSuspectStaleStartupLock(report({ state: "unknown" }))).toBe(false);
    expect(isSuspectStaleStartupLock(report({ owner: { ...winOwner, processStartTime: "12345" } }))).toBe(false);
    expect(isSuspectStaleStartupLock(report({ kind: "break" }))).toBe(false);
  });
});

describe("staleStartupLockSteps", () => {
  it("names the exact lock file and tells the human to delete it only when nothing is starting", () => {
    const file = path.join(dir, "daemon-start.lock");
    const steps = staleStartupLockSteps(file);
    expect(steps).toContain(file);
    expect(steps).toMatch(/^If no deepPairing session for this project is starting right now/);
  });

  it("is report-only: flagging a lock never touches the file", () => {
    const file = path.join(dir, "daemon-start.lock");
    fs.writeFileSync(file, JSON.stringify({ ...winOwner, nonce: "a" }));
    expect(isSuspectStaleStartupLock(report())).toBe(true);
    expect(fs.readFileSync(file, "utf8")).toContain('"nonce":"a"');
  });
});
