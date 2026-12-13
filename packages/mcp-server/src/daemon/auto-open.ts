import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeJsonAtomic } from "../store/atomic-write.js";
import { withFileLock } from "../store/file-lock.js";
import { randomBytes } from "node:crypto";

/**
 * #152 — should the daemon auto-open the companion UI in a browser on first
 * start? Interactive product behavior is WANTED (H4); scripted / CI /
 * agent-driven starts are not (a WSL2 field test launched real Chrome and
 * left crashpad orphans behind).
 *
 * Two suppression paths, both env vars:
 *   - `DEEPPAIRING_NO_OPEN=1` (or "true"/"yes") — the #152 opt-out for
 *     scripted starts. Set this in any harness that spawns a daemon.
 *   - `DEEPPAIRING_OPEN_BROWSER=0` (or "false"/"no") — the pre-existing H4
 *     opt-out (CI, VS Code extension mode); kept for back-compat.
 *
 * This is deliberately an ENV VAR and NOT TTY sniffing: the daemon is always
 * spawned detached with `stdio: ["ignore", "ignore", "pipe"]` (see
 * lifecycle.ts spawnDaemon), so `process.stdout.isTTY` is NEVER true — even
 * for a real interactive user. Sniffing would therefore disable the auto-open
 * for everyone; the env var is the only mechanism that can distinguish a
 * scripted start from a product one.
 *
 * These two are HARD opt-outs: nothing (not even `DEEPPAIRING_AUTO_OPEN=always`)
 * re-enables the open while either is set.
 *
 * Pure function over an injected env so it's testable without spawning
 * anything (fakes-not-mocks: pass a plain object).
 */
export function shouldAutoOpenBrowser(env: NodeJS.ProcessEnv): boolean {
  const noOpen = (env.DEEPPAIRING_NO_OPEN ?? "").trim().toLowerCase();
  if (noOpen === "1" || noOpen === "true" || noOpen === "yes") return false;
  const openFlag = env.DEEPPAIRING_OPEN_BROWSER;
  return openFlag !== "0" && openFlag !== "false" && openFlag !== "no";
}

// ---------------------------------------------------------------------------
// #871 — open once, not once per daemon start.
//
// Reopening several agent sessions at once (say 8 after a restart) started 8
// daemons and opened 8 tabs. The modes:
//   - `first`: open only while a project's onboarding is not yet handled, and
//     at most one launch per AUTO_OPEN_COALESCE_MS across ALL projects.
//       * The start that wins the machine-wide CLAIM launches the opener.
//       * A start that loses is coalesced. It waits on the winning claim:
//         when that launch succeeds, the loser's onboarding is handled
//         (suppressed for good), so later restarts don't hand each earlier
//         loser a tab in turn. When that launch FAILS, or never reports, the
//         losers are released and their next start may open.
//       * A launch that fails is not handled either: the project's next start
//         retries, up to MAX_LAUNCH_ATTEMPTS.
//   - `always`: one open per daemon start (the pre-#871 behaviour). Touches
//     no state.
//   - `never`: never open.
// Whatever the mode, a start that doesn't open logs the companion URL, and
// `get_companion_url` / `deeppairing url --open` stay the explicit path.
//
// The setting is the `DEEPPAIRING_AUTO_OPEN` env var: the same mechanism as
// the other daemon knobs (DEEPPAIRING_NO_OPEN, DEEPPAIRING_PREFLIGHT_MODE),
// usually set in a Claude Code settings file's `env` block.
// ---------------------------------------------------------------------------

export type AutoOpenMode = "first" | "always" | "never";

export const AUTO_OPEN_ENV = "DEEPPAIRING_AUTO_OPEN";

/** The mode when DEEPPAIRING_AUTO_OPEN is unset, empty or unrecognised. */
export const DEFAULT_AUTO_OPEN_MODE: AutoOpenMode = "first";

/** Machine-wide coalescing window: at most one launch per window. */
export const AUTO_OPEN_COALESCE_MS = 2 * 60_000;

