import { test, expect } from "./test.js";
import { AttentionDaemon } from "./attention-walkthrough-harness.js";

/**
 * In a real browser: a presented page can't take its frame to another site,
 * before or after Run, and nothing but a real click on a link opens a tab.
 */
const OUTSIDE = "https://outside.example.com/";
// Text to the first parser, a live <meta refresh> to the second.
const REPARSED =
  '<form><math><mtext></form><form><mglyph><style></math>' +
  `<meta http-equiv="refresh" content="0;url=${OUTSIDE}reparsed"></style></mglyph></form></mtext></math></form>`;
// What the outside site would do with the frame: claim to be the page.
const FORGER = `<!doctype html><body>outside<script>setInterval(()=>parent.postMessage({dp:"open-link",href:"${OUTSIDE}tab"},"*"),100)</script>`;

for (const [name, body, run] of [
  ["before Run, through markup that changes on re-parsing", REPARSED, false],
  ["after Run, through a refresh tag", `<meta http-equiv="refresh" content="0;url=${OUTSIDE}meta"><script>window.ran = 1</script>`, true],
  ["after Run, through its own script", `<script>location.href = "${OUTSIDE}script?data=1"</script>`, true],
] as const) {
  test(`a page can't leave its frame ${name}`, async ({ page, context }, info) => {
    test.setTimeout(60_000);
    const reached: string[] = [];
    await context.route(`${OUTSIDE}**`, (r) => {
      reached.push(r.request().url());
      return r.fulfill({ contentType: "text/html", body: FORGER });
    });
    const daemon = await AttentionDaemon.create(info);
    const session = "containment";
    try {
      await daemon.post(session, "register", { title: "Containment" });
      await daemon.post(session, "artifacts", { id: "pg", type: "page", title: "Notes", content: { title: "Notes", html: `<h1>Notes</h1>${body}` } });
      await page.goto(`${daemon.baseURL}/?session=${session}`);
      const pane = page.locator('[data-dp-pane][data-artifact-id="pg"]:not([inert])');
      await expect(pane.frameLocator("iframe").locator("h1")).toHaveText("Notes", { timeout: 15_000 });
      if (run) await pane.getByRole("button", { name: /Run page/ }).click();
      await pane.locator("iframe").focus();
      await page.waitForTimeout(2_000);
      expect(reached).toEqual([]);
      expect(context.pages()).toHaveLength(1);
      await expect(page.getByTestId("page-link-notice")).toHaveCount(0);
    } finally {
      await daemon.close(info);
    }
  });
}
