import { enterSessionReplay } from "../lib/session-replay";
import { useConnectionStore } from "../stores/connection";

const GUIDANCE = "End record damaged: open history read-only, or run doctor";

/**
 * #711 — standalone reviews whose End marker can't be verified. The daemon
 * keeps them out of the live catalog (the exact lookup answers 409
 * `session_marker_invalid`), so they render in the session bar as a distinct,
 * non-selectable entry: a muted label plus one action that opens the
 * read-only history (the same replay route `?session=` uses for a session
 * missing from the catalog). Never a session tab, never `switchSession`.
 */
export function UnverifiedSessionEntries() {
  const unverified = useConnectionStore((s) => s.unverifiedSessions);
  if (unverified.length === 0) return null;
  return (
    <>
      {unverified.map((s) => {
        const shortId = s.sessionId.length > 8 ? `…${s.sessionId.slice(-8)}` : s.sessionId;
        const descId = `unverified-session-desc-${s.sessionId}`;
        return (
          <div
            key={s.sessionId}
            role="group"
            aria-label={`Review ${s.sessionId}: End record damaged`}
            aria-describedby={descId}
            data-testid="unverified-session"
            data-session-id={s.sessionId}
            data-code={s.code}
            title={`${s.sessionId}\n${GUIDANCE}`}
            className="flex items-center gap-1.5 px-2 py-0.5 rounded text-2xs shrink-0 border border-dashed border-border-default text-text-muted"
          >
            <span aria-hidden="true">⚠</span>
            <span className="truncate max-w-40">{shortId} · End record damaged</span>
            <span id={descId} className="sr-only">{GUIDANCE}.</span>
            <button
              type="button"
              onClick={() => { void enterSessionReplay(s.sessionId); }}
              aria-label={`Open read-only history of review ${s.sessionId}`}
              className="px-1 rounded underline text-text-secondary hover:text-text-primary hover:bg-surface-hover"
            >
              history
            </button>
          </div>
        );
      })}
    </>
  );
}
