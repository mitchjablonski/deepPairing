import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hostForProject, targetForProject, useContextBankStore } from "../contextBank";

interface HeldRequest {
  url: string;
  respond: (body: unknown, status?: number) => void;
  reject: (error: Error) => void;
}

const fetchMock = vi.fn<(input: RequestInfo | URL) => Promise<Response>>();
let queued: HeldRequest[];
let waiting: ((request: HeldRequest) => void) | undefined;

function nextRequest(): Promise<HeldRequest> {
  const request = queued.shift();
  if (request) return Promise.resolve(request);
  return new Promise((resolve) => { waiting = resolve; });
}

const store = useContextBankStore.getState;
const bankAt = (second: string) => ({
  generatedAt: "2026-12-19T00:00:" + second + ".000Z",
  projects: [],
  totals: { projects: 0, sessions: 0, openDecisions: 0, needsYou: 0, waitingOnAgent: 0, staleProjects: 0 },
  staleAfterDays: 21,
});
const olderBank = bankAt("01");
const newerBank = bankAt("02");
const projectRoot = "/peer";
const olderPeers = { projects: [{ projectRoot, port: 3901 }] };
const newerPeers = { projects: [{ projectRoot, port: 3902 }] };

beforeEach(() => {
  store().reset();
  queued = [];
  waiting = undefined;
  fetchMock.mockReset();
  fetchMock.mockImplementation((input) => new Promise<Response>((resolve, reject) => {
    const request: HeldRequest = {
      url: String(input),
      respond: (body, status = 200) => resolve(new Response(JSON.stringify(body), { status })),
      reject,
    };
    const listener = waiting;
    waiting = undefined;
    if (listener) listener(request);
    else queued.push(request);
  }));
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  store().reset();
  vi.unstubAllGlobals();
});

describe("context bank refreshes", () => {
  it.each([
    { fresh: false, query: "" },
    { fresh: true, query: "?fresh=1" },
  ])("uses fresh=$fresh for both reads and publishes the bank before the peer sweep", async ({ fresh, query }) => {
    useContextBankStore.setState({ peers: olderPeers.projects });
    const priorTarget = fresh ? null : "localhost:3901";
    const load = store().load(fresh ? { fresh } : undefined);
    expect(hostForProject(store().peers, projectRoot)).toBe(priorTarget);
    const bank = await nextRequest();
    expect(bank.url).toBe("/api/context-bank" + query);
    expect(store()).toMatchObject({ loading: true, checkingProjects: true });
    bank.respond(newerBank);
    const peers = await nextRequest();
    expect(peers.url).toBe("/api/projects" + query);
    expect(store()).toMatchObject({ bank: newerBank, loading: false, checkingProjects: true, error: null });
    expect(hostForProject(store().peers, projectRoot)).toBe(priorTarget);
    peers.respond(newerPeers);
    await load;

    expect(store().checkingProjects).toBe(false);
    expect(hostForProject(store().peers, projectRoot)).toBe("localhost:3902");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not borrow another project's port and hash when roots differ by case", () => {
    const sibling = { projectRoot: "/p/Beta", port: 3900, projectHash: "abcd1234" };
    const wanted = { projectRoot: "/p/beta", port: 3901, projectHash: "dcba4321" };
    expect(targetForProject([sibling, wanted], wanted.projectRoot)).toEqual({
      host: "localhost:3901", projectHash: wanted.projectHash,
    });
    expect(targetForProject([sibling], wanted.projectRoot)).toBeNull();
    const legacy = { projectRoot: "C:\\dev\\Beta", port: 3902 };
    expect(hostForProject([legacy], "c:/dev/beta")).toBe("localhost:3902");
    expect(hostForProject([legacy, { ...legacy, port: 3903 }], "c:/dev/beta")).toBeNull();
  });

  it("keeps valid and hashless peers and rejects malformed discovery rows", async () => {
    const load = store().load();
    (await nextRequest()).respond(newerBank);
    (await nextRequest()).respond({
      projects: [
        { projectRoot, port: 1, projectHash: "abcd1234" },
        { projectRoot: "/legacy", port: 65535 },
        ...["ABCD1234", "abc", "", null].map((projectHash) => ({ projectRoot: "/invalid-hash", port: 3900, projectHash })),
        { projectRoot: "", port: 3900 },
        ...[0, 65536, 3900.5, Infinity, "3900"].map((port) => ({ projectRoot: "/invalid-port", port })),
      ],
    });
    await load;

    expect(store().peers).toEqual([
      { projectRoot, port: 1, projectHash: "abcd1234" },
      { projectRoot: "/legacy", port: 65535 },
    ]);
    expect(hostForProject(store().peers, projectRoot)).toBe("localhost:1");
  });

  it.each([200, 500])("ignores a superseded bank response with status %s", async (status) => {
    const earlier = store().load();
    const firstBank = await nextRequest();
    const refresh = store().load({ fresh: true });
    (await nextRequest()).respond(newerBank);
    (await nextRequest()).respond(newerPeers);
    await refresh;

    firstBank.respond(olderBank, status);
    await earlier;
    expect(store()).toMatchObject({ bank: newerBank, loading: false, error: null, peers: newerPeers.projects });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it.each([200, 503])("ignores a superseded project sweep with status %s", async (status) => {
    const earlier = store().load();
    (await nextRequest()).respond(olderBank);
    const firstPeers = await nextRequest();
    const refresh = store().load({ fresh: true });
    (await nextRequest()).respond(newerBank);
    (await nextRequest()).respond(newerPeers);
    await refresh;

    firstPeers.respond(olderPeers, status);
    await earlier;
    expect(store()).toMatchObject({ bank: newerBank, loading: false, error: null, peers: newerPeers.projects });
  });

  it.each([200, 500])("keeps reset state after an outstanding bank response with status %s", async (status) => {
    const load = store().load();
    const bank = await nextRequest();
    store().reset();
    bank.respond(olderBank, status);
    await load;

    expect(store()).toMatchObject({ bank: null, peers: [], loading: false, error: null });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("keeps reset state after an outstanding project sweep", async () => {
    const load = store().load();
    (await nextRequest()).respond(olderBank);
    const peers = await nextRequest();
    store().reset();
    peers.respond(olderPeers);
    await load;

    expect(store()).toMatchObject({ bank: null, peers: [], loading: false, error: null });
  });

  it("clears old switch targets if the current bank read fails", async () => {
    useContextBankStore.setState({ bank: olderBank, peers: olderPeers.projects });
    const load = store().load({ fresh: true });
    (await nextRequest()).respond({}, 500);
    await load;

    expect(store()).toMatchObject({ bank: olderBank, loading: false, checkingProjects: false, error: "Request failed (500)", peers: [] });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    { description: "HTTP failure", reply: (peer: HeldRequest) => peer.respond({}, 503) },
    { description: "network failure", reply: (peer: HeldRequest) => peer.reject(new Error("Unavailable")) },
    { description: "invalid response", reply: (peer: HeldRequest) => peer.respond({ projects: "unreadable" }) },
  ])("keeps the refreshed bank but clears switch targets on a peer $description", async ({ reply }) => {
    useContextBankStore.setState({ bank: olderBank, peers: olderPeers.projects });
    const load = store().load({ fresh: true });
    (await nextRequest()).respond(newerBank);
    reply(await nextRequest());
    await load;

    expect(store()).toMatchObject({ bank: newerBank, loading: false, checkingProjects: false, error: null, peers: [] });
    expect(hostForProject(store().peers, projectRoot)).toBeNull();
  });
});
