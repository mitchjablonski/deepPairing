import { afterEach, beforeEach, expect, it } from "vitest";
import { serve } from "@hono/node-server";
import type { ServerType } from "@hono/node-server";
import { Hono } from "hono";
import fs from "node:fs";
import path from "node:path";
import { createDaemonRoutes, type SessionMeta } from "../routes.js";
import { DaemonClient } from "../client.js";
import { FileStore } from "../../store/file-store.js";
import { withGlobalStore, type GlobalStoreFixture } from "../../__tests__/global-store-fixture.js";
import { executeDurableReviewPost } from "../../github/durable-review-post.js";
import { handlePostPrReview } from "../../mcp/tools/post-pr-review.js";
import type { ToolContext } from "../../mcp/tools/types.js";
import { reviewPostDigest } from "../../store/review-post-journal.js";
import { projectHashOf } from "../../project-root.js";
import { projectHashGate } from "../../http/guards.js";

const token = "review-post-test-token";
const target = "https://github.com/acme/widget/pull/12";
const payload = { body: "Reviewed", event: "COMMENT" as const, comments: [] };
const identity = { target, event: payload.event, payloadDigest: reviewPostDigest(payload), authorizationDigest: "b".repeat(64) };
const result = { id: 7, htmlUrl: `${target}#pullrequestreview-7`, state: "COMMENTED" as const };
let fx: GlobalStoreFixture;
let local: FileStore;
let client: DaemonClient;
let server: ServerType;
let app: ReturnType<typeof createDaemonRoutes>;
let broadcasts: unknown[];

beforeEach(async () => {
  fx = withGlobalStore("dp-review-post-http-");
  const sessions = new Map<string, FileStore>();
  const create = (sid: string) => {
    const store = fx.track(new FileStore(fx.dir, sid));
    sessions.set(sid, store);
    return store;
  };
  local = create("s");
  broadcasts = [];
  const internal = createDaemonRoutes(sessions, new Map<string, SessionMeta>(), create,
    (_sid, event) => broadcasts.push(event), undefined, fx.dir, token);
  // Production mounts the project-hash gate on the enclosing daemon app.
  app = new Hono();
  app.use("/api/internal/*", projectHashGate(projectHashOf(fx.dir)));
  app.route("/", internal);
  const port = await new Promise<number>(resolve => {
    server = serve({ fetch: app.fetch, port: 0 }, info => resolve(info.port));
  });
  client = new DaemonClient(port, "s", fx.dir, token);
});

afterEach(async () => {
  await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
  fx.dispose();
});

it("HTTP posting reads external revocation while UI hydration remains cached", async () => {
  local.createArtifact({ id: "a", type: "research", title: "Review", content: {} });
  local.updateArtifactStatus("a", "approved", "ui_approve_button");
  local.forceFlush();
  const external = fx.track(new FileStore(fx.dir, "s"));
  external.updateArtifactStatus("a", "obsolete", "agent_obsolete");
  external.forceFlush();
  expect((await client.getFullState()).artifacts[0].status).toBe("approved");
  expect((await client.getReviewPostState()).artifacts[0].status).toBe("obsolete");
  // Internal reads may emit the existing agent-activity heartbeat, not state mutations.
  expect(broadcasts.every(event => (event as { type: string }).type === "agent_activity")).toBe(true);
});

it("returns current human finding triage without unrelated discussion in the posting snapshot", async () => {
  local.createArtifact({ id: "a", type: "research", title: "Review", content: {} });
  local.forceFlush();
  const writer = fx.track(new FileStore(fx.dir, "s"));
  writer.addComment({ id: "note", artifactId: "a", author: "human", content: "General note" });
  writer.addComment({
    id: "triage", artifactId: "a", author: "human", content: "Rejected: duplicate",
    target: { findingIndex: 0, sectionId: "verdict" },
  });
  expect((await client.getReviewPostState()).findingVerdicts.map(c => c.id)).toEqual(["triage"]);
});

