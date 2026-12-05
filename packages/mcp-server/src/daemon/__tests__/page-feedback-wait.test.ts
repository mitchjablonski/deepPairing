import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FileStore } from "../../store/file-store.js";
import { withGlobalStore, type GlobalStoreFixture } from "../../__tests__/global-store-fixture.js";
import { hasPageFeedback, MAX_RESPONSE_BYTES, readPageFeedback } from "../page-feedback.js";
import { waitForPageFeedback, type PageFeedbackPresence } from "../page-feedback-wait.js";

class Presence implements PageFeedbackPresence {
  current = { connected: false, companionSeen: false, disconnectedAt: undefined as number | undefined };
  listeners = new Set<() => void>();
  snapshot() { return this.current; }
  subscribe(_sid: string, listener: () => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
  set(connected: boolean) {
    this.current = { connected, companionSeen: this.current.companionSeen || connected,
      disconnectedAt: connected ? undefined : performance.now() };
    for (const listener of this.listeners) listener();
  }
}

let fx: GlobalStoreFixture;
let store: FileStore;
beforeEach(() => {
  fx = withGlobalStore("dp-page-wait-");
  store = fx.track(new FileStore(fx.dir, "s1"));
  for (const id of ["page", "sibling"]) {
    store.createArtifact({ id, type: "page", title: id, content: { title: id, html: "<h1>Hi</h1>" } });
  }
  store.forceFlush();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
});
afterEach(() => {
  store.dispose();
  vi.useRealTimers();
  fx.dispose();
});

function begin(presence = new Presence(), waitMs = 30_000, isEnded = () => false) {
  const controller = new AbortController();
  const result = waitForPageFeedback({ store, artifactId: "page", deadline: performance.now() + waitMs,
    signal: controller.signal, presence, isEnded });
  return { result, controller, presence };
}

describe("passive page feedback wait", () => {
  it("wakes the destination page of an unread comment moved from a direct predecessor", async () => {
    const from = { kind: "element" as const, locator: "h1", quote: "Hi", version: 1 };
    const to = { kind: "element" as const, locator: "p", quote: "Revised opening", version: 2 };
    store.createArtifact({ id: "next", parentId: "page", version: 2, type: "page", title: "Next",
      content: { title: "Next", html: "<p>Revised opening</p>" } });
    store.addComment({ id: "move", artifactId: "page", author: "human", content: "Clarify", target: { htmlAnchor: from } });
    store.forceFlush();
    const controller = new AbortController();
    const waiting = waitForPageFeedback({ store, artifactId: "next", deadline: performance.now() + 30_000,
      signal: controller.signal, isEnded: () => false });
    let outcome;
    const observe = waiting.then((result) => { outcome = result; });
    try {
      expect(store.reanchorComment("move", { artifactId: "next", htmlAnchor: to, expectedReanchors: 0 }))
        .toMatchObject({ status: "reanchored", requeued: false });
      await vi.advanceTimersByTimeAsync(0);
      const moved = { id: "move", htmlAnchor: to, reanchoredFrom: { htmlAnchor: from, version: 1 } };
      expect(outcome).toMatchObject({ kind: "read", result: { waitStatus: "feedback_available", comments: [moved] } });
      expect(readPageFeedback(store, "page")).toMatchObject({ notes: [], comments: [] });
      expect(readPageFeedback(store, "next")).toMatchObject({ comments: [moved] });
      expect(store.getComment("move")).toMatchObject({ acknowledged: false, target: { artifactId: "page", htmlAnchor: from } });
    } finally {
      controller.abort();
      await observe;
    }
  });

  it("ignores historical loss when initially absent and keeps one outer deadline across unrelated wakes", async () => {
    const presence = new Presence();
    presence.set(true);
    presence.set(false);
    const wait = begin(presence);
    await vi.advanceTimersByTimeAsync(10_000);
    store.addComment({ id: "other", artifactId: "sibling", author: "human", content: "Sibling" });
    store.addComment({ id: "agent", artifactId: "page", author: "agent", content: "An ask", intent: "question" });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await wait.result).toMatchObject({ kind: "read", result: { waitStatus: "timed_out", companionSeen: false } });
    expect(presence.listeners.size).toBe(0);
  });

  it("uses five seconds from the last hydrated disconnect; rehydration cancels the first grace", async () => {
    const wait = begin();
    wait.presence.set(true);
    wait.presence.set(false);
    await vi.advanceTimersByTimeAsync(4_000);
    wait.presence.set(true);
    await vi.advanceTimersByTimeAsync(6_000);
    wait.presence.set(false);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await wait.result).toMatchObject({ kind: "read", result: { waitStatus: "companion_disconnected", companionSeen: true } });
  });

