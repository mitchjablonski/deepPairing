import { describe, expect, it } from "vitest";
import { ACTIVE_MARKER_HEIGHT, MARKER_HEIGHT, layoutRail, marginRailFits } from "../marginRail";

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
});
