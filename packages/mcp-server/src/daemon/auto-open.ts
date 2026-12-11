import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeJsonAtomic } from "../store/atomic-write.js";
import { withFileLock } from "../store/file-lock.js";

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
//   - `first` (default): open only while a project's onboarding is not yet handled, and
//     at most once per AUTO_OPEN_COALESCE_MS across ALL projects. A start that
//     loses the machine-wide claim is SUPPRESSED, and that also counts as
//     handled, so later restarts don't hand each earlier loser a tab in turn.
//     A launch that was ATTEMPTED but failed is not handled: the next start
//     retries, up to MAX_LAUNCH_ATTEMPTS.
//   - `always`: one open per daemon start (the pre-#871 default). Touches
//     no state.
//   - `never`: never open.
// Whatever the mode, a start that doesn't open logs the companion URL, and
// `get_companion_url` / `deeppairing open` stay the explicit path.
//
// The setting is the `DEEPPAIRING_AUTO_OPEN` env var: the same mechanism as
// the other daemon knobs (DEEPPAIRING_NO_OPEN, DEEPPAIRING_PREFLIGHT_MODE),
// usually set in a Claude Code settings file's `env` block.
// ---------------------------------------------------------------------------

export type AutoOpenMode = "first" | "always" | "never";

export const AUTO_OPEN_ENV = "DEEPPAIRING_AUTO_OPEN";

/** The mode when DEEPPAIRING_AUTO_OPEN is unset, empty or unrecognised. */
export const DEFAULT_AUTO_OPEN_MODE: AutoOpenMode = "first";

/** Machine-wide coalescing window: at most one auto-open per window. */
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
 *   - `launching`: a launch was claimed and not yet reported. A daemon that
 *     dies mid-launch leaves this; it counts as a failed attempt.
 *   - `opened`: the launch succeeded. Handled.
 *   - `suppressed`: no tab, by policy (coalesced). Handled.
 *   - `failed`: the launch was attempted and failed. Retried, bounded.
 */
export interface AutoOpenProjectRecord {
  projectRoot?: string;
  firstStartedAt: string;
  status: "launching" | "opened" | "suppressed" | "failed";
  /** Launch attempts made so far. */
  attempts: number;
  lastAttemptAt?: string;
  lastError?: string;
}

export interface AutoOpenSnapshot {
  project: AutoOpenProjectRecord | null;
  /** The last machine-wide auto-open claim, in ms (null: none). */
  lastOpenAt: number | null;
}

export interface AutoOpenWrite<T> {
  /** Replace the project record (omit: unchanged). */
  project?: AutoOpenProjectRecord;
  /** Replace the machine-wide claim (omit: unchanged; null: clear it). */
  lastOpenAt?: number | null;
  result: T;
}

/**
 * The persistent state the `first` policy needs. `update` runs `fn` as ONE
 * atomic read-modify-write across processes: several daemons (one per
 * project) start at once after a restart, and each one asks. The policy is
 * the pure `fn`; the store supplies only the atomicity.
 */
export interface AutoOpenStateStore {
  update<T>(projectHash: string, fn: (snapshot: AutoOpenSnapshot) => AutoOpenWrite<T>): T;
}

export type AutoOpenNoOpenReason =
  | "env-opt-out"
  | "never"
  | "not-first-start"
  | "coalesced"
  | "retries-exhausted"
  | "state-error";

export type AutoOpenDecision =
  | { open: true; mode: AutoOpenMode; invalidMode: boolean; reason: "always" | "first-start" | "retry"; claimedAt?: number }
  | { open: false; mode: AutoOpenMode; invalidMode: boolean; reason: AutoOpenNoOpenReason; detail?: string };

export interface DecideAutoOpenInput {
  env: NodeJS.ProcessEnv;
  projectHash: string;
  projectRoot: string;
  store: AutoOpenStateStore;
  now: () => number;
  windowMs?: number;
}

type Planned =
  | { open: true; reason: "first-start" | "retry" }
  | { open: false; reason: "not-first-start" | "coalesced" | "retries-exhausted" };

