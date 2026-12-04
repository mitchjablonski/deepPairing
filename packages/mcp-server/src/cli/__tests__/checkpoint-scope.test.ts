import { beforeEach, afterEach, describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ensureCheckpointHook } from "../setup-tasks.js";
import { createMcpServer } from "../../mcp/server.js";
import { deriveSessionId } from "../../session-id.js";
import { FileStore } from "../../store/file-store.js";
import { withGlobalStore, type GlobalStoreFixture } from "../../__tests__/global-store-fixture.js";
import { beginHookSpawn, hookSpawnDiagnostic, observeHookChild } from "../../__tests__/hook-spawn-diagnostics.js";
import { prepareCheckpointReceiptObserver, checkpointReceiptDiagnostic } from "../../__tests__/checkpoint-receipt-diagnostics.js";
import { CHECKPOINT_FIXTURE_EPOCH_MS, normalizeMintedCheckpointReceipt } from "../../__tests__/checkpoint-controlled-fixture.js";

let fx: GlobalStoreFixture;
let root: string;
let store: FileStore;
let nextId: number;
let fixtureEpoch: number | undefined;
beforeEach(() => {
  fx = withGlobalStore("dp-checkpoint-scope-");
  root = fx.dir;
  nextId = 0;
  fixtureEpoch = CHECKPOINT_FIXTURE_EPOCH_MS;
  store = fx.track(new FileStore(root, deriveSessionId(root, "session-a").sessionId));
  ensureCheckpointHook(root);
});
afterEach(() => fx.dispose());

function present(filePath = "src/a.ts", target = store) {
  const artifact = target.createArtifact({id: `change-${++nextId}`, type: "code_change", title: "edit",
    content: {filePath, changeType: "modify", before: "old", after: "new", reasoning: "why"}});
  if (fixtureEpoch !== undefined) normalizeMintedCheckpointReceipt(root, artifact, filePath, fixtureEpoch);
  return artifact;
}
function env() {
  const result = {...process.env, CLAUDE_PROJECT_DIR: root};
  delete result.CLAUDE_CODE_SESSION_ID;
  return result;
}
function event(filePath: string, session: string | undefined = "session-a") {
  return JSON.stringify({tool_name: "Edit", session_id: session, tool_input: {file_path: filePath}});
}
async function presentChangeset(reviewIntent?: "external") {
  const { server } = createMcpServer(store, () => {}, 4000);
  const client = new Client({ name: "checkpoint-test", version: "1.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const result = await client.callTool({ name: "present_changeset", arguments: {
      title: "Two local file edits",
      files: ["src/a.ts", "src/b.ts"].map(file => ({ path: file, changeType: "modified", hunks: [] })),
      ...(reviewIntent ? { reviewIntent, source: { kind: "github-pr", number: 42,
        url: "https://github.com/acme/widgets/pull/42", headSha: "a".repeat(40) } } : {}),
    } });
    expect(result.isError).not.toBe(true);
    const artifact = store.getArtifacts().find(value => value.type === "changeset");
    expect(artifact).toBeDefined();
    if (fixtureEpoch !== undefined && !reviewIntent) {
      for (const file of ["src/a.ts", "src/b.ts"]) normalizeMintedCheckpointReceipt(root, artifact!, file, fixtureEpoch);
    }
    return artifact!;
  } finally {
    await client.close();
    await server.close();
  }
}
function fireCount() {
  try {
    const state = JSON.parse(fs.readFileSync(path.join(root, ".deeppairing/hooks-state.json"), "utf8"));
    return Array.isArray(state.fires) ? state.fires.length : 0;
  } catch { return 0; }
}
function expectOneCheckpointFire(before: number, diagnostic: string) {
  // A missing/corrupt fire log should also retain the subprocess evidence.
  let state;
  try {
    state = JSON.parse(fs.readFileSync(path.join(root, ".deeppairing/hooks-state.json"), "utf8"));
  } catch {
    expect.fail(`Unable to read checkpoint fire log: ${diagnostic}`);
  }
  expect(state.fires, diagnostic).toHaveLength(before + 1);
  expect(state.fires.at(-1), diagnostic).toMatchObject({hook: "checkpoint", exitCode: 0});
  expect(state.fires.at(-1).reason, diagnostic).not.toMatch(/^error:/);
}
function hook(filePath = "src/a.ts", session: string | undefined = "session-a") {
  return runHook(JSON.parse(event(filePath, session)), env());
}
/** Return an evidence-backed output assertion so final stderr failures retain it. */
function runHook(payload: Record<string, unknown>, childEnv: NodeJS.ProcessEnv) {
  const before = fireCount();
  const observation = beginHookSpawn("generated checkpoint", 5000, path.join(root, ".deeppairing/hooks-state.json"));
  const receipt = prepareCheckpointReceiptObserver(observation.statePath, { epochMs: fixtureEpoch });
  const r = spawnSync(process.execPath, ["--import", pathToFileURL(receipt.preloadPath).href, path.join(root, ".deeppairing/hooks/checkpoint.mjs")], {
    input: JSON.stringify(payload), encoding: "utf8", timeout: 5000, cwd: root, env: childEnv,
  });
  const diagnostic = checkpointReceiptDiagnostic(hookSpawnDiagnostic(observation, r), receipt.evidencePath);
  expect(r.error, diagnostic).toBeUndefined();
  expect(r.status, diagnostic).toBe(0);
  expectOneCheckpointFire(before, diagnostic);
  return expect(r.stderr, diagnostic);
}
function marker(file = "src/a.ts", session = "session-a") {
  const key = crypto.createHash("sha256").update(path.resolve(root, file)).digest("hex");
  return path.join(root, ".deeppairing/sessions", deriveSessionId(root, session).sessionId, "code-checkpoints", key + ".json");
}

