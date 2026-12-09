import { afterEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { withGlobalStore } from "../../__tests__/global-store-fixture.js";
import { PAGE_HTML_MAX_BYTES } from "@deeppairing/shared";
import { DaemonClient } from "../../daemon/client.js";
import { ensureDaemon } from "../../daemon/lifecycle.js";
import { createDaemonRoutes } from "../../daemon/routes.js";
import { createHttpRoutes } from "../../http/routes.js";
import type { ToolResult } from "../../mcp/tools/types.js";
import { projectHashOf } from "../../project-root.js";
import { createStandaloneSessionId } from "../../standalone-session-id.js";
import { FileStore } from "../../store/file-store.js";
import { readSessionDirectories } from "../session-selection.js";
import {
  standalonePresent,
  standaloneReplyComment,
  standaloneReadPageFeedback,
  standaloneRevisePage,
  standaloneSession,
  pageReceiptFromResult,
  type StandalonePresentDeps,
} from "../standalone-session.js";
import { ERROR_CODES } from "../../error-codes.js";

// Keep all standalone-session CLI consumers together: the server project uses
// isolate:false, so separate specs can capture different dependency mocks in
// the same cached CLI module. These suites share one mock fixture instead.
vi.mock("../../daemon/lifecycle.js", () => ({ ensureDaemon: vi.fn() }));
vi.mock("../session-selection.js", () => ({ readSessionDirectories: vi.fn() }));
afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); });

