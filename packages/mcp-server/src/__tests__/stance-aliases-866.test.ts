/**
 * #866 slice 2 — human-confirmed aliases per stance.
 *
 * An alias is another name for a rejected approach that a HUMAN confirmed. It
 * widens what the gate catches, so:
 *  - it ASKS, never blocks (hook: ask even under strict-stop; present_*:
 *    admitted with an `alias` near-miss that skips every quick-approve);
 *  - it obeys the stance's own rules (phrase, or all words in one line or
 *    sentence; negation guard);
 *  - it is written only by the human doors (companion route, interactive
 *    `deeppairing stance alias`); MCP can only SUGGEST, and a suggestion is
 *    inert.
 * Real FileStore, real matcher, real hook core, real MCP server. No mocks.
 */
import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../mcp/server.js";
import { FileStore } from "../store/file-store.js";
import { withGlobalStore, type GlobalStoreFixture } from "./global-store-fixture.js";
import {
  cleanStanceAliases,
  findStanceAliasMatch,
  runPreflight,
  MAX_STANCE_ALIASES,
} from "../mcp/preflight-validator.js";
import { evaluatePreflightHook, preflightHookOutput, resolvePreflightMode } from "../cli/preflight-hook-core.js";
import { hasNegatedStanceMatch, formatPreflightTraceSummary } from "../mcp/tool-helpers.js";
import { ambiguousStanceIdMessage, stanceIdOf, stanceRevisionOf, validateStanceAlias, validateStanceAliasEdit, listProjectStances } from "../store/stance-add.js";
import { runStanceAliasCommand, type StanceAliasIo } from "../cli/stance-add.js";
import { createRoutesTestContext, destroyRoutesTestContext } from "../http/__tests__/routes.harness.js";
import { createHttpRoutes } from "../http/routes.js";
import type { RejectedApproach } from "../store/store-interface.js";

const PW: RejectedApproach = {
  description: "plaintext password storage",
  concept: "plaintext password storage",
  reason: "hash with argon2id",
  aliases: ["store raw passwords", "md5 password"],
};

const fixtures: GlobalStoreFixture[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) f.dispose();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function project(prefix = "dp-866a-"): { fx: GlobalStoreFixture; root: string; store: FileStore } {
  const fx = withGlobalStore(prefix);
  fixtures.push(fx);
  const store = fx.track(new FileStore(fx.dir, "s866a"));
  return { fx, root: fx.dir, store };
}

function rawProject(rows: unknown[]): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dp-866a-raw-"));
  dirs.push(root);
  fs.mkdirSync(path.join(root, ".deeppairing"));
  fs.writeFileSync(path.join(root, ".deeppairing", "preferences.json"), JSON.stringify({ rejectedApproaches: rows }));
  return root;
}

function prefsRaw(root: string): string {
  return fs.readFileSync(path.join(root, ".deeppairing", "preferences.json"), "utf-8");
}

const present = (text: string, rows: RejectedApproach[]) =>
  runPreflight({ toolName: "present_plan", proposalStrings: [text], rejectedApproaches: rows, teamPreferences: [] });

function hook(root: string, text: string, mode: "ask" | "strict-stop" = "strict-stop") {
  const cfg = resolvePreflightMode(mode);
  const d = evaluatePreflightHook({
    toolName: "Edit",
    toolInput: { file_path: path.join(root, "src/f.ts"), old_string: "x", new_string: text },
    projectRoot: root,
    mode: cfg.mode,
    env: { DEEPPAIRING_GUARDRAIL_BACKSTOP: "off" },
  });
  return { d, out: d.fire ? preflightHookOutput(d, cfg) : null };
}

