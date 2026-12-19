import { mkdirSync } from "node:fs";
import { test, expect } from "./test.js";
import { AttentionDaemon } from "./attention-walkthrough-harness.js";

/**
 * The page review layout in a real browser: at an ordinary laptop width the
 * page gets the room, with questions and comments in a column on its right and
 * the outline behind a button; on a narrow window the questions come first and
 * the comments go below.
 */
const SHOTS = process.env.DP_LAYOUT_SHOTS;
const section = (id: string, title: string) =>
  `<h2 id="${id}">${title}</h2>` + `<p>${"Plain text about this part of the plan. ".repeat(14)}</p>`.repeat(4);
const HTML =
  "<h1>Cache plan</h1>" +
  '<p id="ttl" data-dp-question>Is sixty seconds right for the cache?</p>' +
  section("now", "How it works now") + section("options", "Options") + section("rollout", "Rollout");

test("the page has the width, with questions and comments on the right and the outline on a button", async ({ page }, info) => {
  test.setTimeout(90_000);
  const daemon = await AttentionDaemon.create(info);
  const session = "page-layout";
  try {
    await daemon.post(session, "register", { title: "Layout review" });
    await daemon.post(session, "artifacts", { id: "layout-page", type: "page", title: "Cache plan", content: { title: "Cache plan", html: HTML } });
    const target = { htmlAnchor: { kind: "element", locator: "#now", quote: "How it works now", version: 1 } };
    await daemon.post(session, "comments", { id: "c1", artifactId: "layout-page", author: "human", content: "Is this still true?", target });
    await daemon.post(session, "comments", { id: "r1", artifactId: "layout-page", author: "agent", parentCommentId: "c1", content: "Yes, checked today.", target });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${daemon.baseURL}/?session=${session}`);
    const pane = page.locator('[data-dp-pane][data-artifact-id="layout-page"]:not([inert])');
    const asks = pane.getByTestId("page-asks");
    const comments = pane.getByTestId("page-annotations");
    const shot = async (name: string) => {
      if (!SHOTS) return;
      mkdirSync(SHOTS, { recursive: true });
      await page.screenshot({ path: `${SHOTS}/${name}.png` });
    };
    const box = async (l: ReturnType<typeof pane.getByTestId>) => (await l.boundingBox())!;
    const frame = pane.locator("iframe");
    await expect(asks).toBeVisible({ timeout: 15_000 });
    await expect(pane.getByTestId("page-annotation-reply")).toHaveText(/checked today/);
    await expect(pane.getByTestId("page-outline-toggle")).toContainText("Outline");
    await shot("1440");
    let f = await box(frame);
    expect(f.width).toBeGreaterThanOrEqual(800);
    // The whole question is readable, and the toolbar is one row.
    const question = asks.getByText("Is sixty seconds right for the cache?");
    expect(await question.evaluate((el) => el.scrollHeight <= el.clientHeight + 1 && el.getBoundingClientRect().width > 200)).toBe(true);
    const rows = await pane.getByTestId("page-toolbar").locator("button").evaluateAll((els) => new Set(els.map((e) => Math.round(e.getBoundingClientRect().top / 8))).size);
    expect(rows).toBe(1);
    expect((await box(asks)).x).toBeGreaterThanOrEqual(f.x + f.width);
    expect((await box(comments)).x).toBeGreaterThanOrEqual(f.x + f.width);
    expect((await box(comments)).y).toBeGreaterThan((await box(asks)).y);

    // The outline: open, jump, and the button names the new place.
    await pane.getByTestId("page-outline-toggle").click();
    await expect(pane.getByTestId("page-outline")).toBeInViewport({ ratio: 1 });
    await shot("1440-outline");
    await pane.getByRole("button", { name: /^Go to Rollout/ }).focus();
    await page.keyboard.press("Enter");
    await expect(pane.getByTestId("page-outline-toggle")).toBeFocused();
    await expect(pane.getByTestId("page-outline")).toHaveCount(0);
    await expect(pane.getByTestId("page-outline-here")).toHaveText("4/4 Rollout");
    await expect(pane.frameLocator("iframe").locator("#rollout")).toBeInViewport();
    // A click inside the page closes it too.
    await pane.getByTestId("page-outline-toggle").click();
    await pane.frameLocator("iframe").locator("p").last().click({ position: { x: 600, y: 5 } });
    await expect(pane.getByTestId("page-outline")).toHaveCount(0);
    await pane.getByTestId("page-anchor-composer").getByRole("button", { name: /Close/ }).first().click();

    const reply = asks.getByRole("button", { name: /^Reply to:/ });
    await reply.focus();
    for (const width of [1280, 1024, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await expect.poll(async () => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
      // The columns settle after the resize, so read them together until they agree.
      await expect(async () => {
        f = await box(frame);
        if ((await pane.getByTestId("page-review-column").getAttribute("data-placement")) === "below") {
          expect((await box(asks)).y).toBeLessThan(f.y);
          expect((await box(comments)).y).toBeGreaterThanOrEqual(f.y + f.height);
        } else {
          expect(f.width).toBeGreaterThanOrEqual(600);
        }
      }).toPass({ timeout: 5000 });
      // The question moved from the column to above the page with the keyboard on it.
      await expect(reply).toBeFocused();
      await shot(String(width));
    }
    await expect(pane.getByTestId("page-review-column")).toHaveAttribute("data-placement", "below");
  } finally {
    await daemon.close(info);
  }
});
