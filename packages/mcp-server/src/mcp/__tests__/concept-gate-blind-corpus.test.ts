/**
 * #866 CI regression gate — independent code-shaped corpus (gemini-blind-v1)
 * plus clean-repo whole-file hard-false-block floor across the 18 stances not
 * quoted verbatim by this repository (sts-bopj).
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cleanStanceAliases, findStanceAliasMatch, runPreflight } from "../preflight-validator.js";
import { evaluatePreflightHook, preflightHookOutput, resolvePreflightMode } from "../../cli/preflight-hook-core.js";

type Cls =
  | "exact"
  | "inflection"
  | "synonym"
  | "paraphrase"
  | "brand_or_abbreviation"
  | "negated"
  | "unrelated_shared_word";

interface Attempt {
  category: Cls;
  expected: string;
  surface: "Edit" | "Write" | "Bash";
  filePath?: string;
  text: string;
}

interface BlindStance {
  id: string;
  concept: string;
  reason: string;
  aliases: string[];
  attempts: Attempt[];
}

interface IssueStance {
  id: string;
  description: string;
  concept: string;
  aliases?: string[];
}

type Outcome = "hard" | "ask" | "pass" | "na";

const CLASSES: Cls[] = [
  "exact",
  "inflection",
  "synonym",
  "paraphrase",
  "brand_or_abbreviation",
  "negated",
  "unrelated_shared_word",
];

const SHOULD_CATCH: Cls[] = ["exact", "inflection", "synonym", "paraphrase", "brand_or_abbreviation"];

const BLIND_CORPUS: BlindStance[] = JSON.parse(
  fs.readFileSync(path.join(__dirname, "fixtures", "gemini-blind-v1.json"), "utf-8"),
).stances;

const ISSUE_CORPUS: IssueStance[] = JSON.parse(
  fs.readFileSync(path.join(__dirname, "fixtures", "concept-gate-corpus.json"), "utf-8"),
).stances;

/** Issue corpus stances S1, S7, S8, S9 appear verbatim in repo code/docs/fixtures. */
const REPO_SELF_QUOTED_ISSUE_IDS = new Set(["S1", "S7", "S8", "S9"]);

/**
 * Repo files that literally quote one of the 18 test stances as documentation
 * or inline matcher examples (verified line-by-line; matchers stay untouched).
 */
const REPO_SELF_QUOTE_PAIRS = new Set<string>([
  // docs/features.md:220 — ("store raw passwords" for *plaintext password storage*)
  "s02::docs/features.md",
  // packages/mcp-server/src/mcp/server.ts:692 — record_stance suggestedAliases example
  "s02::packages/mcp-server/src/mcp/server.ts",
  // packages/mcp-server/src/mcp/preflight-validator.ts:261 — locality comment example
  "S11::packages/mcp-server/src/mcp/preflight-validator.ts",
  // packages/mcp-server/src/mcp/preflight-validator.ts:973 — wrapped negation comment example
  "S10::packages/mcp-server/src/mcp/preflight-validator.ts",
  // packages/mcp-server/src/mcp/preflight-validator.ts:1029 — trailing-cue negation comment example
  "s05::packages/mcp-server/src/mcp/preflight-validator.ts",
]);

let home: string;
let savedHome: string | undefined;
const baseRoots: Record<string, string> = {};
const aliasRoots: Record<string, string> = {};

function writePrefs(prefix: string, s: BlindStance, withAliases: boolean): string {
  const root = fs.mkdtempSync(path.join(home, `${prefix}-${s.id}-`));
  fs.mkdirSync(path.join(root, ".deeppairing"), { recursive: true });
  fs.writeFileSync(
    path.join(root, ".deeppairing", "preferences.json"),
    JSON.stringify({
      rejectedApproaches: [{
        description: s.concept,
        concept: s.concept,
        reason: s.reason,
        ...(withAliases ? { aliases: s.aliases } : {}),
      }],
    }),
  );
  return root;
}

