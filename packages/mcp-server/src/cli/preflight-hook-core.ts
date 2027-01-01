import fs from "node:fs";
import path from "node:path";
import { cleanStanceAliases, runPreflight, runPreflightGuarded, type PreflightBlock } from "../mcp/preflight-validator.js";
import { PRE_WORK_CEREMONY_TYPES } from "../debrief-gate.js";
import { deriveSessionId } from "../session-id.js";
import { canonicalizeWorktreePath } from "../git-worktree.js";
import { appendHookFire, hookStatePath } from "../hooks/hook-state.js";
// #546 — the failure taxonomy + its bounded, redacted hooks-state record. Both
// hook entries flush through recordPreflightFailures (re-exported below so the
// init-generated hook reaches it through the core it already imported).
import { noteFailure, pushFailure, type PreflightFailureSink } from "../hooks/preflight-diagnostics.js";
export {
  PREFLIGHT_FAILURE_CLASSES,
  noteFailure,
  pushFailure,
  readPreflightFailures,
  recordPreflightFailures,
} from "../hooks/preflight-diagnostics.js";
export type { PreflightFailureClass, PreflightFailureNote, PreflightFailureSink } from "../hooks/preflight-diagnostics.js";
// Q1 — the ONE guardrail rule table, in a Node-builtins-only leaf module that
// store/project-signals.ts, setup-tasks.ts and both hook entries also import.
// F14's hand-written "loose superset" prefilter is GONE: the hook entries call
// matchGuardrailPath (the authoritative matcher) in their early exit instead,
// so there is no second definition left to drift. See guardrail-rules.ts.
import {
  DEEPPAIRING_STATE_CATEGORY,
  GUARDRAIL_RULES,
  matchDeeppairingStatePath,
  matchGuardrailPath,
  teamScopePaths,
  toolInputTargetPath,
  toolInputTargetsDeeppairingState,
  toolInputTargetsGuardrail,
} from "../guardrail-rules.js";
import type { GuardrailMatch, GuardrailRule, StateMatch } from "../guardrail-rules.js";
// Skeleton plans — the fence gate. Leaf module like guardrail-rules; the
// generated hook reaches skeletonScopeActive through this core's re-export.
import { evaluatePausedEdit, evaluateSkeletonEdit, readSkeletonScopes, resolveSkeletonScopes, selectSkeletonScope, skeletonScopeActive } from "../skeleton-scope.js";
export { skeletonScopeActive };
export {
  DEEPPAIRING_STATE_CATEGORY,
  GUARDRAIL_RULES,
  matchDeeppairingStatePath,
  matchGuardrailPath,
  toolInputTargetsDeeppairingState,
  toolInputTargetsGuardrail,
};
export type { GuardrailMatch, GuardrailRule, StateMatch };
import type { RejectedApproach } from "../store/store-interface.js";
import type { TeamPreference } from "@deeppairing/shared";

/**
 * WP5 — the brains of the PreToolUse hook, split out so it's UNIT-TESTABLE and
 * shares the EXACT matcher the MCP-side preflight uses (no drift). The hook
 * .mjs is a thin stdin/stdout shell around evaluatePreflightHook.
 *
 * TWO gates live here, in this order (see evaluatePreflightHook):
 *   1. the rejected-approach / team-preference matcher (WP5, original);
 *   2. P1's GUARDRAIL BACKSTOP (bottom half of this file) — a guardrail-path
 *      write with no live pre-work ceremony asks the human.
 * Both ask by default. Opt-in strict-stop denies a matching call and stops
 * continuation for harnesses whose permission UI omits the reason (#544).
 *
 * Why a hook at all: the MCP-side preflight only fires when the agent
 * voluntarily announces intent through a present_* tool. A model that just
 * calls Edit/Write directly sails past the gate. This runs the same
 * rejected-approach matcher against the ACTUAL edit, at the platform level, so
 * "refuses on your behalf" holds even when the protocol is skipped.
 *
 * Everything here is dependency-light (Node builtins + the zero-runtime-dep
 * matcher) so the built JS imports cleanly from .deeppairing/hooks/ via plain
 * `node`, regardless of how deepPairing was installed.
 */

/** Read session rejected approaches from .deeppairing/preferences.json. Mirrors
 *  FileStore.normalizeRejectedApproaches (legacy bare-string entries → {description}).
 *
 *  LOCAL-ONLY by design. The hook is a HARD gate (permissionDecision: "ask"),
 *  and cross-project stances are ADVISORY-first — they must never hard-block a
 *  direct Edit/Write. Cross-project awareness reaches the agent advisorily via
 *  the first-call-hint preamble + the present_* preflight trace's cross-project
 *  near-misses, NOT here. So this reads ONLY this project's ledger. */
export function readRejectedApproaches(projectRoot: string, failures?: PreflightFailureSink): RejectedApproach[] {
  return readRejectedApproachEntries(projectRoot, failures).map((e) => e.entry);
}

/** #557 — the same read, keeping each entry's index in the file's
 *  `rejectedApproaches` array so a skipped entry can be named without its
 *  content. */
export function readRejectedApproachEntries(projectRoot: string, failures?: PreflightFailureSink): Array<{ entry: RejectedApproach; index: number }> {
  const p = path.join(projectRoot, ".deeppairing", "preferences.json");
  try {
    if (!fs.existsSync(p)) return [];
    const raw = JSON.parse(fs.readFileSync(p, "utf-8"));
    const list = raw?.rejectedApproaches;
    // #546 — the return value is unchanged ([]); only the fault is noted. A
    // preferences file with no rejectedApproaches key is ordinary, not a fault.
    if (!raw || typeof raw !== "object" || Array.isArray(raw) || (list !== undefined && !Array.isArray(list))) {
      pushFailure(failures, noteFailure("schema", "preferences"));
    }
    if (!Array.isArray(list)) return [];
    return list
      .map((e: any, index: number) => ({
        index,
        entry: (typeof e === "string"
          ? { description: e }
          : {
              description: String(e?.description ?? ""),
              reason: e?.reason,
              rejectedAt: e?.rejectedAt,
              sourceArtifactId: e?.sourceArtifactId,
              concept: e?.concept,
              // #680 slice 4 — kept so the matcher can scope a page rule-out
              // to page proposals: it never matches a raw Edit/Write here (a
              // file-backed page is enforced by the daemon's file watch).
              ...(e?.origin === "page_rule_out" ? { origin: "page_rule_out" } : {}),
              // #866 slice 2 — confirmed aliases ask (suggestions are inert,
              // so they are never read here). Same cleaning as the store.
              ...(cleanStanceAliases(e?.aliases).length ? { aliases: cleanStanceAliases(e?.aliases) } : {}),
            }) as RejectedApproach,
      }))
      .filter((r) => r.entry.description);
  } catch (err) {
    pushFailure(failures, noteFailure("ledger", "preferences", err));
    return [];
  }
}

const TEAM_KINDS = new Set(["require", "prefer", "avoid"]);
/** Match TeamPreferenceSchema's v1 addedAt contract without loading Zod in
 *  the hook. A real date (leap days included), seconds optional, `Z` only. */
const TEAM_ADDED_AT = /^(?:(?:\d\d[2468][048]|\d\d[13579][26]|\d\d0[48]|[02468][048]00|[13579][26]00)-02-29|\d{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\d|30)|(?:02)-(?:0[1-9]|1\d|2[0-8])))T(?:(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z))$/;

function isPlainObject(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}

function isNonEmptyString(x: unknown): boolean {
  return typeof x === "string" && x.length > 0;
}

/** #621 — TeamPreferenceSchema by hand, field for field. A key that's present
 *  must be valid: JSON has no `undefined`, and `null` fails an optional zod
 *  field. gate-scoped-rules.test.ts compares this with the real schema and
 *  loader case by case, so a schema change without one here fails there. */
