/**
 * #457 D2 — one name for a session, shared by the session bar (App) and the
 * Next-up bar's session label, so "which session is blocked?" reads the same
 * word in both places: its label when supplied (DEEPPAIRING_SESSION_LABEL, or
 * #857 the Claude Code session name the wrapper reads), else its title
 * (when it isn't just the id), else its
 * project, else "Session N" by position.
 */
export interface SessionLike {
  sessionId: string;
  title?: string | null;
  label?: string | null;
  project?: string | null;
}

export function sessionLabelOf(s: SessionLike, index: number): string {
  if (s.label) return s.label;
  return s.title && s.title !== s.sessionId ? s.title : s.project ? s.project : `Session ${index + 1}`;
}

export function sessionLabelsFrom(sessions: SessionLike[]): Record<string, string> {
  const out: Record<string, string> = {};
  sessions.forEach((s, i) => { out[s.sessionId] = sessionLabelOf(s, i); });
  return out;
}

/** #656 — one agent's display name: its shared session label, with a short-id
 *  suffix when two sessions would otherwise read the same (as #650's filter). */
export function agentLabelOf(sessions: SessionLike[], sid: string | null | undefined): string | null {
  if (!sid) return null;
  const labels = sessionLabelsFrom(sessions);
  const label = labels[sid];
  if (!label) return null;
  return sessions.filter((s) => labels[s.sessionId] === label).length > 1 ? `${label} (${sid.slice(-8)})` : label;
}
