import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { scopedVisibleArtifacts, useArtifactStore } from "../stores/artifact";
import { useConnectionStore, selectHydratedForBinding } from "../stores/connection";
import { useReplayStore } from "../stores/replay";
import { usePreflightBlockStore } from "../stores/preflightBlocks";
import { computePending, isPendingBannerVisible } from "../lib/pending";
import { computeAttention, orderedPendingArtifacts } from "../lib/attention";
import { attentionHolds, copyFor, copyLineText, reachForItem, LANE_WORD } from "../lib/attentionCopy";
import { useTabOffline } from "../lib/connectionGrace";
import { sessionLabelsFrom } from "../lib/sessionLabel";
import { useOfflineReason } from "../hooks/useOfflineReason";
import { openGateLogEntry } from "../lib/stanceException";
import { DemoTag } from "./ProvenanceMarker";

/**
 * #430 — the default (Next-up bar OFF) "what needs you" surfaces. There is ONE
 * primary place for the next action and one quiet queue:
 *
 *  - `NextActionCard` — pinned at the top of the detail pane (ArtifactPanel; App
 *    mounts it when no panel is mounted, e.g. a terminal hold with zero
 *    artifacts). It names the lead (In view / Next, lane, title, session, the ▲
 *    High mark), why it waits and what happens after you respond, and, when the
 *    lead is elsewhere, one "Open it" action. A Details/Why disclosure always
 *    holds the full title, Why and After (nothing depends on a hover title).
 *  - `PendingBanner` — the thin neutral strip above the panel: "N waiting", the
 *    always-visible red "+N high decision" token, an "N more waiting" disclosure
 *    (the rest of the queue, two-step dismiss inside) and, for a terminal hold,
 *    "Gate log".
 *  - `NeedsYouAnnouncer` — one stable polite live region that speaks once when a
 *    NEW lead or terminal hold becomes actionable (the header pill keeps only
 *    agent state while these surfaces are up).
 *
 * All three read one model: the Decide set is computePending's drafts
 * (parity-tested with the cross-project badge), the lead is computeAttention's
 * `next` (a terminal-held hook `ask` can lead), and the copy is lib/attentionCopy,
 * the SAME module the opt-in Next-up bar reads. Human-asked questions are not
 * here: they are the agent's turn.
 */

interface WaitingItem { id: string; title: string; lane: string | null; session: string | null; high: boolean }

