/**
 * Project-wide liveness for UI such as the resume questions banner and
 * Next Up. This answers whether any session has a live agent.
 *
 * An exited wrapper is marked `live:false`; a session with `live` undefined is
 * an older daemon and treated as live (no false alarms on mixed versions);
 * an empty session list is also "no agent".
 */
export function noAgentLive(activeSessions: Array<{ live?: boolean }>): boolean {
  return !activeSessions.some((s) => s.live !== false);
}
