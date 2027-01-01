import { useState } from "react";
import { useConnectionStore } from "../stores/connection";

/**
 * More than one connection recently used the session this tab shows. Some
 * clients give us no conversation id, so we can't separate them, or tell
 * deliberate sharing from an accident. Dismissal lasts for this tab.
 */
export function SharedSessionBanner() {
  const sessionId = useConnectionStore((s) => s.sessionId);
  const shared = useConnectionStore((s) =>
    s.activeSessions.some((x) => x.sessionId === s.sessionId && x.sharedConnections === true));
  const [dismissedFor, setDismissedFor] = useState<string | null>(null);
  if (!sessionId || !shared || dismissedFor === sessionId) return null;
  return (
    <div
      className="flex flex-wrap items-center justify-center gap-x-3 gap-y-1 px-3 py-1.5 bg-accent-amber-dim border-b border-border-subtle"
      role="status"
      data-testid="shared-session-banner"
    >
      <span className="min-w-0 text-2xs text-text-primary">
        Multiple connections recently used this session, so work and replies may be shared.
        If you expected separate reviews, use one connection at a time.
      </span>
      <button
        type="button"
        onClick={() => setDismissedFor(sessionId)}
        className="text-2xs text-text-secondary underline hover:text-text-primary"
      >
        Dismiss
      </button>
    </div>
  );
}