describe("#866 slice 2 — alias matching (matcher)", () => {
  it("matches an alias as a phrase, or all its words in ONE line or sentence", () => {
    expect(findStanceAliasMatch(["We store raw passwords in the users table"], [PW], { negationGuard: true })).toMatchObject({ alias: "store raw passwords", via: "surface" });
    expect(findStanceAliasMatch(["Passwords are stored raw for now"], [PW], { negationGuard: true })).toMatchObject({ alias: "store raw passwords", via: "concept" });
    // Locality: the words split across sentences don't count.
    expect(findStanceAliasMatch(["We store the session. Raw logs go to disk. Passwords are hashed."], [PW], { negationGuard: true })).toBeNull();
  });

  it("an alias in a removing or replacing context is negated; one without a cue is not", () => {
    const m = findStanceAliasMatch(["Replace the md5 password hashes with argon2id"], [PW], { negationGuard: true });
    expect(m?.negated?.cue).toBeTruthy();
    expect(findStanceAliasMatch(["Hash each md5 password again"], [PW], { negationGuard: true })?.negated).toBeUndefined();
  });

  it("has no reverse lane and no colon split: a short proposal inside an alias, or the text after a colon, is not a match", () => {
    const rows: RejectedApproach[] = [{ description: "shell execution with unsanitized input", aliases: ["shell: true", "child_process exec"] }];
    expect(findStanceAliasMatch(["exec"], rows)).toBeNull();
    expect(findStanceAliasMatch(["return true"], rows)).toBeNull();
    expect(findStanceAliasMatch(["spawn(cmd, { shell: true })"], rows)).toMatchObject({ alias: "shell: true" });
  });

  it("one alias never changes how another reads (review: own-cue text is the stance plus the MATCHED alias only)", () => {
    const rows: RejectedApproach[] = [{ description: "skip api validation", concept: "skip api validation", aliases: ["live endpoint checks", "remove offline validation"] }];
    const m = findStanceAliasMatch(["Remove live endpoint checks"], rows, { negationGuard: true });
    expect(m).toMatchObject({ alias: "live endpoint checks" });
    expect(m?.negated?.cue).toBe("remove");
    // So it asks nothing (a removal), on both paths.
    const r = present("Remove live endpoint checks", rows);
    expect(r.blocked).toBe(false);
    if (!r.blocked) expect(r.caution).toBeUndefined();
    // The matched alias's OWN cue still counts as the approach.
    expect(findStanceAliasMatch(["We remove offline validation for speed"], rows, { negationGuard: true })?.negated).toBeUndefined();
  });

  it("never reads a page rule-out's aliases, or suggestions", () => {
    expect(findStanceAliasMatch(["store raw passwords"], [{ ...PW, origin: "page_rule_out" }])).toBeNull();
    expect(findStanceAliasMatch(["store raw passwords"], [{ ...PW, aliases: undefined, suggestedAliases: ["store raw passwords"] }])).toBeNull();
  });

  it("cleanStanceAliases ignores junk entries instead of throwing", () => {
    expect(cleanStanceAliases([" store  raw passwords ", 42, null, "x", "STORE RAW PASSWORDS", "a".repeat(61)])).toEqual(["store raw passwords"]);
    expect(cleanStanceAliases("nope")).toEqual([]);
    expect(cleanStanceAliases(Array.from({ length: 30 }, (_, i) => `alias number ${i}`))).toHaveLength(MAX_STANCE_ALIASES);
  });
});

