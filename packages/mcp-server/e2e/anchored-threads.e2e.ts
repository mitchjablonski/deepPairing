import { test, expect } from "./test.js";
import { AttentionDaemon } from "./attention-walkthrough-harness.js";

/**
 * The agent's reply to a comment on part of a findings review is readable
 * without opening anything, and its layout survives a long thread and a narrow
 * window. DP_CAPTURE_DIR=<dir> also writes screenshots there.
 */
const dir = process.env.DP_CAPTURE_DIR;

test("replies on a finding and its excerpt are open by default", async ({ page }, info) => {
  test.setTimeout(90_000);
  const daemon = await AttentionDaemon.create(info);
  const session = "anchored-threads";
  try {
    await daemon.post(session, "register", { title: "Findings review" });
    await daemon.post(session, "artifacts", {
      id: "findings", type: "research", title: "Cache findings",
      content: {
        summary: "Two things to look at before this ships.",
        findings: [
          {
            category: "risk", significance: "high", title: "No cap on retries", detail: "A failed refresh retries forever.",
            evidence: [{ filePath: "src/cache.ts", lineStart: 12, lineEnd: 13, snippet: "while (true) {\n  await refresh();", explanation: "Nothing ends this loop." }],
            recommendation: "Stop after five attempts.",
          },
          { category: "quality", significance: "low", title: "Unused option", detail: "`ttlMs` is read but never applied." },
        ],
      },
    });
    const say = (id: string, target: object, content: string, parentCommentId?: string) =>
      daemon.post(session, "comments", { id, artifactId: "findings", author: parentCommentId ? "agent" : "human", content, target, ...(parentCommentId ? { parentCommentId } : {}) });
    await say("q1", { findingIndex: 0 }, "Is five enough when the network is slow?");
    await say("a1", { findingIndex: 0 }, "Yes. Each attempt waits twice as long as the last, so five covers about a minute.", "q1");
    await say("q2", { findingIndex: 0, evidenceIndex: 0 }, "Who calls this?");
    await say("a2", { findingIndex: 0, evidenceIndex: 0 }, "Only the background refresher.", "q2");
    for (let i = 0; i < 12; i++) await say(`long${i}`, { findingIndex: 1 }, `Note ${i + 1}: check the other callers as well before removing it.`);

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${daemon.baseURL}/?session=${session}`);
    const pane = page.locator('[data-dp-pane][data-artifact-id="findings"]:not([inert])');
    const threads = pane.getByTestId("anchored-thread");
    await expect(threads).toHaveCount(3, { timeout: 15_000 });
    await expect(pane.getByText(/five covers about a minute/)).toHaveCount(1);
    await expect(pane.getByText(/five covers about a minute/)).toBeVisible();
    await expect(pane.getByText("Only the background refresher.")).toBeVisible();
    // A long thread scrolls inside its own box instead of burying the findings.
    expect((await threads.nth(2).boundingBox())!.height).toBeLessThan(450);
    if (dir) await page.screenshot({ path: `${dir}/findings-1440.png` });
    if (dir) { await threads.nth(2).scrollIntoViewIfNeeded(); await page.screenshot({ path: `${dir}/findings-long.png` }); }

    await page.setViewportSize({ width: 390, height: 844 });
    const overflow = await threads.first().evaluate((el) => el.scrollWidth - el.clientWidth);
    expect(overflow).toBeLessThanOrEqual(1);
    if (dir) { await threads.first().scrollIntoViewIfNeeded(); await page.screenshot({ path: `${dir}/findings-390.png` }); }
  } finally {
    await daemon.close(info);
  }
});