it.each([1, { incomplete: true, priorCount: 0 }])("explains incomplete verdict history to a daemon-backed caller (%j)", async (floor) => {
  const marker = path.join(fx.dir, ".deeppairing", "sessions", "s", "finding-verdict-count.json");
  fs.writeFileSync(marker, JSON.stringify(floor));
  await expect(client.getReviewPostState()).rejects.toMatchObject({
    status: 409,
    code: "review_post_conflict",
    message: expect.stringContaining("You can keep reviewing here, but posting is blocked."),
    body: { error: expect.stringContaining("Recover the missing comments from a session backup") },
  });
  const ctx: Pick<ToolContext, "store"> = { store: client };
  const refusal = await handlePostPrReview(ctx as ToolContext, { pr: target });
  expect(refusal.isError).toBe(true);
  expect(refusal.content[0]?.text).toContain("Recover the missing comments from a session backup");
  expect(fs.readFileSync(marker, "utf8")).toBe(JSON.stringify(floor));
  expect(local.reviewPosts.list()).toEqual([]);
});

it("explains an unverifiable history before recovery without exposing the file or assuming loss", async () => {
  const file = path.join(fx.dir, ".deeppairing", "sessions", "s", "comments.json");
  fs.writeFileSync(file, "{broken");
  await expect(client.getReviewPostState()).rejects.toMatchObject({
    status: 409,
    code: "review_post_conflict",
    message: "[deepPairing] Cannot verify durable finding verdicts for this PR review. Refresh the session and check the findings before posting.",
  });
  expect(fs.readFileSync(file, "utf8")).toBe("{broken");
});

it("keeps unrelated snapshot failures generic", async () => {
  fs.writeFileSync(path.join(fx.dir, ".deeppairing", "sessions", "s", "artifacts.json"), "{}");
  await expect(client.getReviewPostState()).rejects.toMatchObject({
    status: 500, message: "[deepPairing] Internal server error",
  });
});

it("posting snapshot route requires bearer, project, and an existing session", async () => {
  const url = "/api/internal/sessions/s/review-post-state";
  const headers = { Authorization: `Bearer ${token}`, "X-Project-Hash": projectHashOf(fx.dir) };
  expect((await app.request(url, { headers: { "X-Project-Hash": projectHashOf(fx.dir) } })).status).toBe(401);
  expect((await app.request(url, { headers: { ...headers, "X-Project-Hash": "wrong" } })).status).toBe(403);
  expect((await app.request("/api/internal/sessions/absent/review-post-state", { headers })).status).toBe(404);
});

it("CLI FileStore and real HTTP DaemonClient share one durable reservation", async () => {
  let sends = 0;
  const outcomes = await Promise.allSettled([local.reviewPosts, client.reviewPosts].map(store =>
    executeDurableReviewPost({ store, identity, payload, repost: false,
      reauthorize: () => identity, send: async () => { sends++; return result; } })));
  expect(sends).toBe(1);
  expect(outcomes.filter(outcome => outcome.status === "fulfilled")).toHaveLength(1);
  expect(local.reviewPosts.list()).toMatchObject([{ state: "succeeded", result }]);
  expect(broadcasts).toEqual([]);
});

it("HTTP retries cannot authorize a second send or bypass uncertainty with repost", async () => {
  const lease = await client.reviewPosts.reserve(identity, false);
  await client.reviewPosts.markSending(lease, identity);
  await expect(client.reviewPosts.markSending(lease, identity)).rejects.toMatchObject({ status: 409, code: "review_post_conflict" });
  await client.reviewPosts.markUnknown(lease);
  await expect(client.reviewPosts.reserve(identity, true)).rejects.toMatchObject({ status: 409 });
  expect(local.reviewPosts.list()[0].state).toBe("unknown");
});

