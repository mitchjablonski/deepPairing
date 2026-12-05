/**
 * #680 slice 3 (review P3-8) — a block the page file watch raised names its
 * source: a file save has no call to allow once.
 */
import { describe, expect, it } from "vitest";
import { ineligibleText } from "../stanceException";

describe("ineligibleText", () => {
  it("explains a file-watch block", () => {
    const t = ineligibleText("file_watch");
    expect(t).toMatch(/file save/);
    expect(t).toMatch(/edit the file again, or call revise_artifact/);
  });
  it("uses standalone copy for a file-watch block in standalone sessions (#809)", () => {
    const t = ineligibleText("file_watch", { standalone: true });
    expect(t).toMatch(/file save/);
    expect(t).toMatch(/edit the watched file again and save\.$/);
    expect(t).not.toMatch(/revise_artifact|present page/);
  });
  it("keeps the generic fallback for unknown reasons", () => {
    expect(ineligibleText("something_else")).toBe("This block can't be allowed once.");
  });
});
