import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";

/**
 * PROTOTYPE — #858 comment navigation in page review, visuals only. DO NOT MERGE.
 *
 * Reached only via `/?proto=comment-nav&variant=a|b|c[&active=N][&theme=light|dark]`.
 * App() returns this before LiveApp mounts, so no store, socket or fetch runs.
 * The page is a plain div standing in for the sandboxed frame, and every
 * comment is FAKE fixture data.
 *
 * Today (main): in the "below" layout, which is what you get on a phone and on
 * a laptop with the sidebar and outline open, clicking a queue row opens the
 * thread composer between the frame and the queue. That pushes the list down,
 * the frame scrolls to the pin, and on a phone the review scroller also jumps
 * up. You lose your place in the list.
 *
 *   A — stepper: a floating "‹ 2 of 5 ›" bar (] / [) that scrolls the anchor
 *       into view. The reply opens in the bar, so the list never moves.
 *   B — margin rail: each comment sits in a right rail level with its anchor.
 *       Scrolling the page is the navigation. On a phone, cards go inline
 *       under their block.
 *   C — jump + return: the list stays where it is today; a jump leaves a
 *       sticky "Back to comments" chip that restores the list's scroll
 *       position, with ‹ › to keep stepping.
 */

type State = "open" | "addressed";
interface FakeComment { n: number; block: string; quote: string; text: string; state: State; replies: number; age: string }
interface Block { id: string; tag: "h1" | "h2" | "p" | "li"; text: string }

const BLOCKS: Block[] = [
  { id: "b-title", tag: "h1", text: "Cache invalidation options" },
  { id: "b-intro", tag: "p", text: "We need to pick how the edge cache learns that an entry is stale. Three options are on the table, each with a different staleness window and a different operational cost. This page lays them out and makes a recommendation." },
  { id: "b-ctx", tag: "p", text: "Today every product page is cached at the edge for five minutes. Support tickets about stale prices cluster around flash sales, when prices change several times an hour." },
  { id: "b-h-opt", tag: "h2", text: "Options" },
  { id: "b-ttl", tag: "p", text: "TTL expiry. Keep the current model but drop the TTL to 60 seconds. Simple to ship; entries can still be stale for up to a minute, and origin load rises roughly fivefold." },
  { id: "b-purge", tag: "p", text: "Purge on write. The pricing service publishes a purge for every changed SKU. Fresh within about a second, but every write fans out to all 40 edge locations." },
  { id: "b-ver", tag: "p", text: "Versioned keys. Put a price version in the cache key so a new price is a new entry. Never stale, but every caller has to learn the key scheme." },
  { id: "b-h-trade", tag: "h2", text: "Tradeoffs" },
  { id: "b-trade1", tag: "p", text: "Staleness: TTL up to 60s, purge about 1s, versioned none. Cost: TTL raises origin load, purge raises write fan-out, versioned raises caller churn." },
  { id: "b-trade2", tag: "p", text: "Rollback is easiest for TTL (a config change), harder for purge (the publisher must stay up), and hardest for versioned keys (callers depend on the scheme)." },
  { id: "b-h-rec", tag: "h2", text: "Recommendation" },
  { id: "b-rec", tag: "p", text: "Start with TTL expiry at 60 seconds and add purge-on-write for the pricing service only. Revisit versioned keys if stale prices still show up in support tickets after a month." },
  { id: "b-risk", tag: "p", text: "Main risk: the purge publisher becomes a dependency of every price change. If it is down, prices fall back to the 60 second TTL, which is no worse than option one." },
  { id: "b-next", tag: "p", text: "Next steps: load-test origin at 5x, add a purge dashboard, and write the runbook for a stuck purge queue." },
];

const COMMENTS: FakeComment[] = [
  { n: 1, block: "b-ctx", quote: "Support tickets about stale prices", text: "Do we have the ticket count? A number here would make the case.", state: "open", replies: 0, age: "12m" },
  { n: 2, block: "b-ttl", quote: "origin load rises roughly fivefold", text: "Fivefold from what baseline? Origin is already at 60% at peak.", state: "open", replies: 1, age: "10m" },
  { n: 3, block: "b-purge", quote: "all 40 edge locations", text: "Is the fan-out per SKU or batched? Batching changes the math a lot.", state: "addressed", replies: 2, age: "9m" },
  { n: 4, block: "b-trade2", quote: "hardest for versioned keys", text: "Agree. Worth saying that versioned keys are a one-way door.", state: "open", replies: 0, age: "6m" },
  { n: 5, block: "b-risk", quote: "the purge publisher becomes a dependency", text: "Can price writes succeed if the publisher is down? Spell out the failure mode.", state: "open", replies: 0, age: "2m" },
];

