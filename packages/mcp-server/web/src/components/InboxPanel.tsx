import { useEffect, useLayoutEffect, useRef, useState, type FocusEvent, type MouseEvent } from "react";
import { useInboxStore } from "../stores/inbox";
import {
  askLabel,
  groupInbox,
  inboxAge,
  inboxDestination,
  inboxRowKey,
  kindLabel,
  type Inbox,
  type InboxItem,
} from "../lib/inbox";

/**
 * #848 — the cross-project inbox, variant A: the project switcher's dropdown
 * leads with everything waiting on you, grouped "Decisions and approvals" /
 * "Review when you can" / "Offline projects", with the project list below.
 *
 * Honest labels (attentionCopy.ts contract, Sol #620): the "blocking" tier is
 * inferred from the artifact TYPE, not from proof that an agent is stopped and
 * waiting, so the group is named for what the items are, not for a wait we
 * can't see. An offline row says nothing is serving it, without prescribing a
 * client (a standalone review has no Claude Code to start).
 *
 * Every string here (titles, project and session names, worker labels) is
 * rendered as React TEXT — it comes from other projects' files.
 *
 * Cursors are honest: → opens here, ↗ opens that project's companion in a new
 * tab, and an offline row has no pointer and says why.
 */

function KindGlyph({ item }: { item: InboxItem }) {
  const tone =
    item.type === "decision"
      ? item.stakes === "high"
        ? "bg-accent-red-dim text-accent-red"
        : "bg-accent-amber-dim text-accent-amber"
      : item.tier === "blocking"
        ? "bg-accent-blue-dim text-accent-blue"
        : "bg-accent-violet-dim text-accent-violet";
  const ch =
    item.type === "decision" ? "?"
    : item.type === "plan" ? "P"
    : item.type === "changeset" || item.type === "code_change" ? "Δ"
    : item.type === "spec" ? "S"
    : item.type === "page" ? "▤"
    : "F";
  return (
    <span
      aria-hidden
      className={`w-5 h-5 mt-0.5 shrink-0 rounded text-[10px] font-bold flex items-center justify-center ${tone}`}
    >
      {ch}
    </span>
  );
}

/** How long a click-time verification stays good for its link. */
const VERIFIED_LINK_TTL_MS = 20_000;

/** A session one-liner derived from this very item's title adds nothing. */
function echoesTitle(label: string, title: string): boolean {
  const a = label.replace(/…$/, "").trim().toLowerCase();
  const b = title.replace(/…$/, "").trim().toLowerCase();
  return a.length > 0 && (b.startsWith(a) || a.startsWith(b));
}

