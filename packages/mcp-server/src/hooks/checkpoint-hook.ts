/**
 * #342 — THE PostToolUse checkpoint hook.
 *
 * Fires after every Write/Edit/MultiEdit. An edit no fresh receipt covers gets
 * a non-blocking reminder (#784) to include it in the next present_changeset
 * (or a present_code_change for a standalone single-file fix). The per-edit
 * "present BEFORE every edit" rule is retired (#771).
 *
 * #335 — coverage is a one-shot, file-scoped AND session-scoped RECEIPT rather
 * than a global "something was presented in the last minute" timestamp, so
 * presenting file A can no longer suppress the reminder for an unrelated edit
 * to file B. `file-store.ts` mints one receipt per presented file; this hook
 * atomically claims it (rename-then-read), so two concurrent hooks cannot both
 * consume one receipt and a newer presentation cannot be unlinked here.
 *
 * #342 — this used to be untyped JS text inside setup-tasks.ts's
 * CHECKPOINT_HOOK_SCRIPT, which retyped the lock/state machine and re-derived
 * the session id with an expression that mirrored `deriveSessionId` by hand.
 * Both are now imports, so the receipt READER and the receipt WRITER call the
 * same function.
 *
 * #788 — one reminder per file until a review covers it. A reminder is an
 * exclusively created record, under the hook's own lineage identity, named by
 * the presentation stamps it saw across EVERY lineage candidate; concurrent
 * hooks that saw the same set race on O_EXCL and only one reminds. A
 * presentation in any candidate session (the event's own or the inherited
 * parent's) changes a stamp, so the next unreviewed edit reminds again whether
 * or not the receipt was ever claimed. Claiming any receipt also resets the
 * lineage's reminders, which covers a presentation whose stamp the store could
 * not write. Unreadable or unwritable reminder state means remind.
 *
 * Non-blocking throughout: every path exits 0. A stdout message + exit 2 showed
 * Claude only an empty-stderr "blocking error" with no reason.
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { checkpointReceiptPath, presentationStampPath, reminderDir } from "./checkpoint-stamps.js";
import { deriveSessionId } from "../session-id.js";
import { canonicalizeWorktreePath } from "../git-worktree.js";
import { appendHookFire, hookErrorMessage, hookStatePath, resolveHookProjectRoot } from "./hook-state.js";

const HOOK_NAME = "checkpoint";
const EDIT_TOOLS = ["Write", "Edit", "MultiEdit"];
/** Legacy receipts without a store-owned expiry keep their original lifetime. */
const RECEIPT_TTL_MS = 60 * 1000;

// V2.1 — skip-list for files that are unambiguously NOT worth a per-edit
// checkpoint. Scope is deliberately narrow: only generated/vendored paths and
// auto-generated lockfiles. Config / policy files (.gitignore, package.json,
// .npmrc, .prettierrc) DO get nagged — those represent real decisions a paired
// human should react to.
const SKIP_BASENAMES = new Set([
  // Lockfiles only — manifest files (package.json, Cargo.toml, etc.) are
  // policy and should still nag.
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lockb",
  "uv.lock",
  "poetry.lock",
  "Cargo.lock",
  "Gemfile.lock",
  "go.sum",
  "composer.lock",
]);
const SKIP_PATH_PREFIXES = [
  // Generated / vendored output — not human-authored source.
  "dist/",
  "build/",
  "node_modules/",
  ".deeppairing/",
  ".next/",
  ".turbo/",
  ".cache/",
  "coverage/",
  ".nyc_output/",
  // IDE-local config — workspace settings, not project decisions.
  ".vscode/",
  ".idea/",
];

export function isTrivialFile(filePath: string): boolean {
  if (!filePath || filePath === "(unknown)") return false;
  const norm = filePath.replace(/\\/g, "/");
  const base = norm.split("/").pop() || "";
  if (SKIP_BASENAMES.has(base)) return true;
  // Match prefixes either at the start of the path or after the project root.
  for (const prefix of SKIP_PATH_PREFIXES) {
    if (norm.includes("/" + prefix) || norm.startsWith(prefix)) return true;
  }
  return false;
}

