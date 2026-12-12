import { describe, expect, it, vi } from "vitest";
import { createStandaloneSessionId } from "../../../standalone-session-id.js";
import { RemoteReviewGrants } from "../grants.js";
import { parseRemoteReviewOrigin } from "../origin.js";
import { createRemoteReviewRoutes } from "../routes.js";

const projectRoot = "/review-test";
const defaultOrigin = parseRemoteReviewOrigin("https://review.example.test:8443")!;

function fixture(origin = defaultOrigin) {
  const sessionId = createStandaloneSessionId(projectRoot);
  const otherId = createStandaloneSessionId(projectRoot);
  const incarnation = { summary: "Bound review" };
  const other = { summary: "Other review" };
  const open = new Map([[sessionId, incarnation], [otherId, other]]);
  const grants = new RemoteReviewGrants({ projectRoot, getOpenIncarnation: (id) => open.get(id) });
  const readSnapshot = vi.fn((_sessionId: string, instance: typeof incarnation) => ({ summary: instance.summary }));
  const app = createRemoteReviewRoutes({ origin, grants, readSnapshot });
  const issued = grants.issue(sessionId);
  if (issued.status !== "ok") throw new Error("Fixture could not issue a review invitation");

  const request = (path: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    if (!headers.has("Host")) headers.set("Host", origin.host);
    return app.request(path, { ...init, headers });
  };
  const redeem = (value: string, browserOrigin = origin.origin) => request("/remote/redeem", {
    method: "POST",
    headers: { Origin: browserOrigin, "Content-Type": "application/json" },
    body: JSON.stringify({ invitation: value }),
  });
  return { sessionId, otherId, incarnation, open, grants, readSnapshot, request, redeem, invitation: issued.invitation };
}

function expectHardened(response: Response): void {
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
  expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
  expect(response.headers.get("X-Frame-Options")).toBe("DENY");
  const csp = response.headers.get("Content-Security-Policy");
  expect(csp).toContain("script-src 'self'");
  expect(csp).toContain("frame-ancestors 'none'");
  expect(csp).not.toContain("unsafe-inline");
  expect(response.headers.get("Access-Control-Allow-Origin")).toBeNull();
}

describe("standalone remote review HTTP", () => {
  it("serves only its dedicated shell and bootstrap before redemption", async () => {
    const { request, readSnapshot } = fixture();
    const shell = await request("/remote/");
    expect(shell.status).toBe(200);
    expect(await shell.text()).toContain('src="/remote/bootstrap.js"');
    expectHardened(shell);
    const bootstrap = await request("/remote/bootstrap.js");
    expect(bootstrap.status).toBe(200);
    expect(bootstrap.headers.get("Content-Type")).toContain("text/javascript");
    expectHardened(bootstrap);

    const unauthenticated = await request("/remote/snapshot");
    expect(unauthenticated.status).toBe(401);
    expectHardened(unauthenticated);
    for (const path of ["/", "/api/state", "/remote/unknown"]) {
      const response = await request(path);
      expect(response.status).toBe(404);
      expectHardened(response);
    }
    expect(readSnapshot).not.toHaveBeenCalled();
  });

  it("requires the configured Host, including its port, and the exact redemption Origin", async () => {
    const { request, redeem, invitation } = fixture();
    expect((await request("/remote/", { headers: { Host: "review.example.test" } })).status).toBe(404);
    const wrongOrigin = await redeem(invitation, "https://review.example.test");
    expect(wrongOrigin.status).toBe(403);
    expect(wrongOrigin.headers.get("Set-Cookie")).toBeNull();
    expectHardened(wrongOrigin);
    expect((await redeem(invitation)).status).toBe(204);
  });

  it("returns only an expiring cookie on redemption and reads only the bound instance", async () => {
    const { redeem, request, invitation, sessionId, otherId, incarnation, readSnapshot, grants } = fixture();
    const response = await redeem(invitation);
    expect(response.status).toBe(204);
    expect(await response.text()).toBe("");
    expect(response.headers.get("Location")).toBeNull();
    expectHardened(response);
    const cookie = response.headers.get("Set-Cookie")!;
    expect(cookie).toContain("Secure");
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Strict");
    expect(cookie).toContain("Path=/remote");
    expect(cookie).toContain("Max-Age=7200");
    expect(cookie).not.toContain("Domain=");
    const headers = { Cookie: cookie.split(";")[0]! };

    const snapshot = await request("/remote/snapshot?session=" + otherId, { headers });
    expect(snapshot.status).toBe(200);
    expect(await snapshot.json()).toEqual({ summary: "Bound review" });
    expect(readSnapshot).toHaveBeenCalledExactlyOnceWith(sessionId, incarnation);
    expectHardened(snapshot);
    expect((await request("/remote/snapshot", { method: "POST", headers })).status).toBe(404);
    expect((await request("/remote/snapshot", { headers: { ...headers, Origin: "https://other.example.test" } })).status).toBe(403);

    const consumed = await redeem(invitation);
    expect(consumed.status).toBe(401);
    expect(await consumed.text()).not.toContain(invitation);
    grants.revoke(sessionId);
    expect((await request("/remote/snapshot", { headers })).status).toBe(401);
    expect(readSnapshot).toHaveBeenCalledTimes(1);
  });

  it("keeps grant cookies independent on different public ports of one hostname", async () => {
    const first = fixture();
    const second = fixture(parseRemoteReviewOrigin("https://review.example.test:9443")!);
    const firstCookie = (await first.redeem(first.invitation)).headers.get("Set-Cookie")!.split(";")[0]!;
    const secondCookie = (await second.redeem(second.invitation)).headers.get("Set-Cookie")!.split(";")[0]!;
    expect(firstCookie.split("=")[0]).not.toBe(secondCookie.split("=")[0]);

    const headers = { Cookie: firstCookie + "; " + secondCookie };
    expect((await first.request("/remote/snapshot", { headers })).status).toBe(200);
    expect((await second.request("/remote/snapshot", { headers })).status).toBe(200);
  });

  it("fails closed when the authorized instance is no longer open", async () => {
    const { redeem, request, invitation, sessionId, open, readSnapshot } = fixture();
    const redeemed = await redeem(invitation);
    const cookie = redeemed.headers.get("Set-Cookie")!.split(";")[0]!;
    open.delete(sessionId);
    const result = await request("/remote/snapshot", { headers: { Cookie: cookie } });
    expect(result.status).toBe(410);
    expectHardened(result);
    expect(readSnapshot).not.toHaveBeenCalled();
  });

  it("bounds the streamed JSON body with no Content-Length", async () => {
    const { request, invitation, redeem } = fixture();
    const encoder = new TextEncoder();
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(" ".repeat(400)));
        controller.enqueue(encoder.encode(" ".repeat(400)));
        controller.close();
      },
    });
    const init: RequestInit & { duplex: "half" } = {
      method: "POST",
      headers: { Origin: defaultOrigin.origin, "Content-Type": "application/json" },
      body,
      duplex: "half",
    };
    const response = await request("/remote/redeem", init);
    expect(response.status).toBe(413);
    expectHardened(response);
    expect((await redeem(invitation)).status).toBe(204);
  });
});
