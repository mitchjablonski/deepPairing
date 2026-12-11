/**
 * #866 review — what the human sees BEFORE approving a proposal that matched a
 * stance only in a removing/replacing context.
 *
 * The inline quick-approve prompt (MCP elicitation, opt-in via
 * DEEPPAIRING_TERMINAL_APPROVE) shows only "Apply …? Accept to approve", so it
 * can't carry the stance caution. A cautioned proposal must therefore never
 * reach that prompt: it goes to full review in the companion, whose preflight
 * trace (breadcrumb) names the stance. An uncautioned one still gets the
 * prompt (control).
 *
 * Real MCP client ↔ server over an in-memory transport, a real FileStore, and
 * a client elicitation handler that records every prompt and accepts it.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { createMcpServer } from "../server.js";
import { FileStore } from "../../store/file-store.js";
import { withGlobalStore, type GlobalStoreFixture } from "../../__tests__/global-store-fixture.js";

const STANCE = "global mutable state";

let fx: GlobalStoreFixture;
let store: FileStore;
let client: Client;
let prompts: string[];
let broadcasts: any[];
let savedEnv: string | undefined;

beforeEach(async () => {
  savedEnv = process.env.DEEPPAIRING_TERMINAL_APPROVE;
  process.env.DEEPPAIRING_TERMINAL_APPROVE = "1";
  fx = withGlobalStore("dp-866-caution-");
  store = fx.track(new FileStore(fx.dir, "test_session"));
  store.recordRejectedApproach({ description: STANCE, concept: STANCE, reason: "hard to test" });
  prompts = [];
  broadcasts = [];
  const { server } = createMcpServer(store, (e) => broadcasts.push(e), 4000);
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  client = new Client({ name: "test-client", version: "1.0" }, { capabilities: { elicitation: {} } });
  client.setRequestHandler(ElicitRequestSchema, async (req) => {
    prompts.push(String(req.params.message));
    return { action: "accept", content: { approve: true } };
  });
  await client.connect(ct);
});

afterEach(() => {
  if (savedEnv === undefined) delete process.env.DEEPPAIRING_TERMINAL_APPROVE;
  else process.env.DEEPPAIRING_TERMINAL_APPROVE = savedEnv;
  fx.dispose();
});

const text = (r: any) => (r.content as Array<{ text: string }>).map((c) => c.text).join("\n");
const traceOf = () => broadcasts.find((b) => b.type === "preflight_trace_recorded")?.trace;

describe("#866 a negation caution is shown before any approval", () => {
  it("control: an unrelated small edit still gets the inline Accept prompt", async () => {
    const r = await client.callTool({ name: "present_code_change", arguments: {
      filePath: "src/config.ts", changeType: "modify", before: "let a = 1;", after: "const a = 1;", reasoning: "Make a const",
    } });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("Apply modify to src/config.ts?");
    expect(text(r)).toContain("Code change approved");
  });

  it("present_code_change: no inline prompt; full review, and the trace names the stance first", async () => {
    const r = await client.callTool({ name: "present_code_change", arguments: {
      filePath: "src/config.ts", changeType: "modify", before: "let config = {};", after: "export function loadConfig() { return {}; }",
      reasoning: "Remove global mutable state from the config loader",
    } });
    expect(r.isError).toBeFalsy();
    expect(prompts).toEqual([]); // nothing to Accept before the caution is seen
    const t = text(r);
    expect(t).toContain("presented for review");
    expect(t).not.toContain("Code change approved");
    expect(t).toContain("Stance check (not a block)");
    // The companion's review surface (breadcrumb) carries the caution with the
    // artifact, before the human acts on it.
    expect(traceOf()?.nearMisses).toContainEqual(expect.objectContaining({ concept: STANCE, negated: true }));
    const art = (await store.getArtifacts()).find((a) => a.type === "code_change")!;
    expect(art.status).not.toBe("approved");
  });

  it.each([
    ["present_findings", { title: "Config audit", summary: "Remove global mutable state from config.", findings: [{ category: "design", detail: "One module-level object.", significance: "medium" }] }],
    ["present_plan", { title: "Config plan", steps: [{ description: "Remove global mutable state from config", reasoning: "testability" }], estimatedChanges: 1 }],
    ["present_spec", { title: "Config spec", objective: "Remove global mutable state from config", requirements: [{ id: "R1", statement: "Config is passed explicitly", rationale: "testability", acceptanceCriteria: ["no module-level config"] }] }],
  ])("%s: no inline prompt for a cautioned proposal", async (tool, args) => {
    const r = await client.callTool({ name: tool, arguments: args });
    expect(r.isError, text(r)).toBeFalsy();
    expect(prompts).toEqual([]);
    expect(text(r)).toContain("Stance check (not a block)");
  });
});
