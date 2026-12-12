import { useMemo, useState } from "react";
import { unansweredConversationQuestions } from "../lib/unanswered";
import { useReplayStore } from "../stores/replay";
import { useArtifactStore } from "../stores/artifact";
import { useConnectionStore } from "../stores/connection";
import { noAgentLive } from "../lib/liveness";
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
 * makes them visible and hands the human a one-click resume prompt to paste back
 * into Claude Code — the agent's first-call hint + check_feedback carryover then
 * deliver the questions on the next run without re-typing them.
 *
 * Lives in the banner row (below the header), NOT in an artifact footer — the
 * E2 batch owns those. Renders ONLY when the daemon is connected, questions are
 * open, and no agent session is live; otherwise the TurnIndicator's "waiting on
 * the agent" badge already covers the agent's-turn case.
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
    `Resume our deepPairing session: I left ${n} question${n === 1 ? "" : "s"} that ${n === 1 ? "is" : "are"} still unanswered. ` +
    `Call check_feedback and review our conversation. Use answer_question for artifact questions so I can see which answer belongs to each question. Tell me if you cannot find a question.`
  );
}

export function ResumeQuestionsBanner() {
  const comments = useArtifactStore((s) => s.comments);
  const selectArtifact = useArtifactStore((s) => s.openArtifact);
  const connected = useConnectionStore((s) => s.connected);
  const activeSessions = useConnectionStore((s) => s.activeSessions);
  const [copied, setCopied] = useState(false);

  // Reuse the SAME shared queue definition the server carryover uses, so the
  // banner's count + jump target agree with what the agent will receive. The
  // collector targets the ACTUAL open-question comment (Fix 1 — for a reply
  // follow-up that's the tail, not the thread root) and its artifact.
  const bound = useConnectionStore((s) => s.sessionId);
  const replay = useReplayStore((s) => s.active ? s.sessionId : undefined);
  const unanswered = useMemo(
    () => unansweredConversationQuestions(comments, replay === undefined ? bound : replay),
    [comments, bound, replay],
  );

  if (!connected || !noAgentLive(activeSessions) || unanswered.length === 0) return null;

  const n = unanswered.length;
  const resumePrompt = resumePromptFor(n);

  const copy = async () => {
    // Fix 3 — only claim success after an ACTUAL resolve. In the VS Code webview
    // (this component's own target) navigator.clipboard is undefined; `await
    // undefined` wouldn't throw, so the old optional-chain lied with "Copied ✓".
    // Branch on presence; the count + jump keep working either way.
    const writeText = navigator.clipboard?.writeText?.bind(navigator.clipboard);
    if (!writeText) return;
    try {
      await writeText(resumePrompt);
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
        title={`${n} question${n === 1 ? "" : "s"} the agent never answered — it exited; resume it to answer ${n === 1 ? "it" : "them"}. Open the artifact or conversation with the oldest question.`}
      >
        {n} question{n === 1 ? "" : "s"} waiting for Claude
      </button>
      <button
        type="button"
        onClick={copy}
        className={`ml-auto shrink-0 px-2 py-0.5 rounded text-2xs font-medium ${WAITING_TONE.chip} ${WAITING_TONE.chipHover} transition-colors`}
        title="Copy a paste-able resume prompt for Claude Code"
      >
        {copied ? "Copied ✓" : "Copy resume prompt"}
      </button>
    </div>
  );
}
