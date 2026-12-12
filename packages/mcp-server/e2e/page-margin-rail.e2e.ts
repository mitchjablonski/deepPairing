import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Page } from "@playwright/test";
import { test, expect } from "./test.js";
import { AttentionDaemon } from "./attention-walkthrough-harness.js";

/**
 * #858 stage 2 — the margin rail beside the frame on a wide panel (markers
 * level with their anchors, following the frame's scroll, sharing the one
 * current comment with the list and the stepper), none on a narrow desktop
 * or a phone (the stepper only).
 *
 * DP_CAPTURE_858=1 also writes the PR screenshots to docs/screenshots/858-rail/.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const SHOTS = resolve(HERE, "../../../docs/screenshots/858-rail");
const capture = process.env.DP_CAPTURE_858 === "1";

const PARAS = Array.from({ length: 16 }, (_, i) => `Paragraph ${i + 1}: ${"Cache entries expire on a timer, and readers may see stale data until then. ".repeat(2)}`);
const HTML = `${PARAS.map((p, i) => `<p id="p${i + 1}">${p}</p>`).join("")}`;
const COMMENTED = [2, 6, 9, 14];

async function seed(daemon: AttentionDaemon, session: string) {
  await daemon.post(session, "register", { title: "Margin rail review" });
  await daemon.post(session, "artifacts", { id: "rail-page", type: "page", title: "Cache notes", content: { title: "Cache notes", html: HTML } });
  for (const [k, n] of COMMENTED.entries()) {
    await daemon.post(session, "comments", {
      id: `c${k + 1}`, artifactId: "rail-page", author: "human",
      content: k === 1
        ? `Comment 2 on paragraph ${n}. ${"This one is long, to check the list clamps it to three lines. ".repeat(12)}`
        : `Comment ${k + 1} on paragraph ${n}: is this still true after the TTL change?`,
      target: { htmlAnchor: { kind: "element", locator: `#p${n}`, quote: PARAS[n - 1]!.slice(0, 40), version: 1 } },
    });
  }
  // A comment whose spot is not on this page: the rail's footer.
  await daemon.post(session, "comments", {
    id: "c5", artifactId: "rail-page", author: "human", content: "Comment 5: the old intro said something else.",
    target: { htmlAnchor: { kind: "element", locator: "#gone", quote: "An intro paragraph that was removed", version: 1 } },
  });
}

async function open(page: Page, daemon: AttentionDaemon, session: string) {
  await page.goto(`${daemon.baseURL}/?session=${session}`);
  const pane = page.locator('[data-dp-pane][data-artifact-id="rail-page"]:not([inert])');
  await expect(pane.getByTestId("page-queue-filter-all")).toBeVisible({ timeout: 15_000 });
  await pane.getByTestId("page-queue-filter-all").click();
  await expect(pane.getByTestId("page-annotation")).toHaveCount(5);
  return pane;
}

test("#858 rail: wide desktop shows markers level with their anchors, following the frame's scroll", async ({ page }, info) => {
  test.setTimeout(90_000);
  const daemon = await AttentionDaemon.create(info);
  try {
    await seed(daemon, "rail-wide");
    await page.setViewportSize({ width: 1920, height: 1080 });
    const pane = await open(page, daemon, "rail-wide");
    await expect(pane.getByTestId("page-review-grid")).toHaveAttribute("data-margin-rail", "on");
    const rail = pane.getByTestId("page-margin-rail");
    const marker = (id: string) => rail.locator(`[data-testid="page-margin-marker"][data-comment-id="${id}"]`);
    const frame = pane.frameLocator("iframe");
    // Comment 1 (paragraph 2) sits level with its paragraph.
    await expect(marker("c1")).toBeVisible();
    const level = async (id: string, para: number) => {
      const a = (await frame.locator(`#p${para}`).boundingBox())!;
      const m = (await marker(id).boundingBox())!;
      return Math.abs(m.y - a.y);
    };
    await expect.poll(() => level("c1", 2)).toBeLessThanOrEqual(6);
    if (capture) {
      mkdirSync(SHOTS, { recursive: true });
      await page.screenshot({ path: `${SHOTS}/desktop-wide-top.png` });
    }
    // The footer lists the comment whose spot is gone.
    await expect(pane.getByTestId("page-margin-missing")).toContainText("Not on this version (1)");
    // Scroll the page inside the frame: the markers follow.
    await frame.locator("#p8").hover();
    await page.mouse.wheel(0, 400);
    await expect.poll(() => level("c3", 9), { timeout: 5000 }).toBeLessThanOrEqual(6);
    // Pick a marker: the list row and the rail share the current comment.
    await marker("c3").getByRole("button", { name: /^Comment 3/ }).click();
    await expect(marker("c3")).toHaveAttribute("data-active", "true");
    await expect(pane.locator('[data-testid="page-annotation"][data-comment-id="c3"]')).toHaveAttribute("aria-current", "true");
    // ] moves the rail's highlight (and opens the stepper on the next one).
    await page.keyboard.press("]");
    await expect(pane.getByTestId("page-stepper-position")).toHaveText("Comment 4 of 5");
    await expect(marker("c4")).toHaveAttribute("data-active", "true");
    // The long comment is clamped to three lines in the list.
    const text = pane.locator('[data-testid="page-annotation"][data-comment-id="c2"] [data-testid="page-annotation-text"]');
    const lh = await text.evaluate((el) => parseFloat(getComputedStyle(el).lineHeight) || 16);
    expect((await text.boundingBox())!.height).toBeLessThanOrEqual(lh * 3 + 2);
    if (capture) {
      mkdirSync(SHOTS, { recursive: true });
      await page.screenshot({ path: `${SHOTS}/desktop-wide.png` });
    }
  } finally {
    await daemon.close(info);
  }
});

test("#858 rail: a narrow desktop has no rail; the stepper does the navigating", async ({ page }, info) => {
  test.setTimeout(90_000);
  const daemon = await AttentionDaemon.create(info);
  try {
    await seed(daemon, "rail-narrow");
    await page.setViewportSize({ width: 1024, height: 768 });
    const pane = await open(page, daemon, "rail-narrow");
    await expect(pane.getByTestId("page-review-grid")).toHaveAttribute("data-margin-rail", "off");
    await expect(pane.getByTestId("page-margin-rail")).toHaveCount(0);
    await page.keyboard.press("]");
    await expect(pane.getByTestId("page-stepper-position")).toHaveText("Comment 1 of 5");
    if (capture) {
      mkdirSync(SHOTS, { recursive: true });
      await page.screenshot({ path: `${SHOTS}/desktop-narrow.png` });
    }
  } finally {
    await daemon.close(info);
  }
});

test("#858 rail: a phone has no rail; the stepper is the bottom bar", async ({ page }, info) => {
  test.setTimeout(90_000);
  const daemon = await AttentionDaemon.create(info);
  try {
    await seed(daemon, "rail-phone");
    await page.setViewportSize({ width: 390, height: 844 });
    const pane = await open(page, daemon, "rail-phone");
    await expect(pane.getByTestId("page-margin-rail")).toHaveCount(0);
    const row = pane.getByTestId("page-annotation").first();
    await row.evaluate((el) => el.scrollIntoView({ block: "center" }));
    await row.click();
    await expect(pane.getByTestId("page-comment-stepper")).toBeVisible();
    // Paragraph 2 is near the top of the page: with the frame half scrolled
    // away it can't reach the part you can see, so Show on page is offered.
    const show = pane.getByTestId("page-stepper-show");
    await expect(show).toBeVisible();
    if (capture) {
      mkdirSync(SHOTS, { recursive: true });
      await page.screenshot({ path: `${SHOTS}/phone.png` });
    }
    await show.click();
    await expect(pane.frameLocator("iframe").locator("#p2")).toBeInViewport();
    if (capture) await page.screenshot({ path: `${SHOTS}/phone-show-on-page.png` });
  } finally {
    await daemon.close(info);
  }
});

/** #870 review — no two rail boxes overlap, and each sits inside the frame's band. */
async function railBoxes(pane: ReturnType<Page["locator"]>) {
  const rail = pane.getByTestId("page-margin-rail");
  return rail.evaluate((el) => {
    const band = el.querySelector('[data-testid="page-margin-band"]')!.getBoundingClientRect();
    const boxes = Array.from(
      el.querySelectorAll<HTMLElement>('[data-testid="page-margin-band"] > [data-testid="page-margin-marker"], [data-testid="page-margin-more"]'),
    ).map((m) => {
      const r = m.getBoundingClientRect();
      return { top: r.top - band.top, bottom: r.bottom - band.top };
    });
    return { band: band.height, boxes: boxes.sort((a, b) => a.top - b.top) };
  });
}
function expectNoOverlap(r: { band: number; boxes: { top: number; bottom: number }[] }) {
  for (let i = 1; i < r.boxes.length; i++) expect(r.boxes[i]!.top).toBeGreaterThanOrEqual(r.boxes[i - 1]!.bottom - 0.5);
  for (const b of r.boxes) {
    expect(b.top).toBeGreaterThanOrEqual(-0.5);
    expect(b.bottom).toBeLessThanOrEqual(r.band + 0.5);
  }
}

