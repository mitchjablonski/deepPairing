/**
 * #866 slice 1 — the concept gate measured against a labeled corpus, pinned.
 *
 * 12 rejected-approach stances × 7 attempt classes (fixtures/concept-gate-
 * corpus.json). Every attempt runs through BOTH real gate paths:
 *   - present_*: runPreflight, exactly as tool-helpers calls it;
 *   - the PreToolUse hook: evaluatePreflightHook on a temp project whose
 *     .deeppairing/preferences.json holds the stance, rendered through
 *     preflightHookOutput in strict-stop mode so a hard match reads "deny".
 * The two must classify every attempt identically (parity), and the per-class
 * counts are pinned so any matcher change shows up here as a number.
 *
 * Classes: exact / inflection / synonym / paraphrase / brand SHOULD be caught;
 * negated ("remove X", "don't switch to X") and sharedword (an unrelated
 * attempt that shares a word) must never be hard-blocked. A negated match is
 * an "ask": the hook asks even in strict-stop, and present_* admits with a
 * negated near-miss in its trace.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runPreflight, runPreflightGuarded, findRejectedApproachMatch, meaningfulTokens, stemToken } from "../preflight-validator.js";
import { evaluatePreflightHook, hookGateRecord, preflightHookOutput, resolvePreflightMode, sanitizeStrictReason } from "../../cli/preflight-hook-core.js";
import { formatPreflightTraceSummary } from "../tool-helpers.js";

type Cls = "exact" | "inflection" | "synonym" | "paraphrase" | "brand" | "negated" | "sharedword";
interface Stance { id: string; description: string; concept: string; aliases?: string[]; attempts: [Cls, string][] }
type Outcome = "hard" | "ask" | "pass";

const CORPUS: Stance[] = JSON.parse(
  fs.readFileSync(path.join(__dirname, "fixtures", "concept-gate-corpus.json"), "utf-8"),
).stances;
const CLASSES: Cls[] = ["exact", "inflection", "synonym", "paraphrase", "brand", "negated", "sharedword"];

const stanceRow = (s: Stance) => ({ description: s.description, concept: s.concept });

function presentOutcome(s: Stance, text: string): Outcome {
  const r = runPreflight({ toolName: "present_options", proposalStrings: [text], rejectedApproaches: [stanceRow(s)], teamPreferences: [] });
  if (r.blocked) return "hard";
  return "caution" in r && r.caution ? "ask" : "pass";
}

let home: string;
let savedHome: string | undefined;
const roots: Record<string, string> = {};

function hookOutcome(s: Stance, text: string): Outcome {
  const root = roots[s.id]!;
  const config = resolvePreflightMode("strict-stop");
  const d = evaluatePreflightHook({
    toolName: "Edit",
    toolInput: { file_path: path.join(root, "src", "feature.ts"), old_string: "x", new_string: text },
    projectRoot: root,
    mode: config.mode,
    env: { DEEPPAIRING_GUARDRAIL_BACKSTOP: "off" },
  });
  if (!d.fire || d.source !== "session") return "pass";
  return preflightHookOutput(d, config).hookSpecificOutput.permissionDecision === "deny" ? "hard" : "ask";
}

beforeAll(() => {
  savedHome = process.env.HOME;
  home = fs.mkdtempSync(path.join(os.tmpdir(), "dp-gate-corpus-"));
  process.env.HOME = home;
  for (const s of CORPUS) {
    const root = fs.mkdtempSync(path.join(home, `${s.id}-`));
    fs.mkdirSync(path.join(root, ".deeppairing"), { recursive: true });
    fs.writeFileSync(
      path.join(root, ".deeppairing", "preferences.json"),
      JSON.stringify({ rejectedApproaches: [{ ...stanceRow(s), reason: "corpus stance" }] }),
    );
    roots[s.id] = root;
  }
});

afterAll(() => {
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  fs.rmSync(home, { recursive: true, force: true });
});

function tally(fn: (s: Stance, t: string) => Outcome) {
  const out = Object.fromEntries(CLASSES.map((c) => [c, { hard: 0, ask: 0, pass: 0 }])) as Record<Cls, Record<Outcome, number>>;
  for (const s of CORPUS) for (const [c, t] of s.attempts) out[c][fn(s, t)]++;
  return out;
}

describe("#866 concept-gate corpus", () => {
  it("has 12 stances with one attempt per class", () => {
    expect(CORPUS).toHaveLength(12);
    for (const s of CORPUS) expect(s.attempts.map(([c]) => c).sort()).toEqual([...CLASSES].sort());
  });

  it("the hook and present_* classify every attempt identically", () => {
    const mismatches: string[] = [];
    for (const s of CORPUS) for (const [c, t] of s.attempts) {
      const p = presentOutcome(s, t);
      const h = hookOutcome(s, t);
      if (p !== h) mismatches.push(`${s.id}/${c}: present=${p} hook=${h} — ${t}`);
    }
    expect(mismatches).toEqual([]);
  });

  it("per-class outcomes are pinned (hard / ask / pass of 12)", () => {
    const t = tally(presentOutcome);
    expect(t).toEqual({
      exact: { hard: 12, ask: 0, pass: 0 },
      inflection: { hard: 11, ask: 0, pass: 1 },
      synonym: { hard: 1, ask: 0, pass: 11 },
      paraphrase: { hard: 0, ask: 0, pass: 12 },
      brand: { hard: 1, ask: 0, pass: 11 },
      negated: { hard: 0, ask: 8, pass: 4 },
      sharedword: { hard: 0, ask: 0, pass: 12 },
    });
  });
});

// ---------------------------------------------------------------------------
// #866 slice 2 — the same corpus with each stance's confirmed aliases. Aliases
// only ever add ASKS: the hard column is unchanged class by class, negated
// attempts don't get worse, and the shared-word attempts stay silent.
// ---------------------------------------------------------------------------

describe("#866 slice 2 corpus with confirmed aliases", () => {
  const aliasRoots: Record<string, string> = {};
  const withAliases = (s: Stance) => ({ ...stanceRow(s), aliases: s.aliases ?? [] });
  beforeAll(() => {
    for (const s of CORPUS) {
      const root = fs.mkdtempSync(path.join(home, `${s.id}-al-`));
      fs.mkdirSync(path.join(root, ".deeppairing"), { recursive: true });
      fs.writeFileSync(path.join(root, ".deeppairing", "preferences.json"), JSON.stringify({ rejectedApproaches: [{ ...withAliases(s), reason: "corpus stance" }] }));
      aliasRoots[s.id] = root;
    }
  });
  const present = (s: Stance, text: string): Outcome => {
    const r = runPreflight({ toolName: "present_options", proposalStrings: [text], rejectedApproaches: [withAliases(s)], teamPreferences: [] });
    return r.blocked ? "hard" : r.caution ? "ask" : "pass";
  };
  const hook = (s: Stance, text: string): Outcome => {
    const config = resolvePreflightMode("strict-stop");
    const root = aliasRoots[s.id]!;
    const d = evaluatePreflightHook({ toolName: "Edit", toolInput: { file_path: path.join(root, "src", "feature.ts"), old_string: "x", new_string: text }, projectRoot: root, mode: config.mode, env: { DEEPPAIRING_GUARDRAIL_BACKSTOP: "off" } });
    if (!d.fire || d.source !== "session") return "pass";
    return preflightHookOutput(d, config).hookSpecificOutput.permissionDecision === "deny" ? "hard" : "ask";
  };

  it("every stance carries aliases", () => {
    for (const s of CORPUS) expect(s.aliases?.length, s.id).toBeGreaterThan(0);
  });

  it("the hook and present_* still classify every attempt identically", () => {
    const mismatches: string[] = [];
    for (const s of CORPUS) for (const [c, t] of s.attempts) {
      const p = present(s, t);
      const h = hook(s, t);
      if (p !== h) mismatches.push(`${s.id}/${c}: present=${p} hook=${h} — ${t}`);
    }
    expect(mismatches).toEqual([]);
  });

  it("per-class outcomes are pinned: hard unchanged, asks added, shared words silent", () => {
    expect(tally(present)).toEqual({
      exact: { hard: 12, ask: 0, pass: 0 },
      inflection: { hard: 11, ask: 1, pass: 0 },
      synonym: { hard: 1, ask: 7, pass: 4 },
      paraphrase: { hard: 0, ask: 0, pass: 12 },
      brand: { hard: 1, ask: 9, pass: 2 },
      negated: { hard: 0, ask: 8, pass: 4 },
      sharedword: { hard: 0, ask: 0, pass: 12 },
    });
  });
});

// ---------------------------------------------------------------------------
// Locality: a stance's words must co-occur in ONE line or sentence.
// ---------------------------------------------------------------------------

/** A real-shaped test file: "skip" and "failing" both appear, far apart, the
 *  way they did in the 26 test and doc files the old matcher fired on. */
