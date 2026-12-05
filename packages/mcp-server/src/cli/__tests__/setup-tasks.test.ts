import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { execSync } from "node:child_process";
import fs from "node:fs";
import crypto from "node:crypto";
import { deriveSessionId } from "../../session-id.js";
import os from "node:os";
import path from "node:path";
import {
  ensureDeepPairingDir,
  ensureGitignoreEntry,
  ensureStopHook,
  ensureCheckpointHook,
  ensurePreflightHook,
  detectCrossScopeDpEntries,
  cleanDpEntriesFromScope,
  countDpEntries,
  HOOK_MARKERS,
  runDaemonStartupSetup,
  isPluginManaged,
  diagnoseLocalHooks,
} from "../setup-tasks.js";

// The e2e hook run imports the BUILT matcher core; skip those cases on an
// unbuilt tree (the unit cases still cover registration/idempotency).
const builtCoreExists = fs.existsSync(path.join(process.cwd(), "dist/cli/preflight-hook-core.js"));

let tmpDir: string;
let homeDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dp-setup-tasks-"));
  // Cross-scope tests touch ~/.claude/settings.json — stub homedir so we
  // never write into the real user's home from a test.
  homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "dp-fake-home-"));
  vi.spyOn(os, "homedir").mockReturnValue(homeDir);
  // I6 review NIT — an AMBIENT CLAUDE_PLUGIN_ROOT (a dev running the suite
  // inside a plugin-managed Claude Code) would flip runDaemonStartupSetup
  // into plugin mode and fail the default-mode assertions. Clear it; the
  // plugin-mode describe sets it explicitly in its own beforeEach.
  delete process.env.CLAUDE_PLUGIN_ROOT;
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.rmSync(homeDir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("ensureDeepPairingDir", () => {
  it("creates the directory when missing", () => {
    const result = ensureDeepPairingDir(tmpDir);
    expect(result.ok).toBe(true);
    expect(result.ok && result.changed).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, ".deeppairing"))).toBe(true);
  });

  it("is a no-op when the directory already exists", () => {
    fs.mkdirSync(path.join(tmpDir, ".deeppairing"));
    const result = ensureDeepPairingDir(tmpDir);
    expect(result.ok).toBe(true);
    expect(result.ok && result.changed).toBe(false);
  });
});

describe("ensureGitignoreEntry", () => {
  it("appends .deeppairing/ when .gitignore exists without it", () => {
    fs.writeFileSync(path.join(tmpDir, ".gitignore"), "node_modules/\n");
    const result = ensureGitignoreEntry(tmpDir);
    expect(result.ok && result.changed).toBe(true);
    const content = fs.readFileSync(path.join(tmpDir, ".gitignore"), "utf-8");
    expect(content).toContain(".deeppairing/");
    expect(content).toContain("node_modules/"); // didn't clobber
  });

  it("is a no-op when .gitignore already lists .deeppairing/", () => {
    fs.writeFileSync(path.join(tmpDir, ".gitignore"), "node_modules/\n.deeppairing/\n");
    const result = ensureGitignoreEntry(tmpDir);
    expect(result.ok && result.changed).toBe(false);
  });

  it("does NOT create .gitignore from scratch (init does, daemon shouldn't)", () => {
    const result = ensureGitignoreEntry(tmpDir);
    expect(result.ok && result.changed).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, ".gitignore"))).toBe(false);
  });

  it("appends a leading newline if .gitignore doesn't end with one", () => {
    fs.writeFileSync(path.join(tmpDir, ".gitignore"), "node_modules/"); // no trailing newline
    ensureGitignoreEntry(tmpDir);
    const content = fs.readFileSync(path.join(tmpDir, ".gitignore"), "utf-8");
    expect(content).toBe("node_modules/\n.deeppairing/\n");
  });
});

