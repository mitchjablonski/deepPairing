/**
 * #858 stage 2 (variant B) — the margin rail's pure parts: when it fits, and
 * where each comment marker goes so it sits level with its anchor in the
 * frame without overlapping its neighbours.
 */

import type { PinPositions } from "./pageAnchorMessages";

/** Rail column width (px; Tailwind w-52). */
export const MARGIN_RAIL_WIDTH = 208;
/** The narrowest the frame may get before the rail is dropped (px). */
export const MARGIN_RAIL_MIN_FRAME = 720;
/** The same beside the review column, which already lists every comment: the
 *  page's width comes first, so the markers need a really wide panel. */
export const MARGIN_RAIL_MIN_FRAME_WITH_REVIEW = 956;
const REVIEW_RAIL_WIDTH = 288; // 18rem
const GRID_GAP = 12; // gap-3

/** Collapsed and active marker heights (px; the markers are drawn at exactly these). */
export const MARKER_HEIGHT = 40;
export const ACTIVE_MARKER_HEIGHT = 104;
export const MARKER_GAP = 6;

/** Is there room for the margin rail beside a frame of at least MIN_FRAME,
 *  given the panel width and whether the review column shows? */
export function marginRailFits(width: number, cols: { reviewRail: boolean }): boolean {
  if (!(width > 0)) return false;
  const need =
    (cols.reviewRail ? MARGIN_RAIL_MIN_FRAME_WITH_REVIEW : MARGIN_RAIL_MIN_FRAME) +
    MARGIN_RAIL_WIDTH + GRID_GAP +
    (cols.reviewRail ? REVIEW_RAIL_WIDTH + GRID_GAP : 0);
  return width >= need;
}

/** The "+n more" group's height (px). */
export const MORE_HEIGHT = 24;
/** The "↑ n above" / "↓ n below" buttons' band (px). */
export const EDGE_HEIGHT = 28;

export interface RailInput {
  id: string;
  /** The anchor's top in the frame viewport (px), null = not on the page. */
  top: number | null;
  height: number;
  /** Marker height to reserve. */
  size: number;
}

export interface RailLayout {
  /** Markers in view, top-down, with their y inside the band. */
  placed: { id: string; y: number }[];
  /** In view but no room for a marker: one "+n more" group at `y`
   *  (null = none), its comments in page order. */
  more: { y: number; ids: string[] } | null;
  /** Anchors scrolled above / below the frame's viewport, NEAREST FIRST:
   *  `above[0]` is the one just above the top edge, `below[0]` the one just
   *  below the bottom edge (whatever order the comments were written in). */
  above: string[];
  below: string[];
  /** Comments with no drawn anchor (the footer group). */
  missing: string[];
}

/**
 * Lay markers out beside a frame `band` px tall.
 *
 * Classification is against the frame itself: an anchor any part of which
 * is inside 0..band is in view, whatever the rail draws at its edges. Only
 * then is placement constrained: the "↑ above" / "↓ below" buttons reserve
 * their band (only when shown), and markers are packed into what's left —
 * each as close to its anchor's top as it can get, never overlapping.
 *
 * When they don't all fit, the `keep` marker (the current comment) always
 * gets its place, then the others top-down while room is left, and the rest
 * are grouped into one "+n more" entry placed where the first of them would
 * have gone.
 */
