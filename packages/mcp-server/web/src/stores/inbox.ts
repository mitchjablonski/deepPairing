import { create } from "zustand";
import { apiBase, apiGet } from "../lib/api";
import { normalizeInbox, type Inbox } from "../lib/inbox";

/**
 * #848 — the cross-project inbox store. Read-only: one GET /api/inbox.
 *
 * FETCH POSTURE: the switcher polls every 30s while the tab is visible (riding
 * the daemon's 35s sweep cache and 20s bank cache, so a poll does no new scan
 * work), and opening the dropdown reads `fresh` (2s floors server-side). A
 * failed read keeps the last good inbox and records the error; it never
 * empties a list the human is looking at.
 */
interface InboxState {
  /** null = never loaded. */
  inbox: Inbox | null;
  loading: boolean;
  error: string | null;
  /** Client clock of the last successful read (the "updated Ns ago" line). */
  loadedAt: number | null;
  load: (opts?: { fresh?: boolean }) => Promise<void>;
  reset: () => void;
}

let inFlight: Promise<void> | null = null;

export const useInboxStore = create<InboxState>((set) => ({
  inbox: null,
  loading: false,
  error: null,
  loadedAt: null,

  load: ({ fresh } = {}) => {
    // Coalesce: a poll that lands during an open-refresh rides it.
    if (inFlight && !fresh) return inFlight;
    const run = (async () => {
      set({ loading: true });
      try {
        const res = await apiGet(`${apiBase()}/api/inbox${fresh ? "?fresh=1" : ""}`);
        if (!res.ok) throw new Error(`Request failed (${res.status})`);
        const inbox = normalizeInbox(await res.json());
        if (!inbox) throw new Error("The daemon returned an unreadable inbox");
        set({ inbox, loading: false, error: null, loadedAt: Date.now() });
      } catch (err) {
        set({ loading: false, error: err instanceof Error ? err.message : "Couldn't load the inbox" });
      }
    })();
    inFlight = run;
    // `run` never rejects (the body catches), so this chain is safe.
    void run.finally(() => {
      if (inFlight === run) inFlight = null;
    });
    return run;
  },

  reset: () => {
    inFlight = null;
    set({ inbox: null, loading: false, error: null, loadedAt: null });
  },
}));