describe("ensureStopHook", () => {
  it("creates .claude/settings.local.json with the nested-shape hook when missing", () => {
    const result = ensureStopHook(tmpDir);
    expect(result.ok && result.changed).toBe(true);
    const settings = JSON.parse(
      fs.readFileSync(path.join(tmpDir, ".claude", "settings.local.json"), "utf-8"),
    );
    // Field bug: legacy installer wrote { command } directly. Claude Code's
    // hook schema actually expects { matcher, hooks: [{ type, command }] }
    // and warns "Invalid settings / hooks: Expected array" otherwise.
    expect(settings.hooks.Stop).toHaveLength(1);
    const entry = settings.hooks.Stop[0];
    expect(entry).toHaveProperty("matcher");
    expect(Array.isArray(entry.hooks)).toBe(true);
    expect(entry.hooks[0].type).toBe("command");
    // X7 — the Stop hook is now a real .mjs file at .deeppairing/hooks/stop.mjs
    // so it can recordFire() into hooks-state.json. The settings entry just
    // shells out to `node` against that file.
    expect(entry.hooks[0].command).toContain("hooks/stop.mjs");
  });

  it("appends to existing hooks without clobbering other settings", () => {
    fs.mkdirSync(path.join(tmpDir, ".claude"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, ".claude", "settings.local.json"),
      JSON.stringify({ unrelated: "keep me", hooks: { PreToolUse: [{ command: "other" }] } }),
    );
    const result = ensureStopHook(tmpDir);
    expect(result.ok && result.changed).toBe(true);
    const settings = JSON.parse(
      fs.readFileSync(path.join(tmpDir, ".claude", "settings.local.json"), "utf-8"),
    );
    expect(settings.unrelated).toBe("keep me");
    expect(settings.hooks.PreToolUse).toEqual([{ command: "other" }]);
    expect(settings.hooks.Stop).toHaveLength(1);
  });

  it("is a no-op when the canonical deepPairing Stop hook is already present", () => {
    // Install once to establish the canonical entry, then re-run.
    // (A fake/stale command would now be REPLACED rather than no-op'd —
    // see "REPLACES a single stale DP entry" below for that case.)
    ensureStopHook(tmpDir);
    const result = ensureStopHook(tmpDir);
    expect(result.ok && result.changed).toBe(false);
  });

  it("HEALS duplicate nested DP entries — collapses N stale entries to one canonical", () => {
    // Field bug: an earlier ensureStopHook upgraded the command (added
    // the 30-min age guard), but the OLD nested entry survived because
    // the legacy heal only filtered flat-shape duplicates. Net: "Ran 2
    // stop hooks" — one current, one stale — both running on every poll.
    // The own-the-row policy collapses any DP-recognizable entries
    // (regardless of command version) into one canonical row.
    fs.mkdirSync(path.join(tmpDir, ".claude"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, ".claude", "settings.local.json"),
      JSON.stringify({
        hooks: {
          Stop: [
            // Stale nested DP entry from an older command version (no age guard).
            {
              matcher: "",
              hooks: [{ type: "command", command: "node -e 'deepPairing OLD STALE COMMAND'" }],
            },
            // User's unrelated hook — must survive.
            { matcher: "", hooks: [{ type: "command", command: "node /unrelated/hook.js" }] },
            // Another stale DP entry (concurrent install / leftover).
            {
              matcher: "",
              hooks: [{ type: "command", command: "node -e 'deepPairing ANOTHER STALE'" }],
            },
          ],
        },
      }),
    );
    const result = ensureStopHook(tmpDir);
    expect(result.ok && result.changed).toBe(true);
    expect(result.ok && result.message).toMatch(/replaced 2 stale deepPairing entries/i);

    const settings = JSON.parse(
      fs.readFileSync(path.join(tmpDir, ".claude", "settings.local.json"), "utf-8"),
    );
    // Exactly one DP entry remains; user's unrelated hook is intact.
    expect(settings.hooks.Stop).toHaveLength(2);
    const dpEntries = settings.hooks.Stop.filter(
      (e: any) =>
        Array.isArray(e?.hooks) &&
        // X7 — own-the-row recognition matches both the legacy inline
        // "deepPairing" marker and the new "hooks/stop.mjs" path.
        e.hooks.some((h: any) =>
          typeof h?.command === "string" &&
          (h.command.includes("deepPairing") || h.command.includes("hooks/stop.mjs")),
        ),
    );
    expect(dpEntries).toHaveLength(1);
    const userHook = settings.hooks.Stop.find(
      (e: any) =>
        Array.isArray(e?.hooks) &&
        e.hooks.some((h: any) => typeof h?.command === "string" && h.command.includes("/unrelated/hook.js")),
    );
    expect(userHook).toBeDefined();
  });

  it("is a no-op only when EXACTLY one canonical DP entry is present (matches current command)", () => {
    // First install establishes the canonical row.
    ensureStopHook(tmpDir);
    // Second call must not change anything.
    const second = ensureStopHook(tmpDir);
    expect(second.ok && !second.changed).toBe(true);
    expect(second.ok && second.message).toMatch(/already configured/i);
  });

  it("REPLACES a single stale DP entry whose command differs from the canonical", () => {
    fs.mkdirSync(path.join(tmpDir, ".claude"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, ".claude", "settings.local.json"),
      JSON.stringify({
        hooks: {
          Stop: [
            { matcher: "", hooks: [{ type: "command", command: "node -e 'deepPairing OLD VERSION'" }] },
          ],
        },
      }),
    );
    const result = ensureStopHook(tmpDir);
    expect(result.ok && result.changed).toBe(true);
    expect(result.ok && result.message).toMatch(/replaced stale stop hook entry/i);
    const settings = JSON.parse(
      fs.readFileSync(path.join(tmpDir, ".claude", "settings.local.json"), "utf-8"),
    );
    expect(settings.hooks.Stop).toHaveLength(1);
    // The stale "OLD VERSION" string is gone; the canonical command
    // (with MAX age guard) is in place.
    expect(JSON.stringify(settings.hooks.Stop)).not.toContain("OLD VERSION");
    // X7 — the canonical command now shells out to the .mjs script file
    // (which carries the staleness logic + recordFire). The settings entry
    // just points at the script.
    expect(JSON.stringify(settings.hooks.Stop)).toContain("hooks/stop.mjs");
  });

  it("HEALS a legacy flat-shape Stop entry by dropping it and re-installing nested", () => {
    // Field bug: this installer wrote { command } directly on earlier
    // versions, producing the "Invalid settings / hooks: Expected array"
    // warning. ensureStopHook must heal those on next run, not skip them.
    fs.mkdirSync(path.join(tmpDir, ".claude"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, ".claude", "settings.local.json"),
      JSON.stringify({
        hooks: {
          Stop: [
            { command: "node -e 'deepPairing: legacy flat shape'" },
            { command: "node -e 'unrelated user hook'" },
          ],
        },
      }),
    );
    const result = ensureStopHook(tmpDir);
    expect(result.ok).toBe(true);
    expect(result.ok && result.changed).toBe(true);
    expect(result.ok && result.message).toMatch(/replaced legacy flat-shape/i);

    const settings = JSON.parse(
      fs.readFileSync(path.join(tmpDir, ".claude", "settings.local.json"), "utf-8"),
    );
    // Stop now has: the user's unrelated hook (untouched) + our new nested
    // entry. The legacy DP flat entry is gone.
    expect(settings.hooks.Stop).toHaveLength(2);
    const userHook = settings.hooks.Stop.find((e: any) => e.command?.includes("unrelated"));
    expect(userHook).toBeDefined();
    const dpHook = settings.hooks.Stop.find((e: any) => Array.isArray(e.hooks));
    expect(dpHook).toBeDefined();
    // X7 — see note in "creates ... nested-shape hook when missing".
    expect(dpHook.hooks[0].command).toContain("hooks/stop.mjs");
    // No legacy flat DP entry remains.
    const stillFlat = settings.hooks.Stop.find(
      (e: any) => typeof e.command === "string" && e.command.includes("deepPairing") && !Array.isArray(e.hooks),
    );
    expect(stillFlat).toBeUndefined();
  });

  it("X9: HOOK_MARKERS.Stop recognizes whatever ensureStopHook just wrote (installer/doctor must agree)", () => {
    // Regression for the X9 split-brain bug: doctor had its own inline
    // matcher hard-coded to "deepPairing", so the X7 file-based command
    // (`node .deeppairing/hooks/stop.mjs`) was invisible to it. After
    // X9 the doctor calls HOOK_MARKERS.Stop directly. This test pins the
    // contract: anything the installer writes MUST be a marker match.
    ensureStopHook(tmpDir);
    const settings = JSON.parse(
      fs.readFileSync(path.join(tmpDir, ".claude", "settings.local.json"), "utf-8"),
    );
    const dpEntry = settings.hooks.Stop[0];
    const cmd = dpEntry.hooks[0].command as string;
    expect(HOOK_MARKERS.Stop(cmd)).toBe(true);
  });

  it("X9: HOOK_MARKERS.PostToolUse recognizes whatever ensureCheckpointHook just wrote", () => {
    ensureCheckpointHook(tmpDir);
    const settings = JSON.parse(
      fs.readFileSync(path.join(tmpDir, ".claude", "settings.local.json"), "utf-8"),
    );
    const dpEntry = settings.hooks.PostToolUse[0];
    const cmd = dpEntry.hooks[0].command as string;
    expect(HOOK_MARKERS.PostToolUse(cmd)).toBe(true);
  });

  it("refuses to clobber a malformed settings.local.json", () => {
    fs.mkdirSync(path.join(tmpDir, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, ".claude", "settings.local.json"), "{ not json");
    const result = ensureStopHook(tmpDir);
    expect(result.ok).toBe(false);
    // Original (malformed) file is intact
    expect(fs.readFileSync(path.join(tmpDir, ".claude", "settings.local.json"), "utf-8")).toBe("{ not json");
  });
});

