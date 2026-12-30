import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { withGlobalStore, type GlobalStoreFixture } from "../../__tests__/global-store-fixture.js";
import { FileStore } from "../../store/file-store.js";
import { DaemonClient } from "../client.js";
import { createDaemonRoutes } from "../routes.js";
import { StanceExceptionRegistry } from "../stance-exceptions.js";

let fx: GlobalStoreFixture;
beforeEach(() => { fx = withGlobalStore("dp-reregister-"); });
afterEach(() => { vi.unstubAllGlobals(); fx.dispose(); });

/** Real daemon routes and registry, reached through fetch without a port. */
function startDaemon() {
  const sessions = new Map<string, FileStore>();
  const registry = new StanceExceptionRegistry({ instanceId: "test" } as ConstructorParameters<typeof StanceExceptionRegistry>[0]);
  const create = (id: string) => {
    const store = fx.track(new FileStore(fx.dir, id));
    sessions.set(id, store);
    return store;
  };
  return createDaemonRoutes(sessions, new Map(), create, () => {}, undefined, fx.dir, undefined, new Set(), registry);
}

it("registers one wrapper once when several calls find the daemon restarted", async () => {
  let daemon = startDaemon();
  let registrations = 0;
  vi.stubGlobal("fetch", (async (url, init) => {
    const req = new Request(url, init);
    if (req.url.endsWith("/register")) registrations++;
    return daemon.request(req);
  }) as typeof globalThis.fetch);
  const client = new DaemonClient(4881, "s1", fx.dir);
  await client.register({ expectedProjectRoot: fx.dir });

  for (const expected of [2, 3]) {
    daemon = startDaemon();
    const results = await Promise.all([client.getArtifacts(), client.getArtifacts(), client.getArtifacts()]);
    expect(results).toEqual([[], [], []]);
    expect(registrations).toBe(expected);
  }
});
