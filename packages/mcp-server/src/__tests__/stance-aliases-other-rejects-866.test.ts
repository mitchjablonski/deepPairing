/**
 * #866 slice 2 — other names at the two remaining reject steps: the
 * per-option "Never suggest this" (POST …/options/:optionId/never-suggest)
 * and the fenced whole-card reject behind `deeppairing decide`
 * (POST /api/decisions/:id/reject, `--also`). Both reuse the companion
 * reject's checks (prevalidateRejectAliases) and its "saved / not saved"
 * outcome (saveRejectAliases): a bad name refuses before anything is
 * recorded; once recorded, the reject stands and a failed save is reported
 * as `aliasesNotSaved`. Fakes, not mocks: a real FileStore, the real routes,
 * the real MCP server and the real `decide` runner against StanceWorld.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { FileStore } from "../store/file-store.js";
import { createHttpRoutes } from "../http/routes.js";
import { withHash } from "../http/__tests__/routes.harness.js";
import { setupServerTest, makeCallTool } from "../mcp/__tests__/server-test-harness.js";
import { MAX_STANCE_ALIASES, runPreflight } from "../mcp/preflight-validator.js";
import { FAKE_PORT, StanceWorld } from "../daemon/__tests__/stance-exceptions.harness.js";
import { runDecideCommand, type DecideIo } from "../cli/decide.js";
import { stanceIdOf, stanceRevisionOf } from "../store/stance-add.js";
import type { RejectedApproach } from "../store/store-interface.js";

const ctx = setupServerTest();
const callTool = makeCallTool(ctx);

const OPTIONS = [
  { id: "a", title: "AWS Fargate", description: "managed container service", pros: ["mature"], cons: ["complex"], effort: "medium", risk: "low", recommendation: true, concept: { name: "managed container service" } },
  { id: "b", title: "Fly.io", description: "pay-per-request hosting on the edge", pros: ["cheap"], cons: ["less mature"], effort: "low", risk: "medium", recommendation: false, concept: { name: "pay-per-request hosting" } },
];

/** The real store behind a Proxy whose `over` methods replace the real ones. */
function storeWith(store: FileStore, over: Record<string, (...args: any[]) => unknown>): FileStore {
  return new Proxy(store, {
    get(target, prop, receiver) {
      if (typeof prop === "string" && prop in over) return over[prop];
      const v = Reflect.get(target, prop, receiver);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

const asks = (text: string, rows: RejectedApproach[]) => {
  const r = runPreflight({ toolName: "present_plan", proposalStrings: [text], rejectedApproaches: rows, teamPreferences: [] });
  return !r.blocked && /^REJECTED_APPROACH_ASK: /.test(r.caution?.message ?? "");
};

let app: ReturnType<typeof createHttpRoutes>;
beforeEach(() => {
  app = withHash(createHttpRoutes(ctx.store, ctx.tmpDir, () => {}), ctx.tmpDir);
});

async function present(): Promise<{ decisionId: string; artifactId: string }> {
  const res = await callTool("present_options", { title: "Deploy target", context: "Where should the API run?", options: OPTIONS });
  expect(res.isError).toBeFalsy();
  const art = ctx.store.getArtifacts().find((a) => a.type === "decision")!;
  return { decisionId: (art.content as { decisionId: string }).decisionId, artifactId: art.id };
}
const post = (a: typeof app, url: string, body: Record<string, unknown>) =>
  a.request(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

describe("#866 — other names on \"Never suggest this\"", () => {
  async function resolved() {
    const d = await present();
    expect((await post(app, `/api/decisions/${d.decisionId}`, { optionId: "a" })).status).toBe(200);
    return d;
  }
  const never = (a: typeof app, decisionId: string, body: Record<string, unknown>) =>
    post(a, `/api/decisions/${decisionId}/options/b/never-suggest`, body);
  const optionRow = () => ctx.store.getSessionMemory().rejectedApproaches.find((r) => r.description === "Deploy target: Fly.io");

  it("names typed there are saved on the option's stance, listed in GET /api/stances, and make a later proposal ASK", async () => {
    const { decisionId } = await resolved();
    const res = await never(app, decisionId, { reason: "too new", aliases: ["edge functions host", "  Fly machines "] });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ status: "recorded", aliases: ["edge functions host", "Fly machines"] });
    expect(body).not.toHaveProperty("aliasesNotSaved");
    expect(optionRow()?.aliases).toEqual(["edge functions host", "Fly machines"]);
    const list = await (await app.request("/api/stances")).json();
    expect(list.stances.find((s: { concept: string }) => s.concept === "pay-per-request hosting")?.aliases).toEqual(["edge functions host", "Fly machines"]);
    expect(asks("Run the API on an edge functions host", ctx.store.getSessionMemory().rejectedApproaches)).toBe(true);
  });

  it("no names, [] and blanks change nothing", async () => {
    const { decisionId } = await resolved();
    const res = await never(app, decisionId, { aliases: ["", "  "] });
    expect(res.status).toBe(200);
    expect(await res.json()).not.toHaveProperty("aliases");
    expect(optionRow()).toBeDefined();
    expect(optionRow()!.aliases).toBeUndefined();
  });

  it("a bad name refuses before anything is recorded", async () => {
    const { decisionId } = await resolved();
    for (const [aliases, re] of [
      [["ab"], /too short/],
      [["stance retire"], /recovery path/],
      [Array.from({ length: MAX_STANCE_ALIASES + 1 }, (_, i) => `edge host number ${i}`), /this would make 13/],
    ] as Array<[string[], RegExp]>) {
      const res = await never(app, decisionId, { aliases });
      expect(res.status).toBe(400);
      expect((await res.json()).error).toMatch(re);
    }
    expect(optionRow()).toBeUndefined();
  });

  it("a failed save after the record: 200, the option stays remembered, aliasesNotSaved says so", async () => {
    const { decisionId } = await resolved();
    const throwing = withHash(createHttpRoutes(storeWith(ctx.store, {
      updateStanceAliases: () => { throw new Error("disk on fire"); },
    }), ctx.tmpDir, () => {}), ctx.tmpDir);
    const res = await never(throwing, decisionId, { aliases: ["edge functions host"] });
    expect(res.status).toBe(200);
    expect((await res.json()).aliasesNotSaved).toMatch(/rejected option was saved/);
    expect(optionRow()).toBeDefined();
    expect(optionRow()!.aliases).toBeUndefined();
  });
});

describe("#866 — other names on the fenced whole-card reject (`decide`)", () => {
  const reject = (a: typeof app, decisionId: string, body: Record<string, unknown>) =>
    post(a, `/api/decisions/${decisionId}/reject`, { feedback: "wrong question entirely", concept: "deploy target choice", ...body });
  const cardRow = () => ctx.store.getSessionMemory().rejectedApproaches.find((r) => r.concept === "deploy target choice");

  it("names ride on the reject and land on the stance it records", async () => {
    const { decisionId, artifactId } = await present();
    const res = await reject(app, decisionId, { aliases: ["hosting platform pick"] });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: "rejected", aliases: ["hosting platform pick"] });
    expect(ctx.store.getArtifacts().find((a) => a.id === artifactId)?.status).toBe("rejected");
    expect(cardRow()?.aliases).toEqual(["hosting platform pick"]);
    expect(asks("Revisit the hosting platform pick next sprint", ctx.store.getSessionMemory().rejectedApproaches)).toBe(true);
  });

  it("a bad name refuses before anything is recorded: the card stays open", async () => {
    const { decisionId, artifactId } = await present();
    const res = await reject(app, decisionId, { aliases: ["ab"] });
    expect(res.status).toBe(400);
    expect(ctx.store.getArtifacts().find((a) => a.id === artifactId)?.status).not.toBe("rejected");
    expect(cardRow()).toBeUndefined();
  });

  it("a failed save after the record: the rejection and its stance stand, aliasesNotSaved says so", async () => {
    const { decisionId, artifactId } = await present();
    const throwing = withHash(createHttpRoutes(storeWith(ctx.store, {
      updateStanceAliases: () => { throw new Error("disk on fire"); },
    }), ctx.tmpDir, () => {}), ctx.tmpDir);
    const res = await reject(throwing, decisionId, { aliases: ["hosting platform pick"] });
    expect(res.status).toBe(200);
    expect((await res.json()).aliasesNotSaved).toMatch(/rejection was saved/);
    expect(ctx.store.getArtifacts().find((a) => a.id === artifactId)?.status).toBe("rejected");
    expect(cardRow()).toBeDefined();
    expect(cardRow()!.aliases).toBeUndefined();
  });
});

describe("#866 review — a retry of a recorded reject never adds names", () => {
  const body = (requestId: string, aliases?: string[]) => ({
    feedback: "wrong question entirely", concept: "deploy target choice", requestId, ...(aliases ? { aliases } : {}),
  });
  const cardRow = () => ctx.store.getSessionMemory().rejectedApproaches.find((r) => r.concept === "deploy target choice");
  /** The stance write fails once (the card commits; the stance is pending). */
  function failingOnce() {
    let failed = false;
    return withHash(createHttpRoutes(storeWith(ctx.store, {
      recordDecisionRejectionStance: (p: unknown) => {
        if (!failed) { failed = true; throw new Error("stance write failed"); }
        return ctx.store.recordDecisionRejectionStance(p as never);
      },
    }), ctx.tmpDir, () => {}), ctx.tmpDir);
  }

  it.each([
    ["added on the retry", undefined, ["hosting platform pick"]],
    ["changed on the retry", ["deploy venue pick"], ["hosting platform pick"]],
  ] as Array<[string, string[] | undefined, string[]]>)("pending stance, names %s: the stance is finished, no names are written", async (_label, first, retryNames) => {
    const { decisionId } = await present();
    const a = failingOnce();
    const requestId = randomUUID();
    const r1 = await post(a, `/api/decisions/${decisionId}/reject`, body(requestId, first));
    expect(r1.status).toBe(500);
    expect((await r1.json()).stancePending).toBe(true);
    expect(cardRow()).toBeUndefined();
    const r2 = await post(a, `/api/decisions/${decisionId}/reject`, body(requestId, retryNames));
    expect(r2.status).toBe(200);
    const b2 = await r2.json();
    expect(b2).toMatchObject({ status: "rejected", alreadyRejected: true });
    expect(b2.aliasesNotSaved).toMatch(/pending stance doesn't add other names/);
    expect(b2).not.toHaveProperty("aliases");
    expect(cardRow()).toBeDefined();
    expect(cardRow()!.aliases).toBeUndefined();
  });

  it("a settled retry doesn't claim the first request's names weren't saved: their outcome is unconfirmed", async () => {
    const { decisionId } = await present();
    const requestId = randomUUID();
    const r1 = await post(app, `/api/decisions/${decisionId}/reject`, body(requestId, ["hosting platform pick"]));
    expect(await r1.json()).toMatchObject({ aliases: ["hosting platform pick"] });
    const r2 = await post(app, `/api/decisions/${decisionId}/reject`, body(requestId, ["hosting platform pick", "another venue pick"]));
    expect(r2.status).toBe(200);
    const b2 = await r2.json();
    expect(b2).toMatchObject({ status: "rejected", alreadyRejected: true });
    expect(b2).not.toHaveProperty("aliasesNotSaved");
    expect(b2.aliasesUnconfirmed).toMatch(/earlier attempt/);
    expect(cardRow()!.aliases).toEqual(["hosting platform pick"]);
  });

  it("replays the exact settled rejection receipt after the stance's aliases are replaced at capacity", async () => {
    const { decisionId, artifactId } = await present();
    const route = `/api/decisions/${decisionId}/reject`;
    const originalAlias = "hosting platform pick";
    const request = body(randomUUID(), [originalAlias]);
    const first = await post(app, route, request);
    expect(first.status).toBe(200);
    const receipt = await first.json();
    expect(receipt).toMatchObject({
      status: "rejected", decisionId, artifactId, requestId: request.requestId,
      feedbackCommentId: expect.any(String), aliases: [originalAlias],
    });

    const row = cardRow()!;
    const replacementAliases = Array.from({ length: MAX_STANCE_ALIASES }, (_, index) => `hosting alternative ${index + 1}`);
    const edited = await post(app, `/api/stances/${stanceIdOf(row)}/aliases`, {
      revision: stanceRevisionOf(row), remove: [originalAlias], add: replacementAliases,
    });
    expect(edited.status).toBe(200);
    expect(await edited.json()).toMatchObject({ status: "updated", aliases: replacementAliases });

    const retry = await post(app, route, request);
    expect(retry.status).toBe(200);
    const replay = await retry.json();
    expect(replay).toMatchObject({
      status: "rejected", alreadyRejected: true, decisionId, artifactId, requestId: request.requestId,
      feedbackCommentId: receipt.feedbackCommentId, aliasesUnconfirmed: expect.any(String),
    });
    expect(replay).not.toHaveProperty("aliases");
    expect(cardRow()!.aliases).toEqual(replacementAliases);
  });
});

describe("#866 — `deeppairing decide --also`", () => {
  let world: StanceWorld | undefined;
  afterEach(async () => { await world?.dispose(); world = undefined; });

  function terminal(projectRoot: string, answers: Array<string | null>, over: Partial<DecideIo> = {}) {
    const out: string[] = [];
    const err: string[] = [];
    const queue = [...answers];
    const io: DecideIo = {
      projectRoot,
      env: { NO_COLOR: "1" },
      stdinIsTTY: true,
      stdoutIsTTY: true,
      write: (t) => { out.push(t); },
      writeErr: (t) => { err.push(t); },
      readLine: async () => (queue.length > 0 ? (queue.shift() ?? null) : null),
      fetch: (...args) => globalThis.fetch(...args),
      ...over,
    };
    return { io, out, err };
  }
  async function card() {
    world = new StanceWorld("dp-decide-also-");
    world.daemon.writeDaemonInfo(FAKE_PORT);
    const w = await world.wrapper("sess_also");
    await w.call("present_options", { title: "Add distributed cache cluster?", context: "Compare distributed caches.", options: OPTIONS });
    return world.store(w.sessionId);
  }

  it("a confirmed reject saves the names on the card's stance and prints them", async () => {
    const store = await card();
    const t = terminal(world!.dir, ["r", "Keep state in-process only", "distributed cache", "reject"]);
    expect(await runDecideCommand(["--also", "shared cache tier", "--also=Shared Cache Tier"], t.io)).toBe(0);
    expect(t.out.join("")).toContain('Other names:       "shared cache tier"');
    expect(t.out.join("")).toContain('Aliases (ask): "shared cache tier"');
    const row = store.getFullState().sessionMemory.rejectedApproaches.find((r) => r.concept === "distributed cache");
    expect(row?.aliases).toEqual(["shared cache tier"]);
  });

  it("refuses before any prompt: a bad name, a missing value, or inside Claude Code; nothing is written", async () => {
    const store = await card();
    for (const [args, over, re] of [
      [["--also", "ab"], {}, /too short/],
      [["--also"], {}, /--also needs a name/],
      [["--also", "shared cache tier"], { env: { NO_COLOR: "1", CLAUDECODE: "1" } }, /inside Claude Code/],
      [["--also", "shared cache tier", "--yes"], {}, /takes no flags/],
    ] as Array<[string[], Partial<DecideIo>, RegExp]>) {
      const t = terminal(world!.dir, ["r", "Keep state in-process only", "distributed cache", "reject"], over);
      expect(await runDecideCommand(args, t.io), args.join(" ")).toBe(1);
      expect(t.err.join(""), args.join(" ")).toMatch(re);
    }
    const state = store.getFullState();
    expect(state.sessionMemory.rejectedApproaches).toHaveLength(0);
    expect(state.artifacts.find((a) => a.type === "decision")?.status).not.toBe("rejected");
  });

  it("--also with a pick is refused: nothing is decided", async () => {
    const store = await card();
    const t = terminal(world!.dir, ["1", "", "decide"]);
    expect(await runDecideCommand(["--also", "shared cache tier"], t.io)).toBe(1);
    expect(t.err.join("")).toMatch(/doesn't apply to picking an option/);
    expect(store.getFullState().decisions[0]?.response).toBeUndefined();
  });

  it("names' outcome is reported separately: an older daemon that ignores `aliases` → unknown, with how to check", async () => {
    await card();
    const legacy: typeof fetch = async (input, init) => {
      const res = await globalThis.fetch(input, init);
      if (!String(input).endsWith("/reject")) return res;
      const j = await res.json();
      delete j.aliases;
      delete j.aliasesNotSaved;
      return new Response(JSON.stringify(j), { status: res.status, headers: { "Content-Type": "application/json" } });
    };
    const t = terminal(world!.dir, ["r", "Keep state in-process only", "distributed cache", "reject"], { fetch: legacy });
    expect(await runDecideCommand(["--also", "shared cache tier"], t.io)).toBe(0);
    expect(t.out.join("")).toContain("Rejected decision card");
    expect(t.err.join("")).toMatch(/Whether the other names \("shared cache tier"\) were saved is unknown\. Check with `deeppairing stance list`/);
  });

  it("names' outcome is reported separately: a lost response confirmed by readback → unknown, with how to check", async () => {
    await card();
    const lost: typeof fetch = async (input, init) => {
      const res = await globalThis.fetch(input, init);
      if (String(input).endsWith("/reject")) throw new Error("connection reset");
      return res;
    };
    const t = terminal(world!.dir, ["r", "Keep state in-process only", "distributed cache", "reject"], { fetch: lost });
    expect(await runDecideCommand(["--also", "shared cache tier"], t.io)).toBe(0);
    expect(t.out.join("")).toContain("Verified committed");
    expect(t.err.join("")).toMatch(/were saved is unknown/);
  });

  it("the preview and usage copy match --help", async () => {
    await card();
    const t = terminal(world!.dir, ["r", "Keep state in-process only", "distributed cache", "no"]);
    expect(await runDecideCommand(["--also", "shared cache tier"], t.io)).toBe(1);
    expect(t.out.join("")).toContain("a matching proposal gets a note, a matching edit can prompt you");
    const u = terminal(world!.dir, []);
    expect(await runDecideCommand(["a", "b"], u.io)).toBe(1);
    expect(u.err.join("")).toContain('Usage: deeppairing decide [decisionId] [--also "<other name>"]...');
  });
});
