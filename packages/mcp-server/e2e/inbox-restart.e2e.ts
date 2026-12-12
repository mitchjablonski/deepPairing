import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { AUTO_OPEN_COALESCE_MS } from "../src/daemon/auto-open.js";
import { projectHashOf } from "../src/project-root.js";
import { attachSetupFailureOutputs, daemonLogTail, spawnDiagnosticProcess, teardownDaemon } from "./daemon-harness.js";
import { test, expect } from "./test.js";

const daemonEntry = fileURLToPath(new URL("../dist/daemon/index.js", import.meta.url));
const projectCount = 8;
const portBase = Number(process.env.DEEPPAIRING_PORT_BASE);
const portSpan = Number(process.env.DEEPPAIRING_PORT_SPAN);
test.skip(process.platform !== "linux" || !process.env.CI, "uses a Linux xdg-open recorder in CI");
test.skip(
  !Number.isInteger(portBase) || portBase < 29_000 ||
  !Number.isInteger(portSpan) || portSpan < projectCount || portBase + portSpan > 65_536,
  "needs an isolated port window for eight daemons",
);

interface OwnedDaemon {
  proc: ChildProcess;
  port?: number;
  stopped?: boolean;
}

interface RunningDaemon {
  owned: OwnedDaemon;
  projectRoot: string;
  base: string;
  token: string;
  name: string;
  sessionId: string;
  artifactId: string;
  title: string;
}

async function seed(daemon: RunningDaemon): Promise<void> {
  const post = async (route: string, body: object) => {
    const response = await fetch(daemon.base + "/api/internal/sessions/" + daemon.sessionId + "/" + route, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + daemon.token },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5_000),
    });
    expect(response.ok, "seed " + daemon.name + "/" + route).toBe(true);
  };
  await post("register", { title: daemon.name + " worker" });
  await post("artifacts", {
    id: daemon.artifactId,
    type: "plan",
    title: daemon.title,
    content: { estimatedChanges: 1, steps: [{ description: "Move the retry check", reasoning: "Keep one retry policy" }] },
  });
  await post("flush", {});
}

