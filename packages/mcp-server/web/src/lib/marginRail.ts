/**
 * #858 stage 2 (variant B) — the margin rail's pure parts: when it fits, and
 * where each comment marker goes so it sits level with its anchor in the
 * frame without overlapping its neighbours.
 */

/** Rail column width (px; Tailwind w-52). */
export const MARGIN_RAIL_WIDTH = 208;
/** The narrowest the frame may get before the rail is dropped (px). */
export const MARGIN_RAIL_MIN_FRAME = 720;
const OUTLINE_WIDTH = 224; // 14rem
const REVIEW_RAIL_WIDTH = 288; // 18rem
const GRID_GAP = 12; // gap-3

/** Collapsed and active marker heights (px; the markers are drawn at exactly these). */
export const MARKER_HEIGHT = 40;
export const ACTIVE_MARKER_HEIGHT = 104;
export const MARKER_GAP = 6;

/** Is there room for the margin rail beside a frame of at least MIN_FRAME,
 *  given the panel width and the other columns showing? */
export function marginRailFits(width: number, cols: { outline: boolean; reviewRail: boolean }): boolean {
  if (!(width > 0)) return false;
  const need =
    MARGIN_RAIL_MIN_FRAME +
    MARGIN_RAIL_WIDTH + GRID_GAP +
    (cols.outline ? OUTLINE_WIDTH + GRID_GAP : 0) +
    (cols.reviewRail ? REVIEW_RAIL_WIDTH + GRID_GAP : 0);
  return width >= need;
}

export interface RailInput {
  id: string;
  /** The anchor's top in the frame viewport (px), null = not on the page. */
  top: number | null;
  height: number;
  /** Marker height to reserve. */
  size: number;
}

export interface RailLayout {
  /** Markers in view, top-down, with their y inside the rail band. */
  placed: { id: string; y: number }[];
  /** Anchors scrolled above / below the frame's viewport, in page order. */
  above: string[];
  below: string[];
  /** Comments with no drawn anchor (the footer group). */
  missing: string[];
}

/**
 * Lay markers out in a band `band` px tall (the frame's height): each wants
 * the y of its anchor's top; collisions push later markers down, and a
 * second pass pulls them back up from the bottom edge so none spill past the
 * band. Anchors outside the frame's viewport become above / below counts.
 */
export function layoutRail(items: readonly RailInput[], band: number, gap = MARKER_GAP): RailLayout {
  const out: RailLayout = { placed: [], above: [], below: [], missing: [] };
  const inView: { id: string; want: number; size: number; order: number }[] = [];
  items.forEach((it, order) => {
    if (it.top === null) return void out.missing.push(it.id);
    if (it.top + Math.max(it.height, 1) <= 0) return void out.above.push(it.id);
    if (it.top >= band) return void out.below.push(it.id);
    inView.push({ id: it.id, want: Math.max(0, it.top), size: it.size, order });
  });
  inView.sort((a, b) => a.want - b.want || a.order - b.order);
  const ys = inView.map((m) => m.want);
  for (let i = 1; i < ys.length; i++) ys[i] = Math.max(ys[i]!, ys[i - 1]! + inView[i - 1]!.size + gap);
  for (let i = ys.length - 1; i >= 0; i--) {
    const limit = i === ys.length - 1 ? band - inView[i]!.size : ys[i + 1]! - gap - inView[i]!.size;
    ys[i] = Math.max(0, Math.min(ys[i]!, limit));
  }
  out.placed = inView.map((m, i) => ({ id: m.id, y: Math.round(ys[i]!) }));
  return out;
}
