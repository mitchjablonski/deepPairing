import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { Artifact } from "@deeppairing/shared";
import { useArtifactStore } from "../stores/artifact";
import { useConnectionStore } from "../stores/connection";
import { useReplayStore } from "../stores/replay";
import { orderedPendingArtifacts } from "../lib/attention";
import { sessionLabelsFrom } from "../lib/sessionLabel";
import { FocusModeContext } from "../lib/focusMode";
import { companionArtifactHref, companionSessionHref, focusViewHref } from "../lib/focusViewParams";
import { ArtifactDetail, statusColors, statusLabelFor } from "./ArtifactPanel";
import { ArtifactIcon } from "./icons/ArtifactIcons";
import { ErrorBoundary } from "./ErrorBoundary";

/**
 * #838 — the focus view: ONE artifact, no sidebar.
 * `?session=<sid>&artifact=<id>&view=focus` (design "C3 refined", #839).
 *
 * No sidebar, queue strip, project switcher or session bar. The body is the
 * real ArtifactDetail inside a FocusModeContext, so every action (Approve,
 * Request changes, Respond, Select an option) is the live one, offline-gated by
 * the same useOfflineReason as the full companion. The few shared renderers
 * the context adapts are unchanged outside this view.
 *
 * Layout: a doc sheet lifted off the canvas, ~1140px wide; prose sits on a
 * 720px measure while diagrams, the options row and the sticky review bar
 * break out to the sheet's width.
 */

const TYPE_WORD: Record<string, string> = {
  research: "Findings", spec: "Spec", plan: "Plan", decision: "Decision", code_change: "Code change",
  changeset: "Changeset", reasoning: "Reasoning", debrief: "Debrief", explainer: "Explainer", page: "Page",
};

/** Statuses that end an artifact without a newer version to follow. */
const CLOSED = new Set(["retracted", "rejected", "obsolete"]);

/** How long to wait for a cross-session link's replay before saying "not found". */
export const FOCUS_NOT_FOUND_GRACE_MS = 8000;

/** The pending cue: the handoff happens at Claude's next check-in. */
export const CHECK_IN = "Claude picks this up at its next check-in";

/** What you're being asked to do, in one imperative phrase. */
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

function afterCue(a: Artifact): string {
  if (a.type === "decision") return `${CHECK_IN}, then builds the option you pick`;
  if (a.type === "plan") {
    const n = ((a.content as { steps?: unknown[] })?.steps ?? []).length;
    return `${CHECK_IN} · Approve → it runs the ${n} ${n === 1 ? "step" : "steps"} · Request changes → it revises the plan`;
  }
  return CHECK_IN;
}

/** The newest version in this artifact's chain (follows parentId forward). */
function newestDescendant(artifacts: Artifact[], id: string): Artifact | null {
  let current = id;
  let found: Artifact | null = null;
  const seen = new Set<string>([id]);
  for (;;) {
    const child = artifacts.find((a) => a.parentId === current);
    if (!child || seen.has(child.id)) break;
    seen.add(child.id);
    found = child;
    current = child.id;
  }
  return found;
}

/**
 * Scoped styles. Every rule hangs off `.dp-focus`, which only this view
 * renders, so the full companion never sees them.
 */
