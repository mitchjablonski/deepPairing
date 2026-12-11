/**
 * #620 — `deeppairing decide [decisionId]`: human-only interactive CLI for
 * inspecting open option cards on the live daemon and picking an option or
 * rejecting a card. Fakes, not mocks: backed by the real `StanceWorld` daemon
 * HTTP routes and `FileStore`.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FAKE_PORT, StanceWorld } from "../../daemon/__tests__/stance-exceptions.harness.js";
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

    // Too-short feedback fails before sending anything.
    const tooShort = terminal(world.dir, { answers: ["r", "no"] });
    expect(await runDecideCommand([], tooShort.io)).toBe(1);
    expect(tooShort.err.join("")).toContain("3–280 characters is required");

    const store = world.store(w.sessionId);
    const decision = store.getFullState().decisions[0]!;

    // Valid reject writes rejected status + framing stance.
    const valid = terminal(world.dir, {
      answers: ["r", "Keep state in-process only", "distributed cache", "reject"],
    });
    expect(await runDecideCommand([], valid.io)).toBe(0);
    expect(valid.out.join("")).toContain("Rejected decision card");

    const stateAfter = store.getFullState();
    expect(stateAfter.artifacts.find((a) => a.id === decision.artifactId)?.status).toBe("rejected");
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

    // Pick card 2 interactively and select option 2.
    const pickTwo = terminal(world.dir, { answers: ["2", "2", "", "decide"] });
    expect(await runDecideCommand([], pickTwo.io)).toBe(0);
    expect(pickTwo.out.join("")).toContain("Open decision cards (2)");
    expect(world.store(w2.sessionId).getFullState().decisions[0]!.response?.optionId).toBe("opt_redis");
    expect(world.store(w1.sessionId).getFullState().decisions[0]!.response).toBeUndefined();

    // Asking explicitly for already-resolved d2 refuses clearly.
    const alreadyResolved = terminal(world.dir);
    expect(await runDecideCommand([d2.decisionId], alreadyResolved.io)).toBe(1);
    expect(alreadyResolved.err.join("")).toContain("already resolved");

    // Asking explicitly for d1 jumps straight to Card One without the multi-card prompt.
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
          // Companion UI resolves with the other option while terminal waits on confirmation.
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
