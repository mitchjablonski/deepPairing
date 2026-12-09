/**
 * #836 — the HTML export's diagram snapshots, parsed by a real browser under
 * the page's own CSP. No daemon: the page is rendered in-process from the
 * export renderer and loaded with setContent.
 *
 * What a string compare can't prove, and this does:
 *   - real Mermaid snapshots draw (two on one page, each its own image);
 *   - the adversarial review's payloads (double-decoded entities in <style>,
 *     quote-spliced selectors, CSS escapes in presentation attributes) change
 *     no computed style outside the snapshot panel, no element of a snapshot
 *     is hit outside the panel, no script runs, and nothing is fetched.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Page } from "@playwright/test";
import { diagramSnapshotKey } from "@deeppairing/shared";
import { test, expect } from "./test.js";
import { formatSessionHtml } from "../src/export/format-html.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = (name: string) => fs.readFileSync(path.join(here, "..", "src", "export", "__tests__", "fixtures", name), "utf8");
const SOURCE_A = "flowchart TD\n A-->B";
const SOURCE_B = "sequenceDiagram\n A->>B: hi";

function exportPage(snapshots: Array<[visualId: string, source: string, svg: string]>): string {
  const visuals = snapshots.map(([id, source]) => ({ id, kind: "diagram", title: `Diagram ${id}`, source }));
  const state = {
    sessionId: "session_x_ab12cd34",
    artifacts: [{
      id: "a1", type: "plan", title: "Plan", sessionId: "session_x_ab12cd34", version: 1, parentId: null,
      status: "approved", agentReasoning: null, createdAt: "2026-12-08T09:00:00.000Z", updatedAt: "2026-12-08T09:00:00.000Z",
      content: { steps: [{ title: "Step one", description: "Do the thing" }], visuals },
    }],
    comments: [], decisions: [], planReviews: [],
  };
  const renderedDiagrams = Object.fromEntries(snapshots.map(([id, source, svg]) => [diagramSnapshotKey("a1", id, source), svg]));
  return formatSessionHtml(state as any, { version: "0.1.83", generatedAt: "2026-12-08T12:00:00.000Z", projectName: "p", renderedDiagrams });
}

const PROPS = [
  "display", "visibility", "color", "background-color", "background-image", "transform", "opacity", "position",
  "z-index", "font-size", "filter", "clip-path", "outline-style", "border-top-width", "mix-blend-mode",
];

interface Probe {
  requests: string[];
  dialogs: number;
  pwned: boolean;
  images: Array<{ complete: boolean; naturalWidth: number }>;
  outside: string[];
  escapeHits: number;
}

async function load(page: Page, html: string): Promise<Probe> {
  const requests: string[] = [];
  await page.context().route("**/*", (route) => {
    requests.push(route.request().url());
    return route.abort();
  });
  let dialogs = 0;
  page.on("dialog", (d) => { dialogs++; void d.dismiss(); });
  await page.setContent(html, { waitUntil: "load" });
  await page.evaluate(() => Promise.all(Array.from(document.images).map((img) => img.decode().catch(() => undefined))));
  const res = await page.evaluate((props) => {
    const panels = Array.from(document.querySelectorAll(".visual-snapshot"));
    const inPanel = (el: Element) => panels.some((p) => p.contains(el));
    const outside: string[] = [];
    for (const el of Array.from(document.querySelectorAll("*"))) {
      if (inPanel(el)) continue;
      const cs = getComputedStyle(el);
      outside.push(`${el.tagName}.${el.className}|${props.map((k) => cs.getPropertyValue(k)).join("|")}|` +
        `${getComputedStyle(el, "::before").content}|${getComputedStyle(el, "::after").content}`);
    }
    let escapeHits = 0;
    const rects = panels.map((p) => p.getBoundingClientRect());
    for (let x = 5; x < innerWidth; x += 40) {
      for (let y = 5; y < innerHeight; y += 40) {
        if (rects.some((r) => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom)) continue;
        const hit = document.elementFromPoint(x, y);
        if (hit && inPanel(hit)) escapeHits++;
      }
    }
    return {
      pwned: !!(window as unknown as { __pwned?: unknown }).__pwned,
      images: Array.from(document.querySelectorAll<HTMLImageElement>(".visual-snapshot img")).map((i) => ({ complete: i.complete, naturalWidth: i.naturalWidth })),
      outside,
      escapeHits,
    };
  }, PROPS);
  return { ...res, requests, dialogs };
}

