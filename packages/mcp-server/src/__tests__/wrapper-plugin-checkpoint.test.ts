/** #813 — exercise wrapper startup without sockets, child processes or MCP stdio.
 * The daemon boundary always returns the same neutral, already-running daemon;
 * checkpoint setup and settings writes are real. Packaged adoption is covered
 * separately by plugin-bundle-boot.test.ts in shipped CI.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const state = vi.hoisted(() => ({
  root: "", workspace: undefined as string | undefined,
  register: vi.fn(), start: vi.fn(), ensureDaemon: vi.fn(), clientArgs: [] as unknown[],
}));
vi.mock("../project-root.js", () => ({ resolveProjectRoot: () => ({
  projectRoot: state.root, source: "cwd",
  worktree: state.workspace ? { workspaceRoot: state.workspace } : null,
}) }));
vi.mock("../daemon/lifecycle.js", () => ({ ensureDaemon: state.ensureDaemon }));
vi.mock("../daemon/client.js", () => ({ DaemonClient: class {
  constructor(...args: unknown[]) { state.clientArgs = args; }
  register = state.register;
} }));
vi.mock("../store/project-registry.js", () => ({ upsertProject: vi.fn() }));
vi.mock("../daemon/wrapper-shutdown.js", () => ({ installWrapperShutdown: vi.fn() }));
vi.mock("../mcp/server.js", () => ({ createMcpServer: () => ({ start: state.start }) }));

let sandbox: string;
beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "dp-wrapper-checkpoint-"));
  state.root = path.join(sandbox, "project");
  fs.mkdirSync(state.root);
  state.workspace = undefined;
  state.ensureDaemon.mockResolvedValue({ port: 12345, authToken: "test-auth" });
  state.register.mockReset().mockResolvedValue(undefined);
  state.start.mockReset().mockResolvedValue(undefined);
  vi.stubEnv("CLAUDE_PLUGIN_ROOT", "");
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(sandbox, { recursive: true, force: true });
});

async function runWrapper() {
  vi.resetModules();
  state.start.mockClear();
  await import("../standalone.js");
  await vi.waitFor(() => expect(state.start).toHaveBeenCalledOnce());
}

describe("plugin wrapper checkpoint adoption (#813)", () => {
  it("leaves a neutral wrapper untouched, then adopts the same daemon with checkpoint only, idempotently", async () => {
    await runWrapper();
    expect(fs.existsSync(path.join(state.root, ".claude"))).toBe(false);
    expect(fs.existsSync(path.join(state.root, ".deeppairing/hooks"))).toBe(false);

    const unrelated = { matcher: "Read", hooks: [{ type: "command", command: "node user-hook.mjs" }] };
    const native = { hooks: [{ type: "command", command: "node plugin-native-stop.mjs" }] };
    const settingsPath = path.join(state.root, ".claude/settings.local.json");
    fs.mkdirSync(path.dirname(settingsPath));
    fs.writeFileSync(settingsPath, JSON.stringify({ permissions: { allow: ["Read"] }, hooks: {
      PostToolUse: [unrelated], Stop: [native],
    } }));
    vi.stubEnv("CLAUDE_PLUGIN_ROOT", path.join(sandbox, "plugin"));
    let checkpointAtRegistration: boolean | undefined;
    let checkpointAtMcpStart: boolean | undefined;
    state.register.mockImplementation(async () => {
      // No mutation until authenticated registration completes.
      checkpointAtRegistration = fs.existsSync(path.join(state.root, ".deeppairing/hooks/checkpoint.mjs"));
    });
    state.start.mockImplementation(async () => {
      checkpointAtMcpStart = fs.existsSync(path.join(state.root, ".deeppairing/hooks/checkpoint.mjs"));
    });
    await runWrapper();
    expect(state.clientArgs).toContain("test-auth");
    expect(checkpointAtRegistration).toBe(false);
    expect(checkpointAtMcpStart).toBe(true);
    state.register.mockResolvedValue(undefined);
    const first = fs.readFileSync(settingsPath, "utf8");
    const settings = JSON.parse(first);
    expect(settings.permissions).toEqual({ allow: ["Read"] });
    expect(settings.hooks).toEqual({
      Stop: [native], PostToolUse: [unrelated, {
        matcher: "Write|Edit|MultiEdit",
        hooks: [{ type: "command", command: 'node "$CLAUDE_PROJECT_DIR/.deeppairing/hooks/checkpoint.mjs"' }],
      }],
    });
    expect(fs.readdirSync(path.join(state.root, ".deeppairing/hooks"))).toEqual(["checkpoint.mjs"]);
    await runWrapper();
    expect(fs.readFileSync(settingsPath, "utf8")).toBe(first);
    expect(state.ensureDaemon).toHaveBeenCalledTimes(3);
    expect(state.ensureDaemon.mock.calls.every(([root]) => root === state.root)).toBe(true);
  });

  it("installs in the linked workspace rather than the daemon's main checkout", async () => {
    state.workspace = path.join(sandbox, "worktree");
    fs.mkdirSync(state.workspace);
    vi.stubEnv("CLAUDE_PLUGIN_ROOT", path.join(sandbox, "plugin"));
    await runWrapper();
    expect(fs.existsSync(path.join(state.workspace, ".claude/settings.local.json"))).toBe(true);
    expect(fs.existsSync(path.join(state.root, ".claude"))).toBe(false);
  });

  it("does not install hooks or start MCP when authenticated registration fails", async () => {
    vi.stubEnv("CLAUDE_PLUGIN_ROOT", path.join(sandbox, "plugin"));
    state.register.mockRejectedValue(new Error("registration denied"));
    const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    await import("../standalone.js");
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
    expect(state.start).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(state.root, ".claude"))).toBe(false);
    expect(fs.existsSync(path.join(state.root, ".deeppairing/hooks"))).toBe(false);
  });

  it("logs malformed settings as non-fatal and still starts MCP without overwriting them", async () => {
    vi.stubEnv("CLAUDE_PLUGIN_ROOT", path.join(sandbox, "plugin"));
    const settingsPath = path.join(state.root, ".claude/settings.local.json");
    fs.mkdirSync(path.dirname(settingsPath));
    fs.writeFileSync(settingsPath, "{broken");
    await runWrapper();
    expect(fs.readFileSync(settingsPath, "utf8")).toBe("{broken");
    expect(fs.readFileSync(path.join(state.root, ".deeppairing/server.log"), "utf8"))
      .toContain("Checkpoint hook warning (non-fatal):");
  });
});
