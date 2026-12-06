import fs from "node:fs";
import crypto from "node:crypto";
import http from "node:http";
import {spawn} from "node:child_process";
const BASE = "/root/dp767-activation";
const RUN = BASE + "/run";
const WORKSPACE = process.argv[3];
const ENTRY = BASE + "/product/daemon.js";
const NODE = BASE + "/node";
const STATE = RUN + "/controller.json";
const LOG = RUN + "/requests.jsonl";
const SESSION = "stage2_wsl";
const IDS = {snapshot: "art_stage2_snapshot", live: "art_stage2_live"};
const TITLES = {snapshot: "Stage 2 snapshot witness", live: "Stage 2 live witness"};
// Root is deliberate: only the disposable, harness-owned Ubuntu Base WSL1
// import is supported. Never invoke this against a personal distribution.
process.umask(0o077);
function ownedPath(value, directory = false) {
  const stat = fs.lstatSync(value);
  assert(!stat.isSymbolicLink() && stat.uid === 0 &&
    (directory ? stat.isDirectory() : stat.isFile()) && fs.realpathSync(value) === value);
}
function ownedProcess(state) {
  assert(Number.isInteger(state.pid) && state.pid > 1 && state.workspace === WORKSPACE);
  const args = fs.readFileSync("/proc/" + state.pid + "/cmdline", "utf8").split("\0").filter(Boolean);
  assert(JSON.stringify(args) === JSON.stringify([NODE, "--require", BASE + "/product-observer.cjs", ENTRY]));
  assert(fs.readlinkSync("/proc/" + state.pid + "/cwd") === WORKSPACE);
  assert(fs.readlinkSync("/proc/" + state.pid + "/exe") === NODE);
  assert(fs.readFileSync("/proc/" + state.pid + "/stat", "utf8").split(") ")[1].split(" ")[19] === state.startTime);
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
function assert(ok) { if (!ok) throw new Error("stage2-controller-failed"); }
function save(value) { fs.writeFileSync(STATE, JSON.stringify(value), {mode: 0o600}); }
function load() { ownedPath(STATE); const state = JSON.parse(fs.readFileSync(STATE, "utf8")); ownedProcess(state); return state; }
function rows(offset = 0) {
  const bytes = fs.readFileSync(LOG);
  assert(bytes.length <= 8 * 1024 * 1024 && offset <= bytes.length);
  return bytes.subarray(offset).toString("utf8").split("\n").filter(Boolean).map(line => JSON.parse(line));
}
async function request(state, route, {body, auth = true} = {}) {
  const response = await fetch("http://127.0.0.1:" + state.port + route, {
    method: body ? "POST" : "GET", redirect: "manual", signal: AbortSignal.timeout(7000),
    headers: {"X-DP-Stage2-Control": state.control, "X-Project-Hash": state.hash,
      ...(auth ? {Authorization: "Bearer " + state.token} : {}),
      ...(body ? {"Content-Type": "application/json"} : {})},
    ...(body ? {body: JSON.stringify(body)} : {})
  });
  return response;
}
async function seed(state, which) {
  const title = TITLES[which];
  const response = await request(state, "/api/internal/sessions/" + SESSION + "/artifacts", {body: {
    expectedProjectRoot: WORKSPACE, id: IDS[which], type: "page", title,
    content: {title, html: "<h1>" + title + "</h1><p>Disposable remote delivery witness.</p>"}
  }});
  assert(response.ok);
  await response.arrayBuffer();
  if (which === "live") { state.liveSeeded = true; save(state); }
}
async function wsControl(state) {
  return await new Promise(resolve => {
    const req = http.request({
      host: "127.0.0.1", port: state.port, path: "/ws?projectHash=" + state.hash,
      headers: {Connection: "Upgrade", Upgrade: "websocket",
        "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": crypto.randomBytes(16).toString("base64"),
        Authorization: "Bearer " + state.token, "X-DP-Stage2-Control": state.control}
    });
    req.setTimeout(5000, () => req.destroy());
    req.once("upgrade", (response, socket) => { socket.destroy(); resolve(response.statusCode === 101); });
    req.once("response", response => { response.resume(); resolve(false); });
    req.once("error", () => resolve(false));
    req.once("close", () => resolve(false));
    req.end();
  });
}
async function prepare() {
  assert(process.version === "v22.13.0" && process.geteuid() === 0 && fs.existsSync(NODE) && fs.existsSync(ENTRY));
  assert(!fs.existsSync(RUN) && !fs.existsSync(WORKSPACE + "/.deeppairing"));
  for (const folder of [RUN, WORKSPACE, RUN + "/home", RUN + "/tmp", RUN + "/cache", RUN + "/runtime"]) {
    fs.mkdirSync(folder, {recursive: true, mode: 0o700});
  }
  const control = crypto.randomBytes(24).toString("hex");
  fs.writeFileSync(LOG, "", {mode: 0o600});
  const output = fs.openSync(RUN + "/daemon-private.log", "a", 0o600);
  const child = spawn(NODE, ["--require", BASE + "/product-observer.cjs", ENTRY], {
    cwd: WORKSPACE, detached: true, stdio: ["ignore", output, output],
    env: {PATH: process.env.PATH, HOME: RUN + "/home", TMPDIR: RUN + "/tmp",
      XDG_CACHE_HOME: RUN + "/cache", XDG_RUNTIME_DIR: RUN + "/runtime",
      DEEPPAIRING_PROJECT_ROOT: WORKSPACE, DEEPPAIRING_NO_OPEN: "1", BROWSER: "none",
      DEEPPAIRING_PORT_BASE: "26000", DEEPPAIRING_PORT_SPAN: "32",
      DP_STAGE2_CONTROL: control, DP_STAGE2_OBSERVATIONS: LOG}
  });
  child.on("error", () => {}); // Never print spawn details or inherited environment.
  fs.closeSync(output);
  child.unref();
  let state = {pid: child.pid, control, workspace: WORKSPACE, startTime: fs.readFileSync("/proc/" + child.pid + "/stat", "utf8").split(") ")[1].split(" ")[19]};
  save(state); // Retain owned PID for cleanup even if readiness fails.
  const deadline = Date.now() + 25000;
  while (Date.now() < deadline) {
    try {
      const meta = JSON.parse(fs.readFileSync(WORKSPACE + "/.deeppairing/daemon.json", "utf8"));
      if (meta.pid === child.pid && Number.isInteger(meta.port) && meta.port >= 26000 && meta.port < 26032 && /^[A-Za-z0-9_-]{32,256}$/.test(meta.authToken)) {
        const info = await (await fetch("http://127.0.0.1:" + meta.port + "/api/daemon-info", {signal: AbortSignal.timeout(3000)})).json();
        if (info.pid === child.pid && info.projectRoot === WORKSPACE && info.projectHash === crypto.createHash("sha256").update(WORKSPACE).digest("hex").slice(0, 8)) {
          state = {...state, port: meta.port, token: meta.authToken, hash: info.projectHash};
          break;
        }
      }
    } catch {}
    await sleep(150);
  }
  assert(state.token); ownedProcess(state);
  save(state);
  const register = await request(state, "/api/internal/sessions/" + SESSION + "/register", {body: {
    expectedProjectRoot: WORKSPACE, title: "Stage 2 WSL fixture"
  }});
  assert(register.ok);
  await register.arrayBuffer();
  const positive = await request(state, "/api/files"); const positiveStatus = positive.status; await positive.arrayBuffer();
  const negative = await request(state, "/api/files", {auth: false}); const negativeStatus = negative.status; await negative.arrayBuffer();
  const upgrade = await wsControl(state);
  await seed(state, "snapshot");
  const all = rows();
  state.controls = {
    httpPositive: positiveStatus === 400 && all.some(r => r.kind === "http" && r.controller && r.route === "files" && r.authorizationPresent),
    httpNegative: negativeStatus === 401 && all.some(r => r.kind === "http" && r.controller && r.route === "files" && !r.authorizationPresent),
    wsPositive: upgrade && all.some(r => r.kind === "ws" && r.controller && r.authorizationPresent)
  };
  assert(Object.values(state.controls).every(Boolean));
  state.offset = fs.statSync(LOG).size;
  save(state);
  console.log(JSON.stringify({prepared: true, controlsPassed: true}));
}
function proof(state) {
  const observed = rows(state.offset);
  const product = observed.filter(row => !row.controller);
  const controls = observed.filter(row => row.controller);
  return {
    controllerControlsPassed: Object.values(state.controls || {}).length === 3 && Object.values(state.controls).every(Boolean),
    productWebSocketObserved: product.some(r => r.kind === "ws" && r.route === "socket"),
    productHttpObserved: product.some(r => r.kind === "http"),
    productAuthorizationAbsent: product.every(r => r.authorizationPresent === false),
    liveSeedAttributed: state.liveSeeded === true && controls.some(r => r.kind === "http" && r.route === "controller-artifacts" && r.authorizationPresent),
    controllerMarkerNotSeenOnUnexpectedRoute: controls.every(r => r.route === "controller-artifacts")
  };
}
async function stop() {
  if (!fs.existsSync(STATE)) return;
  ownedPath(STATE);
  const state = JSON.parse(fs.readFileSync(STATE, "utf8"));
  assert(Number.isInteger(state.pid) && state.pid > 1);
  if (!fs.existsSync("/proc/" + state.pid)) return;
  ownedProcess(state);
  process.kill(state.pid, "SIGTERM");
  for (let i = 0; i < 40; i++) {
    try { process.kill(state.pid, 0); } catch { return; }
    await sleep(100);
  }
  ownedProcess(state);
  process.kill(state.pid, "SIGKILL");
  for (let i = 0; i < 20; i++) { try { process.kill(state.pid, 0); } catch { return; } await sleep(100); }
  throw new Error();
}
try {
  assert(process.platform === "linux" && process.geteuid() === 0 && process.argv.length === 4 &&
    /^\/root\/dp767-[0-9a-f]{32}$/.test(WORKSPACE) && process.execPath === NODE);
  ownedPath("/root", true); ownedPath(BASE, true); ownedPath(BASE + "/product", true); ownedPath(WORKSPACE, true);
  for (const file of [NODE, ENTRY, BASE + "/product-observer.cjs", BASE + "/wsl-controller.mjs"]) ownedPath(file);
  assert(fs.realpathSync(process.argv[1]) === BASE + "/wsl-controller.mjs");
  const action = process.argv[2];
  if (action === "prepare") await prepare();
  else if (action === "seed-live") { await seed(load(), "live"); console.log('{"seeded":true}'); }
  else if (action === "proof") console.log(JSON.stringify(proof(load())));
  else if (action === "exposure-digest") {
    // Private subprocess response only; never publish this value as evidence.
    const token = load().token;
    assert(typeof token === "string" && /^[A-Za-z0-9_-]{32,256}$/.test(token));
    console.log(JSON.stringify({digest: crypto.createHash("sha256").update(token).digest("hex"), length: token.length}));
  }

  else if (action === "stop") { await stop(); console.log('{"stopped":true}'); }
  else throw new Error();
} catch {
  console.log('{"controllerFailed":true}');
  process.exitCode = 1;
}
