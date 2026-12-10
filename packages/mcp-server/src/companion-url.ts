import type { ToolResult } from "./mcp/tools/types.js";

/**
 * #838 slice 1 — canonical companion URL for a daemon port + optional session.
 * Matches `connectStandaloneSession` (`http://localhost:<port>/?session=<id>`).
 */
export function buildCompanionUrl(port: number, sessionId?: string): string {
  const url = new URL(`http://localhost:${port}/`);
  if (sessionId) url.searchParams.set("session", sessionId);
  return url.href;
}

/**
 * #838 slice 1 — attach `?artifact=<artifactId>` onto an existing companion URL
 * while preserving any `?session=<id>` (or other) query params already set.
 */
export function buildArtifactUrl(companionUrl: string, artifactId: string): string {
  const url = new URL(companionUrl);
  url.searchParams.set("artifact", artifactId);
  return url.href;
}

/**
 * #838 slice 1 — attach `companionUrl` and `artifactUrl` beside `artifactId`
 * in a non-error MCP `present_*` tool's `structuredContent`.
 */
export function withPresentUrls(
  result: ToolResult,
  port: number,
  sessionId: string | undefined,
  artifactId: string,
): ToolResult {
  if (result.isError || !Number.isFinite(port) || port <= 0 || !artifactId) {
    return result;
  }
  const companionUrl = buildCompanionUrl(port, sessionId);
  const artifactUrl = buildArtifactUrl(companionUrl, artifactId);
  return {
    ...result,
    structuredContent: {
      ...(result.structuredContent ?? {}),
      artifactId,
      companionUrl,
      artifactUrl,
    },
  };
}
