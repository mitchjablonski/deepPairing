import path from "node:path";
import type { Artifact } from "@deeppairing/shared";
import { isDemoSessionId } from "@deeppairing/shared";
import type { ContextBank } from "./context-bank.js";
import { pendingItemsOf, type BankPendingItem } from "./pending-items.js";
import { projectHashOf } from "../project-root.js";

/**
 * #848 — THE CROSS-PROJECT INBOX, server side: one list of everything waiting
 * on the human across every registered project.
 *
 * A DERIVED READ-MODEL — no new artifact type, nothing stored. It joins two
 * things the daemon already has:
 *   - the context bank (store/context-bank.ts): a DISK read of every project in
 *     ~/.deeppairing/projects.json. Item data for other projects comes from
 *     their files, never from their daemons, so a wedged peer can't stall it
 *     and no new daemon-to-daemon traffic exists.
 *   - the /api/projects port sweep: which of those projects has a LIVE daemon,
 *     on which loopback port, at which version. Only that — the sweep is never
 *     trusted for item data, and a sweep entry for a project that is not in the
 *     local registry contributes nothing.
 * This daemon's own project is overlaid from its in-memory stores, so the rows
 * for the project you are in drop the moment you answer them.
 *
 * Membership is isDraftAwaitingReview (pending-items.ts) — the daemon's
 * pendingCount rule. A question YOU asked is the agent's turn and is never an
 * item: it is reported as `waitingOnAgent`, a separate number.
 */

export interface InboxPeer {
  projectRoot: string;
  projectHash: string;
  port: number;
  version?: string;
  /** The peer's companion refuses a deep link for another project (#848). */
  deepLinkProjectGuard?: boolean;
}

export interface InboxLiveSession {
  sessionId: string;
  artifacts: readonly Artifact[];
  unansweredQuestionCount: number;
  /** Explicit or #857-derived session label (in-memory on self only; peers are disk-only without daemon-to-daemon calls). */
  label?: string;
  /** An ended standalone review (#711) owes nothing. */
  ended?: boolean;
}

export interface InboxSelf {
  projectRoot: string;
  projectHash: string;
  port: number;
  version: string;
  sessions: InboxLiveSession[];
}

export interface InboxItem extends BankPendingItem {
  projectRoot: string;
  projectName: string;
  projectHash: string;
  sessionId: string;
  /** Narrated bank one-liner (`debrief-summary` / `changeset-summary`), or for `isSelf` an explicit/#857-derived session label (never auto-latched `meta.title` / artifact titles; peers stay disk-only). */
  sessionLabel?: string;
  /** A daemon answers for this project right now. */
  live: boolean;
  /** Loopback port of that daemon; present only when live. */
  port?: number;
  /** That daemon's SERVER_VERSION, when the sweep reported one. */
  version?: string;
  /** This daemon's own project. */
  isSelf: boolean;
  /**
   * A row may act directly: this project, or a live peer whose daemon (a) was
   * matched to the registry entry by canonical project identity and (b) says
   * its companion refuses a deep link for any other project. Anything else is
   * listed, but not linked.
   */
  verified: boolean;
  /** A demo / sample session (labelled, never hidden, never counted). */
  demo?: true;
}

export interface InboxPayload {
  generatedAt: string;
  items: InboxItem[];
  totals: {
    /** Every item, including offline projects' and demo sessions'. */
    items: number;
    /** THE amber number: items in live projects, demo sessions excluded. */
    actionable: number;
    /** Questions you asked, still owed an answer by an agent (live projects). */
    waitingOnAgent: number;
    projectsChecked: number;
    sessionsChecked: number;
    liveProjects: number;
    offlineProjects: number;
  };
  /** Items dropped by the list cap (the totals above still count them). */
  truncated?: number;
  /** Projects whose sessions could not be fully read — named, never dropped. */
  degradedProjects?: string[];
}

export const INBOX_MAX_ITEMS = 60;

