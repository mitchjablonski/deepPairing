/**
 * #681 — `deeppairing setup-agent` against real temp project directories.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  BLOCK_END,
  BLOCK_START,
  SETUP_AGENT_TARGETS,
  inspectPinnedAgentBlocks,
  resolveSetupRoot,
  runSetupAgentCommand,
  setupAgent,
  type SetupAgentName,
} from "../setup-agent.js";
import { PACKAGE_NAME, formatCliInvocation } from "../../cli-invocation.js";
import { SERVER_VERSION } from "../../version.js";
import { doctor } from "../doctor.js";
import { withGlobalStore } from "../../__tests__/global-store-fixture.js";

const GUIDE = "npx -y -p @deeppairing/mcp-server deeppairing guide";
const AGENTS = Object.keys(SETUP_AGENT_TARGETS) as SetupAgentName[];

let root: string;
let outside: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "dp-setup-agent-"));
  outside = fs.mkdtempSync(path.join(os.tmpdir(), "dp-setup-agent-outside-"));
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
});

const read = (rel: string) => fs.readFileSync(path.join(root, rel), "utf8");
/** Cursor rules gain frontmatter when they lack it; compare the rest. */
const withoutCursorFrontmatter = (agent: SetupAgentName, text: string) =>
  agent === "cursor" ? text.replace(/^---\n[\s\S]*?\n---\n\n/, "") : text;
const blocks = (text: string) => text.split(BLOCK_START).length - 1;
const backups = (rel: string) =>
  fs.readdirSync(path.dirname(path.join(root, rel))).filter((f) => f.startsWith(`${path.basename(rel)}.deeppairing-backup-`));

describe.each(AGENTS)("setup-agent --agent %s", (agent) => {
  const rel = SETUP_AGENT_TARGETS[agent];

  it("creates the instruction file with one block that runs the guide", () => {
    const result = setupAgent({ projectRoot: root, agent, guideCommand: GUIDE });
    expect(result.action).toBe("created");
    const text = read(rel);
    expect(blocks(text)).toBe(1);
    expect(text).toContain(BLOCK_END);
    expect(text).toContain(`\`${GUIDE}\``);
    if (agent === "cursor") expect(text).toMatch(/^---\n[\s\S]*alwaysApply: true\n---\n/);
    expect(backups(rel)).toEqual([]);
  });

  it("is idempotent: a second run leaves exactly one block and writes nothing", () => {
    setupAgent({ projectRoot: root, agent, guideCommand: GUIDE });
    const first = read(rel);
    const again = setupAgent({ projectRoot: root, agent, guideCommand: GUIDE });
    expect(again.action).toBe("unchanged");
    expect(read(rel)).toBe(first);
    expect(blocks(read(rel))).toBe(1);
  });

  it("replaces a stale block in place, preserves outside content and backs up first", () => {
    const before = "# Project rules\n\nUse tabs.\n";
    const after = "\n## Later section\n\nKeep this.\n";
    const original = `${before}${BLOCK_START}\nold text\n${BLOCK_END}${after}`;
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), original);

    const result = setupAgent({ projectRoot: root, agent, guideCommand: GUIDE, now: () => new Date("2026-11-22T10:00:00Z") });
    expect(result.action).toBe("updated");
    const text = withoutCursorFrontmatter(agent, read(rel));
    expect(text.startsWith(before)).toBe(true);
    expect(text.endsWith(after)).toBe(true);
    expect(text).not.toContain("old text");
    expect(blocks(text)).toBe(1);
    expect(result.backupPath).toBeDefined();
    expect(fs.readFileSync(result.backupPath!, "utf8")).toBe(original);
    expect(backups(rel)).toHaveLength(1);
  });

  it("appends to an existing file without markers, keeping its content intact", () => {
    const original = "Existing instructions, no trailing newline";
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), original);
    setupAgent({ projectRoot: root, agent, guideCommand: GUIDE });
    const text = withoutCursorFrontmatter(agent, read(rel));
    expect(text.startsWith(`${original}\n\n${BLOCK_START}`)).toBe(true);
    expect(blocks(text)).toBe(1);
    expect(backups(rel)).toHaveLength(1);
  });

  it("--dry-run prints the diff and writes nothing", () => {
    const output = runSetupAgentCommand(root, ["--agent", agent, "--dry-run"], GUIDE);
    expect(output).toContain("Nothing written");
    expect(output).toContain(`+++ b/${rel}`);
    expect(output).toContain(`+${BLOCK_START}`);
    expect(fs.existsSync(path.join(root, rel))).toBe(false);
    expect(fs.readdirSync(root)).toEqual([]);

    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), "keep\n");
    const update = runSetupAgentCommand(root, ["--agent", agent, "--dry-run"], GUIDE);
    expect(update).toContain("would update");
    expect(read(rel)).toBe("keep\n");
    expect(backups(rel)).toEqual([]);
  });

  it("refuses to write through a symlink that leaves the project root", () => {
    const [first] = rel.split("/");
    if (rel.includes("/")) {
      fs.symlinkSync(outside, path.join(root, first!), "dir");
    } else {
      fs.writeFileSync(path.join(outside, "target.md"), "outside\n");
      fs.symlinkSync(path.join(outside, "target.md"), path.join(root, rel));
    }
    expect(() => setupAgent({ projectRoot: root, agent, guideCommand: GUIDE })).toThrow(/symlink/);
    expect(fs.readdirSync(outside).filter((f) => f !== "target.md")).toEqual([]);
    if (!rel.includes("/")) expect(fs.readFileSync(path.join(outside, "target.md"), "utf8")).toBe("outside\n");
  });
});

