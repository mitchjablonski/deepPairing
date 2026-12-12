import { useCallback, useEffect, useRef, useState } from "react";
import { errorMessage } from "@deeppairing/shared";
import { apiBase, sessionHeaders } from "../../lib/api";
import { useOfflineReason } from "../../hooks/useOfflineReason";
import { useConnectionStore } from "../../stores/connection";

/**
 * #866 slice 2 — this project's stances and their aliases, in the Ledger
 * drawer's Stances tab. An alias is another name for the same rejected
 * approach; a match on it ASKS, never refuses. Confirming one widens what the
 * gate catches, so only the human does it, here or with
 * `deeppairing stance alias`. The agent can only SUGGEST aliases
 * (record_stance); a suggestion does nothing until it is confirmed here.
 *
 * Every edit carries the `revision` of the row the human saw; the daemon
 * refuses it (409) when that stance was retired, re-recorded or duplicated
 * since, and the list reloads for a fresh review. Every act control is gated
 * on useOfflineReason (#465): disabled with the reason while the tab is
 * disconnected; the draft input stays editable and keeps its text.
 */
export interface ProjectStanceRow {
  id: string;
  concept: string;
  reason: string | null;
  scope: "project" | "page_rule_out";
  /** #866 review — the reviewed row's revision; sent back with every edit. */
  revision: string;
  aliases?: string[];
  suggestedAliases?: string[];
}

/** #866 review — distinct operations, each touching only its own list. */
type AliasEdit = { add?: string[]; confirm?: string[]; remove?: string[]; dismiss?: string[] };

/** #866 review — the daemon and project a list belongs to. Rows are never
 *  shown under another project (another daemon, or another project's hash on
 *  the same port after a restart). A hash not yet known on either side is
 *  treated as the same project, so drafts survive the hash arriving. */
type ProjectId = { host: string; hash: string | null };
function projectId(): ProjectId {
  return {
    host: apiBase() || (typeof window !== "undefined" ? window.location.host : ""),
    hash: useConnectionStore.getState().projectHash ?? null,
  };
}
function sameProject(a: ProjectId, b: ProjectId): boolean {
  return a.host === b.host && (a.hash === null || b.hash === null || a.hash === b.hash);
}
/** #866 round 5 — the full binding a read is sent under: the project plus the
 *  session and project root its headers carry. On a same-port restart the
 *  socket can reconnect before the authoritative binding arrives, so a read
 *  sent with the old headers may 409; the binding arriving afterwards starts
 *  a new read and makes every older one non-authoritative. */
function fetchBinding(): string {
  const s = useConnectionStore.getState();
  const p = projectId();
  return `${p.host}#${p.hash ?? ""}#${s.sessionId ?? ""}@${s.projectRoot ?? ""}`;
}

async function postAliases(stance: ProjectStanceRow, body: AliasEdit): Promise<{ error: string | null; stale: boolean }> {
  try {
    const res = await fetch(`${apiBase()}/api/stances/${encodeURIComponent(stance.id)}/aliases`, {
      method: "POST",
      headers: sessionHeaders(),
      body: JSON.stringify({ ...body, revision: stance.revision }),
    });
    if (res.ok) return { error: null, stale: false };
    const data = await res.json().catch(() => ({}));
    // 409: the reviewed row or name changed; 404: the stance was retired.
    // Both mean the list is stale, so it reloads.
    return { error: typeof data?.error === "string" ? data.error : `Request failed (${res.status})`, stale: res.status === 409 || res.status === 404 };
  } catch (err) {
    return { error: errorMessage(err), stale: false };
  }
}

