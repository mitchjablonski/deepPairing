/**
 * #836 review — the sanitizer runs on the daemon's event loop, so every input
 * up to the snapshot cap must be handled in linear time. These are the
 * adversarial review's DoS inputs (each was seconds to minutes before), at
 * full size, with a generous wall-clock bound.
 */
import { describe, it, expect } from "vitest";
import { DIAGRAM_SNAPSHOT_MAX_SVG_CHARS } from "@deeppairing/shared";
import { sanitizeSnapshotSvg } from "../svg-sanitize.js";

const MAX = DIAGRAM_SNAPSHOT_MAX_SVG_CHARS;
const BOUND_MS = 400;
const pad = (prefix: string, unit: string, suffix: string) =>
  prefix + unit.repeat(Math.floor((MAX - prefix.length - suffix.length) / unit.length)) + suffix;

const CASES: Array<[string, string]> = [
  ["url( + spaces in an attribute", pad('<svg id="r"><rect fill="url(', " ", '"/></svg>')],
  ["url( + spaces + x in an attribute", pad('<svg id="r"><rect fill="url(', " ", 'x"/></svg>')],
  ["url( + spaces in a stylesheet", pad("<svg id=\"r\"><style>#r{fill:url(", " ", "}</style></svg>")],
  ["url( + spaces in a style attribute", pad('<svg id="r"><rect style="fill:url(', " ", 'x"/></svg>')],
  ["@keyframes with a long body", pad("<svg id=\"r\"><style>@keyframes a{", "x", "}</style></svg>")],
  ["many empty <style> tags before a long tail", `<svg id="r">${"<style></style>".repeat(29000)}${"a".repeat(MAX - 29000 * 15 - 30)}</svg>`],
  ["many unclosed comments", pad("<svg id=\"r\"><style>", "/*", "</style></svg>")],
  ["many unquoted attributes", pad('<svg id="r"><rect ', "a=b ", "/></svg>")],
  ["many tiny elements", pad('<svg id="r">', "<g/>", "</svg>")],
  ["one long unquoted attribute value", pad('<svg id="r"><rect x=', "1", "/></svg>")],
  ["many quoted strings in selectors", pad("<svg id=\"r\"><style>", "#r [a=\"x\"]{fill:red}", "</style></svg>")],
  ["deeply nested brackets", pad("<svg id=\"r\"><style>#r", "[", "{}</style></svg>")],
];

describe("#836 sanitizer — linear on adversarial input at the size cap", () => {
  for (const [name, input] of CASES) {
    it(`${name} (${input.length} chars) finishes under ${BOUND_MS} ms`, () => {
      expect(input.length).toBeLessThanOrEqual(MAX);
      const t0 = performance.now();
      sanitizeSnapshotSvg(input, { idPrefix: "dps1-", maxInputChars: MAX });
      expect(performance.now() - t0).toBeLessThan(BOUND_MS);
    });
  }

  it("a passed deadline refuses the snapshot instead of working on", () => {
    const real = '<svg id="r"><rect width="1" height="1"/></svg>';
    expect(sanitizeSnapshotSvg(real, { idPrefix: "p-", deadline: Date.now() - 1 })).toBeNull();
    expect(sanitizeSnapshotSvg(real, { idPrefix: "p-" })).not.toBeNull();
  });
});
