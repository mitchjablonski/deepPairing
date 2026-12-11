import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { acceptPinPositions, type PinPositions } from "../../lib/pageAnchorMessages";
import { stateLabel, type QueueEntry } from "../../lib/pageReviewQueue";
import { ACTIVE_MARKER_HEIGHT, MARKER_HEIGHT, layoutRail } from "../../lib/marginRail";
import { PinDot } from "./PageReviewQueue";

/**
 * #858 stage 2 (variant B) — the margin rail: one marker per comment, level
 * with its anchor in the frame, beside the frame when the panel has room.
 * It reads and moves the page's ONE current comment (stores/commentNav)
 * through its props, so `]` / `[` and the stepper highlight the same marker,
 * and picking a marker moves the stepper (when it's open) and the list.
 *
 * The frame reports where each pin sits in its own viewport
 * (`{dp:"pin-positions"}`, display-only numbers); markers whose anchor is
 * scrolled out of the frame become "↑ n above" / "↓ n below" jumps, and
 * comments with no spot on this version are listed in the footer.
 * Everything here is React text from the store; nothing from the frame is
 * rendered but those numbers.
 */

export interface PageMarginRailProps {
  entries: readonly QueueEntry[];
  activeId: string | null;
  iframeRef: RefObject<HTMLIFrameElement | null>;
  /** The key of the pin list last sent to the frame: older reports are ignored. */
  pinsKey: string;
  /** A marker was picked; `inView` = its anchor is on screen in the frame. */
  onPick: (id: string, inView: boolean) => void;
  /** Open the stepper on this comment (Reply / Resolve live there). */
  onOpen: (id: string) => void;
}

const EDGE = 28; // the ↑ / ↓ jump buttons' band

function snippet(text: string, n: number): string {
  const t = text.trim().replace(/\s+/g, " ");
  return t.length > n ? `${t.slice(0, n)}…` : t;
}