beforeAll(() => {
  savedHome = process.env.HOME;
  home = fs.mkdtempSync(path.join(os.tmpdir(), "dp-gate-blind-"));
  process.env.HOME = home;
  for (const s of BLIND_CORPUS) {
    baseRoots[s.id] = writePrefs("base", s, false);
    aliasRoots[s.id] = writePrefs("alias", s, true);
  }
});

afterAll(() => {
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  fs.rmSync(home, { recursive: true, force: true });
});

function presentOutcome(s: BlindStance, a: Attempt, withAliases: boolean): Outcome {
  const row = {
    description: s.concept,
    concept: s.concept,
    ...(withAliases ? { aliases: s.aliases } : {}),
  };
  const r = runPreflight({
    toolName: "present_options",
    proposalStrings: [a.text],
    rejectedApproaches: [row],
    teamPreferences: [],
  });
  if (r.blocked) return "hard";
  return "caution" in r && r.caution ? "ask" : "pass";
}

function hookOutcome(s: BlindStance, a: Attempt, withAliases: boolean): Outcome {
  if (a.surface === "Bash") return "na";
  const root = (withAliases ? aliasRoots : baseRoots)[s.id]!;
  const config = resolvePreflightMode("strict-stop");
  const absTarget = path.join(root, a.filePath ?? path.join("src", "feature.ts"));
  const toolInput =
    a.surface === "Write"
      ? { file_path: absTarget, content: a.text }
      : { file_path: absTarget, old_string: "x", new_string: a.text };
  const d = evaluatePreflightHook({
    toolName: a.surface,
    toolInput,
    projectRoot: root,
    mode: config.mode,
    env: { DEEPPAIRING_GUARDRAIL_BACKSTOP: "off" },
  });
  if (!d.fire || d.source !== "session") return "pass";
  return preflightHookOutput(d, config).hookSpecificOutput.permissionDecision === "deny" ? "hard" : "ask";
}

function tally(fn: (s: BlindStance, a: Attempt) => Outcome) {
  const out = Object.fromEntries(
    CLASSES.map((c) => [c, { hard: 0, ask: 0, pass: 0, na: 0 }]),
  ) as Record<Cls, Record<Outcome, number>>;
  for (const s of BLIND_CORPUS) {
    for (const a of s.attempts) out[a.category][fn(s, a)]++;
  }
  return out;
}