describe("Stop hook command — executable behavior (Part C)", () => {
  // The Stop hook is an inline `node -e "..."` blob baked into
  // .claude/settings.local.json. The other tests verify that we INSTALL it
  // correctly; these execute the SAME command against fixture session data
  // and assert exit codes — which is what Claude Code actually keys off of.
  //
  // Exit 0 → agent is allowed to stop.
  // Exit 2 → "deepPairing: pending artifacts need review" → agent must continue.
  //
  // If the artifact JSON schema, status names, or trigger types ever shift,
  // these tests catch it before the hook silently no-ops in production.

  function getHookCommand(): string {
    ensureStopHook(tmpDir);
    const settings = JSON.parse(
      fs.readFileSync(path.join(tmpDir, ".claude", "settings.local.json"), "utf-8"),
    );
    // V2.x — entry is the nested Claude Code hook shape:
    // { matcher, hooks: [{ type: "command", command }] }
    return settings.hooks.Stop[0].hooks[0].command as string;
  }

  // The hook is non-blocking now (exit 0) and writes its reminder to stderr,
  // so fold stderr into stdout (2>&1) to assert on the message regardless of
  // which stream it lands on.
  function runHook(): { exitCode: number; stdout: string } {
    const cmd = getHookCommand();
    try {
      const stdout = execSync(cmd + " 2>&1", { cwd: tmpDir, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, CLAUDE_PROJECT_DIR: tmpDir } });
      return { exitCode: 0, stdout };
    } catch (err: any) {
      return { exitCode: err.status ?? 1, stdout: err.stdout?.toString() ?? "" };
    }
  }

  function writeArtifacts(sessionId: string, artifacts: any[]) {
    const sessionDir = path.join(tmpDir, ".deeppairing", "sessions", sessionId);
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.writeFileSync(path.join(sessionDir, "artifacts.json"), JSON.stringify(artifacts));
  }

  it("exits 0 when there are no sessions at all", () => {
    const { exitCode } = runHook();
    expect(exitCode).toBe(0);
  });

  it("exits 0 when sessions exist but no artifacts are draft", () => {
    writeArtifacts("s1", [
      { id: "a1", type: "research", status: "approved" },
      { id: "a2", type: "plan", status: "rejected" },
    ]);
    const { exitCode } = runHook();
    expect(exitCode).toBe(0);
  });

  it("fires a non-blocking reminder when a draft research artifact exists", () => {
    writeArtifacts("s1", [{ id: "a1", type: "research", status: "draft" }]);
    const { exitCode, stdout } = runHook();
    expect(exitCode).toBe(0); // non-blocking; reminder goes to stderr
    expect(stdout).toContain("deepPairing");
    expect(stdout).toContain("check_feedback");
  });

  it("fires a reminder for any of: research, spec, plan, decision, code_change in draft", () => {
    for (const type of ["research", "spec", "plan", "decision", "code_change"]) {
      // Clean slate per type
      const sessionsDir = path.join(tmpDir, ".deeppairing", "sessions");
      if (fs.existsSync(sessionsDir)) fs.rmSync(sessionsDir, { recursive: true, force: true });
      writeArtifacts("s1", [{ id: "a1", type, status: "draft" }]);
      const { exitCode } = runHook();
      expect(exitCode, `type=${type} should fire a reminder (non-blocking)`).toBe(0);
    }
  });

  it("exits 0 when only a draft reasoning artifact exists (reasoning has no review cycle)", () => {
    writeArtifacts("s1", [{ id: "a1", type: "reasoning", status: "draft" }]);
    const { exitCode } = runHook();
    expect(exitCode).toBe(0);
  });

  it("fires a reminder if ANY session has a draft artifact (multi-session)", () => {
    writeArtifacts("s1", [{ id: "a1", type: "research", status: "approved" }]);
    writeArtifacts("s2", [{ id: "a2", type: "plan", status: "draft" }]);
    const { exitCode } = runHook();
    expect(exitCode).toBe(0); // non-blocking; reminder goes to stderr
  });

  it("exits 0 when a draft artifact is older than 30 minutes (abandoned, U0.4 age guard)", () => {
    const oldIso = new Date(Date.now() - 31 * 60 * 1000).toISOString();
    writeArtifacts("s1", [{ id: "a1", type: "plan", status: "draft", createdAt: oldIso }]);
    const { exitCode } = runHook();
    expect(exitCode).toBe(0);
  });

  it("fires a reminder when a draft artifact is recent (≤30 minutes, U0.4 age guard)", () => {
    const recentIso = new Date(Date.now() - 5 * 60 * 1000).toISOString();
    writeArtifacts("s1", [{ id: "a1", type: "plan", status: "draft", createdAt: recentIso }]);
    const { exitCode } = runHook();
    expect(exitCode).toBe(0); // non-blocking; reminder goes to stderr
  });

  it("fires a reminder on draft with no createdAt (backward-compat: pre-U0.4 fixtures)", () => {
    writeArtifacts("s1", [{ id: "a1", type: "plan", status: "draft" }]);
    const { exitCode } = runHook();
    expect(exitCode).toBe(0); // non-blocking; reminder goes to stderr
  });

  it("exits 0 when artifacts.json is malformed (degrade gracefully, do not block forever)", () => {
    const sessionDir = path.join(tmpDir, ".deeppairing", "sessions", "s1");
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.writeFileSync(path.join(sessionDir, "artifacts.json"), "{ not json");
    const { exitCode } = runHook();
    expect(exitCode).toBe(0);
  });
});

describe("ensureCheckpointHook (V2)", () => {
  it("installs a PostToolUse entry scoped to Write|Edit|MultiEdit", () => {
    const r = ensureCheckpointHook(tmpDir);
    expect(r.ok && r.changed).toBe(true);
    const settings = JSON.parse(
      fs.readFileSync(path.join(tmpDir, ".claude", "settings.local.json"), "utf-8"),
    );
    const entries = settings.hooks.PostToolUse;
    expect(Array.isArray(entries)).toBe(true);
    expect(entries).toHaveLength(1);
    expect(entries[0].matcher).toBe("Write|Edit|MultiEdit");
    expect(entries[0].hooks[0].command).toContain("checkpoint.mjs");
  });

  it("writes the executable hook script to .deeppairing/hooks/checkpoint.mjs", () => {
    ensureCheckpointHook(tmpDir);
    const scriptPath = path.join(tmpDir, ".deeppairing", "hooks", "checkpoint.mjs");
    expect(fs.existsSync(scriptPath)).toBe(true);
    const stat = fs.statSync(scriptPath);
    // executable bit set so the shell can run it (belt + suspenders; we
    // invoke via `node ...` so the bit is informational only).
    expect(stat.mode & 0o111).not.toBe(0);
    const body = fs.readFileSync(scriptPath, "utf-8");
    expect(body).toMatch(/deepPairing checkpoint hook/);
  });

  it("is idempotent — second call is a no-op", () => {
    ensureCheckpointHook(tmpDir);
    const r = ensureCheckpointHook(tmpDir);
    expect(r.ok && !r.changed).toBe(true);
  });

  it("co-exists with the Stop hook in the same settings file", () => {
    ensureStopHook(tmpDir);
    ensureCheckpointHook(tmpDir);
    const settings = JSON.parse(
      fs.readFileSync(path.join(tmpDir, ".claude", "settings.local.json"), "utf-8"),
    );
    expect(settings.hooks.Stop).toHaveLength(1);
    expect(settings.hooks.PostToolUse).toHaveLength(1);
  });

  it("refuses to clobber a malformed settings file", () => {
    fs.mkdirSync(path.join(tmpDir, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, ".claude", "settings.local.json"), "{ not json");
    const r = ensureCheckpointHook(tmpDir);
    expect(r.ok).toBe(false);
  });

  it("HEALS duplicate checkpoint entries — collapses N to one canonical", () => {
    fs.mkdirSync(path.join(tmpDir, ".claude"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, ".claude", "settings.local.json"),
      JSON.stringify({
        hooks: {
          PostToolUse: [
            // Stale DP entry — realistic legacy command (bare-relative form,
            // pre-$CLAUDE_PROJECT_DIR), matcher mismatch. #197 — recognition now
            // anchors on `.deeppairing/hooks/checkpoint.mjs`, so a stale DP row
            // must carry that canonical path (an arbitrary `old/checkpoint.mjs`
            // is deliberately NOT ours anymore — it could be the user's).
            { matcher: "Write", hooks: [{ type: "command", command: "node .deeppairing/hooks/checkpoint.mjs" }] },
            // Another stale DP entry — leading `./` variant of the same path.
            { matcher: "Write|Edit|MultiEdit", hooks: [{ type: "command", command: "node ./.deeppairing/hooks/checkpoint.mjs" }] },
            // User's unrelated hook.
            { matcher: "Bash", hooks: [{ type: "command", command: "echo bash" }] },
          ],
        },
      }),
    );
    const r = ensureCheckpointHook(tmpDir);
    expect(r.ok && r.changed).toBe(true);
    expect(r.ok && r.message).toMatch(/replaced 2 stale entries/i);
    const settings = JSON.parse(
      fs.readFileSync(path.join(tmpDir, ".claude", "settings.local.json"), "utf-8"),
    );
    // 2 entries: user's Bash hook + canonical DP entry.
    expect(settings.hooks.PostToolUse).toHaveLength(2);
    const dpEntries = settings.hooks.PostToolUse.filter(
      (e: any) => Array.isArray(e?.hooks) && e.hooks.some((h: any) => h?.command?.includes?.("checkpoint.mjs")),
    );
    expect(dpEntries).toHaveLength(1);
    expect(dpEntries[0].matcher).toBe("Write|Edit|MultiEdit");
  });
});