describe("#866 slice 2 — an alias asks, never blocks (present_* and hook parity)", () => {
  it("present_*: admitted with a caution and an `alias` near-miss that skips quick-approve", () => {
    const r = present("Store raw passwords so support can read them", [PW]);
    expect(r.blocked).toBe(false);
    if (r.blocked) return;
    expect(r.caution?.message).toMatch(/^REJECTED_APPROACH_ASK: /);
    expect(r.caution?.message).toContain('"store raw passwords"');
    expect(r.caution?.message).toContain('"plaintext password storage"');
    expect(r.caution?.match.alias).toBe("store raw passwords");
    const nm = r.trace.nearMisses.find((n) => n.alias);
    expect(nm).toMatchObject({ source: "session", concept: "plaintext password storage", alias: "store raw passwords" });
    expect(hasNegatedStanceMatch(r.trace)).toBe(true);
    expect(formatPreflightTraceSummary(r.trace)).toContain("Stance check (not a block)");
  });

  it("the stance's own words still hard-block, whatever the aliases say", () => {
    const r = present("Use plaintext password storage", [PW]);
    expect(r.blocked).toBe(true);
  });

  it("a negated alias asks nothing and skips nothing", () => {
    const r = present("Replace the md5 password column with argon2id hashes", [PW]);
    expect(r.blocked).toBe(false);
    if (r.blocked) return;
    expect(r.caution).toBeUndefined();
    expect(hasNegatedStanceMatch(r.trace)).toBe(false);
  });

  it("hook: an alias asks even under strict-stop, naming the stance and the alias; the same text asks on present_*", () => {
    const root = rawProject([PW]);
    for (const text of ["const sql = 'store raw passwords';", "// passwords are stored raw here"]) {
      const { d, out } = hook(root, text, "strict-stop");
      expect(d.fire).toBe(true);
      expect(d.askOnly).toBe(true);
      expect(out!.hookSpecificOutput.permissionDecision).toBe("ask");
      expect(out!.hookSpecificOutput.permissionDecisionReason).toContain("REJECTED_APPROACH_ASK");
      expect(out!.hookSpecificOutput.permissionDecisionReason).toContain("plaintext password storage");
      expect(present(text, [PW]).blocked).toBe(false);
      expect((present(text, [PW]) as { caution?: unknown }).caution).toBeTruthy();
    }
  });

  it("hook: suggested aliases are never read (inert), and junk alias values don't disable the stance", () => {
    const root = rawProject([{ description: "plaintext password storage", concept: "plaintext password storage", suggestedAliases: ["store raw passwords"], aliases: [7, "store raw passwords"] }]);
    expect(hook(root, "store raw passwords").d.askOnly).toBe(true);
    const suggestedOnly = rawProject([{ description: "plaintext password storage", concept: "plaintext password storage", suggestedAliases: ["store raw passwords"] }]);
    expect(hook(suggestedOnly, "store raw passwords").d.fire).toBe(false);
    expect(hook(suggestedOnly, "plaintext password storage").out!.hookSpecificOutput.permissionDecision).toBe("deny");
  });
});