async function manualUrl(daemon: RunningDaemon, reason: string): Promise<string> {
  let url: string | undefined;
  await expect.poll(async () => {
    const log = (await daemonLogTail(daemon.projectRoot)).toString("utf8");
    const lines = Array.from(log.matchAll(/Companion UI: (http:\/\/localhost:\d+\/?) \(not auto-opened: ([^\r\n]+)/g));
    url = lines.find(([, , message]) => message?.startsWith(reason))?.[1];
    return url ? new URL(url).origin : null;
  }, { message: "manual URL logged for " + daemon.name + " (" + reason + ")" }).toBe(daemon.base);
  return url!;
}

test("#871 a quiet restart preserves the inbox when the project that opened the tab goes offline", async ({ page, context }, info) => {
  test.setTimeout(150_000);
  await fs.access(daemonEntry);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "dp-871-inbox-"));
  const home = path.join(root, "home");
  const bin = path.join(root, "bin");
  const openLog = path.join(root, "opened");
  const daemons: OwnedDaemon[] = [];
  const observers: WebSocket[] = [];
  const observerErrors: string[] = [];

  async function start(name: string): Promise<RunningDaemon> {
    const projectRoot = path.join(root, name);
    await fs.mkdir(projectRoot, { recursive: true });
    const proc = spawnDiagnosticProcess(process.execPath, [daemonEntry], {
      cwd: projectRoot,
      // Only this child's PATH contains the recorder. There is no system-opener fallback.
      env: {
        PATH: bin,
        HOME: home,
        TMPDIR: root,
        DP_E2E_OPEN_LOG: openLog,
        DEEPPAIRING_PROJECT_ROOT: projectRoot,
        DEEPPAIRING_AUTO_OPEN: "first",
        DEEPPAIRING_PORT_BASE: String(portBase),
        DEEPPAIRING_PORT_SPAN: String(portSpan),
      },
    });
    const owned: OwnedDaemon = { proc };
    daemons.push(owned);
    let ready: { base: string; token: string } | undefined;
    await expect.poll(async () => {
      if (proc.exitCode !== null || proc.signalCode !== null) throw new Error(name + " exited before readiness");
      const meta = await fs.readFile(path.join(projectRoot, ".deeppairing", "daemon.json"), "utf8")
        .then((data) => JSON.parse(data) as { pid: number; port: number; authToken?: string })
        .catch(() => null);
      if (!proc.pid || !meta || meta.pid !== proc.pid || !meta.authToken) return false;
      if (!Number.isInteger(meta.port) || meta.port < portBase || meta.port >= portBase + portSpan) {
        throw new Error(name + " escaped the test port window");
      }
      owned.port = meta.port;
      const base = "http://localhost:" + meta.port;
      const identity = await fetch(base + "/api/daemon-info", { signal: AbortSignal.timeout(1_000) })
        .then(async (response) => response.ok ? await response.json() as { pid: number; projectRoot: string } : null)
        .catch(() => null);
      if (!identity || identity.pid !== proc.pid || identity.projectRoot !== projectRoot) return false;
      ready = { base, token: meta.authToken };
      return true;
    }, { timeout: 12_000, message: name + " owns its daemon port" }).toBe(true);
    return { ...ready!, owned, projectRoot, name, sessionId: "s_" + name, artifactId: "plan_" + name, title: "Retry plan for " + name };
  }

  async function stop(daemon: OwnedDaemon): Promise<void> {
    if (daemon.stopped) return;
    await teardownDaemon(daemon.proc, daemon.port);
    if (daemon.proc.pid !== undefined && daemon.proc.exitCode === null && daemon.proc.signalCode === null) {
      throw new Error("Owned daemon still running after teardown");
    }
    daemon.stopped = true;
  }

  try {
    await fs.mkdir(home);
    await fs.mkdir(bin);
    await fs.writeFile(openLog, "");
    await fs.writeFile(path.join(bin, "xdg-open"), "#!/bin/sh\nprintf '%s\\n' \"$1\" >> \"$DP_E2E_OPEN_LOG\"\n", { mode: 0o700 });
    const launches = async () => (await fs.readFile(openLog, "utf8")).trim().split(/\n/).filter(Boolean);
    const startedAt = performance.now();
    const winner = await start("first-project");
    await expect.poll(launches).toEqual([winner.base]);
    await seed(winner);
    const entry = await start("manual-entry");
    await seed(entry);
    // Start in a known order for a deterministic winner. Separate policy and
    // route tests cover concurrent claims, elapsed time and reassigned ports.
    const peers: RunningDaemon[] = [];
    for (let i = 1; i <= projectCount - 2; i++) {
      const daemon = await start("review-peer-" + i);
      await seed(daemon);
      peers.push(daemon);
    }
    expect(performance.now() - startedAt, "all eight first starts must fit in one launch window")
      .toBeLessThan(AUTO_OPEN_COALESCE_MS);
    const peer = peers[0]!;
    const entryUrl = await manualUrl(entry, "another project's companion");

    await page.setViewportSize({ width: 1280, height: 640 });
    await page.goto((await launches())[0]!);
    const count = page.getByTestId("inbox-count");
    await expect(count).toHaveText(String(projectCount), { timeout: 15_000 });
    await stop(winner.owned);

    await page.goto(entryUrl);
    await expect(count).toHaveText(String(projectCount - 1), { timeout: 15_000 });
    // A manual URL has no session parameter. With several projects it lands
    // on Threads, which must be dismissed before using the inbox behind it.
    const threads = page.getByRole("dialog", { name: "My active threads" });
    await threads.getByRole("button", { name: "Esc", exact: true }).click();
    await expect(threads).toBeHidden();
    await page.getByTestId("project-switcher").click();
    const inbox = page.getByRole("dialog", { name: "Needs you, across projects" });
    const row = (daemon: RunningDaemon) => inbox.locator('[data-testid="inbox-row"][data-artifact-id="' + daemon.artifactId + '"]');
    await expect(row(winner)).toHaveAttribute("aria-disabled", "true");
    await expect(row(winner)).toHaveAttribute("data-dest", "offline");
    await expect(row(entry)).toHaveAttribute("data-dest", "here");

    // Verify once before stopping the peer so the still-open inbox has a link to discard.
    const peerLink = (target: RunningDaemon) => row(target).getByRole("link", { name: "Open in " + target.name + " ↗" });
    async function verifyPeer(target: RunningDaemon): Promise<void> {
      const [response] = await Promise.all([
        page.waitForResponse((r) => new URL(r.url()).pathname === "/api/inbox/verify"),
        row(target).click(),
      ]);
      expect(await response.json()).toEqual({ verified: true });
      await expect(peerLink(target)).toBeVisible();
    }
    await verifyPeer(peer);
    for (const target of peers) await stop(target.owned);

    async function refreshUntil(destination: "offline" | "peer"): Promise<void> {
      await expect(async () => {
        await inbox.getByTestId("inbox-refresh").click({ timeout: 1_500 });
        const expected = destination === "offline" ? "1" : String(projectCount - 1);
        await expect(count).toHaveText(expected, { timeout: 1_500 });
        await expect(row(peer)).toHaveAttribute("data-dest", destination, { timeout: 1_500 });
      }).toPass({ timeout: 12_000, intervals: [2_200] });
    }

    await refreshUntil("offline");
    await expect(peerLink(peer)).toHaveCount(0);
    for (const target of peers) await expect(row(target)).toHaveAttribute("data-dest", "offline");

    const restarted: RunningDaemon[] = [];
    for (const target of [...peers].reverse()) {
      const live = await start(target.name);
      // This distinguishes persisted first-open state from another coalesced start.
      await manualUrl(live, "this project's first open is already handled");
      // Keep each restarted daemon alive throughout the phone walkthrough,
      // even on a slow runner. An unbound socket holds the daemon without
      // registering a worker, so the persisted review must still open in replay.
      const url = new URL("/ws", live.base);
      url.protocol = "ws:";
      url.searchParams.set("projectHash", projectHashOf(live.projectRoot));
      const observer = new WebSocket(url, { handshakeTimeout: 5_000 });
      observer.on("error", (err) => observerErrors.push(live.name + ": " + err.message));
      observers.push(observer);
      await once(observer, "open");
      restarted.push(live);
    }
    await refreshUntil("peer");
    await expect(row(winner)).toHaveAttribute("data-dest", "offline");
    await expect(peerLink(peer)).toHaveCount(0);

    await page.setViewportSize({ width: 390, height: 844 });
    for (const target of restarted) {
      await test.step("Open the persisted review for " + target.name, async () => {
        await expect(row(target)).toHaveAttribute("data-dest", "peer");
        await verifyPeer(target);
        const [tab] = await Promise.all([context.waitForEvent("page", { timeout: 10_000 }), peerLink(target).click()]);
        try {
          await tab.setViewportSize({ width: 390, height: 844 });
          await expect(tab).toHaveURL((url) =>
            url.origin === target.base && url.searchParams.get("session") === target.sessionId &&
            url.searchParams.get("artifact") === target.artifactId && url.searchParams.get("view") === "focus",
          );
          await expect(tab.getByTestId("focus-view")).toContainText(target.title, { timeout: 15_000 });
          await expect(tab.locator("[data-dp-pane]")).toHaveAttribute("data-artifact-id", target.artifactId);
          await expect(tab.getByTestId("focus-replay")).toBeVisible();
        } finally {
          await tab.close();
        }
        await expect(inbox).toBeHidden();
        await page.getByTestId("project-switcher").click();
      });
    }
    expect(observerErrors).toEqual([]);
    for (const observer of observers) expect(observer.readyState).toBe(WebSocket.OPEN);
    await row(entry).click();
    await expect(inbox).toBeHidden();
    await expect(page.locator('[data-dp-pane]:not([inert])')).toHaveAttribute("data-artifact-id", entry.artifactId);
    expect(await launches()).toEqual([winner.base]);
  } catch (error) {
    await attachSetupFailureOutputs(daemons.map(({ proc }) => proc), info);
    throw error;
  } finally {
    for (const observer of observers) observer.terminate();
    const stops = await Promise.allSettled(daemons.map(stop));
    const failedStop = stops.find((result) => result.status === "rejected");
    if (failedStop) throw failedStop.reason;
    await fs.rm(root, { recursive: true, force: true });
  }
});