/** Launch attempts per project before `first` stops retrying a failed open. */
export const MAX_LAUNCH_ATTEMPTS = 3;

/** Parse the setting. Unset/empty → the default; an unknown value → the default, flagged. */
export function resolveAutoOpenMode(raw: string | undefined): { mode: AutoOpenMode; invalid: boolean } {
  const v = (raw ?? "").trim().toLowerCase();
  if (v === "") return { mode: DEFAULT_AUTO_OPEN_MODE, invalid: false };
  if (v === "first" || v === "always" || v === "never") return { mode: v, invalid: false };
  return { mode: DEFAULT_AUTO_OPEN_MODE, invalid: true };
}

/**
 * One project's onboarding record.
 *   - `launching`: this project holds attempt `attemptId`, not yet reported.
 *     A daemon that dies mid-launch leaves it; it counts as a failed attempt.
 *   - `opened`: a launch succeeded. Handled.
 *   - `waiting`: coalesced under another project's claim `waitingOn`, whose
 *     outcome isn't known yet. Not handled.
 *   - `suppressed`: coalesced under a claim whose launch opened (or was handed
 *     to the browser, unconfirmed). Handled — unless that launch later turns
 *     out to have failed (`suppressedBy`), which releases it.
 *   - `released`: coalesced under a claim whose launch failed. Not handled.
 *   - `failed`: this project's own launch failed. Retried, bounded.
 */
export interface AutoOpenProjectRecord {
  projectRoot?: string;
  firstStartedAt: string;
  status: "launching" | "opened" | "waiting" | "suppressed" | "released" | "failed";
  /** This project's own launch attempts so far. */
  attempts: number;
  /** The latest attempt this project launched (matches a claim id). */
  attemptId?: string;
  /** `waiting` only: the claim this project coalesced under. */
  waitingOn?: string;
  /** `suppressed` only: the launch whose outcome made it final. */
  suppressedBy?: string;
  /** `opened` only: true while the opener was still running at the settle
   *  window, so no tab is confirmed. A late non-zero exit fails it. */
  unconfirmed?: boolean;
  lastAttemptAt?: string;
  lastError?: string;
}

/** The machine-wide claim: the latest launch, and whether it opened yet. */
export interface AutoOpenClaim {
  id: string;
  projectHash: string;
  claimedAt: number;
  /** `handed-off`: the opener was still running at the settle window; the
   *  browser probably has it, but no tab is confirmed. */
  outcome: "pending" | "opened" | "handed-off";
}

export interface AutoOpenState {
  claim: AutoOpenClaim | null;
  /** Keyed by project hash (Record, not Map — house rule). */
  projects: Record<string, AutoOpenProjectRecord>;
}

/**
 * The persistent state the `first` policy needs. `update` runs `fn` as ONE
 * atomic read-modify-write across processes: several daemons (one per
 * project) start at once after a restart, and each one asks. The policy is
 * the pure `fn`; the store supplies only the atomicity. `fn` returns the
 * replacement state, or no `state` to leave it unchanged.
 */
export interface AutoOpenStateStore {
  update<T>(fn: (state: AutoOpenState) => { state?: AutoOpenState; result: T }): T;
}

export type AutoOpenNoOpenReason =
  | "env-opt-out"
  | "never"
  | "not-first-start"
  | "coalesced"
  | "retries-exhausted"
  | "state-error";

export type AutoOpenDecision =
  | {
      open: true;
      mode: AutoOpenMode;
      invalidMode: boolean;
      reason: "always" | "first-start" | "retry";
      /** `first` only: the claim this launch holds, and when it was taken. */
      attemptId?: string;
      claimedAt?: number;
    }
  | {
      open: false;
      mode: AutoOpenMode;
      invalidMode: boolean;
      reason: AutoOpenNoOpenReason;
      /** `coalesced` only: did the claim it coalesced under open a tab yet? */
      claimOutcome?: AutoOpenClaim["outcome"];
      detail?: string;
    };

