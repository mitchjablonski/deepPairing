import type { Artifact, Comment, FileWatchNoticeRef, PageFileWatchRecorded, PageFileWatchRefused } from "@deeppairing/shared";
import { reanchoredAtOrAfter } from "../../store/comment-reanchor.js";
import { isClosedArtifactStatus, readFileWatch } from "@deeppairing/shared";

/**
 * #680 slice 3 — check_feedback's report of what the page file watch did since
 * the last poll: a version recorded automatically from a file (with the page
 * comments it could no longer locate), or a save it refused (rejection memory,
 * or an unreadable file). Each notice is reported once, then acknowledged.
 */

export interface PageWatchNotices {
  /** The notices this poll consumed (to acknowledge, exactly these). */
  refs: FileWatchNoticeRef[];
  prose: string;
  endedProse: string;
  structured: Array<Record<string, unknown>>;
}

function clip(s: string, n: number): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
}

function recordedLine(a: Artifact, r: PageFileWatchRecorded, ended = false): string {
  const orphanCount = r.orphaned.length + (r.orphanedOverflow ?? 0);
  let line = `- ${a.id} (v${a.version}) "${a.title}" was recorded automatically from ${r.sourcePath} after your save; it supersedes ${r.fromArtifactId} (v${r.fromVersion})${ended ? "." : " and is the draft under review now."}`;
  if (orphanCount === 0) {
    line += r.carriedCount > 0 ? ` All ${r.carriedCount} page comment(s) still point at text on the page.` : "";
    return line;
  }
  line += ` ${orphanCount} page comment(s) are ORPHANED — the text they point at is gone from the new version (they stay visible to your pair, marked "not found in this version"):`;
  for (const o of r.orphaned) {
    const quote = o.quote.trim() ? `"${clip(o.quote, 100)}"` : `\`${clip(o.locator, 100)}\``;
    line += `\n    • ${o.commentId}: ${o.kind} ${quote}${o.version ? ` (made on v${o.version})` : ""}`;
  }
  if (r.orphanedOverflow) line += `\n    • …and ${r.orphanedOverflow} more`;
  if (r.carriedCount > 0) line += `\n  ${r.carriedCount} other page comment(s) still point at text on the page.`;
  return line;
}

/** #773 — shared plain-line summary for a refused watched page save. */
export function formatRefusedWatchLine(a: Artifact, r: PageFileWatchRefused, ended = false): string {
  const visible = ended ? `The saved page stayed at v${a.version}.` : `Your pair still sees v${a.version}.`;
  if (r.cause === "gate") {
    return `⛔ A save to ${r.sourcePath} was NOT recorded as a new version of ${a.id} "${a.title}": ${r.message}. ` +
      visible + (ended ? "" : " Change the page so it no longer proposes that approach (the next save is checked again), or ask your pair.");
  }
  return `⚠ A save to ${r.sourcePath} could not be recorded for ${a.id} "${a.title}": ${r.message}. ${visible}`;
}

function refusedLine(a: Artifact, r: PageFileWatchRefused, ended = false): string {
  return `- ${formatRefusedWatchLine(a, r, ended)}`;
}

/**
 * Format the selected notice refs (see undeliveredFileWatchRefs and the
 * check_feedback view's claim lane). A ref names its exact notices; one that
 * changed since the ref was taken is skipped (it stays for the next poll).
 * A refusal on a version that is no longer open (superseded by a manual
 * revise, resolved) is consumed WITHOUT being reported: "your pair still sees
 * vN" would no longer be true (review P3-5a).
 */
export function collectPageWatchNotices(
  artifacts: readonly Artifact[],
  refs: readonly FileWatchNoticeRef[],
  comments: readonly Comment[] = [],
): PageWatchNotices {
  const byId = new Map(artifacts.map((a) => [a.id, a]));
  const commentsById = new Map(comments.map((c) => [c.id, c]));
  const out: FileWatchNoticeRef[] = [];
  const lines: string[] = [];
  const endedLines: string[] = [];
  const structured: Array<Record<string, unknown>> = [];
  for (const ref of refs) {
    const a = byId.get(ref.artifactId);
    if (!a || a.type !== "page") continue;
    const fw = readFileWatch(a.fileWatch);
    const stored = fw.recorded && !fw.recorded.delivered && fw.recorded.at === ref.recordedAt ? fw.recorded : undefined;
    // #727 — an orphan entry recorded for this version is stale once the
    // human re-anchored that comment onto this version or a later one.
    const recorded = stored
      ? { ...stored, orphaned: stored.orphaned.filter((o) => !reanchoredAtOrAfter(commentsById.get(o.commentId), a.version)) }
      : undefined;
    const refusedLive = fw.refused && !fw.refused.delivered && fw.refused.at === ref.refusedAt && fw.refused.digest === ref.refusedDigest ? fw.refused : undefined;
    if (!recorded && !refusedLive) continue;
    out.push({
      artifactId: a.id,
      ...(recorded ? { recordedAt: recorded.at } : {}),
      ...(refusedLive ? { refusedAt: refusedLive.at, refusedDigest: refusedLive.digest } : {}),
    });
    const refused = refusedLive && !isClosedArtifactStatus(a.status) ? refusedLive : undefined;
    if (recorded) {
      lines.push(recordedLine(a, recorded));
      endedLines.push(recordedLine(a, recorded, true));
      structured.push({
        kind: "recorded",
        artifactId: a.id,
        version: a.version,
        sourcePath: recorded.sourcePath,
        fromArtifactId: recorded.fromArtifactId,
        fromVersion: recorded.fromVersion,
        carriedCount: recorded.carriedCount,
        orphaned: recorded.orphaned,
        ...(recorded.orphanedOverflow ? { orphanedOverflow: recorded.orphanedOverflow } : {}),
      });
    }
    if (refused) {
      lines.push(refusedLine(a, refused));
      endedLines.push(refusedLine(a, refused, true));
      structured.push({
        kind: "refused",
        artifactId: a.id,
        version: a.version,
        sourcePath: refused.sourcePath,
        cause: refused.cause,
        message: refused.message,
        ...(refused.concept ? { concept: refused.concept } : {}),
      });
    }
  }
  const prose = lines.length > 0 ? `📄 Page file watch (${lines.length}):\n${lines.join("\n")}` : "";
  const endedProse = endedLines.length > 0 ? `📄 Page file watch (${endedLines.length}):\n${endedLines.join("\n")}` : "";
  return { refs: out, prose, endedProse, structured };
}
