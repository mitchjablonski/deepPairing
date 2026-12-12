import { create } from "zustand";

/**
 * #858 — the page review's ONE "current comment", shared by every surface
 * that navigates comments: the list under (or beside) the frame, the
 * floating stepper (variant A, `]` / `[`), a pin clicked in the frame, and
 * later the margin rail (variant B). Each surface reads `activeId` to draw
 * its highlight and calls an action here to move it; nobody keeps its own
 * copy, so stepping moves the rail's highlight and clicking a rail card moves
 * the stepper.
 *
 * Keyed by page artifact id (`Record`, never `Map`). The frame itself is not
 * touched here: a move that should scroll the frame bumps `nonce`, and the
 * page renderer (PageArtifact) answers each bump by asking the sandboxed
 * frame to bring the active comment's pin into view. A future surface that
 * wants the frame to follow calls `jumpTo` (which bumps it); one that only
 * mirrors the selection calls `highlight` (which doesn't).
 */

/** Who moved the current comment last. */
export type CommentNavOrigin = "list" | "step" | "pin" | "rail";

export interface CommentNavEntry {
  /** Root comment ids in the order the reviewer steps through them (the
   *  list's visible order, under its filter). Owned by the page renderer. */
  order: string[];
  /** The current comment, or null. May be missing from `order` for a moment
   *  (you resolved it and the Open filter hid it): it stays current until
   *  you move on, and `lastIndex` says where it was. */
  activeId: string | null;
  /** The position `activeId` last had in `order`: where a step resumes
   *  once it has dropped out. -1 = none yet. */
  lastIndex: number;
  /** The floating stepper is shown. */
  stepperOpen: boolean;
  origin: CommentNavOrigin | null;
  /** The review scroller's scrollTop when the stepper was opened from the
   *  list: "← List" goes back to it. null = not entered from the list. */
  listScrollTop: number | null;
  /** The row the stepper was entered from ("← List" focuses it). */
  entryId: string | null;
  /** Bumped by each move that should scroll the frame to the active pin. */
  nonce: number;
}

export const EMPTY_COMMENT_NAV: CommentNavEntry = Object.freeze({
  order: [],
  activeId: null,
  lastIndex: -1,
  stepperOpen: false,
  origin: null,
  listScrollTop: null,
  entryId: null,
  nonce: 0,
}) as CommentNavEntry;

/** The current comment's position in the step order, or -1. */
export function activeIndex(entry: CommentNavEntry): number {
  return entry.activeId === null ? -1 : entry.order.indexOf(entry.activeId);
}

/** The id one step from the current comment, wrapping at the ends; null when
 *  there is nothing to step to. Nothing current → the first (or, stepping
 *  back, the last). A current comment that dropped out of the order resumes
 *  from where it was: forward lands on whatever now holds its old position. */
export function stepTarget(entry: CommentNavEntry, dir: 1 | -1): string | null {
  const { order } = entry;
  const n = order.length;
  if (n === 0) return null;
  const at = activeIndex(entry);
  if (at >= 0) return order[(at + dir + n) % n]!;
  if (entry.activeId !== null && entry.lastIndex >= 0) {
    // Forward: whatever now sits at its old position (past the end → wrap
    // to the first). Back: the one before that position.
    const i = dir === 1 ? (entry.lastIndex >= n ? 0 : entry.lastIndex) : entry.lastIndex - 1;
    return order[(i + n) % n]!;
  }
  return order[dir === 1 ? 0 : n - 1]!;
}