const FOCUS_CSS = `
.dp-focus { --doc-canvas: #0a0b10; --doc-sheet: #1a1d28; --doc-edge: rgba(255,255,255,0.10); --doc-shadow: 0 1px 0 rgba(255,255,255,0.04) inset, 0 18px 48px rgba(0,0,0,0.55), 0 2px 6px rgba(0,0,0,0.4); }
[data-theme="light"] .dp-focus { --doc-canvas: #e9ebf0; --doc-sheet: #ffffff; --doc-edge: rgba(15,17,23,0.10); --doc-shadow: 0 12px 36px rgba(15,17,23,0.10), 0 1px 3px rgba(15,17,23,0.08); }
.dp-focus { background: var(--doc-canvas); }
.dp-focus-sheet { background: var(--doc-sheet); border: 1px solid var(--doc-edge); box-shadow: var(--doc-shadow); }
.dp-focus-sheet [data-dp-sticky-chrome] { background: var(--doc-sheet); }
@media (max-width: 639px) { .dp-focus-sheet { border-left: 0; border-right: 0; box-shadow: none; } }
.dp-focus-measure { max-width: 720px; margin-inline: auto; }
.dp-focus-body > *, .dp-focus-body > .space-y-4 > * { max-width: 720px; margin-inline: auto; }
.dp-focus-body > :has([data-comment-anchor^="visual:"], [data-dp-decision-options], [data-dp-sticky-chrome]),
.dp-focus-body > .space-y-4 > :has([data-comment-anchor^="visual:"], [data-dp-sticky-chrome]),
.dp-focus-body > .space-y-4 > [data-dp-sticky-chrome] { max-width: none; }
.dp-focus-body > .space-y-4 > :has([data-comment-anchor^="visual:"]) > h3 { max-width: 720px; margin-inline: auto; }
.dp-focus .dp-mermaid-controls > button:first-child { color: var(--color-accent-blue); background: var(--color-accent-blue-dim); border-color: color-mix(in srgb, var(--color-accent-blue) 45%, transparent); padding: 0.3rem 0.65rem; font-weight: 600; }
.dp-focus-body > .space-y-4 > :has(> [data-comment-anchor^="step:"]) { padding-bottom: 1rem; }
.dp-focus [data-comment-anchor^="step:"] { scroll-margin-bottom: 7rem; }
[data-theme="light"] .dp-focus [data-dp-focus-option]:not([data-recommended]) { border-color: rgba(15,17,23,0.18); }
[data-theme="light"] .dp-focus :is(.border-border-default, .border-white\\/10, .border-white\\/\\[0\\.06\\]):not([data-comment-anchor^="step:"] button[aria-pressed]) { border-color: rgba(15,17,23,0.18); }
[data-theme="light"] .dp-focus [data-select-option] { border-color: rgba(15,17,23,0.22); }
[data-theme="light"] .dp-focus [data-comment-anchor^="visual:"] button:not(.dp-mermaid-controls button),
[data-theme="light"] .dp-focus [data-comment-anchor^="step:"] button:not([aria-pressed]) { border: 1px solid rgba(15,17,23,0.16); }
@media (max-width: 639px) { .dp-focus [data-dp-sticky-chrome] .flex.items-center { flex-wrap: wrap; row-gap: 0.5rem; } }
`;

function OpenFull({ sessionId, artifactId }: { sessionId: string | null; artifactId: string }) {
  return (
    <a
      href={companionArtifactHref(sessionId, artifactId)}
      data-testid="focus-open-full"
      className="shrink-0 text-2xs text-accent-blue hover:underline whitespace-nowrap"
      title="Open this item in the full companion, with the queue and every session"
    >
      <span className="sm:hidden">Full view ↗</span>
      <span className="hidden sm:inline">Open in full companion ↗</span>
    </a>
  );
}

/** Actionable but secondary: a quiet outlined chip, never the amber "needs you" tone. */
function OthersWaitingLink({ sessionId, count }: { sessionId: string; count: number }) {
  if (count <= 0) return null;
  const items = `${count} other ${count === 1 ? "item" : "items"} waiting`;
  return (
    <a
      href={companionSessionHref(sessionId)}
      data-testid="focus-others-waiting"
      aria-label={items}
      className="shrink-0 inline-flex items-center gap-1 rounded-full border border-border-default px-2 py-0.5 text-2xs text-text-secondary hover:text-accent-blue hover:border-accent-blue/50 transition-colors whitespace-nowrap"
      title="Open the full companion to see the other items waiting for you"
    >
      <span className="sm:hidden">+{count} waiting</span>
      <span className="hidden sm:inline">{items}</span>
      <span aria-hidden>→</span>
    </a>
  );
}

