/**
 * #866 slice 2 (remaining piece) — capture human-confirmed aliases at the
 * moment of rejection: the companion's reject step ("Other names for this?",
 * carried as `aliases` on POST /api/artifacts/:id/status) and
 * `deeppairing stance add … --also "<alias>"`. Both reuse the aliases route's
 * validation; an alias still only ASKS. Fakes, not mocks: a real FileStore in
 * a temp project behind the real routes / CLI runner.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import { FileStore } from "../store/file-store.js";
import { withGlobalStore, type GlobalStoreFixture } from "./global-store-fixture.js";
import { createRoutesTestContext, destroyRoutesTestContext, withHash, type RoutesTestContext } from "../http/__tests__/routes.harness.js";
import { createHttpRoutes } from "../http/routes.js";
import { stanceIdOf } from "../store/stance-add.js";
import { MAX_STANCE_ALIASES, runPreflight } from "../mcp/preflight-validator.js";
import { extractAlsoFlags, runStanceAddCommand, type StanceAddIo } from "../cli/stance-add.js";
import { STANCE_ALLOW_ASK_SCRIPT } from "../hooks/stance-allow-ask.js";
import type { RejectedApproach } from "../store/store-interface.js";

const present = (text: string, rows: RejectedApproach[]) =>
  runPreflight({ toolName: "present_plan", proposalStrings: [text], rejectedApproaches: rows, teamPreferences: [] });

const caution = (text: string, rows: RejectedApproach[]) => {
  const r = present(text, rows);
  return r.blocked ? "blocked" : (r.caution?.message ?? null);
};

const TITLE = "Keep config in a global mutable object";

describe("#866 slice 2 — other names at the companion's reject step", () => {
  let ctx: RoutesTestContext;
  afterEach(() => destroyRoutesTestContext());

  function setup(id = "art_cfg") {
    ctx = createRoutesTestContext();
    ctx.store.createArtifact({ id, type: "plan", title: TITLE, content: { steps: [] } } as never);
    return id;
  }
  const reject = (id: string, body: Record<string, unknown>) =>
    ctx.app.request(`/api/artifacts/${id}/status`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: "rejected", feedback: "keep config explicit", concept: "global mutable state for config", ...body }),
    });
  const rows = () => ctx.store.getSessionMemory().rejectedApproaches;

  it("names typed at reject show up in GET /api/stances and make a later matching proposal ASK (never block)", async () => {
    const id = setup();
    // Before: the other name passes silently.
    const res = await reject(id, { aliases: ["config singleton", "  shared settings object  "] });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ status: "updated", aliases: ["config singleton", "shared settings object"] });
    expect(body).not.toHaveProperty("aliasesNotSaved");
    expect(ctx.store.getArtifacts().find((a) => a.id === id)?.status).toBe("rejected");

    const list = await (await ctx.app.request("/api/stances")).json();
    expect(list.stances).toHaveLength(1);
    expect(list.stances[0]).toMatchObject({ concept: "global mutable state for config", aliases: ["config singleton", "shared settings object"] });
    expect(list.stances[0].suggestedAliases).toBeUndefined();

    const msg = caution("Add a config singleton the handlers read from", rows());
    expect(msg).toMatch(/^REJECTED_APPROACH_ASK: /);
    expect(msg).toContain('"config singleton"');
    // The stance's own words still hard-block, as before.
    expect(present("Use global mutable state for config", rows()).blocked).toBe(true);
  });

  it("an empty field changes nothing: no aliases key, [] and blank entries all leave the stance alias-free", async () => {
    for (const extra of [{}, { aliases: [] }, { aliases: ["", "   "] }]) {
      const id = setup();
      const res = await reject(id, extra);
      expect(res.status, JSON.stringify(extra)).toBe(200);
      const body = await res.json();
      expect(body).toEqual({ status: "updated", artifactId: id });
      expect(rows()).toHaveLength(1);
      expect(rows()[0]!.aliases).toBeUndefined();
      expect(caution("Add a config singleton the handlers read from", rows())).toBeNull();
      destroyRoutesTestContext();
    }
  });

  it("invalid names refuse the whole reject, exactly like the aliases route, and record nothing", async () => {
    const id = setup();
    const cases: Array<[unknown[], RegExp]> = [
      [["ab"], /too short/],
      [["x".repeat(61)], /at most 60/],
      [["stance retire"], /recovery path/],
      [["config​singleton"], /control or invisible/],
      [Array.from({ length: MAX_STANCE_ALIASES + 1 }, (_, i) => `config name number ${i}`), /at most 12 aliases \(this would make 13\)/],
    ];
    for (const [aliases, re] of cases) {
      const res = await reject(id, { aliases });
      expect(res.status, `${String(aliases[0])} ${aliases.length}`).toBe(400);
      expect((await res.json()).error, String(aliases[0])).toMatch(re);
    }
    expect(rows()).toHaveLength(0);
    expect(ctx.store.getArtifacts().find((a) => a.id === id)?.status).not.toBe("rejected");
    // Non-strings are a schema error.
    expect((await reject(id, { aliases: [3] })).status).toBe(400);
  });

  it("duplicates are cleaned like the aliases route: case-insensitive, one copy kept; 12 distinct names after dedupe is within the cap", async () => {
    const id = setup();
    const twelve = Array.from({ length: MAX_STANCE_ALIASES }, (_, i) => `config name number ${i}`);
    const res = await reject(id, { aliases: ["Config Singleton", "config singleton", "config   singleton", ...twelve.slice(1)] });
    expect(res.status).toBe(200);
    expect(rows()[0]!.aliases).toEqual(["Config Singleton", ...twelve.slice(1)]);
  });

  it("the cap counts names the stance already has: a re-reject that would pass 12 is refused and changes nothing", async () => {
    const id = setup();
    const eleven = Array.from({ length: 11 }, (_, i) => `config name number ${i}`);
    expect((await reject(id, { aliases: eleven })).status).toBe(200);
    const before = JSON.stringify(rows());
    // The same artifact title lands on the same stance row.
    const id2 = "art_cfg2";
    ctx.store.createArtifact({ id: id2, type: "plan", title: TITLE, content: { steps: [] } } as never);
    const res = await reject(id2, { aliases: ["config singleton", "shared settings object"] });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/this would make 13/);
    expect(JSON.stringify(rows())).toBe(before);
  });

  it("names on a non-reject are refused; a reject that records no stance (debrief) can't take them", async () => {
    const id = setup();
    const approve = await ctx.app.request(`/api/artifacts/${id}/status`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: "approved", aliases: ["config singleton"] }),
    });
    expect(approve.status).toBe(400);
    ctx.store.createArtifact({ id: "art_debrief", type: "debrief", title: "What I did", content: {} } as never);
    const res = await reject("art_debrief", { aliases: ["config singleton"] });
    expect(res.status).toBe(400);
    expect(rows()).toHaveLength(0);
  });

  it("an agent path can't write them: the Bash ask hook asks on a curl to the status route naming aliases", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dp-866b-hook-"));
    try {
      const script = path.join(dir, "h.sh");
      fs.writeFileSync(script, STANCE_ALLOW_ASK_SCRIPT);
      const gitSh = process.env.CLAUDE_CODE_GIT_BASH_PATH
        || [
          path.join(process.env.ProgramFiles ?? "C:\\Program Files", "Git", "bin", "sh.exe"),
          path.join(process.env.ProgramFiles ?? "C:\\Program Files", "Git", "bin", "bash.exe"),
        ].find((p) => fs.existsSync(p))
        || "sh";
      const shBin = process.platform === "win32" ? gitSh : "sh";
      const shScript = process.platform === "win32" ? script.replaceAll("\\", "/") : script;
      const run = (command: string) => execFileSync(shBin, [shScript], { input: JSON.stringify({ tool_name: "Bash", tool_input: { command } }), encoding: "utf8" });
      expect(run(`curl -X POST localhost:3900/api/artifacts/art_1/status -d '{"status":"rejected","aliases":["x y z"]}'`)).toContain('"ask"');
      expect(run("deeppairing stance add 'a b c' -- 'why' --also 'd e f'")).toContain('"ask"');
      // Quiet on the ordinary cases.
      expect(run(`curl -X POST localhost:3900/api/artifacts/art_1/status -d '{"status":"rejected"}'`)).toBe("");
      expect(run("deeppairing stance add 'a b c' -- 'why'")).toBe("");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// CLI — `deeppairing stance add … --also "<alias>"`
// ---------------------------------------------------------------------------

const fixtures: GlobalStoreFixture[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) f.dispose();
});

function addIo(over: Partial<StanceAddIo> = {}) {
  const fx = withGlobalStore("dp-866b-");
  fixtures.push(fx);
  fs.mkdirSync(path.join(fx.dir, ".deeppairing"), { recursive: true });
  fs.writeFileSync(path.join(fx.dir, ".deeppairing", "preferences.json"), "{}");
  const out: string[] = [];
  const err: string[] = [];
  const prompts: string[] = [];
  const io: StanceAddIo = {
    projectRoot: fx.dir,
    env: {},
    stdinIsTTY: true,
    stdoutIsTTY: true,
    write: (t) => { out.push(t); },
    writeErr: (t) => { err.push(t); },
    readLine: async (p) => { prompts.push(p); return "alias"; },
    openStore: async (r) => fx.track(new FileStore(r, "s866b")),
    homeDir: path.join(os.tmpdir(), "dp-866b-no-such-home"),
    ...over,
  };
  const prefs = () => JSON.parse(fs.readFileSync(path.join(fx.dir, ".deeppairing", "preferences.json"), "utf8")) as { rejectedApproaches?: RejectedApproach[] };
  return { io, out, err, prompts, prefs, root: fx.dir };
}

describe("#866 slice 2 — `deeppairing stance add --also`", () => {
  it("extracts repeatable --also and --also= without touching the stance text", () => {
    expect(extractAlsoFlags(["a b", "--", "why", "--also", "x y z", "--also=p q r"])).toEqual({ rest: ["a b", "--", "why"], also: ["x y z", "p q r"], missing: false });
    expect(extractAlsoFlags(["a", "--", "b", "--also"]).missing).toBe(true);
  });

  it("records the stance with confirmed aliases after a typed confirmation; a later matching proposal asks", async () => {
    const x = addIo();
    const code = await runStanceAddCommand(
      ["global mutable state for config", "--", "keep config explicit", "--also", "config singleton", "--also", "Config Singleton", "--also=shared settings object"],
      x.io,
    );
    expect(x.err.join("")).toBe("");
    expect(code).toBe(0);
    expect(x.prompts).toEqual(["  Type alias to confirm: "]);
    expect(x.out.join("")).toContain('Also:     "config singleton", "shared settings object"');
    const row = x.prefs().rejectedApproaches![0]!;
    expect(row).toMatchObject({ concept: "global mutable state for config", aliases: ["config singleton", "shared settings object"] });
    expect(caution("Add a config singleton for the handlers", x.prefs().rejectedApproaches!)).toMatch(/^REJECTED_APPROACH_ASK: /);
  });

  it("without --also nothing changes: no prompt, no TTY needed, no aliases", async () => {
    const x = addIo({ stdinIsTTY: false, stdoutIsTTY: false, readLine: undefined });
    expect(await runStanceAddCommand(["global mutable state for config", "--", "keep config explicit"], x.io)).toBe(0);
    expect(x.prompts).toEqual([]);
    expect(x.prefs().rejectedApproaches![0]!.aliases).toBeUndefined();
  });

  it("uses the same guards as `stance alias add` and records NOTHING when refused, invalid or unconfirmed", async () => {
    const args = ["global mutable state for config", "--", "keep config explicit", "--also", "config singleton"];
    const cases: Array<[string[], Partial<StanceAddIo>, RegExp]> = [
      [args, { env: { CLAUDECODE: "1" } }, /refuses to run inside Claude Code/],
      [args, { env: { CI: "true" } }, /refuses to run in CI/],
      [args, { stdinIsTTY: false }, /needs an interactive terminal/],
      [args, { stdoutIsTTY: false }, /needs an interactive terminal/],
      [args, { readLine: undefined }, /needs an interactive terminal/],
      [args, { readLine: async () => "yes" }, /Not confirmed/],
      [[...args.slice(0, 3), "--also", "ab"], {}, /too short/],
      [[...args.slice(0, 3), "--also", "stance retire"], {}, /recovery path/],
      [[...args.slice(0, 3), ...Array.from({ length: 13 }, (_, i) => `--also=config name number ${i}`)], {}, /at most 12 aliases/],
      [[...args.slice(0, 3), "--also"], {}, /--also needs a name/],
    ];
    for (const [a, over, re] of cases) {
      const x = addIo(over);
      expect(await runStanceAddCommand(a, x.io), a.join(" ")).toBe(1);
      expect(x.err.join(""), a.join(" ")).toMatch(re);
      expect(x.prefs().rejectedApproaches, a.join(" ")).toBeUndefined();
    }
  });
});

// ---------------------------------------------------------------------------
// Round 2 review — the verdict is authoritative; aliases bind to the exact row.
// ---------------------------------------------------------------------------

/** A real FileStore seen through a Proxy whose `over` methods replace (or
 *  wrap) the real ones — a fake, not a mock: everything else is the store. */
