// #152 — the daemon auto-opened a browser even for headless/scripted starts
// (a WSL2 field test launched real Chrome and left crashpad orphans).
// shouldAutoOpenBrowser is the single guard in front of openBrowser
// (daemon/index.ts); it's a pure function over an injected env, so these
// tests exercise it with plain objects — fakes, not mocks, and no spawn.
import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fork, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  AUTO_OPEN_COALESCE_MS,
  DEFAULT_AUTO_OPEN_MODE,
  MAX_LAUNCH_ATTEMPTS,
  createFileAutoOpenStateStore,
  decideAutoOpen,
  describeNoOpen,
  readAutoOpenState,
  recordAutoOpenResult,
  resolveAutoOpenMode,
  shouldAutoOpenBrowser,
  type AutoOpenDecision,
  type AutoOpenState,
  type AutoOpenStateStore,
} from "../auto-open.js";


describe("shouldAutoOpenBrowser (#152)", () => {
  it("opens by default — interactive product behavior is wanted", () => {
    expect(shouldAutoOpenBrowser({})).toBe(true);
  });

  it.each(["1", "true", "yes", "TRUE", " 1 "])(
    "suppresses the open when DEEPPAIRING_NO_OPEN=%j (scripted/CI/agent starts)",
    (value) => {
      expect(shouldAutoOpenBrowser({ DEEPPAIRING_NO_OPEN: value })).toBe(false);
    },
  );

  it("does not suppress on a falsy-looking DEEPPAIRING_NO_OPEN", () => {
    expect(shouldAutoOpenBrowser({ DEEPPAIRING_NO_OPEN: "" })).toBe(true);
    expect(shouldAutoOpenBrowser({ DEEPPAIRING_NO_OPEN: "0" })).toBe(true);
    expect(shouldAutoOpenBrowser({ DEEPPAIRING_NO_OPEN: "false" })).toBe(true);
  });

  it.each(["0", "false", "no"])(
    "keeps honoring the legacy DEEPPAIRING_OPEN_BROWSER=%j opt-out",
    (value) => {
      expect(shouldAutoOpenBrowser({ DEEPPAIRING_OPEN_BROWSER: value })).toBe(false);
    },
  );

  it("NO_OPEN wins even when OPEN_BROWSER says open", () => {
    expect(shouldAutoOpenBrowser({ DEEPPAIRING_NO_OPEN: "1", DEEPPAIRING_OPEN_BROWSER: "1" })).toBe(false);
  });
});

/**
 * In-memory fake with the file store's contract: one atomic update at a time
 * (JS is single-threaded). `broken` makes every update throw. `onEnter` runs
 * once at the start of the NEXT update, before its callback: it stands for
 * other processes that win the lock while this caller waits for it.
 */
class FakeAutoOpenState implements AutoOpenStateStore {
  state: AutoOpenState = { claim: null, projects: {} };
  broken = false;
  onEnter: (() => void) | null = null;
  /** True while a callback runs: the stand-in for "holds the lock". */
  inCallback = false;
  update<T>(fn: (s: AutoOpenState) => { state?: AutoOpenState; result: T }): T {
    if (this.broken) throw new Error("EACCES");
    const hook = this.onEnter;
    this.onEnter = null;
    hook?.();
    const outer = this.inCallback;
    this.inCallback = true;
    try {
      const out = fn(this.state);
      if (out.state) this.state = out.state;
      return out.result;
    } finally {
      this.inCallback = outer;
    }
  }
  get projects() { return this.state.projects; }
}

const FIRST = { DEEPPAIRING_AUTO_OPEN: "first" } as const;
const T0 = 1_000_000_000_000;

let ids = 0;
function decide(store: AutoOpenStateStore, env: NodeJS.ProcessEnv, hash: string, now: number | (() => number)): AutoOpenDecision {
  return decideAutoOpen({
    env,
    projectHash: hash,
    projectRoot: `/p/${hash}`,
    store,
    now: typeof now === "number" ? () => now : now,
    newAttemptId: () => `att${++ids}`,
  });
}