/** Once the artifact stops waiting on you: name the outcome, or follow the newer version. */
function SettledBanner({ artifact, newer, othersWaiting }: { artifact: Artifact; newer: Artifact | null; othersWaiting: number }) {
  const decisionId = (artifact.content as { decisionId?: string })?.decisionId ?? "";
  const chosenId = useArtifactStore((s) => (decisionId ? s.resolvedDecisions[decisionId]?.optionId ?? null : null));
  if (artifact.status === "draft" || artifact.status === "reviewing") return null;
  const superseded = artifact.status === "superseded" && newer ? newer : null;
  const chosen = chosenId
    ? (artifact.content as { options?: Array<{ id: string; title: string }> })?.options?.find((o) => o.id === chosenId)?.title ?? null
    : null;
  const tone = superseded
    ? "border-accent-blue/40 bg-accent-blue-dim/40"
    : artifact.status === "approved" ? "border-accent-green/40 bg-accent-green-dim/40" : "border-border-default bg-surface-elevated";
  let headline: ReactNode;
  let sub: string | null = null;
  if (superseded) {
    headline = <>Claude replaced this with v{superseded.version}.</>;
    sub = superseded.status === "draft"
      ? `v${superseded.version} is waiting for you. Your comments carried over.`
      : `v${superseded.version} is ${statusLabelFor(superseded).toLowerCase()}.`;
  } else if (artifact.status === "approved") {
    headline = artifact.type === "decision"
      ? <>✓ You picked {chosen ? <>“{chosen}”</> : "an option"}.</>
      : artifact.type === "explainer" || artifact.type === "debrief"
        ? <>✓ You marked this read.</>
        : <>✓ You approved this.</>;
    sub = `${CHECK_IN}.`;
  } else if (artifact.status === "revised") {
    headline = <>You asked for changes.</>;
    sub = `${CHECK_IN} and revises it.`;
  } else {
    headline = <>{statusLabelFor(artifact)}.</>;
  }
  return (
    <div role="status" data-testid="focus-settled" className={`mx-3 sm:mx-4 mt-3 mb-1 rounded-md border px-3 py-2 text-xs flex flex-wrap items-center gap-x-3 gap-y-1.5 ${tone}`}>
      <span className="font-semibold text-text-primary">{headline}</span>
      {sub && <span className="text-text-secondary">{sub}</span>}
      <span className="ml-auto" />
      {superseded ? (
        <a
          href={focusViewHref(superseded.sessionId, superseded.id)}
          data-testid="focus-open-newer"
          className="px-2.5 py-1 rounded bg-accent-blue text-surface-primary font-semibold text-2xs hover:brightness-110 whitespace-nowrap"
        >
          Open v{superseded.version} →
        </a>
      ) : othersWaiting > 0 ? (
        <OthersWaitingLink sessionId={artifact.sessionId} count={othersWaiting} />
      ) : (
        <span className="text-2xs text-text-secondary">Nothing else is waiting for you.</span>
      )}
    </div>
  );
}

/** Loading, unknown id, or a closed item: a calm full-page note. */
function FocusNotice({ testId, title, body, sessionId, artifactId, banner }: {
  testId: string; title: string; body?: string; sessionId: string | null; artifactId: string | null; banner?: ReactNode;
}) {
  return (
    <div className="dp-focus h-screen text-text-primary flex flex-col" data-testid={testId}>
      <style>{FOCUS_CSS}</style>
      {banner}
      <div className="flex-1 min-h-0 flex items-center justify-center p-6">
        <div className="dp-focus-sheet rounded-xl max-w-md w-full p-6 text-center">
          <p className="text-sm font-semibold">{title}</p>
          {body && <p className="mt-2 text-xs text-text-secondary leading-relaxed">{body}</p>}
          {artifactId && (
            <a
              href={companionArtifactHref(sessionId, artifactId)}
              data-testid="focus-open-full"
              className="mt-4 inline-block px-3 py-1.5 rounded border border-accent-blue/50 text-xs font-semibold text-accent-blue hover:bg-accent-blue-dim"
            >
              Open in full companion ↗
            </a>
          )}
        </div>
      </div>
    </div>
  );
}

export interface FocusViewProps {
  artifactId: string;
  /** `?session=` from the link, if any. */
  requestedSessionId: string | null;
  /** The current binding's first snapshot has applied (selectHydratedForBinding). */
  hydrated: boolean;
  /** A top-of-page banner (the offline notice), above the sheet. */
  banner?: ReactNode;
  /** App-level overlays that must stay reachable (toasts, dialogs, offline banner). */
  children?: ReactNode;
}

