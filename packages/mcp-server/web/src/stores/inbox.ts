import { create } from "zustand";
import { apiBase, apiGet } from "../lib/api";
import { inboxDestination, inboxRowKey, normalizeInbox, type Inbox, type InboxItem } from "../lib/inbox";

/**
 * #848 — the cross-project inbox store. Read-only: GET /api/inbox, plus the
 * click-time identity check for a peer row (GET /api/inbox/verify).
 *
 * FETCH POSTURE: the switcher polls every 30s while the tab is visible, and
 * opening the dropdown reads `fresh` (2s floors server-side). Polls are NOT
 * scan-free: the daemon re-walks every registered project's sessions when its
 * inbox cache (35s, shared by every tab) has expired — about every other poll. A
 * failed read keeps the last good inbox and records the error; it never
 * empties a list the human is looking at.
 *
 * SCOPE: rows (other projects' titles and labels) are companion-only. The
 * daemon injects a companion credential into the index.html it serves
 * (`window.__dpCompanionToken`); this module takes it once into a closure,
 * removes it from `window`, and sends it ONLY on the two inbox reads, to this
 * page's own daemon. Without it (the VS Code webview) the daemon answers with
 * counts only.
 */
export const COMPANION_TOKEN_HEADER = "X-DeepPairing-Companion";

let companionToken: string | null | undefined;
function takeCompanionToken(): string | null {
  if (companionToken !== undefined) return companionToken;
  companionToken = null;
  if (typeof window === "undefined") return null;
  const w = window as unknown as { __dpCompanionToken?: unknown };
  if (typeof w.__dpCompanionToken === "string" && w.__dpCompanionToken) companionToken = w.__dpCompanionToken;
  try {
    delete w.__dpCompanionToken;
  } catch {
    w.__dpCompanionToken = undefined;
  }
  return companionToken;
}

function companionHeaders(): Record<string, string> {
  const token = takeCompanionToken();
  return token ? { [COMPANION_TOKEN_HEADER]: token } : {};
}

interface InboxState {
  /** null = never loaded. */
  inbox: Inbox | null;
  loading: boolean;
  error: string | null;
  /** Client clock of the last successful read (the "updated Ns ago" line). */
  loadedAt: number | null;
  /**
   * Bumped every time a read lands. A click-time check is bound to the
   * generation it started in: a completion from an older generation is
   * discarded, never applied to rows the newer read produced (#848, Sol).
   */
  generation: number;
  /**
   * Per row (inboxRowKey): its destination in the last ACCEPTED read, and the
   * generation since which that destination has been unchanged. A click-time
   * verification is bound to `since`, so it survives reads that keep the
   * destination, and dies for good at the first accepted read that changes
   * it — even if the next read changes it back, and even if React batches
   * those reads into one render (A → B → A) (#848, Astra/Sol).
   */
  destinations: Record<string, { dest: string; since: number }>;
  load: (opts?: { fresh?: boolean }) => Promise<void>;
  /**
   * Ask THIS page's daemon to probe the row's port now: does it still serve
   * the expected project, and does it still refuse a deep link for another
   * one? False on any doubt (no answer, error, older daemon).
   */
  verifyPeer: (item: InboxItem) => Promise<boolean>;
  reset: () => void;
}

/**
 * Accept one inbox read: bump the generation and carry each row's
 * destination epoch forward only where its destination is unchanged.
 * Exported so a test can accept reads back-to-back inside one batch.
 */
export function acceptInboxSnapshot(
  prev: Pick<InboxState, "generation" | "destinations">,
  inbox: Inbox,
): Pick<InboxState, "inbox" | "generation" | "destinations"> {
  const generation = prev.generation + 1;
  const destinations: InboxState["destinations"] = {};
  for (const item of inbox.items) {
    const key = inboxRowKey(item);
    const d = inboxDestination(item);
    const dest = `${d.kind}|${"href" in d ? d.href : ""}`;
    const before = prev.destinations[key];
    destinations[key] = before && before.dest === dest ? before : { dest, since: generation };
  }
  return { inbox, generation, destinations };
}

let inFlight: Promise<void> | null = null;
let requestSeq = 0;

export const useInboxStore = create<InboxState>((set) => ({
  inbox: null,
  loading: false,
  error: null,
  loadedAt: null,
  generation: 0,
  destinations: {},

  load: ({ fresh } = {}) => {
    // Coalesce: a poll that lands during an in-flight read rides it.
    if (inFlight && !fresh) return inFlight;
    // #848 (Sol) — only the NEWEST request may land. A slow older poll that
    // answers after a newer open-refresh must not overwrite its rows (or
    // replace a newer success with its error).
    const id = ++requestSeq;
    const run = (async () => {
      set({ loading: true });
      try {
        const res = await apiGet(`${apiBase()}/api/inbox${fresh ? "?fresh=1" : ""}`, { headers: companionHeaders() });
        if (!res.ok) throw new Error(`Request failed (${res.status})`);
        const inbox = normalizeInbox(await res.json());
        if (!inbox) throw new Error("The daemon returned an unreadable inbox");
        if (id !== requestSeq) return;
        set((st) => ({ ...acceptInboxSnapshot(st, inbox), loading: false, error: null, loadedAt: Date.now() }));
      } catch (err) {
        if (id !== requestSeq) return;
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

  verifyPeer: async (item) => {
    if (!item.port || !item.projectHash) return false;
    try {
      const q = `port=${encodeURIComponent(String(item.port))}&hash=${encodeURIComponent(item.projectHash)}`;
      const res = await apiGet(`${apiBase()}/api/inbox/verify?${q}`, { headers: companionHeaders() });
      if (!res.ok) return false;
      const body = (await res.json()) as { verified?: unknown };
      return body?.verified === true;
    } catch {
      return false;
    }
  },

  reset: () => {
    inFlight = null;
    requestSeq++;
    companionToken = undefined;
    set((st) => ({ inbox: null, loading: false, error: null, loadedAt: null, generation: st.generation + 1, destinations: {} }));
  },
}));
