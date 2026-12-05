/**
 * #808 — `deeppairing open` in an empty non-Claude project must not create
 * `.claude/` or install Claude Code hook scripts. Spawns the built CLI against a
 * disposable temp directory (depends on built `dist/`, matching demo-cli-exit).
 */
import { afterEach, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dir = path.dirname(fileURLToPath(import.meta.url));
const distCli = path.resolve(__dir, "../../dist/cli/init.js");
const distDaemon = path.resolve(__dir, "../../dist/daemon/index.js");

const cleanupDirs: string[] = [];

afterEach(() => {
  for (const dir of cleanupDirs) {
    try {
      const info = JSON.parse(fs.readFileSync(path.join(dir, ".deeppairing", "daemon.json"), "utf-8")) as { pid?: unknown };
      if (typeof info.pid === "number") {
        try {
          process.kill(info.pid, "SIGKILL");
        } catch {
          /* already gone */
        }
      }
    } catch {
      /* no daemon.json */
    }
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
  cleanupDirs.length = 0;
});

function runOpen(projectRoot: string, homeDir: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: homeDir,
      USERPROFILE: homeDir,
      DEEPPAIRING_NO_OPEN: "1",
      DEEPPAIRING_PROJECT_ROOT: projectRoot,
    };
    delete env.CLAUDE_PLUGIN_ROOT;
    delete env.DEEPPAIRING_STANDALONE;

    const child = spawn(process.execPath, [distCli, "open"], {
      cwd: projectRoot,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    const killer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch { /* gone */ }
    }, 30_000);
    child.on("exit", (code) => {
      clearTimeout(killer);
      resolve({ code, stdout, stderr });
    });
  });
}

describe("#808 — standalone open leaves no .claude/ in non-Claude projects", () => {
  it.skipIf(!fs.existsSync(distDaemon) || !fs.existsSync(distCli))(
    "spawns a standalone daemon without creating .claude/ or .deeppairing/hooks/",
    async () => {
      const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dp-open-no-claude-"));
      const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "dp-open-home-"));
      cleanupDirs.push(projectRoot, homeDir);

      const res = await runOpen(projectRoot, homeDir);
      expect(res.code, `stderr: ${res.stderr}`).toBe(0);
      const parsed = JSON.parse(res.stdout) as { sessionId?: string; companionUrl?: string };
      expect(parsed.sessionId).toMatch(/^review_/);
      expect(parsed.companionUrl).toMatch(/^http:\/\/localhost:\d+\/\?session=review_/);

      expect(fs.existsSync(path.join(projectRoot, ".deeppairing", "daemon.json"))).toBe(true);
      expect(fs.existsSync(path.join(projectRoot, ".claude"))).toBe(false);
      expect(fs.existsSync(path.join(projectRoot, ".deeppairing", "hooks"))).toBe(false);
    },
  );
});
