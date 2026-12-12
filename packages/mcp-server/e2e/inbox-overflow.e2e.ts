import { test, daemonBeforeAll, expect, type Page, type Locator } from "./test.js";
import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { teardownDaemon, portOf, spawnDiagnosticProcess, withSetupDiagnostics } from "./daemon-harness.js";

/**
 * #848 (Sol/Astra) — every target in the inbox stays reachable when it
 * overflows: 8 live projects and 20 pending rows, on a short laptop
 * (1280x640) and a phone (390x844), by keyboard and by touch. The whole
 * surface shares one scroll budget, so the LAST pending row and the LAST
 * project must both come into view and be hit-testable.
 */
const __dir = path.dirname(fileURLToPath(import.meta.url));
const daemonJs = path.resolve(__dir, "../dist/daemon/index.js");

const portBase = Number(process.env.DEEPPAIRING_PORT_BASE);
test.skip(!Number.isInteger(portBase) || portBase < 29_000, "needs DEEPPAIRING_PORT_BASE >= 29000");

interface Running { proc: ChildProcess; root: string; base: string; token: string }
let root: string;
let home: string;
const daemons: Running[] = [];
const procs: ChildProcess[] = [];

const NAMES = [
  "auth-service", "billing-api", "mobile-app", "docs-site",
  "search-indexer", "notifications", "analytics-pipeline", "admin-console",
];
// 20 pending rows across 8 projects; the first project is the tab's own.
const PER_PROJECT = [3, 3, 3, 3, 2, 2, 2, 2];

async function waitForDaemon(projectRoot: string): Promise<{ base: string; token: string }> {
  const daemonJson = path.join(projectRoot, ".deeppairing", "daemon.json");
  for (let i = 0; i < 160; i++) {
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

daemonBeforeAll(() => procs, async (testInfo) => {
  test.setTimeout(120_000);
  if (!fs.existsSync(daemonJs)) throw new Error(`dist/daemon/index.js missing at ${daemonJs} — run \`pnpm build\` first.`);
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "dp-848-overflow-")));
  home = path.join(root, "home");
  fs.mkdirSync(home);
  for (const [n, name] of NAMES.entries()) {
    const projectRoot = path.join(root, name);
    fs.mkdirSync(projectRoot);
    const proc = spawnDiagnosticProcess(process.execPath, [daemonJs], {
      env: { ...process.env, HOME: home, USERPROFILE: home, DEEPPAIRING_PROJECT_ROOT: projectRoot, DEEPPAIRING_NO_OPEN: "1", BROWSER: "none" },
    });
    procs.push(proc);
    const d = await withSetupDiagnostics(proc, testInfo, () => waitForDaemon(projectRoot));
    const running = { proc, root: projectRoot, ...d };
    daemons.push(running);
    const h = { "Content-Type": "application/json", Authorization: `Bearer ${d.token}` };
    const post = async (route: string, body: unknown) => {
      const r = await fetch(`${d.base}/api/internal/sessions/s_${n}/${route}`, { method: "POST", headers: h, body: JSON.stringify(body) });
      if (!r.ok) throw new Error(`seed ${route} failed: ${r.status}`);
    };
    await post("register", { title: `${name} work` });
    for (let i = 0; i < PER_PROJECT[n]!; i++) {
      await post("artifacts", {
        id: `${name}-${i}`, type: i % 2 === 0 ? "plan" : "spec",
        title: `${name}: step ${i + 1} of the migration that needs your review`,
        content: i % 2 === 0
          ? { estimatedChanges: 1, steps: [{ description: "Do it", reasoning: "Because" }] }
          : { objective: "Spec it", requirements: [] },
      });
    }
    await post("flush", {});
  }
});

test.afterAll(async () => {
  for (const d of daemons) await teardownDaemon(d.proc, portOf(d.base));
  try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
});

async function openInbox(page: Page): Promise<Locator> {
  await page.goto(`${daemons[0]!.base}/?session=s_0`);
  await expect(page.getByTestId("inbox-count")).toHaveText("20", { timeout: 30_000 });
  await page.getByTestId("project-switcher").click();
  const dialog = page.getByTestId("inbox-dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId("inbox-row")).toHaveCount(20);
  await expect(dialog.getByTestId("inbox-projects").getByRole("button")).toHaveCount(8);
  return dialog;
}

/** The dialog fits the viewport, and its content overflows it (so it must scroll). */
async function expectBoundedAndOverflowing(page: Page, dialog: Locator): Promise<void> {
  const vp = page.viewportSize()!;
  const box = (await dialog.boundingBox())!;
  expect(box.y + box.height).toBeLessThanOrEqual(vp.height);
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(vp.width);
  const overflows = await dialog.evaluate((el) => el.scrollHeight > el.clientHeight + 10);
  expect(overflows).toBe(true);
}

/** In view AND the topmost element at its centre (not under the pinned header). */
async function expectHittable(page: Page, target: Locator): Promise<void> {
  await expect(target).toBeInViewport();
  const hit = await target.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return !!top && (top === el || el.contains(top));
  });
  expect(hit).toBe(true);
}

const VIEWPORTS = [
  { name: "short laptop", width: 1280, height: 640 },
  { name: "phone", width: 390, height: 844 },
] as const;

