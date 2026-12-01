// Real-VS-Code verification harness for #727/#728 (Mermaid in the webview).
//
// Drives the downloaded VS Code (Electron) with Playwright's `_electron`,
// loads this extension with --extensionDevelopmentPath, starts real built
// daemons in a relocated port window, seeds `page` artifacts over the daemon's
// internal HTTP routes, and inspects the nested webview frames.
//
// Not part of the repo's test suites and adds no repo dependencies: the
// harness deps (playwright-core, @vscode/test-electron) are resolved from
// $HARNESS_DEPS (a node_modules dir outside the repo). See README.md.
//
// Env:
//   DP_REPO        repo checkout (built: packages/mcp-server/dist, extension dist + web-dist)
//   HARNESS_DEPS   dir containing node_modules/{playwright-core,@vscode/test-electron}
//   OUT            output dir (screenshots, logs, results.json)
//   VSCODE_CACHE   dir for downloadAndUnzipVSCode
//   VSCODE_VERSION optional (default "stable")
//   CHECKS         comma list: render,hideshow,portmove,multiroot (default all)
//   OBSERVE_MS     multi-root observation window (default 130000)
//   PORT_BASE      daemon window base (default 24000); a port move restarts at PORT_BASE+1000
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import fssync from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFile } from "node:child_process";