function sameIds(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

interface CommentNavState {
  byArtifact: Record<string, CommentNavEntry>;
  /** The page whose comment bar has its reply box open (null = none). The
   *  general "Message the agent" box steps back meanwhile, so a comment
   *  open on the page has one place to reply. */
  replyingIn: string | null;
  /** The comment bar's reply box opened (`on`) or closed on this page. */
  setReplying: (artifactId: string, on: boolean) => void;
  /** Set the step order (the page renderer, whenever its visible list changes). */
  setOrder: (artifactId: string, ids: readonly string[]) => void;
  /** Make `id` current and scroll the frame to it. `open` shows the stepper;
   *  `listScrollTop` (entering from the list) is kept for "← List". */
  jumpTo: (
    artifactId: string,
    id: string,
    opts?: { origin?: CommentNavOrigin; open?: boolean; listScrollTop?: number | null },
  ) => void;
  /** Step to the next / previous comment, scroll the frame to it and show
   *  the stepper. Returns the new current id (null: nothing to step to). */
  step: (artifactId: string, dir: 1 | -1, origin?: CommentNavOrigin) => string | null;
  /** Make `id` current WITHOUT scrolling the frame (a pin clicked in the
   *  frame: the reviewer is already looking at it). null clears it. */
  highlight: (artifactId: string, id: string | null, origin?: CommentNavOrigin) => void;
  /** Ask the frame to scroll to the current comment again (the stepper grew). */
  refocus: (artifactId: string) => void;
  /** Correct the saved list position (the list was held in place by
   *  scrolling after a composer above it closed). */
  saveListScroll: (artifactId: string, top: number) => void;
  /** Hide the stepper; the current comment stays highlighted in the list. */
  closeStepper: (artifactId: string) => void;
  /** Forget a page's navigation (another page took its place). */
  reset: (artifactId: string) => void;
}

export const useCommentNavStore = create<CommentNavState>((set, get) => {
  const entryOf = (artifactId: string): CommentNavEntry => get().byArtifact[artifactId] ?? EMPTY_COMMENT_NAV;
  const put = (artifactId: string, next: CommentNavEntry) =>
    set((s) => ({ byArtifact: { ...s.byArtifact, [artifactId]: next } }));
  return {
    byArtifact: {},
    replyingIn: null,
    setReplying: (artifactId, on) => {
      const cur = get().replyingIn;
      if (on ? cur === artifactId : cur !== artifactId) return;
      set({ replyingIn: on ? artifactId : null });
    },
    setOrder: (artifactId, ids) => {
      const e = entryOf(artifactId);
      if (sameIds(e.order, ids)) return;
      const order = [...ids];
      const at = e.activeId === null ? -1 : order.indexOf(e.activeId);
      put(artifactId, { ...e, order, lastIndex: at >= 0 ? at : e.lastIndex });
    },
    jumpTo: (artifactId, id, opts = {}) => {
      const e = entryOf(artifactId);
      const at = e.order.indexOf(id);
      put(artifactId, {
        ...e,
        activeId: id,
        lastIndex: at >= 0 ? at : e.lastIndex,
        origin: opts.origin ?? e.origin,
        stepperOpen: opts.open ?? e.stepperOpen,
        listScrollTop: opts.listScrollTop !== undefined ? opts.listScrollTop : e.listScrollTop,
        entryId: opts.listScrollTop !== undefined ? id : e.entryId,
        nonce: e.nonce + 1,
      });
    },
    step: (artifactId, dir, origin = "step") => {
      const e = entryOf(artifactId);
      const id = stepTarget(e, dir);
      if (id === null) return null;
      put(artifactId, {
        ...e,
        activeId: id,
        lastIndex: e.order.indexOf(id),
        origin,
        stepperOpen: true,
        nonce: e.nonce + 1,
      });
      return id;
    },
    highlight: (artifactId, id, origin) => {
      const e = entryOf(artifactId);
      if (e.activeId === id && (origin === undefined || e.origin === origin)) return;
      const at = id === null ? -1 : e.order.indexOf(id);
      put(artifactId, {
        ...e,
        activeId: id,
        lastIndex: at >= 0 ? at : id === null ? -1 : e.lastIndex,
        origin: origin ?? e.origin,
        ...(id === null ? { stepperOpen: false, listScrollTop: null, entryId: null } : {}),
      });
    },
    refocus: (artifactId) => {
      const e = entryOf(artifactId);
      if (e.activeId === null) return;
      put(artifactId, { ...e, nonce: e.nonce + 1 });
    },
    saveListScroll: (artifactId, top) => {
      const e = entryOf(artifactId);
      if (e.listScrollTop === null || e.listScrollTop === top) return;
      put(artifactId, { ...e, listScrollTop: top });
    },
    closeStepper: (artifactId) => {
      const e = entryOf(artifactId);
      if (!e.stepperOpen && e.listScrollTop === null) return;
      put(artifactId, { ...e, stepperOpen: false, listScrollTop: null, entryId: null });
    },
    reset: (artifactId) =>
      set((s) => {
        if (!(artifactId in s.byArtifact)) return s;
        const { [artifactId]: _gone, ...rest } = s.byArtifact;
        return { byArtifact: rest };
      }),
  };
});

/** One page's navigation state (a stable empty entry until it has one). */
export function useCommentNav(artifactId: string): CommentNavEntry {
  return useCommentNavStore((s) => s.byArtifact[artifactId] ?? EMPTY_COMMENT_NAV);
}

/**
 * Where (as a fraction of the frame's own height, from its top) to put the
 * active pin so it is on screen and clear of the stepper: a quarter of the
 * way down the part of the frame you can see above the bar (well inside its
 * upper 65%), capped at 0.9, the most the annotator accepts. `viewport` is
 * the box of the review's scroller (sticky headers and the message box
 * outside it hide the rest).
 * `visible` is false when less than `minVisible` px of the frame is on
 * screen (scrolled away to the list): the fraction then assumes the whole
 * frame, so "Show on page" lands on the pin already in place.
 */
export function frameFocusFraction(
  frame: { top: number; bottom: number },
  viewport: { top: number; bottom: number },
  barTop: number | null,
  minVisible = 96,
): { at: number; visible: boolean } {
  const height = frame.bottom - frame.top;
  if (!(height > 0)) return { at: 0.25, visible: false };
  const top = Math.max(frame.top, viewport.top);
  const bottom = Math.min(frame.bottom, viewport.bottom, barTop ?? Infinity);
  const shown = bottom - top;
  if (shown < minVisible) return { at: 0.25, visible: false };
  const at = (top - frame.top + shown * 0.25) / height;
  return { at: Math.round(Math.min(Math.max(at, 0), 0.9) * 1000) / 1000, visible: true };
}

/** The element that scrolls `el` vertically (the review pane, or the page). */
export function scrollParentOf(el: Element | null): HTMLElement | null {
  for (let n = el?.parentElement ?? null; n; n = n.parentElement) {
    const oy = typeof getComputedStyle === "function" ? getComputedStyle(n).overflowY : "";
    if ((oy === "auto" || oy === "scroll") && n.scrollHeight > n.clientHeight) return n;
  }
  return (typeof document !== "undefined" ? (document.scrollingElement as HTMLElement | null) : null) ?? null;
}
