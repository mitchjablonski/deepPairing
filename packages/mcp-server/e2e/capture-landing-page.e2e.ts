import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { evictDaemon, probeDaemonIdentity, readDaemonInfo, waitForPortRelease } from "../src/daemon/lifecycle.js";
import { expect, test } from "./test.js";

const exec = promisify(execFile);
const packageRoot = fileURLToPath(new URL("../", import.meta.url));
const capturePath = process.env.LANDING_CAPTURE_PNG;

/** Synthetic, real-product capture; normal E2E runs skip this one-shot flow.
 * Run after the normal build with an absolute LANDING_CAPTURE_PNG on the runner.
 * No product DOM, labels, or rendered styles are altered for the screenshot. */
test("landing capture: revised HTML page, anchored human question and agent reply", async ({ browser }) => {
  test.skip(!capturePath, "Set an absolute LANDING_CAPTURE_PNG to opt into the landing capture.");
  test.setTimeout(120_000);
  if (!capturePath || !path.isAbsolute(capturePath)) throw new Error("LANDING_CAPTURE_PNG must be an absolute PNG path.");
  if (path.extname(capturePath).toLowerCase() !== ".png") throw new Error("LANDING_CAPTURE_PNG must name a PNG file.");

  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "dp-landing-capture-")));
  const home = path.join(root, "home");
  const project = path.join(root, "harbor-onboarding");
  await Promise.all([home, project].map((directory) => fs.mkdir(directory)));
  // Just above the product's wide-rail breakpoint after collapsing its sidebar.
  // Extra viewport height gives native controls room; the final clip removes it.
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 }, deviceScaleFactor: 2, colorScheme: "dark" });
  // The synthetic page has no external dependencies; refuse external requests
  // from the actual companion as well, including font/image/telemetry traffic.
  await context.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) await route.continue();
    else await route.abort("blockedbyclient");
  });
  const page = await context.newPage();
  const manifest = JSON.parse(await fs.readFile(path.join(packageRoot, "package.json"), "utf8")) as { bin: { deeppairing: string } };
  const installed = path.join(root, "installed", "node_modules", "@deeppairing", "mcp-server");
  const entry = path.resolve(process.platform === "win32" ? packageRoot : installed, manifest.bin.deeppairing);
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: home,
    DEEPPAIRING_NO_OPEN: "1", DEEPPAIRING_PROJECT_ROOT: project };
  for (const name of ["NODE_OPTIONS", "CLAUDE_PROJECT_DIR", "CLAUDE_CODE_SESSION_ID", "DEEPPAIRING_PING", "DEEPPAIRING_PING_URL",
    "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"]) delete env[name];
  const cli = async (...args: string[]) => JSON.parse((await exec(process.execPath, [entry, ...args], {
    cwd: project, env, timeout: 25_000,
  })).stdout) as Record<string, string>;

  const html = (revised: boolean) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><style>
    *{box-sizing:border-box}body{margin:0;padding:30px;background:#10212b;color:#e5f1f4;font:15px/1.5 system-ui,sans-serif}
    main{max-width:760px;margin:auto}.eyebrow{color:#7dd8c3;font-size:11px;letter-spacing:.16em;text-transform:uppercase}
    h1{font-size:32px;line-height:1.15;margin:10px 0 12px;letter-spacing:-.035em}p{color:#a9c0cb;margin:8px 0 20px}
    .steps{display:grid;grid-template-columns:repeat(3,1fr);gap:12px;margin:22px 0}.step{border:1px solid #35505b;border-radius:12px;padding:14px}
    .number{color:#7dd8c3;font-size:11px}.step strong{display:block;font-size:14px;margin-top:6px}h2{font-size:19px;margin:20px 0 6px}
    .recovery{border-left:3px solid #7dd8c3;padding-left:16px}.recovery p{font-size:14px;max-width:610px;margin-bottom:4px}
    </style></head><body><main><div class="eyebrow">Harbor · Product preview</div><h1>A calmer first day for your team.</h1>
    <p>Invite your teammates, connect a workspace, and start with one small win.</p>
    <div class="steps"><div class="step"><span class="number">01 / INVITE</span><strong>Bring your team</strong></div>
    <div class="step"><span class="number">02 / CONNECT</span><strong>Choose a workspace</strong></div>
    <div class="step"><span class="number">03 / BEGIN</span><strong>Make your first plan</strong></div></div>
    <section class="recovery"><h2 id="recovery">Recovery stays in your control</h2>
    <p>${revised ? "Pause setup at any step. Your completed steps stay saved, and you can resume when you are ready." : "If setup stops, return later to continue."}</p>
    </section></main></body></html>`;
  try {
    if (process.platform !== "win32") {
      // Same installed-CLI seam as standalone-session.e2e.ts. Pack the existing
      // build offline, then reuse CI's frozen dependencies; never publish/fetch.
      const { stdout } = await exec("npm", ["pack", "--offline", "--ignore-scripts", "--json", "--pack-destination", root], {
        cwd: packageRoot, env, timeout: 20_000,
      });
      const [{ filename }] = JSON.parse(stdout) as [{ filename: string }];
      await fs.mkdir(installed, { recursive: true });
      await exec("tar", ["-xzf", path.join(root, path.basename(filename)), "--strip-components=1", "-C", installed], { timeout: 15_000 });
      await fs.symlink(path.join(packageRoot, "node_modules"), path.join(installed, "node_modules"), "dir");
    }
    const opened = await cli("open");
    const sessionId = opened.sessionId!;
    const file = path.join(project, "onboarding.html");
    await fs.writeFile(file, html(false));
    const first = await cli("present", "page", "--session-id", sessionId, "--request-id", randomUUID(),
      "--file", file, "--title", "Harbor onboarding");
    await fs.writeFile(file, html(true));
    const reason = "Keep completed steps when setup pauses; explain how to resume.";
    const second = await cli("revise-page", "--session-id", sessionId, "--artifact-id", first.artifactId!,
      "--request-id", randomUUID(), "--file", file, "--reason", reason);
    await page.goto(opened.companionUrl!);
    await page.locator(`button[data-artifact-item="${second.artifactId}"]`).click();
    // Use the product's own layout control so the page and review thread fit
    // beside each other, rather than changing CSS for the capture.
    await page.getByTitle("Collapse sidebar", { exact: true }).click();
    const pane = page.locator(`[data-dp-pane][data-artifact-id="${second.artifactId}"]:not([inert])`);
    await expect(pane.getByTestId("page-revise-reason")).toContainText(reason);
    const changes = pane.getByTestId("page-changes-toggle");
    await expect(changes).toContainText("Changes since v1");
    if (await changes.getAttribute("aria-pressed") !== "true") await changes.click();
    const frame = pane.getByTestId("page-artifact").frameLocator("iframe");
    const heading = frame.getByRole("heading", { name: "Recovery stays in your control", exact: true });
    await heading.click();
    const composer = pane.getByTestId("page-anchor-composer");
    await expect(composer).toHaveAttribute("data-placement", "rail");
    const question = "Will teammates lose their progress if they pause setup?";
    const answer = "No. Completed steps stay saved. Teammates can resume from the same step without starting over.";
    await composer.getByLabel("Comment on the selected spot").fill(question);
    await composer.getByRole("button", { name: "Ask", exact: true }).click();
    await expect(composer.getByText(question, { exact: true }).and(page.locator(":not(textarea)"))).toBeVisible();
    const feedback = await cli("read-page-feedback", "--session-id", sessionId, "--artifact-id", second.artifactId!);
    const comments = feedback.comments as unknown as Array<{ id: string; content: string; htmlAnchor?: unknown }>;
    const parent = comments.find((comment) => comment.content === question);
    expect(parent).toMatchObject({ id: expect.any(String), htmlAnchor: expect.any(Object) });
    await cli("reply-comment", "--session-id", sessionId, "--artifact-id", second.artifactId!,
      "--comment-id", parent!.id, "--request-id", randomUUID(), "--answer", answer);
    await heading.click();
    await expect(composer.getByText("Agent", { exact: true })).toBeVisible();
    await expect(composer.getByText(answer, { exact: true })).toBeVisible();
    await expect(composer.getByText(question, { exact: true }).and(page.locator(":not(textarea)"))).toBeVisible();
    await expect(changes).toContainText("Changes since v1: on");
    const bootstrap = page.getByRole("button", { name: "Dismiss bootstrap message", exact: true });
    if (await bootstrap.isVisible()) await bootstrap.click();
    // Dismiss the actual saved/answered notifications with their UI controls.
    const notifications = page.getByRole("button", { name: "Dismiss", exact: true });
    for (let count = 0; count < 8 && await notifications.count(); count++) await notifications.first().click();
    await expect(notifications).toHaveCount(0);
    // Clicking the lower heading and focusing the reply composer can scroll
    // this normal product pane past its revision header. Return to its top:
    // the wide review rail keeps the thread alongside the page there.
    await pane.evaluate((element) => { element.scrollTop = 0; });
    await expect(pane.getByTestId("page-version-changes")).toBeInViewport();
    await expect(composer.getByText(answer, { exact: true })).toBeInViewport();
    await page.evaluate(async () => { await document.fonts.ready; });
    await page.mouse.move(4, 4);
    // Crop only empty surrounding space, using real layout bounds. Keep the
    // entire revision card, authored content, human question and agent answer.
    const keyContent = [pane.getByTestId("page-version-changes"), frame.locator("main"),
      composer.getByText(question, { exact: true }).and(page.locator(":not(textarea)")),
      composer.getByText("Agent", { exact: true }), composer.getByText(answer, { exact: true })];
    const boxes = await Promise.all(keyContent.map(async (locator) => {
      const box = await locator.boundingBox();
      expect(box, "each claimed capture element has real layout bounds").not.toBeNull();
      return box!;
    }));
    const viewport = page.viewportSize()!;
    const left = Math.max(0, Math.floor(Math.min(...boxes.map((box) => box.x)) - 8));
    const top = Math.max(0, Math.floor(Math.min(...boxes.map((box) => box.y)) - 8));
    const right = Math.min(viewport.width, Math.ceil(Math.max(...boxes.map((box) => box.x + box.width)) + 8));
    const bottom = Math.min(viewport.height, Math.ceil(Math.max(...boxes.map((box) => box.y + box.height)) + 12));
    const clip = { x: left, y: top, width: right - left, height: bottom - top };
    for (const box of boxes) {
      expect(box.x).toBeGreaterThanOrEqual(clip.x);
      expect(box.y).toBeGreaterThanOrEqual(clip.y);
      expect(box.x + box.width).toBeLessThanOrEqual(clip.x + clip.width);
      expect(box.y + box.height).toBeLessThanOrEqual(clip.y + clip.height);
    }
    await fs.mkdir(path.dirname(capturePath), { recursive: true });
    await page.screenshot({ path: capturePath, clip, animations: "disabled" });
  } finally {
    await context.close();
    const info = readDaemonInfo(project);
    if (info) {
      const identity = await probeDaemonIdentity(info.port);
      if (identity) {
        expect(identity).toMatchObject({ pid: info.pid, projectRoot: project });
        expect(await evictDaemon(info.port, info.pid)).toBe("evicted");
      }
      await waitForPortRelease(info.port, info.pid, { expectedProjectRoot: project });
    }
    await fs.rm(root, { recursive: true, force: true });
  }
});
