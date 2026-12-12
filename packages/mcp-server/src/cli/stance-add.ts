import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { IStore, RejectedApproach, RetireStanceOptions, RetireStanceResult, StanceAliasEdit, StanceAliasEditResult } from "../store/store-interface.js";
import { safeText } from "./stance-allow.js";
import {
  formatRecordStanceOutcome,
  listProjectStances,
  parseStanceArguments,
  recordStance,
  stanceIdOf,
  stanceProvenance,
  stanceRevisionOf,
  STANCE_USAGE,
  validateStanceAliasEdit,
  validateStanceInput,
  ambiguousStanceIdMessage,
} from "../store/stance-add.js";

/**
 * #620 — `deeppairing stance add <what> -- <why>` for source installs. Same
 * parser, validation and add-only write as the `/deeppairing:reject` MCP door
 * (store/stance-add.ts). It writes through a FileStore on the project, the way
 * `philosophy publish` does, so it works whether or not the daemon is running;
 * the daemon and the hook read preferences.json fresh on every check.
 *
 * #625 review — WHICH project. Run from a subdirectory, the resolved cwd is not
 * the root the hook and daemon use (Claude Code hands them CLAUDE_PROJECT_DIR).
 * Like `deeppairing status` / `port` (daemon/status.ts findDaemonJson), this
 * walks UP to the nearest directory whose `.deeppairing/` is a project's
 * (it holds sessions/, preferences.json or daemon.json), and prints the path it
 * chose. The home directory is never a project here: `~/.deeppairing` is the
 * cross-project store. No project found → refuse, printing where it looked.
 * When CLAUDE_PROJECT_DIR (or DEEPPAIRING_PROJECT_ROOT) names a directory, the
 * hook uses that root, so this does too, with no walk-up: the caller's
 * resolved root (init.ts resolveProjectRoot) already came from it, and a stray
 * nested `.deeppairing/` below it must not win.
 *
 * `requestedBy` is "user" only from an interactive terminal outside Claude
 * Code; otherwise "unknown". Self-reported, like every door label here.
 */
export interface StanceAddIo {
  /** The resolved start dir (init.ts: resolveProjectRoot()). */
  projectRoot: string;
  env: NodeJS.ProcessEnv;
  stdinIsTTY: boolean;
  write: (text: string) => void;
  writeErr: (text: string) => void;
  openStore: (
    projectRoot: string,
  ) => Promise<Required<Pick<IStore, "addStance">> & Partial<Pick<IStore, "updateStanceAliases">> & { dispose?: () => void }>;
  /** Defaults to os.homedir(); injectable for tests. */
  homeDir?: string;
  /** #866 slice 2 — needed only by `--also` (an alias is human authority:
   *  TTY on both ends plus a typed confirmation, like `stance alias add`). */
  stdoutIsTTY?: boolean;
  readLine?: (prompt: string) => Promise<string | null>;
}

/**
 * #866 slice 2 — pull every `--also <alias>` / `--also=<alias>` out of the
 * argv. The rest is the ordinary `<what> -- <why>`. `missing` is set when a
 * trailing `--also` has no value.
 */
export function extractAlsoFlags(args: readonly string[]): { rest: string[]; also: string[]; missing: boolean } {
  const rest: string[] = [];
  const also: string[] = [];
  let missing = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--also") {
      const next = args[i + 1];
      if (next === undefined) { missing = true; continue; }
      also.push(next);
      i++;
    } else if (a.startsWith("--also=")) {
      also.push(a.slice("--also=".length));
    } else {
      rest.push(a);
    }
  }
  return { rest, also, missing };
}

const PROJECT_MARKERS = ["sessions", "preferences.json", "daemon.json"];

/** The nearest directory at or above `start` holding a PROJECT's
 *  `.deeppairing/`, never `homeDir` itself. Null when there is none. */