test("#870 rail: a dense page never overlaps markers (the current one kept, the rest as +n more); a short page has room", async ({ page }, info) => {
  test.setTimeout(120_000);
  const daemon = await AttentionDaemon.create(info);
  try {
    // Dense: 24 one-line items, every one commented.
    const lines = Array.from({ length: 24 }, (_, i) => `Item ${i + 1}: TTL check`);
    await daemon.post("rail-dense", "register", { title: "Dense" });
    await daemon.post("rail-dense", "artifacts", {
      id: "rail-page", type: "page", title: "Dense notes",
      content: { title: "Dense notes", html: lines.map((l, i) => `<p id="d${i + 1}" style="margin:2px 0">${l}</p>`).join("") },
    });
    for (let i = 0; i < 24; i++) {
      await daemon.post("rail-dense", "comments", {
        id: `d${i + 1}`, artifactId: "rail-page", author: "human", content: `Dense comment ${i + 1}: still right?`,
        target: { htmlAnchor: { kind: "element", locator: `#d${i + 1}`, quote: lines[i]!, version: 1 } },
      });
    }
    await page.setViewportSize({ width: 1920, height: 1080 });
    const pane = await openDense(page, daemon, "rail-dense");
    await expect(pane.getByTestId("page-margin-more")).toBeVisible();
    expectNoOverlap(await railBoxes(pane));
    // Pick the last visible marker; it stays placed (expanded) and nothing overlaps.
    const rail = pane.getByTestId("page-margin-rail");
    await rail.getByTestId("page-margin-marker").last().getByRole("button").first().click();
    await expect(rail.locator('[data-testid="page-margin-marker"][data-active="true"]')).toBeVisible();
    expectNoOverlap(await railBoxes(pane));
    if (capture) {
      mkdirSync(SHOTS, { recursive: true });
      await page.screenshot({ path: `${SHOTS}/dense.png` });
    }
    // The hidden group can repack as we step. Escape should give the
    // keyboard back to the same visible group, even after a different
    // comment becomes active. Exercise real layout and browser focus.
    const more = rail.getByTestId("page-margin-more");
    await more.focus();
    await page.keyboard.press("Enter");
    await expect(pane.getByTestId("page-comment-stepper").locator(":focus")).toHaveCount(1);
    await pane.getByTestId("page-stepper-next").press("Enter");
    await page.keyboard.press("Escape");
    await expect(pane.getByTestId("page-comment-stepper")).toHaveCount(0);
    await expect(more).toBeInViewport();
    await expect(more).toBeFocused();

    // "+n more" opens the comment bar on the first of the hidden ones.
    await pane.getByTestId("page-margin-more").click();
    await expect(pane.getByTestId("page-comment-stepper")).toBeVisible();

    // Short: one paragraph, one comment, plenty of room.
    await daemon.post("rail-short", "register", { title: "Short" });
    await daemon.post("rail-short", "artifacts", {
      id: "short-page", type: "page", title: "Short note",
      content: { title: "Short note", html: `<h2 id="h">Summary</h2><p id="s1">${PARAS[0]}</p>` },
    });
    await daemon.post("rail-short", "comments", {
      id: "s1", artifactId: "short-page", author: "human", content: "Short page comment: is the TTL right?",
      target: { htmlAnchor: { kind: "element", locator: "#s1", quote: PARAS[0]!.slice(0, 40), version: 1 } },
    });
    await page.goto(`${daemon.baseURL}/?session=rail-short`);
    const short = page.locator('[data-dp-pane][data-artifact-id="short-page"]:not([inert])');
    await expect(short.getByTestId("page-annotation")).toHaveCount(1, { timeout: 15_000 });
    await expect(short.getByTestId("page-margin-marker")).toHaveCount(1);
    await expect(short.getByTestId("page-margin-more")).toHaveCount(0);
    if (capture) await page.screenshot({ path: `${SHOTS}/short.png` });

    // Existing pins stay interactive in the sandbox after writes close.
    // Obsolete is read-only and remains in the selected view. Superseded pages leave it.
    await daemon.post("rail-short", "artifacts/short-page/status", { status: "obsolete" });
    await expect(short.getByTestId("page-pointing-bar")).toHaveCount(0);
    await expect(short.getByTestId("page-annotation")).toBeVisible();
    const badge = short.frameLocator("iframe").locator("dp-annotator-pin dp-annotator-badge");
    await badge.click();
    await expect(short.getByTestId("page-annotation")).toHaveAttribute("aria-current", "true");
    await expect(short.getByTestId("page-anchor-composer")).toHaveCount(0);
  } finally {
    await daemon.close(info);
  }
});

