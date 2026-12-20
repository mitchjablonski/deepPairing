import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Artifact } from "@deeppairing/shared";
import { FileStore } from "../file-store.js";
import { mergedVerdictCount, VERDICT_COUNT_FILE } from "../merge-verdict-count.js";

let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "dp-merge-count-")); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

const note = (id: string) => ({ id, author: "human", parentCommentId: null, target: { artifactId: "a" }, content: "note", createdAt: "t" });
const verdict = (id: string, content = "Rejected: no") => ({
  ...note(id), target: { artifactId: "a", sectionId: "verdict", findingIndex: 0 }, content,
});
const findingContent = (detail: string) => ({
  summary: "Review findings",
  findings: [{ title: "Cache behavior", category: "Correctness", detail, significance: "high", evidence: [{ filePath: "cache.ts", lineStart: 9, snippet: "readCache()", explanation: "Cache lookup" }] }],
});

function research(sessionId: string, overrides: Partial<Artifact> = {}): Artifact {
  return {
    id: "a", sessionId, type: "research", title: "Cache review", version: 1, parentId: null,
    status: "approved", content: findingContent("Preserve the existing cache."), agentReasoning: null,
    createdAt: "2026-08-20T10:00:00.000Z", updatedAt: "2026-08-20T10:00:05.000Z",
    ...overrides,
  };
}

function side(name: string, rows: unknown[] | undefined, count?: unknown, artifacts?: Artifact[]): string {
  const dir = path.join(root, name);
  fs.mkdirSync(dir);
  if (rows) fs.writeFileSync(path.join(dir, "comments.json"), JSON.stringify(rows));
  if (count !== undefined) fs.writeFileSync(path.join(dir, VERDICT_COUNT_FILE), JSON.stringify(count));
  if (artifacts) fs.writeFileSync(path.join(dir, "artifacts.json"), JSON.stringify(artifacts));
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
    const rejection = { ...verdict("f"), sessionId: "from", acknowledged: true, createdAt: "2026-08-20T10:00:06.000Z" };
    fs.writeFileSync(path.join(from, "comments.json"), JSON.stringify([rejection]));
    fs.writeFileSync(path.join(from, "artifacts.json"), JSON.stringify([research("from")]));
    fs.writeFileSync(path.join(into, "comments.json"), "[]");

    const count = mergedVerdictCount(from, into);
    expect(count).toBe(1);
    fs.writeFileSync(path.join(into, VERDICT_COUNT_FILE), JSON.stringify(count));
    fs.writeFileSync(path.join(into, "artifacts.json"), JSON.stringify([research("into")]));
    expect(() => postingState(into)).toThrow(/finding verdicts/i);

    fs.writeFileSync(path.join(into, "comments.json"), JSON.stringify([{ ...rejection, sessionId: "into" }]));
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
    ["a source comment without a target would disappear on collision", [{ ...note("n"), target: undefined }], undefined, [note("n")], undefined],
    ["a target comment has an empty artifact target", [note("n")], undefined, [{ ...note("n"), target: { artifactId: "" } }], undefined],
    ["the same verdict was recorded under another format", [{ ...verdict("v"), findingTriageVersion: 1 }], 1, [verdict("v")], 1],
    ["a different verdict holds the same id", [verdict("v")], 1, [verdict("v", "Approved")], 1],
    ["an ordinary note holds the verdict's id", [verdict("v")], undefined, [note("v")], undefined],
  ])("is incomplete when %s", (_name, from, fromCount, into, intoCount) => {
    expect(mergedVerdictCount(side("from", from, fromCount), side("into", into, intoCount))).toEqual({ incomplete: true });
  });
});

