/**
 * The SHIPPED plugin bundle must boot with plain `node` — no workspace, no
 * dist, no node_modules — and answer an MCP handshake.
 *
 * Why this exists: from v0.1.43 to v0.1.56, `claude-plugin/server/standalone.js`
 * crashed at module load ("TypeError: Class2 is not a constructor", Node 20,
 * 22 and 24; Linux and Windows). A dynamic `import("./lifecycle.js")` made
 * esbuild wrap zod in lazy initialisers, and the MCP SDK's top-level
 * `z.custom(...)` ran before zod was initialised. Every check stayed green
 * because nothing ever loaded the bundle: in a monorepo checkout the launcher
 * (server.mjs) prefers `packages/mcp-server/dist/standalone.js`, and only a
 * marketplace install — which has no dist — runs the bundle.
 *
 * This copies ONLY `claude-plugin/` into a temp dir (exactly what a
 * marketplace install has), launches `server.mjs` with plain node, completes
 * `initialize` + `tools/list` over stdio, and stops the daemon it spawned.
 * The daemon binds the test port window and never opens a browser.
 */
import { describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { withAsyncFileLock } from "../store/file-lock.js";
import { expandReleasedRuntime, UpgradeProject } from "./plugin-upgrade.harness.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const pluginSrc = path.resolve(here, "../../../../claude-plugin");
const bundle = path.join(pluginSrc, "server", "standalone.js");

async function bearer(origin: string): Promise<string> {
  const shell = await fetch(origin + "/", { signal: AbortSignal.timeout(5_000), redirect: "error" });
  const token = (await shell.text()).match(/window\.__deepPairingToken\s*=\s*("[^"]+")/)?.[1];
  if (!token) throw new Error("Owned daemon bootstrap missing token");
  return "Bearer " + (JSON.parse(token) as string);
}

interface UpgradeState {
  sessionId: string;
  artifacts: Array<{ id: string; title: string; type: string; content: { decisionId?: string; summary?: string }; [key: string]: unknown }>;
  comments: Array<{ id: string; content: string; target: { artifactId: string; findingIndex?: number }; [key: string]: unknown }>;
  decisions: Array<{ decisionId: string; response?: { optionId: string; reasoning?: string }; [key: string]: unknown }>;
  autonomyLevel: string;
  detailDensity: string;
  persona: string;
  globalLedgerPublish: boolean;
  sessionMemory: { rejectedApproaches: Array<{ description: string; reason?: string; concept?: string; sourceArtifactId?: string; rejectedAt: string }> };
}

const rejectedFraming = "Tenant configuration storage";
const rejectedConcept = "global mutable configuration state";
const rejectedReason = "Tenant configuration must not leak between customers.";
const rejectedProposal = {
  title: rejectedFraming, context: "Choose tenant configuration storage", stakes: "medium",
  options: [
    { id: "global", title: "Global configuration", description: "Share mutable configuration between tenants", pros: ["Simple lookup"], cons: ["Tenant leakage"], effort: "low", risk: "high", concept: { name: rejectedConcept, oneLineExplanation: "All tenants share mutable state" } },
    { id: "isolated", title: "Tenant-local configuration", description: "Keep configuration scoped to each tenant", pros: ["Tenant isolation"], cons: ["Additional plumbing"], effort: "medium", risk: "low" },
  ],
};

/** Compare every retained semantic field, allowing additive candidate fields. */
function expectRetained(actual: UpgradeState, retained: UpgradeState): void {
  expect(actual.sessionId, "retained session ID").toBe(retained.sessionId);
  for (const kind of ["artifacts", "comments", "decisions"] as const) {
    for (const oldRecord of retained[kind]) {
      const found = actual[kind].find((record) => kind === "decisions"
        ? (record as UpgradeState["decisions"][number]).decisionId === (oldRecord as UpgradeState["decisions"][number]).decisionId
        : (record as { id: string }).id === (oldRecord as { id: string }).id);
      expect(found, `retained ${kind} record`).toMatchObject(oldRecord);
    }
  }
  expect(actual.autonomyLevel, "retained autonomy preference").toBe(retained.autonomyLevel);
  expect(actual.detailDensity, "retained density preference").toBe(retained.detailDensity);
  expect(actual.persona, "retained session persona").toBe(retained.persona);
  expect(actual.globalLedgerPublish, "retained project publish preference").toBe(retained.globalLedgerPublish);
  for (const rejection of retained.sessionMemory.rejectedApproaches) {
    const found = actual.sessionMemory.rejectedApproaches.find((record) => record.description === rejection.description);
    expect(found, "retained rejection memory record").toMatchObject(rejection);
  }
}

describe("standalone daemon adoption by the shipped plugin (#813)", () => {
  // Unconditional: the shipped plugin-boot CI gate must exercise this case,
  // and missing packaged output must fail rather than silently skip it.
  it("adopts the same owned neutral daemon with checkpoint only and preserves unrelated settings on repeat", async () => {
    expect(fs.existsSync(bundle), "candidate shipped bundle is required").toBe(true);
    const sandbox = new UpgradeProject();
    try {
      const candidate = path.join(sandbox.tmp, "candidate-plugin");
      fs.cpSync(pluginSrc, candidate, { recursive: true });
      // Same flag used by `open`; only the owned daemon receives it. Wrappers
      // connect through the copied marketplace launcher, with no dist fallback.
      await sandbox.start(candidate, { standalone: true });
      const sidecar = path.join(sandbox.project, ".deeppairing/daemon.json");
      const daemonPid = () => (JSON.parse(fs.readFileSync(sidecar, "utf8")) as { pid: number }).pid;
      const ownedPid = daemonPid(); // start() verified this against its ChildProcess.
      expect(fs.existsSync(path.join(sandbox.project, ".claude"))).toBe(false);
      const hooksDir = path.join(sandbox.project, ".deeppairing/hooks");
      expect(fs.existsSync(hooksDir)).toBe(false);

      const unrelated = { matcher: "Read", hooks: [{ type: "command", command: "node user-hook.mjs" }] };
      const settingsPath = path.join(sandbox.project, ".claude/settings.local.json");
      fs.mkdirSync(path.dirname(settingsPath));
      fs.writeFileSync(settingsPath, JSON.stringify({ permissions: { allow: ["Read"] }, hooks: { PostToolUse: [unrelated] } }));
      const first = await sandbox.connect(candidate, "checkpointalpha");
      expect(daemonPid()).toBe(ownedPid);
      const installed = fs.readFileSync(settingsPath, "utf8");
      expect(JSON.parse(installed)).toEqual({ permissions: { allow: ["Read"] }, hooks: {
        PostToolUse: [unrelated, {
          matcher: "Write|Edit|MultiEdit",
          hooks: [{ type: "command", command: 'node "$CLAUDE_PROJECT_DIR/.deeppairing/hooks/checkpoint.mjs"' }],
        }],
      } });
      // Native Stop/preflight hooks belong to the plugin, not local settings.
      expect(fs.readdirSync(hooksDir)).toEqual(["checkpoint.mjs"]);
      const script = fs.readFileSync(path.join(hooksDir, "checkpoint.mjs"), "utf8");
      const second = await sandbox.connect(candidate, "checkpointbeta");
      expect(second.sessionId).not.toBe(first.sessionId);
      expect(daemonPid()).toBe(ownedPid);
      expect(fs.readFileSync(settingsPath, "utf8")).toBe(installed);
      expect(fs.readdirSync(hooksDir)).toEqual(["checkpoint.mjs"]);
      expect(fs.readFileSync(path.join(hooksDir, "checkpoint.mjs"), "utf8")).toBe(script);
    } finally { await sandbox.dispose(); }
  }, 90_000);
});

describe("released runtime upgrades to the shipped plugin", () => {
  // Deliberately NOT runIf(bundle): missing packaged output must fail this gate.
  it("preserves two sessions, human feedback, rejection memory, decisions and preferences across upgrade and restart", async () => {
    expect(fs.existsSync(bundle), "candidate shipped bundle is required").toBe(true);
    const sandbox = new UpgradeProject();
    try {
      const released = path.join(sandbox.tmp, "released-plugin");
      expandReleasedRuntime(path.join(here, "fixtures/plugin-upgrade/v0.1.57"), released);
      const candidate = path.join(sandbox.tmp, "candidate-plugin");
      fs.cpSync(pluginSrc, candidate, { recursive: true });
      await sandbox.start(released);
      const snapshots: UpgradeState[] = [];
      for (const suffix of ["upgradealpha", "upgradebeta"]) {
        const { client, sessionId } = await sandbox.connect(released, suffix);
        await sandbox.tool(client, "present_findings", { title: `Upgrade findings ${suffix}`, summary: `Retain café evidence ${suffix}`, findings: [{ category: "reliability", detail: `Keep the user's retained feedback ${suffix}`, significance: "high", evidence: [{ filePath: "src/example.ts", lineStart: 2, lineEnd: 3, snippet: "const retained = true;", explanation: "A stable evidence anchor" }] }] });
        let state = await sandbox.http<UpgradeState>("/api/state", sessionId);
        const research = state.artifacts.find((artifact) => artifact.type === "research")!;
        expect(research.content.summary).toBe(`Retain café evidence ${suffix}`);
        await sandbox.http("/api/comments", sessionId, { artifactId: research.id, content: `Retained human question ${suffix}`, intent: "question", target: { artifactId: research.id, findingIndex: 0, evidenceIndex: 0 } });
        await sandbox.tool(client, "present_options", { context: `Choose retained strategy ${suffix}`, stakes: "medium", options: [{ id: "keep", title: "Keep", description: "Retain the old records", pros: ["Preserves review history"], cons: [], effort: "low", risk: "low" }, { id: "replace", title: "Replace", description: "Replace the records", pros: [], cons: ["Loses review history"], effort: "high", risk: "high" }] });
        state = await sandbox.http<UpgradeState>("/api/state", sessionId);
        const decision = state.decisions[0];
        expect(decision.decisionId).toBeTruthy();
        if (suffix === "upgradealpha") await sandbox.http(`/api/decisions/${decision.decisionId}`, sessionId, { optionId: "keep", reasoning: "The historical rationale must survive." });
        const persona = suffix === "upgradealpha" ? "stakeholder" : "new-to-this-code";
        // Autonomy/density/publish belong to the project; persona is per-session.
        await sandbox.http("/api/preferences", sessionId, { autonomyLevel: "balanced", detailDensity: "rich", globalLedgerPublish: true, persona });
        if (suffix === "upgradealpha") {
          // Reject the whole decision framing, not one option: the released
          // runtime must create the real project memory through its public API.
          await sandbox.tool(client, "present_options", rejectedProposal);
          state = await sandbox.http<UpgradeState>("/api/state", sessionId);
          const rejected = state.artifacts.find((artifact) => artifact.title === rejectedFraming)!;
          expect(rejected.type).toBe("decision");
          await sandbox.http(`/api/artifacts/${rejected.id}/status`, sessionId, { status: "rejected", feedback: rejectedReason, concept: rejectedConcept });
        }
        state = await sandbox.http<UpgradeState>("/api/state", sessionId);
        expect(state.comments[0]).toMatchObject({ content: `Retained human question ${suffix}`, target: { artifactId: research.id, findingIndex: 0, evidenceIndex: 0 } });
        expect(state).toMatchObject({ autonomyLevel: "balanced", detailDensity: "rich", globalLedgerPublish: true, persona });
        if (suffix === "upgradealpha") expect(state.decisions[0].response).toMatchObject({ optionId: "keep", reasoning: "The historical rationale must survive." });
        expect(state.sessionMemory.rejectedApproaches).toEqual([expect.objectContaining({ description: rejectedFraming, reason: rejectedReason, concept: rejectedConcept, sourceArtifactId: expect.any(String), rejectedAt: expect.any(String) })]);
        snapshots.push(state);
      }
      await sandbox.stop();

      await sandbox.start(candidate);
      for (const old of snapshots) {
        // Dead-session history is a user-facing route even before reattachment.
        expectRetained(await sandbox.http<UpgradeState>(`/api/sessions/${old.sessionId}`), old);
      }
      const alpha = await sandbox.connect(candidate, "upgradealpha");
      const beta = await sandbox.connect(candidate, "upgradebeta");
      expect(alpha.sessionId).toBe(snapshots[0].sessionId);
      expect(beta.sessionId).toBe(snapshots[1].sessionId);
      const listing = await sandbox.http<{ sessions: Array<{ id: string }> }>("/api/sessions");
      expect(listing.sessions.map((session) => session.id).sort()).toEqual(snapshots.map((state) => state.sessionId).sort());
      for (const old of snapshots) expectRetained(await sandbox.http<UpgradeState>("/api/state", old.sessionId), old);

      const expectMatchingProposalBlocked = async (client: typeof alpha.client, sessionId: string) => {
        const before = await sandbox.http<UpgradeState>("/api/state", sessionId);
        // A healthy MCP response with the specific gate code/reason, not merely
        // an exception or unavailable server, proves rejection remains useful.
        for (const proposal of [rejectedProposal, { ...rejectedProposal, title: "Service wiring", context: "Choose isolated service wiring" }]) {
          // The original framing and a differently framed proposal carrying
          // only the same named concept must both hit the preserved memory.
          const blocked = await client.callTool({ name: "present_options", arguments: proposal }, undefined, { timeout: 15_000 });
          expect(blocked.isError).toBe(true);
          expect(blocked._meta).toMatchObject({ code: "REJECTED_APPROACH_BLOCKED", retryable: false });
          const message = JSON.stringify(blocked.content);
          expect(message).toContain(proposal === rejectedProposal ? rejectedFraming : rejectedConcept);
          expect(message).toContain(rejectedReason);
        }
        const after = await sandbox.http<UpgradeState>("/api/state", sessionId);
        expect(after.artifacts.map((artifact) => artifact.id)).toEqual(before.artifacts.map((artifact) => artifact.id));
        expectRetained(after, before);
      };
      await expectMatchingProposalBlocked(alpha.client, alpha.sessionId);

      // Human can comment on OLD evidence; agent can create NEW artifacts; a
      // retained pending decision can still be resolved through the companion.
      await sandbox.http("/api/comments", alpha.sessionId, { artifactId: snapshots[0].artifacts[0].id, content: "Candidate follow-up on retained evidence", intent: "comment", target: { artifactId: snapshots[0].artifacts[0].id, findingIndex: 0 } });
      await sandbox.tool(alpha.client, "present_findings", { title: "Candidate follow-up", summary: "New durable candidate artifact", findings: [{ category: "reliability", detail: "New writes also survive restart", significance: "medium" }] });
      await sandbox.http(`/api/decisions/${snapshots[1].decisions[0].decisionId}`, beta.sessionId, { optionId: "keep", reasoning: "Resolved after upgrading." });
      await sandbox.http("/api/preferences", alpha.sessionId, { detailDensity: "terse" });
      await sandbox.http("/api/preferences", beta.sessionId, { detailDensity: "terse" });
      const afterWrites = await Promise.all(snapshots.map((state) => sandbox.http<UpgradeState>("/api/state", state.sessionId)));
      expect(afterWrites[0].comments).toHaveLength(snapshots[0].comments.length + 1);
      expect(afterWrites[0].comments.at(-1)?.content).toBe("Candidate follow-up on retained evidence");
      expect(afterWrites[0].artifacts.at(-1)?.content.summary).toBe("New durable candidate artifact");
      expect(afterWrites[0].detailDensity).toBe("terse");
      expect(afterWrites[1].decisions[0].response).toMatchObject({ optionId: "keep", reasoning: "Resolved after upgrading." });
      await sandbox.stop();

      await sandbox.start(candidate);
      for (const expected of afterWrites) expectRetained(await sandbox.http<UpgradeState>(`/api/sessions/${expected.sessionId}`), expected);
      const restarted = await sandbox.connect(candidate, "upgradealpha");
      expect(restarted.sessionId).toBe(alpha.sessionId);
      await expectMatchingProposalBlocked(restarted.client, restarted.sessionId);
      await sandbox.stop();

      // Real negative control: alter one retained on-disk record while stopped,
      // then boot a healthy candidate and read successfully BEFORE the assertion.
      // A network/startup failure cannot satisfy this expected rejection.
      const commentsPath = path.join(sandbox.project, ".deeppairing/sessions", snapshots[0].sessionId, "comments.json");
      const originalComments = fs.readFileSync(commentsPath, "utf8");
      const comments = JSON.parse(originalComments) as UpgradeState["comments"];
      comments[0].content = "NEGATIVE CONTROL: retained human question lost";
      fs.writeFileSync(commentsPath, JSON.stringify(comments));
      await sandbox.start(candidate);
      const altered = await sandbox.http<UpgradeState>(`/api/sessions/${snapshots[0].sessionId}`);
      expect(altered.comments[0].content).toBe(comments[0].content);
      expect(() => expectRetained(altered, afterWrites[0])).toThrow(/retained comments record/);
      await sandbox.stop();
      fs.writeFileSync(commentsPath, originalComments);

      const preferencesPath = path.join(sandbox.project, ".deeppairing/preferences.json");
      const originalPreferences = fs.readFileSync(preferencesPath, "utf8");
      for (const corruption of ["wipe", "lose-reason"] as const) {
        // Reset each control from the healthy snapshot: the prior corrupted
        // comment or memory must not be what makes this assertion fail.
        const preferences = JSON.parse(originalPreferences);
        expect(preferences.rejectedApproaches).toHaveLength(1);
        if (corruption === "wipe") preferences.rejectedApproaches = [];
        else delete preferences.rejectedApproaches[0].reason;
        fs.writeFileSync(preferencesPath, JSON.stringify(preferences));
        await sandbox.start(candidate);
        const lost = await sandbox.http<UpgradeState>(`/api/sessions/${snapshots[0].sessionId}`);
        if (corruption === "wipe") expect(lost.sessionMemory.rejectedApproaches).toEqual([]);
        else {
          expect(lost.sessionMemory.rejectedApproaches[0]).toMatchObject({ description: rejectedFraming, concept: rejectedConcept });
          expect(lost.sessionMemory.rejectedApproaches[0].reason).toBeUndefined();
        }
        expect(() => expectRetained(lost, afterWrites[0]), corruption).toThrow(/retained rejection memory record/);
        await sandbox.stop();
      }
      fs.writeFileSync(preferencesPath, originalPreferences);
    } finally { await sandbox.dispose(); }
  }, 90_000);
});

describe("parallel cold startup of the shipped plugin", () => {
  it("registers every wrapper with one daemon for the project", async () => {
    expect(fs.existsSync(bundle), "candidate shipped bundle is required").toBe(true);
    const windowBase = Number(process.env.DEEPPAIRING_PORT_BASE);
    expect(windowBase, "Vitest must supply an isolated daemon port window").toBeGreaterThan(0);
    const ports = Array.from({ length: 10 }, (_, index) => windowBase + index);
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "dp-plugin-parallel-")));
    const plugin = path.join(tmp, "plugin");
    const project = path.join(tmp, "project");
    const preload = path.join(tmp, "delay-daemon.mjs");
    const sessionIds = ["parallel-alpha", "parallel-beta", "parallel-gamma", "parallel-delta"];
    const clients = sessionIds.map((name) => new Client({ name, version: "1" }));

    // The sidecar only shows the last writer. Check the entire test window.
    async function findOwnedDaemons() {
      const results = await Promise.all(ports.map(async (port) => {
        const origin = "http://127.0.0.1:" + port;
        try {
          const response = await fetch(origin + "/api/daemon-info", { signal: AbortSignal.timeout(2_000), redirect: "error" });
          if (!response.ok) return;
          const identity = await response.json() as { pid: number; projectRoot: string; projectHash: string };
          if (identity.projectRoot === project && Number.isSafeInteger(identity.pid) && identity.pid > 0) {
            return { origin, port, pid: identity.pid, projectHash: identity.projectHash };
          }
        } catch { /* closed port or a service outside this fixture */ }
      }));
      return results.filter((daemon) => daemon !== undefined);
    }

    try {
      fs.cpSync(pluginSrc, plugin, { recursive: true });
      fs.mkdirSync(project);
      // Hold daemon startup briefly so the independent wrappers overlap at
      // cold discovery. The copied plugin launcher and bundles stay untouched.
      fs.writeFileSync(preload, [
        'import { setTimeout } from "node:timers/promises";',
        'import { existsSync, writeFileSync } from "node:fs";',
        'if (process.argv[1] === process.env.DP_TEST_DAEMON_ENTRY) {',
        '  writeFileSync(import.meta.filename + "." + process.pid, "started");',
        // Also drain a detached child that never gets as far as listening.
        '  setInterval(() => { if (!existsSync(import.meta.filename)) process.exit(1); }, 250).unref();',
        '  await setTimeout(1500);',
        '}',
      ].join("\n"));
      const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
      for (const key of ["VITEST", "NODE_ENV", "DEEPPAIRING_GLOBAL_DIR", "DEEPPAIRING_PUBLIC_URL"]) delete env[key];
      Object.assign(env, {
        HOME: tmp, USERPROFILE: tmp, XDG_CONFIG_HOME: path.join(tmp, ".config"), CLAUDE_CONFIG_DIR: path.join(tmp, ".claude"),
        CLAUDE_PROJECT_DIR: project, DEEPPAIRING_PROJECT_ROOT: project,
        DEEPPAIRING_NO_OPEN: "1", DEEPPAIRING_OPEN_BROWSER: "0", BROWSER: "none",
        DEEPPAIRING_PORT_SPAN: String(ports.length),
        NODE_OPTIONS: "--import=" + pathToFileURL(preload).href,
        DP_TEST_DAEMON_ENTRY: path.join(plugin, "server", "daemon.js"),
      });
      // Stop one real launcher after it claims startup, before it can spawn.
      // The four contenders must recover its dead claim and launch only once.
      const dpDir = path.join(project, ".deeppairing");
      fs.mkdirSync(dpDir);
      const startup = path.join(dpDir, "daemon-start.lock");
      await withAsyncFileLock(path.join(dpDir, "daemon-publish.lock"), async () => {
        const launcher = spawn(process.execPath, [path.join(plugin, "server.mjs")], {
          cwd: project, env, stdio: ["pipe", "ignore", "ignore"],
        });
        const stopped = new Promise<void>((resolve, reject) => {
          launcher.once("error", reject);
          launcher.once("exit", () => resolve());
        });
        try {
          await expect.poll(() => {
            try { return JSON.parse(fs.readFileSync(startup, "utf8")).pid; }
            catch { return null; }
          }, { timeout: 10_000 }).toBe(launcher.pid);
        } finally {
          launcher.kill("SIGKILL");
          await stopped;
        }
        expect(fs.existsSync(startup)).toBe(true);
      }, { label: "Test publication barrier", timeoutMs: 1_000 });

      const connections = await Promise.allSettled(clients.map(async (client, index) => {
        const sessionId = sessionIds[index];
        const transport = new StdioClientTransport({
          command: process.execPath, args: [path.join(plugin, "server.mjs")], cwd: project,
          env: { ...env, CLAUDE_CODE_SESSION_ID: sessionId }, stderr: "pipe",
        });
        transport.stderr?.resume();
        await client.connect(transport, { timeout: 45_000 });
      }));

      const running = await findOwnedDaemons();
      expect(running.map(({ pid, port }) => ({ pid, port }))).toHaveLength(1);
      const failed = connections.flatMap((result, index) => result.status === "rejected"
        ? [sessionIds[index] + ": " + String(result.reason)]
        : []);
      expect(failed).toEqual([]);
      // register() can recover from an initial 401 without logging it on
      // wrapper stderr. Count the daemon-side refusals, even on retry.
      const log = fs.readFileSync(path.join(project, ".deeppairing", "daemon.log"), "utf8");
      expect(log.includes("[internal-auth] 401")).toBe(false);
      const { origin, projectHash, pid, port } = running[0];
      const discovery = JSON.parse(fs.readFileSync(path.join(dpDir, "daemon.json"), "utf8"));
      expect({ pid: discovery.pid, port: discovery.port, root: discovery.projectRoot }).toEqual({ pid, port, root: project });
      const authorization = await bearer(origin);
      // On non-POSIX filesystems the token lives in a separate sidecar.
      // Never print the credential in assertion failures.
      if (discovery.authToken) expect("Bearer " + discovery.authToken === authorization).toBe(true);
      expect(fs.existsSync(startup)).toBe(false);
      expect(fs.readdirSync(tmp).filter((file) => file.startsWith("delay-daemon.mjs.")))
        .toEqual(["delay-daemon.mjs." + pid]);
      const response = await fetch(origin + "/api/active-sessions", {
        headers: { "X-Project-Hash": projectHash, Authorization: authorization },
        signal: AbortSignal.timeout(5_000), redirect: "error",
      });
      expect(response.ok).toBe(true);
      const { sessions } = await response.json() as { sessions: Array<{ sessionId: string; live: boolean }> };
      const registered = sessions.filter((s) => s.live).map(({ sessionId }) => sessionId.slice(sessionId.lastIndexOf("_") + 1));
      expect(registered.sort()).toEqual([...sessionIds].sort());
    } finally {
      await Promise.allSettled(clients.map((client) => client.close()));
      try {
        const stopped = await Promise.allSettled((await findOwnedDaemons()).map(async ({ origin, pid, projectHash }) => {
          // Authenticate each owned listener separately, including duplicates
          // hidden by the sidecar. The eviction route confirms the live PID.
          const response = await fetch(origin + "/api/evict", {
            method: "POST", signal: AbortSignal.timeout(5_000), redirect: "error",
            headers: {
              Authorization: await bearer(origin),
              "X-Project-Hash": projectHash,
              "X-DeepPairing-Confirm-Pid": String(pid),
            },
          });
          if (!response.ok) throw new Error("Owned daemon cleanup returned HTTP " + response.status);
          await response.arrayBuffer();
          const deadline = Date.now() + 5_000;
          while (Date.now() < deadline) {
            try { process.kill(pid, 0); } catch { return; }
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
          throw new Error("Owned daemon did not exit after eviction");
        }));
        const errors = stopped.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
        if (errors.length) throw new AggregateError(errors, "Owned daemon cleanup failed");
      } finally {
        // Trigger the preload tripwire before removing a child's cwd.
        fs.rmSync(preload, { force: true });
        fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    }
  }, 75_000);
});

describe("shipped plugin bundle boots with plain node", () => {
  it("answers initialize and tools/list from a copy of claude-plugin/ alone", async () => {
    expect(fs.existsSync(bundle), "candidate shipped bundle is required").toBe(true);
    const portBase = Number(process.env.DEEPPAIRING_PORT_BASE);
    const portSpan = Number(process.env.DEEPPAIRING_PORT_SPAN);
    expect(portBase, "Vitest must supply an isolated daemon port window").toBeGreaterThan(0);
    expect(portSpan).toBeGreaterThan(0);

    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "dp-plugin-boot-")));
    const plugin = path.join(tmp, "plugin");
    const project = path.join(tmp, "project");
    const preload = path.join(tmp, "daemon-lifetime.mjs");
    const discoveryPath = path.join(project, ".deeppairing", "daemon.json");
    const client = new Client({ name: "bundle-boot-test", version: "0" });

    async function readOwnedDaemon() {
      if (!fs.existsSync(discoveryPath)) return null;
      const info = JSON.parse(fs.readFileSync(discoveryPath, "utf8")) as {
        pid: number; port: number; projectRoot: string; startedAt: string; version: string;
      };
      expect(info.projectRoot).toBe(project);
      expect(Number.isSafeInteger(info.pid) && info.pid > 0).toBe(true);
      expect(Number.isInteger(info.port) && info.port >= portBase && info.port < portBase + portSpan).toBe(true);
      const origin = "http://127.0.0.1:" + info.port;
      const response = await fetch(origin + "/api/daemon-info", { signal: AbortSignal.timeout(5_000), redirect: "error" });
      expect(response.status).toBe(200);
      const identity = await response.json() as { projectHash: string; version: string };
      expect(identity).toMatchObject({ pid: info.pid, projectRoot: project, startedAt: info.startedAt });
      expect(identity.projectHash).toMatch(/^[0-9a-f]{8}$/);
      return { origin, pid: info.pid, version: info.version, identity };
    }

    try {
      fs.cpSync(pluginSrc, plugin, { recursive: true });
      fs.mkdirSync(project);
      const manifest = JSON.parse(fs.readFileSync(path.join(plugin, ".claude-plugin", "plugin.json"), "utf8"));
      expect(manifest.version).toEqual(expect.stringMatching(/\S/));

      // Also stop a detached fixture that fails before publishing daemon.json.
      fs.writeFileSync(preload, [
        'import { existsSync } from "node:fs";',
        'if (process.argv[1] === process.env.DP_TEST_DAEMON_ENTRY) {',
        '  setInterval(() => { if (!existsSync(import.meta.filename)) process.exit(1); }, 100).unref();',
        '}',
      ].join("\n"));
      const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
      for (const key of ["VITEST", "NODE_ENV", "CLAUDE_CODE_SESSION_ID", "DEEPPAIRING_GLOBAL_DIR", "DEEPPAIRING_PUBLIC_URL"]) delete env[key];
      Object.assign(env, {
        HOME: tmp, USERPROFILE: tmp, APPDATA: tmp, LOCALAPPDATA: tmp, TEMP: tmp, TMP: tmp, TMPDIR: tmp,
        XDG_CONFIG_HOME: path.join(tmp, ".config"), XDG_CACHE_HOME: path.join(tmp, ".cache"), XDG_RUNTIME_DIR: tmp,
        CLAUDE_CONFIG_DIR: path.join(tmp, ".claude"), CLAUDE_PLUGIN_ROOT: plugin,
        CLAUDE_PROJECT_DIR: project, DEEPPAIRING_PROJECT_ROOT: project,
        DEEPPAIRING_NO_OPEN: "1", DEEPPAIRING_OPEN_BROWSER: "0", DEEPPAIRING_PING: "0", BROWSER: "none",
        NODE_OPTIONS: "--import=" + pathToFileURL(preload).href,
        DP_TEST_DAEMON_ENTRY: path.join(plugin, "server", "daemon.js"),
      });
      const transport = new StdioClientTransport({
        command: process.execPath, args: [path.join(plugin, "server.mjs")], cwd: project, env, stderr: "pipe",
      });
      let stderr = "";
      transport.stderr?.on("data", (chunk) => { stderr = (stderr + String(chunk)).slice(-2_000); });
      let verified: Awaited<ReturnType<typeof readOwnedDaemon>> = null;
      try {
        await client.connect(transport, { timeout: 45_000 });
        expect(stderr).not.toMatch(/failed to start server|is not a constructor/);
        expect(client.getServerVersion()).toMatchObject({ name: "deeppairing", version: manifest.version });
        const { tools } = await client.listTools({}, { timeout: 15_000 });
        expect(tools.map((tool) => tool.name)).toEqual(expect.arrayContaining(["present_findings", "check_feedback"]));

        verified = await readOwnedDaemon();
        if (!verified) throw new Error("Shipped plugin did not publish its daemon");
        expect(verified.version).toBe(manifest.version);
        expect(verified.identity.version).toBe(manifest.version);
        const shell = await fetch(verified.origin + "/", { signal: AbortSignal.timeout(5_000), redirect: "error" });
        expect(shell.status).toBe(200);
        expect(/<html/i.test(await shell.text())).toBe(true);
      } finally {
        try {
          await client.close();
        } finally {
          // Closing the wrapper must not lose our obligation to observe the
          // original daemon exit, even if daemon.json has disappeared.
          const daemon = verified ?? await readOwnedDaemon();
          if (daemon) {
            const response = await fetch(daemon.origin + "/api/evict", {
              method: "POST", signal: AbortSignal.timeout(5_000), redirect: "error",
              headers: {
                Authorization: await bearer(daemon.origin),
                "X-Project-Hash": daemon.identity.projectHash,
                "X-DeepPairing-Confirm-Pid": String(daemon.pid),
              },
            });
            expect(response.ok).toBe(true);
            await response.arrayBuffer();
            await expect.poll(() => {
              try { return process.kill(daemon.pid, 0); }
              catch (error) {
                if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
                throw error;
              }
            }, { timeout: 5_000 }).toBe(false);
            expect(fs.existsSync(discoveryPath)).toBe(false);
          }
        }
      }
    } finally {
      fs.rmSync(preload, { force: true });
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 90_000);
});