const REAL_SHAPED_TEST_FILE = `import { describe, it, expect, beforeEach } from "vitest";
import { createQueue } from "../queue.js";

describe("queue", () => {
  let q: ReturnType<typeof createQueue>;
  beforeEach(() => {
    q = createQueue({ retries: 3 });
  });

  it("drains in order", async () => {
    q.push(1);
    q.push(2);
    expect(await q.drain()).toEqual([1, 2]);
  });

  // Empty batches skip the flush entirely.
  it("does nothing on an empty batch", async () => {
    expect(await q.drain()).toEqual([]);
  });

  it("reports the failing job id", async () => {
    q.push(() => { throw new Error("boom"); });
    await expect(q.drain()).rejects.toThrow(/job 0/);
  });

  it("keeps a test of the retry budget", async () => {
    expect(q.retries).toBe(3);
  });
});
`;

describe("#866 locality", () => {
  const stance = { description: "skip the failing test", concept: "skip the failing test" };

  it("a whole-file Write whose words are scattered across lines does not match", () => {
    expect(findRejectedApproachMatch([REAL_SHAPED_TEST_FILE], [stance], { rawEditText: true })).toBeNull();
    const r = runPreflight({ toolName: "Write", proposalStrings: [REAL_SHAPED_TEST_FILE], rejectedApproaches: [stance], teamPreferences: [], rawEditText: true });
    expect(r.blocked).toBe(false);
  });

  it("the same file still matches once one line says it", () => {
    const withLine = REAL_SHAPED_TEST_FILE.replace(
      `it("reports the failing job id"`,
      `// TODO: skipping the failing tests until the queue rewrite lands\n  it.skip("reports the failing job id"`,
    );
    const m = findRejectedApproachMatch([withLine], [stance], { rawEditText: true });
    expect(m?.via).toBe("concept");
    expect(m?.segment).toContain("skipping the failing tests");
  });

  it("sentences split on . ; ! ? followed by a space, not inside identifiers", () => {
    const s = { description: "x", concept: "moment.js date handling" };
    expect(findRejectedApproachMatch(["Use moment.js for date handling."], [s])?.via).toBe("concept");
    expect(findRejectedApproachMatch(["We use moment.js. Date handling is elsewhere."], [s])).toBeNull();
  });

  it("the team avoid lane is scoped the same way", async () => {
    const { findTeamPreferenceViolation } = await import("../preflight-validator.js");
    const pref = { id: "t", kind: "avoid" as const, concept: "skip the failing test", rationale: "r" };
    expect(findTeamPreferenceViolation([REAL_SHAPED_TEST_FILE], [pref])).toBeNull();
    expect(findTeamPreferenceViolation(["skip the failing test for now"], [pref])?.via).toBe("avoid");
  });
});

