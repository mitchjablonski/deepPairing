/**
 * #857 — derive a human-meaningful session label from the Claude Code session
 * name, with no harness-specific setup.
 *
 * Claude Code writes its session transcript to
 * `<config dir>/projects/<cwd slug>/<CLAUDE_CODE_SESSION_ID>.jsonl` and
 * appends small metadata entries to it:
 *   - `{"type":"custom-title","customTitle":…}` when the session is named or
 *     renamed (`/rename`),
 *   - `{"type":"agent-name","agentName":…}` for a named agent session,
 *   - `{"type":"ai-title","aiTitle":…}` for the title Claude Code generates.
 * Each is re-appended as the session runs, so the LATEST entry of a kind is the
 * current name and a rename shows up near the end of the file.
 *
 * Privacy: a bounded window of raw transcript bytes is scanned (head and tail
 * on the first read, then appended bytes). Lines that look like one of the
 * three metadata kinds may be JSON-parsed, but only the allowlisted name field
 * of a record with a matching `type` is retained; nothing else is kept. The
 * result goes through `normalizeSessionLabel` (control and bidi characters
 * stripped, 80 code points) and is used only as the in-memory session label
 * the localhost companion displays.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { normalizeSessionLabel } from "./session-id.js";

/** A Claude session id is a UUID; refuse anything that could leave the projects dir. */
const SAFE_SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;
/** Bytes read from the start and the end of the transcript on the first scan. */
const HEAD_BYTES = 256 * 1024;
const TAIL_BYTES = 1024 * 1024;
/** A metadata line is tiny; longer lines are message content and are skipped. */
const MAX_META_LINE = 16 * 1024;
/** The fallback scan of other project dirs reads no more than this many entries. */
const MAX_SCANNED_PROJECT_DIRS = 2000;
/** Longest gap between fallback scans while the transcript cannot be found. */
const MAX_SCAN_BACKOFF_MS = 5 * 60_000;

type NameKind = "custom-title" | "agent-name" | "ai-title";
const FIELD: Record<NameKind, string> = {
  "custom-title": "customTitle",
  "agent-name": "agentName",
  "ai-title": "aiTitle",
};
/** A name the user (or harness) chose wins over the generated title. */
const PRECEDENCE: NameKind[] = ["custom-title", "agent-name", "ai-title"];

export function claudeConfigDir(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string {
  const configured = env.CLAUDE_CONFIG_DIR?.trim();
  return configured ? configured : path.join(home, ".claude");
}

/** Claude Code's project directory name for a working directory. */
export function claudeProjectSlug(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, "-");
}

function isRegularFile(file: string): boolean {
  try {
    return fs.lstatSync(file).isFile();
  } catch {
    return false;
  }
}

/**
 * Find the transcript for `sessionId`: the cwd's project directory first, then
 * any project directory (the wrapper's cwd can differ from the session's).
 */
export function locateTranscript(opts: { configDir: string; cwd: string; sessionId: string; scan?: boolean }): string | undefined {
  if (!SAFE_SESSION_ID.test(opts.sessionId)) return undefined;
  const projects = path.join(opts.configDir, "projects");
  const fileName = `${opts.sessionId}.jsonl`;
  const direct = path.join(projects, claudeProjectSlug(opts.cwd), fileName);
  if (isRegularFile(direct)) return direct;
  if (opts.scan === false) return undefined;
  // Bounded iteration: never list more than MAX_SCANNED_PROJECT_DIRS entries.
  let dir: fs.Dir | undefined;
  try {
    dir = fs.opendirSync(projects);
    for (let seen = 0; seen < MAX_SCANNED_PROJECT_DIRS; seen++) {
      const entry = dir.readSync();
      if (!entry) break;
      if (!entry.isDirectory()) continue;
      const candidate = path.join(projects, entry.name, fileName);
      if (isRegularFile(candidate)) return candidate;
    }
  } catch {
    return undefined;
  } finally {
    try { dir?.closeSync(); } catch { /* already closed */ }
  }
  return undefined;
}

/**
 * Incremental reader: the first scan reads the head and tail of the file, later
 * scans read only bytes appended since (capped to the tail window), so a large
 * transcript is never re-read in full.
 */
export class TranscriptNameReader {
  private offset = 0;
  private latest: Partial<Record<NameKind, string>> = {};
  private identity: string | undefined;

  constructor(readonly file: string) {}

