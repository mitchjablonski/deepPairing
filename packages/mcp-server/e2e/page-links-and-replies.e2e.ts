import { test, expect } from "./test.js";
import { AttentionDaemon } from "./attention-walkthrough-harness.js";

/**
 * In a real browser: a link in a presented page opens in a new tab from one
 * click (the click lands in the sandboxed frame, the companion opens the tab),
 * the frame itself never leaves the page, and the agent's reply to a comment
 * is readable without opening anything.
 */
const HTML =
  '<h1>Cache notes</h1><p id="p1">Entries expire on a timer.</p>' +
  '<p><a id="out" href="https://links.example.com/rfc">The RFC</a> and <a id="local" href="http://localhost:9/admin">a local tool</a></p>';

test("page links open in a new tab, and agent replies show by default", async ({ page, context }, info) => {
  test.setTimeout(90_000);
  await context.route("https://links.example.com/**", (r) => r.fulfill({ contentType: "text/html", body: "<title>RFC</title>RFC" }));
  const daemon = await AttentionDaemon.create(info);
  const session = "page-links";
  try {
    await daemon.post(session, "register", { title: "Links review" });
    await daemon.post(session, "artifacts", { id: "links-page", type: "page", title: "Cache notes", content: { title: "Cache notes", html: HTML } });
    const target = { htmlAnchor: { kind: "element", locator: "#p1", quote: "Entries expire on a timer.", version: 1 } };
    await daemon.post(session, "comments", { id: "asked", artifactId: "links-page", author: "human", content: "How long is the timer?", target });
    await daemon.post(session, "comments", { id: "open", artifactId: "links-page", author: "human", content: "Name the timer.", target });
    await daemon.post(session, "comments", { id: "reply", artifactId: "links-page", author: "agent", parentCommentId: "asked", content: "Sixty seconds by default.", target });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${daemon.baseURL}/?session=${session}`);
    const pane = page.locator('[data-dp-pane][data-artifact-id="links-page"]:not([inert])');
    await expect(pane.getByTestId("page-annotation")).toHaveCount(2, { timeout: 15_000 });
    await expect(pane.getByTestId("page-annotation-reply")).toHaveText(/Sixty seconds by default\./);

    const frame = pane.frameLocator("iframe");
    const popup = context.waitForEvent("page");
    await frame.locator("#out").click();
    const tab = await popup;
    await tab.waitForLoadState();
    expect(tab.url()).toBe("https://links.example.com/rfc");
    expect(await tab.evaluate(() => window.opener)).toBeNull();
    await tab.close();
    await expect(frame.locator("h1")).toHaveText("Cache notes");
    const notice = page.getByTestId("page-link-notice");
    await expect(notice).toHaveAttribute("data-opened", "true");
    await expect(pane.getByTestId("page-anchor-composer")).toHaveCount(0);

    // A local address is shown first, and nothing opens by itself.
    const before = context.pages().length;
    const scrolled = () => pane.evaluate((el) => {
      let n: Element | null = el;
      while (n && !/(auto|scroll)/.test(getComputedStyle(n).overflowY)) n = n.parentElement;
      return n?.scrollTop ?? 0;
    });
    await page.getByRole("button", { name: "Dismiss link" }).click();
    await frame.locator("#local").click();
    await expect(notice).toHaveAttribute("data-opened", "false");
    await expect(page.getByTestId("page-link-host")).toHaveText("localhost:9");
    // In view at an ordinary window size without scrolling to it, and clear of the page itself.
    const top = await scrolled();
    await expect(notice.getByRole("link")).toBeInViewport({ ratio: 1 });
    const box = (await notice.boundingBox())!;
    const pageBox = (await pane.locator("iframe").boundingBox())!;
    expect(box.y + box.height).toBeLessThanOrEqual(pageBox.y);
    expect(await scrolled()).toBe(top);
    // Really clickable: nothing is drawn over it.
    await notice.getByRole("link").click({ trial: true });
    expect(context.pages()).toHaveLength(before);

    // Alt-click still comments on the link.
    await frame.locator("#out").click({ modifiers: ["Alt"] });
    await expect(pane.getByTestId("page-anchor-composer")).toBeVisible();
    expect(context.pages()).toHaveLength(before);
  } finally {
    await daemon.close(info);
  }
});