function storeWith(store: FileStore, over: Record<string, (...args: any[]) => unknown>): FileStore {
  return new Proxy(store, {
    get(target, prop, receiver) {
      if (typeof prop === "string" && prop in over) return over[prop];
      const v = Reflect.get(target, prop, receiver);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

describe("#866 slice 2 review — the reject stays authoritative when its other names can't be saved", () => {
  function setupWith(over: (store: FileStore) => Record<string, (...args: any[]) => unknown>) {
    const fx = withGlobalStore("dp-866b-r2-");
    fixtures.push(fx);
    const store = fx.track(new FileStore(fx.dir, "s866r2"));
    store.createArtifact({ id: "art_cfg", type: "plan", title: TITLE, content: { steps: [] } } as never);
    const app = withHash(createHttpRoutes(storeWith(store, over(store)), fx.dir, () => {}), fx.dir);
    const reject = (aliases: string[]) => app.request("/api/artifacts/art_cfg/status", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: "rejected", feedback: "keep config explicit", concept: "global mutable state for config", aliases }),
    });
    return { store, reject };
  }

  it("a throw from the alias save is reported as aliasesNotSaved; the 200 and the rejection survive", async () => {
    const { store, reject } = setupWith(() => ({
      updateStanceAliases: () => { throw new Error("disk on fire"); },
    }));
    const res = await reject(["config singleton"]);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ status: "updated", artifactId: "art_cfg" });
    expect(body.aliasesNotSaved).toMatch(/reject was saved/);
    expect(store.getArtifacts().find((a) => a.id === "art_cfg")?.status).toBe("rejected");
    const row = store.getSessionMemory().rejectedApproaches[0]!;
    expect(row.concept).toBe("global mutable state for config");
    expect(row.aliases).toBeUndefined();
  });

  it("a recorder that returns no row: the verdict stands and the names are reported unsaved, with no guess by description", async () => {
    let readsAfterRecord = 0;
    let recorded = false;
    const { store, reject } = setupWith((real) => ({
      recordRejectedApproach: (p: Parameters<FileStore["recordRejectedApproach"]>[0]) => { real.recordRejectedApproach(p); recorded = true; },
      getSessionMemory: (...a: unknown[]) => { if (recorded) readsAfterRecord++; return real.getSessionMemory(...(a as [])); },
    }));
    const res = await reject(["config singleton"]);
    expect(res.status).toBe(200);
    expect((await res.json()).aliasesNotSaved).toMatch(/couldn't be identified/);
    expect(readsAfterRecord).toBe(0);
    expect(store.getArtifacts().find((a) => a.id === "art_cfg")?.status).toBe("rejected");
    expect(store.getSessionMemory().rejectedApproaches[0]!.aliases).toBeUndefined();
  });

  it("binds to the exact row recorded: retired and re-created with the same description in the gap, the replacement gets no aliases", async () => {
    const { store, reject } = setupWith((real) => ({
      forceFlush: () => {
        real.forceFlush();
        const row = real.getSessionMemory().rejectedApproaches.find((r) => r.description === TITLE)!;
        expect(real.retireStance(stanceIdOf(row)).status).toBe("retired");
        real.recordRejectedApproach({ description: TITLE, concept: row.concept, reason: "someone else's reason" });
      },
    }));
    const res = await reject(["config singleton"]);
    expect(res.status).toBe(200);
    expect((await res.json()).aliasesNotSaved).toMatch(/changed while the reject was saving/);
    const rows = store.getSessionMemory().rejectedApproaches;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ description: TITLE, reason: "someone else's reason" });
    expect(rows[0]!.aliases).toBeUndefined();
  });
});

