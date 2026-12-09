import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { Comment } from "@deeppairing/shared";
import { useChainComments } from "../hooks/useChainComments";
import { useMediaQuery } from "../hooks/useMediaQuery";
import { FocusModeContext } from "../lib/focusMode";
import type { Artifact } from "@deeppairing/shared";
import { useArtifactStore } from "../stores/artifact";
import { useConnectionStore } from "../stores/connection";
import { usePreflightBlockStore } from "../stores/preflightBlocks";
import { computeAttention, orderedPendingArtifacts } from "../lib/attention";
import { attentionHolds, copyFor, reachForItem, type ItemCopy } from "../lib/attentionCopy";
import { sessionLabelsFrom } from "../lib/sessionLabel";
import { useTabOffline } from "../lib/connectionGrace";
import { ArtifactDetail, statusColors, statusLabelFor } from "./ArtifactPanel";
import { ArtifactIcon } from "./icons/ArtifactIcons";
import { ErrorBoundary } from "./ErrorBoundary";

/**
 * #838 PROTOTYPE (visuals only, do not merge) — a chromeless focus view of ONE
 * artifact: `?session=<sid>&artifact=<id>&view=focus&variant=a|b|c`.
 *
 * No sidebar, queue strip, project switcher or session bar. The artifact body,
 * its comments and its review controls are the real ArtifactDetail, so every
 * action (Approve, Request changes, Respond, pick an option) is the live one.
 *
 *  - a: minimal  — thin top bar: title, status pill, "Open in full companion".
 *  - b: guided   — a + one "what's needed from you" line (next-action card
 *                  copy) and a quiet "N other items waiting" link.
 *  - c: document — a centered reading column, like a shared doc; the review
 *                  footer is pinned to the bottom of the viewport.
 */
export type FocusVariant = "a" | "b" | "c" | "c2" | "c3" | "c4" | "c3r";
const DOC_VARIANTS = new Set<FocusVariant>(["c2", "c3", "c4", "c3r"]);

export function readFocusParams(): { artifactId: string; variant: FocusVariant } | null {
  if (typeof window === "undefined") return null;
  const q = new URLSearchParams(window.location.search);
  const artifactId = q.get("artifact");
  if (q.get("view") !== "focus" || !artifactId) return null;
  const v = q.get("variant");
  return { artifactId, variant: v === "a" || v === "c" || v === "c2" || v === "c3" || v === "c4" || v === "c3r" ? v : "b" };
}

const TYPE_WORD: Record<string, string> = {
  research: "Findings", spec: "Spec", plan: "Plan", decision: "Decision", code_change: "Code change",
  changeset: "Changeset", reasoning: "Reasoning", debrief: "Debrief", explainer: "Explainer", page: "Page",
};

/** What the human is being asked to do, in one imperative phrase. */
function askFor(a: Artifact): string {
  switch (a.type) {
    case "decision": {
      const n = (a.content as { options?: unknown[] })?.options?.length ?? 0;
      return n > 0 ? `Pick one of ${n} options` : "Pick an option";
    }
    case "plan": return "Approve the plan or ask for changes";
    case "spec": return "Approve the spec or ask for changes";
    case "explainer":
    case "debrief": return "Read it, then ask anything";
    default: return "Review it and respond";
  }
}

function focusHref(sessionId: string, artifactId: string, variant: FocusVariant): string {
  return `?session=${encodeURIComponent(sessionId)}&artifact=${encodeURIComponent(artifactId)}&view=focus&variant=${variant}`;
}
function companionHref(sessionId: string, artifactId: string): string {
  return `/?session=${encodeURIComponent(sessionId)}&artifact=${encodeURIComponent(artifactId)}`;
}

/** The newest version in this artifact's chain (follows parentId forward). */
function newestDescendant(artifacts: Artifact[], id: string): Artifact | null {
  let current = id;
  let found: Artifact | null = null;
  for (let i = 0; i < 50; i++) {
    const child = artifacts.find((a) => a.parentId === current);
    if (!child) break;
    found = child;
    current = child.id;
  }
  return found;
}

