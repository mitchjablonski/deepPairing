import { describe, expect, it } from "vitest";
import { ACTIVE_MARKER_HEIGHT, EDGE_HEIGHT, MARKER_GAP, MARKER_HEIGHT, MORE_HEIGHT, createPinPositionsStore, layoutRail, marginRailFits, pinVisible } from "../marginRail";

/** #858 stage 2 — the margin rail's fit and layout. */

describe("marginRailFits", () => {
  it("needs room for a 720px frame plus the rail and whatever other columns show", () => {
    // 720 + 220 (rail + gap) = 940; + 236 outline = 1176; + 300 review rail = 1476.
    expect(marginRailFits(939, { outline: false, reviewRail: false })).toBe(false);
    expect(marginRailFits(940, { outline: false, reviewRail: false })).toBe(true);
    expect(marginRailFits(1175, { outline: true, reviewRail: false })).toBe(false);
    expect(marginRailFits(1176, { outline: true, reviewRail: false })).toBe(true);
    expect(marginRailFits(1475, { outline: true, reviewRail: true })).toBe(false);
    expect(marginRailFits(1476, { outline: true, reviewRail: true })).toBe(true);
    expect(marginRailFits(0, { outline: false, reviewRail: false })).toBe(false);
  });
});

describe("layoutRail", () => {
  const m = (id: string, top: number | null, size = MARKER_HEIGHT, height = 20) => ({ id, top, height, size });

  it("puts each marker level with its anchor when there's room", () => {
    expect(layoutRail([m("a", 50), m("b", 300)], 600).placed).toEqual([{ id: "a", y: 50 }, { id: "b", y: 300 }]);
  });

  it("pushes colliding markers down in anchor order", () => {
    const { placed } = layoutRail([m("a", 100), m("b", 110), m("c", 115)], 600);
    expect(placed).toEqual([{ id: "a", y: 100 }, { id: "b", y: 146 }, { id: "c", y: 192 }]);
  });

  it("pulls a pile at the bottom back up so nothing spills past the band", () => {
    const { placed } = layoutRail([m("a", 560), m("b", 570, ACTIVE_MARKER_HEIGHT)], 600);
    expect(placed.at(-1)!.y + ACTIVE_MARKER_HEIGHT).toBeLessThanOrEqual(600);
    expect(placed[0]!.y + MARKER_HEIGHT).toBeLessThanOrEqual(placed[1]!.y);
  });

  it("anchors scrolled out of the frame become above / below; undrawn ones go to the footer", () => {
    const r = layoutRail([m("a", -200), m("b", 40), m("c", 900), m("d", null)], 600);
    expect(r.above).toEqual(["a"]);
    expect(r.below).toEqual(["c"]);
    expect(r.missing).toEqual(["d"]);
    expect(r.placed.map((p) => p.id)).toEqual(["b"]);
  });

  it("an anchor partly above the top edge still shows, at the top", () => {
    expect(layoutRail([m("a", -10, MARKER_HEIGHT, 40)], 600).placed).toEqual([{ id: "a", y: 0 }]);
  });

  it("crowded: 9 anchors in a 420px band never overlap or spill; the current one always gets a place; the rest group into +n more", () => {
    const items = Array.from({ length: 9 }, (_, i) => m(`c${i + 1}`, 10 + i * 10, `c${i + 1}` === "c7" ? ACTIVE_MARKER_HEIGHT : MARKER_HEIGHT, 12));
    const r = layoutRail(items, 420, { keep: "c7" });
    const sizeOf = (id: string) => (id === "c7" ? ACTIVE_MARKER_HEIGHT : MARKER_HEIGHT);
    const boxes = [
      ...r.placed.map((p) => ({ top: p.y, bottom: p.y + sizeOf(p.id) })),
      ...(r.more ? [{ top: r.more.y, bottom: r.more.y + MORE_HEIGHT }] : []),
    ].sort((a, b) => a.top - b.top);
    for (let i = 1; i < boxes.length; i++) expect(boxes[i]!.top).toBeGreaterThanOrEqual(boxes[i - 1]!.bottom + MARKER_GAP);
    expect(boxes[0]!.top).toBeGreaterThanOrEqual(0);
    expect(boxes.at(-1)!.bottom).toBeLessThanOrEqual(420);
    expect(r.placed.map((p) => p.id)).toContain("c7");
    expect(r.more).not.toBeNull();
    expect(r.placed.length + r.more!.ids.length).toBe(9);
    // The hidden ones are listed in page order.
    expect([...r.more!.ids].sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)))).toEqual(r.more!.ids);
  });

  it("the current comment keeps its place even when it's the last of a crowd", () => {
    const items = Array.from({ length: 12 }, (_, i) => m(`c${i + 1}`, i * 5, MARKER_HEIGHT, 12));
    const r = layoutRail(items, 200, { keep: "c12" });
    expect(r.placed.map((p) => p.id)).toContain("c12");
    expect(r.more!.ids).not.toContain("c12");
  });

  it("everything fits: no +n more", () => {
    expect(layoutRail([m("a", 50), m("b", 300)], 600).more).toBeNull();
  });

  it("classifies against the frame itself: a 12px anchor at y=4 is in view; edge buttons only constrain placement", () => {
    const r = layoutRail([m("a", 4, MARKER_HEIGHT, 12), m("b", -100, MARKER_HEIGHT, 12), m("c", 700, MARKER_HEIGHT, 12)], 600);
    expect(r.above).toEqual(["b"]);
    expect(r.below).toEqual(["c"]);
    expect(r.placed).toEqual([{ id: "a", y: EDGE_HEIGHT }]);
    // A marker near the bottom clears the ↓ button.
    const r2 = layoutRail([m("a", 590, MARKER_HEIGHT, 12), m("c", 700, MARKER_HEIGHT, 12)], 600);
    expect(r2.placed[0]!.y + MARKER_HEIGHT).toBeLessThanOrEqual(600 - EDGE_HEIGHT);
    // No buttons, no reserve.
    expect(layoutRail([m("a", 4, MARKER_HEIGHT, 12)], 600).placed).toEqual([{ id: "a", y: 4 }]);
  });
});

