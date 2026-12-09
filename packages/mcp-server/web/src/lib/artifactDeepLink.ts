export interface ArtifactDeepLinkQuery {
  sessionId: string | null;
  artifactId: string | null;
}

export interface DeepLinkArtifactCandidate {
  id: string;
  sessionId: string;
  status: string;
  createdAt?: string;
}

export interface ResolveArtifactDeepLinkInput {
  requestedSessionId: string | null;
  requestedArtifactId: string | null;
  hydrated: boolean;
  currentSessionId: string | null;
  replayActive: boolean;
  replaySessionId: string | null;
  replayFailed: boolean;
  artifacts: readonly DeepLinkArtifactCandidate[];
}

export interface ResolveInitialSessionFilterInput {
  requestedSessionId: string | null;
  hydrated: boolean;
  currentSessionId: string | null;
  replayActive: boolean;
  replaySessionId: string | null;
  artifacts: readonly DeepLinkArtifactCandidate[];
  currentAgentFilter?: string;
}

export type ArtifactDeepLinkOutcome =
  | { action: "none" }
  | { action: "wait" }
  | { action: "open"; artifactId: string; replayCursor?: string }
  | { action: "fallback"; reason: "not_found" | "closed"; title: string; body: string };

export type InitialSessionFilterOutcome =
  | { action: "wait" }
  | { action: "keep" }
  | { action: "select"; sessionId: string };

/** Decide when a session-bound deep link should pre-select that session's sidebar filter. */
export function resolveInitialSessionFilter(input: ResolveInitialSessionFilterInput): InitialSessionFilterOutcome {
  const {
    requestedSessionId,
    hydrated,
    currentSessionId,
    replayActive,
    replaySessionId,
    artifacts,
    currentAgentFilter = "all",
  } = input;
  if (!requestedSessionId || currentAgentFilter !== "all") return { action: "keep" };
  if (replayActive) {
    if (replaySessionId !== requestedSessionId) return { action: "wait" };
  } else if (!hydrated || currentSessionId !== requestedSessionId) {
    return { action: "wait" };
  }
  // Exact requested session is authoritative now. Consume the one-shot latch
  // either way so an empty visit keeps All and later arrivals never hijack
  // a reader's filter choice (#457 D6 + #841 P2).
  if (!artifacts.some((artifact) => artifact.sessionId === requestedSessionId)) {
    return { action: "keep" };
  }
  return { action: "select", sessionId: requestedSessionId };
}

/**
 * Mirrors `@deeppairing/shared`'s `CLOSED_ARTIFACT_STATUSES` without pulling
 * Zod / `@deeppairing/shared` runtime into the entry chunk (pinned by parity test).
 */
export const CLOSED_DEEP_LINK_STATUSES: ReadonlySet<string> = new Set([
  "superseded",
  "retracted",
  "rejected",
  "obsolete",
  "approved",
]);

export function isClosedDeepLinkStatus(status: string | undefined): boolean {
  return status !== undefined && CLOSED_DEEP_LINK_STATUSES.has(status);
}

/** Parse `?session=` and `?artifact=` from `window.location.search`. */
export function parseArtifactDeepLink(search: string): ArtifactDeepLinkQuery {
  const params = new URLSearchParams(search);
  const rawSession = params.get("session")?.trim();
  const rawArtifact = params.get("artifact")?.trim();
  return {
    sessionId: rawSession ? rawSession : null,
    artifactId: rawArtifact ? rawArtifact : null,
  };
}

/**
 * #838 slice 1 — decide when an `?artifact=<id>` deep link can select its
 * target or fall back to the session view with a toast. When `?session=` is
 * present, waits until that exact session (live or replay) has hydrated so an
 * earlier default/other session's frame never satisfies or fails the lookup.
 */
export function resolveArtifactDeepLink(input: ResolveArtifactDeepLinkInput): ArtifactDeepLinkOutcome {
  const {
    requestedSessionId,
    requestedArtifactId,
    hydrated,
    currentSessionId,
    replayActive,
    replaySessionId,
    replayFailed,
    artifacts,
  } = input;

  if (!requestedArtifactId) return { action: "none" };

  if (requestedSessionId !== null) {
    if (replayFailed) {
      return {
        action: "fallback",
        reason: "not_found",
        title: "Artifact not found in this session",
        body: "Showing the session view instead.",
      };
    }
    if (replayActive) {
      if (replaySessionId !== requestedSessionId) return { action: "wait" };
    } else if (!hydrated || currentSessionId !== requestedSessionId) {
      return { action: "wait" };
    }
  } else if (!hydrated) {
    return { action: "wait" };
  }

  const effectiveSessionId =
    requestedSessionId ?? (replayActive ? replaySessionId : currentSessionId);
  const target = artifacts.find(
    (artifact) =>
      artifact.id === requestedArtifactId &&
      (effectiveSessionId === null || artifact.sessionId === effectiveSessionId),
  );

  if (!target) {
    return {
      action: "fallback",
      reason: "not_found",
      title: "Artifact not found in this session",
      body: "Showing the session view instead.",
    };
  }

  if (isClosedDeepLinkStatus(target.status)) {
    return {
      action: "fallback",
      reason: "closed",
      title: "That artifact is closed",
      body: "Showing the session view instead.",
    };
  }

  return {
    action: "open",
    artifactId: target.id,
    ...(replayActive && target.createdAt ? { replayCursor: target.createdAt } : {}),
  };
}