function usePendingModel(visibleSelectedArtifactId: string | null | undefined) {
  const artifacts = useArtifactStore((s) => s.artifacts);
  const selectedArtifactId = useArtifactStore((s) => s.selectedArtifactId);
  const agentFilter = useArtifactStore((s) => s.agentFilter);
  const sampleContent = useArtifactStore((s) => s.sampleContent);
  const sampleSessionIds = useArtifactStore((s) => s.sampleSessionIds);
  const activeSessions = useConnectionStore((s) => s.activeSessions);
  const boundSessionId = useConnectionStore((s) => s.sessionId);
  const replayActive = useReplayStore((s) => s.active);
  const replayCursor = useReplayStore((s) => s.cursor);
  const replayExiting = useReplayStore((s) => s.exiting);
  const tabOffline = useTabOffline();
  const blocks = usePreflightBlockStore((s) => s.blocks);
  const lastSeenAt = usePreflightBlockStore((s) => s.lastSeenAt);

  const { total } = computePending(artifacts);
  const sessionLabels = useMemo(() => sessionLabelsFrom(activeSessions), [activeSessions]);
  const attention = useMemo(() => computeAttention({
    artifacts, visibleSelectedArtifactId, sessionLabels, boundSessionId, sample: { content: sampleContent, sessionIds: sampleSessionIds },
    system: { holds: attentionHolds(blocks, lastSeenAt) },
  }), [artifacts, visibleSelectedArtifactId, sessionLabels, boundSessionId, sampleContent, sampleSessionIds, blocks, lastSeenAt]);
  const drafts = orderedPendingArtifacts(artifacts, attention);
  // Filter the artifact recommendation, while preserving any terminal ask that
  // already leads the global queue.
  const heldLead = attention.next?.kind === "held" && attention.next.terminal === true;
  const keepGlobalLead = agentFilter === "all" || heldLead;
  const scopedLead = keepGlobalLead ? undefined
    : scopedVisibleArtifacts(drafts, agentFilter, { active: replayActive, cursor: replayCursor }).find((draft) => !!draft.id);
  const next = keepGlobalLead ? attention.next
    : attention.lanes.decide.find((item) => item.artifactId === scopedLead?.id) ?? null;
  const copy = next ? copyFor(next, artifacts, reachForItem(next, artifacts, {
    replay: replayActive, tabOffline, activeSessions,
  }), blocks) : null;
  const lead = next ? drafts.find((d) => d.id === next.artifactId) : undefined;
  const others = lead ? drafts.filter((d) => d !== lead) : drafts;
  // Existing priority order (orderedPendingArtifacts); each row names its lane,
  // session and stakes.
  const waitingItems: WaitingItem[] = others.map((a) => {
    const item = attention.lanes.decide.find((d) => d.artifactId === a.id);
    return {
      id: a.id, title: a.title,
      lane: item ? LANE_WORD[item.kind] ?? null : null,
      session: item?.sessionLabel ?? null,
      high: item?.kind === "decision" && item.stakes === "high",
    };
  });
  // #642 item 6 — high-stakes decisions other than the lead stay one click away.
  const highOthers = attention.highDecisionCandidates.filter((d) => d.artifactId !== next?.artifactId);
  // J2b (#212) — when the ONE pending draft is the card already on screen, its
  // own review actions are the call to action: the strip and card step down (the
  // shared predicate keeps this in lockstep with the header pill). A terminal
  // hold has no card to be that call to action, so it never steps down.
  const hidden = !isPendingBannerVisible(artifacts, selectedArtifactId, heldLead);
  // #430 slice 2 (D2) — the hold's gate log, viewed never answered. Withheld in
  // replay and replay-exit recovery (opening the live log advances the read
  // boundary and exposes its live actions).
  const canOpenGateLog = heldLead && !replayActive && !replayExiting;
  const inView = !!next?.artifactId && next.artifactId === visibleSelectedArtifactId;
  // Everything actionable right now (drafts + the held lead): the announcer's
  // "is this new?" baseline.
  const actionableKey = [...drafts.map((d) => d.id), ...(heldLead && next ? [next.id] : [])].join("\n");
  return { total, next, copy, inView, waitingItems, highOthers, hidden, heldLead, canOpenGateLog, replayActive, replayExiting, actionableKey };
}

/** True when `el` can take focus as far as its ancestry goes: no hidden or
 *  inert ancestor, and nothing on the way up is display:none or
 *  visibility:hidden (a pane can stay mounted under a hidden wrapper, e.g.
 *  App's hydration guard). */
function canTakeFocus(el: HTMLElement): boolean {
  if (!el.isConnected || el.closest("[hidden],[inert]")) return false;
  for (let node: HTMLElement | null = el; node; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (style.display === "none" || style.visibility === "hidden") return false;
  }
  return true;
}
/** Focus `el` and report whether focus actually landed there. */
function tryFocus(el: HTMLElement | null | undefined, makeFocusable = false): boolean {
  if (!el || !canTakeFocus(el)) return false;
  if (makeFocusable && !el.hasAttribute("tabindex")) el.setAttribute("tabindex", "-1");
  el.focus();
  return document.activeElement === el;
}

/** Where focus goes when a focused control on these surfaces unmounts and
 *  focus falls to <body>: the strip (when `stripFirst` and it survives), a
 *  visible artifact heading, the strip, then ⋯. Each step must actually take
 *  focus, or the chain moves on. */