// #784 — the current protocol batches: progress during a feature, one
// present_changeset at its boundary, present_code_change only for a standalone
// single-file fix. The reminder says that instead of the retired per-edit rule.
const NAG =
  "deepPairing: {TOOL} on {FILE} isn't in a review yet. Include it in the next " +
  "present_changeset at the feature boundary (or present_code_change if this is a " +
  "standalone single-file fix) so your pair can see and comment on it. Keep " +
  "batching; this reminder is not a cue to switch to per-edit present_code_change. " +
  "(One reminder per file until a review covers it; lockfiles and generated paths " +
  "are auto-skipped.)\n";

type CheckpointEvent = {
  cwd?: unknown;
  session_id?: unknown;
  tool_name?: unknown;
  toolName?: unknown;
  tool_input?: { file_path?: unknown; filePath?: unknown };
  input?: { file_path?: unknown };
};

/**
 * #335 — claim the receipt for `absolutePath` in `sessionId`, consuming it.
 *
 * Rename-then-read is the atomic test-and-set: whichever hook wins the rename
 * owns the receipt, and the loser sees ENOENT. The claim file is always
 * removed, so a rejected receipt (expired, future-dated, corrupt, mismatched)
 * is consumed rather than left to authorize a later edit.
 */
function claimReceipt(dpDir: string, sessionId: string, absolutePath: string, now: number): "covered" | "rejected" {
  const markerPath = checkpointReceiptPath(dpDir, sessionId, absolutePath);
  const claimPath = markerPath + ".claim." + process.pid + "." + crypto.randomBytes(8).toString("hex");
  // Throws (ENOENT) when there is nothing to claim: the caller tries the next
  // candidate. Past this line the receipt is OURS, valid or not.
  fs.renameSync(markerPath, claimPath);
  try {
    return receiptIsValid(fs.readFileSync(claimPath, "utf8"), sessionId, absolutePath, now) ? "covered" : "rejected";
  } catch {
    return "rejected"; // claimed but unreadable/corrupt: consumed, not coverage
  } finally {
    try {
      fs.unlinkSync(claimPath);
    } catch {
      /* best-effort */
    }
  }
}

function receiptIsValid(raw: string, sessionId: string, absolutePath: string, now: number): boolean {
  const m: unknown = JSON.parse(raw);
  if (!m || typeof m !== "object") return false;
  const r = m as { version?: unknown; sessionId?: unknown; filePath?: unknown; artifactId?: unknown; at?: unknown; expiresAt?: unknown };
  const at = typeof r.at === "string" ? Date.parse(r.at) : NaN;
  // #359 (0867f45d): the store owns expiry, including longer changeset arcs.
  const expiresAt = r.expiresAt === undefined ? at + RECEIPT_TTL_MS
    : typeof r.expiresAt === "string" ? Date.parse(r.expiresAt) : NaN;
  return (
    r.version === 1 &&
    r.sessionId === sessionId &&
    r.filePath === absolutePath &&
    typeof r.artifactId === "string" &&
    r.artifactId.length > 0 &&
    Number.isFinite(at) &&
    Number.isFinite(expiresAt) &&
    expiresAt >= at &&
    now >= at && // a future-dated receipt is a clock fault, not coverage
    now <= expiresAt
  );
}

function errnoCode(err: unknown): string | undefined {
  if (typeof err === "object" && err !== null && "code" in err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === "string") return code;
  }
  return undefined;
}

/** sessionId -> "artifactId@at" of that session's latest presentation, or null. */
type SeenPresentations = Record<string, string | null>;

/**
 * #788 — the latest presentation of `absolutePath` in each lineage candidate.
 * Only the candidates' own paths are read; no other session is scanned. A
 * missing stamp (ENOENT/ENOTDIR) is "never presented"; any other failure throws so the caller
 * reminds rather than trusting state it cannot read.
 */
