import { PAGE_AUTHORING_TOOL_NOTE } from "../page-authoring.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
  ListPromptsRequestSchema,
  GetPromptRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { MAX_BRIEF_REF_ARTIFACT_ID_LENGTH } from "@deeppairing/shared";
import type { IStore } from "../store/store-interface.js";
import { buildFirstCallHint, refreshFirstCallHintPort } from "./first-call-hint.js";
import {
  tryElicit as tryElicitHelper,
  preflightRejectedApproaches as preflightHelper,
  type PreflightOpts,
  SessionNameLatch,
  getPassiveFeedback as getPassiveFeedbackHelper,
  PresentIdempotencyRegistry,
} from "./tool-helpers.js";
import { handleLogReasoning } from "./tools/log-reasoning.js";
import { handleExportSession } from "./tools/export-session.js";
import { handlePresentFindings } from "./tools/present-findings.js";
import { handlePresentOptions } from "./tools/present-options.js";
import { handleCheckFeedback } from "./tools/check-feedback.js";
import { handleAnswerQuestion } from "./tools/answer-question.js";
import { handleUpdatePlanProgress } from "./tools/update-plan-progress.js";
import { handleReviseArtifact } from "./tools/revise-artifact.js";
import { handleWithdrawArtifact } from "./tools/withdraw-artifact.js";
import { handlePostPrReview } from "./tools/post-pr-review.js";
import { handlePresentSpec } from "./tools/present-spec.js";
import { handlePresentPlan } from "./tools/present-plan.js";
import { handlePresentCodeChange } from "./tools/present-code-change.js";
import { handlePresentChangeset } from "./tools/present-changeset.js";
import { handlePresentDebrief } from "./tools/present-debrief.js";
import { handlePresentExplainer } from "./tools/present-explainer.js";
import { handlePresentPage } from "./tools/present-page.js";
import { handleRecall } from "./tools/recall.js";
import { handleRecordStance, RECORD_STANCE_DESCRIPTION } from "./tools/record-stance.js";
import { handleGetCompanionUrl } from "./tools/get-companion-url.js";
import type { ToolContext, ToolResult, ToolState } from "./tools/types.js";
import { feedbackStoreView, liveReservations, parseFeedbackFilter } from "./tools/feedback-ownership.js";
import { SERVER_VERSION } from "../version.js";
import { BASE_PORT } from "../project-root.js";

/**
 * U0.2 — schema for the quick-approve elicitation form.
 *
 * Field bug it closes: an empty `properties: {}` schema let the elicitation
 * render as a bare "OK" prompt. Some Claude Code surfaces auto-accept that
 * on plain Enter, even when the user was typing a comment intended for the
 * companion UI. The artifact silently flipped to `approved` mid-conversation.
 *
 * Requiring a real `approve: boolean` field forces the user to deliberately
 * tick "approve" before we treat the result as an approval. Anything else —
 * Enter-through, decline, cancel, malformed payload — falls through to the
 * companion-UI review path.
 */
// X4 — elicitation schema + decision helper extracted to mcp/elicit.ts so
// tool-helpers and per-tool handlers can import them without circular deps
// through this file. Re-exported for any external consumer that imported
// from server.ts directly (preserves the public surface).
export { ELICIT_APPROVE_SCHEMA, decideElicitResponse } from "./elicit.js";

// U5 — pre-flight matching rules and orchestration moved to
// preflight-validator.ts so they're testable without spinning up the
// MCP harness. matchesGlob is re-exported from there for any caller
// that imported it from this module historically.
import { matchesGlob as _matchesGlob } from "./preflight-validator.js";
import { TOOL_INPUT_SCHEMAS, toMcpInputSchema, formatHandlerError } from "./validate-tool-input.js";
export const matchesGlob = _matchesGlob;

const REVIEW_ANCHOR_OUTPUT_PROPERTIES = {
  lineEnd: { type: "integer", description: "Inclusive last line of a multi-line review selection." },
  stepIndex: { type: "integer", description: "Zero-based index of the plan step or spec position." },
  evidenceIndex: { type: "integer", description: "Zero-based evidence index within the finding." },
  alternativeIndex: { type: "integer", description: "Zero-based index of the reasoning alternative." },
  visualId: { type: "string", description: "Stable ID of the visual the feedback targets." },
};

/** #680 slice 2 — check_feedback's structured mirror of a page comment's anchor
 *  (see describeHtmlAnchor in check-feedback-delivery.ts). */
const HTML_ANCHOR_OUTPUT_SCHEMA = {
  type: "object" as const,
  description: "Page artifacts — where on the page this comment points: kind (element|text|cell|diagram-node|link), CSS locator, quoted text (+ prefix/suffix), table header names for a cell, Mermaid nodeId, link href, the section it sits in (nearest heading + id), and the page version it was made on. Find the spot in the HTML you authored.",
  properties: {
    kind: { type: "string", enum: ["element", "text", "cell", "diagram-node", "link"] },
    locator: { type: "string" },
    quote: { type: "string" },
    prefix: { type: "string" },
    suffix: { type: "string" },
    table: { type: "object", properties: { row: { type: "string" }, col: { type: "string" } } },
    nodeId: { type: "string" },
    href: { type: "string" },
    version: { type: "number" },
    section: {
      type: "object",
      description: "Which part of the page the spot is in: the nearest preceding heading's text and the nearest ancestor (or that heading's) id.",
      properties: { heading: { type: "string" }, id: { type: "string" } },
    },
  },
};

type BroadcastFn = (event: any) => void;

/**
 * C6b — ONE definition of the `visuals[]` item schema. It was inlined three
 * times (options / spec / plan) and had already drifted: the options copy
 * advertised a SLIM subset (no file_map/prototype/annotated_code fields) even
 * though the shared PlanVisualSchema validator accepts the full shape
 * everywhere. Tracked follow-up: derive this whole object from the shared Zod
 * schema via z.toJSONSchema (needs the field descriptions ported to
 * .describe() first).
 */

