import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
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
        "- Avoid the cache.",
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
    expect(whats).not.toContain("Local flat JSON snapshots");

    // Excluded cases: chosen option, code fence, HTML comment, < 2 content words.
    expect(whats.some((w) => w.includes("Redis cluster"))).toBe(false);
    expect(whats.some((w) => w.includes("SQLite"))).toBe(false);
    expect(whats.some((w) => w.includes("html comment"))).toBe(false);
    expect(whats.some((w) => w === "eval" || w === "the cache")).toBe(false);

    const lru = res.candidates.find((c) => c.what === "In-memory LRU process cache")!;
    expect(lru.sourceType).toBe("adr");
    expect(lru.relPath).toBe("docs/adr/0001-session-store.md");
    expect(lru.why).toContain("restarts drop all active session state");
    expect(lru.reasonWithAttribution).toMatch(/\(from docs\/adr\/0001-session-store\.md:\d+\)$/);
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
    const badPrefs = "Z9Q7X5";
    const badSkips = "{ truncated skips";
    fs.writeFileSync(path.join(dpDir, "preferences.json"), badPrefs, "utf8");
    fs.writeFileSync(path.join(dpDir, "seed-skips.json"), badSkips, "utf8");

    const openStore = vi.fn(async (projectRoot: string) => FileStore.openPreferencesStore(projectRoot));
    const { io: malformedIo, out: malformedOut, err: malformedErr } = makeIo(root, {
      env: { CLAUDECODE: "1", CI: "1", NO_COLOR: "1", DEEPPAIRING_PROJECT_ROOT: root },
      openStore,
    });
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await runStanceSeedCommand(["--dry-run", "--json"], malformedIo)).toBe(0);
      expect(openStore).toHaveBeenCalledTimes(1);
      expect(openStore).toHaveBeenCalledWith(root);
      const stderr = malformedErr.join("") + consoleError.mock.calls.flat().join("\n");
      const stdout = malformedOut.join("");
      expect(stdout).toContain("silent error suppression in background workers");
      expect(stdout + stderr).not.toContain(path.basename(root));
      expect(stdout + stderr).not.toContain(badPrefs);
    } finally {
      consoleError.mockRestore();
    }
    expect(fs.readFileSync(path.join(dpDir, "preferences.json"), "utf8")).toBe(badPrefs);
    expect(fs.readFileSync(path.join(dpDir, "seed-skips.json"), "utf8")).toBe(badSkips);
    expect(fs.existsSync(path.join(dpDir, "sessions"))).toBe(false);
    expect(fs.readdirSync(dpDir).sort()).toEqual(["preferences.json", "seed-skips.json"]);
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

  it("dedups morphological stances and aliases, keeps negated-only matches, and blocks symlinked non-md targets", () => {
    const root = makeProject();
    fs.writeFileSync(path.join(root, ".env"), "- Never expose secret environment values.\n", "utf8");
    let nonMdSymlinkCreated = true;
    try {
      fs.symlinkSync(path.join(root, ".env"), path.join(root, "trick.md"));
    } catch {
      nonMdSymlinkCreated = false;
    }
    if (nonMdSymlinkCreated) {
      const hidden = discoverStanceSeedCandidates(root, { explicitPaths: ["trick.md"] });
      expect(hidden.filesScanned).toEqual([]);
      expect(hidden.candidates).toEqual([]);
    }

    fs.writeFileSync(
      path.join(root, "CLAUDE.md"),
      [
        "- Never use legacy XML RPC wrappers in new endpoints.",
        "- Avoid ad-hoc regex parsers for structured payloads.",
        "- Avoid remove legacy redis caches when draining sessions.",
        "- Avoid dynamic require paths inside bundled hooks.",
      ].join("\n"),
      "utf8",
    );

    const res = discoverStanceSeedCandidates(root, {
      existingStances: [
        {
          description: "Use legacy XML RPC wrappers in endpoints",
          concept: "legacy xml rpc wrapper in new endpoints",
        },
        {
          description: "Custom structured payload parsing",
          concept: "custom structured parser",
          aliases: ["ad-hoc regex parser"],
        },
        {
          description: "Legacy redis caches",
          concept: "legacy redis caches",
        },
      ],
    });

    // Candidate 1 matches existing concept morphologically; candidate 2 matches confirmed alias morphologically.
    expect(res.skippedExistingCount).toBe(2);
    const whats = res.candidates.map((c) => c.what);
    // Candidate 3 hits only through a negating cue ("remove") -> kept per Amendment 3.
    expect(whats).toContain("remove legacy redis caches when draining sessions");
    expect(whats).toContain("dynamic require paths inside bundled hooks");
    expect(whats).not.toContain("legacy XML RPC wrappers in new endpoints");
    expect(whats).not.toContain("ad-hoc regex parsers for structured payloads");
  });

  it("parses emoji-prefixed guidance, labeled Option N ADRs with indented Cons, and numbered Chosen option N ADRs", () => {
    const root = makeProject();
    fs.writeFileSync(
      path.join(root, "AGENTS.md"),
      "- ❌ DON'T use inline styles in components.\n- Never push directly, or overwrite remote branches.\n",
      "utf8",
    );
    const adrDir = path.join(root, "docs", "adr");
    fs.mkdirSync(adrDir, { recursive: true });
    fs.writeFileSync(
      path.join(adrDir, "0010-lodash.md"),
      [
        "## Status",
        "Accepted",
        "## Considered Options",
        "- **Option 1: Keep Lodash dependency.**",
        "  - Cons: External CVE surface.",
        "- **Option 2: Remove Lodash completely.**",
        "  - Pros: Zero third-party surface.",
        "## Decision Outcome",
        'Chosen option: **"Option 2"**, because native JS covers every helper.',
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(
      path.join(adrDir, "0011-vector.md"),
      [
        "- Status: accepted",
        "## Considered Options",
        "1. Azure SQL Database",
        "2. Azure AI Search",
        "## Decision Outcome",
        'Chosen option 1: "Azure SQL Database", because the prototype already uses it.',
        "## Pros and Cons of the Options",
        "### Azure AI Search",
        "- ❌ Separate paid service without rate-limit state.",
      ].join("\n"),
      "utf8",
    );

    const res = discoverStanceSeedCandidates(root);
    const whats = res.candidates.map((c) => c.what);
    expect(whats).toContain("use inline styles in components");
    expect(whats).toContain("Keep Lodash dependency");
    expect(whats).toContain("Azure AI Search");

    const lodashOpt = res.candidates.find((c) => c.what === "Keep Lodash dependency")!;
    expect(lodashOpt.why).toBe("External CVE surface");

    const aiSearch = res.candidates.find((c) => c.what === "Azure AI Search")!;
    expect(aiSearch.why).toContain("Separate paid service without rate-limit state");

    const pushRule = res.candidates.find((c) => c.what === "push directly")!;
    expect(pushRule.why).toBe("Never push directly, or overwrite remote branches");
  });

  it("skips negated comparisons and exception qualifiers without inversion or truncation", () => {
    const root = makeProject();
    fs.writeFileSync(
      path.join(root, "CLAUDE.md"),
      [
        "- Don't use mocked network clients instead of in-memory fakes.",
        "- Never use shell scripts instead of typed Node tools.",
        "- Don't prefer mocked clients over in-memory fakes.",
        "- You must not use raw SQL instead of parameterized queries.",
        "- In CI scripts, agents should not use curl instead of typed Node tools.",
        "- In unit tests, do not prefer live sockets over in-memory fakes.",
        "- Instead of raw SQL, don't bypass the query builder.",
        "- It is not permitted to prefer mocked clients over in-memory fakes.",
        "- Prefer not to use in-memory fakes over real network clients.",
        "- When running locally, prefer in-memory fakes over real network clients.",
        "- Instead of raw SQL, for this migration, don't bypass the query builder.",
        "- Avoid raw SQL queries, unless the ORM cannot express them.",
        "- Avoid raw SQL queries; unless the ORM cannot express them.",
        "- Avoid editing generated files, if the source is available.",
        "- Avoid global mutable state (except in test fixtures).",
        "- Never bypass schema checks, only if running migrations.",
        "- Do not drop database tables without a backup snapshot.",
        "- Avoid dynamic require paths inside bundled hooks.",
      ].join("\n"),
      "utf8",
    );

    const res = discoverStanceSeedCandidates(root);
    expect(res.candidates.map((c) => c.what)).toEqual(["dynamic require paths inside bundled hooks"]);
  });

  it("Amendment 1: omits filesScanned paths containing bidi or control characters from --json output", async () => {
    const root = makeProject();
    fs.writeFileSync(path.join(root, "CLAUDE.md"), "- Avoid dynamic require paths inside bundled hooks.\n", "utf8");
    const bidiName = `note-\u202emd.md`;
    const adrDir = path.join(root, "docs", "adr");
    fs.mkdirSync(adrDir, { recursive: true });
    let created = true;
    try {
      fs.writeFileSync(path.join(adrDir, bidiName), "# Bidi path\nStatus: Accepted\n", "utf8");
    } catch {
      created = false;
    }

    if (created) {
      const { io, out } = makeIo(root);
      const code = await runStanceSeedCommand(["--dry-run", "--json"], io);
      expect(code).toBe(0);
      const jsonOut = out.join("");
      expect(jsonOut).not.toContain("\u202e");
      const parsed = JSON.parse(jsonOut) as { filesScanned: Array<{ relPath: string }> };
      expect(parsed.filesScanned.map((f) => f.relPath)).toEqual(["CLAUDE.md"]);
    }
  });

  it.each([
    { name: "mismatched number and name", status: "Status: Accepted", chosen: 1, expected: [] },
    { name: "conflicting status", status: "Status: Accepted\nStatus: Superseded", chosen: 2, expected: [] },
    { name: "consistent number and name", status: "Status: Accepted", chosen: 2, expected: ["In-memory fakes"] },
  ])("extracts numbered ADR options with $name", ({ status, chosen, expected }) => {
    const root = makeProject();
    const adrDir = path.join(root, "docs", "adr");
    fs.mkdirSync(adrDir, { recursive: true });
    fs.writeFileSync(
      path.join(adrDir, "network-clients.md"),
      [
        status,
        "## Status Quo",
        "Each team has a different approach.",
        "## Considered Options",
        "1. In-memory fakes",
        "  - Con: Diverges from real socket timeout behavior",
        "2. Mocked network clients",
        "## Decision Outcome",
        `Chosen option ${chosen}: "Mocked network clients"`,
      ].join("\n"),
      "utf8",
    );

    const result = discoverStanceSeedCandidates(root);
    expect(result.filesScanned.map((file) => file.relPath)).toEqual(["docs/adr/network-clients.md"]);
    expect(result.candidates.map((candidate) => candidate.what)).toEqual(expected);
  });

  it.each([
    { name: "selected option", option: " — /home/SyntheticAdrHost/cache", decision: "", expected: [], omitted: 1, omittedAdr: 1 },
    { name: "decision link", option: "", decision: "(/home/SyntheticAdrHost/cache)", expected: [], omitted: 1, omittedAdr: 1 },
    { name: "clean decision", option: "", decision: "", expected: ["In-memory fakes"], omitted: 0, omittedAdr: 0 },
  ])("screens the raw ADR $name before normalization", async ({ option, decision, expected, omitted, omittedAdr }) => {
    const root = makeProject();
    const adrDir = path.join(root, "docs", "adr");
    fs.mkdirSync(adrDir, { recursive: true });
    const selected = decision ? "[Mocked network clients]" + decision : "Mocked network clients";
    fs.writeFileSync(
      path.join(adrDir, "network-clients.md"),
      [
        "Status: Accepted",
        "## Considered Options",
        "1. In-memory fakes",
        "  - Con: Diverges from real socket timeout behavior",
        "2. Mocked network clients" + option,
        "## Decision Outcome",
        'Chosen option 2: "' + selected + '"',
      ].join("\n"),
      "utf8",
    );

    const { io, out, err } = makeIo(root);
    expect(await runStanceSeedCommand(["--dry-run", "--json"], io)).toBe(0);
    const stdout = out.join("");
    expect(stdout + err.join("")).not.toContain("SyntheticAdrHost");
    const result = JSON.parse(stdout) as {
      omittedUnsafeCount: number;
      omittedUnsafeAdrCount: number;
      candidates: Array<{ what: string }>;
    };
    expect(result.omittedUnsafeCount).toBe(omitted);
    expect(result.omittedUnsafeAdrCount).toBe(omittedAdr);
    expect(result.candidates.map(({ what }) => what)).toEqual(expected);
  });

  it("omits sensitive assignments, flags and authorization values from both previews", async () => {
    const root = makeProject();
    const marker = "SyntheticPreviewMarker";
    const examples = [
      JSON.stringify({ password: marker }),
      `{'api_key': '!${marker}'}`,
      `Authorization: Bearer ${marker}`,
      JSON.stringify({ Authorization: "Basic " + marker }),
      `password=!${marker}`,
      `password: $${marker}`,
      `password: p@${marker}`,
      `password => "${marker}"`,
      `password := "${marker}"`,
      `token = “${marker}”`,
      JSON.stringify(JSON.stringify({ password: marker })),
      JSON.stringify({ private_key: marker, mode: "example" }),
      JSON.stringify({ pwd: marker }),
      `PASSPHRASE="${marker}"`,
      `AWS_SECRET_ACCESS_KEY=${marker}`,
      `SECRET_KEY=${marker}`,
      `Authorization: Token ${marker}`,
      `Authorization: ApiKey ${marker}`,
      `Authorization: ${marker}`,
      `Bearer ${marker}99`,
      `Authorization Bearer ${marker}`,
      `--password ${marker}`,
      `--proxy-password ${marker}`,
    ];
    fs.writeFileSync(
      path.join(root, "AGENTS.md"),
      [
        ...examples.map((example) => `- Avoid logging settings like ${example}.`),
        "- Avoid logging bearer credentials in debug messages.",
        "- Avoid putting tokens in URLs.",
        "- Avoid access-token storage in the browser.",
      ].join("\n"),
      "utf8",
    );

    for (const flags of [[], ["--json"]]) {
      const { io, out, err } = makeIo(root);
      expect(await runStanceSeedCommand(["--dry-run", ...flags], io)).toBe(0);
      const stdout = out.join("");
      expect(stdout + err.join("")).not.toContain(marker);
      expect(stdout).toContain("logging bearer credentials in debug messages");
      expect(stdout).toContain("putting tokens in URLs");
      expect(stdout).toContain("access-token storage in the browser");
      if (flags.length) {
        const result = JSON.parse(stdout);
        expect(result.omittedUnsafeCount).toBe(examples.length);
        expect(result.candidates).toHaveLength(3);
      }
    }
  });

  it("omits host paths in Markdown and Windows paths with either separator", async () => {
    const root = makeProject();
    fs.writeFileSync(
      path.join(root, "CLAUDE.md"),
      [
        "- Avoid hardcoded cache paths such as C:/Users/SyntheticName/private-cache/state.json.",
        "- Avoid hardcoded cache paths such as </home/SyntheticName/private-cache/state.json>.",
        "- Avoid hardcoded cache paths such as C:\\Users\\SyntheticName\\private-cache\\state.json.",
        "- Avoid hardcoded network shares such as \\\\SyntheticName\\cache\\state.json.",
        "- Avoid hardcoded runtime paths such as /var/lib/SyntheticName/state.json.",
        "- Avoid fixed service endpoints such as [2001:db8::64].",
        "- Avoid dynamic require paths inside bundled hooks.",
        "- Avoid redundant std::move calls.",
      ].join("\n"),
      "utf8",
    );

    const { io, out, err } = makeIo(root);
    expect(await runStanceSeedCommand(["--dry-run", "--json"], io)).toBe(0);
    const stdout = out.join("");
    expect(stdout + err.join("")).not.toContain("SyntheticName");
    expect(stdout + err.join("")).not.toContain("2001:db8::64");
    expect(JSON.parse(stdout)).toMatchObject({
      omittedUnsafeCount: 6,
      candidates: [{ what: "dynamic require paths inside bundled hooks" }, { what: "redundant std::move calls" }],
    });
  });

  it.skipIf(process.platform === "win32")("omits filenames with LF from both text and JSON output", async () => {
    const root = makeProject();
    const unsafeName = "note\npreview.md";
    fs.writeFileSync(path.join(root, unsafeName), "- Avoid global mutable state.\n", "utf8");
    fs.writeFileSync(path.join(root, "safe.md"), "- Avoid dynamic require paths inside bundled hooks.\n", "utf8");

    const text = makeIo(root);
    expect(await runStanceSeedCommand([unsafeName, "safe.md", "--dry-run"], text.io)).toBe(0);
    expect(text.out.join("")).toContain("safe.md:1");
    expect(text.out.join("") + text.err.join("")).not.toContain("preview.md");

    const json = makeIo(root);
    expect(await runStanceSeedCommand([unsafeName, "safe.md", "--dry-run", "--json"], json.io)).toBe(0);
    const jsonOut = json.out.join("");
    expect(jsonOut + json.err.join("")).not.toContain("preview.md");
    expect(JSON.parse(jsonOut)).toMatchObject({
      filesScanned: [{ relPath: "safe.md" }],
      candidates: [{ relPath: "safe.md", what: "dynamic require paths inside bundled hooks" }],
    });
  });

  it("rejects an unknown flag without reflecting its value", async () => {
    const { io, out, err } = makeIo(makeProject());
    const canary = "SYNTHETIC_FLAG_TOKEN_123456";
    expect(await runStanceSeedCommand(["--dry-run", "--json", `--token=${canary}`], io)).toBe(1);
    expect(err.join("")).toContain("Usage:");
    expect(out.join("") + err.join("")).not.toContain(canary);
  });

  it.each([
    "outside directory symlink",
    ...(process.platform === "win32" ? [] : ["outside file symlink"]),
    "oversize file",
    "nonregular preferences",
  ])("aborts without opening preferences for %s", async (kind) => {
    const root = makeProject("dp-seed-private-root-");
    const prefsDir = path.join(root, ".deeppairing");
    const prefsPath = path.join(prefsDir, "preferences.json");
    fs.writeFileSync(path.join(root, "CLAUDE.md"), "- Avoid global mutable state.\n", "utf8");
    if (kind === "outside directory symlink") {
      const outside = makeProject("dp-seed-private-target-");
      fs.writeFileSync(path.join(outside, "preferences.json"), "{}", "utf8");
      fs.symlinkSync(outside, prefsDir, process.platform === "win32" ? "junction" : "dir");
    } else {
      fs.mkdirSync(prefsDir);
      if (kind === "outside file symlink") {
        const outsidePrefs = path.join(makeProject("dp-seed-private-target-"), "preferences.json");
        fs.writeFileSync(outsidePrefs, "{}", "utf8");
        fs.symlinkSync(outsidePrefs, prefsPath, "file");
      } else if (kind === "oversize file") {
        fs.writeFileSync(prefsPath, "{}" + " ".repeat(256 * 1024), "utf8");
      } else {
        fs.mkdirSync(prefsPath);
      }
    }

    const openStore = vi.fn(async (projectRoot: string) => FileStore.openPreferencesStore(projectRoot));
    const { io, out, err } = makeIo(root, { env: { DEEPPAIRING_PROJECT_ROOT: root }, openStore });
    expect(await runStanceSeedCommand(["--dry-run", "--json"], io)).toBe(1);
    expect(out).toEqual([]);
    expect(openStore).not.toHaveBeenCalled();
    const errText = err.join("").trim();
    expect(errText).toMatch(/^✗ [^\r\n]*preferences[^\r\n]*$/i);
    if (kind === "oversize file") {
      expect(errText).toContain("too large");
      expect(errText).toContain("256 KB");
      expect(errText).not.toContain("Cannot safely read");
    } else {
      expect(errText).toContain("Cannot safely read preferences.json");
    }
    expect(errText).not.toMatch(/dp-seed-private-|CLAUDE\.md/i);
  });

  it("narrows ADRs to explicit cons, preserves parenthetical/dotted qualifiers, and drops overlapping or option-N refs", () => {
    const root = makeProject();
    const adrDir = path.join(root, "docs", "adr");
    fs.mkdirSync(adrDir, { recursive: true });
    fs.writeFileSync(
      path.join(adrDir, "0020-wijmo-style.md"),
      [
        "Status: Accepted",
        "## Considered Options",
        "- Option 1: Keep legacy version only",
        "- Option 2: Upgrade to `2026v1` (Build `5.20261.50`) and refresh the vendored type definitions only",
        "- Option 3: Upgrade to `2026v1`, refresh vendored types, and add `wijmo` as an explicit devDependency in `package.json`",
        "- Option 4: As option 1, plus manual CSS overrides",
        "- Option 5: Upgrade to `2026v1`, refresh vendored types",
        "## Decision Outcome",
        'Chosen option: "Option 3", because bundled typings eliminate build drift.',
        "Further notes about overall release timing.",
        "## Pros and Cons of the Options",
        "### Option 2: Upgrade to `2026v1` (Build `5.20261.50`) and refresh the vendored type definitions only",
        "- Bad, because consumer apps cannot resolve `@mescius/wijmo` without an explicit package dependency",
        "### Option 4: As option 1, plus manual CSS overrides",
        "- Bad, because manual overrides break theme upgrades",
        "### Option 5: Upgrade to `2026v1`, refresh vendored types",
        "- Bad, because misses explicit devDependency",
      ].join("\n"),
      "utf8",
    );

    const res = discoverStanceSeedCandidates(root);
    expect(res.candidates.map((c) => c.what)).toEqual([
      "Upgrade to 2026v1 (Build 5.20261.50) and refresh the vendored type definitions only",
    ]);
    expect(res.candidates[0]!.why).toContain("consumer apps cannot resolve");
  });

  it("screens shared choice identity once per ADR, catches /workspace paths, and allows unused outcome prose", async () => {
    const root = makeProject();
    const adrDir = path.join(root, "docs", "adr");
    fs.mkdirSync(adrDir, { recursive: true });
    fs.writeFileSync(
      path.join(root, "CLAUDE.md"),
      [
        "- Avoid writing temporary secrets to /workspace/SyntheticName/cache.json.",
        "- Avoid dynamic require paths inside bundled hooks.",
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(
      path.join(adrDir, "0030-routes-and-links.md"),
      [
        "Status: Accepted",
        "## Considered Options",
        "1. In-memory fakes",
        "  - Con: Diverges from real transport error handling",
        "2. Mocked network clients",
        "## Decision Outcome",
        'Chosen option 2: "Mocked network clients"',
        "The client calls /health before use.",
        "See [the follow-up](/docs/adr/0002-y.md) and GET /users/profile.",
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(
      path.join(adrDir, "0031-real-host-path.md"),
      [
        "Status: Accepted",
        "## Considered Options",
        "1. Shared local socket cache",
        "  - Con: Fails across worker containers",
        "2. Ephemeral local files",
        "  - Con: Races on concurrent restarts",
        '3. [Redis store](/workspace/SyntheticAdrHost/cache)',
        "## Decision Outcome",
        'Chosen option 3: "[Redis store](/workspace/SyntheticAdrHost/cache)"',
      ].join("\n"),
      "utf8",
    );

    const jsonIo = makeIo(root);
    expect(await runStanceSeedCommand(["--dry-run", "--json"], jsonIo.io)).toBe(0);
    expect(jsonIo.out.join("") + jsonIo.err.join("")).not.toContain("SyntheticAdrHost");
    expect(jsonIo.out.join("") + jsonIo.err.join("")).not.toContain("SyntheticName");
    const parsed = JSON.parse(jsonIo.out.join("")) as {
      omittedUnsafeCount: number;
      omittedUnsafeAdrCount: number;
      candidates: Array<{ what: string; relPath: string }>;
    };
    // 1 guidance (/workspace) + 2 candidates in 0031-real-host-path (1 ADR skipped) = 3 omitted, 1 ADR skipped
    expect(parsed.omittedUnsafeCount).toBe(3);
    expect(parsed.omittedUnsafeAdrCount).toBe(1);
    expect(parsed.candidates.map((c) => c.what)).toEqual([
      "dynamic require paths inside bundled hooks",
      "In-memory fakes",
    ]);

    const textIo = makeIo(root);
    expect(await runStanceSeedCommand(["--dry-run"], textIo.io)).toBe(0);
    expect(textIo.out.join("")).toContain("3 omitted by safety filter (1 ADR(s) skipped)");
    expect(textIo.out.join("") + textIo.err.join("")).not.toContain("SyntheticAdrHost");
  });

  it("preserves dash glosses and closing parens, skips overlong labels and matcher self-blocks, and drops unusable cons or blank headings", async () => {
    const root = makeProject();
    const adrDir = path.join(root, "docs", "adr");
    fs.mkdirSync(adrDir, { recursive: true });
    const overlongOption =
      "Use a deliberately overlong custom serialization wrapper that exceeds one hundred and twenty characters in total candidate length";
    expect(overlongOption.length).toBeGreaterThan(120);

    // Indented-cons format: gloss dash, closing paren, overlong skip, unusable cons
    fs.writeFileSync(
      path.join(adrDir, "0040-indented-cons.md"),
      [
        "Status: Accepted",
        "## Considered Options",
        "- In-memory cache — legacy serializer only",
        "  - Con: Drops pending entries on restart",
        "- Refresh vendored type definitions (Build 5.20261.50)",
        "  - Con: Requires manual typedef regeneration",
        `- ${overlongOption}`,
        "  - Con: Too verbose for runtime checks",
        "- Punctuation only option",
        "  - Con: ---",
        "- Short negative con option",
        "  - Con: no",
        "- External cache",
        "## Decision Outcome",
        'Chosen option: "External cache"',
      ].join("\n"),
      "utf8",
    );

    // Pros-and-cons format: short numeric difference caught by findRejectedApproachMatch + blank heading clears activeOption
    fs.writeFileSync(
      path.join(adrDir, "0041-matcher-and-headings.md"),
      [
        "Status: Accepted",
        "## Considered Options",
        "- Option 1: Refresh vendored type definitions (Build 5.20261.50)",
        "- Option 2: External worker cache",
        "- Option 3: Refresh vendored type definitions (Build 5.20261.51)",
        "- Option 4: Stale direct polling",
        "## Decision Outcome",
        'Chosen option: "Option 3"',
        "## Pros and Cons of the Options",
        "### Option 1: Refresh vendored type definitions (Build 5.20261.50)",
        "- Bad, because misses hotfix patch build",
        "### Option 2: External worker cache",
        "- Bad, because adds unnecessary network hop",
        "### ---",
        "- Bad, because must not attach to External worker cache after blank heading",
        "### Option 4: Stale direct polling",
        "- Bad, because ---",
      ].join("\n"),
      "utf8",
    );

    const jsonIo = makeIo(root);
    expect(await runStanceSeedCommand(["--dry-run", "--json"], jsonIo.io)).toBe(0);
    const parsed = JSON.parse(jsonIo.out.join("")) as {
      candidates: Array<{ what: string; why: string }>;
    };
    expect(parsed.candidates.map((c) => c.what)).toEqual([
      "In-memory cache — legacy serializer only",
      "Refresh vendored type definitions (Build 5.20261.50)",
      "External worker cache",
    ]);
    const external = parsed.candidates.find((c) => c.what === "External worker cache")!;
    expect(external.why).toBe("adds unnecessary network hop");
    expect(external.why).not.toContain("must not attach");

    const textIo = makeIo(root);
    expect(await runStanceSeedCommand(["--dry-run"], textIo.io)).toBe(0);
    const textOut = textIo.out.join("");
    expect(textOut).toContain("what:   In-memory cache — legacy serializer only");
    expect(textOut).toContain("what:   Refresh vendored type definitions (Build 5.20261.50)");
    expect(textOut).toContain("why:    adds unnecessary network hop (from docs/adr/0041-matcher-and-headings.md:");
    expect(textOut).not.toContain("must not attach");
  });

  it("resets active option on empty headings and bare list items across text and JSON", async () => {
    const root = makeProject();
    const adrDir = path.join(root, "docs", "adr");
    fs.mkdirSync(adrDir, { recursive: true });
    fs.writeFileSync(
      path.join(adrDir, "0042-empty-boundaries.md"),
      [
        "Status: Accepted",
        "## Considered Options",
        "1. First candidate option",
        "  - Con: Valid reason for first option",
        "2.",
        "  - Con: Orphan con after bare numbered item must not attach",
        "-",
        "  - Con: Orphan con after bare bullet must not attach",
        "- Chosen final option",
        "## Decision Outcome",
        'Chosen option: "Chosen final option"',
        "## Pros and Cons of the Options",
        "### First candidate option",
        "###",
        "- Bad, because orphan con after bare heading must not attach",
        "###   ",
        "- Bad, because orphan con after whitespace heading must not attach",
      ].join("\n"),
      "utf8",
    );

    const jsonIo = makeIo(root);
    expect(await runStanceSeedCommand(["--dry-run", "--json"], jsonIo.io)).toBe(0);
    const parsed = JSON.parse(jsonIo.out.join("")) as {
      candidates: Array<{ what: string; why: string }>;
    };
    expect(parsed.candidates.map((c) => [c.what, c.why])).toEqual([
      ["First candidate option", "Valid reason for first option"],
    ]);

    const textIo = makeIo(root);
    expect(await runStanceSeedCommand(["--dry-run"], textIo.io)).toBe(0);
    const textOut = textIo.out.join("");
    expect(textOut).toContain("why:    Valid reason for first option");
    expect(textOut).not.toContain("must not attach");
  });

  it("screens colon-prefixed paths and formatted 'because' outcome links without false-blocking URLs", async () => {
    const root = makeProject();
    const adrDir = path.join(root, "docs", "adr");
    fs.mkdirSync(adrDir, { recursive: true });
    fs.writeFileSync(
      path.join(adrDir, "0043-colon-path.md"),
      [
        "Status: Accepted",
        "## Considered Options",
        "1. Remote encrypted store",
        "  - Con: Adds network round trip",
        "2. Cache location:/workspace/SyntheticName/cache",
        "## Decision Outcome",
        'Chosen option 2: "Cache location:/workspace/SyntheticName/cache"',
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(
      path.join(adrDir, "0044-formatted-because-link.md"),
      [
        "Status: Accepted",
        "## Considered Options",
        "1. Local volatile memory",
        "  - Con: Evicts state on restart",
        "2. Works because fast External cache",
        "## Decision Outcome",
        'Chosen option 2: **"Works because fast [External cache](/workspace/SyntheticAdrHost/cache)"**, because it wins.',
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(
      path.join(adrDir, "0045-clean-formatted-because-and-url.md"),
      [
        "Status: Accepted",
        "## Considered Options",
        "1. Legacy polling worker",
        "  - Con: High idle database load",
        "2. Works because fast Event Queue",
        "## Decision Outcome",
        'Chosen option 2: **"Works because fast Event Queue"**, because https://example.com/health stays live.',
      ].join("\n"),
      "utf8",
    );

    const jsonIo = makeIo(root);
    expect(await runStanceSeedCommand(["--dry-run", "--json"], jsonIo.io)).toBe(0);
    const jsonText = jsonIo.out.join("") + jsonIo.err.join("");
    expect(jsonText).not.toContain("SyntheticName");
    expect(jsonText).not.toContain("SyntheticAdrHost");
    const parsed = JSON.parse(jsonIo.out.join("")) as {
      omittedUnsafeCount: number;
      omittedUnsafeAdrCount: number;
      candidates: Array<{ what: string; why: string }>;
    };
    expect(parsed.omittedUnsafeCount).toBe(2);
    expect(parsed.omittedUnsafeAdrCount).toBe(2);
    expect(parsed.candidates.map((c) => c.what)).toEqual(["Legacy polling worker"]);

    const textIo = makeIo(root);
    expect(await runStanceSeedCommand(["--dry-run"], textIo.io)).toBe(0);
    const textOut = textIo.out.join("") + textIo.err.join("");
    expect(textOut).not.toContain("SyntheticName");
    expect(textOut).not.toContain("SyntheticAdrHost");
    expect(textOut).toContain("Legacy polling worker");
    expect(textOut).toContain("2 omitted by safety filter (2 ADR(s) skipped)");
  });

  it("drops placeholder cons before joining and preserves literal underscores in identifiers", async () => {
    const root = makeProject();
    const adrDir = path.join(root, "docs", "adr");
    fs.mkdirSync(adrDir, { recursive: true });
    fs.writeFileSync(
      path.join(adrDir, "0046-placeholders-and-underscores.md"),
      [
        "Status: Accepted",
        "## Considered Options",
        "- Option 1: Placeholder indented option",
        "  - Con: N/A",
        "  - Con: no",
        "  - Con: no",
        "- Option 2: Placeholder none subsection",
        "- Option 3: Custom `std::pmr_memory_resource` allocator",
        "  - Con: Exhausts `arena_block_pool` under `std::pmr_memory_resource` pressure",
        "- Option 4: Standard heap allocator with foo_bar_baz pooling",
        "## Decision Outcome",
        'Chosen option: "Option 4", because default allocation is predictable.',
        "## Pros and Cons of the Options",
        "### Option 2: Placeholder none subsection",
        "- Bad, because None",
        "- Bad, because no",
      ].join("\n"),
      "utf8",
    );

    const jsonIo = makeIo(root);
    expect(await runStanceSeedCommand(["--dry-run", "--json"], jsonIo.io)).toBe(0);
    const parsed = JSON.parse(jsonIo.out.join("")) as {
      candidates: Array<{ what: string; why: string }>;
    };
    expect(parsed.candidates.map((c) => [c.what, c.why])).toEqual([
      [
        "Custom std::pmr_memory_resource allocator",
        "Exhausts arena_block_pool under std::pmr_memory_resource pressure",
      ],
    ]);

    const textIo = makeIo(root);
    expect(await runStanceSeedCommand(["--dry-run"], textIo.io)).toBe(0);
    const textOut = textIo.out.join("");
    expect(textOut).toContain("what:   Custom std::pmr_memory_resource allocator");
    expect(textOut).toContain("why:    Exhausts arena_block_pool under std::pmr_memory_resource pressure");
    expect(textOut).not.toContain("Placeholder");
  });

  it("reports file-size limit when a valid large preferences.json exceeds 256 KB", async () => {
    const root = makeProject();
    const dpDir = path.join(root, ".deeppairing");
    fs.mkdirSync(dpDir, { recursive: true });
    const rejectedApproaches = Array.from({ length: 150 }, (_, i) => ({
      concept: `synthetic pattern number ${i}`,
      description: `Synthetic pattern number ${i} with padded rationale `.padEnd(1800, "x"),
    }));
    const rawPrefs = JSON.stringify({ rejectedApproaches, approvedPatterns: [] });
    expect(Buffer.byteLength(rawPrefs, "utf8")).toBeGreaterThan(STANCE_SEED_MAX_BYTES);
    fs.writeFileSync(path.join(dpDir, "preferences.json"), rawPrefs, "utf8");
    fs.writeFileSync(path.join(root, "CLAUDE.md"), "- Avoid global mutable state.\n", "utf8");

    const openStore = vi.fn(async (projectRoot: string) => FileStore.openPreferencesStore(projectRoot));
    const { io, out, err } = makeIo(root, { env: { DEEPPAIRING_PROJECT_ROOT: root }, openStore });
    expect(await runStanceSeedCommand(["--dry-run", "--json"], io)).toBe(1);
    expect(out).toEqual([]);
    expect(openStore).not.toHaveBeenCalled();
    expect(err.join("")).toContain("too large");
    expect(err.join("")).toContain("256 KB");
    expect(err.join("")).not.toContain("synthetic pattern number");
  });

  it("uses the description when a stored stance has a non-string concept", async () => {
    const root = makeProject();
    const prefsDir = path.join(root, ".deeppairing");
    const prefsPath = path.join(prefsDir, "preferences.json");
    fs.mkdirSync(prefsDir);
    const prefs = JSON.stringify({
      rejectedApproaches: [
        { concept: 42, description: "global mutable state" },
        { concept: "hardcoded timeout values", description: "hardcoded timeout values" },
      ],
      approvedPatterns: ["use parameterized queries"],
    });
    fs.writeFileSync(prefsPath, prefs, "utf8");
    fs.writeFileSync(
      path.join(root, "CLAUDE.md"),
      "- Avoid global mutable state.\n- Avoid hardcoded timeout values.\n- Avoid unbounded retries.\n",
      "utf8",
    );

    const { io, out, err } = makeIo(root, { env: { DEEPPAIRING_PROJECT_ROOT: root } });
    expect(await runStanceSeedCommand(["--dry-run", "--json"], io)).toBe(0);
    expect(err).toEqual([]);
    expect(JSON.parse(out.join(""))).toMatchObject({
      skippedExistingCount: 2,
      candidates: [{ what: "unbounded retries" }],
    });
    expect(fs.readFileSync(prefsPath, "utf8")).toBe(prefs);
  });

  it.each([
    ["Chosen option 2: External cache\nThe client calls /health.\nSee [guide](/docs/testing).", "External cache", 0],
    ['Chosen option 2: "External cache".', "External cache", 0],
    ["Chosen option 2: “External cache”.", "External cache", 0],
    ['Chosen option 2: "External cache",', "External cache", 0],
    ['Chosen option 2: "The team\'s external cache", because it wins.', "The team's external cache", 0],
    ['**Chosen option 2:** "External cache", because it checks /health.', "External cache", 0],
    ['**Chosen option 2: "External cache", because it checks /health.**', "External cache", 0],
    ["Chosen option 2: **External cache, because it checks /health.**", "External cache", 0],
    ["Chosen option 2: **[External cache](/workspace/SyntheticName/cache), because it wins.**", "External cache", 1],
    ['**Chosen option 2:** "[External cache](/workspace/SyntheticName/cache)", because it wins.', "External cache", 1],
    ['Chosen option 2: "Works because fast", because it checks /health.', "Works because fast", 0],
    ['Chosen option 2: External cache, because ' + "because ".repeat(3_000) + "/health.", "External cache", 0],
    ["Chosen option 2: External" + " ".repeat(20_000) + "cache", "External cache", 0],
  ] as const)("screens the raw choice independently of its rationale (case %#)", (choice, selected, omitted) => {
    const root = makeProject();
    const dir = path.join(root, "docs", "adr");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "choice.md"), [
      "Status: Accepted",
      "## Considered Options",
      "1. Local file snapshots",
      "   - Con: Cannot coordinate writers",
      "2. " + selected,
      "## Decision Outcome",
      choice,
    ].join("\n"));
    const result = discoverStanceSeedCandidates(root);
    expect(result.omittedUnsafeAdrCount).toBe(omitted);
    expect(result.candidates.map((c) => c.what)).toEqual(omitted ? [] : ["Local file snapshots"]);
    expect(JSON.stringify(result)).not.toMatch(/SyntheticName|\/health/);
  });

  it("leaves literal private-use characters for validation instead of expanding them as code references", () => {
    const root = makeProject();
    const dir = path.join(root, "docs", "adr");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "literal.md"), [
      "Status: Accepted",
      "## Considered Options",
      "1. **Local** \x60arena_block_pool\x60 + literal \uE0000\uE000",
      "   - Con: Cannot coordinate writers",
      "2. External cache",
      "3. **Legacy** \x60fixed_block_pool\x60",
      "   - Con: Cannot scale to larger blocks",
      "## Decision Outcome",
      "Chosen option 2: External cache",
    ].join("\n"));
    expect(discoverStanceSeedCandidates(root).candidates.map((c) => c.what))
      .toEqual(["Legacy fixed_block_pool"]);
  });

  it("skips reminders phrased as prohibitions while preserving direct prohibitions", () => {
    const root = makeProject();
    fs.writeFileSync(path.join(root, "CLAUDE.md"), [
      "- Don't forget to regenerate generated clients.",
      "- Don't hesitate to rerun validation checks.",
      "- Don't fail to report configuration drift.",
      "- Don't neglect to update compatibility tables.",
      "- Don't omit recording benchmark results.",
      "- Don't miss checking runtime permissions.",
      "- Don't delay restoring production backups.",
      "- Don't worry about refreshing mock payloads.",
      "- Don't be afraid to request design input.",
      "- Don't just validate compiled output.",
      "- Don't only document expected behavior.",
      "- Do not ignore failing tests.",
    ].join("\n"));

    expect(discoverStanceSeedCandidates(root).candidates.map((c) => c.what))
      .toEqual(["ignore failing tests"]);
  });

  it("joins indented ADR option names and cons with attribution to the opening option line", () => {
    const root = makeProject();
    const dir = path.join(root, "docs", "adr");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "wrapped.md"), [
      "Status: Accepted",
      "## Considered Options",
      "1. Immutable event",
      "   archive",
      "   - Con: Delays replay",
      "     on failover",
      "2. External worker",
      "   queue",
      "3. Shared request",
      "   journal",
      "## Decision Outcome",
      'Chosen option 2: "External worker queue"',
      "## Pros and Cons of the Options",
      "### Shared request journal",
      "- Con: Contends for",
      "  regional write capacity",
    ].join("\n"));

    const result = discoverStanceSeedCandidates(root);
    expect(result.candidates.map(({ what, why, line, reasonWithAttribution }) => ({
      what, why, line, reasonWithAttribution,
    }))).toEqual([
      {
        what: "Immutable event archive",
        why: "Delays replay on failover",
        line: 3,
        reasonWithAttribution: "Delays replay on failover (from docs/adr/wrapped.md:3)",
      },
      {
        what: "Shared request journal",
        why: "Contends for regional write capacity",
        line: 9,
        reasonWithAttribution: "Contends for regional write capacity (from docs/adr/wrapped.md:9)",
      },
    ]);
  });

  it("screens raw link targets in ADR option and con continuations", () => {
    const root = makeProject();
    const dir = path.join(root, "docs", "adr");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "wrapped-links.md"), [
      "Status: Accepted",
      "## Considered Options",
      "1. Legacy local",
      "   [spool](/workspace/SyntheticOptionPath/cache)",
      "   - Con: Limits cross-region failover",
      "2. Stale queue snapshots",
      "   - Con: Requires",
      "     [manual rotation](/workspace/SyntheticInlinePath/cache)",
      "3. Nightly audit batch",
      "4. Durable write coordinator",
      "## Decision Outcome",
      'Chosen option 4: "Durable write coordinator"',
      "## Pros and Cons of the Options",
      "### Nightly audit batch",
      "- Con: Depends on",
      "  [manual reviews](/workspace/SyntheticProsPath/cache)",
    ].join("\n"));

    const result = discoverStanceSeedCandidates(root);
    expect(result.candidates).toEqual([]);
    expect(result.omittedUnsafeCount).toBe(3);
    expect(result.omittedUnsafeAdrCount).toBe(1);
    expect(JSON.stringify(result)).not.toMatch(/Synthetic(?:Option|Inline|Pros)Path/);
  });

  it.each([
    ["Cache primary because of the critical dependency: Analytics worker", ""],
    ["Cache primary because of the critical dependency", " — Service owner: Analytics worker"],
  ])("skips an unquoted outcome that could name a longer considered option (case %#)", (longerChoice, gloss) => {
    const root = makeProject();
    const dir = path.join(root, "docs", "adr");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "ambiguous-choice.md"), [
      "Status: Accepted",
      "## Considered Options",
      "1. Cache primary",
      `2. ${longerChoice}${gloss}`,
      "   - Con: Adds expensive cross-zone reads",
      "## Decision Outcome",
      `Chosen option: ${longerChoice}`,
    ].join("\n"));

    expect(discoverStanceSeedCandidates(root).candidates).toEqual([]);
  });

  it.each([
    ['Chosen option: "Go', 'service with gRPC", because it wins.', 0],
    ["Chosen option: Go", "service with gRPC, because it wins.", 0],
    ['Chosen option: "Go', '[service with gRPC](/workspace/SyntheticName/cache)", because it wins.', 1],
  ] as const)("never treats the first line of a wrapped winner as the whole choice (case %#)", (start, end, omitted) => {
    const root = makeProject();
    const dir = path.join(root, "docs", "adr");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "winner.md"), [
      "Status: Accepted",
      "## Considered Options",
      "* Go",
      "  * Bad, because it lacks features we need",
      "* Go service with gRPC",
      "  * Bad, because it costs more to run",
      "* Nightly manual exports",
      "  * Bad, because people forget them",
      "## Decision Outcome",
      start,
      end,
    ].join("\n"));
    const result = discoverStanceSeedCandidates(root);
    expect(result.omittedUnsafeAdrCount).toBe(omitted);
    expect(result.candidates.map((c) => c.what)).toEqual(omitted ? [] : ["Nightly manual exports"]);
    if (!omitted) expect(result.candidates[0]!.excerpt).toContain("selected Go service with gRPC");
    expect(JSON.stringify(result)).not.toContain("SyntheticName");
  });

  it("keeps a colon at the line break when resolving a longer winner", () => {
    const root = makeProject();
    const dir = path.join(root, "docs", "adr");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "colon.md"), [
      "Status: Accepted",
      "## Considered Options",
      "* Go",
      "* Go: gRPC worker service",
      "  * Bad, because it costs more to run",
      "* Nightly manual exports",
      "  * Bad, because people forget them",
      "## Decision Outcome",
      "Chosen option: Go:",
      "gRPC worker service",
    ].join("\n"));
    const result = discoverStanceSeedCandidates(root);
    expect(result.candidates.map((c) => c.what)).toEqual(["Nightly manual exports"]);
    expect(result.candidates[0]!.excerpt).toContain("selected Go: gRPC worker service");
  });

  it.each(['"External cache', '“External cache"', "'External cache”"])("skips an unmatched quoted choice %s", (choice) => {
    const root = makeProject();
    const dir = path.join(root, "docs", "adr");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "unmatched.md"), [
      "Status: Accepted",
      "## Considered Options",
      "* Local file snapshots",
      "  * Con: Cannot coordinate writers",
      "* External cache",
      "## Decision Outcome",
      "Chosen option: " + choice,
    ].join("\n"));
    expect(discoverStanceSeedCandidates(root).candidates).toEqual([]);
  });

  it("keeps file-name dots intact without splitting on extension (sts-k0rw)", () => {
    const root = makeProject();
    fs.writeFileSync(path.join(root, "CLAUDE.md"), [
      "- Never hand-edit version in any plugin.json. Use the release script.",
      "- Avoid editing product/*.md directly.",
      "- Instead of editing config.json, run the generator.",
      "- Run the generator instead of editing schema.json.",
    ].join("\n"));

    const result = discoverStanceSeedCandidates(root);
    expect(result.candidates.map((c) => c.what)).toEqual([
      "hand-edit version in any plugin.json",
      "editing product/*.md directly",
      "editing config.json",
      "editing schema.json",
    ]);
    for (const c of result.candidates) {
      expect(c.why).not.toBe("json");
      expect(c.why).not.toBe("md");
    }
  });

  it("drops object-less verb lists and unresolved pronoun fragments while keeping concrete controls (sts-k0rw)", () => {
    const root = makeProject();
    fs.writeFileSync(path.join(root, "CLAUDE.md"), [
      "- Never move, rename.",
      "- Never move and/or rename.",
      "- Never log or print it in production.",
      "- Never use, modify or delete it in production.",
      "- Never use/edit it in production.",
      "- Never `delete` it directly from the staging database.",
      "- Never delete it directly from the staging database because `delete` bypasses the audit trail.",
      "- Avoid move or rename because `config` is generated.",
      "- Do not reset, clean, overwrite.",
      "- Avoid suppress or downgrade.",
      "- Do not suppress or downgrade them.",
      "- Never delete it manually.",
      "- Avoid changing this.",
      "- Never use this in production.",
      "- Avoid doing this directly.",
      "- Avoid silently suppressing or downgrading them.",
      "- Never ignore failing tests.",
      "- Do not suppress lint errors.",
      "- Avoid migrations that drop columns.",
      "- Avoid global mutable state.",
      "- Never mutate an array while iterating over it.",
      "- Never load modules before you need them.",
      "- Avoid committing secrets and then deleting them.",
      "- Prefer `append` over `replace` or `overwrite`.",
      "- Never use `print` or add it to a test fixture.",
      "- Never log or print authentication cookies.",
    ].join("\n"));

    const result = discoverStanceSeedCandidates(root);
    expect(result.candidates.map((c) => c.what)).toEqual([
      "ignore failing tests",
      "suppress lint errors",
      "migrations that drop columns",
      "global mutable state",
      "mutate an array while iterating over it",
      "load modules before you need them",
      "committing secrets and then deleting them",
      "replace or overwrite",
      "use print or add it to a test fixture",
      "log or print authentication cookies",
    ]);
  });

  it("stays linear on near-cap input with repeated 'instead of a.b' tokens (sts-k0rw)", () => {
    const root = makeProject();
    const content = `${"instead of a.b ".repeat(16_000)}\n`;
    expect(Buffer.byteLength(content, "utf8")).toBeLessThan(256 * 1024);
    fs.writeFileSync(path.join(root, "CLAUDE.md"), content);

    const t0 = performance.now();
    const result = discoverStanceSeedCandidates(root);
    const elapsedMs = performance.now() - t0;

    expect(result.candidates.length).toBeLessThanOrEqual(1);
    expect(elapsedMs).toBeLessThan(1500);
  });

  it("stays linear on hostile ~200 KB markdown link, image, comment, and prefer inputs", () => {
    const cases: Array<{ name: string; content: string }> = [
      { name: "repeated [a](", content: "[a](".repeat(50_000) },
      { name: "repeated ![a](", content: "![a](".repeat(40_000) },
      { name: "unclosed [a before single ]", content: `${"[a".repeat(99_999)}]` },
      { name: "repeated <!--", content: "<!--".repeat(50_000) },
      { name: "repeated prefer", content: "prefer ".repeat(28_000) },
    ];
    for (const c of cases) {
      const root = makeProject();
      expect(Buffer.byteLength(c.content, "utf8"), c.name).toBeLessThan(256 * 1024);
      fs.writeFileSync(path.join(root, "CLAUDE.md"), `${c.content}\n`);
      const t0 = performance.now();
      const result = discoverStanceSeedCandidates(root);
      const elapsedMs = performance.now() - t0;
      expect(result.candidates, c.name).toEqual([]);
      expect(elapsedMs, `${c.name} took ${elapsedMs.toFixed(1)}ms`).toBeLessThan(1500);
    }
  });

  it("strips markdown links, images, and inline HTML comments identically without altering suggestions", () => {
    const root = makeProject();
    fs.writeFileSync(path.join(root, "CLAUDE.md"), [
      "- Avoid [global mutable state](https://example.com/state) in shared workers.",
      "- Never use ![legacy banner](https://example.com/img.png) on checkout pages.",
      "- Avoid nested [outer [inner link](https://example.com/x) references.",
      "- Avoid unclosed [bracket link](https://example.com/open references.",
      "- Prefer `async await` over <!-- inline note --> callback pyramids.",
      "- Never use Redis.",
    ].join("\n"));

    const result = discoverStanceSeedCandidates(root);
    expect(result.candidates.map((c) => c.what)).toEqual([
      "global mutable state in shared workers",
      "use legacy banner on checkout pages",
      "nested outer [inner link references",
      "unclosed [bracket link",
      "callback pyramids",
    ]);
  });

  it("documents one-word skips and plain-prose password caveats in stance seed --help", async () => {
    const root = makeProject();
    const { io, out } = makeIo(root);
    expect(await runStanceSeedCommand(["--help"], io)).toBe(0);
    const help = out.join("");
    expect(help).toContain("Never use Redis");
    expect(help).toContain("one-word names");
    expect(help).toMatch(/plain-prose passwords/i);
  });

  it("screens a multi-rule line once instead of rescanning per sentence (sts-7e44)", () => {
    const root2k = makeProject();
    const twoThousand = Array.from({ length: 2_000 }, (_, i) => `Avoid alpha${i} beta${i}.`).join(" ");
    expect(Buffer.byteLength(twoThousand, "utf8")).toBeLessThan(256 * 1024);
    fs.writeFileSync(path.join(root2k, "CLAUDE.md"), twoThousand);

    const t0 = performance.now();
    const res2k = discoverStanceSeedCandidates(root2k);
    const elapsed2k = performance.now() - t0;
    expect(res2k.totalExtractedBeforeCap).toBe(2_000);
    expect(elapsed2k).toBeLessThan(1500);

    const root13k = makeProject();
    const thirteenThousand = Array.from({ length: 13_000 }, (_, i) => `Avoid x${i} y${i}.`).join(" ");
    expect(Buffer.byteLength(thirteenThousand, "utf8")).toBeLessThan(256 * 1024);
    fs.writeFileSync(path.join(root13k, "CLAUDE.md"), thirteenThousand);

    const t1 = performance.now();
    const res13k = discoverStanceSeedCandidates(root13k);
    const elapsed13k = performance.now() - t1;
    // x0 y0..x9 y9 are skipped by length/token filters; 12,990 valid rules remain.
    expect(res13k.totalExtractedBeforeCap).toBe(12_990);
    expect(elapsed13k).toBeLessThan(15_000);
  });

  it("omits every candidate on a multi-rule line containing unsafe text (sts-7e44)", () => {
    const root = makeProject();
    fs.writeFileSync(
      path.join(root, "CLAUDE.md"),
      "Avoid alpha beta. Avoid gamma delta. api_key = synthetic-value",
    );

    const result = discoverStanceSeedCandidates(root);
    expect(result.candidates).toEqual([]);
    expect(result.omittedUnsafeCount).toBe(2);
  });

  it("refuses interactive invocation without --dry-run until precision gate ships", async () => {
    const root = makeProject();
    const { io, err } = makeIo(root);
    expect(await runStanceSeedCommand([], io)).toBe(1);
    expect(err.join("")).toContain("--dry-run");
  });
});
