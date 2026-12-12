// #871 — the production opener's outcomes, driven with a fake child process
// and a fake clock (no real spawn, no real browser, no real timers).
import { describe, it, expect } from "vitest";
import { EventEmitter } from "node:events";
import { createSpawnOpener, isUnconfirmedLaunch, type OpenerChild } from "../browser-opener.js";

class FakeChild extends EventEmitter implements OpenerChild {
  unrefCalled = false;
  unref() { this.unrefCalled = true; }
  exit(code: number | null, signal: NodeJS.Signals | null = null) { this.emit("exit", code, signal); }
}

class FakeClock {
  timers: Array<{ fn: () => void; ms: number; cancelled: boolean }> = [];
  setTimer = (fn: () => void, ms: number) => {
    const t = { fn, ms, cancelled: false };
    this.timers.push(t);
    return () => { t.cancelled = true; };
  };
  fireAll() { for (const t of this.timers) if (!t.cancelled) t.fn(); }
}

function harness(platform: NodeJS.Platform = "linux") {
  const clock = new FakeClock();
  const spawned: Array<{ cmd: string; args: string[]; child: FakeChild }> = [];
  const open = createSpawnOpener({
    platform,
    setTimer: clock.setTimer,
    settleMs: 10_000,
    spawn: (cmd, args) => {
      const child = new FakeChild();
      spawned.push({ cmd, args, child });
      return child;
    },
  });
  return { clock, spawned, open };
}

const tick = () => new Promise((r) => setImmediate(r));

describe("createSpawnOpener (#871)", () => {
  it("exit 0 inside the settle window is a confirmed launch", async () => {
    const h = harness();
    const p = h.open("http://localhost:1");
    expect(h.spawned[0]).toMatchObject({ cmd: "xdg-open", args: ["http://localhost:1"] });
    h.spawned[0]!.child.exit(0);
    await expect(p).resolves.toBeUndefined();
    expect(h.clock.timers[0]!.cancelled).toBe(true);
    expect(h.spawned[0]!.child.unrefCalled).toBe(true);
  });

  it("a non-zero exit or a spawn error inside the window rejects", async () => {
    const h = harness();
    const p1 = h.open("u");
    h.spawned[0]!.child.exit(4);
    await expect(p1).rejects.toThrow("xdg-open exited with 4");
    const p2 = h.open("u");
    h.spawned[1]!.child.emit("error", new Error("spawn xdg-open ENOENT"));
    await expect(p2).rejects.toThrow("ENOENT");
  });

  it("still running at the settle window → unconfirmed; a LATE non-zero exit rejects lateExit", async () => {
    const h = harness();
    const p = h.open("u");
    h.clock.fireAll();
    const r = await p;
    expect(isUnconfirmedLaunch(r)).toBe(true);
    if (!isUnconfirmedLaunch(r)) return;
    let late: unknown = "pending";
    r.lateExit.then(() => { late = "ok"; }, (e: Error) => { late = e.message; });
    await tick();
    expect(late).toBe("pending");
    h.spawned[0]!.child.exit(3);
    await tick();
    expect(late).toBe("xdg-open exited with 3");
  });

  it("a late exit 0 resolves lateExit; an opener that never exits leaves it pending", async () => {
    const h = harness("darwin");
    const p = h.open("u");
    h.clock.fireAll();
    const r = await p;
    if (!isUnconfirmedLaunch(r)) throw new Error("expected unconfirmed");
    h.spawned[0]!.child.exit(0);
    await expect(r.lateExit).resolves.toBeUndefined();
    expect(h.spawned[0]!.cmd).toBe("open");

    const p2 = h.open("u");
    h.clock.fireAll();
    const r2 = await p2;
    if (!isUnconfirmedLaunch(r2)) throw new Error("expected unconfirmed");
    let settled = false;
    r2.lateExit.then(() => { settled = true; }, () => { settled = true; });
    await tick();
    expect(settled).toBe(false);
  });

  it("windows goes through cmd /c start", async () => {
    const h = harness("win32");
    void h.open("http://localhost:2");
    expect(h.spawned[0]).toMatchObject({ cmd: "cmd", args: ["/c", "start", "", "http://localhost:2"] });
    h.spawned[0]!.child.exit(0);
  });
});
