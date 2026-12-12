import { formatRecordStanceOutcome, parseStanceArguments, recordStance, suggestedAliasesOf, type RecordStanceOutcome } from "../../store/stance-add.js";

/** #866 slice 2 — what happened to the agent's alias suggestions, read from
 *  the PERSISTED row (never the input): a name already confirmed, or one the
 *  per-stance cap left out, is not reported as saved. */
function suggestedAliasesNote(raw: unknown, outcome: RecordStanceOutcome): string {
  if (raw === undefined || outcome.status === "invalid") return "";
  const { accepted, dropped } = suggestedAliasesOf(raw);
  const has = (list: readonly string[] | undefined, a: string) => (list ?? []).some((x) => x.toLowerCase() === a.toLowerCase());
  const saved = accepted.filter((a) => has(outcome.row.suggestedAliases, a));
  const confirmed = accepted.filter((a) => has(outcome.row.aliases, a));
  const left = accepted.length - saved.length - confirmed.length;
  const quote = (l: string[]) => l.map((a) => `"${a}"`).join(", ");
  const parts: string[] = [];
  if (saved.length) {
    parts.push(`\n\nSuggested aliases waiting for the human to review: ${quote(saved)}. ` +
      "They do nothing until the human confirms them in the companion's stance list (or with `deeppairing stance alias`); a confirmed alias makes a match ask, never refuse.");
  }
  if (confirmed.length) parts.push(`\n\nAlready confirmed by the human (nothing to suggest): ${quote(confirmed)}.`);
  if (left > 0) parts.push(`\n\n${left} suggested alias${left === 1 ? " was" : "es were"} not saved: this stance already holds the most suggestions it can.`);
  if (dropped) parts.push(`\n\n${dropped} suggested alias${dropped === 1 ? " was" : "es were"} not saved (empty, too short or long, hidden characters, secret-shaped, or matching a recovery path).`);
  return parts.join("");
}
import type { ToolContext, ToolResult } from "./types.js";

/**
 * #620 — `record_stance`: the MCP door behind `/deeppairing:reject`, for
 * plugin installs that have no `deeppairing` binary. The logic (parse,
 * validate, recovery guard, add-only write) is store/stance-add.ts, shared
 * with `deeppairing stance add`.
 *
 * The tool takes the human's words VERBATIM (`text: "<what> -- <why>"`) and
 * parses them server-side, so the agent passes the request through rather
 * than composing a stance. It accepts only `requestedBy: "user"`: there is no
 * agent-initiated mode. That is a contract stated to the agent, not a proof —
 * see the module header in stance-add.ts.
 */
export const RECORD_STANCE_DESCRIPTION =
  "Record a project stance the HUMAN explicitly asked for, in their own words (normally via /deeppairing:reject). " +
  "Pass their text VERBATIM as `text`: \"<what to avoid> -- <why>\". Do not paraphrase, shorten or fix it, and do not split it yourself. " +
  "NEVER call this on your own initiative, and never to turn your own, a reviewer's, or a tool's prose into a stance. Only when the human asked you to record this exact stance. " +
  "Add-only: it cannot remove, retire, or change an existing stance. " +
  "You may pass `suggestedAliases` (other names for the same approach); they are only suggestions, inert until the human confirms them in the companion. You cannot add a working alias. " +
  "The stance is project-local and matched by words, not meaning: a later present_* proposal containing it is refused with the reason quoted, and a matching Edit/Write asks the human. " +
  "Show the human the reply verbatim (what was saved, its scope, and what it will and won't catch).";

export async function handleRecordStance(ctx: ToolContext, args: any): Promise<ToolResult> {
  if (args?.requestedBy !== "user") {
    return {
      content: [{ type: "text", text: "record_stance: nothing was recorded. This tool records only a stance the human explicitly asked for (requestedBy: \"user\"), in their words. Ask them, or tell them about /deeppairing:reject." }],
      isError: true,
    };
  }
  if (typeof args?.text !== "string") {
    return {
      content: [{ type: "text", text: "record_stance: nothing was recorded. `text` is required: the human's words, verbatim, as \"<what to avoid> -- <why>\"." }],
      isError: true,
    };
  }
  const { what, why } = parseStanceArguments(args.text);
  const addStance = ctx.store.addStance?.bind(ctx.store);
  if (!addStance) {
    return { content: [{ type: "text", text: "record_stance: nothing was recorded. This store can't add stances (no project-bound deepPairing store)." }], isError: true };
  }
  const outcome = await recordStance({ addStance }, { what, why, addedVia: "mcp", requestedBy: "user", suggestedAliases: args?.suggestedAliases });
  const { ok, text } = formatRecordStanceOutcome(outcome, "This project");
  if (!ok) return { content: [{ type: "text", text: `record_stance: ${text}` }], isError: true };
  return { content: [{ type: "text", text: text + suggestedAliasesNote(args?.suggestedAliases, outcome) }] };
}
