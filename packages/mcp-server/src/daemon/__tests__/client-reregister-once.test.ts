import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { withGlobalStore, type GlobalStoreFixture } from "../../__tests__/global-store-fixture.js";
import { FileStore } from "../../store/file-store.js";
import { SERVER_VERSION } from "../../version.js";
import { DaemonClient } from "../client.js";
import { createDaemonRoutes } from "../routes.js";
import { REGISTRATION_HEADER, StanceExceptionRegistry } from "../stance-exceptions.js";

const PORT = 4881;
const SESSION = "s1";
const INTERNAL_PATH = `/api/internal/sessions/${SESSION}`;
const ARTIFACTS_PATH = INTERNAL_PATH + "/artifacts";
let fx: GlobalStoreFixture;
beforeEach(() => { fx = withGlobalStore("dp-reregister-"); });
afterEach(() => { vi.unstubAllGlobals(); fx.dispose(); });

/** Real daemon routes and registry, reached through fetch without a port. */
function startDaemon(bearer?: string, issueRegistration = true) {
  const sessions = new Map<string, FileStore>();
  const registry = new StanceExceptionRegistry({
    instanceId: "test", projectRoot: fx.dir, broadcast: () => {}, getStore: id => sessions.get(id),
  });
  const create = (id: string) => {
    const store = fx.track(new FileStore(fx.dir, id));
    sessions.set(id, store);
    return store;
  };
  const app = createDaemonRoutes(sessions, new Map(), create, () => {}, undefined, fx.dir, bearer, new Set(),
    issueRegistration ? registry : undefined);
  return { app, registry };
}

function writeDiscovery(authToken: string, overrides: { port?: number; projectRoot?: string } = {}) {
  const dir = path.join(fx.dir, ".deeppairing");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "daemon.json"), JSON.stringify({
    port: PORT, pid: process.pid, startedAt: "2026-01-01T00:00:00Z",
    authToken, projectRoot: fx.dir, version: SERVER_VERSION, ...overrides,
  }));
}

function pauseRequest() {
  let resume!: () => void;
  const waiting = new Promise<void>(resolve => { resume = resolve; });
  return { waiting, resume };
}

it("registers one wrapper once when several calls find the daemon restarted", async () => {
  let daemon = startDaemon();
  let registrations = 0;
  vi.stubGlobal("fetch", (async (url, init) => {
    const req = new Request(url, init);
    if (req.url.endsWith("/register")) registrations++;
    return daemon.app.request(req);
  }) as typeof globalThis.fetch);
  const client = new DaemonClient(PORT, SESSION, fx.dir);
  await client.register({ expectedProjectRoot: fx.dir });

  for (const expected of [2, 3]) {
    daemon = startDaemon();
    const results = await Promise.all([client.getArtifacts(), client.getArtifacts(), client.getArtifacts()]);
    expect(results).toEqual([[], [], []]);
    expect(registrations).toBe(expected);
  }
});

it("rebinds concurrent stale-bearer requests once when another wrapper already restored the shared session", async () => {
  let daemon = startDaemon("old-bearer");
  let registrations = 0;
  let staleRequests = 0;
  const lastRejection = pauseRequest();
  const replayedTokens: Array<string | null> = [];
  vi.stubGlobal("fetch", (async (url, init) => {
    const req = new Request(url, init);
    const pathname = new URL(req.url).pathname;
    if (pathname === INTERNAL_PATH + "/register") registrations++;
    if (pathname === ARTIFACTS_PATH && req.headers.get("Authorization") === "Bearer new-bearer") {
      replayedTokens.push(req.headers.get(REGISTRATION_HEADER));
    }
    const res = await daemon.app.request(req);
    if (pathname === ARTIFACTS_PATH && res.status === 401 && ++staleRequests === 3) {
      await lastRejection.waiting;
    }
    return res;
  }) as typeof globalThis.fetch);
  const client = new DaemonClient(PORT, SESSION, fx.dir, "old-bearer");
  await client.register({ expectedProjectRoot: fx.dir });

  daemon = startDaemon("new-bearer");
  writeDiscovery("new-bearer");
  const alreadyRestored = await daemon.app.request(INTERNAL_PATH + "/register", {
    method: "POST",
    headers: { Authorization: "Bearer new-bearer", "Content-Type": "application/json" },
    body: JSON.stringify({ expectedProjectRoot: fx.dir }),
  });
  expect(alreadyRestored.status).toBe(200);
  const { registrationToken: siblingToken } = await alreadyRestored.json();

  const reads = [client.getArtifacts(), client.getArtifacts(), client.getArtifacts()];
  try {
    await Promise.all(reads.slice(0, 2));
  } finally {
    lastRejection.resume();
    await Promise.allSettled(reads);
  }
  expect(await Promise.all(reads)).toEqual([[], [], []]);
  expect(registrations).toBe(2);
  expect(replayedTokens).toHaveLength(3);
  expect(new Set(replayedTokens).size).toBe(1);
  expect(replayedTokens[0]).not.toBe(siblingToken);
  expect(daemon.registry.resolveToken(replayedTokens[0])?.sessionId).toBe(SESSION);
});

