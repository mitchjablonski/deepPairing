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
const consoleStats = { cspApiRefusals: [], http401: [] };
const CHECKS = new Set((env.CHECKS || "render,hideshow,crosssession,portmove,multiroot").split(","));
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
    this.proc = spawn(process.execPath, [entry], {
      cwd: this.project, stdio: ["ignore", outLog, outLog],
      env: { ...env, HOME: this.home, USERPROFILE: this.home, DEEPPAIRING_PROJECT_ROOT: this.project,
        DEEPPAIRING_NO_OPEN: "1", BROWSER: "none", DEEPPAIRING_PORT_BASE: String(base), DEEPPAIRING_PORT_SPAN: String(PORT_SPAN) },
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
async function launch(workspaceArg, label) {
  const root = path.join(OUT, `vscode-${label}`);
  const userData = path.join(root, "user-data");
  await fs.mkdir(path.join(userData, "User"), { recursive: true });
  await fs.writeFile(path.join(userData, "User/settings.json"), JSON.stringify({
    "workbench.startupEditor": "none", "telemetry.telemetryLevel": "off", "update.mode": "none",
    "extensions.autoUpdate": false, "extensions.autoCheckUpdates": false, "workbench.enableExperiments": false,
    "security.workspace.trust.enabled": false, "window.restoreWindows": "none", "workbench.tips.enabled": false,
    "git.enabled": false, "chat.disableAIFeatures": true,
  }, null, 2));
  const args = [
    workspaceArg, `--user-data-dir=${userData}`, `--extensions-dir=${path.join(root, "extensions")}`,
    `--extensionDevelopmentPath=${path.join(REPO, "packages/vscode-extension")}`,
    "--disable-workspace-trust", "--skip-welcome", "--skip-release-notes", "--disable-telemetry",
    "--no-sandbox", "--disable-gpu", "--disable-updates", "--new-window",
  ];
  log(`launch VS Code (${label})`, args);
  const app = await _electron.launch({ executablePath: codeExe, args, env: { ...env, VSCODE_SKIP_PRELAUNCH: "1" }, timeout: 90_000 });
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
  return { app, win, root };
}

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

// ------------------------------------------------------------------ main ---
async function main() {
  await fs.mkdir(OUT, { recursive: true });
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
  const daemons = [A, B];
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
    record("no-csp-api-refusals", consoleStats.cspApiRefusals.length === 0, { count: consoleStats.cspApiRefusals.length });
    results.finishedUtc = new Date().toISOString();
    await saveResults();
  }
}

main().then(() => process.exit(results.error ? 2 : 0), (e) => { console.error(e); process.exit(3); });
