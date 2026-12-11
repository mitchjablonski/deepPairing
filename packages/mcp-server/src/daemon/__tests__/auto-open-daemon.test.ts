// #871 — the daemon's auto-open call site, end to end through createDaemon
// with an injected openBrowser (never a real browser), the real file-backed
// state store in a temp dir and an injected clock.
import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createDaemon, type Daemon } from "../create-daemon.js";
import { AUTO_OPEN_COALESCE_MS, createFileAutoOpenStateStore } from "../auto-open.js";

const FIRST = { DEEPPAIRING_AUTO_OPEN: "first" };
const daemons: Daemon[] = [];
const dirs: string[] = [];

afterEach(() => {
  for (const d of daemons.splice(0)) {
    for (const s of d.sessions.values()) s.dispose();
    d.dispose();
  }
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function tmp(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(d);
  return d;
}

describe("#871 — the companion opens on a project's first start only", () => {
  it("a blocked or failed launch is retried on the next start, then stays quiet once it succeeds", async () => {
    const stateDir = tmp("dp-871-state-");
    const project = tmp("dp-871-p-");
    const logs: string[] = [];
    const attempts: string[] = [];
    let browserWorks = false;
    let now = Date.UTC(2026, 11, 11, 9, 0, 0);
    const start = async () => {
      const daemon = createDaemon({
        projectRoot: project,
        authToken: "t",
        log: (m) => logs.push(m),
        exitProcess: () => {},
        releaseListenSocket: () => {},
        env: FIRST,
        openBrowser: async (url) => {
          attempts.push(url);
          if (!browserWorks) throw new Error("spawn xdg-open ENOENT");
        },
        autoOpenState: createFileAutoOpenStateStore(stateDir),
        autoOpenClock: () => now,
      });
      daemons.push(daemon);
      await daemon.maybeAutoOpenBrowser(20201);
    };

    await start(); // blocked: no opener
    expect(attempts).toHaveLength(1);
    expect(logs.at(-1)).toBe("Failed to auto-open browser: Error: spawn xdg-open ENOENT. Companion UI: http://localhost:20201");

    browserWorks = true; // recovery
    now += 1_000;
    await start();
    expect(attempts).toHaveLength(2);

    now += 10 * AUTO_OPEN_COALESCE_MS;
    await start();
    expect(attempts).toHaveLength(2);
    expect(logs.at(-1)).toContain("not auto-opened: this project's first open is already handled");
  });

  it("a burst whose winning launch fails after the others coalesced: the next start of another project opens", async () => {
    const stateDir = tmp("dp-871-state-");
    const roots = Array.from({ length: 8 }, (_, i) => tmp(`dp-871-burst${i}-`));
    const logs: string[] = [];
    const attempts: string[] = [];
    let failWinner!: () => void;
    const winnerBlocked = new Promise<void>((_, reject) => { failWinner = () => reject(new Error("blocked by the OS")); });
    let now = Date.UTC(2026, 11, 11, 9, 0, 0);
    const make = (projectRoot: string, opener: (url: string) => Promise<void>) => {
      const daemon = createDaemon({
        projectRoot,
        authToken: "t",
        log: (m) => logs.push(m),
        exitProcess: () => {},
        releaseListenSocket: () => {},
        env: FIRST,
        openBrowser: async (url) => { attempts.push(url); return opener(url); },
        autoOpenState: createFileAutoOpenStateStore(stateDir),
        autoOpenClock: () => now,
      });
      daemons.push(daemon);
      return daemon;
    };

    // Winner's opener hangs until we fail it; the other 7 coalesce meanwhile.
    const winnerDone = make(roots[0]!, () => winnerBlocked).maybeAutoOpenBrowser(20300);
    for (let i = 1; i < 8; i++) await make(roots[i]!, async () => {}).maybeAutoOpenBrowser(20300 + i);
    expect(attempts).toHaveLength(1);
    expect(logs.filter((l) => l.includes("launch is in progress"))).toHaveLength(7);
    expect(logs.some((l) => l.includes("was opened"))).toBe(false); // never claim a tab that didn't open

    failWinner();
    await winnerDone;
    expect(logs.at(-1)).toContain("Failed to auto-open browser: Error: blocked by the OS");

    // Restart everyone EXCEPT the winner, still inside the original window.
    now += 5_000;
    for (let i = 1; i < 8; i++) await make(roots[i]!, async () => {}).maybeAutoOpenBrowser(20300 + i);
    expect(attempts).toHaveLength(2);
    expect(attempts[1]).toBe("http://localhost:20301");

    // After that, a full restart past the window opens nothing but the winner's bounded retry.
    now += 10 * AUTO_OPEN_COALESCE_MS;
    for (let i = 1; i < 8; i++) await make(roots[i]!, async () => {}).maybeAutoOpenBrowser(20300 + i);
    expect(attempts).toHaveLength(2);
    await make(roots[0]!, async () => {}).maybeAutoOpenBrowser(20300);
    expect(attempts).toEqual(["http://localhost:20300", "http://localhost:20301", "http://localhost:20300"]);
  });

  it("first start opens; a restart and a second project inside the window don't; always opens every time", async () => {
    const stateDir = tmp("dp-871-state-");
    const projectA = tmp("dp-871-a-");
    const projectB = tmp("dp-871-b-");
    const opened: string[] = [];
    const logs: string[] = [];
    let now = Date.UTC(2026, 11, 11, 9, 0, 0);

    // Each call is one daemon process start: a fresh createDaemon sharing
    // only the on-disk state (what two real daemons share).
    const start = async (projectRoot: string, port: number, env: NodeJS.ProcessEnv = FIRST) => {
      const daemon = createDaemon({
        projectRoot,
        authToken: "t",
        log: (m) => logs.push(m),
        exitProcess: () => {},
        releaseListenSocket: () => {},
        env,
        openBrowser: async (url) => { opened.push(url); },
        autoOpenState: createFileAutoOpenStateStore(stateDir),
        autoOpenClock: () => now,
      });
      daemons.push(daemon);
      await daemon.maybeAutoOpenBrowser(port);
    };

    await start(projectA, 20101);
    expect(opened).toEqual(["http://localhost:20101"]);

    now += 30_000; // project B's first start, inside A's window
    await start(projectB, 20102);
    expect(opened).toHaveLength(1);
    expect(logs.at(-1)).toMatch(/^Companion UI: http:\/\/localhost:20102 \(not auto-opened: another project.s companion was opened/);

    now += 10 * AUTO_OPEN_COALESCE_MS; // restart A long after the window
    await start(projectA, 20101);
    expect(opened).toHaveLength(1);
    expect(logs.at(-1)).toMatch(/^Companion UI: http:\/\/localhost:20101 \(not auto-opened: this project's first open is already handled/);

    // B's suppressed first start counts as handled: no tab for it later either.
    now += 10 * AUTO_OPEN_COALESCE_MS;
    await start(projectB, 20102);
    expect(opened).toHaveLength(1);

    // always: every start opens, restarts and back-to-back starts included.
    const always = { DEEPPAIRING_AUTO_OPEN: "always" };
    await start(projectA, 20101, always);
    await start(projectB, 20102, always);
    await start(projectA, 20101, always);
    expect(opened).toEqual([
      "http://localhost:20101",
      "http://localhost:20101",
      "http://localhost:20102",
      "http://localhost:20101",
    ]);

    // never and the hard opt-out log the URL instead.
    await start(projectA, 20101, { DEEPPAIRING_AUTO_OPEN: "never" });
    expect(logs.at(-1)).toContain("http://localhost:20101 (not auto-opened: DEEPPAIRING_AUTO_OPEN=never)");
    await start(projectA, 20101, { DEEPPAIRING_NO_OPEN: "1", DEEPPAIRING_AUTO_OPEN: "always" });
    expect(logs.at(-1)).toContain("not auto-opened: DEEPPAIRING_NO_OPEN");
    expect(opened).toHaveLength(4);
  });
});
