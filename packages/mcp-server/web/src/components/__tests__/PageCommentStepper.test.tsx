/**
 * #858 stage 1 — comment navigation on a page review: a list row opens the
 * docked stepper instead of the composer above the list (the list stays
 * put), `]` / `[` step, and the list, the stepper and a pin click share ONE
 * current comment (stores/commentNav).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Comment } from "@deeppairing/shared";
import { pageArtifact } from "@deeppairing/shared/__fixtures__/artifacts";
import { PageArtifact } from "../artifacts/PageArtifact";
import { PAGE_REVIEW_SHORTCUTS } from "../artifacts/PageShortcutHelp";
import { useArtifactStore } from "../../stores/artifact";
import { useCommentNavStore } from "../../stores/commentNav";
import { useConnectionStore } from "../../stores/connection";

/** A fake daemon: records every request and answers like the comments API. */
class FakeDaemon {
  requests: { url: string; body: any }[] = [];
  /** Set → comment POSTs wait until `release()`. */
  held: Promise<void> | null = null;
  rejectComment = false;
  release = () => {};
  hold() {
    this.held = new Promise<void>((r) => { this.release = r; });
  }
  fetch = async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    this.requests.push({ url: String(url), body });
    if (String(url).endsWith("/api/comments")) {
      if (this.held) await this.held;
      if (this.rejectComment) return new Response(JSON.stringify({ error: "Send failed" }), { status: 500 });
    }
    const comment = body?.content
      ? { id: `cmt_srv_${this.requests.length}`, sessionId: "sess_1", acknowledged: false, createdAt: new Date().toISOString(), author: "human", ...body }
      : undefined;
    return new Response(JSON.stringify(comment ? { comment } : {}), { status: 200, headers: { "content-type": "application/json" } });
  };
}

let daemon: FakeDaemon;
beforeEach(() => {
  useArtifactStore.getState().reset();
  useArtifactStore.getState().addArtifact(pageArtifact);
  useArtifactStore.setState({ selectedArtifactId: pageArtifact.id });
  useCommentNavStore.setState({ byArtifact: {} });
  daemon = new FakeDaemon();
  vi.stubGlobal("fetch", daemon.fetch);
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      cb: any;
      constructor(cb: any) { this.cb = cb; }
      observe() { this.cb([{ isIntersecting: true }]); }
      disconnect() {}
      unobserve() {}
    } as any,
  );
});
afterEach(() => vi.unstubAllGlobals());

const human = (id: string, quote: string, extra: Partial<Comment> = {}): Comment => ({
  id,
  sessionId: "sess_1",
  target: { artifactId: pageArtifact.id, htmlAnchor: { kind: "element", locator: "h1", quote } as any },
  parentCommentId: null,
  author: "human",
  content: `note ${id}`,
  acknowledged: false,
  createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, Number(id.replace(/\D/g, "")) || 0)).toISOString(),
  ...extra,
});

function fakeFrameWindow() {
  const iframe = document.querySelector("iframe")!;
  const win = { postMessage: vi.fn() };
  Object.defineProperty(iframe, "contentWindow", { value: win, configurable: true });
  return win;
}
/** As the annotator does: name the frame document the message comes from. */
const named = (data: unknown) =>
  data && typeof data === "object" && !("doc" in data)
    ? { ...data, doc: document.querySelector("iframe[data-dp-doc]")?.getAttribute("data-dp-doc") }
    : data;

