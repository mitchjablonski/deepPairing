// #727 — POST /api/comments/:id/reanchor: the human moves an orphaned page
// comment. Each refusal writes nothing; a success appends a re-anchor and
// broadcasts comment_updated.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { COMMENT_REANCHOR_MAX, type HtmlAnchor } from "@deeppairing/shared";
import { createHttpRoutes } from "../routes.js";
import { FileStore } from "../../store/file-store.js";
import { createRoutesTestContext, destroyRoutesTestContext, withHash, type RoutesApp } from "./routes.harness.js";

let tmpDir: string;
let store: FileStore;
let app: RoutesApp;
let events: Array<{ type: string; comment?: { id: string } }>;

const OLD: HtmlAnchor = { kind: "element", locator: "#intro", quote: "Old intro text", version: 1 };
const NEW: HtmlAnchor = { kind: "text", locator: "#body", quote: "Brand new paragraph", version: 1 };

beforeEach(() => {
  ({ tmpDir, store } = createRoutesTestContext());
  events = [];
  app = withHash(createHttpRoutes(store, tmpDir, (event) => events.push(event as never)), tmpDir);
  store.createArtifact({ id: "v1", type: "page", title: "P", content: { title: "P", html: "<p id=\"intro\">Old intro text</p><p id=\"body\">Brand new paragraph</p>" } });
  store.addComment({ id: "c1", artifactId: "v1", content: "Tighten this", author: "human", target: { artifactId: "v1", htmlAnchor: OLD } });
});

afterEach(() => {
  destroyRoutesTestContext();
});

const reanchor = (id: string, body: unknown) => app.request(`/api/comments/${id}/reanchor`, {
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
});
const comments = () => JSON.stringify(store.getComments());
const diskComments = () => fs.readFileSync(path.join(tmpDir, ".deeppairing", "sessions", "test_session", "comments.json"), "utf8");

async function expectRefused(id: string, body: unknown, status: number, code: string) {
  store.forceFlush();
  // An unrelated buffered row: a refusal must not flush it either.
  store.addComment({ id: `buffered_${events.length}_${Math.random()}`, artifactId: "v1", content: "Unflushed note", author: "human" });
  const before = comments();
  const beforeDisk = diskComments();
  const res = await reanchor(id, body);
  expect(res.status).toBe(status);
  const json = await res.json();
  expect(json.code).toBe(code);
  expect(comments()).toBe(before);
  expect(diskComments()).toBe(beforeDisk);
  expect(events.filter((e) => e.type === "comment_updated")).toEqual([]);
  return json;
}

