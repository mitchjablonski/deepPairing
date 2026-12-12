import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { projectHashOf } from "../../../project-root.js";
import { createStandaloneSessionId } from "../../../standalone-session-id.js";
import { RemoteReviewGrants } from "../grants.js";
import { createRemoteOperatorRoutes } from "../operator-routes.js";

const projectRoot = "/operator-review-test";
const origin = { origin: "https://review.example.test", host: "review.example.test" };

function fixture() {
  const daemonToken = randomBytes(32).toString("hex");
  const operator = randomBytes(32).toString("hex");
  const sessionId = createStandaloneSessionId(projectRoot);
  const otherId = createStandaloneSessionId(projectRoot);
  const sessions = new Map([[sessionId, {}], [otherId, {}]]);
  const grants = new RemoteReviewGrants({ projectRoot, getOpenIncarnation: (id) => sessions.get(id) });
  const app = createRemoteOperatorRoutes({ projectRoot, origin, grants, daemonToken, getOperatorSecret: () => operator });
  const request = (route: string, token: string, body: object, overrides: Record<string, string> = {}) =>
    app.request(route, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "X-Project-Hash": projectHashOf(projectRoot),
        "Content-Type": "application/json",
        ...overrides,
      },
      body: JSON.stringify(body),
    });
  const preview = async () => {
    const res = await request("/invite/preview", operator, { sessionId });
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    return (await res.json() as { ticket: string }).ticket;
  };
  return { request, daemonToken, operator, sessionId, otherId, sessions, grants, preview };
}

describe("local remote review operator", () => {
  it("separates terminal issuance from the normal daemon token", async () => {
    const { request, daemonToken, operator, sessionId, preview } = fixture();
    const ticket = await preview();
    expect((await request("/invite/preview", daemonToken, { sessionId })).status).toBe(403);
    expect((await request("/invite", daemonToken, { sessionId, ticket })).status).toBe(403);
    expect((await request("/invite", operator, { sessionId, ticket }, { "X-Project-Hash": "other" })).status).toBe(404);
    expect((await request("/invite", operator, { sessionId, ticket }, { Origin: origin.origin })).status).toBe(404);
    expect((await request("/invite", operator, { sessionId, ticket })).status).toBe(201);
  });

  it("requires a current single-use preview of the exact open review", async () => {
    const { request, operator, sessionId, otherId, sessions, preview } = fixture();
    const old = await preview();
    sessions.set(sessionId, {});
    expect((await request("/invite", operator, { sessionId, ticket: old })).status).toBe(409);
    const current = await preview();
    expect((await request("/invite", operator, { sessionId: otherId, ticket: current })).status).toBe(409);
    expect((await request("/invite", operator, { sessionId, ticket: current })).status).toBe(201);
    expect((await request("/invite", operator, { sessionId, ticket: current })).status).toBe(409);
  });

  it("revoke invalidates previews, links, and grants for one standalone session", async () => {
    const { request, daemonToken, operator, sessionId, otherId, grants, preview } = fixture();
    const existing = grants.issue(sessionId);
    const pending = grants.issue(sessionId);
    const unrelated = grants.issue(otherId);
    if (existing.status !== "ok" || pending.status !== "ok" || unrelated.status !== "ok") throw Error("Fixture could not create invitations");
    const active = grants.redeem(existing.invitation);
    if (active.status !== "ok") throw Error("Fixture could not redeem invitation");
    const ticket = await preview();
    expect((await request("/revoke", daemonToken, { sessionId })).status).toBe(204);
    expect((await request("/invite", operator, { sessionId, ticket })).status).toBe(409);
    expect(grants.redeem(pending.invitation).status).toBe("unauthorized");
    expect(grants.authorize(active.grant).status).toBe("unauthorized");
    expect(grants.redeem(unrelated.invitation).status).toBe("ok");
  });
});
