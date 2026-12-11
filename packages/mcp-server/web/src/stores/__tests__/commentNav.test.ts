import { beforeEach, describe, expect, it } from "vitest";
import { EMPTY_COMMENT_NAV, activeIndex, frameFocusFraction, stepTarget, useCommentNavStore } from "../commentNav";

/** #858 — the page review's shared "current comment". */

const A = "art_page";
const nav = () => useCommentNavStore.getState();
const entry = (id = A) => nav().byArtifact[id] ?? EMPTY_COMMENT_NAV;

beforeEach(() => {
  useCommentNavStore.setState({ byArtifact: {} });
});

describe("comment navigation store", () => {
  it("steps forward and back through the order, wrapping at both ends, and opens the stepper", () => {
    nav().setOrder(A, ["c1", "c2", "c3"]);
    expect(nav().step(A, 1)).toBe("c1");
    expect(entry()).toMatchObject({ activeId: "c1", stepperOpen: true, origin: "step", nonce: 1 });
    expect(nav().step(A, 1)).toBe("c2");
    expect(nav().step(A, 1)).toBe("c3");
    expect(nav().step(A, 1)).toBe("c1");
    expect(nav().step(A, -1)).toBe("c3");
    expect(activeIndex(entry())).toBe(2);
    expect(entry().nonce).toBe(5);
  });

  it("stepping back with nothing current starts at the last; an empty order steps nowhere", () => {
    nav().setOrder(A, ["c1", "c2"]);
    expect(nav().step(A, -1)).toBe("c2");
    nav().setOrder("art_empty", []);
    expect(nav().step("art_empty", 1)).toBeNull();
    expect(entry("art_empty").stepperOpen).toBe(false);
  });

  it("jumpTo makes a comment current, bumps the nonce, and keeps the list position it was entered from", () => {
    nav().setOrder(A, ["c1", "c2", "c3"]);
    nav().jumpTo(A, "c2", { origin: "list", open: true, listScrollTop: 640 });
    expect(entry()).toMatchObject({ activeId: "c2", origin: "list", stepperOpen: true, listScrollTop: 640, nonce: 1, lastIndex: 1 });
    // A later step keeps the saved list position (so "← List" still goes back).
    nav().step(A, 1);
    expect(entry()).toMatchObject({ activeId: "c3", listScrollTop: 640 });
    nav().saveListScroll(A, 700);
    expect(entry().listScrollTop).toBe(700);
  });

  it("highlight (a pin click) moves the current comment WITHOUT asking the frame to scroll", () => {
    nav().setOrder(A, ["c1", "c2"]);
    nav().jumpTo(A, "c1", { open: true });
    nav().highlight(A, "c2", "pin");
    expect(entry()).toMatchObject({ activeId: "c2", origin: "pin", stepperOpen: true, nonce: 1 });
    // Clearing it closes the stepper.
    nav().highlight(A, null);
    expect(entry()).toMatchObject({ activeId: null, stepperOpen: false, listScrollTop: null });
  });

  it("a current comment that leaves the order (resolved under the Open filter) stays current; the next step resumes where it was", () => {
    nav().setOrder(A, ["c1", "c2", "c3"]);
    nav().jumpTo(A, "c2", { open: true });
    nav().setOrder(A, ["c1", "c3"]);
    expect(entry().activeId).toBe("c2");
    expect(activeIndex(entry())).toBe(-1);
    expect(stepTarget(entry(), 1)).toBe("c3");
    expect(stepTarget(entry(), -1)).toBe("c1");
    nav().step(A, 1);
    expect(entry().activeId).toBe("c3");
  });

  it("a removed FINAL item: forward wraps to the first, back goes to the one before it", () => {
    nav().setOrder(A, ["c1", "c2", "c3"]);
    nav().jumpTo(A, "c3", { open: true });
    nav().setOrder(A, ["c1", "c2"]);
    expect(stepTarget(entry(), 1)).toBe("c1");
    expect(stepTarget(entry(), -1)).toBe("c2");
    // The only item removed: nothing to resume from but an empty order.
    nav().setOrder(A, []);
    expect(stepTarget(entry(), 1)).toBeNull();
  });

  it("refocus re-places the current pin; closeStepper keeps the highlight; reset forgets the page", () => {
    nav().setOrder(A, ["c1"]);
    nav().refocus(A);
    expect(entry().nonce).toBe(0);
    nav().jumpTo(A, "c1", { open: true, listScrollTop: 10 });
    nav().refocus(A);
    expect(entry().nonce).toBe(2);
    nav().closeStepper(A);
    expect(entry()).toMatchObject({ activeId: "c1", stepperOpen: false, listScrollTop: null });
    nav().reset(A);
    expect(nav().byArtifact[A]).toBeUndefined();
  });

  it("pages are independent (Record keyed by artifact id)", () => {
    nav().setOrder(A, ["c1"]);
    nav().setOrder("art_other", ["x1"]);
    nav().step(A, 1);
    expect(entry("art_other").activeId).toBeNull();
    expect(nav().byArtifact).not.toBeInstanceOf(Map);
  });
});

describe("frameFocusFraction — where the stepper asks the frame to put the pin", () => {
  it("a fully visible frame: a quarter of the way down, above the docked bar", () => {
    // Frame 100..700 in a 900px viewport, bar from 800: visible 100..700.
    expect(frameFocusFraction({ top: 100, bottom: 700 }, { top: 0, bottom: 900 }, 800)).toEqual({ at: 0.25, visible: true });
  });

  it("a frame partly scrolled off the top: the pin goes into the part you can see", () => {
    // Frame -400..200: only 0..200 is on screen → (400 + 50) / 600.
    expect(frameFocusFraction({ top: -400, bottom: 200 }, { top: 0, bottom: 900 }, 760)).toEqual({ at: 0.75, visible: true });
  });

  it("the bar covering the frame's bottom shrinks the band; the result is capped at 0.9", () => {
    // Frame 0..800, bar at 500: band 0..500 → 125 / 800.
    expect(frameFocusFraction({ top: 0, bottom: 800 }, { top: 0, bottom: 900 }, 500).at).toBeCloseTo(0.156, 3);
    // Only the frame's last 100px on screen: as low as the annotator allows.
    expect(frameFocusFraction({ top: -1900, bottom: 100 }, { top: 0, bottom: 900 }, null, 50).at).toBe(0.9);
  });

  it("only the scroller's box counts: a frame tucked under a header above it is not on screen", () => {
    // Frame -500..140, scroller 120..720: 20px showing → not visible.
    expect(frameFocusFraction({ top: -500, bottom: 140 }, { top: 120, bottom: 720 }, 600)).toEqual({ at: 0.25, visible: false });
  });

  it("a frame scrolled away (the reviewer is down at the list) is not visible", () => {
    expect(frameFocusFraction({ top: -900, bottom: -300 }, { top: 0, bottom: 900 }, 800)).toEqual({ at: 0.25, visible: false });
    expect(frameFocusFraction({ top: 0, bottom: 0 }, { top: 0, bottom: 900 }, null)).toEqual({ at: 0.25, visible: false });
  });
});
