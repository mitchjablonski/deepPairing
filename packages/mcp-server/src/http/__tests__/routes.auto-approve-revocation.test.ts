// #521 — the daemon re-checks, at commit, that the CURRENT autonomy level still
// permits a confidence auto-approval; a human approve (no reason) is unaffected.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { FileStore } from "../../store/file-store.js";
import { withGlobalStore, type GlobalStoreFixture } from "../../__tests__/global-store-fixture.js";
import { withHash } from "./routes.harness.js";
import { createHttpRoutes } from "../routes.js";

let fx: GlobalStoreFixture;
let store: FileStore;
let app: ReturnType<typeof createHttpRoutes>;

beforeEach(() => {
  fx = withGlobalStore("dp-auto-approve-");
  store = fx.track(new FileStore(fx.dir, "test_session"));
  app = withHash(createHttpRoutes(store, fx.dir, () => {}), fx.dir);
  store.createArtifact({ id: "art_1", type: "research", title: "t", content: { confidence: "high" } });
});
afterEach(() => fx.dispose());

const post = (body: Record<string, unknown>) =>
  app.request("/api/artifacts/art_1/status", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
const statusNow = async () => (await store.getArtifacts()).find((a) => a.id === "art_1")?.status;

describe("#521 — auto-approve commit re-check", () => {
  it("distinguishes a countdown page approval from a human approval in durable status history", async () => {
    store.setAutonomyLevel("balanced");
    for (const id of ["page_auto", "page_human"]) {
      store.createArtifact({ id, type: "page", title: "Page", content: {
        title: "Page", html: "<p>Review this</p>", confidence: "high",
      } });
      const response = await app.request(`/api/artifacts/${id}/status`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "approved", ...(id === "page_auto" ? { reason: "auto_confidence" } : {}) }),
      });
      expect(response.status).toBe(200);
    }
    store.forceFlush();
    const snapshot = FileStore.readSessionSnapshot(fx.dir, "test_session")!;
    const auto = snapshot.artifacts.find((artifact) => artifact.id === "page_auto")!.statusHistory!.at(-1)!;
    const human = snapshot.artifacts.find((artifact) => artifact.id === "page_human")!.statusHistory!.at(-1)!;
    expect(auto).toMatchObject({ status: "approved", automatic: true });
    expect(human).toMatchObject({ status: "approved" });
    expect(human).not.toHaveProperty("automatic");
    // The additive provenance must not alter existing transition reasons.
    expect((auto as { reason?: string }).reason).toBe("ui_approve_button");
    expect((human as { reason?: string }).reason).toBe("ui_approve_button");
  });

  it.each(["balanced", "autonomous"] as const)("refuses high-confidence debrief auto acknowledgement at %s without side effects", async (level) => {
    store.setAutonomyLevel(level);
    store.createArtifact({ id: "report", type: "debrief", title: "Report", content: { summary: "Done", confidence: "high" } });
    const before = await store.getCommentsForArtifact("report");
    const res = await app.request("/api/artifacts/report/status", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: "approved", reason: "auto_confidence", feedback: "must not be recorded" }),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "auto_approve_not_permitted" });
    expect(store.getArtifacts().find((a) => a.id === "report")?.status).toBe("draft");
    expect(await store.getCommentsForArtifact("report")).toEqual(before);
  });

  it.each(["supervised", "balanced", "autonomous"] as const)("explicit human debrief acknowledgement still works at %s", async (level) => {
    store.setAutonomyLevel(level);
    store.createArtifact({ id: "report", type: "debrief", title: "Report", content: { summary: "Done", confidence: "high" } });
    const res = await app.request("/api/artifacts/report/status", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ status: "approved" }),
    });
    expect(res.status).toBe(200);
    expect(store.getArtifacts().find((a) => a.id === "report")?.status).toBe("approved");
  });

  it("refuses an auto approval after the level dropped to supervised (409, no state change)", async () => {
    store.setAutonomyLevel("balanced");
    // The level is lowered between the request being dispatched and the commit.
    store.setAutonomyLevel("supervised");
    const res = await post({ status: "approved", reason: "auto_confidence" });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { code: string }).code).toBe("auto_approve_not_permitted");
    expect(await statusNow()).toBe("draft");
  });

  it.each(["balanced", "autonomous"] as const)("accepts an auto approval at %s", async (level) => {
    store.setAutonomyLevel(level);
    const res = await post({ status: "approved", reason: "auto_confidence" });
    expect(res.status).toBe(200);
    expect(await statusNow()).toBe("approved");
  });

  it("refuses an auto approval when the artifact is no longer high-confidence", async () => {
    store.setAutonomyLevel("balanced");
    store.createArtifact({ id: "art_2", type: "research", title: "t2", content: { confidence: "low" } });
    const res = await app.request("/api/artifacts/art_2/status", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: "approved", reason: "auto_confidence" }),
    });
    expect(res.status).toBe(409);
  });

  it.each(["supervised", "balanced", "autonomous"] as const)("a human approve (no reason) still lands at %s", async (level) => {
    store.setAutonomyLevel(level);
    const res = await post({ status: "approved" });
    expect(res.status).toBe(200);
    expect(await statusNow()).toBe("approved");
  });
});
