// Hosted #958 packaged plugin witness. Opens the real application using its normal UI.
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const exec = promisify(execFile);
const { DP951_ROOT: root, DP951_PRODUCT: product, PRODUCT_SHA, VSCODE_VERSION, BUNDLE_RUN_ID, BUNDLE_ARTIFACT_ID, BUNDLE_ZIP_SHA } = process.env;
const title = "Synthetic page review";
const proof = {
  product: PRODUCT_SHA,
  bundle: { runId: BUNDLE_RUN_ID, artifactId: BUNDLE_ARTIFACT_ID, zipSha256: BUNDLE_ZIP_SHA },
  node: process.version, checks: {}, layout: {},
};
let phase = "setup";
let app;
let packagedDaemon;
let daemonReady = false;
let browser;
let workspace;
let sessionId;
let origin;
let runCli;

function failureKind(error) {
  const message = error instanceof Error ? error.message : "";
  if (message === "Witness condition not met") return "condition";
  if (message === "Witness timed out" || error?.name === "TimeoutError") return "timeout";
  if (/No usable sandbox|SUID sandbox helper|namespace sandbox|Failed to move to new namespace/i.test(message)) return "electron-sandbox";
  if (/Missing X server|cannot open display|X11.*not available/i.test(message)) return "display";
  if (/error while loading shared libraries/i.test(message)) return "desktop-library";
  if (error?.code === "MODULE_NOT_FOUND") return "missing-module";
  if (error?.code === "ENOENT") return "missing-path";
  if (error?.name === "SyntaxError") return "unexpected-json";
  if (typeof error?.code === "number") return "subprocess-exit";
  return "unexpected-error";
}

function requireCondition(condition) {
  if (!condition) throw new Error("Witness condition not met");
}

async function waitUntil(check, timeout = 30_000) {
  const end = Date.now() + timeout;
  do {
    const value = await check();
    if (value) return value;
    await delay(150);
  } while (Date.now() < end);
  throw new Error("Witness timed out");
}

async function check(label, test) {
  try { proof.checks[label] = !!(await test()); }
  catch (error) {
    proof.checks[label] = false;
    (proof.checkFailures ??= {})[label] = failureKind(error);
  }
}

async function palette(win, command) {
  await win.keyboard.press("F1");
  const input = win.locator(".quick-input-widget input");
  await input.fill(`>${command}`);
  await win.getByRole("option", { name: new RegExp(command) }).first().click();
}

async function findCompanion(win) {
  return waitUntil(async () => {
    for (const frame of win.frames()) {
      if (!frame.url().startsWith("vscode-webview:")) continue;
      const meta = frame.locator('head > meta[name="deeppairing-daemon-origin"]');
      if (await meta.getAttribute("content", { timeout: 400 }).catch(() => null) === origin &&
          await frame.locator("#root").count()) return frame;
    }
    return null;
  });
}

async function getGeometry(review) {
  return review.evaluate((area) => {
    const grid = area.querySelector("[data-review-layout]");
    const column = area.querySelector('[data-testid="page-review-column"]');
    const frame = area.querySelector('[data-testid="page-frame-box"]');
    const note = frame?.querySelector('[role="note"]');
    if (!grid || !column || !frame || !note) return null;
    const box = (el) => el.getBoundingClientRect();
    return {
      layout: grid.getAttribute("data-review-layout"),
      viewportWidth: window.innerWidth,
      reviewWidth: Math.round(box(grid).width),
      frameWidth: Math.round(box(frame).width),
      noteInFrame: box(note).width > 0 && box(note).left >= box(frame).left - 1 &&
        box(note).right <= box(frame).right + 1 && note.scrollWidth <= note.clientWidth + 2,
      columnBelow: box(column).top >= box(frame).bottom - 1,
      columnBeside: box(column).left >= box(frame).right - 1,
    };
  });
}

