import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Locator, Page } from "@playwright/test";
import { test, expect } from "./test.js";
import { AttentionDaemon } from "./attention-walkthrough-harness.js";

/**
 * #858 stage 1 — clicking a comment row on a page review keeps the list where
 * it is (it used to open the composer above the list and push the row ~300px
 * down), opens the docked stepper, and `]` steps on.
 *
 * DP_CAPTURE_858=1 also writes the PR screenshots to docs/screenshots/858/.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const SHOTS = resolve(HERE, "../../../docs/screenshots/858");
const capture = process.env.DP_CAPTURE_858 === "1";

const PARAS = Array.from({ length: 14 }, (_, i) => `Paragraph ${i + 1}: ${"Cache entries expire on a timer, and readers may see stale data until then. ".repeat(3)}`);
const HTML = `<h1>Cache invalidation</h1>${PARAS.map((p, i) => `<p id="p${i + 1}">${p}</p>`).join("")}`;
const COMMENTED = [2, 5, 8, 11, 13];

async function seed(daemon: AttentionDaemon, session: string) {
  await daemon.post(session, "register", { title: "Comment stepper review" });
  await daemon.post(session, "artifacts", { id: "stepper-page", type: "page", title: "Cache notes", content: { title: "Cache notes", html: HTML } });
  for (const [k, n] of COMMENTED.entries()) {
    await daemon.post(session, "comments", {
      id: `c${k + 1}`, artifactId: "stepper-page", author: "human",
      content: `Comment ${k + 1} on paragraph ${n}: is this still true after the TTL change?`,
      target: { htmlAnchor: { kind: "element", locator: `#p${n}`, quote: PARAS[n - 1]!.slice(0, 40), version: 1 } },
    });
  }
}

const rowY = async (row: Locator) => (await row.boundingBox())!.y;

async function openReview(page: Page, daemon: AttentionDaemon, session: string) {
  await page.goto(`${daemon.baseURL}/?session=${session}`);
  const pane = page.locator('[data-dp-pane][data-artifact-id="stepper-page"]:not([inert])');
  const rows = pane.getByTestId("page-annotation");
  await expect(rows).toHaveCount(5, { timeout: 15_000 });
  return { pane, rows };
}

test("#858 a comment row click keeps the list in place; ] steps with the stepper (desktop)", async ({ page }, info) => {
  test.setTimeout(90_000);
  const daemon = await AttentionDaemon.create(info);
  const session = "page-stepper-desktop";
  try {
    await seed(daemon, session);
    await page.setViewportSize({ width: 1280, height: 800 });
    const { pane, rows } = await openReview(page, daemon, session);
    // Scroll the review so the list's 4th row sits mid-screen, as when you work down the list.
    const fourth = rows.nth(3);
    await fourth.evaluate((el) => el.scrollIntoView({ block: "center" }));
    await page.waitForTimeout(250);
    const before = await rowY(fourth);
    await fourth.click();
    const stepper = pane.getByTestId("page-comment-stepper");
    await expect(stepper).toBeVisible();
    await expect(pane.getByTestId("page-stepper-position")).toHaveText("Comment 4 of 5");
    await expect(pane.getByTestId("page-anchor-composer")).toHaveCount(0);
    await page.waitForTimeout(400);
    expect(Math.abs((await rowY(fourth)) - before)).toBeLessThanOrEqual(1);
    if (capture) {
      mkdirSync(SHOTS, { recursive: true });
      await page.screenshot({ path: `${SHOTS}/desktop-after-click.png` });
    }

    await page.keyboard.press("]");
    await expect(pane.getByTestId("page-stepper-position")).toHaveText("Comment 5 of 5");
    await expect(rows.nth(4)).toHaveAttribute("aria-current", "true");
    await page.waitForTimeout(400);
    expect(Math.abs((await rowY(fourth)) - before)).toBeLessThanOrEqual(1);

    // Scroll away, then "← List" returns you to the same spot in the list.
    await page.mouse.wheel(0, -2000);
    await page.waitForTimeout(250);
    await pane.getByTestId("page-stepper-list").click();
    await expect(stepper).toHaveCount(0);
    await page.waitForTimeout(250);
    expect(Math.abs((await rowY(fourth)) - before)).toBeLessThanOrEqual(1);

    if (capture) {
      await page.keyboard.press("[");
      await pane.getByTestId("page-frame-box").evaluate((el) => el.scrollIntoView({ block: "start" }));
      await page.waitForTimeout(600);
      await page.screenshot({ path: `${SHOTS}/desktop-stepping.png` });
      await pane.getByTestId("page-stepper-reply").click();
      await pane.getByLabel("Reply to comment 4").fill("Yes: the TTL change only shortens the window.");
      await page.waitForTimeout(500);
      await page.screenshot({ path: `${SHOTS}/desktop-reply.png` });
    }
  } finally {
    await daemon.close(info);
  }
});

test("#858 phone: a row tap doesn't jump the scroller; the stepper is a bottom bar", async ({ page }, info) => {
  test.setTimeout(90_000);
  const daemon = await AttentionDaemon.create(info);
  const session = "page-stepper-phone";
  try {
    await seed(daemon, session);
    await page.setViewportSize({ width: 390, height: 844 });
    const { pane, rows } = await openReview(page, daemon, session);
    const second = rows.nth(1);
    await second.evaluate((el) => el.scrollIntoView({ block: "center" }));
    await page.waitForTimeout(250);
    const before = await rowY(second);
    await second.click();
    const stepper = pane.getByTestId("page-comment-stepper");
    await expect(stepper).toBeVisible();
    await page.waitForTimeout(400);
    expect(Math.abs((await rowY(second)) - before)).toBeLessThanOrEqual(1);
    // Docked to the bottom edge of the review scroller (just above the agent
    // message box, never over it), within thumb reach.
    const { barBottom, scrollerBottom } = await stepper.evaluate((el) => {
      let n = el.parentElement;
      while (n && !/(auto|scroll)/.test(getComputedStyle(n).overflowY)) n = n.parentElement;
      return { barBottom: el.getBoundingClientRect().bottom, scrollerBottom: n ? n.getBoundingClientRect().bottom : innerHeight };
    });
    expect(Math.abs(barBottom - scrollerBottom)).toBeLessThanOrEqual(24);
    expect(scrollerBottom).toBeGreaterThan(844 * 0.75);
    if (capture) {
      mkdirSync(SHOTS, { recursive: true });
      await page.screenshot({ path: `${SHOTS}/phone-after-tap.png` });
      const show = pane.getByTestId("page-stepper-show");
      if (await show.isVisible()) await show.click();
      else await pane.getByTestId("page-frame-box").evaluate((el) => el.scrollIntoView({ block: "start" }));
      await page.waitForTimeout(600);
      await page.screenshot({ path: `${SHOTS}/phone-show-on-page.png` });
    }
  } finally {
    await daemon.close(info);
  }
});

test("#858 expanded review: Show on page → Reply keeps a near-bottom anchor above the dock; ← List returns", async ({ page }, info) => {
  test.setTimeout(90_000);
  const daemon = await AttentionDaemon.create(info);
  const session = "page-stepper-expanded";
  try {
    await seed(daemon, session);
    await page.setViewportSize({ width: 1280, height: 800 });
    const { pane, rows } = await openReview(page, daemon, session);
    await pane.getByTestId("page-expand-toggle").click();
    const area = pane.getByTestId("page-review-area");
    await expect(area).toHaveAttribute("data-expanded", "true");
    // The last comment (paragraph 13 of 14: near the document's end).
    const last = rows.nth(4);
    await last.evaluate((el) => el.scrollIntoView({ block: "center" }));
    await page.waitForTimeout(250);
    const before = await rowY(last);
    await last.click();
    await expect(pane.getByTestId("page-stepper-position")).toHaveText("Comment 5 of 5");
    await page.waitForTimeout(300);
    expect(Math.abs((await rowY(last)) - before)).toBeLessThanOrEqual(1);
    // Expanded is wide enough for the side rail, so the frame is usually on
    // screen already; Show on page is offered only when it isn't.
    const show = pane.getByTestId("page-stepper-show");
    if (await show.isVisible()) await show.click();
    const reply = pane.getByTestId("page-stepper-reply");
    await expect(reply).toBeEnabled({ timeout: 15_000 });
    await reply.click();
    await expect(pane.getByTestId("page-stepper-reply-box")).toBeVisible();
    await page.waitForTimeout(600);
    const anchor = (await pane.frameLocator("iframe").locator("#p13").boundingBox())!;
    const bar = (await pane.getByTestId("page-comment-stepper").boundingBox())!;
    // The anchor's first lines are on screen, above the grown dock.
    expect(anchor.y).toBeGreaterThanOrEqual(0);
    expect(anchor.y + 40).toBeLessThanOrEqual(bar.y);
    if (capture) {
      mkdirSync(SHOTS, { recursive: true });
      await page.screenshot({ path: `${SHOTS}/expanded-reply-near-end.png` });
    }
    await pane.getByTestId("page-stepper-reply-cancel").click();
    await pane.getByTestId("page-stepper-list").click();
    await page.waitForTimeout(250);
    expect(Math.abs((await rowY(last)) - before)).toBeLessThanOrEqual(1);
    await expect(last).toBeFocused();
  } finally {
    await daemon.close(info);
  }
});

test("#858 a long root comment on a short viewport: the dock stays within the scroller, its body scrolls, close stays reachable", async ({ page }, info) => {
  test.setTimeout(90_000);
  const daemon = await AttentionDaemon.create(info);
  const session = "page-stepper-long-root";
  try {
    await daemon.post(session, "register", { title: "Long comment review" });
    await daemon.post(session, "artifacts", { id: "stepper-page", type: "page", title: "Cache notes", content: { title: "Cache notes", html: HTML } });
    await daemon.post(session, "comments", {
      id: "long", artifactId: "stepper-page", author: "human",
      content: Array.from({ length: 60 }, (_, i) => `Line ${i + 1}: this comment is long on purpose, to overflow the dock.`).join("\n"),
      target: { htmlAnchor: { kind: "element", locator: "#p3", quote: PARAS[2]!.slice(0, 40), version: 1 } },
    });
    await page.setViewportSize({ width: 1024, height: 520 });
    await page.goto(`${daemon.baseURL}/?session=${session}`);
    const pane = page.locator('[data-dp-pane][data-artifact-id="stepper-page"]:not([inert])');
    const row = pane.getByTestId("page-annotation");
    await expect(row).toHaveCount(1, { timeout: 15_000 });
    await row.evaluate((el) => el.scrollIntoView({ block: "center" }));
    await row.click();
    await pane.getByTestId("page-stepper-thread-toggle").click();
    const dock = pane.getByTestId("page-comment-stepper");
    await page.waitForTimeout(300);
    const m = await dock.evaluate((el) => {
      let n = el.parentElement;
      while (n && !/(auto|scroll)/.test(getComputedStyle(n).overflowY)) n = n.parentElement;
      const sb = n ? n.getBoundingClientRect() : { top: 0, bottom: innerHeight };
      const d = el.getBoundingClientRect();
      const body = el.querySelector('[data-testid="page-stepper-body"]') as HTMLElement;
      return { dockTop: d.top, dockBottom: d.bottom, sTop: Math.max(sb.top, 0), sBottom: Math.min(sb.bottom, innerHeight), bodyScrolls: body.scrollHeight > body.clientHeight + 1 };
    });
    expect(m.dockTop).toBeGreaterThanOrEqual(m.sTop);
    expect(m.dockBottom).toBeLessThanOrEqual(m.sBottom + 1);
    expect(m.bodyScrolls).toBe(true);
    await expect(pane.getByTestId("page-stepper-close")).toBeInViewport();
    await expect(pane.getByTestId("page-stepper-thread-toggle")).toBeInViewport();
    if (capture) {
      mkdirSync(SHOTS, { recursive: true });
      await page.screenshot({ path: `${SHOTS}/long-root-short-viewport.png` });
    }
    await pane.getByTestId("page-stepper-close").click();
    await expect(dock).toHaveCount(0);
    await expect(row).toBeFocused();
  } finally {
    await daemon.close(info);
  }
});

test("#858 short viewport: a reply box dragged tall stays capped, Send stays reachable", async ({ page }, info) => {
  test.setTimeout(90_000);
  const daemon = await AttentionDaemon.create(info);
  const session = "page-stepper-short-composer";
  try {
    await seed(daemon, session);
    await page.setViewportSize({ width: 1024, height: 480 });
    const { pane, rows } = await openReview(page, daemon, session);
    await rows.nth(0).evaluate((el) => el.scrollIntoView({ block: "center" }));
    await rows.nth(0).click();
    const reply = pane.getByTestId("page-stepper-reply");
    await expect(reply).toBeEnabled({ timeout: 15_000 });
    await reply.click();
    const box = pane.getByLabel("Reply to comment 1");
    await box.fill(Array.from({ length: 40 }, (_, i) => `reply line ${i + 1}`).join("\n"));
    // As if the resize handle were dragged far down.
    await box.evaluate((el) => { (el as HTMLElement).style.height = "2000px"; });
    await page.waitForTimeout(300);
    const m = await pane.getByTestId("page-comment-stepper").evaluate((el) => {
      let n = el.parentElement;
      while (n && !/(auto|scroll)/.test(getComputedStyle(n).overflowY)) n = n.parentElement;
      const sb = n ? n.getBoundingClientRect() : { top: 0, bottom: innerHeight };
      const d = el.getBoundingClientRect();
      return { dockTop: d.top, dockBottom: d.bottom, sTop: Math.max(sb.top, 0), sBottom: Math.min(sb.bottom, innerHeight) };
    });
    expect(m.dockTop).toBeGreaterThanOrEqual(m.sTop);
    expect(m.dockBottom).toBeLessThanOrEqual(m.sBottom + 1);
    const send = pane.getByTestId("page-stepper-reply-send");
    await expect(send).toBeInViewport({ ratio: 1 });
    await expect(pane.getByTestId("page-stepper-reply-cancel")).toBeInViewport({ ratio: 1 });
    await expect(pane.getByTestId("page-stepper-close")).toBeInViewport({ ratio: 1 });
    if (capture) {
      mkdirSync(SHOTS, { recursive: true });
      await page.screenshot({ path: `${SHOTS}/short-viewport-reply.png` });
    }
    await send.click({ trial: true });
  } finally {
    await daemon.close(info);
  }
});
