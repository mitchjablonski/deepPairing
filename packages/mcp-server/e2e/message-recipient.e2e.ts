import { test, expect } from "./test.js";
import { AttentionDaemon } from "./attention-walkthrough-harness.js";

test("#837 selecting another worker's artifact in All keeps general messages with the named recipient", async ({ page }, info) => {
  test.setTimeout(90_000);
  const daemon = await AttentionDaemon.create(info);
  try {
    for (const [session, title, artifact, content] of [
      ["worker_a", "Storage", "art_a", "Checking the draft cache."],
      ["worker_b", "Layout", "art_b", "Checking the narrow layout."],
    ] as const) {
      await daemon.post(session, "register", { title, label: title });
      await daemon.post(session, "artifacts", {
        id: artifact, type: "changeset", title: title + " proposal", content: { summary: title, files: [] },
      });
      await daemon.post(session, "comments", {
        id: "note_" + session, artifactId: "__session__", author: "agent", content,
      });
    }

    await page.setViewportSize({ width: 1440, height: 900 });
    const box = page.getByRole("region", { name: "Message the agent", exact: true });
    await page.goto(daemon.baseURL + "/?session=worker_a&artifact=art_b");
    const notice = page.getByTestId("artifact-link-notice");
    await expect(notice.getByRole("status")).toContainText("Ask for a new link that includes both the session and the artifact.", { timeout: 15_000 });
    const draft = box.getByRole("textbox", { name: /^Message the agent/ });
    await draft.fill("Keep this draft here.");
    const sendButton = box.getByRole("button", { name: /^Send\b/ });
    await expect(sendButton).toBeEnabled();
    await sendButton.click({ trial: true });
    const [noticeBounds, sendBounds] = await Promise.all([notice.boundingBox(), sendButton.boundingBox()]);
    if (!noticeBounds || !sendBounds) throw new Error("Expected the fallback notice and Send button to be visible");
    expect(noticeBounds.y + noticeBounds.height).toBeLessThanOrEqual(sendBounds.y);
    await draft.fill("");

    await page.goto(daemon.baseURL + "/?session=worker_a&artifact=art_a");
    const menu = page.getByTestId("agents-filter-menu");
    const row = (id: string) => page.getByTestId("sidebar-scroll").locator('[data-artifact-item="' + id + '"]');
    const warning = box.getByTestId("message-recipient-mismatch");
    const send = async (name: string, sessionId: string, content: string) => {
      const input = box.getByRole("textbox", { name: "Message the agent in " + name, exact: true });
      await input.fill(content);
      await expect(box.getByRole("button", { name: /^Send\b/ })).toBeEnabled();
      const posted = page.waitForResponse((r) =>
        r.request().method() === "POST" && new URL(r.url()).pathname === "/api/comments");
      await input.press("Control+Enter");
      const response = await posted;
      expect(response.ok()).toBe(true);
      expect(response.request().headers()["x-session-id"]).toBe(sessionId);
      expect(await response.json()).toMatchObject({
        comment: { sessionId, content, target: { artifactId: "__session__" } },
      });
      await expect(box.getByText(content, { exact: true })).toBeVisible();
    };

    await expect(menu.locator('option[value="worker_b"]')).toHaveCount(1, { timeout: 15_000 });
    await menu.selectOption("all");
    await row("art_b").click();
    await expect(page.locator('[data-dp-pane][data-artifact-id="art_b"]:not([inert])')).toBeVisible();
    await expect(warning).toContainText("Viewing Layout · messages go to Storage");
    await expect(box).toContainText("Checking the draft cache.");
    await expect(box).not.toContainText("Checking the narrow layout.");
    await send("Storage", "worker_a", "Keep the existing cache.");

    await warning.getByRole("button", { name: "Switch to Layout" }).press("Enter");
    await expect(box.getByRole("textbox", { name: "Message the agent in Layout", exact: true })).toBeVisible();
    await expect(box).toContainText("Checking the narrow layout.");
    // Wait for the previous worker's artifacts to rejoin the sidebar before
    // checking that its general messages did not also rejoin the history.
    await menu.selectOption("all");
    await expect(row("art_a")).toBeVisible();
    await row("art_b").click();
    await expect(warning).toHaveCount(0);
    await expect(box).not.toContainText("Keep the existing cache.");
    await expect(box).not.toContainText("Checking the draft cache.");
    await send("Layout", "worker_b", "Keep the narrow layout.");
  } finally {
    await daemon.close(info);
  }
});
