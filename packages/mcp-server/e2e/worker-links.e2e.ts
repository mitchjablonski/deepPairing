import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { AttentionDaemon } from "./attention-walkthrough-harness.js";
import { expect, test, type Page, type TestInfo } from "./test.js";

const exec = promisify(execFile);

// #837 — start at the real MCP and CLI entry points without contacting a model.
function workerEnv(daemon: AttentionDaemon) {
  return {
    HOME: daemon.home,
    USERPROFILE: daemon.home,
    CLAUDE_CONFIG_DIR: daemon.home,
    DEEPPAIRING_NO_OPEN: "1",
    DEEPPAIRING_PORT_BASE: process.env.DEEPPAIRING_PORT_BASE!,
    DEEPPAIRING_PORT_SPAN: process.env.DEEPPAIRING_PORT_SPAN!,
  };
}

async function connectWorker(daemon: AttentionDaemon, client: Client, nativeId?: string, label?: string) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL("../dist/standalone.js", import.meta.url))],
    cwd: daemon.project,
    env: {
      ...workerEnv(daemon),
      CLAUDE_PROJECT_DIR: daemon.project,
      ...(label ? { DEEPPAIRING_SESSION_LABEL: label } : {}),
      ...(nativeId === undefined ? {} : { CLAUDE_CODE_SESSION_ID: nativeId }),
    },
    stderr: "ignore",
  });
  await client.connect(transport, { timeout: 15_000 });
  const baseSession = `session_${path.basename(daemon.project)}_${daemon.hash}`;
  return nativeId === undefined ? baseSession : `${baseSession}_${nativeId}`;
}

function pageHtml(title: string, body: string) {
  return `<!doctype html><title>${title}</title><h1>${title}</h1><p>${body}</p>`;
}

function presentTool(client: Client, title: string, body: string) {
  return client.callTool({
    name: "present_page",
    arguments: { title, html: pageHtml(title, body) },
  }, undefined, { timeout: 15_000 });
}

type ArtifactReceipt = { artifactId: string; artifactUrl: string };
type Receipt = ArtifactReceipt & { title: string; session: string };

function checkReceipt(daemon: AttentionDaemon, receipt: ArtifactReceipt, session: string, title: string): Receipt {
  const url = new URL(receipt.artifactUrl);
  expect(url.origin).toBe("http://localhost:" + new URL(daemon.baseURL).port);
  expect(receipt.artifactId).toMatch(/^art_/);
  expect(url.searchParams.get("artifact")).toBe(receipt.artifactId);
  expect(url.searchParams.get("session")).toBe(session);
  return { title, artifactId: receipt.artifactId, artifactUrl: receipt.artifactUrl, session };
}

async function present(daemon: AttentionDaemon, client: Client, session: string, title: string) {
  const result = await presentTool(client, title, "Review this change.");
  expect(result.isError).not.toBe(true);
  return checkReceipt(daemon, result.structuredContent as ArtifactReceipt, session, title);
}

async function presentStandalone(daemon: AttentionDaemon, title: string, body: string) {
  const file = path.join(daemon.root, "standalone.html");
  await fs.writeFile(file, pageHtml(title, body), "utf8");
  const entry = fileURLToPath(new URL("../dist/cli/init.js", import.meta.url));
  const { stdout } = await exec(process.execPath, [entry, "present", "page", "--file", file], {
    cwd: daemon.project,
    env: {
      ...workerEnv(daemon),
      DEEPPAIRING_PROJECT_ROOT: daemon.project,
      SystemRoot: process.env.SystemRoot,
    },
    timeout: 25_000,
  });
  const receipt = JSON.parse(stdout) as ArtifactReceipt & { sessionId: string };
  expect(receipt.sessionId).toMatch(new RegExp(`^review_${daemon.hash}_[0-9a-f-]{36}$`));
  return checkReceipt(daemon, receipt, receipt.sessionId, title);
}

async function checkLink(page: Page, own: Receipt, all: readonly Receipt[]) {
  await page.setViewportSize({ width: 1440, height: 900 });
  const menu = page.getByTestId("agents-filter-menu");
  const rows = page.getByTestId("sidebar-scroll").locator("[data-artifact-item]");
  const verifyWorker = async () => {
    await expect(menu).toHaveValue(own.session, { timeout: 15_000 });
    // A lone row before sibling hydration cannot prove that filtering worked.
    await expect(menu.locator('option[value="all"]')).toHaveText(`All (${all.length})`);
    await expect(rows).toHaveCount(1);
    await expect(rows).toHaveAttribute("data-artifact-item", own.artifactId);
    await expect(rows).toHaveAttribute("aria-current", "true");
    await expect(page.locator("[data-dp-pane]:not([inert])")).toHaveAttribute("data-artifact-id", own.artifactId);
  };
  await page.goto(own.artifactUrl);
  await verifyWorker();
  await page.reload();
  await verifyWorker();
  await menu.selectOption("all");
  await expect(menu).toHaveValue("all");
  await expect(rows).toHaveCount(all.length);
  for (const { artifactId, title } of all) {
    const row = rows.and(page.locator(`[data-artifact-item="${artifactId}"]`));
    await expect(row.getByText(title, { exact: true })).toBeVisible();
  }
  await menu.selectOption(own.session);
  await verifyWorker();
  return verifyWorker;
}

async function checkSharedSession(page: Page, first: Receipt, second: Receipt) {
  expect(second.session).toBe(first.session);
  expect(second.artifactId).not.toBe(first.artifactId);
  const rows = page.getByTestId("sidebar-scroll").locator("[data-artifact-item]");
  for (const link of [first, second]) {
    await page.goto(link.artifactUrl);
    await expect(page.getByTestId("agents-filter-menu")).toHaveValue(first.session);
    await expect(rows).toHaveCount(2);
    for (const { artifactId } of [first, second]) {
      await expect(rows.and(page.locator(`[data-artifact-item="${artifactId}"]`))).toBeVisible();
    }
    await expect(page.locator("[data-dp-pane]:not([inert])")).toHaveAttribute("data-artifact-id", link.artifactId);
  }
}

