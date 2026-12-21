import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { apiBase, getCurrentHost } from "../lib/api";
import { useConnectionStore } from "../stores/connection";
import { useArtifactStore, scopedVisibleArtifacts } from "../stores/artifact";
import { useInboxStore } from "../stores/inbox";
import { usePollingWhenVisible } from "../hooks/usePollingWhenVisible";
import { actionableCount, actionableProjectCount, settledKey, type InboxItem } from "../lib/inbox";
import { InboxPanel } from "./InboxPanel";

/**
 * MP1 — the project switcher, and since #848 the CROSS-PROJECT INBOX
 * (variant A of the #848 prototype): the dropdown leads with every item
 * waiting on you across every registered project, the project list below.
 *
 * ONE amber number lives on this button: the inbox's actionable count (items
 * in live projects, this one included; demo sessions and questions you asked
 * excluded). It replaced both the old "pending in OTHER projects" pill and the
 * Threads button's amber chip — two amber numbers that disagreed (items vs
 * sessions) were the worst outcome the design review named.
 *
 * Peers are discovered by the daemon's loopback port sweep (/api/projects);
 * inbox items come from /api/inbox (bearer + hash gated, disk-read by this
 * daemon — the browser never talks to another daemon).
 */
interface DiscoveredProject {
  projectRoot: string;
  projectHash: string;
  port: number;
  label: string;
  isSelf: boolean;
}

interface DiscoverySource {
  base: string;
  projectHash: string | null;
}

interface ProjectDiscovery {
  source: DiscoverySource;
  projects: DiscoveredProject[];
  failed: boolean;
}

const PROJECT_DISCOVERY_TIMEOUT_MS = 5_000;

function isDiscoveredProject(row: unknown): row is DiscoveredProject {
  if (!row || typeof row !== "object") return false;
  const project = row as Partial<DiscoveredProject>;
  return typeof project.projectRoot === "string" && project.projectRoot.length > 0 &&
    typeof project.projectHash === "string" && /^[0-9a-f]{8}$/.test(project.projectHash) &&
    typeof project.label === "string" && project.label.length > 0 &&
    typeof project.port === "number" && Number.isInteger(project.port) && project.port > 0 && project.port <= 65535 &&
    typeof project.isSelf === "boolean";
}

