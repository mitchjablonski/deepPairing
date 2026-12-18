import { useEffect } from "react";

/** How long the "opening" notice stays before it clears itself. */
export const LINK_NOTICE_MS = 8000;

/**
 * A link clicked in a presented page. `opened`: the companion already asked
 * the browser for a new tab, and this is the fallback when a popup blocker (or
 * an editor webview) swallowed it. Otherwise it is the confirm step: the full
 * address, opened only by the reviewer's own click here.
 */
export function PageLinkNotice({ url, opened, onClose }: { url: string; opened: boolean; onClose: () => void }) {
  useEffect(() => {
    if (!opened) return;
    const t = setTimeout(onClose, LINK_NOTICE_MS);
    return () => clearTimeout(t);
  }, [opened, url, onClose]);
  return (
    <div
      role="status"
      className="absolute z-20 bottom-2 left-2 max-w-[calc(100%-1rem)] flex items-center gap-2 px-2 py-1.5 rounded border border-border-default bg-surface-elevated shadow-lg text-2xs text-text-secondary"
      data-testid="page-link-notice"
      data-opened={opened}
    >
      <span className="shrink-0">{opened ? "Opening in a new tab. Nothing opened?" : "This link goes to"}</span>
      <a
        href={url}
        target="_blank"
        rel="noopener noreferrer"
        onClick={onClose}
        title={url}
        className={`text-accent-blue underline min-w-0 ${opened ? "truncate" : "break-all max-h-24 overflow-y-auto"}`}
      >
        {url}
      </a>
      <button
        type="button"
        onClick={onClose}
        aria-label="Dismiss link"
        className="shrink-0 px-1 text-text-muted hover:text-text-secondary pointer-coarse:min-h-[max(44px,2.75rem)] pointer-coarse:min-w-[max(44px,2.75rem)]"
      >
        ✕
      </button>
    </div>
  );
}
