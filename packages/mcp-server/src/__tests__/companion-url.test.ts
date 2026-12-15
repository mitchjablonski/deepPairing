import { describe, it, expect, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildArtifactUrl, buildCompanionUrl, withPresentUrls } from "../companion-url.js";
import { buildFirstCallHint, refreshFirstCallHintPort } from "../mcp/first-call-hint.js";
import { createMcpServer } from "../mcp/server.js";
import { FileStore } from "../store/file-store.js";
import { withGlobalStore } from "./global-store-fixture.js";
import type { ToolContext } from "../mcp/tools/types.js";
import { handlePresentFindings } from "../mcp/tools/present-findings.js";
import { handlePresentOptions } from "../mcp/tools/present-options.js";
import { handlePresentSpec } from "../mcp/tools/present-spec.js";
import { handlePresentPlan } from "../mcp/tools/present-plan.js";
import { handlePresentCodeChange } from "../mcp/tools/present-code-change.js";
import { handlePresentChangeset } from "../mcp/tools/present-changeset.js";
import { handlePresentDebrief } from "../mcp/tools/present-debrief.js";
import { handlePresentExplainer } from "../mcp/tools/present-explainer.js";
import { handlePresentPage } from "../mcp/tools/present-page.js";

function createFakeContext(port = 4312, sessionId = "session_test_838"): ToolContext & { setLivePort: (port: number) => void } {
  let livePort = port;
  const artifacts: any[] = [];
  let dupHit = false;
  const store: any = {
    getSessionId: () => sessionId,
    getLivePort: () => livePort,
    getArtifacts: async () => artifacts,
    getRejectedApproaches: async () => [],
    getPreferences: async () => ({ avoid: [], require: [] }),
    createArtifact: async (input: any) => {
      const artifact = {
        ...input,
        version: 1,
        status: "draft",
        createdAt: "2026-12-09T00:00:00.000Z",
        updatedAt: "2026-12-09T00:00:00.000Z",
      };
      artifacts.push(artifact);
      return artifact;
    },
    recordPreflightTrace: async () => {},
    recordDecisionRequest: async () => {},
    recordPlanReview: async () => {},
    updateArtifactStatus: async () => {},
    resolvePlanReview: async () => {},
    markRequestServed: async () => false,
    runStanceOperation: async () => ({ status: "none" }),
  };
  return {
    server: { notification: vi.fn() } as any,
    store,
    broadcast: vi.fn(),
    port,
    setLivePort: (nextPort) => { livePort = nextPort; },
    state: {
      checkFeedbackPollCount: 0,
      reportedRejectedVerdicts: new Set(),
      reportedPlanVerdicts: new Set(),
    },
    helpers: {
      tryElicit: async () => null,
      preflightRejectedApproaches: async () => ({
        ok: true,
        trace: {
          checkedCount: 0,
          blockedCount: 0,
          matchedIds: [],
          teamAvoidCount: 0,
          teamRequireCount: 0,
          matchedTeamPrefs: [],
        } as any,
      }),
      autoNameSession: async () => {},
      getPassiveFeedback: async () => "",
      beginPresentIdempotency: async () =>
        dupHit
          ? { duplicate: { artifactId: artifacts[0]!.id, type: artifacts[0]!.type } }
          : { commit: () => { dupHit = true; }, abort: () => {} },
    },
  };
}

