import { describe, expect, it } from "vitest";
import { createStandaloneSessionId } from "../../../standalone-session-id.js";
import { GRANT_LIFETIME_MS, INVITATION_LIFETIME_MS, RemoteReviewGrants } from "../grants.js";

const projectRoot = "/remote-review-test";

function fixture() {
  let now = 0;
  const sessions = new Map<string, object>();
  const sessionId = createStandaloneSessionId(projectRoot);
  const incarnation = {};
  sessions.set(sessionId, incarnation);
  const options = { projectRoot, now: () => now, getOpenIncarnation: (id: string) => sessions.get(id) };
  const grants = new RemoteReviewGrants(options);
  return { grants, options, sessionId, sessions, incarnation, advance: (ms: number) => { now += ms; } };
}

function issue(grants: RemoteReviewGrants<object>, sessionId: string): string {
  const result = grants.issue(sessionId);
  if (result.status !== "ok") throw new Error("Fixture could not issue an invite");
  return result.invitation;
}

function redeem(grants: RemoteReviewGrants<object>, invitation: string): string {
  const result = grants.redeem(invitation);
  if (result.status !== "ok") throw new Error("Fixture could not redeem its invite");
  return result.grant;
}

describe("in-memory remote review credentials", () => {
  it("issues only for an open standalone review of this project", () => {
    const { grants, sessionId, sessions } = fixture();
    expect(grants.issue("session_wrapper")).toEqual({ status: "unsupported" });
    expect(grants.issue(createStandaloneSessionId("/other-project"))).toEqual({ status: "unsupported" });
    sessions.delete(sessionId);
    expect(grants.issue(sessionId)).toEqual({ status: "gone" });
  });

  it("redeems once and authorizes only the exact review instance", () => {
    const { grants, sessionId, incarnation, sessions } = fixture();
    const invitation = issue(grants, sessionId);
    const grant = redeem(grants, invitation);
    expect(grants.redeem(invitation)).toEqual({ status: "unauthorized" });
    const authorized = grants.authorize(grant);
    expect(authorized).toMatchObject({ status: "ok", sessionId });
    if (authorized.status !== "ok") throw new Error("Fixture grant was not authorized");
    expect(authorized.incarnation).toBe(incarnation);

    sessions.set(sessionId, {});
    expect(grants.authorize(grant)).toEqual({ status: "gone" });
  });

  it("invalidates invitations when the review incarnation changes before redemption", () => {
    const { grants, sessionId, sessions } = fixture();
    const invitation = issue(grants, sessionId);
    sessions.set(sessionId, {});
    expect(grants.redeem(invitation)).toEqual({ status: "gone" });
  });

  it("expires invitations and browser grants at their absolute deadlines", () => {
    const { grants, sessionId, advance } = fixture();
    const expired = issue(grants, sessionId);
    advance(INVITATION_LIFETIME_MS);
    expect(grants.redeem(expired)).toEqual({ status: "gone" });

    const grant = redeem(grants, issue(grants, sessionId));
    advance(GRANT_LIFETIME_MS - 1);
    expect(grants.authorize(grant).status).toBe("ok");
    advance(1);
    expect(grants.authorize(grant)).toEqual({ status: "gone" });
  });

  it("fails closed if an open review can no longer be verified", () => {
    let open = true;
    const { options, sessionId, incarnation } = fixture();
    const grants = new RemoteReviewGrants({
      ...options,
      getOpenIncarnation: () => {
        if (!open) throw new Error("End marker is unreadable");
        return incarnation;
      },
    });
    const invitation = issue(grants, sessionId);
    const grant = redeem(grants, issue(grants, sessionId));
    open = false;
    expect(grants.authorize(grant)).toEqual({ status: "gone" });
    expect(grants.redeem(invitation)).toEqual({ status: "gone" });
    expect(grants.issue(sessionId)).toEqual({ status: "gone" });
  });

  it("revokes both credentials for only the selected session and keeps nothing across a new instance", () => {
    const { grants, options, sessionId, sessions } = fixture();
    const other = createStandaloneSessionId(projectRoot);
    sessions.set(other, {});
    const invitation = issue(grants, sessionId);
    const grant = redeem(grants, issue(grants, sessionId));
    const otherGrant = redeem(grants, issue(grants, other));
    grants.revoke(sessionId);
    expect(grants.redeem(invitation)).toEqual({ status: "unauthorized" });
    expect(grants.authorize(grant)).toEqual({ status: "unauthorized" });
    expect(grants.authorize(otherGrant)).toMatchObject({ status: "ok", sessionId: other });
    expect(new RemoteReviewGrants(options).authorize(otherGrant)).toEqual({ status: "unauthorized" });
  });

  it("holds idle only within an open review credential's bounded lifetime", () => {
    const { grants, sessionId, advance } = fixture();
    expect(grants.hasLiveAccess()).toBe(false);
    expect(grants.preview(sessionId)).toBeDefined();
    expect(grants.hasLiveAccess()).toBe(true);
    advance(5 * 60_000);
    expect(grants.hasLiveAccess()).toBe(false);

    const invitation = issue(grants, sessionId);
    expect(grants.hasLiveAccess()).toBe(true);
    const grant = redeem(grants, invitation);
    advance(GRANT_LIFETIME_MS - 1);
    expect(grants.hasLiveAccess()).toBe(true);
    expect(grants.authorize(grant).status).toBe("ok");
    advance(1);
    expect(grants.hasLiveAccess()).toBe(false);
  });

  it("bounds retained credentials and reclaims expired slots", () => {
    const { grants, sessionId, advance } = fixture();
    for (let i = 0; i < 256; i++) issue(grants, sessionId);
    expect(grants.issue(sessionId)).toEqual({ status: "capacity" });
    advance(INVITATION_LIFETIME_MS);
    expect(grants.issue(sessionId).status).toBe("ok");
  });

  it("keeps an invitation redeemable after repeated invalid credentials", () => {
    const { grants, sessionId } = fixture();
    const invitation = issue(grants, sessionId);
    const first = invitation[0] === "a" ? "b" : "a";
    const last = invitation.endsWith("a") ? "b" : "a";
    const unknown = first + invitation.slice(1);
    const wrongSecret = invitation.slice(0, -1) + last;

    for (let i = 0; i < 61; i++) {
      for (const invalid of [null, unknown, wrongSecret]) {
        expect(grants.redeem(invalid)).toEqual({ status: "unauthorized" });
      }
    }
    expect(grants.redeem(invitation).status).toBe("ok");
  });
});
