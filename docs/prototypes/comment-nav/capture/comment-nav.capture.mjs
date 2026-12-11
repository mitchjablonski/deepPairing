// #858 comment navigation prototype capture (visuals only). Headless Chromium.
// Needs only the vite dev server (no daemon — the prototype is fake data):
//   cd packages/mcp-server/web && BROWSER=none npx vite --port 36158 --strictPort --host 127.0.0.1
//   cp docs/prototypes/comment-nav/capture/comment-nav.capture.mjs packages/mcp-server/
//   cd packages/mcp-server && BASE=http://127.0.0.1:36158 OUT=<dir> node comment-nav.capture.mjs
import fs from "node:fs";
import path from "node:path";
import { chromium } from "@playwright/test";

const BASE = process.env.BASE ?? "http://127.0.0.1:36158";
const OUT = path.resolve(process.env.OUT ?? "comment-nav-shots");
fs.mkdirSync(OUT, { recursive: true });
const sizes = { desktop: { width: 1440, height: 900 }, phone: { width: 390, height: 844 } };
const shots = [];
for (const v of ["a", "b", "c"]) for (const size of ["desktop", "phone"]) shots.push({ v, size, q: "&active=2" });
shots.push({ v: "a", size: "desktop", q: "&active=3&reply=1", name: "a-reply-desktop" });
shots.push({ v: "c", size: "desktop", q: "&state=list", name: "c-list-desktop" });

const browser = await chromium.launch({ headless: true });
for (const s of shots) {
  const ctx = await browser.newContext({ viewport: sizes[s.size], deviceScaleFactor: s.size === "phone" ? 2 : 1, colorScheme: "dark" });
  const page = await ctx.newPage();
  await page.goto(`${BASE}/?proto=comment-nav&variant=${s.v}${s.q}`, { waitUntil: "networkidle" });
  await page.waitForSelector("[data-testid='proto-page']");
  await page.waitForTimeout(400);
  const name = `${s.name ?? `${s.v}-${s.size}`}.png`;
  await page.screenshot({ path: path.join(OUT, name) });
  console.log(name);
  await ctx.close();
}
await browser.close();