function recoverFocus(stripFirst: boolean): void {
  const strip = () => tryFocus(document.querySelector<HTMLElement>('[data-testid="pending-banner"]'));
  const heading = () => Array.from(document.querySelectorAll<HTMLElement>("[data-dp-pane]:not([inert]) h2")).some((h) => tryFocus(h, true));
  for (const step of stripFirst ? [strip, heading] : [heading, strip]) if (step()) return;
  tryFocus(document.querySelector<HTMLElement>("[data-diagnostics-trigger]"));
}
const focusLost = () => {
  const active = document.activeElement;
  return !active || active === document.body || !active.isConnected;
};

/** After an explicit open (Open it, or a waiting-list row), land focus on the
 *  opened artifact's heading: the pressed control unmounts. The handoff is bound
 *  to the navigation the open actually resolved to (its selection and epoch;
 *  an unloaded target may be fulfilled once more for the same id). It is
 *  abandoned on a newer navigation, or when the user clicks, types or moves
 *  focus first. If the pane never becomes focusable, focus falls back along
 *  the usual chain rather than staying on <body>. */
let cancelHandoff: (() => void) | null = null;
export function focusOpenedArtifact(id: string): void {
  cancelHandoff?.();
  const opened = useArtifactStore.getState();
  const target = opened.selectedArtifactId ?? id;
  const epoch = opened.navigationEpoch;
  const awaitingLoad = opened.pendingOpen?.id === target;
  // A time budget, not a frame count: the pane can wait on a lazy renderer chunk.
  const deadline = performance.now() + 2000;
  let frame = 0;
  const startFocus = document.activeElement;
  const cancel = () => {
    cancelAnimationFrame(frame);
    window.removeEventListener("pointerdown", cancel, true);
    window.removeEventListener("keydown", cancel, true);
    if (cancelHandoff === cancel) cancelHandoff = null;
  };
  cancelHandoff = cancel;
  window.addEventListener("pointerdown", cancel, true);
  window.addEventListener("keydown", cancel, true);
  const attempt = () => {
    const now = useArtifactStore.getState();
    if (now.selectedArtifactId !== target || (now.navigationEpoch !== epoch && !awaitingLoad)) return cancel(); // a newer navigation
    const active = document.activeElement;
    if (active && active !== document.body && active !== startFocus && active.isConnected) return cancel(); // the user moved focus
    // Any matching pane whose heading really takes focus (a mounted pane can
    // sit under a hidden wrapper: keep waiting for it to become focusable).
    const panes = document.querySelectorAll<HTMLElement>(`[data-dp-pane][data-artifact-id="${CSS.escape(target)}"]:not([inert])`);
    for (const pane of Array.from(panes)) {
      if (tryFocus(pane.querySelector<HTMLElement>("h2") ?? pane, true)) { cancel(); return; }
    }
    if (performance.now() < deadline) { frame = requestAnimationFrame(attempt); return; }
    cancel();
    if (focusLost()) recoverFocus(false);
  };
  frame = requestAnimationFrame(attempt);
}

function useOpenArtifact() {
  const selectArtifact = useArtifactStore((s) => s.openArtifact);
  return (id: string) => { selectArtifact(id); focusOpenedArtifact(id); };
}

function Tags({ tags }: { tags: string[] }) {
  return (
    <>
      {tags.map((t) => (
        <span key={t} className="shrink-0">
          {t === "Demo"
            ? <DemoTag />
            : <span className={`px-1 rounded text-2xs font-semibold ${t === "HIGH" ? "bg-accent-red-dim text-accent-red" : "bg-surface-elevated text-text-secondary"}`}>{t === "HIGH" ? "▲ High" : t}</span>}
        </span>
      ))}
    </>
  );
}

const PILL = "px-1.5 rounded text-2xs font-semibold shrink-0";

