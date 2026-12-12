import { randomBytes } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readDaemonInfo } from "../../daemon/lifecycle.js";
import { INVITATION_LIFETIME_MS } from "../../daemon/remote-review/grants.js";
import { readOperatorCapability } from "../../daemon/remote-review/operator-capability.js";
import { createStandaloneSessionId } from "../../standalone-session-id.js";
import { runRemoteReviewCommand } from "../remote-review.js";

vi.mock("../../daemon/lifecycle.js", () => ({ readDaemonInfo: vi.fn() }));
vi.mock("../../daemon/remote-review/operator-capability.js", async (original) => ({
  ...await original<typeof import("../../daemon/remote-review/operator-capability.js")>(),
  readOperatorCapability: vi.fn(),
}));

const projectRoot = "/test-project";
const sessionId = createStandaloneSessionId(projectRoot);
const port = 3847;
const origin = "https://review.example.test";
const invitation = randomBytes(16).toString("hex") + "." + randomBytes(32).toString("hex");
const secret = randomBytes(32).toString("hex");
const instanceId = randomBytes(12).toString("hex");
const preview = () => Response.json({ origin, ticket: randomBytes(16).toString("hex"), lifetimeMs: INVITATION_LIFETIME_MS });

function fixture() {
  const fetch = vi.fn<typeof globalThis.fetch>();
  const io = {
    projectRoot,
    stdinIsTTY: true,
    stdoutIsTTY: true,
    env: {},
    fetch,
    readLine: vi.fn<() => Promise<string | null>>().mockResolvedValue("invite"),
    write: vi.fn<(value: string) => void>(),
    writeErr: vi.fn<(value: string) => void>(),
  };
  return { fetch, io };
}

beforeEach(() => {
  vi.mocked(readDaemonInfo).mockReturnValue({ pid: 100, port, startedAt: "fixture", instanceId });
  vi.mocked(readOperatorCapability).mockReturnValue({ port, secret });
});

describe("terminal remote review commands", () => {
  it("refuses issuance without two terminal streams and outside supported context", async () => {
    const { fetch, io } = fixture();
    for (const blocked of [
      { stdinIsTTY: false },
      { stdoutIsTTY: false },
      { env: { CI: "true" } },
      { env: { CLAUDECODE: "1" } },
    ]) {
      expect(await runRemoteReviewCommand(["invite", sessionId], { ...io, ...blocked })).toBe(1);
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("previews but never issues after a canceled confirmation", async () => {
    const { fetch, io } = fixture();
    fetch.mockResolvedValueOnce(preview());
    io.readLine.mockResolvedValueOnce(null);
    expect(await runRemoteReviewCommand(["invite", sessionId], io)).toBe(1);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(io.write.mock.calls.flat().join("")).not.toContain("#invite=");
  });

  it("uses only the local operator endpoint and prints the link once", async () => {
    const { fetch, io } = fixture();
    fetch.mockResolvedValueOnce(preview()).mockResolvedValueOnce(Response.json({ invitation }, { status: 201 }));
    expect(await runRemoteReviewCommand(["invite", sessionId], io)).toBe(0);
    expect(fetch).toHaveBeenNthCalledWith(1, `http://127.0.0.1:${port}/api/remote-review/invite/preview`, expect.objectContaining({ redirect: "error" }));
    expect(fetch).toHaveBeenNthCalledWith(2, `http://127.0.0.1:${port}/api/remote-review/invite`, expect.objectContaining({ redirect: "error" }));
    expect(io.write.mock.calls.filter(([value]) => value.includes("#invite="))).toEqual([[`${origin}/remote/#invite=${invitation}\n`]]);
    expect(io.write.mock.calls.flat().join("")).not.toContain(secret);
  });
});