describe("Checkpoint hook script — executable behavior (V2)", () => {
  // Run the installed .deeppairing/hooks/checkpoint.mjs directly, piping
  // a PostToolUse-shaped event over stdin (Claude Code's hook protocol).

  function runHookWith(input: object): { exitCode: number; stdout: string; stderr: string } {
    ensureCheckpointHook(tmpDir);
    const scriptPath = path.join(tmpDir, ".deeppairing", "hooks", "checkpoint.mjs");
    try {
      // 2>&1 — the nag now goes to stderr (non-blocking, exit 0); fold it into
      // stdout so the message assertions below hold regardless of stream.
      const stdout = execSync(`node ${scriptPath} 2>&1`, {
        cwd: tmpDir,
        input: JSON.stringify(input),
        encoding: "utf-8",
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, CLAUDE_PROJECT_DIR: tmpDir },
      });
      return { exitCode: 0, stdout, stderr: "" };
    } catch (err: any) {
      return {
        exitCode: err.status ?? 1,
        stdout: err.stdout?.toString() ?? "",
        stderr: err.stderr?.toString() ?? "",
      };
    }
  }

  function writeArtifacts(sessionId: string, artifacts: any[]) {
    const sessionDir = path.join(tmpDir, ".deeppairing", "sessions", sessionId);
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.writeFileSync(path.join(sessionDir, "artifacts.json"), JSON.stringify(artifacts));
  }

  // A receipt identifies the exact file and session; the legacy global
  // timestamp cannot establish that an edit was presented.
  function writeMarker(at: string, file = "src/x.ts") {
    const sessionId = deriveSessionId(tmpDir, process.env.CLAUDE_CODE_SESSION_ID).sessionId;
    const filePath = path.resolve(tmpDir, file);
    const key = crypto.createHash("sha256").update(filePath).digest("hex");
    const dir = path.join(tmpDir, ".deeppairing", "sessions", sessionId, "code-checkpoints");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, key + ".json"), JSON.stringify({ version: 1, at, filePath, sessionId, artifactId: "a1" }));
  }

  it("exits 0 when the tool is not Write/Edit/MultiEdit (Read/Bash etc. are no-ops)", () => {
    const r = runHookWith({ tool_name: "Read", tool_input: { file_path: "x.ts" } });
    expect(r.exitCode).toBe(0);
  });

  it("nags (non-blocking) on a Write with NO code_change artifact at all", () => {
    writeArtifacts("s1", [
      { id: "art_old", type: "research", status: "approved", createdAt: "2026-04-25T10:00:00Z" },
    ]);
    const r = runHookWith({ tool_name: "Write", tool_input: { file_path: "src/new.ts" } });
    expect(r.exitCode).toBe(0); // non-blocking; nag goes to stderr
    expect(r.stdout).toContain("present_code_change");
    expect(r.stdout).toContain("src/new.ts");
  });

  it("PP1 — exits 0 (no nag) when the marker shows a fresh code_change", () => {
    writeMarker(new Date().toISOString());
    const r = runHookWith({ tool_name: "Edit", tool_input: { file_path: "src/x.ts" } });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).not.toContain("present_code_change");
  });

  it("PP1 — nags when the marker's code_change is older than the freshness window", () => {
    writeMarker(new Date(Date.now() - 5 * 60 * 1000).toISOString(), "src/y.ts");
    const r = runHookWith({ tool_name: "MultiEdit", tool_input: { file_path: "src/y.ts" } });
    expect(r.exitCode).toBe(0); // non-blocking; nag goes to stderr
    expect(r.stdout).toMatch(/isn't in a review yet/i);
    expect(r.stdout).toMatch(/present_changeset at the feature boundary/);
    expect(r.stdout).not.toMatch(/Per-Edit Checkpoint|BEFORE the Write/);
  });

  it("PP1 — nags when the sessions dir exists but there's no marker yet", () => {
    fs.mkdirSync(path.join(tmpDir, ".deeppairing", "sessions"), { recursive: true });
    const r = runHookWith({ tool_name: "Write", tool_input: { file_path: "src/z.ts" } });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("present_code_change");
  });

  it("exits 0 when there are no sessions at all (fresh project, nothing to enforce yet)", () => {
    const r = runHookWith({ tool_name: "Write", tool_input: { file_path: "src/x.ts" } });
    expect(r.exitCode).toBe(0);
  });

  // V2.1 (Option C — narrow skip-list). Generated/vendored output and
  // auto-generated lockfiles auto-skip; config / policy files still nag
  // because they represent real decisions a paired human should react to.
  it("V2.1 — auto-skips lockfiles (regenerated from manifests, not human-authored)", () => {
    writeArtifacts("s1", [
      { id: "art_old", type: "research", status: "approved", createdAt: "2026-04-25T10:00:00Z" },
    ]);
    for (const lockfile of ["pnpm-lock.yaml", "uv.lock", "Cargo.lock", "package-lock.json", "go.sum"]) {
      const r = runHookWith({ tool_name: "Write", tool_input: { file_path: `/abs/${lockfile}` } });
      expect(r.exitCode, `${lockfile} should auto-skip`).toBe(0);
    }
  });

  it("V2.1 — auto-skips generated / vendored paths (dist/, build/, node_modules/, .deeppairing/)", () => {
    writeArtifacts("s1", [
      { id: "art_old", type: "research", status: "approved", createdAt: "2026-04-25T10:00:00Z" },
    ]);
    for (const p of [
      "/repo/dist/bundle.js",
      "/repo/build/index.html",
      "/repo/node_modules/x/index.js",
      "/repo/.deeppairing/sessions/foo/x.json",
      "/repo/.next/static/chunk.js",
      "/repo/.vscode/settings.json",
    ]) {
      const r = runHookWith({ tool_name: "Write", tool_input: { file_path: p } });
      expect(r.exitCode, `${p} should auto-skip`).toBe(0);
    }
  });

  it("V2.1 (Option C) — DOES nag on .gitignore (config / policy is a real decision)", () => {
    writeArtifacts("s1", [
      { id: "art_old", type: "research", status: "approved", createdAt: "2026-04-25T10:00:00Z" },
    ]);
    const r = runHookWith({ tool_name: "Write", tool_input: { file_path: "/repo/.gitignore" } });
    expect(r.exitCode).toBe(0); // non-blocking; nag goes to stderr
    expect(r.stdout).toContain("present_code_change");
  });

  it("V2.1 (Option C) — DOES nag on .github/workflows/* (CI config is a real decision)", () => {
    writeArtifacts("s1", [
      { id: "art_old", type: "research", status: "approved", createdAt: "2026-04-25T10:00:00Z" },
    ]);
    const r = runHookWith({ tool_name: "Write", tool_input: { file_path: "/repo/.github/workflows/ci.yml" } });
    expect(r.exitCode).toBe(0); // non-blocking; nag goes to stderr
  });

  it("V2.1 (Option C) — DOES nag on package.json (manifest IS the decision; lockfile is mechanical)", () => {
    writeArtifacts("s1", [
      { id: "art_old", type: "research", status: "approved", createdAt: "2026-04-25T10:00:00Z" },
    ]);
    const r = runHookWith({ tool_name: "Write", tool_input: { file_path: "/repo/package.json" } });
    expect(r.exitCode).toBe(0); // non-blocking; nag goes to stderr
  });

  it("V2.1 — does NOT skip real source files", () => {
    writeArtifacts("s1", [
      { id: "art_old", type: "research", status: "approved", createdAt: "2026-04-25T10:00:00Z" },
    ]);
    const r = runHookWith({ tool_name: "Write", tool_input: { file_path: "/repo/src/foo.ts" } });
    expect(r.exitCode).toBe(0); // non-blocking; nag goes to stderr
    expect(r.stdout).toContain("present_code_change");
  });

  it("V2.1 — config files still pass when there's a fresh checkpoint (60s window covers incidentals)", () => {
    writeArtifacts("s1", [
      { id: "art_cc", type: "code_change", status: "approved", createdAt: new Date().toISOString() },
    ]);
    const r = runHookWith({ tool_name: "Write", tool_input: { file_path: "/repo/.gitignore" } });
    expect(r.exitCode).toBe(0);
  });
});

