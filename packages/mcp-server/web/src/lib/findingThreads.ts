import type { Artifact, Comment, CommentTarget } from "@deeppairing/shared";

/**
 * Comments on findings are anchored by position (finding 2, evidence 1), and a
 * revision can reorder, replace or drop findings. Before an earlier version's
 * thread is shown under a current finding, match the two by their content.
 */

/** A finding, or a debrief or explainer section (the same comment anchors). */
export type FindingLike = { title?: unknown; detail?: unknown; evidence?: unknown };

const text = (v: unknown): string => (typeof v === "string" ? v.trim().replace(/\s+/g, " ") : "");

/** The one index in `to` holding what `from[index]` holds, or undefined unless
 *  a key identifies exactly one item on both sides. Keys are tried in order. */
function matchIndex<T>(from: readonly T[], index: number, to: readonly T[], keys: Array<(item: T) => string>): number | undefined {
  const item = from[index];
  if (item === undefined) return undefined;
  for (const key of keys) {
    const want = key(item);
    if (!want || from.filter((x) => key(x) === want).length !== 1) continue;
    const hits = to.flatMap((x, i) => (key(x) === want ? [i] : []));
    if (hits.length === 1) return hits[0];
  }
  return undefined;
}

const evidenceList = (f: FindingLike | undefined): unknown[] => (Array.isArray(f?.evidence) ? f.evidence : f?.evidence ? [f.evidence] : []);
const evidenceKey = (e: unknown): string => {
  if (typeof e === "string") return text(e);
  const o = (e ?? {}) as { filePath?: unknown; lineStart?: unknown; snippet?: unknown; locator?: { kind?: unknown; value?: unknown } };
  const parts = [text(o.filePath), typeof o.lineStart === "number" ? String(o.lineStart) : "", typeof o.snippet === "string" ? o.snippet : "", text(o.locator?.kind), text(o.locator?.value)];
  return parts.some(Boolean) ? JSON.stringify(parts) : "";
};

export interface EarlierThread {
  key: string;
  /** The finding it was posted on, as that version titled it. */
  title: string | null;
  version?: number;
  comments: Comment[];
}

/**
 * `placed`: every comment that belongs somewhere on `artifact`, with finding
 * and evidence positions translated to this version (target.artifactId still
 * names the version it was posted on). `earlier`: comments on findings or
 * evidence this version doesn't have.
 */
export function placeFindingComments(
  artifact: Artifact,
  artifacts: readonly Artifact[],
  comments: readonly Comment[],
  /** The findings (or sections) of one version, in display order. */
  read: (a: Artifact) => readonly FindingLike[],
): { placed: Comment[]; earlier: EarlierThread[] } {
  const placed: Comment[] = [];
  const earlier = new Map<string, EarlierThread>();
  const findingsOf = new Map<string, readonly FindingLike[]>();
  const findings = (a: Artifact): readonly FindingLike[] => {
    let list = findingsOf.get(a.id);
    if (!list) findingsOf.set(a.id, (list = a.type === artifact.type ? read(a) : []));
    return list;
  };
  for (const c of comments) {
    const at = c.target?.findingIndex;
    if (at == null || c.target.artifactId === artifact.id) {
      placed.push(c);
      continue;
    }
    const source = artifacts.find((a) => a.id === c.target.artifactId);
    const from = source ? findings(source) : [];
    const to = findings(artifact);
    const findingIndex = matchIndex(from, at, to, [(f) => text(f.title), (f) => text(f.detail)]);
    const ev = c.target.evidenceIndex;
    const evidenceIndex = ev == null || findingIndex === undefined
      ? undefined
      : matchIndex(evidenceList(from[at]), ev, evidenceList(to[findingIndex]), [evidenceKey]);
    if (findingIndex !== undefined && (ev == null || evidenceIndex !== undefined)) {
      const target: CommentTarget = { ...c.target, findingIndex, ...(ev == null ? {} : { evidenceIndex }) };
      placed.push({ ...c, target });
      continue;
    }
    const key = `${c.target.artifactId}:${at}`;
    const group = earlier.get(key) ?? {
      key,
      title: text(from[at]?.title) || text(from[at]?.detail) || null,
      version: source?.version,
      comments: [],
    };
    group.comments.push(c);
    earlier.set(key, group);
  }
  return { placed, earlier: [...earlier.values()] };
}