describe("setup-agent guards", () => {
  it("refuses repeated or unmatched markers instead of guessing", () => {
    fs.writeFileSync(path.join(root, "AGENTS.md"), `${BLOCK_START}\na\n${BLOCK_END}\n${BLOCK_START}\nb\n${BLOCK_END}\n`);
    expect(() => setupAgent({ projectRoot: root, agent: "codex", guideCommand: GUIDE })).toThrow(/markers/);
    fs.writeFileSync(path.join(root, "AGENTS.md"), `${BLOCK_START}\nno end\n`);
    expect(() => setupAgent({ projectRoot: root, agent: "codex", guideCommand: GUIDE })).toThrow(/markers/);
  });

  it("rejects an unknown agent with the usage line", () => {
    expect(() => runSetupAgentCommand(root, ["--agent", "vim"], GUIDE)).toThrow(/Usage: deeppairing setup-agent/);
    expect(() => runSetupAgentCommand(root, [], GUIDE)).toThrow(/Usage/);
  });

  it("codex and opencode share AGENTS.md and one block", () => {
    setupAgent({ projectRoot: root, agent: "codex", guideCommand: GUIDE });
    const second = setupAgent({ projectRoot: root, agent: "opencode", guideCommand: GUIDE });
    expect(second.action).toBe("unchanged");
    expect(blocks(read("AGENTS.md"))).toBe(1);
  });
});

// --- #681 review follow-ups -------------------------------------------------

const here = path.dirname(fileURLToPath(import.meta.url));
const cliEntry = path.resolve(here, "..", "init.ts");
const tsxBin = path.resolve(here, "..", "..", "..", "node_modules", ".bin", "tsx");

function cleanGitEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("GIT_")) delete env[key];
  return env;
}
function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.email=t@example.invalid", "-c", "user.name=t", ...args], {
    cwd, env: cleanGitEnv(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  });
}
function initRepo(dir: string): void {
  git(dir, "init", "-q");
  fs.writeFileSync(path.join(dir, "README.md"), "repo\n");
  git(dir, "add", "README.md");
  git(dir, "commit", "-q", "-m", "init");
}