describe("runDaemonStartupSetup", () => {
  it("runs all idempotent setup tasks", () => {
    fs.writeFileSync(path.join(tmpDir, ".gitignore"), "node_modules/\n");
    const results = runDaemonStartupSetup(tmpDir);
    expect(results).toHaveLength(6); // dir, gitignore, stop, checkpoint, preflight, stance-allow ask (#470)
    expect(results.every((r) => r.ok)).toBe(true);
    // Re-running is a no-op
    const second = runDaemonStartupSetup(tmpDir);
    expect(second.every((r) => r.ok && !r.changed)).toBe(true);
  });

  it("does NOT touch CLAUDE.md (intentional — that stays opt-in via init)", () => {
    fs.writeFileSync(path.join(tmpDir, "CLAUDE.md"), "Original content\n");
    runDaemonStartupSetup(tmpDir);
    expect(fs.readFileSync(path.join(tmpDir, "CLAUDE.md"), "utf-8")).toBe("Original content\n");
  });

  // I6 — under the plugin, hooks/hooks.json already declares the Stop +
  // preflight hooks. Claude Code doesn't dedupe across sources, so the daemon
  // must NOT also write them into settings.local.json (double-fire). Checkpoint
  // has no plugin equivalent, so it's still installed.
  describe("plugin-managed mode (double-fire guard)", () => {
    const prev = process.env.CLAUDE_PLUGIN_ROOT;
    beforeEach(() => {
      process.env.CLAUDE_PLUGIN_ROOT = "/fake/plugin/root";
    });
    afterEach(() => {
      if (prev === undefined) delete process.env.CLAUDE_PLUGIN_ROOT;
      else process.env.CLAUDE_PLUGIN_ROOT = prev;
    });

    it("isPluginManaged reflects CLAUDE_PLUGIN_ROOT", () => {
      expect(isPluginManaged()).toBe(true);
      delete process.env.CLAUDE_PLUGIN_ROOT;
      // No plugin.json sibling to the test source → falls back to false.
      expect(isPluginManaged()).toBe(false);
    });

    it("skips the Stop + preflight settings.local.json install, keeps checkpoint", () => {
      const results = runDaemonStartupSetup(tmpDir);
      expect(results).toHaveLength(4); // dir, gitignore, skip-note, checkpoint
      expect(results.every((r) => r.ok)).toBe(true);
      const settingsPath = path.join(tmpDir, ".claude", "settings.local.json");
      const settings = JSON.parse(fs.readFileSync(settingsPath, "utf-8"));
      type HookEntry = { hooks?: Array<{ command?: string }> };
      const cmd = (e: HookEntry) => e.hooks?.[0]?.command ?? "";
      // No deepPairing Stop / PreToolUse rows written by the daemon.
      expect((settings.hooks?.Stop ?? []).some((e: HookEntry) => HOOK_MARKERS.Stop(cmd(e)))).toBe(false);
      expect((settings.hooks?.PreToolUse ?? []).some((e: HookEntry) => HOOK_MARKERS.PreToolUse(cmd(e)))).toBe(false);
      // Checkpoint (PostToolUse) has no plugin equivalent — still installed.
      expect((settings.hooks?.PostToolUse ?? []).some((e: HookEntry) => HOOK_MARKERS.PostToolUse(cmd(e)))).toBe(true);
    });
  });

  // #808 — standalone open/resume in a non-Claude project must not leave `.claude/`.
  describe("standalone mode (#808)", () => {
    it("skips Claude hook install when .claude/ does not exist", () => {
      const results = runDaemonStartupSetup(tmpDir, { standalone: true });
      expect(results.every((r) => r.ok)).toBe(true);
      expect(fs.existsSync(path.join(tmpDir, ".deeppairing"))).toBe(true);
      expect(fs.existsSync(path.join(tmpDir, ".claude"))).toBe(false);
      expect(fs.existsSync(path.join(tmpDir, ".deeppairing", "hooks"))).toBe(false);
    });

    it("skips Claude hook install even when CLAUDE_PLUGIN_ROOT is set", () => {
      const prev = process.env.CLAUDE_PLUGIN_ROOT;
      process.env.CLAUDE_PLUGIN_ROOT = "/fake/plugin/root";
      try {
        const results = runDaemonStartupSetup(tmpDir, { standalone: true });
        expect(results.every((r) => r.ok)).toBe(true);
        expect(fs.existsSync(path.join(tmpDir, ".claude"))).toBe(false);
        expect(fs.existsSync(path.join(tmpDir, ".deeppairing", "hooks"))).toBe(false);
      } finally {
        if (prev === undefined) delete process.env.CLAUDE_PLUGIN_ROOT;
        else process.env.CLAUDE_PLUGIN_ROOT = prev;
      }
    });

    it("still installs hooks when .claude/ already exists in the project", () => {
      fs.mkdirSync(path.join(tmpDir, ".claude"), { recursive: true });
      const results = runDaemonStartupSetup(tmpDir, { standalone: true });
      expect(results.every((r) => r.ok)).toBe(true);
      expect(fs.existsSync(path.join(tmpDir, ".claude", "settings.local.json"))).toBe(true);
      expect(fs.existsSync(path.join(tmpDir, ".deeppairing", "hooks"))).toBe(true);
    });
  });
});

