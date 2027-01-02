import { test, expect } from "./test.js";
import { AttentionDaemon } from "./attention-walkthrough-harness.js";

/**
 * The review panes and the sidebar scroll; the window never does. Visually
 * hidden labels are absolutely positioned, so a scroller that doesn't contain
 * them lets every label below the fold stretch the document, and the wheel then
 * drags the whole app up over an empty band.
 */
const lines = Array.from({ length: 12 }, (_, i) => ({ kind: "add", content: `const value${i} = ${i};`, newNumber: i + 1 }));
const ARTIFACTS = {
  page: { title: "Inline page", html: "<h1>Inline page</h1><p>Read the archived events.</p>" },
  changeset: {
    summary: "Many files",
    files: Array.from({ length: 14 }, (_, i) => ({
      path: `src/file-${i}.ts`, changeType: "modified", stats: { additions: 12, deletions: 0 },
      hunks: [{ header: "@@ -1,0 +1,12 @@", oldStart: 1, oldLines: 0, newStart: 1, newLines: 12, lines }],
    })),
  },
};

for (const [type, content] of Object.entries(ARTIFACTS)) {
  test(`hidden labels in a ${type} review never make the window scroll`, async ({ page }, info) => {
    const daemon = await AttentionDaemon.create(info);
    const session = `window-${type}`;
    try {
      await daemon.post(session, "register", { title: "Window scroll" });
      await daemon.post(session, "artifacts", { id: "a1", type, title: "Under review", content });
      for (const view of ["", "&view=focus"]) {
        await page.setViewportSize({ width: 1280, height: 600 });
        await page.goto(`${daemon.baseURL}/?session=${session}&artifact=a1${view}`);
        const pane = page.locator('[data-dp-pane][data-artifact-id="a1"]:not([inert])');
        await expect(pane).toBeVisible({ timeout: 15_000 });
        // There is something below the fold, so the check can fail.
        await expect.poll(() => pane.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
        await page.mouse.move(640, 300);
        for (let i = 0; i < 6; i++) await page.mouse.wheel(0, 1_500);
        await expect.poll(() => pane.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
        const overflow = await page.evaluate(() => document.scrollingElement!.scrollHeight - window.innerHeight);
        expect.soft(overflow, `${type}${view}`).toBeLessThanOrEqual(0);
      }
    } finally {
      await daemon.close(info);
    }
  });
}

test("unread labels in a long sidebar never make the window scroll", async ({ page }, info) => {
  const daemon = await AttentionDaemon.create(info);
  const session = "window-sidebar";
  const add = (id: string) => daemon.post(session, "artifacts", { id, type: "page", title: id, content: ARTIFACTS.page });
  try {
    await daemon.post(session, "register", { title: "Window scroll" });
    await add("open");
    await page.setViewportSize({ width: 1280, height: 600 });
    await page.goto(`${daemon.baseURL}/?session=${session}&artifact=open`);
    await expect(page.locator('[data-dp-pane][data-artifact-id="open"]:not([inert])')).toBeVisible({ timeout: 15_000 });
    // Arriving while another review is open is what makes them unread.
    for (let i = 0; i < 30; i++) await add(`late-${i}`);
    const sidebar = page.getByTestId("sidebar-scroll");
    await expect(sidebar.getByText("Unread", { exact: true })).toHaveCount(30);
    await sidebar.hover();
    for (let i = 0; i < 6; i++) await page.mouse.wheel(0, 1_500);
    await expect.poll(() => sidebar.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
    expect(await page.evaluate(() => document.scrollingElement!.scrollHeight - window.innerHeight)).toBeLessThanOrEqual(0);
  } finally {
    await daemon.close(info);
  }
});
