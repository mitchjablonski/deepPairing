import { useArtifactStore } from "../stores/artifact";
import { useReplayStore } from "../stores/replay";

/**
 * #838 — the focus view's whole keyboard map (App's global handler hands
 * every non-typing keydown here and stops). Only `a` / `r` on the item that is
 * on screen, through the same confirm-first `dp:artifact-shortcut` event the
 * full companion uses (approve arms a countdown, revise focuses the reason
 * box). Everything else is ignored: no j/k/n navigation (it would move the
 * selection off the rendered item), no palette/settings/help/ask (their
 * surfaces aren't rendered), and Escape is left to whatever dialog is open.
 */
export function handleFocusViewKey(e: KeyboardEvent, artifactId: string): void {
  if (e.key !== "a" && e.key !== "r") return;
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  // A replayed frame is read-only (same clamp as the full companion).
  if (useReplayStore.getState().active) return;
  const item = useArtifactStore.getState().artifacts.find((a) => a.id === artifactId);
  if (!item || item.status !== "draft") return;
  // Only when the focused item is what's rendered (FocusView pins selection to it).
  const panes = document.querySelectorAll('[data-testid="focus-view"] [data-dp-pane]');
  if (![...panes].some((p) => p.getAttribute("data-artifact-id") === artifactId)) return;
  e.preventDefault();
  window.dispatchEvent(new CustomEvent("dp:artifact-shortcut", {
    detail: { artifactId, action: e.key === "a" ? "approve" : "revise" },
  }));
}