function readPresentations(dpDir: string, candidateIds: string[], absolutePath: string): SeenPresentations {
  const seen: SeenPresentations = {};
  for (const sessionId of candidateIds) {
    let raw: string;
    try {
      raw = fs.readFileSync(presentationStampPath(dpDir, sessionId, absolutePath), "utf8");
    } catch (err) {
      // A missing stamp, or a stamp dir that isn't a directory (so no stamp can
      // exist under it), reads as "never presented". Anything else throws.
      const code = errnoCode(err);
      if (code !== "ENOENT" && code !== "ENOTDIR") throw err;
      seen[sessionId] = null;
      continue;
    }
    const s = JSON.parse(raw) as { version?: unknown; filePath?: unknown; artifactId?: unknown; at?: unknown } | null;
    if (!s || typeof s !== "object" || s.version !== 1 || s.filePath !== absolutePath ||
        typeof s.artifactId !== "string" || !s.artifactId || typeof s.at !== "string") {
      throw new Error("malformed presentation stamp for " + sessionId);
    }
    seen[sessionId] = s.artifactId + "@" + s.at;
  }
  return seen;
}

/**
 * #788 — claim the right to remind about this file for exactly this set of
 * presentations. The record's NAME is a fingerprint of the candidate ids and
 * their presentation tokens, and it is created with O_EXCL (`wx`): of any
 * number of concurrent hooks that saw the same set, exactly one creates it and
 * reminds; the rest get EEXIST and stay quiet. Comparing presentation identity
 * rather than timestamps keeps the hook's clock and the daemon's apart.
 *
 * Returns true when this hook owns the reminder. Any error other than EEXIST
 * (unwritable dir, ENOTDIR, ...) throws, and the caller reminds.
 */
function claimReminder(dir: string, candidateIds: string[], seen: SeenPresentations, absolutePath: string, now: number): boolean {
  const fingerprint = crypto.createHash("sha256")
    .update(JSON.stringify(candidateIds.map(id => [id, seen[id] ?? null]))).digest("hex");
  const own = fingerprint + ".json";
  fs.mkdirSync(dir, { recursive: true });
  try {
    fs.writeFileSync(path.join(dir, own), JSON.stringify({ version: 1, filePath: absolutePath,
      remindedAt: new Date(now).toISOString(), presentations: seen }), { flag: "wx" });
  } catch (err) {
    if (errnoCode(err) === "EEXIST") return false;
    throw err;
  }
  // Superseded records (older presentation sets) can never match again; prune
  // them. Only other names are removed, so this cannot delete a concurrent
  // winner for the same set. A racing hook with a different set may prune
  // ours, which costs at most one extra reminder, never a missed one.
  clearReminders(dir, own);
  return true;
}

/** Best-effort removal of reminder records in `dir`, except `keep`. */
function clearReminders(dir: string, keep?: string): void {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch (err) {
    if (errnoCode(err) === "ENOENT") return;
    throw err;
  }
  for (const name of names) {
    if (name === keep) continue;
    try {
      fs.unlinkSync(path.join(dir, name));
    } catch (err) {
      if (errnoCode(err) !== "ENOENT") throw err;
    }
  }
}