function fromFrame(win: unknown, data: unknown) {
  const iframe = document.querySelector("iframe");
  Object.defineProperty(document, "activeElement", { get: () => iframe, configurable: true });
  try {
    act(() => {
      window.dispatchEvent(new MessageEvent("message", { data: named(data), source: win as MessageEventSource }));
    });
  } finally {
    delete (document as any).activeElement;
  }
}
function allFound(win: { postMessage: ReturnType<typeof vi.fn> }, n: number) {
  fromFrame(win, { dp: "ready" });
  const pins = win.postMessage.mock.calls.map((c) => c[0]).filter((m: any) => m?.dp === "pins").at(-1) as any;
  fromFrame(win, { dp: "pins-status", found: Array(n).fill(true), key: pins.key });
}
const press = (key: string) =>
  act(() => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
const rows = () => screen.getAllByTestId("page-annotation");
const stepper = () => screen.getByTestId("page-comment-stepper");
const focusMessages = (win: { postMessage: ReturnType<typeof vi.fn> }) =>
  win.postMessage.mock.calls.map((c) => c[0]).filter((m: any) => m?.dp === "focus");

/** A scrolling review pane (jsdom has no layout: scroll metrics are faked). */
function scrollingPane() {
  const pane = document.createElement("div");
  pane.style.overflowY = "auto";
  let top = 0;
  Object.defineProperty(pane, "scrollHeight", { value: 3000, configurable: true });
  Object.defineProperty(pane, "clientHeight", { value: 800, configurable: true });
  Object.defineProperty(pane, "scrollTop", { get: () => top, set: (v: number) => { top = v; }, configurable: true });
  document.body.appendChild(pane);
  return pane;
}

function seed() {
  useArtifactStore.getState().addComment(human("cmt_1", "Cache invalidation"));
  useArtifactStore.getState().addComment(human("cmt_2", "TTL expiry"));
  useArtifactStore.getState().addComment(human("cmt_3", "Write-through"));
}

describe("#858 — a list row opens the stepper, never the composer above the list", () => {
  it("clicking a row: no composer, nothing inserted before the list, the stepper docks after it", async () => {
    seed();
    render(<PageArtifact artifact={pageArtifact} />);
    const win = fakeFrameWindow();
    allFound(win, 3);
    const list = screen.getByTestId("page-annotations");
    const before = list.previousElementSibling;
    await userEvent.click(rows()[1]!);
    expect(screen.queryByTestId("page-anchor-composer")).not.toBeInTheDocument();
    // Nothing new above the list: the same element precedes it.
    expect(list.previousElementSibling).toBe(before);
    expect(list.compareDocumentPosition(stepper()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByTestId("page-stepper-position")).toHaveTextContent("Comment 2 of 3");
    expect(screen.getByTestId("page-stepper-text")).toHaveTextContent("note cmt_2");
    expect(rows()[1]).toHaveAttribute("aria-current", "true");
    expect(focusMessages(win).at(-1)).toEqual({ dp: "focus", index: 1, at: expect.any(Number) });
  });

  it("a composer open for another spot closes, and the pane is scrolled by the same amount so the clicked row stays put", async () => {
    seed();
    const pane = scrollingPane();
    render(<PageArtifact artifact={pageArtifact} />, { container: pane.appendChild(document.createElement("div")) });
    const win = fakeFrameWindow();
    allFound(win, 3);
    fromFrame(win, { dp: "anchor", anchor: { kind: "text", locator: "p", quote: "Up to 60s" } });
    expect(screen.getByTestId("page-anchor-composer")).toBeInTheDocument();
    pane.scrollTop = 900;
    // The row sits at 500 with the composer above it, and 300 once it closes.
    const row = rows()[2]!;
    const composerOpen = () => !!document.querySelector('[data-testid="page-anchor-composer"]');
    vi.spyOn(row, "getBoundingClientRect").mockImplementation(
      () => ({ top: composerOpen() ? 500 : 300, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON() {} }) as DOMRect,
    );
    await userEvent.click(row);
    expect(screen.queryByTestId("page-anchor-composer")).not.toBeInTheDocument();
    // 300 - 500: scrolled up by the composer's 200px, so on screen the row didn't move.
    expect(pane.scrollTop).toBe(700);
    // "← List" goes back to that corrected position.
    expect(useCommentNavStore.getState().byArtifact[pageArtifact.id]?.listScrollTop).toBe(700);
    pane.remove();
  });

  it("← List restores the list's scroll position, closes the stepper and puts focus on the row", async () => {
    seed();
    const pane = scrollingPane();
    render(<PageArtifact artifact={pageArtifact} />, { container: pane.appendChild(document.createElement("div")) });
    fakeFrameWindow();
    pane.scrollTop = 1200;
    await userEvent.click(rows()[0]!);
    // You scroll up to look at the page, step on…
    pane.scrollTop = 0;
    press("]");
    expect(screen.getByTestId("page-stepper-position")).toHaveTextContent("Comment 2 of 3");
    await userEvent.click(screen.getByTestId("page-stepper-list"));
    expect(pane.scrollTop).toBe(1200);
    expect(screen.queryByTestId("page-comment-stepper")).not.toBeInTheDocument();
    // Focus goes to the row you entered from; the current comment stays highlighted.
    expect(document.activeElement).toBe(rows()[0]);
    expect(rows()[1]).toHaveAttribute("aria-current", "true");
    pane.remove();
  });
});

describe("#858 — ] / [ and the stepper share one current comment with the list and the pins", () => {
  it("] opens the stepper on the first comment; ] and [ step it, the list's highlight following", () => {
    seed();
    render(<PageArtifact artifact={pageArtifact} />);
    const win = fakeFrameWindow();
    allFound(win, 3);
    expect(screen.queryByTestId("page-comment-stepper")).not.toBeInTheDocument();
    press("]");
    expect(screen.getByTestId("page-stepper-position")).toHaveTextContent("Comment 1 of 3");
    expect(rows()[0]).toHaveAttribute("aria-current", "true");
    press("]");
    press("]");
    expect(screen.getByTestId("page-stepper-position")).toHaveTextContent("Comment 3 of 3");
    expect(rows()[2]).toHaveAttribute("aria-current", "true");
    press("]");
    expect(screen.getByTestId("page-stepper-position")).toHaveTextContent("Comment 1 of 3");
    press("[");
    expect(screen.getByTestId("page-stepper-text")).toHaveTextContent("note cmt_3");
    expect(focusMessages(win).map((m: any) => m.index)).toEqual([0, 1, 2, 0, 2]);
  });

  it("the stepper's ‹ › move the list highlight; a pin clicked in the frame moves the stepper", async () => {
    seed();
    render(<PageArtifact artifact={pageArtifact} />);
    const win = fakeFrameWindow();
    allFound(win, 3);
    await userEvent.click(rows()[0]!);
    await userEvent.click(screen.getByTestId("page-stepper-next"));
    expect(rows()[1]).toHaveAttribute("aria-current", "true");
    const sent = focusMessages(win).length;
    fromFrame(win, { dp: "pin-click", id: "cmt_3" });
    expect(screen.getByTestId("page-stepper-text")).toHaveTextContent("note cmt_3");
    expect(rows()[2]).toHaveAttribute("aria-current", "true");
    // The reviewer clicked the pin: the frame isn't asked to scroll again.
    expect(focusMessages(win)).toHaveLength(sent);
  });

  it("keys never step while typing a reply in the bar", async () => {
    seed();
    render(<PageArtifact artifact={pageArtifact} />);
    fakeFrameWindow();
    press("]");
    await userEvent.click(screen.getByTestId("page-stepper-reply"));
    const box = screen.getByLabelText("Reply to comment 1");
    await userEvent.type(box, "a [[b] c");
    expect(box).toHaveValue("a [b] c");
    expect(screen.getByTestId("page-stepper-position")).toHaveTextContent("Comment 1 of 3");
  });

  it("Escape in the bar closes the reply box, then the stepper", async () => {
    seed();
    render(<PageArtifact artifact={pageArtifact} />);
    fakeFrameWindow();
    press("]");
    await userEvent.click(screen.getByTestId("page-stepper-reply"));
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByTestId("page-stepper-reply-box")).not.toBeInTheDocument();
    screen.getByTestId("page-stepper-next").focus();
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByTestId("page-comment-stepper")).not.toBeInTheDocument();
  });
});