export function StanceAliases() {
  // #866 review — the last good list, tagged with the daemon it came from.
  // A failed refresh keeps it (marked stale) so other rows' drafts survive,
  // and retries on reconnect; it is never shown under another binding.
  const [list, setList] = useState<{ project: ProjectId; rows: ProjectStanceRow[]; stale: boolean } | null>(null);
  const [error, setError] = useState<{ project: ProjectId; text: string } | null>(null);
  const offline = useOfflineReason();
  // #866 round 5 — subscribe to the authoritative binding, not just the host:
  // a session or project binding that arrives after the socket reconnects
  // starts a fresh read.
  const sessionId = useConnectionStore((s) => s.sessionId);
  const projectRoot = useConnectionStore((s) => s.projectRoot);
  const projectHash = useConnectionStore((s) => s.projectHash);
  const here = projectId();
  const binding = fetchBinding();
  // #866 review — only the LATEST read under the CURRENT binding may change
  // the list: a late, older read (or one sent under a binding since replaced,
  // such as a 409 for old session headers) is dropped, so it can't reinstate
  // an old snapshot, mark fresh data stale, or hide the new list and the
  // drafts under it.
  const generation = useRef(0);
  const load = useCallback(async () => {
    const at = fetchBinding();
    const project = projectId();
    const mine = ++generation.current;
    const current = () => generation.current === mine && fetchBinding() === at;
    const keepStale = () => {
      if (!current()) return;
      setList((prev) => (prev && sameProject(prev.project, project) ? { ...prev, stale: true } : null));
    };
    try {
      const res = await fetch(`${apiBase()}/api/stances`, { headers: sessionHeaders() });
      // A supplementary list: a failed read (or an older daemon) never puts
      // an error in the Ledger; it keeps what it had, marked stale.
      if (!res.ok) { keepStale(); return; }
      const data = await res.json();
      if (!current()) return;
      setList({ project, rows: Array.isArray(data?.stances) ? data.stances : [], stale: false });
    } catch {
      keepStale();
    }
  }, []);
  useEffect(() => { void load(); }, [load, binding, sessionId, projectRoot, projectHash]);
  // Retry when the tab RECONNECTS (offline → online) and the list is missing
  // or stale. Not on mount: the read above already runs then.
  const wasOffline = useRef(!!offline);
  const needsRetry = !list || list.stale;
  useEffect(() => {
    const reconnected = wasOffline.current && !offline;
    wasOffline.current = !!offline;
    if (reconnected && needsRetry) void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [offline]);

  const edit = async (stance: ProjectStanceRow, body: AliasEdit) => {
    const at = projectId();
    const { error: failed, stale } = await postAliases(stance, body);
    if (!sameProject(projectId(), at)) return !failed; // left this project meanwhile
    setError(failed ? { project: at, text: failed } : null);
    // A stale review reloads too, so the human sees what changed.
    if (!failed || stale) await load();
    return !failed;
  };

  // Rows (and the drafts under them) stay across a session rebinding within
  // the same project; they are never shown under another project.
  const current = list && sameProject(list.project, here) ? list : null;
  const rows = (current?.rows ?? []).filter((s) => s.scope !== "page_rule_out");
  const shownError = error && sameProject(error.project, here) ? error.text : null;
  if (rows.length === 0 && !shownError) return null;
  return (
    <div className="px-5 py-3 border-b border-border-default space-y-2" data-testid="stance-aliases">
      <div className="text-2xs font-semibold text-text-secondary">This project's stances</div>
      <p className="text-2xs text-text-muted">
        Add other names for a rejected approach. An alias never refuses: a matching edit asks you first in Claude Code, and a matching proposal gets a note naming the stance (your auto-approval settings still apply).
      </p>
      {current?.stale && (
        <p role="status" className="text-2xs text-accent-amber" data-testid="stance-aliases-stale">
          Couldn't refresh this list; showing the last one loaded. It retries when the connection is back.
        </p>
      )}
      <ul className="space-y-2">
        {rows.map((s) => (
          <StanceAliasRow key={s.id} stance={s} onEdit={edit} />
        ))}
      </ul>
      {shownError && <div role="alert" className="text-2xs text-accent-red">{shownError}</div>}
    </div>
  );
}

function StanceAliasRow({
  stance,
  onEdit,
}: {
  stance: ProjectStanceRow;
  onEdit: (stance: ProjectStanceRow, body: AliasEdit) => Promise<boolean>;
}) {
  const offline = useOfflineReason();
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState(false);
  // #866 review — the latest draft (a slow post must not clear newer typing)
  // and a synchronous in-flight latch (Enter can resubmit before `busy` renders).
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const inFlight = useRef(false);
  const run = async (body: AliasEdit) => {
    // Disabled buttons can't fire this, but Enter in the input can: the
    // submit path is gated too, and the draft is kept for when it reconnects.
    if (offline || inFlight.current) return false;
    inFlight.current = true;
    setBusy(true);
    try {
      return await onEdit(stance, body);
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };
  const aliases = stance.aliases ?? [];
  const suggested = stance.suggestedAliases ?? [];
  const chip = "inline-flex items-center gap-1 rounded border border-border-default px-1.5 py-0.5";
  const blocked = busy || !!offline;
  const tip = offline ?? undefined;
  const btn = "min-h-[32px] min-w-[32px] cursor-pointer px-2 rounded border border-border-default hover:bg-surface-hover disabled:opacity-50 disabled:cursor-not-allowed";
  return (
    <li className="text-2xs" data-testid={`stance-aliases-${stance.id}`}>
      <div className="text-text-primary">'{stance.concept}'</div>
      {aliases.length > 0 && (
        <div className="mt-1 flex flex-wrap gap-1" aria-label={`Aliases of '${stance.concept}'`}>
          {aliases.map((a) => (
            <span key={a} className={chip}>
              {a}
              <button type="button" disabled={blocked} aria-label={`Remove alias '${a}'`} title={tip ?? "Remove alias"}
                onClick={() => void run({ remove: [a] })}
                className="min-h-[24px] min-w-[24px] cursor-pointer rounded hover:bg-surface-hover disabled:opacity-50 disabled:cursor-not-allowed">
                ×
              </button>
            </span>
          ))}
        </div>
      )}
      {suggested.length > 0 && (
        <div className="mt-1 space-y-1">
          <div className="text-text-muted">Suggested by the agent (inactive until you confirm):</div>
          <ul className="space-y-1">
            {suggested.map((a) => (
              <li key={a} className="flex items-center justify-between gap-2 text-text-secondary">
                <span>“{a}”</span>
                <span className="flex gap-1">
                  <button type="button" disabled={blocked} title={tip} className={btn} aria-label={`Confirm alias '${a}'`}
                    onClick={() => void run({ confirm: [a] })}>
                    Confirm
                  </button>
                  <button type="button" disabled={blocked} title={tip} className={btn} aria-label={`Dismiss suggestion '${a}'`}
                    onClick={() => void run({ dismiss: [a] })}>
                    Dismiss
                  </button>
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {!adding && (
        <button type="button" className={`mt-1 ${btn}`} onClick={() => setAdding(true)} aria-label={`Add an alias to '${stance.concept}'…`}>
          Add alias…
        </button>
      )}
      {adding && <form
        className="mt-1 flex gap-1"
        onSubmit={async (e) => {
          e.preventDefault();
          if (!draft.trim() || offline) return;
          const submitted = draft;
          // Clear only what was submitted: newer typing during a slow post stays.
          if ((await run({ add: [submitted] })) && draftRef.current === submitted) { setDraft(""); setAdding(false); }
        }}
      >
        <input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder="Add an alias"
          aria-label={`Add an alias to '${stance.concept}'`}
          maxLength={60}
          autoFocus
          className="flex-1 min-h-[32px] rounded border border-border-default bg-transparent px-2"
        />
        <button type="submit" disabled={blocked || !draft.trim()} title={tip} className={btn}>Add</button>
        <button type="button" className={btn} onClick={() => { setAdding(false); setDraft(""); }}>Cancel</button>
      </form>}
    </li>
  );
}
