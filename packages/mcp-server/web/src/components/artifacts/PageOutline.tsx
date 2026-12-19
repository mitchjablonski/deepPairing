import { useEffect, useId, useRef, useState } from "react";
import type { PageOutlineHeading } from "../../lib/pageAnchorMessages";

/**
 * #714 gap 4 — the page's skim map: its h1–h3 headings as a clickable outline,
 * each with the open comments and changed blocks in that section and its
 * subsections (rolled up to the next heading of the same or higher level),
 * and the section the reader is in highlighted (reading progress).
 *
 * Everything shown is frame-reported text, a display-only hint, rendered as
 * React text nodes only. Clicking an entry only scrolls the frame.
 */

export interface PageOutlineProps {
  headings: PageOutlineHeading[];
  /** Open anchored comments per heading index, in that section only (up to
   *  the next heading of any level); the outline rolls them up. */
  commentCounts: number[];
  /** Changed blocks per heading index (from the version diff), section only. */
  changeCounts: number[];
  /** The section the reader is in (-1 = above the first heading). */
  active: number;
  onJump: (index: number) => void;
  /** #727 — while re-anchoring comment `moveHereFor`, each heading offers
   *  "Move here" (it only proposes the spot; the move is confirmed above the
   *  frame). */
  onMoveHere?: (index: number) => void;
  moveHereFor?: number;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export interface RolledCount {
  /** In this section and every subsection. */
  total: number;
  /** In this section only (before its first subheading). */
  own: number;
}

/** Roll per-section counts up: a heading's total includes every following
 *  heading of a deeper level, up to the next heading of the same or higher
 *  level. O(n²) over at most 200 headings. */
export function rollUpCounts(headings: ReadonlyArray<{ level: number }>, own: readonly number[]): RolledCount[] {
  return headings.map((h, i) => {
    const mine = own[i] ?? 0;
    let total = mine;
    for (let j = i + 1; j < headings.length && headings[j]!.level > h.level; j++) total += own[j] ?? 0;
    return { total, own: mine };
  });
}

/** "5 open comments (2 in this section, 3 in subsections)"; the parenthesis
 *  only when subsections contribute. */
function countLabel(c: RolledCount, one: string, many: string): string {
  if (c.total === 0) return "";
  const sub = c.total - c.own;
  return sub > 0 ? `${plural(c.total, one, many)} (${c.own} in this section, ${sub} in subsections)` : plural(c.total, one, many);
}

function OutlineList({ headings, commentCounts, changeCounts, active, onJump, onMoveHere, moveHereFor }: PageOutlineProps) {
  const minLevel = Math.min(...headings.map((h) => h.level));
  const commentRoll = rollUpCounts(headings, commentCounts);
  const changeRoll = rollUpCounts(headings, changeCounts);
  return (
    <ol className="space-y-0.5" data-testid="page-outline-list">
      {headings.map((h, i) => {
        const comments = commentRoll[i]!.total;
        const changes = changeRoll[i]!.total;
        const current = i === active;
        const label = [
          h.text,
          countLabel(commentRoll[i]!, "open comment", "open comments"),
          countLabel(changeRoll[i]!, "changed block", "changed blocks"),
          current ? "you are here" : "",
        ]
          .filter(Boolean)
          .join(", ");
        return (
          <li key={i} style={{ paddingLeft: `${(h.level - minLevel) * 0.75}rem` }} className={onMoveHere ? "flex items-center gap-1" : undefined}>
            <button
              type="button"
              onClick={() => onJump(i)}
              aria-current={current ? "location" : undefined}
              aria-label={`Go to ${label}`}
              title={h.text}
              className={`w-full flex items-center gap-1.5 text-left px-1.5 py-0.5 rounded text-2xs focus:outline-none focus-visible:ring-2 focus-visible:ring-accent-blue ${
                current
                  ? "bg-accent-blue-dim/40 text-text-primary font-semibold border-l-2 border-accent-blue"
                  : "text-text-secondary hover:bg-surface-elevated border-l-2 border-transparent"
              }`}
              data-testid="page-outline-entry"
              data-level={h.level}
            >
              <span className="flex-1 min-w-0 truncate">{h.text}</span>
              {comments > 0 && (
                <span
                  aria-hidden="true"
                  className="shrink-0 px-1 rounded-full bg-accent-amber text-[10px] font-semibold text-black"
                  data-testid="page-outline-comments"
                >
                  {comments}
                </span>
              )}
              {changes > 0 && (
                <span
                  aria-hidden="true"
                  className="shrink-0 px-1 rounded-full border border-accent-violet/60 text-[10px] font-semibold text-accent-violet"
                  data-testid="page-outline-changes"
                >
                  ~{changes}
                </span>
              )}
            </button>
            {onMoveHere && (
              <button
                type="button"
                onClick={() => onMoveHere(i)}
                aria-label={moveHereFor != null ? `Move comment ${moveHereFor} here: ${h.text}` : `Move here: ${h.text}`}
                title="Propose this section as the comment's new spot (you confirm next)"
                className="shrink-0 px-1 rounded border border-accent-amber/60 text-[10px] text-accent-amber hover:bg-surface-elevated focus:outline-none focus-visible:ring-2 focus-visible:ring-accent-blue pointer-coarse:min-h-[max(44px,2.75rem)]"
                data-testid="page-outline-move-here"
              >
                Move here
              </button>
            )}
          </li>
        );
      })}
    </ol>
  );
}

function progressLabel(active: number, total: number, headings: PageOutlineHeading[]): string {
  // The frame may report the active index for an outline that has since
  // changed: anything out of range reads as the top until it re-reports.
  const h = active >= 0 ? headings[active] : undefined;
  return h ? `Section ${active + 1} of ${total}: ${h.text}` : `Top of the page (${plural(total, "section", "sections")})`;
}

/**
 * The outline behind a button in the page's toolbar, so the page keeps the
 * width. The button names the section the reader is in, which keeps their
 * place visible on a long page with the outline closed.
 */
export function PageOutline(props: PageOutlineProps) {
  const { headings, active, onJump, onMoveHere } = props;
  const id = useId();
  const [open, setOpen] = useState(false);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!open) return;
    (popRef.current?.querySelector<HTMLElement>("[aria-current]") ?? popRef.current)?.focus?.();
    const close = () => setOpen(false);
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node | null;
      if (t && (popRef.current?.contains(t) || toggleRef.current?.contains(t))) return;
      close();
    };
    // A click inside the page never reaches this document; focus leaving for
    // the frame does.
    const onBlur = () => {
      if (document.activeElement?.tagName === "IFRAME") close();
    };
    document.addEventListener("pointerdown", onDown);
    window.addEventListener("blur", onBlur);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      window.removeEventListener("blur", onBlur);
    };
  }, [open]);
  if (headings.length === 0) return null;
  const progress = progressLabel(active, headings.length, headings);
  const here = active >= 0 ? headings[active] : undefined;
  return (
    <span
      className="relative inline-flex min-w-0"
      // On the wrapper, so Escape works from the button too and never reaches
      // the review around it (which would cancel a pending move).
      onKeyDown={(e) => {
        if (!open || e.key !== "Escape") return;
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        toggleRef.current?.focus?.();
      }}
      onBlur={(e) => {
        if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget)) setOpen(false);
      }}
    >
      <button
        ref={toggleRef}
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        aria-label={`Outline. ${progress}`}
        title={progress}
        // One width whatever the section is called: the name changes while you
        // scroll, and a wider button would wrap the toolbar and move the page.
        className="inline-flex items-center gap-1.5 w-48 2xl:w-80 max-w-full min-w-0 px-2 py-0.5 rounded border border-border-default bg-surface-elevated hover:bg-surface-hover text-text-primary font-medium pointer-coarse:min-h-[max(44px,2.75rem)]"
        data-testid="page-outline-toggle"
      >
        <span aria-hidden="true">☰</span>
        <span className="shrink-0">Outline</span>
        <span className="truncate font-normal text-text-muted" data-testid="page-outline-here">
          {here ? `${active + 1}/${headings.length} ${here.text}` : plural(headings.length, "section", "sections")}
        </span>
      </button>
      {open && (
        <nav
          ref={popRef}
          id={id}
          aria-label="Page outline"
          tabIndex={-1}
          className="fixed left-4 right-4 top-20 z-50 sm:absolute sm:left-0 sm:right-auto sm:top-full sm:mt-1 sm:z-30 sm:w-80 max-h-[60vh] overflow-y-auto p-2 rounded-lg border border-border-default bg-surface-elevated shadow-lg space-y-1 focus:outline-none"
          data-testid="page-outline"
        >
          <div className="px-1.5 text-[10px] text-text-muted" data-testid="page-outline-progress">
            {progress}
          </div>
          <OutlineList
            {...props}
            onJump={(i) => {
              // The page only scrolls; keep the keyboard where it was.
              toggleRef.current?.focus?.({ preventScroll: true });
              setOpen(false);
              onJump(i);
            }}
            onMoveHere={onMoveHere && ((i) => { setOpen(false); onMoveHere(i); })}
          />
        </nav>
      )}
    </span>
  );
}
