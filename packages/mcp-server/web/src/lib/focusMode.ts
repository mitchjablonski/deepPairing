import { createContext, useContext } from "react";

/**
 * #838 PROTOTYPE — set by the focus view's refined doc variant (c3r) so a few
 * shared renderers can adapt in place (decision header wrap, no repeated
 * question, recommended vs selected, a direct Request changes on the slim
 * footer, check-in wording). Absent everywhere else: null → unchanged.
 */
export interface FocusMode { refined: boolean; pageTitle: string | null }
export const FocusModeContext = createContext<FocusMode | null>(null);
export function useFocusMode(): FocusMode | null { return useContext(FocusModeContext); }
export function isRefinedFocus(m: FocusMode | null): boolean { return !!m?.refined; }
