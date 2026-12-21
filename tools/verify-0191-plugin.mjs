#!/usr/bin/env node
// Hosted release check. Exercise the marketplace launcher without a checkout,
// a workspace build, or access to the runner's normal project/user state.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const version = "0.1.91";
const portBase = 33500;
const portSpan = 8;

function requireCheck(condition) {
  if (!condition) throw new Error("Verification failed");
}

function jsonFile(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

async function until(predicate, timeout) {
  const deadline = Date.now() + timeout;
  while (!predicate()) {
    requireCheck(Date.now() < deadline);
    await delay(50);
  }
}

function stdioRpc(child) {
  let buffer = "";
  let id = 0;
  let pending;
  let closed = false;

  function fail() {
    closed = true;
    buffer = "";
    pending?.complete(undefined);
  }

  child.once("error", fail);
  child.once("exit", fail);
  child.stdin.on("error", fail);
  child.stdout.on("error", fail);
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    if (closed) return;
    buffer += chunk;
    if (buffer.length > 2 * 1024 * 1024) return fail();
    let end;
    while ((end = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, end).trim();
      buffer = buffer.slice(end + 1);
      if (!line) continue;
      let message;
      try { message = JSON.parse(line); } catch { return fail(); }
      if (message?.id === pending?.id) pending?.complete(message);
    }
  });

  function send(method, params, requestId) {
    requireCheck(!closed);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params, id: requestId }) + "\n");
  }

  return {
    notify: send,
    request(method, params, timeout) {
      requireCheck(!closed && !pending);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(fail, timeout);
        pending = {
          id: ++id,
          complete(message) {
            clearTimeout(timer);
            pending = undefined;
            if (message?.jsonrpc === "2.0" && !message.error && message.result) resolve(message.result);
            else reject(new Error("MCP request failed"));
          },
        };
        send(method, params, id);
      });
    },
  };
}

const report = { platform: process.platform, node: process.versions.node, version, initialize: false, tools: false, daemon: false, companion: false, cleanup: true };
let stage = "setup";
let fixture;
let child;
let guard;
let claims;