it("reuses the registration when socket recovery re-adopts the same daemon", async () => {
  const bearer = "same-bearer";
  const daemon = startDaemon(bearer);
  const delayedWrite = pauseRequest();
  const writeTokens: Array<string | null> = [];
  let registrations = 0;
  let readDisconnected = false;
  writeDiscovery(bearer);
  vi.stubGlobal("fetch", (async (url, init) => {
    const req = new Request(url, init);
    const pathname = new URL(req.url).pathname;
    if (pathname === "/api/state") return Response.json({});
    if (pathname === INTERNAL_PATH + "/register") registrations++;
    if (pathname === ARTIFACTS_PATH && req.method === "POST") {
      writeTokens.push(req.headers.get(REGISTRATION_HEADER));
      if (writeTokens.length === 1) await delayedWrite.waiting;
    }
    if (pathname === ARTIFACTS_PATH && req.method === "GET" && !readDisconnected) {
      readDisconnected = true;
      throw new TypeError("socket closed");
    }
    return daemon.app.request(req);
  }) as typeof globalThis.fetch);
  const client = new DaemonClient(PORT, SESSION, fx.dir, bearer);
  await client.register({ expectedProjectRoot: fx.dir });

  const save = (id: string) => client.createArtifact({ id, type: "research", title: id, content: {} });
  const pending = save("delayed");
  try {
    await expect(client.getArtifacts()).resolves.toEqual([]);
  } finally {
    delayedWrite.resume();
    await pending;
  }
  await save("after-recovery");
  expect(registrations).toBe(1);
  expect(writeTokens).toHaveLength(2);
  expect(writeTokens[0]).toBeTruthy();
  expect(writeTokens[1]).toBe(writeTokens[0]);
  expect(daemon.registry.hasSharedConnections(SESSION)).toBe(false);
});

it.each([true, false])("leaves siblings registered after bearer rotation (had wrapper token: %s)", async (hadToken) => {
  let daemon = startDaemon("old-bearer", hadToken);
  const calls: Array<{ pathname: string; bearer: string | null }> = [];
  vi.stubGlobal("fetch", (async (url, init) => {
    const req = new Request(url, init);
    calls.push({ pathname: new URL(req.url).pathname, bearer: req.headers.get("Authorization") });
    return daemon.app.request(req);
  }) as typeof globalThis.fetch);
  const client = new DaemonClient(PORT, SESSION, fx.dir, "old-bearer");
  await client.register({ expectedProjectRoot: fx.dir });
  calls.length = 0;

  daemon = startDaemon("new-bearer");
  writeDiscovery("new-bearer");
  const sibling = await daemon.app.request(INTERNAL_PATH + "/register", {
    method: "POST",
    headers: { Authorization: "Bearer new-bearer", "Content-Type": "application/json" },
    body: JSON.stringify({ expectedProjectRoot: fx.dir }),
  });
  expect(sibling.status).toBe(200);
  const { registrationToken: siblingToken } = await sibling.json();
  expect(daemon.registry.resolveToken(siblingToken)?.sessionId).toBe(SESSION);

  await client.unregister();

  expect(calls).toEqual([{ pathname: INTERNAL_PATH + "/unregister", bearer: "Bearer old-bearer" }]);
  expect(daemon.registry.resolveToken(siblingToken)?.sessionId).toBe(SESSION);
});

it("waits for a pending re-registration and unregisters only the replacement token", async () => {
  let daemon = startDaemon("old-bearer");
  const allocated = pauseRequest();
  const holdRegistrationResponse = pauseRequest();
  const unregisterTokens: Array<string | null> = [];
  let replacementToken: string | undefined;
  vi.stubGlobal("fetch", (async (url, init) => {
    const req = new Request(url, init);
    const pathname = new URL(req.url).pathname;
    if (pathname === INTERNAL_PATH + "/unregister") unregisterTokens.push(req.headers.get(REGISTRATION_HEADER));
    const res = await daemon.app.request(req);
    if (pathname === INTERNAL_PATH + "/register" && req.headers.get("Authorization") === "Bearer new-bearer" && res.ok) {
      replacementToken = (await res.clone().json()).registrationToken;
      allocated.resume();
      await holdRegistrationResponse.waiting;
    }
    return res;
  }) as typeof globalThis.fetch);
  const client = new DaemonClient(PORT, SESSION, fx.dir, "old-bearer");
  await client.register({ expectedProjectRoot: fx.dir });

  daemon = startDaemon("new-bearer");
  writeDiscovery("new-bearer");
  const sibling = await daemon.app.request(INTERNAL_PATH + "/register", {
    method: "POST",
    headers: { Authorization: "Bearer new-bearer", "Content-Type": "application/json" },
    body: JSON.stringify({ expectedProjectRoot: fx.dir }),
  });
  expect(sibling.status).toBe(200);
  const { registrationToken: siblingToken } = await sibling.json();

  const read = client.getArtifacts();
  let leaving: Promise<void>;
  try {
    await Promise.race([
      allocated.waiting,
      read.then(() => { throw new Error("Expected the wrapper to re-register"); }),
    ]);
    expect(daemon.registry.resolveToken(replacementToken)?.sessionId).toBe(SESSION);
    leaving = client.unregister();
  } finally {
    holdRegistrationResponse.resume();
  }
  await Promise.all([read, leaving]);

  expect(unregisterTokens).toEqual([replacementToken]);
  expect(daemon.registry.resolveToken(replacementToken)).toBeUndefined();
  expect(daemon.registry.resolveToken(siblingToken)?.sessionId).toBe(SESSION);
});