export function findStanceProjectRoot(start: string, homeDir: string): string | null {
  let dir = path.resolve(start);
  const home = path.resolve(homeDir);
  for (;;) {
    if (dir !== home) {
      const dp = path.join(dir, ".deeppairing");
      if (PROJECT_MARKERS.some((m) => fs.existsSync(path.join(dp, m)))) return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** True when an env var the hook honours names an existing absolute dir
 *  (the same acceptance test resolveProjectRoot applies). */
function envNamesRoot(env: NodeJS.ProcessEnv): boolean {
  for (const v of [env.CLAUDE_PROJECT_DIR, env.DEEPPAIRING_PROJECT_ROOT]) {
    const t = v?.trim();
    if (!t || !path.isAbsolute(t)) continue;
    try { if (fs.statSync(t).isDirectory()) return true; } catch { /* not a dir */ }
  }
  return false;
}

export interface StanceListIo {
  projectRoot: string;
  env: NodeJS.ProcessEnv;
  write: (text: string) => void;
  writeErr: (text: string) => void;
  openStore: (projectRoot: string) => Promise<Pick<IStore, "getSessionMemory"> & { dispose?: () => void }>;
  homeDir?: string;
}

export interface StanceRetireIo {
  projectRoot: string;
  env: NodeJS.ProcessEnv;
  stdinIsTTY: boolean;
  stdoutIsTTY: boolean;
  write: (text: string) => void;
  writeErr: (text: string) => void;
  readLine: (prompt: string) => Promise<string | null>;
  openStore: (
    projectRoot: string,
  ) => Promise<
    Pick<IStore, "getSessionMemory" | "previewStanceRetire"> &
      Required<Pick<IStore, "retireStance">> & { dispose?: () => void }
  >;
  homeDir?: string;
}

export function resolveStanceProjectRoot(
  projectRoot: string,
  env: NodeJS.ProcessEnv,
  homeDir?: string,
): string | null {
  return envNamesRoot(env) ? projectRoot : findStanceProjectRoot(projectRoot, homeDir ?? os.homedir());
}

function noProjectMessage(projectRoot: string, prefix = ""): string {
  return (
    `  ✗ ${prefix}No deepPairing project at or above ${projectRoot} (no .deeppairing/ with sessions, preferences.json or daemon.json).\n` +
    "    Run this from your project once deepPairing has started there (or after `deeppairing init`).\n"
  );
}

const ADD_USAGE =
  `  Usage: stance add ${STANCE_USAGE} [--also "<other name>"]...\n` +
  `  Example: stance add "global mutable state for config" -- "keep configuration explicit" --also "config singleton"\n` +
  "  --also names the same approach in other words (an alias: a match on it ASKS you, never refuses).\n" +
  "  It is interactive only, like `stance alias add`: it shows the names and asks for a typed \"alias\" confirmation.\n";

export async function runStanceAddCommand(args: string[], io: StanceAddIo): Promise<number> {
  if (args.length === 0 || args.includes("--help") || args.includes("-h")) {
    io.writeErr(ADD_USAGE);
    return args.length === 0 ? 1 : 0;
  }
  const { rest, also, missing } = extractAlsoFlags(args);
  if (missing) {
    io.writeErr(`  ✗ Nothing was recorded. --also needs a name after it.\n${ADD_USAGE}`);
    return 1;
  }
  // #866 slice 2 — `--also` writes confirmed aliases, which widen what the
  // gate catches: the same guards as `stance alias add` (not inside Claude
  // Code, not in CI, a TTY on stdin and stdout, a typed confirmation; the
  // Bash ask hook covers `stance add … --also` too). Checked, and the names
  // validated, before anything is written.
  let aliasNames: string[] = [];
  if (also.length > 0) {
    const refusal = retireSafetyRefusal([], { env: io.env, stdinIsTTY: io.stdinIsTTY, stdoutIsTTY: !!io.stdoutIsTTY }, "stance add --also");
    if (refusal || !io.readLine) {
      io.writeErr(`  ✗ Nothing was recorded. ${refusal ?? "`stance add --also` needs an interactive terminal."}\n`);
      return 1;
    }
    const v = validateStanceAliasEdit([], also);
    if (!v.ok) {
      io.writeErr(`  ✗ Nothing was recorded. ${v.error}\n`);
      return 1;
    }
    const seen = new Set<string>();
    aliasNames = v.add.filter((a) => !seen.has(a.toLowerCase()) && !!seen.add(a.toLowerCase()));
  }
  const root = resolveStanceProjectRoot(io.projectRoot, io.env, io.homeDir);
  if (!root) {
    io.writeErr(noProjectMessage(io.projectRoot, "Nothing was recorded. "));
    return 1;
  }
  const { what, why } = parseStanceArguments(rest);
  const requestedBy = io.stdinIsTTY && io.env.CLAUDECODE !== "1" ? "user" : "unknown";
  if (aliasNames.length > 0) {
    const input = validateStanceInput({ what, why });
    if (!input.ok) {
      io.writeErr(`  ✗ ${input.error}\n`);
      return 1;
    }
    io.write([
      "  About to record this stance in THIS project (.deeppairing/preferences.json) with other names for it:",
      `    Concept:  "${safeText(input.concept)}"`,
      `    Reason:   "${safeText(input.reason)}"`,
      `    Also:     ${aliasNames.map((a) => `"${safeText(a)}"`).join(", ")}`,
      "  An alias never refuses. An edit matching it (as a phrase, or all its words in one line or sentence)",
      "  prompts you in Claude Code; a matching proposal gets a note naming this stance. Your existing",
      "  auto-approval settings still apply.",
      "",
    ].join("\n"));
    const confirm = (await io.readLine!("  Type alias to confirm: "))?.trim();
    if (confirm !== "alias") {
      io.writeErr("  ✗ Nothing was recorded. Not confirmed.\n");
      return 1;
    }
  }
  const store = await io.openStore(root);
  try {
    const outcome = await recordStance(store, { what, why, addedVia: "cli", requestedBy });
    const { ok, text } = formatRecordStanceOutcome(outcome, `Project ${path.basename(root)} (${root})`, { includeCliRetireHint: true });
    if (ok) io.write(`${text.split("\n").map((l) => `  ${l}`).join("\n")}\n`);
    else io.writeErr(`  ✗ ${text}\n`);
    if (!ok || aliasNames.length === 0 || outcome.status === "invalid") return ok ? 0 : 1;
    const row = outcome.row;
    if (!store.updateStanceAliases) {
      io.writeErr("  ✗ The stance was recorded, but this store can't save its other names. Add them with `deeppairing stance alias <id> add <alias>`.\n");
      return 1;
    }
    // A name the agent already suggested is a CONFIRM (as in `stance alias add`).
    const suggested = new Map((row.suggestedAliases ?? []).map((a) => [a.toLowerCase(), a] as const));
    const edit: StanceAliasEdit = {};
    for (const a of aliasNames) {
      const s = suggested.get(a.toLowerCase());
      if (s) (edit.confirm ??= []).push(s);
      else (edit.add ??= []).push(a);
    }
    const id = stanceIdOf(row);
    const result: StanceAliasEditResult = await store.updateStanceAliases(id, edit, { expectedRevision: stanceRevisionOf(row) });
    if (result.status === "updated" || result.status === "unchanged") {
      io.write(`  Aliases (ask): ${result.aliases.map((a) => `"${safeText(a)}"`).join(", ")}\n`);
      return 0;
    }
    const why2 = result.status === "too_many"
      ? `A stance can have at most ${result.max} aliases (this would make ${result.count}).`
      : result.status === "ambiguous"
        ? ambiguousStanceIdMessage(safeText(id), result.count)
        : "The stance changed while it was being saved.";
    io.writeErr(`  ✗ The stance was recorded, but its other names were not saved. ${why2} Run \`deeppairing stance list\` and use \`stance alias <id> add <alias>\`.\n`);
    return 1;
  } finally {
    store.dispose?.();
  }
}

export async function runStanceListCommand(args: string[], io: StanceListIo): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    io.writeErr(
      "  Usage: stance list [--json]\n  Lists project stances stored in .deeppairing/preferences.json (omits team.json rules).\n",
    );
    return 0;
  }
  const json = args.includes("--json");
  if (args.some((a) => a !== "--json")) {
    io.writeErr("  Usage: stance list [--json]\n");
    return 1;
  }
  const root = resolveStanceProjectRoot(io.projectRoot, io.env, io.homeDir);
  if (!root) {
    io.writeErr(noProjectMessage(io.projectRoot));
    return 1;
  }
  const store = await io.openStore(root);
  try {
    const stances = await listProjectStances(store);
    if (json) {
      io.write(`${JSON.stringify({ projectRoot: root, projectName: path.basename(root), count: stances.length, stances }, null, 2)}\n`);
      return 0;
    }
    const scope = `Project ${safeText(path.basename(root))} (${safeText(root)})`;
    if (stances.length === 0) {
      io.write(`  No stances recorded for ${scope}.\n`);
      return 0;
    }
    const lines = [`  Stances for ${scope} (${stances.length}):`];
    for (const s of stances) {
      const reason = s.reason ? `"${safeText(s.reason)}"` : "(no reason recorded)";
      const kind = s.scope === "page_rule_out" ? " (page rule-out)" : "";
      lines.push(`  ${s.id}  "${safeText(s.concept)}" — ${reason} [${safeText(s.provenance)}]${kind}`);
      if (s.aliases?.length) lines.push(`      aliases (ask): ${s.aliases.map((a) => `"${safeText(a)}"`).join(", ")}`);
      if (s.suggestedAliases?.length) lines.push(`      suggested by the agent (inert until you add them): ${s.suggestedAliases.map((a) => `"${safeText(a)}"`).join(", ")}`);
    }
    lines.push("  To retire one: deeppairing stance retire <id>");
    if (stances.some((s) => s.suggestedAliases?.length)) {
      lines.push("  To confirm a suggested alias: deeppairing stance alias <id> add <alias>");
    }
    io.write(`${lines.join("\n")}\n`);
    return 0;
  } finally {
    store.dispose?.();
  }
}

function retireSafetyRefusal(
  args: string[],
  io: Pick<StanceRetireIo, "env" | "stdinIsTTY" | "stdoutIsTTY">,
  command: "stance retire" | "stance alias" | "stance add --also" = "stance retire",
): string | null {
  if (args.some((a) => a.startsWith("-"))) {
    return `\`${command}\` takes no flags. Run it yourself in your own terminal.`;
  }
  if (io.env.CLAUDECODE === "1") {
    return command === "stance retire"
      ? "`stance retire` refuses to run inside Claude Code. Run it yourself in your own terminal, or retire the stance in the companion."
      : command === "stance alias"
        ? "`stance alias` refuses to run inside Claude Code. Run it yourself in your own terminal, or confirm the alias in the companion's stance list."
        : "`stance add --also` refuses to run inside Claude Code. Run it yourself in your own terminal, or name other words in the companion's reject step or stance list.";
  }
  if (io.env.CI) return `\`${command}\` refuses to run in CI.`;
  if (!io.stdinIsTTY || !io.stdoutIsTTY) {
    return `\`${command}\` needs an interactive terminal (stdin and stdout must be a TTY).`;
  }
  return null;
}

function formatRetireStanceOutcome(
  outcome: RetireStanceResult,
  scope: string,
  sanitize: (s: string) => string = (s) => s,
): { ok: boolean; text: string } {
  if (outcome.status === "not_found") {
    return {
      ok: false,
      text: `Nothing was retired. No stance with id "${sanitize(outcome.id)}" in ${scope}. Run \`deeppairing stance list\` to see current IDs.`,
    };
  }
  if (outcome.status === "changed") {
    return {
      ok: false,
      text: `Nothing was retired. Stance "${sanitize(outcome.id)}" in ${scope} changed while waiting for confirmation. Run \`deeppairing stance list\` and try again.`,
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

export async function runStanceRetireCommand(args: string[], io: StanceRetireIo): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    io.writeErr(
      "  Usage: stance retire <id>\n  Interactive only: shows the matching stance and asks for a typed \"retire\" confirmation.\n  Run `deeppairing stance list` to see current stance IDs.\n",
    );
    return 0;
  }
  const refusal = retireSafetyRefusal(args, io);
  if (refusal) {
    io.writeErr(`  ✗ Nothing was retired. ${refusal}\n`);
    return 1;
  }
  if (args.length !== 1 || !args[0]?.trim()) {
    io.writeErr("  Usage: stance retire <id>\n  Run `deeppairing stance list` to see current stance IDs.\n");
    return 1;
  }
  const root = resolveStanceProjectRoot(io.projectRoot, io.env, io.homeDir);
  if (!root) {
    io.writeErr(noProjectMessage(io.projectRoot, "Nothing was retired. "));
    return 1;
  }
  const id = args[0].trim().toLowerCase();
  const scope = `Project ${safeText(path.basename(root))} (${safeText(root)})`;
  const store = await io.openStore(root);
  try {
    let matchingRows: RejectedApproach[];
    let retireOptions: RetireStanceOptions;
    if (store.previewStanceRetire) {
      const preview = await store.previewStanceRetire(id);
      matchingRows = preview.normalized;
      retireOptions = { expectedRawRows: structuredClone(preview.raw) };
    } else {
      const { rejectedApproaches } = await store.getSessionMemory({ readOnly: true });
      matchingRows = rejectedApproaches.filter((r) => stanceIdOf(r) === id);
      retireOptions = { expectedRows: structuredClone(matchingRows) };
    }
    if (matchingRows.length === 0) {
      const { text } = formatRetireStanceOutcome({ status: "not_found", id }, scope, safeText);
      io.writeErr(`  ✗ ${text}\n`);
      return 1;
    }

    const noun = matchingRows.length === 1 ? "this stance" : `${matchingRows.length} matching stances`;
    const previewLines: string[] = [
      `  About to retire ${noun} from THIS project (.deeppairing/preferences.json):`,
    ];
    for (let i = 0; i < matchingRows.length; i++) {
      const row = matchingRows[i]!;
      const concept = row.concept ?? row.description;
      const previewReason = row.reason ? `"${safeText(row.reason)}"` : "(no reason recorded)";
      const kindNote = row.origin === "page_rule_out" ? " (project-local page rule-out)" : "";
      if (matchingRows.length > 1) previewLines.push(`    [${i + 1}/${matchingRows.length}]`);
      previewLines.push(
        `    ID:         ${id}`,
        `    Concept:    "${safeText(concept)}"`,
        ...(row.description !== concept ? [`    Detail:     "${safeText(row.description)}"`] : []),
        `    Reason:     ${previewReason}`,
        `    Provenance: ${safeText(stanceProvenance(row))}`,
        `    Scope:      ${scope} only${kindNote}. Cross-project ledger unchanged.`,
      );
    }
    previewLines.push(
      `  Future proposals naming ${matchingRows.length === 1 ? "it" : "them"} will no longer be blocked in this project.`,
    );
    io.write(`${previewLines.join("\n")}\n`);

    const confirm = (await io.readLine("  Type retire to permanently delete this stance: "))?.trim();
    if (confirm !== "retire") {
      io.writeErr("  ✗ Nothing was retired. Not confirmed.\n");
      return 1;
    }

    const outcome = await store.retireStance(id, retireOptions);
    const { ok, text } = formatRetireStanceOutcome(outcome, scope, safeText);
    if (ok) {
      io.write(`${text.split("\n").map((l) => `  ${l}`).join("\n")}\n`);
      if (outcome.status === "retired" && outcome.queueCleanupWarning) {
        io.writeErr(
          `  ! Retired locally, but pending cross-project mirror queue cleanup failed (${safeText(outcome.queueCleanupWarning)}). Deferred replay will skip the retired stance.\n`,
        );
      }
    } else {
      io.writeErr(`  ✗ ${text}\n`);
    }
    return ok ? 0 : 1;
  } finally {
    store.dispose?.();
  }
}

export interface StanceAliasIo extends Omit<StanceRetireIo, "openStore"> {
  openStore: (
    projectRoot: string,
  ) => Promise<
    Pick<IStore, "getSessionMemory"> &
      Required<Pick<IStore, "updateStanceAliases">> & { dispose?: () => void }
  >;
}

const ALIAS_USAGE =
  "  Usage: stance alias <id> add <alias>\n" +
  "         stance alias <id> remove <alias>\n" +
  "  Interactive only: shows the stance and the change, and asks for a typed \"alias\" confirmation.\n" +
  "  An alias is another name for the same rejected approach. A match on it ASKS you; it never refuses.\n" +
  "  Run `deeppairing stance list` to see stance IDs, their aliases and any the agent suggested.\n";

/**
 * #866 slice 2 — `deeppairing stance alias <id> add|remove <alias>`: the
 * terminal door for human-confirmed aliases (the other is the companion's
 * stance list). An alias widens what the gate catches, so it is human
 * authority, with the same guards as `stance retire`: refused inside Claude
 * Code and in CI, needs a TTY on stdin and stdout, a typed confirmation, and
 * the plugin's Bash ask hook covers `stance alias` too. The alias text itself
 * may start with "-" ("curl -k"); only the id and the verb are checked for
 * flags.
 */
export async function runStanceAliasCommand(args: string[], io: StanceAliasIo): Promise<number> {
  if (args.length === 0 || args[0] === "--help" || args[0] === "-h") {
    io.writeErr(ALIAS_USAGE);
    return args.length === 0 ? 1 : 0;
  }
  const refusal = retireSafetyRefusal(args.slice(0, 2), io, "stance alias");
  if (refusal) {
    io.writeErr(`  ✗ No alias was changed. ${refusal}\n`);
    return 1;
  }
  const [rawId, verb] = args;
  const text = args.slice(2).join(" ");
  if (!rawId?.trim() || (verb !== "add" && verb !== "remove") || !text.trim()) {
    io.writeErr(ALIAS_USAGE);
    return 1;
  }
  const root = resolveStanceProjectRoot(io.projectRoot, io.env, io.homeDir);
  if (!root) {
    io.writeErr(noProjectMessage(io.projectRoot, "No alias was changed. "));
    return 1;
  }
  const id = rawId.trim().toLowerCase();
  const scope = `Project ${safeText(path.basename(root))} (${safeText(root)})`;
  const store = await io.openStore(root);
  try {
    const { rejectedApproaches } = await store.getSessionMemory({ readOnly: true });
    const rows = rejectedApproaches.filter((r) => stanceIdOf(r) === id);
    if (rows.length > 1) {
      io.writeErr(`  ✗ ${ambiguousStanceIdMessage(safeText(id), rows.length)}\n`);
      return 1;
    }
    const row = rows[0];
    if (!row) {
      io.writeErr(`  ✗ No alias was changed. No stance with id "${safeText(id)}" in ${scope}. Run \`deeppairing stance list\` to see current IDs.\n`);
      return 1;
    }
    if (row.origin === "page_rule_out") {
      io.writeErr("  ✗ No alias was changed. A page rule-out matches only its own phrase on pages; it can't have aliases.\n");
      return 1;
    }
    const current = row.aliases ?? [];
    const edit: StanceAliasEdit = {};
    if (verb === "add") {
      const v = validateStanceAliasEdit(current, [text]);
      if (!v.ok) {
        io.writeErr(`  ✗ No alias was changed. ${v.error}\n`);
        return 1;
      }
      // #866 review — a name the agent suggested is a CONFIRM, so the store's
      // membership guard applies: if the suggestion is dismissed elsewhere
      // while this prompt waits, the confirm is refused instead of quietly
      // reactivating it. A genuinely new name stays an `add`.
      const suggested = (row.suggestedAliases ?? []).find((a) => a.toLowerCase() === v.add[0]!.toLowerCase());
      if (suggested) edit.confirm = [suggested];
      else edit.add = v.add;
    } else {
      // #866 review — removing a confirmed alias and dismissing a suggestion
      // are distinct: each touches only its own list.
      const name = text.replace(/\s+/g, " ").trim().toLowerCase();
      if (current.some((a) => a.toLowerCase() === name)) edit.remove = [text];
      else if ((row.suggestedAliases ?? []).some((a) => a.toLowerCase() === name)) edit.dismiss = [text];
      else {
        io.writeErr(`  ✗ No alias was changed. "${safeText(text)}" is not an alias or suggestion of this stance.\n`);
        return 1;
      }
    }
    const target = edit.add?.[0] ?? edit.confirm?.[0] ?? text.replace(/\s+/g, " ").trim();
    const concept = row.concept ?? row.description;
    io.write([
      `  About to ${verb === "add" ? "ADD an alias to" : "REMOVE an alias from"} this stance in THIS project (.deeppairing/preferences.json):`,
      `    ID:       ${id}`,
      `    Concept:  "${safeText(concept)}"`,
      `    Reason:   ${row.reason ? `"${safeText(row.reason)}"` : "(no reason recorded)"}`,
      `    Aliases:  ${current.length ? current.map((a) => `"${safeText(a)}"`).join(", ") : "(none)"}`,
      `    ${edit.confirm ? "Confirm suggestion" : verb === "add" ? "Add" : edit.dismiss ? "Dismiss suggestion" : "Remove"}:      "${safeText(target)}"`,
      // #866 round 5 — the same distinction the Ledger draws: only an edit
      // prompts; a proposal gets advice; auto-approval settings still apply.
      ...(verb === "add"
        ? [
            "  An alias never refuses. An edit matching it (as a phrase, or all its words in one line or sentence)",
            "  prompts you in Claude Code; a matching proposal gets a note naming this stance. Your existing",
            "  auto-approval settings still apply.",
          ]
        : edit.dismiss
          ? ["  This suggestion was never active: dismissing it changes no checks."]
          : ["  Edits and proposals matching only that alias will no longer prompt you or get a note."]),
      "",
    ].join("\n"));
    const confirm = (await io.readLine("  Type alias to confirm: "))?.trim();
    if (confirm !== "alias") {
      io.writeErr("  ✗ No alias was changed. Not confirmed.\n");
      return 1;
    }
    // #866 review — bound to the row shown above: a retire and re-record, a
    // duplicate, or another edit's last slot while this prompt waited is
    // refused under the preferences lock, not applied to an unreviewed row.
    const outcome: StanceAliasEditResult = await store.updateStanceAliases(id, edit, { expectedRevision: stanceRevisionOf(row) });
    if (outcome.status === "not_found" || outcome.status === "changed") {
      io.writeErr(`  ✗ No alias was changed. Stance "${safeText(id)}" was retired or changed while waiting for confirmation. Run \`deeppairing stance list\` and try again.\n`);
      return 1;
    }
    if (outcome.status === "ambiguous") {
      io.writeErr(`  ✗ ${ambiguousStanceIdMessage(safeText(id), outcome.count)}\n`);
      return 1;
    }
    if (outcome.status === "too_many") {
      io.writeErr(`  ✗ No alias was changed. A stance can have at most ${outcome.max} aliases (this would make ${outcome.count}). Remove one first.\n`);
      return 1;
    }
    io.write(
      `  ${outcome.status === "updated" ? "Aliases updated." : "Nothing changed (already that way)."}\n` +
      `    Aliases: ${outcome.aliases.length ? outcome.aliases.map((a) => `"${safeText(a)}"`).join(", ") : "(none)"}\n`,
    );
    return 0;
  } finally {
    store.dispose?.();
  }
}