/** One start that, when it opens, reports the launch outcome like the daemon. */
function start(store: AutoOpenStateStore, hash: string, nowMs: number, launchOk = true, env: NodeJS.ProcessEnv = FIRST): AutoOpenDecision {
  const d = decide(store, env, hash, nowMs);
  if (d.open) recordAutoOpenResult({ store, projectHash: hash, decision: d, outcome: launchOk ? "opened" : "failed", error: launchOk ? undefined : "no browser" });
  return d;
}

describe("resolveAutoOpenMode (#871)", () => {
  it.each([
    ["first", "first", false],
    [" Always ", "always", false],
    ["NEVER", "never", false],
  ] as const)("%j → %s", (raw, mode, invalid) => {
    expect(resolveAutoOpenMode(raw)).toEqual({ mode, invalid });
  });

  it("unset, empty and unknown values use the default; unknown is flagged", () => {
    expect(DEFAULT_AUTO_OPEN_MODE).toBe("first");
    expect(resolveAutoOpenMode(undefined)).toEqual({ mode: DEFAULT_AUTO_OPEN_MODE, invalid: false });
    expect(resolveAutoOpenMode("")).toEqual({ mode: DEFAULT_AUTO_OPEN_MODE, invalid: false });
    expect(resolveAutoOpenMode("sometimes")).toEqual({ mode: DEFAULT_AUTO_OPEN_MODE, invalid: true });
  });
});