describe("#866 slice 2 review — `stance add --also` checks the cap on the matched row, in the write", () => {
  const full = Array.from({ length: MAX_STANCE_ALIASES }, (_, i) => `config name number ${i}`);
  const args = ["global mutable state for config", "--", "keep config explicit", "--also", "config singleton"];

  it("an over-cap add on an existing row with no reason changes nothing (no reason fill)", async () => {
    const x = addIo();
    const file = path.join(x.root, ".deeppairing", "preferences.json");
    fs.writeFileSync(file, JSON.stringify({ rejectedApproaches: [{ description: "global mutable state for config", concept: "global mutable state for config", aliases: full }] }));
    const before = fs.readFileSync(file, "utf8");
    expect(await runStanceAddCommand(args, x.io)).toBe(1);
    expect(x.err.join("")).toMatch(/at most 12 aliases \(this would make 13\)/);
    expect(fs.readFileSync(file, "utf8")).toBe(before);
  });

  it("an over-cap add on a page rule-out row does not widen it", async () => {
    const x = addIo();
    const file = path.join(x.root, ".deeppairing", "preferences.json");
    fs.writeFileSync(file, JSON.stringify({ rejectedApproaches: [{ description: "global mutable state for config", reason: "page note", origin: "page_rule_out", aliases: full }] }));
    const before = fs.readFileSync(file, "utf8");
    expect(await runStanceAddCommand(args, x.io)).toBe(1);
    expect(x.err.join("")).toMatch(/this would make 13/);
    expect(fs.readFileSync(file, "utf8")).toBe(before);
  });

  it("within the cap, the reason fill and the aliases land together on the existing row", async () => {
    const x = addIo();
    const file = path.join(x.root, ".deeppairing", "preferences.json");
    fs.writeFileSync(file, JSON.stringify({ rejectedApproaches: [{ description: "global mutable state for config", concept: "global mutable state for config", aliases: full.slice(0, 11), suggestedAliases: ["config singleton"] }] }));
    expect(await runStanceAddCommand(args, x.io)).toBe(0);
    const row = x.prefs().rejectedApproaches![0]!;
    expect(row.reason).toBe("keep config explicit");
    expect(row.aliases).toEqual([...full.slice(0, 11), "config singleton"]);
    expect(row.suggestedAliases).toBeUndefined();
  });
});

