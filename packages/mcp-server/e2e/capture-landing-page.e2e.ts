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
  const project = path.join(root, "autosave-rollout");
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
    :root{color-scheme:light}*{box-sizing:border-box}
    body{margin:0;background:#f5f3ee;color:#202231;font:17px/1.42 system-ui,sans-serif}
    main{max-width:680px;margin:auto;padding:26px 28px 30px}
    h1{font-size:clamp(27px,5vw,37px);line-height:1.05;letter-spacing:-.045em;margin:0 0 12px}
    p{margin:0;color:#45495a}h2{font-size:20px;line-height:1.14;letter-spacing:-.025em;margin:0 0 6px}
    .pilot{margin:21px 0 17px;padding:16px 18px;border-left:4px solid #53469d;background:#eae6f8;border-radius:5px 10px 10px 5px}
    .pilot h2{color:#39267f}.recovery{padding-top:14px;border-top:1px solid #c4c0ce}
    </style></head><body><main><h1>Autosave rollout plan</h1>
    <p>Release in stages. Prove drafts recover after an interruption before expanding.</p>
    <section class="pilot"><h2>Pilot first</h2><p>Enable autosave for five workspaces.</p></section>
    <section class="recovery"><h2 id="recovery">Recovery check</h2>
    <p>${revised ? "Restart the editor during a save. Expand only after every pilot draft recovers." : "Check draft recovery during the pilot."}</p>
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
    const file = path.join(project, "autosave-rollout.html");
    await fs.writeFile(file, html(false));
    const first = await cli("present", "page", "--session-id", sessionId, "--request-id", randomUUID(),
      "--file", file, "--title", "Autosave rollout plan");
    await fs.writeFile(file, html(true));
    const reason = "Make the expansion check explicit.";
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
    const heading = frame.getByRole("heading", { name: "Recovery check", exact: true });
    await heading.click();
    const composer = pane.getByTestId("page-anchor-composer");
    await expect(composer).toHaveAttribute("data-placement", "rail");
    const question = "What would stop the rollout?";
    const answer = "Any lost draft during a restart pauses expansion.";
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
    const proofPath = process.env.EXPANDED_REVIEW_PROOF;
    if (proofPath) {
      if (!path.isAbsolute(proofPath) || path.extname(proofPath).toLowerCase() !== ".json") {
        throw new Error("EXPANDED_REVIEW_PROOF must be an absolute JSON path.");
      }
      const proofViewport = { width: 1280, height: 800 };
      await page.setViewportSize(proofViewport);
      await pane.evaluate((element) => { element.scrollTop = 0; });
      const area = pane.getByTestId("page-review-area");
      const iframe = area.locator("iframe");
      const originalFrame = await iframe.elementHandle();
      const originalDoc = await iframe.getAttribute("data-dp-doc");
      expect(originalDoc).toBeTruthy();
      const next = pane.getByRole("button", { name: "Next highlight", exact: true });
      const centerReceivesClick = () => next.evaluate((button) => {
        const rect = button.getBoundingClientRect();
        const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
        return !!hit && button.contains(hit);
      });
      await expect(pane.getByTestId("page-revise-reason")).toBeInViewport();
      await expect(next).toBeEnabled();
      const nextUnobstructedBefore = await centerReceivesClick();
      expect(nextUnobstructedBefore).toBe(true);
      await area.getByRole("button", { name: /^Expand$/ }).click();
      await expect(area).toHaveAttribute("data-expanded", "true");
      await expect(area).toBeInViewport();
      const nextInsideExpanded = await area.getByRole("button", { name: "Next highlight" }).count() === 1;
      const nextUnobstructedExpanded = await next.count() === 1 && await centerReceivesClick();
      let nextOperableExpanded = false;
      if (nextInsideExpanded && nextUnobstructedExpanded && await next.isEnabled()) {
        await next.click();
        await expect(pane.getByTestId("page-changes-count")).toContainText("(at 1)");
        nextOperableExpanded = true;
      }
      await area.getByRole("button", { name: /^Collapse$/ }).click();
      await expect(area).toHaveAttribute("data-expanded", "false");
      const sameFrame = await iframe.evaluate((current, original) => current === original, originalFrame);
      const sameDocument = await iframe.getAttribute("data-dp-doc") === originalDoc;
      await expect(composer.getByText(question, { exact: true }).and(page.locator(":not(textarea)"))).toBeVisible();
      await expect(composer.getByText(answer, { exact: true })).toBeVisible();
      expect(sameFrame && sameDocument).toBe(true);
      await fs.mkdir(path.dirname(proofPath), { recursive: true });
      await fs.writeFile(proofPath, JSON.stringify({ viewport: proofViewport, nextUnobstructedBefore, nextInsideExpanded,
        nextUnobstructedExpanded, nextOperableExpanded, sameFrame, sameDocument, threadPreserved: true }, null, 2));
    }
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
