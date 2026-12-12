import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { useInboxStore } from "../inbox";

/**
 * #848 (Sol) — only the newest inbox request may land. A FAKE daemon whose
 * /api/inbox answers are released by the test, in any order.
 */
interface Held { url: string; release: (body: unknown, status?: number) => void }
let held: Held[] = [];

beforeEach(() => {
  held = [];
  useInboxStore.getState().reset();
  vi.stubGlobal("fetch", (input: RequestInfo | URL) =>
    new Promise<Response>((resolve) => {
      held.push({
        url: String(input),
        release: (body, status = 200) =>
          resolve(new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })),
      });
    }));
});
afterEach(() => vi.unstubAllGlobals());

const inboxWith = (title: string) => ({
  scope: "full",
  generatedAt: "2026-12-11T00:00:00.000Z",
  items: [{
    artifactId: "a", sessionId: "s", type: "plan", title, tier: "blocking", projectRoot: "/p", projectName: "p",
    projectHash: "abcd1234", live: true, port: 29001, isSelf: true, verified: true,
  }],
  totals: { items: 1, actionable: 1 },
});
const settle = () => new Promise((r) => setTimeout(r, 0));

describe("useInboxStore — the newest request wins", () => {
  it("an older poll answering after a newer refresh is dropped", async () => {
    const store = useInboxStore.getState();
    const poll = store.load();
    const refresh = store.load({ fresh: true });
    await settle();
    expect(held.map((h) => h.url)).toEqual(["/api/inbox", "/api/inbox?fresh=1"]);
    held[1]!.release(inboxWith("newer"));
    await refresh;
    held[0]!.release(inboxWith("older"));
    await poll;
    expect(useInboxStore.getState().inbox?.items[0]?.title).toBe("newer");
  });

  it("an older poll's ERROR does not replace a newer success", async () => {
    const store = useInboxStore.getState();
    const poll = store.load();
    const refresh = store.load({ fresh: true });
    await settle();
    held[1]!.release(inboxWith("newer"));
    await refresh;
    held[0]!.release({ error: "boom" }, 500);
    await poll;
    expect(useInboxStore.getState().error).toBeNull();
    expect(useInboxStore.getState().inbox?.items[0]?.title).toBe("newer");
  });

  it("in order, the later answer lands", async () => {
    const store = useInboxStore.getState();
    const first = store.load({ fresh: true });
    const second = store.load({ fresh: true });
    await settle();
    held[0]!.release(inboxWith("first"));
    await first;
    held[1]!.release(inboxWith("second"));
    await second;
    expect(useInboxStore.getState().inbox?.items[0]?.title).toBe("second");
  });
});
