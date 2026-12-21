import { create } from "zustand";
import { apiBase, apiGet, safeFetch, sessionHeaders, ApiError } from "../lib/api";
import { normalizeBank, samePath, type ContextBank } from "../lib/bank";
import { useToastStore } from "./toast";

/**
 * THE CONTEXT BANK store — "what am I doing across all my projects".
 *
 * Read model only (`GET /api/context-bank`), plus the ONE write the surface
 * offers: closing a decision out without answering it.
 *
 * FETCH POSTURE — deliberately quiet. The endpoint is a synchronous disk walk
 * over every registered project behind a 20s TTL (and a 2s floor on `?fresh=1`),
 * so this store NEVER polls: one cached read at app bootstrap (which also feeds
 * the header badge and the landing heuristic), one `fresh` read each time the
 * surface is opened, and a manual Refresh button. Everything else is a
 * user-initiated action.
 */

/** A live peer daemon, from the /api/projects sweep — the projectRoot→port map. */
interface PeerProject {
  projectRoot: string;
  port: number;
  projectHash?: string;
}

interface CloseOutArgs {
  decisionId: string;
  artifactId: string;
  sessionId: string;
  projectRoot: string;
  note?: string;
}

interface ContextBankState {
  /** null = never loaded. Never render a bank we haven't read from the server. */
  bank: ContextBank | null;
  loading: boolean;
  error: string | null;
  /** Whether the bank surface is on screen. */
  open: boolean;
  /** Expanded re-entry cards, keyed by `${projectRoot}::${sessionId}`. */
  expanded: Record<string, boolean>;
  /**
   * Decision ARTIFACT ids this tab has optimistically closed out. Kept beside
   * the bank rather than spliced into it: the server payload stays exactly what
   * the server said, and a rollback is a single key delete. Lane membership is
   * deliberately NOT recomputed from it — a row must not leap between sections
   * under the cursor that just clicked it.
   */
  closedOut: Record<string, true>;
  /** In-flight close-outs, by artifact id (button disable + spinner). */
  closing: Record<string, true>;
  /**
   * A close-out note that did NOT land, kept by artifact id.
   *
   * The optimistic removal unmounts the row, so a rollback remounts a FRESH
   * DecisionRow — and the sentence the human just typed ("a later card replaced
   * this") died with the old component instance, on the one path where they are
   * most likely to retry. Held here so the remounted row can restore it (and
   * re-arm the confirm around it). Cleared the moment a close-out succeeds.
   */
  noteDrafts: Record<string, string>;
  /** projectRoot → "localhost:PORT" for every LIVE peer daemon. */
  peers: PeerProject[];
  checkingProjects: boolean;

  load: (opts?: { fresh?: boolean }) => Promise<void>;
  setOpen: (open: boolean) => void;
  toggleExpanded: (key: string) => void;
  closeOut: (args: CloseOutArgs) => Promise<boolean>;
  reset: () => void;
}

let loadGeneration = 0;