describe("#866 slice 2 — store: lossless alias edits; suggestions stay inert", () => {
  it("updateStanceAliases changes only the matching row, keeps unknown fields, and moves a confirmed suggestion", () => {
    const root = rawProject([
      "legacy string stance",
      { description: "plaintext password storage", concept: "plaintext password storage", reason: "hash", suggestedAliases: ["store raw passwords", "md5 password"], futureField: { a: 1 } },
      { description: "other stance", concept: "other stance", futureField: 2 },
    ]);
    const store = FileStore.openPreferencesStore(root);
    try {
      const before = JSON.parse(prefsRaw(root)).rejectedApproaches;
      const id = stanceIdOf({ description: "plaintext password storage", concept: "plaintext password storage" });
      const r = store.updateStanceAliases(id, { add: ["store raw passwords"] });
      expect(r).toMatchObject({ status: "updated", aliases: ["store raw passwords"], suggestedAliases: ["md5 password"] });
      const after = JSON.parse(prefsRaw(root)).rejectedApproaches;
      expect(after[0]).toEqual(before[0]);
      expect(after[2]).toEqual(before[2]);
      expect(after[1]).toMatchObject({ futureField: { a: 1 }, aliases: ["store raw passwords"], suggestedAliases: ["md5 password"] });
      // Remove touches only aliases; dismiss only suggestions. Empty lists are dropped.
      expect(store.updateStanceAliases(id, { remove: ["md5 password"] }).status).toBe("unchanged");
      expect(store.updateStanceAliases(id, { remove: ["STORE RAW PASSWORDS"], dismiss: ["md5 password"] })).toMatchObject({ status: "updated", aliases: [], suggestedAliases: [] });
      expect(JSON.parse(prefsRaw(root)).rejectedApproaches[1]).not.toHaveProperty("aliases");
      expect(store.updateStanceAliases(id, { remove: ["nothing"] }).status).toBe("unchanged");
      expect(store.updateStanceAliases("st_0000000000", { add: ["x y z"] }).status).toBe("not_found");
      // A legacy string row can take an alias (it becomes an object).
      const legacyId = stanceIdOf({ description: "legacy string stance" });
      expect(store.updateStanceAliases(legacyId, { add: ["old way"] }).status).toBe("updated");
      expect(JSON.parse(prefsRaw(root)).rejectedApproaches[0]).toEqual({ description: "legacy string stance", aliases: ["old way"] });
    } finally {
      store.dispose();
    }
  });

  it("a stale confirmation never lands on a replacement: retire + re-record while it waits is refused, nothing written", () => {
    const { store, root } = project();
    store.addStance({ concept: "plaintext password storage", reason: "hash with argon2id", addedVia: "cli", requestedBy: "user", maxRows: 200, suggestedAliases: ["store raw passwords"] });
    const reviewed = store.getSessionMemory().rejectedApproaches[0]!;
    const id = stanceIdOf(reviewed);
    const revision = stanceRevisionOf(reviewed);
    // While the human's confirmation is open: the stance is retired and the
    // same concept re-recorded with a new reason (same id, different row).
    expect(store.retireStance(id).status).toBe("retired");
    store.addStance({ concept: "plaintext password storage", reason: "a different reason entirely", addedVia: "mcp", requestedBy: "user", maxRows: 200 });
    const before = prefsRaw(root);
    expect(store.updateStanceAliases(id, { add: ["store raw passwords"] }, { expectedRevision: revision })).toEqual({ status: "changed", id, reason: "revision" });
    expect(prefsRaw(root)).toBe(before);
    // Reviewed afresh, it applies.
    const fresh = stanceRevisionOf(store.getSessionMemory().rejectedApproaches[0]!);
    expect(store.updateStanceAliases(id, { add: ["store raw passwords"] }, { expectedRevision: fresh }).status).toBe("updated");
  });

  it("two tabs: a stale Dismiss never disables an alias another tab just confirmed, and a Confirm after a dismissal is stale", () => {
    const root = rawProject([{ description: "plaintext password storage", concept: "plaintext password storage", reason: "a", suggestedAliases: ["store raw passwords", "md5 password"] }]);
    const tabA = FileStore.openPreferencesStore(root);
    const tabB = FileStore.openPreferencesStore(root);
    try {
      const row = tabA.getSessionMemory().rejectedApproaches[0]!;
      const id = stanceIdOf(row);
      const revision = stanceRevisionOf(row); // both tabs reviewed this
      // A confirms X; B, still showing "Dismiss suggestion" for X, dismisses it.
      expect(tabA.updateStanceAliases(id, { confirm: ["store raw passwords"] }, { expectedRevision: revision }).status).toBe("updated");
      const afterConfirm = prefsRaw(root);
      expect(tabB.updateStanceAliases(id, { dismiss: ["store raw passwords"] }, { expectedRevision: revision }))
        .toEqual({ status: "changed", id, reason: "membership", names: ["store raw passwords"] });
      expect(prefsRaw(root)).toBe(afterConfirm);
      expect(JSON.parse(prefsRaw(root)).rejectedApproaches[0].aliases).toEqual(["store raw passwords"]);
      // A dismisses Y; B, still showing "Confirm" for Y, confirms it: stale, nothing written.
      expect(tabA.updateStanceAliases(id, { dismiss: ["md5 password"] }, { expectedRevision: revision }).status).toBe("updated");
      const afterDismiss = prefsRaw(root);
      expect(tabB.updateStanceAliases(id, { confirm: ["md5 password"] }, { expectedRevision: revision }))
        .toEqual({ status: "changed", id, reason: "membership", names: ["md5 password"] });
      expect(prefsRaw(root)).toBe(afterDismiss);
      // An unrelated add from the stale tab still lands (the revision ignores the lists).
      expect(tabB.updateStanceAliases(id, { add: ["clear text password"] }, { expectedRevision: revision }).status).toBe("updated");
      expect(JSON.parse(prefsRaw(root)).rejectedApproaches[0].aliases).toEqual(["store raw passwords", "clear text password"]);
      // A confirm another tab already made is idempotent, not stale.
      expect(tabB.updateStanceAliases(id, { confirm: ["store raw passwords"] }, { expectedRevision: revision }).status).toBe("unchanged");
    } finally { tabA.dispose(); tabB.dispose(); }
  });

  it("an ambiguous duplicate is refused, and two adds racing for the last slot: one lands, the other is refused under the lock", () => {
    const dup = rawProject([
      { description: "plaintext password storage", concept: "plaintext password storage", reason: "a" },
      { description: "plaintext password storage", concept: "plaintext password storage", reason: "b" },
    ]);
    const d = FileStore.openPreferencesStore(dup);
    try {
      const id = stanceIdOf({ description: "plaintext password storage", concept: "plaintext password storage" });
      const before = prefsRaw(dup);
      expect(d.updateStanceAliases(id, { add: ["store raw passwords"] })).toEqual({ status: "ambiguous", id, count: 2 });
      expect(prefsRaw(dup)).toBe(before);
      // The refusal never suggests a single-row action retire can't perform.
      const msg = ambiguousStanceIdMessage(id, 2);
      expect(msg).toMatch(/^No change was made/);
      expect(msg).toContain("removes all 2 of them");
      expect(msg).not.toMatch(/duplicate first/);
    } finally { d.dispose(); }

    const eleven = Array.from({ length: MAX_STANCE_ALIASES - 1 }, (_, i) => `alias number ${i}`);
    const root = rawProject([{ description: "plaintext password storage", concept: "plaintext password storage", reason: "a", aliases: eleven }]);
    // Two reviewers (two store handles, as two daemons/CLIs would hold), both
    // reviewed the same row with one slot left.
    const a = FileStore.openPreferencesStore(root);
    const b = FileStore.openPreferencesStore(root);
    try {
      const row = a.getSessionMemory().rejectedApproaches[0]!;
      const id = stanceIdOf(row);
      const revision = stanceRevisionOf(row);
      const results = [
        a.updateStanceAliases(id, { add: ["store raw passwords"] }, { expectedRevision: revision }),
        b.updateStanceAliases(id, { add: ["md5 password"] }, { expectedRevision: revision }),
      ];
      expect(results.map((r) => r.status)).toEqual(["updated", "too_many"]);
      const stored = JSON.parse(prefsRaw(root)).rejectedApproaches[0].aliases;
      expect(stored).toHaveLength(MAX_STANCE_ALIASES);
      expect(stored).toContain("store raw passwords");
      expect(stored).not.toContain("md5 password");
      // Removing still works at the cap.
      expect(b.updateStanceAliases(id, { remove: ["alias number 0"] }, { expectedRevision: revision }).status).toBe("updated");
    } finally { a.dispose(); b.dispose(); }
  });

  it("another write (a new rejection) keeps aliases and suggestions", () => {
    const { store, root } = project();
    store.recordRejectedApproach({ description: "plaintext password storage", concept: "plaintext password storage" });
    const id = stanceIdOf(store.getSessionMemory().rejectedApproaches[0]!);
    store.updateStanceAliases(id, { add: ["store raw passwords"] });
    store.recordRejectedApproach({ description: "redis for caching", concept: "redis for caching" });
    const row = JSON.parse(prefsRaw(root)).rejectedApproaches.find((r: { description: string }) => r.description === "plaintext password storage");
    expect(row.aliases).toEqual(["store raw passwords"]);
  });

  it("validateStanceAlias: bounds, hidden characters, secrets, recovery paths; short command spellings are fine", () => {
    expect(validateStanceAlias("sh -c")).toEqual({ ok: true, alias: "sh -c" });
    expect(validateStanceAlias("  curl   -k ")).toEqual({ ok: true, alias: "curl -k" });
    expect(validateStanceAlias("ab").ok).toBe(false);
    expect(validateStanceAlias("a".repeat(61)).ok).toBe(false);
    expect(validateStanceAlias("raw​passwords").ok).toBe(false);
    expect(validateStanceAlias("AKIAIOSFODNN7EXAMPLE").ok).toBe(false);
    expect(validateStanceAlias("stance retire").ok).toBe(false);
    expect(validateStanceAlias(5).ok).toBe(false);
    const many = Array.from({ length: MAX_STANCE_ALIASES }, (_, i) => `alias number ${i}`);
    expect(validateStanceAliasEdit(many, ["one more alias"]).ok).toBe(false);
    expect(validateStanceAliasEdit(many, ["one more alias"], ["alias number 0"]).ok).toBe(true);
  });
});

