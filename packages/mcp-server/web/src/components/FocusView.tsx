import { useEffect, useMemo, useRef, type ReactNode } from "react";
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
export type FocusVariant = "a" | "b" | "c";

export function readFocusParams(): { artifactId: string; variant: FocusVariant } | null {
  if (typeof window === "undefined") return null;
  const q = new URLSearchParams(window.location.search);
  const artifactId = q.get("artifact");
  if (q.get("view") !== "focus" || !artifactId) return null;
  const v = q.get("variant");
  return { artifactId, variant: v === "a" || v === "c" ? v : "b" };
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

function OthersWaitingLink({ artifact, count }: { artifact: Artifact; count: number }) {
  if (count <= 0) return null;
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
  if (artifact.status === "draft" || artifact.status === "reviewing") return null;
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

function Body({ artifact, className }: { artifact: Artifact; className: string }) {
  return (
    <ErrorBoundary fallback={<p className="p-6 text-sm text-accent-red">This artifact failed to render.</p>}>
      <div className={className}>
        <ArtifactDetail artifact={artifact} hideHeader />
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
