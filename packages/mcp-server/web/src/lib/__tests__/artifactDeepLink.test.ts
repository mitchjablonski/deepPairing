import { describe, it, expect } from "vitest";
import { ArtifactStatusSchema, isClosedArtifactStatus } from "@deeppairing/shared";
import {
  isClosedDeepLinkStatus,
  parseArtifactDeepLink,
  resolveArtifactDeepLink,
  resolveInitialSessionFilter,
} from "../artifactDeepLink";

describe("#838 slice 1 artifactDeepLink helper", () => {
  it("stays in parity with @deeppairing/shared isClosedArtifactStatus for every status", () => {
    for (const status of ArtifactStatusSchema.options) {
      expect(isClosedDeepLinkStatus(status), status).toBe(isClosedArtifactStatus(status));
    }
    expect(isClosedDeepLinkStatus(undefined)).toBe(false);
  });

  it("parses and trims session and artifact query params", () => {
    expect(parseArtifactDeepLink("?session=review_1&artifact=art_2")).toEqual({
      sessionId: "review_1",
      artifactId: "art_2",
    });
    expect(parseArtifactDeepLink("?artifact=%20art_only%20&session=")).toEqual({
      sessionId: null,
      artifactId: "art_only",
    });
  });

  it("waits until the exact requested session has hydrated before selecting", () => {
    const base = {
      requestedSessionId: "sess_target",
      requestedArtifactId: "art_1",
      replayActive: false,
      replaySessionId: null,
      replayFailed: false,
      artifacts: [
        { id: "art_1", sessionId: "sess_other", status: "draft" },
      ],
    };
    expect(resolveArtifactDeepLink({ ...base, hydrated: false, currentSessionId: "sess_target" }))
      .toEqual({ action: "wait" });
    expect(resolveArtifactDeepLink({ ...base, hydrated: true, currentSessionId: "sess_other" }))
      .toEqual({ action: "wait" });
    expect(resolveArtifactDeepLink({ ...base, hydrated: true, currentSessionId: "sess_target" }))
      .toMatchObject({ action: "fallback", reason: "not_found", title: "Artifact not found in this session" });
  });

  it("waits until replay mode matches the requested session and opens active artifacts", () => {
    const base = {
      requestedSessionId: "sess_hist",
      requestedArtifactId: "art_2",
      hydrated: true,
      currentSessionId: "sess_live",
      replayActive: true,
      replayFailed: false,
      artifacts: [
        { id: "art_1", sessionId: "sess_hist", status: "draft" },
        { id: "art_2", sessionId: "sess_hist", status: "revised" },
      ],
    };
    expect(resolveArtifactDeepLink({ ...base, replaySessionId: "sess_other" }))
      .toEqual({ action: "wait" });
    expect(resolveArtifactDeepLink({ ...base, replaySessionId: "sess_hist" }))
      .toEqual({ action: "open", artifactId: "art_2" });
  });

  it("falls back with closed toast for every closed artifact status", () => {
    for (const status of ["approved", "superseded", "retracted", "rejected", "obsolete"]) {
      const outcome = resolveArtifactDeepLink({
        requestedSessionId: "sess_1",
        requestedArtifactId: "art_closed",
        hydrated: true,
        currentSessionId: "sess_1",
        replayActive: false,
        replaySessionId: null,
        replayFailed: false,
        artifacts: [{ id: "art_closed", sessionId: "sess_1", status }],
      });
      expect(outcome, status).toEqual({
        action: "fallback",
        reason: "closed",
        title: "That artifact is closed",
        body: "Showing the session view instead.",
      });
    }
  });

  it("falls back cleanly if replay failed for an unknown historical session", () => {
    expect(
      resolveArtifactDeepLink({
        requestedSessionId: "sess_missing",
        requestedArtifactId: "art_1",
        hydrated: true,
        currentSessionId: "sess_default",
        replayActive: false,
        replaySessionId: null,
        replayFailed: true,
        artifacts: [],
      }),
    ).toEqual({
      action: "fallback",
      reason: "not_found",
      title: "Artifact not found in this session",
      body: "Choose its session in the Sessions bar, or ask for a link that includes the session.",
    });
  });

  it("ignores foreign aggregate artifacts when a stale session replay is active", () => {
    expect(
      resolveArtifactDeepLink({
        requestedSessionId: "sess_stale",
        requestedArtifactId: "art_foreign",
        hydrated: true,
        currentSessionId: "sess_live",
        replayActive: true,
        replaySessionId: "sess_stale",
        replayFailed: false,
        artifacts: [{ id: "art_foreign", sessionId: "sess_live", status: "draft" }],
      }),
    ).toEqual({
      action: "fallback",
      reason: "not_found",
      title: "Artifact not found in this session",
      body: "Choose its session in the Sessions bar, or ask for a link that includes the session.",
    });
  });

  it("ignores foreign aggregate artifacts on bare ?artifact= when bound to a session", () => {
    expect(
      resolveArtifactDeepLink({
        requestedSessionId: null,
        requestedArtifactId: "art_foreign",
        hydrated: true,
        currentSessionId: "sess_live",
        replayActive: false,
        replaySessionId: null,
        replayFailed: false,
        artifacts: [{ id: "art_foreign", sessionId: "sess_other", status: "draft" }],
      }),
    ).toEqual({
      action: "fallback",
      reason: "not_found",
      title: "Artifact not found in this session",
      body: "Choose its session in the Sessions bar, or ask for a link that includes the session.",
    });
  });

  it("includes target createdAt as replayCursor for a later artifact in cold replay and omits it on closed fallback", () => {
    const artifacts = [
      { id: "art_1", sessionId: "sess_hist", status: "draft", createdAt: "2026-08-01T00:00:00.000Z" },
      { id: "art_2", sessionId: "sess_hist", status: "draft", createdAt: "2026-08-01T00:05:00.000Z" },
      { id: "art_closed", sessionId: "sess_hist", status: "approved", createdAt: "2026-08-01T00:10:00.000Z" },
    ];
    expect(
      resolveArtifactDeepLink({
        requestedSessionId: "sess_hist",
        requestedArtifactId: "art_2",
        hydrated: true,
        currentSessionId: "sess_live",
        replayActive: true,
        replaySessionId: "sess_hist",
        replayFailed: false,
        artifacts,
      }),
    ).toEqual({
      action: "open",
      artifactId: "art_2",
      replayCursor: "2026-08-01T00:05:00.000Z",
    });

    expect(
      resolveArtifactDeepLink({
        requestedSessionId: "sess_hist",
        requestedArtifactId: "art_closed",
        hydrated: true,
        currentSessionId: "sess_live",
        replayActive: true,
        replaySessionId: "sess_hist",
        replayFailed: false,
        artifacts,
      }),
    ).toEqual({
      action: "fallback",
      reason: "closed",
      title: "That artifact is closed",
      body: "Showing the session view instead.",
    });
  });

  it("resolves initial sidebar filter only for a non-empty hydrated or replayed bound ?session= link", () => {
    const owned = [{ id: "art_1", sessionId: "sess_live", status: "draft" }];
    const siblingOnly = [{ id: "art_sib", sessionId: "sess_bill", status: "draft" }];
    const histOwned = [{ id: "art_h", sessionId: "sess_hist", status: "draft" }];

    expect(
      resolveInitialSessionFilter({
        requestedSessionId: null,
        hydrated: true,
        currentSessionId: "sess_live",
        replayActive: false,
        replaySessionId: null,
        artifacts: owned,
      }),
    ).toEqual({ action: "keep" });
    expect(
      resolveInitialSessionFilter({
        requestedSessionId: "sess_live",
        hydrated: false,
        currentSessionId: "sess_live",
        replayActive: false,
        replaySessionId: null,
        artifacts: owned,
      }),
    ).toEqual({ action: "wait" });
    expect(
      resolveInitialSessionFilter({
        requestedSessionId: "sess_live",
        hydrated: true,
        currentSessionId: "sess_other",
        replayActive: false,
        replaySessionId: null,
        artifacts: owned,
      }),
    ).toEqual({ action: "wait" });
    expect(
      resolveInitialSessionFilter({
        requestedSessionId: "sess_live",
        hydrated: true,
        currentSessionId: "sess_live",
        replayActive: false,
        replaySessionId: null,
        artifacts: siblingOnly,
      }),
    ).toEqual({ action: "keep" });
    expect(
      resolveInitialSessionFilter({
        requestedSessionId: "sess_live",
        hydrated: true,
        currentSessionId: "sess_live",
        replayActive: false,
        replaySessionId: null,
        artifacts: owned,
        currentAgentFilter: "sess_other",
      }),
    ).toEqual({ action: "keep" });
    expect(
      resolveInitialSessionFilter({
        requestedSessionId: "sess_live",
        hydrated: true,
        currentSessionId: "sess_live",
        replayActive: false,
        replaySessionId: null,
        artifacts: owned,
      }),
    ).toEqual({ action: "select", sessionId: "sess_live" });
    expect(
      resolveInitialSessionFilter({
        requestedSessionId: "sess_hist",
        hydrated: true,
        currentSessionId: "sess_live",
        replayActive: true,
        replaySessionId: "sess_hist",
        artifacts: histOwned,
      }),
    ).toEqual({ action: "select", sessionId: "sess_hist" });
  });
});
