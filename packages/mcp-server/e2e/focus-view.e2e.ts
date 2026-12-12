import { test, daemonBeforeAll, expect, type Page } from "./test.js";
import { execFile, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { teardownDaemon, portOf, spawnDiagnosticProcess, withSetupDiagnostics } from "./daemon-harness.js";
import { DaemonClient } from "../src/daemon/client.js";
import { evictDaemon, probeDaemonIdentity, readDaemonInfo, waitForPortRelease } from "../src/daemon/lifecycle.js";
import { projectHashOf } from "../src/project-root.js";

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
    await expect(page.getByTestId("focus-settled")).toContainText("✓ Approved.", { timeout: 15_000 });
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

test("focus link — confidence auto-approval displays a neutral outcome", async ({ page }) => {
  test.setTimeout(60_000);
  const artifactId = "code_auto";
  const authorization = { "Content-Type": "application/json", Authorization: `Bearer ${token}` };
  const seed = await fetch(`${baseURL}/api/internal/sessions/${SID}/artifacts`, {
    method: "POST",
    headers: authorization,
    body: JSON.stringify({
      id: artifactId, type: "code_change", title: "Update the batch limit",
      content: {
        filePath: "config.ts", changeType: "modify", before: "export const limit = 5;",
        after: "export const limit = 10;", reasoning: "Raise the batch limit.", confidence: "high",
      },
    }),
  });
  expect(seed.ok).toBe(true);
  const headers = { ...authorization, "X-Project-Hash": projectHashOf(projectRoot), "X-Session-Id": SID };
  const initial = await fetch(`${baseURL}/api/state`, { headers });
  expect(initial.ok).toBe(true);
  const { autonomyLevel: previous } = await initial.json() as { autonomyLevel: string };
  expect(previous).toBeTruthy();
  const setLevel = async (autonomyLevel: string) => {
    const response = await fetch(`${baseURL}/api/preferences`, {
      method: "POST", headers, body: JSON.stringify({ autonomyLevel }),
    });
    expect(response.ok).toBe(true);
  };

  try {
    await setLevel("balanced");
    const [approval] = await Promise.all([
      page.waitForResponse((response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === `/api/artifacts/${artifactId}/status`, { timeout: 30_000 }),
      openFocus(page, artifactId),
    ]);
    expect(approval.request().postDataJSON()).toMatchObject({ status: "approved", reason: "auto_confidence" });
    expect(approval.ok()).toBe(true);
    await expect(page.getByTestId("focus-settled")).toContainText("✓ Approved.");
    await expect.poll(() => storedStatus(artifactId)).toBe("approved");

    await page.reload();
    await expect(page.getByTestId("focus-settled")).toContainText("✓ Approved.", { timeout: 20_000 });
  } finally {
    await setLevel(previous);
  }
});

/**
 * #838 x #711 (Sol, PR #843) — a focus link onto a REAL standalone review that
 * ends. The warm focus tab drops its live controls for the ended notice
 * (linking the owner's `?history=`); a cold load of the same focus URL in a
 * fresh browser context — with a sibling session live, so the bootstrap binds
 * the sibling — still resolves the OWNER session, read-only, and its way out
 * opens the owner's replay in the full companion.
 */
const exec = promisify(execFile);
const packageRoot = path.resolve(__dir, "..");

async function stopProjectDaemon(root: string): Promise<void> {
  const info = readDaemonInfo(root);
  if (!info) return;
  const identity = await probeDaemonIdentity(info.port);
  if (identity) await evictDaemon(info.port, info.pid);
  await waitForPortRelease(info.port, info.pid, { expectedProjectRoot: root });
}

test("focus link on a standalone review: End from another tab, then a cold read-only reopen beside a live sibling", async ({ page, browser }) => {
  test.setTimeout(90_000);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "dp-838-end-")));
  const cliHome = path.join(root, "home");
  const project = path.join(root, "project");
  for (const dir of [cliHome, project]) fs.mkdirSync(dir);
  const manifest = JSON.parse(fs.readFileSync(path.join(packageRoot, "package.json"), "utf8")) as { bin: { deeppairing: string } };
  const entry = path.resolve(packageRoot, manifest.bin.deeppairing);
  const env: NodeJS.ProcessEnv = {
    ...process.env, HOME: cliHome, USERPROFILE: cliHome, DEEPPAIRING_NO_OPEN: "1", BROWSER: "none", CLAUDE_CONFIG_DIR: cliHome,
    DEEPPAIRING_PROJECT_ROOT: project,
  };
  for (const key of ["NODE_OPTIONS", "CLAUDE_PROJECT_DIR", "CLAUDE_CODE_SESSION_ID", "DEEPPAIRING_PING", "DEEPPAIRING_PING_URL",
    "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"]) delete env[key];

  let sibling: DaemonClient | undefined;
  const fresh = await browser.newContext();
  try {
    const file = path.join(root, "review.html");
    fs.writeFileSync(file, "<!doctype html><title>Focus End</title><h1>Focus End</h1><p>Ends from another tab.</p>", "utf8");
    const presented = JSON.parse((await exec(process.execPath, [entry, "present", "page", "--file", file], {
      cwd: project, env, timeout: 25_000,
    })).stdout) as { sessionId: string; artifactId: string; companionUrl: string };
    const owner = presented.sessionId;
    const focusUrl = new URL(presented.companionUrl);
    focusUrl.searchParams.set("artifact", presented.artifactId);
    focusUrl.searchParams.set("view", "focus");
    const pane = (p: Page) => p.locator(`[data-dp-pane][data-artifact-id="${presented.artifactId}"]`);

    // 1. Warm focus tab on the open review: live controls present.
    await page.goto(focusUrl.href);
    await expect(page.getByTestId("focus-view")).toBeVisible({ timeout: 20_000 });
    await expect(pane(page)).toHaveCount(1);
    await expect(page.locator("[data-artifact-item]")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Approve", exact: true })).toBeVisible({ timeout: 15_000 });

    // 2. End the review from a second tab (the full companion's real control).
    const second = await page.context().newPage();
    await second.goto(presented.companionUrl);
    await second.getByRole("button", { name: "End review…", exact: true }).click({ timeout: 20_000 });
    const endResponse = second.waitForResponse((response) =>
      new URL(response.url()).pathname === `/api/sessions/${owner}/end-review` && response.request().method() === "POST");
    await second.getByRole("button", { name: "End review", exact: true }).click();
    expect((await endResponse).ok()).toBe(true);
    await second.close();

    // 3. The warm focus tab hears End: live controls gone, history link to the owner.
    await expect(page.getByTestId("focus-review-ended")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText("This review has ended")).toBeVisible();
    await expect(page.getByTestId("focus-view")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Approve", exact: true })).toHaveCount(0);
    await expect(page.getByTestId("focus-review-history")).toHaveAttribute("href", `?history=${encodeURIComponent(owner)}`);

    // 4. A sibling session goes live in the same daemon: the cold bootstrap
    //    binds it by default, so only the focus link can name the owner.
    const info = readDaemonInfo(project);
    if (!info?.authToken) throw new Error("CLI daemon did not publish its authentication token");
    sibling = new DaemonClient(info.port, `session_${randomUUID()}`, project, info.authToken);
    await sibling.register({ expectedProjectRoot: project, project: "Sibling project" });

    // 5. The original focus URL in a fresh context: read-only owner replay.
    const cold = await fresh.newPage();
    await cold.goto(focusUrl.href);
    await expect(cold.getByTestId("focus-view")).toBeVisible({ timeout: 20_000 });
    await expect(cold.getByTestId("focus-replay")).toBeVisible();
    await expect(pane(cold)).toHaveCount(1);
    await expect(cold.locator("[data-artifact-item]")).toHaveCount(0);
    await expect(cold.getByRole("button", { name: "Approve", exact: true })).toHaveCount(0);
    // No companion deep-link side effects leaked into the focus view (#841 gates).
    await expect(cold.getByText("Artifact not found in this session")).toHaveCount(0);
    await expect(cold.getByText("That artifact is closed")).toHaveCount(0);
    const escape = cold.getByTestId("focus-replay-return");
    await expect(escape).toHaveAttribute(
      "href", `?session=${encodeURIComponent(owner)}&artifact=${encodeURIComponent(presented.artifactId)}`,
    );

    // 6. The way out lands on the OWNER's replay in the full companion, still read-only.
    await escape.click();
    await expect(cold.locator(`[data-dp-pane][data-artifact-id="${presented.artifactId}"]:not([inert])`)).toBeVisible({ timeout: 20_000 });
    await expect(cold.getByText("⏸ Replay — read-only").first()).toBeVisible();
    await expect(cold.getByRole("button", { name: "Approve", exact: true })).toHaveCount(0);
  } finally {
    await fresh.close();
    if (sibling) await sibling.unregister().catch(() => {});
    await stopProjectDaemon(project);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
