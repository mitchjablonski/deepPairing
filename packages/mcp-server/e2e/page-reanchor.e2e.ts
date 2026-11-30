import { test, expect } from "./test.js";
import { AttentionDaemon } from "./attention-walkthrough-harness.js";

test("a pending re-anchor holds its selection until the reply", async ({ page }, info) => {
  test.setTimeout(90_000);
  const daemon = await AttentionDaemon.create(info);
  const session = "page-reanchor-held";
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  try {
    await daemon.post(session, "register", { title: "Re-anchor review" });
    await daemon.post(session, "artifacts", {
      id: "held-v1", type: "page", title: "Old page",
      content: { title: "Old page", html: '<p id="old-a">First old paragraph</p><p id="old-b">Second old paragraph</p>' },
    });
    for (const [id, quote] of [["a", "First old paragraph"], ["b", "Second old paragraph"]]) {
      await daemon.post(session, "comments", {
        id: `comment-${id}`, artifactId: "held-v1", author: "human", content: `Review comment ${id}`,
        target: { htmlAnchor: { kind: "element", locator: `#old-${id}`, quote, version: 1 } },
      });
    }
    await daemon.post(session, "artifacts", {
      id: "held-v2", parentId: "held-v1", version: 2, type: "page", title: "Current page",
      content: { title: "Current page", html: '<h1 id="new">New section</h1><p>Replacement text</p>' },
    });
    await daemon.post(session, "artifacts/held-v1/status", { status: "superseded", reason: "agent_supersede" });

    const requests: Array<{ url: string; body: unknown }> = [];
    await page.route("**/api/comments/*/reanchor", async (route) => {
      requests.push({ url: route.request().url(), body: route.request().postDataJSON() });
      await held;
      const response = await route.fetch({ timeout: 5000 });
      await route.fulfill({ response });
    });
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`${daemon.baseURL}/?session=${session}`);
    const pane = page.locator('[data-dp-pane][data-artifact-id="held-v2"]:not([inert])');
    const a = pane.getByRole("button", { name: "Re-anchor comment 1", exact: true });
    const b = pane.getByRole("button", { name: "Re-anchor comment 2", exact: true });
    await expect(a).toBeEnabled({ timeout: 15_000 });
    await expect(b).toBeEnabled();
    await a.click();
    const outline = pane.getByTestId("page-outline-disclosure");
    if (await outline.isVisible() && await outline.getAttribute("open") === null) {
      await outline.locator("summary").click();
    }
    await pane.getByRole("button", { name: "Move comment 1 here: New section", exact: true }).click();
    await expect(pane.getByTestId("page-reanchor-confirm")).toBeFocused();
    await pane.getByTestId("page-reanchor-move").click();
    await expect.poll(() => requests.length).toBe(1);
    expect(requests[0]!.url).toContain("/api/comments/comment-a/reanchor");
    expect(requests[0]!.body).toMatchObject({ artifactId: "held-v2", expectedReanchors: 0 });
    await expect(a).toBeDisabled();
    await expect(b).toBeDisabled();
    await page.keyboard.press("Escape");
    await expect(pane.getByTestId("page-reanchor-confirm")).toContainText("Move comment 1:");
    await expect(pane.getByTestId("page-reanchor-move")).toHaveText("Moving…");

    release();
    await expect(pane.getByTestId("page-reanchor-bar")).toHaveCount(0);
    await expect(pane.locator('[data-testid="page-annotation"][data-comment-id="comment-a"]')).toBeFocused();
    await pane.getByTestId("page-queue-filter-all").click();
    await expect(b).toBeEnabled();
    await b.click();
    await expect(pane.getByTestId("page-reanchor-prompt")).toContainText("comment 2");
    await expect(pane.getByTestId("page-reanchor-cancel")).toBeFocused();
    await pane.getByTestId("page-reanchor-cancel").click();
    await expect(pane.locator('[data-testid="page-annotation"][data-comment-id="comment-b"]')).toBeFocused();
    expect(requests).toHaveLength(1);
  } finally {
    release();
    try {
      await page.unrouteAll({ behavior: "wait" });
    } finally {
      await daemon.close(info);
    }
  }
});
