/**
 * #771 — full `deeppairing init` (both the packaged `deeppairing.md` path and
 * `init.ts`'s `EMBEDDED_PROTOCOL` fallback) must inject guidance aligned with
 * the current pairing protocol (`claude-plugin/skills/pairing-protocol/SKILL.md`),
 * while `--minimal` continues to write its short stub and existing project-owned
 * `CLAUDE.md` content is preserved.
 *
 * Fakes, not mocks: spawns real CLI subprocesses against disposable project
 * directories (with isolated HOME / USERPROFILE) and exercises the embedded
 * fallback by bundling `src/cli/init.ts` into a disposable package layout that
 * omits `deeppairing.md`. Ghost-tool parity and section/tool agreement between
 * both full-init paths are checked against a real in-memory MCP server.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createMcpServer } from "../../mcp/server.js";
import { PAGE_DECISION_ATTR, PAGE_QUESTION_ATTR } from "../../page-authoring.js";
import { FileStore } from "../../store/file-store.js";
import { withGlobalStore } from "../../__tests__/global-store-fixture.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const cliEntry = path.resolve(here, "../init.ts");
const pkgRoot = path.resolve(here, "../../..");
const packagedProtocolPath = path.join(pkgRoot, "deeppairing.md");
const TSX = import.meta.resolve("tsx");

/** Disposable package layout with `dist/cli/init.js` and NO `deeppairing.md`. */
let fallbackPkgDir: string;
let fallbackCliEntry: string;

let scratchRoot: string;
let scratchHome: string;

const STALE_MANDATES: RegExp[] = [
  /present_code_change BEFORE every Write\/Edit is still required/i,
  /do NOT skip present_options or present_code_change/i,
  /BEFORE every Write\/Edit/i,
  /before every Edit or Write/i,
  /before each Write\/Edit/i,
  /REQUIRED BEFORE EACH/i,
  /## Per-Edit Checkpoint/i,
  /the preflight gate escalates/i,
  /escalates the edit itself regardless/i,
  /escalates guardrail-path edits regardless/i,
  /\(a decision if one comes up \+ the debrief\)/i,
  /is live in the session/i,
  /live in this session/i,
  /Mermaid source is not rendered/i,
  /Stop hook[`'"]?\s+will block/i,
  /Stop hook[`'"]?\s+blocks/i,
  /covers its files for\s+10\s+minutes/i,
  /deeppairing:\/\/session\/onboarding/,
];

const PAGE_CONSTRAINTS: Array<RegExp | string> = [
  /NO network|No network/,
  /clicks Run/,
  /images and fonts as data: URIs/,
  /video, audio, iframes and objects won't load/,
  PAGE_DECISION_ATTR,
  PAGE_QUESTION_ATTR,
  /<details>/,
  /<section id=/,
  /TL;DR/,
  /inline SVG/,
  /<pre class="mermaid">/,
  /companion renders/,
  /non-blocking warnings/,
  /htmlAnchor/,
];

const TOOL_VERBS =
  "present|check|answer|revise|update|post|withdraw|export|log|get|reject|record|create|add|remove|delete|set|retract|approve";
const TOOL_LIKE = new RegExp(`\\b(?:${TOOL_VERBS})_[a-z][a-z_]*\\b`, "g");

function toolTokens(text: string): string[] {
  return [...new Set(text.match(TOOL_LIKE) ?? [])].sort();
}

function sectionHeadings(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith("## "));
}

async function registeredToolNames(): Promise<Set<string>> {
  const fx = withGlobalStore("dp-init-proto-tools-");
  const store = fx.track(new FileStore(fx.dir, "init_proto_tools_session"));
  try {
    const { server } = createMcpServer(store, () => {}, 4000);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "init-proto-parity", version: "1.0" });
    await client.connect(clientTransport);
    const { tools } = await client.listTools();
    await client.close();
    return new Set(tools.map((t) => t.name));
  } finally {
    fx.dispose();
  }
}

function childEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: scratchHome,
    USERPROFILE: scratchHome,
    DEEPPAIRING_HOME: path.join(scratchHome, ".deeppairing"),
    NO_COLOR: "1",
    FORCE_COLOR: "0",
  };
  delete env.CLAUDE_PROJECT_DIR;
  delete env.DEEPPAIRING_PROJECT_ROOT;
  return env;
}

function runSourceInit(projectDir: string, extraArgs: string[] = []): string {
  return execFileSync(process.execPath, ["--import", TSX, cliEntry, "init", "--no-demo", ...extraArgs], {
    cwd: projectDir,
    encoding: "utf-8",
    env: childEnv(),
  });
}

