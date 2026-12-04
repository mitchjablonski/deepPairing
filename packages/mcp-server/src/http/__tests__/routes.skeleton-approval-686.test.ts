// #686 P2d — a skeleton plan approve binds to the version the human reviewed
// (409 stale_review), and open human line/step comments block it (409
// open_line_comments) unless the human explicitly acknowledges them. Real
// FileStore, real routes; no mocks.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { FileStore } from "../../store/file-store.js";
import { withGlobalStore, type GlobalStoreFixture } from "../../__tests__/global-store-fixture.js";
import { withHash } from "./routes.harness.js";
import { createHttpRoutes } from "../routes.js";

let fx: GlobalStoreFixture;
let store: FileStore;
let app: ReturnType<typeof createHttpRoutes>;
let broadcasts: Array<Record<string, unknown>>;

beforeEach(() => {
  fx = withGlobalStore("dp-skel-approve-686-");
  store = fx.track(new FileStore(fx.dir, "test_session"));
  broadcasts = [];
  app = withHash(createHttpRoutes(store, fx.dir, (m) => broadcasts.push(m as Record<string, unknown>)), fx.dir);
});
afterEach(() => fx.dispose());

const skeletonSteps = [
  { description: "Fill the cache", reasoning: "r", skelId: "1", status: "pending", files: ["src/cache.ts"] },
  { description: "Wire the cache", reasoning: "r", skelId: "2", status: "pending", files: ["src/app.ts"] },
];

function createPlan(id: string, opts: { skeleton?: boolean; confidence?: string } = {}) {
  const steps = opts.skeleton === false
    ? skeletonSteps.map((s) => ({ description: s.description, reasoning: s.reasoning, status: s.status, files: s.files }))
    : skeletonSteps;
  store.createArtifact({
    id, type: "plan", title: "Add a cache",
    content: { steps, estimatedChanges: 2, ...(opts.confidence ? { confidence: opts.confidence } : {}) },
  });
}

const post = (id: string, body: Record<string, unknown>) =>
  app.request(`/api/artifacts/${id}/status`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

const artifact = (id: string) => store.getArtifacts().find((a) => a.id === id)!;
const tick = () => new Promise((r) => setTimeout(r, 5));

function lineComment(id: string, artifactId: string, target: Record<string, unknown> = { stepIndex: 0, lineStart: 3, lineEnd: 3 }) {
  return store.addComment({ id, artifactId, author: "human", content: `Why this line? (${id})`, target });
}

describe("#686 P2d — skeleton plan approve binds to the reviewed version", () => {
  it("refuses an approve whose reviewed revision is stale after an in-place change, and refreshes the tab", async () => {
    createPlan("plan_s");
    const rendered = artifact("plan_s").updatedAt;
    await tick();
    // An in-place content change (progress / live skeleton re-read) bumps updatedAt.
    store.updatePlanProgress("plan_s", [{ stepIndex: 0, status: "in_progress" }]);
    const current = artifact("plan_s").updatedAt;
    expect(current).not.toBe(rendered);
    broadcasts.length = 0;

    const res = await post("plan_s", { status: "approved", reviewedRevision: rendered });
    expect(res.status).toBe(409);
    const body = await res.json() as Record<string, unknown>;
    expect(body).toMatchObject({
      code: "stale_review",
      currentRevision: current,
      message: "This plan changed after you opened it. Review the current version before approving.",
    });
    expect((body.artifact as { id?: string }).id).toBe("plan_s");
    expect(artifact("plan_s").status).toBe("draft");
    const refresh = broadcasts.find((b) => b.type === "artifact_content_updated");
    expect((refresh?.artifact as { updatedAt?: string } | undefined)?.updatedAt).toBe(current);
    expect(broadcasts.find((b) => b.type === "artifact_updated" && b.status === "approved")).toBeUndefined();

    // The refreshed tab's approve carries the current token and lands.
    const ok = await post("plan_s", { status: "approved", reviewedRevision: current });
    expect(ok.status).toBe(200);
    expect(artifact("plan_s").status).toBe("approved");
  });

  it("approves with a matching token", async () => {
    createPlan("plan_m");
    const res = await post("plan_m", { status: "approved", reviewedRevision: artifact("plan_m").updatedAt });
    expect(res.status).toBe(200);
    expect(artifact("plan_m").status).toBe("approved");
  });

  it("approves without a token (older clients behave as before)", async () => {
    createPlan("plan_a");
    await tick();
    store.renameArtifact("plan_a", "Add a read-through cache");
    const res = await post("plan_a", { status: "approved" });
    expect(res.status).toBe(200);
    expect(artifact("plan_a").status).toBe("approved");
  });

  it("stale_review wins over acknowledgeOpenComments", async () => {
    createPlan("plan_both");
    lineComment("cmt_both", "plan_both");
    const res = await post("plan_both", { status: "approved", reviewedRevision: "2000-01-01T00:00:00.000Z", acknowledgeOpenComments: true });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "stale_review" });
    expect(artifact("plan_both").status).toBe("draft");
  });

  it("an already-approved plan's re-assert isn't gated", async () => {
    createPlan("plan_again");
    expect((await post("plan_again", { status: "approved" })).status).toBe(200);
    lineComment("cmt_again", "plan_again");
    const res = await post("plan_again", { status: "approved", reviewedRevision: "2000-01-01T00:00:00.000Z" });
    expect(res.status).toBe(200);
    expect(artifact("plan_again").status).toBe("approved");
  });

  it("a title-only rename carries the new token to tabs (broadcast and response)", async () => {
    createPlan("plan_rn");
    await tick();
    broadcasts.length = 0;
    const res = await app.request("/api/artifacts/plan_rn/rename", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ title: "Add a read-through cache" }),
    });
    expect(res.status).toBe(200);
    const token = artifact("plan_rn").updatedAt;
    expect(await res.json()).toMatchObject({ status: "renamed", updatedAt: token });
    expect(broadcasts.find((b) => b.type === "artifact_renamed")).toMatchObject({ updatedAt: token });
    expect((await post("plan_rn", { status: "approved", reviewedRevision: token })).status).toBe(200);
  });

  it("never gates reject or request-changes on a stale token", async () => {
    createPlan("plan_r");
    lineComment("cmt_r", "plan_r");
    const res = await post("plan_r", { status: "revised", feedback: "Split step 2", reviewedRevision: "2000-01-01T00:00:00.000Z" });
    expect(res.status).toBe(200);
    expect(artifact("plan_r").status).toBe("revised");
  });
});

