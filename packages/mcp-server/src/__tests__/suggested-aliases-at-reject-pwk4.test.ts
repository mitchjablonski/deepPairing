/**
 * #866 (`sts-pwk4`) — proposal-carried `concept.suggestedAliases` stay inert on
 * ingest, drop bad items without failing proposals, round-trip through coercion,
 * are stripped cleanly on debrief sections, and never enter `preferences.json` or
 * preflight until human-picked at reject.
 */
import { afterEach, describe, expect, it } from "vitest";
import { coerceArtifactContent, coercePageContent } from "@deeppairing/shared";
import { createRoutesTestContext, destroyRoutesTestContext } from "../http/__tests__/routes.harness.js";
import { runPreflight } from "../mcp/preflight-validator.js";
import { handleReviseArtifact } from "../mcp/tools/revise-artifact.js";
import type { ToolContext } from "../mcp/tools/types.js";
import {
  sanitizeConceptInput,
  validateLogReasoningInput,
  validatePresentCodeChangeInput,
  validatePresentDebriefInput,
  validatePresentOptionsInput,
  validatePresentPageInput,
} from "../mcp/validate-tool-input.js";

describe("#866 (`sts-pwk4`) — proposal-carried concept.suggestedAliases", () => {
  let ctx: ReturnType<typeof createRoutesTestContext>;
  afterEach(() => destroyRoutesTestContext());

  it("cleans valid suggestedAliases on ingest and drops invalid/secret/recovery/over-cap entries without failing", () => {
    const rawSuggestions = [
      "in-memory store",
      "IN-MEMORY STORE",
      "x",
      123,
      "ghp_abcdefghijklmnopqrstuvwxyz123456",
      "deeppairing stance retire",
      "memcached cache",
    ];
    const clean = sanitizeConceptInput({
      name: "redis session cache",
      suggestedAliases: rawSuggestions,
    }) as { name: string; suggestedAliases?: string[] };
    expect(clean).toEqual({
      name: "redis session cache",
      suggestedAliases: ["in-memory store", "memcached cache"],
    });

    const optRes = validatePresentOptionsInput({
      context: "Which cache backend?",
      options: [
        {
          id: "a",
          title: "Redis",
          description: "Store sessions in Redis",
          pros: ["Fast"],
          cons: ["Infra"],
          effort: "medium",
          risk: "low",
          concept: { name: "redis session cache", suggestedAliases: rawSuggestions },
        },
        {
          id: "b",
          title: "Postgres",
          description: "Store sessions in DB",
          pros: ["Simple"],
          cons: ["Slower"],
          effort: "low",
          risk: "low",
        },
      ],
    });
    expect(optRes.ok).toBe(true);
    if (optRes.ok) {
      expect(optRes.data.options[0]?.concept?.suggestedAliases).toEqual(["in-memory store", "memcached cache"]);
    }

    const ccRes = validatePresentCodeChangeInput({
      filePath: "src/cache.ts",
      changeType: "modify",
      before: "const a = 1;",
      after: "const a = 2;",
      reasoning: "Update cache client",
      concept: { name: "redis session cache", suggestedAliases: ["x", "ghp_abcdefghijklmnopqrstuvwxyz123456"] },
    });
    expect(ccRes.ok).toBe(true);
    if (ccRes.ok) expect(ccRes.data.concept?.suggestedAliases).toBeUndefined();

    const pageRes = validatePresentPageInput({
      title: "Cache study",
      html: "<h1>Cache study</h1>",
      concept: { name: "redis session cache", suggestedAliases: ["redis cluster", ...Array.from({ length: 15 }, (_, i) => `cache opt ${i}`)] },
    });
    expect(pageRes.ok).toBe(true);
    if (pageRes.ok) expect(pageRes.data.concept?.suggestedAliases).toHaveLength(12);

    const reasonRes = validateLogReasoningInput({
      action: "Evaluate session store",
      reasoning: "Need persistent storage",
      concept: { name: "redis session cache", suggestedAliases: ["elasticache store"] },
    });
    expect(reasonRes.ok).toBe(true);
    if (reasonRes.ok) expect(reasonRes.data.concept?.suggestedAliases).toEqual(["elasticache store"]);
  });

  it("keeps debrief.sections[].concepts[] suggestion-free on create and revise even with >12 or malformed values", () => {
    const oversized = Array.from({ length: 15 }, (_, i) => (i === 0 ? 99 : `alias ${i}`));
    for (const stage of ["create", "revise"] as const) {
      const debriefRes = validatePresentDebriefInput({
        title: `Debrief (${stage})`,
        summary: "Walked the cache refactor",
        sections: [
          {
            title: "Cache choices",
            body: "Kept DB sessions",
            concepts: [
              {
                name: "redis session cache",
                oneLineExplanation: "Dedicated in-memory session store",
                suggestedAliases: oversized,
              },
            ],
          },
        ],
      });
      expect(debriefRes.ok).toBe(true);
      if (debriefRes.ok) {
        expect(debriefRes.data.sections?.[0]?.concepts?.[0]).toEqual({
          name: "redis session cache",
          oneLineExplanation: "Dedicated in-memory session store",
        });
      }
    }

    const coercedDebrief = coerceArtifactContent({
      type: "debrief",
      content: {
        summary: "Walked the cache refactor",
        sections: [{ title: "s", body: "b", concepts: [{ name: "redis session cache", suggestedAliases: ["in-memory store"] }] }],
      },
    }) as { sections?: Array<{ concepts?: Array<Record<string, unknown>> }> } | null;
    expect(coercedDebrief?.sections?.[0]?.concepts?.[0]).toEqual({ name: "redis session cache" });
  });

  it("round-trips suggestedAliases via coerceArtifactContent/coercePageContent and stays inert until picked", async () => {
    const coercedDecision = coerceArtifactContent({
      type: "decision",
      content: {
        context: "Which cache?",
        options: [{
          id: "a",
          title: "Redis",
          description: "Session cache",
          pros: [],
          cons: [],
          effort: "low",
          risk: "low",
          concept: { name: "redis session cache", suggestedAliases: ["  elasticache store  ", 42] },
        }],
      },
    }) as { options: Array<{ concept?: Record<string, unknown> }> } | null;
    expect(coercedDecision?.options[0]?.concept).toEqual({
      name: "redis session cache",
      suggestedAliases: ["elasticache store"],
    });

    const coercedPage = coercePageContent({
      title: "Cache study",
      html: "<h1>Cache study</h1>",
      concept: { name: "redis session cache", suggestedAliases: ["  elasticache store  ", 99] },
    });
    expect(coercedPage.concept).toEqual({
      name: "redis session cache",
      suggestedAliases: ["elasticache store"],
    });

    ctx = createRoutesTestContext();
    ctx.store.createArtifact({
      id: "art_cc",
      type: "code_change",
      title: "Add Redis cache",
      content: {
        filePath: "src/cache.ts",
        changeType: "create",
        before: "",
        after: "export const cache = 'redis';",
        reasoning: "Speed up reads",
        concept: { name: "redis session cache", suggestedAliases: ["elasticache store", "memcached store"] },
      },
    } as never);

    expect(ctx.store.getSessionMemory().rejectedApproaches).toEqual([]);
    expect(runPreflight({
      toolName: "present_plan",
      proposalStrings: ["Move session storage onto ElastiCache store"],
      rejectedApproaches: ctx.store.getSessionMemory().rejectedApproaches,
      teamPreferences: [],
    }).blocked).toBe(false);

    // Rejecting while picking ONLY one alias saves ONLY that picked alias; the unpicked suggestion is discarded.
    const r = await ctx.app.request("/api/artifacts/art_cc/status", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        status: "rejected",
        feedback: "Keep DB",
        concept: "redis session cache",
        aliases: ["elasticache store"],
      }),
    });
    expect(r.status).toBe(200);
    const rows = ctx.store.getSessionMemory().rejectedApproaches;
    expect(rows).toHaveLength(1);
    expect(rows[0]?.aliases).toEqual(["elasticache store"]);
    expect(rows[0]).not.toHaveProperty("suggestedAliases");
  });

  it("revise_artifact (mode='supersede') strips debrief suggestedAliases and sanitizes proposal suggestedAliases", async () => {
    ctx = createRoutesTestContext();
    const toolCtx = {
      server: null,
      store: ctx.store,
      broadcast: () => {},
      port: 0,
      helpers: {
        getPassiveFeedback: async () => "",
        preflightRejectedApproaches: async () => null,
      },
      state: {},
    } as unknown as ToolContext;

    ctx.store.createArtifact({
      id: "art_deb_v1",
      type: "debrief",
      title: "Refactor Debrief v1",
      content: {
        outcome: "shipped",
        summary: "Initial debrief summary",
        sections: [{ heading: "Decisions", body: "Parameterized queries", concepts: [{ name: "stateless retries" }] }],
      },
    } as never);
    const debRev = await handleReviseArtifact(toolCtx, {
      artifactId: "art_deb_v1",
      mode: "supersede",
      reason: "Add retry section",
      content: {
        title: "Refactor Debrief v2",
        outcome: "shipped",
        summary: "Updated debrief summary",
        sections: [
          {
            heading: "Decisions",
            body: "Added retry limits",
            concepts: [
              {
                name: "stateless retries",
                suggestedAliases: ["infinite retry loop", 123, ...Array.from({ length: 14 }, (_, i) => `rev-${i}`)],
              },
            ],
          },
        ],
      },
    });
    expect(debRev.isError).not.toBe(true);
    const debV2 = ctx.store.getArtifacts().find((a) => a.parentId === "art_deb_v1");
    expect((debV2?.content as { sections?: Array<{ concepts?: Array<Record<string, unknown>> }> })?.sections?.[0]?.concepts?.[0]).toEqual({
      name: "stateless retries",
    });

    const secretCanary = ["sk", "live", "CanaryReviseToken998877"].join("_");
    ctx.store.createArtifact({
      id: "art_cc_v1",
      type: "code_change",
      title: "User SQL v1",
      content: {
        filePath: "src/users.ts",
        changeType: "modify",
        before: "db.prepare('SELECT 1')",
        after: "db.query('SELECT 1')",
        reasoning: "v1",
        concept: { name: "raw SQL interpolation" },
      },
    } as never);
    const ccRev = await handleReviseArtifact(toolCtx, {
      artifactId: "art_cc_v1",
      mode: "supersede",
      reason: "Clarify query change",
      content: {
        filePath: "src/users.ts",
        changeType: "modify",
        before: "db.prepare('SELECT 1')",
        after: "db.query('SELECT * FROM users')",
        reasoning: "v2",
        concept: {
          name: "raw SQL interpolation",
          suggestedAliases: ["string-concatenated sql", "sq", "a".repeat(80), "bad\u202ehack", secretCanary],
        },
      },
    });
    expect(ccRev.isError).not.toBe(true);
    const ccV2 = ctx.store.getArtifacts().find((a) => a.parentId === "art_cc_v1");
    expect((ccV2?.content as { concept?: { suggestedAliases?: string[] } })?.concept?.suggestedAliases).toEqual([
      "string-concatenated sql",
    ]);

    ctx.store.createArtifact({
      id: "art_dec_v1",
      type: "decision",
      title: "Cache Choice v1",
      content: {
        context: "Choose cache",
        options: [
          { id: "a", title: "LRU", description: "In-memory", pros: [], cons: [], effort: "low", risk: "low" },
          { id: "b", title: "Redis", description: "Shared cache", pros: [], cons: [], effort: "low", risk: "low" },
        ],
      },
    } as never);
    const decRev = await handleReviseArtifact(toolCtx, {
      artifactId: "art_dec_v1",
      mode: "supersede",
      reason: "Add option concept alias",
      content: {
        context: "Choose cache",
        options: [
          {
            id: "a",
            title: "LRU",
            description: "In-memory",
            pros: [],
            cons: [],
            effort: "low",
            risk: "low",
            concept: { name: "process cache", suggestedAliases: ["valid alias", "x", "bad\u202ehack"] },
          },
          { id: "b", title: "Redis", description: "Shared cache", pros: [], cons: [], effort: "low", risk: "low" },
        ],
      },
    });
    expect(decRev.isError).not.toBe(true);
    const decV2 = ctx.store.getArtifacts().find((a) => a.parentId === "art_dec_v1");
    expect((decV2?.content as { options?: Array<{ concept?: { suggestedAliases?: string[] } }> })?.options?.[0]?.concept?.suggestedAliases).toEqual([
      "valid alias",
    ]);
  });
});
