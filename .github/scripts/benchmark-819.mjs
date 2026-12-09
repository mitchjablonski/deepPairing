import assert from "node:assert/strict";
import { execFileSync, execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const scratch = path.resolve(process.argv[2]);
const require = createRequire(path.join(scratch, "browser", "package.json"));
process.env.PLAYWRIGHT_BROWSERS_PATH = path.join(scratch, "chromium");
const { chromium } = require("playwright");

const heading = "One-Shot Review";
const paragraph = "Verify browser feedback after CLI exit.";
const fixture = '<!doctype html><title>One-Shot Review</title><h1>One-Shot Review</h1><p>Verify browser feedback after CLI exit.</p>';
const hash = (text) => createHash("sha256").update(text).digest("hex");
const elapsed = (start) => Math.round((performance.now() - start) * 100) / 100;

const results = {
  runnerImage: process.env.ImageOS,
  runnerImageVersion: process.env.ImageVersion,
  node: process.version,
  npm: execFileSync("npm", ["--version"], { encoding: "utf8" }).trim(),
  playwright: require("playwright/package.json").version,
  fixtureSha256: hash(fixture),
  runs: [],
};

async function run(label, portBase) {
  const root = path.join(scratch, "trial-" + label);
  const project = path.join(root, "project");
  const home = path.join(root, "home");
  const temp = path.join(root, "tmp");
  await Promise.all([project, home, temp].map((dir) => mkdir(dir, { recursive: true })));
  await writeFile(path.join(project, "package.json"), '{"name":"dp819-fixture","version":"1.0.0","private":true}\n');
  await writeFile(path.join(project, "page.html"), fixture);
  const env = {
    PATH: process.env.PATH,
    LANG: "C.UTF-8",
    HOME: home,
    USERPROFILE: home,
    CLAUDE_CONFIG_DIR: home,
    TMPDIR: temp,
    npm_config_cache: path.join(root, "npm-cache"),
    DEEPPAIRING_PROJECT_ROOT: project,
    DEEPPAIRING_NO_OPEN: "1",
    DEEPPAIRING_PORT_BASE: String(portBase),
    DEEPPAIRING_PORT_SPAN: "20",
  };
  const trial = { label, portBase, commands: [] };
  results.runs.push(trial);
  const artifact = path.join(scratch, label);
  const tarballs = (await readdir(artifact)).filter((name) => name.endsWith(".tgz")).sort();
  assert.equal(tarballs.length, 2);
  const opts = { cwd: project, env, encoding: "utf8", timeout: 30_000 };
  const CLI = path.join(project, "node_modules/.bin/deeppairing");

  async function cli(phase, args) {
    const entry = {
      phase,
      args: args.map((arg, index) => args[index - 1] === "--session-id" ? "<session>" : arg),
    };
    trial.commands.push(entry);
    const start = performance.now();
    try {
      const { stdout } = await exec(CLI, args, opts);
      entry.exitCode = 0;
      return stdout;
    } catch (error) {
      entry.exitCode = typeof error.code === "number" ? error.code : null;
      entry.signal = error.signal;
      throw new Error("CLI command failed in " + phase);
    } finally {
      entry.ms = elapsed(start);
    }
  }

  let phase = "install";
  let browser;
  let sessionId;
  let installed = false;
  try {
    let start = performance.now();
    await exec("npm", ["install", "--no-audit", "--no-fund", ...tarballs.map((name) => path.join(artifact, name))],
      { ...opts, timeout: 180_000 });
    trial.installMs = elapsed(start);
    installed = true;

    phase = "discovery";
    start = performance.now();
    for (const args of [["guide"], ["present", "page", "--help"]]) {
      const output = await cli(phase, args);
      assert.ok(output.trim());
      trial.commands.at(-1).stdoutBytes = Buffer.byteLength(output);
      trial.commands.at(-1).stdoutSha256 = hash(output);
    }
    trial.discoveryMs = elapsed(start);

    phase = "first receipt";
    const flowStart = performance.now();
    const args = ["present", "page", "--file", "page.html"];
    if (label === "baseline") {
      const opened = JSON.parse(await cli("first review", ["open"]));
      sessionId = opened.sessionId;
      assert.match(sessionId, /^review_[\w-]+$/);
      args.push("--session-id", sessionId);
    }
    const receipt = JSON.parse(await cli("first review", args));
    trial.firstReceiptMs = elapsed(flowStart);
    assert.match(receipt.sessionId, /^review_[\w-]+$/);
    if (sessionId) assert.equal(receipt.sessionId, sessionId);
    sessionId = receipt.sessionId;
    assert.match(receipt.artifactId, /^art_[\w-]+$/);
    const url = new URL(receipt.companionUrl);
    assert.equal(url.protocol, "http:");
    assert.equal(url.hostname, "localhost");
    assert.ok(Number(url.port) >= portBase && Number(url.port) < portBase + 20);
    assert.equal(url.searchParams.get("session"), sessionId);
    trial.receipt = {
      port: Number(url.port),
      sessionIdValid: true,
      artifactIdValid: true,
      sessionMatchesUrl: true,
    };

    phase = "browser startup";
    start = performance.now();
    browser = await chromium.launch({ timeout: 30_000, env: { ...env, XDG_CACHE_HOME: path.join(root, "browser-cache") } });
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    trial.browserStartupMs = elapsed(start);
    trial.chromium = browser.version();

    phase = "first render";
    start = performance.now();
    const hydrated = page.waitForResponse((response) =>
      new URL(response.url()).pathname === "/api/companion-presence/" + sessionId + "/hydrated" &&
      response.request().method() === "POST" && response.ok(), { timeout: 25_000 });
    await Promise.all([hydrated, page.goto(url.href, { timeout: 25_000 })]);
    const pane = page.locator('[data-dp-pane][data-artifact-id="' + receipt.artifactId + '"]:not([inert])');
    const frame = pane.getByTestId("page-artifact").frameLocator("iframe");
    const fixtureHeading = frame.getByRole("heading", { name: heading, exact: true });
    trial.artifactSelectionClicks = 0;
    if (label === "baseline" && !(await pane.isVisible())) {
      await page.locator('button[data-artifact-item="' + receipt.artifactId + '"]').click({ timeout: 15_000 });
      trial.artifactSelectionClicks++;
    }
    await fixtureHeading.waitFor({ state: "visible", timeout: 15_000 });
    await frame.getByText(paragraph, { exact: true }).waitFor({ state: "visible", timeout: 15_000 });
    trial.navigationToFixtureVisibleMs = elapsed(start);
    trial.firstReviewToFixtureVisibleMs = elapsed(flowStart);
    trial.fixtureVisible = true;
  } catch {
    trial.failedPhase = phase;
    process.exitCode = 1;
  } finally {
    if (browser) {
      try {
        await browser.close();
      } catch {
        trial.browserCloseFailed = true;
        process.exitCode = 1;
      }
    }
    if (installed) {
      try {
        const args = sessionId ? ["stop", "--session-id", sessionId] : ["stop"];
        const stop = JSON.parse(await cli("cleanup", args));
        trial.cleanupStatus = stop.status;
        assert.ok(stop.status === 'stopped' || stop.status === 'not_running', 'Owned daemon remains active');
      } catch {
        trial.cleanupFailed = true;
        process.exitCode = 1;
      }
    }
    trial.firstReviewCliCommands = trial.commands.filter((command) => command.phase === "first review").length;
    trial.cliCommandsThroughFirstReview = trial.commands.filter((command) => command.phase !== "cleanup").length;
    await writeFile(path.join(scratch, "results.json"), JSON.stringify(results, null, 2) + "\n");
  }
}

await run("baseline", 45100);
await run("candidate", 45200);
console.log(JSON.stringify(results, null, 2));
