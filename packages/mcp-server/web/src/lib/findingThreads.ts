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

const evidenceList = (f: FindingLike | undefined): unknown[] => (Array.isArray(f?.evidence) ? f.evidence : f?.evidence ? [f.evidence] : []);
const num = (v: unknown): string => (typeof v === "number" ? String(v) : "");
const evidenceKey = (e: unknown): string => {
  if (typeof e === "string") return text(e);
  const o = (e ?? {}) as { filePath?: unknown; lineStart?: unknown; lineEnd?: unknown; snippet?: unknown; locator?: { kind?: unknown; value?: unknown; href?: unknown } };
  const parts = [text(o.filePath), num(o.lineStart), num(o.lineEnd), typeof o.snippet === "string" ? o.snippet : "", text(o.locator?.kind), text(o.locator?.value), text(o.locator?.href)];
  return parts.some(Boolean) ? JSON.stringify(parts) : "";
};

/** What a piece of evidence points at, whatever it quotes from it. */
const subjectOf = (e: unknown): string => {
  if (typeof e === "string") return text(e);
  const o = (e ?? {}) as { filePath?: unknown; snippet?: unknown; locator?: { value?: unknown; href?: unknown } };
  return text(o.filePath) || text(o.locator?.href) || text(o.locator?.value) || text(o.snippet);
};

/** Everything a finding says except its title (and links to other findings,
 *  which are positions), with keys in a fixed order. */
const substance = (f: FindingLike): string =>
  JSON.stringify(f, (key, v: unknown) => {
    if (key === "" && v) {
      const { title: _title, relatedFindings: _related, ...rest } = v as Record<string, unknown>;
      v = rest;
    }
    if (!v || typeof v !== "object" || Array.isArray(v)) return v;
    return Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)));
  });

/**
 * Where a finding went. One that says exactly the same thing is the same
 * finding, renamed or not. A finding that kept its title, most of its text and
 * the place it points at still carries its conversation, but not its verdict:
 * approval was given on what it said then.
 */
function matchFinding(from: readonly FindingLike[], at: number, to: readonly FindingLike[], verdict: boolean): number | undefined {
  const title = (f: FindingLike) => text(f.title);
  const exact = matchIndex(from, at, to, [substance, (f) => JSON.stringify([title(f), substance(f)])]);
  if (exact !== undefined || verdict) return exact;
  const i = matchIndex(from, at, to, [title]);
  if (i === undefined) return undefined;
  const [old, now] = [from[at]!, to[i]!];
  const detail = text(old.detail);
  // Another finding says it now, so this title alone decides nothing.
  if (detail && to.some((f, n) => n !== i && text(f.detail) === detail)) return undefined;
  const [was, is] = [evidenceList(old).map(subjectOf), evidenceList(now).map(subjectOf)];
  const samePlace = !was.length || !is.length || was.some((x) => x && is.includes(x));
  return samePlace && overlap(detail, text(now.detail)) >= REWORDED ? i : undefined;
}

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