describe("setup-agent writes where the human is (git toplevel of cwd)", () => {
  it("from a subdirectory, writes at the repo root and prints the absolute path", () => {
    initRepo(root);
    const sub = path.join(root, "packages", "app");
    fs.mkdirSync(sub, { recursive: true });
    const out = runSetupAgentCommand(sub, ["--agent", "copilot"], GUIDE);
    const real = fs.realpathSync(root);
    expect(fs.existsSync(path.join(root, ".github", "copilot-instructions.md"))).toBe(true);
    expect(fs.existsSync(path.join(sub, ".github"))).toBe(false);
    expect(out).toContain(path.join(real, ".github", "copilot-instructions.md"));
  });

  it("in a linked worktree, writes into that worktree, not the main checkout", () => {
    initRepo(root);
    const wt = path.join(outside, "wt");
    git(root, "worktree", "add", "-q", wt);
    expect(resolveSetupRoot(wt, cleanGitEnv())).toEqual({ root: fs.realpathSync(wt) });
    runSetupAgentCommand(wt, ["--agent", "codex"], GUIDE);
    expect(fs.existsSync(path.join(wt, "AGENTS.md"))).toBe(true);
    expect(fs.existsSync(path.join(root, "AGENTS.md"))).toBe(false);
  });

  it("outside a repo, falls back to the directory itself", () => {
    expect(resolveSetupRoot(root, cleanGitEnv())).toEqual({ root: path.resolve(root) });
  });

  it("refuses to run from inside .git", () => {
    initRepo(root);
    expect(() => runSetupAgentCommand(path.join(root, ".git"), ["--agent", "codex"], GUIDE, { env: cleanGitEnv() }))
      .toThrow(/inside a \.git directory/);
    expect(fs.existsSync(path.join(root, ".git", "AGENTS.md"))).toBe(false);
  });

  it("warns on stderr and falls back to cwd when git is not on PATH", () => {
    initRepo(root);
    const sub = path.join(root, "sub");
    fs.mkdirSync(sub);
    const noGit = path.join(outside, "empty-bin");
    fs.mkdirSync(noGit);
    const errors: string[] = [];
    runSetupAgentCommand(sub, ["--agent", "codex"], GUIDE, { env: { ...cleanGitEnv(), PATH: noGit }, writeErr: (l) => errors.push(l) });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/warning: git is not on PATH; using the current directory/);
    expect(fs.existsSync(path.join(sub, "AGENTS.md"))).toBe(true);
  });

  it("stays quiet outside a repository", () => {
    const errors: string[] = [];
    runSetupAgentCommand(root, ["--agent", "codex"], GUIDE, { env: cleanGitEnv(), writeErr: (l) => errors.push(l) });
    expect(errors).toEqual([]);
  });

  it("the real CLI ignores CLAUDE_PROJECT_DIR / DEEPPAIRING_PROJECT_ROOT", () => {
    initRepo(root);
    const sub = path.join(root, "src");
    fs.mkdirSync(sub);
    const decoy = path.join(outside, "decoy");
    fs.mkdirSync(decoy);
    const env = { ...cleanGitEnv(), CLAUDE_PROJECT_DIR: decoy, DEEPPAIRING_PROJECT_ROOT: decoy, DEEPPAIRING_NO_OPEN: "1" };
    const run = spawnSync(tsxBin, [cliEntry, "setup-agent", "--agent", "codex"], { cwd: sub, env, encoding: "utf8", timeout: 30_000 });
    expect(run.status, run.stderr).toBe(0);
    expect(fs.existsSync(path.join(root, "AGENTS.md"))).toBe(true);
    expect(fs.readdirSync(decoy)).toEqual([]);
    expect(run.stdout).toContain(path.join(fs.realpathSync(root), "AGENTS.md"));
  }, 60_000);
});