/**
 * #848 — the inbox reads the bank with this TTL, longer than the companion's
 * 30s poll (the /api/projects sweep's D6 rule): every tab's polls share one
 * walk per window, so a visible tab costs one disk walk per ~60s, not one per
 * poll. `fresh` (opening the dropdown, refresh) still goes to the 2s floor.
 * The cost of that walk is measured in __tests__/inbox-cost.test.ts.
 */
export const INBOX_BANK_TTL_MS = 35_000;

/** #848 — the header carrying the companion credential (static-ui.ts). */
export const COMPANION_TOKEN_HEADER = "X-DeepPairing-Companion";

/** What a non-companion caller (a wrapper holding only the bearer) gets. */
export interface InboxCountsPayload {
  scope: "counts";
  generatedAt: string;
  totals: InboxPayload["totals"];
}

/**
 * #848 (Sol's scope ruling) — the wrapper view: aggregate counts ONLY. No
 * titles, worker or session labels, roots, project names or hashes, ports,
 * versions, or which projects are degraded. Built field by field so a new
 * InboxPayload field can never leak through by spread.
 */
export function inboxCountsOnly(inbox: InboxPayload): InboxCountsPayload {
  const t = inbox.totals;
  return {
    scope: "counts",
    generatedAt: inbox.generatedAt,
    totals: {
      items: t.items,
      actionable: t.actionable,
      waitingOnAgent: t.waitingOnAgent,
      projectsChecked: t.projectsChecked,
      sessionsChecked: t.sessionsChecked,
      liveProjects: t.liveProjects,
      offlineProjects: t.offlineProjects,
    },
  };
}

/**
 * Canonical project identity: the daemon's own rule. The registry keys a root
 * by `path.resolve` (project-registry.ts upsertProject) and a daemon's identity
 * is `projectHashOf(projectRoot)` (project-root.ts) — exact, case-sensitive,
 * platform separators. Never a hand-rolled compare: two Linux projects that
 * differ only in case are two projects.
 */
export function projectIdentity(root: string): string {
  return projectHashOf(path.resolve(root));
}

function validPort(port: unknown, window: { base: number; span: number }): port is number {
  return Number.isInteger(port) && (port as number) >= window.base && (port as number) < window.base + window.span;
}

/** Live first, blocking before review, oldest first, then project, then id. */
export function compareInboxItems(a: InboxItem, b: InboxItem): number {
  return (
    Number(b.live) - Number(a.live) ||
    (a.tier === b.tier ? 0 : a.tier === "blocking" ? -1 : 1) ||
    (a.createdAt ?? "").localeCompare(b.createdAt ?? "") ||
    a.projectName.localeCompare(b.projectName) ||
    a.artifactId.localeCompare(b.artifactId)
  );
}

