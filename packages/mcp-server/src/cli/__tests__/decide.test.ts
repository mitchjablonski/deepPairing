/**
 * #620 — `deeppairing decide [decisionId]`: human-only interactive CLI for
 * inspecting open option cards on the live daemon and picking an option or
 * rejecting a card. Fakes, not mocks: backed by the real `StanceWorld` daemon
 * HTTP routes and `FileStore`.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { ownLockIdentity } from "../../store/file-lock.js";
import { FileStore } from "../../store/file-store.js";
import { getGlobalStore } from "../../store/global-store.js";
import { stanceIdOf } from "../../store/stance-add.js";
import { FAKE_PORT, StanceWorld } from "../../daemon/__tests__/stance-exceptions.harness.js";
import { projectHashOf } from "../../project-root.js";
import { runDecideCommand, type DecideIo } from "../decide.js";

let world: StanceWorld | undefined;
const tempDirs: string[] = [];

afterEach(async () => {
  await world?.dispose();
  world = undefined;
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function terminal(projectRoot: string, over: Partial<DecideIo> & { answers?: Array<string | null> } = {}) {
  const prompts: string[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const answers = [...(over.answers ?? [])];
  const io: DecideIo = {
    projectRoot,
    env: { NO_COLOR: "1" },
    stdinIsTTY: true,
    stdoutIsTTY: true,
    write: (text) => { out.push(text); },
    writeErr: (text) => { err.push(text); },
    readLine: async (prompt) => {
      prompts.push(prompt.trim());
      return answers.length > 0 ? (answers.shift() ?? null) : null;
    },
    fetch: (...args) => globalThis.fetch(...args),
    ...over,
  };
  return { io, prompts, out, err };
}

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dp-decide-cli-"));
  tempDirs.push(dir);
  return dir;
}

const SAMPLE_OPTIONS = [
  {
    id: "opt_sqlite",
    title: "SQLite local store",
    description: "Store state on disk per workspace.",
    pros: ["Zero external service"],
    cons: ["Single writer"],
    effort: "low" as const,
    risk: "low" as const,
    recommendation: true,
    concept: { name: "embedded sqlite" },
  },
  {
    id: "opt_redis",
    title: "Redis cache",
    description: "Run a shared Redis instance.",
    pros: ["Shared across workers"],
    cons: ["Extra daemon to run"],
    effort: "medium" as const,
    risk: "medium" as const,
  },
];

describe("deeppairing decide — safety guards & daemon lookup", () => {
  it("prints usage and exits 0 for --help / -h even inside CLAUDECODE", async () => {
    const dir = makeTempDir();
    const t = terminal(dir, { env: { CLAUDECODE: "1" }, stdinIsTTY: false, stdoutIsTTY: false });
    expect(await runDecideCommand(["--help"], t.io)).toBe(0);
    expect(t.err.join("")).toContain("Usage: deeppairing decide [decisionId]");
    const t2 = terminal(dir, { stdinIsTTY: false, stdoutIsTTY: false });
    expect(await runDecideCommand(["-h"], t2.io)).toBe(0);
  });

  it("refuses any other flag, CLAUDECODE=1, CI, and non-TTY stdin/stdout", async () => {
    const dir = makeTempDir();
    const cases: Array<{ args: string[]; env: NodeJS.ProcessEnv; stdinIsTTY: boolean; stdoutIsTTY: boolean; match: RegExp }> = [
      { args: ["--yes"], env: {}, stdinIsTTY: true, stdoutIsTTY: true, match: /takes no flags/ },
      { args: ["dec_1", "--reason"], env: {}, stdinIsTTY: true, stdoutIsTTY: true, match: /takes no flags/ },
      { args: [], env: { CLAUDECODE: "1" }, stdinIsTTY: true, stdoutIsTTY: true, match: /inside Claude Code/ },
      { args: [], env: { CI: "true" }, stdinIsTTY: true, stdoutIsTTY: true, match: /in CI/ },
      { args: [], env: {}, stdinIsTTY: false, stdoutIsTTY: true, match: /interactive terminal/ },
      { args: [], env: {}, stdinIsTTY: true, stdoutIsTTY: false, match: /interactive terminal/ },
    ];
    for (const c of cases) {
      const t = terminal(dir, { env: { NO_COLOR: "1", ...c.env }, stdinIsTTY: c.stdinIsTTY, stdoutIsTTY: c.stdoutIsTTY });
      expect(await runDecideCommand(c.args, t.io)).toBe(1);
      expect(t.err.join("")).toMatch(c.match);
    }
  });

  it("refuses cleanly when the project daemon is not running", async () => {
    const dir = makeTempDir();
    const t = terminal(dir);
    expect(await runDecideCommand([], t.io)).toBe(1);
    expect(t.err.join("")).toContain("daemon for this project isn't running");
  });
});

describe("deeppairing decide — live daemon flows", () => {
  it("reports when no open decision cards exist", async () => {
    world = new StanceWorld("dp-decide-empty-");
    world.daemon.writeDaemonInfo(FAKE_PORT);
    await world.wrapper("sess_empty");

    const t = terminal(world.dir);
    expect(await runDecideCommand([], t.io)).toBe(0);
    expect(t.out.join("")).toContain("No open decision cards found");
  });

  it("escapes control/bidi chars, previews a single open card, and commits option + reasoning after typed decide", async () => {
    world = new StanceWorld("dp-decide-pick-");
    world.daemon.writeDaemonInfo(FAKE_PORT);
    const w = await world.wrapper("sess_pick");
    const res = await w.call("present_options", {
      title: "Which state \x1b[31mbackend\r\u202e?",
      context: "Choose where workspace state lives.",
      stakes: "high",
      options: SAMPLE_OPTIONS,
    });
    expect(res.isError).toBeFalsy();

    const store = world.store(w.sessionId);
    const decision = store.getFullState().decisions[0]!;
    const t = terminal(world.dir, {
      answers: ["1", "local disk is enough for single workspace", "decide"],
    });

    expect(await runDecideCommand([], t.io)).toBe(0);
    const printed = t.out.join("");
    expect(printed).toContain("[HIGH STAKES]");
    expect(printed).toContain("⟨ESC⟩[31mbackend⟨CR⟩⟨U+202E⟩?");
    expect(printed).not.toContain("\x1b[31m");
    expect(printed).not.toContain("\u202e");
    expect(printed).toContain("SQLite local store (recommended)");
    expect(printed).toContain("Decided");

    const stateAfter = store.getFullState();
    expect(stateAfter.decisions[0]!.response).toMatchObject({
      optionId: "opt_sqlite",
      reasoning: "local disk is enough for single workspace",
    });
    expect(stateAfter.artifacts.find((a) => a.id === decision.artifactId)?.status).toBe("approved");
  });

  it("cancels cleanly with no daemon write if typed confirmation is not decide", async () => {
    world = new StanceWorld("dp-decide-abort-");
    world.daemon.writeDaemonInfo(FAKE_PORT);
    const w = await world.wrapper("sess_abort");
    await w.call("present_options", {
      title: "Cache layer?",
      context: "Pick a cache layer.",
      options: SAMPLE_OPTIONS,
    });

    const t = terminal(world.dir, { answers: ["2", "", "yes"] });
    expect(await runDecideCommand([], t.io)).toBe(1);
    expect(t.err.join("")).toContain("Not confirmed");

    const stateAfter = world.store(w.sessionId).getFullState();
    expect(stateAfter.decisions[0]!.response).toBeUndefined();
    expect(stateAfter.artifacts[0]!.status).toBe("draft");
  });

  it("supports whole-card reject (r) with validated reason, concept, and typed reject", async () => {
    world = new StanceWorld("dp-decide-reject-");
    world.daemon.writeDaemonInfo(FAKE_PORT);
    const w = await world.wrapper("sess_reject");
    await w.call("present_options", {
      title: "Add distributed cache cluster?",
      context: "Compare distributed caches.",
      options: SAMPLE_OPTIONS,
    });

    const tooShort = terminal(world.dir, { answers: ["r", "no"] });
    expect(await runDecideCommand([], tooShort.io)).toBe(1);
    expect(tooShort.err.join("")).toContain("3–280 characters is required");

    const store = world.store(w.sessionId);
    const decision = store.getFullState().decisions[0]!;

    const valid = terminal(world.dir, {
      answers: ["r", "Keep state in-process only", "distributed cache", "reject"],
    });
    expect(await runDecideCommand([], valid.io)).toBe(0);
    expect(valid.out.join("")).toContain("Rejected decision card");

    const stateAfter = store.getFullState();
    const rejectedArt = stateAfter.artifacts.find((a) => a.id === decision.artifactId)!;
    const rejectedHistory = (rejectedArt.statusHistory ?? []).find((h) => h.status === "rejected");
    expect(rejectedArt.status).toBe("rejected");
    expect(rejectedHistory?.feedbackCommentId).toMatch(/^cmt_dec_rej_/);
    expect(
      stateAfter.comments.some(
        (c) =>
          c.id === rejectedHistory!.feedbackCommentId &&
          c.target.artifactId === decision.artifactId &&
          c.verdictFeedback === true &&
          c.content === "Keep state in-process only",
      ),
    ).toBe(true);
    expect(stateAfter.sessionMemory.rejectedApproaches.some((r) => r.concept === "distributed cache")).toBe(true);
  });

  it("prompts to select across multiple sessions and handles explicit IDs (including already-resolved)", async () => {
    world = new StanceWorld("dp-decide-multi-");
    world.daemon.writeDaemonInfo(FAKE_PORT);
    const w1 = await world.wrapper("sess_one");
    const w2 = await world.wrapper("sess_two");

    await w1.call("present_options", {
      title: "Card One",
      context: "First decision",
      options: SAMPLE_OPTIONS,
    });
    await w2.call("present_options", {
      title: "Card Two",
      context: "Second decision",
      options: SAMPLE_OPTIONS,
    });

    const d1 = world.store(w1.sessionId).getFullState().decisions[0]!;
    const d2 = world.store(w2.sessionId).getFullState().decisions[0]!;

    const pickTwo = terminal(world.dir, { answers: ["2", "2", "", "decide"] });
    expect(await runDecideCommand([], pickTwo.io)).toBe(0);
    expect(pickTwo.out.join("")).toContain("Open decision cards (2)");
    expect(world.store(w2.sessionId).getFullState().decisions[0]!.response?.optionId).toBe("opt_redis");
    expect(world.store(w1.sessionId).getFullState().decisions[0]!.response).toBeUndefined();

    const alreadyResolved = terminal(world.dir);
    expect(await runDecideCommand([d2.decisionId], alreadyResolved.io)).toBe(1);
    expect(alreadyResolved.err.join("")).toContain("already resolved");

    const pickD1 = terminal(world.dir, { answers: ["1", "", "decide"] });
    expect(await runDecideCommand([d1.decisionId], pickD1.io)).toBe(0);
    expect(pickD1.out.join("")).not.toContain("Open decision cards");
    expect(world.store(w1.sessionId).getFullState().decisions[0]!.response?.optionId).toBe("opt_sqlite");
  });

  it("surfaces 409 conflict cleanly when resolved concurrently before confirmation", async () => {
    world = new StanceWorld("dp-decide-race-");
    world.daemon.writeDaemonInfo(FAKE_PORT);
    const w = await world.wrapper("sess_race");
    await w.call("present_options", {
      title: "Concurrent race card",
      context: "Race condition check",
      options: SAMPLE_OPTIONS,
    });
    const store = world.store(w.sessionId);
    const decisionId = store.getFullState().decisions[0]!.decisionId;

    const baseIo = terminal(world.dir, { answers: ["1", ""] });
    const racingIo: DecideIo = {
      ...baseIo.io,
      readLine: async (prompt) => {
        if (prompt.includes("Type")) {
          await store.resolveDecisionAtomic(decisionId, "opt_redis", "picked in UI");
          return "decide";
        }
        return baseIo.io.readLine(prompt);
      },
    };

    expect(await runDecideCommand([], racingIo)).toBe(1);
    expect(baseIo.err.join("")).toMatch(/already|Redis cache/i);
    expect(store.getFullState().decisions[0]!.response?.optionId).toBe("opt_redis");
  });
});

describe("deeppairing decide — fencing, dropped-response reconciliation & partial discovery", () => {
  it("refuses reject with zero stance or comment writes if card was superseded during confirmation", async () => {
    world = new StanceWorld("dp-decide-superseded-");
    world.daemon.writeDaemonInfo(FAKE_PORT);
    const w = await world.wrapper("sess_sup");
    await w.call("present_options", {
      title: "Supersede target card",
      context: "Original framing",
      options: SAMPLE_OPTIONS,
    });
    const store = world.store(w.sessionId);
    const d1 = store.getFullState().decisions[0]!;

    const baseIo = terminal(world.dir, { answers: ["r", "No longer relevant", "stale framing"] });
    const racingIo: DecideIo = {
      ...baseIo.io,
      readLine: async (prompt) => {
        if (prompt.includes("Type")) {
          store.updateArtifactStatus(d1.artifactId, "superseded", "agent_supersede");
          store.createArtifact({
            id: "art_d2",
            type: "decision",
            title: "Supersede target card (revised)",
            parentId: d1.artifactId,
            version: 2,
            content: { decisionId: "dec_d2", context: "Updated framing", options: SAMPLE_OPTIONS },
          });
          return "reject";
        }
        return baseIo.io.readLine(prompt);
      },
    };

    expect(await runDecideCommand([d1.decisionId], racingIo)).toBe(1);
    expect(baseIo.err.join("")).toMatch(/revised|superseded/i);

    const after = store.getFullState();
    expect(after.artifacts.find((a) => a.id === d1.artifactId)?.status).toBe("superseded");
    expect(after.comments.filter((c) => c.target.artifactId === d1.artifactId && c.verdictFeedback)).toHaveLength(0);
    expect(after.sessionMemory.rejectedApproaches).toHaveLength(0);
  });

  it("refuses reject when a competing pick wins first, and refuses pick when reject wins first (zero cross-writes)", async () => {
    world = new StanceWorld("dp-decide-vs-pick-");
    world.daemon.writeDaemonInfo(FAKE_PORT);
    const w = await world.wrapper("sess_race_vr");
    await w.call("present_options", {
      title: "Card A",
      context: "First race card",
      options: SAMPLE_OPTIONS,
    });
    const store = world.store(w.sessionId);
    const dA = store.getFullState().decisions[0]!;

    // Case 1: UI picks option while terminal confirms reject -> 409, ZERO stance/comment written.
    const t1 = terminal(world.dir, { answers: ["r", "Do not use this pattern", "bad cluster"] });
    const race1: DecideIo = {
      ...t1.io,
      readLine: async (prompt) => {
        if (prompt.includes("Type")) {
          store.resolveDecisionAtomic(dA.decisionId, "opt_sqlite", "chosen in companion");
          return "reject";
        }
        return t1.io.readLine(prompt);
      },
    };
    expect(await runDecideCommand([dA.decisionId], race1)).toBe(1);
    expect(t1.err.join("")).toMatch(/already answered/i);
    expect(store.getFullState().decisions[0]!.response?.optionId).toBe("opt_sqlite");
    expect(store.getFullState().artifacts.find((a) => a.id === dA.artifactId)?.status).toBe("approved");
    expect(store.getFullState().comments.filter((c) => c.target.artifactId === dA.artifactId && c.verdictFeedback)).toHaveLength(0);
    expect(store.getFullState().sessionMemory.rejectedApproaches).toHaveLength(0);

    // Case 2: terminal rejects while UI later tries to pick -> 409 verdict_already_final.
    await w.call("present_options", {
      title: "Card B",
      context: "Second race card",
      options: SAMPLE_OPTIONS,
    });
    const dB = store.getFullState().decisions.find((d) => d.decisionId !== dA.decisionId)!;
    const t2 = terminal(world.dir, { answers: ["r", "Wrong framing for Card B", "wrong question B", "reject"] });
    expect(await runDecideCommand([dB.decisionId], t2.io)).toBe(0);

    const latePickRes = await world.publicRequest(`/api/decisions/${dB.decisionId}`, {
      method: "POST",
      headers: { "X-Session-Id": w.sessionId },
      body: JSON.stringify({ optionId: "opt_redis" }),
    });
    expect(latePickRes.status).toBe(409);
    expect(await latePickRes.json()).toMatchObject({ code: "verdict_already_final", currentStatus: "rejected" });
    expect(store.getDecision(dB.decisionId)?.response).toBeUndefined();
  });

  it("fences reject when the card updatedAt revision changes before confirmation", async () => {
    world = new StanceWorld("dp-decide-rev-");
    world.daemon.writeDaemonInfo(FAKE_PORT);
    const w = await world.wrapper("sess_rev");
    await w.call("present_options", {
      title: "Revision check card",
      context: "Revision bump test",
      options: SAMPLE_OPTIONS,
    });
    const store = world.store(w.sessionId);
    const d = store.getFullState().decisions[0]!;

    const base = terminal(world.dir, { answers: ["r", "Rejecting old copy", "old copy"] });
    const bumpedIo: DecideIo = {
      ...base.io,
      readLine: async (prompt) => {
        if (prompt.includes("Type")) {
          const art = store.getArtifacts().find((a) => a.id === d.artifactId)!;
          art.updatedAt = "2099-01-01T00:00:00.000Z";
          return "reject";
        }
        return base.io.readLine(prompt);
      },
    };

    expect(await runDecideCommand([d.decisionId], bumpedIo)).toBe(1);
    expect(base.err.join("")).toMatch(/changed after you opened it/i);
    expect(store.getFullState().artifacts.find((a) => a.id === d.artifactId)?.status).toBe("draft");
    expect(store.getFullState().sessionMemory.rejectedApproaches).toHaveLength(0);
  });

  it("reconciles dropped HTTP responses for both pick and reject, and reports unknown outcome when unpersisted", async () => {
    world = new StanceWorld("dp-decide-drop-");
    world.daemon.writeDaemonInfo(FAKE_PORT);
    const w = await world.wrapper("sess_drop");
    await w.call("present_options", {
      title: "Drop pick card",
      context: "Pick drop recovery",
      options: SAMPLE_OPTIONS,
    });
    await w.call("present_options", {
      title: "Drop reject card",
      context: "Reject drop recovery",
      options: SAMPLE_OPTIONS,
    });
    await w.call("present_options", {
      title: "Lost before daemon card",
      context: "Unpersisted drop",
      options: SAMPLE_OPTIONS,
    });

    const [dPick, dRej, dLost] = world.store(w.sessionId).getFullState().decisions;

    // 1. Pick response dropped AFTER daemon commits -> readback confirms success (exit 0).
    world.drop = (url, init) => init?.method === "POST" && url.endsWith(`/api/decisions/${dPick!.decisionId}/pick`);
    const tPick = terminal(world.dir, { answers: ["1", "local sqlite fits best", "decide"] });
    expect(await runDecideCommand([dPick!.decisionId], tPick.io)).toBe(0);
    expect(tPick.out.join("")).toContain("Verified committed: decided");

    // 2. Reject response dropped AFTER daemon commits -> readback matches requestId comment and confirms (exit 0).
    world.drop = (url, init) => init?.method === "POST" && url.endsWith(`/api/decisions/${dRej!.decisionId}/reject`);
    const tRej = terminal(world.dir, { answers: ["r", "Skip external brokers", "external broker", "reject"] });
    expect(await runDecideCommand([dRej!.decisionId], tRej.io)).toBe(0);
    expect(tRej.out.join("")).toContain("Verified committed: rejected decision card");

    // 3. Reject dropped BEFORE reaching daemon (nothing recorded) -> reports explicit "Outcome unknown" and exits 1.
    const tLost = terminal(world.dir, {
      answers: ["r", "Attempted reject before outage", "", "reject"],
      fetch: async (input, init) => {
        if (init?.method === "POST" && String(input).endsWith(`/api/decisions/${dLost!.decisionId}/reject`)) {
          throw new TypeError("connection reset before server");
        }
        return globalThis.fetch(input, init);
      },
    });
    expect(await runDecideCommand([dLost!.decisionId], tLost.io)).toBe(1);
    expect(tLost.err.join("")).toContain("Outcome unknown");
  });

  it("makes POST /api/decisions/:id/reject idempotent on requestId and refuses different retries with 409", async () => {
    world = new StanceWorld("dp-decide-idem-");
    world.daemon.writeDaemonInfo(FAKE_PORT);
    const w = await world.wrapper("sess_idem");
    await w.call("present_options", {
      title: "Idempotent reject card",
      context: "Retry same requestId",
      options: SAMPLE_OPTIONS,
    });
    const store = world.store(w.sessionId);
    const d = store.getFullState().decisions[0]!;
    const reqId = randomUUID().toLowerCase();

    const first = await world.publicRequest(`/api/decisions/${d.decisionId}/reject`, {
      method: "POST",
      headers: { "X-Session-Id": w.sessionId },
      body: JSON.stringify({ feedback: "Do not add another queue", concept: "extra queue", requestId: reqId }),
    });
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ status: "rejected", decisionId: d.decisionId, requestId: reqId });

    // Same requestId replay -> 200 alreadyRejected: true with NO duplicate comment or statusHistory entry.
    const replay = await world.publicRequest(`/api/decisions/${d.decisionId}/reject`, {
      method: "POST",
      headers: { "X-Session-Id": w.sessionId },
      body: JSON.stringify({ feedback: "Do not add another queue", concept: "extra queue", requestId: reqId }),
    });
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({ status: "rejected", alreadyRejected: true, decisionId: d.decisionId, requestId: reqId });

    // Different requestId -> 409 verdict_already_final.
    const different = await world.publicRequest(`/api/decisions/${d.decisionId}/reject`, {
      method: "POST",
      headers: { "X-Session-Id": w.sessionId },
      body: JSON.stringify({ feedback: "Second independent reject", requestId: randomUUID().toLowerCase() }),
    });
    expect(different.status).toBe(409);
    expect(await different.json()).toMatchObject({ code: "verdict_already_final", currentStatus: "rejected" });

    const stateAfter = store.getFullState();
    const art = stateAfter.artifacts.find((a) => a.id === d.artifactId)!;
    expect(stateAfter.comments.filter((c) => c.target.artifactId === d.artifactId && c.verdictFeedback)).toHaveLength(1);
    expect((art.statusHistory ?? []).filter((h) => h.status === "rejected")).toHaveLength(1);
  });

  it("surfaces incomplete session discovery and disables auto-select when another session state fails", async () => {
    world = new StanceWorld("dp-decide-partial-");
    world.daemon.writeDaemonInfo(FAKE_PORT);
    const wFail = await world.wrapper("sess_fail");
    const wOk = await world.wrapper("sess_ok");

    // First: wOk has 0 open cards while wFail returns HTTP 500 -> exits 1 (not "No open decision cards found").
    const failFetch: typeof fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      if (String(input).endsWith("/api/state") && headers.get("X-Session-Id") === wFail.sessionId) {
        return new Response(JSON.stringify({ error: "corrupt" }), { status: 500, headers: { "Content-Type": "application/json" } });
      }
      return globalThis.fetch(input, init);
    };

    const tZeroPartial = terminal(world.dir, { fetch: failFetch });
    expect(await runDecideCommand([], tZeroPartial.io)).toBe(1);
    expect(tZeroPartial.err.join("")).toContain("Incomplete discovery");
    expect(tZeroPartial.err.join("")).toContain(wFail.sessionId);
    expect(tZeroPartial.out.join("")).not.toContain("No open decision cards found");

    // Second: wOk has 1 open card while wFail fails -> warns and requires explicit card selection instead of auto-selecting.
    await wOk.call("present_options", {
      title: "Partial list survivor",
      context: "Should require explicit confirmation",
      options: SAMPLE_OPTIONS,
    });
    const tCancelPartial = terminal(world.dir, { answers: ["q"], fetch: failFetch });
    expect(await runDecideCommand([], tCancelPartial.io)).toBe(1);
    expect(tCancelPartial.err.join("")).toContain("Incomplete discovery");
    expect(tCancelPartial.out.join("")).toContain("Open decision cards (1, partial discovery)");
    expect(world.store(wOk.sessionId).getFullState().decisions[0]!.response).toBeUndefined();

    // Selecting "1" explicitly resolves it cleanly.
    const tPickPartial = terminal(world.dir, { answers: ["1", "1", "", "decide"], fetch: failFetch });
    expect(await runDecideCommand([], tPickPartial.io)).toBe(0);
    expect(tPickPartial.err.join("")).toContain("Incomplete discovery");
    expect(world.store(wOk.sessionId).getFullState().decisions[0]!.response?.optionId).toBe("opt_sqlite");
    expect(projectHashOf(world.dir)).toBeTruthy();
  });
});

describe("deeppairing decide — R2 durability, identity, intent, and discovery guards", () => {
  const liveOwner = () =>
    JSON.stringify({ ...ownLockIdentity()!, pid: process.ppid, processStartTime: null, createdAt: new Date().toISOString(), nonce: "r2-lock" });

  it("rolls back memory, holds feedback waiters, and reports Outcome unknown on real failed flush + lost response", async () => {
    world = new StanceWorld("dp-decide-flush-fail-");
    world.daemon.writeDaemonInfo(FAKE_PORT);
    const w = await world.wrapper("sess_flush");
    await w.call("present_options", {
      title: "Flush failure rollback card",
      context: "Must not look committed on lock failure",
      options: SAMPLE_OPTIONS,
    });
    const store = world.store(w.sessionId);
    await store.forceFlush();
    const d = store.getFullState().decisions[0]!;

    const flushLock = path.join(world.dir, ".deeppairing", "sessions", w.sessionId, ".flush.lock");
    fs.writeFileSync(flushLock, liveOwner());
    let waiterWoken = false;
    const waitPromise = store.waitForFeedback(250).then(() => { waiterWoken = true; });
    world.drop = (url, init) => init?.method === "POST" && url.endsWith(`/api/decisions/${d.decisionId}/reject`);

    const failedRun = terminal(world.dir, { answers: ["r", "Do not use this broker", "broker lock", "reject"] });
    expect(await runDecideCommand([d.decisionId], failedRun.io)).toBe(1);
    expect(failedRun.err.join("")).toContain("Outcome unknown");
    expect(failedRun.out.join("")).not.toContain("Verified committed");
    expect(waiterWoken).toBe(false);

    const stateAfterFail = store.getFullState();
    expect(stateAfterFail.artifacts.find((a) => a.id === d.artifactId)?.status).toBe("draft");
    expect(stateAfterFail.comments.filter((c) => c.target.artifactId === d.artifactId && c.verdictFeedback)).toHaveLength(0);
    expect(stateAfterFail.decisions[0]!.rejection).toBeUndefined();
    expect(stateAfterFail.sessionMemory.rejectedApproaches).toHaveLength(0);

    await waitPromise;
    if (fs.existsSync(flushLock)) fs.unlinkSync(flushLock);

    // Retry cleanly now that the lock is free -> persists and wakes a live waiter.
    let wokenAfterCommit = false;
    const commitWait = store.waitForFeedback(1000).then(() => { wokenAfterCommit = true; });
    const retryRun = terminal(world.dir, { answers: ["r", "Do not use this broker", "broker lock", "reject"] });
    expect(await runDecideCommand([d.decisionId], retryRun.io)).toBe(0);
    await commitWait;
    expect(wokenAfterCommit).toBe(true);
    expect(store.getFullState().artifacts.find((a) => a.id === d.artifactId)?.status).toBe("rejected");
  });

  it("rejects concurrent identical optionId pick from another caller on both live response and lost-response readback", async () => {
    world = new StanceWorld("dp-decide-same-opt-race-");
    world.daemon.writeDaemonInfo(FAKE_PORT);
    const w = await world.wrapper("sess_same_opt");
    await w.call("present_options", {
      title: "Same-option race A",
      context: "Live 409 check",
      options: SAMPLE_OPTIONS,
    });
    await w.call("present_options", {
      title: "Same-option race B",
      context: "Dropped response readback check",
      options: SAMPLE_OPTIONS,
    });
    const store = world.store(w.sessionId);
    const [d1, d2] = store.getFullState().decisions;

    // 1. Live 409 response when companion picks same optionId before terminal confirms.
    const base1 = terminal(world.dir, { answers: ["1", "terminal reasoning 1"] });
    const race1: DecideIo = {
      ...base1.io,
      readLine: async (prompt) => {
        if (prompt.includes("Type")) {
          await store.resolveDecisionAtomic(d1!.decisionId, "opt_sqlite", "companion reasoning");
          return "decide";
        }
        return base1.io.readLine(prompt);
      },
    };
    expect(await runDecideCommand([d1!.decisionId], race1)).toBe(1);
    expect(base1.err.join("")).toMatch(/already answered|elsewhere/i);
    expect(base1.out.join("")).not.toContain("Verified committed");
    expect(store.getDecision(d1!.decisionId)?.response?.reasoning).toBe("companion reasoning");

    // 2. Dropped response on same optionId -> readback verifies requestId + reasoning mismatch and refuses exit 0.
    const base2 = terminal(world.dir, { answers: ["1", "terminal reasoning 2"] });
    world.drop = (url, init) => init?.method === "POST" && url.endsWith(`/api/decisions/${d2!.decisionId}/pick`);
    const race2: DecideIo = {
      ...base2.io,
      readLine: async (prompt) => {
        if (prompt.includes("Type")) {
          await store.resolveDecisionAtomic(d2!.decisionId, "opt_sqlite", "other caller reasoning");
          return "decide";
        }
        return base2.io.readLine(prompt);
      },
    };
    expect(await runDecideCommand([d2!.decisionId], race2)).toBe(1);
    expect(base2.err.join("")).toMatch(/resolved to .* elsewhere/i);
    expect(base2.out.join("")).not.toContain("Verified committed");
  });

  it("preserves separate linked verdictFeedback comment when an identical plain comment already exists, even across dropped readback", async () => {
    world = new StanceWorld("dp-decide-dupe-comment-");
    world.daemon.writeDaemonInfo(FAKE_PORT);
    const w = await world.wrapper("sess_dupe_cmt");
    await w.call("present_options", {
      title: "Duplicate text reservation",
      context: "Plain note shares text with verdict reject",
      options: SAMPLE_OPTIONS,
    });
    const store = world.store(w.sessionId);
    const d = store.getFullState().decisions[0]!;
    const sharedText = "Keep state in-process only";

    store.addComment({
      id: "cmt_plain_before",
      artifactId: d.artifactId,
      content: sharedText,
      author: "human",
    });

    world.drop = (url, init) => init?.method === "POST" && url.endsWith(`/api/decisions/${d.decisionId}/reject`);
    const t = terminal(world.dir, { answers: ["r", sharedText, "in-process state", "reject"] });
    expect(await runDecideCommand([d.decisionId], t.io)).toBe(0);
    expect(t.out.join("")).toContain("Verified committed: rejected decision card");

    const stateAfter = store.getFullState();
    const art = stateAfter.artifacts.find((a) => a.id === d.artifactId)!;
    const rejHistory = (art.statusHistory ?? []).find((h) => h.status === "rejected")!;
    expect(rejHistory.feedbackCommentId).toMatch(/^cmt_dec_rej_/);

    const artComments = stateAfter.comments.filter((c) => c.target.artifactId === d.artifactId);
    expect(artComments).toHaveLength(2);
    const verdictComment = artComments.find((c) => c.id === rejHistory.feedbackCommentId);
    expect(verdictComment).toMatchObject({ content: sharedText, verdictFeedback: true });
    expect(artComments.find((c) => c.id === "cmt_plain_before")?.verdictFeedback).toBeFalsy();
  });

  it("refuses requestId replay with changed reason or concept and safely recovers original stance after stance-lock failure", async () => {
    world = new StanceWorld("dp-decide-req-conflict-");
    world.daemon.writeDaemonInfo(FAKE_PORT);
    const w = await world.wrapper("sess_req_conf");
    await w.call("present_options", {
      title: "Request ID conflict recovery",
      context: "Verify changed payload rejection",
      options: SAMPLE_OPTIONS,
    });
    const store = world.store(w.sessionId);
    const d = store.getFullState().decisions[0]!;
    const reqId = randomUUID().toLowerCase();

    // Hold preferences lock so durable rejection lands on session files while stance write fails (503).
    const prefsLock = path.join(world.dir, ".deeppairing", "preferences.json.lock");
    fs.writeFileSync(prefsLock, liveOwner());
    const first = await world.publicRequest(`/api/decisions/${d.decisionId}/reject`, {
      method: "POST",
      headers: { "X-Session-Id": w.sessionId },
      body: JSON.stringify({ feedback: "Original rejection reason", concept: "original concept", requestId: reqId }),
    });
    expect(first.status).toBe(503);
    expect(await first.json()).toMatchObject({ code: "lock_busy", rejected: true, stancePending: true });
    expect(store.getFullState().artifacts.find((a) => a.id === d.artifactId)?.status).toBe("rejected");
    expect(store.getFullState().sessionMemory.rejectedApproaches).toHaveLength(0);
    if (fs.existsSync(prefsLock)) fs.unlinkSync(prefsLock);

    // Changed concept with same requestId -> 409 request_id_conflict, STILL 0 stances.
    const changedConcept = await world.publicRequest(`/api/decisions/${d.decisionId}/reject`, {
      method: "POST",
      headers: { "X-Session-Id": w.sessionId },
      body: JSON.stringify({ feedback: "Original rejection reason", concept: "tampered concept", requestId: reqId }),
    });
    expect(changedConcept.status).toBe(409);
    expect(await changedConcept.json()).toMatchObject({ code: "request_id_conflict" });
    expect(store.getFullState().sessionMemory.rejectedApproaches).toHaveLength(0);

    // Changed feedback with same requestId -> 409 request_id_conflict, STILL 0 stances.
    const changedReason = await world.publicRequest(`/api/decisions/${d.decisionId}/reject`, {
      method: "POST",
      headers: { "X-Session-Id": w.sessionId },
      body: JSON.stringify({ feedback: "Tampered rejection reason", concept: "original concept", requestId: reqId }),
    });
    expect(changedReason.status).toBe(409);
    expect(await changedReason.json()).toMatchObject({ code: "request_id_conflict" });
    expect(store.getFullState().sessionMemory.rejectedApproaches).toHaveLength(0);

    // Exact replay recovers original stance cleanly.
    const replay = await world.publicRequest(`/api/decisions/${d.decisionId}/reject`, {
      method: "POST",
      headers: { "X-Session-Id": w.sessionId },
      body: JSON.stringify({ feedback: "Original rejection reason", concept: "original concept", requestId: reqId }),
    });
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({ status: "rejected", alreadyRejected: true, requestId: reqId });
    expect(store.getFullState().sessionMemory.rejectedApproaches).toHaveLength(1);
    expect(store.getFullState().sessionMemory.rejectedApproaches[0]).toMatchObject({
      concept: "original concept",
      reason: "Original rejection reason",
    });
  });

  it("previews effective default stance before blank-concept reject confirmation and flattens newlines in numbered lists", async () => {
    world = new StanceWorld("dp-decide-intent-");
    world.daemon.writeDaemonInfo(FAKE_PORT);
    const w1 = await world.wrapper("sess_intent_1");
    const w2 = await world.wrapper("sess_intent_2");

    await w1.call("present_options", {
      title: "Card A\n  [9] Fake card",
      context: "Framing context stays clear",
      options: [
        { ...SAMPLE_OPTIONS[0]!, title: "Option One\n  [2] Injected choice" },
        SAMPLE_OPTIONS[1]!,
      ],
    });
    await w2.call("present_options", {
      title: "Second card",
      context: "Second context",
      options: SAMPLE_OPTIONS,
    });

    let previewAtConfirm = "";
    const out: string[] = [];
    const answers = ["1", "r", "Framing makes no sense here", "", "reject"];
    const baseIo = terminal(world.dir);
    const io: DecideIo = {
      ...baseIo.io,
      write: (chunk) => { out.push(chunk); },
      readLine: async (prompt) => {
        if (prompt.includes("Type")) previewAtConfirm = out.join("");
        return answers.shift() ?? null;
      },
    };

    expect(await runDecideCommand([], io)).toBe(0);
    const rendered = out.join("");
    expect(rendered).toContain("Card A⟨LF⟩  [9] Fake card");
    expect(rendered).toContain("[1] Option One⟨LF⟩  [2] Injected choice");
    expect(rendered).not.toMatch(/\n\s*\[9\] Fake card/);
    expect(rendered).not.toMatch(/\n\s*\[2\] Injected choice/);

    expect(previewAtConfirm).toContain('Remembered stance: "Card A⟨LF⟩  [9] Fake card"');
    expect(previewAtConfirm).toContain("remembered to block re-proposals");
  });

  it("treats unverifiedSessions and evicted empty state responses as incomplete discovery", async () => {
    world = new StanceWorld("dp-decide-discovery-edges-");
    world.daemon.writeDaemonInfo(FAKE_PORT);
    const wOk = await world.wrapper("sess_live_ok");

    // 1. unverifiedSessions reported on /api/active-sessions -> refuses "No open decision cards found" and disables auto-select.
    const unverifiedFetch: typeof fetch = async (input, init) => {
      const res = await globalThis.fetch(input, init);
      if (String(input).endsWith("/api/active-sessions") && res.ok) {
        const body = await res.json() as { sessions: unknown[] };
        return new Response(
          JSON.stringify({ ...body, unverifiedSessions: [{ sessionId: "sess_damaged", code: "session_marker_invalid" }] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return res;
    };
    const zeroUnverified = terminal(world.dir, { fetch: unverifiedFetch });
    expect(await runDecideCommand([], zeroUnverified.io)).toBe(1);
    expect(zeroUnverified.err.join("")).toContain("Incomplete discovery");
    expect(zeroUnverified.err.join("")).toContain("sess_damaged");

    await wOk.call("present_options", {
      title: "Sole open card",
      context: "Must disable auto-select when unverified or evicted sibling exists",
      options: SAMPLE_OPTIONS,
    });
    const oneUnverified = terminal(world.dir, { answers: ["q"], fetch: unverifiedFetch });
    expect(await runDecideCommand([], oneUnverified.io)).toBe(1);
    expect(oneUnverified.out.join("")).toContain("Open decision cards (1, partial discovery)");

    // 2. Evicted session returning 200 { sessionId: null, artifacts: [] } -> warns and disables auto-select.
    const wEvict = await world.wrapper("sess_evicted");
    const evictedFetch: typeof fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      if (String(input).endsWith("/api/state") && headers.get("X-Session-Id") === wEvict.sessionId) {
        return new Response(
          JSON.stringify({ sessionId: null, artifacts: [], comments: [], decisions: [] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return globalThis.fetch(input, init);
    };
    const oneEvicted = terminal(world.dir, { answers: ["q"], fetch: evictedFetch });
    expect(await runDecideCommand([], oneEvicted.io)).toBe(1);
    expect(oneEvicted.err.join("")).toContain("Incomplete discovery");
    expect(oneEvicted.err.join("")).toContain("evicted or closed");
    expect(oneEvicted.out.join("")).toContain("Open decision cards (1, partial discovery)");
  });

  it("refuses missing DecisionRecord, wrong artifact type, and evicted backing both in CLI and HTTP mutation routes", async () => {
    world = new StanceWorld("dp-decide-record-check-");
    world.daemon.writeDaemonInfo(FAKE_PORT);
    const w = await world.wrapper("sess_rec_check");
    const store = world.store(w.sessionId);

    // 1. Decision artifact with NO DecisionRecord.
    store.createArtifact({
      id: "art_orphan_dec",
      type: "decision",
      title: "Orphan artifact decision",
      content: { decisionId: "dec_orphan", context: "Missing record", options: SAMPLE_OPTIONS },
    });

    // 2. DecisionRecord pointing to a non-decision ("plan") artifact.
    store.createArtifact({
      id: "art_wrong_plan",
      type: "plan",
      title: "Actually a plan",
      content: { summary: "Not a decision", steps: [] },
    });
    store.recordDecisionRequest({
      decisionId: "dec_wrong_type",
      artifactId: "art_wrong_plan",
      context: "Wrong backing type",
      options: SAMPLE_OPTIONS,
    });

    // Neither invalid card appears in CLI discovery, and explicit IDs fail cleanly.
    const listAll = terminal(world.dir);
    expect(await runDecideCommand([], listAll.io)).toBe(0);
    expect(listAll.out.join("")).toContain("No open decision cards found");

    const explicitOrphan = terminal(world.dir);
    expect(await runDecideCommand(["dec_orphan"], explicitOrphan.io)).toBe(1);
    expect(explicitOrphan.err.join("")).toMatch(/no active decision record/i);

    const explicitWrongType = terminal(world.dir);
    expect(await runDecideCommand(["dec_wrong_type"], explicitWrongType.io)).toBe(1);
    expect(explicitWrongType.err.join("")).toMatch(/instead of a decision card/i);

    // Direct HTTP routes refuse with 409 decision_record_missing and zero side-effects.
    for (const badId of ["dec_orphan", "dec_wrong_type"]) {
      const pickRes = await world.publicRequest(`/api/decisions/${badId}`, {
        method: "POST",
        headers: { "X-Session-Id": w.sessionId },
        body: JSON.stringify({ optionId: "opt_sqlite", requireDecisionRecord: true }),
      });
      expect(pickRes.status).toBe(409);
      expect(await pickRes.json()).toMatchObject({ code: "decision_record_missing" });

      const rejectRes = await world.publicRequest(`/api/decisions/${badId}/reject`, {
        method: "POST",
        headers: { "X-Session-Id": w.sessionId },
        body: JSON.stringify({ feedback: "Should be refused cleanly" }),
      });
      expect(rejectRes.status).toBe(409);
      expect(await rejectRes.json()).toMatchObject({ code: "decision_record_missing" });
    }

    const after = store.getFullState();
    expect(after.artifacts.find((a) => a.id === "art_orphan_dec")?.status).toBe("draft");
    expect(after.artifacts.find((a) => a.id === "art_wrong_plan")?.status).toBe("draft");
    expect(after.comments).toHaveLength(0);
    expect(after.sessionMemory.rejectedApproaches).toHaveLength(0);
  });
});

describe("deeppairing decide — R3 collision, partial-flush recovery, stance recovery & legacy compat", () => {
  const liveOwner = () =>
    JSON.stringify({ ...ownLockIdentity()!, pid: process.ppid, processStartTime: null, createdAt: new Date().toISOString(), nonce: "r3-lock" });

  it("refuses cross-card requestId reuse before mutation and preserves the first card's feedback across flush and reopen", async () => {
    world = new StanceWorld("dp-decide-card-collision-");
    world.daemon.writeDaemonInfo(FAKE_PORT);
    const w = await world.wrapper("sess_collision");
    await w.call("present_options", { title: "First Card", context: "Card 1", options: SAMPLE_OPTIONS });
    await w.call("present_options", { title: "Second Card", context: "Card 2", options: SAMPLE_OPTIONS });
    const store = world.store(w.sessionId);
    const [d1, d2] = store.getFullState().decisions;
    const sharedReqId = randomUUID().toLowerCase();

    const okFirst = await world.publicRequest(`/api/decisions/${d1!.decisionId}/reject`, {
      method: "POST",
      headers: { "X-Session-Id": w.sessionId },
      body: JSON.stringify({ feedback: "Keep Card 1 feedback intact", concept: "card one pattern", requestId: sharedReqId }),
    });
    expect(okFirst.status).toBe(200);

    // Reusing the exact same requestId on a DIFFERENT card must be refused cleanly without mutating or deleting Card 1's comment.
    const collideSecond = await world.publicRequest(`/api/decisions/${d2!.decisionId}/reject`, {
      method: "POST",
      headers: { "X-Session-Id": w.sessionId },
      body: JSON.stringify({ feedback: "Colliding attempt on Card 2", requestId: sharedReqId }),
    });
    expect(collideSecond.status).toBe(409);
    expect(await collideSecond.json()).toMatchObject({ code: "request_id_conflict" });

    await store.forceFlush();
    await world.restart();
    const wRe = await world.wrapper(w.sessionId);

    const reopened = world.store(wRe.sessionId).getFullState();
    const card1After = reopened.artifacts.find((a) => a.id === d1!.artifactId)!;
    const card2After = reopened.artifacts.find((a) => a.id === d2!.artifactId)!;
    expect(card1After.status).toBe("rejected");
    expect(reopened.comments.filter((c) => c.target.artifactId === d1!.artifactId && c.verdictFeedback)).toHaveLength(1);
    expect(reopened.comments.find((c) => c.id === `cmt_dec_rej_${sharedReqId}`)?.content).toBe("Keep Card 1 feedback intact");
    expect(card2After.status).toBe("draft");
    expect(reopened.comments.filter((c) => c.target.artifactId === d2!.artifactId)).toHaveLength(0);
  });

  it("compensates partial collection writes on failure and fails closed on torn missing-record readback", async () => {
    world = new StanceWorld("dp-decide-partial-flush-");
    world.daemon.writeDaemonInfo(FAKE_PORT);
    const w = await world.wrapper("sess_partial_rw");
    await w.call("present_options", { title: "Partial write guard", context: "Compensating write failure", options: SAMPLE_OPTIONS });
    const store = world.store(w.sessionId);
    await store.forceFlush();
    const d = store.getFullState().decisions[0]!;

    // 1. Replace comments.json with a directory so comments.json write throws EISDIR AFTER decisions.json wrote -> must roll back disk and memory.
    const sessDir = path.join(world.dir, ".deeppairing", "sessions", w.sessionId);
    const commentsPath = path.join(sessDir, "comments.json");
    fs.rmSync(commentsPath, { force: true });
    fs.mkdirSync(commentsPath);

    let errStatus = 0;
    try {
      const res = await world.publicRequest(`/api/decisions/${d.decisionId}/reject`, {
        method: "POST",
        headers: { "X-Session-Id": w.sessionId },
        body: JSON.stringify({ feedback: "Must compensate partial write", requestId: randomUUID().toLowerCase() }),
      });
      errStatus = res.status;
    } finally {
      fs.rmdirSync(commentsPath);
    }
    expect(errStatus).toBe(500);

    await world.restart();
    const wRe1 = await world.wrapper(w.sessionId);
    const afterRestart = world.store(wRe1.sessionId).getFullState();
    expect(afterRestart.artifacts.find((a) => a.id === d.artifactId)?.status).toBe("draft");
    expect(afterRestart.decisions[0]!.rejection).toBeUndefined();
    expect(afterRestart.comments).toHaveLength(0);

    // 2. Torn crash state on disk: artifact rejected + comment present, but decisions.json lacks rejection record -> readback fails closed.
    const tornId = randomUUID().toLowerCase();
    const tornCmtId = `cmt_dec_rej_${tornId}`;
    const artDiskPath = path.join(sessDir, "artifacts.json");
    const cmtDiskPath = path.join(sessDir, "comments.json");
    const diskArts = JSON.parse(fs.readFileSync(artDiskPath, "utf8")) as Array<Record<string, unknown>>;
    diskArts[0]!.status = "rejected";
    diskArts[0]!.statusHistory = [{ status: "rejected", at: new Date().toISOString(), reason: "ui_reject_button", feedbackCommentId: tornCmtId }];
    fs.writeFileSync(artDiskPath, JSON.stringify(diskArts, null, 2));
    fs.writeFileSync(cmtDiskPath, JSON.stringify([{
      id: tornCmtId, sessionId: w.sessionId, target: { artifactId: d.artifactId }, parentCommentId: null,
      author: "human", content: "Torn crash feedback", createdAt: new Date().toISOString(), verdictFeedback: true,
    }], null, 2));
    await world.restart();
    const wRe2 = await world.wrapper(w.sessionId);

    const replayTorn = await world.publicRequest(`/api/decisions/${d.decisionId}/reject`, {
      method: "POST",
      headers: { "X-Session-Id": wRe2.sessionId },
      body: JSON.stringify({ feedback: "Torn crash feedback", requestId: tornId }),
    });
    expect(replayTorn.status).toBe(409);
    expect(world.store(wRe2.sessionId).getFullState().sessionMemory.rejectedApproaches).toHaveLength(0);
  });

  it("recovers a durable rejection whose stance write failed via interactive `deeppairing decide`", async () => {
    world = new StanceWorld("dp-decide-stance-recover-");
    world.daemon.writeDaemonInfo(FAKE_PORT);
    const w = await world.wrapper("sess_recover_stance");
    await w.call("present_options", {
      title: "Recoverable framing card",
      context: "Reject succeeds durably while preferences lock is held",
      options: SAMPLE_OPTIONS,
    });
    const store = world.store(w.sessionId);
    await store.forceFlush();
    const d = store.getFullState().decisions[0]!;

    const prefsLock = path.join(world.dir, ".deeppairing", "preferences.json.lock");
    fs.writeFileSync(prefsLock, liveOwner());
    const first = terminal(world.dir, { answers: ["r", "Keep this single-process", "external broker cluster", "reject"] });
    expect(await runDecideCommand([d.decisionId], first.io)).toBe(1);
    expect(first.err.join("")).toContain("remembered stance failed");
    expect(store.getFullState().decisions[0]!.rejection?.stancePending).toBe(true);
    expect(store.getFullState().sessionMemory.rejectedApproaches).toHaveLength(0);

    if (fs.existsSync(prefsLock)) fs.unlinkSync(prefsLock);

    // Re-running decide discovers the pending stance save even with no open draft cards and recovers it on confirm.
    const recoverRun = terminal(world.dir, { answers: ["recover"] });
    expect(await runDecideCommand([], recoverRun.io)).toBe(0);
    expect(recoverRun.out.join("")).toContain("Saved pending remembered stance");

    const afterRecover = store.getFullState();
    expect(afterRecover.decisions[0]!.rejection?.stancePending).toBeUndefined();
    expect(afterRecover.sessionMemory.rejectedApproaches).toHaveLength(1);
    expect(afterRecover.sessionMemory.rejectedApproaches[0]).toMatchObject({
      concept: "external broker cluster",
      reason: "Keep this single-process",
    });
  });

  it("fails fast with zero writes on a pre-upgrade daemon returning 404 for /pick", async () => {
    world = new StanceWorld("dp-decide-legacy-daemon-");
    world.daemon.writeDaemonInfo(FAKE_PORT);
    const w = await world.wrapper("sess_legacy");
    await w.call("present_options", {
      title: "Legacy compat card",
      context: "Old daemon lacks dedicated /pick route",
      options: SAMPLE_OPTIONS,
    });
    const store = world.store(w.sessionId);
    await store.forceFlush();
    const d = store.getFullState().decisions[0]!;

    const calls: string[] = [];
    const legacyFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (init?.method === "POST") calls.push(url);
      if (init?.method === "POST" && url.endsWith(`/api/decisions/${d.decisionId}/pick`)) {
        // Pre-upgrade daemon only knows /api/decisions/:id (which would ignore requireDecisionRecord).
        return new Response("Not Found", { status: 404 });
      }
      return globalThis.fetch(input, init);
    };

    const t = terminal(world.dir, { answers: ["1", "local sqlite", "decide"], fetch: legacyFetch });
    expect(await runDecideCommand([d.decisionId], t.io)).toBe(1);
    expect(calls.some((u) => u.endsWith(`/api/decisions/${d.decisionId}/pick`))).toBe(true);
    expect(calls.some((u) => u.endsWith(`/api/decisions/${d.decisionId}`))).toBe(false);
    expect(t.out.join("")).not.toContain("✓ Decided");
    expect(t.err.join("")).toContain("/pick returned 404");
    expect(store.getDecision(d.decisionId)?.response).toBeUndefined();
    expect(store.getFullState().artifacts[0]!.status).toBe("draft");
  });

  it("refuses mismatched or bare 2xx receipts on /pick, /reject, and stance recovery", async () => {
    world = new StanceWorld("dp-decide-bad-receipt-");
    world.daemon.writeDaemonInfo(FAKE_PORT);
    const w = await world.wrapper("sess_bad_receipt");
    await w.call("present_options", {
      title: "Receipt verification card",
      context: "Verify client never trusts bare or swapped 2xx receipts",
      options: SAMPLE_OPTIONS,
    });
    const store = world.store(w.sessionId);
    const d = store.getFullState().decisions[0]!;

    const forgedPickFetch: typeof fetch = async (input, init) => {
      if (init?.method === "POST" && String(input).endsWith(`/api/decisions/${d.decisionId}/pick`)) {
        return new Response(JSON.stringify({ status: "resolved", decisionId: d.decisionId }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return globalThis.fetch(input, init);
    };
    const pickRun = terminal(world.dir, { answers: ["1", "", "decide"], fetch: forgedPickFetch });
    expect(await runDecideCommand([d.decisionId], pickRun.io)).toBe(1);
    expect(pickRun.out.join("")).not.toContain("✓ Decided");
    expect(pickRun.err.join("")).toContain("Outcome unknown");

    const forgedRejectFetch: typeof fetch = async (input, init) => {
      if (init?.method === "POST" && String(input).endsWith(`/api/decisions/${d.decisionId}/reject`)) {
        return new Response(JSON.stringify({
          status: "rejected",
          decisionId: "dec_wrong_card",
          artifactId: d.artifactId,
          requestId: "00000000-0000-0000-0000-000000000000",
          feedbackCommentId: "cmt_wrong",
        }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return globalThis.fetch(input, init);
    };
    const rejectRun = terminal(world.dir, { answers: ["r", "No shared cluster", "", "reject"], fetch: forgedRejectFetch });
    expect(await runDecideCommand([d.decisionId], rejectRun.io)).toBe(1);
    expect(rejectRun.out.join("")).not.toContain("✓ Rejected");
    expect(rejectRun.err.join("")).toContain("Outcome unknown");
  });

  it("keeps completed replay read-only so recover -> retire -> replay never resurrects a retired stance", async () => {
    world = new StanceWorld("dp-decide-retire-replay-");
    world.daemon.writeDaemonInfo(FAKE_PORT);
    const w = await world.wrapper("sess_retire_replay");
    await w.call("present_options", {
      title: "Retire replay card",
      context: "Replay of completed rejection must not re-add retired stance",
      options: SAMPLE_OPTIONS,
    });
    const store = world.store(w.sessionId);
    await store.forceFlush();
    const d = store.getFullState().decisions[0]!;
    const reqId = randomUUID().toLowerCase();

    const prefsLock = path.join(world.dir, ".deeppairing", "preferences.json.lock");
    fs.writeFileSync(prefsLock, liveOwner());
    const pendingRes = await world.publicRequest(`/api/decisions/${d.decisionId}/reject`, {
      method: "POST",
      headers: { "X-Session-Id": w.sessionId },
      body: JSON.stringify({ feedback: "Keep embedded store", concept: "external broker", requestId: reqId }),
    });
    expect(pendingRes.status).toBe(503);
    if (fs.existsSync(prefsLock)) fs.unlinkSync(prefsLock);

    const recoverRun = terminal(world.dir, { answers: ["recover"] });
    expect(await runDecideCommand([d.decisionId], recoverRun.io)).toBe(0);
    expect(store.getFullState().sessionMemory.rejectedApproaches).toHaveLength(1);

    const savedRow = store.getFullState().sessionMemory.rejectedApproaches[0]!;
    const retire = store.retireStance(stanceIdOf(savedRow));
    expect(retire.status).toBe("retired");
    expect(store.getFullState().sessionMemory.rejectedApproaches).toHaveLength(0);

    const replayRes = await world.publicRequest(`/api/decisions/${d.decisionId}/reject`, {
      method: "POST",
      headers: { "X-Session-Id": w.sessionId },
      body: JSON.stringify({ feedback: "Keep embedded store", concept: "external broker", requestId: reqId }),
    });
    expect(replayRes.status).toBe(200);
    expect(await replayRes.json()).toMatchObject({
      status: "rejected",
      alreadyRejected: true,
      decisionId: d.decisionId,
      artifactId: d.artifactId,
      requestId: reqId,
    });
    expect(store.getFullState().sessionMemory.rejectedApproaches).toHaveLength(0);
  });

  it("fails recovery loudly when durable settlement lock is busy and preserves stancePending on disk", async () => {
    world = new StanceWorld("dp-decide-settle-lock-");
    world.daemon.writeDaemonInfo(FAKE_PORT);
    const w = await world.wrapper("sess_settle_lock");
    await w.call("present_options", {
      title: "Settlement lock card",
      context: "Settlement flush failure must fail before 200",
      options: SAMPLE_OPTIONS,
    });
    const store = world.store(w.sessionId);
    await store.forceFlush();
    const d = store.getFullState().decisions[0]!;
    const reqId = randomUUID().toLowerCase();

    const prefsLock = path.join(world.dir, ".deeppairing", "preferences.json.lock");
    fs.writeFileSync(prefsLock, liveOwner());
    const r1 = await world.publicRequest(`/api/decisions/${d.decisionId}/reject`, {
      method: "POST",
      headers: { "X-Session-Id": w.sessionId },
      body: JSON.stringify({ feedback: "Avoid broker dependency", concept: "broker cluster", requestId: reqId }),
    });
    expect(r1.status).toBe(503);
    if (fs.existsSync(prefsLock)) fs.unlinkSync(prefsLock);

    const flushLock = path.join(world.dir, ".deeppairing", "sessions", w.sessionId, ".flush.lock");
    fs.writeFileSync(flushLock, liveOwner());
    const lockedRecover = await world.publicRequest(`/api/decisions/${d.decisionId}/reject`, {
      method: "POST",
      headers: { "X-Session-Id": w.sessionId },
      body: JSON.stringify({ feedback: "Avoid broker dependency", concept: "broker cluster", requestId: reqId }),
    });
    expect(lockedRecover.status).toBe(503);
    const lockedBody = await lockedRecover.json() as { code?: string; stancePending?: boolean };
    expect(lockedBody.code).toBe("lock_busy");
    expect(lockedBody.stancePending).toBe(true);
    expect(store.getDecision(d.decisionId)?.rejection?.stancePending).toBe(true);

    if (fs.existsSync(flushLock)) fs.unlinkSync(flushLock);
    await world.restart();
    const wRe = await world.wrapper(w.sessionId);
    const reStore = world.store(wRe.sessionId);
    expect(reStore.getDecision(d.decisionId)?.rejection?.stancePending).toBe(true);
    expect(reStore.getDecision(d.decisionId)?.rejection?.stanceRecordedAt).toBeUndefined();

    // Retire the already-saved stance while settlement is still pending, reopen, and retry recovery:
    // retry must clear stancePending without resurrecting the human-retired stance.
    const savedRow = reStore.getFullState().sessionMemory.rejectedApproaches[0]!;
    expect(reStore.retireStance(stanceIdOf(savedRow)).status).toBe("retired");
    expect(reStore.getFullState().sessionMemory.rejectedApproaches).toHaveLength(0);

    await world.restart();
    const wRe2 = await world.wrapper(w.sessionId);
    const retryAfterRetire = terminal(world.dir, { answers: ["recover"] });
    expect(await runDecideCommand([d.decisionId], retryAfterRetire.io)).toBe(0);
    expect(world.store(wRe2.sessionId).getDecision(d.decisionId)?.rejection?.stancePending).toBeUndefined();
    expect(world.store(wRe2.sessionId).getDecision(d.decisionId)?.rejection?.stanceRecordedAt).toBeDefined();
    expect(world.store(wRe2.sessionId).getFullState().sessionMemory.rejectedApproaches).toHaveLength(0);
    expect(Object.keys(getGlobalStore().exportLedger().concepts)).toHaveLength(0);
  });

  it("detects and persists stance_collision across distinct cards with same title (fresh and recovery)", async () => {
    world = new StanceWorld("dp-decide-stance-collision-");
    world.daemon.writeDaemonInfo(FAKE_PORT);
    const w = await world.wrapper("sess_collision");
    await w.call("present_options", {
      title: "Shared Gate Title",
      context: "First card context",
      options: SAMPLE_OPTIONS,
    });
    await w.call("present_options", {
      title: "Shared Gate Title",
      context: "Second card context",
      options: SAMPLE_OPTIONS,
    });
    await w.call("present_options", {
      title: "Shared Gate Title",
      context: "Third card recovery collision context",
      options: SAMPLE_OPTIONS,
    });
    const store = world.store(w.sessionId);
    await store.forceFlush();
    const [d1, d2, d3] = store.getFullState().decisions;

    // Leave d3 stancePending while preferences.json is locked before d1 writes the shared title.
    const prefsLock = path.join(world.dir, ".deeppairing", "preferences.json.lock");
    fs.writeFileSync(prefsLock, liveOwner());
    const r3Req = randomUUID().toLowerCase();
    const r3Pending = await world.publicRequest(`/api/decisions/${d3!.decisionId}/reject`, {
      method: "POST",
      headers: { "X-Session-Id": w.sessionId },
      body: JSON.stringify({
        feedback: "Third colliding reason",
        concept: "third concept label",
        requestId: r3Req,
      }),
    });
    expect(r3Pending.status).toBe(503);
    if (fs.existsSync(prefsLock)) fs.unlinkSync(prefsLock);

    const r1 = await world.publicRequest(`/api/decisions/${d1!.decisionId}/reject`, {
      method: "POST",
      headers: { "X-Session-Id": w.sessionId },
      body: JSON.stringify({
        feedback: "First reason keeps embedded engine",
        concept: "first concept label",
        requestId: randomUUID().toLowerCase(),
      }),
    });
    expect(r1.status).toBe(200);

    // Fresh reject on second card sharing title with different concept & reason returns 409 stance_collision.
    const r2Req = randomUUID().toLowerCase();
    const r2 = await world.publicRequest(`/api/decisions/${d2!.decisionId}/reject`, {
      method: "POST",
      headers: { "X-Session-Id": w.sessionId },
      body: JSON.stringify({
        feedback: "Second different reason",
        concept: "second concept label",
        requestId: r2Req,
      }),
    });
    expect(r2.status).toBe(409);
    const r2Body = await r2.json() as { code?: string; rejected?: boolean; stanceCollision?: { title?: string } };
    expect(r2Body.code).toBe("stance_collision");
    expect(r2Body.rejected).toBe(true);
    expect(r2Body.stanceCollision?.title).toBe("Shared Gate Title");
    expect(store.getDecision(d2!.decisionId)?.rejection?.stancePending).toBeUndefined();
    expect(store.getDecision(d2!.decisionId)?.rejection?.stanceCollision?.incomingConcept).toBe("second concept label");
    expect(store.getFullState().sessionMemory.rejectedApproaches).toHaveLength(1);
    expect(store.getFullState().sessionMemory.rejectedApproaches[0]?.concept).toBe("first concept label");

    // Replay returns 409 stance_collision deterministically without overwriting.
    const r2Replay = await world.publicRequest(`/api/decisions/${d2!.decisionId}/reject`, {
      method: "POST",
      headers: { "X-Session-Id": w.sessionId },
      body: JSON.stringify({
        feedback: "Second different reason",
        concept: "second concept label",
        requestId: r2Req,
      }),
    });
    expect(r2Replay.status).toBe(409);
    expect((await r2Replay.json() as { code?: string }).code).toBe("stance_collision");

    // Recovery collision on third card also returns 409 stance_collision cleanly.
    const r3Recover = await world.publicRequest(`/api/decisions/${d3!.decisionId}/reject`, {
      method: "POST",
      headers: { "X-Session-Id": w.sessionId },
      body: JSON.stringify({
        feedback: "Third colliding reason",
        concept: "third concept label",
        requestId: r3Req,
      }),
    });
    expect(r3Recover.status).toBe(409);
    expect((await r3Recover.json() as { code?: string }).code).toBe("stance_collision");
  });

  it("compensates mid-flush failures after_decisions and after_comments and preserves unrelated flushTimer", async () => {
    world = new StanceWorld("dp-decide-midflush-fault-");
    world.daemon.writeDaemonInfo(FAKE_PORT);
    const w = await world.wrapper("sess_midflush");
    await w.call("present_options", {
      title: "Unrelated card",
      context: "Holds unrelated comment",
      options: SAMPLE_OPTIONS,
    });
    await w.call("present_options", {
      title: "Mid-flush fault card",
      context: "Tests compensation between decisions, comments, and artifacts writes",
      options: SAMPLE_OPTIONS,
    });
    const store = world.store(w.sessionId);
    await store.forceFlush();
    const stateInit = store.getFullState();
    const unrelatedArt = stateInit.artifacts.find((a) => a.title === "Unrelated card")!;
    const dUnrelated = stateInit.decisions.find((x) => x.artifactId === unrelatedArt.id)!;
    const faultArt = stateInit.artifacts.find((a) => a.title === "Mid-flush fault card")!;
    const d = stateInit.decisions.find((x) => x.artifactId === faultArt.id)!;
    const sessDir = path.join(world.dir, ".deeppairing", "sessions", w.sessionId);

    // Queue an unrelated debounced comment right before a failing commitDecisionRejection.
    const unrelatedCmt = store.addComment({
      id: "cmt_unrelated_timer",
      artifactId: dUnrelated.artifactId,
      content: "Must still flush later",
      author: "human",
    });
    store.setDecisionRejectionCommitFaultForTest((stage) => {
      if (stage === "after_decisions") throw new Error("injected fault after decisions");
    });
    const fail1 = await world.publicRequest(`/api/decisions/${d.decisionId}/reject`, {
      method: "POST",
      headers: { "X-Session-Id": w.sessionId },
      body: JSON.stringify({ feedback: "Fault after decisions", requestId: randomUUID().toLowerCase() }),
    });
    expect(fail1.status).toBe(500);
    expect(store.getDecision(d.decisionId)?.rejection).toBeUndefined();
    const diskDecs1 = JSON.parse(fs.readFileSync(path.join(sessDir, "decisions.json"), "utf8")) as Array<{ decisionId: string; rejection?: unknown }>;
    expect(diskDecs1.find((x) => x.decisionId === d.decisionId)?.rejection).toBeUndefined();
    expect(JSON.parse(fs.readFileSync(path.join(sessDir, "artifacts.json"), "utf8")).find((a: { id: string }) => a.id === d.artifactId)?.status).toBe("draft");

    // Wait past debounce interval to prove unrelated flushTimer survived commitDecisionRejection failure.
    await new Promise((r) => setTimeout(r, 250));
    const diskCmtsAfterDelay = JSON.parse(fs.readFileSync(path.join(sessDir, "comments.json"), "utf8")) as Array<{ id: string }>;
    expect(diskCmtsAfterDelay.some((c) => c.id === unrelatedCmt.id)).toBe(true);

    // Now fail at after_comments and confirm BOTH decisions.json and comments.json are compensated.
    store.setDecisionRejectionCommitFaultForTest((stage) => {
      if (stage === "after_comments") throw new Error("injected fault after comments");
    });
    const fail2Req = randomUUID().toLowerCase();
    const fail2 = await world.publicRequest(`/api/decisions/${d.decisionId}/reject`, {
      method: "POST",
      headers: { "X-Session-Id": w.sessionId },
      body: JSON.stringify({ feedback: "Fault after comments", requestId: fail2Req }),
    });
    expect(fail2.status).toBe(500);
    expect(store.getDecision(d.decisionId)?.rejection).toBeUndefined();
    const diskDecs2 = JSON.parse(fs.readFileSync(path.join(sessDir, "decisions.json"), "utf8")) as Array<{ decisionId: string; rejection?: unknown }>;
    expect(diskDecs2.find((x) => x.decisionId === d.decisionId)?.rejection).toBeUndefined();
    const diskCmtsAfterFail2 = JSON.parse(fs.readFileSync(path.join(sessDir, "comments.json"), "utf8")) as Array<{ id: string }>;
    expect(diskCmtsAfterFail2.some((c) => c.id === `cmt_dec_rej_${fail2Req}`)).toBe(false);

    // Clearing the fault lets rejection succeed cleanly.
    store.setDecisionRejectionCommitFaultForTest(null);
    const ok = await world.publicRequest(`/api/decisions/${d.decisionId}/reject`, {
      method: "POST",
      headers: { "X-Session-Id": w.sessionId },
      body: JSON.stringify({ feedback: "Retry succeeds cleanly", requestId: fail2Req }),
    });
    expect(ok.status).toBe(200);
  });

  it("reconciles torn SIGKILL prefix states (decisions only and decisions+comments before artifacts) on restart", async () => {
    world = new StanceWorld("dp-decide-prefix-reconcile-");
    world.daemon.writeDaemonInfo(FAKE_PORT);
    const w = await world.wrapper("sess_prefix_reconcile");
    await w.call("present_options", {
      title: "Prefix reconciliation card",
      context: "Reopen strips uncommitted rejection prefixes cleanly",
      options: SAMPLE_OPTIONS,
    });
    const store = world.store(w.sessionId);
    await store.forceFlush();
    const d = store.getFullState().decisions[0]!;
    const sessDir = path.join(world.dir, ".deeppairing", "sessions", w.sessionId);
    const decPath = path.join(sessDir, "decisions.json");
    const cmtPath = path.join(sessDir, "comments.json");

    // Prefix 1: decisions.json has uncommitted rejection while artifacts.json is still draft and comments.json is empty.
    const crashReq1 = randomUUID().toLowerCase();
    const decs1 = JSON.parse(fs.readFileSync(decPath, "utf8")) as Array<Record<string, unknown>>;
    decs1[0]!.rejection = {
      requestId: crashReq1,
      feedbackCommentId: `cmt_dec_rej_${crashReq1}`,
      feedback: "Crashed after decisions write",
      rejectedAt: new Date().toISOString(),
      stancePending: true,
    };
    fs.writeFileSync(decPath, JSON.stringify(decs1, null, 2));
    await world.restart();
    const wRe1 = await world.wrapper(w.sessionId);
    expect(world.store(wRe1.sessionId).getDecision(d.decisionId)?.rejection).toBeUndefined();
    expect(JSON.parse(fs.readFileSync(decPath, "utf8"))[0]?.rejection).toBeUndefined();

    // Prefix 2: decisions.json AND comments.json wrote orphan verdictFeedback comment before artifacts.json stayed draft.
    const crashReq2 = randomUUID().toLowerCase();
    const orphanCmtId = `cmt_dec_rej_${crashReq2}`;
    const decs2 = JSON.parse(fs.readFileSync(decPath, "utf8")) as Array<Record<string, unknown>>;
    decs2[0]!.rejection = {
      requestId: crashReq2,
      feedbackCommentId: orphanCmtId,
      feedback: "Crashed after comments write",
      rejectedAt: new Date().toISOString(),
      stancePending: true,
    };
    fs.writeFileSync(decPath, JSON.stringify(decs2, null, 2));
    fs.writeFileSync(cmtPath, JSON.stringify([{
      id: orphanCmtId,
      sessionId: w.sessionId,
      target: { artifactId: d.artifactId },
      parentCommentId: null,
      author: "human",
      content: "Crashed after comments write",
      createdAt: new Date().toISOString(),
      verdictFeedback: true,
    }], null, 2));

    await world.restart();
    const wRe2 = await world.wrapper(w.sessionId);
    const reStore2 = world.store(wRe2.sessionId);
    expect(reStore2.getDecision(d.decisionId)?.rejection).toBeUndefined();
    expect(reStore2.getFullState().comments.some((c) => c.id === orphanCmtId)).toBe(false);
    expect(JSON.parse(fs.readFileSync(decPath, "utf8"))[0]?.rejection).toBeUndefined();
    expect(JSON.parse(fs.readFileSync(cmtPath, "utf8"))).toHaveLength(0);

    // Card remains cleanly actionable via decide after reopen reconciliation.
    const t = terminal(world.dir, { answers: ["r", "Recovered cleanly after SIGKILL", "", "reject"] });
    expect(await runDecideCommand([d.decisionId], t.io)).toBe(0);
    expect(t.out.join("")).toContain("✓ Rejected decision card");
  });

  it("reconciles second writable store under flush lock safely across live commits, torn prefixes, and legacy artifactId links", async () => {
    world = new StanceWorld("dp-decide-second-writer-");
    world.daemon.writeDaemonInfo(FAKE_PORT);
    const w = await world.wrapper("sess_second_writer");
    await w.call("present_options", {
      title: "Concurrent open store card",
      context: "Store B opens during Store A commit right after comments.json",
      options: SAMPLE_OPTIONS,
    });
    await w.call("present_options", {
      title: "Unrelated target card",
      context: "Receives unrelated comment on Store B",
      options: SAMPLE_OPTIONS,
    });
    const storeA = world.store(w.sessionId);
    await storeA.forceFlush();
    const state0 = storeA.getFullState();
    const artTarget = state0.artifacts.find((a) => a.title === "Concurrent open store card")!;
    const dTarget = state0.decisions.find((x) => x.artifactId === artTarget.id)!;
    const artOther = state0.artifacts.find((a) => a.title === "Unrelated target card")!;
    const sessDir = path.join(world.dir, ".deeppairing", "sessions", w.sessionId);

    // Schedule A: open writable Store B right after comments.json while Store A holds .flush.lock, then let A finish.
    let storeB: FileStore | undefined;
    storeA.setDecisionRejectionCommitFaultForTest((stage) => {
      if (stage === "after_comments" && !storeB) {
        storeB = new FileStore(world.dir, w.sessionId);
      }
    });
    const liveReq = randomUUID().toLowerCase();
    const res = await world.publicRequest(`/api/decisions/${dTarget.decisionId}/reject`, {
      method: "POST",
      headers: { "X-Session-Id": w.sessionId },
      body: JSON.stringify({ feedback: "Committed concurrently with B opening", concept: "concurrent reject", requestId: liveReq }),
    });
    expect(res.status).toBe(200);
    storeA.setDecisionRejectionCommitFaultForTest(null);
    expect(storeB).toBeDefined();

    // Wait past B's bounded reconcile timer and flush an unrelated comment through B; A's feedback & status must survive.
    await new Promise((r) => setTimeout(r, 250));
    storeB!.addComment({
      id: "cmt_b_unrelated",
      artifactId: artOther.id,
      content: "Unrelated comment on Store B",
      author: "human",
    });
    storeB!.forceFlush();
    storeB!.dispose();

    await world.restart();
    const wAfterA = await world.wrapper(w.sessionId);
    const storeAfterA = world.store(wAfterA.sessionId);
    expect(storeAfterA.getDecision(dTarget.decisionId)?.rejection?.feedbackCommentId).toBe(`cmt_dec_rej_${liveReq}`);
    expect(storeAfterA.getFullState().artifacts.find((a) => a.id === artTarget.id)?.status).toBe("rejected");
    expect(storeAfterA.getCommentsForArtifact(artTarget.id).some((c) => c.id === `cmt_dec_rej_${liveReq}`)).toBe(true);
    expect(storeAfterA.getCommentsForArtifact(artOther.id).some((c) => c.id === "cmt_b_unrelated")).toBe(true);

    // Legacy backing artifact without embedded content.decisionId still counts as committed via DecisionRecord.artifactId.
    const artPath = path.join(sessDir, "artifacts.json");
    const legacyArts = JSON.parse(fs.readFileSync(artPath, "utf8")) as Array<{ id: string; content?: Record<string, unknown> }>;
    const legacyEntry = legacyArts.find((a) => a.id === artTarget.id)!;
    if (legacyEntry.content) delete legacyEntry.content.decisionId;
    fs.writeFileSync(artPath, JSON.stringify(legacyArts, null, 2));
    await world.restart();
    const wLegacy = await world.wrapper(w.sessionId);
    expect(world.store(wLegacy.sessionId).getDecision(dTarget.decisionId)?.rejection?.feedbackCommentId).toBe(`cmt_dec_rej_${liveReq}`);
    expect(world.store(wLegacy.sessionId).getCommentsForArtifact(artTarget.id).some((c) => c.id === `cmt_dec_rej_${liveReq}`)).toBe(true);

    // Schedule B: torn prefix left on disk under temporary .flush.lock contention -> cleans up once lock clears.
    const tornReq = randomUUID().toLowerCase();
    const tornCmtId = `cmt_dec_rej_${tornReq}`;
    const dOther = storeAfterA.getFullState().decisions.find((x) => x.artifactId === artOther.id)!;
    const decPath = path.join(sessDir, "decisions.json");
    const cmtPath = path.join(sessDir, "comments.json");
    const decDisk = JSON.parse(fs.readFileSync(decPath, "utf8")) as Array<Record<string, unknown>>;
    decDisk.find((x) => x.decisionId === dOther.decisionId)!.rejection = {
      requestId: tornReq,
      feedbackCommentId: tornCmtId,
      feedback: "Orphan torn rejection",
      rejectedAt: new Date().toISOString(),
      stancePending: true,
    };
    const cmtDisk = JSON.parse(fs.readFileSync(cmtPath, "utf8")) as Array<Record<string, unknown>>;
    cmtDisk.push({
      id: tornCmtId,
      sessionId: w.sessionId,
      target: { artifactId: artOther.id },
      parentCommentId: null,
      author: "human",
      content: "Orphan torn rejection",
      createdAt: new Date().toISOString(),
      verdictFeedback: true,
    });
    fs.writeFileSync(decPath, JSON.stringify(decDisk, null, 2));
    fs.writeFileSync(cmtPath, JSON.stringify(cmtDisk, null, 2));

    const flushLock = path.join(sessDir, ".flush.lock");
    fs.writeFileSync(flushLock, liveOwner());
    const storeB2 = new FileStore(world.dir, w.sessionId);
    if (fs.existsSync(flushLock)) fs.unlinkSync(flushLock);
    await new Promise((r) => setTimeout(r, 250));
    storeB2.dispose();

    await world.restart();
    const wFinal = await world.wrapper(w.sessionId);
    expect(world.store(wFinal.sessionId).getDecision(dOther.decisionId)?.rejection).toBeUndefined();
    expect(world.store(wFinal.sessionId).getCommentsForArtifact(artOther.id).some((c) => c.id === tornCmtId)).toBe(false);
  });

  it("prevents global ledger leak and local overwrite when two publishing sessions collide concurrently on the same title", async () => {
    world = new StanceWorld("dp-decide-pub-race-");
    world.daemon.writeDaemonInfo(FAKE_PORT);
    const wA = await world.wrapper("sess_pub_a");
    const wB = await world.wrapper("sess_pub_b");
    await wA.call("present_options", {
      title: "Published Race Title",
      context: "Session A card",
      options: SAMPLE_OPTIONS,
    });
    await wB.call("present_options", {
      title: "Published Race Title",
      context: "Session B card",
      options: SAMPLE_OPTIONS,
    });
    const storeA = world.store(wA.sessionId);
    const storeB = world.store(wB.sessionId);
    storeA.setGlobalLedgerPublish(true);
    await storeA.forceFlush();
    await storeB.forceFlush();
    const dA = storeA.getFullState().decisions[0]!;
    const dB = storeB.getFullState().decisions[0]!;

    const [resA, resB] = await Promise.all([
      world.publicRequest(`/api/decisions/${dA.decisionId}/reject`, {
        method: "POST",
        headers: { "X-Session-Id": wA.sessionId },
        body: JSON.stringify({
          feedback: "Reason alpha rejects shared broker",
          concept: "concept-alpha",
          requestId: randomUUID().toLowerCase(),
        }),
      }),
      world.publicRequest(`/api/decisions/${dB.decisionId}/reject`, {
        method: "POST",
        headers: { "X-Session-Id": wB.sessionId },
        body: JSON.stringify({
          feedback: "Reason beta uses different critique",
          concept: "concept-beta",
          requestId: randomUUID().toLowerCase(),
        }),
      }),
    ]);

    const statuses = [resA.status, resB.status].sort((x, y) => x - y);
    expect(statuses).toEqual([200, 409]);
    const winnerA = resA.status === 200;
    const loserRes = winnerA ? resB : resA;
    expect((await loserRes.json() as { code?: string }).code).toBe("stance_collision");

    const localRows = storeA.getFullState().sessionMemory.rejectedApproaches;
    expect(localRows).toHaveLength(1);
    const expectedWinnerConcept = winnerA ? "concept-alpha" : "concept-beta";
    const expectedLoserConcept = winnerA ? "concept-beta" : "concept-alpha";
    const expectedWinnerReason = winnerA ? "Reason alpha rejects shared broker" : "Reason beta uses different critique";
    expect(localRows[0]?.concept).toBe(expectedWinnerConcept);
    expect(localRows[0]?.reason).toBe(expectedWinnerReason);

    const globalConcepts = getGlobalStore().exportLedger().concepts;
    expect(Object.keys(globalConcepts)).toContain(expectedWinnerConcept);
    expect(Object.keys(globalConcepts)).not.toContain(expectedLoserConcept);
  });

  it("cleans orphan comments before removing rejection markers so interrupted repair finishes on second reopen and identical retry succeeds", async () => {
    world = new StanceWorld("dp-decide-repair-interrupt-");
    world.daemon.writeDaemonInfo(FAKE_PORT);
    const w = await world.wrapper("sess_repair_interrupt");
    await w.call("present_options", {
      title: "Interrupted repair card",
      context: "Crash between comments cleanup and decisions cleanup",
      options: SAMPLE_OPTIONS,
    });
    const store = world.store(w.sessionId);
    await store.forceFlush();
    const d = store.getFullState().decisions[0]!;
    const sessDir = path.join(world.dir, ".deeppairing", "sessions", w.sessionId);
    const decPath = path.join(sessDir, "decisions.json");
    const cmtPath = path.join(sessDir, "comments.json");
    const flushLock = path.join(sessDir, ".flush.lock");

    const retryReq = randomUUID().toLowerCase();
    const orphanCmtId = `cmt_dec_rej_${retryReq}`;
    const decDisk = JSON.parse(fs.readFileSync(decPath, "utf8")) as Array<Record<string, unknown>>;
    decDisk[0]!.rejection = {
      requestId: retryReq,
      feedbackCommentId: orphanCmtId,
      feedback: "Interrupted repair retry feedback",
      concept: "interrupt-repair-concept",
      rejectedAt: new Date().toISOString(),
      stancePending: true,
    };
    fs.writeFileSync(decPath, JSON.stringify(decDisk, null, 2));
    fs.writeFileSync(cmtPath, JSON.stringify([{
      id: orphanCmtId,
      sessionId: w.sessionId,
      target: { artifactId: d.artifactId },
      parentCommentId: null,
      author: "human",
      content: "Interrupted repair retry feedback",
      createdAt: new Date().toISOString(),
      verdictFeedback: true,
    }], null, 2));

    // Hold flush lock so storeRepair defers repair until fault hook is armed, then interrupt after comments cleanup.
    fs.writeFileSync(flushLock, liveOwner());
    const storeRepair = new FileStore(world.dir, w.sessionId);
    storeRepair.setDecisionRejectionRepairFaultForTest((stage) => {
      if (stage === "after_comments") throw new Error("stop between comments and decisions repair");
    });
    if (fs.existsSync(flushLock)) fs.unlinkSync(flushLock);
    expect(() => storeRepair.forceFlush()).toThrow("stop between comments and decisions repair");
    storeRepair.dispose();

    // Comments were cleaned first while decisions.json still retains the rejection marker for next reopen.
    expect(JSON.parse(fs.readFileSync(cmtPath, "utf8"))).toHaveLength(0);
    expect(JSON.parse(fs.readFileSync(decPath, "utf8"))[0]?.rejection?.feedbackCommentId).toBe(orphanCmtId);

    // Second reopen removes the leftover rejection marker, and an identical retry succeeds cleanly.
    await world.restart();
    const wRe = await world.wrapper(w.sessionId);
    expect(world.store(wRe.sessionId).getDecision(d.decisionId)?.rejection).toBeUndefined();
    expect(JSON.parse(fs.readFileSync(decPath, "utf8"))[0]?.rejection).toBeUndefined();

    const retryRes = await world.publicRequest(`/api/decisions/${d.decisionId}/reject`, {
      method: "POST",
      headers: { "X-Session-Id": wRe.sessionId },
      body: JSON.stringify({
        feedback: "Interrupted repair retry feedback",
        concept: "interrupt-repair-concept",
        requestId: retryReq,
      }),
    });
    expect(retryRes.status).toBe(200);
    expect(world.store(wRe.sessionId).getDecision(d.decisionId)?.rejection?.feedbackCommentId).toBe(orphanCmtId);
    expect(world.store(wRe.sessionId).getFullState().sessionMemory.rejectedApproaches).toHaveLength(1);
  });

  it("preserves concurrent unrelated comment additions across deferred repair, forceFlush, and reopen", async () => {
    world = new StanceWorld("dp-decide-repair-concurrent-y-");
    world.daemon.writeDaemonInfo(FAKE_PORT);
    const w = await world.wrapper("sess_concurrent_y");
    await w.call("present_options", {
      title: "Orphan X card",
      context: "Card holding torn orphan rejection",
      options: SAMPLE_OPTIONS,
    });
    await w.call("present_options", {
      title: "Unrelated comment Y card",
      context: "Card receiving valid comment Y while B waits for repair",
      options: SAMPLE_OPTIONS,
    });
    const storeA = world.store(w.sessionId);
    await storeA.forceFlush();
    const state0 = storeA.getFullState();
    const artX = state0.artifacts.find((a) => a.title === "Orphan X card")!;
    const dX = state0.decisions.find((x) => x.artifactId === artX.id)!;
    const artY = state0.artifacts.find((a) => a.title === "Unrelated comment Y card")!;
    const sessDir = path.join(world.dir, ".deeppairing", "sessions", w.sessionId);
    const decPath = path.join(sessDir, "decisions.json");
    const cmtPath = path.join(sessDir, "comments.json");
    const flushLock = path.join(sessDir, ".flush.lock");

    const orphanReq = randomUUID().toLowerCase();
    const orphanXId = `cmt_dec_rej_${orphanReq}`;
    const decDisk = JSON.parse(fs.readFileSync(decPath, "utf8")) as Array<Record<string, unknown>>;
    decDisk.find((x) => x.decisionId === dX.decisionId)!.rejection = {
      requestId: orphanReq,
      feedbackCommentId: orphanXId,
      feedback: "Orphan X feedback",
      rejectedAt: new Date().toISOString(),
      stancePending: true,
    };
    fs.writeFileSync(decPath, JSON.stringify(decDisk, null, 2));
    fs.writeFileSync(cmtPath, JSON.stringify([{
      id: orphanXId,
      sessionId: w.sessionId,
      target: { artifactId: artX.id },
      parentCommentId: null,
      author: "human",
      content: "Orphan X feedback",
      createdAt: new Date().toISOString(),
      verdictFeedback: true,
    }], null, 2));

    // Open B while lock is held (loads orphan X), then another writer appends valid unrelated comment Y before lock frees.
    fs.writeFileSync(flushLock, liveOwner());
    const storeB = new FileStore(world.dir, w.sessionId);
    const cmtDiskWithY = JSON.parse(fs.readFileSync(cmtPath, "utf8")) as Array<Record<string, unknown>>;
    cmtDiskWithY.push({
      id: "cmt_valid_concurrent_y",
      sessionId: w.sessionId,
      target: { artifactId: artY.id },
      parentCommentId: null,
      author: "human",
      content: "Unrelated valid comment Y",
      createdAt: new Date().toISOString(),
    });
    fs.writeFileSync(cmtPath, JSON.stringify(cmtDiskWithY, null, 2));
    if (fs.existsSync(flushLock)) fs.unlinkSync(flushLock);

    // Wait past B's repair timer and exercise B.forceFlush() + local addition + reopen.
    await new Promise((r) => setTimeout(r, 250));
    storeB.addComment({
      id: "cmt_local_on_b",
      artifactId: artY.id,
      content: "Local comment Z on B",
      author: "human",
    });
    storeB.forceFlush();
    storeB.dispose();

    await world.restart();
    const wRe = await world.wrapper(w.sessionId);
    const reStore = world.store(wRe.sessionId);
    expect(reStore.getDecision(dX.decisionId)?.rejection).toBeUndefined();
    const cmtsOnY = reStore.getCommentsForArtifact(artY.id).map((c) => c.id);
    expect(cmtsOnY).toContain("cmt_valid_concurrent_y");
    expect(cmtsOnY).toContain("cmt_local_on_b");
    expect(reStore.getCommentsForArtifact(artX.id).some((c) => c.id === orphanXId)).toBe(false);
  });

  it("saves distinct stances when two sessions reuse the same requestId on separate cards", async () => {
    world = new StanceWorld("dp-decide-same-reqid-sessions-");
    world.daemon.writeDaemonInfo(FAKE_PORT);
    const wA = await world.wrapper("sess_reqid_a");
    const wB = await world.wrapper("sess_reqid_b");
    await wA.call("present_options", {
      title: "Card Alpha Title",
      context: "First session card",
      options: SAMPLE_OPTIONS,
    });
    await wB.call("present_options", {
      title: "Card Beta Title",
      context: "Second session card",
      options: SAMPLE_OPTIONS,
    });
    const storeA = world.store(wA.sessionId);
    const storeB = world.store(wB.sessionId);
    await storeA.forceFlush();
    await storeB.forceFlush();
    const dA = storeA.getFullState().decisions[0]!;
    const dB = storeB.getFullState().decisions[0]!;
    const sharedReqId = randomUUID().toLowerCase();

    const rA = await world.publicRequest(`/api/decisions/${dA.decisionId}/reject`, {
      method: "POST",
      headers: { "X-Session-Id": wA.sessionId },
      body: JSON.stringify({
        feedback: "Reject alpha framing",
        concept: "alpha-only-concept",
        requestId: sharedReqId,
      }),
    });
    expect(rA.status).toBe(200);

    const rB = await world.publicRequest(`/api/decisions/${dB.decisionId}/reject`, {
      method: "POST",
      headers: { "X-Session-Id": wB.sessionId },
      body: JSON.stringify({
        feedback: "Reject beta framing",
        concept: "beta-only-concept",
        requestId: sharedReqId,
      }),
    });
    expect(rB.status).toBe(200);

    const savedConcepts = storeA.getFullState().sessionMemory.rejectedApproaches.map((r) => r.concept).sort();
    expect(savedConcepts).toEqual(["alpha-only-concept", "beta-only-concept"]);
  });
});