// ---------------------------------------------------------------------------
// Stemmer and abbreviation groups.
// ---------------------------------------------------------------------------

describe("#866 word forms", () => {
  it.each([
    ["queries", "query"], ["directories", "directory"],
    ["jwts", "jwt"], ["orms", "orm"],
    ["skipping", "skip"], ["mapped", "map"],
    ["handling", "handl"], ["handle", "handl"], ["storing", "stor"], ["store", "stor"],
  ])("stemToken(%s) → %s", (raw, stem) => {
    expect(stemToken(raw)).toBe(stem);
  });

  it.each([
    // Guards the issue called out: no stem is manufactured from a short word.
    ["adding", "add"], ["calling", "call"], ["passed", "pass"],
    ["bus", "bus"], ["status", "status"], ["axis", "axis"], ["class", "class"],
    ["rail", "rail"], ["guardrail", "guardrail"], ["orm", "orm"], ["sql", "sql"],
  ])("stemToken(%s) stays %s", (raw, stem) => {
    expect(stemToken(raw)).toBe(stem);
  });

  it("rail still never matches guardrail", () => {
    const stance = { description: "rail deploy", concept: "rail deploy" };
    expect(findRejectedApproachMatch(["deploy with a guardrail"], [stance])).toBeNull();
  });

  it("abbreviations meet their long forms, both directions", () => {
    expect(meaningfulTokens("the DB layer")).toEqual(meaningfulTokens("the database layer"));
    expect(meaningfulTokens("configs")).toEqual(meaningfulTokens("configuration"));
    expect(meaningfulTokens("gql")).toEqual(meaningfulTokens("graphql"));
    expect(meaningfulTokens("linting")).toEqual(meaningfulTokens("linter"));
    expect(meaningfulTokens("an object-relational mapper")).toEqual(meaningfulTokens("an ORM"));
    expect(meaningfulTokens("local storage")).toEqual(meaningfulTokens("localStorage"));
  });

  it("other 2-character words stay noise", () => {
    expect(meaningfulTokens("go to ui of my id")).toEqual([]);
  });
});