function Row({
  item,
  now,
  onOpenHere,
  onNavigate,
}: {
  item: InboxItem;
  now: number;
  onOpenHere: (item: InboxItem) => boolean;
  onNavigate: () => void;
}) {
  const verifyPeer = useInboxStore((s) => s.verifyPeer);
  const generation = useInboxStore((s) => s.generation);
  const linked = inboxDestination(item);
  // #848 (Sol) — every click-time result is bound to the EXACT destination it
  // checked: the full href (host, port, project hash, session, artifact) AND
  // the destination's epoch — the inbox generation since which the store has
  // seen this row's destination unchanged (stores/inbox.ts `destinations`).
  // Epochs advance per ACCEPTED read, not per render, so:
  //  - A verified link CARRIES FORWARD across reads while the href is
  //    unchanged (a 30s poll must not take the link away before the click).
  //  - Once a read changes the destination, every earlier outcome is dead for
  //    good — including A → B → A, even when React batches those reads into
  //    a single render.
  //  - A refusal holds only for the read it happened in, so a refresh retries.
  const rowKey = inboxRowKey(item);
  const binding = linked.kind === "peer" ? linked.href : null;
  const epoch = useInboxStore((s) => s.destinations[rowKey]?.since ?? -1);
  /** Is (epoch, href) still this row's current destination, per the store? */
  const stillCurrent = (e: number, href: string): boolean => {
    const st = useInboxStore.getState();
    const cur = st.inbox?.items.find((i) => inboxRowKey(i) === rowKey);
    const d = cur ? inboxDestination(cur) : null;
    return st.destinations[rowKey]?.since === e && d?.kind === "peer" && d.href === href;
  };
  const generationRef = useRef(generation);
  generationRef.current = generation;
  const [checking, setChecking] = useState<number | null>(null);
  const [refused, setRefused] = useState<{ epoch: number; generation: number } | null>(null);
  // The click-time check said yes: an explicit link the human clicks THEMSELF
  // (a real user gesture — never a script-opened tab a popup blocker can eat).
  // `at` lets the TTL survive re-renders without restarting.
  const [verified, setVerified] = useState<{ epoch: number; href: string; at: number } | null>(null);
  const isChecking = binding !== null && checking === epoch;
  const isRefused = binding !== null && refused?.epoch === epoch && refused.generation === generation;
  const verifiedHref = binding !== null && verified?.epoch === epoch && verified.href === binding ? binding : null;
  /**
   * The link is live only until its deadline and only for the destination it
   * was verified for — checked again at ACTIVATION, not only by the timer (a
   * throttled or late timer must never leave an expired link working).
   */
  /** Expired or no longer this row's destination: refuse, fall back to the check button. */
  const refuseStaleActivation = (e: MouseEvent<HTMLAnchorElement>): boolean => {
    if (linkStillGood()) return false;
    e.preventDefault();
    setVerified(null);
    return true;
  };
  const linkStillGood = (): boolean =>
    verified !== null && Date.now() < verified.at + VERIFIED_LINK_TTL_MS && stillCurrent(verified.epoch, verified.href);
  // FOCUS (Astra/Sol): the check button stays focusable while busy. When the
  // probe passes, focus moves to the new link ONLY if the button that started
  // it still has focus — Enter on A, Tab to B, A succeeds: focus stays on B.
  // When a FOCUSED link is retired (TTL, refresh, moved destination), focus
  // returns to the row instead of falling to <body>.
  const buttonRef = useRef<HTMLButtonElement>(null);
  const linkRef = useRef<HTMLAnchorElement>(null);
  const rowRef = useRef<HTMLElement | null>(null);
  const focusLinkRef = useRef(false);
  const restoreFocusRef = useRef(false);
  // Row-local half of the focus rule (the panel handles rows that unmount):
  // this row re-renders into a different element — check button → verified
  // link, link → button (TTL, refresh), button → disabled row (a failed
  // check) — and the focused node leaves the DOM. Note it during render (the
  // node is gone by the effect), and after commit put focus back on the
  // row's new element, only if focus actually dropped.
  if (typeof document !== "undefined" && rowRef.current && document.activeElement && rowRef.current.contains(document.activeElement)) {
    restoreFocusRef.current = true;
  }
  useLayoutEffect(() => {
    if (focusLinkRef.current && linkRef.current) {
      focusLinkRef.current = false;
      restoreFocusRef.current = false;
      // Only if nothing else took focus before this commit: the button that
      // started the check is gone, so focus has dropped to <body>.
      const active = document.activeElement;
      if (!active || active === document.body || !active.isConnected) linkRef.current.focus();
      return;
    }
    if (!restoreFocusRef.current) return;
    restoreFocusRef.current = false;
    const active = document.activeElement;
    if (active && active !== document.body && active.isConnected) return; // still placed
    rowRef.current?.focus();
  });
  const verifiedAt = verifiedHref !== null ? verified!.at : null;
  useEffect(() => {
    if (verifiedAt === null) return;
    const t = setTimeout(() => setVerified(null), Math.max(0, verifiedAt + VERIFIED_LINK_TTL_MS - Date.now()));
    return () => clearTimeout(t);
  }, [verifiedAt]);
  const dest = linked.kind === "peer" && isRefused ? ({ kind: "unverified" } as const) : linked;
  const clickable = dest.kind === "here" || dest.kind === "peer";
  const age = inboxAge(item.createdAt, now);
  const hint =
    dest.kind === "here"
      ? "Opens here"
      : dest.kind === "peer"
        ? `Opens in ${item.projectName}'s companion (new tab)`
        : dest.kind === "unverified"
          ? isRefused
            ? `Couldn't confirm ${item.projectName} still runs there. Refresh to retry, or open its companion to act`
            : `Open ${item.projectName}'s companion to act; its daemon can't confirm a direct link`
          : `Offline: nothing is serving ${item.projectName} right now; act on it once its companion is running again`;

  const inner = (
    <>
      <KindGlyph item={item} />
      <span className="flex-1 min-w-0">
        <span className={`block text-xs leading-snug break-words ${clickable ? "text-text-primary" : "text-text-muted"}`}>
          {item.title}
        </span>
        <span className="flex flex-wrap items-center gap-x-1.5 text-2xs text-text-muted min-w-0">
          <span className="inline-flex items-center gap-1 font-medium text-text-secondary whitespace-nowrap">
            <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${item.live ? "bg-accent-green" : "bg-text-muted"}`} />
            <span className="max-w-[140px] truncate">{item.projectName}</span>
            {item.isSelf && <span className="text-text-muted font-normal">· here</span>}
          </span>
          {item.sessionLabel && !echoesTitle(item.sessionLabel, item.title) && (
            <>
              <span aria-hidden>·</span>
              <span className="truncate max-w-[180px]">{item.sessionLabel}</span>
            </>
          )}
          {item.presentedBy && (
            <>
              <span aria-hidden>·</span>
              <span className="font-mono truncate max-w-[120px]">{item.presentedBy}</span>
            </>
          )}
        </span>
        <span className="flex flex-wrap items-center gap-1 mt-0.5">
          {clickable && (
            <span className="text-2xs text-text-secondary" data-testid="inbox-ask">
              {askLabel(item.type)}
            </span>
          )}
          {!clickable && <span className="text-2xs text-text-muted italic">{kindLabel(item.type)}</span>}
          {item.stakes === "high" && (
            <span className="px-1 rounded text-[9px] font-semibold bg-accent-red-dim text-accent-red">high stakes</span>
          )}
          {item.possibleSecret && (
            <span className="px-1 rounded text-[9px] font-semibold bg-accent-red-dim text-accent-red">possible secret</span>
          )}
          {item.demo && (
            <span className="px-1 rounded text-[9px] font-semibold bg-surface-hover text-text-muted">demo</span>
          )}
        </span>
        {!clickable && <span className="block text-2xs text-text-muted italic mt-0.5">{hint}</span>}
      </span>
      <span className="flex flex-col items-end shrink-0 gap-0.5">
        <span className="text-2xs text-text-muted tabular-nums">{age}</span>
        {clickable && (
          <span className="text-xs text-text-secondary" aria-hidden>
            {dest.kind === "here" ? "→" : "↗"}
          </span>
        )}
      </span>
    </>
  );

  const base = "w-full flex items-start gap-2 text-left px-3 py-1.5";
  if (dest.kind === "offline" || dest.kind === "unverified") {
    return (
      <div
        ref={(el) => { rowRef.current = el; }}
        tabIndex={-1}
        className={`${base} cursor-default opacity-80 focus:outline-none`}
        aria-disabled="true"
        data-testid="inbox-row"
        data-row-key={rowKey}
        data-artifact-id={item.artifactId}
        data-dest={dest.kind}
      >
        {inner}
      </div>
    );
  }
  if (dest.kind === "here") {
    const onClick = (e: MouseEvent<HTMLAnchorElement>) => {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
      if (onOpenHere(item)) e.preventDefault();
      else onNavigate();
    };
    return (
      <a
        ref={(el) => { rowRef.current = el; }}
        href={dest.href}
        onClick={onClick}
        title={hint}
        className={`${base} hover:bg-surface-hover cursor-pointer`}
        data-testid="inbox-row"
        data-row-key={rowKey}
        data-artifact-id={item.artifactId}
        data-dest="here"
      >
        {inner}
      </a>
    );
  }
  // Another project, in two steps so no path skips the click-time check:
  //  1. the row is a button: this page's daemon probes that port NOW (still
  //     the expected project, still enforcing the deep-link project check);
  //  2. only then does the row offer a real link, opened by the human's own
  //     click in a NEW, isolated tab (noopener, noreferrer). The panel stays
  //     open meanwhile, so nothing is lost if they don't follow it. The
  //     destination re-checks `project=` before it binds anything.
  if (verifiedHref !== null) {
    return (
      <div
        ref={(el) => { rowRef.current = el; }}
        tabIndex={-1}
        className={`${base} bg-surface-hover/50 focus:outline-none`}
        data-testid="inbox-row"
        data-row-key={rowKey}
        data-artifact-id={item.artifactId}
        data-dest="peer-verified"
      >
        <span className="flex-1 min-w-0 flex flex-col gap-1">
          <span className="flex items-start gap-2">{inner}</span>
          <a
            ref={linkRef}
            href={verifiedHref}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(e) => {
              if (refuseStaleActivation(e)) return;
              onNavigate();
            }}
            // Middle-click opens a tab too: same deadline/destination check.
            onAuxClick={(e) => {
              if (e.button === 1 && refuseStaleActivation(e)) return;
            }}
            className="self-start ml-7 px-2 py-0.5 rounded text-2xs font-medium bg-accent-blue-dim text-accent-blue hover:underline"
            data-testid="inbox-open-peer"
          >
            Open in {item.projectName} ↗
          </a>
        </span>
      </div>
    );
  }
  const check = async () => {
    const started = epoch;
    const href = binding;
    // In-flight guard: the button stays focusable (aria-disabled), so a
    // second activation while busy is a no-op here, not via `disabled`.
    if (href === null || checking === started) return;
    setChecking(started);
    // Probe exactly what this row shows now (port and hash from this item).
    const ok = await verifyPeer(item);
    // Stale completion: the destination changed (even if it later changed
    // back) while the probe ran. Its outcome is dead; drop it. (A row that
    // is gone entirely is unmounted; nothing applies.)
    setChecking((c) => (c === started ? null : c));
    if (!stillCurrent(started, href)) return;
    if (ok) {
      focusLinkRef.current = typeof document !== "undefined" && document.activeElement === buttonRef.current && buttonRef.current !== null;
      setVerified({ epoch: started, href, at: Date.now() });
    } else {
      setRefused({ epoch: started, generation: generationRef.current });
    }
  };
  return (
    <button
      ref={(el) => { buttonRef.current = el; rowRef.current = el; }}
      type="button"
      onClick={() => void check()}
      aria-disabled={isChecking || undefined}
      aria-busy={isChecking}
      title={hint}
      className={`${base} hover:bg-surface-hover cursor-pointer aria-disabled:cursor-progress`}
      data-testid="inbox-row"
      data-row-key={rowKey}
      data-artifact-id={item.artifactId}
      data-dest="peer"
    >
      {inner}
      {isChecking && <span className="text-2xs text-text-muted self-center shrink-0" role="status">checking…</span>}
    </button>
  );
}

function Group({
  title,
  items,
  now,
  onOpenHere,
  onNavigate,
}: {
  title: string;
  items: InboxItem[];
  now: number;
  onOpenHere: (item: InboxItem) => boolean;
  onNavigate: () => void;
}) {
  if (items.length === 0) return null;
  return (
    <section className="py-1" aria-label={title}>
      <h3 className="px-3 pt-1.5 pb-1 text-[9px] font-semibold text-text-muted uppercase tracking-wide">
        {title} <span className="tabular-nums">({items.length})</span>
      </h3>
      {items.map((i) => (
        <Row
          key={inboxRowKey(i)}
          item={i}
          now={now}
          onOpenHere={onOpenHere}
          onNavigate={onNavigate}
        />
      ))}
    </section>
  );
}

function useNow(intervalMs = 15_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return now;
}

function freshness(loadedAt: number | null, now: number): string {
  if (!loadedAt) return "";
  const s = Math.max(0, Math.round((now - loadedAt) / 1000));
  if (s < 5) return "updated just now";
  if (s < 90) return `updated ${s}s ago`;
  return `updated ${Math.round(s / 60)}m ago`;
}

export function InboxPanel({
  inbox,
  settledHere,
  count,
  projectCount,
  loadedAt,
  loading,
  error,
  onRefresh,
  onOpenHere,
  onNavigate,
}: {
  inbox: Inbox | null;
  settledHere: ReadonlySet<string>;
  count: number;
  /** null: not knowable from the rows (counts-only or a capped list). */
  projectCount: number | null;
  loadedAt: number | null;
  loading: boolean;
  error: string | null;
  onRefresh: () => void;
  onOpenHere: (item: InboxItem) => boolean;
  onNavigate: () => void;
}) {
  const now = useNow();
  const groups = groupInbox(inbox, settledHere);
  // #848 (Astra/Sol) — PANEL-level focus memory. A read can move a row to
  // another group (live → offline) or replace it, which UNMOUNTS the focused
  // element — a row-local restore never runs then. So: remember which row
  // holds focus; when that element leaves the DOM, keep the memory, and after
  // layout put focus back on the same row (wherever it now renders) or, if
  // it is gone, on Refresh. Only when focus actually DROPPED (to <body>):
  // focus the person moved to another control is never taken back.
  const panelRef = useRef<HTMLDivElement>(null);
  const focusedRowKey = useRef<string | null>(null);
  const onFocusIn = (e: FocusEvent<HTMLDivElement>) => {
    const row = (e.target as HTMLElement).closest?.("[data-row-key]");
    focusedRowKey.current = row?.getAttribute("data-row-key") ?? null;
  };
  const onFocusOut = (e: FocusEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    const next = e.relatedTarget as Node | null;
    if (next && panelRef.current?.contains(next)) return; // focusin records it
    // Removal (the row unmounted) keeps the memory for the restore below;
    // a real blur to elsewhere clears it. Decide after the commit settles.
    queueMicrotask(() => {
      if (target.isConnected) focusedRowKey.current = null;
    });
  };
  useLayoutEffect(() => {
    const key = focusedRowKey.current;
    if (key === null || !panelRef.current) return;
    const active = document.activeElement;
    if (active && active !== document.body && active.isConnected) return; // not dropped
    const rows = panelRef.current.querySelectorAll<HTMLElement>("[data-row-key]");
    const row = Array.from(rows).find((el) => el.getAttribute("data-row-key") === key);
    const fallback = panelRef.current.querySelector<HTMLElement>("[data-testid=inbox-refresh]");
    (row ?? fallback)?.focus();
    if (!row) focusedRowKey.current = null;
  });
  const empty = groups.blocking.length + groups.review.length + groups.offline.length === 0;
  const t = inbox?.totals;
  return (
    <div data-testid="inbox-panel" ref={panelRef} onFocus={onFocusIn} onBlur={onFocusOut}>
      <div className="sticky top-0 z-10 bg-surface-elevated px-3 py-2 flex items-center justify-between gap-2 border-b border-border-subtle">
        <span className="text-xs font-semibold text-text-primary">
          Needs you
          {count > 0 && !inbox?.countsOnly && (
            <span className="text-text-muted font-normal">
              {" "}· {count} across{" "}
              {projectCount === null ? "your projects" : `${projectCount} project${projectCount === 1 ? "" : "s"}`}
            </span>
          )}
        </span>
        <span className="text-2xs text-text-muted whitespace-nowrap">
          {loading && !inbox ? "loading…" : freshness(loadedAt, now)}
          {" · "}
          <button
            type="button"
            // aria-disabled + an in-flight guard, not `disabled`: Refresh is
            // the focus fallback when a focused row vanishes, and a disabled
            // button can't take focus while a read is in flight.
            onClick={() => {
              if (!loading) onRefresh();
            }}
            aria-disabled={loading || undefined}
            className="underline hover:text-text-primary cursor-pointer aria-disabled:opacity-50 aria-disabled:cursor-progress"
            data-testid="inbox-refresh"
          >
            refresh
          </button>
        </span>
      </div>
      {inbox?.countsOnly && (
        <div className="px-3 py-2 text-2xs text-text-secondary border-b border-border-subtle" data-testid="inbox-counts-only">
          {count > 0
            ? `${count} item${count === 1 ? "" : "s"} need${count === 1 ? "s" : ""} you across your projects. `
            : ""}
          Open the companion in a browser to see the details.
        </div>
      )}
      {error && (
        <div className="px-3 py-1.5 text-2xs text-accent-red border-b border-border-subtle" role="status">
          Couldn't refresh the inbox{inbox ? "; showing the last list" : ""}.
        </div>
      )}
      <div data-testid="inbox-list">
        {inbox?.countsOnly ? null : empty ? (
          <div className="px-4 py-5 text-center" data-testid="inbox-empty">
            <div className="text-sm text-text-primary">{inbox ? "Nothing needs you" : loading ? "Checking projects…" : "No inbox yet"}</div>
            {t && (
              <div className="text-2xs text-text-muted mt-1">
                {t.projectsChecked} project{t.projectsChecked === 1 ? "" : "s"}, {t.sessionsChecked} session
                {t.sessionsChecked === 1 ? "" : "s"} checked
                {t.offlineProjects > 0 ? ` · ${t.offlineProjects} offline` : ""}
              </div>
            )}
          </div>
        ) : (
          <>
            <Group title="Decisions and approvals" items={groups.blocking} now={now} onOpenHere={onOpenHere} onNavigate={onNavigate} />
            <Group title="Review when you can" items={groups.review} now={now} onOpenHere={onOpenHere} onNavigate={onNavigate} />
            <Group title="Offline projects" items={groups.offline} now={now} onOpenHere={onOpenHere} onNavigate={onNavigate} />
            {inbox?.truncated ? (
              <div className="px-3 py-1 text-2xs text-text-muted italic">
                {inbox.truncated} more not listed. Open a project to see all of its items.
              </div>
            ) : null}
          </>
        )}
        {inbox?.degradedProjects?.length ? (
          <div className="px-3 py-1 text-2xs text-text-muted italic" data-testid="inbox-degraded">
            Couldn't fully read: {inbox.degradedProjects.join(", ")}
          </div>
        ) : null}
      </div>
      {(t?.waitingOnAgent ?? 0) > 0 && (
        <div
          className="px-3 py-1.5 border-t border-border-subtle text-2xs text-text-muted flex items-center gap-1.5"
          data-testid="inbox-waiting-on-agents"
        >
          <span className="w-1.5 h-1.5 rounded-full bg-accent-violet shrink-0" />
          {t!.waitingOnAgent} question{t!.waitingOnAgent === 1 ? "" : "s"} you asked{" "}
          {t!.waitingOnAgent === 1 ? "is" : "are"} waiting on agents, not counted above
        </div>
      )}
    </div>
  );
}
