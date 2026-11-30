import { test, expect } from "./test.js";
import { AttentionDaemon } from "./attention-walkthrough-harness.js";

// Headless Chromium exercises touch pointer events and real layout. The Range
// below is synthetic: this does not claim native long-press/selection-handle QA.
test.use({ viewport: { width: 375, height: 812 }, hasTouch: true });

test("a coarse 375px page keeps its selection action tappable and posts the text anchor", async ({ page }, info) => {
  test.setTimeout(90_000);
  const daemon = await AttentionDaemon.create(info);
  const session = "page-touch-browser";
  const artifactId = "touch-page";
  const quote = "Keep the selected words";
  try {
    await daemon.post(session, "register", { title: "Touch page review" });
    await daemon.post(session, "artifacts", {
      id: artifactId, type: "page", title: "Touch page",
      content: {
        title: "Touch page",
        html: '<style>body{margin:16px;font:16px/1.5 system-ui}p{margin:0 0 24px}</style>' +
          '<details id="touch-focus"><summary>Fixture details</summary><p>Open before selecting text.</p></details>' +
          `<p id="touch-copy">${quote} when opening a comment.</p><p>Another reviewable paragraph.</p>`,
      },
    });
    await page.goto(`${daemon.baseURL}/?session=${session}`);
    const pane = page.locator(`[data-dp-pane][data-artifact-id="${artifactId}"]:not([inert])`);
    const artifact = pane.getByTestId("page-artifact");
    const iframe = artifact.locator("iframe");
    const frame = artifact.frameLocator("iframe");
    const paragraph = frame.locator("#touch-copy");
    const composer = artifact.getByTestId("page-anchor-composer");
    await expect(paragraph).toBeVisible({ timeout: 15_000 });
    expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(true);
    expect(await paragraph.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(true);
    await expect(artifact.locator("[data-review-layout]")).toHaveAttribute("data-review-layout", "below");
    const control = artifact.getByTestId("page-kbd-toggle");
    await expect(control).toBeVisible();
    expect((await control.boundingBox())!.height).toBeGreaterThanOrEqual(44);

    // Pointing leaves native summary toggles available before Run. Touch
    // this disclosure to establish touch mode and focus without making a pin.
    await frame.getByText("Fixture details", { exact: true }).tap();
    await expect(frame.locator("#touch-focus")).toHaveJSProperty("open", true);
    await expect(iframe).toBeFocused();
    await expect(composer).toHaveCount(0);
    // Seed the range in the focused sandbox, using actual browser geometry.
    await iframe.scrollIntoViewIfNeeded();
    await paragraph.evaluate((element, selected) => {
      const text = element.firstChild!;
      const range = document.createRange();
      range.setStart(text, 0);
      range.setEnd(text, selected.length);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
    }, quote);
    const action = frame.getByRole("button", { name: "Comment on the selected text", exact: true });
    await expect(action).toBeVisible();
    const geometry = await action.evaluate((button) => {
      const rect = button.getBoundingClientRect();
      const selected = window.getSelection()!.getRangeAt(0).getBoundingClientRect();
      return {
        button: { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height },
        selectionBottom: selected.bottom,
        viewport: { width: innerWidth, height: innerHeight },
        scrollWidth: document.documentElement.scrollWidth,
      };
    });
    expect(geometry.button.width).toBeGreaterThanOrEqual(44);
    expect(geometry.button.height).toBeGreaterThanOrEqual(44);
    expect(geometry.button.left).toBeGreaterThanOrEqual(0);
    expect(geometry.button.right).toBeLessThanOrEqual(geometry.viewport.width);
    expect(geometry.button.top).toBeGreaterThanOrEqual(0);
    expect(geometry.button.bottom).toBeLessThanOrEqual(geometry.viewport.height);
    expect(geometry.button.top).toBeGreaterThanOrEqual(geometry.selectionBottom);
    expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.viewport.width);
    // Frame coordinates alone cannot detect clipping by the outer scrollport.
    const actionBox = (await action.boundingBox())!;
    const frameBox = (await iframe.boundingBox())!;
    expect(actionBox.x).toBeGreaterThanOrEqual(frameBox.x);
    expect(actionBox.x + actionBox.width).toBeLessThanOrEqual(frameBox.x + frameBox.width);
    expect(actionBox.y).toBeGreaterThanOrEqual(Math.max(0, frameBox.y));
    expect(actionBox.y + actionBox.height).toBeLessThanOrEqual(Math.min(812, frameBox.y + frameBox.height));

    await action.tap();
    await expect(composer).toHaveAttribute("data-placement", "below");
    await expect(composer.getByTestId("page-anchor-context").getByText(`“${quote}”`, { exact: true })).toBeVisible();
    const layout = await artifact.evaluate((element) => {
      const frameRect = element.querySelector("iframe")!.getBoundingClientRect();
      const column = element.querySelector('[data-testid="page-review-column"]')!;
      const columnRect = column.getBoundingClientRect();
      return {
        frameBottom: frameRect.bottom, columnTop: columnRect.top,
        columnPlacement: column.getAttribute("data-placement"),
        rootWidth: document.documentElement.clientWidth, rootScrollWidth: document.documentElement.scrollWidth,
        artifactWidth: element.clientWidth, artifactScrollWidth: element.scrollWidth,
      };
    });
    expect(layout.columnPlacement).toBe("below");
    expect(layout.columnTop).toBeGreaterThanOrEqual(layout.frameBottom);
    expect(layout.rootWidth).toBe(375);
    expect(layout.rootScrollWidth).toBeLessThanOrEqual(layout.rootWidth);
    expect(layout.artifactScrollWidth).toBeLessThanOrEqual(layout.artifactWidth);

    const message = "Retain this exact selected passage.";
    await composer.getByLabel("Comment on the selected spot").fill(message);
    const posted = page.waitForResponse((response) =>
      response.request().method() === "POST" && new URL(response.url()).pathname === "/api/comments");
    await composer.getByRole("button", { name: "Send", exact: true }).tap();
    const response = await posted;
    expect(response.status()).toBe(200);
    expect(response.request().postDataJSON()).toMatchObject({
      artifactId, content: message,
      target: { htmlAnchor: { kind: "text", locator: "#touch-copy", quote, version: 1 } },
    });
    await expect(composer.getByText(message, { exact: true }).and(page.locator(":not(textarea)"))).toBeVisible();
    await info.attach("touch-browser-geometry", {
      body: JSON.stringify({ selectionMethod: "synthetic DOM Range after real touch tap", geometry, layout }, null, 2),
      contentType: "application/json",
    });
  } finally {
    await daemon.close(info);
  }
});