// Scope/identity/claim cases declare controlled freshness, but still verify real
// artifact mint metadata and TTL before normalizing owned receipts. Native smoke
// and native future/expiry controls opt out explicitly; no environment-wide fake.
describe("file/session checkpoint receipts (explicit clock premise)", () => {
  it("real-clock smoke: genuine presentation is consumed exactly once", () => {
    fixtureEpoch = undefined;
    present();
    hook().toBe("");
    expect(fs.existsSync(marker())).toBe(false);
    hook().toContain("present_code_change");
  });
  it("real-clock smoke: genuine changeset keeps its mint TTL and consumes both files", async () => {
    fixtureEpoch = undefined;
    const artifact = await presentChangeset();
    for (const file of ["src/a.ts", "src/b.ts"]) {
      const receipt = JSON.parse(fs.readFileSync(marker(file), "utf8"));
      expect(receipt.at).toBe(artifact.createdAt);
      expect(Date.parse(receipt.expiresAt) - Date.parse(receipt.at)).toBe(600_000);
      hook(file).toBe("");
      expect(fs.existsSync(marker(file))).toBe(false);
    }
  });
  it("matches relative presentation to absolute edit and consumes the receipt once", () => {
    present();
    hook(path.join(root, "src/a.ts")).toBe("");
    hook().toContain("present_code_change");
  });
  it("normalizes dot segments in paths", () => {
    present("src/../src/a.ts");
    hook("./src/a.ts").toBe("");
  });
  it("does not let file A cover B, and preserves A's receipt", () => {
    present();
    hook("src/b.ts").toContain("present_code_change");
    hook().toBe("");
  });
  it("retains independently presented files", () => {
    present(); present("src/b.ts");
    hook().toBe("");
    hook("src/b.ts").toBe("");
  });
  it("does not let session A cover session B", () => {
    present();
    hook("src/a.ts", "session-b").toContain("present_code_change");
    hook().toBe("");
  });
  it("keeps concurrent sessions' receipts independent even for the same file", () => {
    const other = fx.track(new FileStore(root, deriveSessionId(root, "session-b").sessionId));
    present(); present("src/a.ts", other);
    hook().toBe("");
    hook("src/a.ts", "session-b").toBe("");
  });
  it("ignores legacy project-wide timestamps", () => {
    fs.writeFileSync(path.join(root, ".deeppairing/last-code-change.json"), JSON.stringify({at: new Date().toISOString()}));
    hook().toContain("present_code_change");
  });
  it("treats corrupt receipts as missing and clears the claimed file", () => {
    present();
    fs.writeFileSync(marker(), "{bad");
    hook().toContain("present_code_change");
    expect(fs.readdirSync(path.dirname(marker()))).toHaveLength(0);
  });
  it("does not break artifact creation when the receipt directory cannot be written", () => {
    fixtureEpoch = undefined; // Deliberately no receipt exists to normalize.
    fs.writeFileSync(path.dirname(marker()), "not a directory");
    expect(() => present()).not.toThrow();
    expect(store.getArtifacts()).toHaveLength(1);
    hook().toContain("present_code_change");
  });
  it.each([-120_000, 120_000, NaN])("rejects expired, future or invalid timestamps (%s)", offset => {
    fixtureEpoch = undefined; // Preserve genuine native-clock authority coverage.
    present();
    const p = marker();
    const m = JSON.parse(fs.readFileSync(p, "utf8"));
    m.at = Number.isNaN(offset) ? "invalid" : new Date(Date.now() + offset).toISOString();
    // Exercise the legacy v1 policy: receipts without an owned expiry retain
    // the historical 60-second lifetime derived from `at`.
    delete m.expiresAt;
    fs.writeFileSync(p, JSON.stringify(m));
    hook().toContain("present_code_change");
  });
  it.each(["filePath", "sessionId", "artifactId", "version"])("rejects malformed receipt metadata: %s", key => {
    present();
    const p = marker();
    const m = JSON.parse(fs.readFileSync(p, "utf8"));
    m[key] = null;
    fs.writeFileSync(p, JSON.stringify(m));
    hook().toContain("present_code_change");
  });
  it.each(["rejected", "revised", "superseded", "retracted", "obsolete"] as const)("revokes %s artifacts", status => {
    const a = present();
    store.updateArtifactStatus(a.id, status);
    hook().toContain("present_code_change");
  });
  it("superseding an older artifact preserves the newer presentation", () => {
    const old = present(); present();
    store.updateArtifactStatus(old.id, "superseded");
    hook().toBe("");
  });
  it("approval does not turn one receipt into reusable coverage", () => {
    const a = present();
    hook().toBe("");
    store.updateArtifactStatus(a.id, "approved");
    hook().toContain("present_code_change");
  });
  it("mints ten-minute receipts through present_changeset and consumes only the edited file", async () => {
    const artifact = await presentChangeset();
    for (const file of ["src/a.ts", "src/b.ts"]) {
      expect(fs.existsSync(marker(file))).toBe(true);
      const receipt = JSON.parse(fs.readFileSync(marker(file), "utf8"));
      expect(receipt).toMatchObject({ artifactId: artifact.id, sessionId: store.getSessionId(), filePath: path.resolve(root, file) });
      expect(Date.parse(receipt.expiresAt) - Date.parse(receipt.at)).toBe(10 * 60_000);
    }
    hook().toBe("");
    expect(fs.existsSync(marker())).toBe(false);
    expect(fs.existsSync(marker("src/b.ts"))).toBe(true);
    hook("src/b.ts").toBe("");
    expect(fs.existsSync(marker("src/b.ts"))).toBe(false);
    hook().toContain("present_code_change");
  });
  it("external present_changeset does not mint local edit receipts", async () => {
    await presentChangeset("external");
    expect(fs.existsSync(marker())).toBe(false);
    expect(fs.existsSync(marker("src/b.ts"))).toBe(false);
    hook().toContain("present_code_change");
  });
  it.each(["rejected", "revised", "superseded", "retracted", "obsolete"] as const)("revokes every file receipt of a %s changeset", status => {
    const artifact = store.createArtifact({ id: "set", type: "changeset", title: "two files",
      content: { files: ["src/a.ts", "src/b.ts"].map(file => ({ path: file, changeType: "modified", hunks: [] })) } });
    expect(fs.existsSync(marker())).toBe(true);
    expect(fs.existsSync(marker("src/b.ts"))).toBe(true);
    store.updateArtifactStatus(artifact.id, status);
    expect(fs.existsSync(marker())).toBe(false);
    expect(fs.existsSync(marker("src/b.ts"))).toBe(false);
    hook().toContain("present_code_change");
  });
  it("uses the same sanitized session ID as the wrapper", () => {
    const raw = "a/b_" + "c".repeat(100);
    const other = fx.track(new FileStore(root, deriveSessionId(root, raw).sessionId));
    present("src/a.ts", other);
    hook("src/a.ts", raw).toBe("");
  });
  it("uses the event session instead of a stale inherited session identity", () => {
    present();
    const observation = beginHookSpawn("generated checkpoint", 5000, path.join(root, ".deeppairing/hooks-state.json"));
    const receipt = prepareCheckpointReceiptObserver(observation.statePath, { epochMs: fixtureEpoch });
    const r = spawnSync(process.execPath, ["--import", pathToFileURL(receipt.preloadPath).href, path.join(root, ".deeppairing/hooks/checkpoint.mjs")], {
      cwd: root, input: event("src/a.ts"), encoding: "utf8", timeout: 5000,
      env: {...env(), CLAUDE_CODE_SESSION_ID: "session-b"},
    });
    expect(r.status, hookSpawnDiagnostic(observation, r)).toBe(0);
    expect(r.stderr, hookSpawnDiagnostic(observation, r)).toBe("");
    expect(fs.existsSync(marker())).toBe(false);
  });
  it("falls through a missing event receipt to a valid environment receipt", () => {
    present();
    runHook({tool_name: "Edit", session_id: "missing", tool_input: {file_path: "src/a.ts"}},
      {...env(), CLAUDE_CODE_SESSION_ID: "session-a"}).toBe("");
  });
  it("falls through a corrupt event receipt to a valid environment receipt", () => {
    const bad = fx.track(new FileStore(root, deriveSessionId(root, "bad").sessionId));
    present("src/a.ts", bad); present();
    fs.writeFileSync(marker("src/a.ts", "bad"), "{bad");
    runHook({tool_name: "Edit", session_id: "bad", tool_input: {file_path: "src/a.ts"}},
      {...env(), CLAUDE_CODE_SESSION_ID: "session-a"}).toBe("");
  });
  it("event priority consumes only its valid receipt", () => {
    const other = fx.track(new FileStore(root, deriveSessionId(root, "session-b").sessionId));
    present(); present("src/a.ts", other);
    runHook({tool_name: "Edit", session_id: "session-a", tool_input: {file_path: "src/a.ts"}},
      {...env(), CLAUDE_CODE_SESSION_ID: "session-b"}).toBe("");
    expect(fs.existsSync(marker("src/a.ts", "session-b"))).toBe(true);
  });
  it("uses the environment session when the event omits its identity", () => {
    present();
    const observation = beginHookSpawn("generated checkpoint", 5000, path.join(root, ".deeppairing/hooks-state.json"));
    const receipt = prepareCheckpointReceiptObserver(observation.statePath, { epochMs: fixtureEpoch });
    const r = spawnSync(process.execPath, ["--import", pathToFileURL(receipt.preloadPath).href, path.join(root, ".deeppairing/hooks/checkpoint.mjs")], {
      cwd: root, input: JSON.stringify({tool_name: "Edit", tool_input: {file_path: "src/a.ts"}}),
      encoding: "utf8", timeout: 5000, env: {...env(), CLAUDE_CODE_SESSION_ID: "session-a"},
    });
    expect(r.status, hookSpawnDiagnostic(observation, r)).toBe(0);
    expect(r.stderr, hookSpawnDiagnostic(observation, r)).toBe("");
    expect(fs.existsSync(marker())).toBe(false);
  });
  it("uses event cwd for both coverage and fire logging when root env is absent", () => {
    present();
    const childRoot = path.join(root, "other-working-directory");
    fs.mkdirSync(childRoot);
    const childEnv = {...process.env};
    delete childEnv.CLAUDE_PROJECT_DIR;
    delete childEnv.DEEPPAIRING_PROJECT_ROOT;
    delete childEnv.CLAUDE_CODE_SESSION_ID;
    const observation = beginHookSpawn("generated checkpoint", 5000, path.join(root, ".deeppairing/hooks-state.json"));
    const receipt = prepareCheckpointReceiptObserver(observation.statePath, { epochMs: fixtureEpoch });
    const r = spawnSync(process.execPath, ["--import", pathToFileURL(receipt.preloadPath).href, path.join(root, ".deeppairing/hooks/checkpoint.mjs")], {
      cwd: childRoot, input: JSON.stringify({...JSON.parse(event("src/a.ts")), cwd: root}),
      encoding: "utf8", timeout: 5000, env: childEnv,
    });
    expect(r.status, hookSpawnDiagnostic(observation, r)).toBe(0);
    expect(r.stderr, hookSpawnDiagnostic(observation, r)).toBe("");
    expect(fs.existsSync(path.join(childRoot, ".deeppairing"))).toBe(false);
    const state = JSON.parse(fs.readFileSync(path.join(root, ".deeppairing/hooks-state.json"), "utf8"));
    expect(state.fires.at(-1).reason).toMatch(/^pass:/);
  });
  it("supports legacy clients with no session identity without consulting other sessions", () => {
    const legacy = fx.track(new FileStore(root, deriveSessionId(root).sessionId));
    present("src/a.ts", legacy);
    // Empty identity selects the wrapper's per-project fallback.
    hook("src/a.ts", "").toBe("");
    present();
    hook("src/a.ts", "").toContain("present_code_change");
  });
  it("does not map a malformed nonempty identity into the fallback session", () => {
    const legacy = fx.track(new FileStore(root, deriveSessionId(root).sessionId));
    present("src/a.ts", legacy);
    hook("src/a.ts", "../").toContain("present_code_change");
    hook("src/a.ts", "").toBe("");
  });
  it.each([null, 42, {}])("does not map malformed event identity %j into the fallback session", session_id => {
    const legacy = fx.track(new FileStore(root, deriveSessionId(root).sessionId));
    present("src/a.ts", legacy);
    runHook({tool_name: "Edit", session_id, tool_input: {file_path: "src/a.ts"}}, env())
      .toContain("present_code_change");
    expect(fs.existsSync(marker("src/a.ts", ""))).toBe(true);
  });
  it("does not scan an unrelated third session", () => {
    const third = fx.track(new FileStore(root, deriveSessionId(root, "third").sessionId));
    present("src/a.ts", third);
    runHook({tool_name: "Edit", session_id: "missing", tool_input: {file_path: "src/a.ts"}}, env())
      .toContain("present_code_change");
    expect(fs.existsSync(marker("src/a.ts", "third"))).toBe(true);
  });
  it("resolves a project root with a trailing separator identically", () => {
    present();
    runHook({tool_name: "Edit", session_id: "session-a", tool_input: {file_path: "src/a.ts"}},
      {...env(), CLAUDE_PROJECT_DIR: root + path.sep}).toBe("");
  });
  it("honors explicit expiry while legacy receipts keep the 60-second default", () => {
    present();
    let m = JSON.parse(fs.readFileSync(marker(), "utf8"));
    expect(Date.parse(m.expiresAt) - Date.parse(m.at)).toBe(60_000);
    m.at = new Date(CHECKPOINT_FIXTURE_EPOCH_MS - 90_000).toISOString();
    m.expiresAt = new Date(CHECKPOINT_FIXTURE_EPOCH_MS + 10_000).toISOString();
    fs.writeFileSync(marker(), JSON.stringify(m));
    hook().toBe("");
    present();
    m = JSON.parse(fs.readFileSync(marker(), "utf8"));
    m.at = new Date(CHECKPOINT_FIXTURE_EPOCH_MS - 61_000).toISOString();
    delete m.expiresAt;
    fs.writeFileSync(marker(), JSON.stringify(m));
    hook().toContain("present_code_change");
  });
  it("stamps changeset receipts with a ten-minute expiry", () => {
    store.createArtifact({id: "long", type: "changeset", title: "long",
      content: {files: [{path: "src/a.ts", changeType: "modified", hunks: []}]}});
    const m = JSON.parse(fs.readFileSync(marker(), "utf8"));
    expect(Date.parse(m.expiresAt) - Date.parse(m.at)).toBe(10 * 60_000);
  });
  it.each(["invalid", "expired"])("rejects invalid or expired explicit expiry %s", expiryCase => {
    present();
    const m = JSON.parse(fs.readFileSync(marker(), "utf8"));
    m.expiresAt = expiryCase === "invalid" ? "invalid" : new Date(CHECKPOINT_FIXTURE_EPOCH_MS - 1).toISOString();
    fs.writeFileSync(marker(), JSON.stringify(m));
    hook().toContain("present_code_change");
  });
  it("lets only one concurrent hook claim a receipt", async () => {
    present();
    const run = async () => {
      const observation = beginHookSpawn("generated checkpoint", 5000, path.join(root, ".deeppairing/hooks-state.json"));
      const receipt = prepareCheckpointReceiptObserver(observation.statePath, { epochMs: fixtureEpoch });
      const child = spawn(process.execPath, ["--import", pathToFileURL(receipt.preloadPath).href, path.join(root, ".deeppairing/hooks/checkpoint.mjs")], {
        cwd: root, env: env(), stdio: ["pipe", "pipe", "pipe"], timeout: 5000,
      });
      const observed = observeHookChild(child, observation);
      child.stdin!.end(event("src/a.ts"));
      const result = await observed;
      expect(result.error, result.diagnostic).toBeUndefined();
      expect(result.status, result.diagnostic).toBe(0);
      return result;
    };
    const results = await Promise.all([run(), run()]);
    const diagnostic = results.map(result => result.diagnostic).join("\n");
    expect(results.filter(result => result.stderr === ""), diagnostic).toHaveLength(1);
    expect(results.filter(result => result.stderr.includes("present_code_change")), diagnostic).toHaveLength(1);
  });
});