/** Runs the hook against one PostToolUse payload and exits. Never throws. */
export function runCheckpointHook(stdin: string, now: number = Date.now()): never {
  // Resolved from the environment first so the catch below can still record a
  // fire when the payload itself is unparseable; re-resolved with the event's
  // own cwd once we have one.
  let statePath = hookStatePath(resolveHookProjectRoot());
  let resolvedCandidateIds: string[] = [];
  function exit(code: number, reason: string): never {
    appendHookFire(statePath, { at: new Date().toISOString(), hook: HOOK_NAME, exitCode: code, reason, resolvedCandidateIds });
    process.exit(code);
  }

  try {
    // Deliberately unguarded: a payload that parses to `null` must reach the
    // catch below and record `error: Cannot read properties of null …`, which
    // is #333's regression contract and strictly more diagnostic than
    // reporting a normal `skip: tool=(unknown)` for a broken event.
    const ev: CheckpointEvent = stdin ? (JSON.parse(stdin) as CheckpointEvent) : {};
    const projectRoot = path.resolve(resolveHookProjectRoot(ev.cwd));
    statePath = hookStatePath(projectRoot);

    const tool = (typeof ev.tool_name === "string" && ev.tool_name) || (typeof ev.toolName === "string" && ev.toolName) || "";
    if (!EDIT_TOOLS.includes(tool)) exit(0, "skip: tool=" + (tool || "(unknown)"));

    const rawFilePath =
      (ev.tool_input && (ev.tool_input.file_path ?? ev.tool_input.filePath)) ?? (ev.input && ev.input.file_path);
    const filePath = typeof rawFilePath === "string" && rawFilePath ? rawFilePath : "(unknown)";

    // V2.1 — trivial files (lockfiles, generated paths) auto-pass.
    if (isTrivialFile(filePath)) exit(0, "skip: trivial file " + filePath);

    const dpDir = path.join(projectRoot, ".deeppairing");
    if (!fs.existsSync(path.join(dpDir, "sessions"))) exit(0, "skip: no sessions dir");

    // #359 (0867f45d) compatibility: event identity is first, inherited session
    // lineage second. Resolve only these candidates, never scan other sessions.
    // Keep #342's canonical derivation import instead of reviving a JS twin.
    const eventHasIdentity = Object.prototype.hasOwnProperty.call(ev, "session_id");
    const malformedEventIdentity = eventHasIdentity && ev.session_id !== "" && typeof ev.session_id !== "string";
    const rawCandidates = [ev.session_id, process.env.CLAUDE_CODE_SESSION_ID];
    const anyNonemptyIdentity = rawCandidates.some(value => typeof value === "string" && value.length > 0);
    for (const raw of rawCandidates) {
      if (typeof raw !== "string" || !raw) continue;
      const derived = deriveSessionId(projectRoot, raw);
      // An identity sanitized to empty must not claim the legacy fallback.
      if (derived.mode !== "split") continue;
      if (!resolvedCandidateIds.includes(derived.sessionId)) resolvedCandidateIds.push(derived.sessionId);
    }
    if (resolvedCandidateIds.length === 0 && !anyNonemptyIdentity && !malformedEventIdentity) {
      resolvedCandidateIds = [deriveSessionId(projectRoot, "").sessionId];
    }

    let covered = false;
    let claimed = false;
    // #532 — the receipt key is canonical: an edit inside a git linked
    // worktree keys on the same repo-relative path in the main checkout,
    // exactly as file-store writes it (the root is the main checkout).
    const absolutePath = filePath !== "(unknown)" && filePath.trim()
      ? canonicalizeWorktreePath(path.resolve(projectRoot, filePath)).path : null;
    if (absolutePath) {
      for (const sessionId of resolvedCandidateIds) {
        try {
          const outcome = claimReceipt(dpDir, sessionId, absolutePath, now);
          claimed = true;
          covered = outcome === "covered";
        } catch {
          /* no receipt here: try the next known lineage candidate */
        }
        if (covered) break; // Consume only the first valid receipt.
      }
    }

    // #788 — the reminder belongs to this hook's own identity (the first
    // candidate), but what it saw spans every candidate, so a presentation in
    // the inherited parent session resets a reminder the child recorded.
    const ownerId = resolvedCandidateIds[0];
    const dir = absolutePath && ownerId ? reminderDir(dpDir, ownerId, absolutePath) : null;
    let note = "";
    // Claiming ANY receipt (valid, expired or corrupt) proves a presentation
    // happened, independent of the presentation stamp, which the store may
    // have failed to write. So a claim resets this lineage's reminders, and an
    // uncovered claim always reminds.
    if (claimed && dir) {
      try {
        clearReminders(dir);
      } catch (err) {
        note = " (reminder reset failed: " + hookErrorMessage(err) + ")";
      }
    }

    if (!covered) {
      // No candidate (malformed identity) or no file: nothing to key, remind.
      let quiet = false;
      if (dir) {
        try {
          const seen = readPresentations(dpDir, resolvedCandidateIds, absolutePath!);
          quiet = !claimReminder(dir, resolvedCandidateIds, seen, absolutePath!, now) && !claimed;
        } catch (err) {
          quiet = false; // fail loud: state we cannot read or write never silences
          note = " (reminder state unavailable: " + hookErrorMessage(err) + ")";
        }
      }
      if (quiet) exit(0, "quiet: already reminded about " + filePath);
      process.stderr.write(NAG.replace("{TOOL}", tool).replace("{FILE}", filePath));
      exit(0, "nag: " + tool + " on " + filePath + note);
    }
    exit(0, "pass: fresh checkpoint covers " + filePath + note);
  } catch (err) {
    // Never block the agent on a hook bug. Exit 0 on any unexpected error.
    exit(0, "error: " + hookErrorMessage(err));
  }
}
