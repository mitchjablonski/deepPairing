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

    const teamRequireRes = runPreflight({
      toolName: "present_page",
      standalone: true,
      proposalStrings: ["Add caching with Memcached"],
      rejectedApproaches: [],
      teamPreferences: [
        { kind: "require", concept: "Redis for caching", rationale: "Use Redis for caching", addedAt: "2026-12-05T00:00:00.000Z" },
      ],
    });
    expect(teamRequireRes.blocked).toBe(true);
    if (teamRequireRes.blocked) {
      expect(teamRequireRes.block.message).toContain("REJECTED_APPROACH_BLOCKED: present page refused");
      expect(teamRequireRes.block.message).not.toContain("present_findings");
    }

    const teamAvoidRes = runPreflight({
      toolName: "present_page",
      standalone: true,
      proposalStrings: ["Use in-memory LRU cache"],
      rejectedApproaches: [],
      teamPreferences: [
        { kind: "avoid", concept: "in-memory LRU cache", rationale: "Multi-instance drift", addedAt: "2026-12-05T00:00:00.000Z" },
      ],
    });
    expect(teamAvoidRes.blocked).toBe(true);
    if (teamAvoidRes.blocked) {
      expect(teamAvoidRes.block.message).toContain("REJECTED_APPROACH_BLOCKED: present page refused");
      expect(teamAvoidRes.block.message).not.toContain("present_findings");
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

  it("uses watched-file save copy for page_watch when standalone is true (#809)", () => {
    const standaloneRes = runPreflight({
      toolName: "page_watch",
      proposalStrings: ["Page", "in-memory LRU cache"],
      rejectedApproaches: [pageRuleOut],
      teamPreferences: [],
      rawEditTextFrom: 1,
      standalone: true,
    });
    expect(standaloneRes.blocked).toBe(true);
    if (!standaloneRes.blocked) return;
    expect(standaloneRes.block.message).toContain("REJECTED_APPROACH_BLOCKED: watched-file save refused");
    expect(standaloneRes.block.message).toContain("(present page, revise-page, or a watched-file save)");
    expect(standaloneRes.block.message).not.toContain("page_watch");
    expect(standaloneRes.block.message).not.toContain("present_page");
    expect(standaloneRes.block.message).not.toContain("revise_artifact");
    expect(standaloneRes.block.broadcastEvent.toolName).toBe("page_watch");

    const claudeRes = runPreflight({
      toolName: "page_watch",
      proposalStrings: ["Page", "in-memory LRU cache"],
      rejectedApproaches: [pageRuleOut],
      teamPreferences: [],
      rawEditTextFrom: 1,
    });
    expect(claudeRes.blocked).toBe(true);
    if (!claudeRes.blocked) return;
    expect(claudeRes.block.message).toContain("REJECTED_APPROACH_BLOCKED: page_watch refused");
    expect(claudeRes.block.message).toContain("present_page");
    expect(claudeRes.block.broadcastEvent.toolName).toBe("page_watch");
  });
});
