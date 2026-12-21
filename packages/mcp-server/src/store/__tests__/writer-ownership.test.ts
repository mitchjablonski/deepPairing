import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { FileStore } from "../file-store.js";
import type { Artifact } from "@deeppairing/shared";
import { mergeSessionRecords, SessionReviewConflictError, withSessionFlushLock } from "../session-records.js";
import crypto from "node:crypto";
import { withGlobalStore, type GlobalStoreFixture } from "../../__tests__/global-store-fixture.js";

let fx: GlobalStoreFixture;
beforeEach(() => { fx = withGlobalStore("dp-writer-ownership-"); });
afterEach(() => fx.dispose());
const open = () => fx.track(new FileStore(fx.dir, "shared"));
const file = (name: string) => path.join(fx.dir, ".deeppairing/sessions/shared", name);
function seed() {
  const a = open();
  a.createArtifact({ id: "a", type: "research", title: "original", content: {} });
  a.recordDecisionRequest({ decisionId: "d", artifactId: "a", context: "why", options: [] });
  a.recordPlanReview("a");
  a.forceFlush();
  return a;
}

describe("writer-owned deltas", () => {
  it.each([false, true])("does not combine an approval with concurrently changed content (contentFirst=%s)", (contentFirst) => {
    const seedStore = open();
    seedStore.createArtifact({
      id: "plan",
      type: "plan",
      title: "Review this plan",
      content: { steps: [{ title: "Original step", status: "pending" }], estimatedChanges: 1 },
    });
    seedStore.forceFlush();

    const contentWriter = open();
    const reviewer = open();
    const changed = contentWriter.getArtifacts()[0]!;
    changed.content = {
      steps: [{ title: "Replace the reviewed approach", action: "delete production data", status: "pending" }],
      estimatedChanges: 12,
    };
    changed.version = 2;
    // getArtifacts exposes the live record for historical callers. Rename to
    // schedule this substantive proposal rewrite through the normal writer.
    contentWriter.renameArtifact("plan", changed.title);
    reviewer.updateArtifactStatus("plan", "approved", "ui_approve_button");

    const first = contentFirst ? contentWriter : reviewer;
    const second = contentFirst ? reviewer : contentWriter;
    first.forceFlush();
    expect(() => second.forceFlush()).toThrow(/changed content.*review verdict|review verdict.*changed content/i);
    expect(() => second.getArtifacts()).toThrow(/changed content.*review verdict|review verdict.*changed content/i);
    expect(() => second.getFullState()).toThrow(/changed content.*review verdict|review verdict.*changed content/i);

    // Mutating the frozen instance must not make its stale in-memory verdict
    // writable again. Recovery requires a fresh FileStore loaded from disk.
    // #338 (F1) — writes into the frozen lanes are REFUSED up front (the
    // caller never holds a success receipt for a record flush() discards);
    // independent human input still lands.
    expect(() => second.createArtifact({ id: "after-conflict", type: "research", title: "Must stay memory-only", content: {} }))
      .toThrow(SessionReviewConflictError);
    second.addComment({ id: "safe-comment", artifactId: "__session__", content: "Do not lose this", author: "human" });
    const request = second.addRequest({ text: "Keep working on the recovery", intent: "implement" });
    expect(() => second.recordDecisionRequest({ decisionId: "safe-decision", artifactId: "plan", context: "Recovery choice", options: [] }))
      .toThrow(SessionReviewConflictError);
    expect(() => second.forceFlush()).toThrow(/changed content.*review verdict|review verdict.*changed content/i);

    const recovered = open();
    const persisted = recovered.getArtifacts()[0]!;
    expect(persisted.status === "approved" && persisted.version === 2).toBe(false);
    expect(recovered.getArtifacts().some((artifact) => artifact.id === "after-conflict")).toBe(false);
    expect(recovered.getCommentsForArtifact("__session__").map((comment) => comment.id)).toContain("safe-comment");
    expect(recovered.getRequests().map((item) => item.id)).toContain(request.id);
    // decisions.json carries authorization state, so even a new pending record
    // stays memory-only until a fresh store reconciles the artifact conflict.
    expect(recovered.getDecision("safe-decision")).toBeUndefined();
  });

  it("does not persist a decision response after its backing artifact changed", () => {
    const seedStore = open();
    const cacheOption = {
      id: "redis", title: "Redis", description: "Shared cache", pros: ["fast"], cons: ["ops"],
      effort: "low" as const, risk: "low" as const, recommendation: true,
    };
    seedStore.createArtifact({
      id: "decision-card",
      type: "decision",
      title: "Choose a cache",
      content: {
        decisionId: "cache-decision",
        question: "Choose a cache",
        options: [cacheOption],
      },
    });
    seedStore.recordDecisionRequest({
      decisionId: "cache-decision",
      artifactId: "decision-card",
      context: "Choose a cache",
      options: [cacheOption],
    });
    seedStore.forceFlush();

    const contentWriter = open();
    const reviewer = open();
    const changed = contentWriter.getArtifacts()[0]!;
    changed.content = {
      decisionId: "cache-decision",
      question: "Choose a queue instead",
      options: [cacheOption],
    };
    changed.version = 2;
    contentWriter.renameArtifact("decision-card", changed.title);
    contentWriter.forceFlush();

    reviewer.resolveDecision("cache-decision", "redis", "Fits the old cache question");
    expect(() => reviewer.forceFlush()).toThrow(/changed content.*review verdict|review verdict.*changed content/i);

    const recovered = open();
    expect(recovered.getArtifacts()[0]).toMatchObject({ status: "draft", version: 2 });
    expect(recovered.getDecisionResponse("cache-decision")).toBeNull();
  });

  it.each([false, true])("does not graft changeset file review onto rewritten files (contentFirst=%s)", (contentFirst) => {
    const seedStore = open();
    seedStore.createArtifact({
      id: "changeset",
      type: "changeset",
      title: "Review this diff",
      content: { files: [{ path: "src/cache.ts", changeType: "modified", diff: "old diff" }] },
    });
    seedStore.forceFlush();

    const contentWriter = open();
    const reviewer = open();
    const changed = contentWriter.getArtifacts()[0]!;
    changed.content = { files: [{ path: "src/cache.ts", changeType: "modified", diff: "new unseen diff" }] };
    changed.version = 2;
    contentWriter.renameArtifact("changeset", changed.title);
    reviewer.setChangesetFileReview("changeset", "src/cache.ts", "needs_changes", "This reason describes the old diff");

    const first = contentFirst ? contentWriter : reviewer;
    const second = contentFirst ? reviewer : contentWriter;
    first.forceFlush();
    expect(() => second.forceFlush()).toThrow(/changed content.*review verdict|review verdict.*changed content/i);

    const persisted = open().getArtifacts()[0]!;
    const content = persisted.content as {
      files: Array<{ diff?: string }>;
      reviewState?: Record<string, string>;
      reviewReasons?: Record<string, string>;
    };
    expect(
      persisted.version === 2 &&
      content.files[0]?.diff === "new unseen diff" &&
      content.reviewState?.["src/cache.ts"] === "needs_changes",
    ).toBe(false);
    expect(
      persisted.version === 2 && content.reviewReasons?.["src/cache.ts"] === "This reason describes the old diff",
    ).toBe(false);
  });

  it("allows one writer to change content and then review that same content", () => {
    const writer = open();
    writer.createArtifact({
      id: "plan",
      type: "plan",
      title: "Review this plan",
      content: { steps: [{ title: "Original step", status: "pending" }], estimatedChanges: 1 },
    });
    writer.forceFlush();

    const artifact = writer.getArtifacts()[0]!;
    artifact.content = { steps: [{ title: "Replacement step", status: "pending" }], estimatedChanges: 2 };
    artifact.version = 2;
    writer.renameArtifact("plan", artifact.title);
    writer.updateArtifactStatus("plan", "approved", "ui_approve_button");
    expect(() => writer.forceFlush()).not.toThrow();
    expect(open().getArtifacts()[0]).toMatchObject({ status: "approved", version: 2 });
  });

  it("allows progress updates to an artifact that was already approved in the writer baseline", () => {
    const reviewer = open();
    reviewer.createArtifact({
      id: "plan",
      type: "plan",
      title: "Approved plan",
      content: { steps: [{ title: "Execute", status: "pending" }], estimatedChanges: 1 },
    });
    reviewer.updateArtifactStatus("plan", "approved", "ui_approve_button");
    reviewer.forceFlush();

    const progressWriter = open();
    progressWriter.updatePlanProgress("plan", [{ stepIndex: 0, status: "done" }]);
    expect(() => progressWriter.forceFlush()).not.toThrow();
    expect((open().getArtifacts()[0]!.content as any).steps[0].status).toBe("done");
  });

  it.each([false, true])("does not treat concurrent plan progress as a proposal/review conflict (progressFirst=%s)", (progressFirst) => {
    const seedStore = open();
    seedStore.createArtifact({
      id: "plan",
      type: "plan",
      title: "Review this plan",
      content: { steps: [{ title: "Execute", action: "ship safely", status: "pending" }], estimatedChanges: 1 },
    });
    seedStore.forceFlush();

    const progressWriter = open();
    const reviewer = open();
    progressWriter.updatePlanProgress("plan", [{ stepIndex: 0, status: "done", statusNote: "verified" }]);
    reviewer.updateArtifactStatus("plan", "approved", "ui_approve_button");

    const first = progressFirst ? progressWriter : reviewer;
    const second = progressFirst ? reviewer : progressWriter;
    first.forceFlush();
    expect(() => second.forceFlush()).not.toThrow();
    expect(open().getArtifacts()[0]).toMatchObject({
      status: "approved",
      content: { steps: [{ title: "Execute", action: "ship safely", status: "done", statusNote: "verified" }] },
    });
  });

  it.each([false, true])("unrelated stale comment cannot revert review state (reverse=%s)", (reverse) => {
    const a = seed();
    const b = open();
    a.updateArtifactStatus("a", "approved", "ui_approve_button");
    a.resolveDecision("d", "yes");
    a.acknowledgeDecisions(["d"]);
    a.resolvePlanReview("a", "approved");
    b.addComment({ id: "c", artifactId: "a", content: "hello", author: "human" });
    for (const s of reverse ? [b, a] : [a, b]) s.forceFlush();
    const loaded = open();
    expect(loaded.getArtifacts().find((r) => r.id === "a")?.status).toBe("approved");
    expect(loaded.getDecision("d")?.acknowledged).toBe(true);
    expect(loaded.getDecisionResponse("d")?.optionId).toBe("yes");
    expect(loaded.getPlanReviewVerdict("a")?.verdict).toBe("approved");
    expect(loaded.getCommentsForArtifact("a")).toHaveLength(1);
  });

  it("merges same-file additions and independent fields without restoring stale status", () => {
    const a = seed();
    const b = open();
    a.updateArtifactStatus("a", "superseded", "agent_supersede");
    a.forceFlush();
    b.renameArtifact("a", "renamed");
    b.createArtifact({ id: "b", type: "research", title: "new", content: {} });
    b.forceFlush();
    const loaded = open();
    expect(loaded.getArtifacts().find((r) => r.id === "a")).toMatchObject({ title: "renamed", status: "superseded" });
    expect(loaded.getArtifacts().find((r) => r.id === "b")).toBeDefined();
  });

  it("detects equal-size external writes even with identical mtimes", () => {
    const a = seed();
    const stamp = fs.statSync(file("artifacts.json"));
    const disk = JSON.parse(fs.readFileSync(file("artifacts.json"), "utf8"));
    disk[0].title = "external"; // same length as original
    fs.writeFileSync(file("artifacts.json"), JSON.stringify(disk, null, 2));
    fs.utimesSync(file("artifacts.json"), stamp.atime, stamp.mtime);
    a.createArtifact({ id: "b", type: "research", title: "new", content: {} });
    a.forceFlush();
    expect(open().getArtifacts().find((r) => r.id === "a")?.title).toBe("external");
  });

  it("does not resurrect a removed record even if a stale writer renamed it", () => {
    const a = seed();
    fs.writeFileSync(file("artifacts.json"), "[]");
    a.renameArtifact("a", "stale rename");
    a.forceFlush();
    expect(open().getArtifacts().find((r) => r.id === "a")).toBeUndefined();
  });

  it("merges requests and keeps another writer's served link", () => {
    const a = seed();
    const req = a.addRequest({ text: "first", intent: "explain" });
    a.forceFlush();
    const b = open();
    a.markRequestServed(req.id, "a");
    a.forceFlush();
    const second = b.addRequest({ text: "second", intent: "explain" });
    b.forceFlush();
    const loaded = open();
    expect(loaded.getRequests()).toHaveLength(2);
    expect(loaded.getPendingRequests().map((r) => r.id)).toEqual([second.id]);
  });

  it("clearing the last render failure persists an empty array", () => {
    const a = seed();
    a.recordRenderFailure({ artifactId: "a", visualId: "v", error: "bad" });
    a.forceFlush();
    a.updateArtifactStatus("a", "superseded", "agent_supersede");
    a.forceFlush();
    a.createArtifact({ id: "a2", parentId: "a", type: "research", title: "revised", content: {} });
    a.forceFlush();
    expect(open().getUnacknowledgedRenderFailures()).toEqual([]);
  });

  it("failed writes retain the local delta for retry", () => {
    const a = seed();
    a.renameArtifact("a", "retry");
    const saved = fs.readFileSync(file("artifacts.json"), "utf8");
    fs.writeFileSync(file("artifacts.json"), "broken json");
    expect(() => a.forceFlush()).toThrow();
    expect(fs.existsSync(file(".flush.lock"))).toBe(false);
    fs.writeFileSync(file("artifacts.json"), saved);
    a.forceFlush();
    expect(open().getArtifacts().find((r) => r.id === "a")?.title).toBe("retry");
  });

  it("does not interpret a missing observed collection as deleting every record", () => {
    const a = seed();
    const saved = fs.readFileSync(file("artifacts.json"), "utf8");
    fs.unlinkSync(file("artifacts.json"));
    a.createArtifact({ id: "d", type: "research", title: "pending", content: {} });

    expect(() => a.forceFlush()).toThrow(`Previously observed session collection disappeared: ${file("artifacts.json")}`);
    expect(fs.existsSync(file("artifacts.json"))).toBe(false);
    expect(a.getArtifacts().map((r) => r.id)).toEqual(["a", "d"]);

    fs.writeFileSync(file("artifacts.json"), saved);
    a.forceFlush();
    expect(open().getArtifacts().map((r) => r.id)).toEqual(["a", "d"]);
  });

  it("protects an observed empty collection while allowing a never-existing one", () => {
    const sessionDir = path.dirname(file("artifacts.json"));
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.writeFileSync(file("artifacts.json"), "[]");
    const a = open();
    fs.unlinkSync(file("artifacts.json"));
    a.createArtifact({ id: "a", type: "research", title: "pending", content: {} });
    expect(() => a.forceFlush()).toThrow("Previously observed session collection disappeared");

    const fresh = fx.track(new FileStore(fx.dir, "never-persisted"));
    fresh.createArtifact({ id: "new", type: "research", title: "first", content: {} });
    fresh.addRequest({ text: "first request", intent: "explain" });
    expect(() => fresh.forceFlush()).not.toThrow();
    expect(fresh.getArtifacts()).toHaveLength(1);
    expect(JSON.parse(fs.readFileSync(path.join(
      fx.dir, ".deeppairing/sessions/never-persisted/requests.json",
    ), "utf8"))).toHaveLength(1);
  });

  it("remembers a collection read even when it disappears before baseline capture", () => {
    seed();
    const artifactsPath = file("artifacts.json");
    const originalRead = fs.readFileSync.bind(fs);
    const readSpy = vi.spyOn(fs, "readFileSync").mockImplementation(((target: fs.PathOrFileDescriptor, ...args: unknown[]) => {
      const value = (originalRead as (...readArgs: unknown[]) => unknown)(target, ...args);
      if (path.resolve(String(target)) === path.resolve(artifactsPath)) fs.unlinkSync(artifactsPath);
      return value;
    }) as typeof fs.readFileSync);
    let a!: FileStore;
    try {
      a = open();
    } finally {
      readSpy.mockRestore();
    }
    a.createArtifact({ id: "later", type: "research", title: "pending", content: {} });

    expect(() => a.forceFlush()).toThrow(`Previously observed session collection disappeared: ${artifactsPath}`);
    expect(fs.existsSync(artifactsPath)).toBe(false);
  });

  it("a partial flush retry does not overwrite an intervening writer", () => {
    const retrying = seed();
    const intervening = open();
    retrying.renameArtifact("a", "partially committed");
    retrying.addComment({ id: "pending-comment", artifactId: "a", content: "retry me", author: "human" });
    const independentRequest = retrying.addRequest({ text: "persist past a comments failure", intent: "implement" });

    const realRename = fs.renameSync;
    let failedComments = false;
    const rename = vi.spyOn(fs, "renameSync").mockImplementation((oldPath, newPath) => {
      if (!failedComments && String(newPath).endsWith("comments.json")) {
        failedComments = true;
        throw Object.assign(new Error("injected comments failure"), { code: "EIO" });
      }
      return realRename(oldPath, newPath);
    });
    try {
      expect(() => retrying.forceFlush()).toThrow("injected comments failure");
    } finally {
      rename.mockRestore();
    }
    expect(JSON.parse(fs.readFileSync(file("requests.json"), "utf8")).map((request: { id: string }) => request.id))
      .toContain(independentRequest.id);

    // artifacts.json committed before comments.json failed. A writer that
    // loaded the old baseline now replaces that title before the retry.
    intervening.renameArtifact("a", "intervening writer");
    intervening.forceFlush();
    retrying.forceFlush();

    const loaded = open();
    expect(loaded.getArtifacts()[0]?.title).toBe("intervening writer");
    expect(loaded.getCommentsForArtifact("a").map((comment) => comment.id)).toContain("pending-comment");
  });

  it("preserves independent sidecars while refusing to overwrite freshly corrupted artifacts", () => {
    const writer = seed();
    const knownGoodArtifacts = fs.readFileSync(file("artifacts.json"), "utf8");
    writer.renameArtifact("a", "pending artifact mutation");
    writer.addComment({ id: "corruption-comment", artifactId: "__session__", content: "Keep this", author: "human" });
    const request = writer.addRequest({ text: "Recover the artifact file manually", intent: "implement" });
    writer.recordDecisionRequest({ decisionId: "corruption-decision", artifactId: "a", context: "Manual recovery", options: [] });
    fs.writeFileSync(file("artifacts.json"), "{broken");

    expect(() => writer.forceFlush()).toThrow(SyntaxError);
    expect(fs.readFileSync(file("artifacts.json"), "utf8")).toBe("{broken");
    expect(JSON.parse(fs.readFileSync(file("comments.json"), "utf8")).map((comment: { id: string }) => comment.id))
      .toContain("corruption-comment");
    expect(JSON.parse(fs.readFileSync(file("requests.json"), "utf8")).map((item: { id: string }) => item.id))
      .toContain(request.id);
    expect(JSON.parse(fs.readFileSync(file("decisions.json"), "utf8")).map((decision: { decisionId: string }) => decision.decisionId))
      .not.toContain("corruption-decision");

    // The failed artifact delta stays dirty: restoring the known-good bytes
    // lets the same writer retry without another mutation.
    fs.writeFileSync(file("artifacts.json"), knownGoodArtifacts);
    expect(() => writer.forceFlush()).not.toThrow();
    expect(open().getArtifacts().find((artifact) => artifact.id === "a")?.title).toBe("pending artifact mutation");
  });

  it("a disposed store cannot write into a replacement session directory", () => {
    const stale = open();
    stale.createArtifact({ id: "stale", type: "research", title: "Stale", content: {} });
    stale.dispose();
    const sessionDir = path.dirname(file("artifacts.json"));
    fs.rmSync(sessionDir, { recursive: true });

    const replacement = open();
    replacement.createArtifact({ id: "fresh", type: "research", title: "Fresh", content: {} });
    replacement.forceFlush();

    expect(() => stale.forceFlush()).toThrow(/disposed/i);
    expect(open().getArtifacts().map((artifact) => artifact.id)).toEqual(["fresh"]);
  });

  it.each([false, true])("preserves concurrent status audit entries (reverse=%s)", (reverse) => {
    const a = seed();
    const b = open();
    a.updateArtifactStatus("a", "approved", "ui_approve_button");
    b.updateArtifactStatus("a", "superseded", "agent_supersede");
    for (const s of reverse ? [b, a] : [a, b]) s.forceFlush();
    const artifact = open().getArtifacts()[0];
    expect(artifact.statusHistory?.map((r) => r.status)).toEqual(reverse
      ? ["draft", "superseded", "approved"] : ["draft", "approved", "superseded"]);
  });

  it.each([false, true])("reports an unsaved comment once through failure and rollback (forceFlush=%s)", (forceFlush) => {
    const writer = seed();
    const changed = vi.fn();
    writer.onPendingCommentSaveFailureChange(() => { throw new Error("observer failed"); });
    const unsubscribe = writer.onPendingCommentSaveFailureChange(changed);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const rename = fs.renameSync;
    const failComments = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (to === file("comments.json")) throw Object.assign(new Error("cannot save comments"), { code: "EACCES" });
      return rename(from, to);
    });
    try {
      expect(writer.hasPendingCommentSaveFailure()).toBe(false);
      for (const id of ["one", "two"]) {
        writer.addComment({ id, artifactId: "a", author: "human", content: `Note ${id}` });
        if (forceFlush) expect(() => writer.forceFlush()).toThrow("cannot save comments");
        else vi.advanceTimersByTime(100);
        expect(changed.mock.calls).toEqual([[true]]);
      }
      expect(writer.hasPendingCommentSaveFailure()).toBe(true);
      expect(fs.existsSync(file("comments.json"))).toBe(false);
      expect(writer.getCommentsForArtifact("a").map(row => row.id)).toEqual(["one", "two"]);

      failComments.mockRestore();
      writer.setDecisionRejectionCommitFaultForTest((stage) => {
        if (stage === "after_comments") throw new Error("cannot finish writing review");
      });
      expect(() => writer.commitDecisionRejection("d")).toThrow("cannot finish writing review");
      expect(fs.existsSync(file("comments.json"))).toBe(false);
      expect(changed.mock.calls).toEqual([[true]]);

      writer.forceFlush();
      expect(open().getCommentsForArtifact("a").map(row => row.id)).toEqual(["one", "two"]);
      expect(writer.hasPendingCommentSaveFailure()).toBe(false);
      expect(changed.mock.calls).toEqual([[true], [false]]);
    } finally {
      unsubscribe();
      failComments.mockRestore();
      errors.mockRestore();
      vi.useRealTimers();
    }
  });

  it("does not warn about pending comments when only another collection fails to save", () => {
    const writer = seed();
    const changed = vi.fn();
    writer.onPendingCommentSaveFailureChange(changed);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const rename = fs.renameSync;
    const failArtifacts = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (to === file("artifacts.json")) throw new Error("cannot save artifacts");
      return rename(from, to);
    });
    try {
      writer.renameArtifact("a", "pending title");
      writer.addComment({ id: "note", artifactId: "a", author: "human", content: "A note" });
      vi.advanceTimersByTime(100);
      const reader = open();
      expect(reader.getArtifacts()[0].title).toBe("original");
      expect(reader.getComment("note")?.content).toBe("A note");
      expect(writer.hasPendingCommentSaveFailure()).toBe(false);
      expect(changed).not.toHaveBeenCalled();
    } finally {
      failArtifacts.mockRestore();
      errors.mockRestore();
      vi.useRealTimers();
    }
  });

  it("warns once when a lock stays busy through the backoff and clears on eventual persistence", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const writer = seed();
      const changed = vi.fn();
      writer.onPendingCommentSaveFailureChange(changed);
      writer.addComment({ id: "note", artifactId: "a", author: "human", content: "Still waiting" });
      fs.writeFileSync(file(".flush.lock"), "held");
      vi.advanceTimersByTime(1_500);
      expect(changed).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1_600 + 2_000);
      expect(changed.mock.calls).toEqual([[true]]);
      fs.unlinkSync(file(".flush.lock"));
      vi.advanceTimersByTime(2_000);
      expect(open().getComment("note")?.content).toBe("Still waiting");
      expect(changed.mock.calls).toEqual([[true], [false]]);
    } finally {
      errors.mockRestore();
      vi.useRealTimers();
    }
  });

  it("does not turn a guarded page flush into a proof-free timer retry", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const writer = seed();
      writer.addComment({ id: "note", artifactId: "a", author: "human", content: "Pending" });
      fs.writeFileSync(file(".flush.lock"), "held");
      expect(() => writer.forceFlush({
        parentId: "a", proof: { commentIds: ["note"], digest: "0".repeat(64) },
      })).toThrow(/lock busy/i);
      fs.unlinkSync(file(".flush.lock"));
      vi.advanceTimersByTime(500);
      expect(fs.existsSync(file("comments.json"))).toBe(false);
      expect(writer.hasPendingCommentSaveFailure()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([false, true])("retries lock contention without another mutation (forceFlush=%s)", (forceFlush) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const a = seed();
      const changed = vi.fn();
      a.onPendingCommentSaveFailureChange(changed);
      a.renameArtifact("a", "eventual");
      a.addComment({ id: "note", artifactId: "a", author: "human", content: "Wait for the lock" });
      fs.writeFileSync(file(".flush.lock"), "held");
      if (forceFlush) expect(() => a.forceFlush()).toThrow(/lock busy/i);
      else vi.advanceTimersByTime(100);
      expect(JSON.parse(fs.readFileSync(file("artifacts.json"), "utf8"))[0].title).toBe("original");
      expect(a.hasPendingCommentSaveFailure()).toBe(false);
      expect(fs.existsSync(file("comments.json"))).toBe(false);
      fs.unlinkSync(file(".flush.lock"));
      vi.advanceTimersByTime(200);
      const reader = open();
      expect(reader.getArtifacts()[0].title).toBe("eventual");
      expect(reader.getComment("note")?.content).toBe("Wait for the lock");
      expect(changed).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      errors.mockRestore();
      vi.useRealTimers();
    }
  });
});

