/**
 * #727 — re-anchoring an orphaned page comment (server and shared): the
 * schema and helper, the store's compare-and-swap append, delivery snapshots,
 * proof stability, relocation, stale file-watch orphans and
 * read-page-feedback. Real FileStores on temp dirs; no mocks.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import {
  COMMENT_REANCHOR_MAX, CommentSchema, CreateCommentRequestSchema, CommentReanchorBodySchema, effectivePageAnchor,
  type Comment, type HtmlAnchor,
} from "@deeppairing/shared";
import { FileStore } from "../file-store.js";
import { withGlobalStore, type GlobalStoreFixture } from "../../__tests__/global-store-fixture.js";
import { commentResolutionSnapshot, effectiveHumanResolution } from "../comment-resolution.js";
import { reanchorRefusal, reanchoredFrom } from "../comment-reanchor.js";
import { provePageRevisionFeedback } from "../page-revision-feedback.js";
import { readStandaloneReplaySnapshot } from "../../daemon/standalone-closeout.js";
import { createStandaloneSessionId } from "../../standalone-session-id.js";
import { relocatePageComments } from "../../mcp/page-anchor-relocate.js";
import { collectPageWatchNotices } from "../../mcp/tools/page-watch-feedback.js";
import { readPageFeedback } from "../../daemon/page-feedback.js";

let fx: GlobalStoreFixture;
let store: FileStore;
const SESSION = "test_session";

const OLD: HtmlAnchor = { kind: "element", locator: "#intro", quote: "Old intro text", version: 1 };
const NEW: HtmlAnchor = { kind: "text", locator: "#body", quote: "Brand new paragraph", version: 1 };

function page(id: string, version = 1, parentId: string | null = null, html = "<p id=\"intro\">Old intro text</p>") {
  return store.createArtifact({ id, type: "page", title: "Page", content: { title: "Page", html }, parentId, version });
}

function anchored(id = "c1", artifactId = "v1", anchor: HtmlAnchor = OLD): Comment {
  return store.addComment({ id, artifactId, content: "Tighten this", author: "human", target: { artifactId, htmlAnchor: anchor } });
}

beforeEach(() => {
  fx = withGlobalStore("dp-reanchor-test-");
  store = fx.track(new FileStore(fx.dir, SESSION));
});

afterEach(() => {
  fx.dispose();
});

describe("shared schema and effectivePageAnchor (#727)", () => {
  it("never accepts reanchors on create: the create schema and addComment both drop it", () => {
    const entry = { htmlAnchor: NEW, artifactId: "v1", version: 1, at: new Date().toISOString() };
    const parsed = CreateCommentRequestSchema.parse({ target: { artifactId: "v1" }, content: "x", reanchors: [entry] });
    expect(parsed).not.toHaveProperty("reanchors");
    page("v1");
    const created = store.addComment({
      id: "c1", artifactId: "v1", content: "x", author: "human", target: { artifactId: "v1", htmlAnchor: OLD },
      ...({ reanchors: [entry] } as object),
    } as Parameters<FileStore["addComment"]>[0]);
    expect(created).not.toHaveProperty("reanchors");
    expect(store.getComment("c1")).not.toHaveProperty("reanchors");
  });

  it("caps the stored list and validates the route body", () => {
    const base = { id: "c", sessionId: "s", target: { artifactId: "v1" }, parentCommentId: null, author: "human", content: "x", acknowledged: false, createdAt: new Date().toISOString() };
    const entry = { htmlAnchor: NEW, artifactId: "v1", version: 1, at: new Date().toISOString() };
    expect(CommentSchema.safeParse({ ...base, reanchors: Array(COMMENT_REANCHOR_MAX).fill(entry) }).success).toBe(true);
    expect(CommentSchema.safeParse({ ...base, reanchors: Array(COMMENT_REANCHOR_MAX + 1).fill(entry) }).success).toBe(false);
    expect(CommentReanchorBodySchema.safeParse({ artifactId: "v1", htmlAnchor: NEW, expectedReanchors: 0 }).success).toBe(true);
    expect(CommentReanchorBodySchema.safeParse({ artifactId: "v1", htmlAnchor: { kind: "text", locator: "p", quote: " " }, expectedReanchors: 0 }).success).toBe(false);
    expect(CommentReanchorBodySchema.safeParse({ artifactId: "v1", htmlAnchor: NEW, expectedReanchors: -1 }).success).toBe(false);
  });

  it("effectivePageAnchor returns the latest re-anchor, else the target; a malformed entry falls back", () => {
    const c = { target: { artifactId: "v1", htmlAnchor: OLD } };
    expect(effectivePageAnchor(c)).toEqual({ artifactId: "v1", htmlAnchor: OLD, version: 1, reanchored: false });
    const moved = { ...c, reanchors: [
      { htmlAnchor: NEW, artifactId: "v1", version: 1, at: "2026-01-01T00:00:00.000Z" },
      { htmlAnchor: { ...NEW, version: 2 }, artifactId: "v2", version: 2, at: "2026-01-02T00:00:00.000Z" },
    ] };
    expect(effectivePageAnchor(moved)).toEqual({ artifactId: "v2", htmlAnchor: { ...NEW, version: 2 }, version: 2, reanchored: true });
    expect(effectivePageAnchor({ ...c, reanchors: [{ bogus: true }] })).toMatchObject({ artifactId: "v1", reanchored: false });
    expect(effectivePageAnchor({ target: { artifactId: "v1" } })).toEqual({ artifactId: "v1", reanchored: false });
  });

  it("reanchorRefusal names each refusal", () => {
    page("v1");
    const root = anchored();
    expect(reanchorRefusal(root, undefined)).toBeUndefined();
    expect(reanchorRefusal({ ...root, parentCommentId: "x" }, undefined)).toBe("reply");
    expect(reanchorRefusal({ ...root, author: "agent" }, undefined)).toBe("agent_comment");
    expect(reanchorRefusal({ ...root, target: { artifactId: "v1" } }, undefined)).toBe("not_anchored");
    expect(reanchorRefusal({ ...root, ruleOut: { description: "x" } }, undefined)).toBe("rule_out");
    expect(reanchorRefusal(root, "2026-01-01T00:00:00.000Z")).toBe("resolved");
    const full = Array(COMMENT_REANCHOR_MAX).fill({ htmlAnchor: NEW, artifactId: "v1", version: 1, at: root.createdAt });
    expect(reanchorRefusal({ ...root, reanchors: full }, undefined)).toBe("cap_reached");
  });
});

describe("FileStore.reanchorComment (#727)", () => {
  it("appends a re-anchor without touching target; an unread comment is not re-queued", () => {
    page("v1");
    anchored();
    const result = store.reanchorComment("c1", { artifactId: "v1", htmlAnchor: NEW, expectedReanchors: 0 });
    expect(result).toMatchObject({ status: "reanchored", requeued: false });
    const c = store.getComment("c1")!;
    expect(c.target).toEqual({ artifactId: "v1", htmlAnchor: OLD });
    expect(c.acknowledged).toBe(false);
    expect(c.reanchors).toEqual([{ htmlAnchor: NEW, artifactId: "v1", version: 1, at: expect.any(String) }]);
  });

  it("re-queues only a comment the agent already read, and wakes feedback waiters", async () => {
    page("v1");
    anchored();
    store.acknowledgeComments(["c1"]);
    const woke = store.waitForFeedback(5000);
    const result = store.reanchorComment("c1", { artifactId: "v1", htmlAnchor: NEW, expectedReanchors: 0 });
    expect(result).toMatchObject({ status: "reanchored", requeued: true });
    await woke;
    expect(store.getComment("c1")).toMatchObject({ acknowledged: false, reanchors: [{ requeued: true }] });
    expect(store.getUnacknowledgedComments().map((c) => c.id)).toEqual(["c1"]);
  });

  it("refuses a stale expectedReanchors with the current comment and writes nothing", () => {
    page("v1");
    anchored();
    store.reanchorComment("c1", { artifactId: "v1", htmlAnchor: NEW, expectedReanchors: 0 });
    const before = JSON.stringify(store.getComment("c1"));
    const second = store.reanchorComment("c1", { artifactId: "v1", htmlAnchor: OLD, expectedReanchors: 0 });
    expect(second.status).toBe("conflict");
    expect(second.status === "conflict" && second.comment.reanchors).toHaveLength(1);
    expect(JSON.stringify(store.getComment("c1"))).toBe(before);
  });

  it("refuses a version that is no longer the chain head, naming the head", () => {
    page("v1");
    anchored();
    page("v2", 2, "v1");
    expect(store.reanchorComment("c1", { artifactId: "v1", htmlAnchor: NEW, expectedReanchors: 0 }))
      .toEqual({ status: "stale", successor: { id: "v2", version: 2 } });
    expect(store.getComment("c1")).not.toHaveProperty("reanchors");
  });

  it("stops at the cap", () => {
    page("v1");
    anchored();
    for (let i = 0; i < COMMENT_REANCHOR_MAX; i++) {
      expect(store.reanchorComment("c1", { artifactId: "v1", htmlAnchor: i % 2 ? OLD : NEW, expectedReanchors: i }).status).toBe("reanchored");
    }
    expect(store.reanchorComment("c1", { artifactId: "v1", htmlAnchor: NEW, expectedReanchors: COMMENT_REANCHOR_MAX }))
      .toEqual({ status: "not_reanchorable", reason: "cap_reached" });
    expect(store.getComment("c1")!.reanchors).toHaveLength(COMMENT_REANCHOR_MAX);
  });

  it("is durable: a fresh store reads the re-anchor back from disk", () => {
    page("v1");
    anchored();
    store.reanchorComment("c1", { artifactId: "v1", htmlAnchor: NEW, expectedReanchors: 0 });
    store.forceFlush();
    const disk = JSON.parse(fs.readFileSync(path.join(fx.dir, ".deeppairing", "sessions", SESSION, "comments.json"), "utf8"));
    expect(disk.find((c: Comment) => c.id === "c1").reanchors).toHaveLength(1);
    const fresh = fx.track(new FileStore(fx.dir, SESSION));
    expect(fresh.getComment("c1")!.reanchors).toEqual(store.getComment("c1")!.reanchors);
  });

  it("an acknowledgement snapshot taken before a re-anchor leaves the comment queued", () => {
    page("v1");
    anchored();
    const before = commentResolutionSnapshot(store.getComment("c1")!);
    expect(before.reanchors).toBe(0);
    store.reanchorComment("c1", { artifactId: "v1", htmlAnchor: NEW, expectedReanchors: 0 });
    store.acknowledgeComments(["c1"], [before]);
    // Skipped only for the count: the unseen move is marked re-queued.
    expect(store.getComment("c1")).toMatchObject({ acknowledged: false, reanchors: [{ requeued: true }] });
    expect(store.getComment("c1")).not.toHaveProperty("reanchorsSeen");
    const after = commentResolutionSnapshot(store.getComment("c1")!);
    expect(after.reanchors).toBe(1);
    store.acknowledgeComments(["c1"], [after]);
    expect(store.getComment("c1")).toMatchObject({ acknowledged: true, reanchorsSeen: 1 });
  });

  it("a snapshot without a reanchors field (an older client) skips the re-anchor check", () => {
    page("v1");
    anchored();
    store.reanchorComment("c1", { artifactId: "v1", htmlAnchor: NEW, expectedReanchors: 0 });
    const { reanchors: _omit, ...old } = commentResolutionSnapshot(store.getComment("c1")!);
    expect(old).not.toHaveProperty("reanchors");
    store.acknowledgeComments(["c1"], [old]);
    expect(store.getComment("c1")!.acknowledged).toBe(true);
  });

  it("refuses a closed head, a head another writer flushed, and a page not in the session, writing nothing to disk", () => {
    page("v1");
    anchored();
    store.forceFlush();
    const file = path.join(fx.dir, ".deeppairing", "sessions", SESSION, "comments.json");
    // Another process records v2 for the same session.
    const other = fx.track(new FileStore(fx.dir, SESSION));
    other.createArtifact({ id: "v2", type: "page", title: "Page", content: { title: "Page", html: "<p>x</p>" }, parentId: "v1", version: 2 });
    other.forceFlush();
    // A buffered unrelated comment must not be flushed by a refusal either.
    store.addComment({ id: "buffered", artifactId: "v1", content: "Unflushed", author: "human" });
    const before = fs.readFileSync(file, "utf8");
    expect(store.reanchorComment("c1", { artifactId: "v1", htmlAnchor: NEW, expectedReanchors: 0 }))
      .toEqual({ status: "stale", successor: { id: "v2", version: 2 } });
    expect(store.reanchorComment("c1", { artifactId: "missing", htmlAnchor: NEW, expectedReanchors: 0 }))
      .toEqual({ status: "artifact_not_found" });
    expect(fs.readFileSync(file, "utf8")).toBe(before);
  });

  it("refuses a closed head with page_closed", () => {
    page("v1");
    anchored();
    store.updateArtifactStatus("v1", "approved", "ui_approve_button");
    expect(store.reanchorComment("c1", { artifactId: "v1", htmlAnchor: NEW, expectedReanchors: 0 }))
      .toEqual({ status: "not_reanchorable", reason: "page_closed" });
    expect(store.getComment("c1")).not.toHaveProperty("reanchors");
  });
});

describe("re-anchor and the other readers (#727)", () => {
  it("a re-anchor after a resolve reopens the comment; a resolve after it stands", () => {
    page("v1");
    const c = anchored();
    const t = (ms: number) => new Date(Date.parse(c.createdAt) + ms).toISOString();
    const resolved: Comment = { ...c, humanResolvedAt: t(10) };
    const entry = (ms: number) => ({ htmlAnchor: NEW, artifactId: "v1", version: 1, at: t(ms) });
    const resolve = (row: Comment) => effectiveHumanResolution([row], store.getArtifacts())(row);
    expect(resolve({ ...resolved, reanchors: [entry(20)] })).toBeUndefined();
    expect(resolve({ ...resolved, reanchors: [entry(5)] })).toBe(t(10));
    expect(resolve({ ...resolved, reanchors: [entry(10)] })).toBe(t(10));
  });

  it("a page-revision receipt proved before a re-anchor still passes closeout verifyFeedback", () => {
    const sessionId = createStandaloneSessionId(fx.dir);
    store = fx.track(new FileStore(fx.dir, sessionId));
    page("v1");
    anchored();
    const proof = provePageRevisionFeedback(store.getArtifacts(), store.getComments(), sessionId, "v1", ["c1"]);
    expect(proof).toBeDefined();
    page("v2", 2, "v1", "<p id=\"body\">Brand new paragraph</p>");
    expect(store.reanchorComment("c1", { artifactId: "v2", htmlAnchor: { ...NEW, version: 2 }, expectedReanchors: 0 }).status).toBe("reanchored");
    store.forceFlush();
    const snapshot = readStandaloneReplaySnapshot(fx.dir, sessionId);
    expect(() => snapshot.verifyFeedback("v1", proof!)).not.toThrow();
    // Control: the digest still binds the original anchor.
    const moved = store.getComments().map((c) => c.id === "c1" ? { ...c, target: { ...c.target, htmlAnchor: NEW } } : c);
    expect(provePageRevisionFeedback(store.getArtifacts(), moved, sessionId, "v1", ["c1"])?.digest).not.toBe(proof!.digest);
  });

  it("relocation checks a re-anchored comment at its latest spot", () => {
    page("v1");
    anchored();
    store.reanchorComment("c1", { artifactId: "v1", htmlAnchor: NEW, expectedReanchors: 0 });
    const comments = store.getComments();
    expect(relocatePageComments("<p>Brand new paragraph</p>", comments)).toMatchObject({ carried: ["c1"], orphaned: [] });
    const gone = relocatePageComments("<p>Old intro text</p>", comments);
    expect(gone.orphaned).toEqual([{ commentId: "c1", kind: "text", quote: "Brand new paragraph", locator: "#body", version: 1 }]);
  });

  it("drops a stale file-watch orphan entry once the comment was re-anchored onto that version or later", () => {
    page("v1");
    anchored();
    page("v2", 2, "v1");
    const recordedAt = new Date().toISOString();
    store.setPageFileWatch("v2", "recorded", {
      at: recordedAt, sourcePath: "page.html", fromArtifactId: "v1", fromVersion: 1, carriedCount: 0,
      orphaned: [{ commentId: "c1", kind: "element", quote: "Old intro text", locator: "#intro", version: 1 }],
    });
    const refs = [{ artifactId: "v2", recordedAt }];
    const before = collectPageWatchNotices(store.getArtifacts(), refs, store.getComments());
    expect(before.prose).toContain("ORPHANED");
    expect(before.structured[0]!.orphaned).toHaveLength(1);
    store.reanchorComment("c1", { artifactId: "v2", htmlAnchor: { ...NEW, version: 2 }, expectedReanchors: 0 });
    const after = collectPageWatchNotices(store.getArtifacts(), refs, store.getComments());
    expect(after.prose).not.toContain("ORPHANED");
    expect(after.structured[0]!.orphaned).toEqual([]);
    expect(after.refs).toEqual(refs);
  });

  it("keeps an orphan entry for a version later than the re-anchor", () => {
    page("v1");
    anchored();
    store.reanchorComment("c1", { artifactId: "v1", htmlAnchor: NEW, expectedReanchors: 0 });
    page("v2", 2, "v1");
    const recordedAt = new Date().toISOString();
    store.setPageFileWatch("v2", "recorded", {
      at: recordedAt, sourcePath: "page.html", fromArtifactId: "v1", fromVersion: 1, carriedCount: 0,
      orphaned: [{ commentId: "c1", kind: "text", quote: "Brand new paragraph", locator: "#body", version: 1 }],
    });
    const out = collectPageWatchNotices(store.getArtifacts(), [{ artifactId: "v2", recordedAt }], store.getComments());
    expect(out.structured[0]!.orphaned).toHaveLength(1);
  });

  it("read-page-feedback lists a re-anchored comment under its effective version with reanchoredFrom", () => {
    page("v1");
    anchored();
    page("v2", 2, "v1", "<p id=\"body\">Brand new paragraph</p>");
    const to = { ...NEW, version: 2 };
    store.reanchorComment("c1", { artifactId: "v2", htmlAnchor: to, expectedReanchors: 0 });
    const onV2 = readPageFeedback(store, "v2");
    expect(onV2 !== "metadata_too_large" && onV2?.comments).toEqual([
      expect.objectContaining({ id: "c1", htmlAnchor: to, reanchoredFrom: { htmlAnchor: OLD, version: 1 } }),
    ]);
    const onV1 = readPageFeedback(store, "v1");
    expect(onV1 !== "metadata_too_large" && onV1?.comments).toEqual([]);
    expect(reanchoredFrom(store.getComment("c1")!, store.getArtifacts())).toEqual({ htmlAnchor: OLD, version: 1 });
  });
});
