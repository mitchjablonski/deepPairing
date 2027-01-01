import { afterEach, beforeEach, expect, it } from "vitest";
import { createActiveSessionRoutes, createDaemonRoutes, type SessionMeta } from "../routes.js";
import { REGISTRATION_HEADER, SHARED_SESSION_WINDOW_MS, StanceExceptionRegistry } from "../stance-exceptions.js";
import { FileStore } from "../../store/file-store.js";
import { withGlobalStore, type GlobalStoreFixture } from "../../__tests__/global-store-fixture.js";

/** Real routes, stores and registry; only the clock is driven by the test. */
let fx: GlobalStoreFixture;
let now: number;
let internal: ReturnType<typeof createDaemonRoutes>;
let catalog: ReturnType<typeof createActiveSessionRoutes>;
let n = 0;
let tick = 1000;
let sessions: Map<string, FileStore>;

beforeEach(() => {
  fx = withGlobalStore("dp-shared-session-");
  now = Date.parse("2026-01-01T00:00:00Z");
  tick = 1000;
  sessions = new Map();
  const meta = new Map<string, SessionMeta>();
  const registry = new StanceExceptionRegistry({
    instanceId: "test", now: () => now, projectRoot: fx.dir, broadcast: () => {}, getStore: (id: string) => sessions.get(id),
  } as unknown as ConstructorParameters<typeof StanceExceptionRegistry>[0]);
  const create = (id: string) => {
    const store = fx.track(new FileStore(fx.dir, id));
    sessions.set(id, store);
    return store;
  };
  const active = new Set<string>();
  internal = createDaemonRoutes(sessions, meta, create, () => {}, undefined, fx.dir, undefined, active, registry);
  catalog = createActiveSessionRoutes(sessions, meta, undefined, active, undefined, undefined, undefined,
    (id) => registry.hasSharedConnections(id));
});
afterEach(() => fx.dispose());