function isValidTeamPreference(x: unknown): boolean {
  if (!isPlainObject(x)) return false;
  if (!isNonEmptyString(x.id) || !isNonEmptyString(x.concept) || !isNonEmptyString(x.rationale)) return false;
  if (typeof x.kind !== "string" || !TEAM_KINDS.has(x.kind)) return false;
  if ("addedBy" in x && typeof x.addedBy !== "string") return false;
  if ("addedAt" in x && !(typeof x.addedAt === "string" && TEAM_ADDED_AT.test(x.addedAt))) return false;
  if ("scope" in x) {
    if (!isPlainObject(x.scope)) return false;
    const paths = x.scope.paths;
    if ("paths" in x.scope && !(Array.isArray(paths) && paths.every((g) => typeof g === "string"))) return false;
  }
  return true;
}

/** Read team preferences from .deeppairing/team.json (JSONC — `//` line comments
 *  stripped). Lightweight runtime guard rather than the zod schema so the built
 *  hook stays free of @deeppairing/shared at runtime. */
export function readTeamPreferences(projectRoot: string, failures?: PreflightFailureSink): TeamPreference[] {
  const p = path.join(projectRoot, ".deeppairing", "team.json");
  try {
    if (!fs.existsSync(p)) return [];
    const stripped = fs
      .readFileSync(p, "utf-8")
      .split("\n")
      .map((l) => (/^\s*\/\//.test(l) ? "" : l))
      .join("\n");
    const raw = JSON.parse(stripped);
    if (!raw || raw.version !== 1 || !Array.isArray(raw.preferences)) {
      pushFailure(failures, noteFailure("schema", "team")); // #546 — still [], now visible
      return [];
    }
    // ALL-OR-NOTHING, mirroring the canonical parseTeamPreferencesFile (zod
    // safeParse of the whole file): if ANY entry is malformed the MCP loader
    // returns [] and does NOT enforce, so the hook must do the same — otherwise
    // it would block on a rule the MCP side ignores (an over-block for a gate
    // that's meant to mirror the existing preflight).
    const valid = raw.preferences.every(isValidTeamPreference);
    if (!valid) pushFailure(failures, noteFailure("schema", "team"));
    return valid ? (raw.preferences as TeamPreference[]) : [];
  } catch (err) {
    pushFailure(failures, noteFailure("ledger", "team", err));
    return [];
  }
}

/** Pull the matchable text + paths out of a PreToolUse tool_input. We match the
 *  NEW content only (what's being introduced) — Edit's new_string is precise;
 *  Write's content is the whole file. Plus the file path (catches e.g. a
 *  "railway" in a config filename). */
export function buildProposals(
  _toolName: string,
  toolInput: any,
): { strings: string[]; paths: string[] } {
  const strings: string[] = [];
  const paths: string[] = [];
  const fp = toolInput?.file_path ?? toolInput?.filePath;
  if (typeof fp === "string" && fp) {
    strings.push(fp);
    paths.push(fp);
  }
  if (typeof toolInput?.content === "string") strings.push(toolInput.content); // Write
  if (typeof toolInput?.new_string === "string") strings.push(toolInput.new_string); // Edit
  if (Array.isArray(toolInput?.edits)) {
    for (const e of toolInput.edits) {
      if (typeof e?.new_string === "string") strings.push(e.new_string); // MultiEdit
    }
  }
  return { strings: strings.filter(Boolean), paths: paths.filter(Boolean) };
}

export interface HookDecision {
  /** The matcher fired. The caller's explicit mode determines ask vs stop. */
  fire: boolean;
  reason?: string;
  source?: "session" | "team" | "guardrail" | "skeleton";
  /** Skeleton plans — present only on a fence fire: the in-progress fence ids. */
  skeleton?: { skelIds: string[]; paused?: boolean };
  /** Present only on a guardrail-backstop fire — what the caller stamps for
   *  dedup and names in the fire log. */
  guardrail?: GuardrailMatch;
  /** #544 — the structured stance a rejected-approach fire matched, so the
   *  companion can show it (the native ask dialog doesn't render the reason). */
  stance?: HookStanceMatch;
  /** #544 — the tool and the file it targeted, for the same companion entry. */
  toolName?: string;
  target?: string;
  /** #866 — a stance matched only in a removing/replacing context: this fire
   *  is always an ask, even under strict-stop (never a deny, never silent). */
  askOnly?: boolean;
}

export interface HookStanceMatch {
  concept: string;
  description?: string;
  reason?: string;
  via?: string;
  addedBy?: string;
}

/**
 * #544 — what one firing tells the companion, written onto its `fires` entry
 * (the daemon already watches hooks-state.json and turns this into a gate-log
 * entry plus a live toast). Nothing here travels over the network from the
 * hook, so it adds no latency and a daemon that is down changes nothing.
 * Every string is control-stripped and bounded.
 */
export interface HookGateRecord {
  decision: "ask" | "deny";
  source: "session" | "team" | "guardrail";
  concept: string;
  description?: string;
  reason?: string;
  via?: string;
  addedBy?: string;
  /** The guardrail class, when a guardrail rule fired (alone or alongside a stance). */
  guardrail?: string;
  tool?: string;
  target?: string;
  /** The hook event's Claude Code `session_id`, so the daemon can route the
   *  toast to that session's tabs. Same sanitizing as deriveSessionId. */
  session?: string;
  /** #553 — set when a worker SUBAGENT made the call: Claude Code's hook input
   *  then carries `agent_id`/`agent_type` (the `session_id` stays the parent's,
   *  so routing is unchanged). Optional; a main-agent fire has neither. */
  agentId?: string;
  agentType?: string;
}

export type PreflightMode = "ask" | "strict-stop";
export interface PreflightModeConfig {
  mode: PreflightMode;
  invalid: boolean;
}

/** #544 — exact opt-in, shared by both emitters. Invalid nonempty values
 * conservatively stop existing matches; they never create a new match. */
export function resolvePreflightMode(value: string | undefined): PreflightModeConfig {
  if (value === undefined || value === "" || value === "ask") return { mode: "ask", invalid: false };
  return { mode: "strict-stop", invalid: value !== "strict-stop" };
}

/** No arbitrary environment value is echoed into a warning or telemetry. */
export const PREFLIGHT_MODE_WARNING = "Invalid DEEPPAIRING_PREFLIGHT_MODE; using strict-stop for this matching edit.";

/** Strict text reaches the ordinary UI. Remove terminal escapes and controls
 * and stay below the harness's smallest reason-field limit. Default asks keep
 * their existing text byte-for-byte. */
export function sanitizeStrictReason(reason: string): string {
  const clean = reason
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/[\x00-\x1f\x7f-\x9f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return clean.length > 1800 ? clean.slice(0, 1799).replace(/[\ud800-\udbff]$/, "") + "…" : clean;
}

function strictExcerpt(value: unknown, limit: number): string {
  const text = typeof value === "string" ? sanitizeStrictReason(value) : "";
  return text.length > limit ? text.slice(0, limit - 1).replace(/[\ud800-\udbff]$/, "") + "…" : text;
}

/** Read the structured match, never split agent/model-controlled formatted
 * prose. Bound each excerpt independently to reserve the rationale/recovery. */
function strictRejectionReason(block: PreflightBlock): string {
  const match = block.broadcastEvent.match;
  const whose = block.source === "session" ? "Prior stance" : "Team rule";
  const recovery = block.source === "session"
    ? "If the personal stance is no longer intended, the human can explicitly retire it in the companion UI before a revised attempt."
    : "Any intended team-policy change requires an explicit authorized change to the committed team rule.";
  return `REJECTED_APPROACH_BLOCKED: This edit stopped before execution (strict-stop mode). ` +
    `${whose}: "${strictExcerpt(match.description, 220)}". ` +
    `Rationale: "${strictExcerpt(match.reason, 260) || "No rationale recorded"}". ` +
    (match.concept ? `Matched concept: "${strictExcerpt(match.concept, 120)}". ` : "") +
    `Cancel or revise the proposal; do not retry the same edit. ${recovery}`;
}

/** Keep the default wire shape unchanged; a strict stop blocks the current
 * call as well as stopping continuation (continue:false alone is insufficient). */
export function preflightHookOutput(decision: HookDecision, config: PreflightModeConfig) {
  // #866 — a negated stance match asks whatever the configured mode.
  if (decision.askOnly) config = { mode: "ask", invalid: false };
  const rawReason = (config.invalid ? PREFLIGHT_MODE_WARNING + "\n\n" : "") +
    (decision.reason || "This change matches a previously-rejected approach.");
  const reason = config.mode === "strict-stop" ? sanitizeStrictReason(rawReason) : rawReason;
  return {
    ...(config.mode === "strict-stop" ? { continue: false, stopReason: reason } : {}),
    systemMessage: reason,
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: config.mode === "strict-stop" ? "deny" : "ask",
      permissionDecisionReason: reason,
    },
  };
}

/**
 * #169 — runPreflight's block message ends with "The artifact was NOT created."
 * That clause is written for the AGENT-facing present_* tool error (where a tool
 * call really did fail to create an artifact). But the SAME message is reused as
 * the human's PreToolUse permission prompt for a raw Edit/Write — where there is
 * no artifact, and the edit isn't refused outright, it's paused for the human to
 * allow or deny. So the clause is meaningless (and misleading) on the hook
 * surface. Strip it HERE, in the hook lane only — the agent-facing MCP tool
 * error (tool-helpers.ts) keeps runPreflight's message verbatim.
 */
export function stripArtifactClause(message: string): string {
  return message.replace(/\s*The artifact was NOT created\.\s*$/, "").trimEnd();
}

/**
 * F6 — the shared runPreflight headline reads "<Tool> refused —". That's true on
 * the AGENT-facing present_* tool error (the tool call really did refuse to
 * create the artifact), but wrong on the HOOK surface: the PreToolUse gate emits
 * permissionDecision "ask", i.e. it PAUSES the Edit for the human to allow or
 * deny — it does not refuse it. Reword the verb for the hook lane only; the
 * agent-facing message (tool-helpers.ts) keeps "refused" verbatim.
 */
export function toHookReason(message: string): string {
  return stripArtifactClause(message).replace(" refused — ", " paused for your review — ");
}

// ===========================================================================
// P1 (round-11) — THE GUARDRAIL BACKSTOP
// ===========================================================================
//
// Round-11 verification found the guidance describing a mechanism that did not
// exist: SKILL.md and the first-call hint both told the agent "the preflight
// gate escalates guardrail-path edits itself regardless", while the preflight
// hook had ZERO guardrail logic — guardrails were SENSED (store/project-signals)
// and rendered as hint TEXT only. That matters because O1 (v0.1.33) widened the
// licence to skip the pre-work gates for "low-risk" work and cites this backstop
// as the reason a MISCLASSIFIED guardrail edit is still safe. The only thing
// holding the line was the agent's own reading of the hint.
//
// This is the mechanism, built to the contract the guidance already promised:
//
//   TRIGGER — a write-class tool (Edit/Write/MultiEdit) whose target path falls
//   under one of the guardrail classes senseProjectGuardrails detects
//   (migrations, CI, infra, secrets), AND no eligible approved pre-work covers
//   this file through exact coverage or the scoped fallback below.
//   → permissionDecision "ask", naming the class + the matched path.
//
//   Default ask; explicit strict-stop denies and stops continuation. Local-only
//   (project .deeppairing/ reads + one small state write), and FAIL OPEN on any
//   error, unreadable store, or unreachable session store.
//
// The hard design question was how NOT to nag legitimately-escalated work. The
// backstop fires ONLY in the exact skip case: if the agent already did the
// ceremony — approved findings/options/spec/plan with applicable scope — the
// guardrail edit passes SILENTLY. #534's approval and coverage rules live here;
// the shared debrief gate keeps its separate opening/closing predicates.
//
// A non-guardrail edit is completely untouched: one regex test against the file
// path, no extra I/O, no output. Zero behaviour change for the low-risk class —
// that is the point.

/** F7 — the escape hatch. `DEEPPAIRING_GUARDRAIL_BACKSTOP=off` disables THIS
 *  lane only; the rejected-approach / team-preference gate is unaffected (it
 *  enforces a promise the human made to themselves and stays on). Documented in
 *  SECURITY.md and SKILL.md. */
export const GUARDRAIL_BACKSTOP_ENV = "DEEPPAIRING_GUARDRAIL_BACKSTOP";

/** True when the human has switched the backstop off for this process. */
export function guardrailBackstopDisabled(env: Record<string, string | undefined> = process.env): boolean {
  const v = (env[GUARDRAIL_BACKSTOP_ENV] ?? "").trim().toLowerCase();
  return v === "off" || v === "0" || v === "false";
}

/** Recency window for a pre-work ceremony artifact — one working arc. Long
 *  enough that an approved spec still covers a multi-hour implementation run
 *  (re-asking mid-arc would be the nag failure); short enough that YESTERDAY's
 *  spec cannot licence today's unceremonious migration. Documented to the agent
 *  in SKILL.md's Guardrails section. */
export const CEREMONY_MAX_AGE_MS = 8 * 60 * 60 * 1000;

/** Dedup window for a fired guardrail ask. See guardrailAskSuppressed for the
 *  grain (per class, and per FILE within the two irreversible classes). */
export const GUARDRAIL_ASK_TTL_MS = 30 * 60 * 1000;

/**
 * Q1 item 2 — the LOWER bound both windows were missing.
 *
 * Every recency test here was `now - t <= MAX`, which is satisfied by any
 * timestamp in the FUTURE, without limit. Two ways that disarms the gate, both
 * reachable without malice (a container with a skewed clock, a restored backup,
 * a hand-edited JSON):
 *   - a ceremony artifact stamped 2030 is "live" FOREVER, so no guardrail edit
 *     in this project ever asks again;
 *   - a dedup stamp in the future suppresses the ask forever AND survives every
 *     prune, because pruning used the same one-sided test.
 * A timestamp more than this far ahead of `now` is therefore treated as NOT
 * recent / NOT suppressing, and is pruned on the next write. The tolerance
 * absorbs ordinary clock skew (NTP jitter, a VM resuming) without absorbing a
 * wrong year.
 */
export const CLOCK_SKEW_TOLERANCE_MS = 5 * 60 * 1000;

/** True when `t` is within [now - maxAgeMs, now + CLOCK_SKEW_TOLERANCE_MS]. */
export function withinWindow(t: number, now: number, maxAgeMs: number): boolean {
  if (!Number.isFinite(t)) return false;
  const age = now - t;
  return age <= maxAgeMs && age >= -CLOCK_SKEW_TOLERANCE_MS;
}

/**
 * F3 — classes deduped per matched FILE rather than per class.
 *
 * The hook cannot observe the human's answer: allow and decline are both
 * silence. For `workflows` and `infrastructure` the ask is genuinely an
 * ARC-level message (the second workflow file in the same arc says nothing
 * new), so one ask per class per window is right. For `migrations` and
 * `secrets` it is not: each file is a separately irreversible act, and a
 * confirmed `migrations/1_add_index.sql` must not silently license
 * `migrations/2_drop_users.sql` twenty minutes later. Those two classes key on
 * class + matched path.
 */
export const PER_PATH_DEDUP_CLASSES = new Set(["migrations", "secrets"]);

/**
 * The guardrail class table, the file-rule predicates and the authoritative
 * matcher now live in ../guardrail-rules.ts — ONE definition shared by this
 * core, both hook entries, setup-tasks' generated script, and
 * senseProjectGuardrails. Re-exported at the top of this file so every existing
 * import site (and both hook copies) keeps working unchanged.
 */

export interface CeremonyReadout {
  /** False when the session store could not be read at all — fail open. */
  reachable: boolean;
  hasLiveCeremony: boolean;
}

/** Existing hook-event identities only. Invalid values are never repaired into
 * another identity. Stored artifacts currently carry no agent attribution. */
export interface PreflightIdentity {
  sessionId?: unknown;
  agentId?: unknown;
}

function usableSessionId(value: unknown): string | undefined {
  return typeof value === "string" && /^[a-zA-Z0-9-]{1,64}$/.test(value) ? value : undefined;
}

function guardrailScopeKey(category: string, identity: PreflightIdentity): string | undefined {
  const session = usableSessionId(identity.sessionId);
  if (!session) return undefined;
  const agent = identity.agentId;
  if (agent !== undefined && (typeof agent !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(agent))) return undefined;
  // Colons cannot occur in either validated ID; legacy category-only keys are
  // deliberately outside this namespace. No new hooks-state schema is needed.
  return `scope:${session}:${agent ?? ""}:${category}`;
}

/** #569 — the pre-work types whose approval, WITHOUT a file declaration, can
 *  license guardrail edits in the same session: the run-scoping ones. Findings
 *  (`research`) and options (`decision`) cover only the files they list. */
export const SCOPELESS_FALLBACK_TYPES: ReadonlySet<string> = new Set(["spec", "plan"]);

type Coverage = { declared: boolean; paths: string[] | null };
function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Only typed file_map paths and plan step/branch files are coverage. Any bad
 * entry invalidates the whole declaration, never just the offending path. */
function artifactCoverage(projectRoot: string, artifact: Record<string, unknown>): Coverage {
  // Historical artifacts may genuinely omit content. A PRESENT malformed
  // container cannot establish absent coverage or license scopeless fallback.
  if (!Object.hasOwn(artifact, "content")) return { declared: false, paths: null };
  const content = artifact.content;
  if (!object(content)) return { declared: true, paths: null };
  let declared = false;
  let invalid = false;
  const paths: string[] = [];
  const add = (raw: unknown) => {
    // Use the target's authoritative boundary + worktree canonicalization.
    // A coverage entry must identify a literal file, not a directory or glob.
    if (typeof raw !== "string" || !raw.trim() || /[\x00-\x1f\x7f*?\[\]{}]/.test(raw) || /[\\/]$/.test(raw)) {
      invalid = true;
      return;
    }
    const normalized = raw.replace(/\\/g, path.sep);
    const match = matchGuardrailPath(projectRoot, [normalized]);
    if (match) {
      paths.push(match.path);
      return;
    }
    // Non-guardrail files still form usable (non-matching) scope. An outside
    // path cannot be salvaged by ignoring it alongside a matching entry.
    const abs = path.resolve(projectRoot, normalized);
    const mapped = canonicalizeWorktreePath(abs);
    const rel = path.relative(projectRoot, mapped.worktree ? mapped.path : abs);
    if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) invalid = true;
    else paths.push(rel.replace(/\\/g, "/"));
  };
  const files = (value: unknown, visual = false) => {
    declared = true;
    if (!Array.isArray(value) || value.length === 0) { invalid = true; return; }
    for (const entry of value) add(visual ? (object(entry) ? entry.path : undefined) : typeof entry === "string" ? entry : object(entry) ? entry.filePath : undefined);
  };
  const malformed = () => { declared = true; invalid = true; };
  if (Array.isArray(content.visuals)) {
    for (const visual of content.visuals) if (object(visual) && visual.kind === "file_map") files(visual.files, true);
  } else if (Object.hasOwn(content, "visuals")) {
    malformed();
  }
  if (artifact.type === "plan" && Array.isArray(content.steps)) {
    for (const step of content.steps) {
      if (!object(step)) { malformed(); continue; }
      if (Object.hasOwn(step, "files")) files(step.files);
      if (Array.isArray(step.branches)) {
        for (const branch of step.branches) {
          if (!object(branch)) malformed();
          else if (Object.hasOwn(branch, "files")) files(branch.files);
        }
      } else if (Object.hasOwn(step, "branches")) {
        malformed();
      }
    }
  } else if (artifact.type === "plan" && Object.hasOwn(content, "steps")) {
    malformed();
  }
  return { declared, paths: declared && !invalid && paths.length > 0 ? paths : null };
}

/**
 * Read the project's session store and answer "is the escalated arc in flight?"
 *
 * #534 — scan all sessions for approved exact file coverage. Without matching
 * coverage, eligible same-session declarations veto older scopeless siblings;
 * genuinely absent coverage permits only the same usable event session.
 * Draft, stale and demo artifacts never authorize or veto. No env identity,
 * transcript inference or artifact producer attribution participates.
 *
 * Three-way on purpose:
 *   - store UNREACHABLE (no .deeppairing/sessions, an unreadable dir, or —
 *     Q1 item 3 — a dir whose every artifacts.json is present but unparseable)
 *     → reachable:false → the caller FAILS OPEN and never asks. We cannot tell
 *     whether the ceremony happened, and a hook must not block on ignorance.
 *   - reachable, applicable approved research/decision/spec/plan within CEREMONY_MAX_AGE_MS
 *     → hasLiveCeremony:true → pass silently. "Applicable" = exact file_map /
 *     plan-file coverage (any of the four types, any session), or — scopeless —
 *     an approved spec or plan in the same session (#569: SCOPELESS_FALLBACK_TYPES).
 *   - reachable, nothing live → the exact skip case → ask.
 *
 * An individual unparseable artifacts.json is skipped, not fatal — one corrupt
 * session must not suppress a real ceremony in another, and a real SKIP beside
 * a corrupt session still deserves the ask. But when EVERY store present is
 * corrupt (Q1 item 3) there is no evidence either way, and SECURITY.md's stated
 * contract is "missing or unreadable → stays silent" — so that case reports
 * UNREACHABLE. Pre-Q1 the loop fell through to reachable:true and ASKED, i.e.
 * the code did the opposite of what the doc promised.
 */
export function readSessionCeremony(projectRoot: string, now: number = Date.now(), failures?: PreflightFailureSink, scope: PreflightIdentity & { targetPath?: string } = {}): CeremonyReadout {
  const sessionsDir = path.join(projectRoot, ".deeppairing", "sessions");
  let ids: string[];
  try {
    if (!fs.existsSync(sessionsDir)) return { reachable: false, hasLiveCeremony: false };
    ids = fs.readdirSync(sessionsDir);
  } catch (err) {
    pushFailure(failures, noteFailure("store", "sessions", err));
    return { reachable: false, hasLiveCeremony: false };
  }
  // F9 — an artifact with a missing or unparseable createdAt is NOT treated as
  // eternally recent. Pre-F9 (`!t || …`) a single timestamp-less ceremony
  // artifact licensed guardrail edits forever.
  // F9 + Q1 item 2 — bounded on BOTH sides: a missing/unparseable createdAt is
  // not eternally recent, and neither is a createdAt in the year 2030.
  const isRecent = (a: { createdAt?: string }) =>
    withinWindow(Date.parse(a?.createdAt ?? ""), now, CEREMONY_MAX_AGE_MS);
  // Q1 item 3 — count what we could actually READ, so an all-corrupt store
  // reports UNREACHABLE rather than "reachable, no ceremony" (see the header).
  let storesSeen = 0;
  let storesParsed = 0;
  const session = usableSessionId(scope.sessionId);
  const currentSession = session ? deriveSessionId(projectRoot, session).sessionId : undefined;
  let sameSessionDeclaration = false;
  let sameSessionFallback = false;
  for (const id of ids) {
    if (id.startsWith("demo_")) continue; // Demo fiction cannot authorize real work.
    let arr: unknown;
    try {
      const af = path.join(sessionsDir, id, "artifacts.json");
      if (!fs.existsSync(af)) continue;
      storesSeen++;
      arr = JSON.parse(fs.readFileSync(af, "utf-8"));
      if (!Array.isArray(arr)) continue; // present but not a session store
    } catch {
      continue; // one bad session file must not decide the whole answer
    }
    storesParsed++;
    try {
      for (const artifact of arr as unknown[]) {
        // Eligibility governs EVERY precedence step, including vetoing an
        // older scopeless sibling. Draft/stale/demo artifacts do neither.
        if (!object(artifact) || artifact.status !== "approved" ||
          !(PRE_WORK_CEREMONY_TYPES as readonly unknown[]).includes(artifact.type) ||
          !isRecent({ createdAt: typeof artifact.createdAt === "string" ? artifact.createdAt : undefined })) continue;
        const coverage = artifactCoverage(projectRoot, artifact);
        if (scope.targetPath && coverage.paths?.includes(scope.targetPath)) return { reachable: true, hasLiveCeremony: true };
        if (id !== currentSession) continue;
        if (coverage.declared) sameSessionDeclaration = true;
        // #569 — only a RUN-SCOPING artifact (an approved spec or plan) arms the
        // scopeless same-session fallback. A scopeless findings or options card
        // settles one question, not the run: pre-#569 any approved one silenced
        // every guardrail class for the whole session for 8h, which a quiet
        // delegate start (no brief to veto it) made reachable through its first
        // fork card. Such cards still authorize through exact file_map coverage
        // above, and still veto when they declare files.
        else if (SCOPELESS_FALLBACK_TYPES.has(artifact.type as string)) sameSessionFallback = true;
      }
    } catch {
      continue;
    }
  }
  // Every artifacts.json present was unreadable → we cannot tell whether the
  // ceremony happened. SECURITY.md's contract is "missing OR unreadable store →
  // stays silent", so this is the fail-open case, not the ask case.
  if (storesSeen > 0 && storesParsed === 0) {
    // #546 — the same fail-open answer, now noted (no path, no content).
    pushFailure(failures, { cls: "session_store_unreadable", source: "sessions", tag: "corrupt" });
    return { reachable: false, hasLiveCeremony: false };
  }
  return { reachable: true, hasLiveCeremony: sameSessionFallback && !sameSessionDeclaration };
}

/**
 * DEDUP. PreToolUse never learns the human's answer — "allow" and "decline"
 * both come back as silence, and an allowed Edit is followed by more Edits that
 * fire the hook again. Left alone the backstop would re-ask on every write of
 * the arc: the nag failure that killed reasoning cards.
 *
 * So the ask is treated as DELIVERED once per GUARDRAIL_ASK_TTL_MS, keyed:
 *   - per CLASS for `workflows` / `infrastructure` — the message is about the
 *     arc ("this is escalated work"), and the second workflow file says nothing
 *     new;
 *   - per CLASS + FILE for `migrations` / `secrets` (PER_PATH_DEDUP_CLASSES) —
 *     each file there is a separately irreversible act, so a confirmed
 *     `migrations/1_add_index.sql` must not silently license
 *     `migrations/2_drop_users.sql` inside the same window.
 *
 * State rides in .deeppairing/hooks-state.json — the file the hooks already
 * write and the companion UI already reads — under a `guardrailAsks` map beside
 * `fires`: a class maps either to an ISO string (class-level) or to a
 * {path: ISO} object (per-path). Keys include the validated event session and
 * agent when provided; absent/malformed identity never suppresses. Legacy
 * category-only stamps are ignored. Unreadable state → NOT suppressed (ask).
 */
export function guardrailAskSuppressed(
  projectRoot: string,
  category: string,
  matchedPath: string,
  now: number = Date.now(),
  identity: PreflightIdentity = {},
): boolean {
  const key = guardrailScopeKey(category, identity);
  if (!key) return false;
  try {
    const sp = path.join(projectRoot, ".deeppairing", "hooks-state.json");
    const state = JSON.parse(fs.readFileSync(sp, "utf-8"));
    const entry = state?.guardrailAsks?.[key];
    const at = PER_PATH_DEDUP_CLASSES.has(category)
      ? (entry && typeof entry === "object" ? entry[matchedPath] : undefined)
      : entry;
    if (typeof at !== "string") return false;
    // Q1 item 2 — a FUTURE stamp does not suppress (it would suppress forever).
    return withinWindow(Date.parse(at), now, GUARDRAIL_ASK_TTL_MS - 1);
  } catch {
    return false;
  }
}

/** Apply a fired guardrail ask to an in-memory hooks-state object. Split out so
 *  the stamp and the `fires` append are ONE read-modify-write (F11). Prunes
 *  per-path entries older than the window so the map can't grow unbounded. */
function stampGuardrailAsk(state: Record<string, unknown>, match: GuardrailMatch, now: number, identity: PreflightIdentity): void {
  const key = guardrailScopeKey(match.category, identity);
  if (!key) return;
  const asks = (state.guardrailAsks && typeof state.guardrailAsks === "object"
    ? state.guardrailAsks
    : {}) as Record<string, unknown>;
  const iso = new Date(now).toISOString();
  if (PER_PATH_DEDUP_CLASSES.has(match.category)) {
    const prev = asks[key];
    const byPath: Record<string, string> = {};
    if (prev && typeof prev === "object") {
      for (const [p, at] of Object.entries(prev as Record<string, unknown>)) {
        // Q1 item 2 — the prune uses the SAME two-sided test as the suppression
        // check, so a future-dated stamp is dropped instead of living forever.
        const t = typeof at === "string" ? Date.parse(at) : NaN;
        if (withinWindow(t, now, GUARDRAIL_ASK_TTL_MS - 1)) byPath[p] = at as string;
      }
    }
    byPath[match.path] = iso;
    asks[key] = byPath;
  } else {
    asks[key] = iso;
  }
  state.guardrailAsks = asks;
}

/**
 * #342 — the hooks-state lock / read / atomic-write machinery moved to
 * `src/hooks/hook-state.ts` and is re-exported here under its existing names.
 *
 * It used to live in FOUR places: this file, stop-hook-entry.ts, and untyped JS
 * text inside setup-tasks.ts's two template literals. #332 had to repair the
 * bounded-retry loop in all four; #333 shipped a `ReferenceError` because the
 * emitted text called an identifier that only existed in the generator's module
 * scope. One implementation removes the category.
 *
 * These re-exports are deliberate, not vestigial: this module is dynamically
 * imported BY the init-generated `.mjs` under plain `node` (setup-tasks stamps
 * its on-disk URL as CORE_URL), and the emitted preflight hook calls these
 * names. They are also part of the module's tested surface
 * (preflight-hook-core.test.ts, hook-lock-retry.test.ts). esbuild inlines
 * hook-state.ts into `claude-plugin/server/preflight-hook-core.js`, so the
 * bundled copy stays dependency-free.
 */
export {
  acquireHookStateLock,
  releaseHookStateLock,
  readHookState,
  writeHookStateAtomic,
} from "../hooks/hook-state.js";

/**
 * The single hooks-state writer for the preflight lane (F11/F12). Appends the
 * fire to the capped `fires` log AND — when the fire came from the guardrail
 * backstop — stamps the dedup record, in ONE read-modify-write. Both
 * hand-maintained hook copies call this instead of carrying their own
 * recordFire, so the write shape cannot drift between them.
 *
 * The fire reason names the guardrail CLASS ("guardrail:migrations"), not a
 * bare "guardrail" — the companion UI's HookStatus renders these verbatim.
 *
 * Q1 item 5 — it also records `kind`. Pre-Q1 a preflight fire carried neither
 * `exitCode` nor any other outcome marker, while the Stop/checkpoint hooks write
 * `exitCode`; HookStatus keys on `exitCode === 2`, so EVERY guardrail ask and
 * every rejected-approach block rendered as a green "pass" — the UI said the
 * opposite of what happened. Default fires write `ask`; explicit strict-stop
 * fires write `deny` plus their mode, never an ask or a pass. The contract
 * with the UI side is optional for backward compatibility,
 * so a record written by an older build, or by the Stop/checkpoint hooks (which
 * deliberately keep writing `exitCode` instead: a stderr nag that exits 0 is
 * honestly neither), keeps rendering exactly as it does today. There is no
 * `kind` declaration in this file to point at; the field is written here and
 * typed where the fire log is read. Strict stops never stamp an ask receipt.
 */
export function recordHookFire(
  projectRoot: string,
  decision: HookDecision,
  now: number = Date.now(),
  mode: PreflightMode = "ask",
  /** #544 — the hook event's `session_id` (optional; older callers omit it). */
  claudeSessionId?: unknown,
  /** #553 — the hook event's subagent identity (optional; older callers omit it). */
  agent?: { agent_id?: unknown; agent_type?: unknown },
): void {
  // appendHookFire owns the mkdir, the lock, the capped append and the atomic
  // write, and never throws. The guardrail dedup stamp rides in the SAME
  // read-modify-write via `mutate` — a second lock/RMW pair would reintroduce
  // exactly the lost-update the lock exists to prevent.
  // #544 — the gate record rides the SAME append (no network from the hook):
  // the daemon's hooks-state watcher turns it into a gate-log entry + toast.
  // #866 — a negated stance match is recorded as the ask it was.
  if (decision.askOnly) mode = "ask";
  const gate = hookGateRecord(decision, mode);
  const session = typeof claudeSessionId === "string" ? claudeSessionId.replace(/[^a-zA-Z0-9-]/g, "").slice(0, 64) : "";
  if (gate && session) gate.session = session;
  if (gate) Object.assign(gate, hookAgentFields(agent));
  appendHookFire(
    hookStatePath(projectRoot),
    {
      at: new Date(now).toISOString(),
      hook: "preflight",
      kind: mode === "strict-stop" ? "deny" : "ask",
      ...(mode === "strict-stop" ? { mode } : {}),
      reason: decision.guardrail ? `guardrail:${decision.guardrail.category}` : decision.source || "blocked",
      ...(gate ? { id: `hf_${now.toString(36)}_${Math.random().toString(36).slice(2, 10)}`, gate } : {}),
    },
    (state) => {
      // #470 slice 4 — the deeppairing-state class never dedups, so it never stamps.
      if (mode === "ask" && decision.guardrail && decision.guardrail.category !== DEEPPAIRING_STATE_CATEGORY) {
        stampGuardrailAsk(state, decision.guardrail, now, { sessionId: claudeSessionId, agentId: agent?.agent_id });
      }
    },
  );
}

/**
 * The human-facing ask text (F4, restructured in Q1 item 6).
 *
 * The rejected-approach lane got stripArtifactClause (#169) and toHookReason
 * (F6) precisely because a message written FOR THE AGENT reads wrong in a
 * permission prompt. This lane was written for the prompt from the start, but
 * round-12 found it DOUBLE-ADDRESSED: it opened with a screaming machine token,
 * embedded a parenthetical "(Agent: ...)" mid-paragraph inside the human's
 * dialog, and said "your pair" in a sentence the pair was also reading.
 *
 * The string still has to serve both readers — Claude Code feeds
 * permissionDecisionReason back to the model when the human declines, so the
 * agent instruction must stay. So it is SEQUENCED rather than deleted: the
 * human's decision comes first, in plain prose, and the machine-greppable token
 * plus the agent instruction ride together on a final bracketed line, visually
 * subordinate but still `grep GUARDRAIL_ESCALATION`-able (mirroring
 * REJECTED_APPROACH_BLOCKED on the other lane).
 *
 * The "what would make this stop" clause is kept — dogfood singled it out as
 * the reason the ask doesn't feel like a nag.
 */
export function guardrailReason(match: GuardrailMatch): string {
  return (
    `Allow this edit to ${match.path}? ` +
    `It's a guardrail path (${match.category} — ${match.note}), and no findings, options, spec, or plan ` +
    `has recent approval covering this file. Decline to have it presented for review first — ` +
    `approved exact file coverage (or approved scopeless pre-work in this session) is what makes this prompt stop.\n` +
    `[GUARDRAIL_ESCALATION — agent: this is ESCALATED work. On a decline, present findings/options/a spec ` +
    `or plan before landing it.]`
  );
}

/**
 * The guardrail backstop, end to end. Returns the ask decision or null.
 *
 * PURE (F11): it decides, it does not write. The caller stamps the dedup record
 * via recordHookFire, folded into the same write as the fire log.
 *
 * Every step is individually try/caught and the whole thing is wrapped — any
 * fault yields null (pass).
 */
export function evaluateGuardrailBackstop(args: {
  toolInput: unknown;
  projectRoot: string;
  now?: number;
  env?: Record<string, string | undefined>;
  mode?: PreflightMode;
  failures?: PreflightFailureSink;
} & PreflightIdentity): HookDecision | null {
  const { projectRoot } = args;
  const now = args.now ?? Date.now();
  try {
    if (guardrailBackstopDisabled(args.env ?? process.env)) return null; // F7 — opt-out
    const input = args.toolInput as { file_path?: unknown; filePath?: unknown } | null;
    const fp = input?.file_path ?? input?.filePath;
    if (typeof fp !== "string" || !fp) return null;
    const match = matchGuardrailPath(projectRoot, [fp]);
    if (!match) return null; // (c) non-guardrail edit → pass, zero behaviour change
    // F10 — the cheap check first: one small JSON read beats scanning every
    // session dir, and inside a confirmed arc this is the common path.
    if (args.mode !== "strict-stop" && guardrailAskSuppressed(projectRoot, match.category, match.path, now, args)) return null;
    const ceremony = readSessionCeremony(projectRoot, now, args.failures, { sessionId: args.sessionId, agentId: args.agentId, targetPath: match.path });
    if (!ceremony.reachable) return null; // (d) store unreachable → FAIL OPEN
    if (ceremony.hasLiveCeremony) return null; // (b) the escalated arc is in flight → pass silently
    const reason = args.mode === "strict-stop"
      ? `Edit to ${strictExcerpt(match.path, 200)} stopped before execution (strict-stop mode). ` +
        `It's a guardrail path (${match.category} — ${strictExcerpt(match.note, 160)}), and no findings, options, spec, or plan ` +
        `has recent approval covering this file. Cancel or revise the proposal, or present the required pre-work for review before continuing. ` +
        `[GUARDRAIL_ESCALATION]`
      : guardrailReason(match);
    return { fire: true, reason, source: "guardrail", guardrail: match }; // (a)
  } catch (err) {
    pushFailure(args.failures, noteFailure("evaluate", "backstop", err));
    return null; // FAIL OPEN
  }
}

/** #470 slice 4 — the human-facing ask for a deepPairing state file. Written
 *  for the prompt first, with the agent instruction on a bracketed last line
 *  (the same sequencing as guardrailReason). */
export function deeppairingStateReason(match: StateMatch, mode: PreflightMode = "ask"): string {
  const what =
    match.kind === "preferences"
      ? "It's where your stances live: an edit here can quietly retire one."
      : match.kind === "team"
        ? "It holds your team's committed rules: an edit here changes them for everyone."
        : match.kind === "hooks"
          ? "It's one of the hook scripts that make these prompts: an edit here can switch a prompt off."
          : match.kind === "worktree-link"
            ? "It's this git worktree's link to its main checkout, which decides whose stances apply here: an edit can point the worktree at an empty ledger."
            : "It's a Claude Code settings file that registers deepPairing's hooks: an edit here can remove these prompts.";
  const whose = match.kind === "claude-settings" || match.kind === "worktree-link" ? "It guards deepPairing's prompts." : "It's deepPairing's own state.";
  if (mode === "strict-stop") {
    return `Edit to ${strictExcerpt(match.path, 200)} stopped before execution (strict-stop mode). ${whose} ${what} ` +
      `Cancel or revise the proposal. An authorized human must make any intended state, rule, hook, settings or worktree-link change themselves. ` +
      `[DEEPPAIRING_STATE]`;
  }
  return (
    `Allow this edit to ${match.path}? ${whose} ${what} ` +
    `deepPairing always asks about this file, whatever else is going on.\n` +
    `[DEEPPAIRING_STATE — agent: don't edit deepPairing's state files to change a stance, rule or hook. ` +
    `On a decline, ask your pair to make the change themselves.]`
  );
}

/** #470 slice 4 — the `deeppairing-state` guardrail class. Always asks: no
 *  ceremony skip, no dedup, and the backstop opt-out doesn't reach it. Pure;
 *  any fault is "no decision" (the other gates still run). */
export function evaluateDeeppairingState(args: { toolInput: unknown; projectRoot: string; mode?: PreflightMode; failures?: PreflightFailureSink }): HookDecision | null {
  try {
    const match = matchDeeppairingStatePath(args.projectRoot, toolInputTargetPath(args.toolInput));
    if (!match) return null;
    return {
      fire: true,
      reason: deeppairingStateReason(match, args.mode),
      source: "guardrail",
      guardrail: {
        category: DEEPPAIRING_STATE_CATEGORY,
        path: match.path,
        rationale: "deepPairing's own state: your stances, team rules, hook scripts and the settings that register them.",
        note: "deepPairing's own state",
      },
    };
  } catch (err) {
    pushFailure(args.failures, noteFailure("evaluate", "state", err));
    return null;
  }
}

/**
 * #557 — the hook's view of runPreflightGuarded (preflight-validator.ts, shared
 * with the MCP-side gate): a non-string concept is ignored (or, for the
 * `{ name }` option shape, coerced) so the entry still matches on what it has;
 * an entry the matcher still throws on is dropped; every other stance enforces.
 * A fully valid ledger takes the original single call, unchanged.
 *
 * Either outcome is recorded by INDEX and class only (ledger_entry_invalid,
 * detail `preferences:skipped` when anything was dropped, else
 * `preferences:concept`), through #546's preflightFailures; no content.
 */
export function runPreflightSkippingBadEntries(args: {
  toolName: string;
  proposalStrings: string[];
  proposalPaths: string[];
  entries: Array<{ entry: RejectedApproach; index: number }>;
  teamPreferences: TeamPreference[];
  failures?: PreflightFailureSink;
}): ReturnType<typeof runPreflight> {
  const { result, coerced, skipped } = runPreflightGuarded(
    {
      toolName: args.toolName,
      proposalStrings: args.proposalStrings,
      proposalPaths: args.proposalPaths,
      rejectedApproaches: args.entries.map((e) => e.entry),
      teamPreferences: args.teamPreferences,
      rawEditText: true,
      projectRelativePaths: true,
    },
    (i) => args.entries[i]!.index,
  );
  const indices = [...new Set([...coerced, ...skipped])].sort((a, b) => a - b);
  if (indices.length > 0) {
    pushFailure(args.failures, { cls: "ledger_entry_invalid", source: "preferences", tag: skipped.length > 0 ? "skipped" : "concept", indices });
  }
  return result;
}

/** Evaluate a PreToolUse Edit/Write/MultiEdit against the project's rejected
 *  approaches + team prefs, then (P1) against the guardrail backstop. Returns
 *  `fire` + the reason to surface, or {fire:false}.
 *
 *  ORDER: the rejected-approach/team gate runs FIRST and its message is
 *  returned verbatim when it fires — it is the older, harder signal ("you are
 *  re-attempting something your pair refused"), and its wording is pinned by
 *  tests. The guardrail backstop is the fallback for the case that gate has
 *  nothing to say about. */
export function evaluatePreflightHook(args: {
  toolName: string;
  toolInput: unknown;
  projectRoot: string;
  now?: number;
  env?: Record<string, string | undefined>;
  mode?: PreflightMode;
  /** #546 — optional collector for faults that fail open. Never changes the decision. */
  failures?: PreflightFailureSink;
} & PreflightIdentity): HookDecision {
  const decision = evaluateHookGates(args);
  if (!decision.fire) return decision;
  // #544 — name the tool and its target on every firing, for the companion.
  const target = decision.guardrail?.path ?? displayTarget(args.projectRoot, toolInputTargetPath(args.toolInput));
  return { ...decision, toolName: args.toolName, ...(target ? { target } : {}) };
}

/** Project-relative when the target sits inside the project, else as written. */
function displayTarget(projectRoot: string, target: unknown): string | undefined {
  if (typeof target !== "string" || !target) return undefined;
  try {
    if (!path.isAbsolute(target)) return target;
    const rel = path.relative(projectRoot, target);
    return rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : target;
  } catch {
    return target;
  }
}

function evaluateHookGates(args: {
  toolName: string;
  toolInput: unknown;
  projectRoot: string;
  now?: number;
  env?: Record<string, string | undefined>;
  mode?: PreflightMode;
  failures?: PreflightFailureSink;
} & PreflightIdentity): HookDecision {
  const { toolName, toolInput, projectRoot, failures } = args;
  // #470 slice 4 — decided first and independently of everything below, so
  // no ceremony, dedup window or opt-out can silence it. One prompt per call:
  // when the rejected-approach gate also fires, its message leads (pinned
  // verbatim) and the state note is appended to the SAME ask.
  const state = evaluateDeeppairingState({ toolInput, projectRoot, mode: args.mode, failures });
  // NotebookEdit is matched only for this class; the other gates are unchanged.
  if (toolName === "NotebookEdit") return state ?? { fire: false };
  const { strings, paths } = buildProposals(toolName, toolInput);
  // A pure deletion has no proposal strings but can still cross a fence.
  if (strings.length === 0) return state ?? evaluateSkeletonScope({ toolName, toolInput, projectRoot, now: args.now, mode: args.mode, failures, sessionId: args.sessionId, agentId: args.agentId }) ?? { fire: false };

  const result = runPreflightSkippingBadEntries({
    toolName,
    proposalStrings: strings,
    proposalPaths: paths.flatMap((p) => teamScopePaths(projectRoot, p)),
    entries: readRejectedApproachEntries(projectRoot, failures),
    teamPreferences: readTeamPreferences(projectRoot, failures),
    failures,
  });
  if (result.blocked) {
    // #169 + F6 — hook-facing reason: drop the agent-only "artifact was NOT
    // created" tail AND reword "refused" → "paused for your review" (the gate
    // asks the human, it doesn't hard-refuse). The REJECTED_APPROACH_BLOCKED
    // prefix + the rationale/concept/reason are preserved.
    const reason = args.mode === "strict-stop"
      ? strictRejectionReason(result.block)
      : toHookReason(result.block.message);
    const stance = stanceOf(result.block);
    return state
      ? { ...state, reason: `${reason}\n\n${state.reason}`, source: result.block.source, ...(stance ? { stance } : {}) }
      : { fire: true, reason, source: result.block.source, ...(stance ? { stance } : {}) };
  }
  // #866 — a stance matched only in a removing/replacing context. Alone it is
  // an ask in every mode, with Allow/Deny wording. When another gate also fires,
  // THAT gate governs: its decision and its reason come first (a strict stop
  // has no Allow control, and the 1,800-char strict cap must cut the caution,
  // never the governing reason), and the caution rides after it as a neutral
  // note with no Allow wording.
  if (result.caution) {
    const c = result.caution;
    const stance: HookStanceMatch = {
      concept: c.match.concept ?? c.match.description,
      description: c.match.description,
      ...(c.match.reason ? { reason: c.match.reason } : {}),
      via: c.match.via,
    };
    const rest = state ?? evaluateRemainingGates(args);
    if (rest.fire) return { ...rest, reason: rest.reason ? `${rest.reason}\n\n${c.note}` : c.note };
    return { fire: true, reason: c.message, source: "session", stance, askOnly: true };
  }
  if (state) return state;
  return evaluateRemainingGates(args);
}

/** The gates after the stance gate: the skeleton fence, then the guardrail
 *  backstop. */
function evaluateRemainingGates(args: {
  toolName: string;
  toolInput: unknown;
  projectRoot: string;
  now?: number;
  env?: Record<string, string | undefined>;
  mode?: PreflightMode;
  failures?: PreflightFailureSink;
} & PreflightIdentity): HookDecision {
  const { toolName, toolInput, projectRoot, failures } = args;
  // Skeleton plans — after the stance gate (its pinned wording leads) and
  // before the backstop: an approved skeleton plan IS live ceremony, so the
  // fence is the more specific thing to say.
  const skeleton = evaluateSkeletonScope({ toolName, toolInput, projectRoot, now: args.now, mode: args.mode, failures, sessionId: args.sessionId, agentId: args.agentId });
  if (skeleton) {
    // #606 review L2 — one prompt per call: a fence fire on a guardrail path
    // still says it's a guardrail path (the backstop's reason rides along; the
    // fence stays the logged class, so no backstop dedup is stamped).
    const backstop = evaluateGuardrailBackstop({ toolInput, projectRoot, now: args.now, env: args.env, mode: args.mode, failures, sessionId: args.sessionId, agentId: args.agentId });
    return backstop?.fire && backstop.reason ? { ...skeleton, reason: `${skeleton.reason}\n\n${backstop.reason}` } : skeleton;
  }
  return evaluateGuardrailBackstop({ toolInput, projectRoot, now: args.now, env: args.env, mode: args.mode, failures, sessionId: args.sessionId, agentId: args.agentId }) ?? { fire: false };
}

/** Skeleton plans — the fence gate as a HookDecision. Pure apart from reading
 *  the scope file and the target file; any fault is "no decision". */
export function evaluateSkeletonScope(args: {
  toolName: string;
  toolInput: unknown;
  projectRoot: string;
  now?: number;
  mode?: PreflightMode;
  failures?: PreflightFailureSink;
} & PreflightIdentity): HookDecision | null {
  try {
    const scopes = readSkeletonScopes(args.projectRoot, args.now);
    if (scopes.length === 0) return null;
    const target = toolInputTargetPath(args.toolInput);
    if (typeof target !== "string" || !target) return null;
    // #606 review — a plan's fence governs only its OWN session's edits. The
    // hook derives the session id exactly as the server did (same canonical
    // root); an event with no usable id derives the fallback id, so it matches
    // only a fallback-mode server's plan and never fences another session.
    const sessionId = deriveSessionId(args.projectRoot, usableSessionId(args.sessionId)).sessionId;
    // M5 — a fence is live only while its plan is approved in the store.
    // Parity PR 4 (#610 M1) — a reshape awaiting approval PAUSES fills: any
    // edit to its declared files asks, whatever the fences say.
    const { fenced, paused } = resolveSkeletonScopes(args.projectRoot, scopes);
    const hold = evaluatePausedEdit({
      toolName: args.toolName,
      toolInput: args.toolInput,
      paused,
      sessionId,
      projectRoot: args.projectRoot,
      strict: args.mode === "strict-stop",
    });
    if (hold) return { fire: true, reason: hold.reason, source: "skeleton", skeleton: { skelIds: [], paused: true } };
    const scope = selectSkeletonScope(fenced, { sessionId, targetAbs: path.resolve(args.projectRoot, target) });
    const violation = evaluateSkeletonEdit({
      toolName: args.toolName,
      toolInput: args.toolInput,
      projectRoot: args.projectRoot,
      scope,
      strict: args.mode === "strict-stop",
      readFile: (abs) => {
        try {
          return fs.readFileSync(abs, "utf-8");
        } catch {
          return null;
        }
      },
    });
    if (!violation) return null;
    return { fire: true, reason: violation.reason, source: "skeleton", skeleton: { skelIds: violation.skelIds } };
  } catch (err) {
    pushFailure(args.failures, noteFailure("evaluate", "skeleton", err));
    return null;
  }
}

/** #544 — the structured match, read from the block's broadcast payload (the
 *  same fields the present_* gate puts on its companion event). */
function stanceOf(block: PreflightBlock): HookStanceMatch | undefined {
  const m = block.broadcastEvent.match as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
  const concept = str(m.concept) ?? str(m.description);
  if (!concept) return undefined;
  return {
    concept,
    ...(str(m.description) ? { description: str(m.description) } : {}),
    ...(str(m.reason) ? { reason: str(m.reason) } : {}),
    ...(str(m.via) ? { via: str(m.via) } : {}),
    ...(str(m.addedBy) ? { addedBy: str(m.addedBy) } : {}),
  };
}

function gateText(value: unknown, limit: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = sanitizeStrictReason(value);
  if (!text) return undefined;
  return text.length > limit ? text.slice(0, limit - 1).replace(/[\ud800-\udbff]$/, "") + "…" : text;
}

/** #553 — the subagent identity off a hook event: an opaque id (same charset
 *  as a session id) and the agent type's name, bounded and control-stripped.
 *  Empty for a main-agent call. Never throws. */
export function hookAgentFields(agent: { agent_id?: unknown; agent_type?: unknown } | undefined): Pick<HookGateRecord, "agentId" | "agentType"> {
  try {
    if (!agent || typeof agent !== "object") return {};
    const out: Pick<HookGateRecord, "agentId" | "agentType"> = {};
    const id = typeof agent.agent_id === "string" ? agent.agent_id.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64) : "";
    const type = gateText(agent.agent_type, 80);
    if (id) out.agentId = id;
    if (type) out.agentType = type;
    return out;
  } catch {
    return {};
  }
}