export function FocusView({ artifactId, requestedSessionId, hydrated, banner, children }: FocusViewProps) {
  const artifacts = useArtifactStore((s) => s.artifacts);
  const openArtifact = useArtifactStore((s) => s.openArtifact);
  const activeSessions = useConnectionStore((s) => s.activeSessions);
  const boundSessionId = useConnectionStore((s) => s.sessionId);
  const replaySessionId = useReplayStore((s) => (s.active ? s.sessionId : null));
  const artifact = artifacts.find((a) => a.id === artifactId) ?? null;

  // Not found is only said once the store could have it: the bound session has
  // hydrated and, for a link into another session, its replay has loaded (or
  // the grace ran out — the session may not exist at all).
  const crossSession = !!requestedSessionId && requestedSessionId !== boundSessionId && requestedSessionId !== replaySessionId;
  const [graceOver, setGraceOver] = useState(false);
  useEffect(() => {
    if (artifact || !hydrated || !crossSession) return;
    const t = setTimeout(() => setGraceOver(true), FOCUS_NOT_FOUND_GRACE_MS);
    return () => clearTimeout(t);
  }, [artifact, hydrated, crossSession]);

  // Select it once, so selection-keyed behaviour (keyboard, sibling sync) agrees.
  const opened = useRef(false);
  useEffect(() => {
    if (!artifact || opened.current) return;
    opened.current = true;
    if (useArtifactStore.getState().selectedArtifactId !== artifact.id) openArtifact(artifact.id);
  }, [artifact, openArtifact]);

  if (!artifact) {
    const searching = !hydrated || (crossSession && !graceOver);
    return (
      <>
        {searching ? (
          <FocusNotice testId="focus-loading" title="Opening this item…" sessionId={null} artifactId={null} banner={banner} />
        ) : (
          <FocusNotice
            testId="focus-not-found"
            title="We couldn't find this item"
            body="It may belong to a session this companion isn't showing, or the link may be out of date. The full companion has every session."
            sessionId={requestedSessionId}
            artifactId={artifactId}
            banner={banner}
          />
        )}
        {children}
      </>
    );
  }
  return (
    <>
      <FocusDoc artifact={artifact} artifacts={artifacts} sessionLabel={sessionLabelsFrom(activeSessions)[artifact.sessionId] ?? null} banner={banner} />
      {children}
    </>
  );
}