async function post(path: string, body: unknown, token?: string) {
  now += tick;
  const res = await internal.request(`/api/internal/sessions/s1${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(token ? { [REGISTRATION_HEADER]: token } : {}) },
    body: JSON.stringify(body),
  });
  expect(res.status, `${path} ${await res.clone().text()}`).toBeLessThan(300);
  return res.json();
}
const join = async (splitMode = false) => (await post("/register", { splitMode })).registrationToken as string;
const present = (token: string) => post("/artifacts", { id: `a${n++}`, type: "research", title: "t", content: {} }, token);
const shared = async () => {
  const { sessions } = await (await catalog.request("/api/active-sessions")).json();
  return sessions.find((s: { sessionId: string }) => s.sessionId === "s1").sharedConnections;
};

it("warns once both connections are used after the second one joined", async () => {
  const a = await join();
  await present(a);
  const b = await join();
  await present(b);
  expect(await shared()).toBeUndefined();
  await present(a);
  expect(await shared()).toBe(true);
});

it.each([false, true])("counts a comment that is really handed over (guarded: %s)", async (guarded) => {
  const a = await join();
  const b = await join();
  await present(b);
  sessions.get("s1")!.addComment({ id: "c1", artifactId: `a${n - 1}`, author: "human", content: "why?" });
  await post("/comments/acknowledge", { ids: ["c1"], delivered: guarded ? [{ id: "c1" }] : undefined }, a);
  expect(await shared()).toBe(true);
});

it("counts picking up only a verdict", async () => {
  const a = await join();
  const b = await join();
  await present(b);
  const store = sessions.get("s1")!;
  const id = `a${n - 1}`;
  const ack = () => post("/artifacts/status-changes/acknowledge", { ids: [id] }, a);
  await ack(); // A draft has no human verdict to pick up.
  expect(await shared()).toBeUndefined();
  store.updateArtifactStatus(id, "approved", "ui_approve_button");
  expect(store.getUnacknowledgedStatusChanges()).toHaveLength(1);
  await ack();
  expect(store.getUnacknowledgedStatusChanges()).toHaveLength(0);
  expect(await shared()).toBe(true);
});

it("ignores stale comment delivery and replay of a settled batch", async () => {
  const a = await join();
  const b = await join();
  await present(b);
  const store = sessions.get("s1")!;
  store.addComment({ id: "c1", artifactId: `a${n - 1}`, author: "human", content: "why?" });
  const ack = (token: string, resolvedAt?: string) => post("/comments/acknowledge",
    { ids: ["c1"], delivered: [{ id: "c1", resolvedAt }] }, token);
  await ack(a, "2026-01-01T12:00:00Z");
  expect(store.getUnacknowledgedComments()).toHaveLength(1);
  expect(await shared()).toBeUndefined();
  await ack(b);
  expect(store.getUnacknowledgedComments()).toHaveLength(0);
  await ack(a);
  expect(await shared()).toBeUndefined();
});

it("only counts a resolved decision on its first pickup", async () => {
  const a = await join();
  const b = await join();
  await present(b);
  const store = sessions.get("s1")!;
  store.recordDecisionRequest({ decisionId: "pick", artifactId: `a${n - 1}`, context: "Which?", options: [{ id: "a", title: "A" }] });
  store.resolveDecision("pick", "a", "Fits");
  const ack = () => post("/decisions/acknowledge", { ids: ["pick"] }, a);
  await ack();
  expect(await shared()).toBe(true);
  now += SHARED_SESSION_WINDOW_MS;
  await present(b);
  await ack();
  expect(await shared()).toBeUndefined();
});

it.each(["/comments/acknowledge", "/decisions/acknowledge", "/artifacts/status-changes/acknowledge"])(
  "ignores empty and unknown pickups on %s", async (path) => {
    const a = await join();
    const b = await join();
    await present(b);
    await post(path, { ids: [] }, a);
    await post(path, {}, a);
    await post(path, { ids: ["unknown"] }, a);
    expect(await shared()).toBeUndefined();
  });

it("ignores missing, unregistered and other-session tokens", async () => {
  const old = await join();
  await post("/unregister", {}, old);
  const a = await join();
  const b = await join();
  await present(b);
  const other = await internal.request("/api/internal/sessions/s2/register", { method: "POST", body: "{}" });
  const otherToken = (await other.json()).registrationToken;
  expect(otherToken).toBeTruthy();
  for (const token of [undefined, old, otherToken]) {
    await post("/artifacts", { id: `a${n++}`, type: "research", title: "t", content: {} }, token);
    expect(await shared()).toBeUndefined();
  }
  await present(a);
  expect(await shared()).toBe(true);
});

it("orders events in the same millisecond on either side of a registration", async () => {
  tick = 0;
  const a = await join();
  await present(a);
  const b = await join();
  await present(b);
  expect(await shared()).toBeUndefined();
  await present(a);
  expect(await shared()).toBe(true);
});

it("stays quiet when a killed agent is restarted", async () => {
  const killed = await join();
  await present(killed);
  const restarted = await join();
  await present(restarted);
  await present(restarted);
  expect(await shared()).toBeUndefined();
});

it("stays quiet while the second agent is only connected", async () => {
  const a = await join();
  const b = await join();
  await present(a);
  await post("/flush", {}, b);
  expect(await shared()).toBeUndefined();
});

it("clears when one leaves, and when one goes quiet", async () => {
  const a = await join();
  const b = await join();
  await present(a);
  await present(b);
  expect(await shared()).toBe(true);
  now += SHARED_SESSION_WINDOW_MS;
  await present(a);
  expect(await shared()).toBeUndefined();
  await present(b);
  expect(await shared()).toBe(true);
  await post("/unregister", {}, b);
  expect(await shared()).toBeUndefined();
});

it("never warns for a client with its own conversation id: a reconnect replaces the old one", async () => {
  const old = await join(true);
  const current = await join(true);
  await present(old);
  await present(current);
  expect(await shared()).toBeUndefined();
});
