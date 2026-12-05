import { useConnectionStore } from "../stores/connection";

export function isStandaloneSessionId(sessionId: string | null | undefined): boolean {
  return typeof sessionId === "string" && sessionId.startsWith("review_");
}

/**
 * Returns true when the companion is currently viewing a standalone review
 * session (identified by the `review_` prefix, an active standalone
 * `reviewState`, or a standalone `reviewEnded` receipt).
 */
export function useIsStandaloneSession(): boolean {
  return useConnectionStore((s) =>
    Boolean(
      s.sessionId &&
        (isStandaloneSessionId(s.sessionId) ||
          s.activeSessions.some((a) => a.sessionId === s.sessionId && a.reviewState !== undefined) ||
          s.reviewEnded),
    ),
  );
}
