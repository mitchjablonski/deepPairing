import { parseArtifactDeepLink } from "./artifactDeepLink";

/**
 * #838 — the focus view's URL: `?session=<sid>&artifact=<id>&view=focus`.
 *
 * `?session=` / `?artifact=` parse through #841's shared deep-link parser, so
 * a focus link and a full-companion artifact link read the same ids; only the
 * `view=focus` switch lives here.
 */
export interface FocusViewParams {
  sessionId: string | null;
  artifactId: string;
}

export function readFocusViewParams(search: string): FocusViewParams | null {
  if (new URLSearchParams(search).get("view") !== "focus") return null;
  const { sessionId, artifactId } = parseArtifactDeepLink(search);
  if (!artifactId) return null;
  return { sessionId, artifactId };
}

/** The focus view of one artifact (used by "Open v2 →"). */
export function focusViewHref(sessionId: string, artifactId: string): string {
  return `?session=${encodeURIComponent(sessionId)}&artifact=${encodeURIComponent(artifactId)}&view=focus`;
}

/** The full companion, selecting one artifact ("Open in full companion"). */
export function companionArtifactHref(sessionId: string | null, artifactId: string): string {
  const art = `artifact=${encodeURIComponent(artifactId)}`;
  return sessionId ? `?session=${encodeURIComponent(sessionId)}&${art}` : `?${art}`;
}

/** The full companion at a session ("N other items waiting →"). */
export function companionSessionHref(sessionId: string): string {
  return `?session=${encodeURIComponent(sessionId)}`;
}

/** A standalone review's read-only history page (#711). */
export function historyHref(sessionId: string): string {
  return `?history=${encodeURIComponent(sessionId)}`;
}