const params = () => (typeof window === "undefined" ? new URLSearchParams() : new URLSearchParams(window.location.search));
const useNarrow = () => {
  const [narrow, setNarrow] = useState(() => typeof window !== "undefined" && window.innerWidth < 768);
  useEffect(() => {
    const on = () => setNarrow(window.innerWidth < 768);
    window.addEventListener("resize", on);
    return () => window.removeEventListener("resize", on);
  }, []);
  return narrow;
};

function Kbd({ children }: { children: ReactNode }) {
  return <kbd className="px-1 py-px rounded border border-border-default bg-surface-primary font-mono text-[10px] text-text-muted">{children}</kbd>;
}

function StateChip({ state }: { state: State }) {
  return state === "open"
    ? <span className="text-2xs font-semibold text-accent-blue">Open</span>
    : <span className="text-2xs font-semibold text-text-muted">Addressed</span>;
}

function PinDot({ c, active }: { c: FakeComment; active?: boolean }) {
  return (
    <span className={`inline-flex items-center justify-center w-5 h-5 rounded-full text-[11px] font-bold shrink-0 ${c.state === "open" ? "bg-accent-amber text-surface-primary" : "bg-text-muted text-surface-primary"} ${active ? "ring-2 ring-accent-blue ring-offset-1 ring-offset-surface-primary" : ""}`}>
      {c.n}
    </span>
  );
}

/** The stand-in for the sandboxed page frame: an authored-light page with
 *  amber pins on the anchored blocks; the active anchor gets a blue ring. */
function FakePage({ active, inline }: { active: number; inline?: (b: Block) => ReactNode }) {
  return (
    <article className="rounded border border-border-default bg-white text-[#1f2937] px-5 sm:px-10 py-6 sm:py-8 leading-relaxed" data-testid="proto-page">
      {BLOCKS.map((b) => {
        const c = COMMENTS.find((x) => x.block === b.id);
        const Tag = b.tag;
        const size = b.tag === "h1" ? "text-2xl font-bold mb-3" : b.tag === "h2" ? "text-lg font-bold mt-6 mb-2" : "text-[15px] mb-4";
        const ring = c
          ? c.n === active
            ? "outline outline-2 outline-[#2563eb] outline-offset-2 bg-[#eff6ff]"
            : `outline outline-2 ${c.state === "open" ? "outline-[#f59e0b]" : "outline-[#9ca3af]"} outline-offset-2`
          : "";
        return (
          <div key={b.id}>
            <div id={`proto-${b.id}`} className={`relative rounded-sm scroll-mt-24 scroll-mb-40 ${ring}`} data-anchor={c?.n}>
              {c && (
                <span className={`absolute -left-3 -top-3 inline-flex items-center justify-center w-5 h-5 rounded-full text-[11px] font-bold text-white ${c.state === "open" ? "bg-[#f59e0b]" : "bg-[#9ca3af]"}`}>
                  {c.n}
                </span>
              )}
              <Tag className={size}>{b.text}</Tag>
            </div>
            {inline?.(b)}
          </div>
        );
      })}
    </article>
  );
}

function ShellHeader({ variant, label }: { variant: string; label: string }) {
  return (
    <header className="sticky top-0 z-30 flex flex-wrap items-center gap-2 px-3 sm:px-4 py-2 border-b border-border-default bg-surface-primary/95 backdrop-blur">
      <span className="font-semibold text-sm text-text-primary">deepPairing</span>
      <span className="text-xs px-2 py-0.5 rounded border border-accent-blue/50 bg-accent-blue-dim text-accent-blue truncate max-w-[50vw]">Standalone review · Cache invalidation options</span>
      <span className="ml-auto text-2xs text-text-muted">Prototype {variant.toUpperCase()}: {label}</span>
    </header>
  );
}

