/**
 * #838 — the focus view's URL: `?session=<sid>&artifact=<id>&view=focus`.
 *
 * Deliberately tiny and local: #841 adds the shared `?artifact=` deep-link
 * parser (`lib/artifactDeepLink`). Once that lands, swap this body for it and
 * keep only the `view=focus` check here.
 */
export interface FocusViewParams {
  sessionId: string | null;
  artifactId: string;
}

export function readFocusViewParams(search: string): FocusViewParams | null {
  const q = new URLSearchParams(search);
  if (q.get("view") !== "focus") return null;
  const artifactId = q.get("artifact")?.trim();
  if (!artifactId) return null;
  const sessionId = q.get("session")?.trim();
  return { sessionId: sessionId ? sessionId : null, artifactId };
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
