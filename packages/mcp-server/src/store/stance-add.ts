import crypto from "node:crypto";
import { findRejectedApproachMatch, findStanceAliasMatch, meaningfulTokens, containmentBlockAllowed, MAX_STANCE_ALIASES, STANCE_ALIAS_MAX, STANCE_ALIAS_MIN } from "../mcp/preflight-validator.js";
import { scanForSecrets } from "../secret-scan.js";
import type { IStore, RejectedApproach, StanceAddedVia, StanceRequestedBy } from "./store-interface.js";

/**
 * #620 Phase 1 item 1 — a human records a stance from the terminal:
 * `deeppairing stance add <what> -- <why>` (CLI) and `/deeppairing:reject
 * <what> -- <why>` (the plugin wrapper, which calls the `record_stance` MCP
 * tool with the human's words verbatim). Both doors go through THIS module —
 * the same parser, validation, recovery guard and write — so they cannot
 * drift.
 *
 * ONE PERSISTENCE PATH, NOTHING NEW MATCHED. A stance added here is an
 * ordinary project-local row in `.deeppairing/preferences.json`
 * `rejectedApproaches` (the same list a rejected artifact or "None of these
 * fit" writes, under the same preferences lock), written in one transaction by
 * `IStore.addStance` (#625: dedupe, fill, cap and insert together), keyed like
 * recordRejectedOptionConcept: `description === concept === <what>`,
 * `reason === <why>`. The present_* gate, the PreToolUse hook, the gate log's
 * Retire, allow-once, the cross-project publish opt-in and a daemon restart
 * all treat it like any other stance. The only addition is provenance
 * (`addedVia`, `requestedBy`), which nothing matches on.
 *
 * ADD-ONLY FOR `record_stance` / `stance add` (nothing here removes, retires,
 * deletes, or weakens a stance — see stance-add-620.test.ts). An existing row
 * with the same key is reported and never rewritten (its reason is not
 * replaced). Listing helpers (`stanceIdOf`, `listProjectStances`) live here so
 * IDs match `stance add` receipts; terminal retirement (`deeppairing stance
 * retire <id>`) lives solely in `cli/stance-add.ts` + `FileStore.retireStance`
 * and stays strictly project-local.
 *
 * HUMAN REQUEST ONLY, BY CONTRACT NOT BY PROOF. The MCP door accepts only
 * `requestedBy: "user"` and the human's verbatim `<what> -- <why>` text; it is
 * described as never to be called on the agent's own initiative or from
 * reviewer/agent prose. Over stdio the server cannot tell who typed the words,
 * so `requestedBy` is SELF-REPORTED, like the `UI`/`CLI` label on a stance
 * allowance: it names the door's claim, it never authenticates anyone.
 */

/** A stance is a short phrase you could say out loud. Longer is a paste. */
export const STANCE_CONCEPT_MIN = 3;
export const STANCE_CONCEPT_MAX = 120;
/** Same bounds as the reason on `stance allow` (cli/stance-allow.ts). */
export const STANCE_REASON_MIN = 3;
export const STANCE_REASON_MAX = 280;

export const STANCE_USAGE = "<what to avoid> -- <why>";

/** #625 review — a ceiling on stances added through these doors. The hook
 *  re-tokenizes each proposal once per row, and a hook that runs long enough
 *  fails open on time. Existing rows are never touched; only a NEW add past the
 *  ceiling is refused. */
export const MAX_PROJECT_STANCES = 200;

/**
 * #625 review — may this stance be mirrored into the cross-project ledger (when
 * the project publishes)? Not when its requester is unverified: a row the MCP
 * door added (`requestedBy` is the agent's own claim) or one the CLI couldn't
 * attribute (`unknown`). It still binds THIS project; it just can't tip
 * another project's advisory stance. Rows with no provenance (born from a
 * rejected artifact in the companion) publish exactly as before.
 */
export function isPublishableStance(addedVia: StanceAddedVia | undefined, requestedBy: StanceRequestedBy | undefined): boolean {
  return addedVia !== "mcp" && requestedBy !== "unknown";
}

/**
 * Text deepPairing's own recovery paths put in front of the gate: the commands
 * and buttons used to get out of a wrong block, and the state files they
 * touch. A stance that would match any of these is refused, so a stance never
 * stands between you and the way out of a stance. Checked with the REAL
 * matcher (findRejectedApproachMatch), so the guard and the gate agree.
 */
