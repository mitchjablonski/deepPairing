import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { withGlobalStore } from "../../__tests__/global-store-fixture.js";
import { projectHashOf } from "../../project-root.js";
import { createStandaloneSessionId } from "../../standalone-session-id.js";
import { createDaemon, type Daemon } from "../create-daemon.js";

// Real authenticated routes and durable records; ACK policy is deliberately
// outside these contract tests. Each review is opened explicitly before writes.
function fixture() {
  const fx = withGlobalStore("dp-standalone-reply-");
  const root = fx.dir;
  const sessionId = createStandaloneSessionId(root);
  const dir = path.join(root, ".deeppairing", "sessions", sessionId);
  const daemons: Daemon[] = [];
  const start = () => {
    const daemon = createDaemon({ projectRoot: root, authToken: "test-token", log: () => {},
      exitProcess: () => {}, releaseListenSocket: () => {}, env: {} });
    daemons.push(daemon);
    return daemon;
  };
  const post = (daemon: Daemon, route: string, body: object, session = sessionId) =>
    daemon.app.request(`http://localhost/api/internal/sessions/${session}/${route}`, {
      method: "POST", headers: { Host: "localhost", "Content-Type": "application/json",
        "X-Project-Hash": projectHashOf(root), Authorization: "Bearer test-token" },
      body: JSON.stringify({ expectedProjectRoot: root, ...body }),
    });
  const seed = async (daemon: Daemon) => {
    expect((await post(daemon, "open-review", { mode: "open" })).status).toBe(200);
    const shown = await post(daemon, "present-page", { operationId: randomUUID(),
      args: { title: "Reply target", htmlBase64: Buffer.from("<p>Explain this.</p>").toString("base64") } });
    expect(shown.status).toBe(200);
    const artifactId = (await shown.json()).structuredContent.artifactId as string;
    const store = daemon.sessions.get(sessionId)!;
    store.addComment({ id: "human-parent", artifactId, author: "human", content: "Explain this.", intent: "question" });
    store.addComment({ id: "agent-parent", artifactId, author: "agent", content: "Agent note." });
    store.forceFlush();
    return { artifactId, commentId: "human-parent", answer: "The ordering preserves the recorded result." };
  };
  const files = () => Object.fromEntries(fs.readdirSync(dir).sort().map((name) => {
    const file = path.join(dir, name);
    return [name, { bytes: fs.readFileSync(file).toString("base64"), mtime: fs.statSync(file).mtimeMs }];
  }));
  const comments = () => JSON.parse(fs.readFileSync(path.join(dir, "comments.json"), "utf8")) as Array<Record<string, unknown>>;
  return { root, sessionId, start, post, seed, files, comments,
    dispose: () => {
      for (const daemon of daemons) { for (const store of daemon.sessions.values()) store.dispose(); daemon.dispose(); }
      fx.dispose();
    },
  };
}

describe("standalone reply-comment route contract", () => {
  it("binds one UUID to the exact human page parent and replays without a duplicate", async () => {
    const f = fixture();
    try {
      const daemon = f.start();
      const input = { ...await f.seed(daemon), operationId: randomUUID() };
      const first = await f.post(daemon, "reply-comment", input);
      expect(first.status).toBe(200);
      const result = await first.json();
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({ sessionId: f.sessionId, requestId: input.operationId,
        artifactId: input.artifactId, commentId: input.commentId, replyCommentId: expect.any(String) });
      const replyCommentId = result.structuredContent.replyCommentId as string;
      expect(f.comments().filter((row) => row.id === replyCommentId)).toMatchObject([
        { sessionId: f.sessionId, author: "agent", parentCommentId: input.commentId, content: input.answer,
          target: { artifactId: input.artifactId } },
      ]);
      const replay = await (await f.post(daemon, "reply-comment", input)).json();
      expect(replay.structuredContent).toMatchObject({ ...result.structuredContent, replayed: true });
      expect(f.comments().filter((row) => row.id === replyCommentId)).toHaveLength(1);
      const beforeConflict = f.comments();
      const conflict = await (await f.post(daemon, "reply-comment", { ...input, answer: "Different answer." })).json();
      expect(conflict).toMatchObject({ isError: true, structuredContent: { code: "standalone_operation_conflict" } });
      expect(f.comments()).toEqual(beforeConflict);
    } finally { f.dispose(); }
  });

  it("refuses absent, foreign-page and agent parents without adding or linking replies", async () => {
    const f = fixture();
    try {
      const daemon = f.start();
      const input = await f.seed(daemon);
      const store = daemon.sessions.get(f.sessionId)!;
      const other = store.createArtifact({ id: "other-page", type: "page", title: "Other page", content: { html: "<p>Other</p>" } });
      store.forceFlush();
      const before = f.comments();
      for (const change of [{ artifactId: "missing-page" }, { artifactId: other.id },
        { commentId: "missing-comment" }, { commentId: "agent-parent" }]) {
        const response = await f.post(daemon, "reply-comment", { ...input, ...change, operationId: randomUUID() });
        const body = await response.json();
        expect(!response.ok || body.isError === true).toBe(true);
        expect(f.comments()).toEqual(before);
      }
      const sibling = createStandaloneSessionId(f.root);
      expect((await f.post(daemon, "open-review", { mode: "open" }, sibling)).status).toBe(200);
      const foreign = await f.post(daemon, "reply-comment", { ...input, operationId: randomUUID() }, sibling);
      const foreignBody = await foreign.json();
      expect(!foreign.ok || foreignBody.isError === true).toBe(true);
      expect(f.comments()).toEqual(before);
      expect(daemon.sessions.get(sibling)!.getComments()).toHaveLength(0);
    } finally { f.dispose(); }
  });

  it.each([false, true])("End refuses fresh replies while exact committed replay remains read-only (cold=%s)", async (cold) => {
    const f = fixture();
    try {
      let daemon = f.start();
      const input = { ...await f.seed(daemon), operationId: randomUUID() };
      const first = await (await f.post(daemon, "reply-comment", input)).json();
      expect(first.isError).not.toBe(true);
      expect(first.structuredContent.replyCommentId).toEqual(expect.any(String));
      await daemon.standaloneCloseout.end(f.sessionId);
      if (cold) {
        for (const store of daemon.sessions.values()) store.dispose();
        daemon.dispose();
        daemon = f.start();
      }
      const before = f.files();
      const replay = await f.post(daemon, "reply-comment", input);
      expect(replay.status).toBe(200);
      expect((await replay.json()).structuredContent).toMatchObject({ ...first.structuredContent, replayed: true });
      const refused = await f.post(daemon, "reply-comment", { ...input, operationId: randomUUID() });
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({ code: "session_ended" });
      expect(f.files()).toEqual(before);
      if (cold) expect(daemon.sessions.has(f.sessionId)).toBe(false);
    } finally { f.dispose(); }
  });
});