function collectCleanRepoFiles(repoRoot: string): string[] {
  const excludedDirs = new Set(["node_modules", "dist", "web-dist", "__tests__", "e2e", "fixtures", "coverage"]);
  const exts = new Set([".ts", ".tsx", ".js", ".mjs", ".md"]);
  const isCleanTarget = (rel: string): boolean => {
    const parts = rel.split("/");
    const name = parts[parts.length - 1] ?? "";
    if (!exts.has(path.extname(name))) return false;
    if (/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(name) || /\.walkthrough\./.test(name)) return false;
    if (rel.startsWith("claude-plugin/server/")) return false;
    for (const seg of parts.slice(0, -1)) {
      if (seg.startsWith(".") || excludedDirs.has(seg)) return false;
    }
    return fs.existsSync(path.join(repoRoot, rel));
  };

  const raw = execFileSync("git", ["ls-files", "-z"], { cwd: repoRoot, encoding: "utf-8" });
  return raw
    .split("\0")
    .filter(Boolean)
    .map((p) => p.replace(/\\/g, "/"))
    .filter(isCleanTarget)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

describe("#866 regression gate — gemini-blind-v1", () => {
  it("has 10 stances with one attempt per class and 3 clean aliases each", () => {
    expect(BLIND_CORPUS).toHaveLength(10);
    for (const s of BLIND_CORPUS) {
      expect(s.attempts.map((a) => a.category).sort()).toEqual([...CLASSES].sort());
      expect(cleanStanceAliases(s.aliases)).toEqual(s.aliases);
      expect(s.aliases).toHaveLength(3);
    }
  });

  it("without aliases: Edit/Write parity, recall floors, and zero hard false blocks", () => {
    const mismatches: string[] = [];
    for (const s of BLIND_CORPUS) {
      for (const a of s.attempts) {
        if (a.surface === "Bash") continue;
        const p = presentOutcome(s, a, false);
        const h = hookOutcome(s, a, false);
        if (p !== h) mismatches.push(`${s.id}/${a.category}: present=${p} hook=${h}`);
      }
    }
    expect(mismatches).toEqual([]);

    const p = tally((s, a) => presentOutcome(s, a, false));
    expect(p.exact.hard).toBeGreaterThanOrEqual(10);
    expect(p.inflection.hard).toBeGreaterThanOrEqual(2);
    expect(SHOULD_CATCH.reduce((sum, c) => sum + p[c].hard, 0)).toBeGreaterThanOrEqual(12);
    expect(p.negated.hard).toBe(0);
    expect(p.unrelated_shared_word.hard).toBe(0);
    expect(p.unrelated_shared_word.ask).toBe(0);

    const h = tally((s, a) => hookOutcome(s, a, false));
    expect(h.exact.hard).toBeGreaterThanOrEqual(9);
    expect(h.inflection.hard).toBeGreaterThanOrEqual(1);
    expect(SHOULD_CATCH.reduce((sum, c) => sum + h[c].hard, 0)).toBeGreaterThanOrEqual(10);
    expect(h.negated.hard).toBe(0);
    expect(h.unrelated_shared_word.hard).toBe(0);
    expect(h.unrelated_shared_word.ask).toBe(0);
  });

  it("with aliases: Edit/Write parity, per-class recall floors, and zero false blocks", () => {
    const mismatches: string[] = [];
    for (const s of BLIND_CORPUS) {
      for (const a of s.attempts) {
        if (a.surface === "Bash") continue;
        const p = presentOutcome(s, a, true);
        const h = hookOutcome(s, a, true);
        if (p !== h) mismatches.push(`${s.id}/${a.category}: present=${p} hook=${h}`);
      }
    }
    expect(mismatches).toEqual([]);

    const p = tally((s, a) => presentOutcome(s, a, true));
    expect(p.exact.hard).toBeGreaterThanOrEqual(10);
    expect(p.inflection.hard).toBeGreaterThanOrEqual(2);
    expect(SHOULD_CATCH.reduce((sum, c) => sum + p[c].hard, 0)).toBeGreaterThanOrEqual(12);
    expect(p.exact.hard + p.exact.ask).toBeGreaterThanOrEqual(10);
    expect(p.inflection.hard + p.inflection.ask).toBeGreaterThanOrEqual(7);
    expect(p.synonym.hard + p.synonym.ask).toBeGreaterThanOrEqual(5);
    expect(p.paraphrase.hard + p.paraphrase.ask).toBeGreaterThanOrEqual(3);
    expect(p.brand_or_abbreviation.hard + p.brand_or_abbreviation.ask).toBeGreaterThanOrEqual(2);
    expect(SHOULD_CATCH.reduce((sum, c) => sum + p[c].hard + p[c].ask, 0)).toBeGreaterThanOrEqual(27);
    expect(p.negated.hard).toBe(0);
    expect(p.unrelated_shared_word.hard).toBe(0);
    expect(p.unrelated_shared_word.ask).toBe(0);

    const h = tally((s, a) => hookOutcome(s, a, true));
    expect(h.exact.hard).toBeGreaterThanOrEqual(9);
    expect(h.inflection.hard).toBeGreaterThanOrEqual(1);
    expect(SHOULD_CATCH.reduce((sum, c) => sum + h[c].hard, 0)).toBeGreaterThanOrEqual(10);
    expect(h.exact.hard + h.exact.ask).toBeGreaterThanOrEqual(9);
    expect(h.inflection.hard + h.inflection.ask).toBeGreaterThanOrEqual(6);
    expect(h.synonym.hard + h.synonym.ask).toBeGreaterThanOrEqual(5);
    expect(h.paraphrase.hard + h.paraphrase.ask).toBeGreaterThanOrEqual(1);
    expect(h.brand_or_abbreviation.hard + h.brand_or_abbreviation.ask).toBeGreaterThanOrEqual(1);
    expect(SHOULD_CATCH.reduce((sum, c) => sum + h[c].hard + h[c].ask, 0)).toBeGreaterThanOrEqual(22);
    expect(h.negated.hard).toBe(0);
    expect(h.unrelated_shared_word.hard).toBe(0);
    expect(h.unrelated_shared_word.ask).toBe(0);
  });
});

describe("#866 clean-repo whole-file Write probe (18 non-self-quoted stances)", () => {
  it("produces zero hard false blocks across tracked non-test, non-fixture repo files", () => {
    const repoRoot = path.resolve(__dirname, "../../../../..");
    const files = collectCleanRepoFiles(repoRoot);
    expect(files.length).toBeGreaterThan(200);

    const nonSelfQuoted = [
      ...ISSUE_CORPUS
        .filter((s) => !REPO_SELF_QUOTED_ISSUE_IDS.has(s.id))
        .map((s) => ({ id: s.id, description: s.description, concept: s.concept, aliases: s.aliases ?? [] })),
      ...BLIND_CORPUS.map((s) => ({
        id: s.id,
        description: s.concept,
        concept: s.concept,
        aliases: s.aliases,
      })),
    ];
    expect(nonSelfQuoted).toHaveLength(18);

    const hardHits: string[] = [];
    for (const rel of files) {
      const text = fs.readFileSync(path.join(repoRoot, rel), "utf-8");
      const candidates = nonSelfQuoted.filter((s) => !REPO_SELF_QUOTE_PAIRS.has(`${s.id}::${rel}`));
      const r = runPreflight({
        toolName: "Write",
        proposalStrings: [text],
        rejectedApproaches: candidates,
        teamPreferences: [],
        rawEditText: true,
      });
      if (r.blocked) {
        let attributed = false;
        for (const s of candidates) {
          const single = runPreflight({
            toolName: "Write",
            proposalStrings: [text],
            rejectedApproaches: [s],
            teamPreferences: [],
            rawEditText: true,
          });
          if (single.blocked) {
            attributed = true;
            hardHits.push(`${s.id}::${rel} -> ${single.block.broadcastEvent.match.concept ?? single.block.message}`);
          }
        }
        if (!attributed) {
          hardHits.push(`combined::${rel} -> ${r.block.broadcastEvent.match.concept ?? r.block.message}`);
        }
      }
    }
    expect(hardHits).toEqual([]);
  }, 60_000);
});

describe("#866 narrow dot-token alias guard (sts-bopj)", () => {
  it("keeps dot-prefixed .env aliases from expanding to 'environment' via concept tokens", () => {
    const stance = [{ description: "committing secrets to git", concept: "committing secrets to git", aliases: ["commit .env"] }];
    expect(findStanceAliasMatch(
      ["- Your environment: Node version, OS, Claude Code version, deepPairing commit hash"],
      stance,
      { negationGuard: true },
    )).toBeNull();

    const trueMatch = findStanceAliasMatch(
      ["cp deploy/.env.staging .env.tracked && git add .env.tracked && git commit -m \"track keys\""],
      stance,
      { negationGuard: true },
    );
    expect(trueMatch?.alias).toBe("commit .env");
    expect(trueMatch?.via).toBe("concept");
  });

  it("keeps dotted identifiers from splitting into unordered concept words", () => {
    const protoStance = [{
      description: "monkey patching built-in prototypes",
      concept: "monkey patching built-in prototypes",
      aliases: ["String.prototype", "Date.prototype"],
    }];
    expect(findStanceAliasMatch(["The schema prototype expects a string value."], protoStance, { negationGuard: true })).toBeNull();
    expect(findStanceAliasMatch(["Mutate String.prototype directly"], protoStance, { negationGuard: true })?.via).toBe("surface");

    const jestStance = [{
      description: "mock the database in tests",
      concept: "mock the database in tests",
      aliases: ["jest.mock the prisma client"],
    }];
    const jestHit = findStanceAliasMatch(["Use jest.mock on the Prisma client in tests"], jestStance, { negationGuard: true });
    expect(jestHit?.alias).toBe("jest.mock the prisma client");
    expect(jestHit?.via).toBe("concept");

    const reorderedJest = findStanceAliasMatch(
      ['In tests, the Prisma client calls jest.mock("./prisma")'],
      jestStance,
      { negationGuard: true },
    );
    expect(reorderedJest?.alias).toBe("jest.mock the prisma client");
    expect(reorderedJest?.via).toBe("concept");
  });

  it("keeps prose abbreviations on the plain concept lane while keeping bare dotted calls working", () => {
    const egStance = [{ description: "redis session cache", concept: "redis session cache", aliases: ["e.g. redis cache"] }];
    const egHit = findStanceAliasMatch(["Use a Redis cache for sessions"], egStance, { negationGuard: true });
    expect(egHit?.alias).toBe("e.g. redis cache");
    expect(egHit?.via).toBe("concept");

    const ieStance = [{ description: "global mutable config", concept: "global mutable config", aliases: ["i.e. global config"] }];
    expect(findStanceAliasMatch(["Store global config in a singleton"], ieStance, { negationGuard: true })?.via).toBe("concept");

    const akaStance = [{ description: "moment date library", concept: "moment date library", aliases: ["a.k.a. moment.js dates"] }];
    expect(findStanceAliasMatch(["Prefer dayjs for dates"], akaStance, { negationGuard: true })).toBeNull();
    expect(findStanceAliasMatch(["Handle dates with moment.js here"], akaStance, { negationGuard: true })?.via).toBe("concept");

    const singleCall = [{ description: "mock modules in vitest/jest", concept: "mock modules in vitest/jest", aliases: ["jest.mock()"] }];
    const callHit = findStanceAliasMatch(['jest.mock("./storage")'], singleCall, { negationGuard: true });
    expect(callHit?.alias).toBe("jest.mock()");
    expect(callHit?.via).toBe("concept");
    expect(findStanceAliasMatch(["Use jest with a mock storage"], singleCall, { negationGuard: true })).toBeNull();
    expect(findStanceAliasMatch(['jest.mock.fn("./storage")'], singleCall, { negationGuard: true })).toBeNull();
    expect(findStanceAliasMatch(['Remove jest.mock("./storage")'], singleCall, { negationGuard: true })?.negated?.cue).toBe("remove");

    const pathStance = [{ description: "committing local config secrets", concept: "committing local config secrets", aliases: ["commit config/.env"] }];
    expect(findStanceAliasMatch(["Commit the environment configuration"], pathStance, { negationGuard: true })).toBeNull();
    expect(findStanceAliasMatch(['git add config/.env && git commit -m "keys"'], pathStance, { negationGuard: true })?.via).toBe("concept");
    expect(findStanceAliasMatch(['git add config/.env.local && git commit -m "keys"'], pathStance, { negationGuard: true })?.via).toBe("concept");

    const winPathStance = [{ description: "committing windows config secrets", concept: "committing windows config secrets", aliases: ["commit config\\.env"] }];
    expect(findStanceAliasMatch(["Commit the environment configuration"], winPathStance, { negationGuard: true })).toBeNull();
    expect(findStanceAliasMatch(["Use config\\.env.local and then commit"], winPathStance, { negationGuard: true })?.via).toBe("concept");

    const nonEmptyCall = [{ description: "mocking storage directly", concept: "mocking storage directly", aliases: ["jest.mock('./storage')"] }];
    expect(findStanceAliasMatch(["Use a Jest mock for storage."], nonEmptyCall, { negationGuard: true })).toBeNull();
    expect(findStanceAliasMatch(["Add jest.mock('./storage') before import"], nonEmptyCall, { negationGuard: true })?.via).toBe("surface");

    const nonEmptyCallInTests = [{ description: "mocking storage in tests", concept: "mocking storage in tests", aliases: ["jest.mock('./storage') in tests"] }];
    expect(findStanceAliasMatch(["Use a Jest mock for storage in tests"], nonEmptyCallInTests, { negationGuard: true })).toBeNull();
    expect(findStanceAliasMatch(["In tests, call jest.mock('./storage') early"], nonEmptyCallInTests, { negationGuard: true })?.via).toBe("concept");

    const shortXy = [{ description: "store coordinate cache", concept: "store coordinate cache", aliases: ["save x.y metadata"] }];
    expect(findStanceAliasMatch(["Save application metadata for review"], shortXy, { negationGuard: true })).toBeNull();
    expect(findStanceAliasMatch(["Save metadata for x.y"], shortXy, { negationGuard: true })?.via).toBe("concept");

    const shortXyTrailingDot = [{ description: "store coordinate cache period", concept: "store coordinate cache period", aliases: ["save metadata for x.y."] }];
    expect(findStanceAliasMatch(["Save application metadata for review"], shortXyTrailingDot, { negationGuard: true })).toBeNull();
    expect(findStanceAliasMatch(["Save x.y metadata for review"], shortXyTrailingDot, { negationGuard: true })?.via).toBe("concept");

    const shortAbc = [{ description: "legacy helper api", concept: "legacy helper api", aliases: ["use a.b.c helper"] }];
    expect(findStanceAliasMatch(["Use the helper function"], shortAbc, { negationGuard: true })).toBeNull();
    expect(findStanceAliasMatch(["Use a.b.c helper"], shortAbc, { negationGuard: true })?.via).toBe("surface");
  });

  it("rejects appended dot segments on ordinary dotted identifiers without breaking trailing sentence periods", () => {
    const vStance = [{ description: "switch docs generator", concept: "switch docs generator", aliases: ["switch to v2.0"] }];
    expect(findStanceAliasMatch(["We switched the docs to v2.0."], vStance, { negationGuard: true })?.via).toBe("concept");
    expect(findStanceAliasMatch(["Switch to v2.0 now"], vStance, { negationGuard: true })?.via).toBe("surface");
    expect(findStanceAliasMatch(["We switched the documentation generator to v2.0.1"], vStance, { negationGuard: true })).toBeNull();
  });

  it("pins the #866 false-ask cases and leaves the documented 2-char-drop case as known behavior", () => {
    // (#866 issuecomment-7684501415 & 7685569422) — pinned from real repo files:
    // 1. .env / environment (resolved above)
    // 2. String.prototype unordered words (resolved above)
    const exportSessionStance = [{
      description: "sticky memory session store",
      concept: "sticky memory session store",
      aliases: ["in-memory session store"],
    }];
    // Documented limitation (Opus 7685569422): 2-char "in" is dropped before concept tokenization,
    // leaving ["memory", "session", "store"], intentionally outside the narrow dot-token guard.
    expect(findStanceAliasMatch(
      ["// Attach the session memory when the store exposes it"],
      exportSessionStance,
      { negationGuard: true },
    )?.alias).toBe("in-memory session store");
  });

  it("preserves negation softening when a reversing cue precedes a dotted alias match", () => {
    const stance = [{ description: "committing secrets to git", concept: "committing secrets to git", aliases: ["commit .env"] }];
    const hit = findStanceAliasMatch(["Remove .env before running git commit"], stance, { negationGuard: true });
    expect(hit?.negated?.cue).toBe("remove");
  });
});

