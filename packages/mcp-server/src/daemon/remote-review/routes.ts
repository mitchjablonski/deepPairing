import { createHash } from "node:crypto";
import { Hono } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { GRANT_LIFETIME_MS, type RemoteReviewGrants } from "./grants.js";
import type { RemoteReviewOrigin } from "./origin.js";
import { REMOTE_REVIEW_BOOTSTRAP_JS, REMOTE_REVIEW_SHELL_HTML } from "./shell.js";

const MAX_REDEEM_BYTES = 512;
const CONTENT_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

type InvitationBody = { invitation: string } | { status: 400 | 413 };

async function readInvitation(request: Request): Promise<InvitationBody> {
  if (!request.body) return { status: 400 };
  const reader = request.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0;
  let json = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_REDEEM_BYTES) {
        void reader.cancel().catch(() => {});
        return { status: 413 };
      }
      json += decoder.decode(value, { stream: true });
    }
    const body: unknown = JSON.parse(json + decoder.decode());
    if (!body || typeof body !== "object" || Array.isArray(body) ||
        Object.keys(body).length !== 1 || !("invitation" in body) ||
        typeof body.invitation !== "string") return { status: 400 };
    return { invitation: body.invitation };
  } catch {
    void reader.cancel().catch(() => {});
    return { status: 400 };
  } finally {
    reader.releaseLock();
  }
}

interface RemoteReviewRoutesOptions<T extends object, Snapshot extends object> {
  origin: RemoteReviewOrigin;
  grants: RemoteReviewGrants<T>;
  /** Project synchronously from the authorized instance. Never resolve another store here. */
  readSnapshot: (sessionId: string, incarnation: T) => Snapshot | undefined;
}

/** A separate app for exclusive dispatch on the configured public Host. */
export function createRemoteReviewRoutes<T extends object, Snapshot extends object>(
  options: RemoteReviewRoutesOptions<T, Snapshot>,
): Hono {
  const { origin, grants, readSnapshot } = options;
  // One browser grant per public origin. Cookies don't scope by port, so use
  // the canonical origin in the name to keep different ports independent.
  const suffix = createHash("sha256").update(origin.origin).digest("hex").slice(0, 16);
  const cookieName = `__Secure-deeppairing-remote-${suffix}`;
  const app = new Hono();

  app.use("*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    c.header("Content-Security-Policy", CONTENT_POLICY);
    c.header("Referrer-Policy", "no-referrer");
    c.header("X-Content-Type-Options", "nosniff");
    c.header("X-Frame-Options", "DENY");
    if (c.req.header("Host")?.toLowerCase() !== origin.host ||
        (c.req.raw.method !== "GET" && c.req.raw.method !== "POST")) {
      return c.notFound();
    }
    return next();
  });
  app.notFound((c) => c.json({ error: "Not found." }, 404));
  app.onError((_error, c) => c.json({ error: "The review request could not be completed." }, 500));

  app.get("/remote/", (c) => c.html(REMOTE_REVIEW_SHELL_HTML));
  app.get("/remote/bootstrap.js", (c) => c.body(REMOTE_REVIEW_BOOTSTRAP_JS, 200, {
    "Content-Type": "text/javascript; charset=UTF-8",
  }));

  app.post("/remote/redeem", async (c) => {
    if (c.req.header("Origin") !== origin.origin) return c.json({ error: "Origin not allowed." }, 403);
    const contentType = c.req.header("Content-Type")?.split(";")[0]?.trim().toLowerCase();
    if (contentType !== "application/json") return c.json({ error: "Expected a JSON request." }, 415);
    const body = await readInvitation(c.req.raw);
    if ("status" in body) return c.json({ error: "Invalid invitation request." }, body.status);

    const result = grants.redeem(body.invitation);
    if (result.status === "rate-limited") return c.json({ error: "Too many redemption attempts." }, 429);
    if (result.status === "gone") return c.json({ error: "Invitation no longer available." }, 410);
    if (result.status !== "ok") return c.json({ error: "Invitation not accepted." }, 401);

    setCookie(c, cookieName, result.grant, {
      httpOnly: true,
      secure: true,
      sameSite: "Strict",
      path: "/remote",
      maxAge: GRANT_LIFETIME_MS / 1000,
    });
    return c.body(null, 204);
  });

  app.get("/remote/snapshot", (c) => {
    const requestOrigin = c.req.header("Origin");
    if (requestOrigin !== undefined && requestOrigin !== origin.origin) {
      return c.json({ error: "Origin not allowed." }, 403);
    }
    const result = grants.authorize(getCookie(c, cookieName));
    if (result.status === "gone") return c.json({ error: "Review no longer available." }, 410);
    if (result.status !== "ok") return c.json({ error: "Review access required." }, 401);
    const snapshot = readSnapshot(result.sessionId, result.incarnation);
    return snapshot ? c.json(snapshot) : c.json({ error: "Review no longer available." }, 410);
  });

  return app;
}
