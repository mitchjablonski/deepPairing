/**
 * #711 — doctor's report on the daemon's session catalog (`/api/active-sessions`).
 *
 * A standalone review whose End marker can't be verified is moved out of the
 * catalog's `sessions` into `unverifiedSessions` (daemon/routes.ts). Every
 * write to it is refused (409 `session_marker_invalid`), and it is never
 * attachable, so without this report it simply disappeared from doctor too.
 *
 * Kept pure (catalog JSON in, report lines out) so a fake catalog pins the
 * wording without a daemon.
 */

/** The marker file StandaloneCloseout writes when End completes. */
export const END_MARKER_FILENAME = "review-ended.json";

export interface CatalogDoctorLine {
  mark: "ok" | "warn";
  text: string;
  details: string[];
}

interface CatalogSession {
  sessionId: string;
  title?: string;
  artifactCount?: number;
}

function sessionRows(raw: unknown): CatalogSession[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((row): row is CatalogSession =>
    row !== null && typeof row === "object" && typeof (row as { sessionId?: unknown }).sessionId === "string");
}

export function sessionCatalogDoctorLines(catalog: unknown): CatalogDoctorLine[] {
  const data = (catalog ?? {}) as { sessions?: unknown; unverifiedSessions?: unknown };
  const sessions = sessionRows(data.sessions);
  const lines: CatalogDoctorLine[] = [{
    mark: "ok",
    text: `Active sessions: ${sessions.length}`,
    details: sessions.map((s) => `- ${s.sessionId} (${s.artifactCount ?? "?"} artifacts, ${s.title ?? s.sessionId})`),
  }];
  for (const s of sessionRows(data.unverifiedSessions)) {
    const marker = `.deeppairing/sessions/${s.sessionId}/${END_MARKER_FILENAME}`;
    lines.push({
      mark: "warn",
      text: `Standalone review ${s.sessionId}: its End marker can't be read`,
      details: [
        `${marker} exists but can't be read or verified, so deepPairing treats this review as closed and refuses every write to it.`,
        "Its history is still readable: open it from the companion's session bar (read-only).",
        `To keep it ended: restore ${END_MARKER_FILENAME} from a backup.`,
        `To reopen it: move the damaged file aside, e.g. mv ${marker} ${marker}.damaged — with no marker the review reads as open and accepts writes again; End it again when you are done.`,
      ],
    });
  }
  return lines;
}