function useFocusModel(artifactId: string) {
  const artifacts = useArtifactStore((s) => s.artifacts);
  const sampleContent = useArtifactStore((s) => s.sampleContent);
  const sampleSessionIds = useArtifactStore((s) => s.sampleSessionIds);
  const activeSessions = useConnectionStore((s) => s.activeSessions);
  const boundSessionId = useConnectionStore((s) => s.sessionId);
  const blocks = usePreflightBlockStore((s) => s.blocks);
  const lastSeenAt = usePreflightBlockStore((s) => s.lastSeenAt);
  const tabOffline = useTabOffline();
  const artifact = artifacts.find((a) => a.id === artifactId) ?? null;
  const sessionLabels = useMemo(() => sessionLabelsFrom(activeSessions), [activeSessions]);
  const attention = useMemo(() => computeAttention({
    artifacts, visibleSelectedArtifactId: artifactId, sessionLabels, boundSessionId,
    sample: { content: sampleContent, sessionIds: sampleSessionIds },
    system: { holds: attentionHolds(blocks, lastSeenAt) },
  }), [artifacts, artifactId, sessionLabels, boundSessionId, sampleContent, sampleSessionIds, blocks, lastSeenAt]);
  const item = attention.lanes.decide.find((i) => i.artifactId === artifactId) ?? null;
  const copy: ItemCopy | null = item
    ? copyFor(item, artifacts, reachForItem(item, artifacts, { replay: false, tabOffline, activeSessions }), blocks)
    : null;
  const othersWaiting = orderedPendingArtifacts(artifacts, attention).filter((a) => a.id !== artifactId).length;
  const newer = artifact ? newestDescendant(artifacts, artifact.id) : null;
  const sessionLabel = artifact ? sessionLabels[artifact.sessionId] ?? null : null;
  return { artifact, copy, othersWaiting, newer, sessionLabel };
}

function StatusPill({ artifact }: { artifact: Artifact }) {
  return (
    <span data-testid="focus-status" className={`px-1.5 py-0.5 text-2xs font-medium rounded shrink-0 ${statusColors[artifact.status] ?? ""}`}>
      {statusLabelFor(artifact)}
    </span>
  );
}

function OpenFull({ artifact, compact = false }: { artifact: Artifact; compact?: boolean }) {
  return (
    <a
      href={companionHref(artifact.sessionId, artifact.id)}
      data-testid="focus-open-full"
      className="shrink-0 text-2xs text-accent-blue hover:underline whitespace-nowrap"
      title="Open this item in the full companion, with the queue and every session"
    >
      {compact ? <><span className="sm:hidden">Full view ↗</span><span className="hidden sm:inline">Open in full companion ↗</span></> : "Open in full companion ↗"}
    </a>
  );
}

function OthersWaitingLink({ artifact, count, chip = false }: { artifact: Artifact; count: number; chip?: boolean }) {
  if (count <= 0) return null;
  if (chip) {
    // c3r (Sol r2 #3) — clearly a link, still secondary: a quiet outlined chip
    // with an arrow, never the amber "needs you" tone.
    return (
      <a
        href={companionHref(artifact.sessionId, artifact.id)}
        data-testid="focus-others-waiting"
        className="shrink-0 inline-flex items-center gap-1 rounded-full border border-border-default px-2 py-0.5 text-2xs text-text-secondary hover:text-accent-blue hover:border-accent-blue/50 transition-colors whitespace-nowrap"
        title="Open the full companion to see the other items waiting for you"
      >
        <span className="sm:hidden">+{count} waiting</span>
        <span className="hidden sm:inline">{count} other {count === 1 ? "item" : "items"} waiting</span>
        <span aria-hidden>→</span>
      </a>
    );
  }
  return (
    <a
      href={companionHref(artifact.sessionId, artifact.id)}
      data-testid="focus-others-waiting"
      className="shrink-0 text-2xs text-text-muted hover:text-text-secondary hover:underline whitespace-nowrap"
    >
      <span className="sm:hidden">+{count} waiting</span>
      <span className="hidden sm:inline">{count} other {count === 1 ? "item" : "items"} waiting</span>
    </a>
  );
}

