import { useEffect, useState, type ReactNode } from "react";

/**
 * PROTOTYPE — cross-project inbox, visuals only. DO NOT MERGE.
 *
 * Reached only via `/?proto=inbox&variant=a|b|c[&theme=light|dark][&state=empty]`.
 * App() returns this before LiveApp mounts, so no store, socket or fetch runs:
 * every row below is FAKE data shaped like the read-model the design memo
 * (docs/design/cross-project-inbox.md) proposes — `/api/projects` (live port
 * map) joined with `/api/context-bank` (per-session pending items, from disk).
 *
 *   A — the project switcher's dropdown becomes the inbox (projects below it).
 *   B — a dedicated inbox view, opened from one header button.
 *   C — a slim persistent "needs you" rail on the left edge (top strip on phones).
 */

type Kind = "decision" | "plan" | "changeset" | "code_change" | "spec" | "research" | "page";
type Tier = "blocking" | "review";

interface FakeProject {
  root: string;
  label: string;
  port?: number;
  /** "live" — daemon answered the sweep. "offline" — registry knows it, no daemon. "old" — live, pre-focus-view daemon. */
  state: "live" | "offline" | "old";
  version?: string;
  self?: boolean;
  waitingOnAgent?: number;
}

interface FakeItem {
  id: string;
  project: string;
  session: string;
  worker?: string;
  kind: Kind;
  title: string;
  age: string;
  ageMin: number;
  stakes?: "high" | "medium" | "low";
  flag?: "possible-secret";
}

const PROJECTS: FakeProject[] = [
  { root: "~/src/auth-service", label: "auth-service", port: 3851, state: "live", self: true, version: "0.1.86" },
  { root: "~/src/billing-api", label: "billing-api", port: 3902, state: "live", version: "0.1.86", waitingOnAgent: 1 },
  { root: "~/src/mobile-app", label: "mobile-app", port: 3933, state: "old", version: "0.1.80", waitingOnAgent: 1 },
  { root: "~/src/docs-site", label: "docs-site", state: "offline" },
];

const ITEMS: FakeItem[] = [
  { id: "dec_idem", project: "billing-api", session: "Stripe webhook retries", worker: "api-agent", kind: "decision", stakes: "high", title: "Where should idempotency keys live?", age: "42m", ageMin: 42 },
  { id: "plan_ttl", project: "auth-service", session: "Auth refactor", kind: "plan", title: "Move the session-TTL refresh into the auth middleware", age: "18m", ageMin: 18 },
  { id: "cs_ledger", project: "billing-api", session: "Ledger migration", worker: "migrations", kind: "changeset", title: "Backfill ledger_entries.currency (4 files)", age: "7m", ageMin: 7, flag: "possible-secret" },
  { id: "spec_push", project: "mobile-app", session: "Push permissions", kind: "spec", title: "Ask for push permission after the first order", age: "3h", ageMin: 180 },
  { id: "res_audit", project: "auth-service", session: "Auth refactor", worker: "audit-agent", kind: "research", title: "Session store audit", age: "25m", ageMin: 25 },
  { id: "dec_docs", project: "docs-site", session: "Versioned docs", kind: "decision", stakes: "medium", title: "Versioned docs: subpaths or subdomains?", age: "2d", ageMin: 2880 },
];

const BLOCKING = new Set<Kind>(["decision", "plan", "changeset", "code_change"]);
const tierOf = (i: FakeItem): Tier => (BLOCKING.has(i.kind) ? "blocking" : "review");
const projectOf = (i: FakeItem) => PROJECTS.find((p) => p.label === i.project)!;

const KIND_LABEL: Record<Kind, string> = {
  decision: "Decision", plan: "Plan", changeset: "Changeset", code_change: "Code change", spec: "Spec", research: "Findings", page: "Page",
};
const KIND_ASK: Record<Kind, string> = {
  decision: "Pick an option", plan: "Approve or revise", changeset: "Review the change", code_change: "Review the change",
  spec: "Review", research: "Review findings", page: "Review",
};

/** The memo's ordering: actionable (live) first; blocking tier before review;
 *  oldest first inside a tier (the agent that has waited longest); id breaks ties.
 *  Offline-project items trail in their own group — real, but not clickable. */