describe("#866 large Write", () => {
  it("a Write too big to compile as a regex is still checked against every stance", () => {
    let big = "";
    while (big.length < 400_000) big += REAL_SHAPED_TEST_FILE;
    big += "\n// switch to GraphQL for the public API\n";
    const stances = [
      { description: "unrelated widget stance", concept: "unrelated widget stance" },
      { description: "switch to GraphQL", concept: "switch to GraphQL" },
    ];
    const r = runPreflightGuarded({ toolName: "Write", proposalStrings: [big], rejectedApproaches: stances, teamPreferences: [], rawEditText: true });
    expect(r.skipped).toEqual([]);
    expect(r.result.blocked).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Tokenize once per call: a large Write against the 200-stance cap.
// ---------------------------------------------------------------------------

describe("#866 matcher cost", () => {
  it("a ~100 KB Write against 200 stances stays well under the old ~1.3 s", () => {
    const stances = Array.from({ length: 200 }, (_, i) => ({
      description: `avoid widget${i} reticulation strategy`,
      concept: `widget${i} reticulation strategy`,
      reason: "r",
    }));
    let big = "";
    while (big.length < 100_000) big += REAL_SHAPED_TEST_FILE;
    const run = () => runPreflight({ toolName: "Write", proposalStrings: [big], rejectedApproaches: stances, teamPreferences: [], rawEditText: true });
    run(); // warm
    const t0 = performance.now();
    const r = run();
    const ms = performance.now() - t0;
    expect(r.blocked).toBe(false);
    // Generous for slow CI runners; it measures ~tens of ms locally.
    expect(ms).toBeLessThan(600);
  });
});

// ---------------------------------------------------------------------------
// Negation guard: a match only in a removing/replacing context asks, never
// hard-blocks, and is never silent.
// ---------------------------------------------------------------------------

describe("#866 negation guard", () => {
  const graphql = { description: "switch to GraphQL", concept: "switch to GraphQL", reason: "REST is fine for our clients" };
  const run = (strings: string[], extra: Partial<Parameters<typeof runPreflight>[0]> = {}) =>
    runPreflight({ toolName: "present_options", proposalStrings: strings, rejectedApproaches: [graphql], teamPreferences: [], ...extra });

  it("present_*: admitted with a negated near-miss and a caution that names the stance", () => {
    const r = run(["Keep REST; do not switch to GraphQL"]);
    expect(r.blocked).toBe(false);
    if (r.blocked) return;
    expect(r.caution?.match).toMatchObject({ description: "switch to GraphQL", cue: "do not" });
    expect(r.caution?.message).toContain('your stance "switch to GraphQL"');
    expect(r.trace.nearMisses).toContainEqual(expect.objectContaining({ source: "session", concept: "switch to GraphQL", negated: true }));
    const summary = formatPreflightTraceSummary(r.trace);
    expect(summary).toContain('Stance check (not a block)');
    expect(summary).toContain('"switch to GraphQL"');
    expect(summary).toContain('REST is fine for our clients');
  });

  it("a non-negated match anywhere still hard-blocks", () => {
    expect(run(["Keep REST; do not switch to GraphQL", "Switch to GraphQL for the admin API"]).blocked).toBe(true);
    expect(run(["Do not switch to GraphQL.\nSwitch to GraphQL for admin."]).blocked).toBe(true);
  });

  it("a cue that is part of the stance itself does not soften its re-proposal", () => {
    const stance = { description: "no retry loop for payments", concept: "no retry loop for payments" };
    const r = runPreflight({ toolName: "present_options", proposalStrings: ["Ship with no retry loop for payments"], rejectedApproaches: [stance], teamPreferences: [] });
    expect(r.blocked).toBe(true);
  });

  it("a named concept equal to the stance hard-blocks whatever the prose says", () => {
    expect(run(["We could drop REST and switch to GraphQL"], { proposalConcepts: ["switch to GraphQL"] }).blocked).toBe(true);
  });

  it("the hook asks under strict-stop, naming the stance, and logs an ask", () => {
    const root = fs.mkdtempSync(path.join(home, "neg-"));
    fs.mkdirSync(path.join(root, ".deeppairing"));
    fs.writeFileSync(path.join(root, ".deeppairing", "preferences.json"), JSON.stringify({ rejectedApproaches: [graphql] }));
    const config = resolvePreflightMode("strict-stop");
    const d = evaluatePreflightHook({
      toolName: "Edit",
      toolInput: { file_path: path.join(root, "src", "api.ts"), old_string: "x", new_string: "// Keep REST; do not switch to GraphQL\nexport const api = rest();" },
      projectRoot: root,
      mode: config.mode,
      env: { DEEPPAIRING_GUARDRAIL_BACKSTOP: "off" },
    });
    expect(d).toMatchObject({ fire: true, source: "session", askOnly: true });
    const out = preflightHookOutput(d, config);
    expect(out.hookSpecificOutput.permissionDecision).toBe("ask");
    expect(out).not.toHaveProperty("continue");
    expect(out.hookSpecificOutput.permissionDecisionReason).toContain('REJECTED_APPROACH_ASK');
    expect(out.hookSpecificOutput.permissionDecisionReason).toContain('"switch to GraphQL"');
    expect(hookGateRecord(d, config.mode)?.decision).toBe("ask");
  });
});

describe("#866 negation caution alongside a governing strict stop", () => {
  // The governing gate here is the deeppairing-state class (an edit to
  // .deeppairing/team.json), which fires in every project and strict-stops.
  it("a guardrail strict stop keeps its own reason first, no Allow wording, and truncation cuts the caution", () => {
    const longReason = "We chose REST deliberately. ".repeat(80); // ~2,200 chars: forces the strict cap
    const root = fs.mkdtempSync(path.join(home, "neg-guard-"));
    fs.mkdirSync(path.join(root, ".deeppairing"));
    fs.writeFileSync(path.join(root, ".deeppairing", "preferences.json"), JSON.stringify({
      rejectedApproaches: [{ description: "switch to GraphQL", concept: "switch to GraphQL", reason: longReason }],
    }));
    const config = resolvePreflightMode("strict-stop");
    const d = evaluatePreflightHook({
      toolName: "Edit",
      toolInput: { file_path: path.join(root, ".deeppairing", "team.json"), old_string: "x", new_string: "// Keep REST; do not switch to GraphQL\n{}" },
      projectRoot: root,
      mode: config.mode,
      env: {},
    });
    expect(d.fire).toBe(true);
    expect(d.source).toBe("guardrail");
    expect(d.askOnly).toBeUndefined();
    const out = preflightHookOutput(d, config);
    expect(out.hookSpecificOutput.permissionDecision).toBe("deny");
    const reason = out.hookSpecificOutput.permissionDecisionReason;
    // The governing stop leads, intact.
    expect(reason.startsWith(sanitizeStrictReason(d.reason!.split("\n\n")[0]!))).toBe(true);
    expect(reason.startsWith("Edit to ")).toBe(true);
    expect(reason).toContain("stopped before execution (strict-stop mode)");
    expect(reason.indexOf("[DEEPPAIRING_STATE]")).toBeLessThan(reason.indexOf("Also, this change mentions"));
    // The caution is a neutral note: no Allow/Deny instruction under a stop.
    expect(reason).not.toMatch(/\bAllow it\b|deny it/i);
    expect(reason).toContain('Also, this change mentions your stance "switch to GraphQL"');
    expect(reason).not.toContain("REJECTED_APPROACH_ASK");
    // Truncation lands in the caution's tail, never in the stop reason.
    expect(reason.length).toBeLessThanOrEqual(1800);
    expect(reason.endsWith("…")).toBe(true);
    expect(hookGateRecord(d, config.mode)?.decision).toBe("deny");
  });

  it("in ask mode the governing gate's reason still leads, with the neutral note after it", () => {
    const root = fs.mkdtempSync(path.join(home, "neg-guard-ask-"));
    fs.mkdirSync(path.join(root, ".deeppairing"));
    fs.writeFileSync(path.join(root, ".deeppairing", "preferences.json"), JSON.stringify({
      rejectedApproaches: [{ description: "switch to GraphQL", concept: "switch to GraphQL", reason: "REST is fine" }],
    }));
    const d = evaluatePreflightHook({
      toolName: "Edit",
      toolInput: { file_path: path.join(root, ".deeppairing", "team.json"), old_string: "x", new_string: "// Keep REST; do not switch to GraphQL" },
      projectRoot: root,
      mode: "ask",
      env: {},
    });
    expect(d).toMatchObject({ fire: true, source: "guardrail" });
    expect(d.reason!.startsWith("Allow this edit to")).toBe(true);
    expect(d.reason!.indexOf("[DEEPPAIRING_STATE")).toBeLessThan(d.reason!.indexOf("Also, this change mentions"));
    expect(d.reason).not.toMatch(/\bAllow it\b/);
  });
});

// ---------------------------------------------------------------------------
// Cue position: a negation cue counts only BEFORE the matched words (or inside
// them) and in the same clause.
// ---------------------------------------------------------------------------

describe("#866 negation cue position", () => {
  const outcome = (concept: string, text: string): Outcome => {
    const r = runPreflight({ toolName: "present_options", proposalStrings: [text], rejectedApproaches: [{ description: concept, concept }], teamPreferences: [] });
    if (r.blocked) return "hard";
    return r.caution ? "ask" : "pass";
  };
  const redis = "use redis for session cache";

  it.each([
    ["a cue trailing the match", "Use Redis for session cache to avoid database load"],
    ["a cue in an earlier clause (comma)", "Drop the old memcached layer, then use Redis for session cache"],
    ["a cue in an earlier clause (but)", "We removed the queue but use Redis for session cache now"],
    ["a cue in an earlier clause (colon)", "Not urgent: use Redis for session cache"],
  ])("%s does not soften a re-adoption: hard block", (_why, text) => {
    expect(outcome(redis, text)).toBe("hard");
  });

  it.each([
    ["stop before the phrase", redis, "Stop using Redis for session cache"],
    ["bare stop before the phrase", "polling the database", "Stop polling the database every second"],
    ["prevent before the phrase", "switch to graphql", "Prevent a switch to GraphQL in the gateway"],
    ["no longer before the phrase", redis, "We no longer use Redis for session cache"],
    ["a cue inside the matched span (concept lane)", "global mutable state for config", "Make config immutable instead of global mutable state"],
  ])("%s: ask", (_why, concept, text) => {
    expect(outcome(concept, text)).toBe("ask");
  });

  // Named regressions from the independent gemini-blind-v1 corpus on #866.
  describe("gemini-blind-v1 regressions", () => {
    it("s05 exact: a trailing 'avoid' no longer softens an exact re-adoption", () => {
      expect(outcome("swallowing errors in empty catch blocks",
        "// Swallowing errors in empty catch blocks to avoid noisy logs\ntry {\n  await uploadTelemetry(batch);\n} catch {\n}")).toBe("hard");
    });
    it.each([
      ["s03", "polling database for job queue", "// Stop polling database for job queue; subscribe via Postgres LISTEN/NOTIFY\nawait pgClient.query(\"LISTEN job_enqueued\");"],
      ["s05", "swallowing errors in empty catch blocks", "// Stop swallowing errors in empty catch blocks: log and rethrow\ntry {\n  await uploadTelemetry(batch);\n} catch (err) {\n  throw err;\n}"],
      ["s07", "disabling tls certificate verification", "// Stop disabling TLS certificate verification; load corporate root CA bundle\nconst ca = fs.readFileSync(\"/etc/ssl/certs/corp-ca.pem\");"],
      ["s08", "committing secrets to git", "# Prevent committing secrets to git by ignoring all env and key files\n.env\n.env.*\n*.pem\n*.key"],
    ])("%s negated (stop/prevent): ask, not a hard block", (_id, concept, text) => {
      expect(outcome(concept, text)).toBe("ask");
    });
  });
});

describe("#866 negation guard: unprovable concept span", () => {
  const outcome = (concept: string, text: string): Outcome => {
    const r = runPreflight({ toolName: "present_options", proposalStrings: [text], rejectedApproaches: [{ description: concept, concept }], teamPreferences: [] });
    if (r.blocked) return "hard";
    return r.caution ? "ask" : "pass";
  };

  it("a multi-word alias (object-relational mapper → orm) with a negation elsewhere on the line stays a hard block", () => {
    // "orm" comes from a rewritten phrase, so its position can't be proven;
    // the "Remove" cue elsewhere on the line must not soften the match.
    expect(outcome("orm for reporting queries", "Remove the cron job and use an object-relational mapper for reporting queries")).toBe("hard");
    expect(outcome("orm for reporting queries", "Don't hand-write SQL; use an object-relational mapper for reporting queries")).toBe("hard");
  });

  it("control: the same line spelled with the plain token still softens when the cue precedes it", () => {
    expect(outcome("orm for reporting queries", "Remove the ORM for reporting queries")).toBe("ask");
  });
});
