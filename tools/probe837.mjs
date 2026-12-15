// CI-only field check for #837. Run from packages/mcp-server in the pinned release.
import { createHash, randomUUID } from "node:crypto";
import { access, cp, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const version = "0.1.86";
const portBase = 33000;
const portSpan = 32;
const assertionTimeout = 10_000;
const clients = [];
const workers = [
  { key: "alpha", label: "Worker Alpha", title: "Alpha synthetic explainer" },
  { key: "beta", label: "Worker Beta", title: "Beta synthetic explainer" },
];

let phase = "verify-release";
let failedAt;
let root, home, project, plugin, browser;

function requireCondition(condition) {
  if (!condition) throw new Error("Field check assertion failed");
}

async function inspectDaemon(origin) {
  const response = await fetch(origin + "/api/daemon-info", {
    redirect: "error", signal: AbortSignal.timeout(3000),
  });
  requireCondition(response.ok);
  const daemon = await response.json();
  requireCondition(daemon.projectRoot === project && daemon.version === version);
  requireCondition(Number.isInteger(daemon.pid) && daemon.pid > 1);
  return daemon;
}

async function isOwnedDaemon(pid) {
  // A detached child can outlive its stdio wrapper. Check the actual process
  // against both newly created paths, including on partial startup failures.
  try {
    if (await readlink("/proc/" + pid + "/cwd") !== project) return false;
    const args = (await readFile("/proc/" + pid + "/cmdline", "utf8")).split("\0");
    return args[1] === join(plugin, "server", "daemon.js");
  } catch (error) {
    if (["EACCES", "ENOENT", "EPERM", "ESRCH"].includes(error.code)) return false;
    throw error;
  }
}

async function stopOwnedDaemon(pid) {
  for (const signal of ["SIGTERM", "SIGKILL"]) {
    if (!await isOwnedDaemon(pid)) return;
    try {
      process.kill(pid, signal);
    } catch (error) {
      if (error.code === "ESRCH") return;
      throw error;
    }
    for (let attempt = 0; attempt < 30; attempt += 1) {
      if (!await isOwnedDaemon(pid)) return;
      await delay(100);
    }
  }
  requireCondition(!await isOwnedDaemon(pid));
}

async function cleanup() {
  const closures = [
    ...clients.map((client) => client.close()),
    ...(browser ? [browser.close()] : []),
  ];
  const closed = await Promise.allSettled(closures);
  if (closed.some((result) => result.status === "rejected")) failedAt ??= "close-browser-or-wrapper";

  if (project && plugin) {
    try {
      const pids = (await readdir("/proc")).filter((name) => /^[1-9]\d*$/.test(name)).map(Number);
      const owned = [];
      for (const pid of pids) {
        if (await isOwnedDaemon(pid)) owned.push(pid);
      }
      const stopped = await Promise.allSettled(owned.map(stopOwnedDaemon));
      requireCondition(stopped.every((result) => result.status === "fulfilled"));
    } catch {
      failedAt ??= "stop-owned-daemon";
      return;
    }
  }

  if (root) {
    try {
      await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch {
      failedAt ??= "remove-sandbox";
    }
  }
}

try {
  const release = resolve(import.meta.dirname, "../..");
  const sourcePlugin = join(release, "claude-plugin");
  const manifest = JSON.parse(await readFile(join(sourcePlugin, ".claude-plugin", "plugin.json"), "utf8"));
  requireCondition(manifest.version === version);
  for (const entry of ["server.mjs", "server/standalone.js", "server/daemon.js", "server/web/index.html"]) {
    await access(join(sourcePlugin, entry));
  }

  phase = "load-locked-dependencies";
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
  const { chromium, expect } = await import("@playwright/test");

  phase = "create-sandbox";
  requireCondition(process.platform === "linux" && process.env.GITHUB_ACTIONS === "true");
  root = await mkdtemp(join(await realpath(process.env.TMPDIR), "workers-"));
  home = join(root, "home");
  project = join(root, "field-project");
  plugin = join(home, "plugin", "deeppairing");
  const tmp = join(root, "tmp");
  const runtime = join(root, "runtime");
  const cache = join(home, ".cache");
  const config = join(home, ".config");
  for (const directory of [project, tmp, runtime, cache, config]) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
  }
  // Match the installed plugin layout, with no sibling monorepo dist fallback.
  await cp(sourcePlugin, plugin, { recursive: true });

  const workerEnv = {
    PATH: process.env.PATH,
    ...(process.env.RUNNER_TRACKING_ID ? { RUNNER_TRACKING_ID: process.env.RUNNER_TRACKING_ID } : {}),
    HOME: home,
    USERPROFILE: home,
    TMPDIR: tmp,
    TEMP: tmp,
    TMP: tmp,
    XDG_RUNTIME_DIR: runtime,
    XDG_CACHE_HOME: cache,
    XDG_CONFIG_HOME: config,
    CLAUDE_CONFIG_DIR: join(home, ".claude"),
    CLAUDE_PROJECT_DIR: project,
    CLAUDE_PLUGIN_ROOT: plugin,
    DEEPPAIRING_NO_OPEN: "1",
    DEEPPAIRING_OPEN_BROWSER: "0",
    BROWSER: "none",
    DEEPPAIRING_PORT_BASE: String(portBase),
    DEEPPAIRING_PORT_SPAN: String(portSpan),
  };

  const projectHash = createHash("sha256").update(project).digest("hex").slice(0, 8);
  let daemonPid, daemonOrigin;
  for (const worker of workers) {
    phase = worker.key + "-wrapper-initialize";
    const claudeId = randomUUID();
    worker.sessionId = "session_" + basename(project) + "_" + projectHash + "_" + claudeId;
    const client = new Client({ name: "deeppairing-837-field-check", version: "1" });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [join(plugin, "server.mjs")],
      cwd: project,
      env: { ...workerEnv, CLAUDE_CODE_SESSION_ID: claudeId, DEEPPAIRING_SESSION_LABEL: worker.label },
      stderr: "pipe",
    });
    transport.stderr?.resume();
    clients.push(client);
    // Await the first wrapper's registration and presentation before starting
    // the second. Simultaneous daemon cold starts are outside this field check.
    await client.connect(transport, { timeout: 25_000 });
    requireCondition(client.getServerVersion()?.version === version);

    phase = worker.key + "-present-artifact";
    const presented = await client.callTool({
      name: "present_explainer",
      arguments: {
        title: worker.title,
        overview: "A synthetic walkthrough for a two-worker same-folder check.",
        sections: [{ heading: "A synthetic step", body: "This text is fixture data." }],
        suggestedQuestions: ["What does this step illustrate?"],
      },
    }, undefined, { timeout: 12_000 });
    requireCondition(!presented.isError);

    phase = worker.key + "-link-binding";
    const { artifactId, artifactUrl } = presented.structuredContent ?? {};
    requireCondition(typeof artifactUrl === "string" && /^art_[\w-]+$/.test(artifactId));
    const link = new URL(artifactUrl);
    requireCondition(link.protocol === "http:" && link.hostname === "localhost" && link.pathname === "/");
    requireCondition(Number(link.port) >= portBase && Number(link.port) < portBase + portSpan);
    requireCondition(link.searchParams.get("session") === worker.sessionId);
    requireCondition(link.searchParams.get("artifact") === artifactId);
    worker.artifactId = artifactId;
    worker.url = artifactUrl;

    phase = worker.key + "-daemon-identity";
    const daemon = await inspectDaemon(link.origin);
    requireCondition(await isOwnedDaemon(daemon.pid));
    if (daemonPid === undefined) {
      daemonPid = daemon.pid;
      daemonOrigin = link.origin;
    } else {
      requireCondition(daemonPid === daemon.pid && daemonOrigin === link.origin);
    }
  }
  requireCondition(workers[0].artifactId !== workers[1].artifactId);

  phase = "launch-chromium";
  browser = await chromium.launch({ headless: true, timeout: 15_000 });

  function sidebar(page) {
    return page.getByTestId("sidebar-scroll");
  }

  function item(page, worker) {
    return sidebar(page).locator('[data-artifact-item="' + worker.artifactId + '"]');
  }

  async function assertScoped(page, worker, step) {
    const menu = page.getByTestId("agents-filter-menu");
    const options = { timeout: assertionTimeout };
    phase = worker.key + "-" + step + "-worker";
    await expect(menu).toHaveValue(worker.sessionId, options);
    await expect(menu.locator("option:checked")).toContainText(worker.label, options);
    phase = worker.key + "-" + step + "-artifacts";
    await expect(item(page, worker)).toBeVisible(options);
    await expect(item(page, worker)).toHaveText(new RegExp(worker.title), options);
    await expect(sidebar(page).locator("[data-artifact-item]")).toHaveCount(1, options);
    if (step !== "switch-back") {
      phase = worker.key + "-" + step + "-focused-artifact";
      const pane = page.locator('[data-dp-pane][data-artifact-id="' + worker.artifactId + '"]:not([inert])');
      await expect(pane).toBeVisible(options);
    }
  }

  for (const worker of workers) {
    phase = worker.key + "-open-link";
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    worker.page = await context.newPage();
    const response = await worker.page.goto(worker.url, { waitUntil: "domcontentloaded", timeout: 15_000 });
    requireCondition(response?.ok());
    await assertScoped(worker.page, worker, "open");
  }

  for (const worker of workers) {
    phase = worker.key + "-reload-link";
    const response = await worker.page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
    requireCondition(response?.ok());
    await assertScoped(worker.page, worker, "reload");
  }

  for (const worker of workers) {
    const page = worker.page;
    const menu = page.getByTestId("agents-filter-menu");
    const options = { timeout: assertionTimeout };
    phase = worker.key + "-switch-all";
    await menu.selectOption("all", options);
    await expect(menu).toHaveValue("all", options);
    for (const peer of workers) await expect(item(page, peer)).toBeVisible(options);
    await expect(sidebar(page).locator("[data-artifact-item]")).toHaveCount(2, options);

    phase = worker.key + "-switch-back";
    await menu.selectOption(worker.sessionId, options);
    await assertScoped(page, worker, "switch-back");
  }
} catch {
  failedAt = phase;
} finally {
  await cleanup();
}

process.stdout.write("v" + version + (failedAt ? " FAIL " + failedAt : " PASS") + "\n");
process.exitCode = failedAt ? 1 : 0;
