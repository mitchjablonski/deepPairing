import { describe, it, expect } from "vitest";
import { ArtifactStatusSchema, isClosedArtifactStatus } from "@deeppairing/shared";
import {
  isClosedDeepLinkStatus,
  parseArtifactDeepLink,
  resolveArtifactDeepLink,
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
      body: "Showing the session view instead.",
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
      body: "Showing the session view instead.",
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
      body: "Showing the session view instead.",
    });
  });
});