it("the daemon-backed coordinator releases its own unsent attempt; a wrong lease cannot", async () => {
  const lease = await client.reviewPosts.reserve(identity, false);
  await client.reviewPosts.markSending(lease, identity);
  // A competing process holding a different (or forged) lease is fenced out.
  await expect(client.reviewPosts.releaseUnsent({ ...lease, token: crypto.randomUUID() }))
    .rejects.toMatchObject({ status: 409, code: "review_post_conflict" });
  await expect(client.reviewPosts.releaseUnsent({ operationId: crypto.randomUUID(), token: lease.token }))
    .rejects.toMatchObject({ status: 409, code: "review_post_conflict" });
  expect(local.reviewPosts.list()[0]!.state).toBe("sending");

  await client.reviewPosts.releaseUnsent(lease);
  expect(local.reviewPosts.list()[0]).toMatchObject({ state: "failed", unsentRelease: { priorState: "sending" } });
  // Replay of the same transition, and any resurrection, are refused over HTTP.
  await Promise.all([
    client.reviewPosts.releaseUnsent(lease),
    client.reviewPosts.markSending(lease, identity),
    client.reviewPosts.markUnknown(lease),
    client.reviewPosts.succeed(lease, result),
  ].map(replay => expect(replay).rejects.toMatchObject({ status: 409 })));
  // The PR is genuinely unposted, so a fresh attempt needs no repost.
  await expect(client.reviewPosts.reserve(identity, false)).resolves.toMatchObject({ operationId: expect.any(String) });
  // Only the existing agent-activity heartbeat; no state mutation is published.
  expect(broadcasts.every(event => (event as { type: string }).type === "agent_activity")).toBe(true);
});

it("a post-send unknown outcome cannot be downgraded to unsent, even with the real lease", async () => {
  let sends = 0;
  await expect(executeDurableReviewPost({ store: client.reviewPosts, identity, payload, repost: false,
    reauthorize: () => identity, send: async () => { sends++; throw new Error("response lost"); } }))
    .rejects.toThrow(/may have reached GitHub/);
  expect(sends).toBe(1);
  expect(local.reviewPosts.list()[0]!.state).toBe("unknown");
  // The same door, driven by a genuine live lease over the same uncertainty.
  const lease = await client.reviewPosts.reserve({ ...identity, target: `${target}3` }, false);
  await client.reviewPosts.markSending(lease, { ...identity, target: `${target}3` });
  await client.reviewPosts.markUnknown(lease);
  await expect(client.reviewPosts.releaseUnsent(lease)).rejects.toMatchObject({ status: 409, code: "review_post_conflict" });
  expect(local.reviewPosts.list().map(op => op.state)).toEqual(["unknown", "unknown"]);
  expect(local.reviewPosts.list().every(op => op.unsentRelease === undefined)).toBe(true);
});

it("corrupt durable history refuses over HTTP without modifying it or broadcasting", async () => {
  fs.writeFileSync(local.reviewPosts.journalPath, "{broken");
  await expect(client.reviewPosts.reserve(identity, true)).rejects.toMatchObject({ status: 409, code: "review_post_conflict" });
  expect(fs.readFileSync(local.reviewPosts.journalPath, "utf8")).toBe("{broken");
  expect(broadcasts).toEqual([]);
});

it("bearer and project gates precede validation; malformed transitions never persist", async () => {
  const url = "/api/internal/sessions/s/review-post-operations";
  const headers = { "Content-Type": "application/json", Authorization: `Bearer ${token}`, "X-Project-Hash": projectHashOf(fx.dir) };
  expect((await app.request(url, { method: "POST", headers: { "X-Project-Hash": projectHashOf(fx.dir) }, body: "null" })).status).toBe(401);
  expect((await app.request(url, { method: "POST", headers: { ...headers, "X-Project-Hash": "wrong" }, body: "null" })).status).toBe(403);
  for (const body of ["null", "{broken", JSON.stringify({ action: "sending", lease: { operationId: "bad", token: "bad" }, identity }),
    JSON.stringify({ action: "unsent", lease: { operationId: "bad", token: "bad" } }),
    JSON.stringify({ action: "unsent", lease: { operationId: crypto.randomUUID(), token: crypto.randomUUID() }, extra: true }),
    JSON.stringify({ action: "reserve", identity, repost: true, extra: true })]) {
    expect((await app.request(url, { method: "POST", headers, body })).status).toBe(400);
  }
  expect(local.reviewPosts.list()).toEqual([]);
  expect(broadcasts).toEqual([]);
});
