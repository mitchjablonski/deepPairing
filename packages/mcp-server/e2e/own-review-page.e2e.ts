import { test, expect } from "./test.js";
import { AttentionDaemon } from "./attention-walkthrough-harness.js";

test("opens the paired review page first and leaves the local diff pending after page approval", async ({ page }, info) => {
  test.setTimeout(90_000);
  const daemon = await AttentionDaemon.create(info);
  const session = "own-review";
  const presentedBy = "retry-worker";
  const pageId = "retry-review-page";
  const pageTitle = "Retry policy walkthrough";
  const diffId = "retry-policy-diff";
  const diffTitle = "Cap retries for stale requests";
  try {
    await daemon.post(session, "register", { title: "Retry policy review" });
    await daemon.post(session, "artifacts", {
      id: pageId,
      type: "page",
      title: pageTitle,
      presentedBy,
      content: {
        title: pageTitle,
        html: `<h1>${pageTitle}</h1><p>Stale requests now retry at most once.</p>`,
      },
    });
    await daemon.post(session, "artifacts", {
      id: diffId,
      type: "changeset",
      title: diffTitle,
      presentedBy,
      content: {
        reviewPageId: pageId,
        files: [{
          path: "src/retry.ts",
          changeType: "modified",
          hunks: [{ lines: [
            { kind: "del", content: "const retryLimit = 3;", oldLine: 1 },
            { kind: "add", content: "const retryLimit = 1;", newLine: 1 },
          ] }],
        }],
      },
    });

    await page.goto(`${daemon.baseURL}/?session=${session}`);
    const reviewPane = page.locator(`[data-dp-pane][data-artifact-id="${pageId}"]:not([inert])`);
    await expect(reviewPane.frameLocator("iframe").getByRole("heading", { name: pageTitle, exact: true })).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("pending-count")).toHaveText("2 waiting");
    const next = page.getByTestId("next-action-card");
    await expect(next).toHaveAttribute("data-lead-state", "in-view");
    await expect(next.getByTestId("pending-next")).toContainText(pageTitle);
    await expect(next.getByRole("button", { name: `Open next item: ${diffTitle}`, exact: true })).toHaveCount(0);

    await reviewPane.getByRole("button", { name: "Approve", exact: true }).click();
    await expect.poll(async () => Object.fromEntries(
      (await daemon.artifacts(session)).map(({ id, status }) => [id, status]),
    )).toEqual({ [pageId]: "approved", [diffId]: "draft" });
  } finally {
    await daemon.close(info);
  }
});