async function openDense(page: Page, daemon: AttentionDaemon, session: string) {
  await page.goto(`${daemon.baseURL}/?session=${session}`);
  const pane = page.locator('[data-dp-pane][data-artifact-id="rail-page"]:not([inert])');
  await expect(pane.getByTestId("page-annotation")).toHaveCount(24, { timeout: 15_000 });
  await expect(pane.getByTestId("page-margin-rail")).toBeVisible();
  await expect(pane.getByTestId("page-margin-marker").first()).toBeVisible();
  return pane;
}

test("#870 rail: narrow → wide → narrow → wide at the same height draws the rail at once each time", async ({ page }, info) => {
  test.setTimeout(90_000);
  const daemon = await AttentionDaemon.create(info);
  try {
    await seed(daemon, "rail-resize");
    await page.setViewportSize({ width: 1024, height: 900 });
    const pane = await open(page, daemon, "rail-resize");
    await expect(pane.getByTestId("page-margin-rail")).toHaveCount(0);
    for (let round = 0; round < 2; round++) {
      await page.setViewportSize({ width: 1920, height: 900 });
      await expect(pane.getByTestId("page-review-grid")).toHaveAttribute("data-margin-rail", "on");
      // No scroll, no new report needed: the markers are there.
      await expect(pane.getByTestId("page-margin-marker").first()).toBeVisible({ timeout: 3000 });
      if (capture && round === 1) {
        mkdirSync(SHOTS, { recursive: true });
        await page.screenshot({ path: `${SHOTS}/resize-wide-again.png` });
      }
      await page.setViewportSize({ width: 1024, height: 900 });
      await expect(pane.getByTestId("page-margin-rail")).toHaveCount(0);
      if (capture && round === 0) await page.screenshot({ path: `${SHOTS}/resize-narrow.png` });
    }
  } finally {
    await daemon.close(info);
  }
});