/** The next action, pinned above the open artifact. Lead in view: one row
 *  (desktop keeps After; phones get Details). Lead elsewhere or a terminal hold:
 *  two rows on desktop; on phones row 2 becomes the Details disclosure. */
export function NextActionCard({ visibleSelectedArtifactId }: { visibleSelectedArtifactId?: string | null }) {
  const { next, copy, inView, hidden } = usePendingModel(visibleSelectedArtifactId);
  const openArtifact = useOpenArtifact();
  // Focus recovery above the card's visibility: a focused Why/Details/Open can
  // unmount with the whole card (J2b: the other item resolved, the lead is the
  // sole draft in view). Land on the surviving artifact's heading.
  const cardRef = useRef<HTMLElement>(null);
  const focusWasInCard = !!cardRef.current && cardRef.current.contains(document.activeElement);
  useLayoutEffect(() => {
    if (!focusWasInCard || !focusLost()) return;
    if (usePreflightBlockStore.getState().focusRequest || cancelHandoff) return;
    recoverFocus(false);
  });
  const [detailsOpen, setDetailsOpen] = useState(false);
  const detailsId = useId();
  const nextId = next?.id;
  useEffect(() => { setDetailsOpen(false); }, [nextId]);
  if (hidden || !next || !copy) return null;

  const details = (
    <div id={detailsId} hidden={!detailsOpen} data-testid="card-details" className="mt-1 text-2xs text-text-secondary space-y-0.5">
      <p className="text-xs font-semibold text-text-primary break-words">
        {copy.lane ? `${copy.lane} · ` : ""}{next.title}
        {next.sessionLabel && <span className="font-normal text-text-secondary"> · in {next.sessionLabel}</span>}
      </p>
      <p>
        <span className="font-medium text-text-primary">Why: </span>
        <span data-testid="pending-if-ignored">{copy.ifIgnored}</span>
        {copy.why && <> · <span data-testid="pending-why">{copy.why}</span></>}
      </p>
      {copy.after && <p><span className="font-medium text-text-primary">After: </span><span data-testid="pending-after">{copy.after}</span></p>}
    </div>
  );
  const toggle = (phoneOnly: boolean): ReactNode => (
    <button
      type="button"
      aria-expanded={detailsOpen}
      aria-controls={detailsId}
      data-testid="card-details-toggle"
      onClick={() => setDetailsOpen((o) => !o)}
      className={`${phoneOnly ? "sm:hidden " : ""}enabled:cursor-pointer text-2xs text-accent-amber hover:underline shrink-0`}
    >
      {phoneOnly ? "Details" : <><span className="sm:hidden">Details</span><span className="hidden sm:inline">Why</span></>} {detailsOpen ? "▴" : "▾"}
    </button>
  );
  const shell = "mx-4 mt-2 mb-1 rounded-md border border-accent-amber/40 bg-accent-amber-dim/40 px-3 py-1.5 text-xs";

  if (inView) {
    return (
      <section ref={cardRef} aria-label="Needs you now" data-testid="next-action-card" data-lead-state="in-view" className={shell}>
        <div data-testid="pending-next" data-next-copy={copyLineText(next.title, copy)} className="flex items-center gap-x-2 min-w-0">
          <span className="text-[10px] font-bold uppercase tracking-wider text-accent-amber shrink-0">Needs you now</span>
          <span className={`${PILL} bg-accent-amber text-surface-primary`}>In view</span>
          {copy.lane && <span className="hidden sm:inline text-2xs font-semibold tracking-wide text-accent-amber shrink-0">{copy.lane}</span>}
          <span className="font-semibold text-text-primary truncate min-w-0 sm:max-w-[40%]">{next.title}</span>
          <Tags tags={copy.tags} />
          {copy.after && (
            <span className="hidden sm:block text-2xs text-text-secondary truncate min-w-0 flex-1">
              <span className="font-medium text-text-primary">After: </span>{copy.after}
            </span>
          )}
          <span className="ml-auto" />
          {toggle(false)}
        </div>
        {details}
      </section>
    );
  }

  // Lead elsewhere, or a terminal hold (no artifact: the card is a focusable
  // named group so its full text — the terminal instruction — is read).
  const heldGroup = next.artifactId ? {} : { tabIndex: 0, role: "group", "aria-label": copyLineText(next.title, copy) };
  return (
    <section
      ref={cardRef}
      aria-label="Needs you now"
      data-testid="next-action-card"
      data-lead-state={next.artifactId ? "elsewhere" : "held"}
      {...heldGroup}
      className={`${shell} outline-none focus-visible:ring-1 focus-visible:ring-accent-amber`}
    >
      <div data-testid="pending-next" data-next-copy={copyLineText(next.title, copy)} className="flex items-center gap-x-2 min-w-0">
        {/* Phones: the Next pill carries the label, so the title keeps room. */}
        <span className={`${next.artifactId ? "hidden sm:inline" : ""} text-[10px] font-bold uppercase tracking-wider text-accent-amber shrink-0`}>Needs you now</span>
        {next.artifactId && <span className={`${PILL} bg-accent-amber-dim text-accent-amber`}>Next</span>}
        {copy.lane && <span className={`${next.artifactId ? "hidden sm:inline" : ""} text-2xs font-semibold tracking-wide text-accent-amber shrink-0`}>{copy.lane}</span>}
        <span className="font-semibold text-text-primary truncate min-w-0">{next.title}</span>
        <Tags tags={copy.tags} />
        {next.sessionLabel && <span className="hidden sm:inline text-2xs text-text-secondary shrink-0">in {next.sessionLabel}</span>}
        {next.artifactId && <span className="sr-only">You are looking at a different item. This one is next.</span>}
        <span className="ml-auto" />
        {toggle(true)}
        {next.artifactId && (
          <button
            type="button"
            onClick={() => openArtifact(next.artifactId!)}
            aria-label={`Open next item: ${next.title}`}
            className="enabled:cursor-pointer px-2.5 py-0.5 rounded bg-accent-amber text-surface-primary font-semibold text-2xs hover:brightness-110 shrink-0"
          >
            Open it
          </button>
        )}
      </div>
      <p className="hidden sm:block mt-0.5 text-2xs text-text-secondary">
        <span className="font-medium text-text-primary">Why: </span>{copy.ifIgnored}{copy.why ? ` · ${copy.why}` : ""}
        {copy.after && <><span className="font-medium text-text-primary"> · After: </span>{copy.after}</>}
      </p>
      <div className="sm:hidden">{details}</div>
    </section>
  );
}

