// #727 — the re-anchor route honors the #711 standalone End cutoff: a
// closing review answers 409 session_closing, an ended one 409
// session_ended, and neither writes the comment.
import { it, expect, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { createDaemon, type Daemon } from "../create-daemon.js";
import { projectHashOf } from "../../project-root.js";
import { createStandaloneSessionId } from "../../standalone-session-id.js";
import { withGlobalStore, type GlobalStoreFixture } from "../../__tests__/global-store-fixture.js";

const cleanups: Array<{ daemon: Daemon; fx: GlobalStoreFixture }> = [];

afterEach(() => {
  for (const { daemon, fx } of cleanups.splice(0)) {
    for (const store of daemon.sessions.values()) store.dispose();
    daemon.dispose();
    fx.dispose();
  }
});

it("refuses a re-anchor while the review is closing and after it ended, writing nothing", async () => {
  const fx = withGlobalStore("dp-reanchor-admission-");
  const tmpDir = fx.dir;
  const daemon = createDaemon({
    projectRoot: tmpDir, authToken: "test-token", log: () => {}, exitProcess: () => {}, releaseListenSocket: () => {}, env: {},
  });
  cleanups.push({ daemon, fx });
  const sessionId = createStandaloneSessionId(tmpDir);
  const store = daemon.createSession(sessionId);
  const siblingId = createStandaloneSessionId(tmpDir);
  const sibling = daemon.createSession(siblingId);
  for (const target of [store, sibling]) {
    target.createArtifact({ id: "v1", type: "page", title: "P", content: { title: "P", html: "<p id=\"intro\">Old intro</p><p id=\"body\">New spot</p>" } });
    target.addComment({
      id: "c1", artifactId: "v1", content: "Tighten this", author: "human",
      target: { artifactId: "v1", htmlAnchor: { kind: "element", locator: "#intro", quote: "Old intro", version: 1 } },
    });
    target.forceFlush();
  }
  const commentsFile = path.join(tmpDir, ".deeppairing", "sessions", sessionId, "comments.json");
  const before = fs.readFileSync(commentsFile, "utf8");
  const post = (sid = sessionId) => daemon.app.request("/api/comments/c1/reanchor", {
    method: "POST",
    headers: {
      Authorization: "Bearer test-token", "X-Project-Hash": projectHashOf(tmpDir), "X-Session-Id": sid,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      artifactId: "v1", expectedReanchors: 0,
      htmlAnchor: { kind: "element", locator: "#body", quote: "New spot", version: 1 },
    }),
  });

  const release = daemon.standaloneCloseout.admitWrite(sessionId);
  expect(release).toBeTypeOf("function");
  const ending = daemon.standaloneCloseout.end(sessionId);
  try {
    const closing = await post();
    expect(closing.status).toBe(409);
    expect(await closing.json()).toMatchObject({ code: "session_closing" });
    expect(fs.readFileSync(commentsFile, "utf8")).toBe(before);
    // Control: a sibling review is not closing, so the same move lands there.
    expect((await post(siblingId)).status).toBe(200);
    expect(sibling.getComment("c1")!.reanchors).toHaveLength(1);
  } finally {
    release?.();
    await ending;
  }
  const ended = await post();
  expect(ended.status).toBe(409);
  expect(await ended.json()).toMatchObject({ code: "session_ended" });
  expect(fs.readFileSync(commentsFile, "utf8")).toBe(before);
  expect(store.getComment("c1")).not.toHaveProperty("reanchors");
});