/** Once the artifact is no longer waiting on you: approved, superseded, closed. */
function SettledBanner({ artifact, newer, othersWaiting, variant }: {
  artifact: Artifact; newer: Artifact | null; othersWaiting: number; variant: FocusVariant;
}) {
  const decisionId = (artifact.content as { decisionId?: string })?.decisionId ?? "";
  const resolved = useArtifactStore((s) => (decisionId ? s.resolvedDecisions[decisionId] : undefined));
  if (artifact.status === "draft" || artifact.status === "reviewing") return null;
  if (variant === "c3r") return <RefinedSettledBanner artifact={artifact} newer={newer} othersWaiting={othersWaiting} chosenId={resolved?.optionId ?? null} />;
  const superseded = artifact.status === "superseded" && newer;
  const tone = superseded
    ? "border-accent-blue/40 bg-accent-blue-dim/40"
    : artifact.status === "approved"
      ? "border-accent-green/40 bg-accent-green-dim/40"
      : "border-border-default bg-surface-elevated";
  const headline = superseded
    ? `The agent replaced this with v${newer.version}.`
    : artifact.status === "approved"
      ? artifact.type === "decision" ? "You picked an option. The agent has it from here." : "You approved this. The agent has it from here."
      : artifact.status === "revised"
        ? "You asked for changes. The agent is revising it."
        : `${statusLabelFor(artifact)}.`;
  const sub = superseded
    ? (newer.status === "draft" ? "The new version is waiting for you. Your comments carried over." : `The new version is ${statusLabelFor(newer).toLowerCase()}.`)
    : othersWaiting > 0 ? null : "Nothing else is waiting for you.";
  return (
    <div role="status" data-testid="focus-settled" className={`mx-4 mt-3 mb-1 rounded-md border px-3 py-2 text-xs flex flex-wrap items-center gap-x-3 gap-y-1 ${tone}`}>
      <span className="font-semibold text-text-primary">{headline}</span>
      {sub && <span className="text-text-secondary">{sub}</span>}
      <span className="ml-auto" />
      {superseded && (
        <a
          href={focusHref(newer.sessionId, newer.id, variant)}
          data-testid="focus-open-newer"
          className="px-2.5 py-0.5 rounded bg-accent-blue text-surface-primary font-semibold text-2xs hover:brightness-110 whitespace-nowrap"
        >
          Open v{newer.version} →
        </a>
      )}
      {!superseded && othersWaiting > 0 && (
        <a href={companionHref(artifact.sessionId, artifact.id)} className="text-2xs text-accent-blue hover:underline whitespace-nowrap">
          {othersWaiting} other {othersWaiting === 1 ? "item" : "items"} waiting →
        </a>
      )}
    </div>
  );
}

/** c3r (Sol r2 #6) — one handoff vocabulary: "Claude picks this up at its
 *  next check-in", the selected outcome named, and Open v2 for a replacement. */
function RefinedSettledBanner({ artifact, newer, othersWaiting, chosenId }: {
  artifact: Artifact; newer: Artifact | null; othersWaiting: number; chosenId: string | null;
}) {
  const superseded = artifact.status === "superseded" && newer;
  const chosen = chosenId
    ? (artifact.content as { options?: Array<{ id: string; title: string }> })?.options?.find((o) => o.id === chosenId)?.title ?? null
    : null;
  const tone = superseded
    ? "border-accent-blue/40 bg-accent-blue-dim/40"
    : artifact.status === "approved" ? "border-accent-green/40 bg-accent-green-dim/40" : "border-border-default bg-surface-elevated";
  let headline: ReactNode;
  let sub: string | null;
  if (superseded) {
    headline = <>Claude replaced this with v{newer.version}.</>;
    sub = newer.status === "draft" ? `v${newer.version} is waiting for you. Your comments carried over.` : `v${newer.version} is ${statusLabelFor(newer).toLowerCase()}.`;
  } else if (artifact.status === "approved") {
    headline = artifact.type === "decision"
      ? <>✓ You picked {chosen ? <>“{chosen}”</> : "an option"}.</>
      : <>✓ You approved this.</>;
    sub = "Claude picks this up at its next check-in.";
  } else if (artifact.status === "revised") {
    headline = <>You asked for changes.</>;
    sub = "Claude picks this up at its next check-in and revises it.";
  } else {
    headline = <>{statusLabelFor(artifact)}.</>;
    sub = null;
  }
  return (
    <div role="status" data-testid="focus-settled" className={`mx-3 sm:mx-4 mt-3 mb-1 rounded-md border px-3 py-2 text-xs flex flex-wrap items-center gap-x-3 gap-y-1.5 ${tone}`}>
      <span className="font-semibold text-text-primary">{headline}</span>
      {sub && <span className="text-text-secondary">{sub}</span>}
      <span className="ml-auto" />
      {superseded && (
        <a href={focusHref(newer.sessionId, newer.id, "c3r")} data-testid="focus-open-newer"
          className="px-2.5 py-1 rounded bg-accent-blue text-surface-primary font-semibold text-2xs hover:brightness-110 whitespace-nowrap">
          Open v{newer.version} →
        </a>
      )}
      {!superseded && <OthersWaitingLink artifact={artifact} count={othersWaiting} chip />}
      {!superseded && othersWaiting === 0 && <span className="text-2xs text-text-secondary">Nothing else is waiting for you.</span>}
    </div>
  );
}

/** c3r (Sol r2 #6) — the pending cue: the handoff happens at Claude's next
 *  check-in; nothing has started yet. */
function refinedAfter(artifact: Artifact): string {
  if (artifact.type === "decision") return "Claude picks this up at its next check-in, then builds the option you pick";
  if (artifact.type === "plan") {
    const n = ((artifact.content as { steps?: unknown[] })?.steps ?? []).length;
    return `Claude picks this up at its next check-in · Approve → it runs the ${n} steps · Request changes → it revises the plan`;
  }
  return "Claude picks this up at its next check-in";
}