function ordered(items: FakeItem[]) {
  const live = items.filter((i) => projectOf(i).state !== "offline");
  const offline = items.filter((i) => projectOf(i).state === "offline");
  const cmp = (a: FakeItem, b: FakeItem) =>
    (tierOf(a) === tierOf(b) ? 0 : tierOf(a) === "blocking" ? -1 : 1) || b.ageMin - a.ageMin || a.id.localeCompare(b.id);
  return { blocking: live.filter((i) => tierOf(i) === "blocking").sort(cmp), review: live.filter((i) => tierOf(i) === "review").sort(cmp), offline: offline.sort(cmp) };
}

function useParams() {
  const q = new URLSearchParams(window.location.search);
  const variant = (q.get("variant") ?? "a").toLowerCase();
  const theme = q.get("theme") === "light" ? "light" : "dark";
  const empty = q.get("state") === "empty";
  return { variant, theme, empty };
}

function useIsPhone() {
  const [phone, setPhone] = useState(() => window.innerWidth < 640);
  useEffect(() => {
    const on = () => setPhone(window.innerWidth < 640);
    window.addEventListener("resize", on);
    return () => window.removeEventListener("resize", on);
  }, []);
  return phone;
}

// ---------------------------------------------------------------------------
// Shared bits

function KindGlyph({ kind, stakes }: { kind: Kind; stakes?: FakeItem["stakes"] }) {
  const tone =
    kind === "decision" ? (stakes === "high" ? "bg-accent-red-dim text-accent-red" : "bg-accent-amber-dim text-accent-amber")
    : BLOCKING.has(kind) ? "bg-accent-blue-dim text-accent-blue"
    : "bg-accent-violet-dim text-accent-violet";
  const ch = kind === "decision" ? "?" : kind === "plan" ? "P" : kind === "changeset" || kind === "code_change" ? "Δ" : kind === "spec" ? "S" : "F";
  return <span aria-hidden className={`w-5 h-5 shrink-0 rounded text-[10px] font-bold flex items-center justify-center ${tone}`}>{ch}</span>;
}