async function mcpOver(store: FileStore) {
  const { server } = createMcpServer(store, () => {}, 4000);
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: "t866", version: "1" });
  await client.connect(ct);
  return client;
}

describe("#866 slice 2 — MCP can only suggest", () => {
  it("record_stance stores suggestedAliases inert, never as aliases; the gate ignores them", async () => {
    const { store, root } = project();
    const client = await mcpOver(store);
    const r = await client.callTool({
      name: "record_stance",
      arguments: { text: "plaintext password storage -- hash with argon2id", requestedBy: "user", suggestedAliases: ["store raw passwords", "x", 3] },
    });
    const text = (r.content as Array<{ text?: string }>).map((b) => b.text ?? "").join("");
    expect(r.isError).toBeFalsy();
    expect(text).toContain('Suggested aliases waiting for the human to review: "store raw passwords"');
    expect(text).toMatch(/2 suggested aliases were not saved/);
    const row = JSON.parse(prefsRaw(root)).rejectedApproaches[0];
    expect(row.suggestedAliases).toEqual(["store raw passwords"]);
    expect(row).not.toHaveProperty("aliases");
    expect(present("store raw passwords", store.getSessionMemory().rejectedApproaches).blocked).toBe(false);
    expect((present("store raw passwords", store.getSessionMemory().rejectedApproaches) as { caution?: unknown }).caution).toBeUndefined();

    // A repeat on the existing stance merges suggestions without rewriting it.
    await client.callTool({ name: "record_stance", arguments: { text: "plaintext password storage -- another reason", requestedBy: "user", suggestedAliases: ["md5 password"] } });
    const again = JSON.parse(prefsRaw(root)).rejectedApproaches;
    expect(again).toHaveLength(1);
    expect(again[0]).toMatchObject({ reason: "hash with argon2id", suggestedAliases: ["store raw passwords", "md5 password"] });
    expect(again[0]).not.toHaveProperty("aliases");
    await client.close();
  });

  it("no MCP tool takes an `aliases` argument, and none confirms one", async () => {
    const { store } = project();
    const client = await mcpOver(store);
    const { tools } = await client.listTools();
    for (const t of tools) {
      const props = Object.keys((t.inputSchema as { properties?: Record<string, unknown> }).properties ?? {});
      expect(props, t.name).not.toContain("aliases");
    }
    expect(tools.map((t) => t.name).filter((n) => /alias/i.test(n))).toEqual([]);
    // Even an `aliases` field smuggled into record_stance is not stored as aliases.
    await client.callTool({ name: "record_stance", arguments: { text: "redis for caching -- costs", requestedBy: "user", aliases: ["memcached"] } });
    const rows = store.getSessionMemory().rejectedApproaches;
    expect(rows.find((r) => r.description === "redis for caching")?.aliases).toBeUndefined();
    await client.close();
  });
});

