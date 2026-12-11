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
 * Privacy: only those three metadata fields are read; message content is never
 * parsed or kept. The result goes through `normalizeSessionLabel` (control and
 * bidi characters stripped, 80 code points) and is used only as the in-memory
 * session label the localhost companion displays.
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
export function locateTranscript(opts: { configDir: string; cwd: string; sessionId: string }): string | undefined {
  if (!SAFE_SESSION_ID.test(opts.sessionId)) return undefined;
  const projects = path.join(opts.configDir, "projects");
  const fileName = `${opts.sessionId}.jsonl`;
  const direct = path.join(projects, claudeProjectSlug(opts.cwd), fileName);
  if (isRegularFile(direct)) return direct;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(projects, { withFileTypes: true });
  } catch {
    return undefined;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const candidate = path.join(projects, entry.name, fileName);
    if (isRegularFile(candidate)) return candidate;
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

  constructor(private readonly file: string) {}

  /** The current derived label, or undefined when the transcript has no name yet. */
  read(): string | undefined {
    let fd: number | undefined;
    try {
      fd = fs.openSync(this.file, "r");
      const size = fs.fstatSync(fd).size;
      if (size < this.offset) {
        // Rewritten or truncated: start over.
        this.offset = 0;
        this.latest = {};
      }
      if (size > this.offset) {
        if (this.offset === 0 && size > HEAD_BYTES + TAIL_BYTES) {
          this.scan(fd, 0, HEAD_BYTES, false);
          this.offset = this.scan(fd, size - TAIL_BYTES, size, true);
        } else {
          const start = Math.max(this.offset, size - TAIL_BYTES);
          this.offset = this.scan(fd, start, size, start > this.offset);
        }
      }
    } catch {
      return this.current();
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
    return this.current();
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
      const kind = PRECEDENCE.find((k) => line.includes(`"${k}"`));
      if (!kind) continue;
      let entry: unknown;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (!entry || typeof entry !== "object") continue;
      const record = entry as Record<string, unknown>;
      if (record.type !== kind) continue;
      const value = record[FIELD[kind]];
      if (typeof value === "string") this.latest[kind] = value;
    }
    return start + lastNewline + 1;
  }
}

export interface TranscriptLabelWatch {
  /** Run one check now (also used by tests instead of waiting on the timer). */
  poll(): void;
  stop(): void;
}

/**
 * Watch the Claude Code transcript for `sessionId` and call `onLabel` whenever
 * the derived label changes (including the first time one appears). The
 * transcript may not exist when the wrapper starts, so it is located lazily.
 */
export function watchTranscriptLabel(opts: {
  sessionId: string;
  cwd: string;
  configDir: string;
  onLabel: (label: string | undefined) => void;
  intervalMs?: number;
}): TranscriptLabelWatch {
  let reader: TranscriptNameReader | undefined;
  let last: string | undefined;
  let stopped = false;
  const poll = () => {
    if (stopped) return;
    if (!reader) {
      const file = locateTranscript(opts);
      if (!file) return;
      reader = new TranscriptNameReader(file);
    }
    const label = reader.read();
    if (label !== last) {
      last = label;
      opts.onLabel(label);
    }
  };
  poll();
  const timer = setInterval(poll, opts.intervalMs ?? 10_000);
  timer.unref?.();
  return {
    poll,
    stop: () => {
      stopped = true;
      clearInterval(timer);
    },
  };
}
