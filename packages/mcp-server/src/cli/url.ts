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
 * deterministic preferred port when unreachable), print it to stdout, and
 * optionally launch it.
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
    writeErr("  (preferred port — daemon not running yet; next startup binds it if free)");
  }
  if (opts.open && opts.openUrl) {
    opts.openUrl(status.companionUrl);
  }
  return status;
}
