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
}

export const FocusModeContext = createContext<FocusMode | null>(null);

export function useFocusMode(): FocusMode | null {
  return useContext(FocusModeContext);
}

export function useInFocusView(): boolean {
  return useContext(FocusModeContext) !== null;
}
