import { useEffect, useState, type MouseEvent } from "react";
import { useInboxStore } from "../stores/inbox";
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
  const loadedAt = useInboxStore((s) => s.loadedAt);
  const [checking, setChecking] = useState(false);
  // The click-time check said no: disabled until the next successful read.
  const [refused, setRefused] = useState(false);
  // The click-time check said yes: an explicit link the human clicks THEMSELF
  // (a real user gesture — never a script-opened tab a popup blocker can eat).
  const [verifiedAt, setVerifiedAt] = useState<number | null>(null);
  useEffect(() => {
    // A fresh inbox read is a fresh chance: refused rows recover, and an old
    // verification is not carried over to new data.
    setRefused(false);
    setVerifiedAt(null);
  }, [loadedAt]);
  useEffect(() => {
    if (verifiedAt === null) return;
    const t = setTimeout(() => setVerifiedAt(null), VERIFIED_LINK_TTL_MS);
    return () => clearTimeout(t);
  }, [verifiedAt]);
  const linked = inboxDestination(item);
  const dest = linked.kind === "peer" && refused ? ({ kind: "unverified" } as const) : linked;
  const clickable = dest.kind === "here" || dest.kind === "peer";
  const age = inboxAge(item.createdAt, now);
  const hint =
    dest.kind === "here"
      ? "Opens here"
      : dest.kind === "peer"
        ? `Opens in ${item.projectName}'s companion (new tab)`
        : dest.kind === "unverified"
          ? refused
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
        className={`${base} cursor-default opacity-80`}
        aria-disabled="true"
        data-testid="inbox-row"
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
  // Another project, in two steps so no path skips the click-time check:
  //  1. the row is a button: this page's daemon probes that port NOW (still
  //     the expected project, still enforcing the deep-link project check);
  //  2. only then does the row offer a real link, opened by the human's own
  //     click in a NEW, isolated tab (noopener, noreferrer). The panel stays
  //     open meanwhile, so nothing is lost if they don't follow it. The
  //     destination re-checks `project=` before it binds anything.
  const href = dest.href;
  if (verifiedAt !== null) {
    return (
      <div
        className={`${base} bg-surface-hover/50`}
        data-testid="inbox-row"
        data-artifact-id={item.artifactId}
        data-dest="peer-verified"
      >
        <span className="flex-1 min-w-0 flex flex-col gap-1">
          <span className="flex items-start gap-2">{inner}</span>
          <a
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            onClick={onNavigate}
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
    if (checking) return;
    setChecking(true);
    const ok = await verifyPeer(item);
    setChecking(false);
    if (ok) setVerifiedAt(Date.now());
    else setRefused(true);
  };
  return (
    <button
      type="button"
      onClick={() => void check()}
      disabled={checking}
      aria-busy={checking}
      title={hint}
      className={`${base} hover:bg-surface-hover cursor-pointer disabled:cursor-progress`}
      data-testid="inbox-row"
      data-artifact-id={item.artifactId}
      data-dest="peer"
    >
      {inner}
      {checking && <span className="text-2xs text-text-muted self-center shrink-0" role="status">checking…</span>}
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
      <div className="sticky top-0 z-10 bg-surface-elevated px-3 py-2 flex items-center justify-between gap-2 border-b border-border-subtle">
        <span className="text-xs font-semibold text-text-primary">
          Needs you
          {count > 0 && !inbox?.countsOnly && (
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
