/**
 * #620 — `deeppairing stance list` and `deeppairing stance retire <id>`.
 * Fakes, not mocks: real FileStores on tmp project dirs, real isolated
 * GlobalStore via withGlobalStore, real preflight validator, and the real CLI
 * runners with recording StanceListIo / StanceRetireIo / StanceAddIo.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../mcp/server.js";
import { FileStore } from "../store/file-store.js";
import { ownLockIdentity } from "../store/file-lock.js";
import { getGlobalStore } from "../store/global-store.js";
import { withGlobalStore, type GlobalStoreFixture } from "./global-store-fixture.js";
import {
  formatRecordStanceOutcome,
  listProjectStances,
  recordStance,
  stanceIdOf,
  validateStanceInput,
} from "../store/stance-add.js";
import {
  runStanceAddCommand,
  runStanceListCommand,
  runStanceRetireCommand,
  type StanceAddIo,
  type StanceListIo,
  type StanceRetireIo,
} from "../cli/stance-add.js";
import { findRejectedApproachMatch } from "../mcp/preflight-validator.js";

const CONCEPT = "global mutable state for config";
const REASON = "keep configuration explicit and testable";
const distCli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../dist/cli/init.js");

const fixtures: GlobalStoreFixture[] = [];
const plainDirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const f of fixtures.splice(0)) f.dispose();
  for (const d of plainDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function tmpDir(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  plainDirs.push(d);
  return d;
}

function project(prefix = "dp-620-lr-"): { fx: GlobalStoreFixture; root: string; store: FileStore } {
  const fx = withGlobalStore(prefix);
  fixtures.push(fx);
  const store = fx.track(new FileStore(fx.dir, "s620_lr"));
  return { fx, root: fx.dir, store };
}

function prefsOf(root: string): { rejectedApproaches?: Array<Record<string, unknown>> } {
  const p = path.join(root, ".deeppairing", "preferences.json");
  return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf-8")) : {};
}

function addIo(root: string, fx: GlobalStoreFixture, over: Partial<StanceAddIo> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const state = { opened: 0, roots: [] as string[] };
  const base: StanceAddIo = {
    projectRoot: root,
    env: {},
    stdinIsTTY: true,
    write: (t) => { out.push(t); },
    writeErr: (t) => { err.push(t); },
    openStore: async (r) => { state.opened++; state.roots.push(r); return fx.track(new FileStore(r, "cli_add")); },
    homeDir: path.join(os.tmpdir(), "dp-620-no-such-home"),
    ...over,
  };
  return { ...base, out, err, state };
}

function listIo(root: string, fx: GlobalStoreFixture, over: Partial<StanceListIo> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const state = { opened: 0, roots: [] as string[] };
  const base: StanceListIo = {
    projectRoot: root,
    env: {},
    write: (t) => { out.push(t); },
    writeErr: (t) => { err.push(t); },
    openStore: async (r) => { state.opened++; state.roots.push(r); return fx.track(FileStore.openPreferencesStore(r)); },
    homeDir: path.join(os.tmpdir(), "dp-620-no-such-home"),
    ...over,
  };
  return { ...base, out, err, state };
}

function retireIo(root: string, fx: GlobalStoreFixture, over: Partial<StanceRetireIo> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const prompts: string[] = [];
  const state = { opened: 0, roots: [] as string[] };
  const base: StanceRetireIo = {
    projectRoot: root,
    env: {},
    stdinIsTTY: true,
    stdoutIsTTY: true,
    write: (t) => { out.push(t); },
    writeErr: (t) => { err.push(t); },
    readLine: async (prompt) => { prompts.push(prompt); return "retire"; },
    openStore: async (r) => { state.opened++; state.roots.push(r); return fx.track(FileStore.openPreferencesStore(r)); },
    homeDir: path.join(os.tmpdir(), "dp-620-no-such-home"),
    ...over,
  };
  return { ...base, out, err, prompts, state };
}

describe("#620 deterministic stance IDs and recovery guards", () => {
  it("computes stable st_<10hex> IDs invariant to reason fills and distinct across concepts/origins", async () => {
    const { store } = project();
    store.recordRejectedApproach({ description: "redis cache singleton", sourceArtifactId: "art_1" });
    const beforeFill = stanceIdOf(store.getSessionMemory().rejectedApproaches[0]!);
    expect(beforeFill).toMatch(/^st_[0-9a-f]{10}$/);

    await recordStance(store, { what: "redis cache singleton", why: REASON, addedVia: "cli", requestedBy: "user" });
    const afterFill = stanceIdOf(store.getSessionMemory().rejectedApproaches[0]!);
    expect(afterFill).toBe(beforeFill);

    expect(stanceIdOf({ description: "redis cache singleton" })).not.toBe(
      stanceIdOf({ description: "redis cache singleton", origin: "page_rule_out" }),
    );
  });

  it("refuses stances matching `deeppairing stance list` and `deeppairing stance retire`", () => {
    for (const cmd of ["deeppairing stance list", "deeppairing stance retire"]) {
      const res = validateStanceInput({ what: cmd, why: REASON });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error).toMatch(/recovery path/);
    }
  });
});

describe("#620 `deeppairing stance list`", () => {
  it("reports empty projects cleanly in human and --json modes", async () => {
    const { fx, root } = project();
    fs.mkdirSync(path.join(root, ".deeppairing", "sessions"), { recursive: true });

    const human = listIo(root, fx);
    expect(await runStanceListCommand([], human)).toBe(0);
    expect(human.out.join("")).toContain(`No stances recorded for Project ${path.basename(root)} (${root}).`);

    const json = listIo(root, fx);
    expect(await runStanceListCommand(["--json"], json)).toBe(0);
    expect(JSON.parse(json.out.join(""))).toEqual({
      projectRoot: root,
      projectName: path.basename(root),
      count: 0,
      stances: [],
    });
  });

  it("lists CLI, companion, and page_rule_out stances with IDs, provenance, and safeText terminal escaping", async () => {
    const { fx, root, store } = project();
    await recordStance(store, { what: CONCEPT, why: REASON, addedVia: "cli", requestedBy: "user" });
    store.recordRejectedApproach({
      description: "evil\x1b[31m title\u202e",
      concept: "unsafe\x1b[31m pattern\u202e",
      reason: "bad\r\nescape",
      sourceArtifactId: "art_c9",
    });
    store.recordRejectedApproach({
      description: "legacy in-memory session table",
      reason: "blocks failover",
      origin: "page_rule_out",
      sourceArtifactId: "art_p4",
    });

    const listed = await listProjectStances(store);
    expect(listed).toHaveLength(3);
    expect(listed[0]).toMatchObject({
      id: expect.stringMatching(/^st_[0-9a-f]{10}$/),
      concept: CONCEPT,
      reason: REASON,
      scope: "project",
      addedVia: "cli",
      requestedBy: "user",
    });
    expect(listed[2]).toMatchObject({ scope: "page_rule_out", sourceArtifactId: "art_p4" });

    const human = listIo(root, fx);
    expect(await runStanceListCommand([], human)).toBe(0);
    const out = human.out.join("");
    expect(out).toContain(listed[0]!.id);
    expect(out).toContain(listed[1]!.id);
    expect(out).toContain(listed[2]!.id);
    expect(out).toContain("(page rule-out)");
    expect(out).toContain("⟨ESC⟩");
    expect(out).toContain("⟨U+202E⟩");
    expect(out).toContain("⟨CR⟩");
    expect(out).not.toContain("\x1b[31m");
    expect(out).not.toContain("\u202e");

    const json = listIo(root, fx);
    expect(await runStanceListCommand(["--json"], json)).toBe(0);
    const parsed = JSON.parse(json.out.join("")) as { count: number; stances: typeof listed };
    expect(parsed.count).toBe(3);
    expect(parsed.stances).toEqual(listed);
  });

  it("walks up from subdirectories, respects CLAUDE_PROJECT_DIR, handles --help and unknown flags, and refuses home dir", async () => {
    const { fx, root, store } = project();
    await recordStance(store, { what: CONCEPT, why: REASON, addedVia: "cli", requestedBy: "user" });
    const sub = path.join(root, "packages", "web", "src");
    fs.mkdirSync(sub, { recursive: true });

    const walked = listIo(sub, fx);
    expect(await runStanceListCommand([], walked)).toBe(0);
    expect(walked.state.roots).toEqual([root]);
    expect(walked.out.join("")).toContain(CONCEPT);

    const help = listIo(sub, fx);
    expect(await runStanceListCommand(["--help"], help)).toBe(0);
    expect(help.err.join("")).toContain("Usage: stance list [--json]");
    expect(help.state.opened).toBe(0);

    const badFlag = listIo(sub, fx);
    expect(await runStanceListCommand(["--bogus"], badFlag)).toBe(1);
    expect(badFlag.state.opened).toBe(0);

    const home = tmpDir("dp-620-list-home-");
    fs.mkdirSync(path.join(home, ".deeppairing", "sessions"), { recursive: true });
    const fresh = path.join(home, "proj");
    fs.mkdirSync(fresh, { recursive: true });
    const refused = listIo(fresh, fx, { homeDir: home });
    expect(await runStanceListCommand([], refused)).toBe(1);
    expect(refused.state.opened).toBe(0);
    expect(refused.err.join("")).toContain(`No deepPairing project at or above ${fresh}`);
    expect(fs.existsSync(path.join(fresh, ".deeppairing"))).toBe(false);
  });

  it("does not create any .deeppairing/sessions directory via openPreferencesStore or dist/cli/init.js", async () => {
    const fx = withGlobalStore("dp-620-nosess-");
    fixtures.push(fx);

    const prefsOnlyRoot = tmpDir("dp-620-prefs-only-");
    fs.mkdirSync(path.join(prefsOnlyRoot, ".deeppairing"), { recursive: true });
    fs.writeFileSync(
      path.join(prefsOnlyRoot, ".deeppairing", "preferences.json"),
      JSON.stringify({
        rejectedApproaches: [
          { description: CONCEPT, concept: CONCEPT, reason: REASON, addedVia: "cli", requestedBy: "user" },
        ],
      }),
    );
    const id = stanceIdOf({ description: CONCEPT, concept: CONCEPT });

    expect(await runStanceListCommand([], listIo(prefsOnlyRoot, fx))).toBe(0);
    expect(await runStanceListCommand(["--json"], listIo(prefsOnlyRoot, fx))).toBe(0);
    expect(await runStanceRetireCommand(["st_deadbeef00"], retireIo(prefsOnlyRoot, fx))).toBe(1);
    expect(await runStanceRetireCommand([id], retireIo(prefsOnlyRoot, fx))).toBe(0);
    expect(fs.existsSync(path.join(prefsOnlyRoot, ".deeppairing", "sessions"))).toBe(false);
    expect(prefsOf(prefsOnlyRoot).rejectedApproaches ?? []).toEqual([]);

    const existingSessionsRoot = tmpDir("dp-620-one-sess-");
    fs.mkdirSync(path.join(existingSessionsRoot, ".deeppairing", "sessions", "existing_s"), { recursive: true });
    expect(await runStanceListCommand([], listIo(existingSessionsRoot, fx))).toBe(0);
    expect(await runStanceRetireCommand(["st_deadbeef00"], retireIo(existingSessionsRoot, fx))).toBe(1);
    expect(fs.readdirSync(path.join(existingSessionsRoot, ".deeppairing", "sessions"))).toEqual(["existing_s"]);

    if (fs.existsSync(distCli)) {
      const cliRoot = tmpDir("dp-620-cli-sub-");
      const home = tmpDir("dp-620-cli-home-");
      fs.mkdirSync(path.join(cliRoot, ".deeppairing"), { recursive: true });
      fs.writeFileSync(
        path.join(cliRoot, ".deeppairing", "preferences.json"),
        JSON.stringify({
          rejectedApproaches: [
            { description: CONCEPT, concept: CONCEPT, reason: REASON, addedVia: "cli", requestedBy: "user" },
          ],
        }),
      );
      const env = { ...process.env, HOME: home, USERPROFILE: home, DEEPPAIRING_PROJECT_ROOT: cliRoot };
      delete env.CLAUDECODE;
      delete env.CI;

      const listRes = spawnSync(process.execPath, [distCli, "stance", "list", "--json"], { cwd: cliRoot, env, encoding: "utf-8" });
      expect(listRes.status, listRes.stderr).toBe(0);
      expect(JSON.parse(listRes.stdout)).toMatchObject({ count: 1, stances: [{ id, concept: CONCEPT }] });
      expect(fs.existsSync(path.join(cliRoot, ".deeppairing", "sessions"))).toBe(false);

      const retireRes = spawnSync(process.execPath, [distCli, "stance", "retire", "st_deadbeef00"], { cwd: cliRoot, env, encoding: "utf-8" });
      expect(retireRes.status).toBe(1);
      expect(retireRes.stderr).toContain("Nothing was retired.");
      expect(fs.existsSync(path.join(cliRoot, ".deeppairing", "sessions"))).toBe(false);
    }
  });
});

describe("#620 `deeppairing stance retire <id>`", () => {
  it("round-trips add -> list -> retire with symmetric receipt, preserves siblings, and unblocks the preflight matcher", async () => {
    const { fx, root } = project();
    const a1 = addIo(root, fx);
    expect(await runStanceAddCommand([CONCEPT, "--", REASON], a1)).toBe(0);
    const a2 = addIo(root, fx);
    expect(await runStanceAddCommand(["redis for caching", "--", "serverless, no persistent cache"], a2)).toBe(0);

    const listed = listIo(root, fx);
    expect(await runStanceListCommand(["--json"], listed)).toBe(0);
    const parsed = JSON.parse(listed.out.join("")) as { stances: Array<{ id: string; concept: string }> };
    expect(parsed.stances).toHaveLength(2);
    const target = parsed.stances.find((s) => s.concept === CONCEPT)!;
    expect(a1.out.join("")).toContain(`ID:      ${target.id}`);
    expect(a1.out.join("")).toContain(`deeppairing stance retire ${target.id}`);

    // Before retire: gate blocks the concept.
    const checkStore = fx.track(new FileStore(root, "gate_check"));
    expect(findRejectedApproachMatch([CONCEPT], checkStore.getSessionMemory().rejectedApproaches)).not.toBeNull();

    const r1 = retireIo(root, fx);
    expect(await runStanceRetireCommand([target.id.toUpperCase()], r1)).toBe(0);
    const receipt = r1.out.join("");
    expect(receipt).toContain("Stance retired.");
    expect(receipt).toContain(`ID:      ${target.id}`);
    expect(receipt).toContain(`Concept: "${CONCEPT}"`);
    expect(receipt).toContain(`Reason:  "${REASON}"`);
    expect(receipt).toContain(`Project ${path.basename(root)} (${root}) only`);

    // After retire: reloaded store has only sibling and matcher no longer fires on retired concept.
    const after = prefsOf(root).rejectedApproaches ?? [];
    expect(after.map((r) => r.concept)).toEqual(["redis for caching"]);
    expect(findRejectedApproachMatch([CONCEPT], checkStore.getSessionMemory().rejectedApproaches)).toBeNull();
    expect(findRejectedApproachMatch(["redis for caching"], checkStore.getSessionMemory().rejectedApproaches)).not.toBeNull();
  });

  it("stays strictly project-local without writing global counter-approvals for any stance source", async () => {
    const { fx, root } = project();
    const prefsPath = path.join(root, ".deeppairing", "preferences.json");
    getGlobalStore().recordInstance(CONCEPT, {
      project: "other-project",
      sessionId: "s_other",
      verdict: "rejected",
      reason: "other project stance",
      at: new Date().toISOString(),
    });
    fs.writeFileSync(
      prefsPath,
      JSON.stringify({
        globalLedgerPublish: true,
        rejectedApproaches: [
          { description: CONCEPT, concept: CONCEPT, reason: REASON, addedVia: "cli", requestedBy: "user" },
          { description: "mcp local rule", concept: "mcp local rule", reason: REASON, addedVia: "mcp", requestedBy: "user" },
          { description: "non-tty cli rule", concept: "non-tty cli rule", reason: REASON, addedVia: "cli", requestedBy: "unknown" },
          { description: "page-local snippet", reason: "keep local", origin: "page_rule_out", sourceArtifactId: "art_rule" },
        ],
      }),
    );

    const listed = listIo(root, fx);
    expect(await runStanceListCommand(["--json"], listed)).toBe(0);
    const { stances } = JSON.parse(listed.out.join("")) as { stances: Array<{ id: string; scope: string }> };
    expect(stances).toHaveLength(4);

    for (const s of stances) {
      const r = retireIo(root, fx);
      expect(await runStanceRetireCommand([s.id], r)).toBe(0);
      const out = r.out.join("");
      expect(out).toContain("Cross-project ledger unchanged.");
      expect(out).toContain("deeppairing philosophy remove");
      if (s.scope === "page_rule_out") expect(out).toContain("(project-local page rule-out)");
    }

    expect(prefsOf(root).rejectedApproaches ?? []).toEqual([]);
    const allGlobal = getGlobalStore().query({ limit: 50 });
    const allInstances = allGlobal.flatMap((e) => e.instances);
    expect(allInstances.some((i) => i.verdict === "approved")).toBe(false);
    expect(
      allGlobal.some((e) => e.concept.toLowerCase() === CONCEPT && e.instances.some((i) => i.verdict === "rejected")),
    ).toBe(true);
  });

  it("drops only pending rejection mirrors uniquely owned by the retired publishable row, preserving siblings", async () => {
    const { fx, root } = project();
    const prefsPath = path.join(root, ".deeppairing", "preferences.json");
    const pendingPath = path.join(root, ".deeppairing", "ledger-mirror-pending.json");
    fs.writeFileSync(
      prefsPath,
      JSON.stringify({
        globalLedgerPublish: true,
        rejectedApproaches: [
          { description: "redis cache singleton", concept: "redis cache", reason: REASON, addedVia: "cli", requestedBy: "user" },
          { description: "redis cache cluster", concept: "redis cache", reason: REASON, addedVia: "cli", requestedBy: "user" },
          { description: "redis cache singleton", reason: "page note", origin: "page_rule_out", sourceArtifactId: "art_p" },
          { description: "redis cache mcp note", concept: "redis cache", reason: "mcp note", addedVia: "mcp", requestedBy: "user" },
        ],
      }),
    );
    const singletonQueue = {
      kind: "rejected",
      concept: "redis cache",
      description: "redis cache singleton",
      instance: { project: path.basename(root), sessionId: "s1", verdict: "rejected", at: new Date().toISOString() },
    };
    const clusterQueue = {
      kind: "rejected",
      concept: "redis cache",
      description: "redis cache cluster",
      instance: { project: path.basename(root), sessionId: "s2", verdict: "rejected", at: new Date().toISOString() },
    };
    const conceptOnlyQueue = {
      kind: "rejected",
      concept: "redis cache",
      instance: { project: path.basename(root), sessionId: "s3", verdict: "rejected", at: new Date().toISOString() },
    };
    fs.writeFileSync(pendingPath, JSON.stringify([singletonQueue, clusterQueue, conceptOnlyQueue]));

    const pageId = stanceIdOf({ description: "redis cache singleton", origin: "page_rule_out" });
    const mcpId = stanceIdOf({ description: "redis cache mcp note", concept: "redis cache" });
    const singletonId = stanceIdOf({ description: "redis cache singleton", concept: "redis cache" });
    const clusterId = stanceIdOf({ description: "redis cache cluster", concept: "redis cache" });

    // 1. Retiring page_rule_out and unpublishable mcp rows leaves all queued entries intact.
    expect(await runStanceRetireCommand([pageId], retireIo(root, fx))).toBe(0);
    expect(await runStanceRetireCommand([mcpId], retireIo(root, fx))).toBe(0);
    expect(JSON.parse(fs.readFileSync(pendingPath, "utf-8"))).toHaveLength(3);

    // 2. Retiring publishable singleton while cluster sibling survives drops ONLY singletonQueue.
    expect(await runStanceRetireCommand([singletonId], retireIo(root, fx))).toBe(0);
    const afterFirst = JSON.parse(fs.readFileSync(pendingPath, "utf-8")) as Array<{ instance: { sessionId: string } }>;
    expect(afterFirst.map((e) => e.instance.sessionId)).toEqual(["s2", "s3"]);

    // 3. Retiring the last publishable sibling drops clusterQueue & conceptOnlyQueue and removes the file.
    expect(await runStanceRetireCommand([clusterId], retireIo(root, fx))).toBe(0);
    expect(fs.existsSync(pendingPath)).toBe(false);
  });

  it("under queue-lock contention, deferred replay never publishes the retired row while a sibling remains eligible", async () => {
    const { fx, root, store } = project();
    const prefsPath = path.join(root, ".deeppairing", "preferences.json");
    const pendingPath = path.join(root, ".deeppairing", "ledger-mirror-pending.json");
    const queueLock = `${pendingPath}.lock`;
    fs.writeFileSync(
      prefsPath,
      JSON.stringify({
        globalLedgerPublish: true,
        rejectedApproaches: [
          { description: "redis cache singleton", concept: "redis cache", reason: REASON, addedVia: "cli", requestedBy: "user" },
          { description: "redis cache cluster", concept: "redis cache", reason: REASON, addedVia: "cli", requestedBy: "user" },
          { description: "redis cache singleton", concept: "redis cache", reason: "page note", origin: "page_rule_out", sourceArtifactId: "art_p" },
        ],
      }),
    );
    fs.writeFileSync(
      pendingPath,
      JSON.stringify([
        {
          kind: "rejected",
          concept: "redis cache",
          description: "redis cache singleton",
          instance: { project: path.basename(root), sessionId: "s_retired", verdict: "rejected", at: new Date().toISOString() },
        },
        {
          kind: "rejected",
          concept: "redis cache",
          description: "redis cache cluster",
          instance: { project: path.basename(root), sessionId: "s_sibling", verdict: "rejected", at: new Date().toISOString() },
        },
      ]),
    );

    const singletonId = stanceIdOf({ description: "redis cache singleton", concept: "redis cache" });
    fs.writeFileSync(
      queueLock,
      JSON.stringify({ ...ownLockIdentity()!, pid: process.ppid, processStartTime: null, createdAt: "", nonce: "q" }),
    );
    try {
      const rLock = retireIo(root, fx);
      expect(await runStanceRetireCommand([singletonId], rLock)).toBe(0);
      expect(rLock.out.join("")).toContain("Stance retired.");
      expect(rLock.err.join("")).toContain("pending cross-project mirror queue cleanup failed");
    } finally {
      try { fs.unlinkSync(queueLock); } catch { /* released */ }
    }

    // Queue lock timed out during retire, so both entries stayed on disk, yet the retired row was removed locally.
    expect(prefsOf(root).rejectedApproaches?.map((r) => r.description)).toEqual([
      "redis cache cluster",
      "redis cache singleton",
    ]);
    expect(store.replayLedgerMirrors()).toBe(0);
    expect(fs.existsSync(pendingPath)).toBe(false);

    const entries = getGlobalStore().query({ concept: "redis cache", limit: 10 });
    expect(entries).toHaveLength(1);
    expect(entries[0]!.instances.map((i) => ({ sessionId: i.sessionId, verdict: i.verdict }))).toEqual([
      { sessionId: "s_sibling", verdict: "rejected" },
    ]);
  }, 15_000);

  it("preserves verified human reason_added publication on mcp rows while blocking retired replay", async () => {
    const { fx, root, store } = project();
    const prefsPath = path.join(root, ".deeppairing", "preferences.json");
    const pendingPath = path.join(root, ".deeppairing", "ledger-mirror-pending.json");
    const ledgerLock = `${fx.ledgerPath}.lock`;
    const queueLock = `${pendingPath}.lock`;

    fs.writeFileSync(
      prefsPath,
      JSON.stringify({
        globalLedgerPublish: true,
        rejectedApproaches: [
          { description: "immediate mcp row", concept: "immediate mcp row", addedVia: "mcp", requestedBy: "user" },
          { description: "queued mcp row", concept: "queued mcp row", addedVia: "mcp", requestedBy: "user" },
          { description: "retired mcp row", concept: "retired mcp row", addedVia: "mcp", requestedBy: "user" },
        ],
      }),
    );

    // 1. Immediate publication on verified human reason_added (row keeps addedVia: "mcp").
    const imm = await recordStance(store, { what: "immediate mcp row", why: REASON, addedVia: "cli", requestedBy: "user" });
    expect(imm.status).toBe("reason_added");
    if (imm.status === "reason_added") expect(imm.row.addedVia).toBe("mcp");
    expect(getGlobalStore().query({ concept: "immediate mcp row", limit: 10 })[0]?.instances).toHaveLength(1);

    // 2. Queued replay under ledger lock publishes for surviving row, never for retired row under queue-lock contention.
    fs.writeFileSync(
      ledgerLock,
      JSON.stringify({ ...ownLockIdentity()!, pid: process.ppid, processStartTime: null, createdAt: "", nonce: "l" }),
    );
    try {
      expect((await recordStance(store, { what: "queued mcp row", why: REASON, addedVia: "cli", requestedBy: "user" })).status).toBe("reason_added");
      expect((await recordStance(store, { what: "retired mcp row", why: REASON, addedVia: "cli", requestedBy: "user" })).status).toBe("reason_added");
    } finally {
      try { fs.unlinkSync(ledgerLock); } catch { /* released */ }
    }
    expect(JSON.parse(fs.readFileSync(pendingPath, "utf-8"))).toHaveLength(2);

    const retiredId = stanceIdOf({ description: "retired mcp row", concept: "retired mcp row" });
    fs.writeFileSync(
      queueLock,
      JSON.stringify({ ...ownLockIdentity()!, pid: process.ppid, processStartTime: null, createdAt: "", nonce: "q" }),
    );
    try {
      const rCont = retireIo(root, fx);
      expect(await runStanceRetireCommand([retiredId], rCont)).toBe(0);
      expect(rCont.out.join("")).toContain("Stance retired.");
      expect(rCont.err.join("")).toContain("pending cross-project mirror queue cleanup failed");
    } finally {
      try { fs.unlinkSync(queueLock); } catch { /* released */ }
    }

    expect(store.replayLedgerMirrors()).toBe(0);
    expect(fs.existsSync(pendingPath)).toBe(false);
    expect(getGlobalStore().query({ concept: "queued mcp row", limit: 10 })[0]?.instances).toHaveLength(1);
    expect(getGlobalStore().query({ concept: "retired mcp row", limit: 10 })).toEqual([]);
  }, 15_000);

  it("preserves deferred replay for legacy main preference formats and pre-rowId queued entries", () => {
    const { root, store } = project();
    const prefsPath = path.join(root, ".deeppairing", "preferences.json");
    const pendingPath = path.join(root, ".deeppairing", "ledger-mirror-pending.json");
    fs.writeFileSync(
      prefsPath,
      JSON.stringify({
        globalLedgerPublish: true,
        rejectedApproaches: [
          "legacy string approach",
          { description: "legacy object approach", sourceArtifactId: "art_old" },
        ],
      }),
    );
    fs.writeFileSync(
      pendingPath,
      JSON.stringify([
        {
          kind: "rejected",
          concept: "legacy string approach",
          description: "legacy string approach",
          instance: { project: path.basename(root), sessionId: "s_leg1", verdict: "rejected", at: new Date().toISOString() },
        },
        {
          kind: "rejected",
          concept: "legacy object approach",
          description: "legacy object approach",
          instance: { project: path.basename(root), sessionId: "s_leg2", verdict: "rejected", at: new Date().toISOString() },
        },
      ]),
    );

    expect(store.replayLedgerMirrors()).toBe(0);
    expect(fs.existsSync(pendingPath)).toBe(false);
    expect(getGlobalStore().query({ concept: "legacy string approach", limit: 10 })[0]?.instances).toHaveLength(1);
    expect(getGlobalStore().query({ concept: "legacy object approach", limit: 10 })[0]?.instances).toHaveLength(1);
  });

  it("reports truthful local retirement with a separate warning when post-commit queue cleanup fails, while failing pre-commit preference errors", async () => {
    // A. Nonempty queue write error after preferences.json commit
    {
      const { fx, root, store } = project("dp-620-wfail-");
      const prefsPath = path.join(root, ".deeppairing", "preferences.json");
      const pendingPath = path.join(root, ".deeppairing", "ledger-mirror-pending.json");
      fs.writeFileSync(
        prefsPath,
        JSON.stringify({
          globalLedgerPublish: true,
          rejectedApproaches: [
            { description: "redis cache singleton", concept: "redis cache", reason: REASON, addedVia: "cli", requestedBy: "user" },
            { description: "redis cache cluster", concept: "redis cache", reason: REASON, addedVia: "cli", requestedBy: "user" },
          ],
        }),
      );
      const singletonId = stanceIdOf({ description: "redis cache singleton", concept: "redis cache" });
      const clusterId = stanceIdOf({ description: "redis cache cluster", concept: "redis cache" });
      fs.writeFileSync(
        pendingPath,
        JSON.stringify([
          {
            kind: "rejected",
            concept: "redis cache",
            description: "redis cache singleton",
            rowId: singletonId,
            instance: { project: path.basename(root), sessionId: "s_ret", verdict: "rejected", at: new Date().toISOString() },
          },
          {
            kind: "rejected",
            concept: "redis cache",
            description: "redis cache cluster",
            rowId: clusterId,
            instance: { project: path.basename(root), sessionId: "s_sib", verdict: "rejected", at: new Date().toISOString() },
          },
        ]),
      );

      const origRename = fs.renameSync.bind(fs);
      vi.spyOn(fs, "renameSync").mockImplementation((oldP, newP) => {
        if (String(newP) === pendingPath) throw Object.assign(new Error("EACCES: queue write denied"), { code: "EACCES" });
        return origRename(oldP, newP);
      });
      const rNonempty = retireIo(root, fx);
      expect(await runStanceRetireCommand([singletonId], rNonempty)).toBe(0);
      expect(rNonempty.out.join("")).toContain("Stance retired.");
      expect(rNonempty.err.join("")).toContain("pending cross-project mirror queue cleanup failed");
      vi.restoreAllMocks();

      expect(prefsOf(root).rejectedApproaches?.map((x) => x.description)).toEqual(["redis cache cluster"]);
      expect(store.replayLedgerMirrors()).toBe(0);
      expect(getGlobalStore().query({ concept: "redis cache", limit: 10 })[0]?.instances.map((i) => i.sessionId)).toEqual(["s_sib"]);
    }

    // B. Empty-queue non-ENOENT unlink error after preferences.json commit
    {
      const { fx, root, store } = project("dp-620-ufail-");
      const prefsPath = path.join(root, ".deeppairing", "preferences.json");
      const pendingPath = path.join(root, ".deeppairing", "ledger-mirror-pending.json");
      fs.writeFileSync(
        prefsPath,
        JSON.stringify({
          globalLedgerPublish: true,
          rejectedApproaches: [
            { description: CONCEPT, concept: CONCEPT, reason: REASON, addedVia: "cli", requestedBy: "user" },
          ],
        }),
      );
      const id = stanceIdOf({ description: CONCEPT, concept: CONCEPT });
      fs.writeFileSync(
        pendingPath,
        JSON.stringify([
          {
            kind: "rejected",
            concept: CONCEPT,
            description: CONCEPT,
            rowId: id,
            instance: { project: path.basename(root), sessionId: "s_ret2", verdict: "rejected", at: new Date().toISOString() },
          },
        ]),
      );

      const origUnlink = fs.unlinkSync.bind(fs);
      vi.spyOn(fs, "unlinkSync").mockImplementation((target) => {
        if (String(target) === pendingPath) throw Object.assign(new Error("EACCES: unlink denied"), { code: "EACCES" });
        return origUnlink(target);
      });
      const rEmpty = retireIo(root, fx);
      expect(await runStanceRetireCommand([id], rEmpty)).toBe(0);
      expect(rEmpty.out.join("")).toContain("Stance retired.");
      expect(rEmpty.err.join("")).toContain("pending cross-project mirror queue cleanup failed");
      vi.restoreAllMocks();

      expect(prefsOf(root).rejectedApproaches ?? []).toEqual([]);
      expect(store.replayLedgerMirrors()).toBe(0);
      expect(getGlobalStore().query({ concept: CONCEPT, limit: 10 })).toEqual([]);
    }

    // C. Pre-commit preference lock contention still fails before touching preferences or pending queue
    {
      const { fx, root } = project("dp-620-pfail-");
      const prefsPath = path.join(root, ".deeppairing", "preferences.json");
      const pendingPath = path.join(root, ".deeppairing", "ledger-mirror-pending.json");
      const prefsLock = `${prefsPath}.lock`;
      fs.writeFileSync(
        prefsPath,
        JSON.stringify({
          globalLedgerPublish: true,
          rejectedApproaches: [
            { description: CONCEPT, concept: CONCEPT, reason: REASON, addedVia: "cli", requestedBy: "user" },
          ],
        }),
      );
      const id = stanceIdOf({ description: CONCEPT, concept: CONCEPT });
      const pendingBody = JSON.stringify([
        {
          kind: "rejected",
          concept: CONCEPT,
          description: CONCEPT,
          rowId: id,
          instance: { project: path.basename(root), sessionId: "s_keep", verdict: "rejected", at: new Date().toISOString() },
        },
      ]);
      fs.writeFileSync(pendingPath, pendingBody);
      fs.writeFileSync(
        prefsLock,
        JSON.stringify({ ...ownLockIdentity()!, pid: process.ppid, processStartTime: null, createdAt: "", nonce: "p" }),
      );
      try {
        await expect(runStanceRetireCommand([id], retireIo(root, fx))).rejects.toThrow(/lock/i);
      } finally {
        try { fs.unlinkSync(prefsLock); } catch { /* released */ }
      }
      expect(prefsOf(root).rejectedApproaches).toHaveLength(1);
      expect(fs.readFileSync(pendingPath, "utf-8")).toBe(pendingBody);
    }
  }, 15_000);

  it("retire/re-add of the same public stance ID never reactivates an uncleaned stale mirror from the prior row lifetime", async () => {
    const { fx, root, store } = project();
    const pendingPath = path.join(root, ".deeppairing", "ledger-mirror-pending.json");
    const ledgerLock = `${fx.ledgerPath}.lock`;
    const queueLock = `${pendingPath}.lock`;
    store.setGlobalLedgerPublish(true);

    // 1. Add stance 1 while ledger lock is busy so its mirror queues with first row's lifetime metadata.
    fs.writeFileSync(
      ledgerLock,
      JSON.stringify({ ...ownLockIdentity()!, pid: process.ppid, processStartTime: null, createdAt: "", nonce: "l1" }),
    );
    let firstId: string;
    try {
      const first = await recordStance(store, { what: CONCEPT, why: "old retired reason", addedVia: "cli", requestedBy: "user" });
      expect(first.status).toBe("recorded");
      if (first.status !== "recorded") throw new Error("expected recorded");
      firstId = stanceIdOf(first.row);
    } finally {
      try { fs.unlinkSync(ledgerLock); } catch { /* released */ }
    }
    expect(JSON.parse(fs.readFileSync(pendingPath, "utf-8"))).toHaveLength(1);

    // 2. Retire while queue cleanup fails (queue lock held), leaving the old entry pending.
    fs.writeFileSync(
      queueLock,
      JSON.stringify({ ...ownLockIdentity()!, pid: process.ppid, processStartTime: null, createdAt: "", nonce: "q1" }),
    );
    try {
      const rRet = retireIo(root, fx);
      expect(await runStanceRetireCommand([firstId], rRet)).toBe(0);
      expect(rRet.out.join("")).toContain("Stance retired.");
      expect(rRet.err.join("")).toContain("pending cross-project mirror queue cleanup failed");
    } finally {
      try { fs.unlinkSync(queueLock); } catch { /* released */ }
    }
    expect(JSON.parse(fs.readFileSync(pendingPath, "utf-8"))).toHaveLength(1);

    // 3. Re-add the exact same concept/description/origin with a new reason: public stance ID stays identical.
    const reAdded = await recordStance(store, { what: CONCEPT, why: "new replacement reason", addedVia: "cli", requestedBy: "user" });
    expect(reAdded.status).toBe("recorded");
    if (reAdded.status !== "recorded") throw new Error("expected recorded");
    expect(stanceIdOf(reAdded.row)).toBe(firstId);

    // 4. Drain any remaining queue entries: only "new replacement reason" may appear globally, never "old retired reason".
    expect(store.replayLedgerMirrors()).toBe(0);
    expect(fs.existsSync(pendingPath)).toBe(false);
    const entries = getGlobalStore().query({ concept: CONCEPT, limit: 10 });
    expect(entries).toHaveLength(1);
    expect(entries[0]!.instances.map((i) => i.reason)).toEqual(["new replacement reason"]);
  }, 15_000);

  it("retire/re-add rejects predating pre-upgrade queued entries (without rowId/instanceId) while preserving legacy timestamp-absent entries", async () => {
    const { fx, root, store } = project();
    const prefsPath = path.join(root, ".deeppairing", "preferences.json");
    const pendingPath = path.join(root, ".deeppairing", "ledger-mirror-pending.json");
    const queueLock = `${pendingPath}.lock`;
    const now = Date.now();
    const oldAt = new Date(now - 60_000).toISOString();
    const queuedAt = new Date(now - 30_000).toISOString();

    fs.writeFileSync(
      prefsPath,
      JSON.stringify({
        globalLedgerPublish: true,
        rejectedApproaches: [
          { description: CONCEPT, concept: CONCEPT, reason: "old pre-upgrade reason", rejectedAt: oldAt },
        ],
      }),
    );
    fs.writeFileSync(
      pendingPath,
      JSON.stringify([
        {
          kind: "rejected",
          concept: CONCEPT,
          description: CONCEPT,
          instance: { project: path.basename(root), sessionId: "s_pre", verdict: "rejected", reason: "old pre-upgrade reason", at: queuedAt },
        },
      ]),
    );

    const legacyId = stanceIdOf({ description: CONCEPT, concept: CONCEPT });
    fs.writeFileSync(
      queueLock,
      JSON.stringify({ ...ownLockIdentity()!, pid: process.ppid, processStartTime: null, createdAt: "", nonce: "qpre" }),
    );
    try {
      const rRet = retireIo(root, fx);
      expect(await runStanceRetireCommand([legacyId], rRet)).toBe(0);
      expect(rRet.out.join("")).toContain("Stance retired.");
      expect(rRet.err.join("")).toContain("pending cross-project mirror queue cleanup failed");
    } finally {
      try { fs.unlinkSync(queueLock); } catch { /* released */ }
    }
    expect(JSON.parse(fs.readFileSync(pendingPath, "utf-8"))).toHaveLength(1);

    const reAdded = await recordStance(store, { what: CONCEPT, why: "new post-upgrade reason", addedVia: "cli", requestedBy: "user" });
    expect(reAdded.status).toBe("recorded");

    expect(store.replayLedgerMirrors()).toBe(0);
    expect(fs.existsSync(pendingPath)).toBe(false);
    const entries = getGlobalStore().query({ concept: CONCEPT, limit: 10 });
    expect(entries).toHaveLength(1);
    expect(entries[0]!.instances.map((i) => i.reason)).toEqual(["new post-upgrade reason"]);
  }, 15_000);

  it("exits 1 without mutating when ID is missing or unknown", async () => {
    const { fx, root, store } = project();
    await recordStance(store, { what: CONCEPT, why: REASON, addedVia: "cli", requestedBy: "user" });
    const prefsPath = path.join(root, ".deeppairing", "preferences.json");
    const before = fs.readFileSync(prefsPath, "utf-8");

    const missing = retireIo(root, fx);
    expect(await runStanceRetireCommand([], missing)).toBe(1);
    expect(missing.state.opened).toBe(0);
    expect(missing.prompts).toEqual([]);

    const unknown = retireIo(root, fx);
    expect(await runStanceRetireCommand(["st_deadbeef00"], unknown)).toBe(1);
    expect(unknown.prompts).toEqual([]);
    expect(unknown.err.join("")).toContain("Nothing was retired.");
    expect(unknown.err.join("")).toContain("deeppairing stance list");
    expect(fs.readFileSync(prefsPath, "utf-8")).toBe(before);
  });

  it("refuses inside Claude Code, in CI, without stdin or stdout TTY, or with flags before touching any store", async () => {
    const { fx, root, store } = project();
    await recordStance(store, { what: CONCEPT, why: REASON, addedVia: "cli", requestedBy: "user" });
    const id = stanceIdOf(store.getSessionMemory().rejectedApproaches[0]!);
    const prefsPath = path.join(root, ".deeppairing", "preferences.json");
    const before = fs.readFileSync(prefsPath, "utf-8");

    for (const [args, over] of [
      [[id], { env: { CLAUDECODE: "1" } }],
      [[id], { env: { CI: "true" } }],
      [[id], { stdinIsTTY: false }],
      [[id], { stdoutIsTTY: false }],
      [["--force", id], {}],
    ] as Array<[string[], Partial<StanceRetireIo>]>) {
      const r = retireIo(root, fx, over);
      expect(await runStanceRetireCommand(args, r)).toBe(1);
      expect(r.state.opened).toBe(0);
      expect(r.prompts).toEqual([]);
      expect(r.err.join("")).toContain("Nothing was retired.");
    }
    expect(fs.readFileSync(prefsPath, "utf-8")).toBe(before);
  });

  it("shows the sanitized row preview before typed 'retire' confirmation and refuses any other input without mutating", async () => {
    const { fx, root } = project();
    const prefsPath = path.join(root, ".deeppairing", "preferences.json");
    const pendingPath = path.join(root, ".deeppairing", "ledger-mirror-pending.json");
    const evilConcept = "evil\x1b[31mstance";
    const evilReason = "bidi\u202ereason";
    fs.writeFileSync(
      prefsPath,
      JSON.stringify({
        globalLedgerPublish: true,
        rejectedApproaches: [
          { description: evilConcept, concept: evilConcept, reason: evilReason, addedVia: "cli", requestedBy: "user" },
        ],
      }),
    );
    const id = stanceIdOf({ description: evilConcept, concept: evilConcept });
    fs.writeFileSync(
      pendingPath,
      JSON.stringify([
        {
          kind: "rejected",
          concept: evilConcept,
          description: evilConcept,
          rowId: id,
          instance: { project: path.basename(root), sessionId: "s_preview", verdict: "rejected", at: new Date().toISOString() },
        },
      ]),
    );
    const prefsBefore = fs.readFileSync(prefsPath, "utf-8");
    const pendingBefore = fs.readFileSync(pendingPath, "utf-8");

    for (const reply of ["", "yes", "RETIRE", "allow", null]) {
      let sawPreviewBeforePrompt = false;
      const r = retireIo(root, fx, {
        readLine: async (prompt) => {
          r.prompts.push(prompt);
          const shown = r.out.join("");
          sawPreviewBeforePrompt =
            shown.includes(`ID:         ${id}`) &&
            shown.includes('Concept:    "evil⟨ESC⟩[31mstance"') &&
            shown.includes('Reason:     "bidi⟨U+202E⟩reason"') &&
            shown.includes("Provenance:");
          return reply;
        },
      });
      expect(await runStanceRetireCommand([id], r), String(reply)).toBe(1);
      expect(sawPreviewBeforePrompt).toBe(true);
      expect(r.prompts).toHaveLength(1);
      expect(r.out.join("")).not.toMatch(/Stance retired/);
      expect(r.err.join("")).toContain("Nothing was retired. Not confirmed.");
      expect(fs.readFileSync(prefsPath, "utf-8")).toBe(prefsBefore);
      expect(fs.readFileSync(pendingPath, "utf-8")).toBe(pendingBefore);
    }

    const ok = retireIo(root, fx, { readLine: async (prompt) => { ok.prompts.push(prompt); return "retire"; } });
    expect(await runStanceRetireCommand([id], ok)).toBe(0);
    expect(ok.out.join("")).toContain("Stance retired.");
    expect(prefsOf(root).rejectedApproaches ?? []).toEqual([]);
    expect(fs.existsSync(pendingPath)).toBe(false);
  });

  it("drops the CLI retire hint from the agent-facing MCP record_stance receipt while keeping it in human CLI receipts", async () => {
    const { fx, root, store } = project();
    const { server } = createMcpServer(store, () => {}, 4000);
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const client = new Client({ name: "t620-retire-boundary", version: "1" });
    await client.connect(ct);
    try {
      const callRecord = async () => {
        const res = await client.callTool({ name: "record_stance", arguments: { text: `${CONCEPT} -- ${REASON}`, requestedBy: "user" } });
        return ((res.content as Array<{ type: string; text?: string }>) ?? []).filter((b) => b.type === "text").map((b) => b.text ?? "").join("");
      };
      const firstMcp = await callRecord();
      const repeatMcp = await callRecord();
      for (const reply of [firstMcp, repeatMcp]) {
        expect(reply).not.toMatch(/stance retire/i);
        expect(reply).toContain("Retire this stance");
      }
    } finally {
      await client.close();
      await server.close();
    }

    const cliFirst = addIo(root, fx);
    expect(await runStanceAddCommand(["redis for caching", "--", "serverless, no persistent cache"], cliFirst)).toBe(0);
    expect(cliFirst.out.join("")).toContain("deeppairing stance retire st_");

    const cliRepeat = addIo(root, fx);
    expect(await runStanceAddCommand(["redis for caching", "--", "different reason"], cliRepeat)).toBe(0);
    expect(cliRepeat.out.join("")).toContain("deeppairing stance retire st_");
  });

  it("surfaces lock failures and keeps `stance add` receipt shape backward-compatible", async () => {
    const { fx, root, store } = project();
    const added = await recordStance(store, { what: CONCEPT, why: REASON, addedVia: "cli", requestedBy: "user" });
    if (added.status === "recorded") {
      const text = formatRecordStanceOutcome(added, "This project").text;
      expect(text.startsWith("Stance recorded.")).toBe(true);
    }

    const targetId = stanceIdOf({ description: CONCEPT, concept: CONCEPT });
    const failing = retireIo(root, fx, {
      openStore: async () => ({
        getSessionMemory: () => ({
          rejectedApproaches: [{ description: CONCEPT, concept: CONCEPT, reason: REASON, addedVia: "cli", requestedBy: "user" }],
          approvedPatterns: [],
        }),
        retireStance: () => { throw Object.assign(new Error("Project preferences lock busy"), { code: "ELOCKED" }); },
      }),
    });
    await expect(runStanceRetireCommand([targetId], failing)).rejects.toThrow(/lock busy/);
    expect(failing.out.join("")).not.toMatch(/Stance retired/);
  });

  it("refuses retirement under lock without touching preferences or pending queue if a matching row is replaced during confirmation", async () => {
    const { fx, root } = project();
    const prefsPath = path.join(root, ".deeppairing", "preferences.json");
    const pendingPath = path.join(root, ".deeppairing", "ledger-mirror-pending.json");
    const id = stanceIdOf({ description: CONCEPT, concept: CONCEPT });

    const cases = [
      {
        label: "changed reason + timestamp",
        mutated: [
          {
            description: CONCEPT,
            concept: CONCEPT,
            reason: "replaced reason during prompt",
            rejectedAt: "2026-12-11T01:00:00.000Z",
            addedVia: "cli",
            requestedBy: "user",
            instanceId: "inst_old",
          },
        ],
      },
      {
        label: "same visible text with rotated instanceId",
        mutated: [
          {
            description: CONCEPT,
            concept: CONCEPT,
            reason: REASON,
            rejectedAt: "2026-12-11T00:00:00.000Z",
            addedVia: "cli",
            requestedBy: "user",
            instanceId: "inst_new",
          },
        ],
      },
      {
        label: "second duplicate same-ID row added concurrently",
        mutated: [
          {
            description: CONCEPT,
            concept: CONCEPT,
            reason: REASON,
            rejectedAt: "2026-12-11T00:00:00.000Z",
            addedVia: "cli",
            requestedBy: "user",
            instanceId: "inst_old",
          },
          {
            description: CONCEPT,
            concept: CONCEPT,
            reason: "extra row sharing ID",
            rejectedAt: "2026-12-11T02:00:00.000Z",
            addedVia: "cli",
            requestedBy: "user",
            instanceId: "inst_extra",
          },
        ],
      },
    ];

    for (const c of cases) {
      fs.writeFileSync(
        prefsPath,
        JSON.stringify({
          globalLedgerPublish: true,
          rejectedApproaches: [
            {
              description: CONCEPT,
              concept: CONCEPT,
              reason: REASON,
              rejectedAt: "2026-12-11T00:00:00.000Z",
              addedVia: "cli",
              requestedBy: "user",
              instanceId: "inst_old",
            },
          ],
        }),
      );
      const pendingPayload = JSON.stringify([
        {
          kind: "rejected",
          concept: CONCEPT,
          description: CONCEPT,
          rowId: id,
          instance: { project: path.basename(root), sessionId: "s_concurrent", verdict: "rejected", at: "2026-12-11T00:00:00.000Z" },
        },
      ]);
      fs.writeFileSync(pendingPath, pendingPayload);

      let swappedPrefs = "";
      const r = retireIo(root, fx, {
        readLine: async (prompt) => {
          r.prompts.push(prompt);
          swappedPrefs = JSON.stringify({
            globalLedgerPublish: true,
            rejectedApproaches: c.mutated,
          });
          fs.writeFileSync(prefsPath, swappedPrefs);
          return "retire";
        },
      });
      expect(await runStanceRetireCommand([id], r), c.label).toBe(1);
      expect(r.out.join(""), c.label).not.toMatch(/Stance retired/);
      expect(r.err.join(""), c.label).toContain("changed while waiting for confirmation");
      expect(fs.readFileSync(prefsPath, "utf-8"), c.label).toBe(swappedPrefs);
      expect(fs.readFileSync(pendingPath, "utf-8"), c.label).toBe(pendingPayload);
    }
  });

  it("retireStance removes only target rows losslessly, preserving unrelated raw entries verbatim (#855)", async () => {
    const { fx, root } = project();
    const prefsPath = path.join(root, ".deeppairing", "preferences.json");
    const targetRow = {
      description: CONCEPT,
      concept: CONCEPT,
      reason: REASON,
      rejectedAt: "2026-12-11T00:00:00.000Z",
      addedVia: "cli",
      requestedBy: "user",
      instanceId: "inst_target",
    };
    const futureRow = {
      description: "keep future row",
      concept: "keep future concept",
      reason: "do not rewrite",
      futureMeta: { nested: [1, 2], flag: true },
    };
    const hiddenEmptyRow = { description: "", reason: "hidden by normalizer" };
    const legacyStringRow = "legacy plain string entry";

    fs.writeFileSync(
      prefsPath,
      JSON.stringify({
        rejectedApproaches: [targetRow, futureRow, hiddenEmptyRow, legacyStringRow],
      }),
    );

    const id = stanceIdOf({ description: CONCEPT, concept: CONCEPT });
    const r = retireIo(root, fx);
    expect(await runStanceRetireCommand([id], r)).toBe(0);
    expect(r.out.join("")).toContain("Stance retired.");

    const rawAfter = JSON.parse(fs.readFileSync(prefsPath, "utf-8")) as { rejectedApproaches: unknown[] };
    expect(rawAfter.rejectedApproaches).toEqual([futureRow, hiddenEmptyRow, legacyStringRow]);
  });

  it("refuses retirement under lock when raw matched metadata or legacy string encoding changes, while preserving concurrent unselected-row edits", async () => {
    const { fx, root } = project();
    const prefsPath = path.join(root, ".deeppairing", "preferences.json");
    const pendingPath = path.join(root, ".deeppairing", "ledger-mirror-pending.json");

    // Case 1: Extra unknown metadata changed on matched row during confirmation -> refuse & preserve both files.
    const metaId = stanceIdOf({ description: CONCEPT, concept: CONCEPT });
    const metaInitial = [
      {
        description: CONCEPT,
        concept: CONCEPT,
        reason: REASON,
        addedVia: "cli",
        requestedBy: "user",
        futureMeta: { v: 1 },
      },
      { description: "unrelated row", concept: "unrelated", reason: "stay" },
    ];
    fs.writeFileSync(prefsPath, JSON.stringify({ globalLedgerPublish: true, rejectedApproaches: metaInitial }));
    const metaPending = JSON.stringify([
      {
        kind: "rejected",
        concept: CONCEPT,
        description: CONCEPT,
        rowId: metaId,
        instance: { project: path.basename(root), sessionId: "s_raw_meta", verdict: "rejected", at: "2026-12-11T00:00:00.000Z" },
      },
    ]);
    fs.writeFileSync(pendingPath, metaPending);
    let swappedMetaPrefs = "";
    const metaRun = retireIo(root, fx, {
      readLine: async () => {
        swappedMetaPrefs = JSON.stringify({
          globalLedgerPublish: true,
          rejectedApproaches: [
            { ...metaInitial[0], futureMeta: { v: 2 } },
            metaInitial[1],
          ],
        });
        fs.writeFileSync(prefsPath, swappedMetaPrefs);
        return "retire";
      },
    });
    expect(await runStanceRetireCommand([metaId], metaRun)).toBe(1);
    expect(metaRun.err.join("")).toContain("changed while waiting for confirmation");
    expect(fs.readFileSync(prefsPath, "utf-8")).toBe(swappedMetaPrefs);
    expect(fs.readFileSync(pendingPath, "utf-8")).toBe(metaPending);

    // Case 2: Legacy plain string replaced by equivalent normalized object during confirmation -> refuse & preserve both files.
    const legacyText = "legacy raw stance";
    const legacyId = stanceIdOf({ description: legacyText });
    fs.writeFileSync(prefsPath, JSON.stringify({ rejectedApproaches: [legacyText] }));
    const legacyPending = JSON.stringify([
      {
        kind: "rejected",
        concept: legacyText,
        description: legacyText,
        rowId: legacyId,
        instance: { project: path.basename(root), sessionId: "s_raw_legacy", verdict: "rejected", at: "2026-12-11T00:00:00.000Z" },
      },
    ]);
    fs.writeFileSync(pendingPath, legacyPending);
    let swappedLegacyPrefs = "";
    const legacyRun = retireIo(root, fx, {
      readLine: async () => {
        swappedLegacyPrefs = JSON.stringify({ rejectedApproaches: [{ description: legacyText }] });
        fs.writeFileSync(prefsPath, swappedLegacyPrefs);
        return "retire";
      },
    });
    expect(await runStanceRetireCommand([legacyId], legacyRun)).toBe(1);
    expect(legacyRun.err.join("")).toContain("changed while waiting for confirmation");
    expect(fs.readFileSync(prefsPath, "utf-8")).toBe(swappedLegacyPrefs);
    expect(fs.readFileSync(pendingPath, "utf-8")).toBe(legacyPending);

    // Case 3: Unselected row modified and a new unselected row added while targeted raw row is unchanged -> succeeds & preserves both unselected changes.
    fs.rmSync(pendingPath, { force: true });
    const targetObj = { description: CONCEPT, concept: CONCEPT, reason: REASON, futureMeta: { keep: "same" } };
    const otherInitial = { description: "other rule", concept: "other", reason: "v1", extraTag: "a" };
    const otherEdited = { description: "other rule", concept: "other", reason: "v2", extraTag: "b" };
    const otherAdded = { description: "brand new unrelated", concept: "new unrelated", reason: "added concurrently", extraObj: { ok: true } };
    fs.writeFileSync(prefsPath, JSON.stringify({ rejectedApproaches: [targetObj, otherInitial] }));
    const concurrentOtherRun = retireIo(root, fx, {
      readLine: async () => {
        fs.writeFileSync(prefsPath, JSON.stringify({ rejectedApproaches: [otherEdited, targetObj, otherAdded] }));
        return "retire";
      },
    });
    expect(await runStanceRetireCommand([metaId], concurrentOtherRun)).toBe(0);
    expect(concurrentOtherRun.out.join("")).toContain("Stance retired.");
    expect((JSON.parse(fs.readFileSync(prefsPath, "utf-8")) as { rejectedApproaches: unknown[] }).rejectedApproaches).toEqual([
      otherEdited,
      otherAdded,
    ]);
  });
});