test("#870 rail: an anchor at the frame's top edge is in view, not counted above", async ({ page }, info) => {
  test.setTimeout(90_000);
  const daemon = await AttentionDaemon.create(info);
  try {
    // A long page, so the frame can scroll any paragraph to its top edge.
    const paras = Array.from({ length: 40 }, (_, i) => `Paragraph ${i + 1}: ${PARAS[0]!.replace(/^Paragraph 1: /, "")}`);
    await daemon.post("rail-edge", "register", { title: "Edge anchors" });
    await daemon.post("rail-edge", "artifacts", {
      id: "edge-page", type: "page", title: "Long notes",
      content: { title: "Long notes", html: paras.map((p, i) => `<p id="e${i + 1}">${p}</p>`).join("") },
    });
    for (const [k, n] of [2, 20, 24, 38].entries()) {
      await daemon.post("rail-edge", "comments", {
        id: `e${k + 1}`, artifactId: "edge-page", author: "human", content: `Edge comment ${k + 1} on paragraph ${n}`,
        target: { htmlAnchor: { kind: "element", locator: `#e${n}`, quote: paras[n - 1]!.slice(0, 40), version: 1 } },
      });
    }
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.goto(`${daemon.baseURL}/?session=rail-edge`);
    const pane = page.locator('[data-dp-pane][data-artifact-id="edge-page"]:not([inert])');
    await expect(pane.getByTestId("page-annotation")).toHaveCount(4, { timeout: 15_000 });
    const frame = pane.frameLocator("iframe");
    // Paragraph 20 (comment 2) 2px below the frame's top edge: scroll the
    // frame's own document (not the review around it).
    await frame.locator("#e20").evaluate((el) => {
      const top = el.getBoundingClientRect().top + window.scrollY;
      window.scrollTo(0, top - 2);
    });
    const iframeBox = (await pane.locator("iframe").boundingBox())!;
    await expect.poll(async () => (await frame.locator("#e20").boundingBox())!.y - iframeBox.y).toBeLessThanOrEqual(6);
    const rail = pane.getByTestId("page-margin-rail");
    await expect(rail.locator('[data-testid="page-margin-marker"][data-comment-id="e2"]')).toBeVisible();
    // Only comment 1 is above; comment 2 is in view, its marker clear of the ↑ button.
    await expect(pane.getByTestId("page-margin-above")).toHaveText("↑ 1 above");
    await expect(pane.getByTestId("page-margin-below")).toHaveText("↓ 1 below");
    expectNoOverlap(await railBoxes(pane));
    if (capture) {
      mkdirSync(SHOTS, { recursive: true });
      await page.screenshot({ path: `${SHOTS}/edge-anchor.png` });
    }
  } finally {
    await daemon.close(info);
  }
});

