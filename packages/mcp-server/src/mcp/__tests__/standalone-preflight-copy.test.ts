/**
 * #809 — pin standalone CLI vs MCP refusal wording on `rejected_approach_blocked`.
 */
import { describe, expect, it } from "vitest";
import { runPreflight } from "../preflight-validator.js";
import type { RejectedApproach } from "@deeppairing/shared";

const pageRuleOut: RejectedApproach = {
  description: "in-memory LRU cache",
  concept: "in-memory LRU cache",
  reason: "Multi-instance pods drift.",
  rejectedAt: "2026-12-05T00:00:00.000Z",
  origin: "page_rule_out",
};

const sessionRejection: RejectedApproach = {
  description: "SQLite in production",
  concept: "SQLite",
  reason: "Use Postgres.",
  rejectedAt: "2026-12-05T00:00:00.000Z",
};

describe("#809 — standalone vs MCP preflight refusal copy", () => {
  it("uses CLI verbs and omits MCP tool names on standalone page rule-out", () => {
    const res = runPreflight({
      toolName: "revise_artifact",
      standalone: true,
      proposalStrings: ["Page", "in-memory LRU cache"],
      rejectedApproaches: [pageRuleOut],
      teamPreferences: [],
      rawEditTextFrom: 1,
    });
    expect(res.blocked).toBe(true);
    if (!res.blocked) return;
    expect(res.block.message).toContain("REJECTED_APPROACH_BLOCKED: revise-page refused");
    expect(res.block.message).toContain("(present page, revise-page, or a watched-file save)");
    expect(res.block.message).toContain("other commands are not affected");
    expect(res.block.message).not.toContain("revise_artifact");
    expect(res.block.message).not.toContain("present_page");
    expect(res.block.broadcastEvent.toolName).toBe("revise_artifact");
  });

  it("uses CLI verbs and drops present_findings hint on standalone session/team rejections", () => {
    const sessionRes = runPreflight({
      toolName: "present_options",
      standalone: true,
      proposalStrings: ["Use SQLite in production"],
      proposalConcepts: ["SQLite"],
      rejectedApproaches: [sessionRejection],
      teamPreferences: [],
    });
    expect(sessionRes.blocked).toBe(true);
    if (sessionRes.blocked) {
      expect(sessionRes.block.message).toContain("REJECTED_APPROACH_BLOCKED: present options refused");
      expect(sessionRes.block.message).not.toContain("present_findings");
    }

    const teamRes = runPreflight({
      toolName: "present_page",
      standalone: true,
      proposalStrings: ["Skip auth check"],
      rejectedApproaches: [],
      teamPreferences: [
        { concept: "auth", stance: "require", rationale: "All routes require auth", addedAt: "2026-12-05T00:00:00.000Z" },
      ],
    });
    expect(teamRes.blocked).toBe(true);
    if (teamRes.blocked) {
      expect(teamRes.block.message).toContain("REJECTED_APPROACH_BLOCKED: present page refused");
      expect(teamRes.block.message).not.toContain("present_findings");
    }
  });

  it("preserves MCP tool names when standalone is absent or false", () => {
    const res = runPreflight({
      toolName: "revise_artifact",
      proposalStrings: ["Page", "in-memory LRU cache"],
      rejectedApproaches: [pageRuleOut],
      teamPreferences: [],
      rawEditTextFrom: 1,
    });
    expect(res.blocked).toBe(true);
    if (!res.blocked) return;
    expect(res.block.message).toContain("REJECTED_APPROACH_BLOCKED: revise_artifact refused");
    expect(res.block.message).toContain("present_page");
  });
});