const env = process.env;
const REPO = must("DP_REPO");
const OUT = must("OUT");
const req = createRequire(path.join(must("HARNESS_DEPS"), "noop.js"));
const { _electron } = req("playwright-core");
const { downloadAndUnzipVSCode } = req("@vscode/test-electron");
// Harness-only daemon preload: one JSON line per HTTP request with method, path,
// client class (node = extension host / CLI, chromium = webview) and a 12-char
// SHA-256 prefix of the Authorization header (never the header itself).
const REQ_LOGGER = path.join(OUT, "req-logger.cjs");
const REQ_LOGGER_SRC = `
const http = require("node:http"), fs = require("node:fs"), crypto = require("node:crypto");
const file = process.env.DP728_REQLOG;
const orig = http.Server.prototype.emit;
http.Server.prototype.emit = function (ev, req, ...rest) {
  if (ev === "request" && file) {
    try {
      const ua = String(req.headers["user-agent"] || "");
      const a = req.headers.authorization;
      fs.appendFileSync(file, JSON.stringify({ t: Date.now(), m: req.method, p: String(req.url || "").split("?")[0],
        ua: /Chrome|Electron/.test(ua) ? "chromium" : /node|undici/i.test(ua) || ua === "" ? "node" : "other",
        o: String(req.headers.origin || "").startsWith("vscode-webview://") ? "webview" : req.headers.origin ? "otherOrigin" : "none",
        h: a ? crypto.createHash("sha256").update(String(a)).digest("hex").slice(0, 12) : null }) + "\\n");
    } catch {}
  }
  return orig.call(this, ev, req, ...rest);
};`;
async function readReqLog(daemon) {
  try { return (await fs.readFile(daemon.reqLog, "utf8")).split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
}
const hashPrefix = (token) => crypto.createHash("sha256").update(`Bearer ${token}`).digest("hex").slice(0, 12);
async function filesAuth401(daemon) {
  try { return ((await fs.readFile(path.join(daemon.project, ".deeppairing/daemon.log"), "utf8")).match(/\[files-auth\] 401/g) ?? []).length; } catch { return null; }
}
const consoleStats = { cspApiRefusals: [], http401: [] };
const CHECKS = new Set((env.CHECKS || "render,hideshow,crosssession,portmove,auth,quiet,rejected,repair,authmulti,authdev,authuntrusted,multiroot").split(","));
const OBSERVE_MS = Number(env.OBSERVE_MS || 130_000);
const PORT_BASE = Number(env.PORT_BASE || 24000);
const PORT_SPAN = 64;
const SESSION = "vsc728";
const MERMAID = "graph TD\n  Ready[dp:ready] --> Socket[daemon socket]\n  Socket --> Snapshot[snapshot replay]";

function must(name) { const v = env[name]; if (!v) throw new Error(`missing env ${name}`); return v; }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = { startedUtc: new Date().toISOString(), checks: {}, notes: [] };
const logLines = [];
function log(...a) {
  const line = `[${new Date().toISOString()}] ${a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ")}`;
  console.log(line); logLines.push(line);
}
async function saveResults() {
  await fs.writeFile(path.join(OUT, "results.json"), JSON.stringify(results, null, 2));
  await fs.writeFile(path.join(OUT, "harness.log"), logLines.join("\n") + "\n");
}

// ---------------------------------------------------------------- daemon ---
class Daemon {
  constructor(name, project, home) { Object.assign(this, { name, project, home }); this.proc = null; }
  async start(base = PORT_BASE) {
    this.base = base;
    const entry = path.join(REPO, "packages/mcp-server/dist/daemon/index.js");
    await fs.mkdir(this.project, { recursive: true });
    await fs.mkdir(this.home, { recursive: true });
    const outLog = fssync.openSync(path.join(OUT, `daemon-${this.name}-${Date.now()}.out`), "a");
    this.reqLog = path.join(OUT, `reqlog-${this.name}.jsonl`);
    this.proc = spawn(process.execPath, ["--require", REQ_LOGGER, entry], {
      cwd: this.project, stdio: ["ignore", outLog, outLog],
      env: { ...env, HOME: this.home, USERPROFILE: this.home, DEEPPAIRING_PROJECT_ROOT: this.project,
        DEEPPAIRING_NO_OPEN: "1", BROWSER: "none", DEEPPAIRING_PORT_BASE: String(base), DEEPPAIRING_PORT_SPAN: String(PORT_SPAN),
        DP728_REQLOG: this.reqLog },
    });
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      if (this.proc.exitCode !== null) throw new Error(`daemon ${this.name} exited early`);
      try {
        const meta = JSON.parse(await fs.readFile(path.join(this.project, ".deeppairing/daemon.json"), "utf8"));
        if (meta.pid === this.proc.pid && meta.port && meta.authToken) {
          const info = await (await fetch(`http://127.0.0.1:${meta.port}/api/daemon-info`)).json();
          if (info.pid === this.proc.pid) {
            if (!(meta.port >= base && meta.port < base + PORT_SPAN)) throw new Error("daemon escaped port window");
            Object.assign(this, { port: meta.port, token: meta.authToken, hash: info.projectHash });
            log(`daemon ${this.name} up pid=${this.proc.pid} port=${this.port}`);
            this.registered = false; // a restarted daemon has no live session until re-registered
            this.keepalive();
            return;
          }
        }
      } catch (e) { if (String(e).includes("escaped")) throw e; }
      await sleep(150);
    }
    throw new Error(`daemon ${this.name} not ready`);
  }
  // A WS client keeps a daemon the webview isn't following from idling out.
  keepalive() {
    try {
      const ws = new WebSocket(`ws://127.0.0.1:${this.port}/ws?projectHash=${encodeURIComponent(this.hash)}`);
      ws.onerror = () => {}; this.ws = ws;
    } catch (e) { log(`keepalive ${this.name} failed`, String(e)); }
  }
  async post(route, body) {
    const r = await fetch(`http://127.0.0.1:${this.port}/api/internal/sessions/${SESSION}/${route}`, {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.token}` },
      body: JSON.stringify(body),
    });
    if (!r.ok) throw new Error(`seed ${this.name} ${route}: HTTP ${r.status} ${await r.text()}`);
    if (route === "register") this.registered = true;
  }
  async seedPage(id, title) {
    if (!this.registered) await this.post("register", { title: `VS Code webview 728 ${this.name}` });
    await this.post("artifacts", {
      id, type: "page", title,
      content: { title, html: `<h1 id="h-${id}">${title}</h1><p>Diagram below (daemon ${this.name}).</p><pre class="mermaid">${MERMAID}</pre>` },
    });
    log(`seeded ${id} into ${this.name}`);
  }
  async stop() {
    if (!this.proc) return;
    try { this.ws?.close(); } catch {}
    const p = this.proc; this.proc = null;
    if (p.exitCode === null) {
      p.kill("SIGTERM");
      for (let i = 0; i < 60 && p.exitCode === null; i++) await sleep(100);
      if (p.exitCode === null) { p.kill("SIGKILL"); await sleep(300); }
    }
    log(`daemon ${this.name} stopped (exit ${p.exitCode} ${p.signalCode})`);
  }
}

// ---------------------------------------------------------------- vscode ---
let codeExe;
async function launch(workspaceArg, label, opts = {}) {
  const root = path.join(OUT, `vscode-${label}`);
  const userData = path.join(root, "user-data");
  await fs.mkdir(path.join(userData, "User"), { recursive: true });
  await fs.writeFile(path.join(userData, "User/settings.json"), JSON.stringify({
    "workbench.startupEditor": "none", "telemetry.telemetryLevel": "off", "update.mode": "none",
    "extensions.autoUpdate": false, "extensions.autoCheckUpdates": false, "workbench.enableExperiments": false,
    "security.workspace.trust.enabled": !!opts.untrusted, "security.workspace.trust.startupPrompt": "never",
    "security.workspace.trust.emptyWindow": false, "window.restoreWindows": "none", "workbench.tips.enabled": false,
    "git.enabled": false, "chat.disableAIFeatures": true,
  }, null, 2));
  const args = [
    workspaceArg, `--user-data-dir=${userData}`, `--extensions-dir=${path.join(root, "extensions")}`,
    `--extensionDevelopmentPath=${path.join(REPO, "packages/vscode-extension")}`,
    ...(opts.untrusted ? [] : ["--disable-workspace-trust"]), "--skip-welcome", "--skip-release-notes", "--disable-telemetry",
    "--no-sandbox", "--disable-gpu", "--disable-updates", "--new-window",
  ];
  log(`launch VS Code (${label})`, args);
  const app = await _electron.launch({ executablePath: codeExe, args, env: { ...env, VSCODE_SKIP_PRELAUNCH: "1", ...(opts.env ?? {}) }, timeout: 90_000 });
  const proc = app.process();
  const outFile = fssync.createWriteStream(path.join(OUT, `vscode-${label}.stdout.log`));
  proc.stdout?.pipe(outFile); proc.stderr?.pipe(outFile);
  const win = await app.firstWindow({ timeout: 90_000 });
  win.on("console", (m) => {
    const t = m.text();
    if (/Content Security Policy/i.test(t) && /\/api\//.test(t)) consoleStats.cspApiRefusals.push(`${label}: ${t.slice(0, 240)}`);
    if (/status of 401/.test(t)) consoleStats.http401.push(`${label}: ${t.slice(0, 200)} @ ${m.location()?.url?.slice(0, 160) ?? ""}`);
  });
  win.on("console", (m) => { if (/deeppairing|webview|mermaid|CSP|Content Security/i.test(m.text())) log(`[console:${label}] ${m.type()} ${m.text().slice(0, 400)}`); });
  await win.waitForSelector(".monaco-workbench", { timeout: 90_000 });
  await sleep(4000); // let the workbench settle (extension host start)
  const net = recordNetwork(win);
  return { app, win, root, net };
}

/** Requests from any frame to a loopback daemon: method, origin+path, status and
 *  whether Authorization was PRESENT (the value is never kept). */
function recordNetwork(win) {
  const rows = [];
  const keep = (u) => /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])[:/]/.test(u);
  win.on("requestfinished", async (r) => {
    if (!keep(r.url())) return;
    try {
      const h = await r.allHeaders(); const resp = await r.response();
      const u = new URL(r.url());
      rows.push({ t: Date.now(), method: r.method(), origin: u.origin, path: u.pathname, status: resp?.status() ?? null,
        hasAuth: Object.keys(h).some((k) => k.toLowerCase() === "authorization"), url: r.url(),
        // In-memory only (stripped by publicRows): a digest to tell WHICH token rode the request.
        authHash: h.authorization ? sha(h.authorization) : null });
    } catch (e) { rows.push({ error: String(e), url: r.url().slice(0, 120) }); }
  });
  win.on("requestfailed", async (r) => {
    if (!keep(r.url())) return;
    let hasAuth = null; try { const h = await r.allHeaders(); hasAuth = Object.keys(h).some((k) => k.toLowerCase() === "authorization"); } catch {}
    const u = new URL(r.url());
    rows.push({ t: Date.now(), method: r.method(), origin: u.origin, path: u.pathname, status: "failed", failure: r.failure()?.errorText, hasAuth, url: r.url() });
  });
  return rows;
}
/** Network rows safe to write out: URLs carry no token, but strip query strings anyway. */
const publicRows = (rows) => rows.map(({ url, authHash, ...r }) => r);
const sha = (v) => crypto.createHash("sha256").update(v).digest("hex");
const bearerHash = (token) => sha(`Bearer ${token}`);

async function palette(win, command) {
  await win.keyboard.press("F1");
  const input = win.locator(".quick-input-widget input");
  await input.waitFor({ state: "visible", timeout: 10_000 });
  await input.fill(`>${command}`);
  await sleep(800);
  await win.keyboard.press("Enter");
  await sleep(1500);
}

async function openCompanion(win) { await palette(win, "deepPairing: Open Companion"); }

/** The companion document: the webview frame carrying our daemon-origin meta (or our #root). */
async function findDocFrame(win, timeout = 30_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    for (const f of win.frames()) {
      if (!f.url().startsWith("vscode-webview://")) continue;
      try {
        const ok = await f.evaluate(() => !!document.querySelector("#root"));
        if (ok) return f;
      } catch { /* detached or not ready */ }
    }
    await sleep(500);
  }
  return null;
}

async function docState(f) {
  return f.evaluate(() => ({
    url: location.href, origin: window.origin,
    meta: document.querySelector('head > meta[name="deeppairing-daemon-origin"]')?.getAttribute("content") ?? null,
    csp: document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute("content") ?? null,
    stamp: window.__dp728stamp ?? null,
    msgs: window.__dp728msgs ?? null,
    // Pane ids plus the session rail's items (a bound session lists every artifact there).
    artifacts: [...new Set([...document.querySelectorAll("[data-artifact-id], [data-artifact-item]")]
      .map((e) => e.getAttribute("data-artifact-id") || e.getAttribute("data-artifact-item")))],
    text: document.body.innerText.slice(0, 600),
  }));
}

/** Rendered SVG / fallback notes across every frame below the companion doc. */
async function mermaidState(win) {
  const out = { rendered: 0, notes: [], rendererFrames: [], pageFrames: 0, svgSample: null };
  for (const f of win.frames()) {
    const u = f.url();
    if (/\/mermaid-renderer\.html/.test(u)) out.rendererFrames.push(u);
    try {
      const s = await f.evaluate(() => ({
        rendered: document.querySelectorAll('.dp-mermaid-render[data-dp-mermaid="rendered"] svg').length,
        notes: [...document.querySelectorAll("[data-dp-mermaid-note]")].map((n) => n.textContent),
        isPage: !!document.querySelector("pre.mermaid, .dp-mermaid-render"),
        svg: document.querySelector(".dp-mermaid-render svg")?.outerHTML.slice(0, 300) ?? null,
        svgText: document.querySelector(".dp-mermaid-render svg")?.textContent?.slice(0, 200) ?? null,
      }));
      if (s.isPage) out.pageFrames++;
      out.rendered += s.rendered; out.notes.push(...s.notes);
      if (s.svg && !out.svgSample) out.svgSample = { svg: s.svg, text: s.svgText, frameUrl: u.slice(0, 120) };
    } catch { /* cross-process frame not yet ready */ }
  }
  return out;
}

async function waitFor(fn, pred, timeout, every = 1000) {
  const deadline = Date.now() + timeout; let last;
  while (Date.now() < deadline) {
    try { last = await fn(); if (pred(last)) return { ok: true, value: last }; } catch (e) { last = { error: String(e) }; }
    await sleep(every);
  }
  return { ok: false, value: last };
}

/** Open the artifact in the companion if it isn't the focused pane already. */
async function ensureArtifactOpen(doc, id) {
  return doc.evaluate((id) => {
    if (document.querySelector(`[data-dp-pane][data-artifact-id="${id}"]:not([inert])`)) return "pane";
    const item = document.querySelector(`button[data-artifact-item="${id}"]`);
    if (item) { item.click(); return "rail"; }
    const el = document.querySelector(`[data-artifact-id="${id}"]`);
    if (el) { el.scrollIntoView?.(); (el.querySelector("button") || el).click(); return "clicked"; }
    return "absent";
  }, id);
}

async function waitRendered(win, id, timeout = 45_000) {
  return waitFor(async () => {
    const doc = await findDocFrame(win, 5000);
    if (!doc) return { doc: null };
    const d = await docState(doc);
    if (d.artifacts.includes(id)) await ensureArtifactOpen(doc, id);
    return { doc: d, m: await mermaidState(win) };
  }, (v) => v.doc && v.doc.artifacts.includes(id) && v.m.rendered > 0, timeout, 1500);
}

/** The product CLI (`deeppairing`) against a daemon's project, in its port window. */
function runCli(daemon, args) {
  const entry = path.join(REPO, "packages/mcp-server/dist/cli/init.js");
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [entry, ...args], {
      cwd: daemon.project, timeout: 25_000,
      env: { ...env, HOME: daemon.home, USERPROFILE: daemon.home, DEEPPAIRING_PROJECT_ROOT: daemon.project, DEEPPAIRING_NO_OPEN: "1",
        BROWSER: "none", DEEPPAIRING_PORT_BASE: String(daemon.base), DEEPPAIRING_PORT_SPAN: String(PORT_SPAN), CLAUDE_CONFIG_DIR: daemon.home },
    }, (err, stdout, stderr) => {
      if (err) reject(new Error(`cli ${args.join(" ")} failed: ${err.message} stdout=${stdout} stderr=${stderr}`));
      else resolve(stdout);
    });
  });
}

async function liveProbe(win, daemon, id, title) {
  await sleep(1500); // let a just-(re)built document finish its dp:ready reconnect
  await daemon.seedPage(id, title);
  return waitRendered(win, id, 45_000);
}

async function shot(win, name) {
  const p = path.join(OUT, `${name}.png`);
  try { await win.screenshot({ path: p }); log(`screenshot ${p}`); } catch (e) { log(`screenshot ${name} failed`, String(e)); }
}

async function stampDoc(win, value) {
  const doc = await findDocFrame(win, 10_000);
  if (!doc) return false;
  await doc.evaluate((v) => {
    window.__dp728stamp = v;
    window.__dp728msgs = [];
    window.addEventListener("message", (e) => {
      const t = e.data && typeof e.data === "object" ? e.data.type : typeof e.data;
      if (typeof t === "string" && t.startsWith("dp:")) {
        const d = e.data.data && typeof e.data.data === "object" ? e.data.data : null;
        const art = d?.artifact?.id ?? d?.artifactId ?? null;
        window.__dp728msgs.push({ type: t, origin: e.origin, own: e.origin === window.origin,
          ...(d ? { frame: d.type ?? null, sessionId: d.sessionId ?? null, artifactId: art,
            raw: JSON.stringify(d).slice(0, 4000) } : {}) });
      }
    });
  }, value);
  return true;
}

function record(name, pass, detail) { results.checks[name] = { pass, ...detail }; log(`CHECK ${name}: ${pass ? "PASS" : "FAIL"}`); }


// ------------------------------------------------------------ #762 auth ---
/** Booleans only: is `token` anywhere a page could hand it out? Everything is
 *  pulled into this process and compared here; the token never enters a page. */
async function tokenExposure(win, token) {
  const out = { authElementPresent: null, inDocDom: null, inWindowGlobals: null, inStorage: null, inBridgeMessages: null,
    inAnyFrameDom: null, inNetworkUrls: null, docFound: false };
  const doc = await findDocFrame(win, 10_000);
  if (!doc) return out;
  out.docFound = true;
  const dump = await doc.evaluate(() => {
    const globals = [];
    for (const k of Object.getOwnPropertyNames(window)) {
      let v; try { v = window[k]; } catch { continue; }
      if (typeof v === "string") globals.push(v);
      else if (v && typeof v === "object" && !(v instanceof Node) && v !== window) {
        try { const j = JSON.stringify(v); if (j && j.length < 2_000_000) globals.push(j); } catch {}
      }
    }
    const st = (s) => { const o = {}; try { for (let i = 0; i < s.length; i++) { const k = s.key(i); o[k] = s.getItem(k); } } catch {} return JSON.stringify(o); };
    return { html: document.documentElement.outerHTML, globals, local: st(localStorage), session: st(sessionStorage),
      authEl: !!document.getElementById("deeppairing-webview-auth"), msgs: JSON.stringify(window.__dp728msgs ?? []) };
  });
  out.authElementPresent = dump.authEl;
  out.inDocDom = dump.html.includes(token);
  out.inWindowGlobals = dump.globals.some((g) => g.includes(token));
  out.inStorage = dump.local.includes(token) || dump.session.includes(token);
  out.inBridgeMessages = dump.msgs.includes(token);
  let anyFrame = false;
  for (const f of win.frames()) { try { if ((await f.content()).includes(token)) anyFrame = true; } catch {} }
  out.inAnyFrameDom = anyFrame;
  return out;
}

async function presentPage(daemon, sessionId, name) {
  const rel = `review/${name}.html`;
  await fs.mkdir(path.join(daemon.project, "review"), { recursive: true });
  await fs.writeFile(path.join(daemon.project, rel), `<h1>${name}</h1><p>Approve me (${name}).</p><pre class="mermaid">${MERMAID}</pre>`);
  const res = JSON.parse(await runCli(daemon, ["present", "page", "--session-id", sessionId, "--request-id", crypto.randomUUID(), "--path", rel, "--title", name]));
  log(`presented page ${name}`, { artifactId: res.artifactId });
  return res.artifactId;
}

async function pageStatus(daemon, sessionId, artifactId) {
  // The stored record, read back from the daemon's internal route for that session.
  try {
    const r = await fetch(`http://127.0.0.1:${daemon.port}/api/internal/sessions/${sessionId}/artifacts`, { headers: { Authorization: `Bearer ${daemon.token}` } });
    if (!r.ok) return `http ${r.status}`;
    const a = (await r.json()).artifacts?.find((x) => x.id === artifactId);
    return a ? a.status : "absent";
  } catch (e) { return `error: ${String(e).slice(0, 120)}`; }
}

/** Open the artifact and press its Approve button in the companion. */
async function approveInView(win, artifactId) {
  const ok = await waitFor(async () => {
    const doc = await findDocFrame(win, 5000); if (!doc) return null;
    await ensureArtifactOpen(doc, artifactId);
    const pane = doc.locator(`[data-dp-pane][data-artifact-id="${artifactId}"]:not([inert])`);
    const btn = pane.getByRole("button", { name: "Approve", exact: true }).first();
    if (!(await btn.count())) return null;
    await btn.click({ timeout: 5000 });
    return true;
  }, (v) => v === true, 30_000, 1500);
  return ok.ok;
}

async function bannerState(win) {
  const doc = await findDocFrame(win, 5000);
  if (!doc) return null;
  return doc.evaluate(() => {
    const b = document.querySelector('[data-testid="webview-writes-banner"]');
    return b ? { reason: b.getAttribute("data-reason"), text: b.textContent?.slice(0, 200) } : null;
  });
}

async function daemonLog401(daemon) {
  try { const t = await fs.readFile(path.join(daemon.project, ".deeppairing/daemon.log"), "utf8"); return (t.match(/\b401\b|daemon_auth_required/g) ?? []).length; }
  catch { return null; }
}

// ------------------------------------------------------------------ main ---
async function main() {
  await fs.mkdir(OUT, { recursive: true });
  await fs.writeFile(REQ_LOGGER, REQ_LOGGER_SRC);
  codeExe = await downloadAndUnzipVSCode({ version: env.VSCODE_VERSION || "stable", cachePath: must("VSCODE_CACHE") });
  results.vscodeExe = codeExe;
  try {
    const productJson = JSON.parse(await fs.readFile(path.join(path.dirname(codeExe), "resources/app/product.json"), "utf8"));
    const pkg = JSON.parse(await fs.readFile(path.join(path.dirname(codeExe), "resources/app/package.json"), "utf8"));
    results.vscode = { version: pkg.version, commit: productJson.commit, quality: productJson.quality };
  } catch (e) { results.vscode = { error: String(e) }; }
  log("VS Code", results.vscode);

  const work = path.join(OUT, "work");
  const home = path.join(work, "home");
  const A = new Daemon("A", path.join(work, "projA"), home);
  const B = new Daemon("B", path.join(work, "projB"), home);
  const C = new Daemon("C", path.join(work, "projC"), home);
  const D = new Daemon("D", path.join(work, "projD"), home);
  const daemons = [A, B, C, D];
  let session = null;
  const closeApp = async () => { if (session) { try { await session.app.close(); } catch {} session = null; } };
  try {
    if (CHECKS.has("render") || CHECKS.has("hideshow") || CHECKS.has("portmove")) {
      await A.start();
      await A.post("register", { title: "VS Code webview 728" });
      await A.seedPage("pg-snapshot", "Snapshot page");
      session = await launch(A.project, "single");
      const { win } = session;
      await openCompanion(win);

      // 1. render: snapshot on first open, then live arrival + own-origin messages
      const r1 = await waitRendered(win, "pg-snapshot", 30_000);
      await shot(win, "01-first-open");
      if (r1.value?.doc) log("doc state", { ...r1.value.doc, text: r1.value.doc.text.slice(0, 200) });
      await stampDoc(win, "single-1");
      const r2 = await liveProbe(win, A, "pg-live", "Live page");
      const docAfter = await findDocFrame(win, 5000);
      const live = docAfter ? await docState(docAfter) : null;
      await shot(win, "02-render-live");
      const fontDoc = await findDocFrame(win, 5000);
      const font = fontDoc ? await fontDoc.evaluate(async () => {
        const code = document.createElement("code"); code.textContent = "font probe 0123"; code.className = "font-mono";
        document.body.appendChild(code);
        let loaded = null; try { loaded = (await document.fonts.load('12px "JetBrains Mono Variable"')).length; } catch (e) { loaded = String(e); }
        await document.fonts.ready;
        const family = getComputedStyle(code).fontFamily;
        const faces = [...document.fonts].filter((f) => /JetBrains/i.test(f.family)).map((f) => f.status);
        const check = document.fonts.check('12px "JetBrains Mono Variable"');
        code.remove();
        return { computedFamily: family, loadedFaces: loaded, faceStatuses: faces, check };
      }).catch((e) => ({ error: String(e) })) : null;
      results.font = font;
      record("snapshot-first-open", r1.ok, { artifacts: r1.value?.doc?.artifacts, renderedOnOpen: r1.value?.m?.rendered,
        text: r1.value?.doc?.text?.slice(0, 200) });
      record("render", r2.ok, {
        liveArrivalRendered: r2.ok, snapshotArtifactShownOnFirstOpen: !!r1.value?.doc?.artifacts?.includes("pg-snapshot"),
        svgSample: r2.value?.m?.svgSample, fallbackNotes: r2.value?.m?.notes,
        rendererFrames: r2.value?.m?.rendererFrames, meta: live?.meta, csp: live?.csp,
        hostMessagesSeenAfterStamp: live?.msgs, docUrl: live?.url?.slice(0, 160),
      });

      // 2. hide/show + Reload Webviews: does the prior artifact come back
      // (snapshot), and does a fresh live artifact arrive (reconnected)?
      if (CHECKS.has("hideshow")) {
        await stampDoc(win, "before-hide");
        await win.keyboard.press("Control+Shift+E"); // Explorer container replaces ours
        await sleep(3000);
        await shot(win, "03-hidden-explorer");
        await openCompanion(win);
        const hSnap = await waitFor(async () => { const d = await findDocFrame(win, 5000); return d ? docState(d) : null; },
          (v) => v && ["pg-snapshot", "pg-live"].every((id) => v.artifacts.includes(id)), 30_000, 1500);
        await shot(win, "04-after-show");
        const hd = await findDocFrame(win, 5000); const hs = hd ? await docState(hd) : null;
        const hLive = await liveProbe(win, A, "pg-after-show", "After show page");
        await shot(win, "04b-after-show-live");
        await stampDoc(win, "before-reload");
        await palette(win, "Developer: Reload Webviews");
        const rSnap = await waitFor(async () => { const d = await findDocFrame(win, 5000); return d ? docState(d) : null; },
          (v) => v && ["pg-snapshot", "pg-live", "pg-after-show"].every((id) => v.artifacts.includes(id)), 30_000, 1500);
        await shot(win, "05-after-reload-webviews");
        const rd = await findDocFrame(win, 5000); const rs = rd ? await docState(rd) : null;
        const rLive = await liveProbe(win, A, "pg-after-reload", "After reload page");
        await shot(win, "05b-after-reload-live");
        record("hideshow-snapshot", hSnap.ok && rSnap.ok, {
          afterShow: { priorArtifactBack: hSnap.ok, documentReloaded: hs?.stamp !== "before-hide", artifacts: hs?.artifacts, text: hs?.text?.slice(0, 200) },
          afterReloadWebviews: { priorArtifactBack: rSnap.ok, documentReloaded: rs?.stamp !== "before-reload", artifacts: rs?.artifacts },
        });
        record("hideshow-reconnect", hLive.ok && rLive.ok, { liveAfterShow: hLive.ok, liveAfterReload: rLive.ok,
          renderedAfterReload: rLive.value?.m?.rendered });
      }

      // 2b. cross-session notification: a standalone session B on the same
      // daemon gets a decision request; the view (bound to SESSION) must toast
      // "deepPairing: Decision needed" and must not show B's artifact.
      if (CHECKS.has("crosssession")) {
        await stampDoc(win, "xsess");
        const docBefore = await findDocFrame(win, 5000).then((d) => (d ? docState(d) : null));
        const cli = (...args) => runCli(A, args);
        const opened = JSON.parse(await cli("open"));
        log("standalone session B", opened);
        const optsFile = path.join(OUT, "options-b.json");
        await fs.writeFile(optsFile, JSON.stringify({
          title: "Session B decision", context: "Pick a replay backend for session B",
          options: [
            { id: "redis", title: "Redis Streams", description: "Use Redis Streams", pros: [], cons: [], effort: "medium", risk: "medium" },
            { id: "local", title: "Local file", description: "Keep a local replay file", pros: [], cons: [], effort: "low", risk: "low" },
          ],
        }));
        const presented = JSON.parse(await cli("present", "options", "--session-id", opened.sessionId, "--request-id", crypto.randomUUID(), "--file", optsFile));
        log("presented in B", presented);
        const toast = await waitFor(() => win.evaluate(() => [...document.querySelectorAll(".notifications-toasts .notification-toast, .notification-list-item")]
          .map((e) => e.textContent || "")), (v) => v.some((t) => t.includes("deepPairing: Decision needed")), 20_000, 500);
        await shot(win, "10-cross-session-toast");
        // Sample the view for ~8 s: B's artifact must never appear, even briefly.
        let leakText = null;
        for (let i = 0; i < 16 && leakText === null; i++) {
          const f = await findDocFrame(win, 3000);
          leakText = f ? await f.evaluate((bid) => {
            const t = document.body.innerText; const i = t.search(/Session B decision|replay backend for session B/);
            if (document.querySelector(`[data-artifact-id="${bid}"], [data-artifact-item="${bid}"]`)) return `artifact element ${bid}`;
            return i < 0 ? null : t.slice(Math.max(0, i - 200), i + 120);
          }, presented.artifactId).catch(() => null) : null;
          if (leakText) await shot(win, "10b-cross-session-leak");
          else await sleep(500);
        }
        // Positive control for the frame instrument: an A-session artifact
        // seeded now must be seen as a live frame stamped with A's session.
        const control = await liveProbe(win, A, "pg-xsess-control", "Cross-session control page");
        const docAfter = await findDocFrame(win, 5000).then((d) => (d ? docState(d) : null));
        // Isolation = no live frame of session B reaches A's document. B's REST
        // history in the aggregate ("All", labelled with B's session) is allowed.
        const frames = (docAfter?.msgs ?? []).filter((m) => m.type === "dp:message");
        const wrong = frames.filter((m) => (m.sessionId && m.sessionId !== SESSION) || m.artifactId === presented.artifactId
          || (m.raw ?? "").includes(opened.sessionId) || (m.raw ?? "").includes(presented.artifactId));
        // Informational: with the agent filter on A's session, B's item must not be listed.
        const filterView = await (await findDocFrame(win, 5000))?.evaluate((bid) => {
          const btns = [...document.querySelectorAll("[data-agents-filter] button")];
          const mine = btns.find((b) => /VS Code webview 728/.test(b.textContent || ""));
          if (!mine) return { filter: "absent", buttons: btns.map((b) => b.textContent) };
          mine.click();
          return new Promise((r) => setTimeout(() => {
            const listed = !!document.querySelector(`[data-artifact-item="${bid}"]`);
            const all = btns.find((b) => /^All/.test((b.textContent || "").trim())); all?.click();
            r({ filter: (mine.textContent || "").trim(), bListedUnderAFilter: listed });
          }, 800));
        }, presented.artifactId).catch((e) => ({ error: String(e) }));
        const leaked = wrong.length > 0;
        record("crosssession-toast", toast.ok, { toastTexts: toast.value, sessionB: opened.sessionId, decisionId: presented.decisionId });
        const controlFrames = frames.filter((m) => m.artifactId === "pg-xsess-control" && m.sessionId === SESSION).length;
        record("crosssession-isolation", !leaked && !!docAfter && controlFrames > 0, { controlRendered: control.ok, controlFrames,
          liveFramesSeen: frames.length, frameTypes: frames.map((m) => `${m.frame}:${m.sessionId ?? "-"}`),
          wrongSessionFrames: wrong.map((m) => ({ frame: m.frame, sessionId: m.sessionId, artifactId: m.artifactId })),
          bShownInAggregate: !!docAfter?.artifacts?.includes(presented.artifactId), aggregateText: leakText, filterView, bArtifactId: presented.artifactId, viewArtifacts: docAfter?.artifacts,
          viewArtifactsBefore: docBefore?.artifacts, documentReloaded: docAfter?.stamp !== docBefore?.stamp });
      }

      // 3b. single-root port move: restart the daemon on a new window.
      if (CHECKS.has("portmove")) {
        await stampDoc(win, "before-portmove");
        const oldPort = A.port;
        await A.stop();
        await sleep(2000);
        await A.start(PORT_BASE + 1000);
        const moved = await waitFor(async () => { const d = await findDocFrame(win, 5000); return d ? docState(d) : null; },
          (v) => v && v.meta === `http://localhost:${A.port}`, 30_000, 1000);
        const pm = await liveProbe(win, A, "pg-after-move", "After port move page");
        await shot(win, "06-after-port-move");
        record("portmove-single", moved.ok && pm.ok && pm.value?.m?.rendererFrames?.some((u) => u.includes(`:${A.port}/`)), {
          oldPort, newPort: A.port, metaAfter: moved.value?.meta, documentRebuilt: moved.value?.stamp !== "before-portmove",
          cspAfter: moved.value?.csp, liveRendered: pm.ok, rendererFrames: pm.value?.m?.rendererFrames, notes: pm.value?.m?.notes });
      }
      await closeApp();
      await saveResults();
    }

    // #762 — webview writes (trusted local desktop), restart, removal, token exposure.
    if (CHECKS.has("auth")) {
      await C.start();
      const opened = JSON.parse(await runCli(C, ["open"]));
      const S = opened.sessionId; results.authSession = S;
      const art1 = await presentPage(C, S, "auth-page-1");
      session = await launch(C.project, "auth");
      const { win, net } = session;
      await openCompanion(win);
      const shown = await waitRendered(win, art1, 45_000);
      await shot(win, "20-auth-open");
      await stampDoc(win, "auth-1");
      const exp1 = await tokenExposure(win, C.token);
      const banner1 = await bannerState(win);
      const n0 = net.length;
      const approved = await approveInView(win, art1);
      await sleep(3000);
      const status1 = await pageStatus(C, S, art1);
      await shot(win, "21-auth-approved");
      const api = (rows) => rows.filter((r) => r.path?.startsWith("/api/"));
      const writes1 = api(net.slice(n0)).filter((r) => r.method !== "GET");
      const ack = api(net).filter((r) => r.path?.startsWith(`/api/companion-presence/`) && r.path.endsWith("/hydrated"));
      const authRows = net.filter((r) => r.hasAuth);
      const authOnlyToDaemon = authRows.every((r) => r.origin === `http://localhost:${C.port}`);
      const urlLeak = net.some((r) => (r.url ?? "").includes(C.token));
      record("auth-write", shown.ok && approved && status1 === "approved" && writes1.some((r) => r.hasAuth && r.status >= 200 && r.status < 300)
        && ack.some((r) => r.hasAuth && r.status >= 200 && r.status < 300) && authOnlyToDaemon && !urlLeak, {
        session: S, artifact: art1, clickedApprove: approved, storedStatus: status1, banner: banner1,
        writes: publicRows(writes1), presenceAck: publicRows(ack), authRequests: authRows.length,
        authOrigins: [...new Set(authRows.map((r) => r.origin))], authOnlyToDaemon, tokenInAnyUrl: urlLeak,
        any401: api(net).filter((r) => r.status === 401).map((r) => `${r.method} ${r.path}`) });
      record("auth-token-exposure", exp1.docFound && exp1.authElementPresent === false && !exp1.inDocDom && !exp1.inWindowGlobals
        && !exp1.inStorage && !exp1.inBridgeMessages && !exp1.inAnyFrameDom && !urlLeak, { ...exp1, inNetworkUrls: urlLeak });

      // #766 (b) heartbeat quietness: with a good binding, the extension must
      // not re-send its token probe (GET /api/files, no Origin) on heartbeats.
      if (CHECKS.has("quiet")) {
        const before = (await readReqLog(C)).filter((r) => r.p === "/api/files" && r.o === "none");
        const t0 = Date.now(); const mt0 = (await fs.stat(path.join(C.project, ".deeppairing/daemon.json"))).mtimeMs;
        await sleep(Number(env.QUIET_MS || 65_000));
        const mt1 = (await fs.stat(path.join(C.project, ".deeppairing/daemon.json"))).mtimeMs;
        const during = (await readReqLog(C)).filter((r) => r.t >= t0 && r.o === "none" && r.p.startsWith("/api/") && !r.p.startsWith("/api/internal/"));
        const probes = during.filter((r) => r.p === "/api/files");
        record("heartbeat-quiet", probes.length === 0 && mt1 !== mt0, {
          tokenProbesBeforeWindow: before.length, tokenProbesBeforeWithAuth: before.filter((r) => r.h).length,
          heartbeatRewroteDaemonJson: mt1 !== mt0, extensionApiRequestsInWindow: during.map((r) => `${r.m} ${r.p} auth=${!!r.h}`),
          tokenProbesInWindow: probes.length });
      }

      // 2. same-port restart: new pid + token, view must rebind and write again.
      const old = { port: C.port, pid: C.proc?.pid, token: C.token };
      await C.stop();
      await sleep(1500);
      await C.start();
      const restartIdx = net.length; // the new daemon.json is written before start() returns
      const samePort = C.port === old.port, newToken = C.token !== old.token;
      const rebuilt = await waitFor(async () => { const d = await findDocFrame(win, 5000); return d ? docState(d) : null; },
        (v) => v && v.stamp !== "auth-1", 45_000, 1000);
      const art2 = await presentPage(C, S, "auth-page-2");
      const shown2 = await waitRendered(win, art2, 45_000);
      const n1 = net.length;
      const approved2 = await approveInView(win, art2);
      await sleep(3000);
      const status2 = await pageStatus(C, S, art2);
      const writes2 = api(net.slice(n1)).filter((r) => r.method !== "GET");
      const exp2 = await tokenExposure(win, C.token);
      const oldTokenSeen = (await tokenExposure(win, old.token));
      await shot(win, "22-auth-after-same-port-restart");
      const postRestart = net.slice(restartIdx).filter((r) => r.hasAuth);
      const oldTokenRequestsAfterRestart = postRestart.filter((r) => r.authHash === bearerHash(old.token)).length;
      const newTokenRequestsAfterRestart = postRestart.filter((r) => r.authHash === bearerHash(C.token)).length;
      const otherTokenRequestsAfterRestart = postRestart.length - oldTokenRequestsAfterRestart - newTokenRequestsAfterRestart;
      record("auth-same-port-restart", samePort && newToken && rebuilt.ok && approved2 && status2 === "approved"
        && writes2.some((r) => r.hasAuth && r.status >= 200 && r.status < 300 && r.authHash === bearerHash(C.token))
        && oldTokenRequestsAfterRestart === 0 && otherTokenRequestsAfterRestart === 0, {
        oldTokenRequestsAfterRestart, newTokenRequestsAfterRestart, otherTokenRequestsAfterRestart,
        samePort, newPid: C.proc?.pid !== old.pid, newToken, documentRebuilt: rebuilt.ok, artifactShown: shown2.ok,
        clickedApprove: approved2, storedStatus: status2, writes: publicRows(writes2),
        newTokenExposure: exp2, oldTokenStillAnywhere: Object.entries(oldTokenSeen).filter(([k, v]) => k.startsWith("in") && v === true).map(([k]) => k) });

      // #766 (a) credential-rejected: daemon.json names the right daemon but a
      // wrong token (daemon NOT restarted). One acceptance probe, then read-only.
      if (CHECKS.has("rejected")) {
        const djPath = path.join(C.project, ".deeppairing/daemon.json");
        const real = C.token; const wrong = crypto.randomBytes(32).toString("hex");
        const log401Before = await filesAuth401(C);
        const t0 = Date.now(); const n = net.length;
        await stampDoc(win, "pre-reject");
        const dj = JSON.parse(await fs.readFile(djPath, "utf8"));
        const tmp = `${djPath}.dp728tmp`;
        await fs.writeFile(tmp, JSON.stringify({ ...dj, authToken: wrong }, null, 2), { mode: 0o600 });
        await fs.rename(tmp, djPath);
        const ban = await waitFor(() => bannerState(win), (v) => v?.reason === "credential-rejected", 30_000, 500);
        await shot(win, "28-credential-rejected");
        const rlog1 = (await readReqLog(C)).filter((r) => r.t >= t0);
        const wrongReqs = rlog1.filter((r) => r.h === hashPrefix(wrong));
        const log401AtBanner = await filesAuth401(C);
        // Observe ~2 heartbeats: does the daemon rewrite its real token, and what follows?
        await sleep(Number(env.REJECT_OBSERVE_MS || 65_000));
        const djAfter = JSON.parse(await fs.readFile(djPath, "utf8"));
        const restored = djAfter.authToken === real;
        const rlog2 = (await readReqLog(C)).filter((r) => r.t >= t0);
        const wrongReqs2 = rlog2.filter((r) => r.h === hashPrefix(wrong));
        const banAfter = await bannerState(win);
        const log401After = await filesAuth401(C);
        const webviewAuthWrong = net.slice(n).filter((r) => r.hasAuth && r.authHash === bearerHash(wrong)).length;
        await shot(win, "29-after-reject-observe");
        record("credential-rejected", ban.ok && wrongReqs.length === 1 && wrongReqs[0].p === "/api/files" && wrongReqs[0].o === "none"
          && webviewAuthWrong === 0 && wrongReqs2.length === 1, {
          banner: ban.value, wrongTokenRequestsAtBanner: wrongReqs.map((r) => `${r.m} ${r.p} origin=${r.o}`),
          wrongTokenRequestsAfterObserve: wrongReqs2.length, webviewRequestsWithWrongToken: webviewAuthWrong,
          filesAuth401: { before: log401Before, atBanner: log401AtBanner, afterObserve: log401After },
          heartbeatRestoredRealToken: restored, bannerAfterObserve: banAfter,
          extensionRequestsDuring: rlog2.filter((r) => r.o === "none" && !r.p.startsWith("/api/internal/")).map((r) => `${r.m} ${r.p} tok=${r.h === hashPrefix(real) ? "real" : r.h === hashPrefix(wrong) ? "wrong" : r.h ? "other" : "none"}`) });
        if (!restored) { // put the real token back so later checks start from a good binding
          await fs.writeFile(tmp, JSON.stringify({ ...djAfter, authToken: real }, null, 2), { mode: 0o600 }); await fs.rename(tmp, djPath);
        }
        await waitFor(() => bannerState(win), (v) => v === null, 30_000, 1000);
      }

      // #766 (e) repair dialog save: POST /api/prompts with Authorization.
      if (CHECKS.has("repair")) {
        const optsFile = path.join(OUT, "options-repair.json");
        await fs.writeFile(optsFile, JSON.stringify({ title: "Repair probe", context: "Pick a store for the repair probe",
          options: [{ id: "a", title: "Alpha store", description: "A", pros: [], cons: [], effort: "low", risk: "low" },
                    { id: "b", title: "Beta store", description: "B", pros: [], cons: [], effort: "low", risk: "low" }] }));
        const pres = JSON.parse(await runCli(C, ["present", "options", "--session-id", S, "--request-id", crypto.randomUUID(), "--file", optsFile]));
        const resolve = await fetch(`http://127.0.0.1:${C.port}/api/internal/sessions/${S}/decisions/${pres.decisionId}/resolve`, {
          method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${C.token}` }, body: JSON.stringify({ optionId: "a", reasoning: "repair probe" }) });
        const n = net.length;
        const opened = await waitFor(async () => {
          const doc = await findDocFrame(win, 5000); if (!doc) return null;
          await ensureArtifactOpen(doc, pres.artifactId);
          const btn = doc.getByRole("button", { name: /Re-pair/ }).first();
          if (!(await btn.count())) return null;
          await btn.click({ timeout: 5000 }); return true;
        }, (v) => v === true, 30_000, 1500);
        let saved = false;
        if (opened.ok) {
          const doc = await findDocFrame(win, 5000);
          const save = doc.getByRole("button", { name: /Save to \.deeppairing\/prompts/ }).first();
          await save.click({ timeout: 10_000 }).then(() => { saved = true; }).catch(() => {});
          await sleep(2500);
        }
        await shot(win, "30-repair-saved");
        const prompts = net.slice(n).filter((r) => r.path === "/api/prompts");
        let files = []; try { files = await fs.readdir(path.join(C.project, ".deeppairing/prompts")); } catch {}
        record("repair-save", prompts.some((r) => r.method === "POST" && r.hasAuth && r.status >= 200 && r.status < 300), {
          resolveStatus: resolve.status, rePairOpened: opened.ok, saveClicked: saved, promptRequests: publicRows(prompts), promptFilesWritten: files.length });
      }

      // 3. daemon.json removed (daemon left running): banner, no Authorization.
      const art3 = await presentPage(C, S, "auth-page-3");
      await waitRendered(win, art3, 45_000);
      await stampDoc(win, "auth-2");
      const n2 = net.length;
      await fs.rm(path.join(C.project, ".deeppairing/daemon.json"));
      const removedAt = Date.now();
      const ban = await waitFor(() => bannerState(win), (v) => !!v, 20_000, 500);
      await shot(win, "23-auth-daemon-json-removed");
      const approved3 = await approveInView(win, art3).catch(() => false);
      await sleep(2000);
      const after = net.slice(n2);
      const status3 = await pageStatus(C, S, art3);
      let recreated = false; try { await fs.access(path.join(C.project, ".deeppairing/daemon.json")); recreated = true; } catch {}
      const ackAfterRemoval = after.filter((r) => r.path?.includes("/companion-presence/") && r.path.endsWith("/hydrated")).length;
      record("readonly-no-ack-removed", ackAfterRemoval === 0, { hydratedAckRequestsAfterRemoval: ackAfterRemoval, banner: ban.value?.reason });
      record("auth-daemon-json-removed", ban.ok && after.filter((r) => r.hasAuth).length === 0 && status3 !== "approved", {
        banner: ban.value, authRequestsAfterRemoval: after.filter((r) => r.hasAuth).length,
        requestsAfterRemoval: publicRows(after).map((r) => `${r.method} ${r.path} ${r.status} auth=${r.hasAuth}`),
        approveAttempted: approved3, storedStatusAfterAttempt: status3, daemonJsonRecreatedByHeartbeatBeforeEnd: recreated,
        checkedWithinMs: Date.now() - removedAt });
      results.authDaemonLog401 = await daemonLog401(C);
      results.authNetwork = publicRows(net);
      await closeApp();
      // Restore daemon.json for the following contexts (restart writes it again).
      if (!recreated) { await C.stop(); await sleep(1000); await C.start(); }
      await saveResults();
    }

    // #764 (a) multi-root: remove the folder that supplied the bound daemon by
    // editing the .code-workspace file (no daemon.json event). The credential
    // must be withdrawn and the view rebound to the remaining folder's daemon.
    if (CHECKS.has("authmulti")) {
      if (!C.proc) await C.start();
      await D.start(PORT_BASE + 3000);
      const sess = {};
      for (const d of [C, D]) {
        const o = JSON.parse(await runCli(d, ["open"])); sess[d.name] = o.sessionId;
        sess[`${d.name}art`] = await presentPage(d, o.sessionId, `multi-auth-${d.name}`);
      }
      const wsFile = path.join(work, "auth-multi.code-workspace");
      await fs.writeFile(wsFile, JSON.stringify({ folders: [{ path: C.project }, { path: D.project }] }, null, 2));
      session = await launch(wsFile, "authmulti");
      const { win, net } = session;
      await openCompanion(win);
      const first = await waitFor(async () => { const d = await findDocFrame(win, 5000); return d ? docState(d) : null; }, (v) => v && v.meta, 45_000, 1000);
      const bound = [C, D].find((d) => first.value?.meta === `http://localhost:${d.port}`);
      const other = bound === C ? D : C;
      log("authmulti bound", bound?.name, { C: C.port, D: D.port });
      const boundWrite = bound ? await approveInView(win, sess[`${bound.name}art`]) : false;
      await sleep(2500);
      const boundStatus = bound ? await pageStatus(bound, sess[bound.name], sess[`${bound.name}art`]) : null;
      const boundAuthOk = bound ? net.some((r) => r.authHash === bearerHash(bound.token) && r.method === "POST" && r.status === 200) : false;
      await shot(win, "26-authmulti-bound");
      await stampDoc(win, "authmulti-1");
      const mt = async (d) => (await fs.stat(path.join(d.project, ".deeppairing/daemon.json"))).mtimeMs;
      const mtBefore = bound ? await mt(bound) : null;
      const cut = net.length;
      await fs.writeFile(wsFile, JSON.stringify({ folders: [{ path: other.project }] }, null, 2));
      const rebound = await waitFor(async () => { const d = await findDocFrame(win, 5000); return d ? docState(d) : null; },
        (v) => v && v.stamp !== "authmulti-1" && v.meta === `http://localhost:${other.port}`, 45_000, 1000);
      const banner = await bannerState(win);
      const otherShown = await waitRendered(win, sess[`${other.name}art`], 30_000);
      const otherWrite = await approveInView(win, sess[`${other.name}art`]);
      await sleep(2500);
      const otherStatus = await pageStatus(other, sess[other.name], sess[`${other.name}art`]);
      const after = net.slice(cut).filter((r) => r.hasAuth);
      const removedTokenAfter = bound ? after.filter((r) => r.authHash === bearerHash(bound.token)).length : null;
      const removedOriginAuth = bound ? after.filter((r) => r.origin === `http://localhost:${bound.port}`).length : null;
      const otherTokenAfter = after.filter((r) => r.authHash === bearerHash(other.token)).length;
      const mtAfter = bound ? await mt(bound) : null;
      const exp = await tokenExposure(win, bound?.token ?? "\u0000none");
      await shot(win, "27-authmulti-after-folder-removed");
      record("auth-multiroot-folder-removed", !!bound && boundWrite && boundStatus === "approved" && boundAuthOk && rebound.ok
        && removedTokenAfter === 0 && removedOriginAuth === 0 && otherWrite && otherStatus === "approved" && otherTokenAfter > 0, {
        bound: bound?.name, ports: { C: C.port, D: D.port }, writeBeforeRemoval: { clicked: boundWrite, storedStatus: boundStatus, authWithBoundToken: boundAuthOk },
        removalMethod: "rewrote the .code-workspace file without the bound folder",
        boundDaemonJsonUntouchedSinceRemoval: mtBefore === mtAfter ? "unchanged" : "rewritten (heartbeat) - see note",
        documentRebuilt: rebound.ok, nowFollowing: rebound.value?.meta, bannerAfter: banner, otherArtifactShown: otherShown.ok,
        writeAfterRemoval: { clicked: otherWrite, storedStatus: otherStatus }, removedFolderTokenRequestsAfter: removedTokenAfter,
        authRequestsToRemovedOriginAfter: removedOriginAuth, otherTokenRequestsAfter: otherTokenAfter,
        removedTokenExposureAfter: Object.entries(exp).filter(([k, v]) => k.startsWith("in") && v === true).map(([k]) => k) });
      await closeApp();
    }

    // 4a. DEEPPAIRING_DEV=true: the dev document must carry no credential.
    if (CHECKS.has("authdev")) {
      if (!C.proc) await C.start();
      session = await launch(C.project, "authdev", { env: { DEEPPAIRING_DEV: "true" } });
      const { win, net } = session;
      await openCompanion(win);
      await sleep(8000);
      let devDoc = null;
      for (const f of win.frames()) {
        if (!f.url().startsWith("vscode-webview://")) continue;
        try {
          const d = await f.evaluate(() => {
            const el = document.getElementById("deeppairing-webview-auth");
            return { hasRoot: !!document.querySelector("#root"), authEl: el ? el.textContent : null,
              meta: document.querySelector('meta[name="deeppairing-daemon-origin"]')?.getAttribute("content") ?? null, html: document.documentElement.outerHTML };
          });
          if (d.hasRoot) devDoc = d;
        } catch {}
      }
      await shot(win, "24-authdev");
      const exp = devDoc ? { inDocDom: devDoc.html.includes(C.token) } : null;
      let reason = null; try { reason = devDoc?.authEl ? JSON.parse(devDoc.authEl) : null; } catch { reason = { unparsable: true }; }
      const authReq = net.filter((r) => r.hasAuth).length;
      record("auth-dev-fail-closed", !!devDoc && reason?.writes === "unavailable" && reason?.reason === "dev" && !exp.inDocDom && authReq === 0, {
        docFound: !!devDoc, authPayload: reason ? { writes: reason.writes, reason: reason.reason, hasTokenField: "token" in reason } : null,
        tokenInDevDoc: exp?.inDocDom ?? null, authRequests: authReq, webviewRequests: publicRows(net).map((r) => `${r.method} ${r.origin}${r.path} ${r.status}`).slice(0, 20),
        note: "dev document loads the companion from a Vite dev server on :3848, which is not running here; the banner itself cannot render" });
      await closeApp();
    }

    // 4b. Untrusted workspace (trust enabled, startup prompt off -> restricted mode).
    if (CHECKS.has("authuntrusted")) {
      if (!C.proc) await C.start();
      session = await launch(C.project, "authuntrusted", { untrusted: true });
      const { win, net } = session;
      await openCompanion(win);
      const doc = await findDocFrame(win, 20_000);
      const ban = doc ? await waitFor(() => bannerState(win), (v) => !!v, 20_000, 1000) : { ok: false, value: null };
      const exp = doc ? await tokenExposure(win, C.token) : null;
      const restricted = await win.evaluate(() => document.body.innerText.includes("Restricted Mode"));
      await shot(win, "25-authuntrusted");
      const authReq = net.filter((r) => r.hasAuth).length;
      const ackUntrusted = net.filter((r) => r.path?.includes("/companion-presence/") && r.path.endsWith("/hydrated")).length;
      record("readonly-no-ack-untrusted", ackUntrusted === 0, { hydratedAckRequests: ackUntrusted, banner: ban.value?.reason });
      record("auth-untrusted-fail-closed", authReq === 0 && (!doc || (ban.value?.reason === "untrusted" && !exp.inDocDom)), {
        restrictedModeShown: restricted, companionDocumentLoaded: !!doc, banner: ban.value, tokenExposure: exp, authRequests: authReq,
        daemonInfoFromWebview: net.filter((r) => r.path === "/api/daemon-info").length });
      await closeApp();
    }

    // 3. multi-root
    if (CHECKS.has("multiroot")) {
      if (!A.proc) { await A.start(); await A.post("register", { title: "VS Code webview 728" }); }
      await sleep(12_000); // stagger the two daemons' 30 s heartbeats
      await B.start();
      await B.post("register", { title: "VS Code webview 728 B" });
      const wsFile = path.join(work, "multi.code-workspace");
      await fs.writeFile(wsFile, JSON.stringify({ folders: [{ path: A.project }, { path: B.project }] }, null, 2));
      session = await launch(wsFile, "multi");
      const { win } = session;
      let navs = 0;
      win.on("framenavigated", (f) => { if (f.url().startsWith("vscode-webview://")) { navs++; log(`webview frame navigated: ${f.url().slice(0, 140)}`); } });
      await openCompanion(win);
      const first = await waitFor(async () => { const d = await findDocFrame(win, 5000); return d ? docState(d) : null; },
        (v) => v && v.meta, 60_000, 1500);
      const followed = first.value?.meta;
      const followedDaemon = daemons.find((d) => followed === `http://localhost:${d.port}`);
      log("multi-root follows", followed, followedDaemon?.name, { A: A.port, B: B.port });
      const startProbe = followedDaemon ? await liveProbe(win, followedDaemon, "pg-multi-start", "Multi-root start page") : { ok: false };
      await shot(win, "07-multiroot-start");
      await stampDoc(win, "multi-1");
      const navsAtStamp = navs;
      const samples = [];
      const t0 = Date.now();
      while (Date.now() - t0 < OBSERVE_MS) {
        await sleep(10_000);
        const d = await findDocFrame(win, 5000);
        const s = d ? await docState(d) : null;
        const mt = {};
        for (const dm of daemons) { try { mt[dm.name] = (await fs.stat(path.join(dm.project, ".deeppairing/daemon.json"))).mtime.toISOString(); } catch { mt[dm.name] = null; } }
        samples.push({ t: Math.round((Date.now() - t0) / 1000), stamp: s?.stamp ?? null, meta: s?.meta ?? null, daemonJsonMtime: mt });
        log("multi sample", samples.at(-1));
      }
      const stable = samples.every((s) => s.stamp === "multi-1" && s.meta === followed) && navs === navsAtStamp;
      const mtimesA = new Set(samples.map((s) => s.daemonJsonMtime.A)); const mtimesB = new Set(samples.map((s) => s.daemonJsonMtime.B));
      // How often the freshest daemon.json flipped between folders (the pre-fix rebuild trigger).
      let flips = 0, prevNewest = null;
      for (const s of samples) { const n = s.daemonJsonMtime.A > s.daemonJsonMtime.B ? "A" : "B"; if (prevNewest && n !== prevNewest) flips++; prevNewest = n; }
      await shot(win, "08-multiroot-after-observe");
      record("multiroot-stable", stable && !!followedDaemon && startProbe.ok, { followed, followedDaemon: followedDaemon?.name, ports: { A: A.port, B: B.port },
        liveRenderedAtStart: startProbe.ok, observedMs: OBSERVE_MS, webviewNavigationsDuringObserve: navs - navsAtStamp,
        distinctHeartbeatMtimes: { A: mtimesA.size, B: mtimesB.size }, freshestFileFlips: flips, samples });

      // Port move of the followed daemon in multi-root.
      if (followedDaemon) {
        const oldPort = followedDaemon.port;
        const other = followedDaemon === A ? B : A;
        await followedDaemon.stop();
        await sleep(2000);
        await followedDaemon.start(PORT_BASE + 2000);
        const moved = await waitFor(async () => { const d = await findDocFrame(win, 5000); return d ? docState(d) : null; },
          (v) => v && v.stamp !== "multi-1" && v.meta && (v.meta === `http://localhost:${followedDaemon.port}` || v.meta === `http://localhost:${other.port}`), 40_000, 1000);
        await sleep(5000); // allow a second switch (delete -> other, create -> moved) to settle
        const settled = await findDocFrame(win, 5000).then((d) => (d ? docState(d) : null));
        const landedDaemon = settled?.meta === `http://localhost:${followedDaemon.port}` ? followedDaemon : settled?.meta === `http://localhost:${other.port}` ? other : null;
        const pm = landedDaemon ? await liveProbe(win, landedDaemon, "pg-multi-after-move", "Multi-root after move page") : { ok: false };
        await shot(win, "09-multiroot-after-port-move");
        record("multiroot-portmove", moved.ok && pm.ok, { oldPort, newPort: followedDaemon.port, otherPort: other.port, nowFollowing: settled?.meta,
          followsMovedDaemon: landedDaemon === followedDaemon, switchedToOther: landedDaemon === other, documentRebuilt: moved.ok,
          liveRendered: pm.ok, rendererFrames: pm.value?.m?.rendererFrames, notes: pm.value?.m?.notes });
      }
      results.multiNavigationsTotal = navs;
      await closeApp();
    }
  } catch (e) {
    results.error = String(e?.stack || e);
    log("ERROR", results.error);
    if (session) await shot(session.win, "zz-error");
  } finally {
    await closeApp();
    for (const d of daemons) await d.stop();
    results.console = { cspApiRefusalCount: consoleStats.cspApiRefusals.length, cspApiRefusals: consoleStats.cspApiRefusals.slice(0, 20),
      http401Count: consoleStats.http401.length, http401: consoleStats.http401.slice(0, 20) };
    if (results.font) {
      const fontOk = !results.font.error && /JetBrains Mono/.test(results.font.computedFamily ?? "") && results.font.check === true
        && (results.font.faceStatuses ?? []).includes("loaded") && !consoleStats.http401.some((x) => /\.woff2/.test(x));
      record("fonts", fontOk, { ...results.font, woff2_401s: consoleStats.http401.filter((x) => /\.woff2/.test(x)).length });
    }
    record("no-csp-api-refusals", consoleStats.cspApiRefusals.length === 0, { count: consoleStats.cspApiRefusals.length });
    results.finishedUtc = new Date().toISOString();
    await saveResults();
  }
}

main().then(() => process.exit(results.error ? 2 : 0), (e) => { console.error(e); process.exit(3); });
