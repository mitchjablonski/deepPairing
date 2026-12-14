import { describe, it, expect } from "vitest";
import { formatStartupBanner } from "../standalone-banner.js";

describe("formatStartupBanner (sts-xbh5)", () => {
  it("keeps the deeppairing CLI URL hint outside plugin mode", () => {
    const out = formatStartupBanner({
      port: 3971,
      sessionId: "session_repo_1",
      pluginManaged: false,
    });
    expect(out).toContain("Companion UI: http://localhost:3971");
    expect(out).toContain("Run `deeppairing url --open` (or `deeppairing port`) anytime to find or open it.");
    expect(out).toContain("Session: session_repo_1");
  });

  it("avoids suggesting the nonexistent deeppairing CLI in plugin mode", () => {
    const out = formatStartupBanner({
      port: 3971,
      sessionId: "session_repo_1",
      pluginManaged: true,
    });
    expect(out).toContain("Companion UI: http://localhost:3971");
    expect(out).toContain("get_companion_url");
    expect(out).toContain(".deeppairing/daemon.json");
    expect(out).not.toContain("deeppairing url");
    expect(out).not.toContain("deeppairing port");
  });
});