async function resizeSidebar(win) {
  const measurements = proof.layout.resize = {};
  const width = () => win.evaluate(() => window.innerWidth);
  measurements.workbenchBefore = await width();
  if (measurements.workbenchBefore < 1450) {
    await win.keyboard.press("F11");
    await waitUntil(async () => (await width()) >= 1450, 5_000);
  }
  measurements.workbenchWidth = await width();

  const sidebar = win.locator('[id="workbench.parts.sidebar"]');
  const old = await sidebar.boundingBox();
  requireCondition(old && old.width < 900);
  measurements.sidebarBefore = Math.round(old.width);
  const right = old.x + old.width;
  const middle = old.y + old.height / 2;
  const handle = await win.evaluate(({ right, middle }) => {
    for (const dx of [0, -2, 2, -4, 4]) {
      const x = right + dx;
      const sash = document.elementFromPoint(x, middle)?.closest(".monaco-sash.vertical:not(.disabled)");
      if (sash) return x;
    }
    return null;
  }, { right, middle });
  measurements.sashHit = handle !== null;
  if (handle !== null) {
    await win.mouse.move(handle, middle);
    await win.mouse.down();
    try {
      await win.mouse.move(measurements.workbenchWidth - 100, middle, { steps: 24 });
    } finally {
      await win.mouse.up();
    }
  }
  let current = await sidebar.boundingBox();
  measurements.sidebarAfterDrag = Math.round(current?.width ?? 0);
  if (!current || current.width < 1050) {
    // Fallback uses VS Code's normal keybinding for the focused sidebar.
    for (let count = 0; count < 16 && (current?.width ?? 0) < 1120; count++) {
      await sidebar.getByText("Companion", { exact: true }).first().click();
      const prior = current?.width ?? 0;
      await win.keyboard.press("Control+Alt+Shift+ArrowRight");
      current = await waitUntil(async () => {
        const next = await sidebar.boundingBox();
        return next && next.width > prior ? next : null;
      }, 1_500);
      measurements.sidebarAfterKey = Math.round(current.width);
    }
  }
  requireCondition(current && current.width > old.width + 100);
}

async function registerBrowser(profile) {
  const applications = path.join(process.env.XDG_DATA_HOME, "applications");
  await fs.mkdir(applications, { recursive: true });
  await fs.access("/usr/bin/google-chrome");
  await fs.writeFile(path.join(applications, "dp951-browser.desktop"), [
    "[Desktop Entry]",
    "Type=Application",
    "Name=DeepPairing CI browser",
    `Exec=/usr/bin/google-chrome --user-data-dir=${profile} %u`,
    "MimeType=x-scheme-handler/http;x-scheme-handler/https;",
    "",
  ].join("\n"));
  await fs.writeFile(path.join(process.env.XDG_CONFIG_HOME, "mimeapps.list"), [
    "[Default Applications]",
    "x-scheme-handler/http=dp951-browser.desktop",
    "x-scheme-handler/https=dp951-browser.desktop",
    "",
  ].join("\n"));
}