/** The pure `first`-mode transition over one snapshot. */
export function planFirstMode(
  s: AutoOpenSnapshot,
  args: { projectRoot: string; nowMs: number; windowMs: number },
): AutoOpenWrite<Planned> {
  const { projectRoot, nowMs, windowMs } = args;
  const p = s.project;
  if (p && (p.status === "opened" || p.status === "suppressed")) {
    return { result: { open: false, reason: "not-first-start" } };
  }
  const attempts = p?.attempts ?? 0;
  if (attempts >= MAX_LAUNCH_ATTEMPTS) return { result: { open: false, reason: "retries-exhausted" } };
  const base: AutoOpenProjectRecord = {
    projectRoot,
    firstStartedAt: p?.firstStartedAt ?? new Date(nowMs).toISOString(),
    status: "launching",
    attempts,
    ...(p?.lastAttemptAt ? { lastAttemptAt: p.lastAttemptAt } : {}),
    ...(p?.lastError ? { lastError: p.lastError } : {}),
  };
  // A claim in the future (the clock moved back) counts as stale, or one
  // skewed write would silence every open until the clock caught up.
  const last = s.lastOpenAt;
  if (last !== null && last <= nowMs && nowMs - last < windowMs) {
    // Suppressed by policy: handled, so it never gets a tab of its own later.
    // A project with a failed earlier attempt is left to retry, though.
    if (p && attempts > 0) return { result: { open: false, reason: "coalesced" } };
    return { project: { ...base, status: "suppressed" }, result: { open: false, reason: "coalesced" } };
  }
  return {
    project: { ...base, status: "launching", attempts: attempts + 1, lastAttemptAt: new Date(nowMs).toISOString() },
    lastOpenAt: nowMs,
    result: { open: true, reason: attempts > 0 ? "retry" : "first-start" },
  };
}

/**
 * The #871 policy. Pure over its inputs: env, a state store and a clock are
 * all injected. Never throws: a state store failure is a no-open decision
 * (a broken HOME must neither cause a tab storm nor crash a boot).
 */
export function decideAutoOpen(input: DecideAutoOpenInput): AutoOpenDecision {
  const { env, projectHash, projectRoot, store, now } = input;
  const windowMs = input.windowMs ?? AUTO_OPEN_COALESCE_MS;
  const { mode, invalid: invalidMode } = resolveAutoOpenMode(env[AUTO_OPEN_ENV]);
  if (!shouldAutoOpenBrowser(env)) return { open: false, mode, invalidMode, reason: "env-opt-out" };
  if (mode === "never") return { open: false, mode, invalidMode, reason: "never" };
  if (mode === "always") return { open: true, mode, invalidMode, reason: "always" };
  try {
    const nowMs = now();
    const planned = store.update(projectHash, (s) => planFirstMode(s, { projectRoot, nowMs, windowMs }));
    return planned.open
      ? { open: true, mode, invalidMode, reason: planned.reason, claimedAt: nowMs }
      : { open: false, mode, invalidMode, reason: planned.reason };
  } catch (err) {
    return { open: false, mode, invalidMode, reason: "state-error", detail: String(err) };
  }
}

/**
 * Report how a `first`-mode launch went. Success marks onboarding handled.
 * Failure leaves it unhandled so the next start retries (bounded), and frees
 * the machine-wide claim if it is still this launch's, so a failed launch
 * doesn't silence the next project's. Never throws.
 */
export function recordAutoOpenResult(input: {
  store: AutoOpenStateStore;
  projectHash: string;
  decision: Extract<AutoOpenDecision, { open: true }>;
  ok: boolean;
  error?: string;
}): void {
  const { store, projectHash, decision, ok, error } = input;
  if (decision.reason === "always") return;
  try {
    store.update(projectHash, (s) => {
      if (!s.project) return { result: undefined };
      const project: AutoOpenProjectRecord = ok
        ? { ...s.project, status: "opened" }
        : { ...s.project, status: "failed", ...(error ? { lastError: error.slice(0, 300) } : {}) };
      const freeClaim = !ok && decision.claimedAt !== undefined && s.lastOpenAt === decision.claimedAt;
      return { project, ...(freeClaim ? { lastOpenAt: null } : {}), result: undefined };
    });
  } catch {
    /* best effort: an unreported launch reads as a failed attempt next start */
  }
}

/** The one log line for a start that did NOT open a tab. Always names the URL. */
export function describeNoOpen(decision: Extract<AutoOpenDecision, { open: false }>, url: string): string {
  const why: Record<AutoOpenNoOpenReason, string> = {
    "env-opt-out": "DEEPPAIRING_NO_OPEN or DEEPPAIRING_OPEN_BROWSER=0 is set",
    never: `${AUTO_OPEN_ENV}=never`,
    "not-first-start": `this project's first open is already handled; set ${AUTO_OPEN_ENV}=always to open on every start`,
    coalesced: `another companion was auto-opened in the last ${Math.round(AUTO_OPEN_COALESCE_MS / 60_000)} minutes; open this one from its URL`,
    "retries-exhausted": `${MAX_LAUNCH_ATTEMPTS} earlier launch attempts failed`,
    "state-error": `could not use the auto-open state${decision.detail ? ` (${decision.detail})` : ""}`,
  };
  const invalid = decision.invalidMode ? ` (${AUTO_OPEN_ENV} has an unrecognised value; using ${DEFAULT_AUTO_OPEN_MODE})` : "";
  return `Companion UI: ${url} (not auto-opened: ${why[decision.reason]})${invalid}`;
}

