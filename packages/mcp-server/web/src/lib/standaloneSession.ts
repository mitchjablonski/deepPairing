import { useConnectionStore } from "../stores/connection";
import { isStandaloneState } from "./standaloneState";

export { isStandaloneState };

export { isStandaloneSessionId } from "./standaloneState";

/**
 * Returns true when the companion is currently viewing a standalone review
 * session (identified by the `review_` prefix, an active standalone
 * `reviewState`, or a standalone `reviewEnded` receipt).
 */
export function useIsStandaloneSession(): boolean {
  return useConnectionStore(isStandaloneState);
}