describe("layoutRail — above / below nearest first", () => {
  const m = (id: string, top: number) => ({ id, top, height: 20, size: MARKER_HEIGHT });
  it("orders by distance from the edge, whatever the written order (reverse chronology)", () => {
    const r = layoutRail([m("old-far", -2000), m("mid", -400), m("new-near", -30), m("b-far", 3000), m("b-near", 610)], 600);
    expect(r.above).toEqual(["new-near", "mid", "old-far"]);
    expect(r.below).toEqual(["b-near", "b-far"]);
  });
});

describe("pinVisible", () => {
  const view = { top: 0, bottom: 800, barTop: 700 };
  it("a pin above its frame is not visible though it's inside the review viewport", () => {
    // Frame starts 100px down; the pin is 40px above the frame's top (y = 60).
    expect(pinVisible(60, 12, { top: 100, bottom: 600 }, view)).toBe(false);
  });
  it("a pin inside the frame and above the bar is visible; one under the bar is not", () => {
    expect(pinVisible(120, 12, { top: 100, bottom: 900 }, view)).toBe(true);
    expect(pinVisible(696, 12, { top: 100, bottom: 900 }, view)).toBe(false);
  });
  it("a pin inside a frame scrolled half off the review's top is not visible", () => {
    expect(pinVisible(-20, 12, { top: -300, bottom: 400 }, view)).toBe(false);
  });
});

describe("createPinPositionsStore", () => {
  it("keeps the last report for late subscribers and notifies on change", () => {
    const s = createPinPositionsStore();
    const p = { tops: [1], heights: [1], vh: 10 };
    s.set(p as never);
    let n = 0;
    const off = s.subscribe(() => n++);
    expect(s.get()).toBe(p);
    s.set(p as never);
    expect(n).toBe(0);
    s.set(null);
    expect(n).toBe(1);
    off();
  });
});

