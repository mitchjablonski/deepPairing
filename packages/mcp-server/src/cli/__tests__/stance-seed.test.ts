import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FileStore } from "../../store/file-store.js";
import { normalizeConceptKey } from "../../mcp/preflight-validator.js";
import {
  discoverStanceSeedCandidates,
  seedSkipKey,
  STANCE_SEED_MAX_BYTES,
  STANCE_SEED_MAX_CANDIDATES,
} from "../../store/stance-seed.js";
import { runStanceSeedCommand, type StanceSeedIo } from "../stance-seed.js";

const tmpRoots: string[] = [];

function makeProject(prefix = "dp-seed-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpRoots.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpRoots.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeIo(projectRoot: string, overrides: Partial<StanceSeedIo> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const io: StanceSeedIo = {
    projectRoot,
    env: { CLAUDECODE: "1", CI: "1", NO_COLOR: "1" },
    write: (t) => out.push(t),
    writeErr: (t) => err.push(t),
    homeDir: projectRoot,
    openStore: async (root) => FileStore.openPreferencesStore(root),
    ...overrides,
  };
  return { io, out, err };
}

describe("#620 Phase 1 — stance seed --dry-run extractor and guards", () => {
  it("extracts every deterministic marker, ignores code fences, enforces 2-word floor, and reads MADR accepted ADRs", () => {
    const root = makeProject();
    fs.writeFileSync(
      path.join(root, "CLAUDE.md"),
      [
        "# Guidance",
        "- Never mutate global config singletons; pass explicit dependencies instead.",
        "- Don't shell out with unquoted paths because whitespace splits arguments.",
        "- Do not swallow database migration errors silently.",
        "- Avoid synchronous filesystem locks on startup paths.",
        "- Must not cache user credentials in localStorage.",
        "- No longer use legacy XML RPC wrappers in new endpoints.",
        "- Prefer parameterized SQL queries over raw string interpolation.",
        "- Instead of ad-hoc regex parsers, use the shared AST helper.",
        "- Avoid eval. ",
        "- Never store secrets.",
        "",
        "```ts",
        "// Never use in-memory SQLite inside production handlers (fenced code).",
        "```",
        "<!-- Avoid hidden html comment rules. -->",
      ].join("\n"),
      "utf8",
    );

    const adrDir = path.join(root, "docs", "adr");
    fs.mkdirSync(adrDir, { recursive: true });
    fs.writeFileSync(
      path.join(adrDir, "0001-session-store.md"),
      [
        "# Session Store Backend",
        "Status: Accepted",
        "",
        "## Considered Options",
        "* Redis cluster with persistence",
        "* In-memory LRU process cache",
        "* Local flat JSON snapshots",
        "",
        "## Decision Outcome",
        'Chosen option: "Redis cluster with persistence", because cross-worker coordination needs shared durability.',
        "",
        "## Pros and Cons of the Options",
        "### In-memory LRU process cache",
        "- Bad, because restarts drop all active session state",
        "### Local flat JSON snapshots",
        "- Good, because zero external infra",
      ].join("\n"),
      "utf8",
    );

    const res = discoverStanceSeedCandidates(root);
    const whats = res.candidates.map((c) => c.what);
    expect(whats).toContain("mutate global config singletons");
    expect(whats).toContain("shell out with unquoted paths");
    expect(whats).toContain("swallow database migration errors silently");
    expect(whats).toContain("synchronous filesystem locks on startup paths");
    expect(whats).toContain("cache user credentials in localStorage");
    expect(whats).toContain("legacy XML RPC wrappers in new endpoints");
    expect(whats).toContain("raw string interpolation");
    expect(whats).toContain("ad-hoc regex parsers");
    expect(whats).toContain("In-memory LRU process cache");
    expect(whats).toContain("Local flat JSON snapshots");

    // Excluded cases: chosen option, code fence, HTML comment, < 2 content words.
    expect(whats.some((w) => w.includes("Redis cluster"))).toBe(false);
    expect(whats.some((w) => w.includes("SQLite"))).toBe(false);
    expect(whats.some((w) => w.includes("html comment"))).toBe(false);
    expect(whats.some((w) => w === "eval" || w === "store secrets")).toBe(false);

    const lru = res.candidates.find((c) => c.what === "In-memory LRU process cache")!;
    expect(lru.sourceType).toBe("adr");
    expect(lru.relPath).toBe("docs/adr/0001-session-store.md");
    expect(lru.why).toContain("restarts drop all active session state");
    expect(lru.reasonWithAttribution).toMatch(/\(from docs\/adr\/0001-session-store\.md:\d+\)$/);

    const flat = res.candidates.find((c) => c.what === "Local flat JSON snapshots")!;
    expect(flat.why).toContain("cross-worker coordination needs shared durability");
  });

  it("Amendment 3: skips non-accepted/ambiguous ADRs and reversed/contradictory guidance", () => {
    const root = makeProject();
    fs.writeFileSync(
      path.join(root, "AGENTS.md"),
      [
        "- Do not avoid integration harness tests.",
        "- Don't stop validating webhook signatures.",
        "- Instead of Redis cluster, keep Redis cluster for rate limits.",
        "- Never bypass auth checks in middleware handlers.",
      ].join("\n"),
      "utf8",
    );

    const adrDir = path.join(root, "docs", "adr");
    fs.mkdirSync(adrDir, { recursive: true });
    fs.writeFileSync(
      path.join(adrDir, "0002-proposed.md"),
      "Status: Proposed\n## Considered Options\n* Option One alpha\n* Option Two beta\n## Decision Outcome\nChosen option: \"Option One alpha\"\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(adrDir, "0003-ambiguous.md"),
      [
        "Status: Accepted",
        "## Considered Options",
        "* Message queue workers",
        "* Direct webhook delivery",
        "## Decision Outcome",
        'Chosen option: "Unlisted architecture path"',
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(
      path.join(adrDir, "0004-superseded.md"),
      "Status: Accepted (superseded by 0005)\n## Considered Options\n* Legacy cookie tokens\n* Bearer headers\n## Decision Outcome\nChosen option: \"Bearer headers\"\n",
      "utf8",
    );

    const res = discoverStanceSeedCandidates(root);
    expect(res.candidates.map((c) => c.what)).toEqual(["bypass auth checks in middleware handlers"]);
  });

  it("Amendment 1: omits candidates with secrets, host paths, or controls in remainder of line with zero raw leak", async () => {
    const root = makeProject();
    const secretCanary = ["sk", "live", "CanarySecretToken9988776655"].join("_");
    const pathCanary = "/Users/alice/private/prod-key.pem";
    fs.writeFileSync(
      path.join(root, "CLAUDE.md"),
      [
        `- Never embed sandbox tokens; fallback dummy was ${secretCanary} in old scripts.`,
        `- Avoid reading local overrides from ${pathCanary} at startup.`,
        "- Avoid dynamic require paths inside bundled server hooks.",
      ].join("\n"),
      "utf8",
    );

    const { io, out, err } = makeIo(root);
    const code = await runStanceSeedCommand(["--dry-run", "--json"], io);
    expect(code).toBe(0);
    const joined = out.join("") + err.join("");
    expect(joined).not.toContain(secretCanary);
    expect(joined).not.toContain(pathCanary);

    const parsed = JSON.parse(out.join("")) as { omittedUnsafeCount: number; candidates: Array<{ what: string }> };
    expect(parsed.omittedUnsafeCount).toBe(2);
    expect(parsed.candidates.map((c) => c.what)).toEqual(["dynamic require paths inside bundled server hooks"]);
  });

  it("Amendment 1: enforces size bound, escaping symlink containment, and zero writes on fresh or malformed state", async () => {
    const root = makeProject();
    const outside = makeProject("dp-outside-");
    fs.writeFileSync(path.join(outside, "leak.md"), "- Never expose outside rule tokens.\n", "utf8");
    const sub = path.join(outside, "sub");
    fs.mkdirSync(sub);
    fs.writeFileSync(path.join(sub, "nested.md"), "- Never expose symlinked parent rules.\n", "utf8");

    fs.writeFileSync(path.join(root, "CLAUDE.md"), "- Avoid silent error suppression in background workers.\n", "utf8");
    const hugeLines = "- Avoid huge oversized documentation rules.\n".repeat(7000);
    expect(Buffer.byteLength(hugeLines, "utf8")).toBeGreaterThan(STANCE_SEED_MAX_BYTES);
    fs.writeFileSync(path.join(root, "AGENTS.md"), hugeLines, "utf8");

    let symlinkCreated = true;
    try {
      fs.symlinkSync(path.join(outside, "leak.md"), path.join(root, "escape.md"));
      fs.symlinkSync(sub, path.join(root, "outside-dir"), "dir");
    } catch {
      symlinkCreated = false;
    }

    // 1. Fresh checkout: no .deeppairing dir exists and dry-run creates nothing.
    const { io: freshIo, out: freshOut } = makeIo(root);
    expect(await runStanceSeedCommand(["--dry-run"], freshIo)).toBe(0);
    expect(freshOut.join("")).toContain("silent error suppression in background workers");
    expect(fs.existsSync(path.join(root, ".deeppairing"))).toBe(false);

    if (symlinkCreated) {
      const escaped = discoverStanceSeedCandidates(root, {
        explicitPaths: ["escape.md", "outside-dir/nested.md"],
      });
      expect(escaped.filesScanned).toEqual([]);
      expect(escaped.candidates).toEqual([]);
    }

    // 2. Malformed preferences.json + seed-skips.json: dry-run never repairs or modifies bytes.
    const dpDir = path.join(root, ".deeppairing");
    fs.mkdirSync(dpDir, { recursive: true });
    const badPrefs = "{ not valid json !!!";
    const badSkips = "{ truncated skips";
    fs.writeFileSync(path.join(dpDir, "preferences.json"), badPrefs, "utf8");
    fs.writeFileSync(path.join(dpDir, "seed-skips.json"), badSkips, "utf8");

    const { io: malformedIo, out: malformedOut } = makeIo(root);
    expect(await runStanceSeedCommand(["--dry-run"], malformedIo)).toBe(0);
    expect(malformedOut.join("")).toContain("silent error suppression in background workers");
    expect(fs.readFileSync(path.join(dpDir, "preferences.json"), "utf8")).toBe(badPrefs);
    expect(fs.readFileSync(path.join(dpDir, "seed-skips.json"), "utf8")).toBe(badSkips);
    expect(fs.existsSync(path.join(dpDir, "sessions"))).toBe(false);
  });

  it("filters existing stances, confirmed aliases, and seed-skips BEFORE applying the 25-candidate cap", () => {
    const root = makeProject();
    const lines: string[] = [];
    for (let i = 1; i <= 29; i++) {
      lines.push(`- Avoid deterministic pattern number${i} in module boundaries.`);
    }
    fs.writeFileSync(path.join(root, "CLAUDE.md"), lines.join("\n"), "utf8");

    const skipTarget = normalizeConceptKey("deterministic pattern number2 in module boundaries");
    const dpDir = path.join(root, ".deeppairing");
    fs.mkdirSync(dpDir, { recursive: true });
    fs.writeFileSync(
      path.join(dpDir, "seed-skips.json"),
      JSON.stringify({ hashes: [seedSkipKey("CLAUDE.md", skipTarget)] }),
      "utf8",
    );

    const res = discoverStanceSeedCandidates(root, {
      existingStances: [
        {
          description: "legacy pattern rule",
          concept: "deterministic pattern number1 in module boundaries",
          aliases: ["deterministic pattern number3 in module boundaries"],
        },
      ],
    });

    expect(res.skippedExistingCount).toBe(2);
    expect(res.skippedSuppressedCount).toBe(1);
    // 29 total - 2 existing/alias - 1 skip = 26 eligible before cap -> yields full 25 (1 truncated).
    expect(res.totalExtractedBeforeCap).toBe(26);
    expect(res.candidates).toHaveLength(STANCE_SEED_MAX_CANDIDATES);
    expect(res.truncatedByCapCount).toBe(1);
    const whats = res.candidates.map((c) => c.what);
    expect(whats.some((w) => w.includes("number1 ") || w.includes("number2 ") || w.includes("number3 "))).toBe(false);
    expect(whats.some((w) => w.includes("number28 "))).toBe(true);
    expect(whats.some((w) => w.includes("number29 "))).toBe(false);
  });

  it("refuses interactive invocation without --dry-run until precision gate ships", async () => {
    const root = makeProject();
    const { io, err } = makeIo(root);
    expect(await runStanceSeedCommand([], io)).toBe(1);
    expect(err.join("")).toContain("--dry-run");
  });
});