describe("setup-agent file intent", () => {
  it("refuses a non-UTF-8 file without touching it", () => {
    const latin1 = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]); // "café\n" in latin1
    fs.writeFileSync(path.join(root, "AGENTS.md"), latin1);
    expect(() => setupAgent({ projectRoot: root, agent: "codex", guideCommand: GUIDE })).toThrow(/not valid UTF-8/);
    expect(fs.readFileSync(path.join(root, "AGENTS.md")).equals(latin1)).toBe(true);
    expect(backups("AGENTS.md")).toEqual([]);
  });

  it("keeps a BOM and CRLF line endings, and the inserted block uses CRLF", () => {
    const original = "\uFEFF# Rules\r\n\r\nUse tabs.\r\n";
    fs.writeFileSync(path.join(root, "AGENTS.md"), original);
    setupAgent({ projectRoot: root, agent: "codex", guideCommand: GUIDE });
    const text = read("AGENTS.md");
    expect(text.startsWith(original)).toBe(true);
    expect(text.replace(/\r\n/g, "")).not.toContain("\n");
    expect(setupAgent({ projectRoot: root, agent: "codex", guideCommand: GUIDE }).action).toBe("unchanged");
  });

  it.skipIf(process.getuid?.() === 0)("refuses a read-only file", () => {
    const file = path.join(root, "AGENTS.md");
    fs.writeFileSync(file, "locked\n");
    fs.chmodSync(file, 0o444);
    expect(() => setupAgent({ projectRoot: root, agent: "codex", guideCommand: GUIDE })).toThrow(/read-only/);
    expect(read("AGENTS.md")).toBe("locked\n");
    expect(backups("AGENTS.md")).toEqual([]);
  });

  it("refuses a hard-linked file, leaving both links untouched", () => {
    const file = path.join(root, "AGENTS.md");
    const twin = path.join(outside, "twin.md");
    fs.writeFileSync(file, "shared\n");
    fs.linkSync(file, twin);
    expect(() => setupAgent({ projectRoot: root, agent: "codex", guideCommand: GUIDE })).toThrow(/hard links/);
    expect(fs.readFileSync(twin, "utf8")).toBe("shared\n");
    expect(fs.statSync(file).nlink).toBe(2);
    expect(backups("AGENTS.md")).toEqual([]);
  });

  it("adds alwaysApply frontmatter to an existing Cursor rule that lacks it", () => {
    fs.mkdirSync(path.join(root, ".cursor", "rules"), { recursive: true });
    fs.writeFileSync(path.join(root, SETUP_AGENT_TARGETS.cursor), "My notes.\n");
    setupAgent({ projectRoot: root, agent: "cursor", guideCommand: GUIDE });
    const text = read(SETUP_AGENT_TARGETS.cursor);
    expect(text).toMatch(/^---\n[\s\S]*alwaysApply: true\n---\n/);
    expect(text).toContain("My notes.\n");
    expect(setupAgent({ projectRoot: root, agent: "cursor", guideCommand: GUIDE }).action).toBe("unchanged");
  });

  it("warns when AGENTS.override.md shadows AGENTS.md for Codex", () => {
    fs.writeFileSync(path.join(root, "AGENTS.override.md"), "override\n");
    const out = runSetupAgentCommand(root, ["--agent", "codex"], GUIDE);
    expect(out).toMatch(/Warning: AGENTS\.override\.md exists/);
    expect(runSetupAgentCommand(root, ["--agent", "opencode"], GUIDE)).not.toContain("Warning");
  });

  it("supports --agent generic writing AGENTS.md with dry-run and without Codex override warning", () => {
    fs.writeFileSync(path.join(root, "AGENTS.override.md"), "override\n");
    const dryOut = runSetupAgentCommand(root, ["--agent", "generic", "--dry-run"], GUIDE);
    expect(dryOut).toMatch(/Dry run: would create .*AGENTS\.md/);
    expect(fs.existsSync(path.join(root, "AGENTS.md"))).toBe(false);

    const out = runSetupAgentCommand(root, ["--agent", "generic"], GUIDE);
    expect(out).toMatch(/Created .*AGENTS\.md/);
    expect(out).not.toContain("Warning");
    const text = read("AGENTS.md");
    expect(text).toContain(BLOCK_START);
    expect(text).toContain(GUIDE);
    expect(text).toContain(BLOCK_END);
  });
});

