import { spawn as nodeSpawn } from "node:child_process";

/**
 * #871 — the platform browser opener (open / cmd start / xdg-open), with its
 * outcome made explicit so the auto-open policy can tell a launch that
 * worked from one that failed and from one it can't confirm yet.
 *
 * `openBrowser(url)` (the injectable daemon seam) resolves to:
 *   - `undefined`: the launch is confirmed (the opener exited 0, or an
 *     injected opener resolved plainly).
 *   - `{ confirmed: false, lateExit }`: the opener was still running after
 *     the settle window. Some openers stay attached to the browser, so this is
 *     NOT a failure, but it isn't a confirmed tab either. `lateExit` settles
 *     when the opener finally exits: resolves on exit 0, rejects on a non-zero
 *     exit or a spawn error. It may never settle (an opener that lives as long
 *     as the browser), and nothing waits on it.
 * and REJECTS when the opener demonstrably failed inside the settle window.
 */
export interface UnconfirmedLaunch {
  confirmed: false;
  lateExit: Promise<void>;
}
export type OpenBrowserResult = void | UnconfirmedLaunch;
export type OpenBrowser = (url: string) => Promise<OpenBrowserResult>;

/** The slice of ChildProcess the opener uses — a fake child satisfies it. */
export interface OpenerChild {
  on(event: "error", listener: (err: Error) => void): unknown;
  on(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  unref(): void;
}

export interface SpawnOpenerDeps {
  platform?: NodeJS.Platform;
  spawn?: (cmd: string, args: string[]) => OpenerChild;
  /** Timer seam (tests pass a fake clock). Returns a cancel function. */
  setTimer?: (fn: () => void, ms: number) => () => void;
  settleMs?: number;
}

export const OPEN_SETTLE_MS = 10_000;

export function isUnconfirmedLaunch(r: OpenBrowserResult): r is UnconfirmedLaunch {
  return typeof r === "object" && r !== null && (r as UnconfirmedLaunch).confirmed === false;
}

export function createSpawnOpener(deps: SpawnOpenerDeps = {}): OpenBrowser {
  const platform = deps.platform ?? process.platform;
  const spawn = deps.spawn ?? ((cmd: string, args: string[]) => nodeSpawn(cmd, args, { stdio: "ignore", detached: true }));
  const setTimer = deps.setTimer ?? ((fn: () => void, ms: number) => {
    const t = setTimeout(fn, ms);
    t.unref();
    return () => clearTimeout(t);
  });
  const settleMs = deps.settleMs ?? OPEN_SETTLE_MS;
  return (url) => {
    const cmd = platform === "darwin" ? "open" : platform === "win32" ? "cmd" : "xdg-open";
    const args = platform === "win32" ? ["/c", "start", "", url] : [url];
    return new Promise<OpenBrowserResult>((resolve, reject) => {
      let settled = false;
      let late: { resolve: () => void; reject: (e: Error) => void } | null = null;
      const finish = (err: Error | null) => {
        if (!settled) {
          settled = true;
          cancel();
          if (err) reject(err); else resolve(undefined);
        } else if (late) {
          if (err) late.reject(err); else late.resolve();
          late = null;
        }
      };
      let child: OpenerChild;
      try {
        child = spawn(cmd, args);
      } catch (err) {
        reject(err as Error);
        return;
      }
      child.on("error", (err) => finish(err));
      child.on("exit", (code, signal) => finish(code === 0 ? null : new Error(`${cmd} exited with ${code ?? signal}`)));
      const cancel = setTimer(() => {
        if (settled) return;
        settled = true;
        const lateExit = new Promise<void>((res, rej) => { late = { resolve: res, reject: rej }; });
        // Nobody may ever attach to lateExit's rejection before it fires.
        lateExit.catch(() => {});
        resolve({ confirmed: false, lateExit });
      }, settleMs);
      child.unref();
    });
  };
}
