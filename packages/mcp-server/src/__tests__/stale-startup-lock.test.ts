/**
 * #913 follow-up — a stale `daemon-start.lock` on a host without process
 * start times (PID reuse unprovable) is OFFERED to the human by doctor --fix,
 * and removed only if unchanged since they were shown it. Real temp files,
 * no mocks.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  STALE_STARTUP_LOCK_MS,
  isOfferableStaleStartupLock,
  clearConfirmedStaleStartupLock,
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

describe("isOfferableStaleStartupLock", () => {
  it("offers an old startup lock whose owner has no process start time", () => {
    expect(isOfferableStaleStartupLock(report())).toBe(true);
    expect(isOfferableStaleStartupLock(report({ state: "unknown" }))).toBe(true);
  });

  it("never offers a young lock, the publication lock, a dead owner, or a Linux owner with a start time", () => {
    expect(isOfferableStaleStartupLock(report({ ageMs: STALE_STARTUP_LOCK_MS - 1 }))).toBe(false);
    expect(isOfferableStaleStartupLock(report({ ageMs: null }))).toBe(false);
    expect(isOfferableStaleStartupLock(report({ path: path.join(dir, "daemon-publish.lock") }))).toBe(false);
    expect(isOfferableStaleStartupLock(report({ state: "dead" }))).toBe(false);
    expect(isOfferableStaleStartupLock(report({ owner: { ...winOwner, processStartTime: "12345" } }))).toBe(false);
    expect(isOfferableStaleStartupLock(report({ kind: "break" }))).toBe(false);
  });
});

describe("clearConfirmedStaleStartupLock", () => {
  it("removes the lock only when unchanged since it was shown", () => {
    const file = path.join(dir, "daemon-start.lock");
    const shown = JSON.stringify({ ...winOwner, nonce: "a" });
    fs.writeFileSync(file, shown);
    expect(clearConfirmedStaleStartupLock(file, shown)).toEqual({ removed: true, reason: "removed" });
    expect(fs.existsSync(file)).toBe(false);
    expect(fs.existsSync(`${file}.clear`)).toBe(false);
  });

  it("keeps a fresh launcher's claim that replaced the one the human saw", () => {
    const file = path.join(dir, "daemon-start.lock");
    fs.writeFileSync(file, JSON.stringify({ ...winOwner, nonce: "new" }));
    const r = clearConfirmedStaleStartupLock(file, JSON.stringify({ ...winOwner, nonce: "old" }));
    expect(r.removed).toBe(false);
    expect(fs.existsSync(file)).toBe(true);
  });

  it("refuses any file that is not the startup lock", () => {
    const file = path.join(dir, "daemon-publish.lock");
    fs.writeFileSync(file, "x");
    expect(clearConfirmedStaleStartupLock(file, "x").removed).toBe(false);
    expect(fs.existsSync(file)).toBe(true);
  });
});