/** The comment list as it is today (filters, rows), reused by A and C. */
function CommentList({ active, onPick, compact }: { active: number; onPick?: (n: number) => void; compact?: boolean }) {
  return (
    <section className="space-y-2" data-testid="proto-list" aria-label="Comments on the page">
      <div className="flex items-center gap-1.5 text-2xs">
        <span className="font-semibold uppercase tracking-wide text-text-muted mr-1">On the page</span>
        <span className="px-1.5 py-0.5 rounded border border-accent-blue text-text-primary">Open 4</span>
        <span className="px-1.5 py-0.5 rounded border border-border-default text-text-secondary">Addressed 1</span>
        <span className="px-1.5 py-0.5 rounded border border-border-default text-text-secondary">All 5</span>
      </div>
      {COMMENTS.map((c) => (
        <button
          key={c.n}
          type="button"
          onClick={() => onPick?.(c.n)}
          className={`w-full text-left flex gap-2.5 p-2.5 rounded-lg border ${c.n === active ? "border-accent-blue bg-accent-blue-dim" : "border-border-default bg-surface-elevated"}`}
        >
          <PinDot c={c} />
          <span className="min-w-0 space-y-0.5">
            <span className="flex items-center gap-2"><StateChip state={c.state} /><span className="text-2xs text-text-muted">{c.age} · {c.replies} {c.replies === 1 ? "reply" : "replies"}</span></span>
            {!compact && <span className="block text-2xs italic text-text-secondary truncate">“{c.quote}”</span>}
            <span className="block text-xs text-text-primary">{c.text}</span>
          </span>
        </button>
      ))}
    </section>
  );
}

function scrollToAnchor(n: number, block: ScrollLogicalPosition = "center") {
  const c = COMMENTS.find((x) => x.n === n);
  if (!c) return;
  document.getElementById(`proto-${c.block}`)?.scrollIntoView?.({ block });
}

// --- A: floating stepper ----------------------------------------------------

function VariantA({ initial }: { initial: number }) {
  const narrow = useNarrow();
  const [active, setActive] = useState(initial);
  const [replying, setReplying] = useState(params().get("reply") === "1");
  const c = COMMENTS.find((x) => x.n === active)!;
  const step = (d: 1 | -1) => setActive((n) => ((n - 1 + d + COMMENTS.length) % COMMENTS.length) + 1);
  useLayoutEffect(() => scrollToAnchor(active), [active]);
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if (e.key === "]") step(1);
      else if (e.key === "[") step(-1);
    };
    window.addEventListener("keydown", on);
    return () => window.removeEventListener("keydown", on);
  }, []);
  return (
    <>
      <main className="max-w-[1100px] mx-auto px-3 sm:px-6 pt-4 pb-56 space-y-6">
        <FakePage active={active} />
        <CommentList active={active} onPick={setActive} compact={narrow} />
      </main>
      <div
        className={`fixed z-40 ${narrow ? "left-0 right-0 bottom-0 rounded-t-xl border-t" : "left-1/2 -translate-x-1/2 bottom-5 w-[640px] rounded-xl border"} border-border-default bg-surface-elevated shadow-2xl`}
        data-testid="proto-stepper"
        role="region"
        aria-label="Comment stepper"
      >
        <div className="flex items-center gap-2 px-3 py-2">
          <button type="button" onClick={() => step(-1)} className="w-9 h-9 rounded-md border border-border-default text-text-secondary hover:bg-surface-primary" aria-label="Previous comment">‹</button>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 text-2xs text-text-muted">
              <PinDot c={c} />
              <span className="text-text-secondary font-medium">Comment {active} of {COMMENTS.length}</span>
              <StateChip state={c.state} />
              {!narrow && <span className="ml-auto flex items-center gap-1"><Kbd>[</Kbd><Kbd>]</Kbd> step · <Kbd>⏎</Kbd> reply</span>}
            </div>
            <p className="text-xs text-text-primary truncate mt-0.5">{c.text}</p>
          </div>
          <button type="button" onClick={() => step(1)} className="w-9 h-9 rounded-md border border-border-default text-text-secondary hover:bg-surface-primary" aria-label="Next comment">›</button>
        </div>
        {replying ? (
          <div className="px-3 pb-3 space-y-2 border-t border-border-default pt-2">
            <div className="text-2xs text-text-muted italic truncate">On “{c.quote}”</div>
            <div className="h-16 rounded-md border border-accent-blue bg-surface-primary px-2 py-1.5 text-xs text-text-muted">Reply to comment {active}… (⌘⏎ to send)</div>
            <div className="flex justify-end gap-2 text-2xs">
              <button type="button" onClick={() => setReplying(false)} className="px-2 py-1 rounded border border-border-default text-text-secondary">Cancel</button>
              <button type="button" className="px-2 py-1 rounded bg-accent-blue text-surface-primary font-semibold">Send</button>
            </div>
          </div>
        ) : (
          <div className="flex items-center gap-2 px-3 pb-2 text-2xs">
            <button type="button" onClick={() => setReplying(true)} className="px-2 py-1 rounded border border-border-default text-text-secondary">Reply</button>
            <button type="button" className="px-2 py-1 rounded border border-border-default text-text-secondary">Resolve</button>
            <span className="ml-auto text-text-muted">The list below stays where you left it</span>
          </div>
        )}
      </div>
    </>
  );
}

