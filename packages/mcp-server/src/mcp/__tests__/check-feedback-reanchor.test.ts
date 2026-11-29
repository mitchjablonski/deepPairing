/**
 * #727 — check_feedback delivers a page comment the human re-anchored at its
 * NEW spot. Never read before: once, with "(re-anchored by the human;
 * originally …)". Already read: re-queued as RE-ANCHORED BY THE HUMAN, same
 * comment. The structured mirror carries reanchoredFrom and reanchorCount, and
 * an acknowledgement taken before the re-anchor does not drain it.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import type { HtmlAnchor } from "@deeppairing/shared";
import type { FileStore } from "../../store/file-store.js";
import { setupServerTest, makeCallTool } from "./server-test-harness.js";

const ctx = setupServerTest();
const callTool = makeCallTool(ctx);
let store: FileStore;
beforeEach(() => {
  store = ctx.store;
});

const OLD: HtmlAnchor = { kind: "element", locator: "h1", quote: "Cache invalidation", version: 1 };
const NEW: HtmlAnchor = { kind: "text", locator: "p", quote: "TTL expiry is fine", version: 1 };

async function presentPage(): Promise<string> {
  const res = await callTool("present_page", {
    title: "Cache invalidation options",
    summary: "Which strategy should I build?",
    html: "<h1>Cache invalidation</h1><p>TTL expiry is fine for most pages.</p>",
  });
  expect(res.isError).toBeFalsy();
  return store.getArtifacts().find((a) => a.type === "page")!.id;
}

function lineFor(text: string, needle: string): string {
  return text.split("\n").find((l) => l.includes(needle)) ?? "";
}

describe("check_feedback — a page comment the human re-anchored (#727)", () => {
  it("delivers an unread re-anchored comment once, at its new spot, naming where it was", async () => {
    const id = await presentPage();
    store.addComment({ id: "cmt", artifactId: id, content: "rename this", author: "human", target: { artifactId: id, htmlAnchor: OLD } });
    expect(store.reanchorComment("cmt", { artifactId: id, htmlAnchor: NEW, expectedReanchors: 0 }).status).toBe("reanchored");

    const res = await callTool("check_feedback");
    const line = lineFor(res.text as string, "rename this");
    expect(line).toContain('on page text "TTL expiry is fine"');
    expect(line).toContain('(re-anchored by the human; originally "Cache invalidation" on v1)');
    expect(line).not.toContain("RE-ANCHORED BY THE HUMAN");
    const c = (res.structuredContent as any).comments.find((x: any) => x.id === "cmt");
    expect(c.htmlAnchor).toEqual(NEW);
    expect(c.artifactId).toBe(id);
    expect(c.reanchoredFrom).toEqual({ htmlAnchor: OLD, version: 1 });
    expect(c.reanchorCount).toBe(1);

    // Delivered once: it is settled, so the next poll has nothing for it.
    expect(store.getComment("cmt")!.acknowledged).toBe(true);
    expect(store.getUnacknowledgedComments().some((x) => x.id === "cmt")).toBe(false);
  });

  it("re-queues an already-read comment as RE-ANCHORED BY THE HUMAN, the same comment", async () => {
    const id = await presentPage();
    store.addComment({ id: "cmt", artifactId: id, content: "rename this", author: "human", target: { artifactId: id, htmlAnchor: OLD } });
    const first = await callTool("check_feedback");
    expect(lineFor(first.text as string, "rename this")).not.toMatch(/re-anchored/i);
    expect(store.getComment("cmt")!.acknowledged).toBe(true);

    expect(store.reanchorComment("cmt", { artifactId: id, htmlAnchor: NEW, expectedReanchors: 0 })).toMatchObject({ requeued: true });
    const res = await callTool("check_feedback");
    const line = lineFor(res.text as string, "rename this");
    expect(line).toContain("RE-ANCHORED BY THE HUMAN");
    expect(line).toContain('from "Cache invalidation" on v1');
    expect(line).toContain("if you already handled it, don't redo it");
    expect(line).toContain('on page text "TTL expiry is fine"');
    const c = (res.structuredContent as any).comments.find((x: any) => x.id === "cmt");
    expect(c).toMatchObject({ reanchoredFrom: { htmlAnchor: OLD, version: 1 }, reanchorCount: 1, htmlAnchor: NEW });
    expect(store.getComment("cmt")!.acknowledged).toBe(true);
  });

  it("keeps a re-anchor that races with settling an in-flight delivery", async () => {
    const id = await presentPage();
    store.addComment({ id: "cmt", artifactId: id, content: "rename this", author: "human", target: { artifactId: id, htmlAnchor: OLD } });
    const acknowledge = store.acknowledgeComments.bind(store);
    // The re-anchor lands between the poll's snapshot and its settlement.
    const race = vi.spyOn(store, "acknowledgeComments").mockImplementationOnce((ids, delivered) => {
      store.reanchorComment("cmt", { artifactId: id, htmlAnchor: NEW, expectedReanchors: 0 });
      acknowledge(ids, delivered);
    });
    try {
      const earlier = await callTool("check_feedback");
      expect((earlier.structuredContent as any).comments.find((c: any) => c.id === "cmt")).not.toHaveProperty("reanchorCount");
      expect(store.getComment("cmt")!.acknowledged).toBe(false);
      const later = await callTool("check_feedback");
      expect((later.structuredContent as any).comments.find((c: any) => c.id === "cmt")).toMatchObject({
        reanchorCount: 1, htmlAnchor: NEW, reanchoredFrom: { htmlAnchor: OLD, version: 1 },
      });
      // It WAS delivered before the move, so it reads as already-read.
      const line = lineFor(later.text as string, "rename this");
      expect(line).toContain("RE-ANCHORED BY THE HUMAN");
      expect(line).not.toContain("re-anchored by the human; originally");
      expect(store.getComment("cmt")!.acknowledged).toBe(true);
    } finally {
      race.mockRestore();
    }
  });

  it("after one read and two moves, names the spot the agent last saw, and stops once delivered", async () => {
    const id = await presentPage();
    const MID: HtmlAnchor = { kind: "element", locator: "h1", quote: "Cache", version: 1 };
    store.addComment({ id: "cmt", artifactId: id, content: "rename this", author: "human", target: { artifactId: id, htmlAnchor: OLD } });
    store.reanchorComment("cmt", { artifactId: id, htmlAnchor: MID, expectedReanchors: 0 });
    await callTool("check_feedback");
    expect(store.getComment("cmt")).toMatchObject({ acknowledged: true, reanchorsSeen: 1 });
    store.reanchorComment("cmt", { artifactId: id, htmlAnchor: OLD, expectedReanchors: 1 });
    store.reanchorComment("cmt", { artifactId: id, htmlAnchor: NEW, expectedReanchors: 2 });
    const res = await callTool("check_feedback");
    const line = lineFor(res.text as string, "rename this");
    expect(line).toContain('RE-ANCHORED BY THE HUMAN: they moved this comment to a new spot (from "Cache" on v1)');
    const c = (res.structuredContent as any).comments.find((x: any) => x.id === "cmt");
    expect(c).toMatchObject({ reanchoredFrom: { htmlAnchor: MID, version: 1 }, reanchorCount: 3, htmlAnchor: NEW });
    expect(store.getComment("cmt")!.reanchorsSeen).toBe(3);

    // Re-delivered later for another reason (a reopen): no re-anchor note.
    store.markCommentHumanResolved("cmt");
    store.markCommentHumanResolved("cmt", null);
    const again = await callTool("check_feedback");
    const againLine = lineFor(again.text as string, "rename this");
    expect(againLine).toContain("REOPENED BY THE HUMAN");
    expect(againLine).not.toMatch(/re-anchored/i);
  });

  it("a move racing a passive-feedback ack is still reported as RE-ANCHORED", async () => {
    const id = await presentPage();
    store.addComment({ id: "cmt", artifactId: id, content: "rename this", author: "human", target: { artifactId: id, htmlAnchor: OLD } });
    const acknowledge = store.acknowledgeComments.bind(store);
    const race = vi.spyOn(store, "acknowledgeComments").mockImplementationOnce((ids, delivered) => {
      store.reanchorComment("cmt", { artifactId: id, htmlAnchor: NEW, expectedReanchors: 0 });
      acknowledge(ids, delivered);
    });
    try {
      const { getPassiveFeedback } = await import("../tool-helpers.js");
      expect(await getPassiveFeedback(store)).toContain("rename this");
      expect(store.getComment("cmt")).toMatchObject({ acknowledged: false, reanchors: [{ requeued: true }] });
    } finally {
      race.mockRestore();
    }
    const res = await callTool("check_feedback");
    expect(lineFor(res.text as string, "rename this")).toContain("RE-ANCHORED BY THE HUMAN");
  });

  it("does not drain a re-anchored comment through passive feedback", async () => {
    const id = await presentPage();
    store.addComment({ id: "cmt", artifactId: id, content: "rename this", author: "human", target: { artifactId: id, htmlAnchor: OLD } });
    store.reanchorComment("cmt", { artifactId: id, htmlAnchor: NEW, expectedReanchors: 0 });
    const { getPassiveFeedback } = await import("../tool-helpers.js");
    expect(await getPassiveFeedback(store)).toBe("");
    expect(store.getComment("cmt")!.acknowledged).toBe(false);
  });
});