export interface DecideAutoOpenInput {
  env: NodeJS.ProcessEnv;
  projectHash: string;
  projectRoot: string;
  store: AutoOpenStateStore;
  /** Read INSIDE the store's lock, so claim times are ordered like the lock. */
  now: () => number;
  windowMs?: number;
  /** Attempt id source; tests inject a deterministic one. */
  newAttemptId?: () => string;
}

type Planned =
  | { open: true; reason: "first-start" | "retry"; attemptId: string; claimedAt: number }
  | { open: false; reason: "not-first-start" | "retries-exhausted" }
  | { open: false; reason: "coalesced"; claimOutcome: AutoOpenClaim["outcome"] };

/** Is the claim still inside the coalescing window at `nowMs`? A claim stamped
 *  more than a window in the future (the clock moved back a long way) is
 *  stale; a slightly-future one is still live. */
function claimLive(claim: AutoOpenClaim | null, nowMs: number, windowMs: number): claim is AutoOpenClaim {
  return claim !== null && Math.abs(nowMs - claim.claimedAt) < windowMs;
}

/** The pure `first`-mode transition for one daemon start. */
export function planStart(
  state: AutoOpenState,
  args: { projectHash: string; projectRoot: string; nowMs: number; windowMs: number; attemptId: string },
): { state?: AutoOpenState; result: Planned } {
  const { projectHash, projectRoot, nowMs, windowMs, attemptId } = args;
  const p = state.projects[projectHash];
  const live = claimLive(state.claim, nowMs, windowMs) ? state.claim : null;

  if (p && (p.status === "opened" || p.status === "suppressed")) {
    return { result: { open: false, reason: "not-first-start" } };
  }
  // Still waiting on a live, unresolved claim: stay coalesced. A wait on a
  // claim that's gone, or out of its window without reporting, is released.
  if (p && p.status === "waiting" && live && live.id === p.waitingOn) {
    return { result: { open: false, reason: "coalesced", claimOutcome: live.outcome } };
  }
  const attempts = p?.attempts ?? 0;
  if (attempts >= MAX_LAUNCH_ATTEMPTS) return { result: { open: false, reason: "retries-exhausted" } };

  const firstStartedAt = p?.firstStartedAt ?? new Date(nowMs).toISOString();
  if (live) {
    // Coalesced. A project with its own failed attempt keeps its retry; it
    // just doesn't launch inside someone else's window.
    if (attempts > 0) return { result: { open: false, reason: "coalesced", claimOutcome: live.outcome } };
    const record: AutoOpenProjectRecord = live.outcome !== "pending"
      ? { projectRoot, firstStartedAt, status: "suppressed", attempts: 0, suppressedBy: live.id }
      : { projectRoot, firstStartedAt, status: "waiting", attempts: 0, waitingOn: live.id };
    return {
      state: { ...state, projects: { ...state.projects, [projectHash]: record } },
      result: { open: false, reason: "coalesced", claimOutcome: live.outcome },
    };
  }
  const record: AutoOpenProjectRecord = {
    projectRoot,
    firstStartedAt,
    status: "launching",
    attempts: attempts + 1,
    attemptId,
    lastAttemptAt: new Date(nowMs).toISOString(),
    ...(p?.lastError ? { lastError: p.lastError } : {}),
  };
  return {
    state: {
      claim: { id: attemptId, projectHash, claimedAt: nowMs, outcome: "pending" },
      projects: { ...state.projects, [projectHash]: record },
    },
    result: { open: true, reason: attempts > 0 ? "retry" : "first-start", attemptId, claimedAt: nowMs },
  };
}

/** How a launch went, as far as the daemon can tell. */
export type LaunchOutcome = "opened" | "handed-off" | "failed";