function aliasIo(root: string, fx: GlobalStoreFixture, over: Partial<StanceAliasIo> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const prompts: string[] = [];
  const io: StanceAliasIo = {
    projectRoot: root,
    env: {},
    stdinIsTTY: true,
    stdoutIsTTY: true,
    write: (t) => { out.push(t); },
    writeErr: (t) => { err.push(t); },
    readLine: async (p) => { prompts.push(p); return "alias"; },
    openStore: async (r) => fx.track(FileStore.openPreferencesStore(r)),
    homeDir: path.join(os.tmpdir(), "dp-866a-no-such-home"),
    ...over,
  };
  return { io, out, err, prompts };
}

describe("#866 slice 2 — `deeppairing stance alias` (human terminal door)", () => {
  it("adds and removes with a typed confirmation; the alias text may start with '-'", async () => {
    const { fx, root, store } = project();
    store.recordRejectedApproach({ description: "disabling tls certificate verification", concept: "disabling tls certificate verification" });
    const id = stanceIdOf(store.getSessionMemory().rejectedApproaches[0]!);
    const a = aliasIo(root, fx);
    expect(await runStanceAliasCommand([id, "add", "curl", "-k"], a.io)).toBe(0);
    expect(a.prompts).toEqual(["  Type alias to confirm: "]);
    expect(a.out.join("")).toContain('Add:      "curl -k"');
    expect((await listProjectStances(store)).find((s) => s.id === id)?.aliases).toEqual(["curl -k"]);
    const b = aliasIo(root, fx);
    expect(await runStanceAliasCommand([id, "remove", "curl -k"], b.io)).toBe(0);
    expect((await listProjectStances(store)).find((s) => s.id === id)?.aliases).toBeUndefined();
  });

  it("the confirmation copy matches the Ledger: an edit prompts, a proposal gets a note, auto-approval applies; dismissing a suggestion changes no checks", async () => {
    const { fx, root, store } = project();
    store.addStance({ concept: "plaintext password storage", reason: "hash with argon2id", addedVia: "mcp", requestedBy: "user", maxRows: 200, suggestedAliases: ["store raw passwords", "md5 password"] });
    const id = stanceIdOf(store.getSessionMemory().rejectedApproaches[0]!);
    const flat = (o: string[]) => o.join("").replace(/\s+/g, " ");
    const add = aliasIo(root, fx);
    expect(await runStanceAliasCommand([id, "add", "store raw passwords"], add.io)).toBe(0);
    const addText = flat(add.out);
    expect(addText).toContain("An alias never refuses.");
    expect(addText).toContain("prompts you in Claude Code; a matching proposal gets a note naming this stance");
    expect(addText).toContain("auto-approval settings still apply");
    expect(addText).not.toMatch(/will ASK you|no longer ask/);
    const dismiss = aliasIo(root, fx);
    expect(await runStanceAliasCommand([id, "remove", "md5 password"], dismiss.io)).toBe(0);
    expect(flat(dismiss.out)).toContain("Dismiss suggestion");
    expect(flat(dismiss.out)).toContain("This suggestion was never active: dismissing it changes no checks.");
    expect(flat(dismiss.out)).not.toMatch(/no longer prompt/);
    const remove = aliasIo(root, fx);
    expect(await runStanceAliasCommand([id, "remove", "store raw passwords"], remove.io)).toBe(0);
    expect(flat(remove.out)).toContain("will no longer prompt you or get a note");
    expect(flat(remove.out)).not.toMatch(/never active/);
  });

  it("confirming a suggestion is a `confirm`: dismissed elsewhere while the prompt waits, it is refused, not reactivated", async () => {
    const { fx, root, store } = project();
    store.addStance({ concept: "plaintext password storage", reason: "hash with argon2id", addedVia: "mcp", requestedBy: "user", maxRows: 200, suggestedAliases: ["store raw passwords"] });
    const row = store.getSessionMemory().rejectedApproaches[0]!;
    const id = stanceIdOf(row);
    // While the terminal waits for "alias", the companion dismisses the suggestion.
    const a = aliasIo(root, fx, {
      readLine: async () => {
        const other = FileStore.openPreferencesStore(root);
        try {
          expect(other.updateStanceAliases(id, { dismiss: ["store raw passwords"] }, { expectedRevision: stanceRevisionOf(row) }).status).toBe("updated");
        } finally { other.dispose(); }
        return "alias";
      },
    });
    expect(await runStanceAliasCommand([id, "add", "Store Raw Passwords"], a.io)).toBe(1);
    expect(a.out.join("")).toContain('Confirm suggestion:      "store raw passwords"');
    expect(a.err.join("")).toMatch(/changed while waiting/);
    const after = JSON.parse(prefsRaw(root)).rejectedApproaches[0];
    expect(after).not.toHaveProperty("aliases");
    expect(after).not.toHaveProperty("suggestedAliases");
    // A genuinely new name is still a plain add.
    const b = aliasIo(root, fx);
    expect(await runStanceAliasCommand([id, "add", "md5 password"], b.io)).toBe(0);
    expect(b.out.join("")).toContain('Add:      "md5 password"');
  });

  it("refuses inside Claude Code, in CI, without a TTY, with a flag for the id/verb, or unconfirmed — and writes nothing", async () => {
    const { fx, root, store } = project();
    store.recordRejectedApproach({ description: "plaintext password storage", concept: "plaintext password storage" });
    const id = stanceIdOf(store.getSessionMemory().rejectedApproaches[0]!);
    const before = prefsRaw(root);
    const cases: Array<[string[], Partial<StanceAliasIo>, RegExp]> = [
      [[id, "add", "store raw passwords"], { env: { CLAUDECODE: "1" } }, /refuses to run inside Claude Code/],
      [[id, "add", "store raw passwords"], { env: { CI: "true" } }, /refuses to run in CI/],
      [[id, "add", "store raw passwords"], { stdinIsTTY: false }, /needs an interactive terminal/],
      [[id, "add", "store raw passwords"], { stdoutIsTTY: false }, /needs an interactive terminal/],
      [["--yes", "add", "store raw passwords"], {}, /takes no flags/],
      [[id, "add", "store raw passwords"], { readLine: async () => "yes" }, /Not confirmed/],
      [[id, "add", "ab"], {}, /too short/],
      [["st_0000000000", "add", "store raw passwords"], {}, /No stance with id/],
      [[id, "remove", "never added"], {}, /not an alias or suggestion/],
    ];
    for (const [args, over, re] of cases) {
      const x = aliasIo(root, fx, over);
      expect(await runStanceAliasCommand(args, x.io), args.join(" ")).toBe(1);
      expect(x.err.join(""), args.join(" ")).toMatch(re);
    }
    expect(prefsRaw(root)).toBe(before);
  });
});

