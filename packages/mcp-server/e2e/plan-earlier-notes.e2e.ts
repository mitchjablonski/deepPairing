import AxeBuilder from "@axe-core/playwright";
import { AttentionDaemon } from "./attention-walkthrough-harness.js";
import { test, expect, type Locator } from "./test.js";

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, reducedMotion: "reduce" });

const SESSION = "earlier-plan-notes";
const ORIGINAL = "art_save_plan_v1";
const SUCCESSOR = "art_save_plan_v2";
const REMOVED_NOTE = "cmt_removed_step";
const MOVED_NOTE = "cmt_moved_step";
const COUNTER = "cmt_agent_counter";
const FOLLOW_UP = "cmt_human_follow_up";
const IDENTICAL = "Can we keep it through reload?";
const PROPOSAL = "I propose keeping it only for the signed-in account until the tab closes.";
const FOLLOW_UP_TEXT = "Is the retry limit unchanged?";
const CHALLENGE = "Please keep same-account drafts through a full reload. Can we do that safely?";
const REPEATED_HEADING = "Review how the draft save behaves for signed-in accounts after the network reconnects or the user reloads the active page";
const REMOVED_STEP = { description: REPEATED_HEADING, reasoning: "Keep drafts for every account on this device." };
const MOVED_STEP = {
  description: REPEATED_HEADING.replace("draft save", "draft \t\n save"),
  reasoning: "Retry a failed save explicitly.",
};
const FINAL_STEP = { description: "Check the saved revision", reasoning: "Verify the stored revision after saving." };

async function seed(daemon: AttentionDaemon) {
  await daemon.post(SESSION, "register", { title: "Draft recovery review" });
  await daemon.post(SESSION, "artifacts", {
    id: ORIGINAL, type: "plan", title: "Draft recovery plan",
    content: { steps: [REMOVED_STEP, MOVED_STEP, FINAL_STEP], estimatedChanges: 2 },
  });
  await daemon.post(SESSION, "comments", {
    id: REMOVED_NOTE, artifactId: ORIGINAL, author: "human",
    content: IDENTICAL, intent: "question", target: { stepIndex: 0 },
  });
  await daemon.post(SESSION, "comments", {
    id: MOVED_NOTE, artifactId: ORIGINAL, author: "human",
    content: IDENTICAL, target: { stepIndex: 1 },
  });
  await daemon.post(SESSION, "comments", {
    id: COUNTER, artifactId: ORIGINAL, author: "agent", parentCommentId: MOVED_NOTE,
    content: PROPOSAL,
  });
  await daemon.post(SESSION, "comments", {
    id: FOLLOW_UP, artifactId: ORIGINAL, author: "human", parentCommentId: COUNTER,
    content: FOLLOW_UP_TEXT, intent: "question",
  });
  await daemon.post(SESSION, "artifacts", {
    id: SUCCESSOR, parentId: ORIGINAL, version: 2, type: "plan", title: "Draft recovery plan",
    agentReasoning: "Original step 2 moved to v2 step 1. Original step 1 was removed. Retention is still open.",
    content: { steps: [MOVED_STEP, FINAL_STEP], estimatedChanges: 1 },
  });
  await daemon.post(SESSION, "artifacts/" + ORIGINAL + "/status", { status: "superseded" });
}

function sourceStep(pane: Locator, index: number): Locator {
  return pane.locator('[data-comment-anchor="step:' + index + '"]');
}