/** The thin neutral queue strip above the panel. */
export function PendingBanner({ visibleSelectedArtifactId }: { visibleSelectedArtifactId?: string | null } = {}) {
  const offline = useOfflineReason(); // #467 review — dismiss is an act
  const selectArtifact = useArtifactStore((s) => s.openArtifact);
  const updateArtifactStatus = useArtifactStore((s) => s.updateArtifactStatus);
  const openArtifact = useOpenArtifact();
  const { total, next, waitingItems, highOthers, hidden, canOpenGateLog, replayActive, replayExiting } = usePendingModel(visibleSelectedArtifactId);

  const openGateLog = () => {
    if (!next) return;
    const store = usePreflightBlockStore.getState();
    // The log marks its blocks seen as it OPENS. If it is already open (a hold
    // arrived after it opened), that moment has passed, so this request is it.
    if (store.logOpen && store.loaded) store.markSeen();
    const block = store.blocks.find((b) => b.id === next.id);
    openGateLogEntry(block?.serverId ?? next.id);
  };

  // Focus recovery that lives ABOVE the strip's visibility. A focused strip
  // control can unmount without being pressed (a grant writes seenAt, the
  // decision is answered elsewhere, the last queued item goes) — and the whole
  // strip can go with it (J2b: the one remaining draft is the card in view).
  // If focus fell to <body>: the strip when it survives, else the visible
  // artifact's heading, else ⋯. Row removals inside a surviving list are the
  // disclosure's own (next → previous → toggle). A pending log request means
  // Gate log was pressed: the log takes focus itself.
  const bannerRef = useRef<HTMLDivElement>(null);
  const focusWasInStrip = !!bannerRef.current && bannerRef.current.contains(document.activeElement);
  useLayoutEffect(() => {
    if (!focusWasInStrip || !focusLost()) return;
    if (usePreflightBlockStore.getState().focusRequest) return;
    if (cancelHandoff) return; // an explicit open is landing focus on its heading
    recoverFocus(true);
  });

  if (hidden) return null;
  return (
    // Q4 review (L5) — a named landmark, so a screen-reader user can jump to the
    // queue. tabIndex -1: the stable focus fallback when its controls unmount.
    <div
      ref={bannerRef}
      tabIndex={-1}
      role="region"
      aria-label="Waiting for you"
      data-testid="pending-banner"
      className="flex flex-wrap items-center gap-x-2 gap-y-0.5 px-3 py-0.5 bg-surface-secondary border-b border-border-default min-w-0 outline-none"
    >
      {total > 0 && <span data-testid="pending-count" className="text-2xs text-text-muted shrink-0">{total} waiting</span>}
      {highOthers.length > 0 && (
        <button
          type="button"
          data-high-decision-token
          onClick={() => selectArtifact(highOthers[0]!.artifactId!)}
          className="enabled:cursor-pointer px-2 py-0.5 text-2xs font-semibold text-accent-red bg-accent-red-dim rounded shrink-0 hover:bg-accent-red-dim/80 transition-colors"
          title={`High-stakes ${highOthers.length === 1 ? "decision" : "decisions"} waiting: ${highOthers.map((d) => d.title).join(", ")}`}
          aria-label={`${highOthers.length} high-stakes ${highOthers.length === 1 ? "decision" : "decisions"} waiting — open ${highOthers[0]!.title}`}
        >
          +{highOthers.length} high decision
        </button>
      )}
      <WaitingDisclosure
        items={waitingItems}
        label={`${waitingItems.length} more waiting`}
        // The store rejects mutations in replay and replay recovery.
        offline={offline ?? (replayActive || replayExiting ? "Not available while replaying" : null)}
        onOpen={openArtifact}
        onDismiss={(id) => { void updateArtifactStatus(id, "obsolete").catch(() => {}); }}
        onEmpty={() => bannerRef.current?.focus()}
      />
      {canOpenGateLog && (
        <button
          type="button"
          onClick={openGateLog}
          aria-label="Open the gate log at this hold"
          title="Open the gate log at this hold. It doesn't answer the terminal."
          className="enabled:cursor-pointer px-2 py-0.5 text-2xs text-accent-amber bg-accent-amber-dim rounded shrink-0 hover:bg-accent-amber-dim/80 transition-colors"
        >
          Gate log
        </button>
      )}
    </div>
  );
}