/**
 * Cheap static guard for the #437 class. esbuild emits `__esm(` lazy-init
 * wrappers only when a module is reached through a dynamic `import()` (or a
 * require of ESM). In 6f82ce2c (#317) `lifecycle.ts` — imported dynamically by
 * client.ts and create-daemon.ts — gained an `@deeppairing/shared` import, so
 * esbuild wrapped shared AND zod in `__esm` initialisers; the MCP SDK's
 * top-level `z.custom(...)` then ran before zod was initialised and every
 * marketplace install crashed at load from v0.1.43 to v0.1.56 (105 wrappers
 * in that bundle; 0 after the fix). Keep every shipped bundle free of them:
 * don't dynamically import a module that (transitively) pulls in
 * `@deeppairing/shared` or zod — import it statically.
 */
describe("shipped bundles contain no esbuild lazy-init wrappers (__esm)", () => {
  const serverDir = path.join(pluginSrc, "server");
  const bundles = fs.existsSync(serverDir)
    ? [
      path.join(pluginSrc, "server.mjs"),
      ...fs.readdirSync(serverDir).filter((f) => /\.(m?js)$/.test(f)).map((f) => path.join(serverDir, f)),
    ]
    : [];
  const generatedHooks = path.resolve(here, "../cli/hook-scripts.generated.ts");

  it.runIf(bundles.length > 0)("claude-plugin/server.mjs and claude-plugin/server/*.{js,mjs}", () => {
    const offenders = bundles.filter((file) => fs.readFileSync(file, "utf8").includes("__esm("));
    expect(offenders.map((file) => path.relative(pluginSrc, file))).toEqual([]);
    // Sanity: the set really covers the MCP server, the daemon and the hooks.
    expect(bundles.map((file) => path.basename(file))).toEqual(
      expect.arrayContaining(["standalone.js", "daemon.js", "preflight.mjs", "stop.mjs"]),
    );
  });

  it("the generated hook scripts init writes into projects", () => {
    expect(fs.readFileSync(generatedHooks, "utf8")).not.toContain("__esm(");
  });
});
