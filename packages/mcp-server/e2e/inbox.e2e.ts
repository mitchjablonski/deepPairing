import { test, daemonBeforeAll, expect, type Page } from "./test.js";
import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { teardownDaemon, portOf, spawnDiagnosticProcess, withSetupDiagnostics } from "./daemon-harness.js";

/**
 * #848 — the cross-project inbox in a real browser, across REAL daemons that
 * share one (temp) HOME and so one project registry:
 *   alpha  — the tab we look from (a draft plan);
 *   beta   — a live peer (a high-stakes decision + findings);
 *   gamma  — registered, has a draft decision on disk, daemon stopped (offline).
 * One amber count; rows deep-link (peer → new tab at its focus view); an item
 * answered in the peer's tab, or in this tab, leaves the inbox.
 *
 * Screenshots land in docs/screenshots/848/ when DP_CAPTURE_848=1.
 */
const __dir = path.dirname(fileURLToPath(import.meta.url));
const daemonJs = path.resolve(__dir, "../dist/daemon/index.js");
const shots = path.resolve(__dir, "../../../docs/screenshots/848");
const capture = process.env.DP_CAPTURE_848 === "1";

interface Running {
  proc: ChildProcess;
  root: string;
  base: string;
  token: string;
}

let root: string;
let home: string;
const daemons: Record<string, Running> = {};
const procs: ChildProcess[] = [];

async function waitForDaemon(projectRoot: string): Promise<{ base: string; token: string }> {
  const daemonJson = path.join(projectRoot, ".deeppairing", "daemon.json");
  for (let i = 0; i < 120; i++) {
    try {
      const info = JSON.parse(fs.readFileSync(daemonJson, "utf-8"));
      if (info.port && info.authToken) {
        const res = await fetch(`http://localhost:${info.port}/api/daemon-info`);
        if (res.ok) return { base: `http://localhost:${info.port}`, token: info.authToken };
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`daemon did not come up for ${projectRoot}`);
}

async function start(name: string, testInfo: Parameters<Parameters<typeof daemonBeforeAll>[1]>[0]): Promise<Running> {
  const projectRoot = path.join(root, name);
  fs.mkdirSync(projectRoot, { recursive: true });
  const proc = spawnDiagnosticProcess(process.execPath, [daemonJs], {
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      DEEPPAIRING_PROJECT_ROOT: projectRoot,
      DEEPPAIRING_NO_OPEN: "1",
      BROWSER: "none",
    },
  });
  procs.push(proc);
  const d = await withSetupDiagnostics(proc, testInfo, () => waitForDaemon(projectRoot));
  return { proc, root: projectRoot, base: d.base, token: d.token };
}

async function seed(d: Running, sid: string, title: string, artifacts: Array<Record<string, unknown>>, decisions: Array<Record<string, unknown>> = []): Promise<void> {
  const h = { "Content-Type": "application/json", Authorization: `Bearer ${d.token}` };
  const post = async (route: string, body: unknown) => {
    const r = await fetch(`${d.base}/api/internal/sessions/${sid}/${route}`, { method: "POST", headers: h, body: JSON.stringify(body) });
    if (!r.ok) throw new Error(`seed ${route} failed: ${r.status} ${await r.text()}`);
  };
  await post("register", { title });
  for (const a of artifacts) await post("artifacts", a);
  for (const dec of decisions) await post("decisions", dec);
  await post("flush", {});
}

const OPTIONS = [
  { id: "o_redis", title: "In Redis", description: "Shared, expiring", pros: ["shared"], cons: ["ops"], effort: "low", risk: "low", recommendation: true },
  { id: "o_pg", title: "In Postgres", description: "Next to the ledger", pros: ["transactional"], cons: ["slower"], effort: "medium", risk: "low", recommendation: false },
];

// Three daemons sweep each other's window: keep it far from the canonical
// 3847-3974 range (playwright.config derives >= 33000 unless overridden).
const portBase = Number(process.env.DEEPPAIRING_PORT_BASE);
test.skip(!Number.isInteger(portBase) || portBase < 29_000, "needs DEEPPAIRING_PORT_BASE >= 29000");

daemonBeforeAll(() => procs, async (testInfo) => {
  if (!fs.existsSync(daemonJs)) {
    throw new Error(`dist/daemon/index.js missing at ${daemonJs} — run \`pnpm build\` before the e2e suite.`);
  }
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "dp-848-")));
  home = path.join(root, "home");
  fs.mkdirSync(home);

  // gamma first: seeded, then stopped — registered, on disk, offline.
  const gamma = await start("docs-site", testInfo);
  await seed(gamma, "s_gamma", "Versioned docs", [
    { id: "dec_gamma", type: "decision", title: "Versioned docs: subpaths or subdomains?",
      content: { context: "Pick a scheme.", decisionId: "d_gamma", stakes: "medium", options: OPTIONS } },
  ], [{ decisionId: "d_gamma", artifactId: "dec_gamma", context: "Pick a scheme.", stakes: "medium", options: OPTIONS }]);
  await teardownDaemon(gamma.proc, portOf(gamma.base));

  daemons.beta = await start("billing-api", testInfo);
  await seed(daemons.beta, "s_beta", "Stripe webhook retries", [
    { id: "dec_beta", type: "decision", title: "Where should idempotency keys live?", presentedBy: "api-agent",
      content: { context: "Retries must be safe.", decisionId: "d_beta", stakes: "high", options: OPTIONS } },
    { id: "res_beta", type: "research", title: "Webhook retry audit",
      content: { question: "How do retries behave?", findings: [{ category: "pattern", title: "Retries", detail: "At least once.", significance: "medium" }] } },
  ], [{ decisionId: "d_beta", artifactId: "dec_beta", context: "Retries must be safe.", stakes: "high", options: OPTIONS }]);

  daemons.alpha = await start("auth-service", testInfo);
  await seed(daemons.alpha, "s_alpha", "Auth refactor", [
    { id: "plan_alpha", type: "plan", title: "Move the session-TTL refresh into the auth middleware",
      content: { estimatedChanges: 2, steps: [
        { description: "Extract the TTL check", reasoning: "One place to audit" },
        { description: "Call it from the middleware", reasoning: "Every request refreshes" },
      ] } },
  ]);
});

