/**
 * #819 (sts-ex75) — standalone CLI `present page`, `present options`,
 * `revise-page`, and `reply-comment` request-ID and title-inference contract.
 *
 * Fakes, not mocks: real `withGlobalStore` temp project, real `FileStore`,
 * real `createDaemon` HTTP app handlers, real files on disk, and the
 * `StandalonePresentDeps` seam (safe under server `isolate: false`).
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { withGlobalStore } from "../../__tests__/global-store-fixture.js";
import type { DaemonClient } from "../../daemon/client.js";
import { createDaemon, type Daemon } from "../../daemon/create-daemon.js";
import type { ToolResult } from "../../mcp/tools/types.js";
import { projectHashOf } from "../../project-root.js";
import { createStandaloneSessionId } from "../../standalone-session-id.js";
import {
  standalonePresent,
  standaloneReplyComment,
  standaloneRevisePage,
  type StandalonePresentDeps,
} from "../standalone-session.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const SAMPLE_OPTIONS = {
  context: "Choose the storage backend for event replay.",
  options: [
    {
      id: "redis",
      title: "Redis Streams",
      description: "Use Redis Streams for shared replay.",
      pros: ["shared"],
      cons: ["new service"],
      effort: "medium",
      risk: "medium",
    },
    {
      id: "local",
      title: "Local file",
      description: "Append to a local WAL file.",
      pros: ["simple"],
      cons: ["single host"],
      effort: "low",
      risk: "low",
    },
  ],
};

function createFixture() {
  const fx = withGlobalStore("dp-cli-present-");
  const root = fx.dir;
  const sessionId = createStandaloneSessionId(root);
  const daemons: Daemon[] = [];

  const start = () => {
    const daemon = createDaemon({
      projectRoot: root,
      authToken: "test-token",
      log: () => {},
      exitProcess: () => {},
      releaseListenSocket: () => {},
      env: {},
    });
    daemons.push(daemon);
    return daemon;
  };

  const request = (daemon: Daemon, route: string, body: object) =>
    daemon.app.request(`http://localhost/api/internal/sessions/${sessionId}/${route}`, {
      method: "POST",
      headers: {
        Host: "localhost",
        "Content-Type": "application/json",
        "X-Project-Hash": projectHashOf(root),
        Authorization: "Bearer test-token",
      },
      body: JSON.stringify({ expectedProjectRoot: root, ...body }),
    });

  const open = async (daemon: Daemon) => {
    const res = await request(daemon, "open-review", { mode: "open" });
    expect(res.status).toBe(200);
  };

  const depsFor = (
    daemon: Daemon,
    hooks?: {
      afterCommitThrow?: Error;
      overrideReply?: ToolResult;
      generateRequestId?: () => string;
    },
  ): StandalonePresentDeps => ({
    requireSession: (projectRoot, sid) => {
      const sessionDir = path.join(projectRoot, ".deeppairing", "sessions", sid);
      if (!fs.existsSync(sessionDir)) throw new Error("No standalone session with that ID exists in this project.");
    },
    ...(hooks?.generateRequestId ? { generateRequestId: hooks.generateRequestId } : {}),
    connect: async (_projectRoot, sid) => {
      const fakeClient: Pick<DaemonClient, "presentStandaloneOptions" | "presentStandalonePage"> = {
        presentStandaloneOptions: async (_expectedProjectRoot, operationId, args) => {
          const res = await request(daemon, "present-options", { operationId, args });
          const body = (await res.json()) as ToolResult;
          if (hooks?.afterCommitThrow) throw hooks.afterCommitThrow;
          return hooks?.overrideReply ?? body;
        },
        presentStandalonePage: async (_expectedProjectRoot, operationId, args) => {
          const res = await request(daemon, "present-page", { operationId, args });
          const body = (await res.json()) as ToolResult;
          if (hooks?.afterCommitThrow) throw hooks.afterCommitThrow;
          return hooks?.overrideReply ?? body;
        },
      };
      return {
        client: fakeClient,
        companionUrl: `http://localhost:42000/?session=${encodeURIComponent(sid)}`,
      };
    },
  });

  const writeFile = (relPath: string, content: string): string => {
    const full = path.join(root, relPath);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
    return full;
  };

  return {
    root,
    sessionId,
    start,
    open,
    depsFor,
    writeFile,
    dispose: () => {
      for (const daemon of daemons) {
        for (const store of daemon.sessions.values()) store.dispose();
        daemon.dispose();
      }
      fx.dispose();
    },
  };
}

describe("standalone present --request-id & inferred --title (#819 sts-ex75)", () => {
  it("preserves explicit --request-id validation, exact replay, and changed-payload conflict", async () => {
    const f = createFixture();
    try {
      const daemon = f.start();
      await f.open(daemon);
      const htmlPath = f.writeFile("page.html", "<title>Explicit Replay</title><p>Body</p>");
      const optPath = f.writeFile("options.json", JSON.stringify(SAMPLE_OPTIONS));

      for (const badId of ["", "not-a-uuid", "1234"]) {
        let connected = false;
        const tracked: StandalonePresentDeps = {
          requireSession: f.depsFor(daemon).requireSession,
          connect: async (r, s) => { connected = true; return f.depsFor(daemon).connect!(r, s); },
        };
        await expect(
          standalonePresent(f.root, ["page", "--session-id", f.sessionId, "--request-id", badId, "--file", htmlPath], tracked),
        ).rejects.toThrow("--request-id must be a UUID");
        await expect(
          standalonePresent(f.root, ["options", "--session-id", f.sessionId, "--request-id", badId, "--file", optPath], tracked),
        ).rejects.toThrow("--request-id must be a UUID");
        expect(connected).toBe(false);
      }

      const pageOp = randomUUID().toUpperCase();
      const firstPage = await standalonePresent(
        f.root,
        ["page", "--session-id", f.sessionId, "--request-id", pageOp, "--file", htmlPath],
        f.depsFor(daemon),
      );
      expect(firstPage).toMatchObject({
        sessionId: f.sessionId,
        requestId: pageOp.toLowerCase(),
        artifactId: expect.stringMatching(/^art_/),
      });
      const replayPage = await standalonePresent(
        f.root,
        ["page", "--session-id", f.sessionId, "--request-id", pageOp, "--file", htmlPath],
        f.depsFor(daemon),
      );
      expect(replayPage).toMatchObject({
        requestId: pageOp.toLowerCase(),
        artifactId: (firstPage as { artifactId: string }).artifactId,
        replayed: true,
      });

      f.writeFile("page.html", "<title>Explicit Replay</title><p>Changed body</p>");
      const pageConflict = await standalonePresent(
        f.root,
        ["page", "--session-id", f.sessionId, "--request-id", pageOp, "--file", htmlPath],
        f.depsFor(daemon),
      );
      expect(pageConflict).toMatchObject({
        isError: true,
        code: "standalone_operation_conflict",
        requestId: pageOp.toLowerCase(),
      });

      const optOp = randomUUID();
      const firstOpt = await standalonePresent(
        f.root,
        ["options", "--session-id", f.sessionId, "--request-id", optOp, "--file", optPath],
        f.depsFor(daemon),
      );
      const replayOpt = await standalonePresent(
        f.root,
        ["options", "--session-id", f.sessionId, "--request-id", optOp, "--file", optPath],
        f.depsFor(daemon),
      );
      expect(replayOpt).toMatchObject({
        requestId: optOp,
        artifactId: (firstOpt as { artifactId: string }).artifactId,
        decisionId: (firstOpt as { decisionId: string }).decisionId,
        replayed: true,
      });

      f.writeFile("options.json", JSON.stringify({ ...SAMPLE_OPTIONS, context: "Changed fork context." }));
      const optConflict = await standalonePresent(
        f.root,
        ["options", "--session-id", f.sessionId, "--request-id", optOp, "--file", optPath],
        f.depsFor(daemon),
      );
      expect(optConflict).toMatchObject({
        isError: true,
        code: "standalone_operation_conflict",
        requestId: optOp,
      });
    } finally {
      f.dispose();
    }
  });

  it("generates distinct UUIDs and artifacts when --request-id is omitted on present page and options", async () => {
    const f = createFixture();
    try {
      const daemon = f.start();
      await f.open(daemon);
      const htmlPath = f.writeFile("p.html", "<h1>Omitted IDs</h1><p>Content</p>");
      const optPath = f.writeFile("options.json", JSON.stringify(SAMPLE_OPTIONS));

      const p1 = await standalonePresent(f.root, ["page", "--session-id", f.sessionId, "--file", htmlPath], f.depsFor(daemon));
      const p2 = await standalonePresent(f.root, ["page", "--session-id", f.sessionId, "--file", htmlPath], f.depsFor(daemon));
      expect(p1.requestId).toMatch(UUID_RE);
      expect(p2.requestId).toMatch(UUID_RE);
      expect(p1.requestId).not.toBe(p2.requestId);
      expect((p1 as { artifactId: string }).artifactId).not.toBe((p2 as { artifactId: string }).artifactId);
      expect(p2).not.toHaveProperty("replayed");

      const o1 = await standalonePresent(f.root, ["options", "--session-id", f.sessionId, "--file", optPath], f.depsFor(daemon));
      const o2 = await standalonePresent(f.root, ["options", "--session-id", f.sessionId, "--file", optPath], f.depsFor(daemon));
      expect(o1.requestId).toMatch(UUID_RE);
      expect(o2.requestId).toMatch(UUID_RE);
      expect(o1.requestId).not.toBe(o2.requestId);
      expect((o1 as { artifactId: string }).artifactId).not.toBe((o2 as { artifactId: string }).artifactId);
      expect(o2).not.toHaveProperty("replayed");

      expect(daemon.sessions.get(f.sessionId)!.getArtifacts()).toHaveLength(4);
    } finally {
      f.dispose();
    }
  });

  it("exposes exact generated requestId and retry flag after ambiguous failure and replays cleanly", async () => {
    const f = createFixture();
    try {
      const daemon = f.start();
      await f.open(daemon);
      const htmlPath = f.writeFile("recover.html", "<title>Recovery Page</title><p>Important proposal</p>");
      const optPath = f.writeFile("options.json", JSON.stringify(SAMPLE_OPTIONS));

      let pageErrMsg = "";
      try {
        await standalonePresent(
          f.root,
          ["page", "--session-id", f.sessionId, "--file", htmlPath],
          f.depsFor(daemon, { afterCommitThrow: new Error("socket reset by peer") }),
        );
      } catch (err) {
        pageErrMsg = (err as Error).message;
      }
      const pageIdMatch = /--request-id ([0-9a-f-]{36})/.exec(pageErrMsg);
      expect(pageIdMatch?.[1]).toBeDefined();
      expect(pageErrMsg).toContain("socket reset by peer");

      const pageRecovered = await standalonePresent(
        f.root,
        ["page", "--session-id", f.sessionId, "--request-id", pageIdMatch![1]!, "--file", htmlPath],
        f.depsFor(daemon),
      );
      expect(pageRecovered).toMatchObject({
        requestId: pageIdMatch![1]!,
        replayed: true,
        artifactId: expect.stringMatching(/^art_/),
      });

      let optErrMsg = "";
      try {
        await standalonePresent(
          f.root,
          ["options", "--session-id", f.sessionId, "--file", optPath],
          f.depsFor(daemon, { afterCommitThrow: new Error("gateway timeout") }),
        );
      } catch (err) {
        optErrMsg = (err as Error).message;
      }
      const optIdMatch = /--request-id ([0-9a-f-]{36})/.exec(optErrMsg);
      expect(optIdMatch?.[1]).toBeDefined();
      expect(optErrMsg).toContain("gateway timeout");

      const optRecovered = await standalonePresent(
        f.root,
        ["options", "--session-id", f.sessionId, "--request-id", optIdMatch![1]!, "--file", optPath],
        f.depsFor(daemon),
      );
      expect(optRecovered).toMatchObject({
        requestId: optIdMatch![1]!,
        replayed: true,
        artifactId: expect.stringMatching(/^art_/),
        decisionId: expect.stringMatching(/^dec_/),
      });

      const store = daemon.sessions.get(f.sessionId)!;
      expect(store.getArtifacts()).toHaveLength(2);
      expect(store.getPendingDecisions()).toHaveLength(1);

      // Unconfirmed daemon reply also surfaces the exact implicit requestId.
      await expect(
        standalonePresent(
          f.root,
          ["page", "--session-id", f.sessionId, "--file", htmlPath],
          f.depsFor(daemon, {
            generateRequestId: () => "11111111-2222-4333-8444-555555555555",
            overrideReply: { content: [], structuredContent: {} },
          }),
        ),
      ).rejects.toThrow("--request-id 11111111-2222-4333-8444-555555555555");
    } finally {
      f.dispose();
    }
  });

  it("infers missing --title (<title> -> <h1> -> filename), rejects blank explicit --title, and keeps watched --path retries replay-safe", async () => {
    const f = createFixture();
    try {
      const daemon = f.start();
      await f.open(daemon);
      const store = daemon.sessions.get(f.sessionId)!;

      const titleOf = (id: string) => store.getArtifacts().find((a) => a.id === id)?.title;

      const noTitleFile = f.writeFile("docs/untitled-body.html", "<p>Body with no title or h1</p>");
      let connected = false;
      const trackConnect: StandalonePresentDeps = {
        requireSession: f.depsFor(daemon).requireSession,
        connect: async (r, s) => { connected = true; return f.depsFor(daemon).connect!(r, s); },
      };
      await expect(
        standalonePresent(f.root, ["page", "--session-id", f.sessionId, "--file", noTitleFile, "--title", "   "], trackConnect),
      ).rejects.toThrow("--title must not be empty");
      expect(connected).toBe(false);

      const resFilename = await standalonePresent(
        f.root,
        ["page", "--session-id", f.sessionId, "--file", noTitleFile],
        f.depsFor(daemon),
      );
      expect(titleOf((resFilename as { artifactId: string }).artifactId)).toBe("untitled-body.html");

      const h1File = f.writeFile("docs/h1-only.html", "<h1>Heading Title &mdash; V1</h1><p>Body</p>");
      const resH1 = await standalonePresent(
        f.root,
        ["page", "--session-id", f.sessionId, "--file", h1File],
        f.depsFor(daemon),
      );
      expect(titleOf((resH1 as { artifactId: string }).artifactId)).toBe("Heading Title — V1");

      const explicitOverrideFile = f.writeFile("docs/both.html", "<title>Inferred Title</title><h1>H1</h1>");
      const resExplicit = await standalonePresent(
        f.root,
        ["page", "--session-id", f.sessionId, "--file", explicitOverrideFile, "--title", "Explicit Override"],
        f.depsFor(daemon),
      );
      expect(titleOf((resExplicit as { artifactId: string }).artifactId)).toBe("Explicit Override");

      // Watched --path with omitted --title: infers from validated daemon bytes
      // and replays on explicit retry even after a title edit OR source deletion.
      const watchedAbs = f.writeFile("docs/watched.html", "<title>Watched Original</title><p>Hello</p>");
      const watchedFirst = await standalonePresent(
        f.root,
        ["page", "--session-id", f.sessionId, "--path", watchedAbs],
        f.depsFor(daemon),
      );
      const watchedReqId = watchedFirst.requestId;
      const watchedArtId = (watchedFirst as { artifactId: string }).artifactId;
      expect(titleOf(watchedArtId)).toBe("Watched Original");

      f.writeFile("docs/watched.html", "<title>Watched Edited</title><p>Hello</p>");
      const replayAfterEdit = await standalonePresent(
        f.root,
        ["page", "--session-id", f.sessionId, "--request-id", watchedReqId, "--path", watchedAbs],
        f.depsFor(daemon),
      );
      expect(replayAfterEdit).toMatchObject({ artifactId: watchedArtId, replayed: true });

      fs.rmSync(watchedAbs);
      const replayAfterDelete = await standalonePresent(
        f.root,
        ["page", "--session-id", f.sessionId, "--request-id", watchedReqId, "--path", watchedAbs],
        f.depsFor(daemon),
      );
      expect(replayAfterDelete).toMatchObject({ artifactId: watchedArtId, replayed: true });
    } finally {
      f.dispose();
    }
  });

  it("keeps --request-id required on revise-page and reply-comment", async () => {
    const f = createFixture();
    try {
      const htmlPath = f.writeFile("rev.html", "<p>v2</p>");
      await expect(
        standaloneRevisePage(f.root, ["--session-id", f.sessionId, "--artifact-id", "art_1", "--file", htmlPath, "--reason", "Update"]),
      ).rejects.toThrow("Usage: deeppairing revise-page --session-id ID --artifact-id ID --request-id UUID");
      await expect(
        standaloneReplyComment(f.root, ["--session-id", f.sessionId, "--artifact-id", "art_1", "--comment-id", "cmt_1", "--answer", "Done"]),
      ).rejects.toThrow("Usage: deeppairing reply-comment --session-id ID --artifact-id ID --comment-id ID --request-id UUID");
    } finally {
      f.dispose();
    }
  });
});