try {
  requireCondition(process.platform === "linux" && process.getuid() !== 0 && root && product && process.env.DISPLAY);
  requireCondition(/^[a-f0-9]{40}$/.test(PRODUCT_SHA) && /^[a-f0-9]{64}$/.test(BUNDLE_ZIP_SHA) &&
    /^\d+$/.test(BUNDLE_RUN_ID) && /^\d+$/.test(BUNDLE_ARTIFACT_ID));
  const productRequire = createRequire(path.join(product, "packages/mcp-server/package.json"));
  const testRequire = createRequire(productRequire.resolve("@playwright/test"));
  const { _electron, chromium } = testRequire("playwright");
  const driverRequire = createRequire(path.join(root, "driver/package.json"));
  const { downloadAndUnzipVSCode } = driverRequire("@vscode/test-electron");
  const cli = path.join(product, "packages/mcp-server/dist/cli/init.js");
  const extension = path.join(product, "packages/vscode-extension");

  phase = "download-vscode";
  const executablePath = await downloadAndUnzipVSCode({
    version: VSCODE_VERSION, cachePath: path.join(root, "vscode-cache"),
  });
  const read = async (...parts) => JSON.parse(await fs.readFile(path.join(...parts), "utf8"));
  const vscodeApp = path.join(path.dirname(executablePath), "resources/app");
  const codeVersion = await read(vscodeApp, "package.json");
  const codeProduct = await read(vscodeApp, "product.json");
  requireCondition(codeVersion.version === VSCODE_VERSION && /^[a-f0-9]{40}$/.test(codeProduct.commit) &&
    codeProduct.quality === "stable");
  proof.vscode = codeVersion.version;
  proof.vscodeCommit = codeProduct.commit;

  phase = "seed-synthetic-page";
  workspace = path.join(root, "workspace");
  const userData = path.join(root, "user-data");
  const browserProfile = path.join(root, "chrome-profile");
  await fs.mkdir(workspace);
  await fs.mkdir(path.join(userData, "User"), { recursive: true });
  await fs.writeFile(path.join(userData, "User/settings.json"), JSON.stringify({
    "workbench.startupEditor": "none",
    "workbench.sideBar.location": "left",
    "window.newWindowDimensions": "maximized",
    "window.restoreWindows": "none",
    "telemetry.telemetryLevel": "off",
    "update.mode": "none",
    "extensions.autoUpdate": false,
    "extensions.autoCheckUpdates": false,
    "chat.disableAIFeatures": true,
  }));
  await fs.writeFile(path.join(userData, "User/keybindings.json"), JSON.stringify([{
    key: "ctrl+alt+shift+right",
    command: "workbench.action.increaseViewSize",
  }]));
  const env = {
    PATH: process.env.PATH, LANG: "en_US.UTF-8", DISPLAY: process.env.DISPLAY,
    HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, XAUTHORITY: process.env.XAUTHORITY,
    XDG_CACHE_HOME: process.env.XDG_CACHE_HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    XDG_DATA_HOME: process.env.XDG_DATA_HOME, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
    DEEPPAIRING_PROJECT_ROOT: workspace, DEEPPAIRING_NO_OPEN: "1", BROWSER: "none",
    DEEPPAIRING_PORT_BASE: "24100", DEEPPAIRING_PORT_SPAN: "1",
  };
  runCli = async (...args) => JSON.parse((await exec(process.execPath, [cli, ...args], {
    cwd: workspace, env, timeout: 30_000, maxBuffer: 64 * 1024,
  })).stdout);
  const fixture = path.join(workspace, "page.html");
  await fs.writeFile(fixture, `<h1>${title}</h1>
<p>A synthetic review fixture.</p>
<button id="example">Example button</button>
<script>document.getElementById("example").onclick = () => { document.getElementById("example").textContent = "Example clicked"; };</script>
<pre class="mermaid">flowchart TD
  Start[Start here] --&gt; Done[Done]</pre>`);
  phase = "start-packaged-daemon";
  const packagedEntry = path.join(root, "claude-plugin/server/daemon.js");
  const fixtureOrigin = "http://localhost:24100";
  let spawnFailed = false;
  packagedDaemon = spawn(process.execPath, [packagedEntry], {
    cwd: workspace,
    env: { ...env, DEEPPAIRING_STANDALONE: "1" },
    stdio: "ignore",
  });
  packagedDaemon.once("error", () => { spawnFailed = true; });
  const ownsDaemon = async () => {
    if (spawnFailed || packagedDaemon.exitCode !== null || packagedDaemon.signalCode !== null) return false;
    try {
      const response = await fetch(`${fixtureOrigin}/api/daemon-info`, {
        redirect: "error", signal: AbortSignal.timeout(1000),
      });
      if (!response.ok) return false;
      const { pid, projectRoot } = await response.json();
      return pid === packagedDaemon.pid && projectRoot === workspace;
    } catch { return false; }
  };
  await waitUntil(ownsDaemon, 15_000);
  daemonReady = true;

  phase = "seed-synthetic-page";
  const opened = await runCli("open");
  requireCondition(typeof opened.sessionId === "string" && opened.sessionId.length > 0);
  sessionId = opened.sessionId;
  const url = new URL(opened.companionUrl);
  requireCondition(url.origin === fixtureOrigin);
  origin = url.origin;
  const presented = await runCli("present", "page", "--session-id", sessionId,
    "--request-id", randomUUID(), "--file", fixture, "--title", title);
  requireCondition(/^art_[a-zA-Z0-9_-]+$/.test(presented.artifactId));

  phase = "launch-vscode";
  const { BROWSER: _noOpen, ...desktopEnv } = env;
  const appEnv = Object.fromEntries(Object.entries(desktopEnv).filter(([, value]) => typeof value === "string"));
  app = await _electron.launch({
    executablePath, chromiumSandbox: true, timeout: 60_000,
    args: [workspace, `--user-data-dir=${userData}`, `--extensions-dir=${path.join(root, "extensions")}`,
      `--extensionDevelopmentPath=${extension}`, "--skip-welcome", "--skip-release-notes",
      "--disable-telemetry", "--new-window"],
    env: appEnv,
  });
  const win = await app.firstWindow({ timeout: 45_000 });
  win.setDefaultTimeout(6_000);
  phase = "open-companion";
  await win.locator(".monaco-workbench").waitFor();
  const trustPrompt = win.getByRole("button", { name: /^Yes, I trust the authors/ });
  // A new profile may ask about this harness-owned directory. Use the normal
  // trust prompt when shown; no workspace-trust setting or flag is changed.
  if (await trustPrompt.waitFor({ timeout: 5_000 }).then(() => true, () => false)) {
    await trustPrompt.click();
  }
  await palette(win, "deepPairing: Open Companion");
  const doc = await findCompanion(win);
  const id = presented.artifactId;
  const target = `${origin}/?session=${encodeURIComponent(sessionId)}&artifact=${encodeURIComponent(id)}`;
  const pane = doc.locator(`[data-dp-pane][data-artifact-id="${id}"]:not([inert])`);
  if (!await pane.isVisible()) await doc.locator(`button[data-artifact-item="${id}"]`).click();
  await pane.waitFor();

  phase = "check-synthetic-page";
  const review = pane.getByTestId("page-review-area");
  const frame = review.getByTestId("page-frame-box").frameLocator("iframe");
  const heading = frame.getByRole("heading", { name: title, exact: true });
  await heading.waitFor({ timeout: 20_000 });
  proof.checks.nativeWebviewPage = true;
  const note = review.getByRole("note").filter({ hasText: "VS Code blocks scripts in this page" });
  await check("banner", async () => {
    await note.waitFor();
    const text = await note.innerText();
    return text.includes("run it") && text.includes("comment on parts of it");
  });
  await check("noRun", async () => (await review.getByRole("button", { name: /run (?:page|prototype)/i }).count()) === 0);
  const browserLink = note.getByRole("link", { name: "Open it in your browser", exact: true });
  await check("browserCompanionHref", async () => {
    return await browserLink.isVisible() && await browserLink.getAttribute("href") === target &&
      await browserLink.getAttribute("target") === "_blank";
  });
  await check("mermaidSvg", async () => {
    const rendered = frame.locator('[data-dp-mermaid="rendered"] svg g.node[id$="-flowchart-Start-0"]');
    await rendered.waitFor({ timeout: 20_000 });
    const renderer = doc.locator('iframe[data-dp-mermaid-renderer]');
    return await renderer.count() === 1 && await renderer.getAttribute("src") === `${origin}/mermaid-renderer.html` &&
      await frame.locator("pre.mermaid, [data-dp-mermaid-note]").count() === 0;
  });
  await check("noElementComment", async () => {
    await heading.click();
    await delay(500);
    return await frame.locator("dp-annotator-layer").count() === 0 &&
      await review.getByTestId("page-anchor-composer").count() === 0;
  });
  await check("verdictVisible", async () => pane.getByRole("button", { name: "Approve", exact: true }).isVisible());
  await check("narrowSidebarLayout", async () => {
    const geometry = await getGeometry(review);
    proof.layout.narrow = geometry;
    return geometry?.layout === "below" && geometry.noteInFrame && geometry.columnBelow;
  });
  await check("wideSidebarLayout", async () => {
    await resizeSidebar(win);
    const geometry = await waitUntil(async () => {
      const observed = await getGeometry(review);
      proof.layout.afterResize = observed;
      return observed?.layout === "rail" ? observed : null;
    }, 8_000);
    proof.layout.wide = geometry;
    return geometry.viewportWidth > proof.layout.narrow?.viewportWidth &&
      geometry.noteInFrame && geometry.columnBeside;
  });
  await check("browserCompanionOpened", async () => {
    requireCondition(await browserLink.getAttribute("href") === target);
    await registerBrowser(browserProfile);
    browser = await chromium.launchPersistentContext(browserProfile, {
      executablePath: "/usr/bin/google-chrome", headless: false, chromiumSandbox: true,
      env: appEnv, timeout: 25_000,
    });
    proof.browserLaunch = true;
    await win.bringToFront();
    await browserLink.click();
    proof.browserClick = true;
    const dialogOpen = win.getByRole("dialog").getByRole("button", { name: "Open", exact: true });
    const opened = await waitUntil(async () => {
      const tab = browser.pages().find((page) => page.url() === target);
      if (!tab && await dialogOpen.isVisible()) await dialogOpen.click();
      return tab;
    }, 15_000);
    proof.browserTargetReached = true;
    const browserPane = opened.locator(`[data-dp-pane][data-artifact-id="${id}"]:not([inert])`);
    const pageFrame = browserPane.getByTestId("page-frame-box").frameLocator("iframe");
    await pageFrame.getByRole("heading", { name: title, exact: true }).waitFor({ timeout: 15_000 });
    proof.browserArtifactRendered = true;
    const browserTitle = await opened.title();
    proof.browserTitleRecognized = browserTitle === "deepPairing — Companion" ||
      browserTitle === "(1) Your turn — deepPairing";
    return proof.browserTitleRecognized;
  });
  proof.checks.packagedDaemonStillServing = await ownsDaemon();
  phase = "complete";
} catch (error) {
  proof.failurePhase = phase;
  proof.failureKind = failureKind(error);
} finally {
  if (browser) {
    try { await browser.close(); }
    catch { proof.failurePhase ??= "close-browser"; }
  }
  if (app) {
    try { await app.close(); }
    catch { proof.failurePhase ??= "close-vscode"; }
  }
  // The public CLI verifies identity and stops the daemon for this owned
  // workspace. Never read daemon credentials or inspect network traffic.
  if (runCli && daemonReady) {
    try {
      const stopped = await runCli("stop", ...(sessionId ? ["--session-id", sessionId] : []));
      requireCondition(stopped.status === "stopped" || stopped.status === "not_running");
    } catch { proof.failurePhase ??= "stop-daemon"; }
  }
  if (packagedDaemon?.pid && packagedDaemon.exitCode === null && packagedDaemon.signalCode === null) {
    try {
      if (!daemonReady || proof.failurePhase === "stop-daemon") packagedDaemon.kill("SIGTERM");
      await waitUntil(() => packagedDaemon.exitCode !== null || packagedDaemon.signalCode !== null, 8_000);
    } catch {
      proof.failurePhase ??= "packaged-daemon-cleanup";
      packagedDaemon.kill("SIGKILL");
    }
  }
  proof.passed = phase === "complete" && !proof.failurePhase && Object.values(proof.checks).every(Boolean);
  await fs.writeFile(path.join(root, "report.json"), JSON.stringify(proof, null, 2) + "\n");
  process.exitCode = proof.passed ? 0 : 1;
}
