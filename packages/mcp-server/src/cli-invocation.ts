/**
 * L1 (#218) — render deepPairing CLI invocations that are TRUE for the layout
 * the code is actually running in.
 *
 * The old code hardcoded the repo-relative `node packages/mcp-server/dist/cli/init.js`
 * everywhere. That path only means anything inside a source checkout run from
 * the repo root — for someone who `npm install`ed / `npx`ed the published
 * package it's noise. Worse, `getMcpServerConfig`'s "am I local dev?" probe was
 * `fs.existsSync(../standalone.js)`, which is ALWAYS true in a published package
 * (dist/standalone.js sits beside dist/cli/init.js), so init baked an absolute
 * path into the transient npx cache and silently broke once npm GC'd it.
 *
 * The honest signal is whether THIS module resolves through a `node_modules`
 * path segment: installed package → yes; genuine source checkout → no.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SERVER_VERSION } from "./version.js";

const __thisFile = fileURLToPath(import.meta.url);
const __thisDir = path.dirname(__thisFile);

/** The published npm package name — the identity `npx` / `npm install` use. */
export const PACKAGE_NAME = "@deeppairing/mcp-server";

/**
 * True when running from an INSTALLED npm package (some ancestor directory is
 * `node_modules`) rather than a source checkout. Split on both separators so a
 * Windows path (`...\node_modules\...`) is detected too. `modulePath` defaults
 * to this module's own resolved location and is injectable for testing.
 */
export function isInstalledPackage(modulePath: string = __thisFile): boolean {
  return modulePath.split(/[\\/]/).includes("node_modules");
}

/**
 * Locate the compiled CLI entry (`dist/cli/init.js`) by absolute path so a
 * source-checkout remediation string works from any cwd (not just the repo
 * root). Returns null when the compiled file can't be found — e.g. running the
 * TypeScript source directly via tsx, where only `init.ts` exists.
 */
function resolveCompiledCliPath(): string | null {
  const candidates = [
    path.join(__thisDir, "cli", "init.js"), // dist/ → dist/cli/init.js
    path.join(__thisDir, "..", "cli", "init.js"),
  ];
  return candidates.find((p) => fs.existsSync(p)) ?? null;
}

/**
 * Render the correct way to invoke the deepPairing CLI for the current layout.
 *
 *  - INSTALLED package → `npx -y -p @deeppairing/mcp-server deeppairing <sub>`
 *    (or `@deeppairing/mcp-server@<version>` when pinned).
 *    The `-p` names the package, and `deeppairing` explicitly selects its CLI
 *    from the several bins the package ships.
 *  - SOURCE checkout → `node "<abs>/dist/cli/init.js" <sub>` (resolved absolute
 *    path, works from any cwd), falling back to the repo-relative canonical
 *    path when the compiled CLI can't be located (TS-source dev via tsx).
 */
export function cliInvocation(
  subcommand = "",
  options?: { pinVersion?: boolean; version?: string },
): string {
  // The bundled doctor has no dist CLI or npm install. Prefer its shipped
  // entry even when a marketplace cache happens to contain node_modules.
  if (subcommand === "doctor" || subcommand.startsWith("doctor ")) {
    const doctorEntry = path.join(__thisDir, "doctor.mjs");
    if (fs.existsSync(doctorEntry)) {
      return `node "${doctorEntry}"${subcommand.slice("doctor".length)}`;
    }
  }
  return formatCliInvocation({
    installed: isInstalledPackage(),
    cliPath: resolveCompiledCliPath(),
    subcommand,
    version: options?.pinVersion ? (options.version ?? SERVER_VERSION) : null,
  });
}

/**
 * Pure renderer for {@link cliInvocation} — exported so both layouts are
 * unit-testable without a real install tree. `installed` picks the npx form
 * (optionally pinned via `version`); otherwise `cliPath` (when resolvable)
 * yields the absolute node-path form, falling back to the repo-relative
 * canonical path.
 */
export function formatCliInvocation(args: {
  installed: boolean;
  cliPath: string | null;
  subcommand?: string;
  /** Pin the installed npm package spec (`@deeppairing/mcp-server@<version>`).
   *  Omit or pass null to track npm `latest`. Ignored for source checkouts. */
  version?: string | null;
}): string {
  const suffix = args.subcommand ? ` ${args.subcommand}` : "";
  if (args.installed) {
    const pkg = args.version ? `${PACKAGE_NAME}@${args.version}` : PACKAGE_NAME;
    return `npx -y -p ${pkg} deeppairing${suffix}`;
  }
  if (args.cliPath) return `node "${args.cliPath}"${suffix}`;
  return `node packages/mcp-server/dist/cli/init.js${suffix}`;
}

/**
 * The `.mcp.json` server config `init` writes — pure over the module directory
 * so both layouts are unit-testable.
 *
 *  - INSTALLED → `npx -y -p @deeppairing/mcp-server deeppairing-server`.
 *    Select the stdio launcher explicitly. The package ships distinct CLI,
 *    daemon and server bins. `-y` skips the install confirmation.
 *  - SOURCE → `node <abs>/dist/standalone.js` so a dev checkout runs its own
 *    build, not a cache-GC-able npx download.
 *
 * @param moduleDir directory of the running CLI module (init.js's dir).
 */
export function mcpServerConfigFor(moduleDir: string): { command: string; args: string[] } {
  if (isInstalledPackage(moduleDir)) {
    return installedMcpServerConfig();
  }
  const absolutePath = path.resolve(moduleDir, "..", "standalone.js");
  return { command: "node", args: [absolutePath] };
}

export function installedMcpServerConfig(): { command: string; args: string[] } {
  return { command: "npx", args: ["-y", "-p", PACKAGE_NAME, "deeppairing-server"] };
}

/** Upgrade the exact unpinned launcher emitted by older versions of init. */
export function migrateLegacyMcpServerConfig(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const entry = value as Record<string, unknown>;
  const { command, args } = entry;
  if (command !== "npx" || !Array.isArray(args) || args.length !== 2 ||
      args[0] !== "-y" || args[1] !== PACKAGE_NAME) return null;
  return { ...entry, ...installedMcpServerConfig() };
}