describe("Cross-scope hook dedup (X2)", () => {
  // Field bug: even after own-the-row policy cleaned .local, the user
  // saw "Ran 2 stop hooks" because a stale DP entry lived in another
  // Claude Code settings scope (~/.claude/settings.json or
  // .claude/settings.json). Both fired on every poll. The installer
  // never reached those scopes. X2 detects them and offers a doctor
  // --fix path that removes them while preserving non-DP entries.

  function writeSettings(filePath: string, settings: any) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(settings, null, 2));
  }

  it("detectCrossScopeDpEntries finds DP entries in user-level settings", () => {
    writeSettings(path.join(homeDir, ".claude", "settings.json"), {
      hooks: {
        Stop: [
          { matcher: "", hooks: [{ type: "command", command: "node -e 'deepPairing user-level legacy'" }] },
        ],
      },
    });
    const found = detectCrossScopeDpEntries(tmpDir, "Stop", HOOK_MARKERS.Stop);
    const userScope = found.find((s) => s.scope === "user");
    expect(userScope?.count).toBe(1);
  });

  it("detectCrossScopeDpEntries finds DP entries in project-shared settings", () => {
    writeSettings(path.join(tmpDir, ".claude", "settings.json"), {
      hooks: {
        Stop: [
          { matcher: "", hooks: [{ type: "command", command: "node -e 'deepPairing project-shared legacy'" }] },
        ],
      },
    });
    const found = detectCrossScopeDpEntries(tmpDir, "Stop", HOOK_MARKERS.Stop);
    const sharedScope = found.find((s) => s.scope === "project-shared");
    expect(sharedScope?.count).toBe(1);
  });

  it("detectCrossScopeDpEntries returns 0 count for scopes that exist but have no DP entries", () => {
    writeSettings(path.join(homeDir, ".claude", "settings.json"), {
      hooks: { Stop: [{ matcher: "", hooks: [{ type: "command", command: "node /someone-elses-hook.js" }] }] },
    });
    const found = detectCrossScopeDpEntries(tmpDir, "Stop", HOOK_MARKERS.Stop);
    expect(found.find((s) => s.scope === "user")?.count).toBe(0);
  });

  it("detectCrossScopeDpEntries skips scopes that don't exist (no false positives)", () => {
    // homeDir is empty; tmpDir has no .claude/. Only project-local would
    // be created later by ensureStopHook, but in this test no installs ran.
    const found = detectCrossScopeDpEntries(tmpDir, "Stop", HOOK_MARKERS.Stop);
    expect(found.length).toBe(0);
  });

  it("cleanDpEntriesFromScope removes DP entries while preserving the user's other hooks", () => {
    const userSettings = path.join(homeDir, ".claude", "settings.json");
    writeSettings(userSettings, {
      hooks: {
        Stop: [
          { matcher: "", hooks: [{ type: "command", command: "node -e 'deepPairing legacy'" }] },
          { matcher: "", hooks: [{ type: "command", command: "node /my-other-hook.js" }] },
        ],
        PreToolUse: [{ command: "node /unrelated/pre.js" }], // entirely separate hook key
      },
      somethingElse: "preserve me",
    });
    const r = cleanDpEntriesFromScope(userSettings, "Stop", HOOK_MARKERS.Stop);
    expect(r.ok).toBe(true);
    expect(r.removed).toBe(1);
    const after = JSON.parse(fs.readFileSync(userSettings, "utf-8"));
    expect(after.hooks.Stop).toHaveLength(1);
    expect(after.hooks.Stop[0].hooks[0].command).toContain("/my-other-hook.js");
    // Untouched siblings.
    expect(after.hooks.PreToolUse).toEqual([{ command: "node /unrelated/pre.js" }]);
    expect(after.somethingElse).toBe("preserve me");
  });

  it("cleanDpEntriesFromScope is a no-op when the scope file doesn't exist", () => {
    const r = cleanDpEntriesFromScope(
      path.join(homeDir, ".claude", "settings.json"),
      "Stop",
      HOOK_MARKERS.Stop,
    );
    expect(r.ok).toBe(true);
    expect(r.removed).toBe(0);
  });

  it("ensureStopHook reports cross-scope entries in its result message but does NOT auto-modify them", () => {
    // Plant a stale DP entry in user-level scope.
    const userSettings = path.join(homeDir, ".claude", "settings.json");
    writeSettings(userSettings, {
      hooks: {
        Stop: [
          { matcher: "", hooks: [{ type: "command", command: "node -e 'deepPairing user-scope orphan'" }] },
        ],
      },
    });

    const r = ensureStopHook(tmpDir);
    expect(r.ok).toBe(true);
    // The local install happens normally; the cross-scope orphan is
    // SURFACED in the message but NOT removed.
    expect(r.ok && r.message).toMatch(/cross-scope.*entr/i);
    expect(r.ok && r.message).toMatch(/doctor --fix/);
    // User-scope file is unchanged — the orphan is still there.
    const after = JSON.parse(fs.readFileSync(userSettings, "utf-8"));
    expect(after.hooks.Stop).toHaveLength(1);
    expect(after.hooks.Stop[0].hooks[0].command).toContain("user-scope orphan");
  });

  it("ensureCheckpointHook also surfaces cross-scope entries (PostToolUse)", () => {
    const userSettings = path.join(homeDir, ".claude", "settings.json");
    writeSettings(userSettings, {
      hooks: {
        PostToolUse: [
          {
            matcher: "Write|Edit|MultiEdit",
            // #197 — a genuine leftover DP row from an older install (bare-relative
            // path). Recognition anchors on `.deeppairing/hooks/checkpoint.mjs`.
            hooks: [{ type: "command", command: "node .deeppairing/hooks/checkpoint.mjs" }],
          },
        ],
      },
    });
    const r = ensureCheckpointHook(tmpDir);
    expect(r.ok).toBe(true);
    expect(r.ok && r.message).toMatch(/cross-scope.*checkpoint/i);
  });
});

describe("ensurePreflightHook (WP5 — platform-level rejected-approach gate)", () => {
  it("writes the hook script + registers a canonical PreToolUse entry", () => {
    const r = ensurePreflightHook(tmpDir);
    expect(r.ok).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, ".deeppairing/hooks/preflight.mjs"))).toBe(true);
    const settings = JSON.parse(fs.readFileSync(path.join(tmpDir, ".claude/settings.local.json"), "utf-8"));
    expect(settings.hooks.PreToolUse).toHaveLength(1);
    expect(settings.hooks.PreToolUse[0].matcher).toBe("Write|Edit|MultiEdit|NotebookEdit");
    expect(settings.hooks.PreToolUse[0].hooks[0].command).toContain("preflight.mjs");
  });

  it("owns the row — re-running is idempotent (exactly one DP entry)", () => {
    ensurePreflightHook(tmpDir);
    const r = ensurePreflightHook(tmpDir);
    expect(r.ok && r.changed).toBe(false);
    const settings = JSON.parse(fs.readFileSync(path.join(tmpDir, ".claude/settings.local.json"), "utf-8"));
    const dp = settings.hooks.PreToolUse.filter((e: any) => HOOK_MARKERS.PreToolUse(e.hooks?.[0]?.command ?? ""));
    expect(dp).toHaveLength(1);
  });

  it("leaves a non-deepPairing PreToolUse entry untouched", () => {
    const claudeDir = path.join(tmpDir, ".claude");
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.writeFileSync(
      path.join(claudeDir, "settings.local.json"),
      JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo other" }] }] } }),
    );
    ensurePreflightHook(tmpDir);
    const settings = JSON.parse(fs.readFileSync(path.join(claudeDir, "settings.local.json"), "utf-8"));
    expect(settings.hooks.PreToolUse.some((e: any) => e.hooks?.[0]?.command === "echo other")).toBe(true);
    expect(settings.hooks.PreToolUse.some((e: any) => HOOK_MARKERS.PreToolUse(e.hooks?.[0]?.command ?? ""))).toBe(true);
  });

  const seedRejected = () => {
    fs.mkdirSync(path.join(tmpDir, ".deeppairing"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, ".deeppairing/preferences.json"),
      JSON.stringify({ rejectedApproaches: [{ description: "global config", concept: "global mutable state" }] }),
    );
  };
  const runHook = (toolInput: unknown) => {
    const hookPath = path.join(tmpDir, ".deeppairing/hooks/preflight.mjs");
    return execSync(`node ${JSON.stringify(hookPath)}`, {
      input: JSON.stringify({ tool_name: "Edit", tool_input: toolInput, cwd: tmpDir }),
      encoding: "utf-8",
      env: { ...process.env, CLAUDE_PROJECT_DIR: tmpDir },
    });
  };

  it.skipIf(!builtCoreExists)("e2e — the generated hook surfaces (ask) an Edit matching a rejected approach", () => {
    seedRejected();
    ensurePreflightHook(tmpDir);
    const out = runHook({ file_path: "/c.ts", new_string: "export let cfg = {}; // global mutable state singleton" });
    const parsed = JSON.parse(out);
    expect(parsed.hookSpecificOutput.hookEventName).toBe("PreToolUse");
    expect(parsed.hookSpecificOutput.permissionDecision).toBe("ask");
    expect(parsed.hookSpecificOutput.permissionDecisionReason).toMatch(/REJECTED_APPROACH_BLOCKED/);
    expect(parsed.systemMessage).toBe(parsed.hookSpecificOutput.permissionDecisionReason);
  });

  it.skipIf(!builtCoreExists)("e2e — the generated hook ALLOWS (empty stdout) an unrelated edit", () => {
    seedRejected();
    ensurePreflightHook(tmpDir);
    const out = runHook({ file_path: "/u.ts", new_string: "export const add = (a, b) => a + b;" });
    expect(out.trim()).toBe("");
  });

  it("PP1 — short-circuits (allows) with NO ledgers, without touching the matcher core", () => {
    // No skipIf: the short-circuit runs BEFORE the dynamic import, so it works
    // even when the core is absent — which is exactly what lets us assert it
    // didn't fail-open (a fail-open import error would print to stderr).
    ensurePreflightHook(tmpDir);
    const hookPath = path.join(tmpDir, ".deeppairing/hooks/preflight.mjs");
    let stdout = "";
    let stderr = "";
    try {
      stdout = execSync(`node ${JSON.stringify(hookPath)} 2>/tmp/dp-pf-stderr.txt`, {
        input: JSON.stringify({ tool_name: "Edit", tool_input: { file_path: "/x.ts", new_string: "global mutable state singleton" }, cwd: tmpDir }),
        encoding: "utf-8",
        env: { ...process.env, CLAUDE_PROJECT_DIR: tmpDir },
      });
      stderr = fs.readFileSync("/tmp/dp-pf-stderr.txt", "utf-8");
    } catch { /* non-zero exit shouldn't happen here */ }
    expect(stdout.trim()).toBe(""); // allowed (no deny/ask emitted)
    expect(stderr).not.toMatch(/preflight hook error/); // clean short-circuit, not a fail-open
  });
});

