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
import { AUTO_OPEN_COALESCE_MS, AUTO_OPEN_ENV, DEFAULT_AUTO_OPEN_MODE, MAX_LAUNCH_ATTEMPTS, readAutoOpenState, resolveAutoOpenMode, shouldAutoOpenBrowser, type AutoOpenProjectRecord } from "../daemon/auto-open.js";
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
  switch (p.status) {
    case "opened": return `opened (first start ${p.firstStartedAt}); later starts don't open`;
    case "suppressed": return `handled without a tab (another companion opened within the window; first start ${p.firstStartedAt})`;
    case "failed":
    case "launching": {
      const left = Math.max(0, MAX_LAUNCH_ATTEMPTS - p.attempts);
      return `${p.attempts} launch attempt(s) failed${p.lastError ? ` (${p.lastError})` : ""}; ${left > 0 ? `retries on the next start (${left} left)` : "no retries left"}`;
    }
  }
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
  if (state.dir) {
    details.push(
      `This project (first mode): ${describeProject(state.project)}`,
      `Last auto-open on this machine: ${state.lastOpenedAt ?? "none recorded"} (${state.dir})`,
    );
  }
  details.push("The daemon reads its own environment; doctor is a separate process and cannot see the daemon's effective value. When the companion isn't opened, daemon.log names its URL.");
  return [{
    mark: anyInvalid ? "warn" : "info",
    text: `Companion auto-open (${AUTO_OPEN_ENV}) as visible to doctor${anyInvalid ? ": an INVALID value is set" : ""}`,
    details,
  }];
}