/**
 * The pure transition for a launch outcome. The launching project's record
 * changes only if it still holds THIS attempt (a late result never overwrites
 * a newer attempt). Projects coalesced under the attempt are resolved either
 * way: a success makes their suppression final, a failure releases them, and
 * a failure also frees the claim so the next start of any project can open.
 *
 * A `failed` that arrives AFTER `handed-off` (the opener outlived the settle
 * window, then exited non-zero) is the late-exit case: the same transition
 * undoes the hand-off — the project fails (bounded retry), the projects it
 * suppressed are released, the claim is freed.
 */
export function applyLaunchResult(
  state: AutoOpenState,
  args: { projectHash: string; attemptId: string; outcome: LaunchOutcome; error?: string },
): AutoOpenState {
  const { projectHash, attemptId, outcome, error } = args;
  const ok = outcome !== "failed";
  const projects: Record<string, AutoOpenProjectRecord> = {};
  for (const [hash, rec] of Object.entries(state.projects)) {
    if (rec.status === "waiting" && rec.waitingOn === attemptId) {
      const { waitingOn: _w, ...rest } = rec;
      projects[hash] = ok ? { ...rest, status: "suppressed", suppressedBy: attemptId } : { ...rest, status: "released" };
    } else if (!ok && rec.status === "suppressed" && rec.suppressedBy === attemptId) {
      const { suppressedBy: _s, ...rest } = rec;
      projects[hash] = { ...rest, status: "released" };
    } else {
      projects[hash] = rec;
    }
  }
  const own = projects[projectHash];
  const ownAttempt = own && own.attemptId === attemptId;
  const ownOpen = ownAttempt && (own.status === "launching" || (own.status === "opened" && own.unconfirmed === true));
  if (own && ownOpen) {
    const { unconfirmed: _u, ...rest } = own;
    projects[projectHash] = outcome === "opened" ? { ...rest, status: "opened" }
      : outcome === "handed-off" ? { ...rest, status: "opened", unconfirmed: true }
      : { ...rest, status: "failed", ...(error ? { lastError: error.slice(0, 300) } : {}) };
  }
  let claim = state.claim;
  if (claim && claim.id === attemptId) claim = ok ? { ...claim, outcome } : null;
  return { claim, projects };
}

/**
 * The #871 policy. Pure over its inputs: env, a state store, a clock and an
 * id source are all injected. Never throws: a state store failure is a
 * no-open decision (a broken HOME must neither cause a tab storm nor crash a
 * boot).
 */
export function decideAutoOpen(input: DecideAutoOpenInput): AutoOpenDecision {
  const { env, projectHash, projectRoot, store, now } = input;
  const windowMs = input.windowMs ?? AUTO_OPEN_COALESCE_MS;
  const newAttemptId = input.newAttemptId ?? (() => randomBytes(8).toString("hex"));
  const { mode, invalid: invalidMode } = resolveAutoOpenMode(env[AUTO_OPEN_ENV]);
  if (!shouldAutoOpenBrowser(env)) return { open: false, mode, invalidMode, reason: "env-opt-out" };
  if (mode === "never") return { open: false, mode, invalidMode, reason: "never" };
  if (mode === "always") return { open: true, mode, invalidMode, reason: "always" };
  try {
    const attemptId = newAttemptId();
    // The clock is read inside the locked callback: a time sampled before
    // the lock could be older than a claim another process stamped while we
    // waited, and that claim would then read as "in the future".
    const planned = store.update((s) => planStart(s, { projectHash, projectRoot, nowMs: now(), windowMs, attemptId }));
    if (planned.open) {
      return { open: true, mode, invalidMode, reason: planned.reason, attemptId: planned.attemptId, claimedAt: planned.claimedAt };
    }
    return planned.reason === "coalesced"
      ? { open: false, mode, invalidMode, reason: "coalesced", claimOutcome: planned.claimOutcome }
      : { open: false, mode, invalidMode, reason: planned.reason };
  } catch (err) {
    return { open: false, mode, invalidMode, reason: "state-error", detail: String(err) };
  }
}