/** #544 — the companion record for one firing, or undefined when the decision
 *  names nothing a human could read (never throws). */
export function hookGateRecord(decision: HookDecision, mode: PreflightMode = "ask"): HookGateRecord | undefined {
  try {
    if (!decision.fire) return undefined;
    if (decision.askOnly) mode = "ask"; // #866
    const stance = decision.stance;
    // Skeleton plans — a fence fire reads as its own guardrail class in the gate log.
    const g = decision.guardrail ?? (decision.skeleton
      ? decision.skeleton.paused
        ? { category: "skeleton-paused", path: decision.target ?? "", note: "Skeleton change awaiting approval", rationale: "A reshaped skeleton awaits your re-review: fills are paused for its files." }
        : { category: "skeleton-scope", path: decision.target ?? "", note: `Skeleton fence ${decision.skeleton.skelIds.map((i) => `SKEL[${i}]`).join(", ")}`, rationale: "Filling an approved skeleton: edits stay inside the in-progress step's fence." }
      : undefined);
    const concept = gateText(stance?.concept ?? g?.note, 200);
    if (!concept) return undefined;
    const source = stance ? (decision.source === "team" ? "team" : "session") : "guardrail";
    const out: HookGateRecord = { decision: mode === "strict-stop" ? "deny" : "ask", source, concept };
    const description = gateText(stance?.description, 200);
    const reason = gateText(stance ? stance.reason : g?.rationale, 500);
    const via = gateText(stance?.via, 20);
    const addedBy = gateText(stance?.addedBy, 80);
    const category = gateText(g?.category, 60);
    const tool = gateText(decision.toolName, 40);
    const target = gateText(decision.target, 400);
    if (description && description !== concept) out.description = description;
    if (reason) out.reason = reason;
    if (via) out.via = via;
    if (addedBy) out.addedBy = addedBy;
    if (category) out.guardrail = category;
    if (tool) out.tool = tool;
    if (target) out.target = target;
    return out;
  } catch {
    return undefined;
  }
}
