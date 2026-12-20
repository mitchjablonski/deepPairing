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

test("the page stays where it is while the section name changes", async ({ page }, info) => {
  test.setTimeout(90_000);
  const daemon = await AttentionDaemon.create(info);
  const session = "page-steady";
  const names = ["Risks", "What happens when the cache fails", "Next", "Monitoring and alerting after launch"];
  const html = "<h1>Cache plan</h1>" + names.map((n, i) => section(`s${i}`, n)).join("");
  try {
    await daemon.post(session, "register", { title: "Steady page" });
    await daemon.post(session, "artifacts", { id: "steady", type: "page", title: "Cache plan", content: { title: "Cache plan", html } });
    const target = { htmlAnchor: { kind: "element", locator: "#s0", quote: names[0], version: 1 } };
    await daemon.post(session, "comments", { id: "c1", artifactId: "steady", author: "human", content: "Is this still true?", target });
    const pane = page.locator('[data-dp-pane][data-artifact-id="steady"]:not([inert])');
    for (const width of [1280, 1366, 1440, 1536]) {
      await page.setViewportSize({ width, height: 850 });
      await page.goto(`${daemon.baseURL}/?session=${session}`);
      await expect(pane.getByTestId("page-annotation")).toHaveCount(1, { timeout: 15_000 });
      const tops: number[] = [];
      for (const [i, name] of names.entries()) {
        await pane.frameLocator("iframe").locator(`#s${i}`).evaluate((el) => window.scrollTo(0, (el as HTMLElement).offsetTop + 10));
        await expect(pane.getByTestId("page-outline-here")).toHaveText(`${i + 2}/5 ${name}`);
        tops.push(Math.round((await pane.locator("iframe").boundingBox())!.y));
      }
      // A wrapped name would move it by a whole line; 1px is rounding while the page settles.
      expect(Math.max(...tops) - Math.min(...tops), `frame tops at ${width}: ${tops.join(", ")}`).toBeLessThanOrEqual(1);
    }
  } finally {
    await daemon.close(info);
  }
});

test("back to the list returns to the clicked row when a composer was open", async ({ page }, info) => {
  test.setTimeout(90_000);
  const daemon = await AttentionDaemon.create(info);
  const session = "page-row";
  const ids = [...Array(8).keys()];
  const html = '<h1>Plan</h1><p id="ttl" data-dp-question>Is sixty seconds right?</p>' + ids.map((i) => section(`s${i}`, `Section ${i}`)).join("");
  try {
    await daemon.post(session, "register", { title: "Row stays" });
    await daemon.post(session, "artifacts", { id: "rows", type: "page", title: "Plan", content: { title: "Plan", html } });
    for (const i of ids) {
      const target = { htmlAnchor: { kind: "element", locator: `#s${i}`, quote: `Section ${i}`, version: 1 } };
      await daemon.post(session, "comments", { id: `c${i}`, artifactId: "rows", author: "human", content: `Comment ${i} `.repeat(6), target });
    }
    const pane = page.locator('[data-dp-pane][data-artifact-id="rows"]:not([inert])');
    const row = pane.getByTestId("page-annotation").nth(2);
    const top = () => row.evaluate((el) => el.getBoundingClientRect().top);
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 850 });
      await page.goto(`${daemon.baseURL}/?session=${session}`);
      await expect(pane.getByTestId("page-annotation")).toHaveCount(8, { timeout: 15_000 });
      await pane.getByRole("button", { name: /^Reply to: Is sixty/ }).click();
      await expect(pane.getByTestId("page-anchor-composer")).toBeVisible();
      await row.evaluate((el) => el.scrollIntoView({ block: "center" }));
      await page.waitForTimeout(300);
      await row.evaluate((el) => (el as HTMLElement).click());
      await expect(pane.getByTestId("page-anchor-composer")).toHaveCount(0);
      await expect(pane.getByTestId("page-stepper-list")).toBeVisible();
      const clicked = await top();
      await page.keyboard.press("]");
      await page.waitForTimeout(300);
      await pane.getByTestId("page-stepper-list").click();
      await expect.poll(async () => Math.abs((await top()) - clicked), { message: `row drift at ${width}` }).toBeLessThanOrEqual(2);
    }
  } finally {
    await daemon.close(info);
  }
});