describe("standalone reply CLI fixture", () => {
  const root = path.resolve("reply-comment-project");
  const sessionId = createStandaloneSessionId(root);
  const requestId = "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA";
  const args = ["--session-id", sessionId, "--artifact-id", " page-1 ", "--comment-id", " human-1 ", "--request-id", requestId];
  const details = { sessionId, requestId: requestId.toLowerCase(), artifactId: "page-1", commentId: "human-1", replyCommentId: "reply-1" };

  function setup() {
    vi.mocked(readSessionDirectories).mockReturnValue([sessionId]);
    vi.mocked(ensureDaemon).mockResolvedValue({ port: 4881, authToken: "token" } as Awaited<ReturnType<typeof ensureDaemon>>);
    return vi.spyOn(DaemonClient.prototype, "replyStandaloneComment");
  }


  describe("standalone reply-comment CLI", () => {
    it("normalizes input and confirms the exact reply receipt, including replay", async () => {
      const reply = setup().mockResolvedValue({ content: [], structuredContent: { ...details, replayed: true } });
      await expect(standaloneReplyComment(root, [...args, "--answer", " Because. "])).resolves.toEqual({
        ...details, replayed: true, isError: undefined,
      });
      expect(reply).toHaveBeenCalledWith(root, requestId.toLowerCase(), "page-1", "human-1", "Because.", expect.any(AbortSignal));
    });

    it.each(["", "  ", "x".repeat(4097)])("refuses an empty or oversized answer before connecting", async (answer) => {
      setup();
      await expect(standaloneReplyComment(root, [...args, "--answer", answer])).rejects.toThrow();
      expect(ensureDaemon).not.toHaveBeenCalled();
    });

    it.each([{ sessionId: "other" }, { requestId: undefined }, { requestId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" },
      { artifactId: "other" }, { commentId: "other" }, { replyCommentId: "" }, { replayed: false }])(
      "refuses a mismatched or malformed confirmation %j", async (change) => {
        setup().mockResolvedValue({ content: [], structuredContent: { ...details, ...change } });
        await expect(standaloneReplyComment(root, [...args, "--answer", "Because."])).rejects.toThrow("did not confirm");
      },
    );

    it("retains a typed refusal without requiring success fields", async () => {
      setup().mockResolvedValue({ isError: true, content: [{ type: "text", text: "Read the moved comment." }],
        structuredContent: { code: "parent_superseded", currentArtifactId: "page-2" } });
      await expect(standaloneReplyComment(root, [...args, "--answer", "Because."])).resolves.toEqual({
        sessionId, requestId: requestId.toLowerCase(), isError: true, code: "parent_superseded",
        currentArtifactId: "page-2", message: "Read the moved comment.",
      });
    });

    it("keeps retry identity guidance on transport failure", async () => {
      setup().mockRejectedValue(new Error("offline"));
      await expect(standaloneReplyComment(root, [...args, "--answer", "Because."])).rejects.toThrow(
        "offline If retrying, use the same --request-id and reply input.",
      );
    });
  });

});

describe("standalone wait CLI fixture", () => {
  const root = path.resolve("page-feedback-wait-project");
  const sessionId = createStandaloneSessionId(root);
  const args = ["--session-id", sessionId, "--artifact-id", "page-1"];

  function setup() {
    vi.mocked(readSessionDirectories).mockReturnValue([sessionId]);
    vi.mocked(ensureDaemon).mockResolvedValue({ port: 4881, authToken: "token" } as Awaited<ReturnType<typeof ensureDaemon>>);
    return vi.spyOn(DaemonClient.prototype, "readStandalonePageFeedback");
  }


  describe("standalone page feedback wait CLI", () => {
    it.each(["0", "30001", "1.5", "-1", "", "Infinity", "1e3", " 1"])("refuses invalid wait %j before connecting", async (wait) => {
      const read = setup();
      vi.mocked(ensureDaemon).mockClear();
      await expect(standaloneReadPageFeedback(root, [...args, "--wait-ms", wait])).rejects.toThrow("whole number from 1 to 30000");
      expect(ensureDaemon).not.toHaveBeenCalled();
      expect(read).not.toHaveBeenCalled();
    });

    it("gives the same range error for --wait-ms=-1", async () => {
      const read = setup();
      vi.mocked(ensureDaemon).mockClear();
      await expect(standaloneReadPageFeedback(root, [...args, "--wait-ms=-1"])).rejects.toThrow("whole number from 1 to 30000");
      expect(ensureDaemon).not.toHaveBeenCalled();
      expect(read).not.toHaveBeenCalled();
    });

    it("preserves the passive request and installs no interrupt listener", async () => {
      const read = setup().mockResolvedValue({} as never);
      const listeners = process.listenerCount("SIGINT");
      await standaloneReadPageFeedback(root, args);
      expect(read).toHaveBeenCalledWith(root, "page-1", expect.any(AbortSignal));
      expect(process.listenerCount("SIGINT")).toBe(listeners);
    });

    it.each([1, 30000])("passes wait %i and removes its listener after success", async (waitMs) => {
      const receipt = { waitStatus: "timed_out", companionSeen: false };
      const read = setup().mockResolvedValue(receipt as never);
      const listeners = process.listenerCount("SIGINT");
      await expect(standaloneReadPageFeedback(root, [...args, "--wait-ms", String(waitMs)])).resolves.toEqual(receipt);
      expect(read).toHaveBeenCalledWith(root, "page-1", expect.any(AbortSignal), waitMs);
      expect(process.listenerCount("SIGINT")).toBe(listeners);
    });

    it("aborts the bound request on Ctrl-C and cleans up", async () => {
      const listeners = process.listenerCount("SIGINT");
      let requestSignal: AbortSignal | undefined;
      setup().mockImplementation(async (_root, _id, signal) => {
        requestSignal = signal;
        return new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          process.emit("SIGINT");
        });
      });
      await expect(standaloneReadPageFeedback(root, [...args, "--wait-ms", "30000"])).rejects.toMatchObject({ code: ERROR_CODES.standalone_page_wait_interrupted });
      expect(requestSignal?.aborted).toBe(true);
      expect(process.listenerCount("SIGINT")).toBe(listeners);
    });

    it.each(["resolve", "reject"] as const)("settles promptly on Ctrl-C during discovery and ignores a late %s", async (outcome) => {
      const read = setup();
      let finishConnection!: (value: Awaited<ReturnType<typeof ensureDaemon>>) => void;
      let failConnection!: (reason: Error) => void;
      vi.mocked(ensureDaemon).mockImplementationOnce(() => new Promise((resolve, reject) => {
        finishConnection = resolve;
        failConnection = reject;
      }));
      const listeners = process.listenerCount("SIGINT");
      const pending = standaloneReadPageFeedback(root, [...args, "--wait-ms", "30000"]);
      process.emit("SIGINT");
      await expect(pending).rejects.toMatchObject({ code: ERROR_CODES.standalone_page_wait_interrupted });
      expect(process.listenerCount("SIGINT")).toBe(listeners);
      expect(read).not.toHaveBeenCalled();
      if (outcome === "resolve") finishConnection({ port: 4881, authToken: "token" } as Awaited<ReturnType<typeof ensureDaemon>>);
      else failConnection(new Error("late discovery failure"));
      await Promise.resolve();
      await Promise.resolve();
      expect(read).not.toHaveBeenCalled();
      expect(process.listenerCount("SIGINT")).toBe(listeners);
    });

    it("removes its listener when daemon connection fails", async () => {
      setup();
      vi.mocked(ensureDaemon).mockRejectedValueOnce(new Error("offline"));
      const listeners = process.listenerCount("SIGINT");
      await expect(standaloneReadPageFeedback(root, [...args, "--wait-ms", "1"])).rejects.toThrow("offline");
      expect(process.listenerCount("SIGINT")).toBe(listeners);
    });
  });

});

