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

const env = process.env;
const REPO = must("DP_REPO");
const OUT = must("OUT");
const req = createRequire(path.join(must("HARNESS_DEPS"), "noop.js"));
const { _electron } = req("playwright-core");
const { downloadAndUnzipVSCode } = req("@vscode/test-electron");
const CHECKS = new Set((env.CHECKS || "render,hideshow,portmove,multiroot").split(","));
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
  }
  async seedPage(id, title) {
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
    artifacts: [...document.querySelectorAll("[data-artifact-id]")].map((e) => e.getAttribute("data-artifact-id")),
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
    if (document.querySelector(`[data-dp-pane][data-artifact-id="${id}"]`)) return "pane";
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
      if (typeof t === "string" && t.startsWith("dp:")) window.__dp728msgs.push({ type: t, origin: e.origin, own: e.origin === window.origin });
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

      // 1. render + live arrival + own-origin messages
      const r1 = await waitRendered(win, "pg-snapshot", 60_000);
      await shot(win, "01-render-snapshot");
      if (r1.value?.doc) log("doc state", { ...r1.value.doc, text: r1.value.doc.text.slice(0, 200) });
      log("mermaid state", r1.value?.m);
      await stampDoc(win, "single-1");
      await A.seedPage("pg-live", "Live page");
      const r2 = await waitRendered(win, "pg-live", 45_000);
      const docAfter = await findDocFrame(win, 5000);
      const live = docAfter ? await docState(docAfter) : null;
      await shot(win, "02-render-live");
      record("render", r1.ok && r2.ok, {
        snapshotRendered: r1.ok, liveArrivalRendered: r2.ok,
        svgSample: r2.value?.m?.svgSample ?? r1.value?.m?.svgSample, fallbackNotes: r2.value?.m?.notes,
        rendererFrames: r2.value?.m?.rendererFrames, meta: live?.meta, csp: live?.csp,
        hostMessagesSeenAfterStamp: live?.msgs, docUrl: live?.url?.slice(0, 160),
      });

      // 2. hide/show + Reload Webviews
      if (CHECKS.has("hideshow")) {
        await stampDoc(win, "before-hide");
        await win.keyboard.press("Control+Shift+E"); // Explorer container replaces ours
        await sleep(3000);
        await shot(win, "03-hidden-explorer");
        await openCompanion(win);
        const h = await waitRendered(win, "pg-live", 45_000);
        const hd = await findDocFrame(win, 5000); const hs = hd ? await docState(hd) : null;
        await shot(win, "04-after-show");
        await stampDoc(win, "before-reload");
        await palette(win, "Developer: Reload Webviews");
        const rl = await waitRendered(win, "pg-live", 45_000);
        const rd = await findDocFrame(win, 5000); const rs = rd ? await docState(rd) : null;
        await shot(win, "05-after-reload-webviews");
        record("hideshow", h.ok && rl.ok, {
          afterShow: { restored: h.ok, stampSurvived: hs?.stamp, artifacts: hs?.artifacts, rendered: h.value?.m?.rendered },
          afterReloadWebviews: { restored: rl.ok, stampSurvived: rs?.stamp, artifacts: rs?.artifacts, rendered: rl.value?.m?.rendered },
        });
      }

      // 3b. single-root port move: restart the daemon on a new window.
      if (CHECKS.has("portmove")) {
        await stampDoc(win, "before-portmove");
        const oldPort = A.port;
        await A.stop();
        await sleep(2000);
        await A.start(PORT_BASE + 1000);
        const pm = await waitFor(async () => {
          const doc = await findDocFrame(win, 5000); if (!doc) return { doc: null };
          const d = await docState(doc);
          if (d.artifacts.includes("pg-live")) await ensureArtifactOpen(doc, "pg-live");
          return { doc: d, m: await mermaidState(win) };
        }, (v) => v.doc && v.doc.meta === `http://localhost:${A.port}` && v.doc.artifacts.includes("pg-live") && v.m.rendered > 0, 60_000, 2000);
        await shot(win, "06-after-port-move");
        record("portmove-single", pm.ok, { oldPort, newPort: A.port, meta: pm.value?.doc?.meta, stamp: pm.value?.doc?.stamp,
          artifacts: pm.value?.doc?.artifacts, rendered: pm.value?.m?.rendered, rendererFrames: pm.value?.m?.rendererFrames, notes: pm.value?.m?.notes });
      }
      await closeApp();
      await saveResults();
    }

    // 3. multi-root
    if (CHECKS.has("multiroot")) {
      if (!A.proc) { await A.start(); await A.post("register", { title: "VS Code webview 728" }); await A.seedPage("pg-live", "Live page"); }
      await B.start();
      await B.post("register", { title: "VS Code webview 728 B" });
      await B.seedPage("pg-b", "Folder B page");
      const wsFile = path.join(work, "multi.code-workspace");
      await fs.writeFile(wsFile, JSON.stringify({ folders: [{ path: A.project }, { path: B.project }] }, null, 2));
      session = await launch(wsFile, "multi");
      const { win } = session;
      let navs = 0;
      win.on("framenavigated", (f) => { if (f.url().startsWith("vscode-webview://")) { navs++; log(`webview frame navigated: ${f.url().slice(0, 140)}`); } });
      await openCompanion(win);
      const first = await waitFor(async () => { const d = await findDocFrame(win, 5000); return d ? docState(d) : null; },
        (v) => v && v.meta && v.artifacts.length > 0, 60_000, 1500);
      const followed = first.value?.meta;
      const followedDaemon = daemons.find((d) => followed === `http://localhost:${d.port}`);
      log("multi-root follows", followed, followedDaemon?.name);
      const expectId = followedDaemon === B ? "pg-b" : "pg-live";
      await waitRendered(win, expectId, 45_000);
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
      await shot(win, "08-multiroot-after-observe");
      record("multiroot-stable", stable && !!followedDaemon, { followed, followedDaemon: followedDaemon?.name, observedMs: OBSERVE_MS,
        webviewNavigationsDuringObserve: navs - navsAtStamp, distinctHeartbeatMtimes: { A: mtimesA.size, B: mtimesB.size }, samples });

      // Port move of the followed daemon in multi-root.
      if (followedDaemon) {
        const oldPort = followedDaemon.port;
        await followedDaemon.stop();
        await sleep(2000);
        await followedDaemon.start(PORT_BASE + 2000);
        const id2 = followedDaemon === B ? "pg-b" : "pg-live";
        const other = followedDaemon === A ? B : A;
        const pm = await waitFor(async () => {
          const d = await findDocFrame(win, 5000); if (!d) return { doc: null };
          const s = await docState(d);
          for (const id of s.artifacts) if (id === id2 || id === (other === B ? "pg-b" : "pg-live")) await ensureArtifactOpen(d, id);
          return { doc: s, m: await mermaidState(win) };
        }, (v) => v.doc && v.doc.stamp !== "multi-1" && v.doc.meta && v.doc.artifacts.length > 0 && v.m.rendered > 0, 60_000, 2000);
        const landed = pm.value?.doc?.meta;
        await shot(win, "09-multiroot-after-port-move");
        record("multiroot-portmove", pm.ok, { oldPort, newPort: followedDaemon.port, otherPort: other.port, nowFollowing: landed,
          followsMovedDaemon: landed === `http://localhost:${followedDaemon.port}`, switchedToOther: landed === `http://localhost:${other.port}`,
          artifacts: pm.value?.doc?.artifacts, rendered: pm.value?.m?.rendered, notes: pm.value?.m?.notes });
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
    results.finishedUtc = new Date().toISOString();
    await saveResults();
  }
}

main().then(() => process.exit(results.error ? 2 : 0), (e) => { console.error(e); process.exit(3); });
