/**
 * U0.3 + U0.5 — pin the "single review surface" guidance in every present_*
 * tool description.
 *
 * Field bug context: after present_plan, Claude Code ALSO surfaced its
 * native plan-approval prompt. The user accepted in the terminal, the
 * agent proceeded, but the deepPairing artifact stayed `draft` — and the
 * Stop hook then trapped the agent in a check_feedback poll loop because
 * an unresolved draft existed. Two parallel approval surfaces is a
 * footgun; the LLM has to know to suppress the terminal-side one.
 *
 * The fix is in the tool description strings (server.ts) and in the
 * embedded CLAUDE.md protocol (init.ts). These tests pin both so a
 * future "let's clean up the descriptions" PR can't quietly drop the
 * guidance and re-open the bug.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../server.js";
import { FileStore } from "../../store/file-store.js";
import { withGlobalStore, type GlobalStoreFixture } from "../../__tests__/global-store-fixture.js";
import fs from "node:fs";
import path from "node:path";

let fx: GlobalStoreFixture;
let tmpDir: string;
let store: FileStore;
let client: Client;

beforeEach(async () => {
  fx = withGlobalStore("dp-single-surface-");
  tmpDir = fx.dir;
  store = fx.track(new FileStore(tmpDir, "single_surface_session"));
  const { server } = createMcpServer(store, () => {}, 4000);
  const [c, s] = InMemoryTransport.createLinkedPair();
  await server.connect(s);
  client = new Client({ name: "test-client", version: "1.0" });
  await client.connect(c);
});

afterEach(() => {
  fx.dispose();
});

describe("present_* tool descriptions carry single-review-surface guidance (U0.3)", () => {
  async function descFor(name: string): Promise<string> {
    const list = await client.listTools();
    const tool = list.tools.find((t) => t.name === name);
    if (!tool) throw new Error(`Tool ${name} not found in ListTools response`);
    return tool.description ?? "";
  }

  it("present_findings tells the LLM to use the companion UI as the only review surface", async () => {
    const d = await descFor("present_findings");
    expect(d).toMatch(/SINGLE REVIEW SURFACE/i);
    expect(d).toMatch(/companion UI/i);
    expect(d).toMatch(/check_feedback/i);
  });

  it("present_options tells the LLM not to also list options in chat / terminal", async () => {
    const d = await descFor("present_options");
    expect(d).toMatch(/SINGLE REVIEW SURFACE/i);
    expect(d).toMatch(/companion UI/i);
  });

  it("present_spec tells the LLM not to re-paste in chat or ask in-terminal", async () => {
    const d = await descFor("present_spec");
    expect(d).toMatch(/SINGLE REVIEW SURFACE/i);
  });

  it("present_plan tells the LLM that this REPLACES ExitPlanMode (the dual-prompt bug)", async () => {
    const d = await descFor("present_plan");
    expect(d).toMatch(/SINGLE REVIEW SURFACE/i);
    expect(d).toMatch(/ExitPlanMode/);
    expect(d).toMatch(/REPLACES/);
  });

  it("present_code_change tells the LLM not to also paste the diff into chat", async () => {
    const d = await descFor("present_code_change");
    expect(d).toMatch(/SINGLE REVIEW SURFACE/i);
  });

  // #190 — the default-mode flip. Batched present_changeset is the default code
  // surface; present_code_change is the single-file EXCEPTION, and log_reasoning
  // is demoted to sparingly (concept-naming lives in the debrief). These pins
  // encode the NEW cadence (they replaced the old per-edit-checkpoint pins).
  it("present_code_change is described as the single-file EXCEPTION (batched changeset is the default)", async () => {
    const d = await descFor("present_code_change");
    expect(d).toMatch(/SINGLE-file/i);
    expect(d).toMatch(/exception/i);
    expect(d).toMatch(/present_changeset/);
    // The old per-edit-every-write mandate is gone.
    expect(d).not.toMatch(/REQUIRED BEFORE EACH/i);
  });

  it("log_reasoning is demoted to sparingly (standalone reasoning), not the per-edit default", async () => {
    const d = await descFor("log_reasoning");
    expect(d).toMatch(/sparingly/i);
    expect(d).toMatch(/standalone/i);
    expect(d).toMatch(/present_debrief/);
    expect(d).not.toMatch(/REQUIRED BEFORE EACH/i);
  });

  it("#190 — present_debrief is described as the primary comprehension surface, ended once per feature", async () => {
    const d = await descFor("present_debrief");
    expect(d).toMatch(/primary comprehension surface/i);
    expect(d).toMatch(/END EVERY feature/i);
    expect(d).toMatch(/decisionsMade/);
    expect(d).toMatch(/needsYourEyes/);
  });

  it("#190 A2 — present_explainer is described as a read-only walk-through of how code WORKS, distinct from findings/debrief", async () => {
    const d = await descFor("present_explainer");
    expect(d).toMatch(/SINGLE REVIEW SURFACE/i);
    expect(d).toMatch(/walk-through/i);
    // Names WHEN to reach for it vs the two surfaces it's easy to confuse.
    expect(d).toMatch(/code archaeology|onboarding/i);
    expect(d).toMatch(/present_findings/);
    expect(d).toMatch(/present_debrief/);
    // It carries the required-core content fields.
    expect(d).toMatch(/overview/);
    expect(d).toMatch(/sections/);
  });

  // X8 — descriptions must use the Summary / Schema note / Workflow
  // structure so the LLM can scan rather than read linearly. Round-2 MCP
  // review flagged that wall-of-text descriptions risk being tuned out.
  // These tests pin the section markers + a generous length cap so a
  // future "let me add a paragraph" addition gets caught.
  const STRUCTURED_TOOLS = [
    "present_findings",
    "present_options",
    "present_spec",
    "present_plan",
    "present_code_change",
    "log_reasoning",
  ];

  it("X8 — every present_* (and log_reasoning) carries Schema note + Workflow sections", async () => {
    for (const name of STRUCTURED_TOOLS) {
      const d = await descFor(name);
      expect(d, `${name} should have a Schema note section`).toMatch(/Schema note:/i);
      expect(d, `${name} should have a Workflow section`).toMatch(/Workflow:/i);
    }
  });

  it("X8 — descriptions stay under a 700-char cap (was ~1100+ pre-X8)", async () => {
    for (const name of STRUCTURED_TOOLS) {
      const d = await descFor(name);
      expect(d.length, `${name} description is ${d.length} chars; cap is 700`).toBeLessThanOrEqual(700);
    }
  });

  it("X8 — Schema note references INPUT_VALIDATION_FAILED so the LLM knows the failure mode", async () => {
    // INPUT_VALIDATION_FAILED is what gets returned by validate-tool-input.ts.
    // Naming it in the description makes the contract explicit.
    for (const name of ["present_findings", "present_options", "present_spec", "present_plan", "present_code_change", "log_reasoning"]) {
      const d = await descFor(name);
      expect(d, `${name} should mention INPUT_VALIDATION_FAILED`).toMatch(/INPUT_VALIDATION_FAILED/);
    }
  });
});

describe("embedded CLAUDE.md protocol carries the same guidance (U0.5 + V3)", () => {
  // The init flow seeds CLAUDE.md with the deepPairing protocol so the agent
  // follows it on every session. The tool descriptions pin the LLM-visible
  // surface; this pins the human-readable / system-prompt-equivalent surface.
  it("init.ts EMBEDDED_PROTOCOL contains the Single Review Surface section", async () => {
    const initSrc = fs.readFileSync(
      path.resolve(import.meta.dirname, "../../cli/init.ts"),
      "utf-8",
    );
    expect(initSrc).toMatch(/## Single Review Surface/);
    expect(initSrc).toMatch(/ExitPlanMode/);
    expect(initSrc).toMatch(/Stop hook/);
  });

  // #771 — EMBEDDED_PROTOCOL aligns with #190's batched changeset/debrief cadence
  // (replacing the retired per-edit-checkpoint mandate while keeping the
  // documented single-file surgical exception and PostToolUse receipt note).
  it("init.ts EMBEDDED_PROTOCOL carries the batched changeset + debrief cadence and single-fix exception (#771)", async () => {
    const initSrc = fs.readFileSync(
      path.resolve(import.meta.dirname, "../../cli/init.ts"),
      "utf-8",
    );
    expect(initSrc).toMatch(/## Cadence — Decisions Real-Time, Comprehension Batched/);
    expect(initSrc).toMatch(/present_changeset/);
    expect(initSrc).toMatch(/present_debrief/);
    expect(initSrc).toMatch(/present_page/);
    expect(initSrc).toMatch(/single-file, no-decision,?\s+surgical\s+fix/i);
    expect(initSrc).toMatch(/\*\*sparingly\*\*/);
    expect(initSrc).toMatch(/PostToolUse hook/);
    expect(initSrc).not.toMatch(/## Per-Edit Checkpoint/);
  });

  // Fix A + B — comment-reply mirror + decision-revision sections.
  it("init.ts EMBEDDED_PROTOCOL tells the agent to mirror comment replies via answer_question (Fix A)", async () => {
    const initSrc = fs.readFileSync(
      path.resolve(import.meta.dirname, "../../cli/init.ts"),
      "utf-8",
    );
    expect(initSrc).toMatch(/## Replying to Human Comments/);
    expect(initSrc).toMatch(/answer_question/);
    expect(initSrc).toMatch(/invisible to the conversation rail/);
  });

  it("init.ts EMBEDDED_PROTOCOL has a Decision Revision Requests section (Fix B)", async () => {
    const initSrc = fs.readFileSync(
      path.resolve(import.meta.dirname, "../../cli/init.ts"),
      "utf-8",
    );
    expect(initSrc).toMatch(/## Decision Revision Requests/);
    expect(initSrc).toMatch(/sectionId.*decision_revision_requested/);
    expect(initSrc).toMatch(/revise_artifact/);
    expect(initSrc).toMatch(/mode="supersede"/);
  });

  it("init.ts EMBEDDED_PROTOCOL has a Continuing Threads section (reply follow-ups)", async () => {
    const initSrc = fs.readFileSync(
      path.resolve(import.meta.dirname, "../../cli/init.ts"),
      "utf-8",
    );
    expect(initSrc).toMatch(/## Continuing Threads/);
    expect(initSrc).toMatch(/parentCommentId/);
    expect(initSrc).toMatch(/answer_question.*AGAIN/);
    expect(initSrc).toMatch(/Do NOT start a new\s+top-level comment/i);
  });
});