describe("#686 P2d — open line comments block a skeleton plan approve", () => {
  it("refuses with the open count and leaves the plan a draft", async () => {
    createPlan("plan_o");
    lineComment("cmt_1", "plan_o");
    lineComment("cmt_2", "plan_o", { stepIndex: 1 });
    const res = await post("plan_o", { status: "approved", reviewedRevision: artifact("plan_o").updatedAt });
    expect(res.status).toBe(409);
    const body = await res.json() as Record<string, unknown>;
    expect(body).toMatchObject({ code: "open_line_comments", openCount: 2 });
    expect(body.openCommentIds).toEqual(["cmt_1", "cmt_2"]);
    expect(String(body.message)).toMatch(/^You have 2 line comments/);
    expect(artifact("plan_o").status).toBe("draft");
  });

  it("approves when the human acknowledges the open comments", async () => {
    createPlan("plan_ack");
    lineComment("cmt_ack", "plan_ack");
    const res = await post("plan_ack", { status: "approved", acknowledgeOpenComments: true });
    expect(res.status).toBe(200);
    expect(artifact("plan_ack").status).toBe("approved");
  });

  it("an answered, agent-replied or human-resolved comment doesn't block", async () => {
    createPlan("plan_done");
    lineComment("cmt_answered", "plan_done");
    store.markCommentAnswered("cmt_answered", "cmt_answer");
    lineComment("cmt_replied", "plan_done", { stepIndex: 1, lineStart: 1 });
    store.addComment({
      id: "cmt_reply", artifactId: "plan_done", author: "agent", content: "Because the cache is per request.",
      parentCommentId: "cmt_replied", target: { stepIndex: 1, lineStart: 1 },
    });
    lineComment("cmt_resolved", "plan_done", { stepIndex: 0, lineStart: 9 });
    expect(store.markCommentHumanResolved("cmt_resolved")).toBe(true);

    const res = await post("plan_done", { status: "approved" });
    expect(res.status).toBe(200);
    expect(artifact("plan_done").status).toBe("approved");
  });

  it("a human follow-up after the agent's reply reopens the comment", async () => {
    createPlan("plan_followup");
    lineComment("cmt_root", "plan_followup");
    store.addComment({
      id: "cmt_agent", artifactId: "plan_followup", author: "agent", content: "It keeps the cache per request.",
      parentCommentId: "cmt_root", target: { stepIndex: 0, lineStart: 3, lineEnd: 3 },
    });
    await tick();
    store.addComment({
      id: "cmt_human_again", artifactId: "plan_followup", author: "human", content: "That doesn't cover the retry path.",
      parentCommentId: "cmt_agent", target: { stepIndex: 0, lineStart: 3, lineEnd: 3 },
    });
    const res = await post("plan_followup", { status: "approved" });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "open_line_comments", openCount: 1, openCommentIds: ["cmt_root"] });
  });

  it("a suggestion blocks until the agent responds (countered / applied), and again once the human insists", async () => {
    createPlan("plan_sug");
    const suggestion = (state: "pending" | "applied" | "countered" | "insisted", line: number) => ({
      originalText: "a", replacementText: "b", lineStart: line, lineEnd: line, state,
    });
    const add = (state: "pending" | "applied" | "countered" | "insisted", line: number) => store.addComment({
      id: `cmt_sug_${state}`, artifactId: "plan_sug", author: "human", content: `Use b (${state})`, intent: "suggestion",
      target: { stepIndex: 0, lineStart: line, lineEnd: line }, suggestion: suggestion(state, line),
    });
    add("countered", 3);
    add("applied", 4);
    add("insisted", 5);
    add("pending", 6);
    const res = await post("plan_sug", { status: "approved" });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ openCount: 2, openCommentIds: ["cmt_sug_insisted", "cmt_sug_pending"] });
  });

  it("a whole-plan comment (no line or step) doesn't block", async () => {
    createPlan("plan_general");
    store.addComment({ id: "cmt_general", artifactId: "plan_general", author: "human", content: "Looks reasonable overall" });
    const res = await post("plan_general", { status: "approved" });
    expect(res.status).toBe(200);
  });

  it("never blocks a plan without skelId steps", async () => {
    createPlan("plan_plain", { skeleton: false });
    lineComment("cmt_plain", "plan_plain");
    const res = await post("plan_plain", { status: "approved", reviewedRevision: "2000-01-01T00:00:00.000Z" });
    expect(res.status).toBe(200);
    expect(artifact("plan_plain").status).toBe("approved");
  });

  it("an auto-confidence approval can't use the override", async () => {
    store.setAutonomyLevel("balanced");
    createPlan("plan_auto", { confidence: "high" });
    lineComment("cmt_auto", "plan_auto");
    const res = await post("plan_auto", { status: "approved", reason: "auto_confidence", acknowledgeOpenComments: true });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "open_line_comments", openCount: 1 });
    expect(artifact("plan_auto").status).toBe("draft");
  });
});
