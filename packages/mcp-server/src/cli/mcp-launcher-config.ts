import fs from "node:fs";
import { errorMessage } from "@deeppairing/shared";
import { migrateLegacyMcpServerConfig, PACKAGE_NAME } from "../cli-invocation.js";
import { writeStringAtomic } from "../store/atomic-write.js";

type McpConfig = { mcpServers?: { deeppairing?: unknown } };

export function writeMcpConfigAtomic(file: string, content: string): void {
  // Replace the linked config target rather than replacing its symlink.
  const target = fs.realpathSync(file);
  writeStringAtomic(target, content, { mode: fs.statSync(target).mode & 0o777 });
}

const executable = (command: string) => command.split(/[\\/]/).at(-1)?.toLowerCase() ?? "";
const npxName = /^npx(?:\.cmd|\.exe)?$/;
const legacyName = /^mcp-server(?:\.cmd|\.exe)?$/;

export function classifyMcpLauncher(value: unknown): "exact" | "legacy" | null {
  if (migrateLegacyMcpServerConfig(value)) return "exact";
  if (!value || typeof value !== "object" || !("command" in value) || typeof value.command !== "string") return null;
  const { command } = value;
  const args = "args" in value && Array.isArray(value.args)
    ? value.args.filter((arg): arg is string => typeof arg === "string")
    : [];
  if (legacyName.test(executable(command))) return "legacy";

  const words = [command, ...args].join(" ").split(/\s+/).map((word) => word.replace(/^["']|["']$/g, ""));
  const shell = /^cmd(?:\.exe)?$/i.test(executable(command)) || /^cmd(?:\.exe)?$/i.test(executable(words[0] ?? ""));
  const wrapped = shell && words.some((word) => word.toLowerCase() === "/c");
  if (wrapped && words.some((word) => legacyName.test(executable(word)))) return "legacy";
  const usesNpx = npxName.test(executable(command)) || (wrapped && words.some((word) => npxName.test(executable(word))));
  if (usesNpx && !words.includes("deeppairing-server") && !words.includes("deeppairing") &&
      words.some((word) => word === PACKAGE_NAME || word === PACKAGE_NAME + "@latest")) return "legacy";
  return null;
}

function readMcpConfig(file: string): McpConfig | null {
  return JSON.parse(fs.readFileSync(file, "utf8")) as McpConfig | null;
}

export function inspectMcpLauncher(file: string): "exact" | "legacy" | null {
  try {
    return classifyMcpLauncher(readMcpConfig(file)?.mcpServers?.deeppairing);
  } catch {
    return null;
  }
}

export function repairMcpLauncher(file: string): { ok: boolean; message: string } {
  try {
    // Re-read after confirmation so newly edited commands are never replaced.
    const config = readMcpConfig(file);
    const servers = config?.mcpServers;
    const migrated = migrateLegacyMcpServerConfig(servers?.deeppairing);
    if (!servers || !migrated) return { ok: true, message: "The exact legacy launcher is no longer present." };
    servers.deeppairing = migrated;
    writeMcpConfigAtomic(file, JSON.stringify(config, null, 2) + "\n");
    return { ok: true, message: "Updated the launcher." };
  } catch (error) {
    return { ok: false, message: errorMessage(error) };
  }
}
