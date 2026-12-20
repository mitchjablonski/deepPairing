import { test, expect } from "./test.js";
import { AttentionDaemon } from "./attention-walkthrough-harness.js";

test("clicking the session you're in keeps the item you have open", async ({ page }, info) => {
  const daemon = await AttentionDaemon.create(info);
  try {
    await daemon.post("solo", "register", { title: "Cache policy" });
    for (const name of ["First", "Second"]) {
      await daemon.post("solo", "artifacts", {
        id: name.toLowerCase(), type: "page", title: `${name} page`, content: { title: `${name} page`, html: `<h1>${name}</h1>` },
      });
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    const open = (id: string) => page.locator(`[data-dp-pane][data-artifact-id="${id}"]:not([inert])`);
    await page.goto(`${daemon.baseURL}/?session=solo&artifact=second`);
    await expect(open("second")).toBeVisible({ timeout: 15_000 });
    await page.getByRole("navigation", { name: "Sessions", exact: true }).getByRole("button", { name: /Cache policy/ }).click();
    // The old reset took effect a moment after the click.
    await page.waitForTimeout(1500);
    await expect(open("second")).toBeVisible();
    await expect(open("first")).toHaveCount(0);
  } finally {
    await daemon.close(info);
  }
});
