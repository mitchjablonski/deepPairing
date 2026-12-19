/**
 * #858 stage 2 — the margin rail: markers level with their anchors, the
 * footer for comments with no spot, and the ONE current comment shared with
 * the list, `]` / `[` and the stepper.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Comment } from "@deeppairing/shared";
import { pageArtifact } from "@deeppairing/shared/__fixtures__/artifacts";
import { PageArtifact } from "../artifacts/PageArtifact";
import { useArtifactStore } from "../../stores/artifact";
import { useCommentNavStore } from "../../stores/commentNav";
import { useConnectionStore } from "../../stores/connection";

let width = 1800;
let observers: ResizeObserverCallback[] = [];
let offscreenMarkerId: string | null;
let priorReview: Pick<ReturnType<typeof useConnectionStore.getState>, "sessionId" | "reviewEnded">;
beforeEach(() => {
  useArtifactStore.getState().reset();
  useArtifactStore.getState().addArtifact(pageArtifact);
  useArtifactStore.setState({ selectedArtifactId: pageArtifact.id });
  useCommentNavStore.setState({ byArtifact: {}, replyingIn: null });
  width = 1800;
  observers = [];
  offscreenMarkerId = null;
  const { sessionId, reviewEnded } = useConnectionStore.getState();
  priorReview = { sessionId, reviewEnded };
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200 })));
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
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(cb: ResizeObserverCallback) { observers.push(cb); }
      observe() {}
      disconnect() {}
      unobserve() {}
    } as any,
  );
  const real = Element.prototype.getBoundingClientRect;
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    if (this.hasAttribute("data-review-layout")) return { top: 0, bottom: 800, left: 0, right: width, width, height: 800, x: 0, y: 0, toJSON() {} } as DOMRect;
    if (this.tagName === "IFRAME") return { top: 40, bottom: 640, left: 0, right: 900, width: 900, height: 600, x: 0, y: 40, toJSON() {} } as DOMRect;
    if ((this as HTMLElement).dataset?.testid === "page-comment-stepper") return { top: 700, bottom: 768, left: 0, right: 900, width: 900, height: 68, x: 0, y: 700, toJSON() {} } as DOMRect;
    if ((this as HTMLElement).dataset?.testid === "page-margin-rail") return { top: 0, bottom: 700, left: 920, right: 1128, width: 208, height: 700, x: 920, y: 0, toJSON() {} } as DOMRect;
    if (offscreenMarkerId && this.closest(`[data-comment-id="${offscreenMarkerId}"][data-testid="page-margin-marker"]`)) {
      return { top: -200, bottom: -160, left: 920, right: 1128, width: 208, height: 40, x: 920, y: -200, toJSON() {} } as DOMRect;
    }
    return real.call(this);
  });
});
afterEach(() => {
  useConnectionStore.setState(priorReview);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const human = (id: string, quote: string, content = `note ${id}`): Comment => ({
  id,
  sessionId: "sess_1",
  target: { artifactId: pageArtifact.id, htmlAnchor: { kind: "element", locator: "h1", quote } as any },
  parentCommentId: null,
  author: "human",
  content,
  acknowledged: false,
  createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, Number(id.replace(/\D/g, "")) || 0)).toISOString(),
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
  act(() => {
    window.dispatchEvent(new MessageEvent("message", { data: named(data), source: win as MessageEventSource }));
  });
}
function pinsKeyOf(win: { postMessage: ReturnType<typeof vi.fn> }) {
  fromFrame(win, { dp: "ready" });
  return (win.postMessage.mock.calls.map((c) => c[0]).filter((m: any) => m?.dp === "pins").at(-1) as any).key as string;
}
const markers = () => screen.queryAllByTestId("page-margin-marker");
const marker = (id: string) => markers().find((m) => m.getAttribute("data-comment-id") === id)!;
const row = (id: string) => screen.getAllByTestId("page-annotation").find((r) => r.getAttribute("data-comment-id") === id)!;
const press = (key: string) => act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })); });

function seed() {
  useArtifactStore.getState().addComment(human("cmt_1", "Cache invalidation"));
  useArtifactStore.getState().addComment(human("cmt_2", "TTL expiry"));
  useArtifactStore.getState().addComment(human("cmt_3", "Write-through"));
}
function renderWithPositions(tops: (number | null)[], artifact = pageArtifact) {
  render(<PageArtifact artifact={artifact} />);
  act(() => observers.forEach((cb) => cb([], {} as ResizeObserver)));
  const win = fakeFrameWindow();
  const key = pinsKeyOf(win);
  fromFrame(win, { dp: "pins-status", found: tops.map((t) => t !== null), key });
  fromFrame(win, { dp: "pin-positions", tops, heights: tops.map((t) => (t === null ? null : 24)), vh: 600, key });
  return win;
}

describe("#858 stage 2 — the margin rail", () => {
  it("shows beside the frame when the panel is wide, one marker per comment, level with its anchor", () => {
    seed();
    renderWithPositions([60, 300, 480]);
    expect(screen.getByTestId("page-review-grid")).toHaveAttribute("data-margin-rail", "on");
    expect(markers()).toHaveLength(3);
    // Each marker's top is its anchor's top in the frame (the band starts level with the iframe).
    expect(marker("cmt_2").style.top).toBe("300px");
    expect(marker("cmt_3").style.top).toBe("480px");
  });

  it("no rail below the width threshold: the stepper only", () => {
    seed();
    width = 900;
    renderWithPositions([60, 300, 480]);
    expect(screen.getByTestId("page-review-grid")).toHaveAttribute("data-margin-rail", "off");
    expect(screen.queryByTestId("page-margin-rail")).not.toBeInTheDocument();
    press("]");
    expect(screen.getByTestId("page-comment-stepper")).toBeInTheDocument();
  });

  it("comments whose spot isn't on the page go in the footer group; anchors scrolled away become ↑ / ↓ jumps", async () => {
    seed();
    const win = renderWithPositions([-400, 200, null]);
    const footer = screen.getByTestId("page-margin-missing");
    expect(footer).toHaveTextContent("Not on this version (1)");
    expect(within(footer).getAllByTestId("page-margin-marker").map((m) => m.getAttribute("data-comment-id"))).toEqual(["cmt_3"]);
    const above = screen.getByTestId("page-margin-above");
    expect(above).toHaveTextContent("↑ 1 above");
    const sent = win.postMessage.mock.calls.length;
    await userEvent.click(above);
    // Off screen in the frame: picking it scrolls the frame to it.
    expect(win.postMessage.mock.calls.slice(sent).map((c) => c[0])).toContainEqual({ dp: "focus", index: 0, at: expect.any(Number) });
    expect(useCommentNavStore.getState().byArtifact[pageArtifact.id]?.activeId).toBe("cmt_1");
  });

  it("picking a marker whose anchor is in view highlights it and its list row without scrolling the frame", async () => {
    seed();
    const win = renderWithPositions([60, 300, 480]);
    const sent = win.postMessage.mock.calls.length;
    await userEvent.click(within(marker("cmt_2")).getByRole("button", { name: /Comment 2/ }));
    expect(marker("cmt_2")).toHaveAttribute("data-active", "true");
    const row = screen.getAllByTestId("page-annotation").find((r) => r.getAttribute("data-comment-id") === "cmt_2")!;
    expect(row).toHaveAttribute("aria-current", "true");
    expect(win.postMessage.mock.calls.slice(sent).filter((c) => (c[0] as any)?.dp === "focus")).toHaveLength(0);
    // The active marker opens the stepper on it.
    await userEvent.click(screen.getByTestId("page-margin-open"));
    expect(screen.getByTestId("page-stepper-position")).toHaveTextContent("Comment 2 of 3");
  });

  it("] / [ move the rail's highlight; a marker picked while the stepper is open moves the stepper", async () => {
    seed();
    renderWithPositions([60, 300, 480]);
    press("]");
    expect(marker("cmt_1")).toHaveAttribute("data-active", "true");
    press("]");
    expect(marker("cmt_2")).toHaveAttribute("data-active", "true");
    expect(marker("cmt_1")).not.toHaveAttribute("data-active");
    await userEvent.click(within(marker("cmt_3")).getByRole("button", { name: /Comment 3/ }));
    expect(screen.getByTestId("page-stepper-position")).toHaveTextContent("Comment 3 of 3");
  });

  it("ignores a positions report for an older pin list", () => {
    seed();
    render(<PageArtifact artifact={pageArtifact} />);
    act(() => observers.forEach((cb) => cb([], {} as ResizeObserver)));
    const win = fakeFrameWindow();
    pinsKeyOf(win);
    fromFrame(win, { dp: "pin-positions", tops: [1, 2, 3], heights: [1, 1, 1], vh: 600, key: "stale" });
    expect(markers()).toHaveLength(0);
  });
});

describe("#858 stage 2 — Show on page follows the current pin itself", () => {
  it("offered when the frame is on screen but the current comment's pin isn't (a pin near the top of a half-hidden frame)", () => {
    seed();
    width = 900;
    const win = renderWithPositions([100, 300, 480]);
    press("]");
    expect(screen.queryByTestId("page-stepper-show")).not.toBeInTheDocument();
    const key = (win.postMessage.mock.calls.map((c) => c[0]).filter((m: any) => m?.dp === "pins").at(-1) as any).key;
    // The frame sits at 40..640 in the window; the pin is 300px above its top.
    fromFrame(win, { dp: "pin-positions", tops: [-300, 300, 480], heights: [24, 24, 24], vh: 600, key });
    expect(screen.getByTestId("page-stepper-show")).toBeInTheDocument();
    fromFrame(win, { dp: "pin-positions", tops: [120, 300, 480], heights: [24, 24, 24], vh: 600, key });
    expect(screen.queryByTestId("page-stepper-show")).not.toBeInTheDocument();
  });
});

describe("#858 — the list clamps long comments to three lines", () => {
  it("the row's text is a line-clamp box, not overridden by display:block", () => {
    useArtifactStore.getState().addComment(human("cmt_1", "Cache invalidation", "Long. ".repeat(300)));
    width = 1000;
    render(<PageArtifact artifact={pageArtifact} />);
    const text = screen.getByTestId("page-annotation-text");
    expect(text.className).toMatch(/\bline-clamp-3\b/);
    expect(text.className).not.toMatch(/(^|\s)block(\s|$)/);
  });
});

describe("#870 review — crowded anchors, frame-true edges, continuity, one place to reply", () => {
  const nine = () => {
    for (let i = 1; i <= 9; i++) useArtifactStore.getState().addComment(human(`cmt_${i}`, `Spot ${i}`));
  };
  const boxOf = (el: HTMLElement) => {
    const top = parseFloat(el.style.top);
    return { top, bottom: top + parseFloat(el.style.height) };
  };

  it("9 comments clustered in the frame never overlap: the current one keeps its place, the rest group into an accessible +n more", async () => {
    nine();
    // 9 collapsed markers need 9×40 + 8×6 = 408px; the frame is 364px tall.
    vi.spyOn(HTMLIFrameElement.prototype, "clientHeight", "get").mockReturnValue(364);
    const win = renderWithPositions([10, 20, 30, 40, 50, 60, 70, 80, 350]);
    press("]");
    press("]");
    press("]");
    press("]");
    press("]"); // cmt_5 current
    const key = (win.postMessage.mock.calls.map((c) => c[0]).filter((m: any) => m?.dp === "pins").at(-1) as any).key;
    fromFrame(win, { dp: "pin-positions", tops: [10, 20, 30, 40, 50, 60, 70, 80, 350], heights: Array(9).fill(12), vh: 364, key });
    const boxes = [...markers(), ...screen.queryAllByTestId("page-margin-more")]
      .map((m) => boxOf(m))
      .sort((a, b) => a.top - b.top);
    for (let i = 1; i < boxes.length; i++) expect(boxes[i]!.top).toBeGreaterThanOrEqual(boxes[i - 1]!.bottom);
    for (const b of boxes) {
      expect(b.top).toBeGreaterThanOrEqual(0);
      expect(b.bottom).toBeLessThanOrEqual(364);
    }
    expect(marker("cmt_5")).toHaveAttribute("data-active", "true");
    const more = screen.getByTestId("page-margin-more");
    const shown = markers().length;
    expect(more).toHaveTextContent(`+${9 - shown} more`);
    expect(more).toHaveAccessibleName(/more comments here: open comment \d+ in the comment bar/);
    await userEvent.click(more);
    expect(screen.getByTestId("page-comment-stepper")).toBeInTheDocument();
  });

  it("an anchor at the frame's very top edge is in view (not ↑ above), and markers clear the ↑ / ↓ buttons", () => {
    seed();
    renderWithPositions([4, -300, 900]);
    expect(marker("cmt_1")).toBeTruthy();
    expect(screen.getByTestId("page-margin-above")).toHaveTextContent("↑ 1 above");
    expect(screen.getByTestId("page-margin-below")).toHaveTextContent("↓ 1 below");
    // Pushed clear of the ↑ button's band.
    expect(parseFloat(marker("cmt_1").style.top)).toBeGreaterThanOrEqual(28);
  });

  it("the rail draws at once when it mounts after the last report (narrow → wide, same height)", () => {
    seed();
    width = 900;
    renderWithPositions([60, 300, 480]);
    expect(screen.queryByTestId("page-margin-rail")).not.toBeInTheDocument();
    width = 1800;
    act(() => observers.forEach((cb) => cb([], {} as ResizeObserver)));
    expect(screen.getByTestId("page-margin-rail")).toBeInTheDocument();
    expect(markers()).toHaveLength(3);
    expect(marker("cmt_2").style.top).toBe("300px");
  });

  it("Open filter: picking an addressed marker switches the list to its bucket (like a pin click); All stays All", async () => {
    useArtifactStore.getState().addComment(human("cmt_1", "Cache invalidation"));
    useArtifactStore.getState().addComment({ ...human("cmt_2", "TTL expiry"), humanResolvedAt: "2026-02-01T00:00:00.000Z" } as Comment);
    renderWithPositions([60, 300]);
    expect(screen.getByTestId("page-queue-filter-open")).toHaveAttribute("aria-pressed", "true");
    await userEvent.click(within(marker("cmt_2")).getByRole("button", { name: /Comment 2/ }));
    expect(screen.getByTestId("page-queue-filter-addressed")).toHaveAttribute("aria-pressed", "true");
    const row = screen.getAllByTestId("page-annotation").find((r) => r.getAttribute("data-comment-id") === "cmt_2")!;
    expect(row).toHaveAttribute("aria-current", "true");
    await userEvent.click(screen.getByTestId("page-queue-filter-all"));
    await userEvent.click(within(marker("cmt_1")).getByRole("button", { name: /Comment 1/ }));
    expect(screen.getByTestId("page-queue-filter-all")).toHaveAttribute("aria-pressed", "true");
  });

  it("the rail navigates only: Reply / Resolve opens the bar and the marker turns compact (no second reply surface)", async () => {
    seed();
    renderWithPositions([60, 300, 480]);
    await userEvent.click(within(marker("cmt_2")).getByRole("button", { name: /Comment 2/ }));
    expect(marker("cmt_2").style.height).toBe("104px");
    await userEvent.click(screen.getByTestId("page-margin-open"));
    expect(screen.getByTestId("page-comment-stepper")).toBeInTheDocument();
    expect(marker("cmt_2")).toHaveAttribute("data-active", "true");
    expect(marker("cmt_2").style.height).toBe("40px");
    expect(screen.queryByTestId("page-margin-open")).not.toBeInTheDocument();
    expect(within(screen.getByTestId("page-margin-rail")).queryByRole("textbox")).not.toBeInTheDocument();
  });

  it("the comment bar's reply box tells the store it's open, and closing it clears that", async () => {
    seed();
    renderWithPositions([60, 300, 480]);
    press("]");
    await userEvent.click(within(screen.getByTestId("page-comment-stepper")).getByRole("button", { name: /^Reply/ }));
    expect(useCommentNavStore.getState().replyingIn).toBe(pageArtifact.id);
    await userEvent.keyboard("{Escape}");
    expect(useCommentNavStore.getState().replyingIn).toBeNull();
  });
});

describe("#870 round 3 — focus, mixed groups, nearest edge, read-only", () => {
  it("Reply / Resolve from the keyboard hands focus to the bar and back to the rail on close", async () => {
    seed();
    renderWithPositions([60, 300, 480]);
    await userEvent.click(within(marker("cmt_2")).getByRole("button", { name: /Comment 2/ }));
    const open = screen.getByTestId("page-margin-open");
    open.focus();
    await userEvent.keyboard("{Enter}");
    expect(screen.getByTestId("page-comment-stepper")).toBeInTheDocument();
    expect(screen.queryByTestId("page-margin-open")).not.toBeInTheDocument();
    expect(document.activeElement).toBe(screen.getByTestId("page-stepper-reply"));
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByTestId("page-comment-stepper")).not.toBeInTheDocument();
    expect(document.activeElement).toBe(screen.getByTestId("page-margin-open"));
    expect(screen.getByTestId("page-margin-open").closest('[data-testid="page-margin-marker"]')).toHaveAttribute("data-comment-id", "cmt_2");
  });

  it("a keyboard-opened overflow group gets focus back when the bar is closed", async () => {
    for (let i = 1; i <= 9; i++) useArtifactStore.getState().addComment(human(`cmt_${i}`, `Spot ${i}`));
    vi.spyOn(HTMLIFrameElement.prototype, "clientHeight", "get").mockReturnValue(364);
    renderWithPositions([10, 20, 30, 40, 50, 60, 70, 80, 90]);

    screen.getByTestId("page-margin-more").focus();
    await userEvent.keyboard("{Enter}");
    expect(screen.getByTestId("page-stepper-reply")).toHaveFocus();
    screen.getByTestId("page-stepper-close").focus();
    await userEvent.keyboard("{Enter}");

    expect(screen.queryByTestId("page-comment-stepper")).not.toBeInTheDocument();
    expect(screen.getByTestId("page-margin-more")).toHaveFocus();
  });

  it("stepping before Escape returns focus to the marker that opened the bar", async () => {
    seed();
    renderWithPositions([60, 300, 480]);
    const opener = within(marker("cmt_2")).getByRole("button", { name: /Comment 2/ });
    await userEvent.click(opener);
    screen.getByTestId("page-margin-open").focus();
    await userEvent.keyboard("{Enter}");
    screen.getByTestId("page-stepper-next").focus();
    await userEvent.keyboard("{Enter}");
    expect(screen.getByTestId("page-stepper-position")).toHaveTextContent("Comment 3 of 3");

    await userEvent.keyboard("{Escape}");

    expect(screen.queryByTestId("page-comment-stepper")).not.toBeInTheDocument();
    expect(opener).toHaveFocus();
    expect(marker("cmt_3")).toHaveAttribute("data-active", "true");
  });

  it("an offscreen marker opener falls back to its visible queue row", async () => {
    seed();
    renderWithPositions([60, 300, 480]);
    await userEvent.click(within(marker("cmt_2")).getByRole("button", { name: /Comment 2/ }));
    screen.getByTestId("page-margin-open").focus();
    await userEvent.keyboard("{Enter}");
    expect(screen.getByTestId("page-stepper-reply")).toHaveFocus();

    offscreenMarkerId = "cmt_2";
    await userEvent.keyboard("{Escape}");

    expect(screen.queryByTestId("page-comment-stepper")).not.toBeInTheDocument();
    expect(row("cmt_2")).toHaveFocus();
  });

  it.each(["draft composer", "re-anchor picker"] as const)(
    "a keyboard open suppressed by the %s does not steal focus from a later queue open",
    async (surface) => {
      seed();
      const win = renderWithPositions([null, 300, 480]);
      if (surface === "draft composer") {
        const iframe = document.querySelector("iframe")!;
        Object.defineProperty(document, "activeElement", { get: () => iframe, configurable: true });
        try {
          fromFrame(win, { dp: "anchor", anchor: { kind: "text", locator: "p", quote: "Up to 60s" } });
        } finally {
          Reflect.deleteProperty(document, "activeElement");
        }
        expect(screen.getByTestId("page-anchor-composer")).toBeInTheDocument();
      } else {
        await userEvent.click(screen.getByTestId("page-queue-filter-all"));
        await userEvent.click(screen.getByTestId("page-annotation-reanchor"));
        expect(screen.getByTestId("page-reanchor-bar")).toBeInTheDocument();
      }

      await userEvent.click(within(marker("cmt_2")).getByRole("button", { name: /Comment 2/ }));
      screen.getByTestId("page-margin-open").focus();
      await userEvent.keyboard("{Enter}");
      expect(screen.queryByTestId("page-comment-stepper")).not.toBeInTheDocument();

      if (surface === "re-anchor picker") {
        await userEvent.click(screen.getByTestId("page-reanchor-cancel"));
        expect(screen.queryByTestId("page-comment-stepper")).not.toBeInTheDocument();
      }
      const destination = row("cmt_3");
      await userEvent.click(destination);
      expect(screen.getByTestId("page-stepper-text")).toHaveTextContent("note cmt_3");
      expect(destination).toHaveFocus();
    },
  );

  it("a mouse click opens the bar without moving focus into it", async () => {
    seed();
    renderWithPositions([60, 300, 480]);
    await userEvent.click(within(marker("cmt_2")).getByRole("button", { name: /Comment 2/ }));
    await userEvent.click(screen.getByTestId("page-margin-open"));
    expect(screen.getByTestId("page-comment-stepper")).toBeInTheDocument();
    expect(document.activeElement).not.toBe(screen.getByTestId("page-stepper-reply"));
  });

  it("a rail pick reveals its row in the side-rail list (a long queue)", async () => {
    seed();
    const spy = vi.fn();
    Element.prototype.scrollIntoView = spy;
    renderWithPositions([60, 300, 480]);
    spy.mockClear();
    await userEvent.click(within(marker("cmt_3")).getByRole("button", { name: /Comment 3/ }));
    const row = screen.getAllByTestId("page-annotation").find((r) => r.getAttribute("data-comment-id") === "cmt_3")!;
    expect(spy.mock.contexts).toContain(row);
  });

  it("+n more over a mixed Open / Addressed cluster shows All, so every counted comment can be stepped to", async () => {
    for (let i = 1; i <= 9; i++) {
      const c = human(`cmt_${i}`, `Spot ${i}`);
      useArtifactStore.getState().addComment(i % 2 === 0 ? ({ ...c, humanResolvedAt: "2026-02-01T00:00:00.000Z" } as Comment) : c);
    }
    vi.spyOn(HTMLIFrameElement.prototype, "clientHeight", "get").mockReturnValue(364);
    renderWithPositions([10, 20, 30, 40, 50, 60, 70, 80, 90]);
    expect(screen.getByTestId("page-queue-filter-open")).toHaveAttribute("aria-pressed", "true");
    const more = screen.getByTestId("page-margin-more");
    const n = Number(/\+(\d+)/.exec(more.textContent ?? "")![1]);
    const counted = [...Array(9).keys()].map((i) => `cmt_${i + 1}`).filter((id) => !markers().some((m) => m.getAttribute("data-comment-id") === id));
    expect(counted).toHaveLength(n);
    await userEvent.click(more);
    expect(screen.getByTestId("page-queue-filter-all")).toHaveAttribute("aria-pressed", "true");
    const order = useCommentNavStore.getState().byArtifact[pageArtifact.id]!.order;
    for (const id of counted) expect(order).toContain(id);
  });

  it("+n more over one bucket keeps (or switches to) that bucket", async () => {
    for (let i = 1; i <= 9; i++) useArtifactStore.getState().addComment(human(`cmt_${i}`, `Spot ${i}`));
    vi.spyOn(HTMLIFrameElement.prototype, "clientHeight", "get").mockReturnValue(364);
    renderWithPositions([10, 20, 30, 40, 50, 60, 70, 80, 90]);
    await userEvent.click(screen.getByTestId("page-margin-more"));
    expect(screen.getByTestId("page-queue-filter-open")).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("page-comment-stepper")).toBeInTheDocument();
  });

  it("↑ / ↓ go to the nearest anchor past the edge, not the first written (reverse chronology)", async () => {
    seed();
    // Written order cmt_1, cmt_2, cmt_3; on the page cmt_1 is farthest above,
    // cmt_3 farthest below… and reversed: cmt_1 nearest.
    const win = renderWithPositions([-50, -900, 1400]);
    const key = (win.postMessage.mock.calls.map((c) => c[0]).filter((m: any) => m?.dp === "pins").at(-1) as any).key;
    await userEvent.click(screen.getByTestId("page-margin-above"));
    expect(useCommentNavStore.getState().byArtifact[pageArtifact.id]?.activeId).toBe("cmt_1");
    fromFrame(win, { dp: "pin-positions", tops: [-900, -50, 700], heights: [24, 24, 24], vh: 600, key });
    await userEvent.click(screen.getByTestId("page-margin-above"));
    expect(useCommentNavStore.getState().byArtifact[pageArtifact.id]?.activeId).toBe("cmt_2");
    fromFrame(win, { dp: "pin-positions", tops: [1400, 700, 100], heights: [24, 24, 24], vh: 600, key });
    await userEvent.click(screen.getByTestId("page-margin-below"));
    expect(useCommentNavStore.getState().byArtifact[pageArtifact.id]?.activeId).toBe("cmt_2");
  });

  it("an ended live review leaves a draft page's threads readable and removes write controls", async () => {
    seed();
    useArtifactStore.getState().addComment({
      ...human("cmt_4", "TTL expiry", "Existing reply in the thread"),
      parentCommentId: "cmt_2",
    });
    useConnectionStore.setState({ sessionId: pageArtifact.sessionId, reviewEnded: null });
    renderWithPositions([60, 300, 480]);
    await userEvent.click(within(marker("cmt_2")).getByRole("button", { name: /Comment 2/ }));
    expect(screen.getByTestId("page-margin-open")).toHaveTextContent("Reply / Resolve");
    expect(screen.getAllByTestId("page-annotation-resolve").length).toBeGreaterThan(0);

    act(() => useConnectionStore.setState({ reviewEnded: { code: "session_ended" } }));

    const open = screen.getByRole("button", { name: "View the thread of comment 2 in the comment bar" });
    expect(open).toHaveTextContent("View thread");
    expect(within(screen.getByTestId("page-margin-rail")).queryByRole("button", { name: /^(Reply|Resolve|Reopen)/ })).not.toBeInTheDocument();
    expect(within(screen.getByTestId("page-annotations")).queryByRole("button", { name: /^(Reply|Resolve|Reopen)/ })).not.toBeInTheDocument();
    open.focus();
    await userEvent.keyboard("{Enter}");
    const bar = within(screen.getByTestId("page-comment-stepper"));
    expect(bar.queryByRole("button", { name: /^(Reply|Resolve|Reopen)/ })).not.toBeInTheDocument();
    expect(bar.getByTestId("page-stepper-thread-toggle")).toHaveFocus();
    expect(bar.getByTestId("page-stepper-thread")).toHaveTextContent("Existing reply in the thread");
    expect(bar.queryByRole("textbox")).not.toBeInTheDocument();
  });

  it.each(["reply editor", "queue filter"])("End closes a composing reply with focus on the %s", async (focused) => {
    seed();
    useConnectionStore.setState({ sessionId: pageArtifact.sessionId, reviewEnded: null });
    renderWithPositions([60, 300, 480]);
    await userEvent.click(within(marker("cmt_2")).getByRole("button", { name: /Comment 2/ }));
    screen.getByTestId("page-margin-open").focus();
    await userEvent.keyboard("{Enter}");
    const bar = within(screen.getByTestId("page-comment-stepper"));
    await userEvent.click(bar.getByRole("button", { name: "Reply" }));
    const editor = bar.getByRole("textbox", { name: "Reply to comment 2" });
    expect(editor).toHaveFocus();
    await userEvent.type(editor, "An unsent response");
    const filter = screen.getByTestId("page-queue-filter-all");
    if (focused === "queue filter") filter.focus();

    act(() => useConnectionStore.setState({ reviewEnded: { code: "session_ended" } }));

    expect(editor).not.toBeInTheDocument();
    expect(focused === "queue filter" ? filter : bar.getByRole("button", { name: "Thread" })).toHaveFocus();
    await userEvent.keyboard("{Escape}");

    expect(screen.queryByTestId("page-comment-stepper")).not.toBeInTheDocument();
    expect(focused === "queue filter"
      ? filter
      : screen.getByRole("button", { name: "View the thread of comment 2 in the comment bar" })).toHaveFocus();
  });

  it.each(["Reply", "Resolve"])("End moves focus from a removed %s button to Thread", async (label) => {
    seed();
    useConnectionStore.setState({ sessionId: pageArtifact.sessionId, reviewEnded: null });
    renderWithPositions([60, 300, 480]);
    await userEvent.click(within(marker("cmt_2")).getByRole("button", { name: /Comment 2/ }));
    await userEvent.click(screen.getByTestId("page-margin-open"));
    const bar = within(screen.getByTestId("page-comment-stepper"));
    const action = bar.getByRole("button", { name: label });
    action.focus();
    expect(action).toHaveFocus();

    act(() => useConnectionStore.setState({ reviewEnded: { code: "session_ended" } }));

    expect(action).not.toBeInTheDocument();
    expect(bar.getByRole("button", { name: "Thread" })).toHaveFocus();
  });

  it("read-only: the marker offers a neutral View thread, which opens the bar", async () => {
    seed();
    const closed = { ...pageArtifact, status: "rejected" } as typeof pageArtifact;
    useArtifactStore.getState().addArtifact(closed);
    renderWithPositions([60, 300, 480], closed);
    await userEvent.click(within(marker("cmt_2")).getByRole("button", { name: /Comment 2/ }));
    const open = screen.getByTestId("page-margin-open");
    expect(open).toHaveTextContent("View thread");
    expect(open).not.toHaveTextContent(/Reply|Resolve/);
    expect(open).toHaveAccessibleName("View the thread of comment 2 in the comment bar");
    await userEvent.click(open);
    expect(screen.getByTestId("page-comment-stepper")).toBeInTheDocument();
  });
});
