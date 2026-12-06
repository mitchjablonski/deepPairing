/**
 * Pure standalone-session predicates with no store import, so the connection
 * store itself can branch on them without an import cycle.
 */
export function isStandaloneSessionId(sessionId: string | null | undefined): boolean {
  return typeof sessionId === "string" && sessionId.startsWith("review_");
}

export interface StandaloneStateSlice {
  sessionId: string | null;
  activeSessions: ReadonlyArray<{ sessionId: string; reviewState?: unknown }>;
  reviewEnded?: unknown;
}

/**
 * True when the companion is viewing a standalone review session (identified
 * by the `review_` prefix, an active standalone `reviewState`, or a standalone
 * `reviewEnded` receipt).
 */
export function isStandaloneState(s: StandaloneStateSlice): boolean {
  return Boolean(
    s.sessionId &&
      (isStandaloneSessionId(s.sessionId) ||
        s.activeSessions.some((a) => a.sessionId === s.sessionId && a.reviewState !== undefined) ||
        s.reviewEnded),
  );
}