/** Return false if the file store could not record this launch outcome. */
export function recordAutoOpenResult(input: {
  store: AutoOpenStateStore;
  projectHash: string;
  decision: Extract<AutoOpenDecision, { open: true }>;
  outcome: LaunchOutcome;
  error?: string;
}): boolean {
  const { store, projectHash, decision, outcome, error } = input;
  if (!decision.attemptId) return true; // `always`: no state
  const attemptId = decision.attemptId;
  try {
    store.update((s) => ({ state: applyLaunchResult(s, { projectHash, attemptId, outcome, error }), result: undefined }));
    return true;
  } catch {
    return false;
  }
}

/** The one log line for a start that did NOT open a tab. Always names the URL. */
export function describeNoOpen(decision: Extract<AutoOpenDecision, { open: false }>, url: string): string {
  const minutes = Math.round(AUTO_OPEN_COALESCE_MS / 60_000);
  const why: Record<AutoOpenNoOpenReason, string> = {
    "env-opt-out": "DEEPPAIRING_NO_OPEN or DEEPPAIRING_OPEN_BROWSER=0 is set",
    never: `${AUTO_OPEN_ENV}=never`,
    "not-first-start": `this project's first open is already handled; set ${AUTO_OPEN_ENV}=always to open on every start`,
    // Never claim a tab opened while the other launch is only outstanding.
    coalesced: decision.claimOutcome === "opened"
      ? `another project's companion was opened in the last ${minutes} minutes`
      : decision.claimOutcome === "handed-off"
        ? `another project's companion was handed to the browser in the last ${minutes} minutes (not confirmed)`
        : `another project's companion launch is in progress; if it fails, this project's next start can open`,
    "retries-exhausted": `${MAX_LAUNCH_ATTEMPTS} earlier launch attempts failed`,
    "state-error": `could not use the auto-open state${decision.detail ? ` (${decision.detail})` : ""}`,
  };
  const invalid = decision.invalidMode ? ` (${AUTO_OPEN_ENV} has an unrecognised value; using ${DEFAULT_AUTO_OPEN_MODE})` : "";
  return `Companion UI: ${url} (not auto-opened: ${why[decision.reason]})${invalid}. Run \`deeppairing url --open\` (or \`deeppairing port\`) to find or open it.`;
}

// ---------------------------------------------------------------------------
// File-backed store: ~/.deeppairing/auto-open/state.json, read-modify-written
// under the O_EXCL lock state.lock (store/file-lock.ts) and replaced by atomic
// rename, so lock-free readers (doctor) always see a whole old or new file.
// ---------------------------------------------------------------------------

function realHomeAutoOpenDir(): string {
  return path.join(os.homedir(), ".deeppairing", "auto-open");
}

let testDirOverride: string | null = null;

/**
 * The default state dir. Mirrors project-registry.ts's J1 guard: under a test
 * context the real ~/.deeppairing path THROWS unless a test redirected it
 * (the server vitest setup does, in a beforeEach), so no test run can record
 * state in the developer's real home.
 */
export function autoOpenStateDir(): string {
  if (testDirOverride) return testDirOverride;
  if (process.env.VITEST || process.env.NODE_ENV === "test") {
    throw new Error(
      "The auto-open state refused to open the real ~/.deeppairing/auto-open under test " +
        `(${realHomeAutoOpenDir()}). Call setAutoOpenStateDirForTests(<tmpDir>).`,
    );
  }
  return realHomeAutoOpenDir();
}

/** Test-only: point the default state dir at a temp dir (null clears it). */
export function setAutoOpenStateDirForTests(dir: string | null): void {
  testDirOverride = dir;
}

export const AUTO_OPEN_STATE_FILE = "state.json";
export const AUTO_OPEN_LOCK_FILE = "state.lock";

/** Lock wait. The critical section is one small read and one atomic write,
 *  so even 8+ racing daemons clear it in milliseconds. */
const STATE_LOCK_TIMEOUT_MS = 3_000;

