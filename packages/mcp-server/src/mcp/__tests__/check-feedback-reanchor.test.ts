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

it("delivers identical notes on different spots of the original page after an intervening presentation and revision", async () => {
  const id = await presentPage();
  const content = "Keep this through reload";
  const notes = [
    { id: "cmt_heading", htmlAnchor: OLD },
    { id: "cmt_paragraph", htmlAnchor: NEW },
  ];
  for (const { id: commentId, htmlAnchor } of notes) {
    store.addComment({ id: commentId, artifactId: id, content, author: "human", target: { artifactId: id, htmlAnchor } });
  }

  const findings = await callTool("present_findings", {
    summary: "Investigate recovery",
    findings: [{ category: "other", detail: "The storage layer still has the draft.", significance: "medium" }],
  });
  expect(findings.isError).toBeFalsy();
  expect(findings.text).not.toContain(content);

  const revision = await callTool("revise_artifact", {
    artifactId: id, mode: "supersede", reason: "Expand the recovery checks",
    content: { title: "Verify recovery", html: "<h1>Verify recovery</h1><p>Confirm that an unsaved draft survives reload.</p>" },
  });
  expect(revision.isError).toBeFalsy();
  expect(store.getArtifacts().find((a) => a.parentId === id)?.version).toBe(2);

  const feedback = await callTool("check_feedback");
  expect(feedback.structuredContent.comments).toHaveLength(notes.length);
  expect(feedback.structuredContent.comments).toEqual(expect.arrayContaining(notes.map((note) =>
    expect.objectContaining({ ...note, artifactId: id, content }))));
  expect(feedback.text).toContain(OLD.quote);
  expect(feedback.text).toContain(NEW.quote);
  for (const note of notes) expect(store.getComment(note.id)?.acknowledged).toBe(true);

  // Drafts are still open. Skip only the wait for more feedback.
  const wait = vi.spyOn(store, "waitForFeedback").mockResolvedValueOnce(undefined);
  try {
    const next = await callTool("check_feedback");
    expect(next.text).not.toContain(content);
    expect(next.structuredContent.comments).toEqual([]);
  } finally {
    wait.mockRestore();
  }
});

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

  it("settles a just-answered anchored question without echoing it", async () => {
    const id = await presentPage();
    const content = "What is this branch for?";
    store.addComment({
      id: "cmt", artifactId: id, content, author: "human", intent: "question",
      target: { artifactId: id, htmlAnchor: OLD },
    });
    const answer = await callTool("answer_question", { commentId: "cmt", answer: "It describes cache recovery." });
    expect(answer.isError).toBeFalsy();
    expect(answer.text).not.toContain(content);
    expect(store.getComment("cmt")).toMatchObject({ acknowledged: true, answeredByCommentId: expect.any(String) });
  });

  it("reports a move racing the passive acknowledgement of a just-answered anchored question", async () => {
    const id = await presentPage();
    const content = "What is this branch for?";
    store.addComment({
      id: "cmt", artifactId: id, content, author: "human", intent: "question",
      target: { artifactId: id, htmlAnchor: OLD },
    });
    const acknowledge = store.acknowledgeComments.bind(store);
    const race = vi.spyOn(store, "acknowledgeComments").mockImplementationOnce((ids, delivered) => {
      expect(store.reanchorComment("cmt", { artifactId: id, htmlAnchor: NEW, expectedReanchors: 0 }).status).toBe("reanchored");
      acknowledge(ids, delivered);
    });
    try {
      const answer = await callTool("answer_question", { commentId: "cmt", answer: "It describes cache recovery." });
      expect(answer.isError).toBeFalsy();
      expect(answer.text).not.toContain(content);
      expect(race).toHaveBeenCalledTimes(1);
      expect(store.getComment("cmt")).toMatchObject({ acknowledged: false, reanchors: [{ requeued: true }] });
    } finally {
      race.mockRestore();
    }
    const res = await callTool("check_feedback");
    expect(lineFor(res.text, content)).toContain("RE-ANCHORED BY THE HUMAN");
    expect(res.structuredContent.comments).toContainEqual(expect.objectContaining({
      id: "cmt", artifactId: id, htmlAnchor: NEW, reanchoredFrom: { htmlAnchor: OLD, version: 1 },
    }));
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