test("#870 rail: light theme; one place to reply — the rail navigates, the general box steps back, its draft kept", async ({ page }, info) => {
  test.setTimeout(90_000);
  const daemon = await AttentionDaemon.create(info);
  try {
    await seed(daemon, "rail-light");
    await page.addInitScript(() => localStorage.setItem("dp-theme", "light"));
    await page.setViewportSize({ width: 1920, height: 1080 });
    const pane = await open(page, daemon, "rail-light");
    const rail = pane.getByTestId("page-margin-rail");
    const m1 = rail.locator('[data-testid="page-margin-marker"][data-comment-id="c1"]');
    await m1.getByRole("button", { name: /^Comment 1/ }).click();
    if (capture) {
      mkdirSync(SHOTS, { recursive: true });
      await page.screenshot({ path: `${SHOTS}/light-marker.png` });
    }
    // Reply / Resolve on the marker opens the bar; the marker goes compact.
    await rail.getByTestId("page-margin-open").click();
    await expect(pane.getByTestId("page-comment-stepper")).toBeVisible();
    await expect(rail.getByTestId("page-margin-open")).toHaveCount(0);
    await expect(rail.getByRole("textbox")).toHaveCount(0);
    // Reply in the bar: the empty general box folds to one line.
    await pane.getByTestId("page-stepper-reply").click();
    await expect(page.getByTestId("message-input-folded")).toBeVisible();
    if (capture) await page.screenshot({ path: `${SHOTS}/light-reply-one-place.png` });
    // Close the reply: the general box is back; type a draft, reply again: the draft stays, muted.
    await page.keyboard.press("Escape");
    const general = page.getByPlaceholder(/Message the agent/);
    await expect(general).toBeVisible();
    await general.fill("a general steer, half written");
    await pane.getByTestId("page-stepper-reply").click();
    await expect(page.getByTestId("message-input-stepped-back")).toBeVisible();
    await expect(general).toHaveValue("a general steer, half written");
    if (capture) await page.screenshot({ path: `${SHOTS}/light-reply-draft-kept.png` });
  } finally {
    await daemon.close(info);
  }
});
