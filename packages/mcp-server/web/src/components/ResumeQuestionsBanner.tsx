import { useMemo, useState } from "react";
import { unansweredConversationQuestions } from "../lib/unanswered";
import { useReplayStore } from "../stores/replay";
import { useArtifactStore } from "../stores/artifact";
import { useConnectionStore } from "../stores/connection";
import { agentGoneForOwner } from "../lib/attentionCopy";
import { noAgentLive } from "../lib/liveness";
import { useIsStandaloneSession } from "../lib/standaloneSession";
import { WAITING_TONE } from "../lib/waitingTone";

// Re-exported so existing importers (App.tsx) keep their import site; the
// definition now lives in lib/liveness so the store can share it without a
// store→component cycle.
export { noAgentLive };

/**
 * #192 (serving H1) — the "questions waiting for Claude" affordance.
 *
 * When the human asked questions the agent never answered AND no agent is
 * currently live (it exited — the debrief/explainer ask-anything threads invite
 * questions at exactly the moment the agent stops polling), those questions
 * would otherwise sit silently until the human re-raises them. This quiet strip
 * makes them visible and offers a resume prompt for the bound session.
 *
 * The strip appears when connected with open questions and either all agents
 * exited or the bound session has questions to resume.
 */
/** A general question has no artifact pane. Open its conversation instead
 *  of treating the session bucket name as a real artifact ID. */
export function openWaitingTarget(id: string, openArtifact: (id: string) => void): void {
  if (id === "__session__") window.dispatchEvent(new CustomEvent("dp:open-conversation", { detail: { filter: "unanswered" } }));
  else openArtifact(id);
}

/** The paste-able resume prompt for `n` open questions — shared with the
 *  Next-up bar, which carries this banner's action when it absorbs it (#430 PR 3). */
export function resumePromptFor(n: number): string {
  return (
    `Resume this deepPairing session. I left ${n} question${n === 1 ? "" : "s"} that ${n === 1 ? "is" : "are"} still unanswered in this session. ` +
    `Call check_feedback and review our conversation. Use answer_question when you have the comment ID so your reply is linked. Ask me to restate any question you cannot find.`
  );
}

export function ResumeQuestionsBanner() {
  const comments = useArtifactStore((s) => s.comments);
  const selectArtifact = useArtifactStore((s) => s.openArtifact);
  const connected = useConnectionStore((s) => s.connected);
  const activeSessions = useConnectionStore((s) => s.activeSessions);
  const standalone = useIsStandaloneSession();
  const [copied, setCopied] = useState(false);

  // Browse artifact questions across workers, with general questions from the
  // displayed session. Only the bound session can use the copied prompt.
  const bound = useConnectionStore((s) => s.sessionId);
  const replay = useReplayStore((s) => s.active ? s.sessionId : undefined);
  const unanswered = useMemo(
    () => unansweredConversationQuestions(comments, replay === undefined ? bound : replay),
    [comments, bound, replay],
  );

  const resumeCount = bound && replay === undefined && !standalone && agentGoneForOwner(bound, activeSessions)
    ? unanswered.filter((question) => question.sessionId === bound).length
    : 0;
  if (!connected || (!noAgentLive(activeSessions) && resumeCount === 0) || unanswered.length === 0) return null;

  const n = unanswered.length;

  const copy = async () => {
    // Fix 3 — only claim success after an ACTUAL resolve. In the VS Code webview
    // (this component's own target) navigator.clipboard is undefined; `await
    // undefined` wouldn't throw, so the old optional-chain lied with "Copied ✓".
    // Branch on presence; the count + jump keep working either way.
    const writeText = navigator.clipboard?.writeText?.bind(navigator.clipboard);
    if (!writeText) return;
    try {
      await writeText(resumePromptFor(resumeCount));
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard denied (permissions) — non-fatal; don't claim success.
    }
  };

  return (
    <div
      role="status"
      aria-live="polite"
      // Mirrors PendingBanner's proven-AA-contrast treatment (tinted strip +
      // full-strength colored label) so the small text keeps 4.5:1.
      className={`px-3 py-1.5 ${WAITING_TONE.strip} flex items-center gap-2`}
    >
      <span className="text-2xs shrink-0" aria-hidden="true">💤</span>
      <button
        type="button"
        onClick={() => { const first = unanswered[0]; if (first) openWaitingTarget(first.target.artifactId, selectArtifact); }}
        className={`text-2xs ${WAITING_TONE.text} font-medium shrink-0 hover:underline`}
        title="Open the artifact or conversation with the oldest question"
      >
        {n} question{n === 1 ? "" : "s"} waiting for Claude
      </button>
      {resumeCount > 0 && (
        <button
          type="button"
          onClick={copy}
          className={`ml-auto shrink-0 px-2 py-0.5 rounded text-2xs font-medium ${WAITING_TONE.chip} ${WAITING_TONE.chipHover} transition-colors`}
          title="Copy a prompt for unanswered questions in this session"
        >
          {copied ? "Copied ✓" : "Copy resume prompt"}
        </button>
      )}
    </div>
  );
}
