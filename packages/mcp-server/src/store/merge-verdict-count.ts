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

/**
 * What the merged session must record about its saved verdicts, so merging
 * can't turn "a rejection is missing" into "nothing was rejected".
 * Returns the count to expect, or `incomplete` when a verdict is missing on
 * either side or the merge itself would drop one. Undefined: nothing to write.
 * Caller holds both flush locks and writes this BEFORE any merged records.
 */
export function mergedVerdictCount(fromDir: string, intoDir: string): number | { incomplete: true } | undefined {
  const fromFloor = readFloor(fromDir);
  const intoFloor = readFloor(intoDir);
  const from = rowsOf(fromDir);
  const into = rowsOf(intoDir);
  const intoById = new Map(into.map((row) => [row?.id, row]));
  const votesIn = (rows: any[]) => rows.filter(isVerdict).length;
  const vote = (row: any) => JSON.stringify([row.target, row.content, row.createdAt]);

  let added = 0;
  let lost = fromFloor === null || intoFloor === null ||
    votesIn(from) < fromFloor || votesIn(into) < intoFloor;
  for (const row of from) {
    // The merge skips a row it can't identify; it may have been a rejection.
    if (typeof row?.id !== "string" || !row.id) { lost = true; continue; }
    if (!isVerdict(row)) continue;
    const existing = intoById.get(row.id);
    if (!existing) added++;
    // The target wins a collision, so a different verdict would disappear.
    else if (!isVerdict(existing) || vote(existing) !== vote(row)) lost = true;
  }
  if (lost) return { incomplete: true };
  return fromFloor || intoFloor ? votesIn(into) + added : undefined;
}
