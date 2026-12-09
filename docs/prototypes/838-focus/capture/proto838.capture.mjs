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
  presentedBy: "api-agent", // round 3: the breadcrumb names the originating worker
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

const comment = (id, artifactId, target, content, extra = {}) =>
  post("comments", { id, artifactId, author: "human", content, target: { artifactId, ...target }, ...extra });
const reply = (id, artifactId, parentCommentId, target, content) =>
  post("comments", { id, artifactId, author: "agent", content, parentCommentId, target: { artifactId, ...target } });

// Round 2: anchored threads, so the margin-notes variant (c4) has something to
// place beside steps and options. Every variant shows them the way it shows
// comments.
async function seedComments() {
  await comment("cm_step1", "plan_ttl", { stepIndex: 1 }, "Failing closed is right. Can we log the expired-session 401 so support can see it?");
  await reply("cm_step1_r", "plan_ttl", "cm_step1", { stepIndex: 1 }, "Yes: one info line with a hashed session id, no PII. I'll add it as a step if you approve.");
  await comment("cm_step2", "plan_ttl", { stepIndex: 2 }, "Do any of these touch() calls do more than refresh? billing.ts looked odd to me.", { intent: "question" });
  await comment("cm_opt_mw", "dec_ttl", { optionId: "opt_mw" }, "Health checks should skip this. /healthz runs every 5s.");
  await reply("cm_opt_mw_r", "dec_ttl", "cm_opt_mw", { optionId: "opt_mw" }, "Agreed. requireSession isn't on /healthz today, so nothing changes there.");
  await comment("cm_opt_store", "dec_ttl", { optionId: "opt_store" }, "Ruled out for me: admin reads must never extend a session.");
}

async function seed() {
  await post("register", { title: "Auth refactor" });
  await post("artifacts", plan("plan_ttl", 1));
  await post("artifacts", {
    id: "dec_ttl", type: "decision", title: "Where should the session-TTL refresh live?", presentedBy: "api-agent",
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

async function capture(browser, { variant, artifact, label, theme = "dark", viewports = VIEWPORTS, bottom = false }) {
  for (const vp of viewports) {
    const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, deviceScaleFactor: vp.dpr, colorScheme: theme, reducedMotion: "reduce", isMobile: vp.name === "phone", hasTouch: vp.name === "phone" });
    const page = await ctx.newPage();
    await page.addInitScript((t) => { localStorage.setItem("dp-theme", t); localStorage.setItem("dp-next-up-bar", "0"); }, theme);
    await page.goto(`${base}/?session=${S}&artifact=${artifact}&view=focus&variant=${variant}`);
    await page.locator('[data-testid="focus-view"]').waitFor({ timeout: 20_000 });
    await page.getByLabel("Loading artifact view").waitFor({ state: "detached", timeout: 10_000 }).catch(() => {});
    if (artifact.startsWith("plan")) {
      await page.locator("svg g.node").first().waitFor({ timeout: 15_000 }).catch(() => console.warn("mermaid did not render", variant, vp.name));
    }
    await page.waitForTimeout(900);
    // c4 on a phone: notes collapse inline under their item, below the fold.
    // Scroll the first one into view so the shot shows the pattern.
    if (variant === "c4" && vp.name === "phone" && !label.startsWith("settled")) {
      await page.locator("[data-dp-inline-notes]").first().evaluate((el) => el.closest("[data-comment-anchor]")?.scrollIntoView({ block: "center" })).catch(() => console.warn("no inline note"));
      await page.waitForTimeout(400);
    }
    if (bottom) {
      await page.locator("[data-dp-pane]").first().evaluate((el) => { el.scrollTop = el.scrollHeight; });
      await page.waitForTimeout(700);
    }
    const file = path.join(OUT, `${variant}-${label}-${vp.name}${theme === "light" ? "-light" : ""}${bottom ? "-bottom" : ""}.png`);
    await page.screenshot({ path: file });
    shots.push(file);
    await ctx.close();
  }
}

try {
  ({ base, token: headers } = await waitForDaemon().then((d) => ({ base: d.base, token: { "Content-Type": "application/json", Authorization: `Bearer ${d.token}` } })));
  await seed();
  // ROUND=1 reproduces the round-1 shots (a/b/c, no comments); ROUND=2 the
  // round-2 shots (anchored threads, c2/c3/c4 + light desktop for c2/c3).
  const round1 = process.env.ROUND === "1";
  const round2 = process.env.ROUND === "2";
  if (!round1) await seedComments();
  // Default is round 3: c3r (refined C3). ROUND=2 → c2/c3/c4.
  const variants = round1 ? ["a", "b", "c"] : round2 ? ["c2", "c3", "c4"] : ["c3r"];
  const browser = await chromium.launch({ headless: true });
  for (const variant of variants) {
    await capture(browser, { variant, artifact: "plan_ttl", label: "plan" });
    await capture(browser, { variant, artifact: "dec_ttl", label: "decision" });
    if (variant === "c3r") await capture(browser, { variant, artifact: "plan_ttl", label: "plan", viewports: [VIEWPORTS[1]], bottom: true });
    if (variant === "c2" || variant === "c3" || variant === "c3r") {
      await capture(browser, { variant, artifact: "plan_ttl", label: "plan", theme: "light", viewports: [VIEWPORTS[0]] });
      await capture(browser, { variant, artifact: "dec_ttl", label: "decision", theme: "light", viewports: [VIEWPORTS[0]] });
    }
  }
  // Settled states: the decision is picked, then the plan is superseded by v2.
  await post("decisions/dec_ttl_record/resolve", { optionId: "opt_mw", reasoning: "One choke point; health checks can opt out later." });
  // revise_artifact's shape: v2 names its parent, then the parent is superseded.
  await post("artifacts", plan("plan_ttl_v2", 2, { parentId: "plan_ttl", version: 2 }));
  await post("artifacts/plan_ttl/status", { status: "superseded" });
  for (const variant of (process.env.SETTLED ?? variants.join(",")).split(",")) {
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