export function layoutRail(
  items: readonly RailInput[],
  band: number,
  opts: { gap?: number; keep?: string | null } = {},
): RailLayout {
  const gap = opts.gap ?? MARKER_GAP;
  const out: RailLayout = { placed: [], more: null, above: [], below: [], missing: [] };
  const inView: { id: string; want: number; size: number; order: number }[] = [];
  const above: { id: string; edge: number; order: number }[] = [];
  const below: { id: string; edge: number; order: number }[] = [];
  items.forEach((it, order) => {
    if (it.top === null) return void out.missing.push(it.id);
    const bottom = it.top + Math.max(it.height, 1);
    if (bottom <= 0) return void above.push({ id: it.id, edge: -bottom, order });
    if (it.top >= band) return void below.push({ id: it.id, edge: it.top - band, order });
    inView.push({ id: it.id, want: it.top, size: it.size, order });
  });
  // Distance from the viewport edge to the anchor's nearest edge.
  const nearest = (a: { edge: number; order: number }, b: { edge: number; order: number }) => a.edge - b.edge || a.order - b.order;
  out.above = above.sort(nearest).map((a) => a.id);
  out.below = below.sort(nearest).map((b) => b.id);
  const lo = out.above.length > 0 ? EDGE_HEIGHT : 0;
  const hi = Math.max(lo, band - (out.below.length > 0 ? EDGE_HEIGHT : 0));
  const room = hi - lo;
  inView.sort((a, b) => a.want - b.want || a.order - b.order);

  // Which markers get a place: the kept one first, then top-down.
  const priority = [
    ...inView.filter((m) => m.id === opts.keep),
    ...inView.filter((m) => m.id !== opts.keep),
  ];
  const kept = new Set<string>();
  let used = 0;
  for (let i = 0; i < priority.length; i++) {
    const m = priority[i]!;
    const next = used + (kept.size > 0 ? gap : 0) + m.size;
    const left = priority.length - i - 1;
    const withMore = next + (left > 0 ? gap + MORE_HEIGHT : 0);
    if (kept.size > 0 && withMore > room) break;
    kept.add(m.id);
    used = next;
  }
  const hidden = inView.filter((m) => !kept.has(m.id));
  type Slot = { id: string | null; want: number; size: number };
  const slots: Slot[] = inView.filter((m) => kept.has(m.id)).map((m) => ({ id: m.id, want: m.want, size: m.size }));
  if (hidden.length > 0) {
    slots.push({ id: null, want: hidden[0]!.want, size: MORE_HEIGHT });
    slots.sort((a, b) => a.want - b.want);
  }
  const ys = slots.map((m) => Math.max(lo, m.want));
  for (let i = 1; i < ys.length; i++) ys[i] = Math.max(ys[i]!, ys[i - 1]! + slots[i - 1]!.size + gap);
  for (let i = ys.length - 1; i >= 0; i--) {
    const limit = i === ys.length - 1 ? hi - slots[i]!.size : ys[i + 1]! - gap - slots[i]!.size;
    ys[i] = Math.max(lo, Math.min(ys[i]!, limit));
  }
  slots.forEach((s, i) => {
    const y = Math.round(ys[i]!);
    if (s.id === null) out.more = { y, ids: hidden.sort((a, b) => a.order - b.order).map((m) => m.id) };
    else out.placed.push({ id: s.id, y });
  });
  return out;
}

/**
 * The frame's last valid pin-positions report, held by the page renderer
 * (not the rail) so a rail that mounts later — the panel widened past the
 * threshold, a filter changed — draws at once: the frame only reports when
 * its geometry changes, so a rail listening for itself would stay blank.
 * A tiny external store, so a scroll report re-renders the rail alone.
 */
export interface PinPositionsStore {
  get: () => PinPositions | null;
  set: (p: PinPositions | null) => void;
  subscribe: (fn: () => void) => () => void;
}

export function createPinPositionsStore(): PinPositionsStore {
  let current: PinPositions | null = null;
  const subs = new Set<() => void>();
  return {
    get: () => current,
    set: (p) => {
      if (p === current) return;
      current = p;
      for (const fn of [...subs]) fn();
    },
    subscribe: (fn) => {
      subs.add(fn);
      return () => void subs.delete(fn);
    },
  };
}

/**
 * Is a pin on screen? `y` is its top in the window and `height` its box
 * (at least a pin's 16px). It counts only where the frame's own box, the
 * review's visible box and the space above the docked bar (`barTop`) all
 * overlap it by at least 8px — a pin scrolled out of a frame that is itself
 * on screen is not visible, whatever the review viewport says.
 */
export function pinVisible(
  y: number,
  height: number,
  frame: { top: number; bottom: number },
  view: { top: number; bottom: number; barTop: number | null },
): boolean {
  const lo = Math.max(frame.top, view.top);
  const hi = Math.min(frame.bottom, view.bottom, view.barTop ?? Infinity);
  const h = Math.max(height, 16);
  return Math.min(y + h, hi) - Math.max(y, lo) >= 8;
}