it("blocks recovery that reaches re-registration after unregister has finished", async () => {
  let daemon = startDaemon("old-bearer");
  let registrations = 0;
  const rejectedRead = pauseRequest();
  const releaseRejection = pauseRequest();
  vi.stubGlobal("fetch", (async (url, init) => {
    const req = new Request(url, init);
    const pathname = new URL(req.url).pathname;
    if (pathname === INTERNAL_PATH + "/register") registrations++;
    const res = await daemon.app.request(req);
    if (pathname === ARTIFACTS_PATH && res.status === 401) {
      rejectedRead.resume();
      await releaseRejection.waiting;
    }
    return res;
  }) as typeof globalThis.fetch);
  const client = new DaemonClient(PORT, SESSION, fx.dir, "old-bearer");
  await client.register({ expectedProjectRoot: fx.dir });

  daemon = startDaemon("new-bearer");
  writeDiscovery("new-bearer");
  const sibling = await daemon.app.request(INTERNAL_PATH + "/register", {
    method: "POST",
    headers: { Authorization: "Bearer new-bearer", "Content-Type": "application/json" },
    body: JSON.stringify({ expectedProjectRoot: fx.dir }),
  });
  expect(sibling.status).toBe(200);
  const { registrationToken: siblingToken } = await sibling.json();

  const read = client.getArtifacts();
  const readOutcome = Promise.allSettled([read]);
  try {
    await Promise.race([
      rejectedRead.waiting,
      read.then(() => { throw new Error("Expected a stale-bearer rejection"); }),
    ]);
    await client.unregister();
  } finally {
    releaseRejection.resume();
    await readOutcome;
  }

  await expect(read).rejects.toThrow("session registration is closing");
  expect(registrations).toBe(1);
  expect(daemon.registry.resolveToken(siblingToken)?.sessionId).toBe(SESSION);
  expect(daemon.registry.hasSharedConnections(SESSION)).toBe(false);

  await client.register({ expectedProjectRoot: fx.dir });
  await expect(client.getArtifacts()).resolves.toEqual([]);
  expect(registrations).toBe(2);
  await client.unregister();
  expect(daemon.registry.resolveToken(siblingToken)?.sessionId).toBe(SESSION);
});

it.each(["port", "projectRoot"] as const)("does not replay a bearer discovered for a different %s", async (field) => {
  let daemon = startDaemon("old-bearer");
  const authorizations: Array<string | null> = [];
  vi.stubGlobal("fetch", (async (url, init) => {
    const req = new Request(url, init);
    if (new URL(req.url).pathname === ARTIFACTS_PATH) authorizations.push(req.headers.get("Authorization"));
    return daemon.app.request(req);
  }) as typeof globalThis.fetch);
  const client = new DaemonClient(PORT, SESSION, fx.dir, "old-bearer");
  await client.register({ expectedProjectRoot: fx.dir });

  daemon = startDaemon("different-bearer");
  writeDiscovery("different-bearer", field === "port" ? { port: PORT + 1 } : { projectRoot: path.join(fx.dir, "other") });
  await expect(client.getArtifacts()).rejects.toMatchObject({ status: 401, code: "daemon_auth_required" });
  expect(authorizations).toEqual(["Bearer old-bearer"]);
});

it("refreshes a legacy tokenless connection without starting a wrapper registration", async () => {
  let daemon = startDaemon("old-bearer", false);
  let registrations = 0;
  const replayedTokens: Array<string | null> = [];
  vi.stubGlobal("fetch", (async (url, init) => {
    const req = new Request(url, init);
    if (req.url.endsWith("/register")) registrations++;
    if (new URL(req.url).pathname === ARTIFACTS_PATH && req.headers.get("Authorization") === "Bearer new-bearer") {
      replayedTokens.push(req.headers.get(REGISTRATION_HEADER));
    }
    return daemon.app.request(req);
  }) as typeof globalThis.fetch);
  const client = new DaemonClient(PORT, SESSION, fx.dir, "old-bearer");
  await client.register({ expectedProjectRoot: fx.dir });

  daemon = startDaemon("new-bearer", false);
  writeDiscovery("new-bearer");
  const registered = await daemon.app.request(INTERNAL_PATH + "/register", {
    method: "POST",
    headers: { Authorization: "Bearer new-bearer", "Content-Type": "application/json" },
    body: "{}",
  });
  expect(registered.status).toBe(200);
  await expect(client.getArtifacts()).resolves.toEqual([]);
  expect(registrations).toBe(1);
  expect(replayedTokens).toEqual([null]);
});
