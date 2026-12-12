import { useCallback, useEffect, useState } from "react";
import { errorMessage } from "@deeppairing/shared";
import { apiBase, sessionHeaders } from "../../lib/api";

/**
 * #866 slice 2 — this project's stances and their aliases, in the Ledger
 * drawer's Stances tab. An alias is another name for the same rejected
 * approach; a match on it ASKS, never refuses. Confirming one widens what the
 * gate catches, so only the human does it, here or with
 * `deeppairing stance alias`. The agent can only SUGGEST aliases
 * (record_stance); a suggestion does nothing until it is confirmed here.
 */
export interface ProjectStanceRow {
  id: string;
  concept: string;
  reason: string | null;
  scope: "project" | "page_rule_out";
  aliases?: string[];
  suggestedAliases?: string[];
}

async function postAliases(id: string, body: { add?: string[]; remove?: string[] }): Promise<string | null> {
  try {
    const res = await fetch(`${apiBase()}/api/stances/${encodeURIComponent(id)}/aliases`, {
      method: "POST",
      headers: sessionHeaders(),
      body: JSON.stringify(body),
    });
    if (res.ok) return null;
    const data = await res.json().catch(() => ({}));
    return typeof data?.error === "string" ? data.error : `Request failed (${res.status})`;
  } catch (err) {
    return errorMessage(err);
  }
}

export function StanceAliases() {
  const [stances, setStances] = useState<ProjectStanceRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      const res = await fetch(`${apiBase()}/api/stances`, { headers: sessionHeaders() });
      // A supplementary list: an older daemon or a failed read hides it
      // rather than putting an error in the Ledger.
      if (!res.ok) { setStances([]); return; }
      const data = await res.json();
      setStances(Array.isArray(data?.stances) ? data.stances : []);
    } catch {
      setStances([]);
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const edit = async (id: string, body: { add?: string[]; remove?: string[] }) => {
    const failed = await postAliases(id, body);
    setError(failed);
    if (!failed) await load();
    return !failed;
  };

  const rows = (stances ?? []).filter((s) => s.scope !== "page_rule_out");
  if (rows.length === 0 && !error) return null;
  return (
    <div className="px-5 py-3 border-b border-border-default space-y-2" data-testid="stance-aliases">
      <div className="text-2xs font-semibold text-text-secondary">This project's stances</div>
      <p className="text-2xs text-text-muted">
        Add other names for a rejected approach. A proposal or edit that matches an alias asks you first; it is never refused.
      </p>
      <ul className="space-y-2">
        {rows.map((s) => (
          <StanceAliasRow key={s.id} stance={s} onEdit={edit} />
        ))}
      </ul>
      {error && <div role="alert" className="text-2xs text-accent-red">{error}</div>}
    </div>
  );
}

function StanceAliasRow({
  stance,
  onEdit,
}: {
  stance: ProjectStanceRow;
  onEdit: (id: string, body: { add?: string[]; remove?: string[] }) => Promise<boolean>;
}) {
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState(false);
  const run = async (body: { add?: string[]; remove?: string[] }) => {
    setBusy(true);
    try {
      return await onEdit(stance.id, body);
    } finally {
      setBusy(false);
    }
  };
  const aliases = stance.aliases ?? [];
  const suggested = stance.suggestedAliases ?? [];
  const chip = "inline-flex items-center gap-1 rounded border border-border-default px-1.5 py-0.5";
  const btn = "min-h-[32px] min-w-[32px] cursor-pointer px-2 rounded border border-border-default hover:bg-surface-hover disabled:opacity-50 disabled:cursor-not-allowed";
  return (
    <li className="text-2xs" data-testid={`stance-aliases-${stance.id}`}>
      <div className="text-text-primary">'{stance.concept}'</div>
      {aliases.length > 0 && (
        <div className="mt-1 flex flex-wrap gap-1" aria-label={`Aliases of '${stance.concept}'`}>
          {aliases.map((a) => (
            <span key={a} className={chip}>
              {a}
              <button type="button" disabled={busy} aria-label={`Remove alias '${a}'`} title="Remove alias"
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
                  <button type="button" disabled={busy} className={btn} aria-label={`Confirm alias '${a}'`}
                    onClick={() => void run({ add: [a] })}>
                    Confirm
                  </button>
                  <button type="button" disabled={busy} className={btn} aria-label={`Dismiss suggestion '${a}'`}
                    onClick={() => void run({ remove: [a] })}>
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
          if (!draft.trim()) return;
          if (await run({ add: [draft] })) { setDraft(""); setAdding(false); }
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
        <button type="submit" disabled={busy || !draft.trim()} className={btn}>Add</button>
        <button type="button" className={btn} onClick={() => { setAdding(false); setDraft(""); }}>Cancel</button>
      </form>}
    </li>
  );
}