function ProjectChip({ p, current }: { p: FakeProject; current?: boolean }) {
  return (
    <span className="inline-flex items-center gap-1 text-2xs font-medium text-text-secondary shrink-0 whitespace-nowrap">
      <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${p.state === "offline" ? "bg-text-muted" : "bg-accent-green"}`} />
      <span>{p.label}</span>
      {current && <span className="text-text-muted font-normal">· here</span>}
    </span>
  );
}

/** Where a click goes, said honestly: same project = in place (→), another
 *  live project = its own tab (↗), old daemon = full companion (↗, no focus
 *  view), offline = nothing (no pointer, the row says why). */
function destination(i: FakeItem): { glyph: string; hint: string; clickable: boolean } {
  const p = projectOf(i);
  if (p.state === "offline") return { glyph: "", hint: `Offline — start Claude Code in ${p.label} to act`, clickable: false };
  if (p.self) return { glyph: "→", hint: "Opens here", clickable: true };
  if (p.state === "old") return { glyph: "↗", hint: `Opens ${p.label}'s companion (daemon v${p.version} has no focus view)`, clickable: true };
  return { glyph: "↗", hint: `Opens in ${p.label}'s tab (focus view)`, clickable: true };
}

function Row({ i, dense = false, showProject = true }: { i: FakeItem; dense?: boolean; showProject?: boolean }) {
  const p = projectOf(i);
  const d = destination(i);
  const inner = (
    <>
      <KindGlyph kind={i.kind} stakes={i.stakes} />
      <span className="flex-1 min-w-0">
        <span className={`block truncate ${dense ? "text-xs" : "text-sm"} ${d.clickable ? "text-text-primary" : "text-text-muted"}`}>{i.title}</span>
        <span className="flex items-center gap-1.5 text-2xs text-text-muted min-w-0">
          {showProject && <ProjectChip p={p} current={p.self} />}
          {showProject && <span aria-hidden>·</span>}
          <span className="truncate">{i.session}</span>
          {i.worker && <><span aria-hidden>·</span><span className="font-mono truncate">{i.worker}</span></>}
        </span>
        {!d.clickable && <span className="block text-2xs text-text-muted italic mt-0.5">{d.hint}</span>}
        {p.state === "old" && <span className="block text-2xs text-text-muted italic mt-0.5">older daemon (v{p.version}) · opens the full companion</span>}
        {i.flag && <span className="inline-block mt-0.5 px-1 rounded text-[9px] font-semibold bg-accent-red-dim text-accent-red">possible secret</span>}
      </span>
      <span className="flex flex-col items-end shrink-0 gap-0.5">
        <span className="text-2xs text-text-muted tabular-nums">{i.age}</span>
        {d.clickable && <span className="text-xs text-text-secondary" aria-hidden>{d.glyph}</span>}
      </span>
    </>
  );
  const base = `w-full flex items-start gap-2 text-left ${dense ? "px-2.5 py-1.5" : "px-3 py-2"} rounded-md`;
  return d.clickable ? (
    <a href="#" onClick={(e) => e.preventDefault()} title={d.hint} className={`${base} hover:bg-surface-hover cursor-pointer`}>
      {inner}
    </a>
  ) : (
    <div className={`${base} cursor-default opacity-80`} aria-disabled="true">{inner}</div>
  );
}

function Group({ title, items, children, dense }: { title: string; items: FakeItem[]; children?: ReactNode; dense?: boolean }) {
  if (items.length === 0) return null;
  return (
    <section className="py-1">
      <h3 className="px-3 pt-1.5 pb-1 text-[9px] font-semibold text-text-muted uppercase tracking-wide">
        {title} <span className="tabular-nums">({items.length})</span>
      </h3>
      {items.map((i) => <Row key={i.id} i={i} dense={dense} />)}
      {children}
    </section>
  );
}

function WaitingOnAgentsFooter() {
  const n = PROJECTS.reduce((s, p) => s + (p.waitingOnAgent ?? 0), 0);
  return (
    <div className="px-3 py-1.5 border-t border-border-subtle text-2xs text-text-muted flex items-center gap-1.5">
      <span className="w-1.5 h-1.5 rounded-full bg-accent-violet" />
      {n} questions you asked are waiting on agents — not counted above
    </div>
  );
}

function Freshness() {
  return <span className="text-2xs text-text-muted">updated 12s ago · <button className="underline hover:text-text-primary cursor-pointer">refresh</button></span>;
}

function EmptyInbox() {
  return (
    <div className="px-4 py-6 text-center">
      <div className="text-sm text-text-primary">Nothing needs you</div>
      <div className="text-2xs text-text-muted mt-1">3 projects, 5 sessions checked · 1 project offline</div>
    </div>
  );
}

function InboxList({ empty, dense }: { empty: boolean; dense?: boolean }) {
  if (empty) return <EmptyInbox />;
  const g = ordered(ITEMS);
  return (
    <>
      <Group title="Blocking an agent" items={g.blocking} dense={dense} />
      <Group title="Review when you can" items={g.review} dense={dense} />
      <Group title="Offline projects" items={g.offline} dense={dense} />
    </>
  );
}

const total = (empty: boolean) => (empty ? 0 : ordered(ITEMS).blocking.length + ordered(ITEMS).review.length);

// ---------------------------------------------------------------------------
// The fake companion shell the variants sit in (not the real one: no stores).

function ShellHeader({ children, right }: { children?: ReactNode; right?: ReactNode }) {
  return (
    <header className="flex items-center justify-between px-3 sm:px-4 py-1.5 border-b border-border-default bg-surface-secondary relative z-30">
      <div className="flex items-center gap-2 sm:gap-3 min-w-0">
        <h1 className="text-sm font-bold shrink-0">deepPairing</h1>
        {children}
      </div>
      <div className="flex items-center gap-2 shrink-0 text-2xs text-text-muted">
        {right}
        <span className="hidden sm:inline">⌘K</span>
        <span className="w-6 h-6 rounded bg-surface-elevated border border-border-default flex items-center justify-center">⚙</span>
      </div>
    </header>
  );
}

function SwitcherButton({ badge, open, onClick, label = "auth-service" }: { badge: number; open?: boolean; onClick?: () => void; label?: string }) {
  return (
    <button
      onClick={onClick}
      aria-expanded={open}
      className={`flex items-center gap-1.5 px-2 py-1 rounded text-2xs border border-border-default text-text-secondary hover:text-text-primary transition-colors cursor-pointer ${open ? "bg-surface-hover" : "bg-surface-elevated"}`}
    >
      <span className="w-1.5 h-1.5 rounded-full bg-accent-green shrink-0" />
      <span className="font-medium max-w-[140px] truncate">{label}</span>
      {badge > 0 && <span className="ml-0.5 px-1.5 rounded-full bg-accent-amber text-surface-primary text-[10px] font-bold leading-tight">{badge}</span>}
      <span className="text-text-muted">▾</span>
    </button>
  );
}

function FakeWorkspace({ phone, leftPad = false }: { phone: boolean; leftPad?: boolean }) {
  return (
    <div className={`flex-1 flex min-h-0 ${leftPad ? "" : ""}`}>
      {!phone && (
        <aside className="w-64 border-r border-border-default bg-surface-secondary p-2 space-y-1">
          <div className="text-[9px] font-semibold text-text-muted uppercase tracking-wide px-2 py-1">Auth refactor</div>
          {["Move the session-TTL refresh into the auth middleware", "Session store audit", "Why sessions expire mid-checkout"].map((t, n) => (
            <div key={t} className={`px-2 py-1.5 rounded text-xs truncate ${n === 0 ? "bg-surface-active text-text-primary" : "text-text-secondary"}`}>{t}</div>
          ))}
        </aside>
      )}
      <main className="flex-1 min-w-0 flex flex-col">
        <div className="flex-1 overflow-hidden p-4 sm:p-6 space-y-3">
          <div className="text-2xs text-accent-blue font-semibold uppercase tracking-wide">Plan · draft</div>
          <div className="text-lg font-semibold">Move the session-TTL refresh into the auth middleware</div>
          {[92, 78, 85, 60, 70].map((w, n) => <div key={n} className="h-2.5 rounded bg-surface-elevated" style={{ width: `${w}%` }} />)}
          <div className="h-28 rounded-lg border border-border-subtle bg-surface-secondary" />
          {[88, 64, 75].map((w, n) => <div key={n} className="h-2.5 rounded bg-surface-elevated" style={{ width: `${w}%` }} />)}
        </div>
        <div className="border-t border-border-default p-2 sm:p-3 bg-surface-secondary">
          <div className="rounded-lg border border-border-default bg-surface-primary px-3 py-2 text-xs text-text-muted">Message Claude… (composer)</div>
        </div>
      </main>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Variant A — the switcher dropdown becomes the inbox.

function VariantA({ phone, empty }: { phone: boolean; empty: boolean }) {
  const [open, setOpen] = useState(true);
  const n = total(empty);
  const panel = (
    <div
      className={`${phone ? "fixed left-2 right-2 top-11" : "absolute left-0 top-full mt-1 w-[420px]"} z-50 bg-surface-elevated border border-border-default rounded-lg shadow-xl overflow-hidden flex flex-col max-h-[80vh]`}
      role="dialog" aria-label="Needs you, across projects"
    >
      <div className="px-3 py-2 flex items-center justify-between border-b border-border-subtle">
        <span className="text-xs font-semibold">Needs you <span className="text-text-muted font-normal">· {n} across {empty ? 3 : 3} projects</span></span>
        <Freshness />
      </div>
      <div className="overflow-y-auto">
        <InboxList empty={empty} dense />
      </div>
      {!empty && <WaitingOnAgentsFooter />}
      <div className="border-t border-border-default">
        <div className="px-3 pt-1.5 pb-1 text-[9px] font-semibold text-text-muted uppercase tracking-wide">Switch project</div>
        {PROJECTS.map((p) => (
          <div key={p.root} className={`flex items-center gap-2 px-3 py-1 text-xs ${p.self ? "bg-surface-hover text-text-primary" : p.state === "offline" ? "text-text-muted cursor-default" : "text-text-secondary hover:bg-surface-hover/60 cursor-pointer"}`}>
            <span className={`w-1.5 h-1.5 rounded-full ${p.state === "offline" ? "bg-text-muted" : p.self ? "bg-accent-green" : "bg-text-muted"}`} />
            <span className="flex-1 truncate">{p.label}</span>
            <span className="text-2xs text-text-muted font-mono">{p.state === "offline" ? "offline" : `:${p.port}`}</span>
          </div>
        ))}
      </div>
    </div>
  );
  return (
    <div className="h-screen flex flex-col bg-surface-primary text-text-primary">
      <ShellHeader>
        <div className="relative">
          <SwitcherButton badge={n} open={open} onClick={() => setOpen((v) => !v)} />
          {open && panel}
        </div>
      </ShellHeader>
      <div className="relative flex-1 flex min-h-0">
        {open && <div className="absolute inset-0 z-40 bg-black/10" onClick={() => setOpen(false)} />}
        <FakeWorkspace phone={phone} />
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Variant B — a dedicated inbox view.

function VariantB({ phone, empty }: { phone: boolean; empty: boolean }) {
  const n = total(empty);
  const g = ordered(ITEMS);
  return (
    <div className="h-screen flex flex-col bg-surface-primary text-text-primary">
      <ShellHeader>
        <SwitcherButton badge={0} />
        <span className="inline-flex items-center gap-1 px-2 py-1 rounded text-2xs border border-accent-amber/60 bg-accent-amber-dim text-text-primary font-medium">
          Inbox {n > 0 && <span className="px-1.5 rounded-full bg-accent-amber text-surface-primary text-[10px] font-bold leading-tight">{n}</span>}
        </span>
      </ShellHeader>
      <div className="flex-1 overflow-y-auto">
        <div className="max-w-3xl mx-auto px-3 sm:px-6 py-4 sm:py-6">
          <div className="flex items-baseline justify-between gap-3 mb-3">
            <div>
              <a href="#" onClick={(e) => e.preventDefault()} className="text-2xs text-text-muted hover:text-text-primary">← Back to auth-service</a>
              <h2 className="text-lg font-semibold mt-1">Needs you</h2>
              <p className="text-xs text-text-muted">{empty ? "Nothing is waiting on you in any project." : `${n} items across 3 live projects. Oldest first within each group.`}</p>
            </div>
            <Freshness />
          </div>
          {empty ? (
            <div className="rounded-lg border border-border-default bg-surface-secondary"><EmptyInbox /></div>
          ) : (
            <div className="space-y-4">
              {([["Blocking an agent", g.blocking, "The agent stops until you answer."], ["Review when you can", g.review, "The agent keeps working; it wants your read."], ["Offline projects", g.offline, "Read from disk. Start Claude Code there to act."]] as const).map(([title, items, sub]) =>
                items.length === 0 ? null : (
                  <section key={title} className="rounded-lg border border-border-default bg-surface-secondary overflow-hidden">
                    <header className="px-3 py-2 border-b border-border-subtle flex items-baseline justify-between gap-2">
                      <h3 className="text-xs font-semibold">{title} <span className="text-text-muted font-normal tabular-nums">({items.length})</span></h3>
                      {!phone && <span className="text-2xs text-text-muted">{sub}</span>}
                    </header>
                    <ul className="divide-y divide-border-subtle">
                      {items.map((i) => {
                        const p = projectOf(i);
                        const d = destination(i);
                        return (
                          <li key={i.id} className="px-3 py-2.5 flex items-center gap-3">
                            <KindGlyph kind={i.kind} stakes={i.stakes} />
                            <div className="flex-1 min-w-0">
                              <div className="flex items-center gap-1.5 text-2xs text-text-muted min-w-0">
                                <ProjectChip p={p} current={p.self} /><span aria-hidden>·</span>
                                <span className="truncate">{i.session}</span>
                                {i.worker && <><span aria-hidden>·</span><span className="font-mono truncate">{i.worker}</span></>}
                              </div>
                              <div className={`text-sm truncate ${d.clickable ? "" : "text-text-muted"}`}>{i.title}</div>
                              <div className="text-2xs text-text-muted">
                                {KIND_LABEL[i.kind]}{i.stakes === "high" ? " · high stakes" : ""} · {i.age} {d.clickable ? "" : `· ${d.hint}`}{p.state === "old" ? ` · older daemon (v${p.version}), opens the full companion` : ""}
                                {i.flag && <span className="ml-1.5 px-1 rounded text-[9px] font-semibold bg-accent-red-dim text-accent-red">possible secret</span>}
                              </div>
                            </div>
                            {d.clickable ? (
                              <a href="#" onClick={(e) => e.preventDefault()} title={d.hint}
                                 className="shrink-0 px-2.5 py-1 rounded text-xs border border-border-default bg-surface-elevated hover:bg-surface-hover cursor-pointer whitespace-nowrap">
                                {phone ? d.glyph : `${KIND_ASK[i.kind]} ${d.glyph}`}
                              </a>
                            ) : (
                              <span className="shrink-0 text-2xs text-text-muted">offline</span>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  </section>
                ),
              )}
              <div className="rounded-lg border border-border-subtle"><WaitingOnAgentsFooter /></div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Variant C — a slim persistent rail (desktop), a one-line strip (phone).

function VariantC({ phone, empty }: { phone: boolean; empty: boolean }) {
  const [expanded, setExpanded] = useState(true);
  const n = total(empty);
  const g = ordered(ITEMS);
  const head = !empty ? [...g.blocking, ...g.review][0] : null;
  if (phone) {
    return (
      <div className="h-screen flex flex-col bg-surface-primary text-text-primary">
        <ShellHeader><SwitcherButton badge={0} /></ShellHeader>
        <button onClick={() => setExpanded((v) => !v)} aria-expanded={expanded}
                className="flex items-center gap-2 px-3 py-1.5 border-b border-border-default bg-accent-amber-dim text-left cursor-pointer">
          <span className="text-[10px] font-bold uppercase tracking-wide text-accent-amber shrink-0">Needs you {n}</span>
          <span className="flex-1 min-w-0 text-2xs truncate">{head ? `${head.project} · ${head.title}` : "Nothing waiting in any project"}</span>
          <span className="text-text-muted text-xs">{expanded ? "▴" : "▾"}</span>
        </button>
        {expanded && (
          <div className="border-b border-border-default bg-surface-elevated max-h-[55vh] overflow-y-auto shadow-lg">
            <InboxList empty={empty} dense />
            {!empty && <WaitingOnAgentsFooter />}
          </div>
        )}
        <FakeWorkspace phone />
      </div>
    );
  }
  // Group by project for the rail: the rail answers "which project, how many",
  // expanded it lists the items in the same global order.
  const live = PROJECTS.map((p) => ({ p, count: empty ? 0 : ITEMS.filter((i) => i.project === p.label).length }));
  return (
    <div className="h-screen flex flex-col bg-surface-primary text-text-primary">
      <ShellHeader><SwitcherButton badge={0} /></ShellHeader>
      <div className="flex-1 flex min-h-0">
        <nav aria-label="Needs you, across projects" className={`${expanded ? "w-72" : "w-11"} shrink-0 border-r border-border-default bg-surface-secondary flex flex-col transition-[width]`}>
          <button onClick={() => setExpanded((v) => !v)} aria-expanded={expanded}
                  className="flex items-center gap-2 px-2.5 py-2 border-b border-border-subtle text-left cursor-pointer hover:bg-surface-hover"
                  title={expanded ? "Collapse" : "Expand the cross-project inbox"}>
            <span className={`w-6 h-6 rounded-full text-[11px] font-bold flex items-center justify-center shrink-0 ${n > 0 ? "bg-accent-amber text-surface-primary" : "bg-surface-elevated text-text-muted border border-border-default"}`}>{n > 0 ? n : "✓"}</span>
            {expanded && <span className="flex-1 text-xs font-semibold">Needs you</span>}
            {expanded && <span className="text-text-muted text-xs">«</span>}
          </button>
          {expanded ? (
            <div className="flex-1 overflow-y-auto">
              <InboxList empty={empty} dense />
              <div className="px-3 py-1"><Freshness /></div>
            </div>
          ) : (
            <div className="flex-1 flex flex-col items-center gap-2 py-2">
              {live.map(({ p, count }) => (
                <span key={p.root} title={`${p.label}: ${count} waiting`} className={`relative w-7 h-7 rounded text-[10px] font-bold flex items-center justify-center border ${p.self ? "border-accent-green" : "border-border-default"} ${p.state === "offline" ? "opacity-50" : ""}`}>
                  {p.label.slice(0, 2)}
                  {count > 0 && <span className="absolute -top-1 -right-1 px-1 rounded-full bg-accent-amber text-surface-primary text-[9px] leading-tight">{count}</span>}
                </span>
              ))}
            </div>
          )}
          {expanded && !empty && <WaitingOnAgentsFooter />}
        </nav>
        <FakeWorkspace phone={false} />
      </div>
    </div>
  );
}

export default function InboxPrototype() {
  const { variant, theme, empty } = useParams();
  const phone = useIsPhone();
  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    document.title = `Inbox prototype ${variant.toUpperCase()}`;
  }, [theme, variant]);
  const label = (
    <div className="fixed bottom-1 right-1 z-[100] px-1.5 py-0.5 rounded text-[9px] font-mono bg-black/60 text-white pointer-events-none">
      PROTOTYPE {variant.toUpperCase()} · fake data
    </div>
  );
  const body = variant === "b" ? <VariantB phone={phone} empty={empty} /> : variant === "c" ? <VariantC phone={phone} empty={empty} /> : <VariantA phone={phone} empty={empty} />;
  return <>{body}{label}</>;
}