test("the header stays inside a phone screen and nothing shows under the action bar", async ({ page }, info) => {
  test.setTimeout(90_000);
  const daemon = await AttentionDaemon.create(info);
  const session = "page-edges";
  try {
    await daemon.post(session, "register", { title: "Edges" });
    await daemon.post(session, "artifacts", { id: "edges", type: "page", title: "Orientation page for the cache", content: { title: "Orientation page for the cache", html: HTML } });
    const pane = page.locator('[data-dp-pane][data-artifact-id="edges"]:not([inert])');
    const header = pane.getByTestId("artifact-header");
    for (const width of [390, 1440]) {
      await page.setViewportSize({ width, height: 850 });
      await page.goto(`${daemon.baseURL}/?session=${session}`);
      await expect(pane.locator("iframe")).toBeVisible({ timeout: 15_000 });
      const status = header.getByText(/awaiting review/);
      expect((await status.boundingBox())!.height, `status lines at ${width}`).toBeLessThan(30);
      const right = await header.evaluate((el) => Math.max(...[...el.querySelectorAll("*")].map((c) => c.getBoundingClientRect().right)));
      const edge = await pane.evaluate((el) => el.getBoundingClientRect().left + el.clientWidth);
      expect(right, `header edge at ${width}`).toBeLessThanOrEqual(edge);
      // Scrolled part way, every point from the bar down to the pane's edge is the bar.
      await pane.evaluate((el) => (el.scrollTop = 120));
      const seen = await pane.evaluate((el) => {
        const bar = el.querySelector("[data-dp-sticky-chrome]")!;
        const b = bar.getBoundingClientRect();
        const end = el.getBoundingClientRect().bottom;
        const out: string[] = [];
        for (let y = b.bottom + 1; y < end - 1; y += 2) {
          const hit = document.elementFromPoint(b.left + b.width / 2, y);
          if (!hit || !bar.contains(hit)) out.push(`${Math.round(y - b.bottom)}px below: ${hit?.tagName}`);
        }
        return out;
      });
      expect(seen, `under the bar at ${width}`).toEqual([]);
    }
  } finally {
    await daemon.close(info);
  }
});

test("Reply on a question opens its composer on screen", async ({ page }, info) => {
  test.setTimeout(90_000);
  const daemon = await AttentionDaemon.create(info);
  const session = "page-reply";
  const html = "<h1>Plan</h1>" + [...Array(25).keys()].map((i) => `<p id="q${i}" data-dp-question>Question ${i}: right?</p><p>${"Text ".repeat(200)}</p>`).join("");
  try {
    await daemon.post(session, "register", { title: "Reply in view" });
    await daemon.post(session, "artifacts", { id: "reply", type: "page", title: "Plan", content: { title: "Plan", html } });
    const pane = page.locator('[data-dp-pane][data-artifact-id="reply"]:not([inert])');
    const composer = pane.getByTestId("page-anchor-composer");
    for (const width of [1280, 900, 390]) {
      await page.setViewportSize({ width, height: 850 });
      await page.goto(`${daemon.baseURL}/?session=${session}`);
      // Twice: a second Reply reopens a composer that is already there.
      for (const i of [20, 3]) {
        const reply = pane.getByRole("button", { name: new RegExp(`^Reply to: Question ${i}:`) });
        await expect(reply).toBeVisible({ timeout: 15_000 });
        await reply.focus();
        await page.keyboard.press("Enter");
        await expect(composer.locator("textarea")).toBeFocused();
        const covered = () =>
          composer.evaluate((el) =>
            [el.querySelector("textarea")!, ...el.querySelectorAll("button")]
              .filter((c) => c.getClientRects().length > 0)
              .filter((c) => {
                const r = c.getBoundingClientRect();
                const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
                return !hit || !el.contains(hit);
              })
              .map((c) => c.textContent || c.tagName),
          );
        await expect.poll(covered, { message: `hidden composer controls at ${width}, question ${i}` }).toEqual([]);
      }
    }
  } finally {
    await daemon.close(info);
  }
});
