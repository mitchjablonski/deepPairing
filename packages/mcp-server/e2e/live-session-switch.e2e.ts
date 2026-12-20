import { test, expect } from "./test.js";
import { AttentionDaemon } from "./attention-walkthrough-harness.js";

test("switching live sessions keeps each page, reply and approval with its owner", async ({ page }, info) => {
  test.setTimeout(90_000);
  const daemon = await AttentionDaemon.create(info);
  const sessions = page.getByRole("navigation", { name: "Sessions", exact: true });
  const tab = (name: string) => sessions.getByRole("button", { name: new RegExp(name) });
  const pane = (id: string) => page.locator(`[data-dp-pane][data-artifact-id="${id}"]:not([inert])`);
  const target = { htmlAnchor: { kind: "element", locator: "#policy", quote: "Retry once.", version: 1 } };
  try {
    for (const [session, title] of [["cache", "Cache policy"], ["queue", "Queue policy"]] as const) {
      await daemon.post(session, "register", { title });
      await daemon.post(session, "artifacts", {
        id: `${session}-page`, type: "page", title,
        content: { title, html: `<h1>${title}</h1><p id="policy">Retry once.</p>` },
      });
    }
    await daemon.post("cache", "comments", {
      id: "cache-question", artifactId: "cache-page", author: "human", content: "When does it retry?", target,
    });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${daemon.baseURL}/?session=cache`);
    const cache = pane("cache-page");
    const queue = pane("queue-page");
    await expect(cache.getByTestId("page-annotation")).toHaveCount(1, { timeout: 15_000 });
    await tab("Queue policy").click();
    await expect(queue.frameLocator("iframe").getByRole("heading", { name: "Queue policy" })).toBeVisible();
    await expect(cache).toHaveCount(0);

    // A reply arrives in the first session while the reviewer acts in the second.
    await daemon.post("cache", "comments", {
      id: "cache-answer", artifactId: "cache-page", author: "agent", parentCommentId: "cache-question",
      content: "After the cache expires.", target,
    });
    await expect(queue.getByTestId("page-annotation")).toHaveCount(0);
    await queue.getByRole("button", { name: "Approve", exact: true }).click();
    await expect.poll(async () => (await daemon.artifacts("queue"))[0]?.status).toBe("approved");
    await tab("Cache policy").click();
    await expect(cache.getByTestId("page-annotation-reply")).toHaveText(/After the cache expires\./);
    await expect(queue).toHaveCount(0);
    await expect(tab("Cache policy").getByTestId("session-badge")).toHaveText("1");
    await expect(tab("Queue policy").getByTestId("session-badge")).toHaveCount(0);
    expect((await daemon.artifacts("cache"))[0]?.status).toBe("draft");
  } finally {
    await daemon.close(info);
  }
});
