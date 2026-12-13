import { test, expect } from "./test.js";
import { AttentionDaemon } from "./attention-walkthrough-harness.js";

test("#880 a debrief opens the cited evidence before offering its replacement", async ({ page }, info) => {
  test.setTimeout(90_000);
  const daemon = await AttentionDaemon.create(info);
  const session = "debrief-evidence";
  const title = "Draft recovery";
  const before = "Retry alone was checked.";
  const after = "Reload after failure was also checked.";
  const briefTitle = "Draft recovery brief";
  const originalRequirement = "Retry a failed save from the same tab.";
  const revisedRequirement = "Recover the draft after reloading the same tab.";
  try {
    await daemon.post(session, "register", { title });
    await daemon.post(session, "artifacts", {
      id: "cs_before", type: "changeset", title, content: { summary: before, files: [] },
    });
    await daemon.post(session, "artifacts/cs_before/status", { status: "superseded", reason: "Added reload coverage" });
    await daemon.post(session, "artifacts", {
      id: "cs_after", type: "changeset", title, version: 2, parentId: "cs_before",
      content: { summary: after, files: [] },
    });
    const requirements = (statement: string) => [{
      id: "RETRY", statement, rationale: "Preserve drafts when a save fails.",
      acceptanceCriteria: ["The original account gets back its unsaved text."],
    }];
    await daemon.post(session, "artifacts", {
      id: "brief_before", type: "spec", title: briefTitle,
      content: { objective: "Retry failed saves", requirements: requirements(originalRequirement) },
    });
    await daemon.post(session, "artifacts/brief_before/status", { status: "superseded", reason: "Add reload coverage" });
    await daemon.post(session, "artifacts", {
      id: "brief_after", type: "spec", title: briefTitle, version: 2, parentId: "brief_before",
      content: { objective: "Recover drafts after reload", requirements: requirements(revisedRequirement) },
    });
    await daemon.post(session, "artifacts", {
      id: "deb_report", type: "debrief", title: "Recovery checks",
      briefRef: { artifactId: "brief_before" },
      content: {
        summary: "This report covers the first change.",
        requirementClaims: [{ requirementId: "RETRY", claim: "met", evidence: [{ kind: "artifact", artifactId: "cs_before" }] }],
        sections: [{
          title: "Retry", body: "We checked retry. Account switching is still unverified.",
          changesetRef: "cs_before", artifactRefs: ["missing_proof"],
        }],
        needsYourEyes: [{
          what: "Check the recovery evidence", why: "Retry alone does not establish recovery after reload.",
          artifactRef: "cs_before",
        }],
      },
    });

    const url = daemon.baseURL + "/?session=" + session + "&artifact=deb_report";
    const focusUrl = url + "&view=focus";
    const pane = (id: string) => page.locator('[data-dp-pane][data-artifact-id="' + id + '"]:not([inert])');
    const reviewWrites: string[] = [];
    page.on("request", (request) => {
      const pathname = new URL(request.url()).pathname;
      if (request.method() === "POST" && /^\/api\/(artifacts\/[^/]+\/status|comments|requests)$/.test(pathname)) {
        reviewWrites.push(pathname);
      }
    });
    await page.goto(url);
    const walk = pane("deb_report").locator('[data-comment-anchor="debrief:0"]');
    const link = walk.getByTestId("debrief-artifact-ref");
    await expect(link).toHaveText(/Draft recovery · v1 \(superseded\)/, { timeout: 15_000 });
    await expect(walk.getByTestId("debrief-artifact-ref-unavailable")).toContainText("missing_proof");
    await expect(walk.getByRole("button", { name: /missing_proof/ })).toHaveCount(0);
    await link.click();
    await expect(pane("cs_before").getByTestId("changeset-summary")).toHaveText(before);
    await expect(pane("cs_after")).toHaveCount(0);

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(focusUrl);
    const focus = page.getByTestId("focus-view");
    const back = focus.getByRole("button", { name: "Back to debrief", exact: true });
    const verifyReturn = async () => {
      await expect(focus.getByRole("heading", { level: 1, name: "Recovery checks" })).toBeFocused();
      await expect(pane("deb_report")).toBeVisible();
      await expect(back).toHaveCount(0);
      await expect(page).toHaveURL(focusUrl);
    };

    const claims = pane("deb_report").getByTestId("debrief-claims");
    const brief = claims.getByTestId("debrief-claims-open-pin");
    await expect(brief).toHaveText('"Draft recovery brief" v1', { timeout: 15_000 });
    await brief.click();
    await expect(pane("brief_before").getByText(originalRequirement, { exact: true })).toBeVisible();
    await expect(pane("brief_before").getByText(revisedRequirement, { exact: true })).toHaveCount(0);
    await expect(focus.getByRole("heading", { level: 1, name: briefTitle })).toBeFocused();
    await back.click();
    await verifyReturn();

    const claimEvidence = claims.getByTestId("debrief-claim-evidence");
    await expect(claimEvidence).toContainText("source version unknown");
    await claimEvidence.getByRole("button", { name: "Draft recovery · v1 (superseded)", exact: true }).click();
    await expect(pane("cs_before").getByTestId("changeset-summary")).toHaveText(before);
    await expect(pane("cs_after")).toHaveCount(0);
    await expect(focus.getByRole("heading", { level: 1, name: title })).toBeFocused();
    await back.click();
    await verifyReturn();

    const eyes = focus.getByTestId("debrief-needs-eyes").getByTestId("debrief-artifact-ref");
    await expect(eyes).toContainText("Draft recovery · v1 (superseded)", { timeout: 15_000 });
    await eyes.click();
    await expect(focus.getByTestId("focus-settled")).toContainText("Replaced with v2.");
    await expect(pane("cs_before").getByTestId("changeset-summary")).toHaveText(before);
    await expect(focus.getByRole("link", { name: /Open session/ })).toHaveAttribute("href", "?session=" + session);
    await expect(focus.getByRole("heading", { level: 1, name: title })).toBeFocused();
    await expect(back).toBeInViewport();
    await page.keyboard.press("Tab");
    await expect(back).toBeFocused();
    await page.keyboard.press("Enter");
    await verifyReturn();
    await eyes.click();
    await focus.getByTestId("focus-open-newer").click();
    await expect(pane("cs_after").getByTestId("changeset-summary")).toHaveText(after);
    expect(await daemon.artifacts(session)).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "deb_report", status: "draft" }),
      expect.objectContaining({ id: "cs_before", status: "superseded" }),
      expect.objectContaining({ id: "cs_after", status: "draft" }),
      expect.objectContaining({ id: "brief_before", status: "superseded" }),
      expect.objectContaining({ id: "brief_after", status: "draft" }),
    ]));
    expect(reviewWrites).toEqual([]);
  } finally {
    await daemon.close(info);
  }
});