// --- B: margin rail ---------------------------------------------------------

function RailCard({ c, active, onPick }: { c: FakeComment; active: boolean; onPick: () => void }) {
  return (
    <div
      onClick={onPick}
      className={`rounded-lg border p-2.5 space-y-1 cursor-pointer ${active ? "border-accent-blue bg-surface-elevated shadow-lg" : "border-border-default bg-surface-elevated/70"}`}
      data-testid="proto-rail-card"
    >
      <div className="flex items-center gap-2 text-2xs text-text-muted">
        <PinDot c={c} active={active} />
        <StateChip state={c.state} />
        <span>{c.age}</span>
        {c.replies > 0 && <span className="ml-auto">{c.replies} {c.replies === 1 ? "reply" : "replies"}</span>}
      </div>
      <p className={`text-xs text-text-primary ${active ? "" : "line-clamp-2"}`}>{c.text}</p>
      {active && (
        <>
          <div className="h-12 rounded-md border border-border-default bg-surface-primary px-2 py-1.5 text-2xs text-text-muted">Reply… (⌘⏎ to send)</div>
          <div className="flex gap-2 text-2xs">
            <button type="button" className="px-2 py-0.5 rounded border border-border-default text-text-secondary">Resolve</button>
            <span className="ml-auto text-text-muted"><Kbd>[</Kbd> <Kbd>]</Kbd> step</span>
          </div>
        </>
      )}
    </div>
  );
}

function VariantB({ initial }: { initial: number }) {
  const narrow = useNarrow();
  const [active, setActive] = useState(initial);
  const wrapRef = useRef<HTMLDivElement>(null);
  const [tops, setTops] = useState<Record<number, number>>({});
  useLayoutEffect(() => {
    if (narrow) return;
    const wrap = wrapRef.current;
    if (!wrap) return;
    const base = wrap.getBoundingClientRect().top;
    // Each card sits level with its anchor, pushed down past the card above
    // (the active card is taller), so cards never overlap.
    const next: Record<number, number> = {};
    let floor = 0;
    for (const c of COMMENTS) {
      const el = document.getElementById(`proto-${c.block}`);
      const want = el ? el.getBoundingClientRect().top - base : floor;
      const top = Math.max(want, floor);
      next[c.n] = top;
      floor = top + (c.n === active ? 170 : 92) + 8;
    }
    setTops(next);
  }, [active, narrow]);
  useLayoutEffect(() => scrollToAnchor(active), [active]);
  if (narrow) {
    return (
      <main className="px-3 pt-4 pb-16">
        <FakePage
          active={active}
          inline={(b) => {
            const c = COMMENTS.find((x) => x.block === b.id);
            if (!c) return null;
            return (
              <div className="-mx-2 mb-4 font-sans">
                {c.n === active ? (
                  <RailCard c={c} active onPick={() => {}} />
                ) : (
                  <button type="button" onClick={() => setActive(c.n)} className="w-full flex items-center gap-2 rounded-md border border-border-default bg-surface-elevated px-2 py-1.5 text-left">
                    <PinDot c={c} />
                    <span className="text-2xs text-text-secondary truncate">{c.text}</span>
                  </button>
                )}
              </div>
            );
          }}
        />
      </main>
    );
  }
  return (
    <main className="max-w-[1180px] mx-auto px-6 pt-4 pb-24">
      <div ref={wrapRef} className="relative grid gap-6" style={{ gridTemplateColumns: "minmax(0,1fr) 300px" }}>
        <FakePage active={active} />
        <aside className="relative" aria-label="Comments beside their anchors">
          {COMMENTS.map((c) => (
            <div key={c.n} className="absolute left-0 right-0 transition-[top]" style={{ top: tops[c.n] ?? 0 }}>
              {/* the connector: a short tick pointing back at the anchor */}
              <span className={`absolute -left-6 top-3 w-6 h-px ${c.n === active ? "bg-accent-blue" : "bg-border-default"}`} />
              <RailCard c={c} active={c.n === active} onPick={() => setActive(c.n)} />
            </div>
          ))}
        </aside>
      </div>
    </main>
  );
}

