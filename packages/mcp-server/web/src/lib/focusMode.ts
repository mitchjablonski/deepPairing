import { createContext, useContext } from "react";

/**
 * #838 — set ONLY by the focus view (`?view=focus`), so the few shared
 * renderers it adapts (artifact header, decision header + options, the slim
 * review footer, the resolved-decision receipt) change in place there and stay
 * byte-for-byte unchanged everywhere else: no provider → null → old markup.
 */
export interface FocusMode {
  /** The focus page's own h1; a decision card drops a heading that repeats it. */
  pageTitle: string | null;
  /** The presenting worker (`presentedBy`), when the artifact names one. */
  agentName?: string | null;
}

export const FocusModeContext = createContext<FocusMode | null>(null);

export function useFocusMode(): FocusMode | null {
  return useContext(FocusModeContext);
}

export function useInFocusView(): boolean {
  return useContext(FocusModeContext) !== null;
}

/** The agent-neutral handoff cue: "<worker> picks this up at its next
 *  check-in", or "The agent …" when no worker is named. */
export function checkInPhrase(agentName: string | null | undefined, sentenceStart = true): string {
  const who = agentName?.trim() || (sentenceStart ? "The agent" : "the agent");
  return `${who} picks this up at its next check-in`;
}

/** The focus view's Comments section (ArtifactDetail spreads these only in focus view). */
export const FOCUS_COMMENTS_ATTRS = { "data-dp-focus-comments": "", tabIndex: -1 } as const;

/** Scroll the focus view's Comments section into view and move focus there. */
export function jumpToFocusComments(): boolean {
  const el = document.querySelector<HTMLElement>("[data-dp-focus-comments]");
  if (!el) return false;
  el.scrollIntoView?.({ block: "start", behavior: "smooth" });
  el.focus({ preventScroll: true });
  return true;
}
