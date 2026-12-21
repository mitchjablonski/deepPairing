// #871 — the daemon's auto-open call site, end to end through createDaemon
// with an injected openBrowser (never a real browser), the real file-backed
// state store in a temp dir and an injected clock.
import { describe, it, expect, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createDaemon, type Daemon } from "../create-daemon.js";
import { EventEmitter } from "node:events";
import { AUTO_OPEN_COALESCE_MS, createFileAutoOpenStateStore, decideAutoOpen, readAutoOpenState, type AutoOpenStateStore } from "../auto-open.js";
import { createSpawnOpener, type OpenerChild } from "../browser-opener.js";
import { BASE_PORT, projectHashOf } from "../../project-root.js";
import { clearContextBankCache } from "../../store/context-bank.js";
import { upsertProject } from "../../store/project-registry.js";
import { checkProjectParam, groupInbox, inboxDestination, normalizeInbox } from "../../../web/src/lib/inbox.js";

const FIRST = { DEEPPAIRING_AUTO_OPEN: "first" };
const daemons: Daemon[] = [];
const dirs: string[] = [];

function disposeDaemon(daemon: Daemon): void {
  for (const store of daemon.sessions.values()) store.dispose();
  daemon.dispose();
}

afterEach(() => {
  for (const daemon of daemons.splice(0)) disposeDaemon(daemon);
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

  it("the production opener outlives the settle window, then exits non-zero: the hand-off is undone and the waiter recovers", async () => {
    // Fake child + fake clock under the REAL opener (createSpawnOpener).
    const stateDir = tmp("dp-871-state-");
    const winnerRoot = tmp("dp-871-late-w-");
    const waiterRoot = tmp("dp-871-late-x-");
    const logs: string[] = [];
    const children: Array<EventEmitter & OpenerChild> = [];
    const timers: Array<() => void> = [];
    const opener = createSpawnOpener({
      platform: "linux",
      setTimer: (fn) => { timers.push(fn); return () => {}; },
      spawn: () => {
        const c = Object.assign(new EventEmitter(), { unref() {} });
        children.push(c);
        return c;
      },
    });
    let now = Date.UTC(2026, 11, 11, 9, 0, 0);
    const make = (projectRoot: string) => {
      const daemon = createDaemon({
        projectRoot,
        authToken: "t",
        log: (m) => logs.push(m),
        exitProcess: () => {},
        releaseListenSocket: () => {},
        env: FIRST,
        openBrowser: opener,
        autoOpenState: createFileAutoOpenStateStore(stateDir),
        autoOpenClock: () => now,
      });
      daemons.push(daemon);
      return daemon;
    };
    const tick = () => new Promise((r) => setImmediate(r));

    const winnerDone = make(winnerRoot).maybeAutoOpenBrowser(20401);
    await make(waiterRoot).maybeAutoOpenBrowser(20402); // coalesced, waiting
    timers.forEach((fn) => fn()); // the opener is still running at 10s
    await winnerDone;
    expect(logs.at(-1)).toBe("Companion UI: http://localhost:20401 (browser opener still running after 10s; if no tab appeared, open this URL)");
    expect(logs.some((l) => /20401.*\bopened\b/.test(l) && !l.includes("if no tab appeared"))).toBe(false);
    expect(readAutoOpenState(projectHashOf(waiterRoot), stateDir).project).toMatchObject({ status: "suppressed" });

    children[0]!.emit("exit", 3, null); // the late non-zero exit
    await tick();
    expect(logs.at(-1)).toBe("Browser opener failed after 10s: Error: xdg-open exited with 3. Companion UI: http://localhost:20401");
    expect(readAutoOpenState(projectHashOf(winnerRoot), stateDir).project).toMatchObject({ status: "failed", attempts: 1 });
    expect(readAutoOpenState(projectHashOf(waiterRoot), stateDir).project).toMatchObject({ status: "released" });

    // Recovery: the waiter's next start opens (this time the opener exits 0).
    now += 1_000;
    const next = make(waiterRoot).maybeAutoOpenBrowser(20402);
    expect(children).toHaveLength(2);
    children[1]!.emit("exit", 0, null);
    await next;
    expect(readAutoOpenState(projectHashOf(waiterRoot), stateDir).project).toMatchObject({ status: "opened" });
  });

  it.each(["transient failure", "persistent failure", "newer claim"] as const)(
    "retries only the late failure state update: %s",
    async (scenario) => {
      const stateDir = tmp("dp-871-state-");
      const winnerRoot = tmp("dp-871-retry-w-");
      const waiterRoot = tmp("dp-871-retry-x-");
      const fileStore = createFileAutoOpenStateStore(stateDir);
      const pendingRetries: Array<() => void> = [];
      const opens: string[] = [];
      const logs: string[] = [];
      let now = Date.UTC(2026, 11, 11, 9);
      let failuresRemaining = 0;
      let failedWrites = 0;
      const state: AutoOpenStateStore = {
        update(fn) {
          if (failuresRemaining > 0) {
            failuresRemaining--;
            failedWrites++;
            throw new Error("auto-open state lock busy");
          }
          return fileStore.update(fn);
        },
      };
      let rejectLate!: (error: Error) => void;
      const lateExit = new Promise<void>((_, reject) => { rejectLate = reject; });
      const make = (projectRoot: string) => {
        const daemon = createDaemon({
          projectRoot,
          authToken: "t",
          log: (m) => logs.push(m),
          exitProcess: () => {},
          releaseListenSocket: () => {},
          env: FIRST,
          openBrowser: async (url) => {
            opens.push(url);
            return { confirmed: false as const, lateExit };
          },
          autoOpenState: state,
          autoOpenClock: () => now,
          scheduleAutoOpenRetry: (retry) => { pendingRetries.push(retry); },
        });
        daemons.push(daemon);
        return daemon;
      };
      const winner = () => readAutoOpenState(projectHashOf(winnerRoot), stateDir);
      const waiter = () => readAutoOpenState(projectHashOf(waiterRoot), stateDir).project;

      await make(winnerRoot).maybeAutoOpenBrowser(20411);
      await make(waiterRoot).maybeAutoOpenBrowser(20412);
      const handedOffClaim = winner().claim;
      expect(winner().project).toMatchObject({ status: "opened", unconfirmed: true });
      expect(waiter()).toMatchObject({ status: "suppressed", suppressedBy: handedOffClaim?.id });

      failuresRemaining = scenario === "persistent failure" ? 3 : 1;
      rejectLate(new Error("opener exited late"));
      await new Promise((resolve) => setImmediate(resolve));
      expect(failedWrites).toBe(1);
      expect(pendingRetries).toHaveLength(1);
      expect(winner().claim).toEqual(handedOffClaim);

      let currentClaim = null;
      if (scenario === "newer claim") {
        const projectRoot = tmp("dp-871-retry-new-");
        now += AUTO_OPEN_COALESCE_MS + 1;
        const newer = decideAutoOpen({
          env: FIRST,
          projectRoot,
          projectHash: projectHashOf(projectRoot),
          store: fileStore,
          now: () => now,
        });
        expect(newer).toMatchObject({ open: true });
        currentClaim = winner().claim;
        expect(currentClaim).toMatchObject({ projectHash: projectHashOf(projectRoot), outcome: "pending" });
      }

      pendingRetries.shift()!();
      if (scenario === "persistent failure") {
        expect(pendingRetries).toHaveLength(1);
        pendingRetries.shift()!();
        expect(failedWrites).toBe(3);
        expect(winner().claim).toEqual(handedOffClaim);
        expect(waiter()).toMatchObject({ status: "suppressed" });
        expect(logs.at(-1)).toBe("Could not save the late browser opener failure after 3 attempts. Open the companion manually: http://localhost:20411");
      } else {
        expect(failedWrites).toBe(1);
        expect(winner().project).toMatchObject({ status: "failed", attempts: 1 });
        expect(waiter()).toMatchObject({ status: "released" });
        expect(winner().claim).toEqual(currentClaim);
      }
      expect(pendingRetries).toHaveLength(0);
      expect(opens).toEqual(["http://localhost:20411"]);
    },
  );

  it("eight first starts and quiet restarts leave every live project reachable from one manual inbox", async () => {
    const stateDir = tmp("dp-871-recovery-state-");
    const opened: string[] = [];
    const projects = Array.from({ length: 8 }, (_, index) => ({
      root: tmp(`dp-871-project-${index}-`),
      sessionId: `s_review_${index}`,
      artifactId: `plan_${index}`,
      title: `Review plan ${index + 1}`,
      token: `test-wrapper-${index}`,
      companionToken: `test-companion-${index}`,
    }));
    type Project = typeof projects[number];
    let now = Date.UTC(2026, 11, 11, 9);
    const live = new Map<number, Daemon>();

    // Only the loopback transport and the OS opener are replaced. Requests run
    // through the real Hono apps, including the discovery and click-time probes.
    const request: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      // Discovery calls the bound IPv4 listener. Browser links and their
      // verification still use localhost.
      const identityProbe = url.hostname === "127.0.0.1" && url.pathname === "/api/daemon-info" && req.method === "GET";
      const target = url.protocol === "http:" && (url.hostname === "localhost" || identityProbe)
        ? live.get(Number(url.port))
        : undefined;
      return target ? target.app.request(req) : new Response(null, { status: 503 });
    };
    const transport = vi.spyOn(globalThis, "fetch").mockImplementation(request);
    const urlFor = (port: number) => `http://localhost:${port}`;
    const headersFor = (project: Project) => ({
      Authorization: `Bearer ${project.token}`,
      "X-Project-Hash": projectHashOf(project.root),
      "X-DeepPairing-Companion": project.companionToken,
    });
    const start = async (project: Project, port: number, env: NodeJS.ProcessEnv = FIRST) => {
      const logs: string[] = [];
      const daemon = createDaemon({
        projectRoot: project.root,
        authToken: project.token,
        companionToken: project.companionToken,
        log: (message) => logs.push(message),
        exitProcess: () => {},
        releaseListenSocket: () => {},
        env,
        openBrowser: async (url) => { opened.push(url); },
        autoOpenState: createFileAutoOpenStateStore(stateDir),
        autoOpenClock: () => now,
      });
      daemons.push(daemon);
      daemon.setBoundPort(port);
      live.set(port, daemon);
      upsertProject(project.root); // the startup registry write in index.ts
      await daemon.maybeAutoOpenBrowser(port);
      return { store: daemon.createSession(project.sessionId), manualLine: logs.find((line) => line.startsWith("Companion UI: ")) };
    };
    const stop = (port: number) => {
      const daemon = live.get(port)!;
      live.delete(port);
      disposeDaemon(daemon);
      daemons.splice(daemons.indexOf(daemon), 1);
    };

    try {
      for (const [index, project] of projects.entries()) {
        const { store } = await start(project, BASE_PORT + index);
        store.createArtifact({ id: project.artifactId, type: "plan", title: project.title, content: {} });
        store.forceFlush();
      }
      expect(opened).toEqual([urlFor(BASE_PORT)]);

      for (const port of live.keys()) stop(port);
      now += 2 * AUTO_OPEN_COALESCE_MS;
      // Reverse the port assignments on restart, so stale port mappings cannot
      // make a link pass. Reopen the same persisted sessions without reseeding.
      const ports = projects.map((_, index) => BASE_PORT + projects.length - 1 - index);
      for (const [index, project] of projects.entries()) await start(project, ports[index]!);
      expect(opened).toEqual([urlFor(BASE_PORT)]);
      stop(ports[0]!); // even the project that opened the first tab is offline

      // Force "always" so the opt-outs, not first-start state, prevent a launch.
      const optOuts = [{ DEEPPAIRING_NO_OPEN: "1" }, { DEEPPAIRING_OPEN_BROWSER: "0" }];
      let manualUrl = "";
      for (const [index, optOut] of optOuts.entries()) {
        const port = ports[index + 1]!;
        stop(port);
        const { manualLine } = await start(projects[index + 1]!, port, { ...optOut, DEEPPAIRING_AUTO_OPEN: "always" });
        expect(manualLine).toContain(`Companion UI: ${urlFor(port)} (not auto-opened:`);
        if (index === 0) manualUrl = manualLine!.match(/^Companion UI: (\S+)/)![1]!;
      }
      expect(opened).toEqual([urlFor(BASE_PORT)]);

      const entry = projects[1]!;
      const entryHeaders = headersFor(entry);
      const read = await request(new URL("/api/inbox?fresh=1", manualUrl), { headers: entryHeaders });
      expect(read.status).toBe(200);
      const inbox = normalizeInbox(await read.json());
      expect(inbox?.totals).toMatchObject({ actionable: 7, liveProjects: 7, offlineProjects: 1 });
      const groups = groupInbox(inbox);
      expect(groups.offline.map((item) => item.artifactId)).toEqual([projects[0]!.artifactId]);
      expect(inboxDestination(groups.offline[0]!)).toEqual({ kind: "offline" });
      const items = [...groups.blocking, ...groups.review];
      expect(items.map((item) => item.artifactId).sort()).toEqual(projects.slice(1).map((project) => project.artifactId));

      for (const [offset, project] of projects.slice(1).entries()) {
        const index = offset + 1;
        const item = items.find((row) => row.artifactId === project.artifactId)!;
        expect(item).toMatchObject({ port: ports[index], sessionId: project.sessionId, verified: true });
        const destination = inboxDestination(item);
        expect(destination.kind).toBe(index === 1 ? "here" : "peer");
        if (destination.kind !== "here" && destination.kind !== "peer") throw new Error("pending item has no destination");
        const link = new URL(destination.href, manualUrl);
        expect(link.origin).toBe(urlFor(ports[index]!));
        if (destination.kind === "peer") {
          expect(link.searchParams.get("view")).toBe("focus");
          const verify = new URL("/api/inbox/verify", manualUrl);
          verify.search = new URLSearchParams({ port: link.port, hash: item.projectHash }).toString();
          const response = await request(verify, { headers: entryHeaders });
          expect(await response.json()).toEqual({ verified: true });
          const identity = await (await request(new URL("/api/daemon-info", link))).json() as { projectHash: string };
          expect(checkProjectParam(link.search, identity.projectHash)).toMatchObject({ mismatch: false });
        }
        // Read the selected review from that daemon, using the same
        // project/session headers the companion would send when binding.
        const response = await request(new URL("/api/state", link), {
          headers: { ...headersFor(project), "X-Session-Id": link.searchParams.get("session")! },
        });
        expect(response.status).toBe(200);
        expect(link.searchParams.get("artifact")).toBe(project.artifactId);
        expect(await response.json()).toMatchObject({
          sessionId: project.sessionId,
          artifacts: [{ id: project.artifactId, status: "draft", title: project.title }],
        });
      }
      expect(opened).toEqual([urlFor(BASE_PORT)]);
    } finally {
      transport.mockRestore();
      clearContextBankCache();
    }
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