try {
  requireCheck(process.env.GITHUB_ACTIONS === "true" && process.env.RUNNER_TEMP && process.versions.node.startsWith("24."));
  const tempRoot = fs.realpathSync(process.env.RUNNER_TEMP);
  const created = fs.realpathSync(fs.mkdtempSync(path.join(tempRoot, "dp-0191-plugin-")));
  requireCheck(path.dirname(created) === tempRoot);
  fixture = created;

  const plugin = path.join(fixture, "plugin");
  const home = path.join(fixture, "home");
  const project = path.join(fixture, "project");
  const scratch = path.join(fixture, "tmp");
  claims = path.join(fixture, "owned-daemons");
  for (const directory of [home, project, scratch, claims]) fs.mkdirSync(directory);
  fs.writeFileSync(path.join(project, "README.md"), "# Synthetic release verification project\n");
  fs.cpSync(path.join(process.cwd(), "claude-plugin"), plugin, {
    recursive: true,
    filter(source) {
      requireCheck(!fs.lstatSync(source).isSymbolicLink());
      return true;
    },
  });
  requireCheck(jsonFile(path.join(plugin, ".claude-plugin", "plugin.json")).version === version);
  const launcher = path.join(plugin, "server.mjs");
  const daemon = path.join(plugin, "server", "daemon.js");
  for (const file of [launcher, daemon, path.join(plugin, "server", "standalone.js")]) requireCheck(fs.statSync(file).isFile());

  // The normal launcher detaches its daemon. A test-only preload records only
  // the copied daemon's PID and lets both owned processes stop themselves,
  // even when startup never reaches a listening socket or the verifier exits.
  guard = path.join(fixture, "running");
  const preload = path.join(fixture, "ownership.mjs");
  fs.writeFileSync(guard, "running");
  fs.writeFileSync(preload, `
import fs from "node:fs";
import path from "node:path";
const { launcher, daemon, project, guard, claims, deadline } = ${JSON.stringify({ launcher, daemon, project, guard, claims, deadline: Date.now() + 70_000 })};
const entry = process.argv[1];
if ((entry !== launcher && entry !== daemon) || fs.realpathSync(process.cwd()) !== project || !fs.existsSync(guard)) process.exit(1);
if (entry === daemon) {
  const claim = path.join(claims, String(process.pid));
  fs.writeFileSync(claim, "owned", { flag: "wx" });
  process.once("exit", () => { try { fs.unlinkSync(claim); } catch {} });
}
setInterval(() => {
  if (!fs.existsSync(guard) || Date.now() >= deadline) process.exit(0);
}, 100).unref();
`);

  // Allow only OS essentials, the chosen Node binary and fixture-local paths.
  const env = {
    PATH: path.dirname(process.execPath),
    HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
    XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home, XDG_DATA_HOME: home, XDG_STATE_HOME: home,
    TMPDIR: scratch, TEMP: scratch, TMP: scratch,
    CLAUDE_CONFIG_DIR: path.join(home, ".claude"), CLAUDE_PLUGIN_ROOT: plugin,
    CLAUDE_PROJECT_DIR: project, DEEPPAIRING_PROJECT_ROOT: project,
    CLAUDE_CODE_SESSION_ID: "verify-release-0191", DEEPPAIRING_SESSION_LABEL: "Release verification",
    DEEPPAIRING_NO_OPEN: "1", DEEPPAIRING_OPEN_BROWSER: "0", BROWSER: "none",
    DEEPPAIRING_PORT_BASE: String(portBase), DEEPPAIRING_PORT_SPAN: String(portSpan),
    NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
  };
  if (process.platform === "win32" && process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;

  stage = "initialize";
  child = spawn(process.execPath, [launcher], { cwd: project, env, stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
  const rpc = stdioRpc(child);
  const init = await rpc.request("initialize", {
    protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "release-verifier", version: "1" },
  }, 45_000);
  requireCheck(init.serverInfo?.name === "deeppairing" && init.serverInfo.version === version);
  report.initialize = true;

  stage = "tools/list";
  rpc.notify("notifications/initialized", {});
  const listed = await rpc.request("tools/list", {}, 6_000);
  const names = new Set(listed.tools?.map(tool => tool.name));
  requireCheck(names.has("check_feedback") && names.has("present_findings"));
  report.tools = true;

  stage = "owned daemon";
  const info = jsonFile(path.join(project, ".deeppairing", "daemon.json"));
  const owned = fs.readdirSync(claims);
  requireCheck(owned.length === 1 && owned[0] === String(info.pid) && Number.isSafeInteger(info.pid) && info.pid > 0);
  requireCheck(info.projectRoot === project && Number.isInteger(info.port) && info.port >= portBase && info.port < portBase + portSpan);
  const origin = `http://127.0.0.1:${info.port}`;
  const get = (route) => fetch(origin + route, { signal: AbortSignal.timeout(4_000), redirect: "error" });
  const identity = await get("/api/daemon-info");
  requireCheck(identity.ok);
  const current = await identity.json();
  requireCheck(current.pid === info.pid && current.projectRoot === project && current.version === version);
  report.daemon = true;

  stage = "companion";
  const shell = await get("/");
  requireCheck(shell.status === 200 && shell.headers.get("content-type")?.includes("text/html"));
  requireCheck(/<title>deepPairing[^<]*Companion<\/title>/i.test(await shell.text()));
  report.companion = true;
} catch {
  report.failedAt = stage;
} finally {
  try {
    if (guard) fs.rmSync(guard, { force: true });
    if (child?.pid) {
      child.stdin.end();
      const exited = () => child.exitCode !== null || child.signalCode !== null;
      try { await until(exited, 2_000); }
      catch { child.kill("SIGKILL"); await until(exited, 2_000); }
    }
    if (claims) await until(() => fs.readdirSync(claims).length === 0, 5_000);
  } catch { report.cleanup = false; }
  if (fixture) {
    try { fs.rmSync(fixture, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
    catch { report.cleanup = false; }
  }
}

console.log(JSON.stringify(report));
if (report.failedAt || !report.cleanup) process.exitCode = 1;