export function ProjectSwitcher() {
  const [discovery, setDiscovery] = useState<ProjectDiscovery | null>(null);
  const projectsRequest = useRef<AbortController | null>(null);
  const [refreshingSource, setRefreshingSource] = useState<DiscoverySource | null>(null);
  const [open, setOpen] = useState(false);
  const [switching, setSwitching] = useState(false);
  const switchProject = useConnectionStore((s) => s.switchProject);
  const projectHash = useConnectionStore((s) => s.projectHash);
  const base = apiBase();
  const source = useMemo(() => ({ base, projectHash }), [base, projectHash]);
  const currentDiscovery = discovery?.source === source ? discovery : null;
  const projects = currentDiscovery?.projects ?? [];
  const projectsFailed = currentDiscovery?.failed === true;
  const projectsRefreshing = refreshingSource === source;
  const inbox = useInboxStore((s) => s.inbox);
  const inboxLoading = useInboxStore((s) => s.loading);
  const inboxError = useInboxStore((s) => s.error);
  const loadedAt = useInboxStore((s) => s.loadedAt);
  const loadInbox = useInboxStore((s) => s.load);
  const artifacts = useArtifactStore((s) => s.artifacts);

  // This tab's own items that its LIVE store already knows are answered: the
  // row (and the count) drops the moment you respond here, not at the next poll.
  // #848 (Sol) — keyed by (sessionId, artifactId): another worker's pending
  // item with the same short id is NOT settled by this one.
  const settledHere = useMemo(() => {
    const keys = new Set<string>();
    for (const a of artifacts) if (a.status !== "draft") keys.add(settledKey(a.sessionId, a.id));
    return keys;
  }, [artifacts]);

  const refresh = useCallback(async (fresh = false) => {
    void loadInbox({ fresh });
    // A fresh read supersedes a cached poll. Background polls share the
    // in-flight read so they cannot replace a pending fresh result.
    if (projectsRequest.current && !fresh) return;
    projectsRequest.current?.abort();
    const request = new AbortController();
    projectsRequest.current = request;
    if (fresh) setRefreshingSource(source);
    const isCurrent = () => projectsRequest.current === request && apiBase() === source.base &&
      useConnectionStore.getState().projectHash === source.projectHash;
    const fail = () => {
      if (isCurrent()) setDiscovery({ source, projects: [], failed: true });
    };
    const finish = () => {
      if (projectsRequest.current !== request) return;
      projectsRequest.current = null;
      if (fresh) setRefreshingSource(null);
    };
    const deadline = setTimeout(() => {
      fail();
      finish();
      request.abort();
    }, PROJECT_DISCOVERY_TIMEOUT_MS);
    request.signal.addEventListener("abort", () => clearTimeout(deadline), { once: true });
    try {
      const response = await fetch(`${source.base}/api/projects${fresh ? "?fresh=1" : ""}`, { signal: request.signal });
      if (!response.ok) throw new Error("Project discovery request failed");
      const data: { projects?: unknown } | null = await response.json();
      const next = data?.projects;
      if (!Array.isArray(next) || !next.every(isDiscoveredProject) ||
          new Set(next.map((project) => project.port)).size !== next.length) {
        throw new Error("Unreadable project discovery response");
      }
      if (!isCurrent()) return;
      setDiscovery((prev) => {
        const same = prev?.source === source && !prev.failed &&
          prev.projects.length === next.length && prev.projects.every((p, i) => {
            const n = next[i]!;
            return p.port === n.port && p.label === n.label && p.projectRoot === n.projectRoot &&
              p.projectHash === n.projectHash && p.isSelf === n.isSelf;
          });
        return same ? prev : { source, projects: next, failed: false };
      });
    } catch {
      fail();
    } finally {
      clearTimeout(deadline);
      finish();
    }
  }, [source, loadInbox]);

  useEffect(() => {
    void refresh();
    return () => {
      projectsRequest.current?.abort();
      projectsRequest.current = null;
    };
  }, [refresh]);
  // B1 — 30s background poll, paused while the tab is hidden (PP3). Both
  // endpoints are cached daemon-side for 35s and shared by every tab; a poll
  // after expiry costs one disk walk (#848 inbox-cost test).
  usePollingWhenVisible(refresh, 30000);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  const currentHost = getCurrentHost();
  const current =
    projects.find((p) => `localhost:${p.port}` === currentHost) ??
    projects.find((p) => p.projectHash === projectHash);

  const choose = async (p: DiscoveredProject) => {
    if (projectsFailed || projectsRefreshing || apiBase() !== base ||
        useConnectionStore.getState().projectHash !== projectHash) return;
    setOpen(false);
    if (p.isSelf || `localhost:${p.port}` === currentHost) return;
    setSwitching(true);
    try {
      await switchProject(`localhost:${p.port}`, p.projectHash);
    } finally {
      setSwitching(false);
    }
  };

  /**
   * Select a row of THIS project in place — only when that is unambiguous:
   * the live store holds exactly one artifact with this id, and it belongs to
   * the item's session (`dp:focus-artifact` carries the id alone). Otherwise
   * return false and the row's own link — the exact `?session=&artifact=`
   * deep link — does the navigation (#848, Sol).
   */
  const openHere = (item: InboxItem): boolean => {
    const sameId = useArtifactStore.getState().artifacts.filter((a) => a.id === item.artifactId);
    if (sameId.length !== 1 || sameId[0]!.sessionId !== item.sessionId) return false;
    // Present but not SHOWN — Replay's cursor predates it, or the agent filter
    // hides its session — and a focus event would do nothing but close the
    // panel. The exact deep link goes there instead (#848, Sol).
    if (scopedVisibleArtifacts(sameId).length !== 1) return false;
    window.dispatchEvent(new CustomEvent("dp:focus-artifact", { detail: { artifactId: item.artifactId } }));
    setOpen(false);
    return true;
  };

  const count = actionableCount(inbox, settledHere);
  const projectCount = actionableProjectCount(inbox, settledHere);
  const hasElsewhere = (inbox?.items ?? []).some((i) => !i.isSelf);

  // Keep an open panel and its refresh control available through list changes.
  if (!open && projects.length <= 1 && !hasElsewhere && !projectsFailed) return null;

  const countLabel = `${count} item${count === 1 ? "" : "s"} need${count === 1 ? "s" : ""} you across ${
    projectCount === null ? "your projects" : `${projectCount} project${projectCount === 1 ? "" : "s"}`
  }`;

  return (
    <div className="relative shrink-0">
      <button
        onClick={() => {
          if (!open) void refresh(true);
          setOpen(!open);
        }}
        disabled={switching}
        aria-expanded={open}
        aria-haspopup="dialog"
        data-testid="project-switcher"
        className={`flex items-center gap-1.5 px-2 py-1 rounded text-2xs border border-border-default
                   text-text-secondary hover:text-text-primary hover:bg-surface-hover transition-colors disabled:opacity-50 ${open ? "bg-surface-hover" : "bg-surface-elevated"}`}
        title={count > 0 ? countLabel : "Needs you, and switch project"}
      >
        <span className="w-1.5 h-1.5 rounded-full bg-accent-green shrink-0" />
        <span className="font-medium max-w-[72px] sm:max-w-[160px] truncate">
          {switching ? "Switching…" : current?.label ?? "Select project"}
        </span>
        {/* THE amber number (#848). Hidden at 0 — never an amber zero. */}
        {count > 0 && (
          <span
            className="ml-0.5 px-1.5 rounded-full bg-accent-amber text-surface-primary text-[10px] font-bold leading-tight"
            aria-label={countLabel}
            data-testid="inbox-count"
          >
            {count}
          </span>
        )}
        <span className="text-text-muted">▾</span>
      </button>

      {open && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setOpen(false)} />
          <div
            role="dialog"
            aria-label="Needs you, across projects"
            data-testid="inbox-dialog"
            // #848 (Sol/Astra) — ONE scroll budget for the whole surface: the
            // pending rows AND the project list scroll together inside the
            // viewport, so the last row and the last project are always
            // reachable (wheel, touch, keyboard focus) on a short laptop or a
            // phone. The panel header stays pinned.
            className="fixed left-2 right-2 top-11 sm:absolute sm:left-0 sm:right-auto sm:top-full sm:mt-1 sm:w-[440px]
                       z-50 bg-surface-elevated border border-border-default rounded-lg shadow-xl
                       overflow-y-auto overscroll-contain max-h-[calc(100dvh-3.5rem)]"
          >
            <InboxPanel
              inbox={inbox}
              settledHere={settledHere}
              count={count}
              projectCount={projectCount}
              loadedAt={loadedAt}
              loading={inboxLoading}
              error={inboxError}
              onRefresh={() => void refresh(true)}
              onOpenHere={openHere}
              onNavigate={() => setOpen(false)}
            />
            {projectsFailed && (
              <div className="px-3 py-2 text-2xs text-accent-red border-t border-border-default">
                <span role="status">Couldn’t refresh projects.</span>{" "}
                <button type="button" onClick={() => void refresh(true)} disabled={projectsRefreshing} className="underline">
                  Retry projects
                </button>
              </div>
            )}
            {projects.length > 0 && (
              <div className="border-t border-border-default" data-testid="inbox-projects">
                <div className="px-3 pt-1.5 pb-1 text-[9px] font-semibold text-text-muted uppercase tracking-wide">
                  Switch project ({projects.length})
                </div>
                {projects.map((p) => {
                  const isCurrent = current?.port === p.port;
                  return (
                    <button
                      key={p.port}
                      onClick={() => choose(p)}
                      disabled={projectsRefreshing}
                      className={`w-full flex items-center gap-2 px-3 py-1.5 text-left text-xs transition-colors disabled:opacity-50 ${
                        isCurrent ? "bg-surface-hover text-text-primary" : "text-text-secondary hover:bg-surface-hover/60"
                      }`}
                      title={p.projectRoot}
                    >
                      <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${isCurrent ? "bg-accent-green" : "bg-text-muted"}`} />
                      <span className="flex-1 min-w-0 truncate">{p.label}</span>
                      <span className="text-2xs text-text-muted font-mono shrink-0">:{p.port}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
