import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { daemonAuthHeaders, evictDaemon, probeDaemonIdentity, readDaemonInfo } from "../src/daemon/lifecycle.js";
import { expect, test } from "./test.js";

const exec = promisify(execFile);
const dist = fileURLToPath(new URL("../dist/", import.meta.url));
const claudeId = "12345678-1234-4000-8000-123456789abc";
const html = (title: string) => `<!doctype html><html lang="en"><meta charset="utf-8"><title>${title}</title><h1>${title}</h1></html>`;

type ArtifactReceipt = { id: string; title: string };
type CatalogEntry = { sessionId: string; artifactCount: number; label?: string; lastActivity?: string; live?: boolean };
type CliReceipt = { sessionId: string; artifactId: string; companionUrl: string };

function artifactKeys(artifacts: ArtifactReceipt[]): ArtifactReceipt[] {
  return artifacts.map(({ id, title }) => ({ id, title })).sort((a, b) => a.id.localeCompare(b.id));
}

test("#837 same-root MCP split, MCP fallback and implicit CLI review route independently", async ({ browser, page }) => {
  test.setTimeout(100_000);
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "dp-837-")));
  const home = path.join(root, "home");
  const project = path.join(root, "project");
  const tmp = path.join(root, "tmp");
  const sessions = path.join(project, ".deeppairing", "sessions");
  const hash = createHash("sha256").update(project).digest("hex").slice(0, 8);
  const fallback = `session_project_${hash}`;
  const split = `${fallback}_${claudeId}`;
  await Promise.all([home, project, tmp].map((dir) => fs.mkdir(dir)));
  const env = {
    PATH: process.env.PATH ?? "",
    HOME: home,
    USERPROFILE: home,
    CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_DATA_HOME: path.join(home, ".local", "share"),
    XDG_STATE_HOME: path.join(home, ".local", "state"),
    XDG_CACHE_HOME: path.join(home, ".cache"),
    TMPDIR: tmp,
    TMP: tmp,
    TEMP: tmp,
    DEEPPAIRING_NO_OPEN: "1",
    DEEPPAIRING_OPEN_BROWSER: "0",
    DEEPPAIRING_PROJECT_ROOT: project,
    DEEPPAIRING_PORT_BASE: process.env.DEEPPAIRING_PORT_BASE!,
    DEEPPAIRING_PORT_SPAN: process.env.DEEPPAIRING_PORT_SPAN!,
  };
  const daemon = spawn(process.execPath, [path.join(dist, "daemon/index.js")], {
    cwd: project,
    env: { ...env, DEEPPAIRING_STANDALONE: "1" },
    stdio: "ignore",
  });
  const daemonExit = new Promise<number | null>((resolve) => {
    daemon.once("exit", resolve);
    daemon.once("error", () => resolve(null));
  });
  const clients = new Set<Client>();

  async function connect(name: string, sessionId?: string, label?: string) {
    const client = new Client({ name, version: "1" });
    clients.add(client);
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(dist, "standalone.js")],
      cwd: project,
      env: {
        ...env,
        ...(sessionId ? { CLAUDE_CODE_SESSION_ID: sessionId } : {}),
        ...(label ? { DEEPPAIRING_SESSION_LABEL: label } : {}),
      },
      stderr: "pipe",
    });
    // Keep wrapper stderr drained without logging any daemon credentials.
    transport.stderr?.resume();
    await client.connect(transport, { timeout: 15_000 });
    return client;
  }

  async function present(client: Client, title: string): Promise<ArtifactReceipt> {
    const response = await client.callTool(
      { name: "present_page", arguments: { html: html(title), title } },
      undefined, { timeout: 15_000 },
    );
    expect(response.isError).toBeFalsy();
    const receipt = response.content as Array<{ type: string; text?: string }>;
    const id = receipt.find((part) => part.type === "text")?.text?.match(/presented for review \((art_[\w-]+)\)/)?.[1];
    if (!id) throw new Error(`No artifact receipt for "${title}"`);
    return { id, title };
  }

  // Wait for both workers to settle before cleanup if any concurrent step fails.
  async function settled<T extends readonly unknown[]>(calls: { [K in keyof T]: Promise<T[K]> }): Promise<T> {
    const results = await Promise.allSettled(calls);
    for (const result of results) if (result.status === "rejected") throw result.reason;
    return results.map((result) => (result as PromiseFulfilledResult<unknown>).value) as unknown as T;
  }

  const daemonPort = () => {
    const info = readDaemonInfo(project);
    if (!info || info.pid !== daemon.pid || info.projectRoot !== project) {
      throw new Error("Expected the owned daemon to provide the project connection");
    }
    return info.port;
  };

  async function http<T>(route: string): Promise<T> {
    const response = await fetch(`http://127.0.0.1:${daemonPort()}${route}`, {
      headers: daemonAuthHeaders(project), signal: AbortSignal.timeout(5_000),
    });
    expect(response.status, route).toBe(200);
    return response.json() as Promise<T>;
  }

  try {
    // Prestart the ordinary daemon so pass/fail measures write routing, independently of startup races.
    await expect.poll(async () => {
      const info = readDaemonInfo(project);
      if (info?.pid !== daemon.pid || !info?.port) return null;
      const identity = await probeDaemonIdentity(info.port);
      return identity?.pid === daemon.pid ? identity.projectRoot : null;
    }, { timeout: 15_000 }).toBe(project);
    const port = daemonPort();
    expect(port).toBeGreaterThanOrEqual(Number(env.DEEPPAIRING_PORT_BASE));
    expect(port).toBeLessThan(Number(env.DEEPPAIRING_PORT_BASE) + Number(env.DEEPPAIRING_PORT_SPAN));

    const [claude, anonymous] = await settled([connect("synthetic-claude", claudeId, "  Review   worker  "), connect("anonymous-first")] as const);
    const cliTitle = "Standalone page marker";
    const cliFile = path.join(project, "standalone.html");
    await fs.writeFile(cliFile, html(cliTitle), "utf8");
    const postCli = async (): Promise<CliReceipt> => {
      const { stdout } = await exec(process.execPath, [path.join(dist, "cli/init.js"), "present", "page", "--file", cliFile], {
        cwd: project, env, timeout: 25_000,
      });
      return JSON.parse(stdout) as CliReceipt;
    };

    const [claudeArtifact, fallbackFirst, cli] = await settled([
      present(claude, "Claude MCP page marker"),
      present(anonymous, "Anonymous MCP first page marker"),
      postCli(),
    ] as const);

    expect(cli.sessionId).toMatch(new RegExp(`^review_${hash}_[0-9a-f-]{36}$`));
    expect(cli.artifactId).toMatch(/^art_[\w-]+$/);
    const cliUrl = new URL(cli.companionUrl);
    expect(cliUrl.searchParams.get("session")).toBe(cli.sessionId);
    expect(Number(cliUrl.port)).toBe(port);

    const assertGrouping = async (fallbackArtifacts: ArtifactReceipt[]) => {
      const expected = new Map([
        [split, [claudeArtifact]],
        [fallback, fallbackArtifacts],
        [cli.sessionId, [{ id: cli.artifactId, title: cliTitle }]],
      ]);
      const catalog = await http<{ sessions: CatalogEntry[] }>("/api/active-sessions");
      expect(catalog.sessions.find((session) => session.sessionId === split)?.label).toBe("Review worker");
      expect(catalog.sessions.find((session) => session.sessionId === fallback)?.label).toBeUndefined();
      expect(catalog.sessions.find((session) => session.sessionId === cli.sessionId)?.label).toBeUndefined();
      expect(catalog.sessions.filter(({ artifactCount }) => artifactCount > 0)
        .map(({ sessionId, artifactCount }) => [sessionId, artifactCount]).sort())
        .toEqual([...expected].map(([sessionId, artifacts]) => [sessionId, artifacts.length]).sort());

      for (const [sessionId, artifacts] of expected) {
        const state = await http<{ artifacts: ArtifactReceipt[] }>(`/api/live-session/${sessionId}`);
        expect(artifactKeys(state.artifacts), `companion state for ${sessionId}`).toEqual(artifactKeys(artifacts));
        await expect.poll(async () => {
          try {
            return artifactKeys(JSON.parse(await fs.readFile(path.join(sessions, sessionId, "artifacts.json"), "utf8")));
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
            throw error;
          }
        }, { timeout: 8_000, message: `durable bucket for ${sessionId}` }).toEqual(artifactKeys(artifacts));
      }
      const disk = await fs.readdir(sessions);
      const populated = await Promise.all(disk.map(async (sessionId) => {
        try {
          const artifacts = JSON.parse(await fs.readFile(path.join(sessions, sessionId, "artifacts.json"), "utf8")) as ArtifactReceipt[];
          return artifacts.length > 0 ? sessionId : null;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
          throw error;
        }
      }));
      expect(populated.filter(Boolean).sort()).toEqual([...expected.keys()].sort());
      return catalog.sessions;
    };

    await assertGrouping([fallbackFirst]);
    await anonymous.close();
    clients.delete(anonymous);

    const nextAnonymous = await connect("anonymous-second");
    const fallbackSecond = await present(nextAnonymous, "Anonymous MCP second page marker");
    expect(new Set([claudeArtifact.id, fallbackFirst.id, cli.artifactId, fallbackSecond.id]).size).toBe(4);
    const catalog = await assertGrouping([fallbackFirst, fallbackSecond]);
    const activity = (entry: CatalogEntry) => Date.parse(entry.lastActivity ?? "") || 0;
    const latest = catalog.filter(({ live }) => live !== false).sort((a, b) => activity(b) - activity(a))[0];
    if (!latest) throw new Error("Expected an active MCP session for unscoped browser bootstrap");

    const socketBoundTo = (target: typeof page, sessionId: string) =>
      target.waitForEvent("websocket", (socket) => new URL(socket.url()).searchParams.get("sessionId") === sessionId);
    await Promise.all([socketBoundTo(page, cli.sessionId), page.goto(cli.companionUrl)]);
    const pane = page.locator(`[data-dp-pane][data-artifact-id="${cli.artifactId}"]:not([inert])`);
    const frame = pane.getByTestId("page-artifact").frameLocator("iframe");
    await expect(frame.getByRole("heading", { name: cliTitle })).toBeVisible({ timeout: 15_000 });

    // Binding the transport to the requested session and filtering the queue are separate.
    const boundFilter = page.getByTestId("agents-filter-menu");
    await expect(boundFilter.locator('option[value="all"]')).toHaveText("All (4)", { timeout: 15_000 });
    await expect(boundFilter).toHaveValue("all");
    await expect(page.locator(`[data-artifact-item="${fallbackFirst.id}"]`)).toBeVisible();
    console.log("An explicit session link bound to the CLI review while its default queue still showed all four project items.");

    const fresh = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    try {
      const unbound = await fresh.newPage();
      await Promise.all([socketBoundTo(unbound, latest.sessionId), unbound.goto(cliUrl.origin)]);
      const filter = unbound.getByTestId("agents-filter-menu");
      await expect(filter.locator('option[value="all"]')).toHaveText("All (4)", { timeout: 15_000 });
      await expect(filter).toHaveValue("all");
      await expect(filter.locator(`option[value="${split}"]`)).toHaveText("Review worker (1)");
      await expect(filter.locator(`option[value="${fallback}"]`)).toHaveText(/\(2\)$/);
      await expect(filter.locator(`option[value="${cli.sessionId}"]`)).toHaveText(/\(1\)$/);
      const row = (id: string) => unbound.locator(`[data-artifact-item="${id}"]`);
      await filter.selectOption(fallback);
      await expect(row(fallbackFirst.id)).toBeVisible();
      await expect(row(fallbackSecond.id)).toBeVisible();
      await expect(row(claudeArtifact.id)).toHaveCount(0);
      await expect(row(cli.artifactId)).toHaveCount(0);
    } finally {
      await fresh.close();
    }
    console.log("Verified the normalized MCP wrapper label in the daemon catalog and Chromium agent filter.");
    console.log("Verified 3 companion buckets and 4 persisted receipts, a second anonymous wrapper append, the bound CLI page and unbound grouped browsing in Chromium.");
  } finally {
    try {
      await Promise.allSettled([...clients].map((client) => client.close()));
      await page.close();
    } finally {
      try {
        const info = readDaemonInfo(project);
        if (daemon.exitCode === null && daemon.signalCode === null && daemon.pid !== undefined) {
          if (info?.pid === daemon.pid && info.projectRoot === project) {
            await evictDaemon(info.port, daemon.pid);
          }
          if (daemon.exitCode === null && daemon.signalCode === null) daemon.kill("SIGTERM");
        }
      } finally {
        const exited = await Promise.race([daemonExit.then(() => true), delay(3_000, false, { ref: false })]);
        if (!exited) {
          daemon.kill("SIGKILL");
          const killed = await Promise.race([daemonExit.then(() => true), delay(3_000, false, { ref: false })]);
          if (!killed) throw new Error("Owned daemon did not exit after cleanup");
        }
        await fs.rm(root, { recursive: true, force: true });
      }
    }
  }
});
