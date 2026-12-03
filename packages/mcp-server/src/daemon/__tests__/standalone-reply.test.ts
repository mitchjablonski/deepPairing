import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { withGlobalStore } from "../../__tests__/global-store-fixture.js";
import { projectHashOf } from "../../project-root.js";
import { createStandaloneSessionId } from "../../standalone-session-id.js";
import { createDaemon, type Daemon } from "../create-daemon.js";

// Real authenticated routes and durable records. Each review is opened
// explicitly; delivery assertions concern only the exact answered row.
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
    store.addComment({ id: "human-parent", artifactId, author: "human", content: "Explain this.", intent: "question",
      target: { artifactId, htmlAnchor: { kind: "element", locator: "p", quote: "Explain this." } } });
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
  it.each([false, true])("replays both committed replies across a clock rollback live and after End (cold=%s)", async (cold) => {
    const f = fixture();
    try {
      let daemon = f.start();
      const base = await f.seed(daemon);
      const older = { ...base, operationId: randomUUID() };
      const newer = { ...base, operationId: randomUUID(), answer: "A separately committed later explanation." };
      const commit = async (input: typeof older, at: string) => {
        const clock = vi.spyOn(Date.prototype, "toISOString").mockReturnValue(at);
        try {
          const response = await f.post(daemon, "reply-comment", input);
          expect(response.status).toBe(200);
          const body = await response.json();
          expect(body.isError).not.toBe(true);
          return body.structuredContent;
        } finally { clock.mockRestore(); }
      };
      const first = await commit(older, "2030-01-02T00:00:00.000Z");
      const second = await commit(newer, "2030-01-01T00:00:00.000Z");
      expect(first.replyCommentId).not.toBe(second.replyCommentId);
      const before = f.comments();
      expect(before.filter((row) => row.parentCommentId === base.commentId)).toMatchObject([
        { id: first.replyCommentId, createdAt: "2030-01-02T00:00:00.000Z" },
        { id: second.replyCommentId, createdAt: "2030-01-01T00:00:00.000Z" },
      ]);
      const replayBoth = async () => {
        for (const [input, identity] of [[older, first], [newer, second]] as const) {
          const response = await f.post(daemon, "reply-comment", input);
          expect(response.status).toBe(200);
          expect((await response.json()).structuredContent).toEqual({ ...identity, replayed: true });
        }
        expect(f.comments()).toEqual(before);
        expect(f.comments().find((row) => row.id === base.commentId)?.answeredByCommentId).toBe(second.replyCommentId);
      };
      await replayBoth();
      const conflict = await (await f.post(daemon, "reply-comment", { ...older, answer: "Changed retry." })).json();
      expect(conflict).toMatchObject({ isError: true, structuredContent: { code: "standalone_operation_conflict" } });
      await daemon.standaloneCloseout.end(f.sessionId);
      if (cold) {
        for (const store of daemon.sessions.values()) store.dispose();
        daemon.dispose();
        daemon = f.start();
      }
      const ended = f.files();
      await replayBoth();
      expect(f.files()).toEqual(ended);
    } finally { f.dispose(); }
  });

  it.each(["live", "end", "ended"] as const)("refuses an older answered link despite its later wall-clock timestamp (%s)", async (phase) => {
    const f = fixture();
    try {
      const daemon = f.start();
      const base = await f.seed(daemon);
      const older = { ...base, operationId: randomUUID() };
      const newer = { ...base, operationId: randomUUID(), answer: "The second durable answer." };
      const clock = vi.spyOn(Date.prototype, "toISOString").mockReturnValue("2030-01-02T00:00:00.000Z");
      let first;
      try {
        const response = await f.post(daemon, "reply-comment", older);
        expect(response.status).toBe(200);
        first = await response.json();
        expect(first.isError).not.toBe(true);
        clock.mockReturnValue("2030-01-01T00:00:00.000Z");
        const later = await f.post(daemon, "reply-comment", newer);
        expect(later.status).toBe(200);
        expect((await later.json()).isError).not.toBe(true);
      } finally { clock.mockRestore(); }
      if (phase === "ended") await daemon.standaloneCloseout.end(f.sessionId);
      const rows = f.comments().map((row) => row.id === base.commentId
        ? { ...row, answeredByCommentId: first.structuredContent.replyCommentId } : row);
      fs.writeFileSync(path.join(f.root, ".deeppairing", "sessions", f.sessionId, "comments.json"), JSON.stringify(rows, null, 2));
      const before = f.files();
      if (phase === "end") {
        await expect(daemon.standaloneCloseout.end(f.sessionId)).rejects.toThrow(/atomic answered link/);
      } else {
        const rejected = await f.post(daemon, "reply-comment", newer);
        expect(rejected.status).toBe(phase === "ended" ? 409 : 500);
        if (phase === "ended") expect(await rejected.json()).toMatchObject({ code: "session_review_conflict" });
      }
      expect(f.files()).toEqual(before);
    } finally { f.dispose(); }
  });

  it("refuses suggestions through the dedicated error without adding a reply or changing the parent", async () => {
    const f = fixture();
    try {
      const daemon = f.start();
      const base = await f.seed(daemon);
      const store = daemon.sessions.get(f.sessionId)!;
      store.addComment({ id: "suggestion-parent", artifactId: base.artifactId, author: "human", content: "Replace this.", intent: "suggestion" });
      store.forceFlush();
      const before = f.comments();
      const response = await f.post(daemon, "reply-comment", { ...base, commentId: "suggestion-parent", operationId: randomUUID() });
      expect(await response.json()).toMatchObject({ isError: true, structuredContent: { code: "suggestion_reply_unsupported" } });
      expect(f.comments()).toEqual(before);
    } finally { f.dispose(); }
  });

  it("leaves disk and warm comments unchanged when the atomic comments replacement fails", async () => {
    const f = fixture();
    try {
      const daemon = f.start();
      const input = { ...await f.seed(daemon), operationId: randomUUID() };
      const before = f.comments();
      const rename = fs.renameSync.bind(fs);
      const failure = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
        if (String(to).endsWith(`${path.sep}comments.json`)) throw new Error("Atomic reply write interrupted");
        rename(from, to);
      });
      try { expect((await f.post(daemon, "reply-comment", input)).status).toBe(500); }
      finally { failure.mockRestore(); }
      expect(f.comments()).toEqual(before);
      expect(daemon.sessions.get(f.sessionId)!.getComments()).toEqual(before);
      expect((await f.post(daemon, "reply-comment", input)).status).toBe(200);
      expect(f.comments().filter((row) => row.parentCommentId === input.commentId)).toHaveLength(1);
    } finally { f.dispose(); }
  });

  it.each(["retry", "end"] as const)("finishes an interrupted receipt by %s without undoing newer answers or a human reopen", async (finish) => {
    const f = fixture();
    try {
      const daemon = f.start();
      const input = { ...await f.seed(daemon), operationId: randomUUID() };
      const rename = fs.renameSync.bind(fs);
      const failure = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
        if (String(to).endsWith(`reply-comment-${input.operationId}.json`) &&
          JSON.parse(fs.readFileSync(from, "utf8")).committed === true) throw new Error("Receipt commit interrupted");
        rename(from, to);
      });
      try { expect((await f.post(daemon, "reply-comment", input)).status).toBe(500); }
      finally { failure.mockRestore(); }
      const clock = vi.spyOn(Date.prototype, "toISOString").mockReturnValue("2020-01-01T00:00:00.000Z");
      let later;
      try {
        later = await (await f.post(daemon, "reply-comment", { ...input, operationId: randomUUID(), answer: "A later explanation." })).json();
        expect(later.isError).not.toBe(true);
      } finally { clock.mockRestore(); }
      const store = daemon.sessions.get(f.sessionId)!;
      store.markCommentHumanResolved(input.commentId);
      store.markCommentHumanResolved(input.commentId, null);
      const before = f.comments();
      if (finish === "end") await daemon.standaloneCloseout.end(f.sessionId);
      else expect((await f.post(daemon, "reply-comment", input)).status).toBe(200);
      expect(f.comments()).toEqual(before);
      expect(store.getComment(input.commentId)).toMatchObject({ acknowledged: false,
        answeredByCommentId: later.structuredContent.replyCommentId, humanResolvedAt: null });
      expect(f.comments().filter((row) => row.parentCommentId === input.commentId)).toHaveLength(2);
    } finally { f.dispose(); }
  });

  it("answers only an exact human follow-up and preserves its human resolution and all other rows", async () => {
    const f = fixture();
    try {
      const daemon = f.start();
      const base = await f.seed(daemon);
      const store = daemon.sessions.get(f.sessionId)!;
      store.addComment({ id: "human-followup", artifactId: base.artifactId, author: "human", content: "One more detail?",
        parentCommentId: base.commentId, intent: "question" });
      store.markCommentHumanResolved("human-followup");
      const before = f.comments();
      const preserved = before.find((row) => row.id === "human-followup")!;
      const response = await f.post(daemon, "reply-comment", { ...base, commentId: "human-followup", operationId: randomUUID() });
      expect(response.status).toBe(200);
      const after = f.comments();
      expect(after.filter((row) => row.id !== "human-followup" && before.some((old) => old.id === row.id)))
        .toEqual(before.filter((row) => row.id !== "human-followup"));
      expect(store.getComment("human-followup")).toMatchObject({ acknowledged: true,
        humanResolvedAt: preserved.humanResolvedAt, humanResolutionToken: preserved.humanResolutionToken });
      const feedback = await (await f.post(daemon, "read-page-feedback", { artifactId: base.artifactId })).json();
      expect([...feedback.notes, ...feedback.comments].some((row: { id: string }) => row.id === "human-followup")).toBe(false);
    } finally { f.dispose(); }
  });

  it("requires the effective page inside the transaction, retains the original target, and preserves later moves on replay", async () => {
    const f = fixture();
    try {
      const daemon = f.start();
      const base = await f.seed(daemon);
      const store = daemon.sessions.get(f.sessionId)!;
      const original = structuredClone(store.getComment(base.commentId)!);
      const second = store.createArtifact({ id: "second-page", type: "page", title: "Second", parentId: base.artifactId,
        version: 2, content: { title: "Second", html: "<p>Second</p>" } });
      store.forceFlush();
      expect(store.reanchorComment(base.commentId, { artifactId: second.id,
        htmlAnchor: { kind: "element", locator: "p", quote: "Second" }, expectedReanchors: 0 }).status).toBe("reanchored");
      const refused = await (await f.post(daemon, "reply-comment", { ...base, operationId: randomUUID() })).json();
      expect(refused.isError).toBe(true);
      const input = { ...base, artifactId: second.id, operationId: randomUUID() };
      const answered = await (await f.post(daemon, "reply-comment", input)).json();
      expect(store.getComment(answered.structuredContent.replyCommentId)?.target).toEqual(original.target);
      expect(store.getComment(base.commentId)?.reanchorsSeen).toEqual(original.reanchorsSeen);
      store.createArtifact({ id: "third-page", type: "page", title: "Third", parentId: second.id,
        version: 3, content: { title: "Third", html: "<p>Third</p>" } });
      store.forceFlush();
      expect(store.reanchorComment(base.commentId, { artifactId: "third-page",
        htmlAnchor: { kind: "element", locator: "p", quote: "Third" }, expectedReanchors: 1 }).status).toBe("reanchored");
      const before = f.comments();
      expect((await f.post(daemon, "reply-comment", input)).status).toBe(200);
      expect(f.comments()).toEqual(before);
      expect(store.getComment(base.commentId)?.acknowledged).toBe(false);
    } finally { f.dispose(); }
  });

  it.each([null, "missing-answer"])("fails closed on a broken atomic answered link %j", async (answeredByCommentId) => {
    const f = fixture();
    try {
      const daemon = f.start();
      const input = { ...await f.seed(daemon), operationId: randomUUID() };
      expect((await f.post(daemon, "reply-comment", input)).status).toBe(200);
      const dir = path.join(f.root, ".deeppairing", "sessions", f.sessionId);
      const rows = f.comments().map((row) => row.id === input.commentId ? { ...row, answeredByCommentId } : row);
      fs.writeFileSync(path.join(dir, "comments.json"), JSON.stringify(rows, null, 2));
      const before = f.files();
      expect((await f.post(daemon, "reply-comment", input)).status).toBe(500);
      expect(f.files()).toEqual(before);
    } finally { f.dispose(); }
  });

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