describe("the original owner and artifact of a merged verdict", () => {
  it.each<[keyof Artifact, Partial<Artifact>]>([
    ["type", { type: "plan" }],
    ["version", { version: 2 }],
    ["content", { content: findingContent("Replace the cache with a new one.") }],
    ["parentId", { parentId: "earlier" }],
  ])("is incomplete when artifacts share an ID but differ in %s", (_field, changes) => {
    const from = side("from", [{ ...verdict("f", "Approved"), sessionId: "from" }], 1, [research("from")]);
    const into = side("into", [{ ...verdict("i"), sessionId: "into" }], 1, [research("into", changes)]);
    expect(mergedVerdictCount(from, into)).toEqual({ incomplete: true });
  });

  it("checks a conflicting anchor even when only the target recorded a verdict", () => {
    const from = side("from", [], undefined, [
      research("from", { content: findingContent("Replace the cache with a new one.") }),
      research("from", { id: "latest", version: 2, parentId: "a" }),
    ]);
    const into = side("into", [verdict("i")], 1, [research("into")]);
    expect(mergedVerdictCount(from, into)).toEqual({ incomplete: true });
  });

  it("is incomplete when duplicate source artifacts would both lose to the target artifact", () => {
    const from = side("from", [verdict("f")], 1, [research("from"), research("from")]);
    const into = side("into", [], undefined, [research("into")]);
    expect(mergedVerdictCount(from, into)).toEqual({ incomplete: true });
  });

  it("is incomplete when an intermediate artifact collision disconnects a verdict from its successor", () => {
    const from = side("from", [verdict("f")], 1, [
      research("from", { status: "superseded" }),
      research("from", { id: "middle", version: 2, parentId: "a", status: "superseded" }),
      research("from", { id: "latest", version: 3, parentId: "middle" }),
    ]);
    const into = side("into", [], undefined, [research("into", { id: "middle", version: 2 })]);
    expect(mergedVerdictCount(from, into)).toEqual({ incomplete: true });
  });

  it.each([
    { description: "blocks opposing votes joined by split intermediate versions", complete: false, expected: { incomplete: true } },
    { description: "counts opposing votes on an equivalent complete chain", complete: true, expected: 2 },
  ])("$description", ({ complete, expected }) => {
    const ids = ["a", "m1", "m2", "b"];
    const chain = (owner: string) => ids.map((id, index) => research(owner, {
      id, version: index + 1, parentId: ids[index - 1] ?? null, status: id === "b" ? "approved" : "superseded",
    }));
    const rejection = { ...verdict("f"), sessionId: "from", createdAt: "2026-08-20T10:00:06.000Z" };
    const approval = verdict("i", "Approved");
    const laterApproval = {
      ...approval, target: { ...approval.target, artifactId: "b" }, sessionId: "into", createdAt: "2026-08-20T10:00:12.000Z",
    };
    const from = side("from", [rejection], 1, chain("from").filter(card => complete || card.id !== "m2"));
    const into = side("into", [laterApproval], 1, chain("into").filter(card => complete || card.id !== "m1"));
    expect(mergedVerdictCount(from, into)).toEqual(expected);
  });

  it("blocks a target approval without its card from overriding the source rejection", () => {
    const rejection = { ...verdict("f"), sessionId: "from", createdAt: "2026-08-20T10:00:06.000Z" };
    const approval = { ...verdict("i", "Approved"), sessionId: "into", createdAt: "2026-08-20T10:00:12.000Z" };
    const from = side("from", [rejection], 1, [research("from")]);
    const into = side("into", [approval], 1, []);
    expect(mergedVerdictCount(from, into)).toEqual({ incomplete: true });
  });

  it("accepts equivalent research artifacts with their original owners and different statuses", () => {
    const from = side("from", [{ ...verdict("f"), sessionId: "from" }], 1, [research("from", { status: "draft" })]);
    const into = side("into", [], undefined, [research("into")]);
    expect(mergedVerdictCount(from, into)).toBe(1);
  });

  it.each(["from", "into"] as const)("is incomplete when the verdict in %s names the other session", (foreignSide) => {
    const from = side("from", [{ ...verdict("f"), sessionId: foreignSide === "from" ? "into" : "from" }], 1);
    const into = side("into", [{ ...verdict("i"), sessionId: foreignSide === "into" ? "from" : "into" }], 1);
    expect(mergedVerdictCount(from, into)).toEqual({ incomplete: true });
  });

  it.each(["from", "into"] as const)("is incomplete when an artifact in %s names a foreign session", (sideWithCard) => {
    const cards = [research("foreign")];
    const from = side("from", [verdict("v")], 1, sideWithCard === "from" ? cards : []);
    const into = side("into", [], undefined, sideWithCard === "into" ? cards : []);
    expect(mergedVerdictCount(from, into)).toEqual({ incomplete: true });
  });

  it("ignores an unrelated artifact collision outside the voted thread", () => {
    const from = side("from", [verdict("v")], 1, [research("from"), research("from", { id: "other" })]);
    const into = side("into", [], undefined, [research("into", { id: "other", version: 2 })]);
    expect(mergedVerdictCount(from, into)).toBe(1);
  });

  it.each(["from", "into"] as const)("rescues comments and an artifact split across sessions when the artifact is in %s", (artifactSide) => {
    const commentSide = artifactSide === "from" ? "into" : "from";
    const from = side("from", commentSide === "from" ? [note("n"), verdict("f")] : [], undefined,
      artifactSide === "from" ? [research("from")] : undefined);
    const into = side("into", commentSide === "into" ? [note("n"), verdict("i")] : [], undefined,
      artifactSide === "into" ? [research("into")] : undefined);
    expect(mergedVerdictCount(from, into)).toBe(1);
  });
});
