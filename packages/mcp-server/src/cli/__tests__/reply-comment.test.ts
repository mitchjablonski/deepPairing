import { afterEach, describe, expect, it, vi } from "vitest";
import path from "node:path";
import { DaemonClient } from "../../daemon/client.js";
import { ensureDaemon } from "../../daemon/lifecycle.js";
import { createStandaloneSessionId } from "../../standalone-session-id.js";
import { readSessionDirectories } from "../session-selection.js";
import { standaloneReplyComment } from "../standalone-session.js";

// The server project shares its module cache between specs (isolate: false).
// Reload the CLI with this spec's dependency mocks, rather than retaining a
// standalone-session import bound to another spec's session-directory mock.
vi.hoisted(() => vi.resetModules());
vi.mock("../../daemon/lifecycle.js", () => ({ ensureDaemon: vi.fn() }));
vi.mock("../session-selection.js", () => ({ readSessionDirectories: vi.fn() }));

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

afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); });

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