export const useContextBankStore = create<ContextBankState>((set) => ({
  bank: null,
  loading: false,
  error: null,
  open: false,
  expanded: {},
  closedOut: {},
  closing: {},
  noteDrafts: {},
  peers: [],
  checkingProjects: false,

  load: async ({ fresh } = {}) => {
    const generation = ++loadGeneration;
    const base = apiBase();
    const query = fresh ? "?fresh=1" : "";
    // A fresh read must verify the destination again before it can be used.
    set((state) => ({ loading: true, error: null, checkingProjects: true, peers: fresh ? [] : state.peers }));
    try {
      const res = await apiGet(`${base}/api/context-bank${query}`);
      if (!res.ok) throw new Error(`Request failed (${res.status})`);
      // Fail-soft normalization: a payload missing `totals` (older daemon,
      // truncated body) must not be able to crash the shell from a badge.
      const bank = normalizeBank(await res.json());
      if (!bank) throw new Error("The daemon returned an unreadable bank");
      if (generation !== loadGeneration) return;
      set({ bank, loading: false });
    } catch (err) {
      if (generation !== loadGeneration) return;
      set({
        loading: false,
        peers: [],
        checkingProjects: false,
        error: err instanceof Error ? err.message : "Couldn't load your threads",
      });
      return;
    }
    // The peer sweep is separate from bank loading. A failure clears the
    // switch targets while leaving the latest bank available.
    if (generation !== loadGeneration) return;
    let peers: PeerProject[] = [];
    try {
      const res = await apiGet(`${base}/api/projects${query}`);
      if (res.ok) {
        const data = (await res.json()) as {
          projects?: Array<{ projectRoot?: unknown; port?: unknown; projectHash?: unknown } | null>;
        } | null;
        if (Array.isArray(data?.projects)) {
          peers = data.projects.flatMap((peer) => {
            if (typeof peer?.projectRoot !== "string" || !peer.projectRoot.trim() ||
                typeof peer.port !== "number" || !Number.isInteger(peer.port) || peer.port < 1 || peer.port > 65535) return [];
            const { projectRoot, port, projectHash } = peer;
            if (!Object.hasOwn(peer, "projectHash")) return [{ projectRoot, port }];
            if (typeof projectHash !== "string" || !/^[0-9a-f]{8}$/.test(projectHash)) return [];
            return [{ projectRoot, port, projectHash }];
          });
        }
      }
    } catch {
      // Best effort. Publish an empty map on failure.
    }
    if (generation === loadGeneration) set({ peers, checkingProjects: false });
  },

  setOpen: (open) => set({ open }),

  toggleExpanded: (key) =>
    set((s) => {
      const next = { ...s.expanded };
      if (next[key]) delete next[key];
      else next[key] = true;
      return { expanded: next };
    }),

  /**
   * Close a decision out WITHOUT answering it (POST …/close-out → `obsolete`).
   * Optimistic: the row disappears immediately, and a 4xx/5xx puts it straight
   * back with an error toast. Silently keeping the optimistic removal would tell
   * the human a stale loop is closed when the store still owes it — the exact
   * failure class U3 exists to stop.
   *
   * CROSS-PROJECT is refused by the route (400) and the UI never offers the
   * button off-project, so this is only ever called for the current project.
   */
  closeOut: async ({ decisionId, artifactId, sessionId, projectRoot, note }) => {
    set((s) => ({
      closedOut: { ...s.closedOut, [artifactId]: true },
      closing: { ...s.closing, [artifactId]: true },
    }));
    try {
      await safeFetch(`${apiBase()}/api/decisions/${encodeURIComponent(decisionId)}/close-out`, {
        method: "POST",
        headers: sessionHeaders(sessionId),
        body: JSON.stringify({ projectRoot, sessionId, note: note?.trim() || undefined }),
      });
      set((s) => {
        const noteDrafts = { ...s.noteDrafts };
        delete noteDrafts[artifactId];
        return { noteDrafts };
      });
      return true;
    } catch (err) {
      set((s) => {
        const closedOut = { ...s.closedOut };
        delete closedOut[artifactId];
        const trimmed = note?.trim();
        return {
          closedOut,
          // Give the remounted row its note back — see noteDrafts.
          noteDrafts: trimmed ? { ...s.noteDrafts, [artifactId]: trimmed } : s.noteDrafts,
        };
      });
      const apiErr = err instanceof ApiError ? err : null;
      useToastStore.getState().push({
        kind: "error",
        title:
          apiErr?.code === "decision_already_resolved"
            ? "That decision was already answered"
            : "Couldn't close that decision out",
        body:
          apiErr?.message ??
          "The card is still open — nothing was changed. Try again, or open it in its session.",
      });
      return false;
    } finally {
      set((s) => {
        const closing = { ...s.closing };
        delete closing[artifactId];
        return { closing };
      });
    }
  },

  reset: () => {
    loadGeneration++;
    set({
      bank: null,
      loading: false,
      error: null,
      open: false,
      expanded: {},
      closedOut: {},
      closing: {},
      noteDrafts: {},
      peers: [],
      checkingProjects: false,
    });
  },
}));

export function targetForProject(peers: PeerProject[], projectRoot: string): { host: string; projectHash: string | undefined } | null {
  // Match the root used to compute the project hash. Folding case first
  // could send both the port and the hash of a different project.
  let match = peers.find((p) => p.projectRoot === projectRoot);
  if (!match && /^(?:[a-z]:[\\/]|\\\\)/i.test(projectRoot)) {
    // Only tolerate spelling differences for a single legacy Windows peer.
    const candidates = peers.filter((p) => samePath(p.projectRoot, projectRoot));
    if (candidates.length === 1 && !candidates[0]!.projectHash) match = candidates[0];
  }
  return match ? { host: `localhost:${match.port}`, projectHash: match.projectHash } : null;
}

/** "localhost:PORT" for a registered project with a LIVE daemon, else null. */
export function hostForProject(peers: PeerProject[], projectRoot: string): string | null {
  return targetForProject(peers, projectRoot)?.host ?? null;
}
