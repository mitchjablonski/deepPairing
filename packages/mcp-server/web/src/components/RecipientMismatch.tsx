import { useMemo } from "react";
import { useArtifactStore } from "../stores/artifact";
import { useConnectionStore } from "../stores/connection";
import { sessionLabelsFrom } from "../lib/sessionLabel";

/**
 * #656 item 1 / #668 item 2 — both composers that write to the agent (the
 * bottom message box and "Ask Claude for something") send to the tab's BOUND
 * session. The agent filter or a selected artifact in All can show another
 * agent's work above them.
 *
 * Lazy re-registration and catalog loss can leave either session out of
 * activeSessions. Keep the disclosure and use a short id until its label is known.
 */
export function useMessageRecipient() {
  const sessionId = useConnectionStore((st) => st.sessionId);
  const activeSessions = useConnectionStore((st) => st.activeSessions);
  const switchSession = useConnectionStore((st) => st.switchSession);
  const viewedSessionId = useArtifactStore((st) => {
    if (st.agentFilter !== "all") return st.agentFilter;
    return st.artifacts.find((artifact) => artifact.id === st.selectedArtifactId &&
      (artifact.status !== "superseded" || artifact.id === st.exactNavigationId))?.sessionId;
  });
  const labelOf = useMemo(() => {
    const base = sessionLabelsFrom(activeSessions);
    return (sid: string) => {
      const label = base[sid];
      if (!label) return `session …${sid.slice(-8)}`;
      const clash = activeSessions.filter((x) => base[x.sessionId] === label).length > 1;
      return clash ? `${label} (${sid.slice(-8)})` : label;
    };
  }, [activeSessions]);
  const viewingOther = !!viewedSessionId && !!sessionId && viewedSessionId !== sessionId;
  const multiAgent = activeSessions.length > 1 || viewingOther;
  return {
    sessionId,
    viewingOther,
    recipient: multiAgent && sessionId ? labelOf(sessionId) : null,
    viewingLabel: viewingOther ? labelOf(viewedSessionId) : null,
    // Switch only to a target the catalog actually knows; never invent one.
    switchable: viewingOther && activeSessions.some((x) => x.sessionId === viewedSessionId),
    switchToViewed: () => { if (viewedSessionId) switchSession(viewedSessionId); },
    // Sol (#671) — no bound session while several agents are around: a write
    // would carry no X-Session-Id, so there is no honest recipient to name.
    ambiguous: !sessionId && activeSessions.length > 1,
  };
}

/** Names the viewed session and the recipient when they differ. */
export function RecipientMismatch({ noun, testId, className = "" }: { noun: string; testId: string; className?: string }) {
  const { viewingOther, viewingLabel, recipient, switchable, switchToViewed } = useMessageRecipient();
  if (!viewingOther) return null;
  return (
    <div data-testid={testId} className={`flex flex-wrap items-center gap-x-2 gap-y-1 text-2xs text-accent-amber ${className}`}>
      <span className="min-w-0 break-words">
        Viewing {viewingLabel} · {noun} go to {recipient}
      </span>
      <button
        type="button"
        disabled={!switchable}
        title={switchable ? undefined : "That agent isn't available to switch to yet"}
        onClick={() => { if (switchable) switchToViewed(); }}
        className="min-w-0 max-w-full break-words px-1.5 py-0.5 rounded border border-accent-amber/40 hover:bg-accent-amber-dim disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
      >
        Switch to {viewingLabel}
      </button>
    </div>
  );
}