describe("merge and lock contract", () => {
  it("preserves independent nested changes and uses last-flush for a conflicting field", () => {
    const base = [{ id: "a", content: { left: 1, right: 1 }, status: "draft" }];
    const local = [{ id: "a", content: { left: 2, right: 1 }, status: "rejected" }];
    const disk = [{ id: "a", content: { left: 1, right: 3 }, status: "approved" }];
    expect(mergeSessionRecords(base, local, disk, (r) => r.id)).toEqual([
      { id: "a", content: { left: 2, right: 3 }, status: "rejected" },
    ]);
  });

  it("does not permit prototype keys to change object prototypes", () => {
    const base = [{ id: "a", content: {} }];
    const local = JSON.parse('[{"id":"a","content":{"__proto__":{"polluted":true}}}]');
    const result = mergeSessionRecords(base, local, base, (r) => r.id);
    expect(Object.getPrototypeOf(result[0].content)).toBe(Object.prototype);
    expect(Object.hasOwn(result[0].content, "__proto__")).toBe(true);
  });

  it("defines field deletions: unchanged local deletion stays deleted; a conflicting local edit wins", () => {
    const base = [{ id: "a", content: { x: 1, y: 1 } }];
    const local = [{ id: "a", content: { x: 2, y: 1 } }];
    const disk = [{ id: "a", content: {} }];
    expect(mergeSessionRecords(base, local, disk, (r) => r.id)).toEqual([
      { id: "a", content: { x: 2 } },
    ]);
  });

  it("a held lock times out without running an unlocked write or breaking the owner", () => {
    seed();
    fs.writeFileSync(file(".flush.lock"), "another owner");
    expect(() => withSessionFlushLock(file(".flush.lock"), () => { throw new Error("entered"); })).toThrow("Session flush lock busy");
    expect(fs.readFileSync(file(".flush.lock"), "utf8")).toBe("another owner");
    fs.unlinkSync(file(".flush.lock"));
  });

  it("non-contention filesystem failures throw immediately and release on callback failure", () => {
    expect(() => withSessionFlushLock(path.join(fx.dir, "missing/lock"), () => 1)).toThrow();
    const lock = path.join(fx.dir, "lock");
    expect(() => withSessionFlushLock(lock, () => { throw new Error("original"); })).toThrow("original");
    expect(fs.existsSync(lock)).toBe(false);
    expect(withSessionFlushLock(lock, () => 42)).toBe(42);
  });

  it("cleanup failure does not mask the original callback error", () => {
    const lock = path.join(fx.dir, "removed-lock");
    expect(() => withSessionFlushLock(lock, () => {
      fs.unlinkSync(lock); // simulate an external cleanup racing this writer
      throw new Error("primary error");
    })).toThrow("primary error");
    // #406/#408 review — a lock removed while held no longer throws: the write
    // under it already landed (a "not saved" error would be false), so lost
    // ownership is a loud logged warning instead.
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(withSessionFlushLock(lock, () => { fs.unlinkSync(lock); return "applied"; })).toBe("applied");
      expect(warn.mock.calls.some((call) => /removed while this process held it/.test(String(call[0])))).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });
});

