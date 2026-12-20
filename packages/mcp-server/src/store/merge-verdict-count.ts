import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { readFindingVerdict, type Artifact, type Comment } from "@deeppairing/shared";
import { isFindingTriage, MergeableCommentFields, parseFindingTriageFloor } from "./file-store.js";

export const VERDICT_COUNT_FILE = "finding-verdict-count.json";

function readFloor(dir: string): number | null {
  try { return parseFindingTriageFloor(fs.readFileSync(path.join(dir, VERDICT_COUNT_FILE), "utf8")); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw error;
  }
}

function rowsOf<T>(dir: string, file: string): T[] {
  try {
    const rows: unknown = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
    if (!Array.isArray(rows)) throw new Error(`Cannot merge ${file}: expected a JSON array`);
    return rows;
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

/** Check original owners before the CLI remaps session ids. A repeated id
 * could also be a second copy of one verdict hiding a missing rejection. */
function validComments(rows: Comment[], dir: string): boolean {
  const owner = path.basename(dir);
  return rows.every(row => MergeableCommentFields.safeParse(row).success &&
    (row.sessionId === undefined || row.sessionId === owner)) &&
    new Set(rows.map(row => row.id)).size === rows.length;
}

/** The destination wins artifact id collisions. A different finding at the
 * same index would inherit another card's vote. A changed intermediate parent
 * can also disconnect a rejection from the version it applies to. Check both
 * original chains, leaving unrelated threads and one-sided records alone. */
function compatibleThreads(fromDir: string, intoDir: string, incoming: Comment[], retained: Comment[]): boolean {
  const approvals = new Set<string>();
  const withheld = new Set<string>();
  function readSide(dir: string, votes: Comment[]) {
    const anchors = new Set<string>();
    for (const vote of votes) {
      const id = vote.target.artifactId;
      anchors.add(id);
      const verdict = readFindingVerdict(vote);
      if (verdict) (verdict === "approved" ? approvals : withheld).add(id);
    }
    return { owner: path.basename(dir), cards: rowsOf<Artifact>(dir, "artifacts.json"), anchors };
  }
  const sources = [readSide(fromDir, incoming), readSide(intoDir, retained)];
  const links = new Map<string, string[]>();
  const link = (a: string, b: string) => {
    const adjacent = links.get(a);
    if (adjacent) adjacent.push(b);
    else links.set(a, [b]);
  };
  for (const { cards } of sources) {
    for (const card of cards) {
      if (typeof card?.id !== "string" || typeof card.parentId !== "string") continue;
      link(card.id, card.parentId);
      link(card.parentId, card.id);
    }
  }
  const related = new Set<string>();
  const contested: string[][] = [];
  for (const { anchors } of sources) {
    for (const anchor of anchors) {
      if (related.has(anchor)) continue;
      // Set iteration visits each newly discovered revision once.
      const thread = new Set([anchor]);
      for (const id of thread) {
        related.add(id);
        for (const neighbor of links.get(id) ?? []) thread.add(neighbor);
      }
      const ids = [...thread];
      if (ids.some(id => approvals.has(id)) && ids.some(id => withheld.has(id))) contested.push(ids);
    }
  }
  const byId = new Map<string, Artifact>();
  for (const { owner, cards, anchors } of sources) {
    const seen = new Set<string>();
    for (const card of cards) {
      if (!related.has(card?.id)) continue;
      if (seen.has(card.id) || (card.sessionId !== undefined && card.sessionId !== owner)) return false;
      seen.add(card.id);
      const prior = byId.get(card.id);
      if (prior && (card.type !== prior.type || card.version !== prior.version ||
          card.parentId !== prior.parentId || !isDeepStrictEqual(card.content, prior.content))) return false;
      byId.set(card.id, card);
    }
    // An orphan approval must not supersede a rejection just because the
    // merge supplied the missing card or joined two partial histories.
    for (const ids of contested) {
      if (ids.some(id => anchors.has(id)) && !ids.every(id => seen.has(id))) return false;
    }
  }
  return true;
}

/**
 * What the merged session must record about its saved verdicts, so merging
 * can't turn "a rejection is missing" into "nothing was rejected".
 * Returns the count to expect, or `incomplete` when a verdict is missing on
 * either side or the merge itself would drop one. Undefined: no verdicts.
 * Caller holds both flush locks and writes this BEFORE any merged records, so
 * stopping partway leaves fewer verdicts than expected and blocks posting.
 */
export function mergedVerdictCount(fromDir: string, intoDir: string): number | { incomplete: true } | undefined {
  const fromFloor = readFloor(fromDir);
  const intoFloor = readFloor(intoDir);
  const from = rowsOf<Comment>(fromDir, "comments.json");
  const into = rowsOf<Comment>(intoDir, "comments.json");
  if (fromFloor === null || intoFloor === null ||
      !validComments(from, fromDir) || !validComments(into, intoDir)) return { incomplete: true };
  const incoming = from.filter(isFindingTriage);
  const retained = into.filter(isFindingTriage);
  if (incoming.length < fromFloor || retained.length < intoFloor) return { incomplete: true };
  if (!incoming.length && !retained.length) return undefined;
  if (!compatibleThreads(fromDir, intoDir, incoming, retained)) return { incomplete: true };

  const intoById = new Map(into.map((row) => [row.id, row]));
  const identity = (row: Comment) => [row.target, row.content, row.createdAt, row.findingTriageVersion];
  let count = retained.length;
  for (const row of incoming) {
    const existing = intoById.get(row.id);
    if (!existing) count++;
    // The target wins a collision, so a different verdict would disappear.
    else if (!isFindingTriage(existing) || !isDeepStrictEqual(identity(existing), identity(row))) return { incomplete: true };
  }
  return count;
}