describe("POST /api/comments/:id/reanchor (#727)", () => {
  it("appends the re-anchor, keeps target, and broadcasts comment_updated", async () => {
    store.acknowledgeComments(["c1"]);
    const res = await reanchor("c1", { artifactId: "v1", htmlAnchor: NEW, expectedReanchors: 0 });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ status: "reanchored", commentId: "c1", requeued: true });
    expect(body.comment.target.htmlAnchor).toEqual(OLD);
    expect(body.comment.reanchors).toEqual([{ htmlAnchor: NEW, artifactId: "v1", version: 1, at: expect.any(String), requeued: true }]);
    expect(store.getComment("c1")!.acknowledged).toBe(false);
    const updated = events.filter((e) => e.type === "comment_updated");
    expect(updated).toHaveLength(1);
    expect(updated[0]!.comment).toEqual(body.comment);
  });

  it("404 for a comment not in the session", async () => {
    await expectRefused("nope", { artifactId: "v1", htmlAnchor: NEW, expectedReanchors: 0 }, 404, "comment_not_in_session");
  });

  it("400 for a bad anchor, a version mismatch, or a page outside the comment's chain", async () => {
    await expectRefused("c1", { artifactId: "v1", htmlAnchor: { kind: "text", locator: "p", quote: "  " }, expectedReanchors: 0 }, 400, "validation_error");
    await expectRefused("c1", { artifactId: "v1", htmlAnchor: { ...NEW, version: 2 }, expectedReanchors: 0 }, 400, "validation_error");
    await expectRefused("c1", { artifactId: "v1", htmlAnchor: { ...NEW, version: undefined }, expectedReanchors: 0 }, 400, "validation_error");
    store.createArtifact({ id: "other", type: "page", title: "O", content: { title: "O", html: "<p>Brand new paragraph</p>" } });
    await expectRefused("c1", { artifactId: "other", htmlAnchor: NEW, expectedReanchors: 0 }, 400, "validation_error");
    await expectRefused("c1", { artifactId: "missing", htmlAnchor: NEW, expectedReanchors: 0 }, 404, "artifact_not_in_session");
  });

  it("409 comment_not_reanchorable for a reply, an unanchored, a resolved and a capped comment", async () => {
    const body = { artifactId: "v1", htmlAnchor: NEW, expectedReanchors: 0 };
    store.addComment({ id: "reply", artifactId: "v1", content: "Also", author: "human", parentCommentId: "c1", target: { artifactId: "v1", htmlAnchor: OLD } });
    expect((await expectRefused("reply", body, 409, "comment_not_reanchorable")).reason).toBe("reply");
    store.addComment({ id: "plain", artifactId: "v1", content: "General note", author: "human" });
    expect((await expectRefused("plain", body, 409, "comment_not_reanchorable")).reason).toBe("not_anchored");
    store.markCommentHumanResolved("c1");
    expect((await expectRefused("c1", body, 409, "comment_not_reanchorable")).reason).toBe("resolved");
    store.markCommentHumanResolved("c1", null);
    events.length = 0;
    for (let i = 0; i < COMMENT_REANCHOR_MAX; i++) store.reanchorComment("c1", { artifactId: "v1", htmlAnchor: NEW, expectedReanchors: i });
    expect((await expectRefused("c1", { ...body, expectedReanchors: COMMENT_REANCHOR_MAX }, 409, "comment_not_reanchorable")).reason).toBe("cap_reached");
  });

  it("409 comment_answers_page_ask for a comment that answers one of the page's asks", async () => {
    store.createArtifact({ id: "ask", type: "page", title: "A", content: { title: "A", html: '<div id="q1" data-dp-question>Which DB?</div><p id="body">Brand new paragraph</p>' } });
    store.addComment({ id: "ans", artifactId: "ask", content: "Postgres", author: "human", target: { artifactId: "ask", htmlAnchor: { kind: "element", locator: "#q1", quote: "Which DB?" } } });
    await expectRefused("ans", { artifactId: "ask", htmlAnchor: NEW, expectedReanchors: 0 }, 409, "comment_answers_page_ask");
  });

  it.each([false, true])("refuses a suggestion without moving its pin (structured: %s)", async (structured) => {
    store.addComment({
      id: "suggestion", artifactId: "v1", content: "Use clearer copy", author: "human",
      target: { artifactId: "v1", htmlAnchor: OLD },
      ...(structured ? { suggestion: { originalText: "Old intro text", replacementText: "Clear intro", lineStart: 1, lineEnd: 1, state: "pending" } } : { intent: "suggestion" }),
    });
    const json = await expectRefused("suggestion", { artifactId: "v1", htmlAnchor: NEW, expectedReanchors: 0 }, 409, "comment_not_reanchorable");
    expect(json.reason).toBe("suggestion");
  });

  it("409 page_version_stale with the successor once the page was revised", async () => {
    store.createArtifact({ id: "v2", type: "page", title: "P", content: { title: "P", html: "<p>x</p>" }, parentId: "v1", version: 2 });
    const json = await expectRefused("c1", { artifactId: "v1", htmlAnchor: NEW, expectedReanchors: 0 }, 409, "page_version_stale");
    expect(json.successor).toEqual({ id: "v2", version: 2 });
  });

  it("409 comment_not_reanchorable page_closed on an approved page", async () => {
    store.updateArtifactStatus("v1", "approved", "ui_approve_button");
    const json = await expectRefused("c1", { artifactId: "v1", htmlAnchor: NEW, expectedReanchors: 0 }, 409, "comment_not_reanchorable");
    expect(json.reason).toBe("page_closed");
  });

  it("409 comment_reanchor_conflict with the current comment when another tab moved it first", async () => {
    expect((await reanchor("c1", { artifactId: "v1", htmlAnchor: NEW, expectedReanchors: 0 })).status).toBe(200);
    events.length = 0;
    const json = await expectRefused("c1", { artifactId: "v1", htmlAnchor: OLD, expectedReanchors: 0 }, 409, "comment_reanchor_conflict");
    expect(json.comment.reanchors).toHaveLength(1);
    expect(json.comment.reanchors[0].htmlAnchor).toEqual(NEW);
  });

  it("persists the re-anchor to comments.json", async () => {
    await reanchor("c1", { artifactId: "v1", htmlAnchor: NEW, expectedReanchors: 0 });
    const disk = JSON.parse(fs.readFileSync(path.join(tmpDir, ".deeppairing", "sessions", "test_session", "comments.json"), "utf8"));
    expect(disk.find((c: { id: string }) => c.id === "c1").reanchors).toHaveLength(1);
  });

  it("POST /api/comments never stores client-sent reanchors", async () => {
    const res = await app.request("/api/comments", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        artifactId: "v1", content: "New note",
        target: { artifactId: "v1", htmlAnchor: OLD },
        reanchors: [{ htmlAnchor: NEW, artifactId: "v1", version: 1, at: new Date().toISOString() }],
      }),
    });
    expect(res.status).toBe(200);
    const { comment } = await res.json();
    expect(comment).not.toHaveProperty("reanchors");
    expect(store.getComment(comment.id)).not.toHaveProperty("reanchors");
  });
});