test("#879 Earlier notes at 390px preserve identical objections and the open choice", async ({ page }, info) => {
  test.setTimeout(90_000);
  const daemon = await AttentionDaemon.create(info);
  try {
    await seed(daemon);
    const successorUrl = daemon.baseURL + "/?session=" + SESSION + "&artifact=" + SUCCESSOR;
    const successor = page.locator('[data-dp-pane][data-artifact-id="' + SUCCESSOR + '"]:not([inert])');
    const original = page.locator('[data-dp-pane][data-artifact-id="' + ORIGINAL + '"]:not([inert])');
    const earlier = successor.getByRole("region", { name: "Earlier plan step notes" });
    const summary = earlier.getByTestId("earlier-notes-summary");
    const removed = earlier.getByRole("button", { name: "View on v1, step 1", exact: true });
    const moved = earlier.getByRole("button", { name: "View on v1, step 2", exact: true });
    const resolutions: string[] = [];
    page.on("request", (request) => {
      const pathname = new URL(request.url()).pathname;
      if (request.method() === "POST" && pathname.endsWith("/mark-resolved")) resolutions.push(pathname);
    });

    await page.goto(successorUrl);
    await expect(summary).toHaveText("Earlier notes: 2 unanswered", { timeout: 15_000 });
    await expect(removed).toHaveAccessibleDescription(/Keep drafts for every account/);
    await expect(moved).toHaveAccessibleDescription(/Retry a failed save explicitly/);
    for (const [jump, step] of [[removed, REMOVED_STEP], [moved, MOVED_STEP]] as const) {
      await expect(jump.getByText(REPEATED_HEADING, { exact: true })).toBeVisible();
      const context = jump.getByText(step.reasoning, { exact: true });
      await expect(context).toBeVisible();
      // A line-clamped element can be visible while its text is clipped.
      const textFits = await context.evaluate((element) => {
        const range = document.createRange();
        range.selectNodeContents(element);
        const bounds = element.getBoundingClientRect();
        const lines = Array.from(range.getClientRects());
        return lines.length > 0 && lines.every((line) =>
          line.top >= bounds.top - 1 && line.bottom <= bounds.bottom + 1 &&
          line.left >= bounds.left - 1 && line.right <= bounds.right + 1,
        );
      });
      expect(textFits).toBe(true);
    }
    const first = await removed.boundingBox();
    const second = await moved.boundingBox();
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    for (const box of [first!, second!]) {
      expect(box.height).toBeGreaterThanOrEqual(44);
      expect(box.width).toBeGreaterThanOrEqual(44);
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(390);
    }
    const [upper, lower] = [first!, second!].sort((a, b) => a.y - b.y);
    expect(lower!.y).toBeGreaterThan(upper!.y + upper!.height);
    await expect(sourceStep(successor, 0)).toContainText(MOVED_STEP.reasoning);
    await expect(successor.locator('[data-comment-anchor^="step:"]').filter({ hasText: REMOVED_STEP.reasoning })).toHaveCount(0);
    const currentComments = sourceStep(successor, 0).getByRole("button", { name: "Add a comment", exact: true });
    await currentComments.tap();
    await expect(sourceStep(successor, 0).getByText(IDENTICAL, { exact: true })).toHaveCount(0);
    await expect(sourceStep(successor, 0).getByText(PROPOSAL, { exact: true })).toHaveCount(0);
    await currentComments.tap();

    await moved.tap();
    const movedSource = sourceStep(original, 1);
    await expect(movedSource).toContainText(MOVED_STEP.reasoning);
    const movedThread = movedSource.getByRole("button", { name: "View comments", exact: true });
    await expect(movedThread).toBeInViewport();
    await expect(movedThread).toBeFocused();
    await movedThread.tap();
    await expect(movedSource.getByText(IDENTICAL, { exact: true })).toBeVisible();
    await expect(movedSource.getByText(PROPOSAL, { exact: true })).toBeVisible();
    await expect(movedSource.getByText(FOLLOW_UP_TEXT, { exact: true })).toBeVisible();
    await expect(movedSource.getByText("resolved by you", { exact: true })).toHaveCount(0);
    const resolutionPath = "/api/comments/" + FOLLOW_UP + "/mark-resolved";
    const resolved = page.waitForResponse((response) =>
      response.request().method() === "POST" && new URL(response.url()).pathname === resolutionPath,
    );
    await movedSource.getByRole("button", { name: "Mark resolved", exact: true }).tap();
    expect((await resolved).ok()).toBe(true);
    await expect(movedSource.getByText("resolved by you", { exact: true })).toBeVisible();
    await expect(movedSource.getByText("delivered", { exact: true })).toBeVisible();
    expect(resolutions).toEqual([resolutionPath]);

    await page.goto(successorUrl);
    await expect(summary).toHaveText("Earlier notes: 1 unanswered · 1 replied");
    await expect(moved.getByText("1 replied", { exact: true })).toBeVisible();
    await expect(removed.getByText("1 unanswered", { exact: true })).toBeVisible();
    await expect(earlier.getByText("resolved by you", { exact: false })).toHaveCount(0);
    const { violations } = await new AxeBuilder({ page })
      .include('[aria-label="Earlier plan step notes"]')
      .withRules(["color-contrast"])
      .analyze();
    expect(violations).toEqual([]);

    await removed.tap();
    const removedSource = sourceStep(original, 0);
    await expect(removedSource).toContainText(REMOVED_STEP.reasoning);
    const removedThread = removedSource.getByRole("button", { name: "View comments", exact: true });
    await expect(removedThread).toBeInViewport();
    await expect(removedThread).toBeFocused();
    await removedThread.tap();
    await expect(removedSource.getByText(IDENTICAL, { exact: true })).toBeVisible();
    await expect(removedSource.getByText(PROPOSAL, { exact: true })).toHaveCount(0);
    await expect(removedSource.getByRole("button", { name: "Mark resolved", exact: true })).toBeVisible();

    await page.getByRole("button", { name: /Open comment threads rail/ }).tap();
    const rail = page.getByRole("dialog", { name: "Comment threads" });
    await rail.getByRole("button", { name: /^All\b/ }).tap();
    await rail.getByRole("button", { name: "Reply in this thread", exact: true }).tap();
    const replyType = rail.getByRole("group", { name: "Reply type" });
    await replyType.getByRole("button", { name: "Ask", exact: true }).tap();
    await rail.getByPlaceholder(/Ask a follow-up question/).fill(CHALLENGE);
    const posted = page.waitForResponse((response) =>
      response.request().method() === "POST" && new URL(response.url()).pathname === "/api/comments",
    );
    const sendQuestion = rail.getByRole("button", { name: "Ask", exact: true })
      .and(rail.locator("button:not([aria-pressed])"));
    await sendQuestion.tap();
    const response = await posted;
    expect(response.ok()).toBe(true);
    expect(await response.json()).toMatchObject({
      comment: { content: CHALLENGE, intent: "question", parentCommentId: FOLLOW_UP, target: { artifactId: ORIGINAL } },
    });

    await page.goto(successorUrl);
    await expect(summary).toHaveText("Earlier notes: 2 unanswered");
    expect(resolutions).toEqual([resolutionPath]);
    const artifacts = await daemon.artifacts(SESSION);
    expect(artifacts.find((artifact) => artifact.id === ORIGINAL)?.status).toBe("superseded");
    expect(artifacts.find((artifact) => artifact.id === SUCCESSOR)?.status).toBe("draft");
  } finally {
    await daemon.close(info);
  }
});
