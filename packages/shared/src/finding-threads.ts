import type { Artifact } from "./schemas/artifact.js";
import type { Comment, CommentTarget } from "./schemas/comment.js";

/** Read-only ownership evidence from a verified, single-session snapshot. */
export interface ArtifactThreadScope {
  readonly sessionId: string;
  readonly omittedOwnerIds: ReadonlySet<string>;
}

export function artifactThreadScope(artifacts: readonly Artifact[], sessionId: string): ArtifactThreadScope | null {
  if (!sessionId) return null;
  const omittedOwnerIds = new Set(artifacts.flatMap((artifact) =>
    artifact && typeof artifact.id === "string" && artifact.sessionId === undefined ? [artifact.id] : [],
  ));
  return omittedOwnerIds.size > 0 ? { sessionId, omittedOwnerIds } : null;
}

function threadOwner(artifact: Artifact, scope?: ArtifactThreadScope | null): string | undefined {
  if (artifact.sessionId !== undefined) return artifact.sessionId;
  return scope?.omittedOwnerIds.has(artifact.id) ? scope.sessionId : undefined;
}

/**
 * The ids in `id`'s version chain, from the displayed artifact back to the
 * root (id, parent, grandparent, … root). Comments are bucketed per-version by
 * `comment.target.artifactId` (a FileStore.targetKey invariant we must not
 * disturb), so after a supersede advances to v2, comments posted on v1 live
 * under v1's id and vanish. Walking the chain lets the READ side re-collect
 * them. Returns `[id]` when the artifact is unknown.
 */
export function chainArtifactIds(
  artifacts: readonly Artifact[], id: string, scope?: ArtifactThreadScope | null,
): string[] {
  const ids: string[] = [];
  let current = artifacts.find((a) => a.id === id);
  if (!current) return [id];
  const owner = threadOwner(current, scope);
  const seen = new Set<string>();
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    ids.push(current.id);
    if (!current.parentId) break;
    const parent = artifacts.find((a) => a.id === current!.parentId);
    if (!parent || threadOwner(parent, scope) !== owner) break;
    current = parent;
  }
  return ids;
}


/**
 * READ-side aggregation of a version chain's comments — the shared selector
 * every renderer uses so v1's comments render on v2. We do NOT re-parent
 * comments server-side or mutate `target.artifactId` (that breaks
 * FileStore.targetKey dedupe + thread-depth invariants and the agent's
 * check_feedback drain); we only gather them for display. Sorted by createdAt
 * so the merged thread stays chronological across versions.
 */
export function collectChainComments(
  artifacts: readonly Artifact[],
  comments: Record<string, Comment[]>,
  id: string,
  scope?: ArtifactThreadScope | null,
): Comment[] {
  const ids = chainArtifactIds(artifacts, id, scope);
  const root = scope ? artifacts.find((artifact) => artifact.id === id) : undefined;
  const owner = root ? threadOwner(root, scope) : undefined;
  const belongs = (comment: Comment) => comment.sessionId === undefined || comment.sessionId === owner;
  // Preserve the original bucket when no ancestors or foreign comments need
  // handling. Legacy comments with no owner still belong to the scoped thread.
  if (ids.length <= 1) {
    const bucket = comments[id] ?? [];
    return owner === undefined || bucket.every(belongs) ? bucket : bucket.filter(belongs);
  }
  const out: Comment[] = [];
  for (const cid of ids) {
    const list = comments[cid];
    if (list) out.push(...(owner === undefined ? list : list.filter(belongs)));
  }
  out.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  return out;
}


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

const findingTitle = (f: FindingLike) => text(f.title);

function exactFindingIndex(from: readonly FindingLike[], at: number, to: readonly FindingLike[]): number | undefined {
  return matchIndex(from, at, to, [substance, (f) => JSON.stringify([findingTitle(f), substance(f)])]);
}

/** Distinguish a changed or removed finding from an ambiguous exact match. */
export function matchFindingVerdict(
  from: readonly FindingLike[], at: number, to: readonly FindingLike[],
): { index?: number; ambiguousIndices?: number[] } {
  const index = exactFindingIndex(from, at, to);
  if (index !== undefined) return { index };
  if (from[at] === undefined) return {};
  const wanted = substance(from[at]);
  return { ambiguousIndices: to.flatMap((finding, i) => substance(finding) === wanted ? [i] : []) };
}

/**
 * A finding that kept its title, most of its text and the place it points at
 * may carry its conversation. Verdicts require an exact match.
 */
function matchFinding(from: readonly FindingLike[], at: number, to: readonly FindingLike[], verdict: boolean): number | undefined {
  const exact = exactFindingIndex(from, at, to);
  if (exact !== undefined || verdict) return exact;
  const i = matchIndex(from, at, to, [findingTitle]);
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

export type FindingVerdict = "approved" | "revised" | "rejected";

/** Only root triage records count. Ordinary comments and replies may use the same words. */
export function readFindingVerdict(comment: Comment): FindingVerdict | null {
  if (comment.author !== "human" || comment.parentCommentId != null ||
      comment.target?.sectionId !== "verdict" || comment.target.findingIndex == null ||
      comment.target.evidenceIndex != null || comment.target.lineStart != null) return null;
  const label = /^(approved|needs revision|rejected)(?:$|:| — finding #\d+$)/i.exec(comment.content)?.[1]?.toLowerCase();
  if (!label) return null;
  return label === "approved" ? "approved" : label === "rejected" ? "rejected" : "revised";
}

/** Latest human verdict on a finding. Across revisions, use placed comments. */
export function findingVerdict(comments: readonly Comment[], findingIndex: number): FindingVerdict | null {
  let latest: Comment | undefined;
  let verdict: FindingVerdict | null = null;
  for (const comment of comments) {
    if (comment.target?.findingIndex !== findingIndex || (latest && comment.createdAt < latest.createdAt)) continue;
    const value = readFindingVerdict(comment);
    if (!value) continue;
    latest = comment;
    verdict = value;
  }
  return verdict;
}
