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
  type AutoOpenProjectRecord,
  type AutoOpenSnapshot,
  type AutoOpenStateStore,
  type AutoOpenWrite,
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

/** In-memory fake with the file store's contract (one atomic update at a
 *  time; JS is single-threaded). A `broken` flag makes every update throw. */
class FakeAutoOpenState implements AutoOpenStateStore {
  projects: Record<string, AutoOpenProjectRecord> = {};
  lastOpenAt: number | null = null;
  broken = false;
  update<T>(projectHash: string, fn: (s: AutoOpenSnapshot) => AutoOpenWrite<T>): T {
    if (this.broken) throw new Error("EACCES");
    const w = fn({ project: this.projects[projectHash] ?? null, lastOpenAt: this.lastOpenAt });
    if (w.lastOpenAt !== undefined) this.lastOpenAt = w.lastOpenAt;
    if (w.project) this.projects[projectHash] = w.project;
    return w.result;
  }
}

const FIRST = { DEEPPAIRING_AUTO_OPEN: "first" } as const;
const T0 = 1_000_000_000_000;

function decide(store: AutoOpenStateStore, env: NodeJS.ProcessEnv, hash: string, nowMs: number): AutoOpenDecision {
  return decideAutoOpen({ env, projectHash: hash, projectRoot: `/p/${hash}`, store, now: () => nowMs });
}

/** One start that, when it opens, reports the launch outcome like the daemon. */
function start(store: AutoOpenStateStore, hash: string, nowMs: number, launchOk = true, env: NodeJS.ProcessEnv = FIRST): AutoOpenDecision {
  const d = decide(store, env, hash, nowMs);
  if (d.open) recordAutoOpenResult({ store, projectHash: hash, decision: d, ok: launchOk, error: launchOk ? undefined : "no browser" });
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

  it("the default is first (#871)", () => {
    expect(DEFAULT_AUTO_OPEN_MODE).toBe("first");
    const store = new FakeAutoOpenState();
    expect(start(store, "aaaa0001", T0, true, {})).toMatchObject({ open: true, mode: "first" });
    expect(start(store, "aaaa0001", T0 + 10 * AUTO_OPEN_COALESCE_MS, true, {})).toMatchObject({ open: false, reason: "not-first-start" });
  });

  it("unset, empty and unknown values use the default; unknown is flagged", () => {
    expect(resolveAutoOpenMode(undefined)).toEqual({ mode: DEFAULT_AUTO_OPEN_MODE, invalid: false });
    expect(resolveAutoOpenMode("")).toEqual({ mode: DEFAULT_AUTO_OPEN_MODE, invalid: false });
    expect(resolveAutoOpenMode("sometimes")).toEqual({ mode: DEFAULT_AUTO_OPEN_MODE, invalid: true });
  });
});

describe("decideAutoOpen policy matrix (#871)", () => {
  it("first: opens on a project's first start, not on its restart", () => {
    const store = new FakeAutoOpenState();
    expect(start(store, "aaaa0001", T0)).toMatchObject({ open: true, reason: "first-start", mode: "first" });
    expect(store.projects.aaaa0001).toMatchObject({ status: "opened", attempts: 1 });
    expect(start(store, "aaaa0001", T0 + 10 * AUTO_OPEN_COALESCE_MS)).toMatchObject({ open: false, reason: "not-first-start" });
  });

  it("first: a loser of the machine-wide claim is suppressed AND handled, so it never gets a tab later", () => {
    const store = new FakeAutoOpenState();
    expect(start(store, "aaaa0001", T0).open).toBe(true);
    expect(start(store, "bbbb0002", T0 + AUTO_OPEN_COALESCE_MS - 1)).toMatchObject({ open: false, reason: "coalesced" });
    expect(store.projects.bbbb0002).toMatchObject({ status: "suppressed", attempts: 0 });
    expect(start(store, "bbbb0002", T0 + 5 * AUTO_OPEN_COALESCE_MS)).toMatchObject({ open: false, reason: "not-first-start" });
  });

  it("first: a new project after the window opens again", () => {
    const store = new FakeAutoOpenState();
    expect(start(store, "aaaa0001", T0).open).toBe(true);
    expect(start(store, "cccc0003", T0 + AUTO_OPEN_COALESCE_MS)).toMatchObject({ open: true, reason: "first-start" });
  });

  it("first: a claim in the future (clock moved back) does not silence opens", () => {
    const store = new FakeAutoOpenState();
    store.lastOpenAt = T0 + 60 * 60_000;
    expect(start(store, "aaaa0001", T0).open).toBe(true);
  });

  it("first: a FAILED launch is not handled; the next start retries and then stays quiet", () => {
    const store = new FakeAutoOpenState();
    expect(start(store, "aaaa0001", T0, false)).toMatchObject({ open: true, reason: "first-start" });
    expect(store.projects.aaaa0001).toMatchObject({ status: "failed", attempts: 1, lastError: "no browser" });
    // The failed launch freed the machine-wide claim: another project isn't coalesced behind a tab that never opened.
    expect(store.lastOpenAt).toBeNull();
    expect(start(store, "aaaa0001", T0 + 1)).toMatchObject({ open: true, reason: "retry" });
    expect(store.projects.aaaa0001).toMatchObject({ status: "opened", attempts: 2 });
    expect(start(store, "aaaa0001", T0 + 10 * AUTO_OPEN_COALESCE_MS).open).toBe(false);
  });

  it("first: retries are bounded", () => {
    const store = new FakeAutoOpenState();
    for (let i = 0; i < MAX_LAUNCH_ATTEMPTS; i++) expect(start(store, "aaaa0001", T0 + i, false).open).toBe(true);
    expect(start(store, "aaaa0001", T0 + 99)).toMatchObject({ open: false, reason: "retries-exhausted" });
  });

  it("first: a launch that never reported (daemon died mid-launch) counts as a failed attempt", () => {
    const store = new FakeAutoOpenState();
    expect(decide(store, FIRST, "aaaa0001", T0).open).toBe(true); // no result recorded
    expect(store.projects.aaaa0001).toMatchObject({ status: "launching", attempts: 1 });
    expect(start(store, "aaaa0001", T0 + AUTO_OPEN_COALESCE_MS)).toMatchObject({ open: true, reason: "retry" });
  });

  it("first: a project with a failed attempt, coalesced behind another, is left to retry", () => {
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
      lastOpenedAt: new Date(T0 + 1).toISOString(),
    });
    expect(readAutoOpenState("bbbb0002", dir).project).toMatchObject({ status: "suppressed" });
    expect(readAutoOpenState("ffff9999", dir).project).toBeNull();
  });

  it("a corrupt claim file doesn't block opens; a corrupt project file reads as handled", () => {
    const dir = tmp();
    fs.mkdirSync(path.join(dir, "projects"), { recursive: true });
    fs.writeFileSync(path.join(dir, "last-open.json"), "{not json");
    fs.writeFileSync(path.join(dir, "projects", "bbbb0002.json"), "{not json");
    expect(start(createFileAutoOpenStateStore(dir), "aaaa0001", T0).open).toBe(true);
    expect(start(createFileAutoOpenStateStore(dir), "bbbb0002", T0 + 10 * AUTO_OPEN_COALESCE_MS).open).toBe(false);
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
    expect(fs.readdirSync(path.join(dir, "projects"))).toHaveLength(8);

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
