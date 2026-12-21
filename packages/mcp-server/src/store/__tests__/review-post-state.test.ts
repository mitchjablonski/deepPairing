import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { FileStore } from "../file-store.js";
import { commentResolutionSnapshot } from "../comment-resolution.js";
import { SessionReviewConflictError } from "../session-records.js";
import { withGlobalStore, type GlobalStoreFixture } from "../../__tests__/global-store-fixture.js";
import { executeDurableReviewPost } from "../../github/durable-review-post.js";
import { authorizeDurableReview } from "../../github/authorized-durable-review.js";
import type { DurableReviewPostStore } from "../../github/durable-review-post.js";
import { reviewPostDigest } from "../review-post-journal.js";

let fx: GlobalStoreFixture;
beforeEach(() => { fx = withGlobalStore("dp-review-post-state-"); });
afterEach(() => fx.dispose());
const open = () => fx.track(new FileStore(fx.dir, "review"));
const file = (name = "artifacts.json") => path.join(fx.dir, ".deeppairing", "sessions", "review", name);
const commentBackups = () => fs.readdirSync(path.dirname(file())).filter(name => name.startsWith("comments.json.corrupt"));

function seed(approved = false) {
  const store = open();
  store.createArtifact({ id: "a", type: "research", title: "Original", content: { summary: "Reviewed text" } });
  if (approved) store.updateArtifactStatus("a", "approved", "ui_approve_button");
  store.forceFlush();
  return store;
}