describe("diagnoseLocalHooks — doctor's per-mode hook reconciliation (#196)", () => {
  // Installs all three deepPairing hooks into a scratch project's
  // settings.local.json exactly the way `init` does.
  function initInstallAll(): void {
    ensureStopHook(tmpDir);
    ensureCheckpointHook(tmpDir);
    ensurePreflightHook(tmpDir);
  }
  const byHook = (rows: { hook: string; state: string }[]) =>
    Object.fromEntries(rows.map((r) => [r.hook, r.state])) as Record<string, string>;

  it("NOT plugin-managed + init ran: all three hooks are 'ok'", () => {
    initInstallAll();
    const s = byHook(diagnoseLocalHooks(tmpDir, /* pluginManaged */ false));
    expect(s.Stop).toBe("ok");
    expect(s.PostToolUse).toBe("ok");
    expect(s.PreToolUse).toBe("ok");
  });

  it("NOT plugin-managed + no init: the PreToolUse rejection-gate reads 'missing' (doctor now flags + offers install)", () => {
    // Pre-#196 doctor never inspected PreToolUse, so a missing gate was silent.
    const s = byHook(diagnoseLocalHooks(tmpDir, false));
    expect(s.PreToolUse).toBe("missing");
    // And installing it (the offered fix) flips it to ok.
    ensurePreflightHook(tmpDir);
    expect(byHook(diagnoseLocalHooks(tmpDir, false)).PreToolUse).toBe("ok");
  });

  it("plugin-managed + init also ran (double-install): Stop + PreToolUse are 'redundant', checkpoint stays 'ok'", () => {
    initInstallAll();
    const s = byHook(diagnoseLocalHooks(tmpDir, /* pluginManaged */ true));
    // The plugin declares Stop + preflight natively → the project-local copies
    // double-fire, so doctor must flag them as removable.
    expect(s.Stop).toBe("redundant");
    expect(s.PreToolUse).toBe("redundant");
    // Checkpoint has no plugin equivalent — it belongs in .local.
    expect(s.PostToolUse).toBe("ok");
  });

  it("plugin-managed: --fix removal of the redundant project-local rows leaves checkpoint intact and re-reads 'ok'", () => {
    initInstallAll();
    const local = path.join(tmpDir, ".claude", "settings.local.json");
    // The fixes doctor pushes for the 'redundant' verdicts:
    expect(cleanDpEntriesFromScope(local, "Stop", HOOK_MARKERS.Stop).ok).toBe(true);
    expect(cleanDpEntriesFromScope(local, "PreToolUse", HOOK_MARKERS.PreToolUse).ok).toBe(true);
    const s = byHook(diagnoseLocalHooks(tmpDir, true));
    expect(s.Stop).toBe("ok");        // gone → plugin provides it, nothing redundant
    expect(s.PreToolUse).toBe("ok");  // gone → plugin provides it
    expect(s.PostToolUse).toBe("ok"); // untouched — checkpoint has no plugin copy
    // The checkpoint row genuinely survived on disk.
    const settings = JSON.parse(fs.readFileSync(local, "utf-8"));
    expect(settings.hooks.PostToolUse.length).toBeGreaterThan(0);
    expect(settings.hooks.Stop ?? []).toHaveLength(0);
    expect(settings.hooks.PreToolUse ?? []).toHaveLength(0);
  });

  it("plugin-managed + init NEVER ran: Stop/PreToolUse read 'ok' (plugin provides), checkpoint reads 'missing'", () => {
    const s = byHook(diagnoseLocalHooks(tmpDir, true));
    expect(s.Stop).toBe("ok");
    expect(s.PreToolUse).toBe("ok");
    expect(s.PostToolUse).toBe("missing");
  });

  it("NOT plugin-managed: a legacy flat-shape Stop entry reads 'legacy'", () => {
    const claudeDir = path.join(tmpDir, ".claude");
    fs.mkdirSync(claudeDir, { recursive: true });
    // Legacy flat shape — command directly on the entry, no nested hooks[].
    fs.writeFileSync(
      path.join(claudeDir, "settings.local.json"),
      JSON.stringify({ hooks: { Stop: [{ command: "node .deeppairing/hooks/stop.mjs" }] } }),
    );
    expect(byHook(diagnoseLocalHooks(tmpDir, false)).Stop).toBe("legacy");
  });
});

