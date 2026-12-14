/**
 * #871 — doctor's view of the companion auto-open setting. Like the preflight
 * mode (preflight-doctor.ts), DEEPPAIRING_AUTO_OPEN is read by the daemon, a
 * different process from doctor, so each source doctor can read is reported
 * with its label and none is called "the effective value". An unrecognised
 * value is flagged, not echoed.
 *
 * Read-only: nothing here writes, repairs or clears anything.
 */
import os from "node:os";
import path from "node:path";
import { AUTO_OPEN_COALESCE_MS, AUTO_OPEN_ENV, AUTO_OPEN_LOCK_FILE, DEFAULT_AUTO_OPEN_MODE, MAX_LAUNCH_ATTEMPTS, readAutoOpenState, resolveAutoOpenMode, shouldAutoOpenBrowser, type AutoOpenClaim, type AutoOpenProjectRecord } from "../daemon/auto-open.js";
import { inspectLocks } from "../store/file-lock.js";
import { projectHashOf } from "../project-root.js";
import { readSettingsEnvValue, settingsEnvFiles, type SettingsEnvReading } from "./preflight-doctor.js";

function describeSetting(r: SettingsEnvReading): { text: string; invalid: boolean } {
  switch (r.kind) {
    case "no-file": return { text: "no settings file", invalid: false };
    case "unreadable": return { text: "settings file unreadable or not JSON (not inspected)", invalid: false };
    case "unset": return { text: `not set (default ${DEFAULT_AUTO_OPEN_MODE})`, invalid: false };
    case "value": {
      if (typeof r.value !== "string") return { text: `INVALID value (not shown); the daemon uses ${DEFAULT_AUTO_OPEN_MODE}`, invalid: true };
      const { mode, invalid } = resolveAutoOpenMode(r.value);
      return invalid
        ? { text: `INVALID value (not shown); the daemon uses ${DEFAULT_AUTO_OPEN_MODE}`, invalid: true }
        : { text: r.value.trim() === "" ? `empty (default ${DEFAULT_AUTO_OPEN_MODE})` : mode, invalid: false };
    }
  }
}

function describeProject(p: AutoOpenProjectRecord | null): string {
  if (!p) return "no start recorded yet (its next start in first mode counts as first)";
  const left = Math.max(0, MAX_LAUNCH_ATTEMPTS - p.attempts);
  const retries = left > 0 ? `retries on the next start (${left} left)` : "no retries left";
  switch (p.status) {
    case "opened": return p.unconfirmed
      ? "handed to the browser, not confirmed (the opener was still running after 10s); a late opener failure makes it retry. If no tab appeared, open the URL from daemon.log"
      : `opened (first start ${p.firstStartedAt}); later starts don't open`;
    case "suppressed": return `handled without a tab: coalesced under another project's browser launch (first start ${p.firstStartedAt})`;
    case "waiting": return "waiting on another project's companion launch; if it fails or never reports, this project's next start can open";
    case "released": return "another project's launch failed while this one waited; its next start can open";
    case "launching": return `launch attempt ${p.attempts} not reported (in progress, or the daemon stopped mid-launch); ${retries}`;
    case "failed": return `${p.attempts} launch attempt(s) failed${p.lastError ? ` (${p.lastError})` : ""}; ${retries}`;
  }
}

function describeClaim(c: AutoOpenClaim | null): string {
  if (!c) return "none recorded";
  const at = new Date(c.claimedAt).toISOString();
  return c.outcome === "opened" ? `opened at ${at}`
    : c.outcome === "handed-off" ? `handed to the browser at ${at}, not confirmed`
    : `launch claimed at ${at}, not reported as opened`;
}

/** Read-only status of the auto-open state lock (outside the project and
 *  philosophy dirs doctor's lock scan covers). Never clears anything. */
function lockLines(dir: string): { warn: boolean; lines: string[] } {
  const reports = inspectLocks([dir], 0).filter((r) => path.basename(r.path).startsWith(AUTO_OPEN_LOCK_FILE));
  if (reports.length === 0) return { warn: false, lines: [`State lock: not held (${path.join(dir, AUTO_OPEN_LOCK_FILE)})`] };
  let warn = false;
  const lines = reports.map((r) => {
    const age = r.ageMs === null ? "?" : `${Math.round(r.ageMs / 1000)}s`;
    const owner = r.owner?.pid ? `pid ${r.owner.pid}${r.owner.hostname ? ` on ${r.owner.hostname}` : ""}` : "owner not recorded";
    const base = `State lock ${r.kind === "lock" ? "" : `(${r.kind} guard) `}held: ${r.path} (${owner}, ${r.state}${r.why ? `: ${r.why}` : ""}, age ${age})`;
    if (r.state === "alive") return `${base}. A daemon is deciding right now; this clears on its own.`;
    warn = true;
    if (r.state === "dead") return `${base}. Its owner is provably gone; the next daemon start breaks it automatically.`;
    return `${base}. Its owner can't be verified, so neither doctor nor a daemon will remove it, and auto-open in first mode is skipped while it stays. Stop every deepPairing daemon, then delete it by hand.`;
  });
  return { warn, lines };
}

export function autoOpenDoctorLines(
  cwd: string,
  opts: { env?: Record<string, string | undefined>; homeDir?: string; stateDir?: string } = {},
): Array<{ mark: "warn" | "info"; text: string; details: string[] }> {
  const env = opts.env ?? process.env;
  const sources = settingsEnvFiles(cwd, opts.homeDir ?? os.homedir()).map(([label, p]) => {
    const d = describeSetting(readSettingsEnvValue(p, AUTO_OPEN_ENV));
    return { line: `${label} (${p}): ${d.text}`, invalid: d.invalid };
  });
  const shell = describeSetting(
    Object.prototype.hasOwnProperty.call(env, AUTO_OPEN_ENV) ? { kind: "value", value: env[AUTO_OPEN_ENV] } : { kind: "unset" },
  );
  sources.push({ line: `doctor's own shell: ${shell.text}`, invalid: shell.invalid });
  const anyInvalid = sources.some((s) => s.invalid);

  const state = readAutoOpenState(projectHashOf(cwd), opts.stateDir);
  const details = [
    `Values: first (open only until a project's first open is handled, at most once per ${Math.round(AUTO_OPEN_COALESCE_MS / 60_000)} minutes across projects), always (every daemon start), never. Default: ${DEFAULT_AUTO_OPEN_MODE}.`,
    ...sources.map((s) => s.line),
  ];
  if (!shouldAutoOpenBrowser(env)) {
    details.push("doctor's own shell sets DEEPPAIRING_NO_OPEN or DEEPPAIRING_OPEN_BROWSER=0: a hard opt-out for a daemon started from it, whatever the setting.");
  }
  let lockWarn = false;
  if (state.dir) {
    details.push(
      `This project (first mode): ${describeProject(state.project)}`,
      `Latest launch on this machine: ${describeClaim(state.claim)} (${state.dir})`,
    );
    const lock = lockLines(state.dir);
    lockWarn = lock.warn;
    details.push(...lock.lines);
  }
  details.push("The daemon reads its own environment; doctor is a separate process and cannot see the daemon's effective value. When the companion isn't opened, daemon.log names its URL. Run `deeppairing url --open` (or `deeppairing port`) to find or open it.");
  return [{
    mark: anyInvalid || lockWarn ? "warn" : "info",
    text: `Companion auto-open (${AUTO_OPEN_ENV}) as visible to doctor${anyInvalid ? ": an INVALID value is set" : ""}`,
    details,
  }];
}
