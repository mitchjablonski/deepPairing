import { useEffect, useState, type MouseEvent } from "react";
import {
  askLabel,
  groupInbox,
  inboxAge,
  inboxDestination,
  kindLabel,
  type Inbox,
  type InboxItem,
} from "../lib/inbox";

/**
 * #848 — the cross-project inbox, variant A: the project switcher's dropdown
 * leads with everything waiting on you, grouped "Blocking an agent" /
 * "Review when you can" / "Offline projects", with the project list below.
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
  const dest = inboxDestination(item);
  const clickable = dest.kind !== "offline";
  const age = inboxAge(item.createdAt, now);
  const hint =
    dest.kind === "here"
      ? "Opens here"
      : dest.kind === "peer"
        ? dest.focus
          ? `Opens in ${item.projectName}'s companion (new tab)`
          : `Opens ${item.projectName}'s companion (new tab); its daemon (v${item.version ?? "?"}) has no focus view`
        : `Offline: start Claude Code in ${item.projectName} to act`;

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
        {dest.kind === "peer" && !dest.focus && (
          <span className="block text-2xs text-text-muted italic mt-0.5">
            older daemon{item.version ? ` (v${item.version})` : ""} · opens the full companion
          </span>
        )}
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
  if (dest.kind === "offline") {
    return (
      <div
        className={`${base} cursor-default opacity-80`}
        aria-disabled="true"
        data-testid="inbox-row"
        data-artifact-id={item.artifactId}
        data-dest="offline"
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
        href={dest.href}
        onClick={onClick}
        title={hint}
        className={`${base} hover:bg-surface-hover cursor-pointer`}
        data-testid="inbox-row"
        data-artifact-id={item.artifactId}
        data-dest="here"
      >
        {inner}
      </a>
    );
  }
  // Another project: a real link in a NEW, isolated tab (noopener, noreferrer)
  // — never a navigation of this tab, so no composer draft here is lost.
  return (
    <a
      href={dest.href}
      target="_blank"
      rel="noopener noreferrer"
      onClick={onNavigate}
      title={hint}
      className={`${base} hover:bg-surface-hover cursor-pointer`}
      data-testid="inbox-row"
      data-artifact-id={item.artifactId}
      data-dest="peer"
    >
      {inner}
    </a>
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
          key={`${i.projectRoot}::${i.sessionId}::${i.artifactId}`}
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
  projectCount: number;
  loadedAt: number | null;
  loading: boolean;
  error: string | null;
  onRefresh: () => void;
  onOpenHere: (item: InboxItem) => boolean;
  onNavigate: () => void;
}) {
  const now = useNow();
  const groups = groupInbox(inbox, settledHere);
  const empty = groups.blocking.length + groups.review.length + groups.offline.length === 0;
  const t = inbox?.totals;
  return (
    <div data-testid="inbox-panel">
      <div className="px-3 py-2 flex items-center justify-between gap-2 border-b border-border-subtle">
        <span className="text-xs font-semibold text-text-primary">
          Needs you
          {count > 0 && (
            <span className="text-text-muted font-normal">
              {" "}· {count} across {projectCount} project{projectCount === 1 ? "" : "s"}
            </span>
          )}
        </span>
        <span className="text-2xs text-text-muted whitespace-nowrap">
          {loading && !inbox ? "loading…" : freshness(loadedAt, now)}
          {" · "}
          <button
            type="button"
            onClick={onRefresh}
            disabled={loading}
            className="underline hover:text-text-primary cursor-pointer disabled:opacity-50"
            data-testid="inbox-refresh"
          >
            refresh
          </button>
        </span>
      </div>
      {error && (
        <div className="px-3 py-1.5 text-2xs text-accent-red border-b border-border-subtle" role="status">
          Couldn't refresh the inbox{inbox ? "; showing the last list" : ""}.
        </div>
      )}
      <div className="overflow-y-auto overscroll-contain max-h-[min(55vh,480px)]" data-testid="inbox-list">
        {empty ? (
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
            <Group title="Blocking an agent" items={groups.blocking} now={now} onOpenHere={onOpenHere} onNavigate={onNavigate} />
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