describe("standalone page receipt mapping", () => {
  const receipt = { sessionId: "review_x", requestId: "11111111-1111-4111-8111-111111111111" };
  const url = "http://localhost:20001/?session=review_x";
  const artifactUrl = `${url}&artifact=art_1`;
  const ok = (structuredContent: Record<string, unknown>) => ({ content: [{ type: "text" as const, text: "ok" }], structuredContent });

  describe("pageReceiptFromResult", () => {
    it("passes a fresh file-backed present through", () => {
      expect(pageReceiptFromResult(receipt, url, ok({ artifactId: "art_1", sourcePath: "docs/p.html" })))
        .toEqual({ ...receipt, artifactId: "art_1", companionUrl: url, artifactUrl, sourcePath: "docs/p.html" });
    });

    it("carries non-blocking lint warnings into the CLI JSON (#714 gap 6)", () => {
      const warnings = [{ code: "no_headings", message: "The page has no headings." }];
      expect(pageReceiptFromResult(receipt, url, ok({ artifactId: "art_1", warnings })))
        .toEqual({ ...receipt, artifactId: "art_1", companionUrl: url, artifactUrl, warnings });
      expect(pageReceiptFromResult(receipt, url, ok({ artifactId: "art_1", warnings: [] }))).not.toHaveProperty("warnings");
    });

    it("carries status, the successor (including currentStatus) and the moved note on a replay", () => {
      expect(pageReceiptFromResult(receipt, url, ok({
        artifactId: "art_1", sourcePath: "docs/p.html", replayed: true, status: "superseded",
        currentArtifactId: "art_2", currentVersion: 2, currentStatus: "draft",
      }))).toEqual({
        ...receipt, artifactId: "art_1", companionUrl: url, artifactUrl, sourcePath: "docs/p.html", replayed: true, status: "superseded",
        currentArtifactId: "art_2", currentVersion: 2, currentStatus: "draft",
        note: "replayed; the page has since moved to v2 (art_2)",
      });
    });

    it("keeps a still-approved parent's real status beside its successor, and notes a closed page without one", () => {
      expect(pageReceiptFromResult(receipt, url, ok({
        artifactId: "art_1", replayed: true, status: "approved", currentArtifactId: "art_2", currentVersion: 2, currentStatus: "draft",
      }))).toMatchObject({ artifactUrl, status: "approved", currentArtifactId: "art_2", currentStatus: "draft", note: "replayed; the page has since moved to v2 (art_2)" });
      expect(pageReceiptFromResult(receipt, url, ok({ artifactId: "art_1", replayed: true, status: "rejected" })))
        .toEqual({ ...receipt, artifactId: "art_1", companionUrl: url, artifactUrl, replayed: true, status: "rejected", note: "replayed; the page is rejected" });
      expect(pageReceiptFromResult(receipt, url, ok({ artifactId: "art_1", replayed: true, status: "draft" })))
        .toEqual({ ...receipt, artifactId: "art_1", companionUrl: url, artifactUrl, replayed: true, status: "draft" });
    });

    it("maps a gate refusal to the typed receipt with the verbatim reason", () => {
      expect(pageReceiptFromResult(receipt, url, {
        content: [{ type: "text", text: "Blocked." }], isError: true,
        structuredContent: { code: "rejected_approach_blocked", reason: "No Redis here." },
      })).toEqual({
        ...receipt, isError: true, code: "rejected_approach_blocked", reason: "No Redis here.",
        message: "Blocked. Reuse the request ID for unchanged input. Use a new UUID if you change the input.",
      });
    });
  });

});

