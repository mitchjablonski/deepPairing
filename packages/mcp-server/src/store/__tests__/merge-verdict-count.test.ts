import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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

describe("the verdict count a merged session must expect", () => {
  it.each<[string, unknown[] | undefined, unknown, unknown[] | undefined, unknown, unknown]>([
    ["adds verdicts from both sides", [verdict("f"), note("n")], 1, [verdict("i")], 1, 2],
    ["counts a legacy verdict beside a counted one", [verdict("f")], undefined, [verdict("i")], 1, 2],
    ["counts an already merged verdict once", [verdict("v")], 1, [verdict("v")], 1, 1],
    ["writes nothing for sessions that never had a count", [verdict("f")], undefined, [note("n")], undefined, undefined],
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
    ["a different verdict holds the same id", [verdict("v")], 1, [verdict("v", "Approved")], 1],
    ["an ordinary note holds the verdict's id", [verdict("v")], undefined, [note("v")], undefined],
  ])("is incomplete when %s", (_name, from, fromCount, into, intoCount) => {
    expect(mergedVerdictCount(side("from", from, fromCount), side("into", into, intoCount))).toEqual({ incomplete: true });
  });
});
