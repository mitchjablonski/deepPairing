import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";

const versions = { before: "ea0951c8ec646b6f864099d346ca1fb1d2f1c6f5", after: "a2d6c71f35cb580ae2ca1d8c37482d5a7968789a" };
assert.equal(process.platform, "win32");
assert.equal(process.versions.node.split(".")[0], "24");
assert.equal(process.env.RUNNER_ENVIRONMENT, "github-hosted");
console.log("Windows", process.version, process.arch);
for (const [dir, sha] of Object.entries(versions)) {
  assert.equal(execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim(), sha);
  console.log(dir, sha, JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).packageManager);
}
const hash = root => createHash("sha256").update(root).digest("hex").slice(0, 8);
function project(home, slot) {
  for (let i = 0; i < 10000; i++) {
    const root = join(home, "p" + i);
    if (parseInt(hash(root), 16) % 128 === slot) return root;
  }
  throw new Error("slot unavailable");
}
async function read(port, path, headers) {
  const r = await fetch("http://127.0.0.1:" + port + path, { headers, redirect: "error", signal: AbortSignal.timeout(8000) });
  assert.equal(r.status, 200);
  return r.json();
}
const samples = [];
async function run(which, pair) {
  const home = mkdtempSync(join(process.env.RUNNER_TEMP, "dp980-"));
  const base = 35000 + pair * 128;
  const children = [];
  async function start(slot) {
    const root = project(home, slot);
    mkdirSync(root);
    const child = spawn(process.execPath, [resolve(which, "claude-plugin/server/daemon.js")], {
      cwd: root, stdio: "ignore", windowsHide: true, env: {
        SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, TEMP: home, TMP: home,
        HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
        DEEPPAIRING_NO_OPEN: "1", DEEPPAIRING_PROJECT_ROOT: root, DEEPPAIRING_PORT_BASE: String(base), DEEPPAIRING_PORT_SPAN: "128",
      }
    });
    children.push(child);
    let info;
    for (let i = 0; i < 200; i++) {
      assert.equal(child.exitCode, null, "daemon exited");
      try { info = JSON.parse(readFileSync(join(root, ".deeppairing", "daemon.json"), "utf8")); break; } catch { await delay(75); }
    }
    assert.equal(info?.port, base + slot);
    assert.equal(info.pid, child.pid);
    assert(typeof info.authToken === "string" && info.authToken.length > 0);
    const id = await read(info.port, "/api/daemon-info");
    assert.equal(id.pid, child.pid);
    assert.equal(id.projectRoot, root);
    return { root, port: info.port, token: info.authToken };
  }
  try {
    const a = await start(64);
    const b = await start(pair % 2 ? 116 : 11);
    const sample = { which, pair, slot: b.port-base };
    const measure = async (name, fresh) => {
      const time = performance.now();
      const list = await read(a.port, "/api/projects" + (fresh ? "?fresh=1" : ""));
      sample[name] = Math.round((performance.now()-time)*10)/10;
      assert.equal(list.selfPort, a.port);
      assert(list.projects.some(p => p.port === a.port && p.isSelf && p.projectRoot === a.root));
      sample[name+"Peer"] = list.projects.some(p => p.port === b.port && !p.isSelf && p.projectRoot === b.root);
    };
    await measure("cold", false);
    await measure("cachedFresh", true);
    await delay(2200);
    await measure("fresh", true);
    await measure("warm", false);
    sample.warmSeries = [];
    for (let i = 0; i < 20; i++) {
      await measure("repeat", false);
      assert(sample.repeatPeer);
      sample.warmSeries.push(sample.repeat);
    }
    const inbox = await read(a.port, "/api/inbox", { Authorization: "Bearer " + a.token, "X-Project-Hash": hash(a.root) });
    sample.live = inbox.totals.liveProjects;
    console.log("MEASURE", JSON.stringify(sample));
    samples.push(sample);
  } finally {
    await Promise.all(children.map(async child => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const done = once(child, "exit", { signal: AbortSignal.timeout(5000) });
      child.kill();
      await done;
    }));
  }
}
for (let i = 0; i < 6; i++) {
  for (const which of ([0, 3, 4].includes(i) ? ["after","before"] : ["before","after"])) await run(which, i);
}
assert(samples.filter(s => s.which === "after").every(s => s.live === 2 && s.coldPeer && s.cachedFreshPeer && s.freshPeer && s.warmPeer), "missed peer");