test.describe("#836 HTML export — diagram snapshots in a real browser", () => {
  test("two real Mermaid snapshots draw on one page, offline, under the page CSP", async ({ page }) => {
    const errors: string[] = [];
    page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
    const probe = await load(page, exportPage([
      ["v1", SOURCE_A, fixture("mermaid-flowchart.svg")],
      ["v2", SOURCE_B, fixture("mermaid-sequence.svg")],
    ]));
    expect(probe.images).toHaveLength(2);
    for (const img of probe.images) {
      expect(img.complete).toBe(true);
      expect(img.naturalWidth).toBeGreaterThan(100);
    }
    expect(probe.requests).toEqual([]);
    expect(errors).toEqual([]);
    expect(probe.escapeHits).toBe(0);
  });

  const S = (inner: string) =>
    `<svg id="r" viewBox="0 0 100 100" preserveAspectRatio="none">${inner}<rect width="100" height="100" fill="red"/><text x="5" y="50">FAKE</text></svg>`;
  const HOSTILE: Array<[string, string]> = [
    ["double-decoded brace → global rule", S("<style>#r{color:red&amp;#125;body *&amp;#123;visibility:hidden&amp;#125;body::before&amp;#123;content:\"APPROVED\";font-size:60px</style>")],
    ["double-decoded escape → fixed overlay", S("<style>#r{color:red&amp;#125 #dps1-r&amp;#123 p&amp;#92osition:fixed;inset:0;z-index:2147483647;width:100vw;height:100vh;max-width:none;background:white}</style>")],
    ["double-decoded url → fetch", S("<style>#r rect{fill:u&amp;#92;72l(http://e.x/a)}#r{background:u&amp;#x5c;72l(http://e.x/b)}</style>")],
    ["quote splice → html/body rule", S('<style>#r [a="x]{color:red}#r .q"] , html, body *{background:red !important;color:lime;transform:rotate(3deg)}</style>')],
    ["quote splice (single)", S('<style>#r .q"] , body *{visibility:hidden}</style>')],
    ["CSS escapes in presentation attributes", S('<rect width="9" height="9" fill="\\75rl(http://e.x/f)" filter="u\\72 l(http://e.x/g)" mask="\\000075rl(http://e.x/m)" clip-path="u\\rl(http://e.x/c)" marker-end="u\\rl(http://e.x/k)"/>')],
    ["script and handlers", S('<script>window.__pwned=1</script><rect onload="window.__pwned=1" width="1" height="1"/><a href="javascript:window.__pwned=1"><text>x</text></a>')],
  ];

  // Failure control: the probe must SEE an escape when one exists. Inline,
  // unsanitized SVG with a global rule in the panel changes styles outside it.
  test("failure control: the probe detects a global style escape", async ({ page, browser }) => {
    const baseContext = await browser.newContext();
    const basePage = await baseContext.newPage();
    const benign = exportPage([["v1", SOURCE_A, S("")]]);
    const baseline = await load(basePage, benign);
    await baseContext.close();
    const leaky = benign.replace(
      /<img class="visual-snapshot-img"[^>]*>/,
      '<svg viewBox="0 0 10 10"><style>body *{color:lime}</style><rect width="9" height="9"/></svg>',
    );
    expect(leaky).not.toBe(benign);
    const probe = await load(page, leaky);
    expect(probe.outside).not.toEqual(baseline.outside);
  });

  for (const [name, svg] of HOSTILE) {
    test(`hostile snapshot stays in its panel: ${name}`, async ({ page, browser }) => {
      const baseContext = await browser.newContext();
      const basePage = await baseContext.newPage();
      const baseline = await load(basePage, exportPage([["v1", SOURCE_A, S("")]]));
      await baseContext.close();

      const probe = await load(page, exportPage([["v1", SOURCE_A, svg]]));
      expect(probe.pwned).toBe(false);
      expect(probe.dialogs).toBe(0);
      expect(probe.requests).toEqual([]);
      expect(probe.escapeHits).toBe(0);
      expect(probe.images).toHaveLength(1);
      expect(probe.outside).toEqual(baseline.outside);
    });
  }
});