test.afterAll(async () => {
  for (const d of Object.values(daemons)) await teardownDaemon(d.proc, portOf(d.base));
  try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
});

const count = (page: Page) => page.getByTestId("inbox-count");
const row = (page: Page, id: string) => page.locator(`[data-testid="inbox-row"][data-artifact-id="${id}"]`);

async function openInbox(page: Page): Promise<void> {
  if (!(await page.getByTestId("inbox-panel").isVisible())) await page.getByTestId("project-switcher").click();
  await expect(page.getByTestId("inbox-panel")).toBeVisible();
}

async function closeInbox(page: Page): Promise<void> {
  if (await page.getByTestId("inbox-panel").isVisible()) await page.keyboard.press("Escape");
  await expect(page.getByTestId("inbox-panel")).toBeHidden();
}

async function shot(page: Page, name: string): Promise<void> {
  if (!capture) return;
  fs.mkdirSync(shots, { recursive: true });
  await page.screenshot({ path: path.join(shots, name) });
}

test("one amber count; peer rows open the peer's focus view; answered items leave", async ({ page, context }) => {
  test.setTimeout(120_000);
  const alpha = daemons.alpha!;
  const beta = daemons.beta!;

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${alpha.base}/?session=s_alpha`);
  // alpha plan + beta decision + beta findings. gamma is offline: listed, not counted.
  await expect(count(page)).toHaveText("3", { timeout: 30_000 });
  await expect(count(page)).toHaveAttribute("aria-label", "3 items need you across 2 projects");
  // The Threads button no longer carries a second amber number.
  await expect(page.getByTestId("open-context-bank")).toHaveText("Threads");

  await openInbox(page);
  const blocking = page.getByRole("region", { name: "Decisions and approvals" });
  await expect(blocking.getByTestId("inbox-row")).toHaveCount(2);
  await expect(row(page, "dec_beta")).toContainText("Pick an option");
  await expect(row(page, "dec_beta")).toContainText("high stakes");
  await expect(row(page, "dec_beta")).toContainText("api-agent");
  await expect(row(page, "dec_beta")).toHaveAttribute("data-dest", "peer");
  await expect(row(page, "plan_alpha")).toHaveAttribute("data-dest", "here");
  await expect(page.getByRole("region", { name: "Review when you can" }).getByTestId("inbox-row")).toHaveCount(1);
  const offline = page.getByRole("region", { name: "Unreachable projects" });
  await expect(offline.getByTestId("inbox-row")).toHaveAttribute("data-dest", "offline");
  await expect(offline).toContainText("Couldn't reach docs-site. Refresh to retry");
  await shot(page, "inbox-dark-desktop.png");

  // 1. Answer the peer's decision in ITS tab, opened from the row — after the
  //    click-time identity check this page's daemon runs against beta's port.
  const verified = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/inbox/verify");
  await row(page, "dec_beta").click();
  expect(await (await verified).json()).toEqual({ verified: true });
  // The panel stays open and offers a real link; the human's click opens it.
  const openPeer = page.getByTestId("inbox-open-peer");
  await expect(openPeer).toHaveText("Open in billing-api ↗");
  await expect(openPeer).toHaveAttribute("rel", "noopener noreferrer");
  const [peerTab] = await Promise.all([context.waitForEvent("page"), openPeer.click()]);
  await peerTab.waitForURL(`${beta.base}/?session=s_beta&artifact=dec_beta&view=focus`);
  await expect(peerTab.getByTestId("focus-view")).toBeVisible({ timeout: 20_000 });
  await expect(peerTab.locator("[data-dp-pane]")).toHaveAttribute("data-artifact-id", "dec_beta");
  // noopener: the peer page has no handle back to this one.
  expect(await peerTab.evaluate(() => window.opener)).toBeNull();
  await peerTab.getByRole("button", { name: "Select In Postgres", exact: true }).click();
  await expect(peerTab.getByTestId("focus-settled")).toContainText("You picked", { timeout: 15_000 });
  await peerTab.close();

  // Back here, a refresh drops it (the peer's disk is the source).
  await openInbox(page);
  await expect(async () => {
    await page.getByTestId("inbox-refresh").click();
    await expect(row(page, "dec_beta")).toHaveCount(0, { timeout: 1_000 });
  }).toPass({ timeout: 20_000, intervals: [2_500] });
  await expect(count(page)).toHaveText("2");

  // 2. Answer this project's plan here: the row opens it in place, and the
  //    count drops the moment the live store hears the verdict.
  await row(page, "plan_alpha").click();
  await expect(page.getByTestId("inbox-panel")).toBeHidden();
  await page.getByRole("button", { name: "Approve", exact: true }).first().click();
  await expect(count(page)).toHaveText("1", { timeout: 15_000 });
  await openInbox(page);
  await expect(row(page, "plan_alpha")).toHaveCount(0);
  await expect(row(page, "res_beta")).toHaveCount(1);
  await shot(page, "inbox-dark-desktop-after.png");
  await closeInbox(page);
});

test("phone and light theme", async ({ page }) => {
  const alpha = daemons.alpha!;
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${alpha.base}/?session=s_alpha`);
  await expect(page.getByTestId("project-switcher")).toBeVisible({ timeout: 30_000 });
  await openInbox(page);
  // The sheet stays inside the viewport.
  const box = await page.getByRole("dialog", { name: "Needs you, across projects" }).boundingBox();
  expect(box && box.x >= 0 && box.x + box.width <= 390).toBe(true);
  await shot(page, "inbox-dark-phone.png");

  await page.evaluate(() => localStorage.setItem("dp-theme", "light"));
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.reload();
  await expect(page.getByTestId("project-switcher")).toBeVisible({ timeout: 30_000 });
  await openInbox(page);
  await shot(page, "inbox-light-desktop.png");
});