async function closeWorkers(daemon: AttentionDaemon, info: TestInfo, ...clients: Client[]) {
  try {
    const closed = await Promise.allSettled(clients.map((client) => client.close()));
    const failures = closed.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
    if (failures.length) throw new AggregateError(failures, "MCP worker cleanup failed");
  } finally {
    await daemon.close(info);
  }
}

test("#837 two same-folder MCP links keep their own worker on reload and after All", async ({ page, context }, info) => {
  test.setTimeout(120_000);
  const daemon = await AttentionDaemon.create(info);
  const first = new Client({ name: "review-worker-a", version: "1" });
  const second = new Client({ name: "review-worker-b", version: "1" });
  try {
    const firstSession = await connectWorker(daemon, first, randomUUID());
    const secondSession = await connectWorker(daemon, second, randomUUID());
    const a = await present(daemon, first, firstSession, "Retry behavior");
    const b = await present(daemon, second, secondSession, "Account privacy");
    expect(a.session).not.toBe(b.session);
    expect(a.artifactId).not.toBe(b.artifactId);
    const links = [a, b];
    const verifyFirst = await checkLink(page, a, links);
    await checkLink(await context.newPage(), b, links);
    // A fresh load must still honor this link after the other tab chose B.
    await page.reload();
    await verifyFirst();

    // With just one artifact per worker a session-only fallback could look
    // correct. Two links in the same worker must land on different pages.
    const another = await present(daemon, first, firstSession, "Retry timing");
    await checkSharedSession(page, another, a);
  } finally {
    await closeWorkers(daemon, info, first, second);
  }
});

test("#837 native MCP, fallback MCP and standalone CLI keep separate artifact routes in one project", async ({ page }, info) => {
  test.setTimeout(120_000);
  const daemon = await AttentionDaemon.create(info);
  const nativeWorker = new Client({ name: "native-review-worker", version: "1" });
  const fallbackWorker = new Client({ name: "fallback-review-worker", version: "1" });
  const otherFallback = new Client({ name: "other-fallback-worker", version: "1" });
  try {
    const nativeSession = await connectWorker(daemon, nativeWorker, randomUUID());
    const fallbackSession = await connectWorker(daemon, fallbackWorker, undefined, "Storage");
    const native = await present(daemon, nativeWorker, nativeSession, "Recovery procedure");
    const fallback = await present(daemon, fallbackWorker, fallbackSession, "Storage monitoring");
    const rejectedText = "Keep a local replay file.";
    const standalone = await presentStandalone(daemon, "Standalone review", rejectedText);
    const links = [native, fallback, standalone];
    expect(new Set(links.map(({ session }) => session)).size).toBe(3);
    expect(new Set(links.map(({ artifactId }) => artifactId)).size).toBe(3);

    // The CLI exits after presenting. Its review stays open without a wrapper lease.
    const catalog = await fetch(`${daemon.baseURL}/api/active-sessions`, {
      headers: { "X-Project-Hash": daemon.hash },
      signal: AbortSignal.timeout(5000),
    });
    expect(catalog.ok).toBe(true);
    expect(await catalog.json()).toMatchObject({
      sessions: expect.arrayContaining([
        expect.objectContaining({ sessionId: native.session, live: true, artifactCount: 1 }),
        expect.objectContaining({ sessionId: fallback.session, label: "Storage", live: true, artifactCount: 1 }),
        expect.objectContaining({ sessionId: standalone.session, live: false, reviewState: "open", artifactCount: 1 }),
      ]),
    });

    const verifyNative = await checkLink(page, native, links);
    const verifyFallback = await checkLink(page, fallback, links);
    await checkLink(page, standalone, links);

    // The standalone review records a project-local rejection that both MCP
    // workers must observe even though their artifact buckets are distinct.
    const pane = page.locator("[data-dp-pane]:not([inert])");
    await pane.getByTestId("page-artifact").frameLocator("iframe").getByText(rejectedText, { exact: true }).click();
    const composer = pane.getByTestId("page-anchor-composer");
    await composer.getByRole("button", { name: "Rule this out", exact: true }).click();
    const panel = composer.getByTestId("page-rule-out-panel");
    const reason = "A replay file can unexpectedly fill the disk.";
    await panel.getByRole("textbox").fill(reason);
    await panel.getByRole("button", { name: "Rule it out", exact: true }).click();
    await expect(composer.getByTestId("page-rule-out-recorded")).toBeVisible();
    for (const worker of [nativeWorker, fallbackWorker]) {
      const refusal = await presentTool(worker, "Replay file proposal", rejectedText);
      expect(refusal).toMatchObject({
        isError: true,
        _meta: { code: "REJECTED_APPROACH_BLOCKED" },
        content: expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining(reason) })]),
      });
    }

    await page.goBack();
    await verifyFallback();
    await page.goBack();
    await verifyNative();

    // Diagnostic control: distinct labels cannot split a shared fallback session.
    const sameSession = await connectWorker(daemon, otherFallback, undefined, "Layout");
    const other = await present(daemon, otherFallback, sameSession, "Layout details");
    await checkSharedSession(page, fallback, other);
    await expect(page.getByTestId("agents-filter-menu").locator("option:checked"))
      .toHaveText("Selected agent — Layout (2)");
  } finally {
    await closeWorkers(daemon, info, nativeWorker, fallbackWorker, otherFallback);
  }
});
