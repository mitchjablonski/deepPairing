import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:https";
import path from "node:path";
import { expect, test } from "./test.js";
import { withGlobalStore } from "../src/__tests__/global-store-fixture.js";
import { createDaemon, type Daemon } from "../src/daemon/create-daemon.js";
import { startRemoteReviewListener } from "../src/daemon/remote-review-listener.js";
import { parseRemoteReviewOrigin } from "../src/daemon/remote-review/origin.js";
import { projectHashOf } from "../src/project-root.js";
import { createStandaloneSessionId } from "../src/standalone-session-id.js";

const hostname = "review.example.test";
const loopback = "127.0.0.1";

test.use({
  launchOptions: { args: ["--host-resolver-rules=MAP " + hostname + " " + loopback, "--no-proxy-server"] },
  ignoreHTTPSErrors: true,
  trace: "off",
  screenshot: "off",
  video: "off",
});

test("redeems and revokes a read-only review through an HTTPS reverse proxy", async ({ page }) => {
  test.skip(process.platform !== "linux", "The hosted Linux fixture uses OpenSSL.");
  const fixture = withGlobalStore("dp-remote-proxy-");
  let daemon: Daemon | undefined;
  let remote: ReturnType<typeof startRemoteReviewListener> | undefined;
  let proxy: ReturnType<typeof createServer> | undefined;
  let upstreamPort: number | undefined;
  let rewriteHost = false;
  const access: Array<{ url: string; referer: string }> = [];

  try {
    const keyFile = path.join(fixture.dir, "tls-key.pem");
    const certFile = path.join(fixture.dir, "tls-cert.pem");
    execFileSync("openssl", [
      "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
      "-subj", "/CN=" + hostname, "-addext", "subjectAltName=DNS:" + hostname,
      "-keyout", keyFile, "-out", certFile,
    ], { stdio: "ignore", timeout: 5_000 });

    // Forward the entire virtual host to the dedicated listener, so the
    // daemon, and not a proxy path filter, must refuse the local routes.
    proxy = createServer({ key: readFileSync(keyFile), cert: readFileSync(certFile) }, (req, res) => {
      const url = req.url ?? "/";
      access.push({ url, referer: req.headers.referer ?? "" });
      if (!upstreamPort) {
        res.writeHead(503).end();
        return;
      }

      const upstream = request({
        host: loopback,
        port: upstreamPort,
        path: url,
        method: req.method,
        headers: {
          ...req.headers,
          host: rewriteHost ? loopback + ":" + upstreamPort : req.headers.host,
        },
        signal: AbortSignal.timeout(5_000),
      }, (reply) => {
        res.writeHead(reply.statusCode ?? 502, reply.headers);
        reply.pipe(res);
      });
      upstream.on("error", () => {
        if (res.headersSent) res.destroy();
        else res.writeHead(502).end();
      });
      req.pipe(upstream);
    });
    const proxyReady = once(proxy, "listening");
    proxy.listen(0, loopback);
    await proxyReady;
    const publicAddress = proxy.address();
    if (!publicAddress || typeof publicAddress === "string") throw new Error("Missing HTTPS listener address");
    const origin = parseRemoteReviewOrigin("https://" + hostname + ":" + publicAddress.port);
    if (!origin) throw new Error("Missing test review origin");

    daemon = createDaemon({
      projectRoot: fixture.dir,
      authToken: "synthetic-loopback-token",
      log: () => {},
      exitProcess: () => {},
      releaseListenSocket: () => {},
      env: { DEEPPAIRING_NO_OPEN: "1" },
      remoteReviewOrigin: origin,
    });
    if (!daemon.remoteReview) throw new Error("Missing remote review app");
    const { app, grants } = daemon.remoteReview;
    remote = startRemoteReviewListener(app, 0);
    await remote.ready;
    const remoteAddress = remote.server.address();
    if (!remoteAddress || typeof remoteAddress === "string") throw new Error("Missing remote daemon address");
    upstreamPort = remoteAddress.port;

    const sessionId = createStandaloneSessionId(fixture.dir);
    const otherSessionId = createStandaloneSessionId(fixture.dir);
    fixture.track(daemon.createSession(sessionId)).createArtifact({
      id: "one", type: "page", title: "<em>Shared draft</em>",
      content: { summary: "A synthetic review.", html: "<p>Private raw page body</p>" },
    });
    fixture.track(daemon.createSession(otherSessionId)).createArtifact({
      id: "two", type: "plan", title: "Unshared draft", content: {},
    });

    // Real browser networking uses Chromium's DNS override for the test name.
    const statusOf = (url: string) => page.evaluate(async (path) => (await fetch(path)).status, url);
    const root = await page.goto(origin.origin + "/");
    expect(root?.status()).toBe(404);
    expect(await statusOf("/remote/snapshot")).toBe(401);

    const issued = grants.issue(sessionId);
    if (issued.status !== "ok") throw new Error("Could not issue a synthetic invitation");
    const reviewUrl = origin.origin + "/remote/";
    await page.goto(reviewUrl + "#invite=" + issued.invitation).catch(() => {
      throw new Error("Could not load the synthetic invitation");
    });
    await expect(page.getByRole("heading", { name: "<em>Shared draft</em>" })).toBeVisible();
    expect(await page.evaluate(() => location.href === location.origin + "/remote/")).toBe(true);
    await expect(page.locator("article em")).toHaveCount(0);

    const cookies = await page.context().cookies(reviewUrl);
    expect(cookies.map(({ name, secure, httpOnly, sameSite, path }) =>
      ({ name, secure, httpOnly, sameSite, path }))).toEqual([{
      name: expect.stringMatching(/^__Secure-deeppairing-remote-/),
      secure: true, httpOnly: true, sameSite: "Strict", path: "/remote",
    }]);
    const snapshot = await page.evaluate(async (session) =>
      (await fetch("/remote/snapshot?session=" + encodeURIComponent(session))).json(), otherSessionId);
    expect(snapshot).toEqual({
      artifacts: [{ title: "<em>Shared draft</em>", type: "page", status: "draft", excerpt: "A synthetic review." }],
      truncated: false,
    });
    expect(await statusOf("/api/state")).toBe(404);
    const socketOpened = await page.evaluate(() => new Promise<boolean>((resolve, reject) => {
      const socket = new WebSocket("wss://" + location.host + "/ws");
      const timeout = window.setTimeout(() => {
        socket.close();
        reject(new Error("WebSocket denial timed out"));
      }, 5_000);
      socket.addEventListener("open", () => {
        window.clearTimeout(timeout);
        socket.close();
        resolve(true);
      }, { once: true });
      socket.addEventListener("error", () => {
        window.clearTimeout(timeout);
        resolve(false);
      }, { once: true });
    }));
    expect(socketOpened).toBe(false);

    rewriteHost = true;
    expect(await statusOf("/remote/snapshot")).toBe(404);
    rewriteHost = false;

    const revoked = await daemon.app.request("/api/remote-review/revoke", {
      method: "POST",
      headers: {
        Host: "127.0.0.1:4000",
        Authorization: "Bearer synthetic-loopback-token",
        "X-Project-Hash": projectHashOf(fixture.dir),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ sessionId }),
    });
    expect(revoked.status).toBe(204);
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(page.getByRole("status")).toContainText("expired or is unavailable");
    await expect(page.locator("article")).toHaveCount(0);
    expect(access.some(({ url, referer }) =>
      url.includes(issued.invitation) || referer.includes(issued.invitation))).toBe(false);
  } finally {
    try {
      await Promise.all([proxy, remote?.server].map(async (server) => {
        if (!server?.listening) return;
        const closed = once(server, "close");
        server.close();
        server.closeAllConnections();
        await closed;
      }));
    } finally {
      daemon?.dispose();
      fixture.dispose();
    }
  }
});
