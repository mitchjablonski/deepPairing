import {
  resolveDaemonStatus,
  type DaemonStatus,
  type ResolveDaemonStatusOptions,
} from "../daemon/status.js";

export interface UrlCommandOptions extends ResolveDaemonStatusOptions {
  open?: boolean;
  openUrl?: (url: string) => void;
  write?: (line: string) => void;
  writeErr?: (line: string) => void;
  resolveStatus?: (opts?: ResolveDaemonStatusOptions) => Promise<DaemonStatus>;
}

/**
 * Resolve this project's Companion UI URL via `resolveDaemonStatus` (walking up
 * from `startDir`, probing `/api/daemon-info`, and falling back to the
 * deterministic preferred port when unreachable) and print it to stdout.
 * When `open` is set, launch the browser ONLY when a verified live daemon for
 * this project answered (`status.alive === true`), so `--open` never opens an
 * unrelated listener on a dead/mismatched port.
 */
export async function runUrlCommand(opts: UrlCommandOptions = {}): Promise<DaemonStatus> {
  const resolveStatus = opts.resolveStatus ?? resolveDaemonStatus;
  const status = await resolveStatus({
    startDir: opts.startDir,
    env: opts.env,
    knownPort: opts.knownPort,
    probeTimeoutMs: opts.probeTimeoutMs,
    fetchImpl: opts.fetchImpl,
  });
  const write = opts.write ?? ((line: string) => console.log(line));
  const writeErr = opts.writeErr ?? ((line: string) => console.error(line));

  write(status.companionUrl);
  if (!status.alive) {
    if (opts.open) {
      writeErr("  (not opening browser — no verified deepPairing daemon for this project is running on that port; start a session first)");
    } else {
      writeErr("  (preferred port — daemon not running yet; next startup binds it if free)");
    }
  }
  if (opts.open && status.alive && opts.openUrl) {
    opts.openUrl(status.companionUrl);
  }
  return status;
}