  /**
   * The current derived label (undefined while the transcript has no name), or
   * `gone` when the path no longer holds the regular file first opened: it was
   * removed, replaced (even by one of equal size) or swapped for a non-file.
   */
  read(): { label: string | undefined } | "gone" {
    let fd: number | undefined;
    try {
      const before = fs.lstatSync(this.file);
      if (!before.isFile()) return "gone";
      fd = fs.openSync(this.file, "r");
      const stat = fs.fstatSync(fd);
      const identity = `${stat.dev}:${stat.ino}`;
      // The opened file must be the one lstat saw (no swap in between) and the
      // one earlier reads came from.
      if (!stat.isFile() || identity !== `${before.dev}:${before.ino}`) return "gone";
      if (this.identity !== undefined && identity !== this.identity) return "gone";
      this.identity = identity;
      const size = stat.size;
      if (size < this.offset) {
        // Truncated in place: start over.
        this.offset = 0;
        this.latest = {};
      }
      if (size > this.offset) {
        if (this.offset === 0 && size > HEAD_BYTES + TAIL_BYTES) {
          this.scan(fd, 0, HEAD_BYTES, false);
          this.offset = this.scan(fd, size - TAIL_BYTES, size, true);
        } else if (this.offset === 0) {
          // First read of a file within head+tail: read all of it.
          this.offset = this.scan(fd, 0, size, false);
        } else {
          const start = Math.max(this.offset, size - TAIL_BYTES);
          this.offset = this.scan(fd, start, size, start > this.offset);
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return "gone";
      return { label: this.current() };
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
    return { label: this.current() };
  }

  private current(): string | undefined {
    for (const kind of PRECEDENCE) {
      const label = normalizeSessionLabel(this.latest[kind]);
      if (label) return label;
    }
    return undefined;
  }

  /**
   * Scan [start, end); `skipFirst` drops a line the window starts inside of.
   * Returns the offset just past the last complete line, so a line still being
   * written is read whole on the next scan.
   */
  private scan(fd: number, start: number, end: number, skipFirst: boolean): number {
    const buffer = Buffer.alloc(end - start);
    let read = 0;
    while (read < buffer.length) {
      const n = fs.readSync(fd, buffer, read, buffer.length - read, start + read);
      if (n === 0) break;
      read += n;
    }
    const bytes = buffer.subarray(0, read);
    const lastNewline = bytes.lastIndexOf(0x0a);
    // No newline yet: a line still being written, unless the window is full
    // (one oversized line), which is skipped.
    if (lastNewline < 0) return read >= TAIL_BYTES ? start + read : start;
    let lines = bytes.subarray(0, lastNewline).toString("utf8").split("\n");
    if (skipFirst) lines = lines.slice(1);
    for (const line of lines) {
      if (line.length === 0 || line.length > MAX_META_LINE) continue;
      // Cheap prefilter only; the kind comes from the parsed record's `type`,
      // so a name value that spells another kind cannot mislead it.
      if (!PRECEDENCE.some((k) => line.includes(`"${k}"`))) continue;
      let entry: unknown;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (!entry || typeof entry !== "object") continue;
      const record = entry as Record<string, unknown>;
      const kind = PRECEDENCE.find((k) => k === record.type);
      if (!kind) continue;
      const value = record[FIELD[kind]];
      if (typeof value === "string") this.latest[kind] = value;
    }
    return start + lastNewline + 1;
  }
}

const UNCONFIRMED = Symbol("unconfirmed");

export interface TranscriptLabelWatch {
  /** Run one check now (also used by tests instead of waiting on the timer). */
  poll(): void;
  /** Resolves once no publish is in flight (tests). */
  idle(): Promise<void>;
  stop(): void;
}

/**
 * Watch the Claude Code transcript for `sessionId` and publish the derived
 * label whenever it differs from the last ACKNOWLEDGED one. One publish is in
 * flight at a time; later changes coalesce into the next poll, and a failed
 * publish is retried on the next poll. The transcript may not exist when the
 * wrapper starts and can be removed or replaced later, so it is (re)located
 * lazily: the cwd's project dir every poll, the bounded fallback scan with
 * exponential backoff. A transcript that disappears clears the label until
 * one is found again.
 */
export function watchTranscriptLabel(opts: {
  sessionId: string;
  cwd: string;
  configDir: string;
  publish: (label: string | undefined) => Promise<void>;
  intervalMs?: number;
  now?: () => number;
}): TranscriptLabelWatch {
  const intervalMs = opts.intervalMs ?? 10_000;
  const now = opts.now ?? Date.now;
  let reader: TranscriptNameReader | undefined;
  let desired: string | undefined;
  // UNCONFIRMED at start and after a failed publish. At start, the daemon may
  // still hold a predecessor wrapper's derived label for this session, so the
  // first observation is always published, even "no name" (a clear). After a
  // failure, the daemon (or a re-registration replaying the client's desired
  // label) may hold the attempted value, so the next poll republishes whatever
  // is desired, even a revert to the last ACK.
  let acknowledged: string | undefined | typeof UNCONFIRMED = UNCONFIRMED;
  let inFlight: Promise<void> | undefined;
  let stopped = false;
  let scanBackoffMs = intervalMs;
  let nextScanAt = 0;

  const resolveReader = (): TranscriptNameReader | undefined => {
    const scan = now() >= nextScanAt;
    const file = locateTranscript({ ...opts, scan });
    if (file) {
      scanBackoffMs = intervalMs;
      nextScanAt = 0;
      return new TranscriptNameReader(file);
    }
    if (scan) {
      nextScanAt = now() + scanBackoffMs;
      scanBackoffMs = Math.min(scanBackoffMs * 2, MAX_SCAN_BACKOFF_MS);
    }
    return undefined;
  };

  const observe = (): void => {
    for (let attempt = 0; attempt < 2; attempt++) {
      reader ??= resolveReader();
      if (!reader) {
        desired = undefined;
        return;
      }
      const result = reader.read();
      if (result !== "gone") {
        desired = result.label;
        return;
      }
      reader = undefined; // removed or replaced: re-resolve once now
    }
    desired = undefined;
  };

  const poll = () => {
    if (stopped) return;
    observe();
    if (inFlight || desired === acknowledged) return;
    const sending = desired;
    inFlight = opts.publish(sending)
      .then(() => { acknowledged = sending; }, () => { acknowledged = UNCONFIRMED; })
      .finally(() => { inFlight = undefined; });
  };
  poll();
  const timer = setInterval(poll, intervalMs);
  timer.unref?.();
  return {
    poll,
    idle: async () => { while (inFlight) await inFlight; },
    stop: () => {
      stopped = true;
      clearInterval(timer);
    },
  };
}
