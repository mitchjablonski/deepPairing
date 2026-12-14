import { useId } from "react";

/** #866 slice 2 — split the reject step's "Other names for this?" text on
 *  commas and new lines; blanks dropped. The server validates each name. */
export function splitRejectAliases(text: string): string[] {
  return text.split(/[,\n]/).map((a) => a.trim()).filter((a) => a.length > 0);
}

/** #866 slice 2 review — the daemon's alias rules that can be checked here
 *  (POST /api/stances/:id/aliases; store/stance-add.ts validateStanceAlias):
 *  length 3–60, at least three letters or digits, no control or invisible
 *  characters, at most 12 distinct names. Checked BEFORE the reject posts its
 *  reason comment, so a bad name never leaves a stray comment. The daemon
 *  still has the final say (secret shapes, recovery paths, the stance's
 *  existing names). */
export const REJECT_ALIAS_MAX = 60;
export const REJECT_ALIASES_PER_STANCE = 12;
const REJECT_ALIAS_HIDDEN = /[\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Zl}\p{Zp}]/u;
export function checkRejectAliases(names: readonly string[]): string | null {
  const seen = new Set<string>();
  for (const raw of names) {
    if (REJECT_ALIAS_HIDDEN.test(raw.replace(/[\t\n\r]/g, " "))) {
      return "An other name contains control or invisible characters. Type it again as plain text.";
    }
    const name = raw.replace(/\s+/g, " ").trim();
    if (name.length < 3 || (name.match(/[a-z0-9]/gi)?.length ?? 0) < 3) {
      return `"${name}" is too short for an other name (at least three letters or digits).`;
    }
    if (name.length > REJECT_ALIAS_MAX) {
      return `An other name is ${name.length} characters; keep it to a short phrase (at most ${REJECT_ALIAS_MAX}).`;
    }
    seen.add(name.toLowerCase());
  }
  if (seen.size > REJECT_ALIASES_PER_STANCE) {
    return `A stance can have at most ${REJECT_ALIASES_PER_STANCE} other names (this would make ${seen.size}).`;
  }
  return null;
}

/** #866 slice 2 — the "Other names" field. Its own component so its useId()
 *  runs only while the reject panel is open: the footer's hooks, and every
 *  id generated after them, stay exactly as they were (the #838 guard). */
export function RejectAliasesField({ value, invalid, disabled, onChange, onCancel }: {
  value: string;
  invalid: boolean;
  /** #866 review — read-only while the request carrying the names is in flight. */
  disabled?: boolean;
  onChange: (value: string) => void;
  onCancel: () => void;
}) {
  const id = useId();
  return (
    <div className="mt-1 space-y-1">
      <label htmlFor={id} className="block text-[10px] text-text-muted">
        Other words you or the agent might use for the same approach, separated by commas or new lines. An other name never refuses: a matching proposal gets a note naming this stance, and a matching edit can prompt you in Claude Code. Your existing auto-approval settings still apply.
      </label>
      <textarea
        id={id}
        aria-invalid={invalid ? true : undefined}
        disabled={disabled || undefined}
        rows={2}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") { e.preventDefault(); onCancel(); }
        }}
        placeholder="e.g. “config singleton, shared settings object”"
        className="w-full px-2 py-1 bg-surface-secondary border border-border-default rounded text-xs text-text-primary
                   placeholder-text-muted focus:outline-none focus:ring-1 focus:ring-accent-red resize-y"
      />
    </div>
  );
}
