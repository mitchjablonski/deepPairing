import { afterEach, describe, expect, it, vi } from "vitest";
import path from "node:path";
import { DaemonClient } from "../../daemon/client.js";
import { ensureDaemon } from "../../daemon/lifecycle.js";
import { createStandaloneSessionId } from "../../standalone-session-id.js";
import { readSessionDirectories } from "../session-selection.js";
import { standaloneReadPageFeedback } from "../standalone-session.js";
import { ERROR_CODES } from "../../error-codes.js";

vi.mock("../../daemon/lifecycle.js", () => ({ ensureDaemon: vi.fn() }));
vi.mock("../session-selection.js", () => ({ readSessionDirectories: vi.fn() }));

const root = path.resolve("page-feedback-wait-project");
const sessionId = createStandaloneSessionId(root);
const args = ["--session-id", sessionId, "--artifact-id", "page-1"];

function setup() {
  vi.mocked(readSessionDirectories).mockReturnValue([sessionId]);
  vi.mocked(ensureDaemon).mockResolvedValue({ port: 4881, authToken: "token" } as Awaited<ReturnType<typeof ensureDaemon>>);
  return vi.spyOn(DaemonClient.prototype, "readStandalonePageFeedback");
}

afterEach(() => vi.restoreAllMocks());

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
