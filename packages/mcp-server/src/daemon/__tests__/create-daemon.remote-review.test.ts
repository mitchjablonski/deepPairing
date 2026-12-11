import { EventEmitter } from "node:events";
import { request as requestHttp } from "node:http";
import { serve } from "@hono/node-server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { withGlobalStore, type GlobalStoreFixture } from "../../__tests__/global-store-fixture.js";
import { projectHashOf } from "../../project-root.js";
import { createStandaloneSessionId } from "../../standalone-session-id.js";
import { createDaemon, type Daemon } from "../create-daemon.js";
import { parseRemoteReviewOrigin } from "../remote-review/origin.js";
import { readRemoteReviewPort, startRemoteReviewListener } from "../remote-review-listener.js";

const origin = parseRemoteReviewOrigin("https://review.example.test:8443")!;
let fixture: GlobalStoreFixture | undefined;
let daemon: Daemon | undefined;
const listeners: Array<ReturnType<typeof serve>> = [];

function makeDaemon(enabled = true) {
  fixture = withGlobalStore("dp-daemon-remote-review-");
  const projectRoot = fixture.dir;
  const exitProcess = vi.fn();
  daemon = createDaemon({
    projectRoot,
    authToken: "private-test-daemon-token",
    log: () => {},
    exitProcess,
    releaseListenSocket: () => {},
    env: {},
    ...(enabled ? { remoteReviewOrigin: origin } : {}),
  });
  return { daemon, projectRoot, exitProcess };
}

afterEach(async () => {
  await Promise.all(listeners.splice(0).map((listener) => new Promise<void>((resolve) => {
    listener.close(() => resolve());
  })));
  vi.restoreAllMocks();
  daemon?.dispose();
  fixture?.dispose();
  daemon = undefined;
  fixture = undefined;
});