export function PageMarginRail({ entries, activeId, iframeRef, pinsKey, onPick, onOpen }: PageMarginRailProps) {
  const rootRef = useRef<HTMLElement>(null);
  const [positions, setPositions] = useState<PinPositions | null>(null);
  const [box, setBox] = useState<{ offset: number; band: number }>({ offset: 0, band: 0 });

  useEffect(() => {
    function onMessage(event: MessageEvent) {
      const p = acceptPinPositions(event, iframeRef.current?.contentWindow);
      if (p) setPositions(p);
    }
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [iframeRef]);

  // Where the iframe sits relative to the rail (the frame box has a header
  // line above it) and how tall it is.
  useLayoutEffect(() => {
    const measure = () => {
      const f = iframeRef.current;
      const root = rootRef.current;
      if (!f || !root) return;
      const offset = Math.max(0, Math.round(f.getBoundingClientRect().top - root.getBoundingClientRect().top));
      const band = Math.round(f.clientHeight || f.getBoundingClientRect().height);
      setBox((b) => (b.offset === offset && b.band === band ? b : { offset, band }));
    };
    measure();
    const f = iframeRef.current;
    if (!f || typeof ResizeObserver !== "function") return;
    const ro = new ResizeObserver(measure);
    ro.observe(f);
    return () => ro.disconnect();
  }, [iframeRef, positions]);

  const current = positions && (positions.key === undefined || positions.key === pinsKey) ? positions : null;
  const byId = useMemo(() => {
    const m: Record<string, QueueEntry> = {};
    for (const e of entries) m[e.comment.id] = e;
    return m;
  }, [entries]);

  const top = current ? EDGE : 0;
  const layout = useMemo(() => {
    const items = entries.map((e) => {
      const t = current?.tops[e.index];
      const h = current?.heights[e.index];
      const gone = e.missing || (current !== null && (t === null || t === undefined));
      return {
        id: e.comment.id,
        // Unknown until the frame reports: neither placed nor in the footer.
        top: gone ? null : typeof t === "number" ? t - top : Number.NaN,
        height: typeof h === "number" ? h : 0,
        size: e.comment.id === activeId ? ACTIVE_MARKER_HEIGHT : MARKER_HEIGHT,
      };
    });
    const known = items.filter((i) => !Number.isNaN(i.top as number));
    return layoutRail(known, Math.max(0, box.band - 2 * top));
  }, [entries, current, activeId, box.band, top]);

  const inView = (id: string) => layout.placed.some((p) => p.id === id);
  const label = (e: QueueEntry) => `Comment ${e.index + 1}: ${snippet(e.comment.content, 80)}`;
  const jump = (ids: string[], last: boolean) => {
    const id = last ? ids[ids.length - 1] : ids[0];
    if (id) onPick(id, false);
  };

  const marker = (e: QueueEntry, y: number | null) => {
    const active = e.comment.id === activeId;
    const chip = stateLabel(e.state);
    return (
      <div
        key={e.comment.id}
        className={`${y === null ? "relative" : "absolute left-0 right-0"} rounded border text-left overflow-hidden ${
          active ? "border-accent-blue ring-1 ring-accent-blue bg-accent-blue-dim/20" : "border-border-default bg-surface-elevated"
        } ${e.state.kind === "addressed" ? "opacity-75" : ""}`}
        style={{ ...(y === null ? {} : { top: y }), height: active ? ACTIVE_MARKER_HEIGHT : MARKER_HEIGHT }}
        data-testid="page-margin-marker"
        data-comment-id={e.comment.id}
        data-active={active ? "true" : undefined}
      >
        <button
          type="button"
          onClick={() => onPick(e.comment.id, inView(e.comment.id))}
          aria-current={active ? "true" : undefined}
          aria-label={label(e)}
          title={snippet(e.comment.content, 300)}
          className={`w-full flex gap-1.5 px-1.5 py-1 text-left hover:bg-surface-primary/40 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent-blue ${active ? "items-start" : "items-center h-full"}`}
        >
          <PinDot n={e.index + 1} state={e.state} />
          <span className="flex-1 min-w-0">
            {active && <span className="block text-2xs font-semibold text-text-muted">{chip.text}</span>}
            <span className={`text-2xs text-text-primary break-words ${active ? "line-clamp-3" : "line-clamp-1"}`}>{e.comment.content}</span>
          </span>
        </button>
        {active && (
          <div className="absolute bottom-1 right-1.5">
            <button
              type="button"
              onClick={() => onOpen(e.comment.id)}
              aria-label={`Reply or resolve comment ${e.index + 1}`}
              title="Open in the comment bar: Reply, Resolve, the whole thread"
              className="px-1.5 py-0.5 rounded border border-border-default text-2xs text-text-secondary hover:bg-surface-primary focus:outline-none focus-visible:ring-2 focus-visible:ring-accent-blue"
              data-testid="page-margin-open"
            >
              Reply / Resolve
            </button>
          </div>
        )}
      </div>
    );
  };

  return (
    <aside ref={rootRef} className="relative self-start" aria-label="Comments beside the page" data-testid="page-margin-rail">
      <div style={{ height: box.offset }} aria-hidden="true" />
      <div className="relative" style={{ height: box.band }} data-testid="page-margin-band">
        {layout.above.length > 0 && (
          <button
            type="button"
            onClick={() => jump(layout.above, true)}
            className="absolute top-0 left-0 right-0 h-6 rounded border border-border-default text-2xs text-text-secondary hover:bg-surface-elevated"
            data-testid="page-margin-above"
          >
            ↑ {layout.above.length} above
          </button>
        )}
        {layout.placed.map((p) => (byId[p.id] ? marker(byId[p.id]!, p.y + top) : null))}
        {layout.below.length > 0 && (
          <button
            type="button"
            onClick={() => jump(layout.below, false)}
            className="absolute bottom-0 left-0 right-0 h-6 rounded border border-border-default text-2xs text-text-secondary hover:bg-surface-elevated"
            data-testid="page-margin-below"
          >
            ↓ {layout.below.length} below
          </button>
        )}
      </div>
      {layout.missing.length > 0 && (
        <section className="mt-2 space-y-1" aria-label="Comments not on this version" data-testid="page-margin-missing">
          <h4 className="text-2xs font-semibold text-text-muted uppercase tracking-wide">Not on this version ({layout.missing.length})</h4>
          {layout.missing.map((id) => (byId[id] ? marker(byId[id]!, null) : null))}
        </section>
      )}
    </aside>
  );
}