describe("#854 — setup-agent pins the CLI version by default with --track-latest opt-out", () => {
  const resolver =
    (version: string) =>
    ({ trackLatest }: { trackLatest: boolean }) =>
      formatCliInvocation({
        installed: true,
        cliPath: null,
        subcommand: "guide",
        version: trackLatest ? null : version,
      });

  it("writes the pinned version by default, rewrites on upgrade, and opts out cleanly via --track-latest", () => {
    const out1 = runSetupAgentCommand(root, ["--agent", "codex"], resolver("0.1.83"));
    expect(out1).toContain(`-p ${PACKAGE_NAME}@0.1.83 deeppairing guide`);
    expect(read("AGENTS.md")).toContain(`\`npx -y -p ${PACKAGE_NAME}@0.1.83 deeppairing guide\``);
    expect(backups("AGENTS.md")).toEqual([]);

    // Upgrading rewrites the pin in place, preserves surroundings, and keeps one block.
    const out2 = runSetupAgentCommand(root, ["--agent", "codex"], resolver("0.1.84"));
    expect(out2).toContain("Updated");
    expect(out2).toContain(`-p ${PACKAGE_NAME}@0.1.84 deeppairing guide`);
    const upgraded = read("AGENTS.md");
    expect(upgraded).toContain(`\`npx -y -p ${PACKAGE_NAME}@0.1.84 deeppairing guide\``);
    expect(upgraded).not.toContain("@0.1.83");
    expect(blocks(upgraded)).toBe(1);
    expect(backups("AGENTS.md")).toHaveLength(1);

    // Explicit opt-out switches to unpinned `latest`.
    const outOptOut = runSetupAgentCommand(root, ["--agent", "codex", "--track-latest"], resolver("0.1.84"));
    expect(outOptOut).toContain(`-p ${PACKAGE_NAME} deeppairing guide`);
    expect(outOptOut).not.toContain("@0.1.84");
    const unpinned = read("AGENTS.md");
    expect(unpinned).toContain(`\`npx -y -p ${PACKAGE_NAME} deeppairing guide\``);
    expect(unpinned).not.toContain("@0.1.84");
    expect(blocks(unpinned)).toBe(1);
  });

  it("--dry-run previews pinned and --track-latest blocks without touching disk", () => {
    const dryPinned = runSetupAgentCommand(root, ["--agent", "cursor", "--dry-run"], resolver("0.1.84"));
    expect(dryPinned).toContain("Nothing written");
    expect(dryPinned).toContain(`+At the start of every task, run \`npx -y -p ${PACKAGE_NAME}@0.1.84 deeppairing guide\``);
    expect(fs.existsSync(path.join(root, SETUP_AGENT_TARGETS.cursor))).toBe(false);

    runSetupAgentCommand(root, ["--agent", "cursor"], resolver("0.1.84"));
    const dryOptOut = runSetupAgentCommand(root, ["--agent", "cursor", "--dry-run", "--track-latest"], resolver("0.1.84"));
    expect(dryOptOut).toContain("would update");
    expect(dryOptOut).toContain(`-At the start of every task, run \`npx -y -p ${PACKAGE_NAME}@0.1.84 deeppairing guide\``);
    expect(dryOptOut).toContain(`+At the start of every task, run \`npx -y -p ${PACKAGE_NAME} deeppairing guide\``);
    expect(read(SETUP_AGENT_TARGETS.cursor)).toContain(`@${"0.1.84"}`);
  });

  it("inspectPinnedAgentBlocks flags only strictly older pinned blocks once per file and ignores unpinned/matching/unsafe files", () => {
    runSetupAgentCommand(root, ["--agent", "codex"], resolver("0.1.83"));
    runSetupAgentCommand(root, ["--agent", "cursor"], resolver("0.1.84"));
    runSetupAgentCommand(root, ["--agent", "copilot"], resolver("0.1.82"));

    const findings = inspectPinnedAgentBlocks(root, "0.1.84");
    expect(findings).toHaveLength(2);
    expect(findings.map((f) => [f.file, f.pinnedVersion])).toEqual([
      ["AGENTS.md", "0.1.83"],
      [".github/copilot-instructions.md", "0.1.82"],
    ]);
    expect(findings[0]!.text).toContain("AGENTS.md pins deepPairing CLI v0.1.83 (running v0.1.84)");
    expect(findings[0]!.detail).toContain("Informational");
    expect(findings[1]!.detail).toContain("setup-agent --agent copilot");

    // Unpinned (--track-latest), newer version, outside-marker text, and static symlinks on target or parent segments produce zero findings.
    runSetupAgentCommand(root, ["--agent", "codex", "--track-latest"], resolver("0.1.84"));
    runSetupAgentCommand(root, ["--agent", "copilot"], resolver("0.2.0"));
    fs.appendFileSync(path.join(root, "AGENTS.md"), `\nNote: npx -y -p ${PACKAGE_NAME}@0.1.0 deeppairing guide\n`);
    expect(inspectPinnedAgentBlocks(root, "0.1.84")).toEqual([]);

    fs.rmSync(path.join(root, "AGENTS.md"));
    fs.writeFileSync(path.join(outside, "AGENTS.md"), `${BLOCK_START}\n${PACKAGE_NAME}@0.1.80\n${BLOCK_END}\n`);
    fs.symlinkSync(path.join(outside, "AGENTS.md"), path.join(root, "AGENTS.md"));
    expect(inspectPinnedAgentBlocks(root, "0.1.84")).toEqual([]);
  });

  it("doctor reports an older pinned block as informational and leaves it untouched under --fix --yes", async () => {
    const fx = withGlobalStore("dp-854-doc-");
    try {
      fs.mkdirSync(path.join(fx.dir, ".deeppairing"), { recursive: true });
      fs.writeFileSync(path.join(fx.dir, ".deeppairing", "daemon.json"), JSON.stringify({ port: 1 }));
      runSetupAgentCommand(fx.dir, ["--agent", "codex"], resolver("0.1.0"));
      const before = fs.readFileSync(path.join(fx.dir, "AGENTS.md"), "utf8");

      const ansiCsi = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;]*m`, "g");
      const lines: string[] = [];
      const orig = console.log;
      console.log = (...a: unknown[]) => { lines.push(a.map(String).join(" ")); };
      try {
        await doctor(fx.dir, { workspaceDir: fx.dir });
      } finally {
        console.log = orig;
      }
      const output = lines.join("\n").replace(ansiCsi, "");
      expect(output).toContain(`· AGENTS.md pins deepPairing CLI v0.1.0 (running v${SERVER_VERSION})`);
      expect(output).toContain("Informational");
      expect(output).not.toContain("! AGENTS.md pins");

      const fixLines: string[] = [];
      console.log = (...a: unknown[]) => { fixLines.push(a.map(String).join(" ")); };
      try {
        await doctor(fx.dir, { fix: true, yes: true, workspaceDir: fx.dir });
      } finally {
        console.log = orig;
      }
      const fixOutput = fixLines.join("\n").replace(ansiCsi, "");
      expect(fixOutput).not.toMatch(/Proposed fixes[\s\S]*AGENTS\.md/);
      expect(fs.readFileSync(path.join(fx.dir, "AGENTS.md"), "utf8")).toBe(before);
    } finally {
      fx.dispose();
    }
  });

  it("plugin-managed doctor emits a pinned npx setup-agent command instead of repo-relative dist paths", async () => {
    const fx = withGlobalStore("dp-854-plugin-doc-");
    try {
      fs.mkdirSync(path.join(fx.dir, ".deeppairing"), { recursive: true });
      fs.writeFileSync(path.join(fx.dir, ".deeppairing", "daemon.json"), JSON.stringify({ port: 1 }));
      runSetupAgentCommand(fx.dir, ["--agent", "codex"], resolver("0.1.0"));
      runSetupAgentCommand(fx.dir, ["--agent", "cursor"], resolver("0.1.0"));

      const ansiCsi = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;]*m`, "g");
      const lines: string[] = [];
      const orig = console.log;
      console.log = (...a: unknown[]) => { lines.push(a.map(String).join(" ")); };
      try {
        await doctor(fx.dir, { workspaceDir: fx.dir, pluginManaged: true });
      } finally {
        console.log = orig;
      }
      const output = lines.join("\n").replace(ansiCsi, "");
      expect(output).toContain(`AGENTS.md pins deepPairing CLI v0.1.0 (running v${SERVER_VERSION})`);
      expect(output).toContain(`npx -y -p ${PACKAGE_NAME}@${SERVER_VERSION} deeppairing setup-agent --agent <agent>`);
      expect(output).toContain(`.cursor/rules/deeppairing.mdc pins deepPairing CLI v0.1.0 (running v${SERVER_VERSION})`);
      expect(output).toContain(`npx -y -p ${PACKAGE_NAME}@${SERVER_VERSION} deeppairing setup-agent --agent cursor`);
      expect(output).toContain("resolve npm latest at each fresh guide entry");
      expect(output).not.toContain("dist/cli/init.js");
      expect(output).not.toContain("packages/mcp-server");
    } finally {
      fx.dispose();
    }
  });
});
