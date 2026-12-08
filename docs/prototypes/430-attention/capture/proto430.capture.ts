// #430 prototype capture: the E4 "three sessions" synthetic seed from
// attention-evidence.walkthrough.ts, default (Next-up bar OFF) mode, captured at
// 1440x900 and 420x900 in two states: the landing (lead plan is the visible
// detail) and a different waiting item open (lead is elsewhere).
// Run: OUT=<dir> pnpm --filter @deeppairing/mcp-server exec playwright test --config playwright.proto430.config.ts
import { test, expect } from "./test.js";
import { AttentionDaemon, type SeedOperation } from "./attention-walkthrough-harness.js";

const op = (session: string, route: string, body: unknown): SeedOperation => ({ session, route, body });
const register = (session: string, title: string) => op(session, "register", { title });
const research = (id: string, title: string) => ({
  id, type: "research", title,
  content: { summary: `${title}. Synthetic evidence row.`, findings: [{ category: "Evidence", title, detail: "Synthetic finding, not production work.", significance: "high" }] },
});
const plan = (id: string, title: string) => ({
  id, type: "plan", title,
  content: { summary: "Synthetic plan.", steps: Array.from({ length: 4 }, (_, i) => ({ description: `Synthetic step ${i + 1}`, reasoning: "Evidence only", files: [`synthetic/step-${i + 1}.ts`] })) },
});
const options = [
  { id: "opt_a", title: "Redis", description: "Synthetic external cache", pros: ["Fast"], cons: ["Operations"], effort: "low", risk: "low", recommendation: true },
  { id: "opt_b", title: "In-process", description: "Synthetic local cache", pros: ["Simple"], cons: ["Cold starts"], effort: "low", risk: "low", recommendation: false },
];
const decision = (session: string, id: string, title: string): SeedOperation[] => [
  op(session, "artifacts", { id, type: "decision", title, content: { title, context: title, decisionId: `${id}_record`, stakes: "high", stakesReason: "Synthetic irreversible cutover.", options } }),
  op(session, "decisions", { decisionId: `${id}_record`, artifactId: id, context: title, stakes: "high", options }),
];
const SEED: SeedOperation[] = [
  register("alpha", "Auth refactor"), op("alpha", "artifacts", plan("alpha_plan", "Auth refactor plan")), op("alpha", "artifacts", research("alpha_audit", "Auth audit")),
  register("beta", "Billing migration"), ...decision("beta", "beta_decision", "Backfill invoices before or after the cutover?"),
  register("gamma", "Docs cleanup"), op("gamma", "artifacts", research("gamma_audit", "Docs audit")), op("gamma", "artifacts", plan("gamma_plan", "Docs plan")),
];

const OUT = process.env.OUT ?? "proto430-shots";
for (const vp of [{ name: "desktop", width: 1440, height: 900 }, { name: "narrow", width: 420, height: 900 }]) {
  test.describe(vp.name, () => {
    test.use({ viewport: { width: vp.width, height: vp.height } });
    test(`E4 ${vp.name}`, async ({ page }, info) => {
      const daemon = await AttentionDaemon.create(info);
      try {
        for (const s of SEED) await daemon.post(s.session, s.route, s.body);
        await page.addInitScript(() => { localStorage.setItem("dp-next-up-bar", "0"); localStorage.setItem("dp-theme", "dark"); });
        await page.goto(`${daemon.baseURL}/?session=alpha`);
        await expect.poll(() => page.evaluate(() => {
          const s = (window as unknown as { __dpConnectionStore?: { getState(): { connected: boolean; hydrated: boolean } } }).__dpConnectionStore?.getState();
          return Boolean(s?.connected && s.hydrated);
        }), { timeout: 20_000 }).toBe(true);
        await expect(page.getByLabel("Loading artifact view")).toHaveCount(0);
        await page.waitForTimeout(800);
        await page.screenshot({ path: `${OUT}/${vp.name}-1-lead-in-view.png` });
        // Open a different waiting item (the audit), so the lead is elsewhere.
        const showAll = page.getByRole("button", { name: "Show all", exact: true });
        if (await showAll.count()) await showAll.first().click();
        const item = page.locator('[data-artifact-item="alpha_audit"]');
        if (await item.isVisible().catch(() => false)) await item.click();
        else await page.evaluate(() => (window as any).__dpArtifactStore?.getState().openArtifact("alpha_audit"));
        await expect(page.getByLabel("Loading artifact view")).toHaveCount(0);
        await page.waitForTimeout(800);
        await page.screenshot({ path: `${OUT}/${vp.name}-2-other-item-open.png` });
      } finally {
        await daemon.close(info);
      }
    });
  });
}