function runFallbackInit(projectDir: string, extraArgs: string[] = []): string {
  return execFileSync(process.execPath, [fallbackCliEntry, "init", "--no-demo", ...extraArgs], {
    cwd: projectDir,
    encoding: "utf-8",
    env: childEnv(),
  });
}

function assertCurrentProtocolInvariants(label: string, claudeMd: string): void {
  const flat = claudeMd.replace(/\s+/g, " ");

  // Marker and header
  expect(claudeMd, `${label}: missing marker`).toContain("<!-- deepPairing -->");
  expect(claudeMd, `${label}: missing protocol heading`).toContain("# deepPairing Collaboration Protocol");
  expect(claudeMd, `${label}: should not select minimal stub`).not.toContain(
    "# deepPairing Collaboration Protocol (minimal)",
  );

  // Voice & URL anti-hallucination
  expect(flat, `${label}: second-person voice`).toMatch(/second person/i);
  expect(flat, `${label}: forbids details-in-chat`).toMatch(/"details in chat"/);
  expect(flat, `${label}: warns against guessing 5173`).toContain("5173");
  expect(flat, `${label}: points to top-level onboarding resource`).toContain("deeppairing://onboarding");

  // Risk-adaptive ceremony + explicit draft gate + batched comprehension + debrief triggers
  expect(flat, `${label}: risk-scaled ceremony`).toMatch(/Ceremony scales with RISK, not size/);
  expect(flat, `${label}: Low-risk feature class`).toMatch(/Low-risk feature/);
  expect(flat, `${label}: Escalated class`).toMatch(/Escalated/);
  expect(flat, `${label}: floor stays absolute`).toMatch(/floor is absolute at every class/i);
  expect(flat, `${label}: explicit approval gate before proceeding`).toMatch(
    /Do NOT build against a draft spec, plan, or options card/,
  );
  expect(flat, `${label}: present_changeset is default for code`).toMatch(
    /\*\*`present_changeset`\*\* — \*\*the DEFAULT for presenting code/,
  );
  expect(flat, `${label}: update_plan_progress tracks plan execution`).toContain("update_plan_progress");
  expect(flat, `${label}: closes with one present_debrief`).toMatch(
    /END EVERY feature or autonomous run with exactly ONE `present_debrief`/,
  );
  expect(flat, `${label}: names end-of-run debrief triggers`).toMatch(
    /Recognize end-of-run triggers and post `present_debrief` BEFORE your closing message/,
  );

  // Documented single-fix exception & skeleton step wording preserved
  expect(flat, `${label}: preserves single-file surgical exception`).toMatch(
    /single-file, no-decision, surgical fix/,
  );
  expect(flat, `${label}: present_code_change is the exception`).toMatch(
    /\*\*`present_code_change`\*\* — the \*\*exception\*\*, not the beat/,
  );
  expect(flat, `${label}: self-summarizing single-fix close`).toMatch(/self-summarizing `present_code_change`/);
  expect(flat, `${label}: skeleton step carries skelId`).toMatch(/step carries a `skelId`/);

  // Reasoning demoted to sparingly; concept-naming routed to findings/options/debrief
  expect(flat, `${label}: log_reasoning sparingly`).toMatch(/\*\*`log_reasoning`\*\* — \*\*sparingly/);
  expect(flat, `${label}: finding.concept preferred`).toMatch(/preferred place to name a pattern, ahead of `log_reasoning`/);

  // When & how to present HTML (`present_page` + page-authoring constraints)
  expect(flat, `${label}: teaches present_page vs structured tools`).toMatch(
    /\*\*`present_page`\*\* — \*\*when to present HTML:/,
  );
  expect(claudeMd, `${label}: omits consumer-invisible repo path`).not.toContain(
    "packages/mcp-server/src/page-authoring.ts",
  );
  for (const constraint of PAGE_CONSTRAINTS) {
    if (typeof constraint === "string") {
      expect(flat, `${label}: missing page constraint ${constraint}`).toContain(constraint);
    } else {
      expect(flat, `${label}: missing page constraint ${constraint}`).toMatch(constraint);
    }
  }

  // Real approval gates, single review surface, honest Stop/checkpoint hooks, comment mirroring, guardrails
  expect(flat, `${label}: high-stakes options`).toContain('stakes: "high"');
  expect(claudeMd, `${label}: Single Review Surface section`).toContain("## Single Review Surface");
  expect(flat, `${label}: ExitPlanMode replacement`).toContain("ExitPlanMode");
  expect(flat, `${label}: Stop hook described as non-blocking`).toMatch(
    /`Stop hook` writes a non-blocking warning\/nag to stderr at session end \(`exits 0` and never blocks\)/,
  );
  expect(flat, `${label}: PostToolUse hook described as non-blocking single-use receipt check`).toMatch(
    /PostToolUse hook` writes a non-blocking stderr reminder \(`exit 0`\).*single-use per-file receipt was minted \*\*before\*\* that edit/,
  );
  expect(flat, `${label}: PostToolUse hook notes consuming receipt`).toMatch(
    /first edit to each file consumes its receipt/,
  );
  expect(flat, `${label}: check_feedback loop`).toContain("check_feedback");
  expect(claudeMd, `${label}: Replying to Human Comments`).toContain("## Replying to Human Comments");
  expect(flat, `${label}: conversation rail visibility`).toContain("invisible to the conversation rail");
  expect(claudeMd, `${label}: Continuing Threads`).toContain("## Continuing Threads");
  expect(flat, `${label}: parentCommentId thread continuation`).toContain("parentCommentId");
  expect(claudeMd, `${label}: Decision Revision Requests`).toContain("## Decision Revision Requests");
  expect(flat, `${label}: decision_revision_requested`).toContain("decision_revision_requested");
  expect(flat, `${label}: REJECTED_APPROACH_BLOCKED`).toContain("REJECTED_APPROACH_BLOCKED");
  expect(flat, `${label}: forbids agent running stance allow`).toMatch(/never run `stance allow` yourself/);
  expect(flat, `${label}: preflight ask-mode backstop`).toContain('permissionDecision: "ask"');
  expect(flat, `${label}: protects deeppairing state`).toContain(".deeppairing/preferences.json");

  // Retired per-edit mandates and over-claims stay absent
  for (const stale of STALE_MANDATES) {
    expect(claudeMd, `${label}: contains retired mandate ${stale}`).not.toMatch(stale);
  }
}

beforeAll(() => {
  fallbackPkgDir = fs.mkdtempSync(path.join(os.tmpdir(), "dp-init-fallback-pkg-"));
  fallbackCliEntry = path.join(fallbackPkgDir, "dist", "cli", "init.js");
  fs.writeFileSync(path.join(fallbackPkgDir, "package.json"), `${JSON.stringify({ type: "module" }, null, 2)}\n`);
  buildSync({
    entryPoints: [cliEntry],
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node20",
    banner: {
      js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);",
    },
    external: ["bufferutil", "utf-8-validate"],
    logLevel: "silent",
    outfile: fallbackCliEntry,
  });
}, 30_000);

afterAll(() => {
  if (fallbackPkgDir) fs.rmSync(fallbackPkgDir, { recursive: true, force: true });
});

beforeEach(() => {
  scratchRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dp-init-proto-proj-"));
  scratchHome = fs.mkdtempSync(path.join(os.tmpdir(), "dp-init-proto-home-"));
});

afterEach(() => {
  fs.rmSync(scratchRoot, { recursive: true, force: true });
  fs.rmSync(scratchHome, { recursive: true, force: true });
});

describe("full `deeppairing init` protocol alignment (#771)", () => {
  it("fresh full init (packaged deeppairing.md) and embedded fallback agree on sections, tools, and invariants", async () => {
    const packagedProj = path.join(scratchRoot, "packaged");
    const fallbackProj = path.join(scratchRoot, "fallback");
    fs.mkdirSync(packagedProj, { recursive: true });
    fs.mkdirSync(fallbackProj, { recursive: true });

    // Confirm the disposable bundle layout truly lacks deeppairing.md so the
    // fallback path (`EMBEDDED_PROTOCOL`) is exercised for real.
    expect(fs.existsSync(path.join(fallbackPkgDir, "deeppairing.md"))).toBe(false);
    expect(fs.existsSync(path.join(fallbackPkgDir, "dist", "deeppairing.md"))).toBe(false);

    const packagedOut = runSourceInit(packagedProj);
    runFallbackInit(fallbackProj);

    expect(packagedOut).toContain("Added Stop hook to .claude/settings.local.json (warns at session end about pending reviews)");
    expect(packagedOut).toContain("Claude Code hooks set up (warns at session end about pending reviews)");
    expect(packagedOut).not.toMatch(/prevents stopping with pending reviews/i);

    const packagedClaudeMd = fs.readFileSync(path.join(packagedProj, "CLAUDE.md"), "utf-8");
    const fallbackClaudeMd = fs.readFileSync(path.join(fallbackProj, "CLAUDE.md"), "utf-8");

    // Packaged init loaded `packages/mcp-server/deeppairing.md`; fallback init
    // loaded `EMBEDDED_PROTOCOL` (which carries its layout-aware init invocation).
    expect(packagedClaudeMd).toContain(fs.readFileSync(packagedProtocolPath, "utf-8"));
    expect(fallbackClaudeMd).toContain("Hooks installed by ");
    expect(fallbackClaudeMd).toMatch(/init\.js"? init/);
    expect(fallbackClaudeMd).not.toBe(packagedClaudeMd);

    assertCurrentProtocolInvariants("packaged full init", packagedClaudeMd);
    assertCurrentProtocolInvariants("embedded fallback init", fallbackClaudeMd);

    // Exact section-heading and live MCP tool-set parity across both paths.
    expect(sectionHeadings(fallbackClaudeMd)).toEqual(sectionHeadings(packagedClaudeMd));
    const packagedTools = toolTokens(packagedClaudeMd);
    const fallbackTools = toolTokens(fallbackClaudeMd);
    expect(fallbackTools).toEqual(packagedTools);

    const registered = await registeredToolNames();
    for (const [label, tokens] of [
      ["packaged full init", packagedTools],
      ["embedded fallback init", fallbackTools],
    ] as const) {
      const ghosts = tokens.filter((t) => !registered.has(t));
      expect(ghosts, `${label} names unregistered tool tokens: ${ghosts.join(", ")}`).toEqual([]);
    }
  });

  it("`--minimal` continues to select its updated short stub instead of the full protocol", () => {
    const minimalProj = path.join(scratchRoot, "minimal");
    fs.mkdirSync(minimalProj, { recursive: true });

    const stdout = runSourceInit(minimalProj, ["--minimal"]);
    expect(stdout).toContain("minimal mode");

    const claudeMd = fs.readFileSync(path.join(minimalProj, "CLAUDE.md"), "utf-8");
    expect(claudeMd).toContain("<!-- deepPairing -->");
    expect(claudeMd).toContain("# deepPairing Collaboration Protocol (minimal)");
    expect(claudeMd).toContain("deeppairing://onboarding");
    expect(claudeMd).toMatch(/always-available `deeppairing:\/\/onboarding` MCP resource/);
    expect(claudeMd).toMatch(/Wait for your pair's choice or approval via `check_feedback`/);
    expect(claudeMd).toMatch(/delete the\s+deepPairing block from `CLAUDE\.md`/);
    expect(claudeMd).toMatch(/and re-run[\s\S]*without `--minimal`/);
    expect(claudeMd).not.toContain("## Cadence — Decisions Real-Time, Comprehension Batched");
    expect(claudeMd).not.toContain("packages/mcp-server/src/cli/init.ts");
    for (const stale of [
      ...STALE_MANDATES,
      /per-edit checkpoints/i,
      /\b(?:re-?)?run\b[\s\S]*?\bto inject\b/i,
    ]) {
      expect(claudeMd).not.toMatch(stale);
    }
  });

  it("preserves existing project-owned CLAUDE.md content and does not rewrite an already-marked file", () => {
    const unmarkedProj = path.join(scratchRoot, "existing-unmarked");
    fs.mkdirSync(unmarkedProj, { recursive: true });
    const projectHeader = "# Project Rules\n\nKeep domain logic pure and side-effect free.\n";
    fs.writeFileSync(path.join(unmarkedProj, "CLAUDE.md"), projectHeader);

    runSourceInit(unmarkedProj);
    const appended = fs.readFileSync(path.join(unmarkedProj, "CLAUDE.md"), "utf-8");
    expect(appended.startsWith(projectHeader)).toBe(true);
    assertCurrentProtocolInvariants("appended to existing CLAUDE.md", appended);

    const markedProj = path.join(scratchRoot, "existing-marked");
    fs.mkdirSync(markedProj, { recursive: true });
    const existingMarked = "# Project Rules\n\n<!-- deepPairing -->\nCustom team-maintained protocol notes.\n";
    fs.writeFileSync(path.join(markedProj, "CLAUDE.md"), existingMarked);

    const rerunOut = runSourceInit(markedProj);
    expect(rerunOut).toContain("CLAUDE.md already has deepPairing instructions");
    expect(fs.readFileSync(path.join(markedProj, "CLAUDE.md"), "utf-8")).toBe(existingMarked);
  });
}, 60_000);