// ---------------------------------------------------------------------------
// File-backed store under ~/.deeppairing/auto-open/
//   projects/<projectHash>.json  one AutoOpenProjectRecord per project
//   last-open.json               { openedAt } — the machine-wide claim
// Every update runs under ONE O_EXCL lock (state.lock, store/file-lock.ts), and
// each file is replaced by atomic rename, so lock-free readers (doctor) always
// see a whole old or new file.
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

/** Lock wait. The critical section is two small reads and at most two atomic
 *  writes, so even 8+ racing daemons clear it in milliseconds. */
const STATE_LOCK_TIMEOUT_MS = 3_000;

const STATUSES = new Set(["launching", "opened", "suppressed", "failed"]);

function readProject(file: string): AutoOpenProjectRecord | null {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf-8"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    // Present but unreadable/corrupt: treat it as handled, so a damaged file
    // can never turn into a tab on every start.
    return { firstStartedAt: new Date(0).toISOString(), status: "suppressed", attempts: 0 };
  }
  const r = raw as Partial<AutoOpenProjectRecord> | null;
  if (!r || typeof r !== "object" || !STATUSES.has(r.status as string)) {
    return { firstStartedAt: new Date(0).toISOString(), status: "suppressed", attempts: 0 };
  }
  return {
    ...r,
    firstStartedAt: typeof r.firstStartedAt === "string" ? r.firstStartedAt : new Date(0).toISOString(),
    status: r.status as AutoOpenProjectRecord["status"],
    attempts: typeof r.attempts === "number" && Number.isFinite(r.attempts) ? r.attempts : MAX_LAUNCH_ATTEMPTS,
  };
}

/** The last recorded claim, in ms; null when absent or unreadable (not coalesced). */
function readLastOpen(file: string): number | null {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf-8")) as { openedAt?: unknown } | null;
    const t = typeof raw?.openedAt === "string" ? Date.parse(raw.openedAt) : NaN;
    return Number.isFinite(t) ? t : null;
  } catch {
    return null;
  }
}

function paths(root: string, projectHash: string) {
  if (!/^[A-Za-z0-9_-]+$/.test(projectHash)) throw new Error(`invalid project hash: ${projectHash}`);
  return {
    project: path.join(root, "projects", `${projectHash}.json`),
    lastOpen: path.join(root, "last-open.json"),
    lock: path.join(root, "state.lock"),
  };
}

/**
 * The file-backed store. `dir` defaults to `autoOpenStateDir()`, resolved on
 * each call, so a test's redirect (or a failure to resolve HOME) lands inside
 * decideAutoOpen's error handling rather than at construction.
 */
export function createFileAutoOpenStateStore(dir?: string): AutoOpenStateStore {
  return {
    update(projectHash, fn) {
      const root = dir ?? autoOpenStateDir();
      const p = paths(root, projectHash);
      fs.mkdirSync(path.dirname(p.project), { recursive: true });
      return withFileLock(p.lock, () => {
        const write = fn({ project: readProject(p.project), lastOpenAt: readLastOpen(p.lastOpen) });
        if (write.lastOpenAt !== undefined) {
          if (write.lastOpenAt === null) fs.rmSync(p.lastOpen, { force: true });
          else writeJsonAtomic(p.lastOpen, { openedAt: new Date(write.lastOpenAt).toISOString() });
        }
        if (write.project) writeJsonAtomic(p.project, write.project);
        return write.result;
      }, { label: "Auto-open state lock", timeoutMs: STATE_LOCK_TIMEOUT_MS });
    },
  };
}

/** Read-only view for doctor. Never throws, never writes, takes no lock. */
export function readAutoOpenState(projectHash: string, dir?: string): {
  dir: string | null;
  project: AutoOpenProjectRecord | null;
  lastOpenedAt: string | null;
} {
  try {
    const root = dir ?? autoOpenStateDir();
    const p = paths(root, projectHash);
    const last = readLastOpen(p.lastOpen);
    return { dir: root, project: readProject(p.project), lastOpenedAt: last === null ? null : new Date(last).toISOString() };
  } catch {
    return { dir: null, project: null, lastOpenedAt: null };
  }
}