describe("#866 slice 2 review round 3 — the reason is stored once, whatever the names do", () => {
  // The companion's sequences against the real routes: a reject carrying
  // names sends its reason ON the status request (no separate comment); a
  // reject without names posts the comment, then the status.
  let ctx: RoutesTestContext;
  afterEach(() => destroyRoutesTestContext());
  const REASON = "keep config explicit";
  const status = (aliases?: string[]) => ctx.app.request("/api/artifacts/art_cfg/status", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ status: "rejected", feedback: REASON, concept: "global mutable state for config", ...(aliases ? { aliases } : {}) }),
  });
  const stored = () => ctx.store.getCommentsForArtifact("art_cfg").filter((c) => c.content === REASON).length;
  function setup() {
    ctx = createRoutesTestContext();
    ctx.store.createArtifact({ id: "art_cfg", type: "plan", title: TITLE, content: { steps: [] } } as never);
  }

  it("a refused name stores no comment; the corrected retry stores exactly one", async () => {
    setup();
    expect((await status(["stance retire"])).status).toBe(400);
    expect(stored()).toBe(0);
    expect((await status(["config singleton"])).status).toBe(200);
    expect(stored()).toBe(1);
    expect(ctx.store.getSessionMemory().rejectedApproaches[0]!.aliases).toEqual(["config singleton"]);
  });

  it("a refused name, then the last name removed: the no-name path stores exactly one", async () => {
    setup();
    expect((await status(["stance retire"])).status).toBe(400);
    expect(stored()).toBe(0);
    const posted = await ctx.app.request("/api/comments", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ artifactId: "art_cfg", content: REASON, target: { artifactId: "art_cfg" } }),
    });
    expect(posted.status).toBe(200);
    expect((await status()).status).toBe(200);
    expect(stored()).toBe(1);
  });
});