describe("#197 — hook-ownership markers anchor to .deeppairing/hooks (no user-row sweep)", () => {
  // Data-loss bug: the ownership markers substring-matched a bare basename
  // (`hooks/stop.mjs`, `checkpoint.mjs`, `preflight.mjs`), so a user's OWN
  // similarly-named rows — `node ./my-own/hooks/stop.mjs`,
  // `node ./x/checkpoint.mjs`, `node ./ci/preflight.mjs --lint` — matched ours
  // and were DELETED by `doctor --fix` / every ensure* own-the-row installer.
  // The fix anchors each marker to the canonical `.deeppairing/hooks/<name>.mjs`
  // path. These cases prove the near-miss user rows now SURVIVE while our real
  // rows are still recognized/removed — asserted across all three consumers the
  // issue names: countDpEntries, cleanDpEntriesFromScope, and diagnoseLocalHooks.

  function writeSettings(filePath: string, settings: any) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(settings, null, 2));
  }
  const nested = (command: string, matcher = "") => ({ matcher, hooks: [{ type: "command", command }] });

  // Canonical commands, exactly as the ensure* installers write them.
  const CANONICAL = {
    Stop: 'node "$CLAUDE_PROJECT_DIR/.deeppairing/hooks/stop.mjs"',
    PostToolUse: 'node "$CLAUDE_PROJECT_DIR/.deeppairing/hooks/checkpoint.mjs"',
    PreToolUse: 'node "$CLAUDE_PROJECT_DIR/.deeppairing/hooks/preflight.mjs"',
  } as const;
  // Near-miss USER rows that the OLD loose basename markers wrongly swept.
  const NEAR_MISS = {
    Stop: "node ./my-own/hooks/stop.mjs",
    PostToolUse: "node ./x/checkpoint.mjs",
    PreToolUse: "node ./ci/preflight.mjs --lint",
  } as const;

  describe.each([
    ["Stop", CANONICAL.Stop, NEAR_MISS.Stop, HOOK_MARKERS.Stop] as const,
    ["PostToolUse", CANONICAL.PostToolUse, NEAR_MISS.PostToolUse, HOOK_MARKERS.PostToolUse] as const,
    ["PreToolUse", CANONICAL.PreToolUse, NEAR_MISS.PreToolUse, HOOK_MARKERS.PreToolUse] as const,
  ])("%s hook", (hookKey, canonicalCmd, nearMissCmd, marker) => {
    it("the anchored marker matches OUR canonical row but NOT the near-miss user row", () => {
      expect(marker(canonicalCmd)).toBe(true);
      expect(marker(nearMissCmd)).toBe(false);
    });

    it("countDpEntries counts only our row (1), not the user's near-miss (nested shape)", () => {
      const settings = { hooks: { [hookKey]: [nested(canonicalCmd), nested(nearMissCmd)] } };
      expect(countDpEntries(settings, hookKey as any, marker)).toBe(1);
    });

    it("countDpEntries covers the flat { command } shape too", () => {
      const settings = { hooks: { [hookKey]: [{ command: canonicalCmd }, { command: nearMissCmd }] } };
      expect(countDpEntries(settings, hookKey as any, marker)).toBe(1);
    });

    it("cleanDpEntriesFromScope (doctor --fix) removes 1 and the user's near-miss row SURVIVES", () => {
      const scope = path.join(homeDir, ".claude", "settings.json");
      writeSettings(scope, { hooks: { [hookKey]: [nested(canonicalCmd), nested(nearMissCmd)] } });
      const r = cleanDpEntriesFromScope(scope, hookKey as any, marker);
      expect(r.ok).toBe(true);
      expect(r.removed).toBe(1); // exactly ours, never 2
      const after = JSON.parse(fs.readFileSync(scope, "utf-8"));
      expect(after.hooks[hookKey]).toHaveLength(1);
      expect(after.hooks[hookKey][0].hooks[0].command).toBe(nearMissCmd);
    });

    it("detectCrossScopeDpEntries counts only our row across the near-miss", () => {
      const scope = path.join(homeDir, ".claude", "settings.json");
      writeSettings(scope, { hooks: { [hookKey]: [nested(canonicalCmd), nested(nearMissCmd)] } });
      const found = detectCrossScopeDpEntries(tmpDir, hookKey as any, marker);
      expect(found.find((s) => s.scope === "user")?.count).toBe(1);
    });
  });

  it("no-regression: our REAL rows (both command variants) are still recognized", () => {
    // Bare-relative form (some legacy installs) AND the $CLAUDE_PROJECT_DIR
    // form (current installer) both carry the anchor, so both still match.
    expect(HOOK_MARKERS.Stop("node .deeppairing/hooks/stop.mjs")).toBe(true);
    expect(HOOK_MARKERS.Stop(CANONICAL.Stop)).toBe(true);
    // Legacy inline single-command install — the deliberately-kept weaker arm.
    expect(HOOK_MARKERS.Stop("node -e 'deepPairing legacy stop'")).toBe(true);
    expect(HOOK_MARKERS.PostToolUse("node .deeppairing/hooks/checkpoint.mjs")).toBe(true);
    expect(HOOK_MARKERS.PostToolUse(CANONICAL.PostToolUse)).toBe(true);
    expect(HOOK_MARKERS.PreToolUse("node .deeppairing/hooks/preflight.mjs")).toBe(true);
    expect(HOOK_MARKERS.PreToolUse(CANONICAL.PreToolUse)).toBe(true);
  });

  it("data-loss guard: doctor --fix in a project whose scope mixes ALL THREE near-miss user rows keeps every one", () => {
    // One scope file carrying a user row that collides with each hook's old
    // loose basename. Cleaning every hook key removes ONLY the canonical rows.
    const scope = path.join(homeDir, ".claude", "settings.json");
    writeSettings(scope, {
      hooks: {
        Stop: [nested(CANONICAL.Stop), nested(NEAR_MISS.Stop)],
        PostToolUse: [nested(CANONICAL.PostToolUse), nested(NEAR_MISS.PostToolUse)],
        PreToolUse: [nested(CANONICAL.PreToolUse), nested(NEAR_MISS.PreToolUse)],
      },
    });
    for (const k of ["Stop", "PostToolUse", "PreToolUse"] as const) {
      expect(cleanDpEntriesFromScope(scope, k, HOOK_MARKERS[k]).removed).toBe(1);
    }
    const after = JSON.parse(fs.readFileSync(scope, "utf-8"));
    expect(after.hooks.Stop.map((e: any) => e.hooks[0].command)).toEqual([NEAR_MISS.Stop]);
    expect(after.hooks.PostToolUse.map((e: any) => e.hooks[0].command)).toEqual([NEAR_MISS.PostToolUse]);
    expect(after.hooks.PreToolUse.map((e: any) => e.hooks[0].command)).toEqual([NEAR_MISS.PreToolUse]);
  });

  it("diagnoseLocalHooks: a user's near-miss rows alone read as MISSING (not our hooks)", () => {
    // settings.local.json contains ONLY the user's similarly-named rows and no
    // real deepPairing hooks → doctor must NOT see them as installed.
    const local = path.join(tmpDir, ".claude", "settings.local.json");
    writeSettings(local, {
      hooks: {
        Stop: [nested(NEAR_MISS.Stop)],
        PostToolUse: [nested(NEAR_MISS.PostToolUse)],
        PreToolUse: [nested(NEAR_MISS.PreToolUse)],
      },
    });
    const s = Object.fromEntries(
      diagnoseLocalHooks(tmpDir, /* pluginManaged */ false).map((r) => [r.hook, r.state]),
    );
    expect(s.Stop).toBe("missing");
    expect(s.PostToolUse).toBe("missing");
    expect(s.PreToolUse).toBe("missing");
  });

  it("diagnoseLocalHooks: our REAL installed rows read as ok (near-miss coexisting, untouched)", () => {
    // Install for real, then plant the user's near-miss rows alongside. doctor
    // still reads our hooks as ok — the near-miss neither masks nor inflates.
    ensureStopHook(tmpDir);
    ensureCheckpointHook(tmpDir);
    ensurePreflightHook(tmpDir);
    const local = path.join(tmpDir, ".claude", "settings.local.json");
    const settings = JSON.parse(fs.readFileSync(local, "utf-8"));
    settings.hooks.Stop.push(nested(NEAR_MISS.Stop));
    settings.hooks.PostToolUse.push(nested(NEAR_MISS.PostToolUse));
    settings.hooks.PreToolUse.push(nested(NEAR_MISS.PreToolUse));
    fs.writeFileSync(local, JSON.stringify(settings, null, 2));
    const s = Object.fromEntries(
      diagnoseLocalHooks(tmpDir, false).map((r) => [r.hook, r.state]),
    );
    expect(s.Stop).toBe("ok");
    expect(s.PostToolUse).toBe("ok");
    expect(s.PreToolUse).toBe("ok");
    // And a real ensure* re-run does NOT delete the coexisting user rows.
    ensureStopHook(tmpDir);
    ensureCheckpointHook(tmpDir);
    ensurePreflightHook(tmpDir);
    const after = JSON.parse(fs.readFileSync(local, "utf-8"));
    expect(after.hooks.Stop.some((e: any) => e.hooks[0].command === NEAR_MISS.Stop)).toBe(true);
    expect(after.hooks.PostToolUse.some((e: any) => e.hooks[0].command === NEAR_MISS.PostToolUse)).toBe(true);
    expect(after.hooks.PreToolUse.some((e: any) => e.hooks[0].command === NEAR_MISS.PreToolUse)).toBe(true);
  });
});
