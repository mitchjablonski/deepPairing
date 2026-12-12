import { readFile } from "node:fs/promises";
import { test, expect } from "./test.js";
import { AttentionDaemon } from "./attention-walkthrough-harness.js";

test("#878 the proposal fits desktop and 390px and accepts a third option on the sign-out prompt", async ({ page }, info) => {
  test.setTimeout(90_000);
  const html = await readFile(new URL("../../../docs/design/human-review/proposal.html", import.meta.url), "utf8");
  const session = "human-review-proposal";
  const artifactId = "draft-recovery-proposal";
  const title = "Should a draft survive sign-out?";
  const daemon = await AttentionDaemon.create(info);

  try {
    await daemon.post(session, "register", { title: "Draft recovery practice review" });
    await daemon.post(session, "artifacts", {
      id: artifactId, type: "page", title, content: { title, html },
    });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(daemon.baseURL + "/?session=" + session);

    const pane = page.locator('[data-dp-pane][data-artifact-id="draft-recovery-proposal"]:not([inert])');
    const artifact = pane.getByTestId("page-artifact");
    const frame = artifact.frameLocator("iframe");
    const options = frame.locator("#sign-out-options");
    await expect(options).toBeVisible({ timeout: 15_000 });

    for (const width of [1440, 390]) {
      await test.step("Read both policies at " + width + "px", async () => {
        await page.setViewportSize({ width, height: 900 });
        await expect.poll(() => options.evaluate(() => matchMedia("(max-width: 480px)").matches)).toBe(width === 390);
        for (const selector of ["#discard dt", "#discard dd", "#retain dt", "#retain dd"]) {
          const part = options.locator(selector);
          await expect(part).toBeVisible();
          await expect(part).toHaveText(/\S/);
        }
        const layout = await options.evaluate((list) => {
          const rect = (element: Element) => {
            const { left, right, top, bottom } = element.getBoundingClientRect();
            return { left, right, top, bottom };
          };
          const policy = (id: string) => {
            const group = list.querySelector(id)!;
            return { term: rect(group.querySelector("dt")!), description: rect(group.querySelector("dd")!) };
          };
          return {
            width: document.documentElement.clientWidth,
            scrollWidth: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth),
            discard: policy("#discard"),
            retain: policy("#retain"),
          };
        });
        expect(layout.scrollWidth).toBeLessThanOrEqual(layout.width);
        for (const { term, description } of [layout.discard, layout.retain]) {
          for (const box of [term, description]) {
            expect(box.left).toBeGreaterThanOrEqual(0);
            expect(box.right).toBeLessThanOrEqual(layout.width);
            expect(box.bottom).toBeGreaterThan(box.top);
          }
          if (width === 390) {
            expect(description.top).toBeGreaterThanOrEqual(term.bottom - 1);
          } else {
            expect(description.left).toBeGreaterThanOrEqual(term.right - 1);
            expect(description.top).toBeLessThan(term.bottom);
          }
        }
        expect(layout.retain.term.top).toBeGreaterThanOrEqual(layout.discard.description.bottom - 1);
        expect(await artifact.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
      });
    }

    const signOut = frame.locator("#sign-out");
    const quote = (await signOut.innerText()).replace(/\s+/g, " ").trim();
    await signOut.scrollIntoViewIfNeeded();
    await signOut.click();
    const composer = artifact.getByTestId("page-anchor-composer");
    await expect(composer).toBeVisible();
    const direction = "Neither option. Ask me whether to discard or keep the draft just before sign-out. If I keep it, allow recovery only after the original account signs in again.";
    await composer.getByLabel("Comment on the selected spot").fill(direction);
    const posted = page.waitForResponse((response) =>
      response.request().method() === "POST" && new URL(response.url()).pathname === "/api/comments");
    await composer.getByRole("button", { name: "Send", exact: true }).click();

    const response = await posted;
    expect(response.status()).toBe(200);
    expect(await response.json()).toMatchObject({
      comment: {
        author: "human", content: direction, parentCommentId: null,
        target: { artifactId, htmlAnchor: { kind: "element", locator: "#sign-out", quote, version: 1 } },
      },
    });
    await expect(artifact.getByTestId("page-annotation").getByText(direction, { exact: true })).toBeVisible();
    expect(await daemon.artifacts(session)).toContainEqual(expect.objectContaining({ id: artifactId, status: "draft" }));
  } finally {
    await daemon.close(info);
  }
});