/** The rest of the queue behind one named disclosure (not a menu): aria-expanded
 *  + aria-controls; Escape and outside click close it; Escape returns focus to
 *  the toggle. The panel is in flow (it pushes the page down rather than
 *  covering the card), at most ~420px wide on desktop, full width on phones, and
 *  about five rows tall with an internal scroll and a "N more below" cue. Each
 *  row opens its item and keeps the two-step dismiss (UX5: obsolete can't be
 *  undone). Removal focus: next row → previous row → toggle → `onEmpty`. */
export function WaitingDisclosure({ items, label, offline, onOpen, onDismiss, onEmpty }: {
  items: WaitingItem[];
  label: string;
  offline: string | null | undefined;
  onOpen: (id: string) => void;
  onDismiss: (id: string) => void;
  onEmpty?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [moreBelow, setMoreBelow] = useState(0);
  const panelId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const rowRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const lastFocusedId = useRef<string | null>(null);
  const prevIds = useRef<string[]>(items.map((a) => a.id));

  // Removal focus. Runs after every commit; acts only when the row that last
  // held focus is gone and focus fell to <body>.
  useLayoutEffect(() => {
    const before = prevIds.current;
    const now = items.map((a) => a.id);
    prevIds.current = now;
    const focusedId = lastFocusedId.current;
    if (!focusedId || now.includes(focusedId) || !before.includes(focusedId)) return;
    const active = document.activeElement;
    if (active && active !== document.body && active.isConnected) return;
    lastFocusedId.current = null;
    const idx = before.indexOf(focusedId);
    const after = before.slice(idx + 1).find((id) => now.includes(id));
    const prior = before.slice(0, idx).reverse().find((id) => now.includes(id));
    const target = (after && rowRefs.current[after]) || (prior && rowRefs.current[prior]) || null;
    if (target) target.focus();
    else if (now.length) toggleRef.current?.focus();
    else onEmpty?.();
  });
  // An armed dismiss never survives a reach change.
  useEffect(() => { setConfirming(null); }, [offline]);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) { setOpen(false); setConfirming(null); }
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);
  // The scroll cue: how many rows sit below the visible part of the list.
  const measure = () => {
    const list = listRef.current;
    if (!list || !list.clientHeight) { setMoreBelow(0); return; }
    const bottom = list.scrollTop + list.clientHeight;
    const rows = Array.from(list.children) as HTMLElement[];
    setMoreBelow(rows.filter((row) => row.offsetTop + row.offsetHeight / 2 > bottom).length);
  };
  useLayoutEffect(measure, [open, items.length]);

  if (items.length === 0) return null;
  const close = () => { setOpen(false); setConfirming(null); };
  return (
    <div
      ref={rootRef}
      className="contents"
      onKeyDown={(e) => {
        if (e.key === "Escape" && open) { e.stopPropagation(); close(); toggleRef.current?.focus(); }
      }}
      onBlur={(e) => { if (e.relatedTarget && !rootRef.current?.contains(e.relatedTarget as Node)) lastFocusedId.current = null; }}
    >
      <button
        ref={toggleRef}
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        data-testid="waiting-disclosure"
        onClick={() => { setOpen((o) => !o); setConfirming(null); }}
        className="enabled:cursor-pointer px-2 py-0.5 rounded text-2xs text-text-secondary bg-surface-elevated border border-border-default hover:text-text-primary shrink-0"
      >
        {label} {open ? "▴" : "▾"}
      </button>
      <div id={panelId} hidden={!open} className="basis-full order-last pb-1">
        <div className="relative w-full sm:max-w-[420px]">
          <ul
            ref={listRef}
            aria-label="Also waiting for you"
            onScroll={measure}
            className="max-h-[8.5rem] overflow-y-auto overscroll-contain rounded border border-border-default bg-surface-elevated py-0.5"
          >
            {items.map((a) => (
              <li key={a.id} className="flex items-center gap-1.5 pl-2">
                {a.high
                  ? <span className="shrink-0 px-1 rounded text-[10px] font-semibold bg-accent-red-dim text-accent-red">▲ High</span>
                  : a.lane && <span className="shrink-0 text-[10px] font-semibold tracking-wide text-text-muted">{a.lane}</span>}
                <button
                  type="button"
                  ref={(el) => { rowRefs.current[a.id] = el; }}
                  onFocus={() => { lastFocusedId.current = a.id; }}
                  onClick={() => { lastFocusedId.current = null; close(); onOpen(a.id); }}
                  className="enabled:cursor-pointer flex-1 min-w-0 truncate text-left py-1 text-2xs text-text-primary hover:underline"
                >
                  {a.title}
                  {a.session && <span className="text-text-muted"> · {a.session}</span>}
                </button>
                <button
                  type="button"
                  disabled={!!offline}
                  onFocus={() => { lastFocusedId.current = a.id; }}
                  onClick={() => {
                    if (confirming === a.id) { onDismiss(a.id); setConfirming(null); }
                    else setConfirming(a.id);
                  }}
                  onBlur={() => setConfirming((c) => (c === a.id ? null : c))}
                  title={offline ?? (confirming === a.id ? "Click again to dismiss (can't be undone)" : "Dismiss — overcome by new information")}
                  aria-label={confirming === a.id ? `Confirm dismiss ${a.title}` : `Dismiss ${a.title}`}
                  className={`enabled:cursor-pointer px-2 py-1 text-2xs shrink-0 ${confirming === a.id ? "text-accent-amber font-semibold" : "text-text-secondary hover:text-text-primary"}`}
                >
                  {confirming === a.id ? "Dismiss?" : "✕"}
                </button>
              </li>
            ))}
          </ul>
          {moreBelow > 0 && (
            // Visual cue only: every row is in the accessibility tree already.
            <div aria-hidden="true" data-testid="waiting-more-below" className="pointer-events-none absolute inset-x-px bottom-px h-7 rounded-b flex items-end justify-center bg-gradient-to-t from-surface-elevated to-transparent">
              <span className="mb-0.5 px-1.5 rounded text-[10px] text-text-secondary bg-surface-elevated">{moreBelow} more below ↓</span>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/** ONE stable, visually hidden polite live region (App mounts it while the
 *  Next-up bar is off; the bar has its own announcer). It announces the SAME
 *  lead the card shows (agent-filter scoped), once, when it becomes the lead
 *  because it newly arrived or because the previous lead left. A filter change
 *  re-baselines silently (it is not new work); selection changes, disclosure
 *  toggles and arrivals that don't lead stay silent. Nothing is announced at
 *  load, before the current binding hydrates, or in replay and replay recovery
 *  (the baseline re-seeds silently afterwards). */
export function NeedsYouAnnouncer() {
  const { next, actionableKey } = usePendingModel(null);
  const agentFilter = useArtifactStore((s) => s.agentFilter);
  const ready = useConnectionStore(selectHydratedForBinding);
  const replayActive = useReplayStore((s) => s.active);
  const replayExiting = useReplayStore((s) => s.exiting);
  const live = ready && !replayActive && !replayExiting;
  const base = useRef<{ scope: string; lead: string | null; ids: Set<string>; announced: Set<string> } | null>(null);
  const count = useRef(0);
  const [message, setMessage] = useState("");
  const nextId = next?.id ?? null;
  const nextText = next ? (next.kind === "held" && next.terminal ? `Held in terminal: ${next.title}` : `Needs you: ${next.title}`) : "";
  useEffect(() => {
    const ids = new Set(actionableKey ? actionableKey.split("\n") : []);
    if (!live) { base.current = null; return; }
    const prev = base.current;
    const announced = prev?.announced ?? new Set<string>();
    base.current = { scope: agentFilter, lead: nextId, ids, announced };
    // First pass, or a different filter: a silent baseline.
    if (!prev || prev.scope !== agentFilter) return;
    if (!nextId || nextId === prev.lead || announced.has(nextId)) return;
    const arrived = !prev.ids.has(nextId);
    const leadLeft = prev.lead !== null && !ids.has(prev.lead);
    if (!arrived && !leadLeft) return;
    announced.add(nextId);
    // Two leads with the same title must still change the region's text.
    count.current += 1;
    setMessage(nextText + (count.current % 2 ? "" : "\u00a0"));
  }, [nextId, nextText, actionableKey, agentFilter, live]);
  return <div className="sr-only" role="status" aria-live="polite" aria-atomic="true" data-testid="needs-you-announcer">{message}</div>;
}
