import fs from "node:fs/promises";
import path from "node:path";
import { AttentionDaemon } from "./attention-walkthrough-harness.js";
import { expect, test } from "./test.js";

/** CI-only synthetic README capture. Run against the normal built Companion;
 * opt in with an absolute LANDING_CAPTURE_PNG. No product DOM/CSS changes. */
test("landing decision hero: choose how to roll out autosave", async ({ browser }, info) => {
  const output = process.env.LANDING_CAPTURE_PNG;
  test.skip(!output, "Set LANDING_CAPTURE_PNG to opt into the decision hero capture.");
  test.setTimeout(90_000);
  if (!output || !path.isAbsolute(output) || path.extname(output).toLowerCase() !== ".png") {
    throw new Error("LANDING_CAPTURE_PNG must name an absolute PNG path.");
  }

  // Existing helper owns a fresh project, isolated HOME, bounded readiness,
  // diagnostic process, and teardown that proves process exit/port release.
  const daemon = await AttentionDaemon.create(info);
  let context: Awaited<ReturnType<typeof browser.newContext>> | undefined;
  const session = "synthetic-autosave-review";
  const artifactId = "synthetic-autosave-decision";
  const decisionId = "synthetic-autosave-rollout";
  const title = "How should we roll out autosave?";
  const contextSentence = "Autosave protects drafts, but a regression could interrupt every workspace.";
  const options = [
    { id: "pilot", title: "Pilot first", description: "Start with a small group, then expand after recovery checks.",
      pros: ["Catch recovery issues with fewer teams affected."], cons: ["Other teams wait for the rollout."],
      effort: "medium", risk: "low", recommendation: true },
    { id: "all", title: "All workspaces", description: "Enable autosave for everyone in one release.",
      pros: ["Protect everyone's drafts sooner."], cons: ["Any regression reaches every team."],
      effort: "low", risk: "medium", recommendation: false },
  ];

  try {
    await daemon.post(session, "register", { title: "Autosave rollout", project: "Harbor · synthetic product review" });
    // Same artifact + DecisionRecord API seam as review-loop.e2e.ts; the
    // recommendation is a proposal, while both native choices remain enabled.
    await daemon.post(session, "artifacts", { id: artifactId, type: "decision", title,
      content: { title, context: contextSentence, decisionId, stakes: "medium", options } });
    await daemon.post(session, "decisions", { decisionId, artifactId, context: contextSentence, stakes: "medium", options });
    context = await browser.newContext({ viewport: { width: 1100, height: 800 }, deviceScaleFactor: 2, colorScheme: "dark" });
    await context.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) await route.continue();
      else await route.abort("blockedbyclient");
    });
    const page = await context.newPage();
    await page.goto(`${daemon.baseURL}/?session=${session}`);
    const pane = page.locator(`[data-dp-pane][data-artifact-id="${artifactId}"]:not([inert])`);
    await expect(pane).toBeVisible();
    const collapse = page.getByTitle("Collapse sidebar", { exact: true });
    if (await collapse.isVisible()) await collapse.click();
    const bootstrap = page.getByRole("button", { name: "Dismiss bootstrap message", exact: true });
    if (await bootstrap.isVisible()) await bootstrap.click();
    const notifications = page.getByRole("button", { name: "Dismiss", exact: true });
    for (let count = 0; count < 8 && await notifications.count(); count++) await notifications.first().click();
    await expect(notifications).toHaveCount(0);

    const card = pane.getByText("Let's think this through", { exact: true }).locator("..").locator("..");
    const heading = card.getByRole("heading", { name: title, exact: true });
    await expect(heading).toBeVisible();
    await expect(card.getByText(contextSentence, { exact: true })).toBeVisible();
    await expect(card.getByTitle("Agent recommends this option", { exact: true })).toHaveText(/Recommended/);
    const choices = options.map((option) => card.getByRole("button", { name: `Select ${option.title}`, exact: true }));
    for (const [index, choice] of choices.entries()) {
      await expect(choice).toBeEnabled();
      await expect(choice).toHaveText("Select");
      for (const text of [options[index]!.title, options[index]!.description, ...options[index]!.pros, ...options[index]!.cons]) {
        await expect(card.getByText(text, { exact: true })).toBeVisible();
      }
    }
    for (const metric of ["medium", "low", "low risk", "medium risk"]) {
      await expect(card.getByText(metric, { exact: true })).toBeVisible();
    }
    await expect(card.getByText("medium stakes", { exact: true })).toBeVisible();
    await pane.evaluate((element) => { element.scrollTop = 0; });
    await page.evaluate(async () => { await document.fonts.ready; });
    await page.mouse.move(4, 4);
    // Prove the real heading, full context and both actions stay above fold;
    // crop to the complete native decision card, including its effort/risk.
    const claimed = [heading, card.getByText(contextSentence, { exact: true }), ...choices];
    for (const locator of claimed) await expect(locator).toBeInViewport({ ratio: 1 });
    const box = await card.boundingBox();
    expect(box).not.toBeNull();
    const viewport = page.viewportSize()!;
    const x = Math.max(0, Math.floor(box!.x) - 8);
    const y = Math.max(0, Math.floor(box!.y) - 8);
    const right = Math.min(viewport.width, Math.ceil(box!.x + box!.width) + 8);
    const bottom = Math.min(viewport.height, Math.ceil(box!.y + box!.height) + 8);
    const clip = { x, y, width: right - x, height: bottom - y };
    expect(box!.x + box!.width).toBeLessThanOrEqual(right);
    expect(box!.y + box!.height).toBeLessThanOrEqual(bottom);
    for (const locator of claimed) {
      const bounds = await locator.boundingBox();
      expect(bounds).not.toBeNull();
      expect(bounds!.x).toBeGreaterThanOrEqual(x);
      expect(bounds!.y).toBeGreaterThanOrEqual(y);
      expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(right);
      expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(bottom);
    }
    expect((await daemon.artifacts(session)).find((artifact) => artifact.id === artifactId)?.status).toBe("draft");
    await fs.mkdir(path.dirname(output), { recursive: true });
    await page.screenshot({ path: output, clip, animations: "disabled" });
  } finally {
    try { await context?.close(); }
    finally { await daemon.close(info); }
  }
});