/**
 * #338 (F1) — the false success receipt. PR #376 froze the artifact lane in
 * flush(), but createArtifact / updateArtifactStatus / the other authority
 * mutators still ran their side effects and returned normally on a frozen
 * writer: the record went into memory, checkpoint receipts and the
 * code-change hint hit disk, and the caller (every present_* / revise_artifact
 * after a freeze) got an artifact back that flush() then silently dropped.
 * These pin the contract: a frozen writer refuses BEFORE any side effect and
 * throws the same typed conflict its guarded readers throw.
 */
describe("#338 (F1) — a frozen writer refuses authority writes before side effects", () => {
  const checkpointPath = (relFile: string) => path.join(
    fx.dir, ".deeppairing/sessions/shared/code-checkpoints",
    crypto.createHash("sha256").update(path.resolve(fx.dir, relFile)).digest("hex") + ".json",
  );
  const hintPath = () => path.join(fx.dir, ".deeppairing/last-code-change.json");
  const snapshot = () => ({
    artifacts: fs.readFileSync(file("artifacts.json"), "utf8"),
    decisions: fs.readFileSync(file("decisions.json"), "utf8"),
    hint: fs.readFileSync(hintPath(), "utf8"),
    checkpoints: fs.readdirSync(path.dirname(checkpointPath("x"))).sort(),
  });

  /** Seed a code_change parent (so checkpoint receipts exist), then freeze a
   *  reviewer by racing its approval against a concurrent content rewrite.
   *  `capture` runs against the soon-to-be-frozen writer BEFORE the freeze so a
   *  test can hold its LIVE in-memory records (reads are fenced afterwards). */
  function freeze(capture?: (writer: FileStore) => void) {
    const seedStore = open();
    seedStore.createArtifact({
      id: "parent", type: "code_change", title: "Swap the cache",
      content: { filePath: "src/app.ts", diff: "-a\n+b", concept: { name: "cache swap" } },
    });
    seedStore.recordRenderFailure({ artifactId: "parent", visualId: "diagram-1", error: "mermaid parse error" });
    // #338 (P2) — a consumed-once notice and a resolved decision, both still
    // unacknowledged on disk when the freeze lands.
    seedStore.createArtifact({ id: "notice", type: "research", title: "Reviewed notice", content: {} });
    seedStore.updateArtifactStatus("notice", "approved", "ui_approve_button");
    seedStore.recordDecisionRequest({ decisionId: "d", artifactId: "notice", context: "Choose", options: [
      { id: "yes", title: "Yes", description: "Proceed", pros: [], cons: [], effort: "low", risk: "low", recommendation: true },
    ] });
    seedStore.resolveDecision("d", "yes");
    seedStore.addComment({ id: "c-seed", artifactId: "parent", content: "Seed comment", author: "human" });
    seedStore.forceFlush();
    expect(fs.existsSync(checkpointPath("src/app.ts"))).toBe(true);

    const contentWriter = open();
    const frozen = open();
    capture?.(frozen);
    const changed = contentWriter.getArtifacts()[0]!;
    changed.content = { filePath: "src/app.ts", diff: "-a\n+REWRITTEN" };
    changed.version = 2;
    contentWriter.renameArtifact("parent", changed.title);
    frozen.updateArtifactStatus("parent", "approved", "ui_approve_button");
    contentWriter.forceFlush();
    expect(() => frozen.forceFlush()).toThrow(SessionReviewConflictError);
    return frozen;
  }

  it("refuses createArtifact with no in-memory record, checkpoint receipt, or hint write", () => {
    const frozen = freeze();
    const before = snapshot();
    expect(() => frozen.createArtifact({
      id: "after", type: "code_change", title: "Another change",
      content: { filePath: "src/new.ts", diff: "+x" },
    })).toThrow(SessionReviewConflictError);
    // No side effect leaked: no receipt for the new file, hint untouched.
    expect(fs.existsSync(checkpointPath("src/new.ts"))).toBe(false);
    expect(snapshot()).toEqual(before);
    // And nothing to flush: a later forceFlush still refuses and still writes nothing.
    expect(() => frozen.forceFlush()).toThrow(SessionReviewConflictError);
    expect(snapshot()).toEqual(before);
    expect(open().getArtifacts().map((a) => a.id).sort()).toEqual(["notice", "parent"]);
  });

  it("refuses a revision atomically: no v2, parent status/receipt/render-failures untouched", () => {
    const frozen = freeze();
    const before = snapshot();
    // The supersede path is create-v2-then-flip-parent. Both halves refuse.
    expect(() => frozen.createArtifact({
      id: "v2", type: "code_change", title: "Swap the cache", parentId: "parent", version: 3,
      content: { filePath: "src/app.ts", diff: "-a\n+c" },
    })).toThrow(SessionReviewConflictError);
    expect(() => frozen.updateArtifactStatus("parent", "superseded", "agent_supersede")).toThrow(SessionReviewConflictError);
    expect(() => frozen.forceFlush()).toThrow(SessionReviewConflictError);
    // Parent's checkpoint receipt was NOT revoked, and its render-failure
    // record (a lane that DOES flush through a freeze) was NOT cleared.
    expect(JSON.parse(fs.readFileSync(checkpointPath("src/app.ts"), "utf8"))).toMatchObject({ artifactId: "parent" });
    expect(snapshot()).toEqual(before);
    const recovered = open();
    expect(recovered.getArtifacts().map((a) => a.id).sort()).toEqual(["notice", "parent"]);
    expect(recovered.getArtifacts().find((a) => a.id === "parent")).toMatchObject({ status: "draft", version: 2 });
    expect(recovered.getUnacknowledgedRenderFailures().map((r) => r.visualId)).toEqual(["diagram-1"]);
  });

  it.each<[string, (s: FileStore) => unknown]>([
    ["renameArtifact", (s) => s.renameArtifact("parent", "Renamed")],
    ["setRetractReason", (s) => s.setRetractReason("parent", "nope")],
    ["updatePlanProgress", (s) => s.updatePlanProgress("parent", [{ stepIndex: 0, status: "done" }])],
    ["setChangesetFileReview", (s) => s.setChangesetFileReview("parent", "src/app.ts", "reviewed")],
    ["recordDecisionRequest", (s) => s.recordDecisionRequest({ decisionId: "d", artifactId: "parent", context: "?", options: [] })],
    ["resolveDecision", (s) => s.resolveDecision("d", "o1")],
    ["recordPlanReview", (s) => s.recordPlanReview("parent")],
    ["resolvePlanReview", (s) => s.resolvePlanReview("parent", "approved")],
    ["acknowledgeStatusChanges", (s) => s.acknowledgeStatusChanges(["notice"])],
    ["acknowledgeDecisions", (s) => s.acknowledgeDecisions(["d"])],
  ])("refuses %s on a frozen writer", (_name, call) => {
    const frozen = freeze();
    const before = snapshot();
    expect(() => call(frozen)).toThrow(SessionReviewConflictError);
    expect(snapshot()).toEqual(before);
  });

  it("P2 — refuses acknowledgements before mutating memory; disk keeps reporting the notice", () => {
    // Hold the frozen writer's LIVE records (not disk snapshots) so a
    // mutate-then-throw implementation is caught here, not only on disk.
    let notice!: Artifact & { statusChangeUnreported?: boolean };
    let decision!: { acknowledged?: boolean };
    const frozen = freeze((writer) => {
      notice = writer.getArtifacts().find((a) => a.id === "notice")!;
      decision = writer.getDecision("d")!;
    });
    const before = snapshot();
    expect(notice.statusChangeUnreported).toBe(true);
    expect(decision.acknowledged ?? false).toBe(false);

    expect(() => frozen.acknowledgeStatusChanges(["notice"])).toThrow(SessionReviewConflictError);
    expect(notice.statusChangeUnreported).toBe(true);
    expect(() => frozen.acknowledgeDecisions(["d"])).toThrow(SessionReviewConflictError);
    expect(decision.acknowledged ?? false).toBe(false);
    expect(() => frozen.forceFlush()).toThrow(SessionReviewConflictError);
    expect(notice.statusChangeUnreported).toBe(true);
    expect(decision.acknowledged ?? false).toBe(false);
    expect(snapshot()).toEqual(before);

    // A fresh writer still reports both — nothing was consumed.
    const recovered = open();
    expect(recovered.getUnacknowledgedStatusChanges().map((a) => a.id)).toEqual(["notice"]);
    expect(recovered.getResolvedDecisions().map((d) => d.decisionId)).toEqual(["d"]);
  });

  it("P2 — still persists comment and render-failure acknowledgements through a freeze", () => {
    const frozen = freeze();
    frozen.acknowledgeComments(["c-seed"]);
    frozen.acknowledgeRenderFailures([{ artifactId: "parent", visualId: "diagram-1" }]);
    expect(() => frozen.forceFlush()).toThrow(SessionReviewConflictError);
    const recovered = open();
    expect(recovered.getCommentsForArtifact("parent").find((c) => c.id === "c-seed")?.acknowledged).toBe(true);
    expect(recovered.getUnacknowledgedRenderFailures()).toEqual([]);
  });

  it("still persists independent comment, request, and render-failure writes", () => {
    const frozen = freeze();
    frozen.addComment({ id: "c-after", artifactId: "parent", content: "Still heard", author: "human" });
    const request = frozen.addRequest({ text: "Keep going", intent: "implement" });
    frozen.recordRenderFailure({ artifactId: "parent", visualId: "diagram-2", error: "still broken" });
    expect(() => frozen.forceFlush()).toThrow(SessionReviewConflictError);
    const recovered = open();
    expect(recovered.getCommentsForArtifact("parent").map((c) => c.id)).toContain("c-after");
    expect(recovered.getRequests().map((r) => r.id)).toContain(request.id);
    expect(recovered.getUnacknowledgedRenderFailures().map((r) => r.visualId).sort()).toEqual(["diagram-1", "diagram-2"]);
    expect(recovered.getArtifacts().find((a) => a.id === "parent")).toMatchObject({ status: "draft", version: 2 });
  });
});
