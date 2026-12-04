/**
 * #788 — the paths shared by the checkpoint receipt WRITER (`FileStore`) and
 * its READER (the PostToolUse checkpoint hook). Node builtins only: this module
 * is bundled into the standalone `.deeppairing/hooks/checkpoint.mjs`.
 *
 * Three files per presented file, in three directories:
 *   - `sessions/<sid>/code-checkpoints/<key>.json` — the single-use receipt
 *     (#335). Consumed by the first covered edit, or rejected once expired.
 *     This directory stays receipt-only.
 *   - `sessions/<sid>/code-presentations/<key>.json` — the latest
 *     presentation of the file in that session. Written beside the receipt and
 *     never consumed, so it survives the receipt being claimed or expiring.
 *   - `checkpoint-reminders/<sid>/<key>/<fingerprint>.json` — hook-owned. One
 *     file per (lineage owner, file, set of presentations seen), created
 *     exclusively, so exactly one hook reminds for that set. It lives outside
 *     `sessions/` so a reminder never creates a session dir.
 */
import path from "node:path";
import crypto from "node:crypto";

/** The file key shared by every checkpoint stamp: sha256 of the canonical path. */
export function checkpointFileKey(absolutePath: string): string {
  return crypto.createHash("sha256").update(absolutePath).digest("hex");
}

export function checkpointReceiptPath(dpDir: string, sessionId: string, absolutePath: string): string {
  return path.join(dpDir, "sessions", sessionId, "code-checkpoints", checkpointFileKey(absolutePath) + ".json");
}

export function presentationStampPath(dpDir: string, sessionId: string, absolutePath: string): string {
  return path.join(dpDir, "sessions", sessionId, "code-presentations", checkpointFileKey(absolutePath) + ".json");
}

/** The root of all hook-owned reminder records, one subdirectory per owner. */
export function reminderRoot(dpDir: string): string {
  return path.join(dpDir, "checkpoint-reminders");
}

/** The directory holding one owner's reminder records for one file. */
export function reminderDir(dpDir: string, sessionId: string, absolutePath: string): string {
  return path.join(reminderRoot(dpDir), sessionId, checkpointFileKey(absolutePath));
}