function FocusDoc({ artifact, artifacts, sessionLabel, banner }: { artifact: Artifact; artifacts: Artifact[]; sessionLabel: string | null; banner?: ReactNode }) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const newer = useMemo(() => newestDescendant(artifacts, artifact.id), [artifacts, artifact.id]);
  const othersWaiting = useMemo(
    () => orderedPendingArtifacts(artifacts.filter((a) => a.sessionId === artifact.sessionId)).filter((a) => a.id !== artifact.id).length,
    [artifacts, artifact.sessionId, artifact.id],
  );
  const focusMode = useMemo(() => ({ pageTitle: artifact.title }), [artifact.title]);

  // Reaching the end expands the review footer in place; the taller sticky
  // footer would then sit over the last step. Keep a reader who was at the
  // bottom pinned to the bottom.
  useEffect(() => {
    const pane = scrollRef.current;
    if (!pane || typeof ResizeObserver === "undefined" || typeof MutationObserver === "undefined") return;
    let atBottom = false;
    const onScroll = () => { atBottom = pane.scrollHeight - pane.scrollTop - pane.clientHeight < 48; };
    pane.addEventListener("scroll", onScroll, { passive: true });
    const ro = new ResizeObserver(() => { if (atBottom) pane.scrollTop = pane.scrollHeight; });
    const watch = () => pane.querySelectorAll("[data-dp-sticky-chrome]").forEach((el) => ro.observe(el));
    watch();
    const mo = new MutationObserver(watch);
    mo.observe(pane, { childList: true, subtree: true });
    return () => { pane.removeEventListener("scroll", onScroll); ro.disconnect(); mo.disconnect(); };
  }, []);

  if (CLOSED.has(artifact.status) || (artifact.status === "superseded" && !newer)) {
    return (
      <FocusNotice
        testId="focus-closed"
        title={`This item is closed: ${statusLabelFor(artifact).toLowerCase()}`}
        body={`“${artifact.title}” no longer needs you. The full companion has its history and anything else waiting.`}
        sessionId={artifact.sessionId}
        artifactId={artifact.id}
        banner={banner}
      />
    );
  }

  const waiting = artifact.status === "draft" || artifact.status === "reviewing";
  const typeWord = TYPE_WORD[artifact.type] ?? artifact.type;
  const worker = artifact.presentedBy ?? null;

  return (
    <FocusModeContext.Provider value={focusMode}>
      <div className="dp-focus h-screen text-text-primary flex flex-col" data-testid="focus-view">
        <style>{FOCUS_CSS}</style>
        {banner}
        <div ref={scrollRef} data-dp-pane="" data-artifact-id={artifact.id} className="flex-1 min-h-0 overflow-y-auto">
          <div className="mx-auto px-0 sm:px-6 pt-0 sm:pt-6 max-w-[1188px]">
            <nav aria-label="Breadcrumb" className="flex flex-wrap items-center gap-3 gap-y-1.5 px-5 sm:px-1 py-2 text-2xs text-text-muted">
              <span className="inline-flex items-center gap-2 min-w-0">
                <span className="font-semibold text-text-secondary">deepPairing</span>
                {sessionLabel && <><span aria-hidden>·</span><span className="truncate">{sessionLabel}</span></>}
                {worker && (
                  <>
                    <span aria-hidden>·</span>
                    <span data-testid="focus-worker" className="whitespace-nowrap">worker: <span className="font-mono text-text-secondary">{worker}</span></span>
                  </>
                )}
              </span>
              <span className="ml-auto" />
              <span className="inline-flex items-center gap-3">
                <OthersWaitingLink sessionId={artifact.sessionId} count={othersWaiting} />
                <OpenFull sessionId={artifact.sessionId} artifactId={artifact.id} />
              </span>
            </nav>
            <article className="dp-focus-sheet sm:rounded-xl w-full min-w-0 mx-auto max-w-[1140px]">
              <SettledBanner artifact={artifact} newer={newer} othersWaiting={othersWaiting} />
              <div className="px-5 sm:px-10 pt-6 sm:pt-10">
                <div className="dp-focus-measure">
                  <p className="flex items-center gap-1.5 text-2xs uppercase tracking-wider text-text-muted">
                    <ArtifactIcon type={artifact.type} className="text-text-muted" />
                    {typeWord}{artifact.version > 1 ? ` · v${artifact.version}` : ""}
                    <span className="ml-auto normal-case tracking-normal">
                      <span data-testid="focus-status" className={`px-1.5 py-0.5 text-2xs font-medium rounded shrink-0 ${statusColors[artifact.status] ?? ""}`}>
                        {statusLabelFor(artifact)}
                      </span>
                    </span>
                  </p>
                  <h1 className="mt-2 text-xl sm:text-[28px] font-semibold leading-tight break-words">{artifact.title}</h1>
                  {waiting && (
                    <div data-testid="focus-needed" className="mt-3 flex flex-wrap items-baseline gap-x-2 gap-y-0.5 rounded-md border-l-2 border-accent-amber bg-accent-amber-dim/30 px-3 py-1.5 text-xs">
                      <span className="text-[10px] font-bold uppercase tracking-wider text-accent-amber">Needs you</span>
                      <span className="font-semibold text-text-primary">{askFor(artifact)}</span>
                      <span className="text-2xs text-text-secondary"><span className="font-medium text-text-primary">After: </span>{afterCue(artifact)}</span>
                    </div>
                  )}
                </div>
              </div>
              <ErrorBoundary fallback={<p className="p-6 text-sm text-accent-red">This item failed to render. Open it in the full companion.</p>}>
                <div className="dp-focus-body px-5 sm:px-10 pt-5 pb-2 space-y-4 text-[15px] leading-relaxed">
                  <ArtifactDetail artifact={artifact} />
                </div>
              </ErrorBoundary>
            </article>
            <div className="h-6" />
          </div>
        </div>
      </div>
    </FocusModeContext.Provider>
  );
}
