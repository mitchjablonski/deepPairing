/**
 * Startup banner printed to stderr when the deepPairing MCP stdio wrapper connects.
 * Plugin-mode installs have no `deeppairing` binary on PATH, so they point to
 * the MCP tool and `.deeppairing/daemon.json` instead of `deeppairing url --open`.
 */
export function formatStartupBanner(args: {
  port: number;
  sessionId: string;
  pluginManaged: boolean;
}): string {
  const findHint = args.pluginManaged
    ? "Ask Claude for the companion URL (`get_companion_url`), or check `.deeppairing/daemon.json` anytime to find it."
    : "Run `deeppairing url --open` (or `deeppairing port`) anytime to find or open it.";
  return (
    `\n  deepPairing is running.\n` +
    `  Companion UI: http://localhost:${args.port}\n` +
    `  ${findHint}\n` +
    `  Session: ${args.sessionId}\n\n`
  );
}
