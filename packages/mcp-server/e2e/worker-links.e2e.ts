import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { AttentionDaemon } from "./attention-walkthrough-harness.js";
import { expect, test, type Page } from "./test.js";

// #837 — start at the MCP boundary. The field launcher supplies the native IDs.
// Exercise two real wrappers in one project without contacting a model.
async function connectWorker(daemon: AttentionDaemon, client: Client) {
  const nativeId = randomUUID();
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL("../dist/standalone.js", import.meta.url))],
    cwd: daemon.project,
    env: {
      HOME: daemon.home, USERPROFILE: daemon.home, CLAUDE_CONFIG_DIR: daemon.home,
      CLAUDE_PROJECT_DIR: daemon.project, CLAUDE_CODE_SESSION_ID: nativeId,
      DEEPPAIRING_NO_OPEN: "1", DEEPPAIRING_PORT_BASE: process.env.DEEPPAIRING_PORT_BASE!,
      DEEPPAIRING_PORT_SPAN: process.env.DEEPPAIRING_PORT_SPAN!,
    },
    stderr: "ignore",
  });
  await client.connect(transport, { timeout: 15_000 });
  return nativeId;
}

async function present(daemon: AttentionDaemon, client: Client, nativeId: string, title: string) {
  const result = await client.callTool({
    name: "present_page",
    arguments: { title, html: `<!doctype html><title>${title}</title><h1>${title}</h1><p>Review this change.</p>` },
  }, undefined, { timeout: 15_000 });
  expect(result.isError).not.toBe(true);
  const { artifactId, artifactUrl } = result.structuredContent as { artifactId: string; artifactUrl: string };
  const url = new URL(artifactUrl);
  expect(url.origin).toBe("http://localhost:" + new URL(daemon.baseURL).port);
  expect(url.searchParams.get("artifact")).toBe(artifactId);
  const session = url.searchParams.get("session")!;
  expect(session.endsWith("_" + nativeId)).toBe(true);
  return { title, artifactId, artifactUrl, session };
}

type Receipt = Awaited<ReturnType<typeof present>>;

async function checkLink(page: Page, own: Receipt, other: Receipt) {
  await page.setViewportSize({ width: 1440, height: 900 });
  const menu = page.getByTestId("agents-filter-menu");
  const rows = page.getByTestId("sidebar-scroll").locator("[data-artifact-item]");
  const verifyWorker = async () => {
    await expect(menu).toHaveValue(own.session, { timeout: 15_000 });
    // A lone row before sibling hydration cannot prove that filtering worked.
    await expect(menu.locator('option[value="all"]')).toHaveText("All (2)");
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
  await expect(rows).toHaveCount(2);
  for (const { title } of [own, other]) await expect(rows.getByText(title, { exact: true })).toBeVisible();
  await menu.selectOption(own.session);
  await verifyWorker();
  return verifyWorker;
}

test("#837 two same-folder MCP links keep their own worker on reload and after All", async ({ page, context }, info) => {
  test.setTimeout(120_000);
  const daemon = await AttentionDaemon.create(info);
  const first = new Client({ name: "review-worker-a", version: "1" });
  const second = new Client({ name: "review-worker-b", version: "1" });
  try {
    const firstId = await connectWorker(daemon, first);
    const secondId = await connectWorker(daemon, second);
    const a = await present(daemon, first, firstId, "Retry behavior");
    const b = await present(daemon, second, secondId, "Account privacy");
    expect(a.session).not.toBe(b.session);
    expect(a.artifactId).not.toBe(b.artifactId);
    const verifyFirst = await checkLink(page, a, b);
    await checkLink(await context.newPage(), b, a);
    // A fresh load must still honor this link after the other tab chose B.
    await page.reload();
    await verifyFirst();

    // With just one artifact per worker a session-only fallback could look
    // correct. Two links in the same worker must land on different pages.
    const another = await present(daemon, first, firstId, "Retry timing");
    expect(another.session).toBe(a.session);
    expect(another.artifactId).not.toBe(a.artifactId);
    for (const link of [another, a]) {
      await page.goto(link.artifactUrl);
      await expect(page.getByTestId("agents-filter-menu")).toHaveValue(a.session);
      await expect(page.getByTestId("sidebar-scroll").locator("[data-artifact-item]")).toHaveCount(2);
      await expect(page.locator("[data-dp-pane]:not([inert])")).toHaveAttribute("data-artifact-id", link.artifactId);
    }
  } finally {
    try {
      const closed = await Promise.allSettled([first.close(), second.close()]);
      const failures = closed.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
      if (failures.length) throw new AggregateError(failures, "MCP worker cleanup failed");
    } finally {
      await daemon.close(info);
    }
  }
});
