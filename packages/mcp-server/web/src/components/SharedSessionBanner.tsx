import { useState } from "react";
import { useConnectionStore } from "../stores/connection";

/**
 * Two agents are working in the session this tab shows. Some clients give us
 * no conversation id, so we can't separate them; say so instead of letting a
 * reply reach the wrong agent unnoticed. Dismissal lasts for this tab.
 */
export function SharedSessionBanner() {
  const sessionId = useConnectionStore((s) => s.sessionId);
  const shared = useConnectionStore((s) =>
    s.activeSessions.some((x) => x.sessionId === s.sessionId && x.sharedByAgents === true));
  const [dismissedFor, setDismissedFor] = useState<string | null>(null);
  if (!sessionId || !shared || dismissedFor === sessionId) return null;
  return (
    <div
      className="flex flex-wrap items-center justify-center gap-x-3 gap-y-1 px-3 py-1.5 bg-accent-amber-dim border-b border-border-subtle"
      role="status"
      data-testid="shared-session-banner"
    >
      <span className="min-w-0 text-2xs text-text-primary">
        Two agents are working in this session, so their work is mixed here and either one may pick up your replies.
        To keep them apart, finish with one before using the other.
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