for (const vp of VIEWPORTS) {
  test(`keyboard reaches the last row and the last project (${vp.name})`, async ({ page }) => {
    await page.setViewportSize({ width: vp.width, height: vp.height });
    const dialog = await openInbox(page);
    await expectBoundedAndOverflowing(page, dialog);
    const lastRow = dialog.getByTestId("inbox-row").last();
    const lastProject = dialog.getByTestId("inbox-projects").getByRole("button").last();
    const lastRowId = await lastRow.getAttribute("data-artifact-id");
    const lastProjectText = (await lastProject.textContent()) ?? "";

    let sawRow = false;
    let sawProject = false;
    for (let i = 0; i < 80 && !sawProject; i++) {
      await page.keyboard.press("Tab");
      const focused = await page.evaluate(() => {
        const el = document.activeElement as HTMLElement | null;
        return { id: el?.getAttribute("data-artifact-id") ?? null, text: el?.textContent ?? "", inProjects: !!el?.closest("[data-testid=inbox-projects]") };
      });
      if (focused.id === lastRowId) {
        sawRow = true;
        await expectHittable(page, lastRow);
      }
      if (focused.inProjects && focused.text === lastProjectText) {
        sawProject = true;
        await expectHittable(page, lastProject);
      }
    }
    expect(sawRow, "Tab reached the last pending row").toBe(true);
    expect(sawProject, "Tab reached the last project").toBe(true);
  });

  test(`touch scrolling reaches the last row and the last project (${vp.name})`, async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, hasTouch: true });
    const page = await context.newPage();
    try {
      const dialog = await openInbox(page);
      await expectBoundedAndOverflowing(page, dialog);
      const box = (await dialog.boundingBox())!;
      const cdp = await context.newCDPSession(page);
      // A real finger drag (touchStart → touchMoves → touchEnd), upward by
      // `distance` px, inside the sheet.
      const x = Math.round(box.x + box.width / 2);
      const startY = Math.round(box.y + box.height * 0.85);
      const touch = (type: "touchStart" | "touchMove" | "touchEnd", y: number) =>
        cdp.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x, y }] });
      const swipe = async (distance: number) => {
        await touch("touchStart", startY);
        for (let y = startY - 10; y >= startY - distance; y -= 10) await touch("touchMove", y);
        await touch("touchEnd", startY - distance);
        await page.waitForTimeout(50);
      };
      const lastRow = dialog.getByTestId("inbox-row").last();
      const lastProject = dialog.getByTestId("inbox-projects").getByRole("button").last();
      // Swipe up until the last row shows, then on to the end of the list.
      for (let i = 0; i < 10 && !(await lastRow.evaluate((el) => {
        const r = el.getBoundingClientRect();
        return r.bottom <= window.innerHeight && r.top >= 0;
      })); i++) await swipe(Math.round(box.height * 0.5));
      await expectHittable(page, lastRow);
      for (let i = 0; i < 10; i++) await swipe(Math.round(box.height * 0.6));
      await expectHittable(page, lastProject);
      // The page itself did not scroll away under the sheet.
      expect(await page.evaluate(() => window.scrollY)).toBe(0);
    } finally {
      await context.close();
    }
  });
}

// #871 (Sol) — follow the LAST target all the way: the row that was hardest to
// reach must land on the right project, worker (session) and artifact.
test("the last pending row opens the right project, worker and artifact", async ({ page, context }) => {
  await page.setViewportSize({ width: 1280, height: 640 });
  const dialog = await openInbox(page);
  const lastRow = dialog.getByTestId("inbox-row").last();
  await lastRow.scrollIntoViewIfNeeded();
  const artifactId = (await lastRow.getAttribute("data-artifact-id"))!;
  const name = artifactId.replace(/-\d+$/, "");
  const n = NAMES.indexOf(name);
  expect(n, `last row ${artifactId} belongs to a seeded project`).toBeGreaterThan(0);
  const target = daemons[n]!;

  const verified = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/inbox/verify");
  await lastRow.click();
  expect(await (await verified).json()).toEqual({ verified: true });
  const openPeer = dialog.getByTestId("inbox-open-peer");
  await expect(openPeer).toHaveText(`Open in ${name} ↗`);
  const [peerTab] = await Promise.all([context.waitForEvent("page"), openPeer.click()]);
  await peerTab.waitForURL(`${target.base}/?session=s_${n}&artifact=${artifactId}&view=focus`);
  await expect(peerTab.getByTestId("focus-view")).toBeVisible({ timeout: 20_000 });
  // The artifact...
  await expect(peerTab.locator("[data-dp-pane]")).toHaveAttribute("data-artifact-id", artifactId);
  await expect(peerTab.getByTestId("focus-view")).toContainText(`${name}: step`);
  // ...in the right worker (session) of the right project.
  await expect.poll(() => peerTab.evaluate(() => {
    const st = (window as unknown as { __dpConnectionStore?: { getState(): { sessionId: string | null; projectRoot: string | null } } })
      .__dpConnectionStore?.getState();
    return { sessionId: st?.sessionId ?? null, projectRoot: st?.projectRoot ?? null };
  }), { timeout: 15_000 }).toEqual({ sessionId: `s_${n}`, projectRoot: target.root });
  expect(await peerTab.evaluate(() => window.opener)).toBeNull();
  await peerTab.close();
});
