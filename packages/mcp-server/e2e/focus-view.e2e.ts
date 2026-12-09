import { test, daemonBeforeAll, expect, type Page } from "./test.js";
import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { teardownDaemon, portOf, spawnDiagnosticProcess, withSetupDiagnostics } from "./daemon-harness.js";

/**
 * #838 — the focus view in a real browser: open a focus link
 * (`?session=&artifact=&view=focus`) for a plan and for a decision, at desktop
 * and phone widths, and respond through the real controls. Asserts the page
 * shows ONE artifact with no sidebar, that the response lands in the daemon's
 * store, and that the page settles to name the outcome.
 */
const __dir = path.dirname(fileURLToPath(import.meta.url));
const daemonJs = path.resolve(__dir, "../dist/daemon/index.js");

let proc: ChildProcess | undefined;
let projectRoot: string;
let home: string;
let baseURL: string;
let token: string;

const SID = "focus";
const OPTIONS = [
  { id: "o_mw", title: "In the auth middleware", description: "One place for the check", pros: ["central"], cons: ["coupling"], effort: "low", risk: "low", recommendation: true },
  { id: "o_route", title: "Per route", description: "Each handler checks", pros: ["explicit"], cons: ["repetitive"], effort: "medium", risk: "medium", recommendation: false },
  { id: "o_gw", title: "In a gateway", description: "Outside the app", pros: ["isolated"], cons: ["new infra"], effort: "high", risk: "medium", recommendation: false },
];
const WIDTHS = [
  { name: "desktop", width: 1440, height: 900 },
  { name: "phone", width: 390, height: 844 },
] as const;

async function waitForDaemon(root: string): Promise<{ base: string; token: string }> {
  const daemonJson = path.join(root, ".deeppairing", "daemon.json");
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
  throw new Error("daemon did not come up");
}

daemonBeforeAll(() => [proc], async (testInfo) => {
  if (!fs.existsSync(daemonJs)) {
    throw new Error(`dist/daemon/index.js missing at ${daemonJs} — run \`pnpm build\` before the e2e suite.`);
  }
  home = fs.mkdtempSync(path.join(os.tmpdir(), "dp-838-home-"));
  projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dp-838-"));
  proc = spawnDiagnosticProcess(process.execPath, [daemonJs], {
    env: { ...process.env, HOME: home, DEEPPAIRING_PROJECT_ROOT: projectRoot, DEEPPAIRING_NO_OPEN: "1", BROWSER: "none" },
  });
  const daemon = await withSetupDiagnostics(proc, testInfo, () => waitForDaemon(projectRoot));
  baseURL = daemon.base;
  token = daemon.token;
  const h = { "Content-Type": "application/json", Authorization: `Bearer ${token}` };
  const post = (route: string, body: unknown) =>
    fetch(`${baseURL}/api/internal/sessions/${SID}/${route}`, { method: "POST", headers: h, body: JSON.stringify(body) })
      .then((r) => { if (!r.ok) throw new Error(`seed ${route} failed: ${r.status}`); });

  await post("register", { title: "Auth refactor" });
  // One plan + one decision per width: responding settles them.
  for (const w of WIDTHS) {
    await post("artifacts", {
      id: `plan_${w.name}`, type: "plan", title: `Refactor the auth flow (${w.name})`, presentedBy: "api-agent",
      content: { estimatedChanges: 3, steps: [
        { description: "Extract the token check", reasoning: "One place to audit" },
        { description: "Move session refresh", reasoning: "Keeps the middleware thin" },
        { description: "Add tests", reasoning: "Pin the behavior" },
      ] },
    });
    await post("artifacts", {
      id: `dec_${w.name}`, type: "decision", title: `Where should the auth check live? (${w.name})`,
      content: { context: "We need one home for it.", decisionId: `d_${w.name}`, stakes: "high", options: OPTIONS },
    });
    await post("decisions", { decisionId: `d_${w.name}`, artifactId: `dec_${w.name}`, context: "We need one home for it.", stakes: "high", options: OPTIONS });
  }
});

test.afterAll(async () => {
  await teardownDaemon(proc, portOf(baseURL));
  for (const dir of [projectRoot, home]) {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  }
});

async function storedStatus(id: string): Promise<string | undefined> {
  const r = await fetch(`${baseURL}/api/internal/sessions/${SID}/artifacts`, { headers: { Authorization: `Bearer ${token}` } });
  const { artifacts } = (await r.json()) as { artifacts: Array<{ id: string; status: string }> };
  return artifacts.find((a) => a.id === id)?.status;
}

async function openFocus(page: Page, artifactId: string): Promise<void> {
  await page.goto(`${baseURL}/?session=${SID}&artifact=${artifactId}&view=focus`);
  await expect(page.getByTestId("focus-view")).toBeVisible({ timeout: 20_000 });
  // One artifact, no sidebar or queue.
  await expect(page.locator("[data-artifact-item]")).toHaveCount(0);
  await expect(page.locator("[data-dp-pane]")).toHaveCount(1);
  await expect(page.locator("[data-dp-pane]")).toHaveAttribute("data-artifact-id", artifactId);
}

for (const w of WIDTHS) {
  test(`focus link — plan: approve (${w.name})`, async ({ page }) => {
    await page.setViewportSize({ width: w.width, height: w.height });
    await openFocus(page, `plan_${w.name}`);
    await expect(page.getByRole("heading", { level: 1, name: `Refactor the auth flow (${w.name})` })).toBeVisible();
    await expect(page.getByTestId("focus-worker")).toHaveText("worker: api-agent");
    await expect(page.getByTestId("focus-needed")).toContainText("api-agent picks this up at its next check-in");
    await expect(page.getByTestId("focus-open-full")).toHaveAttribute("href", `?session=${SID}&artifact=plan_${w.name}`);

    await page.getByRole("button", { name: "Approve", exact: true }).click();
    await expect(page.getByTestId("focus-settled")).toContainText("You approved this.", { timeout: 15_000 });
    await expect.poll(() => storedStatus(`plan_${w.name}`), { timeout: 10_000 }).toBe("approved");
  });

  test(`focus link — decision: pick an option (${w.name})`, async ({ page }) => {
    await page.setViewportSize({ width: w.width, height: w.height });
    await openFocus(page, `dec_${w.name}`);
    await expect(page.getByTestId("focus-needed")).toContainText("Pick one of 3 options");

    // Discuss stays in the header row; on a phone it is icon-only, named by its aria-label.
    const discuss = page.getByRole("button", { name: "Expand to discuss this decision" });
    await expect(discuss).toBeVisible();
    const header = page.getByText("Let's think this through", { exact: true });
    const [d, hd] = [await discuss.boundingBox(), await header.boundingBox()];
    expect(d && hd && Math.abs((d.y + d.height / 2) - (hd.y + hd.height / 2)) < 12, "Discuss sits on the header row").toBe(true);
    if (w.name === "phone") await expect(discuss.getByText("Discuss", { exact: true })).toBeHidden();
    else await expect(discuss.getByText("Discuss", { exact: true })).toBeVisible();

    await page.getByRole("button", { name: "Select Per route", exact: true }).click();
    await expect(page.getByTestId("focus-settled")).toContainText("You picked “Per route”.", { timeout: 15_000 });
    await expect(page.getByTestId("focus-settled")).toContainText("The agent picks this up at its next check-in.");
    await expect.poll(() => storedStatus(`dec_${w.name}`), { timeout: 10_000 }).toBe("approved");
  });
}
