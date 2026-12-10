import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { classifyMcpLauncher, inspectMcpLauncher, repairMcpLauncher } from "../mcp-launcher-config.js";

const oldArgs = ["-y", "@deeppairing/mcp-server"];
const dirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("MCP launcher transition diagnostics", () => {
  it("offers repair only for the exact old generated command", () => {
    expect(classifyMcpLauncher({ command: "npx", args: oldArgs })).toBe("exact");
  });

  it.each([
    { command: "npx.cmd", args: oldArgs },
    { command: "npx", args: ["--yes", oldArgs[1]] },
    { command: "npx", args: ["-y", oldArgs[1] + "@latest"] },
    { command: "cmd.exe", args: ["/c", "npx -y @deeppairing/mcp-server"] },
    { command: "cmd /c npx -y @deeppairing/mcp-server" },
    { command: "mcp-server" },
  ])("reports a legacy variant without offering repair (%j)", (entry) => {
    expect(classifyMcpLauncher(entry)).toBe("legacy");
  });

  it.each([
    { command: "npx", args: ["-y", oldArgs[1] + "@0.1.83"] },
    { command: "node", args: ["/existing/dist/standalone.js"] },
    { command: "npx", args: ["-y", "-p", oldArgs[1], "deeppairing-server"] },
    { command: "npx", args: ["-y", "-p", oldArgs[1], "deeppairing", "guide"] },
  ])("leaves working launcher choices alone (%j)", (entry) => {
    expect(classifyMcpLauncher(entry)).toBeNull();
  });
});

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dp-mcp-launcher-"));
  dirs.push(dir);
  const file = path.join(dir, ".mcp.json");
  const original = { mcpServers: {
    deeppairing: { command: "npx", args: oldArgs, env: { WORKER: "review" } },
    other: { command: "custom" },
  } };
  fs.writeFileSync(file, JSON.stringify(original), { mode: 0o600 });
  return { file, original };
}

it("re-reads the config and keeps a near-miss edited after inspection", () => {
  const { file, original } = fixture();
  expect(inspectMcpLauncher(file)).toBe("exact");
  original.mcpServers.deeppairing.command = "npx.cmd";
  const updated = JSON.stringify(original);
  fs.writeFileSync(file, updated);
  expect(repairMcpLauncher(file).ok).toBe(true);
  expect(fs.readFileSync(file, "utf8")).toBe(updated);
});

it("reports an atomic rename failure and retains the original config", () => {
  const { file, original } = fixture();
  vi.spyOn(fs, "renameSync").mockImplementation(() => { throw new Error("rename refused"); });
  expect(repairMcpLauncher(file)).toEqual({ ok: false, message: "rename refused" });
  expect(fs.readFileSync(file, "utf8")).toBe(JSON.stringify(original));
});