test("the companion page alone holds the companion credential; the bearer alone gets counts", async ({ page }) => {
  const alpha = daemons.alpha!;
  const html = await (await fetch(`${alpha.base}/`)).text();
  expect(html).toMatch(/window\.__dpCompanionToken = "[0-9a-f]{64}"/);
  expect(fs.readFileSync(path.join(alpha.root, ".deeppairing", "daemon.json"), "utf8")).not.toContain("__dpCompanionToken");
  const companion = /window\.__dpCompanionToken = "([0-9a-f]{64})"/.exec(html)![1]!;
  expect(fs.readFileSync(path.join(alpha.root, ".deeppairing", "daemon.json"), "utf8")).not.toContain(companion);
  const hash = ((await (await fetch(`${alpha.base}/api/daemon-info`)).json()) as { projectHash: string }).projectHash;
  const wrapperView = await (await fetch(`${alpha.base}/api/inbox`, {
    headers: { Authorization: `Bearer ${alpha.token}`, "X-Project-Hash": hash },
  })).json() as Record<string, unknown>;
  expect(wrapperView.scope).toBe("counts");
  expect(wrapperView).not.toHaveProperty("items");
  // The page itself removed the credential from window after its first read.
  await page.goto(`${alpha.base}/?session=s_alpha`);
  await expect(page.getByTestId("project-switcher")).toBeVisible({ timeout: 30_000 });
  expect(await page.evaluate(() => (window as unknown as { __dpCompanionToken?: string }).__dpCompanionToken)).toBeUndefined();
});

test("a link whose project no longer owns the port binds nothing", async ({ page }) => {
  const alpha = daemons.alpha!;
  await page.goto(`${alpha.base}/?session=s_alpha&artifact=plan_alpha&view=focus&project=ffffffff`);
  await expect(page.getByText("This port now serves a different project")).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId("focus-view")).toHaveCount(0);
  expect(new URL(page.url()).search).toBe("");
});