// --- C: jump + return chip --------------------------------------------------

function VariantC({ initial }: { initial: number }) {
  const narrow = useNarrow();
  // `jumped` is set after a click in the list: the page scrolls to the anchor,
  // and the chip remembers where the list was.
  const [jumped, setJumped] = useState<number | null>(params().get("state") === "list" ? null : initial);
  const listY = useRef(0);
  const jump = (n: number) => {
    listY.current = window.scrollY;
    setJumped(n);
  };
  useLayoutEffect(() => {
    if (jumped !== null) scrollToAnchor(jumped, narrow ? "start" : "center");
    else document.querySelector("[data-testid='proto-list']")?.scrollIntoView?.({ block: "start" });
  }, [jumped, narrow]);
  const back = () => {
    setJumped(null);
    requestAnimationFrame(() => window.scrollTo({ top: listY.current }));
  };
  const step = (d: 1 | -1) => setJumped((n) => (((n ?? 1) - 1 + d + COMMENTS.length) % COMMENTS.length) + 1);
  const c = jumped !== null ? COMMENTS.find((x) => x.n === jumped)! : null;
  return (
    <>
      <main className="max-w-[1100px] mx-auto px-3 sm:px-6 pt-4 pb-40 space-y-6">
        <FakePage active={jumped ?? -1} />
        <CommentList active={jumped ?? -1} onPick={jump} compact={narrow} />
      </main>
      {c && (
        <div
          className={`fixed z-40 ${narrow ? "left-3 right-3 bottom-4" : "left-1/2 -translate-x-1/2 top-14"} flex items-center gap-2 rounded-full border border-accent-blue/60 bg-surface-elevated shadow-2xl pl-1.5 pr-2 py-1.5`}
          data-testid="proto-return-chip"
          role="region"
          aria-label="Back to comments"
        >
          <button type="button" onClick={back} className="flex items-center gap-1.5 rounded-full bg-accent-blue text-surface-primary text-xs font-semibold px-3 py-1.5">
            ↩ Back to comments <span className="hidden sm:inline font-mono text-[10px] opacity-80">Esc</span>
          </button>
          <PinDot c={c} />
          <span className="text-2xs text-text-secondary whitespace-nowrap">{c.n} of {COMMENTS.length}</span>
          <button type="button" onClick={() => step(-1)} className="w-7 h-7 rounded-full border border-border-default text-text-secondary" aria-label="Previous comment">‹</button>
          <button type="button" onClick={() => step(1)} className="w-7 h-7 rounded-full border border-border-default text-text-secondary" aria-label="Next comment">›</button>
        </div>
      )}
    </>
  );
}

const LABELS: Record<string, string> = { a: "floating stepper", b: "comments in a margin rail", c: "jump with a return chip" };

export default function CommentNavPrototype() {
  const p = params();
  const variant = (p.get("variant") ?? "a").toLowerCase();
  const active = Math.min(COMMENTS.length, Math.max(1, Number(p.get("active") ?? "2") || 2));
  useEffect(() => {
    document.documentElement.setAttribute("data-theme", p.get("theme") === "light" ? "light" : "dark");
  }, []);
  return (
    <div className="min-h-screen bg-surface-primary text-text-primary">
      <ShellHeader variant={variant} label={LABELS[variant] ?? LABELS.a!} />
      {variant === "b" ? <VariantB initial={active} /> : variant === "c" ? <VariantC initial={active} /> : <VariantA initial={active} />}
    </div>
  );
}