export function buildInbox(input: {
  bank: ContextBank;
  peers: readonly InboxPeer[];
  self: InboxSelf;
  portWindow: { base: number; span: number };
  now?: Date;
  maxItems?: number;
}): InboxPayload {
  const { bank, self, portWindow } = input;
  const maxItems = input.maxItems ?? INBOX_MAX_ITEMS;
  const items: InboxItem[] = [];
  const degradedProjects: string[] = [];
  let waitingOnAgent = 0;
  let sessionsChecked = 0;
  let projectsChecked = 0;
  let liveProjects = 0;
  let offlineProjects = 0;
  let sawSelf = false;

  const selfId = self.projectHash || projectIdentity(self.projectRoot);
  const liveSelf = new Map<string, InboxLiveSession>();
  for (const s of self.sessions) liveSelf.set(s.sessionId, s);

  for (const project of bank.projects) {
    if (project.stale) continue;
    const id = projectIdentity(project.projectRoot);
    const isSelf = id === selfId;
    if (isSelf) sawSelf = true;
    // A peer counts as live only when the sweep found a daemon for a root the
    // LOCAL registry already knows, on a port inside our own window.
    const peer = isSelf
      ? { projectRoot: self.projectRoot, projectHash: selfId, port: self.port, version: self.version, deepLinkProjectGuard: true }
      : input.peers.find((p) =>
          typeof p.projectRoot === "string" &&
          projectIdentity(p.projectRoot) === id &&
          p.projectHash === id &&
          validPort(p.port, portWindow));
    const live = !!peer;
    const verified = isSelf || (live && peer?.deepLinkProjectGuard === true);
    projectsChecked++;
    if (live) liveProjects++;
    else offlineProjects++;
    if (project.degraded) degradedProjects.push(project.name);

    const projectHash = peer?.projectHash ?? "";
    const seen = new Set<string>();
    const push = (sessionId: string, sessionLabel: string | undefined, pending: BankPendingItem[], demo: boolean) => {
      for (const p of pending) {
        items.push({
          ...p,
          projectRoot: project.projectRoot,
          projectName: project.name,
          projectHash,
          sessionId,
          ...(sessionLabel ? { sessionLabel } : {}),
          live,
          ...(live && peer ? { port: peer.port } : {}),
          ...(peer?.version ? { version: peer.version } : {}),
          isSelf,
          verified,
          ...(demo ? { demo: true as const } : {}),
        });
      }
    };

    for (const session of project.sessions) {
      seen.add(session.sessionId);
      sessionsChecked++;
      const demo = session.fixtureLike === true || isDemoSessionId(session.sessionId);
      // Only a NARRATED one-liner names the session. The other rungs are some
      // artifact's title (often a different item's), which would mislabel the row.
      const narrated = session.derivationRung === "debrief-summary" || session.derivationRung === "changeset-summary";
      const label = narrated && session.oneLiner ? session.oneLiner : undefined;
      const overlay = isSelf ? liveSelf.get(session.sessionId) : undefined;
      if (overlay) {
        // This daemon's own, in-memory state wins over its (debounced) disk.
        if (overlay.ended) continue;
        push(session.sessionId, overlay.label ?? label, pendingItemsOf(overlay.artifacts), demo);
        if (!demo) waitingOnAgent += overlay.unansweredQuestionCount;
      } else {
        push(session.sessionId, label, session.pending ?? [], demo);
        if (live && !demo) waitingOnAgent += session.unansweredQuestionCount;
      }
    }
    if (isSelf) {
      // Live sessions the disk walk has not seen yet (first flush pending).
      for (const s of self.sessions) {
        if (seen.has(s.sessionId) || s.ended) continue;
        sessionsChecked++;
        const demo = isDemoSessionId(s.sessionId);
        push(s.sessionId, s.label, pendingItemsOf(s.artifacts), demo);
        if (!demo) waitingOnAgent += s.unansweredQuestionCount;
      }
    }
  }

  if (!sawSelf) {
    // This project is not in the registry yet (or the registry is unreadable):
    // its own live state still belongs in the inbox.
    const name = path.basename(self.projectRoot) || self.projectRoot;
    projectsChecked++;
    liveProjects++;
    for (const s of self.sessions) {
      if (s.ended) continue;
      sessionsChecked++;
      const demo = isDemoSessionId(s.sessionId);
      for (const p of pendingItemsOf(s.artifacts)) {
        items.push({
          ...p,
          projectRoot: self.projectRoot,
          projectName: name,
          projectHash: self.projectHash,
          sessionId: s.sessionId,
          ...(s.label ? { sessionLabel: s.label } : {}),
          live: true,
          port: self.port,
          version: self.version,
          isSelf: true,
          verified: true,
          ...(demo ? { demo: true as const } : {}),
        });
      }
      if (!demo) waitingOnAgent += s.unansweredQuestionCount;
    }
  }

  items.sort(compareInboxItems);
  const actionable = items.filter((i) => i.live && !i.demo).length;
  const payload: InboxPayload = {
    generatedAt: (input.now ?? new Date()).toISOString(),
    items: items.slice(0, maxItems),
    totals: {
      items: items.length,
      actionable,
      waitingOnAgent,
      projectsChecked,
      sessionsChecked,
      liveProjects,
      offlineProjects,
    },
  };
  if (items.length > maxItems) payload.truncated = items.length - maxItems;
  if (degradedProjects.length) payload.degradedProjects = degradedProjects;
  return payload;
}