// #788 — one reminder per file until a review covers it, reset at presentation
// across every lineage candidate the hook consults.
describe("once-per-file checkpoint reminder (#788)", () => {
  function lastReason(): string {
    const state = JSON.parse(fs.readFileSync(path.join(root, ".deeppairing/hooks-state.json"), "utf8"));
    return state.fires.at(-1).reason;
  }
  /** Age an unclaimed receipt past its expiry, as if the review outlived it. */
  function expire(file = "src/a.ts", session = "session-a") {
    const p = marker(file, session);
    const m = JSON.parse(fs.readFileSync(p, "utf8"));
    m.at = new Date(CHECKPOINT_FIXTURE_EPOCH_MS - 120_000).toISOString();
    m.expiresAt = new Date(CHECKPOINT_FIXTURE_EPOCH_MS - 60_000).toISOString();
    fs.writeFileSync(p, JSON.stringify(m));
  }
  /** The inherited-lineage shape: event identity `child`, environment `session-a`. */
  function childHook(file = "src/a.ts") {
    return runHook({tool_name: "Edit", session_id: "child", tool_input: {file_path: file}},
      {...env(), CLAUDE_CODE_SESSION_ID: "session-a"});
  }
  const receiptsDir = (session = "session-a") => path.dirname(marker("src/a.ts", session));

  it("same session: reminds once per file, then again after a presentation whose receipt expired unclaimed", () => {
    hook().toContain("present_changeset");
    expect(lastReason()).toMatch(/^nag: Edit on src\/a.ts/);
    hook().toBe("");
    expect(lastReason()).toBe("quiet: already reminded about src/a.ts");
    hook("src/b.ts").toContain("present_changeset");
    expect(lastReason()).toMatch(/^nag: Edit on src\/b.ts/);
    hook().toBe("");

    present();
    expire();
    hook().toContain("present_changeset");
    expect(lastReason()).toMatch(/^nag: Edit on src\/a.ts/);
    hook().toBe("");
    expect(lastReason()).toBe("quiet: already reminded about src/a.ts");
    // b was not presented, so it stays quiet.
    hook("src/b.ts").toBe("");

    // A claimed receipt passes; the next unreviewed edit reminds once more.
    present();
    hook().toBe("");
    expect(lastReason()).toMatch(/^pass:/);
    hook().toContain("present_changeset");
    hook().toBe("");

    // The receipts dir stays receipt-only; reminders live outside sessions/.
    for (const name of fs.readdirSync(receiptsDir())) expect(name).toMatch(/^[a-f0-9]{64}\.json$/);
    expect(fs.existsSync(path.join(root, ".deeppairing/checkpoint-reminders", deriveSessionId(root, "session-a").sessionId))).toBe(true);
  });

  it("split lineage: child edit, parent presentation, expiry, then a new child edit reminds", () => {
    childHook().toContain("present_changeset");
    childHook().toBe("");
    expect(lastReason()).toBe("quiet: already reminded about src/a.ts");

    present(); // the inherited parent (session-a) presents the file
    expire();
    childHook().toContain("present_changeset");
    expect(lastReason()).toMatch(/^nag: Edit on src\/a.ts/);
    childHook().toBe("");

    // A reminder never creates a session dir for the child identity.
    expect(fs.existsSync(path.join(root, ".deeppairing/sessions", deriveSessionId(root, "child").sessionId))).toBe(false);
  });

  it("split lineage: a presentation in the child's own session also resets it", () => {
    const child = fx.track(new FileStore(root, deriveSessionId(root, "child").sessionId));
    childHook().toContain("present_changeset");
    present("src/a.ts", child);
    expire("src/a.ts", "child");
    childHook().toContain("present_changeset");
  });

  it("concurrent unrelated sessions keep independent reminders", () => {
    const other = fx.track(new FileStore(root, deriveSessionId(root, "session-b").sessionId));
    hook().toContain("present_changeset");
    hook("src/a.ts", "session-b").toContain("present_changeset");
    hook().toBe("");
    hook("src/a.ts", "session-b").toBe("");

    // session-b's presentation resets session-b only.
    present("src/a.ts", other);
    expire("src/a.ts", "session-b");
    hook().toBe("");
    expect(lastReason()).toBe("quiet: already reminded about src/a.ts");
    hook("src/a.ts", "session-b").toContain("present_changeset");
    hook("src/a.ts", "session-b").toBe("");
  });

  it("reminds every time when the reminder dir cannot be written", () => {
    fs.writeFileSync(path.join(root, ".deeppairing/checkpoint-reminders"), "not a directory");
    hook().toContain("present_changeset");
    expect(lastReason()).toMatch(/^nag: Edit on src\/a.ts \(reminder state unavailable: /);
    hook().toContain("present_changeset");
    expect(lastReason()).toMatch(/^nag: Edit on src\/a.ts \(reminder state unavailable: /);
  });

  // Sol's fault: a READABLE code-presentations dir whose first stamp write
  // fails. Later reads still succeed (ENOENT = never presented), so recovery
  // rests on the store deleting the file's reminders when the stamp fails.
  const canDenyWrites = process.platform !== "win32" && process.getuid?.() !== 0;
  function withReadOnlyPresentations(session: string, body: () => void) {
    const dir = path.join(root, ".deeppairing/sessions", deriveSessionId(root, session).sessionId, "code-presentations");
    fs.mkdirSync(dir, { recursive: true });
    fs.chmodSync(dir, 0o555);
    try { body(); } finally { fs.chmodSync(dir, 0o755); }
    expect(fs.readdirSync(dir)).toHaveLength(0); // the stamp really was not written
  }
  it.runIf(canDenyWrites).each(["expires unclaimed", "is consumed"] as const)(
    "a presentation whose first stamp write fails still resets the reminder when its receipt %s", outcome => {
      hook().toContain("present_changeset"); // reminder recorded with "never presented"
      withReadOnlyPresentations("session-a", () => {
        present(); // receipt written, stamp write fails with no old stamp to remove
        expect(fs.existsSync(marker())).toBe(true);
        if (outcome === "expires unclaimed") {
          expire();
        } else {
          hook().toBe("");
          expect(lastReason()).toMatch(/^pass:/);
        }
        hook().toContain("present_changeset");
        expect(lastReason()).toMatch(/^nag: Edit on src\/a.ts$/);
        hook().toBe("");
        expect(lastReason()).toBe("quiet: already reminded about src/a.ts");
      });
    });
  const reminderFiles = (session: string) => {
    const dir = path.join(root, ".deeppairing/checkpoint-reminders", deriveSessionId(root, session).sessionId,
      path.basename(marker(), ".json"));
    return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
  };
  it.runIf(canDenyWrites)("a failed stamp clears only records whose lineage includes the presenting session", () => {
    childHook().toContain("present_changeset"); // owner child, lineage [child, session-a]
    hook("src/a.ts", "session-b").toContain("present_changeset"); // unrelated owner, lineage [session-b]
    expect(reminderFiles("child")).toHaveLength(1);
    expect(reminderFiles("session-b")).toHaveLength(1);
    withReadOnlyPresentations("session-a", () => present());
    expect(reminderFiles("child")).toHaveLength(0);
    expect(reminderFiles("session-b")).toHaveLength(1);
    hook("src/a.ts", "session-b").toBe("");
    expect(lastReason()).toBe("quiet: already reminded about src/a.ts");
  });
  it.runIf(canDenyWrites)("a failed stamp does not follow a symlinked owner dir out of the reminder root", () => {
    childHook().toContain("present_changeset");
    const ownerDir = path.join(root, ".deeppairing/checkpoint-reminders", deriveSessionId(root, "child").sessionId);
    // A recognized record for this file and lineage, reachable only through a link.
    const outside = path.join(root, "outside-reminders");
    fs.cpSync(ownerDir, outside, { recursive: true });
    fs.symlinkSync(outside, path.join(root, ".deeppairing/checkpoint-reminders", "linked-owner"), "dir");
    const outsideRecord = path.join(outside, path.basename(marker(), ".json"), reminderFiles("child")[0]!);
    expect(fs.existsSync(outsideRecord)).toBe(true);
    withReadOnlyPresentations("session-a", () => present());
    expect(reminderFiles("child")).toHaveLength(0); // the real record was cleared
    expect(fs.existsSync(outsideRecord)).toBe(true); // the linked one was not followed
  });
  it.runIf(canDenyWrites)("split lineage: a parent presentation whose stamp write fails resets the child's reminder", () => {
    childHook().toContain("present_changeset");
    withReadOnlyPresentations("session-a", () => {
      present();
      expire();
      childHook().toContain("present_changeset");
      childHook().toBe("");
    });
  });

  /**
   * Sol's interleaving: hook A has renamed (claimed) the receipt and is held
   * there while hook B runs to completion, then A is released. A preload
   * pauses A right after its claim rename; no production test hook exists.
   * Returns A's stderr and B's recorded fire reason.
   */
  async function interleaved(): Promise<{ a: string; b: string }> {
    const signal = path.join(root, `claimed-${nextId}-${Date.now()}`);
    const release = signal + ".release";
    const pause = path.join(root, `pause-${Date.now()}.mjs`);
    fs.writeFileSync(pause, `import fs from 'node:fs';
const rename = fs.renameSync;
fs.renameSync = function (from, to, ...rest) {
  const result = Reflect.apply(rename, this, [from, to, ...rest]);
  if (/code-checkpoints[\\\\/][a-f0-9]{64}\\.json$/.test(String(from)) && String(to).includes('.claim.')) {
    fs.writeFileSync(${JSON.stringify(signal)}, '');
    const deadline = Date.now() + 4000;
    while (!fs.existsSync(${JSON.stringify(release)}) && Date.now() < deadline) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
  }
  return result;
};
`);
    const observation = beginHookSpawn("generated checkpoint", 8000, path.join(root, ".deeppairing/hooks-state.json"));
    const receipt = prepareCheckpointReceiptObserver(observation.statePath, { epochMs: fixtureEpoch });
    const child = spawn(process.execPath, ["--import", pathToFileURL(receipt.preloadPath).href, "--import", pathToFileURL(pause).href,
      path.join(root, ".deeppairing/hooks/checkpoint.mjs")], { cwd: root, env: env(), stdio: ["pipe", "pipe", "pipe"], timeout: 8000 });
    const observed = observeHookChild(child, observation);
    child.stdin!.end(event("src/a.ts"));
    for (let waited = 0; !fs.existsSync(signal); waited += 10) {
      if (waited > 4000) throw new Error("hook A never claimed the receipt");
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    hook(); // B runs to completion while A holds the claim
    const b = lastReason();
    fs.writeFileSync(release, "");
    const a = await observed;
    expect(a.status, a.diagnostic).toBe(0);
    return { a: a.stderr, b };
  }
  it("interleaved claim: a valid receipt gives one covered edit and one reminder, then quiet", async () => {
    present();
    const { a, b } = await interleaved();
    expect(a).toBe("");
    expect(b).toBe("nag: Edit on src/a.ts");
    hook().toBe("");
    expect(lastReason()).toBe("quiet: already reminded about src/a.ts");
  });
  it("interleaved claim: an expired receipt gives exactly one reminder, then quiet", async () => {
    present();
    expire();
    const { a, b } = await interleaved();
    // B (no receipt left) creates the reminder record; A, released with an
    // expired claim, takes the same exclusive decision and stays quiet.
    expect(b).toBe("nag: Edit on src/a.ts");
    expect(a).toBe("");
    hook().toBe("");
    expect(lastReason()).toBe("quiet: already reminded about src/a.ts");
  });

  it("concurrent uncovered edits with no receipt remind exactly once", async () => {
    const run = async () => {
      const observation = beginHookSpawn("generated checkpoint", 5000, path.join(root, ".deeppairing/hooks-state.json"));
      const receipt = prepareCheckpointReceiptObserver(observation.statePath, { epochMs: fixtureEpoch });
      const child = spawn(process.execPath, ["--import", pathToFileURL(receipt.preloadPath).href, path.join(root, ".deeppairing/hooks/checkpoint.mjs")], {
        cwd: root, env: env(), stdio: ["pipe", "pipe", "pipe"], timeout: 5000,
      });
      const observed = observeHookChild(child, observation);
      child.stdin!.end(event("src/a.ts"));
      const result = await observed;
      expect(result.error, result.diagnostic).toBeUndefined();
      expect(result.status, result.diagnostic).toBe(0);
      return result;
    };
    expect(fs.existsSync(marker())).toBe(false); // no receipt race can mask this
    const results = await Promise.all(Array.from({ length: 6 }, run));
    const diagnostic = results.map(result => result.diagnostic).join("\n");
    expect(results.filter(result => result.stderr.includes("present_changeset")), diagnostic).toHaveLength(1);
    expect(results.filter(result => result.stderr === ""), diagnostic).toHaveLength(5);
    const state = JSON.parse(fs.readFileSync(path.join(root, ".deeppairing/hooks-state.json"), "utf8"));
    const reasons: string[] = state.fires.slice(-6).map((fire: { reason: string }) => fire.reason);
    expect(reasons.filter(reason => reason.startsWith("nag: ")), diagnostic).toHaveLength(1);
    expect(reasons.filter(reason => reason === "quiet: already reminded about src/a.ts"), diagnostic).toHaveLength(5);
  });

  it("reminds every time when a presentation stamp is unreadable", () => {
    present();
    expire();
    const stamp = path.join(root, ".deeppairing/sessions", deriveSessionId(root, "session-a").sessionId,
      "code-presentations", path.basename(marker()));
    expect(fs.existsSync(stamp)).toBe(true);
    fs.writeFileSync(stamp, "{bad");
    hook().toContain("present_changeset");
    hook().toContain("present_changeset");
    expect(lastReason()).toMatch(/reminder state unavailable/);
  });
});