describe("#866 slice 2 review round 4 — one writer for the reason across a delayed retry", () => {
  // The companion's sequence: the reason comment posts, the status half fails
  // before the verdict commits, the human waits past the 5s dedupe window and
  // retries with the same reason, naming the comment it already posted.
  let ctx: RoutesTestContext;
  afterEach(() => { vi.useRealTimers(); destroyRoutesTestContext(); });
  const REASON = "keep config explicit";

  async function postedThenDelayed(): Promise<string> {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-12T10:00:00.000Z"));
    ctx = createRoutesTestContext();
    ctx.store.createArtifact({ id: "art_cfg", type: "plan", title: TITLE, content: { steps: [] } } as never);
    const posted = await ctx.app.request("/api/comments", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ artifactId: "art_cfg", content: REASON, target: { artifactId: "art_cfg" } }),
    });
    expect(posted.status).toBe(200);
    const id = (await posted.json()).comment.id as string;
    // (The first status request failed before the verdict committed.)
    vi.setSystemTime(new Date("2026-12-12T10:00:30.000Z")); // well past the dedupe window
    return id;
  }
  const retry = (body: Record<string, unknown>) => ctx.app.request("/api/artifacts/art_cfg/status", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ status: "rejected", feedback: REASON, concept: "global mutable state for config", ...body }),
  });
  const humanComments = () => ctx.store.getCommentsForArtifact("art_cfg").filter((c) => c.author === "human");

  it("retry with an alias added: one saved comment, the reason in the ledger, the alias saved", async () => {
    const id = await postedThenDelayed();
    const res = await retry({ aliases: ["config singleton"], reasonCommentId: id });
    expect(res.status).toBe(200);
    expect(humanComments().map((c) => [c.id, c.content])).toEqual([[id, REASON]]);
    const row = ctx.store.getSessionMemory().rejectedApproaches[0]!;
    expect(row).toMatchObject({ reason: REASON, aliases: ["config singleton"] });
    expect(ctx.store.getArtifacts().find((a) => a.id === "art_cfg")?.status).toBe("rejected");
  });

  it("retry with nothing changed: one saved comment, the reason in the ledger", async () => {
    const id = await postedThenDelayed();
    expect((await retry({ reasonCommentId: id })).status).toBe(200);
    expect(humanComments().map((c) => [c.id, c.content])).toEqual([[id, REASON]]);
    expect(ctx.store.getSessionMemory().rejectedApproaches[0]!.reason).toBe(REASON);
  });

  it("a reference that doesn't match (unknown id, or different text) is ignored: the reason is still stored", async () => {
    const id = await postedThenDelayed();
    expect((await retry({ reasonCommentId: "cmt_nope" })).status).toBe(200);
    expect(humanComments().filter((c) => c.content === REASON)).toHaveLength(2);
    destroyRoutesTestContext();
    const id2 = await postedThenDelayed();
    expect(id2).not.toBe(id);
    const res = await ctx.app.request("/api/artifacts/art_cfg/status", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: "rejected", feedback: "a different reason", reasonCommentId: id2 }),
    });
    expect(res.status).toBe(200);
    expect(humanComments().map((c) => c.content).sort()).toEqual(["a different reason", REASON].sort());
  });
});
