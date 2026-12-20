import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FileStore } from "../file-store.js";
import { mergedVerdictCount, VERDICT_COUNT_FILE } from "../merge-verdict-count.js";

let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "dp-merge-count-")); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

const note = (id: string) => ({ id, author: "human", parentCommentId: null, target: { artifactId: "a" }, content: "note", createdAt: "t" });
const verdict = (id: string, content = "Rejected: no") => ({
  ...note(id), target: { artifactId: "a", sectionId: "verdict", findingIndex: 0 }, content,
});
function side(name: string, rows: unknown[] | undefined, count?: unknown): string {
  const dir = path.join(root, name);
  fs.mkdirSync(dir);
  if (rows) fs.writeFileSync(path.join(dir, "comments.json"), JSON.stringify(rows));
  if (count !== undefined) fs.writeFileSync(path.join(dir, VERDICT_COUNT_FILE), JSON.stringify(count));
  return dir;
}

/** A fresh reader of a session holding an approved card and the given rows. */
function postingState(dir: string) {
  const store = new FileStore(path.dirname(path.dirname(path.dirname(dir))), path.basename(dir));
  try { return store.getReviewPostState(); } finally { store.dispose(); }
}

describe("stopping a merge partway", () => {
  it("blocks posting after the count alone, and keeps the vote once comments land", () => {
    const sessions = path.join(root, ".deeppairing", "sessions");
    fs.mkdirSync(sessions, { recursive: true });
    const [from, into] = ["from", "into"].map((name) => path.join(sessions, name)) as [string, string];
    for (const dir of [from, into]) fs.mkdirSync(dir);
    const rejection = { ...verdict("f"), sessionId: "into", acknowledged: true, createdAt: "2026-08-20T10:00:06.000Z" };
    fs.writeFileSync(path.join(from, "comments.json"), JSON.stringify([rejection]));
    fs.writeFileSync(path.join(into, "comments.json"), "[]");

    const count = mergedVerdictCount(from, into);
    fs.writeFileSync(path.join(into, VERDICT_COUNT_FILE), JSON.stringify(count));
    expect(() => postingState(into)).toThrow(/finding verdicts/i);

    fs.writeFileSync(path.join(into, "comments.json"), JSON.stringify([rejection]));
    expect(postingState(into).findingVerdicts?.map((c) => c.id)).toEqual(["f"]);
  });
});

describe("the verdict count a merged session must expect", () => {
  it.each<[string, unknown[] | undefined, unknown, unknown[] | undefined, unknown, unknown]>([
    ["adds verdicts from both sides", [verdict("f"), note("n")], 1, [verdict("i")], 1, 2],
    ["counts a legacy verdict beside a counted one", [verdict("f")], undefined, [verdict("i")], 1, 2],
    ["counts an already merged verdict once", [verdict("v")], 1, [verdict("v")], 1, 1],
    ["expects a verdict even when neither side had a count", [verdict("f")], undefined, [note("n")], undefined, 1],
    ["writes nothing when nobody voted", [note("f")], undefined, [note("n")], undefined, undefined],
    ["writes nothing when neither has comments", undefined, undefined, undefined, undefined, undefined],
  ])("%s", (_name, from, fromCount, into, intoCount, expected) => {
    expect(mergedVerdictCount(side("from", from, fromCount), side("into", into, intoCount))).toEqual(expected);
  });

  it.each<[string, unknown[] | undefined, unknown, unknown[] | undefined, unknown]>([
    ["the source was marked incomplete", [note("n")], { incomplete: true }, [], undefined],
    ["the target was marked incomplete", [note("n")], undefined, [], { incomplete: true }],
    ["the source is short of its count", [verdict("f")], 2, [], undefined],
    ["the source lost its comments file", undefined, 1, [], undefined],
    ["source verdicts would hide a shortage in the target", [verdict("f")], 1, [], 1],
    ["a source row has no id and would be skipped", [{ ...verdict("f"), id: undefined }], undefined, [], undefined],
    ["two source copies of one verdict hide a missing one", [verdict("v", "Approved"), verdict("v", "Approved")], 2, [verdict("v", "Approved")], 1],
    ["two target copies of one verdict hide a missing one", [], undefined, [verdict("v"), verdict("v")], 2],
    ["a target row has no id", [note("n")], undefined, [{ ...verdict("f"), id: "" }], undefined],
    ["the same verdict was recorded under another format", [{ ...verdict("v"), findingTriageVersion: 1 }], 1, [verdict("v")], 1],
    ["a different verdict holds the same id", [verdict("v")], 1, [verdict("v", "Approved")], 1],
    ["an ordinary note holds the verdict's id", [verdict("v")], undefined, [note("v")], undefined],
  ])("is incomplete when %s", (_name, from, fromCount, into, intoCount) => {
    expect(mergedVerdictCount(side("from", from, fromCount), side("into", into, intoCount))).toEqual({ incomplete: true });
  });
});
