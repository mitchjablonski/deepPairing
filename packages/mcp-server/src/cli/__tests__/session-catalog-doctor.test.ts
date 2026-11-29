/**
 * #711 — doctor reports damaged-marker standalone reviews from the daemon's
 * session catalog. Fake catalogs (the /api/active-sessions JSON shape), no
 * daemon.
 */
import { describe, expect, it } from "vitest";
import { END_MARKER_FILENAME, sessionCatalogDoctorLines } from "../session-catalog-doctor.js";

const SID = "standalone-proj-0123456789abcdef";

describe("#711 doctor: session catalog", () => {
  it("a clean catalog lists the live sessions and warns about nothing", () => {
    const lines = sessionCatalogDoctorLines({
      sessions: [{ sessionId: "s1", title: "Fix the parser", artifactCount: 3 }],
      endedSessions: [{ sessionId: "s2", title: "s2", endedAt: "2026-11-28T10:00:00.000Z" }],
    });
    expect(lines).toEqual([{ mark: "ok", text: "Active sessions: 1", details: ["- s1 (3 artifacts, Fix the parser)"] }]);
    expect(lines.some((l) => l.mark === "warn")).toBe(false);
  });

  it("warns once per unverified session, naming the marker and both ways out", () => {
    const lines = sessionCatalogDoctorLines({
      sessions: [],
      unverifiedSessions: [{ sessionId: SID, code: "session_marker_invalid" }],
    });
    expect(lines[0]).toMatchObject({ mark: "ok", text: "Active sessions: 0" });
    const warns = lines.filter((l) => l.mark === "warn");
    expect(warns).toHaveLength(1);
    const [warn] = warns;
    expect(warn!.text).toContain(SID);
    expect(warn!.text).toMatch(/End marker can't be read/);
    const body = warn!.details.join("\n");
    const marker = `.deeppairing/sessions/${SID}/${END_MARKER_FILENAME}`;
    expect(END_MARKER_FILENAME).toBe("review-ended.json");
    expect(body).toContain(marker);
    expect(body).toMatch(/treats this review as closed and refuses every write/);
    expect(body).toMatch(/restore review-ended\.json from a backup/);
    expect(body).toContain(`mv ${marker} ${marker}.damaged`);
    expect(body).toMatch(/reads as open and accepts writes again/);
  });

  it("tolerates old daemons and malformed rows", () => {
    expect(sessionCatalogDoctorLines({})).toEqual([{ mark: "ok", text: "Active sessions: 0", details: [] }]);
    expect(sessionCatalogDoctorLines({ sessions: [], unverifiedSessions: [null, { code: "x" }, "s"] })
      .filter((l) => l.mark === "warn")).toEqual([]);
  });
});