describe("#858 — Reply and Resolve in the bar", () => {
  it("Reply posts a threaded reply at the comment's spot", async () => {
    seed();
    render(<PageArtifact artifact={pageArtifact} />);
    fakeFrameWindow();
    press("]");
    press("]");
    await userEvent.click(screen.getByTestId("page-stepper-reply"));
    await userEvent.type(screen.getByLabelText("Reply to comment 2"), "agreed, fix it");
    await userEvent.click(screen.getByTestId("page-stepper-reply-send"));
    const post = daemon.requests.find((r) => r.url.endsWith("/api/comments"));
    expect(post?.body).toMatchObject({
      artifactId: pageArtifact.id,
      content: "agreed, fix it",
      parentCommentId: "cmt_2",
      target: { artifactId: pageArtifact.id, htmlAnchor: { quote: "TTL expiry" } },
    });
    expect(screen.queryByTestId("page-stepper-reply-box")).not.toBeInTheDocument();
  });

  it.each([
    { scenario: "success while ended", reconnectFirst: false, fails: false, newerText: "", expected: "" },
    { scenario: "failure while ended", reconnectFirst: false, fails: true, newerText: "", expected: "Original reply" },
    { scenario: "success after explicit reopen", reconnectFirst: true, fails: false, newerText: "", expected: "" },
    { scenario: "success after a newer edit", reconnectFirst: true, fails: false, newerText: "A newer reply", expected: "A newer reply" },
  ])("a pending reply across End handles $scenario without stealing focus", async ({ reconnectFirst, fails, newerText, expected }) => {
    const { reviewEnded, sessionId } = useConnectionStore.getState();
    useConnectionStore.setState({ sessionId: pageArtifact.sessionId, reviewEnded: null });
    const reopen = async () => {
      act(() => useConnectionStore.setState({ reviewEnded: null }));
      expect(screen.queryByTestId("page-stepper-reply-box")).not.toBeInTheDocument();
      await userEvent.click(screen.getByTestId("page-stepper-reply"));
      return screen.getByLabelText("Reply to comment 1");
    };
    try {
      seed();
      render(<PageArtifact artifact={pageArtifact} />);
      fakeFrameWindow();
      press("]");
      daemon.hold();
      daemon.rejectComment = fails;
      await userEvent.click(screen.getByTestId("page-stepper-reply"));
      await userEvent.type(screen.getByLabelText("Reply to comment 1"), "Original reply");
      await userEvent.click(screen.getByTestId("page-stepper-reply-send"));
      expect(daemon.requests.some((r) => r.url.endsWith("/api/comments"))).toBe(true);

      act(() => useConnectionStore.setState({ reviewEnded: { code: "session_ended" } }));
      expect(screen.queryByTestId("page-stepper-reply-box")).not.toBeInTheDocument();
      const editor = reconnectFirst ? await reopen() : null;
      if (editor && newerText) {
        await userEvent.clear(editor);
        await userEvent.type(editor, newerText);
      }
      const focusBeforeResponse = document.activeElement;
      await act(async () => daemon.release());

      expect(document.activeElement).toBe(focusBeforeResponse);
      const currentEditor = editor ?? (await reopen());
      await waitFor(() => {
        expect(currentEditor).toBeInTheDocument();
        expect(currentEditor).toHaveValue(expected);
        // A retryable draft is only sendable once the previous send settled.
        if (expected) expect(screen.getByTestId("page-stepper-reply-send")).toBeEnabled();
      });
      if (editor) expect(editor).toHaveFocus();
    } finally {
      daemon.release();
      act(() => useConnectionStore.setState({ reviewEnded, sessionId }));
    }
  });

  it("Resolve posts mark-resolved; the next ] resumes from where the resolved comment was", async () => {
    seed();
    render(<PageArtifact artifact={pageArtifact} />);
    fakeFrameWindow();
    press("]");
    press("]");
    await userEvent.click(screen.getByTestId("page-stepper-resolve"));
    expect(daemon.requests.some((r) => r.url.endsWith("/api/comments/cmt_2/mark-resolved"))).toBe(true);
    // Resolved under the Open filter: it stays in the bar, out of the order.
    expect(await screen.findByTestId("page-stepper-position")).toHaveTextContent("Not in this filter · 2 comments");
    press("]");
    expect(screen.getByTestId("page-stepper-text")).toHaveTextContent("note cmt_3");
    expect(screen.getByTestId("page-stepper-position")).toHaveTextContent("Comment 2 of 2");
  });

  it("a read-only page steps but offers no Reply or Resolve", () => {
    const retracted = { ...pageArtifact, id: "art_page_ro_858", status: "retracted" as const };
    useArtifactStore.getState().addArtifact(retracted);
    useArtifactStore.setState({ selectedArtifactId: retracted.id });
    useArtifactStore.getState().addComment({ ...human("cmt_9", "Cache invalidation"), target: { artifactId: retracted.id, htmlAnchor: { kind: "element", locator: "h1", quote: "Cache invalidation" } as any } });
    render(<PageArtifact artifact={retracted as any} />);
    press("]");
    expect(stepper()).toBeInTheDocument();
    expect(within(stepper()).queryByTestId("page-stepper-reply")).not.toBeInTheDocument();
    expect(within(stepper()).queryByTestId("page-stepper-resolve")).not.toBeInTheDocument();
  });
});

