import { test, expect } from "./test.js";
import { AttentionDaemon } from "./attention-walkthrough-harness.js";

// A real browser moves focus to the page when the focused button is disabled.
// jsdom doesn't, so this is the check that Escape still reaches the window.
test("My active threads closes with Escape while it's still loading, and names live workers", async ({ page }, info) => {
  const daemon = await AttentionDaemon.create(info);
  try {
    await daemon.post("one", "register", { title: "Cache policy", label: "alpha-auth" });
    await daemon.post("one", "artifacts", {
      id: "first", type: "page", title: "First page", content: { title: "First page", html: "<h1>First</h1>" },
    });
    // The window reads the disk, so the thread has to be on it.
    await daemon.post("one", "flush", {});
    let release = () => {};
    let reads = 0;
    await page.route(/\/api\/context-bank\?fresh=1/, async (route) => {
      reads++;
      await new Promise<void>((resolve) => { release = resolve; });
      await route.continue().catch(() => {});
    });
    await page.goto(`${daemon.baseURL}/?session=one&artifact=first`);
    await expect(page.locator('[data-dp-pane][data-artifact-id="first"]:not([inert])')).toBeVisible({ timeout: 15_000 });

    const opener = page.getByTitle(/^My active threads/);
    const dialog = page.getByRole("dialog", { name: "My active threads" });
    const refresh = page.getByTestId("bank-refresh");
    await opener.click();
    await expect(refresh).toHaveText("Refreshing…");
    await expect(refresh).toBeFocused();
    await expect.poll(() => reads).toBe(1);
    await page.keyboard.press("Enter");
    expect(reads).toBe(1);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    release();

    await opener.click();
    await expect.poll(() => reads).toBe(2);
    release();
    await expect(refresh).toHaveText("Refresh");
    await expect(refresh).toBeFocused();
    await expect(page.getByTestId("bank-worker-name")).toHaveText("alpha-auth");
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
  } finally {
    await daemon.close(info);
  }
});