function Body({ artifact, className, hideAnchoredInThread = false }: { artifact: Artifact; className: string; hideAnchoredInThread?: boolean }) {
  return (
    <ErrorBoundary fallback={<p className="p-6 text-sm text-accent-red">This artifact failed to render.</p>}>
      <div className={className}>
        <ArtifactDetail artifact={artifact} hideHeader hideAnchoredInThread={hideAnchoredInThread} />
      </div>
    </ErrorBoundary>
  );
}

function TopBar({ children }: { children: ReactNode }) {
  return (
    <header className="flex items-center gap-2 px-3 sm:px-4 h-10 shrink-0 border-b border-border-default bg-surface-secondary min-w-0">
      {children}
    </header>
  );
}

export function FocusView({ artifactId, variant }: { artifactId: string; variant: FocusVariant }) {
  const { artifact, copy, othersWaiting, newer, sessionLabel } = useFocusModel(artifactId);
  const openArtifact = useArtifactStore((s) => s.openArtifact);
  const selected = useArtifactStore((s) => s.selectedArtifactId);
  const opened = useRef(false);
  useEffect(() => {
    if (!artifact || opened.current) return;
    opened.current = true;
    if (selected !== artifact.id) openArtifact(artifact.id);
  }, [artifact, selected, openArtifact]);

  if (!artifact) {
    return (
      <div className="h-screen bg-surface-primary text-text-primary flex items-center justify-center text-xs text-text-muted" data-testid="focus-loading">
        Opening this item…
      </div>
    );
  }

  const waiting = artifact.status === "draft" || artifact.status === "reviewing";
  const typeWord = TYPE_WORD[artifact.type] ?? artifact.type;

  if (DOC_VARIANTS.has(variant)) {
    return <DocView artifact={artifact} variant={variant} copy={copy} othersWaiting={othersWaiting} newer={newer} sessionLabel={sessionLabel} />;
  }

  if (variant === "c") {
    return (
      <div className="h-screen bg-surface-secondary text-text-primary flex flex-col" data-focus-variant="c" data-testid="focus-view">
        <div
          data-dp-pane=""
          data-artifact-id={artifact.id}
          className="flex-1 min-h-0 overflow-y-auto"
        >
          <div className="max-w-[760px] mx-auto px-0 sm:px-6 pt-0 sm:pt-8 pb-0">
            <div className="flex items-center gap-2 px-5 sm:px-1 py-2 text-2xs text-text-muted">
              <span className="font-semibold text-text-secondary">deepPairing</span>
              {sessionLabel && <><span aria-hidden>·</span><span className="truncate">{sessionLabel}</span></>}
              <span className="ml-auto" />
              <OpenFull artifact={artifact} />
            </div>
            <article className="bg-surface-primary sm:rounded-lg sm:border border-border-default sm:shadow-lg">
              <SettledBanner artifact={artifact} newer={newer} othersWaiting={othersWaiting} variant={variant} />
              <div className="px-5 sm:px-12 pt-6 sm:pt-10">
                <p className="flex items-center gap-1.5 text-2xs uppercase tracking-wider text-text-muted">
                  <ArtifactIcon type={artifact.type} className="text-text-muted" />
                  {typeWord}{artifact.version > 1 ? ` · v${artifact.version}` : ""}
                </p>
                <h1 className="mt-2 text-xl sm:text-2xl font-semibold leading-snug break-words">{artifact.title}</h1>
                <div className="mt-2 flex flex-wrap items-center gap-2 text-2xs text-text-secondary">
                  <StatusPill artifact={artifact} />
                  {waiting && <span>{askFor(artifact)}</span>}
                </div>
              </div>
              <Body artifact={artifact} className="px-5 sm:px-12 pt-4 pb-2 space-y-4 text-[15px] leading-relaxed" />
            </article>
            <div className="h-6" />
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="h-screen bg-surface-primary text-text-primary flex flex-col" data-focus-variant={variant} data-testid="focus-view">
      <TopBar>
        <ArtifactIcon type={artifact.type} className="text-text-secondary shrink-0" />
        <h1 className="text-sm font-semibold truncate min-w-0">{artifact.title}</h1>
        {artifact.version > 1 && <span className="text-2xs text-text-muted shrink-0">v{artifact.version}</span>}
        <StatusPill artifact={artifact} />
        <span className="ml-auto" />
        <OpenFull artifact={artifact} compact />
      </TopBar>
      {variant === "b" && waiting && (
        <div data-testid="focus-needed" className="flex items-center gap-x-2 px-3 sm:px-4 py-1.5 border-b border-accent-amber/30 bg-accent-amber-dim/40 text-xs min-w-0">
          <span className="text-[10px] font-bold uppercase tracking-wider text-accent-amber shrink-0">Needs you</span>
          {copy?.lane && <span className="hidden sm:inline text-2xs font-semibold tracking-wide text-accent-amber shrink-0">{copy.lane}</span>}
          <span className="font-semibold text-text-primary truncate min-w-0 sm:shrink-0">{askFor(artifact)}</span>
          {copy?.after && (
            <span className="hidden md:block text-2xs text-text-secondary truncate min-w-0">
              <span className="font-medium text-text-primary">After: </span>{copy.after}
            </span>
          )}
          <span className="ml-auto" />
          <OthersWaitingLink artifact={artifact} count={othersWaiting} />
        </div>
      )}
      {variant === "b" && !waiting && <SettledBanner artifact={artifact} newer={newer} othersWaiting={othersWaiting} variant={variant} />}
      {variant === "a" && <SettledBanner artifact={artifact} newer={newer} othersWaiting={othersWaiting} variant={variant} />}
      <div
        data-dp-pane=""
        data-artifact-id={artifact.id}
        className="flex-1 min-h-0 overflow-y-auto"
      >
        <Body artifact={artifact} className="max-w-4xl mx-auto p-4 space-y-4" />
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------------ */
/* Round 2 (#838): document variants c2 / c3 / c4, building on C.            */
/* ------------------------------------------------------------------------ */

/**
 * Scoped styles for the doc variants. The sheet gets its own surface tone so it
 * lifts off the canvas in dark mode (C's sheet was the app background on a
 * barely lighter canvas). C3's editorial measure: prose children sit on a
 * 720px measure; visuals, the options grid and the sticky review bar break out
 * to the sheet's full ~1100px.
 */
const DOC_CSS = `
.dp-doc { --doc-canvas: #0a0b10; --doc-sheet: #1a1d28; --doc-edge: rgba(255,255,255,0.10); --doc-shadow: 0 1px 0 rgba(255,255,255,0.04) inset, 0 18px 48px rgba(0,0,0,0.55), 0 2px 6px rgba(0,0,0,0.4); --doc-note: #1e2230; }
[data-theme="light"] .dp-doc { --doc-canvas: #e9ebf0; --doc-sheet: #ffffff; --doc-edge: rgba(15,17,23,0.10); --doc-shadow: 0 12px 36px rgba(15,17,23,0.10), 0 1px 3px rgba(15,17,23,0.08); --doc-note: #ffffff; }
.dp-doc { background: var(--doc-canvas); }
.dp-doc-sheet { background: var(--doc-sheet); border: 1px solid var(--doc-edge); box-shadow: var(--doc-shadow); }
.dp-doc-sheet [data-dp-sticky-chrome] { background: var(--doc-sheet); }
.dp-doc-note { background: var(--doc-note); border: 1px solid var(--doc-edge); }
@media (max-width: 639px) { .dp-doc-sheet { border-left: 0; border-right: 0; box-shadow: none; } }
.dp-c3-measure { max-width: 720px; margin-inline: auto; }
.dp-c3-body > *, .dp-c3-body > .space-y-4 > * { max-width: 720px; margin-inline: auto; }
.dp-c3-body > :has([data-comment-anchor^="visual:"], [data-dp-decision-options], [data-dp-sticky-chrome]),
.dp-c3-body > .space-y-4 > :has([data-comment-anchor^="visual:"], [data-dp-sticky-chrome]),
.dp-c3-body > .space-y-4 > [data-dp-sticky-chrome] { max-width: none; }
/* c3r — round 3 refinements on C3. */
.dp-c3r .dp-c3-body > .space-y-4 > :has([data-comment-anchor^="visual:"]) > h3 { max-width: 720px; margin-inline: auto; }
.dp-c3r .dp-mermaid-controls > button:first-child { color: var(--color-accent-blue); background: var(--color-accent-blue-dim); border-color: color-mix(in srgb, var(--color-accent-blue) 45%, transparent); padding: 0.3rem 0.65rem; font-weight: 600; }
.dp-c3r .dp-c3-body > .space-y-4 > :has(> [data-comment-anchor^="step:"]) { padding-bottom: 1rem; }
.dp-c3r [data-comment-anchor^="step:"] { scroll-margin-bottom: 7rem; }
[data-theme="light"] .dp-c3r [data-comment-anchor^="option:"]:not([data-recommended]) { border-color: rgba(15,17,23,0.18); }
[data-theme="light"] .dp-c3r :is(.border-border-default, .border-white\\/10, .border-white\\/\\[0\\.06\\]) { border-color: rgba(15,17,23,0.18); }
[data-theme="light"] .dp-c3r [data-select-option] { border-color: rgba(15,17,23,0.22); }
[data-theme="light"] .dp-c3r [data-comment-anchor^="visual:"] button:not(.dp-mermaid-controls button), [data-theme="light"] .dp-c3r [data-comment-anchor^="step:"] button { border: 1px solid rgba(15,17,23,0.16); }
@media (max-width: 639px) { .dp-c3r [data-dp-sticky-chrome] .flex.items-center { flex-wrap: wrap; row-gap: 0.5rem; } }
`;

function anchorLabel(c: Comment, artifact: Artifact): { key: string; label: string } | null {
  const t = c.target as { stepIndex?: number | null; optionId?: string | null };
  if (t.stepIndex != null) {
    const step = (artifact.content as { steps?: Array<{ description: string }> })?.steps?.[t.stepIndex];
    return { key: `step:${t.stepIndex}`, label: `Step ${t.stepIndex + 1}${step ? ` · ${step.description}` : ""}` };
  }
  if (t.optionId) {
    const opt = (artifact.content as { options?: Array<{ id: string; title: string }> })?.options?.find((o) => o.id === t.optionId);
    return { key: `option:${t.optionId}`, label: `Option · ${opt?.title ?? t.optionId}` };
  }
  return null;
}

interface NoteGroup { key: string; label: string; roots: Comment[]; replies: Record<string, Comment[]> }

function useNoteGroups(artifact: Artifact): NoteGroup[] {
  const comments = useChainComments(artifact.id);
  return useMemo(() => {
    const groups: Record<string, NoteGroup> = {};
    const order: string[] = [];
    const byId: Record<string, Comment> = {};
    for (const c of comments) byId[c.id] = c;
    for (const c of comments) {
      if (c.parentCommentId) continue;
      const a = anchorLabel(c, artifact);
      if (!a) continue;
      if (!groups[a.key]) { groups[a.key] = { key: a.key, label: a.label, roots: [], replies: {} }; order.push(a.key); }
      groups[a.key]!.roots.push(c);
    }
    for (const c of comments) {
      if (!c.parentCommentId) continue;
      const parent = byId[c.parentCommentId];
      if (!parent) continue;
      const a = anchorLabel(parent, artifact);
      if (!a || !groups[a.key]) continue;
      (groups[a.key]!.replies[parent.id] ??= []).push(c);
    }
    return order.map((k) => groups[k]!);
  }, [comments, artifact]);
}

function NoteBubble({ c, reply = false }: { c: Comment; reply?: boolean }) {
  const human = c.author === "human";
  return (
    <div className={reply ? "mt-2 pl-2 border-l-2 border-accent-violet/40" : ""}>
      <div className="flex items-center gap-1.5 text-2xs">
        <span className={`inline-flex items-center justify-center w-4 h-4 rounded-full text-[9px] font-bold ${human ? "bg-accent-blue text-surface-primary" : "bg-accent-violet text-surface-primary"}`}>{human ? "Y" : "C"}</span>
        <span className="font-semibold text-text-primary">{human ? "You" : "Claude"}</span>
        {c.intent === "question" && <span className="px-1 rounded bg-accent-amber-dim text-accent-amber text-[10px]">Question</span>}
      </div>
      <p className="mt-1 text-xs text-text-secondary leading-snug break-words">{c.content}</p>
    </div>
  );
}

function NoteCard({ g, compact = false }: { g: NoteGroup; compact?: boolean }) {
  return (
    <div data-testid="focus-margin-note" className={`dp-doc-note rounded-md ${compact ? "mt-3 p-2.5" : "p-3 shadow-md"} text-left`}>
      {!compact && <p className="text-[10px] uppercase tracking-wider text-text-muted truncate mb-1.5">{g.label}</p>}
      <div className="space-y-3">
        {g.roots.map((r) => (
          <div key={r.id}>
            <NoteBubble c={r} />
            {(g.replies[r.id] ?? []).map((rep) => <NoteBubble key={rep.id} c={rep} reply />)}
          </div>
        ))}
      </div>
      <button type="button" className="mt-2 text-2xs text-accent-blue hover:underline">Reply</button>
    </div>
  );
}

/** Desktop: notes absolutely placed beside their anchor (step / option),
 *  pushed down to avoid overlap, like Google Docs' comment margin. */
function MarginNotes({ groups, scrollRoot }: { groups: NoteGroup[]; scrollRoot: React.RefObject<HTMLDivElement | null> }) {
  const railRef = useRef<HTMLDivElement>(null);
  const cardRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const [tops, setTops] = useState<Record<string, number>>({});
  useLayoutEffect(() => {
    const rail = railRef.current;
    // A child's layout effect runs before the parent's ref is attached, so
    // find the scroll root from the rail instead of trusting scrollRoot here.
    const root = scrollRoot.current ?? rail?.closest<HTMLDivElement>("[data-dp-pane]") ?? null;
    if (!root || !rail) return;
    let raf = 0;
    const measure = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        const railTop = rail.getBoundingClientRect().top;
        const next: Record<string, number> = {};
        let floor = 0;
        const desired = groups
          .map((g) => {
            const el = root.querySelector<HTMLElement>(`[data-comment-anchor="${CSS.escape(g.key)}"]`);
            return { key: g.key, top: el ? el.getBoundingClientRect().top - railTop : Number.POSITIVE_INFINITY };
          })
          .sort((a, b) => a.top - b.top);
        for (const d of desired) {
          if (!Number.isFinite(d.top)) continue;
          const top = Math.max(d.top, floor);
          next[d.key] = top;
          floor = top + (cardRefs.current[d.key]?.offsetHeight ?? 80) + 10;
        }
        setTops((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
      });
    };
    measure();
    const mo = new MutationObserver(measure);
    mo.observe(root, { childList: true, subtree: true });
    const ro = new ResizeObserver(measure);
    ro.observe(root);
    return () => { cancelAnimationFrame(raf); mo.disconnect(); ro.disconnect(); };
  }, [groups, scrollRoot]);
  return (
    <div ref={railRef} className="relative w-[300px] shrink-0" aria-label="Comments in the margin">
      {groups.map((g) => (
        <div
          key={g.key}
          ref={(el) => { cardRefs.current[g.key] = el; }}
          className="absolute left-0 right-0 transition-[top] duration-150"
          style={{ top: tops[g.key] ?? 0, visibility: tops[g.key] == null ? "hidden" : "visible" }}
        >
          <div className="absolute -left-4 top-4 w-4 border-t border-dashed border-accent-amber/50" aria-hidden />
          <NoteCard g={g} />
        </div>
      ))}
    </div>
  );
}

/** Phone: each note collapses inline under the item it targets (a portal into
 *  the anchor element). */
function InlineNotes({ groups, scrollRoot }: { groups: NoteGroup[]; scrollRoot: React.RefObject<HTMLDivElement | null> }) {
  const [hosts, setHosts] = useState<Record<string, HTMLElement>>({});
  useEffect(() => {
    const root = scrollRoot.current;
    if (!root) return;
    const made: HTMLElement[] = [];
    const sync = () => {
      const next: Record<string, HTMLElement> = {};
      for (const g of groups) {
        const anchor = root.querySelector<HTMLElement>(`[data-comment-anchor="${CSS.escape(g.key)}"]`);
        if (!anchor) continue;
        let host = anchor.querySelector<HTMLElement>(":scope > [data-dp-inline-notes]");
        if (!host) {
          host = document.createElement("div");
          host.setAttribute("data-dp-inline-notes", "");
          anchor.appendChild(host);
          made.push(host);
        }
        next[g.key] = host;
      }
      setHosts((prev) => {
        const same = Object.keys(next).length === Object.keys(prev).length && Object.keys(next).every((k) => prev[k] === next[k]);
        return same ? prev : next;
      });
    };
    sync();
    const mo = new MutationObserver(sync);
    mo.observe(root, { childList: true, subtree: true });
    return () => { mo.disconnect(); for (const h of made) h.remove(); };
  }, [groups, scrollRoot]);
  return (
    <>
      {groups.map((g) => { const host = hosts[g.key]; return host ? createPortal(<NoteCard g={g} compact />, host, g.key) : null; })}
    </>
  );
}

function DocView({ artifact, variant, copy, othersWaiting, newer, sessionLabel }: {
  artifact: Artifact; variant: FocusVariant; copy: ItemCopy | null; othersWaiting: number; newer: Artifact | null; sessionLabel: string | null;
}) {
  const waiting = artifact.status === "draft" || artifact.status === "reviewing";
  const typeWord = TYPE_WORD[artifact.type] ?? artifact.type;
  const scrollRef = useRef<HTMLDivElement>(null);
  const desktop = useMediaQuery("(min-width: 1024px)");
  const groups = useNoteGroups(artifact);
  const refined = variant === "c3r";
  const c3 = variant === "c3" || refined;
  const c4 = variant === "c4";
  const showRail = c4 && desktop && groups.length > 0;
  const sheetMax = c3 ? "max-w-[1140px]" : "max-w-[800px]";
  const measure = c3 ? "dp-c3-measure" : "";
  const pad = c3 ? "px-5 sm:px-10" : "px-5 sm:px-12";

  const ask = waiting ? (
    <div data-testid="focus-needed" className="mt-3 flex flex-wrap items-baseline gap-x-2 gap-y-0.5 rounded-md border-l-2 border-accent-amber bg-accent-amber-dim/30 px-3 py-1.5 text-xs">
      <span className="text-[10px] font-bold uppercase tracking-wider text-accent-amber">Needs you</span>
      <span className="font-semibold text-text-primary">{askFor(artifact)}</span>
      {(refined || copy?.after) && <span className="text-2xs text-text-secondary"><span className="font-medium text-text-primary">After: </span>{refined ? refinedAfter(artifact) : copy?.after}</span>}
    </div>
  ) : null;

  const sheet = (
    <article className={`dp-doc-sheet sm:rounded-xl w-full min-w-0 ${showRail ? "" : "mx-auto"} ${sheetMax}`}>
      <SettledBanner artifact={artifact} newer={newer} othersWaiting={othersWaiting} variant={variant} />
      <div className={`${pad} pt-6 sm:pt-10`}>
        <div className={measure}>
          <p className="flex items-center gap-1.5 text-2xs uppercase tracking-wider text-text-muted">
            <ArtifactIcon type={artifact.type} className="text-text-muted" />
            {typeWord}{artifact.version > 1 ? ` · v${artifact.version}` : ""}
            <span className="ml-auto normal-case tracking-normal"><StatusPill artifact={artifact} /></span>
          </p>
          <h1 className="mt-2 text-xl sm:text-[28px] font-semibold leading-tight break-words">{artifact.title}</h1>
          {ask}
        </div>
      </div>
      <Body artifact={artifact} className={`${pad} pt-5 pb-2 space-y-4 text-[15px] leading-relaxed ${c3 ? "dp-c3-body" : ""}`} hideAnchoredInThread={c4} />
    </article>
  );

  const worker = artifact.presentedBy ?? null;
  // c3r (Sol r2 #2) — reaching the end expands the review footer in place; a
  // taller sticky footer would then sit over the last step until you scroll
  // again. Keep a reader who was at the bottom pinned to the bottom.
  useEffect(() => {
    const pane = scrollRef.current;
    if (!refined || !pane) return;
    let atBottom = false;
    const onScroll = () => { atBottom = pane.scrollHeight - pane.scrollTop - pane.clientHeight < 48; };
    pane.addEventListener("scroll", onScroll, { passive: true });
    const ro = new ResizeObserver(() => { if (atBottom) pane.scrollTop = pane.scrollHeight; });
    const watch = () => pane.querySelectorAll("[data-dp-sticky-chrome]").forEach((el) => ro.observe(el));
    watch();
    const mo = new MutationObserver(watch);
    mo.observe(pane, { childList: true, subtree: true });
    return () => { pane.removeEventListener("scroll", onScroll); ro.disconnect(); mo.disconnect(); };
  }, [refined]);
  const view = (
    <div className={`dp-doc ${refined ? "dp-c3r" : ""} h-screen text-text-primary flex flex-col`} data-focus-variant={variant} data-testid="focus-view">
      <style>{DOC_CSS}</style>
      <div ref={scrollRef} data-dp-pane="" data-artifact-id={artifact.id} className="flex-1 min-h-0 overflow-y-auto">
        <div className={`mx-auto px-0 sm:px-6 pt-0 sm:pt-6 ${showRail ? "max-w-[1160px]" : c3 ? "max-w-[1188px]" : "max-w-[848px]"}`}>
          <div className={`flex items-center gap-3 px-5 sm:px-1 py-2 text-2xs text-text-muted ${showRail ? "max-w-[800px]" : ""} ${refined ? "flex-wrap gap-y-1.5" : ""}`}>
            <span className="inline-flex items-center gap-2 min-w-0">
              <span className="font-semibold text-text-secondary">deepPairing</span>
              {sessionLabel && <><span aria-hidden>·</span><span className="truncate">{sessionLabel}</span></>}
              {/* c3r (Sol r2 #4) — the originating worker, when the artifact names one. */}
              {refined && worker && <><span aria-hidden>·</span><span data-testid="focus-worker" className="whitespace-nowrap">worker: <span className="font-mono text-text-secondary">{worker}</span></span></>}
            </span>
            <span className="ml-auto" />
            <span className="inline-flex items-center gap-3">
              <OthersWaitingLink artifact={artifact} count={othersWaiting} chip={refined} />
              <OpenFull artifact={artifact} compact />
            </span>
          </div>
          {showRail ? (
            <div className="flex items-start gap-8">
              {sheet}
              <MarginNotes groups={groups} scrollRoot={scrollRef} />
            </div>
          ) : sheet}
          <div className="h-6" />
        </div>
      </div>
      {c4 && !desktop && <InlineNotes groups={groups} scrollRoot={scrollRef} />}
    </div>
  );
  return refined
    ? <FocusModeContext.Provider value={{ refined: true, pageTitle: artifact.title }}>{view}</FocusModeContext.Provider>
    : view;
}