describe("#858 — discoverability", () => {
  it("the shortcut list and the pointing hint name ] / [", () => {
    expect(PAGE_REVIEW_SHORTCUTS.find((s) => s.keys === "] / [")?.description).toMatch(/stepper/);
    seed();
    render(<PageArtifact artifact={pageArtifact} />);
    expect(screen.getByTestId("page-pointing-hint")).toHaveTextContent("] / [ step through the comments.");
  });
});

describe("#858 review fixes — reply fencing, expanded review, thread, keyboard", () => {
  it("a reply that completes after you stepped on never clears the reply you are typing on the next comment", async () => {
    seed();
    render(<PageArtifact artifact={pageArtifact} />);
    fakeFrameWindow();
    press("]");
    daemon.hold();
    await userEvent.click(screen.getByTestId("page-stepper-reply"));
    await userEvent.type(screen.getByLabelText("Reply to comment 1"), "reply on A");
    await userEvent.click(screen.getByTestId("page-stepper-reply-send"));
    // Still in flight: step to B and start typing there.
    await userEvent.click(screen.getByTestId("page-stepper-next"));
    await userEvent.click(screen.getByTestId("page-stepper-reply"));
    const b = screen.getByLabelText("Reply to comment 2");
    await userEvent.type(b, "draft on B");
    // B can't send while A's send is pending.
    expect(screen.getByTestId("page-stepper-reply-send")).toBeDisabled();
    await act(async () => {
      daemon.release();
      await Promise.resolve();
    });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(screen.getByLabelText("Reply to comment 2")).toHaveValue("draft on B");
    expect(screen.getByTestId("page-stepper-reply-send")).toBeEnabled();
    expect(daemon.requests.filter((r) => r.url.endsWith("/api/comments")).map((r) => r.body.parentCommentId)).toEqual(["cmt_1"]);
  });

  it("an edit made while the same comment's send is pending is kept", async () => {
    seed();
    render(<PageArtifact artifact={pageArtifact} />);
    fakeFrameWindow();
    press("]");
    daemon.hold();
    await userEvent.click(screen.getByTestId("page-stepper-reply"));
    const box = screen.getByLabelText("Reply to comment 1");
    await userEvent.type(box, "first");
    await userEvent.click(screen.getByTestId("page-stepper-reply-send"));
    await userEvent.type(box, " and more");
    await act(async () => {
      daemon.release();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(screen.getByLabelText("Reply to comment 1")).toHaveValue("first and more");
  });

  it("expanded review: the list position and Show on page → ← List use the expanded area's own scroller", async () => {
    seed();
    const pane = scrollingPane();
    pane.scrollTop = 333;
    render(<PageArtifact artifact={pageArtifact} />, { container: pane.appendChild(document.createElement("div")) });
    fakeFrameWindow();
    await userEvent.click(screen.getByTestId("page-expand-toggle"));
    const area = screen.getByTestId("page-review-area");
    let top = 0;
    Object.defineProperty(area, "scrollTop", { get: () => top, set: (v: number) => { top = v; }, configurable: true });
    const frameBox = screen.getByTestId("page-frame-box");
    frameBox.scrollIntoView = () => { top = 0; };
    top = 1500;
    await userEvent.click(rows()[2]!);
    expect(useCommentNavStore.getState().byArtifact[pageArtifact.id]?.listScrollTop).toBe(1500);
    // jsdom has no layout: the frame reads as off screen, so Show on page is offered.
    await userEvent.click(screen.getByTestId("page-stepper-show"));
    expect(top).toBe(0);
    await userEvent.click(screen.getByTestId("page-stepper-list"));
    expect(top).toBe(1500);
    // The pane behind the expanded review was never touched.
    expect(pane.scrollTop).toBe(333);
    pane.remove();
  });

  it("Thread shows the whole comment and every reply, also for a comment whose spot is gone (no Show on page)", async () => {
    useArtifactStore.getState().addComment(human("cmt_1", "Not on this page any more"));
    useArtifactStore.getState().addComment({
      ...human("cmt_2", ""), parentCommentId: "cmt_1", author: "agent", content: "Fixed in the next version.",
      target: { artifactId: pageArtifact.id },
    });
    useArtifactStore.getState().addComment({
      ...human("cmt_3", ""), parentCommentId: "cmt_1", content: "Thanks, checking.",
      target: { artifactId: pageArtifact.id },
    });
    render(<PageArtifact artifact={pageArtifact} />);
    const win = fakeFrameWindow();
    fromFrame(win, { dp: "ready" });
    const pins = win.postMessage.mock.calls.map((c) => c[0]).filter((m: any) => m?.dp === "pins").at(-1) as any;
    fromFrame(win, { dp: "pins-status", found: [false], key: pins.key });
    await userEvent.click(screen.getByTestId("page-queue-filter-all"));
    await userEvent.click(rows()[0]!);
    expect(screen.queryByTestId("page-stepper-show")).not.toBeInTheDocument();
    const toggle = screen.getByTestId("page-stepper-thread-toggle");
    // Open by itself: there are replies to read.
    expect(toggle).toHaveTextContent("Hide thread");
    const replies = within(screen.getByTestId("page-stepper-thread")).getAllByTestId("page-stepper-thread-reply");
    expect(replies.map((r) => r.textContent)).toEqual(["AgentFixed in the next version.", "YouThanks, checking."]);
    expect(screen.getByTestId("page-stepper-text").className).not.toMatch(/line-clamp/);
    // A thread you opened yourself is a layer: Escape closes it, then the bar.
    await userEvent.click(toggle);
    expect(toggle).toHaveTextContent("Thread (2)");
    await userEvent.click(toggle);
    toggle.focus();
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByTestId("page-stepper-thread")).not.toBeInTheDocument();
    expect(stepper()).toBeInTheDocument();
  });

  it("Escape in the reply box closes it and puts focus back on Reply", async () => {
    seed();
    render(<PageArtifact artifact={pageArtifact} />);
    fakeFrameWindow();
    press("]");
    await userEvent.click(screen.getByTestId("page-stepper-reply"));
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByTestId("page-stepper-reply-box")).not.toBeInTheDocument();
    expect(document.activeElement).toBe(screen.getByTestId("page-stepper-reply"));
  });

  it("displays the first live reply without moving focus or re-placing the pin", async () => {
    seed();
    render(<PageArtifact artifact={pageArtifact} />);
    const win = fakeFrameWindow();
    allFound(win, 3);
    await userEvent.click(rows()[0]!);
    await userEvent.click(screen.getByTestId("page-stepper-reply"));
    const draft = screen.getByLabelText("Reply to comment 1");
    expect(draft).toHaveFocus();
    await userEvent.type(draft, "Still reviewing.");
    const next = screen.getByTestId("page-stepper-next");
    next.focus();
    const placements = focusMessages(win).length;

    act(() => {
      useArtifactStore.getState().addComment(human("cmt_4", "", {
        parentCommentId: "cmt_1",
        author: "agent",
        content: "Here is the answer.",
        target: { artifactId: pageArtifact.id },
      }));
    });

    expect(screen.getByTestId("page-stepper-thread-reply")).toHaveTextContent("Here is the answer.");
    expect(draft).toHaveValue("Still reviewing.");
    expect(next).toHaveFocus();
    expect(focusMessages(win)).toHaveLength(placements);
  });

  it("starts each comment at the top of the stepper body", async () => {
    seed();
    const add = useArtifactStore.getState().addComment;
    add(human("cmt_4", "", {
      parentCommentId: "cmt_1",
      author: "agent",
      content: "First answer. ".repeat(200),
      target: { artifactId: pageArtifact.id },
    }));
    add(human("cmt_5", "", {
      parentCommentId: "cmt_2",
      author: "agent",
      content: "Second answer. ".repeat(200),
      target: { artifactId: pageArtifact.id },
    }));
    render(<PageArtifact artifact={pageArtifact} />);
    fakeFrameWindow();
    await userEvent.click(rows()[0]!);
    screen.getByTestId("page-stepper-body").scrollTop = 200;

    await userEvent.click(screen.getByTestId("page-stepper-next"));

    expect(screen.getByTestId("page-stepper-thread-reply")).toHaveTextContent("Second answer.");
    expect(screen.getByTestId("page-stepper-body").scrollTop).toBe(0);
  });

  it("with focus on a review row, ] moves the bar and Escape there closes it", async () => {
    seed();
    render(<PageArtifact artifact={pageArtifact} />);
    fakeFrameWindow();
    rows()[0]!.focus();
    await userEvent.keyboard("]");
    expect(screen.getByTestId("page-stepper-position")).toHaveTextContent("Comment 1 of 3");
    expect(document.activeElement).toBe(rows()[0]);
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByTestId("page-comment-stepper")).not.toBeInTheDocument();
    expect(rows()[0]).toHaveAttribute("aria-current", "true");
  });
});