async function requestListener(server: ReturnType<typeof serve>, path: string, headers: Record<string, string>) {
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing listener address");
  return new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
    const request = requestHttp({ hostname: "127.0.0.1", port: address.port, path, headers }, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => { body += chunk; });
      response.on("end", () => resolve({ status: response.statusCode, body }));
      response.on("error", reject);
    });
    request.on("error", reject);
    request.setTimeout(3000, () => request.destroy(new Error("Listener request timed out")));
    request.end();
  });
}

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

  it("keeps the remote socket separate from the normal companion listener", async () => {
    const { daemon } = makeDaemon();
    const local = serve({ fetch: daemon.app.fetch, hostname: "127.0.0.1", port: 0 });
    const remote = startRemoteReviewListener(daemon.remoteReview!.app, 0);
    listeners.push(local, remote.server);
    await Promise.all([
      new Promise<void>((resolve, reject) => {
        local.once("listening", () => resolve());
        local.once("error", reject);
      }),
      remote.ready,
    ]);
    daemon.attachUpgradeHandler(local as unknown as Parameters<Daemon["attachUpgradeHandler"]>[0]);

    expect(remote.server.address()).toMatchObject({ address: "127.0.0.1" });
    expect(remote.server.listenerCount("upgrade")).toBe(0);
    expect(local.listenerCount("upgrade")).toBe(1);
    const publicHost = { Host: origin.host, "X-Forwarded-Host": "localhost:4000" };
    const localHost = { Host: "localhost:4000", "X-Forwarded-Host": origin.host };
    const shell = await requestListener(remote.server, "/remote/", publicHost);
    expect(shell.status).toBe(200);
    expect(shell.body).toContain("/remote/bootstrap.js");
    expect(shell.body).not.toContain("private-test-daemon-token");

    for (const path of ["/", "/api/state", "/api/daemon-info", "/api/active-sessions", "/api/internal/unknown"]) {
      expect((await requestListener(remote.server, path, publicHost)).status).toBe(404);
      expect((await requestListener(remote.server, path, localHost)).status).toBe(404);
    }
    expect((await requestListener(local, "/remote/", publicHost)).status).toBe(404);
    expect((await requestListener(local, "/remote/", localHost)).status).toBe(404);
    expect((await requestListener(local, "/api/daemon-info", publicHost)).status).toBe(403);
    expect((await requestListener(local, "/api/daemon-info", localHost)).status).toBe(200);
  });

  it("rejects a busy dedicated port without serving on another port", async () => {
    const { daemon } = makeDaemon();
    const first = startRemoteReviewListener(daemon.remoteReview!.app, 0);
    listeners.push(first.server);
    await first.ready;
    const address = first.server.address();
    if (!address || typeof address === "string") throw new Error("Missing listener address");
    const second = startRemoteReviewListener(daemon.remoteReview!.app, address.port);
    listeners.push(second.server);
    await expect(second.ready).rejects.toMatchObject({ code: "EADDRINUSE" });
    expect(second.server.listening).toBe(false);
    expect((await requestListener(first.server, "/remote/", { Host: origin.host })).status).toBe(200);
  });

  it.each([undefined, "", "0", "8443.0", "90000", "3847", "3974"])("rejects an invalid or shared remote port: %s", (port) => {
    expect(() => readRemoteReviewPort(port, 3847, 128)).toThrow(/DEEPPAIRING_REMOTE_PORT/);
  });

  it("accepts an explicit port outside the local discovery range", () => {
    expect(readRemoteReviewPort("8443", 3847, 128)).toBe(8443);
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
    const remoteApp = daemon.remoteReview!.app;
    const redeem = await remoteApp.request("/remote/redeem", {
      method: "POST",
      headers: { Host: origin.host, Origin: origin.origin, "Content-Type": "application/json" },
      body: JSON.stringify({ invitation: issued.invitation }),
    });
    expect(redeem.status).toBe(204);
    const cookie = redeem.headers.get("Set-Cookie")!.split(";")[0]!;
    const headers = { Host: origin.host, Cookie: cookie };
    const snapshot = await remoteApp.request("/remote/snapshot?session=wrapper_session", { headers });
    expect(snapshot.status).toBe(200);
    expect(await snapshot.json()).toEqual({
      artifacts: [{ title: "Shared draft", type: "page", status: "draft", excerpt: "" }],
      truncated: false,
    });

    const pending = grants.preview(sessionId)!;
    await daemon.standaloneCloseout.end(sessionId);
    expect(grants.issueConfirmed(sessionId, pending).status).toBe("gone");
    expect((await remoteApp.request("/remote/snapshot", { headers })).status).toBe(401);
  });

  it("keeps an idle daemon available during remote access and shuts down after revoke", () => {
    vi.useFakeTimers();
    try {
      const { daemon, projectRoot, exitProcess } = makeDaemon();
      const sessionId = createStandaloneSessionId(projectRoot);
      daemon.createSession(sessionId);
      daemon.checkAutoShutdown();
      const grants = daemon.remoteReview!.grants;
      const issued = grants.issue(sessionId);
      expect(issued.status).toBe("ok");
      vi.advanceTimersByTime(60_000);
      expect(exitProcess).not.toHaveBeenCalled();

      grants.revoke(sessionId);
      daemon.checkAutoShutdown();
      vi.advanceTimersByTime(60_000);
      expect(exitProcess).toHaveBeenCalledExactlyOnceWith(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses non-loopback Host upgrades before opening a local socket", () => {
    const { daemon, projectRoot } = makeDaemon();
    const listener = new EventEmitter();
    daemon.attachUpgradeHandler(listener);
    const handleUpgrade = vi.spyOn(daemon.wss, "handleUpgrade").mockImplementation(() => {});
    const socket = { write: vi.fn(), destroy: vi.fn() };
    const url = "/ws?projectHash=" + projectHashOf(projectRoot);

    listener.emit("upgrade", { url, headers: { host: "other.example.test:8443" } }, socket, Buffer.alloc(0));
    expect(socket.write).toHaveBeenCalledWith("HTTP/1.1 403 Forbidden\r\n\r\n");
    expect(socket.destroy).toHaveBeenCalledOnce();
    expect(handleUpgrade).not.toHaveBeenCalled();

    listener.emit("upgrade", {
      url, headers: { host: "localhost:4000", "x-forwarded-host": origin.host },
    }, socket, Buffer.alloc(0));
    expect(handleUpgrade).toHaveBeenCalledOnce();
  });
});
