import { timingSafeEqual } from "node:crypto";
import { Hono, type MiddlewareHandler } from "hono";
import { projectHashOf } from "../../project-root.js";
import { isStandaloneSessionForProject } from "../../standalone-session-id.js";
import { INVITATION_LIFETIME_MS, type RemoteReviewGrants } from "./grants.js";
import { OPERATOR_SECRET } from "./operator-capability.js";
import type { RemoteReviewOrigin } from "./origin.js";

interface OperatorRoutes<T extends object> {
  projectRoot: string;
  origin: RemoteReviewOrigin;
  grants: RemoteReviewGrants<T>;
  daemonToken: string;
  getOperatorSecret: () => string | undefined;
  getSessionTitle?: (sessionId: string) => string | undefined;
}

/** Mount only on the daemon's local listener, after its top-level guards. */
export function createRemoteOperatorRoutes<T extends object>(options: OperatorRoutes<T>): Hono {
  const { projectRoot, origin, grants, daemonToken, getOperatorSecret } = options;
  const projectHash = projectHashOf(projectRoot);
  const app = new Hono();

  app.use("*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    if (c.req.header("X-Project-Hash") !== projectHash) return c.notFound();
    if (c.req.header("Content-Type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
      return c.json({ error: "Expected a JSON request." }, 415);
    }
    return next();
  });

  const requireOperator: MiddlewareHandler = async (c, next) => {
    if (c.req.header("Origin") !== undefined) return c.notFound();
    const expected = getOperatorSecret();
    const provided = c.req.header("Authorization")?.match(/^Bearer (.+)$/)?.[1];
    if (!expected || !provided || !OPERATOR_SECRET.test(provided) ||
        !timingSafeEqual(Buffer.from(provided, "hex"), Buffer.from(expected, "hex"))) {
      return c.json({ error: "Terminal operator authorization required." }, 403);
    }
    return next();
  };

  function session(body: unknown): string | undefined {
    if (!body || typeof body !== "object" || !("sessionId" in body)) return;
    if (typeof body.sessionId === "string" && isStandaloneSessionForProject(body.sessionId, projectRoot)) {
      return body.sessionId;
    }
  }

  app.post("/invite/preview", requireOperator, async (c) => {
    const sessionId = session(await c.req.json().catch(() => null));
    const ticket = sessionId && grants.preview(sessionId);
    if (!sessionId || !ticket) return c.json({ error: "No live standalone review is available." }, 409);
    const sessionTitle = options.getSessionTitle?.(sessionId)?.slice(0, 256);
    return c.json({ ticket, origin: origin.origin, lifetimeMs: INVITATION_LIFETIME_MS, sessionTitle });
  });

  app.post("/invite", requireOperator, async (c) => {
    const body = await c.req.json().catch(() => null) as { ticket?: unknown } | null;
    const sessionId = session(body);
    if (!sessionId || typeof body?.ticket !== "string" || !/^[a-f0-9]{32}$/.test(body.ticket)) {
      return c.json({ error: "A current invitation preview is required." }, 400);
    }
    const result = grants.issueConfirmed(sessionId, body.ticket);
    if (result.status !== "ok") return c.json({ error: "Invitation unavailable." }, 409);
    return c.json({ invitation: result.invitation }, 201);
  });

  app.post("/revoke", async (c) => {
    if (c.req.header("Authorization") !== `Bearer ${daemonToken}`) return c.notFound();
    const sessionId = session(await c.req.json().catch(() => null));
    if (!sessionId) return c.json({ error: "A local standalone session ID is required." }, 400);
    grants.revoke(sessionId);
    return c.body(null, 204);
  });

  return app;
}