const rect = (top: number, bottom: number) =>
  ({ top, bottom, left: 0, right: 100, width: 100, height: bottom - top, x: 0, y: top, toJSON() {} }) as DOMRect;

describe("#858 second review — dismissal order, focus, dock height, draft revision", () => {
  it("← List: an entry row outside the restored view isn't focused; the first row on screen is", async () => {
    seed();
    const pane = scrollingPane();
    vi.spyOn(pane, "getBoundingClientRect").mockReturnValue(rect(0, 800));
    render(<PageArtifact artifact={pageArtifact} />, { container: pane.appendChild(document.createElement("div")) });
    fakeFrameWindow();
    await userEvent.click(rows()[0]!);
    vi.spyOn(rows()[0]!, "getBoundingClientRect").mockReturnValue(rect(-300, -200));
    vi.spyOn(rows()[1]!, "getBoundingClientRect").mockReturnValue(rect(100, 200));
    await userEvent.click(screen.getByTestId("page-stepper-list"));
    expect(document.activeElement).toBe(rows()[1]);
    pane.remove();
  });

  it("✕ closes the dock and puts focus on the current comment's row", async () => {
    seed();
    render(<PageArtifact artifact={pageArtifact} />);
    fakeFrameWindow();
    press("]");
    press("]");
    await userEvent.click(screen.getByTestId("page-stepper-close"));
    expect(screen.queryByTestId("page-comment-stepper")).not.toBeInTheDocument();
    expect(document.activeElement).toBe(rows()[1]);
  });

  it("Escape from a review row closes the reply box first (its draft kept), then the dock; focus stays on the row", async () => {
    seed();
    render(<PageArtifact artifact={pageArtifact} />);
    fakeFrameWindow();
    press("]");
    await userEvent.click(screen.getByTestId("page-stepper-reply"));
    await userEvent.type(screen.getByLabelText("Reply to comment 1"), "half a reply");
    rows()[0]!.focus();
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByTestId("page-stepper-reply-box")).not.toBeInTheDocument();
    expect(stepper()).toBeInTheDocument();
    expect(document.activeElement).toBe(rows()[0]);
    await userEvent.click(screen.getByTestId("page-stepper-reply"));
    expect(screen.getByLabelText("Reply to comment 1")).toHaveValue("half a reply");
    rows()[0]!.focus();
    await userEvent.keyboard("{Escape}");
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByTestId("page-comment-stepper")).not.toBeInTheDocument();
    expect(document.activeElement).toBe(rows()[0]);
  });

  it("Escape forwarded from the page follows the same order: thread, then dock", async () => {
    seed();
    render(<PageArtifact artifact={pageArtifact} />);
    const win = fakeFrameWindow();
    press("]");
    await userEvent.click(screen.getByTestId("page-stepper-thread-toggle"));
    fromFrame(win, { dp: "key", key: "escape" });
    expect(screen.queryByTestId("page-stepper-thread")).not.toBeInTheDocument();
    expect(stepper()).toBeInTheDocument();
    fromFrame(win, { dp: "key", key: "escape" });
    expect(screen.queryByTestId("page-comment-stepper")).not.toBeInTheDocument();
  });

  it("a long root comment scrolls inside the dock body; the dock is capped and its controls sit outside the body", async () => {
    useArtifactStore.getState().addComment({ ...human("cmt_1", "Cache invalidation"), content: "Long comment. ".repeat(400) });
    render(<PageArtifact artifact={pageArtifact} />);
    fakeFrameWindow();
    press("]");
    await userEvent.click(screen.getByTestId("page-stepper-thread-toggle"));
    const dock = stepper();
    expect(dock.style.maxHeight).toMatch(/px$|vh$/);
    expect(dock.className).toMatch(/flex-col/);
    const body = screen.getByTestId("page-stepper-body");
    expect(body.className).toMatch(/overflow-y-auto/);
    expect(body.className).toMatch(/min-h-0/);
    expect(body).toContainElement(screen.getByTestId("page-stepper-text"));
    for (const control of ["page-stepper-close", "page-stepper-next", "page-stepper-thread-toggle", "page-stepper-reply"]) {
      expect(body).not.toContainElement(screen.getByTestId(control));
    }
  });

  it("a send's completion keeps text you changed away and back to the same words", async () => {
    seed();
    render(<PageArtifact artifact={pageArtifact} />);
    fakeFrameWindow();
    press("]");
    daemon.hold();
    await userEvent.click(screen.getByTestId("page-stepper-reply"));
    const box = screen.getByLabelText("Reply to comment 1");
    await userEvent.type(box, "same words");
    await userEvent.click(screen.getByTestId("page-stepper-reply-send"));
    await userEvent.type(box, "!{Backspace}");
    expect(box).toHaveValue("same words");
    await act(async () => {
      daemon.release();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(screen.getByLabelText("Reply to comment 1")).toHaveValue("same words");
  });

  it("a send's completion keeps an identical new draft typed after leaving and coming back to the comment", async () => {
    seed();
    render(<PageArtifact artifact={pageArtifact} />);
    fakeFrameWindow();
    press("]");
    daemon.hold();
    await userEvent.click(screen.getByTestId("page-stepper-reply"));
    await userEvent.type(screen.getByLabelText("Reply to comment 1"), "same words");
    await userEvent.click(screen.getByTestId("page-stepper-reply-send"));
    await userEvent.click(screen.getByTestId("page-stepper-next"));
    await userEvent.click(screen.getByTestId("page-stepper-prev"));
    await userEvent.click(screen.getByTestId("page-stepper-reply"));
    await userEvent.type(screen.getByLabelText("Reply to comment 1"), "same words");
    await act(async () => {
      daemon.release();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(screen.getByLabelText("Reply to comment 1")).toHaveValue("same words");
    expect(screen.getByTestId("page-stepper-reply-box")).toBeInTheDocument();
  });
});

describe("#858 third review — focus fallback and the reply box cap", () => {
  it("closing from the dock with every list control below the view focuses the page frame", async () => {
    seed();
    const pane = scrollingPane();
    render(<PageArtifact artifact={pageArtifact} />, { container: pane.appendChild(document.createElement("div")) });
    fakeFrameWindow();
    press("]");
    const iframe = document.querySelector("iframe")!;
    const spy = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      if (this === pane) return rect(0, 800);
      if (this === iframe) return rect(100, 600);
      return rect(900, 1000); // rows, filters, toolbar: all below the view
    });
    try {
      await userEvent.click(screen.getByTestId("page-stepper-close"));
      expect(screen.queryByTestId("page-comment-stepper")).not.toBeInTheDocument();
      expect(document.activeElement).toBe(iframe);
    } finally {
      spy.mockRestore();
      pane.remove();
    }
  });

  it("the reply box can't grow past a third of the dock's cap", async () => {
    seed();
    render(<PageArtifact artifact={pageArtifact} />);
    fakeFrameWindow();
    press("]");
    await userEvent.click(screen.getByTestId("page-stepper-reply"));
    const box = screen.getByLabelText("Reply to comment 1");
    expect(box.style.maxHeight).toMatch(/px$|vh$/);
    expect(box.className).toMatch(/overflow-y-auto/);
  });
});