export const RECOVERY_PROBES: readonly string[] = [
  "deeppairing doctor --fix",
  "/deeppairing:doctor",
  "/deeppairing:stance",
  "/deeppairing:reject",
  "deeppairing stance allow",
  "deeppairing stance exceptions revoke",
  "deeppairing stance add",
  "deeppairing stance list",
  "deeppairing stance retire",
  "deeppairing philosophy remove",
  "deeppairing philosophy publish off",
  "Allow this proposal once",
  "Retire this stance",
  "check_feedback",
  "record_stance",
  ".deeppairing/preferences.json",
  ".deeppairing/team.json",
];

/** Control, format (bidi, zero-width), private-use, surrogate and line/para
 *  separator characters. A stance is quoted back in prompts and terminals; an
 *  invisible character would make two stances look identical. */
const HIDDEN_CHARS = /[\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Zl}\p{Zp}]/u;

export type StanceInputResult =
  | { ok: true; concept: string; reason: string }
  | { ok: false; error: string };

/** Collapse runs of whitespace (incl. newlines/tabs) to one space and trim. */
function tidy(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

/**
 * Split `<what> -- <why>`. The separator is the FIRST ` -- ` (or, from a CLI
 * argv, a standalone `--` token), so a reason may itself contain `--`. No
 * separator → empty reason → refused by validation.
 */
export function parseStanceArguments(raw: string | readonly string[]): { what: string; why: string } {
  if (Array.isArray(raw)) {
    const at = raw.indexOf("--");
    if (at >= 0) return { what: raw.slice(0, at).join(" "), why: raw.slice(at + 1).join(" ") };
    return parseStanceArguments(raw.join(" "));
  }
  const m = /^([\s\S]*?)\s--(?:\s+|$)([\s\S]*)$/.exec(` ${raw as string}`);
  if (!m) return { what: raw as string, why: "" };
  // Drop the one space prepended above (it lets a bare leading `-- why` split).
  return { what: m[1]!.slice(1), why: m[2]! };
}

/**
 * Validate + tidy a stance. Concept hygiene for a HUMAN-WORDED key: whitespace
 * collapsed, bounded, no hidden characters, nothing secret-shaped, at least one
 * word the matcher can use, and nothing that would block a recovery path. The
 * words are otherwise kept as typed (store/concept-hygiene.ts strips a leading
 * path only from machine-derived titles, never from a concept you wrote).
 */
export function validateStanceInput(input: { what: unknown; why: unknown }): StanceInputResult {
  if (typeof input.what !== "string" || typeof input.why !== "string") {
    return { ok: false, error: `Both what to avoid and why are required, as text: ${STANCE_USAGE}.` };
  }
  const visible = (s: string) => s.replace(/[\t\n\r]/g, " ");
  if (HIDDEN_CHARS.test(visible(input.what)) || HIDDEN_CHARS.test(visible(input.why))) {
    return { ok: false, error: "The stance contains control or invisible characters. Type it again as plain text." };
  }
  const concept = tidy(input.what);
  const reason = tidy(input.why);
  if (!concept) return { ok: false, error: `Say what to avoid: ${STANCE_USAGE}.` };
  if (!reason) {
    return { ok: false, error: `A reason is required after " -- ": ${STANCE_USAGE}. It is quoted back whenever the stance fires.` };
  }
  if (concept.length < STANCE_CONCEPT_MIN) return { ok: false, error: `What to avoid is too short (at least ${STANCE_CONCEPT_MIN} characters).` };
  if (concept.length > STANCE_CONCEPT_MAX) {
    return { ok: false, error: `What to avoid is ${concept.length} characters; keep it to a short phrase (at most ${STANCE_CONCEPT_MAX}). The gate matches words, so name the approach in the words the agent would use.` };
  }
  if (reason.length < STANCE_REASON_MIN) return { ok: false, error: `The reason is too short (at least ${STANCE_REASON_MIN} characters).` };
  if (reason.length > STANCE_REASON_MAX) return { ok: false, error: `The reason is ${reason.length} characters; keep it to ${STANCE_REASON_MAX} or fewer.` };
  if (scanForSecrets(concept).length > 0 || scanForSecrets(reason).length > 0) {
    return { ok: false, error: "The stance looks like it contains a secret (a key or token shape). Describe the approach without it." };
  }
  if (meaningfulTokens(concept).length === 0) {
    return { ok: false, error: `"${concept}" has no word the gate can match on (only short or common words). Name the approach, e.g. "global mutable state for config".` };
  }
  // #625 review — the matcher treats the text after the first colon as the
  // stance's specific noun and phrase-matches it ON ITS OWN, with no two-word
  // floor (findRejectedApproachMatch). "Data: the" would then stop every
  // proposal or edit containing "the". The post-colon part needs a usable word
  // by the matcher's own tokenizer.
  if (concept.includes(":")) {
    const specific = concept.split(":").slice(1).join(":").trim();
    if (meaningfulTokens(specific).length === 0) {
      return { ok: false, error: `The part after the colon, "${specific}", has no word the gate can match on (only short or common words). The gate matches that part on its own, so name the approach there, e.g. "Cache backend: Redis".` };
    }
  }
  const recovery = findRejectedApproachMatch([...RECOVERY_PROBES], [{ description: concept, concept }]);
  if (recovery) {
    return { ok: false, error: `"${concept}" would also match deepPairing's own recovery path ("${recovery.proposal}"), which a stance must never block. Name the approach more specifically.` };
  }
  return { ok: true, concept, reason };
}

/**
 * #866 slice 2 — validate one alias for a stance: the same hygiene as a stance
 * (whitespace collapsed, bounded, no hidden characters, nothing secret-shaped,
 * nothing that would catch a recovery path), with an alias's own bounds. An
 * alias may be a short command spelling ("sh -c", "curl -k"), so it needs
 * three letters or digits rather than a full matcher word.
 */
export function validateStanceAlias(raw: unknown): { ok: true; alias: string } | { ok: false; error: string } {
  if (typeof raw !== "string") return { ok: false, error: "An alias must be text." };
  if (HIDDEN_CHARS.test(raw.replace(/[\t\n\r]/g, " "))) {
    return { ok: false, error: "The alias contains control or invisible characters. Type it again as plain text." };
  }
  const alias = tidy(raw);
  if (alias.length < STANCE_ALIAS_MIN || (alias.match(/[a-z0-9]/gi)?.length ?? 0) < 3) {
    return { ok: false, error: `"${alias}" is too short for an alias (at least three letters or digits).` };
  }
  if (alias.length > STANCE_ALIAS_MAX) {
    return { ok: false, error: `The alias is ${alias.length} characters; keep it to a short phrase (at most ${STANCE_ALIAS_MAX}).` };
  }
  if (scanForSecrets(alias).length > 0) {
    return { ok: false, error: "The alias looks like it contains a secret (a key or token shape). Describe the approach without it." };
  }
  const recovery = findStanceAliasMatch([...RECOVERY_PROBES], [{ description: "alias check", aliases: [alias] }]);
  if (recovery) {
    return { ok: false, error: `"${alias}" would also match deepPairing's own recovery path ("${recovery.proposal}"), which a stance must never stand in front of. Name the approach more specifically.` };
  }
  return { ok: true, alias };
}

/**
 * #866 slice 2 — validate a human alias edit against the stance's current
 * aliases: every added alias must pass validateStanceAlias, and the result
 * must stay within MAX_STANCE_ALIASES.
 */
export function validateStanceAliasEdit(
  current: readonly string[],
  add: readonly unknown[],
  remove: readonly unknown[] = [],
): { ok: true; add: string[]; remove: string[] } | { ok: false; error: string } {
  const added: string[] = [];
  for (const raw of add) {
    const v = validateStanceAlias(raw);
    if (!v.ok) return v;
    added.push(v.alias);
  }
  const removed = remove.filter((r): r is string => typeof r === "string").map(tidy).filter(Boolean);
  const gone = new Set(removed.map((r) => r.toLowerCase()));
  const total = new Set([...current.filter((a) => !gone.has(a.toLowerCase())), ...added].map((a) => a.toLowerCase()));
  if (total.size > MAX_STANCE_ALIASES) {
    return { ok: false, error: `A stance can have at most ${MAX_STANCE_ALIASES} aliases (this would make ${total.size}). Remove one first.` };
  }
  return { ok: true, add: added, remove: removed };
}

/**
 * #866 review — validate the four distinct alias operations (see
 * StanceAliasEdit). `add` and `confirm` must pass validateStanceAlias and the
 * result stay within MAX_STANCE_ALIASES (checked again under the lock);
 * `remove` and `dismiss` only need to be text.
 */
export function validateStanceAliasOps(
  current: readonly string[],
  ops: { add?: readonly unknown[]; confirm?: readonly unknown[]; remove?: readonly unknown[]; dismiss?: readonly unknown[] },
): { ok: true; edit: { add: string[]; confirm: string[]; remove: string[]; dismiss: string[] } } | { ok: false; error: string } {
  const names = (raw: readonly unknown[] | undefined) => (raw ?? []).filter((r): r is string => typeof r === "string").map(tidy).filter(Boolean);
  const confirm: string[] = [];
  for (const raw of ops.confirm ?? []) {
    const v = validateStanceAlias(raw);
    if (!v.ok) return v;
    confirm.push(v.alias);
  }
  const base = validateStanceAliasEdit(current, [...(ops.add ?? []), ...confirm], ops.remove ?? []);
  if (!base.ok) return base;
  return { ok: true, edit: { add: base.add.slice(0, base.add.length - confirm.length), confirm, remove: base.remove, dismiss: names(ops.dismiss) } };
}

/** #866 review — the refusal for an id more than one row shares. Retire is by
 *  id and removes EVERY matching row, so no single-row action is suggested. */
export function ambiguousStanceIdMessage(id: string, count: number): string {
  return `No change was made: ${count} stances share id "${id}", so which one you reviewed can't be told. ` +
    `Retiring this id (\`deeppairing stance retire ${id}\`, or Retire in the companion) removes all ${count} of them.`;
}

/**
 * What the stance will and won't catch, in plain words. Derived from the
 * matcher's own rules (findRejectedApproachMatch), so it describes the gate.
 */
export function describeStanceCoverage(concept: string): string[] {
  const lower = concept.toLowerCase();
  const specific = lower.includes(":") ? lower.split(":").slice(1).join(":").trim() : "";
  const tokens = [...new Set(meaningfulTokens(concept))];
  const lines = [
    `Catches: a present_* proposal, or an Edit/Write/MultiEdit, whose text contains the phrase "${concept}" (whole words, any case). A present_* proposal is refused; a direct edit pauses for your answer.`,
  ];
  if (specific) lines.push(`Catches: the part after the colon, "${specific}", on its own (the part before it is treated as a category).`);
  if (containmentBlockAllowed(concept)) {
    lines.push(`Catches: one line or sentence containing all of these words in any order, with simple word forms (state/states, query/queries, skip/skipping, handle/handling) and a few standard abbreviations (db/database, config/configuration, gql/graphql, lint/linter): ${tokens.join(", ")}. The words spread across different lines or sentences don't count.`);
  } else {
    lines.push("Single-word stance: only the word itself, or a proposal naming exactly this concept, is caught.");
  }
  lines.push("Also caught: a short proposal field (a title or option name) made only of words from this phrase, in order.");
  lines.push(`Asks instead of refusing: a match in a removing or replacing context, when the word ("remove", "replace", "stop", "prevent", "don't", "instead of", …) comes before the match in the same clause. A word that trails the match ("… to avoid noisy logs") doesn't count. A direct edit pauses for your answer even in strict-stop mode; a present_* proposal is admitted with a note naming this stance. A proposal that names "${concept}" as its own concept is still refused.`);
  lines.push("Won't catch: rewordings that use different words, including true paraphrases and most synonyms (this is word matching, not meaning), Bash commands, or notebook edits. If the hook errors or can't read the stance file, the edit proceeds (fail-open).");
  return lines;
}

export type RecordStanceOutcome =
  | { status: "recorded"; row: RejectedApproach; publishable: boolean }
  | { status: "exists"; row: RejectedApproach }
  | { status: "reason_added"; row: RejectedApproach }
  | { status: "widened"; row: RejectedApproach; publishable: boolean }
  | { status: "invalid"; error: string };

/**
 * The one write path both doors share: validate, then ONE store transaction
 * (IStore.addStance) that dedupes on the normalized key, fills a missing
 * reason, applies the ceiling and inserts — all under the preferences lock,
 * so concurrent adds can't both insert or both claim their reason was saved.
 * Every outcome carries the row that is actually persisted.
 */
/** #866 slice 2 — split agent alias suggestions into ones that pass
 *  validateStanceAlias and ones that don't. */
export function suggestedAliasesOf(raw: unknown): { accepted: string[]; dropped: number } {
  if (!Array.isArray(raw)) return { accepted: [], dropped: raw === undefined ? 0 : 1 };
  const accepted: string[] = [];
  let dropped = 0;
  for (const r of raw.slice(0, MAX_STANCE_ALIASES)) {
    const v = validateStanceAlias(r);
    if (v.ok) accepted.push(v.alias);
    else dropped++;
  }
  return { accepted, dropped: dropped + Math.max(0, raw.length - MAX_STANCE_ALIASES) };
}

export async function recordStance(
  store: Required<Pick<IStore, "addStance">>,
  input: {
    what: unknown; why: unknown; addedVia: StanceAddedVia; requestedBy: StanceRequestedBy; suggestedAliases?: unknown;
    /** #866 slice 2 review — HUMAN-confirmed aliases, already validated
     *  (validateStanceAliasEdit). Only `stance add --also` passes these. */
    confirmedAliases?: string[];
  },
): Promise<RecordStanceOutcome> {
  const v = validateStanceInput(input);
  if (!v.ok) return { status: "invalid", error: v.error };
  // #866 slice 2 — suggestions are inert, so an invalid one is dropped (and
  // reported by the caller), never a reason to refuse the stance itself.
  const suggested = suggestedAliasesOf(input.suggestedAliases);
  const result = await store.addStance({
    concept: v.concept,
    reason: v.reason,
    addedVia: input.addedVia,
    requestedBy: input.requestedBy,
    maxRows: MAX_PROJECT_STANCES,
    ...(suggested.accepted.length ? { suggestedAliases: suggested.accepted } : {}),
    ...(input.confirmedAliases?.length ? { confirmedAliases: input.confirmedAliases } : {}),
  });
  if (result.status === "aliases_full") {
    return {
      status: "invalid",
      error: `This stance already has other names: a stance can have at most ${result.max} aliases (this would make ${result.count}). Remove one first (\`deeppairing stance alias <id> remove <alias>\`), then add this again.`,
    };
  }
  if (result.status === "cap_reached") {
    return {
      status: "invalid",
      error: `This project already has ${result.count} stances (from every source); an add is refused once it has ${MAX_PROJECT_STANCES}, because more would slow the edit hook toward failing open. Retire ones you no longer need ("Retire this stance" in the companion's gate log, or edit .deeppairing/preferences.json), then add this again.`,
    };
  }
  if (result.status === "recorded" || result.status === "widened") {
    return { status: result.status, row: result.row, publishable: isPublishableStance(input.addedVia, input.requestedBy) };
  }
  return { status: result.status, row: result.row };
}

/**
 * Deterministic identifier for a project stance row (`st_<10 hex>`), derived
 * solely from fields that never change on missing-reason fills (`description`,
 * `concept`, `origin`). Case/order-insensitive across reloads because
 * `normalizeRejectedApproaches` preserves the persisted row fields.
 */
export function stanceIdOf(row: Pick<RejectedApproach, "description" | "concept" | "origin">): string {
  const payload = JSON.stringify([row.description, row.concept ?? null, row.origin ?? null]);
  return `st_${crypto.createHash("sha256").update(payload).digest("hex").slice(0, 10)}`;
}

/**
 * #866 slice 2 review — the reviewed identity of ONE stance row: everything
 * but its alias lists. A human alias edit carries the revision it was
 * reviewed at; the store refuses it under the preferences lock when the row
 * is gone, replaced (retired and re-recorded with a new reason, which gets a
 * new rejectedAt/instanceId) or duplicated. The alias lists are left out so
 * two edits on the same stance meet the cap check, not a false "changed".
 */
export function stanceRevisionOf(row: RejectedApproach): string {
  const payload = JSON.stringify([
    row.description, row.concept ?? null, row.origin ?? null, row.reason ?? null, row.rejectedAt ?? null,
    row.instanceId ?? null, row.addedVia ?? null, row.requestedBy ?? null, row.sourceArtifactId ?? null,
  ]);
  return `rv_${crypto.createHash("sha256").update(payload).digest("hex").slice(0, 16)}`;
}

export interface StanceListItem {
  id: string;
  /** #866 slice 2 review — see stanceRevisionOf; an alias edit sends it back. */
  revision: string;
  concept: string;
  description: string;
  reason: string | null;
  rejectedAt: string | null;
  scope: "project" | "page_rule_out";
  provenance: string;
  addedVia?: StanceAddedVia;
  requestedBy?: StanceRequestedBy;
  sourceArtifactId?: string;
  /** #866 slice 2 — human-confirmed aliases (they ask, never block). */
  aliases?: string[];
  /** #866 slice 2 — agent-suggested aliases awaiting a human (inert). */
  suggestedAliases?: string[];
}

/** Project-local stance listing, formatted identically for human and JSON callers. */
export async function listProjectStances(
  store: Pick<IStore, "getSessionMemory">,
): Promise<StanceListItem[]> {
  const { rejectedApproaches } = await store.getSessionMemory({ readOnly: true });
  return rejectedApproaches.map((r) => ({
    id: stanceIdOf(r),
    revision: stanceRevisionOf(r),
    concept: r.concept ?? r.description,
    description: r.description,
    reason: r.reason ?? null,
    rejectedAt: r.rejectedAt ?? null,
    scope: r.origin === "page_rule_out" ? "page_rule_out" : "project",
    provenance: stanceProvenance(r),
    ...(r.addedVia ? { addedVia: r.addedVia } : {}),
    ...(r.requestedBy ? { requestedBy: r.requestedBy } : {}),
    ...(r.sourceArtifactId ? { sourceArtifactId: r.sourceArtifactId } : {}),
    ...(r.aliases?.length ? { aliases: [...r.aliases] } : {}),
    ...(r.suggestedAliases?.length ? { suggestedAliases: [...r.suggestedAliases] } : {}),
  }));
}

/** How a project stance came to exist, for listings and readback. */
export function stanceProvenance(r: RejectedApproach): string {
  const who = r.requestedBy === "user" ? "user (self-reported)" : "unknown";
  if (r.addedVia === "cli") return `added with \`deeppairing stance add\`, requested by: ${who}`;
  if (r.addedVia === "mcp") return `added with /deeppairing:reject (record_stance), requested by: ${who}`;
  if (r.sourceArtifactId) return `rejected in the companion (${r.sourceArtifactId})`;
  return "rejected in the companion";
}

/** The text both doors print after a write. `scope` names the project. */
export function formatRecordStanceOutcome(
  outcome: RecordStanceOutcome,
  scope: string,
  options?: { includeCliRetireHint?: boolean },
): { ok: boolean; text: string } {
  if (outcome.status === "invalid") return { ok: false, text: `Nothing was recorded. ${outcome.error}` };
  const row = outcome.row;
  const id = stanceIdOf(row);
  const name = row.concept ?? row.description;
  if (outcome.status === "reason_added") {
    return {
      ok: true,
      text: `${scope} already had the stance "${name}" with no reason recorded. Added yours: "${row.reason}". Nothing else about it changed.`,
    };
  }
  if (outcome.status === "widened") {
    return {
      ok: true,
      text:
        `${scope} already had "${name}" as a page rule-out, which only refused pages containing it. ` +
        `It is now an ordinary stance: any proposal naming it is refused (reason: "${row.reason ?? ""}"). ` +
        (outcome.publishable
          ? "It can now be published to the cross-project ledger if this project publishes."
          : "It is still not published to the cross-project ledger, because who asked for it can't be verified."),
    };
  }
  if (outcome.status === "exists") {
    return {
      ok: true,
      text:
        `Nothing changed: ${scope} already has the stance "${name}" (${id})` +
        (row.reason ? ` (reason: "${row.reason}")` : " (no reason recorded)") +
        `, ${stanceProvenance(row)}. An existing stance is never rewritten here; to change it, ` +
        (options?.includeCliRetireHint
          ? `retire it (\`deeppairing stance retire ${id}\` or "Retire this stance" in the companion's gate log)`
          : `retire it in the companion ("Retire this stance" in the gate log)`) +
        " and add it again.",
    };
  }
  return {
    ok: true,
    text: [
      "Stance recorded.",
      `  ID:      ${id}`,
      `  Concept: "${name}"`,
      `  Reason:  "${row.reason ?? ""}" (quoted back whenever it fires)`,
      `  Scope:   ${scope} only (.deeppairing/preferences.json). ` +
        (outcome.publishable
          ? "Other projects see it only as an advisory nudge, and only if this project publishes to the cross-project ledger."
          : "It is not published to the cross-project ledger, even if this project publishes, because who asked for it can't be verified."),
      ...describeStanceCoverage(name).map((l) => `  ${l}`),
      options?.includeCliRetireHint
        ? `To correct or remove it: \`deeppairing stance retire ${id}\` from your terminal, "Retire this stance" in the companion's gate log when it fires, or edit .deeppairing/preferences.json yourself (an agent edit there always asks).`
        : `To correct or remove it: use "Retire this stance" in the companion's gate log when it fires, or edit .deeppairing/preferences.json yourself (an agent edit there always asks).`,
    ].join("\n"),
  };
}
