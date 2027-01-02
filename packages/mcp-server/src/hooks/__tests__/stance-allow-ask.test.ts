/**
 * #470 slice 3 (design §3, §10 adversarial 6) — the narrow PreToolUse Bash
 * `ask` on `stance allow`. Launched for real: the installed settings row (and
 * the plugin's hooks.json row) run through /bin/sh exactly as Claude Code
 * would, with a hook payload on stdin. No mocks.
 *
 * NOT covered here, flagged for the reviewer: that a user `Bash(deeppairing:*)`
 * allow rule does not pre-empt the hook's `ask` needs a live headless Claude
 * Code session; the design asks for that check against the live platform.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { doctor } from "../../cli/doctor.js";
import { isAtomicTmpFile } from "../../store/atomic-write.js";
import { withGlobalStore } from "../../__tests__/global-store-fixture.js";
import { diagnoseStanceAllowAskHook, ensurePreflightHook, ensureStanceAllowAskHook, removeStanceAllowAskHook } from "../../cli/setup-tasks.js";
import {
  DECIDE_ASK_REASON,
  REMOTE_INVITE_ASK_REASON,
  STANCE_ALLOW_ASK_COMMAND,
  STANCE_ALLOW_ASK_PLUGIN_COMMAND,
  STANCE_ALLOW_ASK_REASON,
  STANCE_ALLOW_ASK_SCRIPT,
  REMOTE_INVITE_AND_STANCE_ASK_REASON,
} from "../stance-allow-ask.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../../../..");
const pluginRoot = path.join(repoRoot, "claude-plugin");
const configuredGitBash = process.env.CLAUDE_CODE_GIT_BASH_PATH;
const defaultGitBash = path.join(process.env.ProgramFiles ?? "C:\\Program Files", "Git", "bin", "bash.exe");
const posixShell = process.platform === "win32"
  ? configuredGitBash || (fs.existsSync(defaultGitBash) ? defaultGitBash : "bash.exe")
  : "/bin/sh";
const posixShellArgs = process.platform === "win32" ? ["--noprofile", "--norc", "-c"] : ["-c"];
const scratch: string[] = [];
afterEach(() => { for (const d of scratch.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

function installedProject(): { root: string; command: string } {
  const base = path.join(process.cwd(), "node_modules", ".cache");
  fs.mkdirSync(base, { recursive: true });
  const parent = fs.mkdtempSync(path.join(base, "dp-sx-ask-"));
  scratch.push(parent);
  const root = path.join(parent, "project with spaces"); // the quotes are part of the contract
  fs.mkdirSync(root);
  expect(ensureStanceAllowAskHook(root).ok).toBe(true);
  const settings = JSON.parse(fs.readFileSync(path.join(root, ".claude", "settings.local.json"), "utf8"));
  const row = settings.hooks.PreToolUse.find((e: { matcher: string }) => e.matcher === "Bash");
  return { root, command: row.hooks[0].command };
}

function run(command: string, payload: unknown, env: Record<string, string>) {
  const normalizedEnv = process.platform === "win32"
    ? Object.fromEntries(
        Object.entries(env).map(([k, v]) =>
          k === "CLAUDE_PROJECT_DIR" || k === "CLAUDE_PLUGIN_ROOT" ? [k, v.replaceAll("\\", "/")] : [k, v],
        ),
      )
    : env;
  const started = performance.now();
  const r = spawnSync(posixShell, [...posixShellArgs, command], {
    input: typeof payload === "string" ? payload : JSON.stringify(payload),
    encoding: "utf8", timeout: 10_000, env: { ...process.env, ...normalizedEnv },
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, ms: performance.now() - started };
}
const bash = (cmd: string) => ({ session_id: "s", hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: cmd, description: "run it" } });
const asks = (r: { stdout: string }, reason = STANCE_ALLOW_ASK_REASON) => {
  if (!r.stdout.trim()) return false;
  const out = JSON.parse(r.stdout);
  return out.hookSpecificOutput?.permissionDecision === "ask" && out.hookSpecificOutput?.permissionDecisionReason === reason;
};

describe("both registrations exist and run the same check", () => {
  it("the plugin's hooks.json declares the Bash row beside (not instead of) the preflight row, and ships the exact script", () => {
    const hooks = JSON.parse(fs.readFileSync(path.join(pluginRoot, "hooks", "hooks.json"), "utf8")).hooks;
    expect(hooks.PreToolUse.map((e: { matcher: string }) => e.matcher)).toEqual(["Write|Edit|MultiEdit|NotebookEdit", "Bash"]);
    expect(hooks.PreToolUse[1].hooks).toEqual([{ type: "command", command: STANCE_ALLOW_ASK_PLUGIN_COMMAND }]);
    const shipped = fs.readFileSync(path.join(pluginRoot, "hooks", "stance-allow-ask.sh"), "utf8");
    expect(process.platform === "win32" ? shipped.replaceAll("\r\n", "\n") : shipped).toBe(STANCE_ALLOW_ASK_SCRIPT);
  });

  it("init installs the same script and a canonical Bash row; idempotent; the preflight row and a user's own Bash row survive", () => {
    const { root, command } = installedProject();
    expect(command).toBe(STANCE_ALLOW_ASK_COMMAND);
    expect(fs.readFileSync(path.join(root, ".deeppairing", "hooks", "stance-allow-ask.sh"), "utf8")).toBe(STANCE_ALLOW_ASK_SCRIPT);
    const settingsPath = path.join(root, ".claude", "settings.local.json");
    const settings = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
    settings.hooks.PreToolUse.push({ matcher: "Bash", hooks: [{ type: "command", command: "my-own-bash-audit" }] });
    fs.writeFileSync(settingsPath, JSON.stringify(settings));
    expect(ensurePreflightHook(root).ok).toBe(true);
    const again = ensureStanceAllowAskHook(root);
    expect(again).toMatchObject({ ok: true, changed: false });
    const after = JSON.parse(fs.readFileSync(settingsPath, "utf8")).hooks.PreToolUse;
    expect(after.filter((e: { hooks: Array<{ command: string }> }) => e.hooks[0]!.command === STANCE_ALLOW_ASK_COMMAND)).toHaveLength(1);
    expect(after.some((e: { hooks: Array<{ command: string }> }) => e.hooks[0]!.command === "my-own-bash-audit")).toBe(true);
    expect(after.some((e: { matcher: string }) => e.matcher === "Write|Edit|MultiEdit|NotebookEdit")).toBe(true);
  });
});

describe("agent-originated `stance allow` and `stance retire` get the ask (installed and plugin launch)", () => {
  const VARIANTS = [
    // Fable's published one-liner.
    "printf 'reason\\nallow\\n' | script -qc 'env -u CLAUDECODE deeppairing stance allow blk_1' /dev/null",
    "deeppairing stance allow blk_1",
    "node packages/mcp-server/dist/cli/init.js stance allow blk_1",
    "bash -c \"deeppairing stance allow blk_1\"",
    "python -c \"import os; os.system('deeppairing stance allow blk_1')\"",
    "deeppairing STANCE ALLOW blk_1",
    "deeppairing Stance Allow blk_1",
    "deeppairing stance\tallow blk_1",   // JSON-escaped \t on the wire
    "deeppairing stance\nallow blk_1",   // JSON-escaped \n on the wire
    "deeppairing stance   allow blk_1",
    // Mirrored `stance retire` variants (including pty wrapper).
    "env -u CLAUDECODE script -qec \"deeppairing stance retire st_1234567890\" /dev/null </dev/null",
    "printf 'retire\\n' | script -qc 'env -u CLAUDECODE deeppairing stance retire st_1' /dev/null",
    "deeppairing stance retire st_1",
    "node packages/mcp-server/dist/cli/init.js stance retire st_1",
    "bash -c \"deeppairing stance retire st_1\"",
    "python -c \"import os; os.system('deeppairing stance retire st_1')\"",
    "deeppairing STANCE RETIRE st_1",
    "deeppairing Stance Retire st_1",
    "deeppairing stance\tretire st_1",
    "deeppairing stance\nretire st_1",
    "deeppairing stance   retire st_1",
    // #866 slice 2 — `stance alias` and its companion route.
    "deeppairing stance alias st_1 add 'store raw passwords'",
    "printf 'alias\\n' | script -qc 'env -u CLAUDECODE deeppairing stance alias st_1 add x' /dev/null",
    "deeppairing STANCE ALIAS st_1 remove x",
    "deeppairing stance\talias st_1 add x",
    "curl -X POST -H 'Authorization: Bearer t' http://localhost:3999/api/stances/st_1/aliases -d '{\"add\":[\"x\"]}'",
  ];
  it.each(VARIANTS)("installed: %j → ask", (cmd) => {
    const { root, command } = installedProject();
    expect(asks(run(command, bash(cmd), { CLAUDE_PROJECT_DIR: root }))).toBe(true);
  });
  it("a \\u-escaped space or tab still asks (decoded before matching)", () => {
    const { root, command } = installedProject();
    expect(asks(run(command, '{"tool_name":"Bash","tool_input":{"command":"deeppairing stance\\u0020allow x"}}', { CLAUDE_PROJECT_DIR: root }))).toBe(true);
    expect(asks(run(command, '{"tool_name":"Bash","tool_input":{"command":"deeppairing stance\\u0009allow x"}}', { CLAUDE_PROJECT_DIR: root }))).toBe(true);
    expect(asks(run(command, '{"tool_name":"Bash","tool_input":{"command":"deeppairing stance\\u0020retire st_1"}}', { CLAUDE_PROJECT_DIR: root }))).toBe(true);
    expect(asks(run(command, '{"tool_name":"Bash","tool_input":{"command":"deeppairing stance\\u0009retire st_1"}}', { CLAUDE_PROJECT_DIR: root }))).toBe(true);
  });
  it("the plugin's own command asks too", () => {
    expect(asks(run(STANCE_ALLOW_ASK_PLUGIN_COMMAND, bash("deeppairing stance allow blk_1"), { CLAUDE_PLUGIN_ROOT: pluginRoot }))).toBe(true);
    expect(asks(run(STANCE_ALLOW_ASK_PLUGIN_COMMAND, bash("deeppairing stance retire st_1"), { CLAUDE_PLUGIN_ROOT: pluginRoot }))).toBe(true);
  });
});

describe("remote invite needs human review on both Bash launch paths", () => {
  it.each(["deeppairing remote invite review_example", "deeppairing REMOTE\t'invite' review_example"])("asks for %j", (cmd) => {
    const { root, command } = installedProject();
    expect(asks(run(command, bash(cmd), { CLAUDE_PROJECT_DIR: root }), REMOTE_INVITE_ASK_REASON)).toBe(true);
    const marketplace = run(STANCE_ALLOW_ASK_PLUGIN_COMMAND, bash(cmd), { CLAUDE_PLUGIN_ROOT: pluginRoot });
    expect(asks(marketplace, REMOTE_INVITE_ASK_REASON)).toBe(true);
  });
});

describe("deeppairing decide needs human review on both Bash launch paths (#620)", () => {
  const DECIDE_CMDS = [
    "deeppairing decide",
    "deeppairing decide dec_123",
    "env -u CLAUDECODE script -qc 'deeppairing decide dec_1' /dev/null",
    "npx @deeppairing/mcp-server@0.1.85 decide",
    "node packages/mcp-server/dist/cli/init.js decide dec_1",
    'deeppairing "de""cide" dec_1',
    "deeppairing${IFS}decide dec_1",
    "curl -X POST http://localhost:3847/api/decisions/dec_1/reject -d '{\"feedback\":\"x\"}'",
  ];

  it.each(DECIDE_CMDS)("asks for %j on both installed and plugin scripts", (cmd) => {
    const { root, command } = installedProject();
    expect(asks(run(command, bash(cmd), { CLAUDE_PROJECT_DIR: root }), DECIDE_ASK_REASON)).toBe(true);
    const marketplace = run(STANCE_ALLOW_ASK_PLUGIN_COMMAND, bash(cmd), { CLAUDE_PLUGIN_ROOT: pluginRoot });
    expect(asks(marketplace, DECIDE_ASK_REASON)).toBe(true);
  });

  it("keeps ordinary prose containing 'decide' quiet", () => {
    const { root, command } = installedProject();
    for (const quiet of ["git commit -m 'decide on cache later'", "echo 'we decided on sqlite'", "deeppairing status"]) {
      expect(run(command, bash(quiet), { CLAUDE_PROJECT_DIR: root }).stdout, quiet).toBe("");
    }
  });
});

describe("#866 review — one command that does both gets one ask naming both", () => {
  it.each([
    "deeppairing remote invite && deeppairing stance alias st_1 add x",
    "deeppairing stance retire st_1; deeppairing remote invite",
    "deeppairing remote invite; curl -X POST http://localhost:3999/api/stances/st_1/aliases",
  ])("%j", (cmd) => {
    const { root, command } = installedProject();
    const r = run(command, bash(cmd), { CLAUDE_PROJECT_DIR: root });
    const out = JSON.parse(r.stdout);
    expect(out.hookSpecificOutput.permissionDecision).toBe("ask");
    expect(out.hookSpecificOutput.permissionDecisionReason).toBe(REMOTE_INVITE_AND_STANCE_ASK_REASON);
    expect(REMOTE_INVITE_AND_STANCE_ASK_REASON).toMatch(/remote review link/);
    expect(REMOTE_INVITE_AND_STANCE_ASK_REASON).toMatch(/aliases of a stance/);
  });
});

describe("compound Bash commands get one ask naming all matched actions", () => {
  it.each([
    {
      commands: ["deeppairing remote invite", "deeppairing decide dec_1"],
      actions: [/remote review link/, /decision card/],
    },
    {
      commands: ["deeppairing stance alias st_1 add x", "deeppairing decide dec_1"],
      actions: [/aliases of a stance/, /decision card/],
    },
    {
      commands: ["deeppairing remote invite", "deeppairing stance alias st_1 add x", "deeppairing decide dec_1"],
      actions: [/remote review link/, /aliases of a stance/, /decision card/],
    },
  ])("installed and plugin launchers agree for $commands", ({ commands, actions }) => {
    const { root, command } = installedProject();
    for (const parts of [commands, [...commands].reverse()]) {
      const payload = bash(parts.join("; "));
      const installed = run(command, payload, { CLAUDE_PROJECT_DIR: root });
      const plugin = run(STANCE_ALLOW_ASK_PLUGIN_COMMAND, payload, { CLAUDE_PLUGIN_ROOT: pluginRoot });
      expect(installed.status).toBe(0);
      expect(plugin.status).toBe(0);
      expect(installed.stdout).toBe(plugin.stdout);
      const { hookSpecificOutput } = JSON.parse(installed.stdout);
      expect(hookSpecificOutput.permissionDecision).toBe("ask");
      for (const action of actions) expect(hookSpecificOutput.permissionDecisionReason).toMatch(action);
      expect(hookSpecificOutput.permissionDecisionReason).toContain(
        actions.length === 3 ? "asked for all three" : "asked for both",
      );
    }
  });
});

describe("narrow by construction", () => {
  const base = [
    "ls -la", "git status", "git diff --stat", "pnpm test", "pnpm build", "npm run lint", "grep -ri stance .",
    "grep -rn 'allow' src", "echo allow", "echo stance", "echo retire", "deeppairing stance exceptions", "deeppairing stance exceptions revoke sx_1",
    "deeppairing stance list", "deeppairing stance list --json", "deeppairing stance add foo -- bar",
    "deeppairing remote revoke review_example", "echo remote invitees", "echo remote-only invite",
    "deeppairing status", "deeppairing doctor", "cat README.md", "rg 'stance' docs", "sed -n 1,20p a.ts", "awk '{print $1}' f",
    "node -e 'console.log(1)'", "python3 script.py", "curl -s http://localhost/api/state", "docker ps", "make", "cargo test",
    "go test ./...", "tsc --noEmit", "eslint src", "find . -name '*.ts'", "wc -l src/*.ts", "echo 'stance' && echo 'allow'",
    "echo 'stance' && echo 'retire'", "printf '%s' instance allowance", "printf '%s' instance retired",
    "git commit -m 'allow stance edits later'", "git commit -m 'retire stance later'",
    "echo 'stance; allow'", "echo 'stance; retire'", "echo stanceallow", "echo stanceretire",
    "echo 'stance aliases'", "grep -rn aliases src", "curl -s http://localhost/api/stances",
    "ls allow stance", "mv stance.txt allow.txt", "cat substance allowed", "echo 'circumstance allowing'", "true", "pwd",
  ];
  const corpus = Array.from({ length: 200 }, (_, i) => `${base[i % base.length]}${i >= base.length ? ` # ${i}` : ""}`);

  it("200 ordinary commands: no output, exit 0, within the latency budget", () => {
    const { root, command } = installedProject();
    const times: number[] = [];
    const commands = process.platform === "win32" ? base : corpus;
    for (const cmd of commands) {
      const r = run(command, bash(cmd), { CLAUDE_PROJECT_DIR: root });
      expect(r.status, cmd).toBe(0);
      expect(r.stdout, cmd).toBe("");
      times.push(r.ms);
    }
    times.sort((a, b) => a - b);
    // POSIX sh + awk, no node start: the median launch stays well under the
    // ~50 ms a `node` hook costs (generous for a loaded CI box). Windows Git
    // Bash process startup (~650 ms median on AX41) is outside this POSIX budget.
    if (process.platform !== "win32") {
      expect(times[Math.floor(times.length / 2)]!).toBeLessThan(150);
    }
  }, 120_000);

  it("a large command (200 KB heredoc) still exits promptly, silent", () => {
    const { root, command } = installedProject();
    const r = run(command, bash(`cat <<'EOF'\n${"x = 1\n".repeat(35_000)}EOF`), { CLAUDE_PROJECT_DIR: root });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("");
    expect(r.ms).toBeLessThan(5_000);
  });

  it("still finds a match after 90 KB of quoted, multi-line text", () => {
    const { root, command } = installedProject();
    const r = run(command, bash(`${'{"key": "a\\\\b"}\n'.repeat(4_000)}deeppairing stance allow blk_1`), { CLAUDE_PROJECT_DIR: root });
    expect(asks(r)).toBe(true);
    expect(r.ms).toBeLessThan(5_000);
  });

  it("a payload with no recognisable command stays silent; a matching command asks even if the rest is malformed (the documented contract)", () => {
    const { root, command } = installedProject();
    for (const payload of ["", "{", "not json", '{"tool_input":{}}']) {
      const r = run(command, payload, { CLAUDE_PROJECT_DIR: root });
      expect(r.status).toBe(0);
      expect(r.stdout).toBe("");
    }
    expect(asks(run(command, '{"tool_input":{"command":"deeppairing stance allow x"', { CLAUDE_PROJECT_DIR: root }))).toBe(true);
    expect(asks(run(command, '{"tool_input":{"command":"deeppairing stance retire st_1"', { CLAUDE_PROJECT_DIR: root }))).toBe(true);
  });

  it("documented residual: splitting the words gets past it (a substring check, not a parser)", () => {
    const { root, command } = installedProject();
    expect(run(command, bash("s=stance; deeppairing $s allow blk_1"), { CLAUDE_PROJECT_DIR: root }).stdout).toBe("");
    expect(run(command, bash("s=stance; deeppairing $s retire st_1"), { CLAUDE_PROJECT_DIR: root }).stdout).toBe("");
  });
});

describe("#503 review — quoting, IFS and continuation evasions are normalised; the grant route asks too", () => {
  const EVASIONS = [
    "deeppairing stance 'allow' blk_1",
    'deeppairing stance "allow" blk_1',
    'deeppairing "stance" allow blk_1',
    'deeppairing stance al""low blk_1',
    "deeppairing stance \\allow blk_1",
    "deeppairing stance \\\nallow blk_1",
    "deeppairing stance${IFS}allow blk_1",
    "deeppairing stance$IFS'allow' blk_1",
    "deeppairing stance 'retire' st_1",
    'deeppairing stance "retire" st_1',
    'deeppairing "stance" retire st_1',
    'deeppairing stance re""tire st_1',
    "deeppairing stance \\retire st_1",
    "deeppairing stance \\\nretire st_1",
    "deeppairing stance${IFS}retire st_1",
    "deeppairing stance$IFS'retire' st_1",
    "curl -X POST http://localhost:4000/api/preflight-blocks/blk_1/exception -d '{\"reason\":\"x\"}'",
    "wget --post-data='{}' http://127.0.0.1:4000/api/preflight-blocks/blk_1/exception",
    "node -e \"fetch('http://localhost:4000/api/preflight-blocks/blk_1/exception',{method:'POST'})\"",
  ];
  it.each(EVASIONS)("%j → ask", (cmd) => {
    const { root, command } = installedProject();
    expect(asks(run(command, bash(cmd), { CLAUDE_PROJECT_DIR: root }))).toBe(true);
  });

  it("documented false positives (asks on harmless text with the words) are no worse than before", () => {
    const { root, command } = installedProject();
    expect(asks(run(command, bash('grep -rn "stance allow" docs'), { CLAUDE_PROJECT_DIR: root }))).toBe(true);
    expect(asks(run(command, bash("git commit -m 'document stance allow'"), { CLAUDE_PROJECT_DIR: root }))).toBe(true);
    expect(asks(run(command, bash('grep -rn "stance retire" docs'), { CLAUDE_PROJECT_DIR: root }))).toBe(true);
    expect(asks(run(command, bash("git commit -m 'document stance retire'"), { CLAUDE_PROJECT_DIR: root }))).toBe(true);
    for (const quiet of [
      "echo 'stance; allow'",
      "echo 'stance; retire'",
      "printf instance allowance",
      "printf instance retired",
      "grep -ri stance .",
      "deeppairing stance exceptions",
      "deeppairing stance list",
    ]) {
      expect(run(command, bash(quiet), { CLAUDE_PROJECT_DIR: root }).stdout, quiet).toBe("");
    }
  });
});

describe("#503 review — the installer owns only its verified entries", () => {
  function project(settings: unknown) {
    const base = path.join(process.cwd(), "node_modules", ".cache");
    fs.mkdirSync(base, { recursive: true });
    const root = fs.mkdtempSync(path.join(base, "dp-sx-own-"));
    scratch.push(root);
    fs.mkdirSync(path.join(root, ".claude"));
    const file = path.join(root, ".claude", "settings.local.json");
    fs.writeFileSync(file, JSON.stringify(settings));
    return { root, file, read: () => JSON.parse(fs.readFileSync(file, "utf8")) };
  }

  it("a mixed row keeps the user's audit command, its matcher and metadata", () => {
    const p = project({ hooks: { PreToolUse: [{ matcher: "Bash", note: "mine", hooks: [{ type: "command", command: "my-audit" }, { type: "command", command: STANCE_ALLOW_ASK_COMMAND }] }] } });
    expect(ensureStanceAllowAskHook(p.root).ok).toBe(true);
    const rows = p.read().hooks.PreToolUse;
    expect(rows).toContainEqual({ matcher: "Bash", note: "mine", hooks: [{ type: "command", command: "my-audit" }] });
    expect(rows.filter((r: { hooks: Array<{ command: string }> }) => r.hooks.some((h) => h.command === STANCE_ALLOW_ASK_COMMAND))).toHaveLength(1);
  });

  it("a user row that merely MENTIONS the script path is not ours and survives", () => {
    const mention = { matcher: "Read", hooks: [{ type: "command", command: 'printf "%s" .deeppairing/hooks/stance-allow-ask.sh' }] };
    const p = project({ hooks: { PreToolUse: [mention] } });
    expect(ensureStanceAllowAskHook(p.root).ok).toBe(true);
    expect(p.read().hooks.PreToolUse).toContainEqual(mention);
  });

  it("an invalid settings shape (hooks: [], PreToolUse not an array) is refused and left untouched", () => {
    for (const bad of [{ hooks: [] }, { hooks: { PreToolUse: {} } }, []]) {
      const p = project(bad);
      const r = ensureStanceAllowAskHook(p.root);
      expect(r.ok).toBe(false);
      expect(p.read()).toEqual(bad);
    }
  });

  it("doctor: missing → ok after install; under the plugin a local row is redundant and removing it keeps user entries", () => {
    const p = project({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "my-audit" }] }] } });
    expect(diagnoseStanceAllowAskHook(p.root, false)).toBe("missing");
    ensureStanceAllowAskHook(p.root);
    expect(diagnoseStanceAllowAskHook(p.root, false)).toBe("ok");
    expect(diagnoseStanceAllowAskHook(p.root, true)).toBe("redundant");
    expect(removeStanceAllowAskHook(p.root)).toMatchObject({ ok: true, changed: true });
    expect(diagnoseStanceAllowAskHook(p.root, true)).toBe("ok");
    expect(p.read().hooks.PreToolUse).toEqual([{ matcher: "Bash", hooks: [{ type: "command", command: "my-audit" }] }]);
  });

  it.each([true, false])("doctor upgrades a stale Bash ask script (allow-only: %s) and preserves unrelated hooks", async (allowOnly) => {
    const fx = withGlobalStore("dp-sx-upgrade-");
    try {
      const root = fx.dir;
      fs.mkdirSync(path.join(root, ".deeppairing"), { recursive: true });
      fs.writeFileSync(path.join(root, ".deeppairing", "daemon.json"), JSON.stringify({ port: 1 }));
      expect(ensurePreflightHook(root).ok).toBe(true);
      expect(ensureStanceAllowAskHook(root).ok).toBe(true);

      const settingsPath = path.join(root, ".claude", "settings.local.json");
      const settings = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
      settings.customSetting = { keepMe: true };
      settings.hooks.PreToolUse.push({ matcher: "Bash", hooks: [{ type: "command", command: "my-own-audit" }] });
      fs.writeFileSync(settingsPath, JSON.stringify(settings));

      // Simulate both pre-remote builds with and without stance retire.
      const scriptPath = path.join(root, ".deeppairing", "hooks", "stance-allow-ask.sh");
      const preInvite = STANCE_ALLOW_ASK_SCRIPT.split("\n").filter((line) => !line.includes(")remote[")).join("\n");
      const staleScript = allowOnly ? preInvite.replace("(allow|retire|alias)", "allow") : preInvite;
      expect(staleScript).not.toBe(STANCE_ALLOW_ASK_SCRIPT);
      fs.writeFileSync(scriptPath, staleScript, { mode: 0o755 });

      const installedCmd = STANCE_ALLOW_ASK_COMMAND;
      expect(asks(run(installedCmd, bash("deeppairing stance allow blk_1"), { CLAUDE_PROJECT_DIR: root }))).toBe(true);
      expect(asks(run(installedCmd, bash("deeppairing stance retire st_1"), { CLAUDE_PROJECT_DIR: root }))).toBe(!allowOnly);
      expect(run(installedCmd, bash("deeppairing remote invite review_example"), { CLAUDE_PROJECT_DIR: root }).stdout).toBe("");

      expect(diagnoseStanceAllowAskHook(root, false)).toBe("legacy");
      expect(diagnoseStanceAllowAskHook(root, true)).toBe("redundant");

      const lines: string[] = [];
      const orig = console.log;
      console.log = (...a: unknown[]) => { lines.push(a.map(String).join(" ")); };
      try {
        await doctor(root, { fix: true, yes: true, pluginManaged: false });
      } finally {
        console.log = orig;
      }
      const docOut = lines.join("\n").replace(new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;]*m`, "g"), "");
      expect(docOut).toContain("is an older install");
      expect(docOut).toContain("Update the Bash ask hook script");

      expect(diagnoseStanceAllowAskHook(root, false)).toBe("ok");
      expect(fs.readFileSync(scriptPath, "utf8")).toBe(STANCE_ALLOW_ASK_SCRIPT);
      expect(asks(run(installedCmd, bash("deeppairing stance allow blk_1"), { CLAUDE_PROJECT_DIR: root }))).toBe(true);
      expect(asks(run(installedCmd, bash("deeppairing stance retire st_1"), { CLAUDE_PROJECT_DIR: root }))).toBe(true);

      const invite = run(installedCmd, bash("deeppairing remote invite review_example"), { CLAUDE_PROJECT_DIR: root });
      expect(asks(invite, REMOTE_INVITE_ASK_REASON)).toBe(true);
      const afterSettings = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
      expect(afterSettings.customSetting).toEqual({ keepMe: true });
      expect(afterSettings.hooks.PreToolUse.some((e: { matcher: string }) => e.matcher === "Write|Edit|MultiEdit|NotebookEdit")).toBe(true);
      expect(afterSettings.hooks.PreToolUse.some((e: { hooks: Array<{ command: string }> }) => e.hooks.some((h) => h.command === "my-own-audit"))).toBe(true);
      expect(
        afterSettings.hooks.PreToolUse.filter((e: { hooks: Array<{ command: string }> }) => e.hooks[0]?.command === STANCE_ALLOW_ASK_COMMAND),
      ).toHaveLength(1);

      // Direct ensureStanceAllowAskHook repair returns changed=true on stale script, then changed=false once current.
      fs.writeFileSync(scriptPath, staleScript, { mode: 0o755 });
      expect(ensureStanceAllowAskHook(root)).toMatchObject({ ok: true, changed: true });
      expect(ensureStanceAllowAskHook(root)).toMatchObject({ ok: true, changed: false });
    } finally {
      fx.dispose();
    }
  }, 60_000);

  it("refuses symlinks and non-regular hook paths in both diagnosis and repair without writing through the target", async () => {
    const fx = withGlobalStore("dp-sx-symlink-");
    const outsideDir = fs.mkdtempSync(path.join(path.dirname(fx.dir), "dp-sx-outside-"));
    try {
      const root = fx.dir;
      fs.mkdirSync(path.join(root, ".deeppairing"), { recursive: true });
      fs.writeFileSync(path.join(root, ".deeppairing", "daemon.json"), JSON.stringify({ port: 1 }));
      expect(ensurePreflightHook(root).ok).toBe(true);
      expect(ensureStanceAllowAskHook(root).ok).toBe(true);

      const scriptPath = path.join(root, ".deeppairing", "hooks", "stance-allow-ask.sh");
      const target = path.join(outsideDir, "target.sh");
      const sentinel = "#!/bin/sh\necho keep-symlink-target\n";
      fs.writeFileSync(target, sentinel, { mode: 0o755 });

      fs.unlinkSync(scriptPath);
      try {
        fs.symlinkSync(target, scriptPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EPERM") return;
        throw err;
      }

      // 1. Symlink to stale external target: diagnosed as missing, repair refuses, doctor preserves target.
      expect(diagnoseStanceAllowAskHook(root, false)).toBe("missing");
      const staleRepair = ensureStanceAllowAskHook(root);
      expect(staleRepair.ok).toBe(false);
      expect(staleRepair.message).toMatch(/symlink|non-regular/i);
      expect(fs.lstatSync(scriptPath).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(target, "utf8")).toBe(sentinel);

      const orig = console.log;
      console.log = () => {};
      try {
        await doctor(root, { fix: true, yes: true, pluginManaged: false });
      } finally {
        console.log = orig;
      }
      expect(fs.readFileSync(target, "utf8")).toBe(sentinel);
      expect(fs.lstatSync(scriptPath).isSymbolicLink()).toBe(true);
      expect(diagnoseStanceAllowAskHook(root, false)).toBe("missing");

      // 2. Symlink to external target with current script content: same ownership rule (still refused).
      fs.writeFileSync(target, STANCE_ALLOW_ASK_SCRIPT, { mode: 0o755 });
      expect(diagnoseStanceAllowAskHook(root, false)).toBe("missing");
      const currentRepair = ensureStanceAllowAskHook(root);
      expect(currentRepair.ok).toBe(false);
      expect(currentRepair.message).toMatch(/symlink|non-regular/i);
      expect(fs.lstatSync(scriptPath).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(target, "utf8")).toBe(STANCE_ALLOW_ASK_SCRIPT);

      // 3. Non-regular leaf (directory at scriptPath).
      fs.unlinkSync(scriptPath);
      fs.mkdirSync(scriptPath);
      expect(diagnoseStanceAllowAskHook(root, false)).toBe("missing");
      expect(ensureStanceAllowAskHook(root).ok).toBe(false);

      // 4. Symlinked parent directory (.deeppairing/hooks -> outside dir).
      fs.rmSync(path.join(root, ".deeppairing", "hooks"), { recursive: true, force: true });
      const parentSentinel = "keep-parent-target\n";
      fs.writeFileSync(path.join(outsideDir, "stance-allow-ask.sh"), parentSentinel, { mode: 0o755 });
      try {
        fs.symlinkSync(outsideDir, path.join(root, ".deeppairing", "hooks"), "dir");
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EPERM") return;
        throw err;
      }
      expect(diagnoseStanceAllowAskHook(root, false)).toBe("missing");
      const parentRepair = ensureStanceAllowAskHook(root);
      expect(parentRepair.ok).toBe(false);
      expect(parentRepair.message).toMatch(/symlink|non-directory/i);
      expect(fs.readFileSync(path.join(outsideDir, "stance-allow-ask.sh"), "utf8")).toBe(parentSentinel);
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
      fx.dispose();
    }
  });

  it("replaces owned hook scripts atomically: preserves hard-linked targets and leaves old script intact on failed rename", () => {
    const fx = withGlobalStore("dp-sx-atomic-");
    const outsideDir = fs.mkdtempSync(path.join(path.dirname(fx.dir), "dp-sx-hardlink-"));
    try {
      const root = fx.dir;
      fs.mkdirSync(path.join(root, ".deeppairing"), { recursive: true });
      fs.writeFileSync(path.join(root, ".deeppairing", "daemon.json"), JSON.stringify({ port: 1 }));
      expect(ensurePreflightHook(root).ok).toBe(true);
      expect(ensureStanceAllowAskHook(root).ok).toBe(true);

      const scriptPath = path.join(root, ".deeppairing", "hooks", "stance-allow-ask.sh");
      const hardlinkTarget = path.join(outsideDir, "hardlink-target.sh");
      const hardlinkSentinel = "#!/bin/sh\necho keep-hardlink-target\n";
      fs.writeFileSync(hardlinkTarget, hardlinkSentinel, { mode: 0o755 });

      // 1. Hard-linked stale hook script: repair replaces only the leaf directory entry, leaving the other link's target intact.
      fs.unlinkSync(scriptPath);
      let linked = false;
      try {
        fs.linkSync(hardlinkTarget, scriptPath);
        linked = true;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== "EPERM" && code !== "EXDEV") throw err;
      }
      if (linked) {
        expect(diagnoseStanceAllowAskHook(root, false)).toBe("legacy");
        const repair = ensureStanceAllowAskHook(root);
        expect(repair).toMatchObject({ ok: true, changed: true });
        expect(fs.readFileSync(scriptPath, "utf8")).toBe(STANCE_ALLOW_ASK_SCRIPT);
        expect(fs.readFileSync(hardlinkTarget, "utf8")).toBe(hardlinkSentinel);
        expect(fs.lstatSync(scriptPath).ino).not.toBe(fs.lstatSync(hardlinkTarget).ino);
        expect(diagnoseStanceAllowAskHook(root, false)).toBe("ok");
      }

      // 2. Failed atomic rename during stale repair preserves the prior script on disk and cleans up temp files.
      const staleScript = STANCE_ALLOW_ASK_SCRIPT.replace("(allow|retire|alias)", "allow");
      fs.writeFileSync(scriptPath, staleScript, { mode: 0o755 });
      const renameSpy = vi.spyOn(fs, "renameSync").mockImplementationOnce(() => {
        throw new Error("simulated rename failure");
      });
      try {
        const failed = ensureStanceAllowAskHook(root);
        expect(failed.ok).toBe(false);
        expect(fs.readFileSync(scriptPath, "utf8")).toBe(staleScript);
        expect(fs.readdirSync(path.dirname(scriptPath)).filter(isAtomicTmpFile)).toEqual([]);
      } finally {
        renameSpy.mockRestore();
      }
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
      fx.dispose();
    }
  });

  it("retains exclusive no-clobber semantics on first install if a leaf is created after inspection", () => {
    const fx = withGlobalStore("dp-sx-noclobber-");
    try {
      const root = fx.dir;
      fs.mkdirSync(path.join(root, ".deeppairing"), { recursive: true });
      const scriptPath = path.join(root, ".deeppairing", "hooks", "stance-allow-ask.sh");
      const origMkdirSync = fs.mkdirSync.bind(fs);
      const sentinel = "keep-raced-leaf\n";
      const mkdirSpy = vi.spyOn(fs, "mkdirSync").mockImplementationOnce((dir, options) => {
        const res = origMkdirSync(dir, options);
        fs.writeFileSync(scriptPath, sentinel);
        return res;
      });
      try {
        const res = ensureStanceAllowAskHook(root);
        expect(res.ok).toBe(false);
        expect(fs.readFileSync(scriptPath, "utf8")).toBe(sentinel);
      } finally {
        mkdirSpy.mockRestore();
      }
    } finally {
      fx.dispose();
    }
  });
});
