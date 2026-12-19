import { useEffect, useState, type MouseEvent } from "react";
import { createPortal } from "react-dom";

/** How long the "opening" notice stays before it clears itself. */
export const LINK_NOTICE_MS = 8000;
/** How long a new address must be on screen before its link works, so the
 *  second half of a double-click in the page can't land on it. */
export const LINK_ARM_MS = 600;

/**
 * A link clicked in a presented page. `opened`: the companion already asked
 * the browser for a new tab, and this is the fallback when a popup blocker (or
 * an editor webview) swallowed it. Otherwise it is the confirm step: where the
 * link goes, opened only by the reviewer's own click here.
 *
 * It sits at the top of the window, over the companion's own header: always in
 * view, and never over the page, whose script could otherwise place a button
 * of its own exactly where this link appears.
 */
export function PageLinkNotice({
  url,
  opened,
  another = false,
  onClose,
}: {
  url: string;
  opened: boolean;
  /** The page asked for a different address while this one was waiting. */
  another?: boolean;
  onClose: () => void;
}) {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    setArmed(false);
    const t = setTimeout(() => setArmed(true), LINK_ARM_MS);
    return () => clearTimeout(t);
  }, [url, opened]);
  useEffect(() => {
    if (!opened) return;
    const t = setTimeout(onClose, LINK_NOTICE_MS);
    return () => clearTimeout(t);
  }, [opened, url, onClose]);
  const { host, username, password } = new URL(url);
  const onOpen = (e: MouseEvent) => {
    // Not armed, or the tail of a multi-click that began before it was.
    if (!armed || e.detail > 1) e.preventDefault();
    else onClose();
  };
  return createPortal(
    <div
      role="status"
      className="fixed z-50 top-2 left-1/2 -translate-x-1/2 w-max max-w-[min(40rem,calc(100vw-1rem))] flex items-start gap-2 px-3 py-2 rounded border border-border-default bg-surface-elevated shadow-lg text-xs text-text-secondary"
      data-testid="page-link-notice"
      data-opened={opened}
      data-armed={armed}
    >
      <div className="min-w-0 space-y-0.5">
        <div className="break-all">
          {opened ? "Opening in a new tab: " : "This link goes to "}
          <strong className="text-text-primary" data-testid="page-link-host">{host}</strong>
        </div>
        {(username || password) && (
          <div className="text-accent-amber">The address includes sign-in details, which can disguise where it goes.</div>
        )}
        <div className="space-y-0.5">
          <a
            // No address until armed: then no kind of click can follow it.
            href={armed ? url : undefined}
            target="_blank"
            rel="noopener noreferrer"
            onClick={onOpen}
            className={`underline ${armed ? "text-accent-blue" : "text-text-muted"}`}
          >
            {opened ? "Nothing opened? Open it here" : "Open link"}
          </a>
          {/* The whole address, never shortened: a page could hide data in it. */}
          <div className="max-h-24 overflow-y-auto break-all text-2xs text-text-muted" data-testid="page-link-url" tabIndex={0}>{url}</div>
        </div>
        {another && <div className="text-2xs">The page asked to open another link. Dismiss this one, then click that link again.</div>}
      </div>
      <button
        type="button"
        onClick={onClose}
        aria-label="Dismiss link"
        className="shrink-0 px-1 text-text-muted hover:text-text-secondary pointer-coarse:min-h-[max(44px,2.75rem)] pointer-coarse:min-w-[max(44px,2.75rem)]"
      >
        ✕
      </button>
    </div>,
    document.body,
  );
}
