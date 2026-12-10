import crypto from "node:crypto";
import { findRejectedApproachMatch, meaningfulTokens, containmentBlockAllowed } from "../mcp/preflight-validator.js";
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
 * ADD-ONLY FOR `record_stance` / `stance add`. An existing row with the same key
 * is reported and never rewritten (its reason is not replaced). Listing and
 * project-local retirement from the terminal CLI (`deeppairing stance list`
 * and `deeppairing stance retire <id>`) also go through this module; retiring
 * removes the row from `.deeppairing/preferences.json` and leaves the
 * cross-project ledger unchanged. Cross-project advisories are managed with
 * `deeppairing philosophy remove` or "Retire this stance" in the companion's
 * gate log / Ledger drawer.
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
    lines.push(`Catches: text containing all of these words in any order, with simple word forms (state/states): ${tokens.join(", ")}.`);
  } else {
    lines.push("Single-word stance: only the word itself, or a proposal naming exactly this concept, is caught.");
  }
  lines.push("Also caught: a short proposal field (a title or option name) made only of words from this phrase, in order.");
  lines.push("Won't catch: rewordings that use different words (this is word matching, not meaning), Bash commands, or notebook edits. If the hook errors or can't read the stance file, the edit proceeds (fail-open).");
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
export async function recordStance(
  store: Required<Pick<IStore, "addStance">>,
  input: { what: unknown; why: unknown; addedVia: StanceAddedVia; requestedBy: StanceRequestedBy },
): Promise<RecordStanceOutcome> {
  const v = validateStanceInput(input);
  if (!v.ok) return { status: "invalid", error: v.error };
  const result = await store.addStance({
    concept: v.concept,
    reason: v.reason,
    addedVia: input.addedVia,
    requestedBy: input.requestedBy,
    maxRows: MAX_PROJECT_STANCES,
  });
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

export interface StanceListItem {
  id: string;
  concept: string;
  description: string;
  reason: string | null;
  rejectedAt: string | null;
  scope: "project" | "page_rule_out";
  provenance: string;
  addedVia?: StanceAddedVia;
  requestedBy?: StanceRequestedBy;
  sourceArtifactId?: string;
}

export type RetireStanceOutcome =
  | { status: "retired"; id: string; row: RejectedApproach; retired: number }
  | { status: "not_found"; id: string };

/** Project-local stance listing, formatted identically for human and JSON callers. */
export async function listProjectStances(
  store: Pick<IStore, "getSessionMemory">,
): Promise<StanceListItem[]> {
  const { rejectedApproaches } = await store.getSessionMemory({ readOnly: true });
  return rejectedApproaches.map((r) => ({
    id: stanceIdOf(r),
    concept: r.concept ?? r.description,
    description: r.description,
    reason: r.reason ?? null,
    rejectedAt: r.rejectedAt ?? null,
    scope: r.origin === "page_rule_out" ? "page_rule_out" : "project",
    provenance: stanceProvenance(r),
    ...(r.addedVia ? { addedVia: r.addedVia } : {}),
    ...(r.requestedBy ? { requestedBy: r.requestedBy } : {}),
    ...(r.sourceArtifactId ? { sourceArtifactId: r.sourceArtifactId } : {}),
  }));
}

/** Retire one project stance by its `st_...` ID. */
export async function retireStanceById(
  store: Required<Pick<IStore, "retireStance">>,
  id: string,
): Promise<RetireStanceOutcome> {
  const normalized = id.trim().toLowerCase();
  return store.retireStance(normalized);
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
export function formatRecordStanceOutcome(outcome: RecordStanceOutcome, scope: string): { ok: boolean; text: string } {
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
        `, ${stanceProvenance(row)}. An existing stance is never rewritten here; to change it, retire it (\`deeppairing stance retire ${id}\` or "Retire this stance" in the companion's gate log) and add it again.`,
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
      `To correct or remove it: \`deeppairing stance retire ${id}\` from your terminal, "Retire this stance" in the companion's gate log when it fires, or edit .deeppairing/preferences.json yourself (an agent edit there always asks).`,
    ].join("\n"),
  };
}

/** Symmetric receipt for `deeppairing stance retire <id>`, matching `stance add`. */
export function formatRetireStanceOutcome(
  outcome: RetireStanceOutcome,
  scope: string,
  sanitize: (s: string) => string = (s) => s,
): { ok: boolean; text: string } {
  if (outcome.status === "not_found") {
    return {
      ok: false,
      text: `Nothing was retired. No stance with id "${sanitize(outcome.id)}" in ${scope}. Run \`deeppairing stance list\` to see current IDs.`,
    };
  }
  const row = outcome.row;
  const name = sanitize(row.concept ?? row.description);
  const reason = row.reason ? `"${sanitize(row.reason)}"` : "(no reason recorded)";
  const kindNote = row.origin === "page_rule_out"
    ? " (project-local page rule-out)"
    : "";
  return {
    ok: true,
    text: [
      "Stance retired.",
      `  ID:      ${outcome.id}`,
      `  Concept: "${name}"`,
      `  Reason:  ${reason}`,
      `  Scope:   ${scope} only (.deeppairing/preferences.json)${kindNote}. Cross-project ledger unchanged.`,
      "Future proposals naming it are no longer blocked in this project. To remove an already-published cross-project advisory, run `deeppairing philosophy remove` or use the companion's Ledger drawer.",
    ].join("\n"),
  };
}
