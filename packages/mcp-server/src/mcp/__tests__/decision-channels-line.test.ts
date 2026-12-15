import { describe, it, expect } from "vitest";
import { decisionChannelsLine } from "../tools/present-options.js";

// #620 Phase 1 terminal-first — the present_options reply names both answer routes.
describe("decisionChannelsLine", () => {
  it("names the companion port and the exact decide command", () => {
    const line = decisionChannelsLine(4521, "dec_abc");
    expect(line.startsWith(" They can select at localhost:4521, or run ")).toBe(true);
    expect(line).toContain("`npx -y deeppairing decide dec_abc`");
    expect(line).toContain("in their own terminal from this project's directory");
    expect(line).toContain("never run decide for them");
    expect(line).not.toContain("refuses");
  });

  it("falls back to the picker form without an id", () => {
    expect(decisionChannelsLine(4521)).toContain("`npx -y deeppairing decide`");
  });
});
