import type { Artifact, Comment, CommentTarget } from "@deeppairing/shared";

/**
 * Comments on findings are anchored by position (finding 2, evidence 1), and a
 * revision can reorder, replace or drop findings. Before an earlier version's
 * thread is shown under a current finding, match the two by their content.
 */

/** A finding, or a debrief or explainer section (the same comment anchors). */
export type FindingLike = { title?: unknown; detail?: unknown; evidence?: unknown };

const text = (v: unknown): string => (typeof v === "string" ? v.trim().replace(/\s+/g, " ") : "");

/** Share of words two texts have in common (1 = the same words). */
function overlap(a: string, b: string): number {
  const words = (s: string) => new Set(s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean));
  const [x, y] = [words(a), words(b)];
  return [...x].filter((w) => y.has(w)).length / Math.max(x.size, y.size, 1);
}
/** A reworded finding still counts as the same one from this much overlap. */
const REWORDED = 0.6;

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

/**
 * Where a finding went. Its text decides, not its title: a title can be reused
 * for something else. A finding that kept its title and most of its text still
 * carries its conversation, but not its verdict, which was given on the old text.
 */
function matchFinding(from: readonly FindingLike[], at: number, to: readonly FindingLike[], verdict: boolean): number | undefined {
  const detail = (f: FindingLike) => text(f.detail);
  const exact = matchIndex(from, at, to, [detail, (f) => JSON.stringify([text(f.title), detail(f)])]);
  if (exact !== undefined || verdict) return exact;
  const old = from[at];
  // The same text is still here, only not uniquely: ambiguous.
  if (!old || to.some((f) => detail(f) === detail(old))) return undefined;
  const byTitle = matchIndex(from, at, to, [(f) => text(f.title)]);
  return byTitle !== undefined && overlap(detail(old), detail(to[byTitle]!)) >= REWORDED ? byTitle : undefined;
}

const evidenceList = (f: FindingLike | undefined): unknown[] => (Array.isArray(f?.evidence) ? f.evidence : f?.evidence ? [f.evidence] : []);
const num = (v: unknown): string => (typeof v === "number" ? String(v) : "");
const evidenceKey = (e: unknown): string => {
  if (typeof e === "string") return text(e);
  const o = (e ?? {}) as { filePath?: unknown; lineStart?: unknown; lineEnd?: unknown; snippet?: unknown; locator?: { kind?: unknown; value?: unknown; href?: unknown } };
  const parts = [text(o.filePath), num(o.lineStart), num(o.lineEnd), typeof o.snippet === "string" ? o.snippet : "", text(o.locator?.kind), text(o.locator?.value), text(o.locator?.href)];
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
    const findingIndex = matchFinding(from, at, to, c.target.sectionId === "verdict");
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
