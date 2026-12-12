import type { ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { attachSetupFailureOutputs, daemonLogTail, spawnDiagnosticProcess, teardownDaemon } from "./daemon-harness.js";
import { test, expect } from "./test.js";

const daemonEntry = fileURLToPath(new URL("../dist/daemon/index.js", import.meta.url));
const portBase = Number(process.env.DEEPPAIRING_PORT_BASE);
const portSpan = Number(process.env.DEEPPAIRING_PORT_SPAN);
test.skip(process.platform !== "linux" || !process.env.CI, "uses a Linux xdg-open recorder in CI");
test.skip(
  !Number.isInteger(portBase) || portBase < 29_000 ||
  !Number.isInteger(portSpan) || portSpan < 3 || portBase + portSpan > 65_536,
  "needs an isolated port window for three daemons",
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
  test.setTimeout(90_000);
  await fs.access(daemonEntry);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "dp-871-inbox-"));
  const home = path.join(root, "home");
  const bin = path.join(root, "bin");
  const openLog = path.join(root, "opened");
  const daemons: OwnedDaemon[] = [];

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
    const winner = await start("first-project");
    await expect.poll(launches).toEqual([winner.base]);
    await seed(winner);
    const entry = await start("manual-entry");
    await seed(entry);
    const peer = await start("review-peer");
    await seed(peer);
    const entryUrl = await manualUrl(entry, "another project's companion");

    await page.goto((await launches())[0]!);
    const count = page.getByTestId("inbox-count");
    await expect(count).toHaveText("3", { timeout: 12_000 });
    await stop(winner.owned);

    await page.goto(entryUrl);
    await expect(count).toHaveText("2", { timeout: 12_000 });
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
    const peerLink = row(peer).getByRole("link", { name: "Open in " + peer.name + " ↗" });
    async function verifyPeer(): Promise<void> {
      const [response] = await Promise.all([
        page.waitForResponse((r) => new URL(r.url()).pathname === "/api/inbox/verify"),
        row(peer).click(),
      ]);
      expect(await response.json()).toEqual({ verified: true });
      await expect(peerLink).toBeVisible();
    }
    await verifyPeer();
    await stop(peer.owned);

    async function refreshUntil(destination: "offline" | "peer"): Promise<void> {
      await expect(async () => {
        await inbox.getByTestId("inbox-refresh").click({ timeout: 1_500 });
        await expect(row(peer)).toHaveAttribute("data-dest", destination, { timeout: 1_500 });
      }).toPass({ timeout: 12_000, intervals: [2_200] });
    }

    await refreshUntil("offline");
    await expect(peerLink).toHaveCount(0);
    await expect(count).toHaveText("1");

    const restarted = await start(peer.name);
    // This reason distinguishes persisted first-open state from a second coalesced start.
    await manualUrl(restarted, "this project's first open is already handled");
    await refreshUntil("peer");
    await expect(count).toHaveText("2");
    await expect(row(winner)).toHaveAttribute("data-dest", "offline");
    await expect(peerLink).toHaveCount(0);
    await verifyPeer();
    const [peerTab] = await Promise.all([context.waitForEvent("page", { timeout: 10_000 }), peerLink.click()]);
    await expect(peerTab).toHaveURL((url) =>
      url.origin === restarted.base && url.searchParams.get("session") === restarted.sessionId &&
      url.searchParams.get("artifact") === restarted.artifactId && url.searchParams.get("view") === "focus",
    );
    await expect(peerTab.getByTestId("focus-view")).toContainText(restarted.title, { timeout: 12_000 });
    await expect(peerTab.locator("[data-dp-pane]")).toHaveAttribute("data-artifact-id", restarted.artifactId);
    await peerTab.close();
    expect(await launches()).toEqual([winner.base]);
  } catch (error) {
    await attachSetupFailureOutputs(daemons.map(({ proc }) => proc), info);
    throw error;
  } finally {
    const stops = await Promise.allSettled(daemons.map(stop));
    const failedStop = stops.find((result) => result.status === "rejected");
    if (failedStop) throw failedStop.reason;
    await fs.rm(root, { recursive: true, force: true });
  }
});