describe("#838 slice 1 companionUrl and artifactUrl receipts", () => {
  it("builds companionUrl and artifactUrl cleanly with and without session", () => {
    expect(buildCompanionUrl(3847)).toBe("http://localhost:3847/");
    expect(buildCompanionUrl(3847, "sess_1")).toBe("http://localhost:3847/?session=sess_1");
    expect(buildArtifactUrl("http://localhost:3847/?session=sess_1", "art_abc")).toBe(
      "http://localhost:3847/?session=sess_1&artifact=art_abc",
    );
    expect(buildArtifactUrl("http://localhost:3847/", "art_abc")).toBe(
      "http://localhost:3847/?artifact=art_abc",
    );
  });

  it("leaves error results and invalid ports unchanged in withPresentUrls", () => {
    const errRes = { content: [{ type: "text" as const, text: "bad" }], isError: true };
    expect(withPresentUrls(errRes, 3847, "s1", "art_1")).toBe(errRes);
    const okRes = { content: [{ type: "text" as const, text: "ok" }] };
    expect(withPresentUrls(okRes, 0, "s1", "art_1")).toBe(okRes);
  });

  it("returns artifactUrl next to companionUrl across all 9 MCP present_* tools", async () => {
    const cases: Array<{ name: string; run: (ctx: ToolContext) => Promise<any> }> = [
      {
        name: "present_findings",
        run: (ctx) => handlePresentFindings(ctx, {
          title: "Billing audit",
          summary: "One bounded issue in ledger calculations.",
          findings: [{
            category: "correctness",
            title: "Rounding drift",
            detail: "Floating-point cents lose precision across totals.",
            evidence: [{
              filePath: "src/billing/ledger.ts",
              lineStart: 10,
              lineEnd: 12,
              snippet: "const total = a + b;",
              explanation: "Uses binary floats for currency.",
            }],
            significance: "medium",
            recommendation: "Store integer cents.",
          }],
        }),
      },
      {
        name: "present_options",
        run: (ctx) => handlePresentOptions(ctx, {
          title: "Storage backend",
          context: "Choose the primary storage engine for invoice records.",
          briefRef: { artifactId: "art_brief" },
          options: [
            { id: "sqlite", title: "SQLite", description: "Embedded single-file database.", pros: ["zero ops"], cons: ["single writer"], effort: "low", risk: "low", recommendation: true },
            { id: "pg", title: "PostgreSQL", description: "Managed relational server.", pros: ["concurrent writes"], cons: ["extra service"], effort: "medium", risk: "low" },
          ],
        }),
      },
      {
        name: "present_spec",
        run: (ctx) => handlePresentSpec(ctx, {
          title: "Invoice Rounding Spec",
          objective: "Use exact integer cents across billing.",
          context: "Float math drifts on multi-line invoices.",
          requirements: [{
            id: "REQ-1",
            statement: "Store every line item amount as integer cents.",
            rationale: "Prevents penny drift.",
            acceptanceCriteria: ["Sum of 3x $0.10 equals 30 cents"],
          }],
          design: "Convert amounts at API ingress.",
        }),
      },
      {
        name: "present_plan",
        run: (ctx) => handlePresentPlan(ctx, {
          title: "Invoice Rounding Plan",
          estimatedChanges: 2,
          steps: [{ description: "Switch ledger math to integer cents", reasoning: "Eliminates float rounding errors", files: ["src/billing/ledger.ts"] }],
        }),
      },
      {
        name: "present_code_change",
        run: (ctx) => handlePresentCodeChange(ctx, {
          filePath: "src/billing/ledger.ts",
          changeType: "modify",
          before: "const cents = dollars * 100;",
          after: "const cents = Math.round(dollars * 100);",
          reasoning: "Avoid float drift on fractional dollars",
        }),
      },
      {
        name: "present_changeset",
        run: (ctx) => handlePresentChangeset(ctx, {
          title: "Billing rounding changeset",
          summary: "Use rounded integer cents in ledger.ts",
          files: [{
            path: "src/billing/ledger.ts",
            changeType: "modified",
            hunks: [{
              lines: [
                { kind: "del", content: "const cents = dollars * 100;", oldLine: 4 },
                { kind: "add", content: "const cents = Math.round(dollars * 100);", newLine: 4 },
              ],
            }],
          }],
        }),
      },
      {
        name: "present_debrief",
        run: (ctx) => handlePresentDebrief(ctx, {
          title: "Billing rounding debrief",
          summary: "Converted invoice totals to integer cents across the billing ledger.",
          sections: [{ title: "Ledger math updated", body: "All line-item sums now operate on integer cents." }],
        }),
      },
      {
        name: "present_explainer",
        run: (ctx) => handlePresentExplainer(ctx, {
          title: "How invoice totals are calculated",
          overview: "Walks through line-item normalization and subtotal aggregation in the billing ledger.",
          sections: [{
            heading: "1. Normalize to cents",
            body: "Incoming decimal amounts are converted to integer cents before summation.",
            evidence: [{
              filePath: "src/billing/ledger.ts",
              lineStart: 4,
              lineEnd: 6,
              snippet: "const cents = Math.round(dollars * 100);",
              explanation: "Single normalization point.",
            }],
          }],
        }),
      },
      {
        name: "present_page",
        run: (ctx) => handlePresentPage(ctx, {
          title: "Billing Review Page",
          html: "<!doctype html><title>Billing Review Page</title><h1>Billing Review Page</h1><p>Summary.</p>",
        }),
      },
    ];

    for (const tc of cases) {
      const ctx = createFakeContext(4510, "sess_deep_link");
      ctx.helpers.getPassiveFeedback = async () => {
        // A daemon RPC near the end of the call can recover onto another port.
        ctx.setLivePort(4520);
        return "";
      };
      const res = await tc.run(ctx);
      expect(res.isError, `${tc.name}: ${res.content?.[0]?.text ?? ""}`).toBeUndefined();
      expect(res.structuredContent, tc.name).toMatchObject({
        artifactId: expect.stringMatching(/^art_/),
        companionUrl: "http://localhost:4520/?session=sess_deep_link",
        artifactUrl: `http://localhost:4520/?session=sess_deep_link&artifact=${res.structuredContent?.artifactId}`,
      });
      expect(res.content[0].text, tc.name).toContain("localhost:4520");
      expect(res.content[0].text, tc.name).not.toContain("localhost:4510");
      if (tc.name === "present_options") {
        // #620 terminal-first: the reply names the terminal route with the exact card id.
        expect(res.content[0].text).toContain(
          `localhost:4520, or in their own terminal with \`npx -y deeppairing decide ${res.structuredContent.decisionId}\``,
        );
      }

      const duplicatePort = tc.name === "present_options" ? 4530 : 4520;
      if (tc.name === "present_options") {
        const getArtifacts = ctx.store.getArtifacts.bind(ctx.store);
        vi.spyOn(ctx.store, "getArtifacts")
          .mockImplementationOnce(getArtifacts) // Look up the decision ID on port 4520.
          .mockImplementationOnce(async () => { // The saved brief advisory recovers.
            ctx.setLivePort(4530);
            return await getArtifacts();
          });
      }
      const dup = await tc.run(ctx);
      expect(dup.structuredContent, `${tc.name} dedup`).toMatchObject({
        deduplicated: true,
        artifactId: res.structuredContent.artifactId,
        companionUrl: `http://localhost:${duplicatePort}/?session=sess_deep_link`,
        artifactUrl: `http://localhost:${duplicatePort}/?session=sess_deep_link&artifact=${res.structuredContent.artifactId}`,
      });
      expect(dup.content[0].text, tc.name).toContain(`localhost:${duplicatePort}`);
      if (tc.name === "present_options") {
        expect(dup.content[0].text).not.toContain("localhost:4520");
        expect(dup.structuredContent.decisionId).toBe(res.structuredContent.decisionId);
      }
    }

    const codeChange = cases.find((tc) => tc.name === "present_code_change")!;
    const ctx = createFakeContext(4510, "sess_deep_link");
    const createArtifact = ctx.store.createArtifact.bind(ctx.store);
    vi.spyOn(ctx.store, "createArtifact").mockImplementation(async (input) => {
      ctx.setLivePort(4520);
      return await createArtifact(input);
    });
    const tryElicit = vi.fn(async () => "approve" as const);
    ctx.helpers.tryElicit = tryElicit;
    ctx.helpers.getPassiveFeedback = async () => {
      ctx.setLivePort(4530);
      return "";
    };

    const approved = await codeChange.run(ctx);
    expect(tryElicit).toHaveBeenCalledWith(expect.stringContaining("http://localhost:4520"));
    expect(approved.content[0].text).toContain("Code change approved");
    expect(approved.structuredContent).toMatchObject({
      artifactId: expect.stringMatching(/^art_/),
      companionUrl: "http://localhost:4530/?session=sess_deep_link",
      artifactUrl: `http://localhost:4530/?session=sess_deep_link&artifact=${approved.structuredContent?.artifactId}`,
    });
  });

  it("refreshes the first-call onboarding hint port after a recovered MCP write", async () => {
    const fx = withGlobalStore("dp-first-hint-port-");
    try {
      const store = fx.track(new FileStore(fx.dir, "sess_hint_recovery"));
      let livePort = 4100;
      store.getLivePort = () => livePort;

      const builtHint = await buildFirstCallHint(store, livePort);
      expect(builtHint).toContain("http://localhost:4100");
      expect(refreshFirstCallHintPort(builtHint, 4100, 4250)).toContain("http://localhost:4250");
      expect(refreshFirstCallHintPort(builtHint, 4100, 4250)).not.toContain("http://localhost:4100");

      const unsetHint = await buildFirstCallHint(store, 0);
      expect(unsetHint).toContain("hasn't reported its port yet");
      expect(refreshFirstCallHintPort(unsetHint, 0, 4250)).toContain("http://localhost:4250");

      const origCreate = store.createArtifact.bind(store);
      store.createArtifact = async (input) => {
        livePort = 4250;
        return origCreate(input);
      };

      const { server } = createMcpServer(store, () => {}, 4100);
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await server.connect(serverTransport);
      const client = new Client({ name: "hint-port-test", version: "1.0" });
      await client.connect(clientTransport);

      // Malformed first call keeps the first-success latch armed.
      const invalid = await client.callTool({ name: "present_findings", arguments: { title: "Bad" } });
      expect(invalid.isError).toBe(true);
      expect((invalid as any)._meta?.code).toBe("INPUT_VALIDATION_FAILED");

      // Next valid call recovers the daemon live port mid-flight; both receipt and hint use 4250.
      const res = await client.callTool({
        name: "present_findings",
        arguments: {
          title: "Recovered port check",
          summary: "Verifies receipt and onboarding hint share the recovered live port.",
          findings: [{
            category: "correctness",
            title: "Port drift",
            detail: "Onboarding hint previously kept startup port.",
            evidence: [{
              filePath: "src/mcp/server.ts",
              lineStart: 1,
              lineEnd: 2,
              snippet: "firstCallHint",
              explanation: "Rewrites header port before delivery.",
            }],
            significance: "medium",
            recommendation: "Refresh header port on delivery.",
          }],
        },
      });
      expect(res.isError).toBeUndefined();
      const blocks = (res.content as Array<{ type: string; text: string }>) ?? [];
      expect(blocks[0]?.text).toContain("localhost:4250");
      expect(blocks[0]?.text).not.toContain("localhost:4100");
      expect(blocks[1]?.text).toContain("http://localhost:4250");
      expect(blocks[1]?.text).not.toContain("http://localhost:4100");
      expect((res as any).structuredContent).toMatchObject({
        companionUrl: "http://localhost:4250/?session=sess_hint_recovery",
        artifactUrl: `http://localhost:4250/?session=sess_hint_recovery&artifact=${(res as any).structuredContent?.artifactId}`,
      });

      const onboarding = await client.readResource({ uri: "deeppairing://onboarding" });
      expect((onboarding.contents[0] as { text?: string })?.text).toContain("http://localhost:4250");
    } finally {
      fx.dispose();
    }
  });
});