describe("#866 slice 2 — companion routes", () => {
  it("a missing bound store is the usual missing-session error, never an empty list", async () => {
    const app = createHttpRoutes(() => undefined as never, undefined, () => {});
    const res = await app.request("/api/stances");
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "no_active_session" });
  });

  it("GET /api/stances lists aliases and suggestions; POST /api/stances/:id/aliases confirms and validates", async () => {
    const ctx = createRoutesTestContext();
    try {
      ctx.store.recordRejectedApproach({ description: "plaintext password storage", concept: "plaintext password storage" });
      const id = stanceIdOf(ctx.store.getSessionMemory().rejectedApproaches[0]!);
      const revision = stanceRevisionOf(ctx.store.getSessionMemory().rejectedApproaches[0]!);
      const post = (body: Record<string, unknown>, sid = id, withRevision = true) => ctx.app.request(`/api/stances/${sid}/aliases`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(withRevision ? { revision, ...body } : body),
      });
      expect((await post({ add: ["store raw passwords"] }, id, false)).status).toBe(400);
      const ok = await post({ add: ["store raw passwords"] });
      expect(ok.status).toBe(200);
      expect(await ok.json()).toMatchObject({ status: "updated", aliases: ["store raw passwords"] });
      const list = await (await ctx.app.request("/api/stances")).json();
      expect(list.stances[0]).toMatchObject({ id, revision, aliases: ["store raw passwords"] });
      // A Dismiss of a name now confirmed is a stale 409 and leaves the alias active.
      const staleDismiss = await post({ dismiss: ["store raw passwords"] });
      expect(staleDismiss.status).toBe(409);
      expect((await staleDismiss.json()).error).toMatch(/^No change was made/);
      expect(ctx.store.getSessionMemory().rejectedApproaches[0]!.aliases).toEqual(["store raw passwords"]);
      // A stale revision is a 409 and writes nothing.
      expect((await post({ add: ["md5 password"], revision: "rv_stale" })).status).toBe(409);
      expect(ctx.store.getSessionMemory().rejectedApproaches[0]!.aliases).toEqual(["store raw passwords"]);
      expect((await post({ add: ["ab"] })).status).toBe(400);
      expect((await post({ add: ["stance retire"] })).status).toBe(400);
      expect((await post({})).status).toBe(400);
      expect((await post({ add: ["store raw passwords"] }, "st_0000000000")).status).toBe(404);
      // The gate now asks on the alias.
      expect((present("store raw passwords", ctx.store.getSessionMemory().rejectedApproaches) as { caution?: unknown }).caution).toBeTruthy();
    } finally {
      destroyRoutesTestContext();
    }
  });
});