export function createMcpServer(store: IStore, broadcast: BroadcastFn, port = BASE_PORT, hintEnv: { projectRoot?: string } = {}) {
  // #624 — supplied by standalone from the same root used to bind the daemon.
  // No cwd fallback: library/test callers without a binding make no diagnostic
  // claim about a potentially unrelated local project's team file.
  const server = new Server(
    { name: "deeppairing", version: SERVER_VERSION },
    {
      // HH10 — declare listChanged so MCP clients know to listen for
      // notifications/resources/list_changed and re-call resources/list
      // when fired. Pre-HH10 every present_* handler minted a new
      // deeppairing://artifact/{id} resource, but the agent had no
      // protocol-level signal that the list had moved — long-running
      // sessions never saw new resources unless they speculatively
      // re-listed.
      // III12 — declare `prompts` capability. We ship one prompt
      // (`recall`) as an agent-invocable slash-style query instead of a
      // 13th tool. The `recall` tool stays for now (programmatic agent
      // calls); the prompt is the surface a user types into the host
      // chat ("/recall pay-per-request hosting"). This is the right
      // shape for the use case and reclaims attention budget in MCP
      // clients with hard tool-count caps.
      capabilities: { tools: {}, resources: { listChanged: true }, prompts: {} },
    },
  );

  // --- List Tools ---
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: "present_findings",
        annotations: { title: "Present findings", readOnlyHint: false, destructiveHint: false, openWorldHint: false },
        description:
          `Present research findings as a structured artifact in the companion UI (${port ? `localhost:${port}` : ""}). Each finding carries evidence, category, significance, severity, a \`concept\`, and optional \`visuals[]\`.` +
          `\n\nSchema note: \`findings\` is an array of objects (NOT a string). Required per-finding: category, detail, significance. Name each finding's \`concept\` ({name, oneLineExplanation?}) — the PREFERRED place to name a pattern (ahead of log_reasoning). Non-code passages (no file:line) anchor via a \`locator\`. INPUT_VALIDATION_FAILED on mismatch (bad path + example).` +
          `\n\nWorkflow: SINGLE REVIEW SURFACE — the companion UI is the only review surface. Don't paste findings in chat; call check_feedback for the verdict.`,
        // D4 — derived from the validator's zod shape (validate-tool-input.ts);
        // advertisement and validation can no longer drift.
        inputSchema: toMcpInputSchema(TOOL_INPUT_SCHEMAS.present_findings),
      },
      {
        name: "present_options",
        annotations: { title: "Present options", readOnlyHint: false, destructiveHint: false, openWorldHint: false },
        description:
          "Present 2–4 options to choose from. Lead with the consequence: today vs after, who's affected, what a wrong pick costs (one concrete failure), what's open. Give a recommendation and a credible alternative, each with its downside; implementation detail last. Each option SHOULD name a `concept` ({name, oneLineExplanation?, suggestedAliases?}) so rejections compound." +
          "\n\nSchema note: `options` is an array of 2–4 objects. INPUT_VALIDATION_FAILED on mismatch." +
          "\n\nWorkflow: SINGLE REVIEW SURFACE — your pair picks, asks why or sends a new constraint in the companion UI, not chat; a recommendation is never consent. Call check_feedback. stakes='high' for hard-to-reverse calls (schema/auth/infra).",
        // D4 — derived from the validator's zod shape (validate-tool-input.ts);
        // advertisement and validation can no longer drift.
        inputSchema: toMcpInputSchema(TOOL_INPUT_SCHEMAS.present_options),
      },
      {
        name: "present_spec",
        annotations: { title: "Present spec", readOnlyHint: false, destructiveHint: false, openWorldHint: false },
        description:
          "Present a feature spec — objective, requirements (rationale + acceptance criteria), optional design, tasks and edge paths, before code. Lead with today vs after and the cost of getting it wrong; make the agreed failure case a testable requirement." +
          "\n\nSchema note: `requirements` is a non-empty array of `{id, statement, rationale, acceptanceCriteria}`. `visuals[]` (encouraged): stable `id`, `kind`, `title`. `edgePaths[]`: `{id, path, risk, handling?}` for states, call paths, untrusted inputs, inert modes. INPUT_VALIDATION_FAILED on mismatch." +
          "\n\nWorkflow: SINGLE REVIEW SURFACE — your pair reviews requirements in the companion UI, not chat. Call check_feedback for the verdict.",
        // D4 — derived from the validator's zod shape (validate-tool-input.ts);
        // advertisement and validation can no longer drift.
        inputSchema: toMcpInputSchema(TOOL_INPUT_SCHEMAS.present_spec),
      },
      {
        name: "present_plan",
        annotations: { title: "Present plan", readOnlyHint: false, destructiveHint: false, openWorldHint: false },
        description:
          "Present an implementation plan: steps with file changes and before/after previews. Open with what will behave differently and what a wrong step costs. Approval covers the approach; the implementation stays untested until checked." +
          "\n\nSchema note: `steps` needs `description` + `reasoning` each. `visuals[]` (encouraged): each a stable `id` (keep across revisions), a `kind` (diagram/file_map/doc_map/prototype/annotated_code; see inputSchema), and `title`. INPUT_VALIDATION_FAILED on mismatch." +
          "\n\nWorkflow: SINGLE REVIEW SURFACE — this REPLACES Claude Code's native plan approval: do NOT call ExitPlanMode after present_plan. Your pair approves in the companion UI; call check_feedback for the verdict.",
        // D4 — derived from the validator's zod shape (validate-tool-input.ts);
        // advertisement and validation can no longer drift.
        inputSchema: toMcpInputSchema(TOOL_INPUT_SCHEMAS.present_plan),
      },
      {
        name: "log_reasoning",
        annotations: { title: "Log reasoning", readOnlyHint: false, destructiveHint: false, openWorldHint: false },
        description:
          "Log a STANDALONE piece of reasoning worth interrupting for (a surprising tradeoff, a non-obvious constraint) before you act. Use SPARINGLY — do NOT stream a card per step; for a feature, concept-naming now lives in present_debrief's sections[].concepts." +
          "\n\nSchema note: required: `action`, `reasoning`. Name the underlying concept in `concept` ({name, oneLineExplanation?, suggestedAliases?}) whenever one applies — that's the human's learning lever. INPUT_VALIDATION_FAILED on mismatch." +
          "\n\nWorkflow: sparingly, for genuinely standalone reasoning — NOT a per-edit default. Kept functional for back-compat; end features with present_debrief instead. Don't just chat-explain.",
        // D4 — derived from the validator's zod shape (validate-tool-input.ts);
        // advertisement and validation can no longer drift.
        inputSchema: toMcpInputSchema(TOOL_INPUT_SCHEMAS.log_reasoning),
      },
      {
        name: "check_feedback",
        annotations: { title: "Check feedback", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
        description:
          "Poll for the human's response to artifacts you've presented. The human responds in the companion UI; this tool waits up to 30s and returns status + any comments / decisions / plan verdicts." +
          "\n\n`waitFor` scopes which artifact-STATUS signal wakes the long-poll: 'decision' wakes on a resolved present_options, 'plan_review' on a plan status transition, 'artifact_status' on any artifact status change, 'comments'/'any' (default) on any feedback. A narrow scope ignores unrelated status transitions while you wait for the one you presented — but a human COMMENT (or question) ALWAYS wakes the poll and is ALWAYS returned regardless of scope: human input is never swallowed. So after present_options with waitFor='decision', a human who comments instead of picking is surfaced immediately (with the decision still flagged pending), not left polling forever." +
          "\n\nSubagents share this session: pass `presentedBy` (the same label you gave your present_* calls) and/or `artifactIds` to receive and consume ONLY the feedback on your own artifacts; everything else stays for its owner or the coordinator's unfiltered poll. While a filtered poller is live (polling, or polled in the last 60s) the unfiltered poll leaves its feedback alone and says so (`heldBackFor`, status 'held' instead of 'proceed'); once it stops polling, that feedback reaches the unfiltered poll. Delivery is at-least-once: every item carries a stable id (comment `id`, `decisionId`), and an item from a poll that errored or was cancelled comes back on the next poll with the same id — skip any id you already acted on.",
        inputSchema: {
          type: "object" as const,
          properties: {
            waitFor: {
              type: "string",
              enum: ["any", "comments", "decision", "plan_review", "artifact_status"],
              description: "Scope the poll to a specific feedback type. Default 'any'.",
            },
            presentedBy: {
              type: "string",
              description: "Only feedback on artifacts presented with this presentedBy label (yours). Omit for the coordinator's unfiltered poll.",
            },
            artifactIds: {
              type: "array",
              items: { type: "string" },
              description: "Only feedback on these artifacts (and their revisions).",
            },
          },
        },
        // B3 — machine-readable mirror of the prose response (structuredContent).
        // Clients that support structured tool output can branch on `status` /
        // `suggestedAction` instead of prose-parsing the status blob.
        outputSchema: {
          type: "object" as const,
          properties: {
            status: {
              type: "string",
              enum: ["feedback", "waiting", "proceed", "held"],
              description: "feedback = something to act on below; waiting = reviews still pending; proceed = clear; held = (#533) nothing else owed, but feedback is held for a live subagent's own filtered poll (see heldBackFor/held) — not clear, poll again.",
            },
            suggestedAction: {
              type: "string",
              description: "The next action to take. Present on the 'proceed' hot path; on busy polls the full text rides the prose preamble instead (M3 dedup).",
            },
            companionUrl: { type: "string", description: "I7 — the LIVE companion UI URL (daemon's real bound port). Give the human THIS exact URL; never guess a default like Vite's 5173." },
            serverVersion: { type: "string", description: "V-fix — the running deepPairing server version (same constant as MCP serverInfo). Read it to tell at a glance whether you're on stale code." },
            waitFor: { type: "string", description: "Present on a scoped still-waiting response." },
            filter: { type: "object", description: "#533 — echo of the presentedBy/artifactIds filter on a filtered poll." },
            heldBackFor: { type: "array", items: { type: "string" }, description: "#533 — live presenter labels whose feedback this unfiltered poll left for them." },
            held: { type: "array", items: { type: "object" }, description: "#533 — per held-back consumer: label, counts, and releaseInSec (or inFlight)." },
            ackFailed: { type: "boolean", description: "#533 — acknowledging this delivery failed; items may be re-delivered with the same ids." },
            summary: {
              type: "object",
              properties: {
                totalArtifacts: { type: "number" },
                approved: { type: "number" },
                pending: { type: "number" },
                newComments: { type: "number" },
                autonomy: { type: "string" },
              },
            },
            pendingArtifacts: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  id: { type: "string" },
                  type: { type: "string" },
                  title: { type: "string" },
                  // #171/#175 — changeset per-file disposition.
                  reviewState: { type: "object", description: "Changeset only — per-file disposition keyed by path ('reviewed'|'needs_changes'; legacy 'skipped' tolerated)." },
                  reviewReasons: { type: "object", description: "Changeset only — reasons for needs_changes files, keyed by path." },
                  filesReviewed: { type: "number", description: "Changeset only — count of files with a disposition (reviewed or needs_changes)." },
                  filesTotal: { type: "number", description: "Changeset only — total files in the changeset." },
                },
              },
            },
            questions: {
              type: "array",
              description: "Unanswered human questions — answer via answer_question with the commentId.",
              items: {
                type: "object",
                properties: {
                  commentId: { type: "string" },
                  artifactId: { type: "string" },
                  content: { type: "string" },
                  lineStart: { type: "number" },
                  findingIndex: { type: "number" },
                  ...REVIEW_ANCHOR_OUTPUT_PROPERTIES,
                  // #171 — changeset file dimension + cross-file anchors.
                  filePath: { type: "string", description: "Changeset only — the file this line comment targets." },
                  anchors: { type: "array", description: "Cross-file thread — 2+ {filePath, lineStart, lineEnd?} anchors.", items: { type: "object", properties: { filePath: { type: "string" }, lineStart: { type: "number" }, lineEnd: { type: "number" } } } },
                  // #140 — region-anchored diagram comment: the node labels it
                  // covers (textual; ids/rect are deliberately omitted).
                  region: { type: "object", properties: { labels: { type: "array", items: { type: "string" } } } },
                  // #680 slice 2 — see comments.items.htmlAnchor.
                  htmlAnchor: HTML_ANCHOR_OUTPUT_SCHEMA,
                },
              },
            },
            comments: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  id: { type: "string" },
                  artifactId: { type: "string" },
                  kind: { type: "string", enum: ["directive", "comment", "suggestion"] },
                  content: { type: "string" },
                  suggestion: { type: "string" },
                  filePath: { type: "string" },
                  lineStart: { type: "number" },
                  findingIndex: { type: "number" },
                  ...REVIEW_ANCHOR_OUTPUT_PROPERTIES,
                  // #171 — cross-file thread anchors (a changeset comment binding 2+ locations).
                  anchors: { type: "array", items: { type: "object", properties: { filePath: { type: "string" }, lineStart: { type: "number" }, lineEnd: { type: "number" } } } },
                  // #140 — see questions.items.region.
                  region: { type: "object", properties: { labels: { type: "array", items: { type: "string" } } } },
                  // #680 slice 2 — the spot on a page artifact this comment points at.
                  htmlAnchor: HTML_ANCHOR_OUTPUT_SCHEMA,
                  // #680 slice 4 — present when the human ruled this spot out: the
                  // phrase now recorded as a rejected stance (content is their reason).
                  ruleOut: { type: "object", properties: { description: { type: "string" } }, description: "Page only — the human ruled this spot out; `description` is now a rejected stance the gate enforces, with `content` as the reason." },
                },
              },
            },
            decisions: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  decisionId: { type: "string" },
                  artifactId: { type: "string" },
                  context: { type: "string" },
                  selectedOptionId: { type: "string" },
                  selectedTitle: { type: "string" },
                  reasoning: { type: "string" },
                  // #572 slice A — the brief pin saved on the decision card.
                  briefRef: { type: "object", description: "#572 — the brief this card was an exception to, from the saved card: artifactId, version (a number, or \"unknown\" when that exact brief is unavailable), status, requirementIds, edgePathIds, and each grain's match. Context only; it authorizes nothing." },
                },
              },
            },
            rejected: {
              type: "array",
              items: { type: "object", properties: { id: { type: "string" }, type: { type: "string" }, title: { type: "string" } } },
            },
            statusChanges: {
              type: "array",
              description: "V-fix — HUMAN-driven draft→terminal transitions (approved/rejected/changes_requested), reported ONCE by artifact id. The observable per-artifact resolution signal (e.g. a superseding v2 draft the human just approved).",
              items: {
                type: "object",
                properties: {
                  id: { type: "string" },
                  type: { type: "string" },
                  title: { type: "string" },
                  status: { type: "string" },
                  previousStatus: { type: "string" },
                  at: { type: "string" },
                },
              },
            },
          },
          // M3 — `suggestedAction` is present on the 'proceed' hot path but
          // DROPPED on busy polls (the prose preamble carries the full text
          // verbatim; `status` + the structured lists carry the machine signal).
          // So only `status` is required.
          required: ["status"],
        },
      },
      {
        name: "present_code_change",
        annotations: { title: "Present code change", readOnlyHint: false, destructiveHint: false, openWorldHint: false },
        description:
          "Present a SINGLE-file code change as a before/after diff with reasoning. Y5: include `concept` ({name, oneLineExplanation?, suggestedAliases?}) — name the pattern so cross-project preflight matches it." +
          "\n\nSchema note: required: `filePath`, `changeType`, `after`, `reasoning`. `concept` strongly preferred. INPUT_VALIDATION_FAILED on mismatch." +
          "\n\nWorkflow: the EXCEPTION, not the default. Use it only for a genuinely single-file, surgical change, or when the human asks to see an edit first. For a change spanning 2+ FILES, batch into present_changeset instead (then end with present_debrief). SINGLE REVIEW SURFACE — companion UI only, don't paste in chat. Call check_feedback for the verdict.",
        // D4 — derived from the validator's zod shape (validate-tool-input.ts);
        // advertisement and validation can no longer drift.
        inputSchema: toMcpInputSchema(TOOL_INPUT_SCHEMAS.present_code_change),
      },
      {
        name: "present_changeset",
        annotations: { title: "Present changeset", readOnlyHint: false, destructiveHint: false, openWorldHint: false },
        description:
          "Present a change that spans 2+ FILES as ONE reviewable artifact — unified diffs per file, per-file review state, and comments that can anchor across files. Use this for multi-file changes (a refactor, a feature touching several modules); a SINGLE-file change stays present_code_change." +
          "\n\nWhen a page explains your own diff, call present_page first, then pass its returned artifact ID as `reviewPageId` here in the same session with the same `presentedBy`. The companion opens the page first. Approving the page never approves the code." +
          "\n\nSchema note: `title` (artifact-level) and `files` are REQUIRED. Each file has `path`, `changeType` ('modified'|'added'|'deleted'), and `hunks` (unified-diff shaped: an optional `header` plus `lines`, each `{ kind: 'ctx'|'add'|'del', content, oldLine?, newLine? }`). Give it a one-line `summary` — what changed, in a sentence — it is the human's WHAT-at-a-glance, rendered above the diff. Also optional: `risks[]` (e.g. 'touches auth') and per-file `stats` ({additions, deletions}). Optional `visuals[]` — DRAW THE BLAST RADIUS: a diagram or file_map of the shape of what this change touches, rendered above the file rail so the human sees the scope before diving into hunks. INPUT_VALIDATION_FAILED on mismatch." +
          "\n\nWorkflow: SINGLE REVIEW SURFACE — the human dispositions each file (looks-right, or needs-changes with a reason) and the whole-changeset verdict is DERIVED (all look-right → approve; any flagged → send those files back for revision). Review happens in the companion UI; don't paste diffs in chat. Non-blocking: it records + returns immediately. Call check_feedback for their per-file disposition, reasons, comments, and verdict — a send-back arrives as a `revised` status with feedback naming which files to revise and why." +
          "\n\nREVIEWING SOMEONE ELSE'S PR (`reviewIntent: 'external'`): when the human was pinged to review a GitHub PR, fetch metadata with `gh pr view <N> --json number,url,headRefName,baseRefName,author,headRefOid`, then feed THE SAME COMMIT'S DIFF in here — one changeset file per changed file, hunks straight from `gh pr diff <N>` — and set `reviewIntent: 'external'` plus `source: { kind: 'github-pr', number, url, headRef, baseRef, author, headSha: headRefOid }`. `headSha` is the immutable commit the human is reviewing: preserve it on every chunk and supply the newly fetched value on any revised/current diff. Never guess it from the branch later; APPROVE without it is refused. That is what puts their colleague's diff on the rich surface: per-hunk comments, walk-me-through per hunk, findings anchored to real lines. Semantics change with the flag and you must honour them: the verdict is the HUMAN'S REVIEW OPINION, not a landing gate — it stays LOCAL until they tell you to post it (post_pr_review), nothing here is on their disk, and you must NOT apply, revise, or 'fix' these files or send yourself back to redraft them. No closing present_debrief is owed for code the pair did not write; the session's output is the posted review. Omit `reviewIntent` for your own work — absent means local, exactly as before." +
          "\n\n`reviewIntent: 'external'` IS AN ASSERTION WITH CONSEQUENCES, and nothing can verify it from here: it exempts the session from the closing-debrief gate and it is what lets post_pr_review send an APPROVE. Set it ONLY for code your pair genuinely did not write (a colleague's PR you fetched with `gh`). Their recorded stances are still weighed against an external diff — you get them back as an ADVISORY on this call rather than a refusal, because a stance about their codebase must not stop you SHOWING them someone else's. Raise any such match with them as a finding with `audience: 'internal'`; it is their private history and it must never be quoted to the PR author.",
        // D4 — derived from the validator's zod shape (validate-tool-input.ts);
        // advertisement and validation can no longer drift.
        inputSchema: toMcpInputSchema(TOOL_INPUT_SCHEMAS.present_changeset),
      },
      {
        name: "present_debrief",
        annotations: { title: "Present debrief", readOnlyHint: false, destructiveHint: false, openWorldHint: false },
        description:
          "At the end of a feature or autonomous run (with one size carve-out — see Workflow), present ONE debrief summarizing what changed and why — this is the primary comprehension surface. It carries the narrative `summary`, an ordered `sections[]` walk (each with a `title`, `body`, optional named `concepts[]`, `evidence[]`, and `changesetRef`/`artifactRefs` linking the underlying artifacts), optional `visuals[]` (the shape of what you built — a diagram carries it faster than prose), `decisionsMade[]` (the calls you made WITHOUT the human — the accountability block), `needsYourEyes[]` (the prioritized review list), `deferred[]` (what you left undone and why), and optional `openQuestions[]`. The human reads it and can ask ANYTHING in the thread." +
          "\n\nSchema note: `title` (artifact-level) and `summary` are REQUIRED; each `sections[]` entry needs a `title`; everything else is optional-tolerant. Put the FULL deliberation IN the content — writing \"details in chat\" is a protocol violation. INPUT_VALIDATION_FAILED on mismatch." +
          "\n\nAccount against a brief (optional): `briefRef: {artifactId}` pins the exact brief version you worked to, and `requirementClaims[]` gives your account per requirement id — `claim` is met / unmet / unknown; met needs `evidence[]` (e.g. `{kind: 'check', ran, outcome, sourceRevision?}`, `{kind: 'source', evidence}`, `{kind: 'artifact', artifactId}`, `{kind: 'observation', text}`), and `notRun` says what you did not run and why. One claim per id; a bad claim refuses the call. Your pair sees these as agent-reported claims, never as acceptance." +
          "\n\nEVIDENCE AGAINST THE REQUEST: for each concern (its claim, or its `needsYourEyes` item when there's no spec), put side by side the agreed criterion, the behavior delivered, the check and its result, the build or revision it covered, the source of the evidence and the remaining risk. Label the source as agent report (you ran it), independent evidence (CI or another reviewer, with its run id), or did not run (`notRun` on a claim; with no spec, write \"did not run\" and the risk into the `needsYourEyes` what/why or a section). If only a plan exists, label the implementation untested. \"Tests passed\" never stands in for the requested behavior, and a pass on an earlier build is not a pass on this one. A green UI check doesn't prove what's stored. A missing check never reads as success, and a plan approval or End never accepts the implementation." +
          "\n\nWorkflow: END EVERY feature/autonomous-run with exactly one present_debrief (revise_artifact to supersede if it changes) — exception: a single-file, no-decision surgical fix closes with its own self-summarizing present_code_change (no separate debrief). SINGLE REVIEW SURFACE — don't re-summarize in chat. Non-blocking: it records + returns immediately. Call check_feedback for their questions, comments, and verdict.",
        // D4 — derived from the validator's zod shape (validate-tool-input.ts);
        // advertisement and validation can no longer drift.
        inputSchema: toMcpInputSchema(TOOL_INPUT_SCHEMAS.present_debrief),
      },
      {
        name: "present_explainer",
        annotations: { title: "Present explainer", readOnlyHint: false, destructiveHint: false, openWorldHint: false },
        description:
          "Present a read-only EXPLAINER: a narrated, ordered walk-through of how something WORKS. Reach for it when the human wants to UNDERSTAND existing code — code archaeology (\"how does auth work here?\"), onboarding a new area, or a spike readout — NOT when you have problems to report (that's present_findings) and NOT to digest a change you just made (that's present_debrief). It carries a `title`, a one-paragraph `overview` (\"what you're about to read\"), an ordered `sections[]` walk (each with a `heading`, markdown `body`, and optional `evidence[]` anchored to real code — filePath/lineStart/lineEnd/snippet/explanation, rendered with per-line commenting), optional `relatedArtifactIds[]` to drill into, and optional `suggestedQuestions[]` that become one-click chips. It also carries optional `visuals[]` (a diagram of the flow you're narrating — the strongest transfer on the surface built to move the world model) and `unknowns[]` (the gaps you could NOT determine, e.g. \"I couldn't tell whether the CLI path is covered — I didn't read cli/init.ts\", each rendered above the fold with a one-click Ask). Deliberately NO problem-framing — no severity, significance, or recommendations; it explains, it doesn't flag." +
          "\n\nSchema note: required: `title`, `overview`, and a non-empty `sections[]` (each section needs a `heading`). Reach for `visuals[]` (a diagram beats paragraphs here) and `unknowns[]` (name what you couldn't verify). Put the FULL explanation IN the content — \"details in chat\" is a protocol violation. INPUT_VALIDATION_FAILED on mismatch." +
          "\n\nScoped drill-in (O1 #229): when check_feedback delivers an explain-intent request raised from the UI's Explain / walk-me-through affordance — the human pointed at a specific changeset hunk, file, or needs-your-eyes item — it carries that scope. Read the scope the request names and scope the explainer to THAT hunk/file/item (a focused walk of just those lines, anchored to that Evidence), NOT a whole-codebase tour. Recognize it by the explain INTENT of the request, not by the button's label (that's UI copy and it moves). The request may carry a structured scope (the artifact, file, and line range the human pointed at) alongside the prose — read it when present, and link relatedArtifactIds from the artifact it names. Pass servedRequestId so it links back and clears. Still pull-first: the human asked; answer exactly what they pointed at, at that grain." +
          "\n\nWorkflow: SINGLE REVIEW SURFACE — the walk-through lives in the companion UI, don't re-narrate it in chat. Non-blocking: it records + returns immediately. The human reads it and can ask ANYTHING in the thread; call check_feedback for their questions and comments.",
        // D4 — derived from the validator's zod shape (validate-tool-input.ts);
        // advertisement and validation can no longer drift.
        inputSchema: toMcpInputSchema(TOOL_INPUT_SCHEMAS.present_explainer),
      },
      {
        name: "present_page",
        annotations: { title: "Present page", readOnlyHint: false, destructiveHint: false, openWorldHint: false },
        description:
          "Present an HTML PAGE you wrote for your pair to review. This is the DEFAULT surface when they ask for a review, and it suits anything that reads best as a page (a comparison table, a mock-up, a diagram-heavy proposal). Optionally give a `title` (inferred from `<title>` or first `<h1>` when omitted; a `path` page also falls back to its filename, while headingless inline `html` requires an explicit title), and EITHER the page inline as `html` OR a `path` to an HTML file inside the project (up to 2 MB; paths outside the project root, including through symlinks, are refused). A `path` page is WATCHED: while it is under review, saving the file records a new version automatically (after ~2s of quiet, at most one per 10s), re-checked against rejection memory; check_feedback reports the new version and any page comments whose text is gone. For such a page, edit the file OR call revise_artifact, not both. Optional `summary` (one or two sentences TO your pair: what the page shows and what you want from them) and `concept` (the named pattern the page proposes, with optional inert `suggestedAliases`, so a reject is remembered against it)." +
          "\n\n" + PAGE_AUTHORING_TOOL_NOTE +
          "\n\nThe rejection gate applies: the page's visible text, title, summary and concept are checked against the approaches your pair has rejected, exactly like the other present_* tools, and a match is refused with their stored reason (REJECTED_APPROACH_BLOCKED). Rework the approach; don't reword the page to slip past it." +
          "\n\nWorkflow: it is a reviewable draft like present_plan or present_findings: your pair approves, requests changes or rejects with a reason. Non-blocking: it records and returns immediately; call check_feedback for the verdict and comments. To ship a new version, revise_artifact with mode 'supersede' and the new page as inline `html`. For a review, lead with one page, then add a structured card only for marks a page can't hold: present_changeset (per file and line), present_options (a choice), present_findings (PR comments). Approving a page never approves code: your own code still needs present_changeset before it lands. Give a review page a neutral title (\"PR #42 review · abc1234\") and no `concept`. Leave the approach and any colon out of the title, because rejecting a page is remembered as an approach not to propose again and the title is what gets matched.",
        inputSchema: toMcpInputSchema(TOOL_INPUT_SCHEMAS.present_page),
      },
      {
        name: "recall",
        annotations: { title: "Recall philosophy", readOnlyHint: true, openWorldHint: false },
        description:
          "Search deepPairing memory.\n\n" +
          "Modes:\n" +
          "- `philosophy` — cross-project stances (avoid/prefer/mixed). Optional `stance` + `source` filters. Empty query lists the whole ledger.\n" +
          "- `sessions` — past artifacts in THIS project. Requires a query.\n" +
          "- `ledger` — cross-project moat digest (shaped/near-misses/blocked counts + top cited stances + seeded). Query ignored.\n" +
          "- `project` — THIS project's enforced stances (what the gate checks), with reason and how each was added. Optional query filters.\n" +
          "- `any` (default) — unions philosophy + sessions, philosophy first. Requires a query (a bare `recall(mode='any')` errors — pass the concept you're about to propose, or use `mode='philosophy'` with an empty query to list the ledger).",
        inputSchema: {
          type: "object" as const,
          properties: {
            query: { type: "string", description: "Free-text query (concept, title, or content substring). Empty string with mode='philosophy' lists the whole ledger; ignored for mode='ledger'." },
            mode: {
              type: "string",
              enum: ["philosophy", "sessions", "ledger", "project", "any"],
              description: "Which layer to search. Default 'any'.",
            },
            stance: {
              type: "string",
              enum: ["avoid", "prefer", "mixed"],
              description: "Only applies when mode='philosophy' — filter to this derived stance.",
            },
            source: {
              type: "string",
              enum: ["user-seeded", "session"],
              description: "Filter to entries with at least one instance from this source. With mode='philosophy', restricts the result list. With mode='ledger', hides the suppressed section (e.g. source='user-seeded' shows only the SEED block + headline counts, with a note about suppressed cited stances). 'user-seeded' = manually pasted via the SeedAffordance; 'session' = recorded during a paired session.",
            },
            limit: { type: "number", description: "Max results (default 20, cap 100)" },
          },
        },
      },
      {
        name: "post_pr_review",
        annotations: { title: "Post PR review", readOnlyHint: false, destructiveHint: false, openWorldHint: true },
        description:
          "Post this session's approved findings as inline comments on a GitHub PR via the `gh` CLI. Only findings with structured evidence (filePath + lineStart) anchor as inline comments; rejected / retracted / superseded artifacts are omitted." +
          "\n\nCall this ONLY when the human has explicitly told you to post (\"post the review\", \"ship the review\"). \"We're done here\" ends the discussion, NOT the review — it is not permission to write into someone else's repository. If it is ambiguous, ask them." +
          "\n\nAUTHORIZATION IS CHECKED, not assumed: before anything reaches GitHub the tool verifies the human's recorded verdicts in the session store. A findings artifact they never ruled on (draft/reviewing/revised) REFUSES the whole post and is named in the error — go and get their verdict, don't try to route around it. Findings they rejected on the card or marked Reject or Needs revision with the finding-level verdict control are excluded automatically. Discussion comments do not authorize a post. Findings marked `audience: \"internal\"` NEVER post at all. An APPROVE — with or without inline comments — requires them to have APPROVED every live external changeset for this exact repository, PR, and immutable `source.headSha`; missing/mixed SHAs or a changed remote head refuse. COMMENT/REQUEST_CHANGES keep all-legacy no-SHA sessions working, but mixed provenance refuses. The outbound `commit_id` is the reviewed SHA, never a guessed current head. GitHub offers no atomic lock between the final head read and POST, so this is bound-commit semantics, not a promise that a push cannot race the read. There is no force flag and no bypass; if it refuses, the answer is a human verdict, not a retry." +
          "\n\nPOSTS ONCE. A landed review is recorded in the session, and a second call for the same PR refuses with the URL of the first — a re-post notifies the author again. If the human explicitly asks you to post again, pass `repost: true`.",
        inputSchema: {
          type: "object" as const,
          properties: {
            pr: {
              type: "string",
              description: "PR number (e.g. '42'), '#42', or a full https://github.com/owner/repo/pull/N URL",
            },
            event: {
              type: "string",
              enum: ["COMMENT", "REQUEST_CHANGES", "APPROVE"],
              description: "The review event type. Default: COMMENT. REQUEST_CHANGES is CHECKED, not trusted: it requires at least one approved finding at severity high or critical, because it blocks the author's merge. Anything outside these three values is refused, not guessed at.",
            },
            owner: { type: "string", description: "Override repo owner (when pr is just a number and you're not in the repo)" },
            repo: { type: "string", description: "Override repo name" },
            repost: {
              type: "boolean",
              description: "Post AGAIN to a PR this session already posted to. Set it ONLY when the human said so in as many words (\"post it again\", \"re-post it\") — a second review notifies the author a second time. Never set it to clear a refusal on your own initiative.",
            },
          },
          required: ["pr"],
        },
      },
      {
        name: "export_session",
        annotations: { title: "Export session", readOnlyHint: true, openWorldHint: false },
        description:
          "Export the current session. Markdown formats: 'pr-description' (PR body), 'pr-comments' (findings as file:line PR comments), 'adr' (architecture decision record), 'full' (complete session), 'replay' (chronological walkthrough), 'learnings' (teaching artifact — concepts named, approaches rejected). " +
          "'html' is different: it WRITES a self-contained shareable page to .deeppairing/exports/ and returns the file path — the session story a colleague who wasn't there can read. Pass `narrative` with it (see the /deeppairing:share command).",
        inputSchema: {
          type: "object" as const,
          properties: {
            format: { type: "string", enum: ["pr-description", "pr-comments", "adr", "full", "replay", "learnings", "html"], description: "Export format" },
            // Q5 — the agentic narrative layer. The page is only comprehensible
            // to an outsider if SOMEONE tells the story; the agent is the only
            // party who saw all of it, so it composes the story and the renderer
            // places it at the top. Ignored by the markdown formats.
            narrative: {
              type: "string",
              description:
                "html only — the story of this session in markdown, written for a colleague who wasn't there: what we set out to do, the forks and why they went the way they did (quote the human's reasons), what was rejected, what shipped. No protocol jargon ('we decided', not 'the artifact was approved').",
            },
            audience: {
              type: "string",
              description: "html only — who this page is for (e.g. 'the backend team', 'a new contributor'). Shown under the title.",
            },
            includeCode: {
              type: "boolean",
              description: "html only — include code bodies (diffs, snippets, before/after). Default true; set false for a sensitive repo (file names and shapes stay, bodies go).",
            },
          },
        },
      },
      {
        // #163 — read-only "where is my review surface" tool. The human's field
        // need: know what port THIS Claude Code session's daemon is on. They can
        // ask you ("what's the URL?") and you answer with the live companionUrl,
        // OR run `!deeppairing port` in the terminal (shared resolver).
        name: "get_companion_url",
        annotations: { title: "Get companion URL", readOnlyHint: true, openWorldHint: false },
        description:
          "Report the deepPairing companion UI port + URL for this project (so the human can open the review surface). Read-only. Returns structuredContent: port, companionUrl, version, running/alive, projectRoot. Give the human the EXACT companionUrl — never guess a default.",
        inputSchema: {
          type: "object" as const,
          properties: {},
        },
        outputSchema: {
          type: "object" as const,
          properties: {
            port: { type: "number", description: "The companion UI port for this session's daemon (or the deterministic port it would bind if not running)." },
            companionUrl: { type: "string", description: "http://localhost:<port> — the exact URL to give the human." },
            version: { type: "string", description: "The running daemon's server version, when reachable." },
            running: { type: "boolean", description: "A daemon.json bound port exists (or this is an active session)." },
            alive: { type: "boolean", description: "The daemon actually responded to a liveness probe." },
            projectRoot: { type: "string", description: "The resolved project root this daemon serves." },
          },
          required: ["port", "companionUrl", "running", "alive", "projectRoot"],
        },
      },
      // III12 — `request_horizon_check` was a 7-line wrapper around
      // `addComment` with intent="question" and a templated prompt. It
      // didn't earn a first-class tool slot. Removed; the workflow is
      // now: agent calls `answer_question` (or just `addComment` with
      // intent="question") with the horizon prompt as the question
      // text. The `deeppairing.md` skill carries the template prompts.
      {
        name: "answer_question",
        annotations: { title: "Answer question", readOnlyHint: false, destructiveHint: false, openWorldHint: false },
        description:
          "Reply to a question comment from the human. Use instead of a plain comment reply so the answer is linked to the question and the UI collapses the pair. Attach `evidence` when the answer points at real code.\n\n#172 — ALSO the response surface for a SUGGESTED EDIT (a comment with a `suggestion`, delivered by check_feedback). You MUST respond: set `suggestionState:\"applied\"` with `appliedInVersion` after you apply the human's code (verbatim or with an extension you name in `answer`), or `suggestionState:\"countered\"` with your reasoning in `answer` (and optional `counterReplacement`). For an INSISTED suggestion, apply it EXACTLY and pass `suggestionState:\"applied\"` + `appliedInVersion` — do not re-argue.",
        inputSchema: {
          type: "object" as const,
          properties: {
            commentId: { type: "string", description: "The id of the question OR suggestion comment to respond to (cmt_...)" },
            answer: { type: "string", description: "Your explanation / reply, in markdown. For a countered suggestion this is the reason you're countering." },
            evidence: {
              type: "array",
              description: "Optional code snippets supporting the answer",
              items: {
                type: "object",
                properties: {
                  filePath: { type: "string" },
                  lineStart: { type: "number" },
                  lineEnd: { type: "number" },
                  snippet: { type: "string" },
                  explanation: { type: "string" },
                },
              },
            },
            suggestionState: {
              type: "string",
              enum: ["applied", "countered"],
              description: "#172 — set ONLY when responding to a suggested edit. 'applied' = the human's edit now ships; 'countered' = you propose a different edit.",
            },
            appliedInVersion: {
              type: "number",
              description: "#172 — required with suggestionState:'applied'. The artifact version (number) that now contains the edit.",
            },
            counterReplacement: {
              type: "string",
              description: "#172 — optional with suggestionState:'countered'. Your alternative code (the human sees it as your counter-proposal).",
            },
          },
          required: ["commentId", "answer"],
        },
      },
      {
        name: "update_plan_progress",
        annotations: { title: "Update plan or spec progress", readOnlyHint: false, destructiveHint: false, openWorldHint: false },
        description:
          "Mark plan steps or spec tasks as in_progress/done/skipped while EXECUTING an approved plan or spec. Call it as you finish each step or task — the companion UI renders a live joint checklist, so your pair watches the build land instead of staring at a spinner. Not for changing the plan or spec itself (use revise_artifact).",
        inputSchema: {
          type: "object" as const,
          properties: {
            artifactId: { type: "string", description: "The plan or spec artifact id (art_...)" },
            updates: {
              type: "array",
              description: "Status changes; indexes are 0-based positions in the plan's steps array or the spec's tasks array",
              items: {
                type: "object",
                properties: {
                  stepIndex: { type: "number", description: "0-based index into a plan's steps[] or a spec's tasks[]" },
                  status: { type: "string", enum: ["pending", "in_progress", "done", "skipped"] },
                  statusNote: { type: "string", description: "Optional one-liner shown beside the step (e.g. why skipped)" },
                },
                required: ["stepIndex", "status"],
              },
              minItems: 1,
            },
          },
          required: ["artifactId", "updates"],
        },
      },
      {
        name: "revise_artifact",
        annotations: { title: "Revise artifact", readOnlyHint: false, destructiveHint: false, openWorldHint: false },
        description:
          "Revise a prior artifact. `mode: 'supersede'` creates a v(N+1) draft linked via parentId (requires new `content`); the old flips to 'superseded'. `mode: 'retract'` marks the artifact 'retracted' with the reason." +
          "\n\nRESPONSE MAP (supersede after feedback): the `reason` names each comment you're answering by the ids check_feedback gave you (`id` or `commentId`, plus `artifactId`, which names that version) and its anchor, and says whether you adopted, countered, deferred or couldn't meet it, and why. Never match by text. If identity is ambiguous, ask. A `stepIndex` doesn't name the same step after a reorder or removal, so say where each comment now maps or that its passage was removed. Keep identical comments separate. Name any tradeoff you introduced. The `reason` is a revision note and resolves no comment. An unresolved tradeoff stays open for your pair: your reply, a seen indicator, silence, ending the review or approval of an earlier version never settles it. Reading a comment is not resolving it." +
          "\n\nUN-ARMING A REVIEW (R1): normally only a draft/reviewing artifact can be retracted — an approved one is the human's standing verdict. The one exception is a PR-review session (a changeset with reviewIntent: 'external' present): there, `mode: 'retract'` on an APPROVED findings artifact is how the human's \"actually, don't send that one\" gets expressed, because approval in that session is what ARMS the findings for posting. Use it when they say so; the artifact then cannot be posted." +
          "\n\nREVISING AN EXTERNAL CHANGESET (#343): preserve its full GitHub source provenance, including the exact `headSha`, only when the revised surface still represents that same commit. If the PR changed, fetch the new `headRefOid`, present the new diff with that SHA, and get a fresh verdict. Never carry an old SHA onto new code or omit it to fall back to the branch head." +
          "\n\nREVISING A DEBRIEF (#572): its brief pin and requirementClaims change as one atomic pair. The pin is the top-level `briefRef: {artifactId}` argument, debrief only; a pin inside `content` is refused. Omit both and the pin and claims carry unchanged. `content.requirementClaims` replaces the whole list (`[]` clears it; nothing is merged), and an omitted `briefRef` keeps the pin. A changed pin needs replacement `content.requirementClaims` in the same call. That omission, an unadmissible pin or `briefRef: null` refuses the whole revision: nothing is written and the earlier version is unchanged.",
        inputSchema: {
          type: "object" as const,
          properties: {
            artifactId: { type: "string", description: "Id of the artifact being revised (art_...)." },
            mode: {
              type: "string",
              enum: ["supersede", "retract", "obsolete"],
              description: "'supersede' to replace with a v(N+1) draft; 'retract' to mark retracted (shouldn't have presented it); 'obsolete' to mark overcome by new information (it was valid but the discussion moved past it — use when you've moved on so it leaves the human's review queue).",
            },
            reason: { type: "string", description: "Brief explanation — shown to the human." },
            title: { type: "string", description: "(supersede only) Updated title. Defaults to the original title when omitted." },
            content: {
              type: "object",
              description: "(supersede only) Full content for the new version — same shape as the original present_* tool accepts. For a debrief, `briefRef` is not content: use the top-level argument.",
            },
            briefRef: {
              type: "object",
              description: "(supersede, debrief only) Re-pin the debrief to this exact brief version. Changing the pin needs replacement `content.requirementClaims` in the same call (`[]` is fine). Omit it to keep the current pin. Ignored for other artifact types.",
              properties: {
                artifactId: {
                  type: "string",
                  minLength: 1,
                  maxLength: MAX_BRIEF_REF_ARTIFACT_ID_LENGTH,
                  description: "The brief's EXACT artifact id (a present_spec art_ id in this session; each revision has its own id, so this pins one version).",
                },
              },
              required: ["artifactId"],
              additionalProperties: false,
            },
          },
          required: ["artifactId", "mode", "reason"],
        },
      },
      {
        // G1 (#198c) — the agent retracts its OWN draft. Distinct from
        // revise_artifact: a single-purpose "take it back" verb, valid only on a
        // still-`draft` artifact, guarded so it can NEVER dodge unanswered
        // human feedback.
        name: "withdraw_artifact",
        annotations: { title: "Withdraw artifact", readOnlyHint: false, destructiveHint: false, openWorldHint: false },
        description:
          "Retract your OWN draft artifact (status 'draft' only) with a one-line reason — 'I presented this, but it shouldn't stand.' REFUSED if the draft has unanswered human questions or unread comments (answer those first; withdrawal must never dodge review). Sets status 'retracted'; never writes the ledger.",
        inputSchema: {
          type: "object" as const,
          properties: {
            artifactId: { type: "string", description: "Id of your draft to withdraw (art_...)." },
            reason: { type: "string", description: "One line: why you're taking it back. Shown in the withdrawn state + history." },
          },
          required: ["artifactId", "reason"],
        },
      },
      {
        // #620 — the MCP door behind /deeppairing:reject. Add-only; human
        // request only (by contract). Logic shared with `deeppairing stance
        // add` in store/stance-add.ts.
        name: "record_stance",
        annotations: { title: "Record a stance you asked for", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        description: RECORD_STANCE_DESCRIPTION,
        inputSchema: {
          type: "object" as const,
          properties: {
            text: { type: "string", description: "The human's words, verbatim: \"<what to avoid> -- <why>\". The reason after \" -- \" is required." },
            requestedBy: { type: "string", enum: ["user"], description: "Who asked. Only \"user\" is accepted: this tool never records on the agent's own initiative." },
            suggestedAliases: { type: "array", items: { type: "string" }, maxItems: 12, description: "Optional. Other short names for the same approach that you SUGGEST (e.g. \"store raw passwords\" for \"plaintext password storage\"). Inert until the human confirms one in the companion's stance list; a confirmed alias makes a match ask, never refuse. You cannot confirm them." },
          },
          required: ["text", "requestedBy"],
        },
      },
    ],
  }));

  // --- MCP resources ---
  //
  // Exposes the session's data as first-class MCP resources so the agent can
  // *pull* context (past artifacts, past sessions) instead of the server
  // shoving everything into every tool response. Useful when the human says
  // "remember what we decided about X last Tuesday" — the agent can browse
  // past sessions as resources rather than relying on the one-shot
  // firstCallHint memory dump.
  //
  // URIs:
  //   deeppairing://session/current            — full state of the active session
  //   deeppairing://artifact/{id}              — a single artifact in the active session
  //   deeppairing://sessions                   — index of past sessions in this project
  //   deeppairing://session/{id}               — full state of a past session

  // AA7b — typed optional methods on IStore (added in AA7a).
  const canListPast = typeof store.listPastSessions === "function";
  const canLoadPast = typeof store.loadPastSession === "function";

  // II11 — paginate the resource list. Pre-II11 the handler returned every
  // artifact in the active session + every past session unbounded; a long
  // pairing session with 500 artifacts shipped a 500-resource payload on
  // every list call. Strict MCP clients with hard caps (Cline, future
  // Claude Code with stricter list limits) choke. Cap at LIST_PAGE_SIZE
  // most-recent artifacts + expose a `nextCursor` so the agent can page if
  // it really needs older entries. The session-index resources
  // (deeppairing://sessions) and the current-session pointer are always
  // included on page 1 — those are O(1).
  const LIST_PAGE_SIZE = 100;
  // V1 — opaque (updatedAt|id) cursor. Pre-V1 the cursor was a
  // stringified offset over a sorted slice; if a new artifact landed
  // (or `revise_artifact` bumped `updatedAt`) between page reads, the
  // item that was at index N slid to N+1 and the next page would
  // skip it. Inverse on retracts/deletes. Now the cursor encodes the
  // last item's `(updatedAt, id)`; resume by filtering for entries
  // strictly older-or-tied-with-lower-id, which is monotonic under
  // insertions. Opaque base64 so clients can't accidentally depend
  // on the format and constrain a future migration.
  function encodeCursor(at: string, id: string): string {
    return Buffer.from(`${at}|${id}`, "utf-8").toString("base64");
  }
  function decodeCursor(cursor: string | undefined): { at: string; id: string } | null {
    if (typeof cursor !== "string" || !cursor) return null;
    try {
      const decoded = Buffer.from(cursor, "base64").toString("utf-8");
      const sep = decoded.indexOf("|");
      if (sep < 0) return null;
      return { at: decoded.slice(0, sep), id: decoded.slice(sep + 1) };
    } catch {
      return null;
    }
  }

  server.setRequestHandler(ListResourcesRequestSchema, async (request) => {
    const resources: Array<{ uri: string; name: string; description?: string; mimeType: string }> = [];
    const rawCursor = (request as any)?.params?.cursor;
    const cursor = decodeCursor(rawCursor);
    const isFirstPage = cursor === null;

    if (isFirstPage) {
      // II12 — onboarding resource. Carries the firstCallHint content
      // (rejected approaches, approved patterns, ledger snapshot, team
      // rules, autonomy hint). Pre-II12 this was spliced into the first
      // tool result's text field, which corrupted the result for strict
      // JSON-parsing clients. Now: read it once on session start, never
      // again. The hint is also delivered as a separate text content
      // block on the first write-tool result (see tool-result handler
      // below) so agents that don't list resources still get bootstrapped.
      // III2 — was `deeppairing://session/onboarding`. That URI
      // collided with the `session/{id}` regex below: a future past
      // session whose id happened to be "onboarding" (or a typo'd
      // cursor synthesizing one) would silently swallow the onboarding
      // read. Move to a top-level URI so the namespace is clean and
      // `session/` is exclusively for session ids.
      resources.push({
        uri: "deeppairing://onboarding",
        name: "Session onboarding — read first",
        description: "Rejected approaches, approved patterns, philosophy ledger snapshot, team rules, and autonomy hint. Read at session start so you know what's already off-limits before proposing anything.",
        mimeType: "text/plain",
      });

      // Current session pointer — only on page 1 (it's a fixed URI; paging
      // it would just duplicate the entry).
      resources.push({
        uri: "deeppairing://session/current",
        name: "Active session state",
        description: "Full JSON snapshot of the active session — artifacts, comments, decisions, plan reviews, autonomy level, session memory.",
        mimeType: "application/json",
      });
    }

    // Per-artifact resources — newest first (creation order is reverse
    // chronological for the LLM's "what changed recently?" query). Sort by
    // (updatedAt, id) so revisions float to the top of their page and
    // ties are deterministically ordered for the cursor compare.
    const allArtifacts = await store.getArtifacts();
    const orderedArtifacts = [...allArtifacts]
      .map((a) => ({ a, at: String((a as any).updatedAt ?? (a as any).createdAt ?? "") }))
      .sort((x, y) => {
        const cmp = y.at.localeCompare(x.at);
        return cmp !== 0 ? cmp : y.a.id.localeCompare(x.a.id);
      });

    // V1 — resume position: skip entries newer than (or tied at, with
    // a higher id than) the cursor. Older artifacts sort lower in our
    // newest-first order, so "still to read" = strictly older OR tied
    // with strictly-lower id. Filtering instead of slicing-by-offset
    // is what makes the cursor insertion-stable.
    const remaining = cursor
      ? orderedArtifacts.filter(({ a, at }) => {
          if (at < cursor.at) return true;
          if (at > cursor.at) return false;
          return a.id < cursor.id;
        })
      : orderedArtifacts;

    const pageArtifacts = remaining.slice(0, LIST_PAGE_SIZE);
    for (const { a } of pageArtifacts) {
      resources.push({
        uri: `deeppairing://artifact/${a.id}`,
        name: `${a.type}: ${a.title}`,
        description: `v${a.version} · ${a.status}${a.parentId ? ` · supersedes ${a.parentId}` : ""}`,
        mimeType: "application/json",
      });
    }
    const hasMoreArtifacts = remaining.length > LIST_PAGE_SIZE;
    const lastOnPage = pageArtifacts[pageArtifacts.length - 1];

    // Past sessions index — only on page 1. The index resource itself is
    // a single URI; agents who want individual past sessions read them on
    // demand rather than enumerating every session in the project.
    if (isFirstPage && canListPast) {
      resources.push({
        uri: "deeppairing://sessions",
        name: "Past sessions in this project",
        description: "Index of prior deepPairing sessions — titles, timestamps, artifact counts. Read to decide which past session to pull.",
        mimeType: "application/json",
      });

      try {
        // Cap past-session resources at LIST_PAGE_SIZE too so a project with
        // 1000 prior sessions doesn't blow the cap. The index resource above
        // gives the agent the full list when it actually needs to browse.
        const past = (await store.listPastSessions?.()) ?? [];
        const pastPage = past.slice(0, LIST_PAGE_SIZE);
        for (const s of pastPage) {
          if (s.id === store.getSessionId()) continue; // skip active
          resources.push({
            uri: `deeppairing://session/${s.id}`,
            name: `Past session: ${s.summary ?? s.id}`,
            description: `${s.artifactCount} artifacts · ${s.lastActivity ?? s.createdAt}`,
            mimeType: "application/json",
          });
        }
      } catch {
        // Listing failure is non-fatal; the index resource itself still works
      }
    }

    // MCP spec: omit nextCursor entirely when there's nothing left to page.
    // Sending an empty/null cursor would tempt some clients to re-list
    // forever.
    const result: { resources: typeof resources; nextCursor?: string } = { resources };
    if (hasMoreArtifacts && lastOnPage) {
      result.nextCursor = encodeCursor(lastOnPage.at, lastOnPage.a.id);
    }
    return result;
  });

  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    const uri = request.params.uri;

    // II12 — onboarding resource. Rebuild the hint from current store
    // state so clients that read it mid-session see the latest rejected
    // approaches / autonomy level. The first-call splice path used a
    // snapshot frozen at first-tool-call time; the resource is always
    // fresh because it's computed on read.
    // III2 — top-level URI, not under session/. See ListResources for
    // the collision history.
    if (uri === "deeppairing://onboarding") {
      const text = await buildFirstCallHint(store, store.getLivePort?.() ?? port, [], hintEnv);
      return {
        contents: [{ uri, mimeType: "text/plain", text: text || "(no onboarding context available yet)" }],
      };
    }

    if (uri === "deeppairing://session/current") {
      const state = await store.getFullState();
      return {
        contents: [{ uri, mimeType: "application/json", text: JSON.stringify(state, null, 2) }],
      };
    }

    const artifactMatch = uri.match(/^deeppairing:\/\/artifact\/(.+)$/);
    if (artifactMatch) {
      const id = artifactMatch[1];
      const artifacts = await store.getArtifacts();
      const artifact = artifacts.find((a) => a.id === id);
      if (!artifact) {
        throw new Error(`Artifact not found: ${id}`);
      }
      return {
        contents: [{ uri, mimeType: "application/json", text: JSON.stringify(artifact, null, 2) }],
      };
    }

    if (uri === "deeppairing://sessions") {
      if (!canListPast) {
        return { contents: [{ uri, mimeType: "application/json", text: "[]" }] };
      }
      const past = (await store.listPastSessions?.()) ?? [];
      return {
        contents: [{ uri, mimeType: "application/json", text: JSON.stringify(past, null, 2) }],
      };
    }

    const sessionId = uri.match(/^deeppairing:\/\/session\/(.+)$/)?.[1];
    if (sessionId) {
      // III2 — defense-in-depth: even though we moved onboarding off
      // session/ at the source, an old client cache or hand-typed URI
      // could still hit session/onboarding. Reserved-name guard rejects
      // any session id that shadows a top-level URI fragment so the
      // collision the URI move was meant to prevent can't sneak back in
      // via a path different from the resource list.
      if (sessionId === "onboarding" || sessionId === "current") {
        throw new Error(
          `Reserved session id: '${sessionId}'. ` +
          (sessionId === "onboarding"
            ? "Read deeppairing://onboarding (top-level) for session onboarding."
            : "Read deeppairing://session/current for the active session."),
        );
      }
      if (!canLoadPast) {
        throw new Error("Past session reads require a DaemonClient store.");
      }
      const state = await store.loadPastSession!(sessionId);
      return {
        contents: [{ uri, mimeType: "application/json", text: JSON.stringify(state, null, 2) }],
      };
    }

    throw new Error(`Unknown resource URI: ${uri}`);
  });

  // III12 — MCP prompts capability. We ship one prompt today (`recall`)
  // as the user-invocable slash-style surface for querying the
  // philosophy ledger. The `recall` tool stays for now (programmatic
  // agent calls); the prompt is the surface a user types into the host
  // chat ("/recall pay-per-request hosting" → returns a templated
  // user-message asking the agent to call recall + summarize). MCP
  // prompts are USER-driven (the host shows them in a / menu); MCP
  // tools are AGENT-driven (the LLM decides when to call them). The
  // architecture council flagged that `recall` is structurally a
  // slash-query, not an agent action — this is the right surface for
  // that use case and reclaims one tool-attention slot.
  server.setRequestHandler(ListPromptsRequestSchema, async () => {
    return {
      prompts: [
        {
          name: "recall",
          description: "Query your philosophy ledger (cross-project stances) and past sessions. Surfaces what you've accumulated across deepPairing projects without burning a tool-attention slot in the agent.",
          arguments: [
            {
              name: "query",
              description: "Concept or substring to look up (e.g. 'pay-per-request hosting', 'global state for config'). Omit to list everything.",
              required: false,
            },
            {
              name: "mode",
              description: "Which surface to read: 'philosophy' (cross-project ledger), 'sessions' (past pairing sessions), or 'any' (both, merged). Defaults to 'any'.",
              required: false,
            },
          ],
        },
        // V2 — second MCP prompt. Mirrors the SeedAffordance UI: the
        // user names a stance they want to encode without going through
        // the agent + the present_options round-trip. Materialized as a
        // user-message that asks the agent to call the philosophy-seed
        // route with the right shape. Doesn't accept verdict because the
        // common case is rejection (the only direction we ship a UI for);
        // an "approve this pattern" prompt would dilute the meaning.
        {
          name: "seed",
          description: "Encode a stance you want the cross-project ledger to remember. The agent calls /api/philosophy/seed with what you provide; future proposals in any deepPairing project on this machine that reuse its words (plus a short synonym list) get an advisory nudge, never a block. To block it in a project, reject it there.",
          arguments: [
            {
              name: "concept",
              description: "Short name for the pattern you're rejecting (e.g. 'global state for config', 'pay-per-request hosting'). This is the ledger key — keep it concept-shaped, not prose.",
              required: true,
            },
            {
              name: "reason",
              description: "Why you're rejecting it. One sentence is fine — the agent surfaces this in future advisory preflight nudges so the future-you remembers the WHY.",
              required: false,
            },
          ],
        },
      ],
    };
  });

  server.setRequestHandler(GetPromptRequestSchema, async (request) => {
    const name = request.params.name;
    if (name === "recall") {
      const query = String(request.params.arguments?.query ?? "").trim();
      const mode = String(request.params.arguments?.mode ?? "any").trim();
      const queryHint = query ? ` for "${query}"` : "";
      const modeHint = mode && mode !== "any" ? ` (mode=${mode})` : "";
      return {
        description: `Recall philosophy + past-session context${queryHint}${modeHint}`,
        messages: [
          {
            role: "user" as const,
            content: {
              type: "text" as const,
              text:
                `Call the deepPairing \`recall\` tool with mode=${JSON.stringify(mode || "any")}` +
                (query ? ` and query=${JSON.stringify(query)}` : ` (no query — list everything)`) +
                `. Summarize the top entries plain-text: name, stance (avoid / prefer / mixed), citation count, ` +
                `the most representative reason. If nothing comes back, say so explicitly — don't fill the gap with speculation.`,
            },
          },
        ],
      };
    }
    if (name === "seed") {
      // V2 — concept is required; reason is optional but strongly
      // preferred (future preflight blocks read better with a reason).
      const concept = String(request.params.arguments?.concept ?? "").trim();
      if (!concept) {
        throw new Error("seed prompt requires a `concept` argument — the short name of the pattern you want to encode.");
      }
      const reason = String(request.params.arguments?.reason ?? "").trim();
      const reasonClause = reason
        ? `Reason: ${JSON.stringify(reason)}.`
        : `(No reason supplied — record it as a bare rejection; the user can amend later from the LedgerPanel.)`;
      return {
        description: `Seed philosophy stance: ${concept}`,
        messages: [
          {
            role: "user" as const,
            content: {
              type: "text" as const,
              text:
                `POST to /api/philosophy/seed with body {"verdict": "rejected", "concept": ${JSON.stringify(concept)}` +
                (reason ? `, "reason": ${JSON.stringify(reason)}` : ``) +
                `} so the cross-project ledger records the stance. ` +
                reasonClause +
                ` After the POST succeeds, confirm to the user: "Seeded — proposals in your deepPairing projects that reuse these words (matched on words, not meaning) will get an advisory nudge; it won't block. Reject it in a project to block it there." ` +
                `If the POST fails (validation error or daemon unreachable), surface the exact error rather than retrying silently.`,
            },
          },
        ],
      };
    }
    throw new Error(`Unknown prompt: ${name}`);
  });


  // N2 (#226) — per-server registry backing the present_* short-window
  // content-hash de-dup. Instance-scoped so a fresh server (each stdio
  // connection, each test) starts with an empty window and one connection's
  // reservations never leak into another's.
  const presentIdempotency = new PresentIdempotencyRegistry();

  // --- Call Tool ---
  let firstToolCall = true;
  // M1.5 — the first-call hint now fires on the FIRST tool call of the session,
  // WHICHEVER tool it is. Pre-M1 it was gated to the write/present tools, so an
  // agent whose happy-path opener is `recall` (mode='any') — exactly what the
  // protocol preamble tells it to do first — never saw the companion-URL /
  // protocol block on call #1 (the dogfood friction). Now a leading
  // recall/check_feedback carries it.
  //
  // The ONE exception is `export_session`: it returns markdown the human grabs
  // and pastes elsewhere, so splicing an onboarding block into that reply was
  // "the worst offender" the original gate (Y2) called out. It stays excluded —
  // and, crucially, does NOT burn the latch — so if a session somehow opens with
  // an export, the FIRST non-export call still gets the full hint. Defined in the
  // factory scope so the latch closes over it.
  const HINT_EXCLUDED_TOOLS: ReadonlySet<string> = new Set([
    "export_session",
  ]);
  const carriesFirstCallHint = (name: string) => !HINT_EXCLUDED_TOOLS.has(name);
  // X4 — session-name latch encapsulates the once-only "rename the session
  // to the first artifact's title" behavior the closure used to handle.
  const sessionNameLatch = new SessionNameLatch(store);
  let checkFeedbackPollCount = 0;
  // FN2 — artifact ids whose rejection verdict has already been surfaced by
  // check_feedback, so a rejected code_change/spec/research is reported exactly
  // once. Comment-independent (catches feedback-less rejects) and self-limiting
  // (a rejected artifact is terminal — revise mints a new id).
  const reportedRejectedVerdicts = new Set<string>();
  // B3 — plan verdicts already reflected in structuredContent.status (the
  // prose keeps repeating them; the machine-readable status must decay).
  const reportedPlanVerdicts = new Set<string>();
  // #533 — presenter liveness + per-filter consumer state (see
  // tools/feedback-ownership.ts). Per MCP connection, like the sets above:
  // subagents share this connection, which is exactly why they need labels.
  const liveConsumers: NonNullable<ToolState["liveConsumers"]> = {};
  const feedbackConsumers: NonNullable<ToolState["feedbackConsumers"]> = {};

  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const { name, arguments: rawArgs } = request.params;
    const args = (rawArgs ?? {}) as Record<string, any>;

    // First tool call hint — also deliver session memory HERE (not inside
    // check_feedback) so the agent knows rejected approaches / approved
    // patterns BEFORE it tries to present anything. Prevents the "WAITING +
    // warning" ambiguity where the agent couldn't tell whether to keep polling
    // or retract a proposal.
    let firstCallHint = "";
    let firstCallHintPort = port;
    // II12.1 — the latch gates the hint to the first HINT_TOOL call, so a
    // leading read (recall/check_feedback) doesn't burn it before the agent's
    // first present_*. #170 — build the hint here but do NOT flip the latch
    // yet: the burn moved to the attach site so it fires only when the hint is
    // actually DELIVERED (a successful call). A first call that fails validation
    // therefore keeps the latch armed, so the full protocol still rides the
    // first SUCCESSFUL call instead of being lost to a malformed opener.
    // buildFirstCallHint is a pure read, so rebuilding it on a retry is safe.
    if (firstToolCall && carriesFirstCallHint(name)) {
      // X4 — full assembly lives in mcp/first-call-hint.ts; the BLOCKING +
      // CONTEXTUAL tiering, the HINT_BUDGET_CHARS cap, and the recall
      // pointer all moved with it. The handler here just dispatches.
      // Q3 — hand the hint the comment id this call is about to answer. The
      // hint is built HERE, before the handler runs, so an opening
      // `answer_question` would otherwise be told to "drain" the very question
      // it is answering (round-12: answering the only open question came back
      // with "1 unanswered human question awaits…"). The hint only ever
      // attaches to a SUCCESSFUL result, so by the time the agent reads it the
      // reply is posted. Non-answer_question calls pass nothing and are
      // byte-for-byte unchanged.
      const answeringCommentIds =
        name === "answer_question" && typeof args?.commentId === "string" && args.commentId.trim()
          ? [args.commentId.trim()]
          : [];
      firstCallHintPort = store.getLivePort?.() ?? port;
      firstCallHint = await buildFirstCallHint(store, firstCallHintPort, answeringCommentIds, hintEnv);
    }

    // X4 — per-call helpers extracted to mcp/tool-helpers.ts. These thin
    // wrappers preserve the call-site signatures the tool cases were
    // written against, so the case bodies didn't have to change.
    const tryElicit = (message: string) => tryElicitHelper(server, message);
    const preflightRejectedApproaches = (
      toolName: string,
      proposalStrings: string[],
      proposalPaths: string[] = [],
      proposalConcepts: string[] = [],
      opts: PreflightOpts = {},
    ) => preflightHelper(store, broadcast, toolName, proposalStrings, proposalPaths, proposalConcepts, opts);
    const autoNameSession = (title: string) => sessionNameLatch.maybeName(title);

    // #533 — the passive-feedback drain appended to tool results honours
    // ownership: a labelled present_* drains only its own artifacts' comments,
    // any other call skips a live filtered consumer's, and a comment claimed
    // by an in-flight check_feedback is never echoed twice. With no filters in
    // use the view passes everything through, so legacy sessions are
    // byte-identical. X4 — the drain itself lives in tool-helpers.ts.
    const passiveFilter = name.startsWith("present_") ? parseFeedbackFilter({ presentedBy: args?.presentedBy }) : null;
    const scopedPassiveFeedback = async (excludeIds?: string[]) => {
      const view = feedbackStoreView(store, {
        filter: passiveFilter,
        reservations: passiveFilter ? [] : liveReservations({ liveConsumers } as ToolState),
        pending: null,
      });
      try {
        return await getPassiveFeedbackHelper(view.store, excludeIds);
      } finally {
        view.release();
      }
    };

    // X4 — ToolContext for handlers extracted to tools/. Cases that still
    // live in this switch can ignore it; new extractions just pull from ctx.
    // The mutable poll counter lives in `state` so the check_feedback
    // handler can write to it via reference once that case is extracted.
    const ctx: ToolContext = {
      server,
      store,
      broadcast,
      port,
      helpers: {
        tryElicit,
        preflightRejectedApproaches,
        autoNameSession,
        getPassiveFeedback: scopedPassiveFeedback,
        beginPresentIdempotency: (toolName: string, contentHash: string) =>
          presentIdempotency.begin(store, toolName, contentHash),
      },
      state: {
        get checkFeedbackPollCount() { return checkFeedbackPollCount; },
        set checkFeedbackPollCount(v) { checkFeedbackPollCount = v; },
        reportedRejectedVerdicts,
        reportedPlanVerdicts,
        liveConsumers,
        feedbackConsumers,
      },
      // B3 — per-request progress token for check_feedback's heartbeats.
      progressToken: request.params._meta?.progressToken,
      signal: extra?.signal,
    };

    // H1-6 — wrap the dispatch in try/catch. Pre-fix the switch ran in a bare
    // IIFE with NO try/catch, so any handler throw (classically:
    // DaemonClient.request throwing on a 413/body-cap for an oversized-but-
    // Zod-valid artifact, or a transient daemon 5xx) propagated to the SDK as a
    // raw JSON-RPC protocol error instead of the clean `{content, isError:true}`
    // tool contract. formatHandlerError maps it to an actionable, retryable
    // isError result with a `_meta.code` and never leaks a stack.
    let result: ToolResult;
    try {
      result = await (async () => { switch (name) {
      case "present_findings":
        return handlePresentFindings(ctx, args);

      case "present_options":
        return handlePresentOptions(ctx, args);

      case "present_spec":
        return handlePresentSpec(ctx, args);

      case "present_plan":
        return handlePresentPlan(ctx, args);

      case "log_reasoning":
        return handleLogReasoning(ctx, args);

      case "present_code_change":
        return handlePresentCodeChange(ctx, args);

      case "present_changeset":
        // #171 — multi-file changeset review (extracted to tools/present-changeset.ts).
        return handlePresentChangeset(ctx, args);

      case "present_debrief":
        // #190 — end-of-feature comprehension surface (tools/present-debrief.ts).
        return handlePresentDebrief(ctx, args);

      case "present_explainer":
        // #190 A2 — read-only narrated walk-through (tools/present-explainer.ts).
        return handlePresentExplainer(ctx, args);

      case "present_page":
        // #680 — agent-authored HTML page for review (tools/present-page.ts).
        return handlePresentPage(ctx, args);

      case "check_feedback":
        // B3 — extracted to mcp/tools/check-feedback.ts (the last big inline
        // case, ~405 lines). Also gained structuredContent (see the tool
        // file) — the outputSchema lives on the ListTools entry above.
        return handleCheckFeedback(ctx, args);

      // III12 — case "request_horizon_check" removed. The workflow
      // (post a question on an artifact with a templated horizon prompt)
      // is now: call addComment / answer_question with the horizon
      // template as the question text. The deeppairing.md skill carries
      // the templates so the LLM still has them available.

      case "update_plan_progress":
        return await handleUpdatePlanProgress(ctx, args);
      case "answer_question":
        // B3 — extracted to mcp/tools/answer-question.ts.
        return handleAnswerQuestion(ctx, args);

      case "revise_artifact":
        // B3 — extracted to mcp/tools/revise-artifact.ts (incl. the F3
        // SUPERSEDE_VALIDATORS table).
        return handleReviseArtifact(ctx, args);

      case "withdraw_artifact":
        // G1 (#198c) — the agent retracts its own draft; guarded against
        // dodging unanswered feedback. See tools/withdraw-artifact.ts.
        return handleWithdrawArtifact(ctx, args);

      case "record_stance":
        // #620 — add-only stance from the human's words. See tools/record-stance.ts.
        return handleRecordStance(ctx, args);

      case "recall":
        // CC10 — handler extracted to mcp/tools/recall.ts (~190 LOC out
        // of server.ts). Matches the present-*.ts split.
        return handleRecall(ctx, args);

      case "post_pr_review":
        // B3 — extracted to mcp/tools/post-pr-review.ts.
        return handlePostPrReview(ctx, args);

      case "export_session":
        return handleExportSession(ctx, args);

      case "get_companion_url":
        // #163 — read-only companion-URL/port report (shared resolver).
        return handleGetCompanionUrl(ctx, args);

      default:
        return {
          content: [{ type: "text", text: `Unknown tool: ${name}` }],
          isError: true,
        };
      } })();
    } catch (err) {
      // The throw already bypassed the isError contract; give the agent a
      // clean, retryable tool result (413/body-cap → actionable trim guidance)
      // rather than a raw protocol error. Never leak a stack.
      result = formatHandlerError(name, err);
    }

    // M1.5 — deliver firstCallHint on the FIRST tool call of the session,
    // whichever tool it is (see HINT_EXCLUDED_TOOLS above). Pre-M1 (Y2) this was
    // gated to write tools, which dropped the hint entirely when the agent's
    // opener was the protocol-recommended `recall` — the dogfood friction. The
    // one carve-out is `export_session` (excluded above): its markdown is the
    // user's grab-and-paste artifact and must stay clean. The hint rides as a
    // SEPARATE content block, so a lenient client renders both the reply and the
    // ambient onboarding while a strict parser can still read content[0] as the
    // tool reply.
    // AA6.1 — answer_question writes comments and motivates exactly the
    // rejected-approach context the hint carries (the agent might
    // re-introduce a stance in its answer text). III12 — dropped
    // request_horizon_check from this allowlist when the tool itself
    // was removed; the horizon-check workflow now flows through
    // answer_question / addComment which are already covered.
    // II12 — was: `first.text = first.text + firstCallHint` (splice the
    // hint into the same text field as the tool result). Strict MCP
    // clients that parse tool result content[0].text as the tool's reply
    // got onboarding context mixed into the message — a parsing footgun.
    // Now: push the hint as a SEPARATE text content block. Lenient clients
    // render both; strict parsers can pick content[0] for the tool reply
    // and content[1+] for ambient context. The same hint is also exposed
    // as a `deeppairing://onboarding` resource (added below) for
    // clients that prefer the resource model.
    // III1 — the FULL hint is gated on !result.isError. Pre-III1 the push fired
    // on every tool reply with a content[] array, including the ~17 isError:true
    // validation/preflight-reject returns. That meant a malformed first write
    // call got "INPUT_VALIDATION_FAILED: ..." followed by a 4KB onboarding dump
    // — exactly the parsing footgun II12 was supposed to retire, just on the
    // error branch. Tool errors must stay clean so the agent can decide what to
    // do without paragraphs of distraction.
    if (
      firstCallHint &&
      carriesFirstCallHint(name) &&
      result?.content &&
      Array.isArray(result.content)
    ) {
      if (!result.isError) {
        const deliveryHint = refreshFirstCallHintPort(
          firstCallHint,
          firstCallHintPort,
          store.getLivePort?.() ?? port,
        );
        result.content.push({ type: "text", text: deliveryHint });
        // #170 — burn the latch only now that the hint was actually delivered.
        firstToolCall = false;
      } else if ((result as any)?._meta?.code === "INPUT_VALIDATION_FAILED") {
        // #170 — the agent's FIRST call was malformed, so it's protocol-blind.
        // III1 keeps the 4KB onboarding dump OFF error responses; give exactly
        // ONE orienting line instead. The latch stays armed (see above), so the
        // full protocol still arrives on the first successful call.
        result.content.push({
          type: "text",
          text: "\nNew to deepPairing? A valid minimal call looks like the example above; the full pairing protocol arrives on your first successful call.",
        });
      }
    }
    return result;
  });

  return {
    server,
    async start() {
      const transport = new StdioServerTransport();
      await server.connect(transport);
    },
  };
}
