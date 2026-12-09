// #838 prototype capture: the chromeless focus view, variants a/b/c, at desktop
// 1440x900 and phone 390x844, on a plan with a Mermaid diagram and a decision.
// Then the settled states (decision picked, plan superseded by v2).
//
// Boots a sandboxed daemon from source (tsx, `development` condition so
// @deeppairing/shared resolves to src) against the vite-built web app in
// dist/web. HOME and the project root are throwaway temp dirs; the port window
// is moved off the canonical 3847-3974 range. Headless Chromium only.
//
// Run (from a fresh clone, after `pnpm install`, building shared, and
// `cd packages/mcp-server/web && npx vite build`):
//   cp docs/prototypes/838-focus/capture/proto838.capture.mjs packages/mcp-server/
//   cd packages/mcp-server && OUT=<dir> node proto838.capture.mjs
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "@playwright/test";

const OUT = path.resolve(process.env.OUT ?? "proto838-shots");
fs.mkdirSync(OUT, { recursive: true });
const home = fs.mkdtempSync(path.join(os.tmpdir(), "dp-838-home-"));
const project = fs.mkdtempSync(path.join(os.tmpdir(), "dp-838-proj-"));
const daemon = spawn(process.execPath, ["--conditions=development", "--import", "tsx", "src/daemon/index.ts"], {
  env: {
    ...process.env, HOME: home, USERPROFILE: home, DEEPPAIRING_PROJECT_ROOT: project,
    DEEPPAIRING_NO_OPEN: "1", BROWSER: "none", DEEPPAIRING_PORT_BASE: "24300", DEEPPAIRING_PORT_SPAN: "64",
    FORCE_COLOR: "0", NO_COLOR: "1",
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let daemonLog = "";
daemon.stdout.on("data", (d) => { daemonLog += d; });
daemon.stderr.on("data", (d) => { daemonLog += d; });

async function waitForDaemon() {
  const file = path.join(project, ".deeppairing", "daemon.json");
  for (let i = 0; i < 120; i++) {
    try {
      const info = JSON.parse(fs.readFileSync(file, "utf8"));
      if (info.port && info.authToken) {
        const res = await fetch(`http://localhost:${info.port}/api/daemon-info`);
        if (res.ok) return { base: `http://localhost:${info.port}`, token: info.authToken };
      }
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`daemon did not start\n${daemonLog.slice(-2000)}`);
}

const S = "auth";
let base, headers;
async function post(route, body) {
  const res = await fetch(`${base}/api/internal/sessions/${S}/${route}`, { method: "POST", headers, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`${route}: ${res.status} ${await res.text()}`);
  return res.json();
}

const DIAGRAM = [
  "flowchart LR",
  "  req[Request] --> mw[requireSession middleware]",
  "  mw --> touch[store.getAndTouch]",
  "  touch -->|valid| route[Route handler]",
  "  touch -->|expired| deny[401 + clear cookie]",
  "  route --> res[Response]",
].join("\n");

const plan = (id, version, extra = {}) => ({
  id, type: "plan", title: "Move the session-TTL refresh into the auth middleware",
  agentReasoning: "Three routes refresh the TTL by hand and two forget to. One choke point fixes the drift for good.",
  content: {
    estimatedChanges: version === 1 ? 4 : 5,
    visuals: [{ id: "flow", kind: "diagram", title: "Where the refresh will live", source: DIAGRAM }],
    steps: [
      { description: "Add store.getAndTouch(sid), which refreshes expiresAt as a side effect of the lookup", reasoning: "Keeps the read and the refresh atomic, so a slow route can't race the expiry.", files: ["auth/session-store.ts"] },
      { description: "Call getAndTouch from requireSession and fail closed on an expired session", reasoning: "Every authenticated route already flows through requireSession.", files: ["auth/middleware.ts"] },
      { description: "Delete the three per-route touch() calls", reasoning: "They become redundant, and two of them already drifted.", files: ["routes/billing.ts", "routes/profile.ts", "routes/settings.ts"] },
      { description: "Add a sliding-window test: a request at t+29m keeps the session alive at t+58m", reasoning: "Pins the behavior the refactor is for.", files: ["auth/__tests__/middleware.test.ts"] },
      ...(version > 1 ? [{ description: "Log one line when a session expires mid-request", reasoning: "You asked for a breadcrumb on the 401 path.", files: ["auth/middleware.ts"] }] : []),
    ],
  },
  ...extra,
});

const options = [
  { id: "opt_mw", title: "In the auth middleware", description: "requireSession refreshes the TTL on every authenticated request.", pros: ["One choke point", "New routes get it for free"], cons: ["Touches every request, including cheap health checks"], effort: "low", risk: "low", recommendation: true },
  { id: "opt_route", title: "A per-route helper", description: "Routes opt in with withSlidingSession(handler).", pros: ["Explicit", "Health checks stay untouched"], cons: ["Easy to forget: the drift we have today"], effort: "medium", risk: "medium", recommendation: false },
  { id: "opt_store", title: "Inside the session store", description: "store.get() always extends the expiry.", pros: ["No call-site changes"], cons: ["Admin reads would keep sessions alive", "Hidden side effect on a getter"], effort: "low", risk: "high", recommendation: false },
];

async function seed() {
  await post("register", { title: "Auth refactor" });
  await post("artifacts", plan("plan_ttl", 1));
  await post("artifacts", {
    id: "dec_ttl", type: "decision", title: "Where should the session-TTL refresh live?",
    content: { title: "Where should the session-TTL refresh live?", context: "Today three routes refresh the TTL by hand and two forget, so sessions expire mid-checkout. Pick where the one refresh lives; the plan follows from it.", decisionId: "dec_ttl_record", stakes: "high", stakesReason: "Changes the auth path for every route at once.", options },
  });
  await post("decisions", { decisionId: "dec_ttl_record", artifactId: "dec_ttl", context: "Where should the session-TTL refresh live?", stakes: "high", options });
  await post("artifacts", {
    id: "audit_store", type: "research", title: "Session store audit",
    content: { summary: "Where sessions are read and refreshed today.", findings: [{ category: "Auth", title: "Two routes never refresh the TTL", detail: "routes/billing.ts and routes/settings.ts read the session but never call touch().", significance: "high" }] },
  });
}

const VIEWPORTS = [
  { name: "desktop", width: 1440, height: 900, dpr: 1 },
  { name: "phone", width: 390, height: 844, dpr: 2 },
];
const shots = [];

async function capture(browser, { variant, artifact, label }) {
  for (const vp of VIEWPORTS) {
    const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, deviceScaleFactor: vp.dpr, colorScheme: "dark", reducedMotion: "reduce", isMobile: vp.name === "phone", hasTouch: vp.name === "phone" });
    const page = await ctx.newPage();
    await page.addInitScript(() => { localStorage.setItem("dp-theme", "dark"); localStorage.setItem("dp-next-up-bar", "0"); });
    await page.goto(`${base}/?session=${S}&artifact=${artifact}&view=focus&variant=${variant}`);
    await page.locator('[data-testid="focus-view"]').waitFor({ timeout: 20_000 });
    await page.getByLabel("Loading artifact view").waitFor({ state: "detached", timeout: 10_000 }).catch(() => {});
    if (artifact.startsWith("plan")) {
      await page.locator("svg g.node").first().waitFor({ timeout: 15_000 }).catch(() => console.warn("mermaid did not render", variant, vp.name));
    }
    await page.waitForTimeout(900);
    const file = path.join(OUT, `${variant}-${label}-${vp.name}.png`);
    await page.screenshot({ path: file });
    shots.push(file);
    await ctx.close();
  }
}

try {
  ({ base, token: headers } = await waitForDaemon().then((d) => ({ base: d.base, token: { "Content-Type": "application/json", Authorization: `Bearer ${d.token}` } })));
  await seed();
  const browser = await chromium.launch({ headless: true });
  for (const variant of ["a", "b", "c"]) {
    await capture(browser, { variant, artifact: "plan_ttl", label: "plan" });
    await capture(browser, { variant, artifact: "dec_ttl", label: "decision" });
  }
  // Settled states: the decision is picked, then the plan is superseded by v2.
  await post("decisions/dec_ttl_record/resolve", { optionId: "opt_mw", reasoning: "One choke point; health checks can opt out later." });
  // revise_artifact's shape: v2 names its parent, then the parent is superseded.
  await post("artifacts", plan("plan_ttl_v2", 2, { parentId: "plan_ttl", version: 2 }));
  await post("artifacts/plan_ttl/status", { status: "superseded" });
  for (const variant of ["a", "b", "c"]) {
    await capture(browser, { variant, artifact: "dec_ttl", label: "settled-approved" });
    await capture(browser, { variant, artifact: "plan_ttl", label: "settled-superseded" });
  }
  await browser.close();
  console.log(shots.join("\n"));
} finally {
  daemon.kill("SIGTERM");
  await new Promise((r) => setTimeout(r, 1000));
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(project, { recursive: true, force: true });
}