  it("returns timed_out when the outer deadline ties the disconnect grace", async () => {
    const presence = new Presence();
    presence.set(true);
    const wait = begin(presence, 5_000);
    presence.set(false);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await wait.result).toMatchObject({ kind: "read", result: { waitStatus: "timed_out", companionSeen: true } });
  });

  it("keeps the earlier disconnect cutoff when a delayed wake resumes after both deadlines", async () => {
    const presence = new Presence();
    presence.set(true);
    const wait = begin(presence);
    presence.set(false);
    const now = vi.spyOn(performance, "now").mockReturnValue(40_000);
    try {
      expect(await wait.result).toMatchObject({ kind: "read", result: { waitStatus: "companion_disconnected", companionSeen: true } });
    } finally { now.mockRestore(); }
  });

  it.each([7_000, 40_000])("a reconnect observed at %sms cannot cancel an already-expired disconnect grace", async (resumedAt) => {
    const presence = new Presence();
    presence.set(true);
    const wait = begin(presence);
    presence.set(false);
    const now = vi.spyOn(performance, "now").mockReturnValue(resumedAt);
    try {
      presence.set(true);
      expect(await wait.result).toMatchObject({ kind: "read", result: { waitStatus: "companion_disconnected", companionSeen: true } });
    } finally { now.mockRestore(); }
  });

  it("a late reconnect preserves an earlier outer deadline rather than changing its winner", async () => {
    const presence = new Presence();
    presence.set(true);
    const wait = begin(presence, 3_000);
    presence.set(false);
    const now = vi.spyOn(performance, "now").mockReturnValue(7_000);
    try {
      presence.set(true);
      expect(await wait.result).toMatchObject({ kind: "read", result: { waitStatus: "timed_out", companionSeen: true } });
    } finally { now.mockRestore(); }
  });

  it("End wakes and wins even when unread feedback and the timeout are also ready", async () => {
    let ended = false;
    const wait = begin(undefined, 30_000, () => ended);
    ended = true;
    store.addComment({ id: "human", artifactId: "page", author: "human", content: "Feedback" });
    store.notifyStandaloneReviewEnded();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await wait.result).toEqual({ kind: "ended", companionSeen: false });
  });

  it("cancellation removes the store waiter and presence listener immediately", async () => {
    const wait = begin();
    wait.controller.abort();
    expect(await wait.result).toEqual({ kind: "aborted" });
    expect(wait.presence.listeners.size).toBe(0);
    expect((store as unknown as { feedbackWaiters: unknown[] }).feedbackWaiters).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a human answer to an agent ask wakes without changing either message's acknowledgement", async () => {
    store.addComment({ id: "ask", artifactId: "page", author: "agent", content: "Why?", intent: "question" });
    expect(hasPageFeedback(store, "page")).toBe(false);
    const wait = begin();
    store.addComment({ id: "answer", artifactId: "page", author: "human", content: "Because", parentCommentId: "ask" });
    expect(await wait.result).toMatchObject({ kind: "read", result: { waitStatus: "feedback_available", notes: [expect.objectContaining({ id: "answer" })] } });
    expect(store.getComment("answer")?.acknowledged).toBeFalsy();
    expect(store.getComment("ask")?.acknowledged).toBe(true);
  });

  it("human Resolve and Reopen remain passive unread feedback", () => {
    store.addComment({ id: "human", artifactId: "page", author: "human", content: "Done" });
    store.forceFlush();
    store.markCommentHumanResolved("human");
    expect(hasPageFeedback(store, "page")).toBe(true);
    expect(readPageFeedback(store, "page")).toMatchObject({ notes: [expect.objectContaining({ humanResolvedAt: expect.any(String) })] });
    store.acknowledgeComments(["human"]);
    expect(hasPageFeedback(store, "page")).toBe(false);
    store.markCommentHumanResolved("human", null);
    expect(hasPageFeedback(store, "page")).toBe(true);
    expect(store.getComment("human")?.acknowledged).toBe(false);
  });

  it.each(["ui_approve_button", "ui_revise_button", "ui_reject_button"] as const)("detects %s with no comment but ignores automatic status changes", (reason) => {
    store.updateArtifactStatus("sibling", "approved", "elicit_accept");
    expect(hasPageFeedback(store, "sibling")).toBe(false);
    const status = reason === "ui_approve_button" ? "approved" : reason === "ui_revise_button" ? "revised" : "rejected";
    store.updateArtifactStatus("page", status, reason);
    if (status === "approved") Object.assign(store.getArtifacts().find((a) => a.id === "page")!.statusHistory!.at(-1)!, { automatic: false });
    expect(hasPageFeedback(store, "page")).toBe(true);
  });

  it("does not count a countdown approval which shares the manual button reason", () => {
    store.updateArtifactStatus("page", "approved", "ui_approve_button");
    const event = store.getArtifacts().find((a) => a.id === "page")!.statusHistory!.at(-1)!;
    Object.assign(event, { automatic: true });
    expect(hasPageFeedback(store, "page")).toBe(false);
  });

  it("uses only the latest verdict, without resurrecting an older manual approval", async () => {
    store.updateArtifactStatus("page", "approved", "ui_approve_button");
    Object.assign(store.getArtifacts().find((a) => a.id === "page")!.statusHistory!.at(-1)!, { automatic: false });
    store.updateArtifactStatus("page", "approved", "ui_approve_button");
    const event = store.getArtifacts().find((a) => a.id === "page")!.statusHistory!.at(-1)!;
    Object.assign(event, { automatic: true });
    expect(hasPageFeedback(store, "page")).toBe(false);
    const wait = begin(undefined, 1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await wait.result).toMatchObject({ kind: "read", result: { waitStatus: "timed_out" } });
  });

  it("includes a manual approval in waited payloads and preserves the immediate payload", async () => {
    store.updateArtifactStatus("page", "approved", "ui_approve_button");
    Object.assign(store.getArtifacts().find((a) => a.id === "page")!.statusHistory!.at(-1)!, { automatic: false });
    expect(await begin().result).toMatchObject({ kind: "read", result: { waitStatus: "feedback_available", verdict: { status: "approved", at: expect.any(String) } } });
    expect(readPageFeedback(store, "page")).not.toHaveProperty("verdict");
  });

  it("keeps an old approval visible without claiming unmarked history proves a manual click", async () => {
    store.updateArtifactStatus("page", "approved", "ui_approve_button");
    expect(hasPageFeedback(store, "page")).toBe(false);
    const wait = begin(undefined, 1);
    await vi.advanceTimersByTimeAsync(1);
    const out = await wait.result;
    expect(out).toMatchObject({ kind: "read", result: { waitStatus: "timed_out", artifact: { status: "approved" } } });
    if (out.kind === "read") expect(out.result).not.toHaveProperty("verdict");
  });

  it("does not publish a bound verdict whose legitimate note is missing", async () => {
    store.updateArtifactStatus("page", "revised", "ui_revise_button", { feedbackCommentId: "missing" });
    expect(hasPageFeedback(store, "page")).toBe(false);
    const wait = begin(undefined, 1);
    await vi.advanceTimersByTimeAsync(1);
    const out = await wait.result;
    expect(out).toMatchObject({ kind: "read", result: { waitStatus: "timed_out" } });
    if (out.kind === "read") expect(out.result).not.toHaveProperty("verdict");
  });

  it("counts omitted unread human feedback and reserves the complete wait envelope inside the cap", async () => {
    store.addComment({ id: "large", artifactId: "page", author: "human", content: "x".repeat(MAX_RESPONSE_BYTES + 1) });
    const out = await begin().result;
    expect(out).toMatchObject({ kind: "read", result: { waitStatus: "feedback_available", companionSeen: false, notes: [], omittedNotes: 1 } });
    expect(Buffer.byteLength(JSON.stringify(out.kind === "read" ? out.result : null))).toBeLessThanOrEqual(MAX_RESPONSE_BYTES);
    const immediate = readPageFeedback(store, "page");
    expect(immediate).not.toHaveProperty("waitStatus");
    expect(immediate).not.toHaveProperty("companionSeen");
  });

  it("#795: consumes a refused watch notice synchronously before a second concurrent waiter checks availability", async () => {
    const consumeNotice = (ref: Parameters<FileStore["acknowledgeFileWatchNotices"]>[0][number]) => {
      store.acknowledgeFileWatchNotices([ref]);
      return "ok" as const;
    };
    const c1 = new AbortController();
    const c2 = new AbortController();
    const p1 = waitForPageFeedback({
      store, artifactId: "page", deadline: performance.now() + 30_000, signal: c1.signal, isEnded: () => false, consumeNotice,
    });
    const p2 = waitForPageFeedback({
      store, artifactId: "page", deadline: performance.now() + 30_000, signal: c2.signal, isEnded: () => false, consumeNotice,
    });
    let o1: Awaited<typeof p1> | undefined;
    let o2: Awaited<typeof p2> | undefined;
    void p1.then((res) => { o1 = res; });
    void p2.then((res) => { o2 = res; });
    try {
      store.setPageFileWatch("page", "refused", {
        at: "2026-12-04T00:00:00.000Z",
        sourcePath: "docs/page.html",
        cause: "gate",
        message: "too expensive",
        digest: "wait-race-digest",
      });
      await vi.advanceTimersByTimeAsync(0);
      const settled = [o1, o2].filter((o): o is NonNullable<typeof o> => o !== undefined);
      expect(settled).toHaveLength(1);
      expect(settled[0]).toMatchObject({
        kind: "read",
        result: { waitStatus: "feedback_available", fileWatchRefused: { cause: "gate" } },
      });

      // The other concurrent waiter stays asleep rather than reporting stale feedback_available.
      await vi.advanceTimersByTimeAsync(1_000);
      expect([o1, o2].filter((o) => o !== undefined)).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(29_000);
      const [r1, r2] = await Promise.all([p1, p2]);
      const timedOut = r1 === settled[0] ? r2 : r1;
      expect(timedOut).toMatchObject({ kind: "read", result: { waitStatus: "timed_out" } });
      if (timedOut.kind === "read" && timedOut.result && timedOut.result !== "metadata_too_large") {
        expect(timedOut.result.fileWatchRefused).toBeUndefined();
      }
    } finally {
      c1.abort();
      c2.abort();
      await Promise.all([p1, p2]);
    }
  });
});
