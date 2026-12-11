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

let width = 1800;
let observers: ResizeObserverCallback[] = [];
beforeEach(() => {
  useArtifactStore.getState().reset();
  useArtifactStore.getState().addArtifact(pageArtifact);
  useArtifactStore.setState({ selectedArtifactId: pageArtifact.id });
  useCommentNavStore.setState({ byArtifact: {} });
  width = 1800;
  observers = [];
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
    return real.call(this);
  });
});
afterEach(() => {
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
function fromFrame(win: unknown, data: unknown) {
  act(() => {
    window.dispatchEvent(new MessageEvent("message", { data, source: win as MessageEventSource }));
  });
}
function pinsKeyOf(win: { postMessage: ReturnType<typeof vi.fn> }) {
  fromFrame(win, { dp: "ready" });
  return (win.postMessage.mock.calls.map((c) => c[0]).filter((m: any) => m?.dp === "pins").at(-1) as any).key as string;
}
const markers = () => screen.queryAllByTestId("page-margin-marker");
const marker = (id: string) => markers().find((m) => m.getAttribute("data-comment-id") === id)!;
const press = (key: string) => act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })); });

function seed() {
  useArtifactStore.getState().addComment(human("cmt_1", "Cache invalidation"));
  useArtifactStore.getState().addComment(human("cmt_2", "TTL expiry"));
  useArtifactStore.getState().addComment(human("cmt_3", "Write-through"));
}
function renderWithPositions(tops: (number | null)[]) {
  render(<PageArtifact artifact={pageArtifact} />);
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
