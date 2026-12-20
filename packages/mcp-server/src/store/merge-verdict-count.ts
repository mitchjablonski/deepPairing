import fs from "node:fs";
import path from "node:path";
import { isFindingTriage, parseFindingTriageFloor } from "./file-store.js";

export const VERDICT_COUNT_FILE = "finding-verdict-count.json";

function readFloor(dir: string): number | null {
  try { return parseFindingTriageFloor(fs.readFileSync(path.join(dir, VERDICT_COUNT_FILE), "utf8")); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw error;
  }
}

function rowsOf(dir: string): any[] {
  try { return JSON.parse(fs.readFileSync(path.join(dir, "comments.json"), "utf8")) as any[]; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

const isVerdict = (row: any): boolean => !!row?.target && isFindingTriage(row);

/** Every row has its own usable id. Otherwise a count of rows proves nothing:
 * a second copy of one verdict could stand in for another that is missing. */
function hasDistinctIds(rows: any[]): boolean {
  return rows.every((row) => typeof row?.id === "string" && row.id) && new Set(rows.map((row) => row.id)).size === rows.length;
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
  const from = rowsOf(fromDir);
  const into = rowsOf(intoDir);
  const votesIn = (rows: any[]) => rows.filter(isVerdict).length;
  if (
    fromFloor === null || intoFloor === null || !hasDistinctIds(from) || !hasDistinctIds(into) ||
    votesIn(from) < fromFloor || votesIn(into) < intoFloor
  ) return { incomplete: true };

  const intoById = new Map(into.map((row) => [row.id, row]));
  const identity = (row: any) => JSON.stringify([row.target, row.content, row.createdAt, row.findingTriageVersion]);
  let count = votesIn(into);
  for (const row of from.filter(isVerdict)) {
    const existing = intoById.get(row.id);
    if (!existing) count++;
    // The target wins a collision, so a different verdict would disappear.
    else if (!isVerdict(existing) || identity(existing) !== identity(row)) return { incomplete: true };
  }
  return count || undefined;
}
