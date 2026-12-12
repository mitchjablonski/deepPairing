// Cross-project inbox prototype capture (visuals only). Headless Chromium.
// Needs only the vite dev server (no daemon — the prototype is fake data):
//   cd packages/mcp-server/web && BROWSER=none npx vite --port 36100 --strictPort --host 127.0.0.1
//   cp docs/prototypes/inbox/capture/inbox.capture.mjs packages/mcp-server/
//   cd packages/mcp-server && BASE=http://127.0.0.1:36100 OUT=<dir> node inbox.capture.mjs
import fs from "node:fs";
import path from "node:path";
import { chromium } from "@playwright/test";

const BASE = process.env.BASE ?? "http://127.0.0.1:36100";
const OUT = path.resolve(process.env.OUT ?? "inbox-shots");
fs.mkdirSync(OUT, { recursive: true });
const sizes = { desktop: { width: 1440, height: 900 }, phone: { width: 390, height: 844 } };
const shots = [];
for (const v of ["a", "b", "c"]) for (const theme of ["dark", "light"]) for (const size of ["desktop", "phone"]) shots.push({ v, theme, size });
for (const v of ["a", "b", "c"]) shots.push({ v, theme: "dark", size: "desktop", state: "empty" });

const browser = await chromium.launch({ headless: true });
for (const s of shots) {
  const ctx = await browser.newContext({ viewport: sizes[s.size], deviceScaleFactor: s.size === "phone" ? 2 : 1, colorScheme: s.theme });
  const page = await ctx.newPage();
  const url = `${BASE}/?proto=inbox&variant=${s.v}&theme=${s.theme}${s.state ? `&state=${s.state}` : ""}`;
  await page.goto(url, { waitUntil: "networkidle" });
  await page.waitForSelector("header");
  await page.waitForTimeout(300);
  const name = `${s.v}-${s.state ?? s.theme}-${s.size}.png`;
  await page.screenshot({ path: path.join(OUT, name) });
  console.log(name);
  await ctx.close();
}
await browser.close();
