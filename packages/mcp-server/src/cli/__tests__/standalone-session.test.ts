import { afterEach, describe, expect, it, vi } from "vitest";
import path from "node:path";
import { DaemonClient } from "../../daemon/client.js";
import { ensureDaemon } from "../../daemon/lifecycle.js";
import { createStandaloneSessionId } from "../../standalone-session-id.js";
import { readSessionDirectories } from "../session-selection.js";
import { standaloneReplyComment, standaloneReadPageFeedback, standaloneSession, pageReceiptFromResult } from "../standalone-session.js";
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
  const ok = (structuredContent: Record<string, unknown>) => ({ content: [{ type: "text" as const, text: "ok" }], structuredContent });

  describe("pageReceiptFromResult", () => {
    it("passes a fresh file-backed present through", () => {
      expect(pageReceiptFromResult(receipt, url, ok({ artifactId: "art_1", sourcePath: "docs/p.html" })))
        .toEqual({ ...receipt, artifactId: "art_1", companionUrl: url, sourcePath: "docs/p.html" });
    });

    it("carries non-blocking lint warnings into the CLI JSON (#714 gap 6)", () => {
      const warnings = [{ code: "no_headings", message: "The page has no headings." }];
      expect(pageReceiptFromResult(receipt, url, ok({ artifactId: "art_1", warnings })))
        .toEqual({ ...receipt, artifactId: "art_1", companionUrl: url, warnings });
      expect(pageReceiptFromResult(receipt, url, ok({ artifactId: "art_1", warnings: [] }))).not.toHaveProperty("warnings");
    });

    it("carries status, the successor (including currentStatus) and the moved note on a replay", () => {
      expect(pageReceiptFromResult(receipt, url, ok({
        artifactId: "art_1", sourcePath: "docs/p.html", replayed: true, status: "superseded",
        currentArtifactId: "art_2", currentVersion: 2, currentStatus: "draft",
      }))).toEqual({
        ...receipt, artifactId: "art_1", companionUrl: url, sourcePath: "docs/p.html", replayed: true, status: "superseded",
        currentArtifactId: "art_2", currentVersion: 2, currentStatus: "draft",
        note: "replayed; the page has since moved to v2 (art_2)",
      });
    });

    it("keeps a still-approved parent's real status beside its successor, and notes a closed page without one", () => {
      expect(pageReceiptFromResult(receipt, url, ok({
        artifactId: "art_1", replayed: true, status: "approved", currentArtifactId: "art_2", currentVersion: 2, currentStatus: "draft",
      }))).toMatchObject({ status: "approved", currentArtifactId: "art_2", currentStatus: "draft", note: "replayed; the page has since moved to v2 (art_2)" });
      expect(pageReceiptFromResult(receipt, url, ok({ artifactId: "art_1", replayed: true, status: "rejected" })))
        .toEqual({ ...receipt, artifactId: "art_1", companionUrl: url, replayed: true, status: "rejected", note: "replayed; the page is rejected" });
      expect(pageReceiptFromResult(receipt, url, ok({ artifactId: "art_1", replayed: true, status: "draft" })))
        .toEqual({ ...receipt, artifactId: "art_1", companionUrl: url, replayed: true, status: "draft" });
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