describe("decideAutoOpen policy matrix (#871)", () => {
  it("unset env defaults to first: opens on first start, stays quiet on restart, and surfaces deeppairing url --open", () => {
    const store = new FakeAutoOpenState();
    expect(start(store, "aaaa0001", T0, true, {})).toMatchObject({ open: true, reason: "first-start", mode: "first" });
    const restart = start(store, "aaaa0001", T0 + 10 * AUTO_OPEN_COALESCE_MS, true, {});
    expect(restart).toMatchObject({ open: false, reason: "not-first-start", mode: "first" });
    if (!restart.open) {
      const line = describeNoOpen(restart, "http://localhost:4100");
      expect(line).toContain("http://localhost:4100");
      expect(line).toContain("deeppairing url --open");
    }
  });

  it("first: opens on a project's first start, not on its restart", () => {
    const store = new FakeAutoOpenState();
    expect(start(store, "aaaa0001", T0)).toMatchObject({ open: true, reason: "first-start", mode: "first" });
    expect(store.projects.aaaa0001).toMatchObject({ status: "opened", attempts: 1 });
    expect(start(store, "aaaa0001", T0 + 10 * AUTO_OPEN_COALESCE_MS)).toMatchObject({ open: false, reason: "not-first-start" });
  });

  it("first: a loser coalesced under a claim that OPENED is suppressed for good", () => {
    const store = new FakeAutoOpenState();
    expect(start(store, "aaaa0001", T0).open).toBe(true);
    expect(start(store, "bbbb0002", T0 + AUTO_OPEN_COALESCE_MS - 1)).toMatchObject({ open: false, reason: "coalesced", claimOutcome: "opened" });
    expect(store.projects.bbbb0002).toMatchObject({ status: "suppressed", attempts: 0 });
    expect(start(store, "bbbb0002", T0 + 5 * AUTO_OPEN_COALESCE_MS)).toMatchObject({ open: false, reason: "not-first-start" });
  });

  it("first: a loser waiting on an outstanding claim becomes suppressed when that launch succeeds", () => {
    const store = new FakeAutoOpenState();
    const winner = decide(store, FIRST, "aaaa0001", T0);
    expect(winner.open).toBe(true);
    const loser = decide(store, FIRST, "bbbb0002", T0 + 1);
    expect(loser).toMatchObject({ open: false, reason: "coalesced", claimOutcome: "pending" });
    expect(store.projects.bbbb0002).toMatchObject({ status: "waiting" });
    // While the claim is outstanding the log must not say a tab opened.
    if (!loser.open) expect(describeNoOpen(loser, "http://localhost:1")).toContain("launch is in progress");
    if (winner.open) recordAutoOpenResult({ store, projectHash: "aaaa0001", decision: winner, outcome: "opened" });
    expect(store.projects.bbbb0002).toMatchObject({ status: "suppressed" });
    expect(start(store, "bbbb0002", T0 + 10 * AUTO_OPEN_COALESCE_MS).open).toBe(false);
  });

  it("first: a burst whose winning launch FAILS after 7 coalesced releases them; the next start of another opens", () => {
    const store = new FakeAutoOpenState();
    const hashes = Array.from({ length: 8 }, (_, i) => `proj000${i}`);
    const decisions = hashes.map((h, i) => decide(store, FIRST, h, T0 + i));
    expect(decisions.filter((d) => d.open)).toHaveLength(1);
    const winnerIndex = decisions.findIndex((d) => d.open);
    for (const [i, h] of hashes.entries()) if (i !== winnerIndex) expect(store.projects[h]).toMatchObject({ status: "waiting" });

    const winner = decisions[winnerIndex]!;
    if (winner.open) recordAutoOpenResult({ store, projectHash: hashes[winnerIndex]!, decision: winner, outcome: "failed", error: "no browser" });
    expect(store.state.claim).toBeNull();
    const others = hashes.filter((_, i) => i !== winnerIndex);
    for (const h of others) expect(store.projects[h]).toMatchObject({ status: "released" });

    // Restart everything EXCEPT the winner, still inside the old window:
    // exactly one of the others opens, the rest wait on it.
    const again = others.map((h, i) => start(store, h, T0 + 1_000 + i));
    expect(again.filter((d) => d.open)).toHaveLength(1);
    expect(again.filter((d) => !d.open && d.reason === "coalesced")).toHaveLength(6);
    for (const h of others) expect(store.projects[h]!.status === "opened" || store.projects[h]!.status === "suppressed").toBe(true);
  });

  it("first: a claim that never reports (daemon died mid-launch) releases its waiters once its window ends", () => {
    const store = new FakeAutoOpenState();
    expect(decide(store, FIRST, "aaaa0001", T0).open).toBe(true); // no result recorded
    expect(decide(store, FIRST, "bbbb0002", T0 + 1)).toMatchObject({ open: false, reason: "coalesced" });
    expect(decide(store, FIRST, "bbbb0002", T0 + 2)).toMatchObject({ open: false, reason: "coalesced" });
    expect(start(store, "bbbb0002", T0 + AUTO_OPEN_COALESCE_MS + 1)).toMatchObject({ open: true, reason: "first-start" });
    // The dead launcher's own record counts as a failed attempt and retries later.
    expect(start(store, "aaaa0001", T0 + 3 * AUTO_OPEN_COALESCE_MS)).toMatchObject({ open: true, reason: "retry" });
  });

  it("first: the clock is read inside the lock — a start that waited on the lock can't see a 'future' claim and open twice", () => {
    // A samples the clock, then waits for the lock; B wins it, claims at a
    // LATER time and persists. Before the fix, A then read B's claim as in the
    // future (stale) and opened a second tab. The injected clock ticks per
    // read, so A's time can only be sampled in-lock if A coalesces.
    // The outcome alone doesn't discriminate (a 1 ms "future" claim also
    // coalesces under the absolute-difference window check), so this also
    // pins WHERE the clock is sampled: every read, A's first included, happens
    // inside the locked callback, after B's claim.
    const store = new FakeAutoOpenState();
    let clock = T0;
    const reads: Array<{ who: string; at: number; inLock: boolean }> = [];
    let who = "a";
    const now = () => { reads.push({ who, at: ++clock, inLock: store.inCallback }); return clock; };
    let bDecision: AutoOpenDecision | null = null;
    store.onEnter = () => {
      who = "b";
      bDecision = decide(store, FIRST, "bbbb0002", now);
      who = "a";
    };
    const aDecision = decide(store, FIRST, "aaaa0001", now);
    expect(bDecision).toMatchObject({ open: true });
    expect(aDecision).toMatchObject({ open: false, reason: "coalesced" });
    expect(store.state.claim).toMatchObject({ projectHash: "bbbb0002" });
    expect(reads.every((r) => r.inLock)).toBe(true);
    const firstA = reads.find((r) => r.who === "a")!;
    expect(firstA.at).toBeGreaterThan(store.state.claim!.claimedAt);
    expect(reads.map((r) => r.who)).toEqual(["b", "a"]);
  });

  it("first: the open decision returns the in-lock claim time and attempt id", () => {
    const store = new FakeAutoOpenState();
    const d = decide(store, FIRST, "aaaa0001", T0);
    expect(d).toMatchObject({ open: true, claimedAt: T0 });
    if (d.open) expect(store.state.claim).toMatchObject({ id: d.attemptId, claimedAt: T0, outcome: "pending" });
  });

  it("first: a late result for an older attempt never overwrites a newer attempt of the same project", () => {
    const store = new FakeAutoOpenState();
    const old = decide(store, FIRST, "aaaa0001", T0); // never reports in time
    const fresh = decide(store, FIRST, "aaaa0001", T0 + 2 * AUTO_OPEN_COALESCE_MS);
    expect(fresh).toMatchObject({ open: true, reason: "retry" });
    if (old.open) recordAutoOpenResult({ store, projectHash: "aaaa0001", decision: old, outcome: "failed", error: "late" });
    expect(store.projects.aaaa0001).toMatchObject({ status: "launching", attempts: 2 });
    expect(store.state.claim).not.toBeNull(); // the newer claim stays
    if (fresh.open) recordAutoOpenResult({ store, projectHash: "aaaa0001", decision: fresh, outcome: "opened" });
    expect(store.projects.aaaa0001).toMatchObject({ status: "opened" });
  });

  it("first: a launch handed off (opener still running) suppresses its waiters; a LATE failure releases them", () => {
    const store = new FakeAutoOpenState();
    const winner = decide(store, FIRST, "aaaa0001", T0);
    expect(decide(store, FIRST, "bbbb0002", T0 + 1)).toMatchObject({ reason: "coalesced", claimOutcome: "pending" });
    if (!winner.open) throw new Error("expected open");
    recordAutoOpenResult({ store, projectHash: "aaaa0001", decision: winner, outcome: "handed-off" });
    expect(store.projects.aaaa0001).toMatchObject({ status: "opened", unconfirmed: true });
    expect(store.projects.bbbb0002).toMatchObject({ status: "suppressed", suppressedBy: winner.attemptId });
    const c = decide(store, FIRST, "cccc0003", T0 + 2);
    expect(c).toMatchObject({ reason: "coalesced", claimOutcome: "handed-off" });
    // Never promise a tab: the line says "handed to the browser (not confirmed)".
    if (!c.open) expect(describeNoOpen(c, "http://localhost:1")).toContain("not confirmed");

    recordAutoOpenResult({ store, projectHash: "aaaa0001", decision: winner, outcome: "failed", error: "xdg-open exited with 3" });
    expect(store.projects.aaaa0001).toMatchObject({ status: "failed", attempts: 1, lastError: "xdg-open exited with 3" });
    expect(store.projects.bbbb0002).toMatchObject({ status: "released" });
    expect(store.projects.cccc0003).toMatchObject({ status: "released" });
    expect(store.state.claim).toBeNull();
    expect(start(store, "bbbb0002", T0 + 3)).toMatchObject({ open: true, reason: "first-start" });
  });

  it("first: a late exit 0 after a hand-off confirms it", () => {
    const store = new FakeAutoOpenState();
    const d = decide(store, FIRST, "aaaa0001", T0);
    if (!d.open) throw new Error("expected open");
    recordAutoOpenResult({ store, projectHash: "aaaa0001", decision: d, outcome: "handed-off" });
    recordAutoOpenResult({ store, projectHash: "aaaa0001", decision: d, outcome: "opened" });
    expect(store.projects.aaaa0001).toEqual(expect.objectContaining({ status: "opened" }));
    expect(store.projects.aaaa0001!.unconfirmed).toBeUndefined();
    expect(store.state.claim).toMatchObject({ outcome: "opened" });
  });

  it("first: a new project after the window opens again", () => {
    const store = new FakeAutoOpenState();
    expect(start(store, "aaaa0001", T0).open).toBe(true);
    expect(start(store, "cccc0003", T0 + AUTO_OPEN_COALESCE_MS)).toMatchObject({ open: true, reason: "first-start" });
  });

  it("first: a claim far in the future (clock moved back a long way) is stale", () => {
    const store = new FakeAutoOpenState();
    store.state.claim = { id: "x", projectHash: "zzzz", claimedAt: T0 + 60 * 60_000, outcome: "opened" };
    expect(start(store, "aaaa0001", T0).open).toBe(true);
  });

  it("first: a FAILED launch is not handled; the next start retries and then stays quiet", () => {
    const store = new FakeAutoOpenState();
    expect(start(store, "aaaa0001", T0, false)).toMatchObject({ open: true, reason: "first-start" });
    expect(store.projects.aaaa0001).toMatchObject({ status: "failed", attempts: 1, lastError: "no browser" });
    expect(store.state.claim).toBeNull();
    expect(start(store, "aaaa0001", T0 + 1)).toMatchObject({ open: true, reason: "retry" });
    expect(store.projects.aaaa0001).toMatchObject({ status: "opened", attempts: 2 });
    expect(start(store, "aaaa0001", T0 + 10 * AUTO_OPEN_COALESCE_MS).open).toBe(false);
  });

  it("first: retries are bounded", () => {
    const store = new FakeAutoOpenState();
    for (let i = 0; i < MAX_LAUNCH_ATTEMPTS; i++) expect(start(store, "aaaa0001", T0 + i, false).open).toBe(true);
    expect(start(store, "aaaa0001", T0 + 99)).toMatchObject({ open: false, reason: "retries-exhausted" });
  });

  it("first: a project with a failed attempt, coalesced behind another, keeps its retry", () => {
    const store = new FakeAutoOpenState();
    start(store, "aaaa0001", T0, false);
    expect(start(store, "bbbb0002", T0 + 1).open).toBe(true);
    expect(start(store, "aaaa0001", T0 + 2)).toMatchObject({ open: false, reason: "coalesced" });
    expect(store.projects.aaaa0001).toMatchObject({ status: "failed" });
    expect(start(store, "aaaa0001", T0 + 2 + AUTO_OPEN_COALESCE_MS)).toMatchObject({ open: true, reason: "retry" });
  });

  it("always: opens on every start, ignores the window and touches no state", () => {
    const store = new FakeAutoOpenState();
    store.broken = true;
    for (const [hash, t] of [["aaaa0001", T0], ["aaaa0001", T0 + 1], ["bbbb0002", T0 + 2]] as const) {
      expect(start(store, hash, t, true, { DEEPPAIRING_AUTO_OPEN: "always" })).toMatchObject({ open: true, reason: "always" });
    }
  });

  it("never: never opens, and never touches the state", () => {
    const store = new FakeAutoOpenState();
    store.broken = true;
    expect(decide(store, { DEEPPAIRING_AUTO_OPEN: "never" }, "aaaa0001", T0)).toMatchObject({ open: false, reason: "never" });
  });

  it.each([
    [{ DEEPPAIRING_NO_OPEN: "1", ...FIRST }],
    [{ DEEPPAIRING_OPEN_BROWSER: "0", ...FIRST }],
    [{ DEEPPAIRING_NO_OPEN: "yes", DEEPPAIRING_AUTO_OPEN: "always" }],
    [{ DEEPPAIRING_OPEN_BROWSER: "false", DEEPPAIRING_AUTO_OPEN: "always" }],
    [{ DEEPPAIRING_NO_OPEN: "1" }],
  ])("env opt-outs stay hard opt-outs, whatever the mode: %j", (env) => {
    const store = new FakeAutoOpenState();
    expect(decide(store, env, "aaaa0001", T0)).toMatchObject({ open: false, reason: "env-opt-out" });
    // An opted-out start doesn't use up the project's first open.
    expect(store.projects).toEqual({});
  });

  it("a broken state store is a no-open decision in first mode, never a throw", () => {
    const store = new FakeAutoOpenState();
    store.broken = true;
    expect(decide(store, FIRST, "aaaa0001", T0)).toMatchObject({ open: false, reason: "state-error" });
  });

  it("every no-open line names the companion URL", () => {
    const store = new FakeAutoOpenState();
    start(store, "aaaa0001", T0);
    const cases = [
      decide(store, FIRST, "aaaa0001", T0),
      decide(store, FIRST, "bbbb0002", T0 + 1),
      decide(store, { DEEPPAIRING_AUTO_OPEN: "never" }, "x", T0),
      decide(store, { DEEPPAIRING_NO_OPEN: "1" }, "x", T0),
    ];
    for (const d of cases) {
      expect(d.open).toBe(false);
      if (!d.open) expect(describeNoOpen(d, "http://localhost:4100")).toContain("http://localhost:4100");
    }
  });
});