const STATUSES = new Set<AutoOpenProjectRecord["status"]>(["launching", "opened", "waiting", "suppressed", "released", "failed"]);

function sanitizeRecord(raw: unknown): AutoOpenProjectRecord {
  const r = raw as Partial<AutoOpenProjectRecord> | null;
  // A damaged entry reads as handled: it must never turn into a tab per start.
  if (!r || typeof r !== "object" || !STATUSES.has(r.status as AutoOpenProjectRecord["status"])) {
    return { firstStartedAt: new Date(0).toISOString(), status: "suppressed", attempts: 0 };
  }
  return {
    ...r,
    firstStartedAt: typeof r.firstStartedAt === "string" ? r.firstStartedAt : new Date(0).toISOString(),
    status: r.status as AutoOpenProjectRecord["status"],
    attempts: typeof r.attempts === "number" && Number.isFinite(r.attempts) ? r.attempts : MAX_LAUNCH_ATTEMPTS,
  };
}

function sanitizeClaim(raw: unknown): AutoOpenClaim | null {
  const c = raw as Partial<AutoOpenClaim> | null;
  if (!c || typeof c !== "object" || typeof c.id !== "string" || typeof c.claimedAt !== "number" || !Number.isFinite(c.claimedAt)) return null;
  return {
    id: c.id,
    projectHash: typeof c.projectHash === "string" ? c.projectHash : "",
    claimedAt: c.claimedAt,
    outcome: c.outcome === "opened" || c.outcome === "handed-off" ? c.outcome : "pending",
  };
}

/**
 * Read state.json. Missing → empty. Unparseable → empty, after copying the
 * bad file aside (`state.json.corrupt-<ms>`, when `preserveCorrupt`) so the
 * next write never destroys the only copy.
 */
function readStateFile(file: string, preserveCorrupt: boolean): AutoOpenState {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf-8"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT" && preserveCorrupt) {
      try { fs.copyFileSync(file, `${file}.corrupt-${Date.now()}`); } catch { /* best effort */ }
    }
    return { claim: null, projects: {} };
  }
  const o = (raw ?? {}) as { claim?: unknown; projects?: unknown };
  const projects: Record<string, AutoOpenProjectRecord> = {};
  if (o.projects && typeof o.projects === "object" && !Array.isArray(o.projects)) {
    for (const [hash, rec] of Object.entries(o.projects as Record<string, unknown>)) projects[hash] = sanitizeRecord(rec);
  }
  return { claim: sanitizeClaim(o.claim), projects };
}

/**
 * The file-backed store. `dir` defaults to `autoOpenStateDir()`, resolved on
 * each call, so a test's redirect (or a failure to resolve HOME) lands inside
 * decideAutoOpen's error handling rather than at construction.
 */
export function createFileAutoOpenStateStore(dir?: string): AutoOpenStateStore {
  return {
    update(fn) {
      const root = dir ?? autoOpenStateDir();
      fs.mkdirSync(root, { recursive: true });
      const file = path.join(root, AUTO_OPEN_STATE_FILE);
      return withFileLock(path.join(root, AUTO_OPEN_LOCK_FILE), () => {
        const out = fn(readStateFile(file, true));
        if (out.state) writeJsonAtomic(file, { version: 1, ...out.state });
        return out.result;
      }, { label: "Auto-open state lock", timeoutMs: STATE_LOCK_TIMEOUT_MS });
    },
  };
}

/** Read-only view for doctor. Never throws, never writes, takes no lock. */
export function readAutoOpenState(projectHash: string, dir?: string): {
  dir: string | null;
  project: AutoOpenProjectRecord | null;
  claim: AutoOpenClaim | null;
} {
  try {
    const root = dir ?? autoOpenStateDir();
    const state = readStateFile(path.join(root, AUTO_OPEN_STATE_FILE), false);
    return { dir: root, project: state.projects[projectHash] ?? null, claim: state.claim };
  } catch {
    return { dir: null, project: null, claim: null };
  }
}
