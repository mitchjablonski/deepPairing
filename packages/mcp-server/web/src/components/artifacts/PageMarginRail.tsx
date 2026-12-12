import { useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { stateLabel, type QueueEntry } from "../../lib/pageReviewQueue";
import {
  ACTIVE_MARKER_HEIGHT,
  EDGE_HEIGHT,
  MARKER_HEIGHT,
  MORE_HEIGHT,
  layoutRail,
  type PinPositionsStore,
} from "../../lib/marginRail";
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
 * rendered but those numbers. The last report is held by the page renderer
 * (`positions`), so a rail that mounts late draws at once.
 *
 * The rail navigates; it never composes. The current comment's marker offers
 * "Reply / Resolve", which opens the comment bar (the one place to reply);
 * while the bar is open on it the marker stays compact.
 */

export type PageMarginRailOpener =
  | { kind: "marker"; id: string }
  | { kind: "group"; ids: readonly string[] };

export interface PageMarginRailControl {
  focusOpener: (opener: PageMarginRailOpener, onScreen: (button: HTMLButtonElement) => boolean) => boolean;
}

export interface PageMarginRailProps {
  controlRef?: RefObject<PageMarginRailControl | null>;
  entries: readonly QueueEntry[];
  activeId: string | null;
  /** The comment bar is open (on `activeId`): its marker stays compact. */
  stepperOpen?: boolean;
  iframeRef: RefObject<HTMLIFrameElement | null>;
  /** The frame's last pin-positions report, held by the page renderer. */
  positions: PinPositionsStore;
  /** The key of the pin list last sent to the frame: older reports are ignored. */
  pinsKey: string;
  /** A marker was picked; `inView` = its anchor is on screen in the frame. */
  onPick: (id: string, inView: boolean) => void;
  /** Open the comment bar on this comment (Reply / Resolve live there).
   *  `keyboard` = activated from the keyboard: focus goes into the bar and
   *  comes back to the rail when it closes. */
  onOpen: (id: string, keyboard: boolean) => void;
  /** Open the comment bar on a "+n more" group, so every comment it counts
   *  can be stepped to. */
  onOpenGroup: (ids: string[], keyboard: boolean) => void;
  /** What the bar offers here: the marker's action names only these (a
   *  read-only page gets a neutral "View thread"). */
  canReply?: boolean;
  canResolve?: boolean;
}

/** A click with no pointer behind it (Enter / Space on the button). */
const fromKeyboard = (e: { detail: number }) => e.detail === 0;

function snippet(text: string, n: number): string {
  const t = text.trim().replace(/\s+/g, " ");
  return t.length > n ? `${t.slice(0, n)}…` : t;
}

export function PageMarginRail({
  controlRef,
  entries,
  activeId,
  stepperOpen = false,
  iframeRef,
  positions: store,
  pinsKey,
  onPick,
  onOpen,
  onOpenGroup,
  canReply = true,
  canResolve = true,
}: PageMarginRailProps) {
  const act = canReply && canResolve ? "Reply / Resolve" : canResolve ? "Resolve" : canReply ? "Reply" : null;
  const rootRef = useRef<HTMLElement>(null);
  const moreRef = useRef<HTMLButtonElement>(null);
  const positions = useSyncExternalStore(store.subscribe, store.get, store.get);
  const [box, setBox] = useState<{ offset: number; band: number }>({ offset: 0, band: 0 });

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

  // The current comment's marker is expanded unless the bar is open on it.
  const expandedId = stepperOpen ? null : activeId;
  const layout = useMemo(() => {
    const items = entries.map((e) => {
      const t = current?.tops[e.index];
      const h = current?.heights[e.index];
      const gone = e.missing || (current !== null && (t === null || t === undefined));
      return {
        id: e.comment.id,
        // Unknown until the frame reports: neither placed nor in the footer.
        top: gone ? null : typeof t === "number" ? t : Number.NaN,
        height: typeof h === "number" ? h : 0,
        size: e.comment.id === expandedId ? ACTIVE_MARKER_HEIGHT : MARKER_HEIGHT,
      };
    });
    const known = items.filter((i) => !Number.isNaN(i.top as number));
    return layoutRail(known, Math.max(0, box.band), { keep: activeId });
  }, [entries, current, activeId, expandedId, box.band]);

  useImperativeHandle(controlRef, (): PageMarginRailControl => ({
    focusOpener(opener, onScreen) {
      let targets: (HTMLButtonElement | null | undefined)[];
      if (opener.kind === "group") {
        // Opening or stepping can promote a group member into a marker. The
        // overflow button still represents the opener if they share a member.
        if (!layout.more?.ids.some((id) => opener.ids.includes(id))) return false;
        targets = [moreRef.current];
      } else {
        const marker = Array.from(rootRef.current?.querySelectorAll<HTMLElement>('[data-testid="page-margin-marker"]') ?? [])
          .find((el) => el.dataset.commentId === opener.id);
        targets = [
          marker?.querySelector<HTMLButtonElement>('[data-testid="page-margin-open"]'),
          marker?.querySelector<HTMLButtonElement>("button"),
        ];
      }
      const target = targets.find((button) => button && onScreen(button));
      target?.focus({ preventScroll: true });
      return !!target && document.activeElement === target;
    },
  }), [layout.more]);

  const inView = (id: string) => layout.placed.some((p) => p.id === id);
  const label = (e: QueueEntry) => `Comment ${e.index + 1}: ${snippet(e.comment.content, 80)}`;
  const moreNames = (ids: string[]) => {
    const first = byId[ids[0]!];
    return first ? `comment ${first.index + 1}` : "the first";
  };
  /** ↑ / ↓: the nearest anchor past that edge (layoutRail orders them so). */
  const jump = (ids: string[]) => {
    const id = ids[0];
    if (id) onPick(id, false);
  };

  const marker = (e: QueueEntry, y: number | null) => {
    const active = e.comment.id === activeId;
    const expanded = e.comment.id === expandedId;
    const chip = stateLabel(e.state);
    return (
      <div
        key={e.comment.id}
        className={`${y === null ? "relative" : "absolute left-0 right-0"} rounded border text-left overflow-hidden ${
          active ? "border-accent-blue ring-1 ring-accent-blue bg-accent-blue-dim/20" : "border-border-default bg-surface-elevated"
        } ${e.state.kind === "addressed" ? "opacity-75" : ""}`}
        style={{ ...(y === null ? {} : { top: y }), height: expanded ? ACTIVE_MARKER_HEIGHT : MARKER_HEIGHT }}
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
          className={`w-full flex gap-1.5 px-1.5 py-1 text-left hover:bg-surface-primary/40 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent-blue ${expanded ? "items-start" : "items-center h-full"}`}
        >
          <PinDot n={e.index + 1} state={e.state} />
          <span className="flex-1 min-w-0">
            {expanded && <span className="block text-2xs font-semibold text-text-muted">{chip.text}</span>}
            <span className={`text-2xs text-text-primary break-words ${expanded ? "line-clamp-3" : "line-clamp-1"}`}>{e.comment.content}</span>
          </span>
        </button>
        {expanded && (
          <div className="absolute bottom-1 right-1.5">
            <button
              type="button"
              onClick={(ev) => onOpen(e.comment.id, fromKeyboard(ev))}
              aria-label={
                act
                  ? `${act.replace(" / ", " or ")} comment ${e.index + 1} in the comment bar`
                  : `View the thread of comment ${e.index + 1} in the comment bar`
              }
              title={act ? `Opens it in the comment bar: ${act.replace(" / ", ", ")}, the whole thread` : "Opens it in the comment bar: the whole thread"}
              className="px-1.5 py-0.5 rounded border border-border-default text-2xs text-text-secondary hover:bg-surface-primary focus:outline-none focus-visible:ring-2 focus-visible:ring-accent-blue"
              data-testid="page-margin-open"
            >
              {act ? `${act} ↓` : "View thread ↓"}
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
            onClick={() => jump(layout.above)}
            style={{ height: EDGE_HEIGHT - 4 }}
            className="absolute top-0 left-0 right-0 rounded border border-border-default text-2xs text-text-secondary hover:bg-surface-elevated"
            data-testid="page-margin-above"
          >
            ↑ {layout.above.length} above
          </button>
        )}
        {layout.placed.map((p) => (byId[p.id] ? marker(byId[p.id]!, p.y) : null))}
        {layout.more && (
          <button
            type="button"
            ref={moreRef}
            onClick={(ev) => onOpenGroup(layout.more!.ids, fromKeyboard(ev))}
            style={{ top: layout.more.y, height: MORE_HEIGHT }}
            aria-label={`${layout.more.ids.length} more ${layout.more.ids.length === 1 ? "comment" : "comments"} here: open ${moreNames(layout.more.ids)} in the comment bar`}
            title="No room for them all beside the page: open the first in the comment bar and step through them all"
            className="absolute left-0 right-0 rounded border border-dashed border-border-default text-2xs text-text-secondary bg-surface-elevated hover:bg-surface-primary focus:outline-none focus-visible:ring-2 focus-visible:ring-accent-blue"
            data-testid="page-margin-more"
          >
            +{layout.more.ids.length} more
          </button>
        )}
        {layout.below.length > 0 && (
          <button
            type="button"
            onClick={() => jump(layout.below)}
            style={{ height: EDGE_HEIGHT - 4 }}
            className="absolute bottom-0 left-0 right-0 rounded border border-border-default text-2xs text-text-secondary hover:bg-surface-elevated"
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
