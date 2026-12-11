import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { withGlobalStore, type GlobalStoreFixture } from "../../__tests__/global-store-fixture.js";
import { projectHashOf } from "../../project-root.js";
import { createStandaloneSessionId } from "../../standalone-session-id.js";
import { createDaemon, type Daemon } from "../create-daemon.js";
import { parseRemoteReviewOrigin } from "../remote-review/origin.js";

const origin = parseRemoteReviewOrigin("https://review.example.test:8443")!;
let fixture: GlobalStoreFixture | undefined;
let daemon: Daemon | undefined;

function makeDaemon(enabled = true) {
  fixture = withGlobalStore("dp-daemon-remote-review-");
  const projectRoot = fixture.dir;
  daemon = createDaemon({
    projectRoot,
    authToken: "private-test-daemon-token",
    log: () => {},
    exitProcess: () => {},
    releaseListenSocket: () => {},
    env: {},
    ...(enabled ? { remoteReviewOrigin: origin } : {}),
  });
  return { daemon, projectRoot };
}

afterEach(() => {
  vi.restoreAllMocks();
  daemon?.dispose();
  fixture?.dispose();
  daemon = undefined;
  fixture = undefined;
});

describe("daemon remote review dispatch", () => {
  it("retains the original loopback guard and has no grant authority when disabled", async () => {
    const { daemon, projectRoot } = makeDaemon(false);
    expect(daemon.remoteReview).toBeUndefined();
    const local = await daemon.app.request("/api/daemon-info", { headers: { Host: "localhost:4000" } });
    expect(local.status).toBe(200);
    expect(await local.json()).toMatchObject({ projectRoot });
    const publicRequest = await daemon.app.request("/remote/", { headers: { Host: origin.host } });
    expect(publicRequest.status).toBe(403);
  });

  it("dispatches public Host requests exclusively and ignores forwarded host claims", async () => {
    const { daemon } = makeDaemon();
    const publicHost = { Host: origin.host, "X-Forwarded-Host": "localhost:4000" };
    const shell = await daemon.app.request("/remote/", { headers: publicHost });
    expect(shell.status).toBe(200);
    const html = await shell.text();
    expect(html).toContain("/remote/bootstrap.js");
    expect(html).not.toContain("private-test-daemon-token");

    for (const path of ["/", "/api/state", "/api/daemon-info", "/api/active-sessions", "/api/internal/unknown"]) {
      const result = await daemon.app.request(path, { headers: publicHost });
      expect(result.status).toBe(404);
      expect(result.headers.get("Cache-Control")).toBe("no-store");
    }
    const localHeaders = { Host: "localhost:4000", "X-Forwarded-Host": origin.host };
    expect((await daemon.app.request("/remote/", { headers: localHeaders })).status).toBe(404);
    expect((await daemon.app.request("/api/daemon-info", { headers: localHeaders })).status).toBe(200);
  });

  it("projects only the bound standalone review and refuses access after durable End", async () => {
    const { daemon, projectRoot } = makeDaemon();
    const sessionId = createStandaloneSessionId(projectRoot);
    const store = daemon.createSession(sessionId);
    store.createArtifact({
      id: "page", type: "page", title: "Shared draft",
      content: { html: "<p>raw page source must stay private</p>" },
    });
    store.forceFlush();
    const wrapper = daemon.createSession("wrapper_session");
    wrapper.createArtifact({ id: "other", type: "plan", title: "Other review", content: {} });
    const grants = daemon.remoteReview!.grants;
    expect(grants.issue("wrapper_session")).toEqual({ status: "unsupported" });

    const issued = grants.issue(sessionId);
    if (issued.status !== "ok") throw new Error("Fixture could not issue the standalone invitation");
    const redeem = await daemon.app.request("/remote/redeem", {
      method: "POST",
      headers: { Host: origin.host, Origin: origin.origin, "Content-Type": "application/json" },
      body: JSON.stringify({ invitation: issued.invitation }),
    });
    expect(redeem.status).toBe(204);
    const cookie = redeem.headers.get("Set-Cookie")!.split(";")[0]!;
    const headers = { Host: origin.host, Cookie: cookie };
    const snapshot = await daemon.app.request("/remote/snapshot?session=wrapper_session", { headers });
    expect(snapshot.status).toBe(200);
    expect(await snapshot.json()).toEqual({
      artifacts: [{ title: "Shared draft", type: "page", status: "draft", excerpt: "" }],
      truncated: false,
    });

    await daemon.standaloneCloseout.end(sessionId);
    expect((await daemon.app.request("/remote/snapshot", { headers })).status).toBe(410);
  });

  it("refuses raw public Host upgrades before opening a local socket", () => {
    const { daemon, projectRoot } = makeDaemon();
    const listener = new EventEmitter();
    daemon.attachUpgradeHandler(listener);
    const handleUpgrade = vi.spyOn(daemon.wss, "handleUpgrade").mockImplementation(() => {});
    const socket = { write: vi.fn(), destroy: vi.fn() };
    const url = "/ws?projectHash=" + projectHashOf(projectRoot);

    listener.emit("upgrade", { url, headers: { host: origin.host } }, socket, Buffer.alloc(0));
    expect(socket.write).toHaveBeenCalledWith("HTTP/1.1 403 Forbidden\r\n\r\n");
    expect(socket.destroy).toHaveBeenCalledOnce();
    expect(handleUpgrade).not.toHaveBeenCalled();

    listener.emit("upgrade", {
      url, headers: { host: "localhost:4000", "x-forwarded-host": origin.host },
    }, socket, Buffer.alloc(0));
    expect(handleUpgrade).toHaveBeenCalledOnce();
  });
});