describe("posting-specific fresh authorization state", () => {
  const triage = (store: FileStore, id: string, content = "Rejected: already handled") =>
    store.addComment({ id, artifactId: "a", author: "human", content, target: { sectionId: "verdict", findingIndex: 0 } });

  it("commits a late finding verdict before returning and does not dedupe a reversal by text", () => {
    const human = seed(true);
    const cli = open();
    human.addComment({ id: "ordinary", artifactId: "a", author: "human", content: "Review notes" });
    expect(triage(human, "first").findingTriageVersion).toBe(1);
    expect(cli.getReviewPostState().findingVerdicts.map(c => c.id)).toEqual(["first"]);
    triage(human, "second", "Approved");
    triage(human, "third");
    const snapshot = cli.getReviewPostState();
    expect(snapshot.findingVerdicts.map(c => c.id)).toEqual(["first", "second", "third"]);
    snapshot.findingVerdicts[2]!.content = "Approved";
    expect(open().getReviewPostState().findingVerdicts[2]!.content).toMatch(/^Rejected/);
    expect(open().getCommentsForArtifact("a").map(c => c.id)).toContain("ordinary");
  });

  it.each(["finding-verdict-count.json", "comments.json"])("leaves no hidden vote after a failed %s rename", (name) => {
    const store = seed(true);
    const rename = fs.renameSync;
    const spy = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (to === file(name)) throw new Error("forced rename failure");
      return rename(from, to);
    });
    try {
      expect(() => triage(store, "failed")).toThrow(/forced rename failure/);
    } finally {
      spy.mockRestore();
    }
    expect(store.getCommentsForArtifact("a")).toEqual([]);
    expect(open().getReviewPostState().findingVerdicts).toEqual([]);
    triage(store, "retry");
    expect(open().getReviewPostState().findingVerdicts.map(c => c.id)).toEqual(["retry"]);
  });

  it("refuses a cold read after interruption between floor reservation and vote commit", () => {
    const store = seed(true);
    triage(store, "first");
    fs.writeFileSync(file("finding-verdict-count.json"), "2");
    expect(() => open().getReviewPostState()).toThrow(/keep reviewing.*posting is blocked.*backup.*new approvals/i);
    expect(triage(store, "next").id).toBe("next");
    expect(fs.readFileSync(file("finding-verdict-count.json"), "utf8").trim()).toBe("3");
    expect(() => open().getReviewPostState()).toThrow(/finding verdicts/i);
  });

  it("returns the committed vote on lock cleanup failure and recovers it after the owner exits", () => {
    const store = seed(true);
    const lock = file(".flush.lock");
    const unlink = fs.unlinkSync;
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    const failCleanup = vi.spyOn(fs, "unlinkSync").mockImplementation((target) => {
      if (target === lock) throw Object.assign(new Error("test cleanup failure"), { code: "EIO" });
      return unlink(target);
    });
    try {
      const saved = triage(store, "committed");
      expect(saved.id).toBe("committed");
      expect(store.getCommentsForArtifact("a")).toEqual([saved]);
      expect(JSON.parse(fs.readFileSync(file("comments.json"), "utf8"))).toEqual([saved]);
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/verdict saved.*lock.*restart deepPairing/i), "EIO");
      expect(fs.existsSync(lock)).toBe(true);
    } finally {
      failCleanup.mockRestore();
      warn.mockRestore();
    }
    // Model a daemon restart with the PID of an exited child. Leave recovery
    // of the stranded lock to the next writer, including its ownership checks.
    const owner = JSON.parse(fs.readFileSync(lock, "utf8"));
    expect(owner.pid).toBe(process.pid);
    const exited = spawnSync(process.execPath, ["-e", ""]);
    expect(exited.status).toBe(0);
    fs.writeFileSync(lock, JSON.stringify({ ...owner, pid: exited.pid, processStartTime: null }));
    triage(open(), "next", "Approved");
    expect(fs.existsSync(lock)).toBe(false);
    expect(open().getReviewPostState().findingVerdicts.map(c => c.id)).toEqual(["committed", "next"]);
  });

  it("merges a second writer's verdict and each writer's pending notes exactly once", () => {
    const first = seed(true);
    const second = open();
    first.addComment({ id: "one", artifactId: "a", author: "human", content: "First note" });
    second.addComment({ id: "two", artifactId: "a", author: "human", content: "Second note" });
    triage(second, "reject");
    triage(first, "revise", "Needs revision");
    expect(second.getReviewPostState().findingVerdicts.map(c => c.id)).toEqual(["reject", "revise"]);
    expect(open().getCommentsForArtifact("a").map(c => c.id).sort()).toEqual(["one", "reject", "revise", "two"]);
  });

  it("does not acknowledge or retain a failed verdict write when another writer owns the lock", () => {
    const store = seed(true);
    fs.writeFileSync(file(".flush.lock"), "other writer owns this");
    try {
      expect(() => triage(store, "blocked")).toThrow(/lock busy/i);
      expect(store.getCommentsForArtifact("a")).toEqual([]);
    } finally {
      fs.unlinkSync(file(".flush.lock"));
    }
    expect(store.getReviewPostState().findingVerdicts).toEqual([]);
  });

  it("refuses a disappeared or changed verdict even if the remaining file parses", () => {
    const store = seed(true);
    const observer = open();
    const row = triage(store, "one");
    expect(observer.getReviewPostState().findingVerdicts).toHaveLength(1);
    for (const raw of [[], [{ ...row, content: "Approved" }], [row, row], [{ ...row, sessionId: "other" }]]) {
      fs.writeFileSync(file("comments.json"), JSON.stringify(raw));
      expect(() => store.getReviewPostState()).toThrow(/finding verdicts/i);
      expect(() => observer.getReviewPostState()).toThrow(/finding verdicts/i);
    }
    fs.writeFileSync(file("comments.json"), JSON.stringify([row]));
  });

  it("refuses malformed comments without repairing them from the local cache", () => {
    const store = seed(true);
    fs.writeFileSync(file("comments.json"), "{broken");
    expect(() => store.getReviewPostState()).toThrow(/finding verdicts/i);
    expect(fs.readFileSync(file("comments.json"), "utf8")).toBe("{broken");
    fs.writeFileSync(file("comments.json"), "[]");
  });

  it("detects lost triage on a cold read while allowing sessions that never had comments", () => {
    const store = seed(true);
    expect(open().getReviewPostState().findingVerdicts).toEqual([]);
    triage(store, "one");
    fs.unlinkSync(file("comments.json"));
    const cold = open();
    expect(() => cold.getReviewPostState()).toThrow(/finding verdicts/i);
    expect(triage(cold, "next").id).toBe("next");
    expect(open().getCommentsForArtifact("a").map(c => c.id)).toEqual(["next"]);
    expect(() => open().getReviewPostState()).toThrow(/finding verdicts/i);
  });

  it.each([true, false])("lets a running writer record a vote after the file disappears (marker = %s)", (marker) => {
    const writer = seed(true);
    triage(writer, "lost");
    fs.unlinkSync(file("comments.json"));
    if (!marker) fs.unlinkSync(file("finding-verdict-count.json"));
    expect(() => writer.getReviewPostState()).toThrow(/finding verdicts/i);
    expect(triage(writer, "next").id).toBe("next");
    const reader = open();
    expect(reader.getCommentsForArtifact("a").map(c => c.id)).toEqual(["next"]);
    expect(() => reader.getReviewPostState()).toThrow(/finding verdicts/i);
  });

  it("keeps accepting votes after a row was lost without filling the gap in posting history", () => {
    const store = seed(true);
    triage(store, "lost");
    const kept = triage(store, "kept");
    fs.writeFileSync(file("comments.json"), JSON.stringify([kept]));
    triage(open(), "third");
    triage(open(), "fourth", "Approved");
    const reader = open();
    expect(reader.getCommentsForArtifact("a").map(c => c.id)).toEqual(["kept", "third", "fourth"]);
    expect(JSON.parse(fs.readFileSync(file("finding-verdict-count.json"), "utf8"))).toBe(4);
    expect(() => reader.getReviewPostState()).toThrow(/finding verdicts/i);
  });

  it("allows triage but preserves an invalid count marker for repair", () => {
    const store = seed(true);
    fs.writeFileSync(file("finding-verdict-count.json"), "{broken");
    triage(store, "new");
    expect(open().getCommentsForArtifact("a").map(c => c.id)).toEqual(["new"]);
    expect(fs.readFileSync(file("finding-verdict-count.json"), "utf8")).toBe("{broken");
    expect(() => open().getReviewPostState()).toThrow(/finding verdicts/i);
  });

  it("saves new verdicts alongside ownerless legacy rows without making them postable", () => {
    const original = seed(true);
    original.addComment({ id: "note", artifactId: "a", content: "Old question", author: "human" });
    triage(original, "rejected");
    const path = file("comments.json");
    const rows = JSON.parse(fs.readFileSync(path, "utf8")) as Record<string, unknown>[];
    for (const row of rows) delete row.sessionId;
    fs.writeFileSync(path, JSON.stringify(rows));
    const writer = open();
    expect(() => writer.getReviewPostState()).toThrow(/finding verdicts/i);
    const saved = triage(writer, "next", "Needs revision");
    expect(saved.sessionId).toBe("review");
    expect(JSON.parse(fs.readFileSync(path, "utf8"))).toEqual([...rows, saved]);
    expect(JSON.parse(fs.readFileSync(file("finding-verdict-count.json"), "utf8"))).toBe(2);
    const reader = open();
    expect(reader.getCommentsForArtifact("a").map(c => c.id)).toEqual(["note", "rejected", "next"]);
    expect(() => reader.getReviewPostState()).toThrow(/finding verdicts/i);
  });

  it.each(["other", "", null, 7])("refuses an explicit invalid owner %j without changing history", (sessionId) => {
    const writer = seed(true);
    const row = triage(writer, "first");
    const path = file("comments.json");
    const bytes = JSON.stringify([{ ...row, sessionId }]);
    fs.writeFileSync(path, bytes);
    try {
      expect(() => triage(writer, "next")).toThrow(/unreadable/i);
      expect(fs.readFileSync(path, "utf8")).toBe(bytes);
      expect(JSON.parse(fs.readFileSync(file("finding-verdict-count.json"), "utf8"))).toBe(1);
    } finally {
      fs.writeFileSync(path, JSON.stringify([row]));
    }
  });

  it.each([
    ["shares an id", (rows: Record<string, unknown>[]) => [...rows, { ...rows[0], target: { artifactId: "a" }, content: "Same id" }]],
    ["has no id", (rows: Record<string, unknown>[]) => [...rows, { ...rows[0], id: undefined }]],
    ["has no target", (rows: Record<string, unknown>[]) => [...rows, { id: "bare" }]],
  ])("a row that %s can't make a rejection disappear", (_name, damage) => {
    triage(seed(true), "rejected");
    fs.unlinkSync(file("finding-verdict-count.json")); // as an older session
    const good = fs.readFileSync(file("comments.json"), "utf8");
    const damaged = JSON.stringify(damage(JSON.parse(good)));
    const store = open();
    fs.writeFileSync(file("comments.json"), damaged);
    expect(() => store.getReviewPostState()).toThrow(/finding verdicts/i);
    expect(() => triage(store, "vote", "Approved")).toThrow(/unreadable/i);
    store.addComment({ id: "note", artifactId: "a", author: "human", content: "A later note" });
    try { store.forceFlush(); } catch { /* refusing is the point */ }
    expect(fs.readFileSync(file("comments.json"), "utf8")).toBe(damaged);
    expect(() => open().getReviewPostState()).toThrow(/finding verdicts/i);
    // Repairing the file lets the waiting note save, and the rejection stands.
    fs.writeFileSync(file("comments.json"), good);
    store.forceFlush();
    expect(open().getReviewPostState().findingVerdicts.map((c) => c.id)).toEqual(["rejected"]);
    expect(open().getCommentsForArtifact("a").map((c) => c.id)).toEqual(["rejected", "note"]);
  });

  it.each([
    "a duplicate note before the verdict",
    "a duplicate note after the verdict",
    "a verdict without an ID",
    "a verdict with a blank ID",
    "unparseable JSON",
    "a non-array JSON object",
  ] as const)("backs up damaged markerless history on the first ordinary flush when it contains %s", (damage) => {
    const original = seed(true);
    const oldNote = original.addComment({ id: "old-note", artifactId: "a", author: "human", content: "An older note" });
    const verdict = { ...triage(original, "rejected") };
    delete verdict.findingTriageVersion;
    fs.unlinkSync(file("finding-verdict-count.json"));
    const duplicateNote = { ...oldNote, id: verdict.id };
    const historicalRows = {
      "a duplicate note before the verdict": [duplicateNote, verdict],
      "a duplicate note after the verdict": [verdict, duplicateNote],
      "a verdict without an ID": [{ ...verdict, id: undefined }, oldNote],
      "a verdict with a blank ID": [{ ...verdict, id: "" }, oldNote],
      "unparseable JSON": [],
      "a non-array JSON object": [],
    }[damage];
    const damaged = damage === "unparseable JSON"
      ? JSON.stringify([verdict, oldNote]).slice(0, -1)
      : damage === "a non-array JSON object"
        ? JSON.stringify({ rows: [verdict, oldNote] })
        : JSON.stringify(historicalRows);
    fs.writeFileSync(file("comments.json"), damaged);

    const hasPriorBackup = damage === "a duplicate note after the verdict";
    const priorBackup = "comments.json.corrupt-prior";
    const priorBytes = "An unrelated backup that must remain intact.";
    if (hasPriorBackup) fs.writeFileSync(file(priorBackup), priorBytes);

    // The ordinary note is the first write after opening the damaged history.
    const writer = open();
    if (damage === "a duplicate note after the verdict" || damage === "unparseable JSON") {
      expect(() => writer.getReviewPostState()).toThrow(/finding verdicts/i);
    }
    const pending = writer.addComment({ id: "pending-note", artifactId: "a", author: "human", content: "A note to keep" });
    if (damage === "a verdict without an ID") {
      // A waiting check_feedback can try to acknowledge the new note before its timer fires.
      expect(() => writer.acknowledgeComments([pending.id], [commentResolutionSnapshot(pending)])).toThrow();
      expect(pending.acknowledged).toBe(false);
    }
    writer.forceFlush();
    writer.dispose();

    const newBackups = fs.readdirSync(path.dirname(file("comments.json")))
      .filter((name) => name.startsWith("comments.json.corrupt-") && name !== priorBackup);
    expect(newBackups).toHaveLength(1);
    expect(fs.readFileSync(file(newBackups[0]!), "utf8")).toBe(damaged);
    if (hasPriorBackup) expect(fs.readFileSync(file(priorBackup), "utf8")).toBe(priorBytes);

    const reader = open();
    const recovered = reader.getCommentsForArtifact("a");
    const recoveredIds = recovered.map((row) => row.id);
    expect(new Set(recoveredIds).size).toBe(recoveredIds.length);
    expect(recovered).toContainEqual(pending);
    expect(recovered.filter((row) => row.id !== pending.id)).toEqual(
      historicalRows.map((row) => ({ ...row, id: expect.stringMatching(/\S/) })),
    );
    for (const row of historicalRows) {
      if (row.id) expect(recoveredIds).toContain(row.id);
    }
    expect(() => reader.getReviewPostState()).toThrow(/finding verdicts/i);

    const later = triage(reader, "later", "Approved");
    const afterTriage = open();
    expect(afterTriage.getComment(later.id)).toEqual(later);
    expect(() => afterTriage.getReviewPostState()).toThrow(/finding verdicts/i);
  });

  it.each(["duplicate IDs", "a missing ID", "broken JSON"])("durably saves a first finding vote after cold recovery of %s", (damage) => {
    const original = seed(true);
    const prior = triage(original, "keep");
    fs.unlinkSync(file("finding-verdict-count.json"));
    const oldNote = { ...prior, target: { artifactId: "a" }, content: "An ordinary note" };
    const rows = damage === "duplicate IDs" ? [oldNote, prior] : [{ ...prior, id: undefined }];
    const damaged = damage === "broken JSON" ? JSON.stringify(rows).slice(0, -1) : JSON.stringify(rows);
    fs.writeFileSync(file("comments.json"), damaged);
    const writer = open();
    expect(commentBackups()).toEqual([]);
    expect(() => writer.getReviewPostState()).toThrow(/finding verdicts/i);

    const saved = triage(writer, "first-after-reopen", "Needs revision: update the note");
    const reader = open();
    const expected = damage === "broken JSON" ? [] : rows;
    const comments = reader.getCommentsForArtifact("a");
    expect(comments).toEqual([...expected.map(row => ({ ...row, id: expect.stringMatching(/\S/) })), saved]);
    expect(new Set(comments.map(row => row.id)).size).toBe(comments.length);
    expect(commentBackups()).toHaveLength(1);
    expect(fs.readFileSync(file(commentBackups()[0]!), "utf8")).toBe(damaged);
    expect(() => reader.getReviewPostState()).toThrow(/posting is blocked/i);
  });

  it("leaves an external restore intact if it races the recovery marker", () => {
    const prior = triage(seed(true), "prior");
    const restored = JSON.stringify([prior]);
    fs.writeFileSync(file("comments.json"), "{broken");
    const writer = open();
    const rename = fs.renameSync;
    const restore = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      rename(from, to);
      if (to === file("finding-verdict-count.json")) fs.writeFileSync(file("comments.json"), restored);
    });
    try {
      expect(() => triage(writer, "later")).toThrow(/changed during recovery/);
    } finally { restore.mockRestore(); }
    expect(fs.readFileSync(file("comments.json"), "utf8")).toBe(restored);
    expect(writer.getComment("later")).toBeUndefined();
    expect(() => open().getReviewPostState()).toThrow(/posting is blocked/i);
  });

  it.each([false, true])("requires a verified backup even if the primary cannot be read (both unreadable=%s)", (both) => {
    seed(true);
    fs.writeFileSync(file("comments.json"), "{broken");
    const writer = open();
    const openFile = fs.openSync;
    const denied = vi.spyOn(fs, "openSync").mockImplementation((name, flags, mode) => {
      if (String(name).startsWith(file("comments.json.corrupt-")) && (both || !String(name).endsWith("-recovery"))) {
        throw Object.assign(new Error("unreadable"), { code: "EACCES" });
      }
      return openFile(name, flags, mode);
    });
    try {
      if (both) {
        expect(() => triage(writer, "later")).toThrow(/cannot verify the backups/i);
        expect(fs.readFileSync(file("comments.json"), "utf8")).toBe("{broken");
      } else {
        expect(triage(writer, "later").id).toBe("later");
        expect(() => open().getReviewPostState()).toThrow(/posting is blocked/i);
      }
    } finally { denied.mockRestore(); }
    expect(commentBackups()).toHaveLength(2);
  });

  it.each(["marker rename", "comments rename", "a stale backup"])("keeps backups bounded across retry and reopen after %s", (damage) => {
    const prior = triage(seed(true), "keep");
    fs.unlinkSync(file("finding-verdict-count.json"));
    const damaged = JSON.stringify([{ ...prior, id: undefined }]);
    const staleBackup = "x".repeat(damaged.length);
    fs.writeFileSync(file("comments.json"), damaged);
    const rename = fs.renameSync;
    const failFile = damage === "marker rename" ? "finding-verdict-count.json" : "comments.json";
    const fail = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (to === file(failFile)) throw new Error("forced save failure");
      return rename(from, to);
    });
    let firstBackup: string | undefined;
    try {
      const writer = open();
      expect(() => triage(writer, "next")).toThrow("forced save failure");
      expect(writer.getComment("next")).toBeUndefined();
      expect(commentBackups()).toHaveLength(1);
      firstBackup = commentBackups()[0]!;
      if (damage === "a stale backup") fs.writeFileSync(file(firstBackup), staleBackup);
      for (const retry of [writer, open(), open()]) {
        expect(() => triage(retry, "next")).toThrow("forced save failure");
        expect(retry.getComment("next")).toBeUndefined();
        expect(fs.readFileSync(file("comments.json"), "utf8")).toBe(damaged);
      }
      expect(fs.existsSync(file("finding-verdict-count.json"))).toBe(damage !== "marker rename");
    } finally { fail.mockRestore(); }

    const saved = triage(open(), "next");
    expect(commentBackups()).toHaveLength(damage === "a stale backup" ? 2 : 1);
    expect(fs.readFileSync(file(firstBackup!), "utf8")).toBe(damage === "a stale backup" ? staleBackup : damaged);
    expect(commentBackups().map(name => fs.readFileSync(file(name), "utf8"))).toContain(damaged);
    const reader = open();
    expect(reader.getComment(saved.id)).toEqual(saved);
    expect(() => reader.getReviewPostState()).toThrow(/posting is blocked/i);
  });

  it.each(["a changed file", "a missing file", "a row with no target", "a non-array file"])("refuses first-vote recovery for %s", (damage) => {
    const prior = triage(seed(true), "keep");
    fs.unlinkSync(file("finding-verdict-count.json"));
    const original = damage === "a row with no target"
      ? JSON.stringify([prior, { content: "An unanchored comment" }])
      : damage === "a non-array file" ? JSON.stringify({ rows: [prior] }) : "{broken";
    fs.writeFileSync(file("comments.json"), original);
    const writer = open();
    const current = damage === "a changed file" ? "{changed" : original;
    if (current !== original) fs.writeFileSync(file("comments.json"), current);
    if (damage === "a missing file") fs.unlinkSync(file("comments.json"));

    expect(() => triage(writer, "next")).toThrow();
    expect(writer.getComment("next")).toBeUndefined();
    if (damage === "a missing file") expect(fs.existsSync(file("comments.json"))).toBe(false);
    else expect(fs.readFileSync(file("comments.json"), "utf8")).toBe(current);
    expect(fs.existsSync(file("finding-verdict-count.json"))).toBe(false);
    expect(commentBackups()).toEqual([]);
  });

  it.each(["backup", "marker", "comments"])("can retry a failed %s without losing the original or a pending note", (stage) => {
    const verdict = triage(seed(true), "keep");
    fs.unlinkSync(file("finding-verdict-count.json"));
    const damaged = JSON.stringify([{ ...verdict, id: undefined }]);
    fs.writeFileSync(file("comments.json"), damaged);
    const writer = open();
    writer.addComment({ id: "note", artifactId: "a", author: "human", content: "Later note" });
    const copy = fs.copyFileSync;
    const rename = fs.renameSync;
    const copySpy = vi.spyOn(fs, "copyFileSync").mockImplementation((from, to, mode) => {
      if (stage === "backup" && String(to).startsWith(file("comments.json.corrupt-"))) throw new Error("forced failure");
      return copy(from, to, mode);
    });
    const renameSpy = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if ((stage === "marker" && to === file("finding-verdict-count.json")) ||
          (stage === "comments" && to === file("comments.json"))) throw new Error("forced failure");
      return rename(from, to);
    });
    try { expect(() => writer.forceFlush()).toThrow(/forced failure/); }
    finally { copySpy.mockRestore(); renameSpy.mockRestore(); }
    expect(fs.readFileSync(file("comments.json"), "utf8")).toBe(damaged);
    expect(fs.existsSync(file("finding-verdict-count.json"))).toBe(stage === "comments");
    if (stage === "comments") {
      // Even a readable replacement between the two renames cannot authorize posting.
      fs.writeFileSync(file("comments.json"), "[]");
      expect(() => open().getReviewPostState()).toThrow(/finding verdicts/i);
      fs.writeFileSync(file("comments.json"), damaged);
    }
    writer.forceFlush();
    const reader = open();
    expect(reader.getCommentsForArtifact("a").map(c => c.content)).toEqual([verdict.content, "Later note"]);
    expect(() => reader.getReviewPostState()).toThrow(/finding verdicts/i);
  });

  it("does not recover a different damaged file written after opening", () => {
    const verdict = triage(seed(true), "keep");
    fs.writeFileSync(file("comments.json"), "{bad");
    const writer = open();
    writer.addComment({ id: "note", artifactId: "a", author: "human", content: "New note" });
    fs.writeFileSync(file("comments.json"), "{changed");
    expect(() => writer.forceFlush()).toThrow(/changed or became unreadable/);
    expect(fs.readFileSync(file("comments.json"), "utf8")).toBe("{changed");
    fs.writeFileSync(file("comments.json"), JSON.stringify([verdict]));
    writer.forceFlush();
    expect(open().getCommentsForArtifact("a").map(c => c.id)).toEqual(["keep", "note"]);
  });

  it.each(["missing ID", "unparseable"])("protects damaged comments during interrupted decision repair (%s)", (damage) => {
    const verdict = triage(seed(true), "keep");
    fs.unlinkSync(file("finding-verdict-count.json"));
    const orphan = { ...verdict, id: "orphan", target: { artifactId: "d" }, verdictFeedback: true };
    const decision = { decisionId: "decision", artifactId: "d", rejection: { feedbackCommentId: orphan.id } };
    const damaged = damage === "missing ID" ? JSON.stringify([{ ...verdict, id: undefined }, orphan]) : "{broken";
    fs.writeFileSync(file("decisions.json"), JSON.stringify([decision]));
    fs.writeFileSync(file("comments.json"), damaged);

    // Reconciliation runs while opening a writer, before an ordinary flush.
    const writer = open();
    const backup = fs.readdirSync(path.dirname(file())).find(name => name.startsWith("comments.json.corrupt-"));
    expect(fs.readFileSync(file(backup!), "utf8")).toBe(damaged);
    writer.addComment({ id: "note", artifactId: "a", author: "human", content: "New note" });
    writer.forceFlush();
    expect(JSON.parse(fs.readFileSync(file("comments.json"), "utf8"))).toEqual([
      ...(damage === "missing ID" ? [{ ...verdict, id: expect.any(String) }] : []),
      expect.objectContaining({ id: "note" }),
    ]);
    expect(() => open().getReviewPostState()).toThrow(/finding verdicts/i);
    expect(JSON.parse(fs.readFileSync(file("decisions.json"), "utf8"))[0]).not.toHaveProperty("rejection");
  });

  it("keeps unrelated legacy feedback readable and refuses triage after disposal", () => {
    const store = seed(true);
    const note = store.addComment({ id: "legacy", artifactId: "a", content: "Old comment", author: "human" });
    note.humanResolvedAt = "previously accepted opaque text";
    store.forceFlush();
    triage(store, "one");
    expect(open().getReviewPostState().findingVerdicts).toHaveLength(1);
    store.dispose();
    expect(() => triage(store, "late")).toThrow(/disposed/i);
    expect(open().getReviewPostState().findingVerdicts).toHaveLength(1);
  });

  // Sessions from older versions hold rows today's schema wouldn't accept. The
  // ordinary comment writer always kept them, so a verdict must not choke on one.
  describe.each([
    ["no session id", (row: Record<string, unknown>) => { delete row.sessionId; }],
    ["no acknowledged flag", (row: Record<string, unknown>) => { delete row.acknowledged; }],
    ["an older date format", (row: Record<string, unknown>) => { row.createdAt = "2026-01-02 03:04:05"; }],
  ])("an older comment with %s", (_name, age) => {
    const seedOld = () => {
      const store = seed(true);
      store.addComment({ id: "old", artifactId: "a", author: "human", content: "From an older version" });
      store.forceFlush();
      const rows = JSON.parse(fs.readFileSync(file("comments.json"), "utf8"));
      age(rows[0]);
      fs.writeFileSync(file("comments.json"), JSON.stringify(rows, null, 2));
      return rows[0] as Record<string, unknown>;
    };
    const saved = () => JSON.parse(fs.readFileSync(file("comments.json"), "utf8")) as Array<{ id: string }>;

    it("doesn't stop new verdicts or notes, and is kept as it was", () => {
      const old = seedOld();
      const store = open();
      triage(store, "vote");
      store.addComment({ id: "note", artifactId: "a", author: "human", content: "A later note" });
      store.forceFlush();
      expect(saved().map((c) => c.id)).toEqual(["old", "vote", "note"]);
      expect(saved()[0]).toEqual(old);
    });

    it("doesn't stop notes saving after a posting check", () => {
      seedOld();
      const store = open();
      try { store.getReviewPostState(); } catch { /* refusing to post is allowed */ }
      store.addComment({ id: "note", artifactId: "a", author: "human", content: "A later note" });
      store.forceFlush();
      expect(saved().map((c) => c.id)).toEqual(["old", "note"]);
    });
  });

  it("posts beside an older note with no session id, but never past a verdict with none", () => {
    const store = seed(true);
    store.addComment({ id: "old", artifactId: "a", author: "human", content: "From an older version" });
    triage(store, "vote");
    const rows = JSON.parse(fs.readFileSync(file("comments.json"), "utf8"));
    delete rows[0].sessionId;
    fs.writeFileSync(file("comments.json"), JSON.stringify(rows));
    expect(open().getReviewPostState().findingVerdicts.map((c) => c.id)).toEqual(["vote"]);
    delete rows[1].sessionId;
    fs.writeFileSync(file("comments.json"), JSON.stringify(rows));
    expect(() => open().getReviewPostState()).toThrow(/finding verdicts/i);
  });

  it.each(["{broken", "{}", '[{"reviewId":1}]'])("refuses corrupt or invalid posting history: %s", bytes => {
    const store = seed(true);
    fs.writeFileSync(file("posted-reviews.json"), bytes);
    expect(() => store.getReviewPostState()).toThrow(/history is unreadable or invalid/);
    expect(fs.readFileSync(file("posted-reviews.json"), "utf8")).toBe(bytes);
  });

  it.each(["reserve", "sending"] as const)("does not send if legacy history becomes corrupt after %s", async phase => {
    const store = seed(true);
    const journal = store.reviewPosts;
    const payload = { event: "COMMENT" as const, body: "Reviewed", comments: [] };
    const identity = {
      target: "https://github.com/acme/widgets/pull/42", event: payload.event,
      payloadDigest: reviewPostDigest(payload), authorizationDigest: "a".repeat(64),
    };
    let sends = 0;
    // Type the fake against the real interface. The coordinator's release is
    // best-effort, so an incomplete fake silently disables a durable door and
    // makes an obsolete expectation keep passing (#344 review).
    const durable: DurableReviewPostStore = {
      reserve: (value, repost) => {
        const lease = journal.reserve(value, repost);
        if (phase === "reserve") fs.writeFileSync(file("posted-reviews.json"), "{broken");
        return lease;
      },
      markSending: (lease, value) => {
        journal.markSending(lease, value);
        if (phase === "sending") fs.writeFileSync(file("posted-reviews.json"), "{broken");
      },
      failBeforeSending: lease => journal.failBeforeSending(lease),
      releaseUnsent: lease => journal.releaseUnsent(lease),
      markUnknown: lease => journal.markUnknown(lease),
      succeed: (lease, result) => journal.succeed(lease, result),
    };
    await expect(executeDurableReviewPost({
      store: durable, payload, identity, repost: false,
      reauthorize: () => { store.getReviewPostState(); return identity; },
      send: async () => { sends++; throw new Error("Must not send"); },
    })).rejects.toThrow(/did not start its POST/);
    expect(sends).toBe(0);
    // Corruption after the durable transition is still a known-unsent outcome:
    // the coordinator holds the lease and never reached its send call. Only the
    // post-transition case carries the audit marker.
    expect(journal.list()[0]).toMatchObject({ state: "failed" });
    expect(journal.list()[0]!.unsentRelease).toEqual(
      phase === "sending" ? { releasedAt: expect.any(String), priorState: "sending" } : undefined);
    // Releasing repairs nothing: the corrupt bytes are preserved verbatim and
    // the unreadable history still refuses the next reservation, repost or not.
    expect(fs.readFileSync(file("posted-reviews.json"), "utf8")).toBe("{broken");
    for (const repost of [false, true]) {
      expect(() => journal.reserve(identity, repost)).toThrow(/history is unreadable or invalid/);
    }
    expect(journal.list()).toHaveLength(1);
    expect(() => store.getReviewPostState()).toThrow(/history is unreadable or invalid/);
  });

  it.each([
    { record: "artifact", name: "artifacts.json", reason: /malformed persisted artifacts/ },
    { record: "human finding verdict", name: "comments.json", reason: /cannot verify durable finding verdicts/i },
  ])("refuses an omitted-owner $record before posting", async ({ name, reason }) => {
    const store = open();
    store.createArtifact({
      id: "a", type: "research", title: "Approved review",
      content: { summary: "Reviewed text", findings: [3, 4].map((lineStart) => ({
        category: "Review", title: `Line ${lineStart}`, detail: "Review note", significance: "medium",
        evidence: [{ filePath: "src/worker.ts", lineStart, snippet: "work()", explanation: "Evidence" }],
      })) },
    });
    store.updateArtifactStatus("a", "approved", "ui_approve_button");
    store.forceFlush();
    triage(store, "rejected");

    const prepared = { target: "https://github.com/acme/widgets/pull/42", currentHeadSha: "a".repeat(40) };
    const authorize = () => authorizeDurableReview(store.getReviewPostState(), { event: "COMMENT", repost: false }, prepared);
    const { payload, identity } = authorize();
    expect(payload.comments.map((comment) => comment.line)).toEqual([4]);

    const original = fs.readFileSync(file(name), "utf8");
    const [record, ...rest] = JSON.parse(original) as Record<string, unknown>[];
    const ownerless = JSON.stringify([{ ...record, sessionId: undefined }, ...rest]);
    fs.writeFileSync(file(name), ownerless);
    const cold = open();
    expect(() => cold.getReviewPostState()).toThrow(reason);
    expect(fs.readFileSync(file(name), "utf8")).toBe(ownerless);
    fs.writeFileSync(file(name), original);

    // The fresh authorization after markSending must refuse even when the
    // operation initially had a valid payload. No network function is used.
    const journal = store.reviewPosts;
    const markSending = journal.markSending.bind(journal);
    const spy = vi.spyOn(journal, "markSending").mockImplementation((lease, value) => {
      markSending(lease, value);
      fs.writeFileSync(file(name), ownerless);
    });
    const send = vi.fn(async () => { throw new Error("Must not send"); });
    try {
      await expect(executeDurableReviewPost({
        store: journal, payload, identity, repost: false, reauthorize: () => authorize().identity, send,
      })).rejects.toMatchObject({
        reservationReleased: true,
        cause: expect.objectContaining({ message: expect.stringMatching(reason) }),
      });
      expect(send).not.toHaveBeenCalled();
      expect(journal.list()).toMatchObject([{ state: "failed", unsentRelease: { priorState: "sending" } }]);
      expect(fs.readFileSync(file(name), "utf8")).toBe(ownerless);
    } finally {
      spy.mockRestore();
    }
  });

  it("observes external revocation without an artifact mutation or a helpful forceFlush", () => {
    seed(true);
    const stale = open();
    const external = open();
    external.updateArtifactStatus("a", "obsolete", "agent_obsolete");
    external.forceFlush();
    const bytes = fs.readFileSync(file(), "utf8");
    expect(stale.getFullState().artifacts[0]!.status).toBe("approved");
    expect(stale.getReviewPostState().artifacts[0]!.status).toBe("obsolete");
    stale.forceFlush();
    expect(stale.getReviewPostState().artifacts[0]!.status).toBe("obsolete");
    stale.addComment({ id: "c", artifactId: "a", author: "human", content: "Unrelated pending comment" });
    expect(stale.getReviewPostState().artifacts[0]!.status).toBe("obsolete");
    expect(fs.existsSync(file("comments.json"))).toBe(false);
    stale.forceFlush();
    expect(stale.getReviewPostState().artifacts[0]!.status).toBe("obsolete");
    expect(stale.getFullState().artifacts[0]!.status).toBe("approved");
    expect(fs.readFileSync(file(), "utf8")).toBe(bytes);
  });

  it("honors external record deletion even with an unrelated local artifact delta", () => {
    seed(true);
    const stale = open();
    stale.renameArtifact("a", "Pending local title");
    fs.writeFileSync(file(), "[]");
    expect(stale.getReviewPostState().artifacts).toEqual([]);
    expect(stale.getFullState().artifacts[0]!.title).toBe("Pending local title");
    expect(fs.readFileSync(file(), "utf8")).toBe("[]");
  });

  it("reads equal-size external verdict bytes even when mtime moves backwards", () => {
    seed(true);
    const stale = open();
    const before = fs.statSync(file());
    const bytes = fs.readFileSync(file(), "utf8").replace('"status": "approved"', '"status": "rejected"');
    fs.writeFileSync(file(), bytes);
    fs.utimesSync(file(), before.atime, new Date(before.mtimeMs - 60_000));
    expect(fs.statSync(file()).size).toBe(before.size);
    expect(stale.getReviewPostState().artifacts[0]!.status).toBe("rejected");
  });

  it("projects a pending local approval without persisting it", () => {
    seed();
    const local = open();
    const before = fs.readFileSync(file(), "utf8");
    const mtime = fs.statSync(file()).mtimeMs;
    local.updateArtifactStatus("a", "approved", "ui_approve_button");
    expect(local.getReviewPostState()).toMatchObject({ sessionId: "review", artifacts: [{ id: "a", status: "approved" }], postedReviews: [] });
    expect(fs.readFileSync(file(), "utf8")).toBe(before);
    expect(fs.statSync(file()).mtimeMs).toBe(mtime);
    local.forceFlush();
    expect(open().getArtifacts()[0]!.status).toBe("approved");
  });

  it("preserves pending metadata and does not import remote fields into the live cache or its delta", () => {
    seed(true);
    const local = open();
    const external = open();
    local.renameArtifact("a", "Local title");
    external.updateArtifactStatus("a", "obsolete", "agent_obsolete");
    external.forceFlush();
    const before = fs.readFileSync(file(), "utf8");
    expect(local.getReviewPostState().artifacts[0]).toMatchObject({ title: "Local title", status: "obsolete" });
    expect(local.getArtifacts()[0]).toMatchObject({ title: "Local title", status: "approved" });
    expect(fs.readFileSync(file(), "utf8")).toBe(before);
    local.forceFlush();
    expect(open().getArtifacts()[0]).toMatchObject({ title: "Local title", status: "obsolete" });
  });

  it.each(["rejected", "obsolete", "superseded", "retracted"] as const)(
    "does not overwrite a concurrent persisted %s with a pending approval", (status) => {
      seed();
      const local = open();
      const external = open();
      local.updateArtifactStatus("a", "approved", "ui_approve_button");
      external.updateArtifactStatus("a", status, status === "rejected" ? "ui_reject_button" : status === "obsolete" ? "agent_obsolete" : status === "superseded" ? "agent_supersede" : "agent_retract");
      external.forceFlush();
      const before = fs.readFileSync(file(), "utf8");
      expect(() => local.getReviewPostState()).toThrow(SessionReviewConflictError);
      expect(() => local.getReviewPostState()).toThrow(SessionReviewConflictError);
      expect(() => local.forceFlush()).toThrow(SessionReviewConflictError);
      expect(fs.readFileSync(file(), "utf8")).toBe(before);
    },
  );

  it.each([false, true])("fences content/verdict conflict without flushing (contentPersisted=%s)", (contentPersisted) => {
    seed();
    const contentWriter = open();
    const reviewer = open();
    contentWriter.getArtifacts()[0]!.content = { summary: "Unreviewed replacement" };
    contentWriter.getArtifacts()[0]!.version = 2;
    contentWriter.renameArtifact("a", "Changed proposal");
    reviewer.updateArtifactStatus("a", "approved", "ui_approve_button");
    const persisted = contentPersisted ? contentWriter : reviewer;
    const pending = contentPersisted ? reviewer : contentWriter;
    persisted.forceFlush();
    const before = fs.readFileSync(file(), "utf8");
    expect(() => pending.getReviewPostState()).toThrow(SessionReviewConflictError);
    expect(() => pending.getFullState()).toThrow(SessionReviewConflictError);
    expect(() => pending.forceFlush()).toThrow(SessionReviewConflictError);
    expect(fs.readFileSync(file(), "utf8")).toBe(before);
  });

  it.each(["{", "{}", "null", "[null]", '[{"id":"a"}]'])("rejects malformed persisted artifacts: %s", (bytes) => {
    seed(true);
    const stale = open();
    fs.writeFileSync(file(), bytes);
    expect(() => stale.getReviewPostState()).toThrow();
    expect(fs.readFileSync(file(), "utf8")).toBe(bytes);
    expect(fs.existsSync(file(".flush.lock"))).toBe(false);
  });

  it("rejects duplicate persisted IDs rather than selecting whichever record is last", () => {
    seed(true);
    const stale = open();
    const [artifact] = JSON.parse(fs.readFileSync(file(), "utf8"));
    const bytes = JSON.stringify([artifact, { ...artifact, status: "obsolete" }]);
    fs.writeFileSync(file(), bytes);
    expect(() => stale.getReviewPostState()).toThrow(/duplicate/i);
    expect(fs.readFileSync(file(), "utf8")).toBe(bytes);
  });

  it("returns detached nested artifacts and freshly read detached posting history", () => {
    seed(true);
    const stale = open();
    const external = open();
    external.recordPostedReview({ pr: "42", prNumber: 42, event: "APPROVE", reviewId: 123, url: "https://github.com/acme/repo/pull/42#pullrequestreview-123", postedAt: "2026-01-01T00:00:00Z", commentCount: 0 });
    const snapshot = stale.getReviewPostState();
    snapshot.artifacts[0]!.content.summary = "Caller mutation";
    snapshot.artifacts[0]!.status = "obsolete";
    snapshot.postedReviews[0]!.reviewId = 456;
    snapshot.artifacts.push({ ...snapshot.artifacts[0]!, id: "injected" });
    expect(stale.getArtifacts()[0]!.content.summary).toBe("Reviewed text");
    const again = stale.getReviewPostState();
    expect(again.artifacts).toHaveLength(1);
    expect(again.artifacts[0]).toMatchObject({ status: "approved", content: { summary: "Reviewed text" } });
    expect(again.postedReviews[0]!.reviewId).toBe(123);
  });

  it("fails closed on lock contention without stealing the owner's claim", () => {
    seed(true);
    const stale = open();
    fs.writeFileSync(file(".flush.lock"), "other writer owns this");
    const before = fs.readFileSync(file(), "utf8");
    expect(() => stale.getReviewPostState()).toThrow(/lock busy/i);
    expect(fs.readFileSync(file(".flush.lock"), "utf8")).toBe("other writer owns this");
    expect(fs.readFileSync(file(), "utf8")).toBe(before);
    fs.unlinkSync(file(".flush.lock"));
    expect(stale.getReviewPostState().artifacts[0]!.status).toBe("approved");
  });

  it("refuses a disposed writer", () => {
    const store = seed(true);
    store.dispose();
    expect(() => store.getReviewPostState()).toThrow(/disposed/i);
    expect(fs.existsSync(file(".flush.lock"))).toBe(false);
  });

  it("refuses a missing previously observed nonempty collection", () => {
    seed(true);
    const stale = open();
    fs.unlinkSync(file());
    expect(() => stale.getReviewPostState()).toThrow();
    expect(fs.existsSync(file())).toBe(false);
  });

  it("refuses a missing previously observed empty collection", () => {
    open();
    fs.writeFileSync(file(), "[]");
    const stale = open();
    fs.unlinkSync(file());
    expect(() => stale.getReviewPostState()).toThrow();
  });

  it("allows a never-persisted collection with a pending local approval without creating files", () => {
    const local = open();
    local.createArtifact({ id: "a", type: "research", title: "New", content: {} });
    local.updateArtifactStatus("a", "approved", "ui_approve_button");
    expect(fs.existsSync(file())).toBe(false);
    expect(local.getReviewPostState().artifacts[0]!.status).toBe("approved");
    expect(fs.existsSync(file())).toBe(false);
  });

  it("refuses independently added same-ID proposals instead of projecting local approval onto a collision", () => {
    const local = open();
    const external = open();
    local.createArtifact({ id: "collision", type: "research", title: "Local", content: { summary: "Local reviewed proposal" } });
    local.updateArtifactStatus("collision", "approved", "ui_approve_button");
    external.createArtifact({ id: "collision", type: "research", title: "External", content: { summary: "External unreviewed proposal" } });
    external.forceFlush();
    const before = fs.readFileSync(file(), "utf8");
    expect(() => local.getReviewPostState()).toThrow(SessionReviewConflictError);
    expect(() => local.forceFlush()).toThrow(SessionReviewConflictError);
    expect(fs.readFileSync(file(), "utf8")).toBe(before);
  });
});