describe("standalone open/resume (#808)", () => {
  const root = path.resolve("standalone-session-project");
  const sessionId = createStandaloneSessionId(root);

  it("passes { standalone: true } to ensureDaemon on open and resume", async () => {
    vi.mocked(readSessionDirectories).mockReturnValue([sessionId]);
    vi.mocked(ensureDaemon).mockResolvedValue({ port: 4881, authToken: "token" } as Awaited<ReturnType<typeof ensureDaemon>>);
    const openSpy = vi.spyOn(DaemonClient.prototype, "openStandaloneReview").mockResolvedValue({});

    await standaloneSession(root, "open", []);
    await standaloneSession(root, "resume", [sessionId]);

    expect(ensureDaemon).toHaveBeenNthCalledWith(1, root, { standalone: true });
    expect(ensureDaemon).toHaveBeenNthCalledWith(2, root, { standalone: true });
    expect(openSpy).toHaveBeenCalledTimes(2);
  });
});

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

function createPresentFixture() {
  const fx = withGlobalStore("dp-cli-present-");
  const root = fx.dir;
  const sessionId = createStandaloneSessionId(root);
  const allStores: FileStore[] = [];

  const start = () => {
    const sessions = new Map<string, FileStore>();
    const app = createDaemonRoutes(
      sessions,
      new Map(),
      (sid) => {
        const store = new FileStore(root, sid);
        sessions.set(sid, store);
        allStores.push(store);
        return store;
      },
      () => {},
      () => {},
      root,
      "test-token",
      undefined,
      undefined,
      () => 42000,
    );
    return {
      app,
      publicApp: createHttpRoutes((sid) => sessions.get(sid ?? ""), root, () => {}),
      sessions,
    };
  };

  type FakeRoutesDaemon = ReturnType<typeof start>;

  const request = (daemon: FakeRoutesDaemon, route: string, body: object, sid = sessionId) =>
    daemon.app.request(`http://localhost/api/internal/sessions/${sid}/${route}`, {
      method: "POST",
      headers: {
        Host: "localhost",
        "Content-Type": "application/json",
        "X-Project-Hash": projectHashOf(root),
        Authorization: "Bearer test-token",
      },
      body: JSON.stringify({ expectedProjectRoot: root, ...body }),
    });

  const open = async (daemon: FakeRoutesDaemon, sid = sessionId) => {
    const res = await request(daemon, "open-review", { mode: "open" }, sid);
    expect(res.status).toBe(200);
  };

  const depsFor = (
    daemon: FakeRoutesDaemon,
    hooks?: {
      afterOpenThrow?: Error;
      afterCommitThrow?: Error;
      overrideReply?: unknown;
      generateRequestId?: () => string;
      generateSessionId?: (projectRoot: string) => string;
      onConnectCall?: (sid: string) => void;
      onOpenCall?: (sid: string) => void;
    },
  ): StandalonePresentDeps => ({
    requireSession: (projectRoot, sid) => {
      const sessionDir = path.join(projectRoot, ".deeppairing", "sessions", sid);
      if (!fs.existsSync(sessionDir)) throw new Error("No standalone session with that ID exists in this project.");
    },
    ...(hooks?.generateRequestId ? { generateRequestId: hooks.generateRequestId } : {}),
    ...(hooks?.generateSessionId ? { generateSessionId: hooks.generateSessionId } : {}),
    connect: async (_projectRoot, sid) => {
      hooks?.onConnectCall?.(sid);
      const fakeClient: NonNullable<StandalonePresentDeps["connect"]> extends (...args: never[]) => Promise<{ client: infer C }> ? C : never = {
        openStandaloneReview: async (_mode, _expectedProjectRoot) => {
          hooks?.onOpenCall?.(sid);
          const res = await request(daemon, "open-review", { mode: "open" }, sid);
          if (hooks?.afterOpenThrow) throw hooks.afterOpenThrow;
          const body = (await res.json()) as { structuredContent?: { endedAt?: string }; endedAt?: string };
          return { endedAt: body.structuredContent?.endedAt ?? body.endedAt };
        },
        presentStandaloneOptions: async (_expectedProjectRoot, operationId, args) => {
          const res = await request(daemon, "present-options", { operationId, args }, sid);
          const body = (await res.json()) as ToolResult;
          if (hooks?.afterCommitThrow) throw hooks.afterCommitThrow;
          return (hooks && "overrideReply" in hooks ? hooks.overrideReply : body) as ToolResult;
        },
        presentStandalonePage: async (_expectedProjectRoot, operationId, args) => {
          const res = await request(daemon, "present-page", { operationId, args }, sid);
          const body = (await res.json()) as ToolResult;
          if (hooks?.afterCommitThrow) throw hooks.afterCommitThrow;
          return (hooks && "overrideReply" in hooks ? hooks.overrideReply : body) as ToolResult;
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
    request,
    depsFor,
    writeFile,
    dispose: () => {
      for (const store of allStores) store.dispose();
      fx.dispose();
    },
  };
}

describe("standalone present --request-id & inferred --title (#819 sts-ex75)", () => {
  it.each([null, { isError: true, content: [null] }])(
    "retains generated retry identity after a committed presentation returns malformed JSON %j", async (overrideReply) => {
      const f = createPresentFixture();
      try {
        const daemon = f.start();
        await f.open(daemon);
        const files = {
          page: f.writeFile("malformed.html", "<title>Recover malformed reply</title>"),
          options: f.writeFile("malformed-options.json", JSON.stringify(SAMPLE_OPTIONS)),
        };
        for (const kind of ["page", "options"] as const) {
          const requestId = randomUUID();
          const args = [kind, "--session-id", f.sessionId, "--file", files[kind]];
          await expect(standalonePresent(f.root, args, f.depsFor(daemon, {
            overrideReply, generateRequestId: () => requestId,
          }))).rejects.toThrow(`pass --request-id ${requestId}`);
          const replay = await standalonePresent(f.root, [...args, "--request-id", requestId], f.depsFor(daemon));
          expect(replay).toMatchObject({ requestId, replayed: true, artifactId: expect.stringMatching(/^art_/) });
        }
        expect(daemon.sessions.get(f.sessionId)!.getArtifacts()).toHaveLength(2);
      } finally {
        f.dispose();
      }
    },
  );

  it("preserves explicit --request-id validation, exact replay, and changed-payload conflict", async () => {
    const f = createPresentFixture();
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

      const expectedCompanion = `http://localhost:42000/?session=${encodeURIComponent(f.sessionId)}`;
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
        companionUrl: expectedCompanion,
        artifactUrl: `${expectedCompanion}&artifact=${(firstPage as { artifactId: string }).artifactId}`,
      });
      const replayPage = await standalonePresent(
        f.root,
        ["page", "--session-id", f.sessionId, "--request-id", pageOp, "--file", htmlPath],
        f.depsFor(daemon),
      );
      expect(replayPage).toMatchObject({
        requestId: pageOp.toLowerCase(),
        artifactId: (firstPage as { artifactId: string }).artifactId,
        companionUrl: expectedCompanion,
        artifactUrl: (firstPage as { artifactUrl: string }).artifactUrl,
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
      expect(firstOpt).toMatchObject({
        companionUrl: expectedCompanion,
        artifactUrl: `${expectedCompanion}&artifact=${(firstOpt as { artifactId: string }).artifactId}`,
      });
      const replayOpt = await standalonePresent(
        f.root,
        ["options", "--session-id", f.sessionId, "--request-id", optOp, "--file", optPath],
        f.depsFor(daemon),
      );
      expect(replayOpt).toMatchObject({
        requestId: optOp,
        artifactId: (firstOpt as { artifactId: string }).artifactId,
        decisionId: (firstOpt as { decisionId: string }).decisionId,
        companionUrl: expectedCompanion,
        artifactUrl: (firstOpt as { artifactUrl: string }).artifactUrl,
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
    const f = createPresentFixture();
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
    const f = createPresentFixture();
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

      const expectedCompanion = `http://localhost:42000/?session=${encodeURIComponent(f.sessionId)}`;
      const pageRecovered = await standalonePresent(
        f.root,
        ["page", "--session-id", f.sessionId, "--request-id", pageIdMatch![1]!, "--file", htmlPath],
        f.depsFor(daemon),
      );
      expect(pageRecovered).toMatchObject({
        requestId: pageIdMatch![1]!,
        replayed: true,
        artifactId: expect.stringMatching(/^art_/),
        companionUrl: expectedCompanion,
        artifactUrl: `${expectedCompanion}&artifact=${(pageRecovered as { artifactId: string }).artifactId}`,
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
        companionUrl: expectedCompanion,
        artifactUrl: `${expectedCompanion}&artifact=${(optRecovered as { artifactId: string }).artifactId}`,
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
    const f = createPresentFixture();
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
    const f = createPresentFixture();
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

describe("standalone one-command present page --file (#819 sts-xf4o)", () => {
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

  it("auto-opens a project-scoped standalone session, returns all IDs + URL, creates no .claude dir, and accepts companion comments", async () => {
    const f = createPresentFixture();
    try {
      const daemon = f.start();
      const pagePath = f.writeFile("plan.html", "<title>One-Command Review</title><p>Hello world</p>");
      const res = await standalonePresent(f.root, ["page", "--file", pagePath], f.depsFor(daemon));

      expect(res.isError).toBeUndefined();
      expect(res.sessionId).toMatch(/^review_/);
      expect(res.requestId).toMatch(UUID_RE);
      const expectedCompanion = `http://localhost:42000/?session=${encodeURIComponent(res.sessionId)}`;
      expect(res).toMatchObject({
        artifactId: expect.stringMatching(/^art_/),
        companionUrl: expectedCompanion,
        artifactUrl: `${expectedCompanion}&artifact=${(res as { artifactId: string }).artifactId}`,
      });
      expect(fs.existsSync(path.join(f.root, ".claude"))).toBe(false);

      const store = daemon.sessions.get(res.sessionId)!;
      expect(store).toBeDefined();
      expect(store.getArtifacts()).toMatchObject([{ id: (res as { artifactId: string }).artifactId, title: "One-Command Review" }]);

      // Reviewer opens the returned companionUrl session and leaves feedback after one-shot returns.
      const artifactId = (res as { artifactId: string }).artifactId;
      const stateRes = await daemon.publicApp.request(
        `http://localhost/api/state?session=${encodeURIComponent(res.sessionId)}`,
        {
          headers: {
            Host: "localhost",
            "X-Project-Hash": projectHashOf(f.root),
            "X-Session-Id": res.sessionId,
          },
        },
      );
      expect(stateRes.status).toBe(200);
      const stateJson = (await stateRes.json()) as { artifacts: Array<{ id: string }> };
      expect(stateJson.artifacts.some((a) => a.id === artifactId)).toBe(true);

      const postComment = (body: object) =>
        daemon.publicApp.request("http://localhost/api/comments", {
          method: "POST",
          headers: {
            Host: "localhost",
            "Content-Type": "application/json",
            "X-Project-Hash": projectHashOf(f.root),
            "X-Session-Id": res.sessionId,
          },
          body: JSON.stringify(body),
        });

      const anchoredRes = await postComment({
        artifactId,
        content: "Anchored question.",
        intent: "question",
        target: {
          artifactId,
          htmlAnchor: { kind: "element", locator: "p", quote: "Hello world", version: 1 },
        },
      });
      expect(anchoredRes.status).toBe(200);

      const noteRes = await postComment({
        artifactId,
        content: "Page-level note.",
        target: { artifactId },
      });
      expect(noteRes.status).toBe(200);

      const fbRes = await f.request(
        daemon,
        "read-page-feedback",
        { artifactId },
        res.sessionId,
      );
      expect(fbRes.status).toBe(200);
      const fbJson = (await fbRes.json()) as {
        comments: Array<{ content: string }>;
        notes: Array<{ content: string }>;
      };
      expect(fbJson.comments.map((c) => c.content)).toContain("Anchored question.");
      expect(fbJson.notes.map((n) => n.content)).toContain("Page-level note.");
    } finally {
      f.dispose();
    }
  });

  it("rejects invalid implicit inputs before connecting or creating any session", async () => {
    const f = createPresentFixture();
    try {
      const daemon = f.start();
      let connectCalls = 0;
      let openCalls = 0;
      const deps = f.depsFor(daemon, {
        onConnectCall: () => { connectCalls++; },
        onOpenCall: () => { openCalls++; },
      });
      const emptyFile = f.writeFile("empty.html", "   \n");
      const untitled = f.writeFile("notes.txt", "<p>Body only</p>");
      const oversized = path.join(f.root, "oversized.html");
      fs.writeFileSync(oversized, `<title>Big</title><p>${"x".repeat(PAGE_HTML_MAX_BYTES)}</p>`, "utf8");
      const nearCapHtml = path.join(f.root, "near-cap.html");
      fs.writeFileSync(nearCapHtml, `<title>Near Cap</title><p>${"a".repeat(PAGE_HTML_MAX_BYTES - 1024)}</p>`, "utf8");
      const escapingSummary = '"'.repeat(160 * 1024);
      const badUtf8Expanding = path.join(f.root, "bad-utf8.html");
      fs.writeFileSync(badUtf8Expanding, Buffer.alloc(Math.floor(PAGE_HTML_MAX_BYTES / 2), 0xff));
      const noExtFile = f.writeFile("page.html", "<title>Valid</title>");

      await expect(standalonePresent(f.root, ["page", "--file", path.join(f.root, "missing.html")], deps)).rejects.toThrow();
      await expect(standalonePresent(f.root, ["page", "--file", emptyFile], deps)).rejects.toThrow("The page file is empty");
      await expect(standalonePresent(f.root, ["page", "--file", oversized], deps)).rejects.toThrow("over the");
      await expect(
        standalonePresent(f.root, ["page", "--file", nearCapHtml, "--summary", escapingSummary], deps),
      ).rejects.toThrow("standalone page cap");
      await expect(standalonePresent(f.root, ["page", "--file", badUtf8Expanding], deps)).rejects.toThrow("PAYLOAD_TOO_LARGE");
      await expect(standalonePresent(f.root, ["page", "--file", noExtFile, "--concept", ""], deps)).rejects.toThrow("INPUT_VALIDATION_FAILED");
      await expect(standalonePresent(f.root, ["page", "--file", noExtFile, "--title", "   "], deps)).rejects.toThrow("--title must not be empty");
      await expect(standalonePresent(f.root, ["page", "--file", untitled, "--title", ""], deps)).rejects.toThrow("--title must not be empty");
      await expect(standalonePresent(f.root, ["page", "--path", noExtFile], deps)).rejects.toThrow("--session-id is required with --path");
      await expect(
        standalonePresent(f.root, ["page", "--request-id", randomUUID(), "--file", noExtFile], deps),
      ).rejects.toThrow("--session-id is required when --request-id is supplied");
      await expect(standalonePresent(f.root, ["options", "--file", noExtFile], deps)).rejects.toThrow(
        "Usage: deeppairing present options --session-id ID",
      );

      expect(connectCalls).toBe(0);
      expect(openCalls).toBe(0);
      expect(daemon.sessions.size).toBe(0);
    } finally {
      f.dispose();
    }
  });

  it("surfaces connect failures on auto-open without a resume hint", async () => {
    const f = createPresentFixture();
    try {
      const daemon = f.start();
      const htmlPath = f.writeFile("connect-fail.html", "<title>Connect Fail</title><p>Body</p>");
      let connectErrMsg = "";
      try {
        await standalonePresent(f.root, ["page", "--file", htmlPath], {
          connect: async () => { throw new Error("daemon failed to start"); },
        });
      } catch (err) {
        connectErrMsg = (err as Error).message;
      }
      expect(connectErrMsg).toBe("daemon failed to start");
      expect(connectErrMsg).not.toMatch(/resume/i);
      expect(connectErrMsg).not.toContain("--session-id");
      expect(daemon.sessions.size).toBe(0);
    } finally {
      f.dispose();
    }
  });

  it("keeps competing standalone reviews intact and preserves explicit-session rejection", async () => {
    const f = createPresentFixture();
    try {
      const daemon = f.start();
      await f.open(daemon);
      const firstPage = f.writeFile("first.html", "<title>Existing Review</title><p>First</p>");
      const explicitRes = await standalonePresent(
        f.root,
        ["page", "--session-id", f.sessionId, "--file", firstPage],
        f.depsFor(daemon),
      );
      expect(explicitRes.sessionId).toBe(f.sessionId);

      const secondPage = f.writeFile("second.html", "<title>Second Review</title><p>Second</p>");
      const implicitRes = await standalonePresent(f.root, ["page", "--file", secondPage], f.depsFor(daemon));
      expect(implicitRes.sessionId).not.toBe(f.sessionId);
      expect(daemon.sessions.size).toBe(2);
      expect(daemon.sessions.get(f.sessionId)!.getArtifacts()).toHaveLength(1);
      expect(daemon.sessions.get(implicitRes.sessionId)!.getArtifacts()).toHaveLength(1);

      await expect(
        standalonePresent(
          f.root,
          ["page", "--session-id", "review_deadbeef_00000000-0000-4000-8000-000000000000", "--file", secondPage],
          f.depsFor(daemon),
        ),
      ).rejects.toThrow("No standalone session with that ID exists in this project.");
    } finally {
      f.dispose();
    }
  });

  it("reports allocated sessionId on lost open and reports both IDs for safe replay on lost present", async () => {
    const f = createPresentFixture();
    try {
      const daemon = f.start();
      const htmlPath = f.writeFile("recover.html", "<title>Auto-Open Recover</title><p>Body</p>");
      const allocatedSid = createStandaloneSessionId(f.root);
      const fixedReqId = "22222222-3333-4444-8555-666666666666";

      await expect(
        standalonePresent(
          f.root,
          ["page", "--file", htmlPath],
          f.depsFor(daemon, {
            generateSessionId: () => allocatedSid,
            afterOpenThrow: new Error("open socket reset"),
          }),
        ),
      ).rejects.toThrow(`deeppairing resume ${allocatedSid}`);

      const sid2 = createStandaloneSessionId(f.root);
      let throwMsg = "";
      try {
        await standalonePresent(
          f.root,
          ["page", "--file", htmlPath],
          f.depsFor(daemon, {
            generateSessionId: () => sid2,
            generateRequestId: () => fixedReqId,
            afterCommitThrow: new Error("present socket reset"),
          }),
        );
      } catch (err) {
        throwMsg = (err as Error).message;
      }
      expect(throwMsg).toContain(`--session-id ${sid2} --request-id ${fixedReqId}`);

      const recovered = await standalonePresent(
        f.root,
        ["page", "--session-id", sid2, "--request-id", fixedReqId, "--file", htmlPath],
        f.depsFor(daemon),
      );
      expect(recovered).toMatchObject({
        sessionId: sid2,
        requestId: fixedReqId,
        replayed: true,
        artifactId: expect.stringMatching(/^art_/),
      });
      expect(daemon.sessions.get(sid2)!.getArtifacts()).toHaveLength(1);

      const sid3 = createStandaloneSessionId(f.root);
      const req3 = "33333333-4444-4555-8666-777777777777";
      await expect(
        standalonePresent(
          f.root,
          ["page", "--file", htmlPath],
          f.depsFor(daemon, {
            generateSessionId: () => sid3,
            generateRequestId: () => req3,
            overrideReply: { isError: true, content: [null] },
          }),
        ),
      ).rejects.toThrow(`--session-id ${sid3} --request-id ${req3}`);
    } finally {
      f.dispose();
    }
  });
});