describe("the file-backed auto-open state (#871)", () => {
  const dirs: string[] = [];
  const children: ChildProcess[] = [];
  afterEach(() => {
    for (const c of children.splice(0)) c.kill();
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });
  const tmp = () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "dp-auto-open-"));
    dirs.push(d);
    return d;
  };

  it("persists across store instances (one per daemon process)", () => {
    const dir = tmp();
    expect(start(createFileAutoOpenStateStore(dir), "aaaa0001", T0, false).open).toBe(true);
    expect(start(createFileAutoOpenStateStore(dir), "aaaa0001", T0 + 1).open).toBe(true);
    expect(start(createFileAutoOpenStateStore(dir), "bbbb0002", T0 + 2)).toMatchObject({ open: false, reason: "coalesced" });
    expect(readAutoOpenState("aaaa0001", dir)).toMatchObject({
      project: { status: "opened", attempts: 2, lastError: "no browser" },
      claim: { projectHash: "aaaa0001", claimedAt: T0 + 1, outcome: "opened" },
    });
    expect(readAutoOpenState("bbbb0002", dir).project).toMatchObject({ status: "suppressed" });
    expect(readAutoOpenState("ffff9999", dir).project).toBeNull();
  });

  it("a corrupt state file is preserved aside, then starts from empty", () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, "state.json"), "{not json");
    expect(start(createFileAutoOpenStateStore(dir), "aaaa0001", T0).open).toBe(true);
    expect(fs.readdirSync(dir).some((f) => f.startsWith("state.json.corrupt-"))).toBe(true);
  });

  it("a damaged project entry reads as handled", () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ version: 1, claim: null, projects: { bbbb0002: { status: 7 } } }));
    expect(start(createFileAutoOpenStateStore(dir), "bbbb0002", T0)).toMatchObject({ open: false, reason: "not-first-start" });
  });

  it("the default dir follows the test redirect, never the real home", () => {
    expect(start(createFileAutoOpenStateStore(), "dddd0004", Date.now()).open).toBe(true);
  });

  async function race(dir: string, hashes: string[], offsetMs = 0): Promise<AutoOpenDecision[]> {
    const worker = fileURLToPath(new URL("./fixtures/auto-open-worker.ts", import.meta.url));
    const procs = hashes.map((h) => {
      const c = fork(worker, [dir, h, String(offsetMs)], { execArgv: ["--import", "tsx"], stdio: ["ignore", "pipe", "pipe", "ipc"] });
      children.push(c);
      return c;
    });
    await Promise.all(procs.map((c) => new Promise<void>((resolve, reject) => {
      c.once("message", () => resolve());
      c.once("exit", (code) => reject(new Error(`worker exited early (${code})`)));
    })));
    const decided = procs.map((c) => new Promise<AutoOpenDecision>((resolve, reject) => {
      c.once("message", (m: { decision: AutoOpenDecision }) => resolve(m.decision));
      c.once("exit", (code) => reject(new Error(`worker exited before deciding (${code})`)));
    }));
    for (const c of procs) c.send("go");
    return Promise.all(decided);
  }

  it("8 projects starting at once on a clean home open exactly one tab; restarting all 8 after the window opens none", async () => {
    const dir = tmp();
    const hashes = Array.from({ length: 8 }, (_, i) => `proj000${i}`);
    const first = await race(dir, hashes);
    expect(first.filter((d) => d.open)).toHaveLength(1);
    expect(first.filter((d) => !d.open && d.reason === "coalesced")).toHaveLength(7);
    const state = JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf-8")) as AutoOpenState;
    expect(Object.keys(state.projects)).toHaveLength(8);

    const restart = await race(dir, hashes, 2 * AUTO_OPEN_COALESCE_MS);
    expect(restart.filter((d) => d.open)).toHaveLength(0);
    expect(restart.every((d) => !d.open && d.reason === "not-first-start")).toBe(true);
  }, 60_000);

  it("8 starts of the SAME project at once claim its launch exactly once", async () => {
    const dir = tmp();
    const decisions = await race(dir, Array.from({ length: 8 }, () => "same0001"));
    expect(decisions.filter((d) => d.open)).toHaveLength(1);
  }, 60_000);
});
