#!/usr/bin/env node
/**
 * deepPairing init — sets up a project for deepPairing collaboration.
 *
 * Usage: node packages/mcp-server/dist/cli/init.js init
 *
 * Creates:
 * - .mcp.json with deepPairing MCP server configuration
 * - Appends .deeppairing/ to .gitignore
 * - Copies skill file as .deeppairing.md (or shows instructions)
 */

import fs from "node:fs";
import { ERROR_CODES } from "../error-codes.js";
import { doctor } from "./doctor.js";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_PORT, probeDaemonIdentity } from "../daemon/lifecycle.js";
import { resolveDaemonStatus } from "../daemon/status.js";
import { runUrlCommand } from "./url.js";
import { SERVER_VERSION } from "../version.js";
import {
  ensureDeepPairingDir,
  ensureGitignoreEntry,
  ensureStopHook,
  ensureCheckpointHook,
  ensurePreflightHook,
  ensureStanceAllowAskHook,
} from "./setup-tasks.js";
import readline from "node:readline";
import { spawn } from "node:child_process";
import { BASE_PORT, PORT_SPAN, resolveProjectRoot } from "../project-root.js";
import { cliInvocation, mcpServerConfigFor, migrateLegacyMcpServerConfig, isInstalledPackage } from "../cli-invocation.js";
import { standaloneCommandHelp, wantsHelp } from "./standalone-command-help.js";
import { writeJsonAtomic } from "../store/atomic-write.js";
import { classifyMcpLauncher, writeMcpConfigAtomic } from "./mcp-launcher-config.js";
import { withSessionFlushLock } from "../store/session-records.js";
import { errorMessage } from "@deeppairing/shared";

/**
 * The project this CLI acts on.
 *
 * R1 (#279) — this was a bare `process.cwd()`, which IGNORED the two env vars
 * the rest of the codebase documents as the project-root contract
 * (project-root.ts: CLAUDE_PROJECT_DIR > DEEPPAIRING_PROJECT_ROOT > cwd). Every
 * other entry point — the daemon, the MCP wrapper, the preflight hook — honours
 * them; this one silently didn't, so `DEEPPAIRING_PROJECT_ROOT=/tmp/probe
 * deeppairing doctor` read and wrote the CURRENT directory instead. In round 13
 * that attached a throwaway review lens to the user's LIVE daemon and their real
 * `.deeppairing/`. Resolution now goes through the same resolver as everything
 * else; with neither env set it is still exactly `process.cwd()`.
 */
const cwd = resolveProjectRoot().projectRoot;

/** Embedded protocol template — ensures CLAUDE.md injection never fails */
const EMBEDDED_PROTOCOL = `# deepPairing Collaboration Protocol

You have deepPairing MCP tools available. Use them instead of presenting
research, decisions, specs, plans, code reviews, pages, and debriefs as plain
terminal text. Read the companion UI URL from your first tool call response,
\`check_feedback\` (\`companionUrl\`), \`get_companion_url\`, or
\`deeppairing://onboarding\` and quote it verbatim — **never guess** a port
(\`http://localhost:5173\` is Vite's dev default, not deepPairing).

Write artifacts in **second person** TO your pair, never in third person ABOUT
them. Name artifacts by what they are, never by their raw \`art_…\` id. Put the
full deliberation inside the artifact content — never write \`"details in chat"\`
or \`"see chat"\` inside an artifact (protocol violation).

## Cadence — Decisions Real-Time, Comprehension Batched

- **Decisions happen in real time:** surface \`present_options\`,
  \`present_spec\`, and \`present_plan\` one card at a time *before* you build.
  **Do NOT build against a draft spec, plan, or options card** — wait for your
  pair's choice or approval via \`check_feedback\` before proceeding to the next
  phase.
- **Comprehension batches at feature boundaries:** track approved plan steps
  with \`update_plan_progress\`, present multi-file code as a batched
  \`present_changeset\` at each feature boundary, and **END EVERY feature or
  autonomous run with exactly ONE \`present_debrief\`**. Recognize end-of-run
  triggers and post \`present_debrief\` BEFORE your closing message:
  tests/build/CI go green, your pair signals closure ("thanks", "looks good",
  "ship it"), the topic shifts to unrelated work, or you are about to hand off
  or open a PR.

**Ceremony scales with RISK, not size — three classes:**
- **Trivial (single-fix exception)** — a **single-file, no-decision, surgical
  fix**: skip pre-work gates and call one self-summarizing
  \`present_code_change\` (fold what changed and why into \`reasoning\`) that
  presents the diff and closes the task; no separate \`present_debrief\` is owed.
- **Low-risk feature** — multi-file work touching NO guardrail path
  (migrations, CI/workflows, secrets, auth, infrastructure), carrying NO
  \`stakes: "high"\` decision, and having NO genuine architectural fork: you MAY
  skip synchronous pre-work gates (\`present_findings\` and the \`present_spec\` /
  \`present_plan\` gate) and build, while keeping real-time \`present_options\`
  if a genuine choice arises, the \`present_changeset\` floor, and exactly ONE
  \`present_debrief\` (~2 touchpoints: changeset + debrief; a decision makes 3).
- **Escalated** — guardrail paths, \`stakes: "high"\` decisions, or genuine
  architectural forks: run \`present_findings\` → \`present_options\` →
  \`present_spec\` and/or \`present_plan\` → \`present_changeset\` →
  \`present_debrief\`.

**The floor is absolute at every class and autonomy level** (\`supervised\`,
\`balanced\`, \`autonomous\`): code is presented for review before it lands
(\`present_changeset\` by default; \`present_code_change\` only for a
single-file surgical change or when your pair asks first), and every non-trivial
run ends with one \`present_debrief\`.

## When to Use Which Tool

- **\`present_findings\`** — after codebase research or once root cause is
  confirmed during debugging (probe freely in the terminal first). Anchor
  \`evidence[]\` to \`filePath\`/\`lineStart\`/\`lineEnd\`/\`snippet\` (or a
  non-code \`locator\`), set \`severity\`, and **name the \`concept\` on the
  finding** — the preferred place to name a pattern, ahead of \`log_reasoning\`.
- **\`present_options\`** — 2-4 valid approaches, one choice per card, each
  with a \`concept\`. Set \`stakes: "high"\` on hard-to-reverse choices (schema,
  auth, infra, billing). Never bury decisions inside a plan. Route non-code
  documents/requests through \`present_options\` decisions rather than ending on
  a read-only explainer walk.
- **\`present_spec\` & \`present_plan\`** — pick one for small multi-file work
  (\`present_spec\` for *what*, \`present_plan\` for *how/sequence*); stack both
  only for large features. Opt-in skeleton plans call \`present_plan\` where each
  step carries a \`skelId\` (filled via \`update_plan_progress\`). Attach
  \`visuals[]\` (\`diagram\`, \`file_map\`, \`doc_map\`, \`annotated_code\`,
  \`prototype\`) with stable \`id\`s across plans, specs, changesets, debriefs,
  explainers, and findings.
- **\`present_changeset\`** — **the DEFAULT for presenting code** (\`title\` and
  \`files\` required). Present multi-file slices at feature boundaries with a
  one-line \`summary\` and optional \`visuals[]\` for blast radius; split large
  changes honestly across changesets with a shared \`feature\` tag.
- **\`present_code_change\`** — the **exception**, not the beat: single-file
  surgical changes (self-summarizing when trivial and no-decision), or when
  your pair explicitly asks to preview an edit before it lands.
- **\`present_debrief\`** — **END EVERY feature or autonomous run with exactly
  ONE** (\`title\` and \`summary\` required; single-file, no-decision, surgical
  fix is the sole carve-out): narrative, \`sections[]\` with \`concepts[]\`,
  \`visuals[]\`, \`decisionsMade[]\`, \`needsYourEyes[]\`, and \`deferred[]\`.
- **\`present_explainer\`** — human-pull walk-through of how existing code works
  (including \`unknowns[]\` for unverified gaps); never an automatic run-closer.
- **\`present_page\`** — **when to present HTML:** **the DEFAULT when your pair
  asks for a review**, and for a comparison table, mock-up, or diagram-heavy
  proposal. Lead a review with one page (what changes, a diagram, what worries
  you with file and line, what you couldn't check, your asks). Then add a
  structured card only for per-file, per-option, or per-line marks, or for PR
  comments. **Approving the page never approves the code**, so your own code
  still needs \`present_changeset\` before it lands. For your own review, call
  \`present_page\` first and pass its artifact ID as \`reviewPageId\` on the
  changeset in the same session with the same \`presentedBy\`. The companion
  opens the explanation first. Skip the page for a small
  diff that explains itself. Give a review page a neutral title
  ("PR #42 review · abc1234") and no \`concept\`. Leave the approach and any
  colon out of the title: rejecting a page is remembered as "don't propose this
  again" and the title is what gets matched. Pass \`title\`, inline \`html\` or a
  project-internal \`path\`, a second-person \`summary\`, and optional \`concept\`:
  - Sandboxed frame with **NO network**: external/CDN scripts, stylesheets,
    fonts, and remote images are blocked; inline \`<style>\`/\`<script>\`, and
    **images and fonts as data: URIs** (**video, audio, iframes and objects
    won't load**). Scripts run only when your pair **clicks Run**, so the page
    must read without JavaScript. Stay under **2 MiB**.
  - Open with a **TL;DR** block, put each part in \`<section id="...">\` with an
    \`<h2>\`, use tables for comparisons, draw diagrams in
    \`<pre class="mermaid">\` (the **companion renders** it to SVG) or **inline
    SVG**, put depth in \`<details>\`, give key elements stable \`id\`s, and
    mark asks with \`data-dp-decision\` or \`data-dp-question\` plus an \`id\`.
  - Fix **non-blocking warnings** in the next revision; comments carry
    \`htmlAnchor\`; revise via \`revise_artifact\` (\`mode: "supersede"\`).
- **\`log_reasoning\`** — **sparingly**, only for genuinely standalone reasoning
  worth interrupting for before acting; never per step or per edit.
- **\`revise_artifact\`, \`withdraw_artifact\`, \`recall\`, \`record_stance\`,
  \`post_pr_review\`, \`export_session\`** — supersede existing artifacts via
  \`revise_artifact\` (\`mode="supersede"\`) instead of re-posting duplicates;
  \`withdraw_artifact\` retracts a draft only when no unanswered questions or
  unread comments remain; \`recall\` (\`mode: "any"\` requires \`query\`;
  \`mode: "philosophy"\` browses the ledger); \`record_stance\` requires
  \`requestedBy: "user"\`; \`post_pr_review\` runs only when your pair
  explicitly asks to post.

## Single Review Surface

The companion UI is the ONLY review surface for any artifact you present. After
calling \`present_*\`, do NOT also:
- Paste the artifact contents into chat for the user to read.
- Ask the user "approve?" or "shall I proceed?" in the terminal.
- Call \`ExitPlanMode\` after \`present_plan\` — \`present_plan\` REPLACES Claude
  Code's native plan-approval flow for this work.

Layering a terminal prompt on top of a deepPairing artifact leaves the artifact
\`draft\` in the other surface — and the \`Stop hook\` writes a non-blocking
warning/nag to stderr at session end (\`exits 0\` and never blocks) whenever
pending drafts or an owed debrief remain.

## Polling for Feedback

After presenting artifacts, call \`check_feedback\` in a loop (up to 30s per
call; on \`WAITING\`, call \`check_feedback\` again immediately without asking
in the terminal). Drain carried-over questions with \`answer_question\` first.

## Replying to Human Comments — Mirror Into the UI

When a human comment lands in \`check_feedback\` (question, suggested edit, or
plain comment), reply via \`answer_question\` FIRST so the response appears in
the companion UI. Talking only in chat is invisible to the conversation rail.
Respond to suggested edits with \`suggestionState: "applied"\` +
\`appliedInVersion\` or \`suggestionState: "countered"\` (never re-argue an
insisted suggestion), and pair substantive artifact changes with
\`revise_artifact\` (\`mode="supersede"\`).

## Continuing Threads (Reply Follow-Ups)

When \`check_feedback\` returns a human reply whose \`parentCommentId\` points
at a prior answer, call \`answer_question\` AGAIN with the new comment's id as
\`commentId\`. Do NOT start a new top-level comment — that fragments the
conversation in the rail.

## Decision Revision Requests

If a comment on a decision artifact carries
\`sectionId: "decision_revision_requested"\`, your pair is asking you to revise
the options:
  1. Call \`revise_artifact\` with \`mode="supersede"\` on the decision artifact
     (reusing surviving option \`id\`s).
  2. Briefly call \`answer_question\` on the original comment so the rail shows
     the revision.
  3. Do NOT only call \`answer_question\` and leave the unrevised options live.

## Rejected Approaches & Guardrails

- **Rejected approaches:** Same-project rejections block matching \`present_*\`
  calls with \`REJECTED_APPROACH_BLOCKED\`. Revise to exclude the rejected
  approach (or \`present_findings\` if conditions changed); only your pair may
  grant **Allow this proposal once** in the UI — never run \`stance allow\`
  yourself.
- **Guardrails & hooks:** Escalate to supervised (even under \`autonomous\`) on
  guardrail paths (\`migrations\`, \`workflows\`, \`infrastructure\`,
  \`secrets\` at any depth outside vendored/generated/fixture/example trees like
  \`node_modules/\`, \`dist/\`, \`coverage/\`, \`fixtures/\`, \`examples/\`).
  Hooks installed by \`${cliInvocation("init")}\` enforce this loop: without
  approved, recent (~8h), non-demo \`research\`/\`decision\`/\`spec\`/\`plan\`
  with exact \`file_map\` or plan \`steps[].files\` coverage (or a same-session
  approved scopeless \`spec\`/\`plan\`), the default ask-mode \`PreToolUse\`
  preflight hook returns \`permissionDecision: "ask"\` (never denies, fails
  open; if declined, present ceremony before retrying). The \`PostToolUse hook\`
  writes a non-blocking stderr reminder (\`exit 0\`) on
  \`Write\`/\`Edit\`/\`MultiEdit\` for non-trivial files (lockfiles and
  generated/IDE paths auto-skip) unless a single-use per-file receipt was
  minted **before** that edit (\`present_changeset\` mints single-use per-file
  receipts expiring after 10 minutes; \`present_code_change\` mints a
  single-use receipt expiring after 60 seconds; the first edit to each file
  consumes its receipt). Under the default batched cadence (presenting
  \`present_changeset\` at the feature boundary), edits happen before the
  changeset — expect that non-blocking reminder and keep batching rather than
  reverting to per-edit \`present_code_change\`. Never edit
  \`.deeppairing/preferences.json\`, \`.deeppairing/team.json\`,
  \`.deeppairing/hooks/\`, or \`.claude/settings*.json\` hook rows.
`;
const __thisDir = path.dirname(fileURLToPath(import.meta.url));

function green(text: string): string {
  return `\x1b[32m${text}\x1b[0m`;
}
function red(text: string): string {
  return `\x1b[31m${text}\x1b[0m`;
}
function yellow(text: string): string {
  return `\x1b[33m${text}\x1b[0m`;
}
function dim(text: string): string {
  return `\x1b[2m${text}\x1b[0m`;
}
function bold(text: string): string {
  return `\x1b[1m${text}\x1b[0m`;
}

/**
 * Determine the right MCP server command for .mcp.json.
 *
 * L1 (#218) — the old probe was `fs.existsSync(../standalone.js)`, which is
 * ALWAYS true in a published package (dist/standalone.js sits beside
 * dist/cli/init.js), so `init` NEVER emitted the npx form: it baked an absolute
 * path into the transient npx cache dir, which npm may GC — silently breaking
 * the user's .mcp.json later. The honest signal is whether this module resolves
 * through a `node_modules` segment (installed → npx; source → node + abs path);
 * `mcpServerConfigFor` encodes that, pure over the module dir for testability.
 */
function getMcpServerConfig(): { command: string; args: string[] } {
  return mcpServerConfigFor(__thisDir);
}

/**
 * II10 — minimal stub variant of the embedded protocol. Council UX
 * reviewer flagged that the full ~150-line EMBEDDED_PROTOCOL injected
 * into CLAUDE.md is intimidating on first sight and a cautious developer
 * backs out of `init` once they see CLAUDE.md grew by 4KB of agent
 * directives. The minimal stub gives the agent the load-bearing
 * pointers (call deeppairing's MCP tools; respect the single review
 * surface; read the full doc) without the wall-of-rules.
 */
const MINIMAL_PROTOCOL = `# deepPairing Collaboration Protocol (minimal)

When deepPairing's MCP server is loaded, use it as the single review
surface for findings, options, specs, plans, changesets, pages, and
debriefs. Do NOT duplicate the same content as prose in chat — the human
is reviewing in the companion UI (per-project port; the exact URL is in
your first tool call response — quote it, never guess it).

Wait for your pair's choice or approval via \`check_feedback\` rather than
building against a draft artifact. Read \`deeppairing://onboarding\` at
session start so you know what's already been rejected before proposing
anything.

For the full protocol (risk-scaled ceremony, batched changeset + debrief
cadence, single-fix exception, HTML pages, decision-revision semantics,
comment-mirror via \`answer_question\`, Stop hook flow): read the
always-available \`deeppairing://onboarding\` MCP resource, or delete the
deepPairing block from \`CLAUDE.md\` (\`<!-- deepPairing -->\` through the end
of the block) and re-run \`${cliInvocation("init")}\` without \`--minimal\`.
`;

async function main(opts: { offerDemo?: boolean; yes?: boolean; dryRun?: boolean; minimal?: boolean } = { offerDemo: true }) {
  const dryRun = opts.dryRun === true;
  const minimal = opts.minimal === true;
  console.log(bold("\n  deepPairing init" + (dryRun ? " — DRY RUN" : minimal ? " — minimal mode (CLAUDE.md gets a short stub)" : "") + "\n"));
  if (dryRun) {
    // II10 — the dry-run intercepts the two writes the UX reviewer
    // flagged as scary on first install: .mcp.json and the CLAUDE.md
    // protocol append. Helper-driven side effects under .deeppairing/
    // and .claude/ still happen (gitignore entry, Stop hook,
    // PostToolUse checkpoint hook) because those helpers are shared
    // with the daemon's startup setup and are idempotent + small. The
    // goal of --dry-run is "show me the scary changes before I commit"
    // not "no I/O at all" — surface that explicitly so the user isn't
    // surprised by the directory entries that DO land.
    console.log(`  ${dim("(--dry-run skips .mcp.json + CLAUDE.md writes; .deeppairing/ + hook setup still run — those are idempotent and small)")}\n`);
  }

  // II10 — wrap every write so --dry-run skips it but prints what would
  // have been written. Keeps the existing call-site shape so the four
  // writeFileSync / appendFileSync / copyFileSync sites in this function
  // don't have to be rearranged. Output describes the intent in the same
  // voice the existing console.log lines use so the dry-run feels like a
  // dress rehearsal, not a separate codepath.
  const writeFile = (p: string, content: string, label: string): void => {
    if (dryRun) {
      console.log(`  ${yellow("→")} would write ${label} (${content.length} bytes)`);
      return;
    }
    fs.writeFileSync(p, content);
  };
  const appendFile = (p: string, content: string, label: string): void => {
    if (dryRun) {
      console.log(`  ${yellow("→")} would append ${content.split("\n").length} lines to ${label}:`);
      // Show first 8 lines so the user can see what's about to land.
      const preview = content.split("\n").slice(0, 8).join("\n").trim();
      console.log(preview.split("\n").map((l) => `    ${dim("│ " + l)}`).join("\n"));
      const more = content.split("\n").length - 8;
      if (more > 0) console.log(`    ${dim(`│ … (${more} more lines)`)}`);
      return;
    }
    fs.appendFileSync(p, content);
  };

  // #538 — the session's project dir. Claude Code reads .mcp.json, CLAUDE.md and
  // .claude/settings.local.json from HERE (the worktree), while the ledger,
  // sessions and daemon stay on the canonical main-checkout root `cwd` (#536).
  // Tracked copies already exist in a worktree; untracked ones must be installed
  // here. In a main checkout hookRoot === cwd and nothing changes.
  const hookRoot = resolveProjectRoot().worktree?.workspaceRoot ?? cwd;
  // Back up an existing worktree settings file (exact bytes) before rewriting.
  const hookOpts = hookRoot !== cwd ? { backup: true } : {};
  if (hookRoot !== cwd) {
    console.log(`  ${dim("·")} Git worktree ${hookRoot}: installing .mcp.json, CLAUDE.md and hook rows here; the ledger and sessions stay shared with ${cwd}`);
  }

  // 1. Create .mcp.json
  const mcpPath = path.join(hookRoot, ".mcp.json");
  const serverConfig = getMcpServerConfig();

  if (fs.existsSync(mcpPath)) {
    let existing: any = {};
    try {
      existing = JSON.parse(fs.readFileSync(mcpPath, "utf-8"));
    } catch {
      console.log(`  ${dim("⚠")} Existing .mcp.json has invalid JSON — backing up and creating new one`);
      if (!dryRun) fs.copyFileSync(mcpPath, mcpPath + ".backup");
    }
    const existingLauncher = existing?.mcpServers?.deeppairing;
    const migrated = migrateLegacyMcpServerConfig(existingLauncher);
    if (migrated) {
      existing.mcpServers.deeppairing = migrated;
      const content = JSON.stringify(existing, null, 2) + "\n";
      if (dryRun) {
        writeFile(mcpPath, content, ".mcp.json (launcher migration)");
      } else {
        try {
          writeMcpConfigAtomic(mcpPath, content);
          console.log(`  ${green("✓")} Updated the deepPairing MCP launcher in .mcp.json`);
        } catch {
          console.log(`  ${yellow("!")} Could not update the deepPairing MCP launcher in ${mcpPath}. Check its permissions and retry with ${cliInvocation("doctor --fix")}.`);
        }
      }
    } else if (classifyMcpLauncher(existingLauncher) === "legacy") {
      console.log(`  ${yellow("!")} Deprecated deepPairing MCP launcher in ${mcpPath}. Update it manually using the replacement shown by ${cliInvocation("doctor")}.`);
    } else if (existingLauncher) {
      console.log(`  ${dim("✓")} .mcp.json already has deeppairing configured`);
    } else {
      existing.mcpServers = existing.mcpServers ?? {};
      existing.mcpServers.deeppairing = serverConfig;
      writeFile(mcpPath, JSON.stringify(existing, null, 2) + "\n", ".mcp.json (merged)");
      if (!dryRun) console.log(`  ${green("✓")} Updated .mcp.json with deeppairing server`);
    }
  } else {
    const mcpConfig = {
      mcpServers: {
        deeppairing: serverConfig,
      },
    };
    writeFile(mcpPath, JSON.stringify(mcpConfig, null, 2) + "\n", ".mcp.json (new)");
    if (!dryRun) console.log(`  ${green("✓")} Created .mcp.json`);
  }

  // 2. Update .gitignore (idempotent; shared with daemon startup setup)
  const gitignoreResult = ensureGitignoreEntry(cwd);
  if (!gitignoreResult.ok) {
    console.log(`  ${yellow("!")} ${gitignoreResult.message}`);
  } else if (gitignoreResult.changed) {
    console.log(`  ${green("✓")} ${gitignoreResult.message}`);
  } else if (!fs.existsSync(path.join(cwd, ".gitignore"))) {
    // init still creates .gitignore from scratch when missing — opt-in via init,
    // not from the daemon. The shared task no-ops if .gitignore is absent.
    fs.writeFileSync(path.join(cwd, ".gitignore"), ".deeppairing/\n");
    console.log(`  ${green("✓")} Created .gitignore with .deeppairing/`);
  } else {
    console.log(`  ${dim("✓")} ${gitignoreResult.message}`);
  }

  // 3. Add deepPairing instructions to CLAUDE.md so Claude follows the protocol
  const claudeMdPath = path.join(hookRoot, "CLAUDE.md");
  const dpMarker = "<!-- deepPairing -->";
  let claudeMdHasDP = false;

  if (fs.existsSync(claudeMdPath)) {
    const content = fs.readFileSync(claudeMdPath, "utf-8");
    claudeMdHasDP = content.includes(dpMarker);
  }

  if (claudeMdHasDP) {
    console.log(`  ${dim("✓")} CLAUDE.md already has deepPairing instructions`);
  } else {
    // II10 — when --minimal is set, skip the full skill / EMBEDDED_PROTOCOL
    // and write the short stub instead. Default (no flag) is the existing
    // full-protocol behavior — opt-in conservatism, not a default switch.
    let skillContent = "";
    if (minimal) {
      skillContent = MINIMAL_PROTOCOL;
    } else {
      // Try to load full skill file from package, fall back to embedded template.
      const skillSources = [
        path.join(__thisDir, "../../deeppairing.md"),
        path.join(__thisDir, "../deeppairing.md"),
      ];
      for (const src of skillSources) {
        if (fs.existsSync(src)) {
          skillContent = fs.readFileSync(src, "utf-8");
          break;
        }
      }
      // Embedded fallback — always available even if deeppairing.md is missing from the package
      if (!skillContent) {
        skillContent = EMBEDDED_PROTOCOL;
      }
    }

    const block = `\n\n${dpMarker}\n${skillContent}\n`;
    appendFile(claudeMdPath, block, `CLAUDE.md (${minimal ? "minimal stub" : "full protocol"})`);
    if (!dryRun) console.log(`  ${green("✓")} Added deepPairing protocol to CLAUDE.md${minimal ? " (minimal stub)" : ""}`);
  }

  // 4. Create .deeppairing directory (idempotent; shared with daemon startup setup)
  const dirResult = ensureDeepPairingDir(cwd);
  if (!dirResult.ok) {
    console.log(`  ${red("✗")} ${dirResult.message}`);
  } else if (dirResult.changed) {
    console.log(`  ${green("✓")} ${dirResult.message}`);
  }

  // 5. Set up Claude Code Stop hook (idempotent; shared with daemon startup setup)
  const hookResult = ensureStopHook(hookRoot, hookOpts);
  if (!hookResult.ok) {
    console.log(`  ${yellow("!")} ${hookResult.message}`);
  } else if (hookResult.changed) {
    console.log(`  ${green("✓")} ${hookResult.message} (warns at session end about pending reviews)`);
  } else {
    console.log(`  ${dim("✓")} ${hookResult.message}`);
  }

  // V2 — PostToolUse checkpoint hook. Forces present_code_change before
  // each Write/Edit/MultiEdit so the agent can't ship a wall of edits
  // silently after a green-lit plan.
  const ckptResult = ensureCheckpointHook(hookRoot, hookOpts);
  if (!ckptResult.ok) {
    console.log(`  ${yellow("!")} ${ckptResult.message}`);
  } else if (ckptResult.changed) {
    console.log(`  ${green("✓")} ${ckptResult.message} (reminds you once per file to put edits up for review)`);
  } else {
    console.log(`  ${dim("✓")} ${ckptResult.message}`);
  }

  // #170 — PreToolUse rejection-gate hook. INSTALL.md advertises `init` as
  // installing this, but until now only the daemon's first-start setup did
  // (runDaemonStartupSetup). Wiring it here makes the doc true AND gives a
  // real safety win: the concept-rejection gate is live from the very first
  // Claude Code session, not only after the daemon has booted once. Idempotent
  // (own-the-row) — the daemon's startup setup finds it already canonical and
  // writes nothing. In the rare init-AND-plugin case it double-installs like
  // the Stop hook does; doctor now detects that under plugin mode and offers
  // to remove the redundant project-local rows under --fix (#196).
  const preflightResult = ensurePreflightHook(hookRoot, hookOpts);
  if (!preflightResult.ok) {
    console.log(`  ${yellow("!")} ${preflightResult.message}`);
  } else if (preflightResult.changed) {
    console.log(`  ${green("✓")} ${preflightResult.message} (blocks re-proposing concepts you've rejected)`);
  } else {
    console.log(`  ${dim("✓")} ${preflightResult.message}`);
  }

  // #470 — the narrow Bash `ask`: when the agent's shell runs `stance allow`,
  // you get a prompt. Same own-the-row install as the preflight row.
  const askResult = ensureStanceAllowAskHook(hookRoot, hookOpts);
  if (!askResult.ok) {
    console.log(`  ${yellow("!")} ${askResult.message}`);
  } else if (askResult.changed) {
    console.log(`  ${green("✓")} ${askResult.message} (asks you before the agent's shell can grant an allowance)`);
  } else {
    console.log(`  ${dim("✓")} ${askResult.message}`);
  }

  // III8 — one-time prompt for the cross-project ledger publish opt-in.
  // Default is off. We surface this consciously so the user makes a real
  // choice about whether this project's rejections / approvals get
  // mirrored into ~/.deeppairing/philosophy/v1.json (where every other
  // deepPairing project on the machine can cite them). Skip silently in
  // dry-run, --yes, or non-TTY runs.
  if (!dryRun && !opts.yes && process.stdin.isTTY) {
    try {
      const projectName = path.basename(cwd);
      const seedStore = await openSeedStore(cwd);
      const current = seedStore.getGlobalLedgerPublish();
      if (!current) {
        console.log(`\n  ${dim("Cross-project ledger:")} deepPairing keeps a per-machine philosophy ledger at`);
        console.log(`  ${dim("~/.deeppairing/philosophy/v1.json. By default, this project's rejections /")}`);
        console.log(`  ${dim("approvals do NOT publish there (only this project's preflight uses them).")}`);
        console.log(`  ${dim("Publishing lets every other deepPairing project on this machine cite them —")}`);
        console.log(`  ${dim("compounding taste, but also extending trust to any tool that runs in this")}`);
        console.log(`  ${dim("project. You can flip this later: `deeppairing philosophy publish on|off`.\n")}`);
        const publish = await confirmPrompt(`  Publish ${bold(projectName)}'s rejections to the cross-project ledger? [y/N] `, /* default */ false);
        seedStore.setGlobalLedgerPublish(publish);
        console.log(`  ${green("✓")} Cross-project publish: ${publish ? bold("on") : "off"}\n`);
      }
      seedStore.forceFlush();
    } catch (err) {
      // Non-fatal — user can flip it later via the CLI.
      console.log(`  ${dim("(skipped ledger-publish prompt: " + (err as any)?.message + ")")}`);
    }
  }

  // Done
  console.log(`
  ${bold("Setup complete!")}

  ${dim("What happened:")}
  - .mcp.json configured (Claude Code will start the deepPairing server)
  - CLAUDE.md updated (Claude will follow the collaboration protocol)
  - .deeppairing/ created (session data stored here)
  - Claude Code hooks set up (warns at session end about pending reviews)

  ${dim("Next steps:")}
  1. Restart Claude Code to activate deepPairing
  2. Start coding — Claude will use deepPairing tools automatically
  3. Open the companion UI (URL shown when the server starts)

  ${dim("Claude will present findings, decisions, and plans. You review")}
  ${dim("and steer in the companion UI. Try: \"Analyze the auth module.\"")}

  ${dim("If anything goes sideways:")} ${bold(cliInvocation("doctor"))} ${dim("diagnoses;")} ${bold("--fix")} ${dim("heals.")}
`);

  // Q1: offer to launch the scripted demo so the user SEES the hook fire in
  // under a minute. The rejection-block moment is deepPairing's single most
  // distinctive mechanic; make it the first thing a new user experiences
  // rather than hoping they read the help and find `demo` themselves.
  if (opts.offerDemo === false) return;
  if (!opts.yes && !process.stdin.isTTY) return; // scripted setup — skip silently
  const shouldRun =
    opts.yes ||
    (await confirmPrompt(`  Want to see deepPairing's concept-aware rejection-block fire right now? [Y/n] `, /* default */ true));
  if (!shouldRun) {
    console.log(`  ${dim("Skipped. Run")} ${bold(cliInvocation("demo"))} ${dim("any time.")}`);
    console.log();
    return;
  }
  console.log();
  await demoCmd();
}


/** Tiny y/N prompt. Resolves to true on "y" / "yes" (case-insensitive).
 *  When `defaultYes` is true, bare Enter (empty answer) counts as yes — use
 *  for "[Y/n]" prompts where the expected path is to proceed. */
function confirmPrompt(question: string, defaultYes = false): Promise<boolean> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, (answer) => {
      rl.close();
      const trimmed = answer.trim();
      if (trimmed === "" && defaultYes) return resolve(true);
      resolve(/^y(es)?$/i.test(trimmed));
    });
  });
}

/**
 * `deeppairing export <format> [sessionId]` — print a session export to
 * stdout so users can pipe it into clipboard / file / PR tooling.
 *   format: full | pr-description | pr-comments | adr | replay | learnings | html
 *   sessionId: defaults to the most recent session in this project
 *
 * Q5 — `html` is the odd one out and deliberately so: it WRITES a
 * self-contained shareable page to `.deeppairing/exports/` and prints the
 * path, because a whole HTML page on stdout is not something anyone wants to
 * pipe. `--redact-code` drops the code bodies (file names + shapes stay).
 */
async function exportCmd(format: string, sessionId?: string, opts: { redactCode?: boolean } = {}) {
  const validFormats = ["full", "pr-description", "pr-comments", "adr", "replay", "learnings", "html"];
  if (!validFormats.includes(format)) {
    console.error(`  ${red("✗")} Unknown format "${format}". Valid: ${validFormats.join(", ")}`);
    process.exit(1);
  }

  // Prefer the daemon if it's reachable — it has active-session data. Fall
  // back to reading the session directly from disk via FileStore. Read the
  // port from daemon.json (written by the daemon on bind); fall back to the
  // default for the "no daemon running" case (we'll then land in the
  // filesystem path below).
  let port = DEFAULT_PORT;
  try {
    const daemonInfoPath = path.join(cwd, ".deeppairing", "daemon.json");
    if (fs.existsSync(daemonInfoPath)) {
      const infoFile = JSON.parse(fs.readFileSync(daemonInfoPath, "utf-8"));
      if (typeof infoFile?.port === "number") port = infoFile.port;
    }
  } catch {}
  let chosenSessionId = sessionId;

  try {
    const res = await fetch(`http://localhost:${port}/api/sessions`, { signal: AbortSignal.timeout(1500) });
    if (res.ok) {
      const data: any = await res.json();
      const sessions: any[] = data.sessions ?? [];
      if (!chosenSessionId && sessions.length > 0) {
        chosenSessionId = sessions[0].id; // most recent — listSessions sorts by lastActivity
      }
    }
  } catch {
    // daemon unreachable — we'll try the filesystem fallback below
  }

  if (!chosenSessionId) {
    console.error(`  ${red("✗")} No sessionId provided and no sessions found. Start a deepPairing session first.`);
    process.exit(1);
  }

  // Q5 — the shareable page. Same daemon-first / filesystem-fallback shape as
  // the markdown formats; the difference is the delivery (a file + its path).
  if (format === "html") {
    const includeCode = !opts.redactCode;
    const { writeSessionHtml } = await import("../export/html-export.js");
    const generatedAt = new Date().toISOString();
    let html: string | null = null;
    try {
      // R3 (SURGICAL HUNK — R1 owns the rest of this file) — the CLI's daemon
      // fetch sent only X-Session-Id. II2 made the daemon fail-closed on a
      // missing X-Project-Hash, so this request had been 403ing SILENTLY since
      // that flip: `res.ok` was false, the catch-free branch fell through, and
      // `deeppairing export --format html` quietly produced the LOCAL fallback
      // page instead — a different page, missing the gate breadcrumbs, from the
      // command whose whole job is to produce the same artifact as the UI.
      // Authenticate the way the browser does.
      const { projectHashOf } = await import("../project-root.js");
      const res = await fetch(
        `http://localhost:${port}/api/export.html?includeCode=${includeCode ? "1" : "0"}`,
        {
          signal: AbortSignal.timeout(5000),
          headers: { "X-Session-Id": chosenSessionId, "X-Project-Hash": projectHashOf(cwd) },
        },
      );
      if (res.ok) html = await res.text();
    } catch {
      // daemon unreachable — assemble it locally below
    }
    if (html === null) {
      const { FileStore } = await import("../store/file-store.js");
      const { assembleSessionHtml } = await import("../export/html-export.js");
      try {
        const state = FileStore.loadSession(cwd, chosenSessionId);
        html = await assembleSessionHtml(state as any, {
          includeCode,
          projectRoot: cwd,
          version: SERVER_VERSION,
          generatedAt,
          // R3 — the OTHER half of the parity fix. With no store the fallback
          // gathered no preflight traces, so a page built with the daemon down
          // was missing the gate breadcrumbs a page built with it up carries.
          // A FileStore opened on the same session reads them off disk, so both
          // paths render the same beats.
          store: new FileStore(cwd, chosenSessionId) as any,
        });
      } catch (err) {
        console.error(`  ${red("✗")} Failed to load session "${chosenSessionId}": ${errorMessage(err)}`);
        process.exit(1);
      }
    }
    const file = writeSessionHtml(cwd, chosenSessionId, html!, generatedAt);
    console.log(file);
    // F6 — warn-only secret check. stdout stays JUST the path (it is piped);
    // the warning goes to stderr where a human reads it.
    try {
      const { FileStore: FS } = await import("../store/file-store.js");
      const { secretWarningFor } = await import("../export/html-export.js");
      const warning = secretWarningFor(FS.loadSession(cwd, chosenSessionId));
      if (warning) console.error(`  ${yellow("⚠")} ${warning}`);
    } catch {
      /* the check must never fail the export */
    }
    console.error(
      `  ${dim("Self-contained page — open it in a browser or send the file to anyone.")}\n` +
      `  ${dim("For a page a stranger can follow, ask Claude to run /deeppairing:share (it composes the narrative).")}`,
    );
    return;
  }

  try {
    const res = await fetch(`http://localhost:${port}/api/export?format=${encodeURIComponent(format)}`, {
      signal: AbortSignal.timeout(3000),
      headers: { "X-Session-Id": chosenSessionId },
    });
    if (res.ok) {
      const markdown = await res.text();
      process.stdout.write(markdown);
      return;
    }
  } catch {
    // fall through to filesystem path
  }

  // Filesystem fallback — load the session directly
  const { FileStore } = await import("../store/file-store.js");
  const { formatSessionMarkdown } = await import("../export/format-markdown.js");
  try {
    const state = FileStore.loadSession(cwd, chosenSessionId);
    const markdown = formatSessionMarkdown(state as any, format as any);
    process.stdout.write(markdown);
  } catch (err) {
    console.error(`  ${red("✗")} Failed to load session "${chosenSessionId}": ${errorMessage(err)}`);
    process.exit(1);
  }
}

/**
 * Open the per-project preferences store under the SAME deterministic seed
 * session id `init` uses (`session_<name>_<hash>`), so CLI reads/writes of
 * .deeppairing/preferences.json never mint stray session directories.
 */
async function openSeedStore(projectRoot: string): Promise<import("../store/file-store.js").FileStore> {
  const { FileStore } = await import("../store/file-store.js");
  const crypto = await import("node:crypto");
  const projectName = path.basename(projectRoot);
  const safeProjectName = projectName.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 32);
  const projectHash = crypto.createHash("sha256").update(projectRoot).digest("hex").slice(0, 8);
  return new FileStore(projectRoot, `session_${safeProjectName}_${projectHash}`);
}

/** Open only project preferences for CLI `stance list` / `stance retire`, without creating a session directory. */
async function openPreferencesStore(projectRoot: string): Promise<import("../store/file-store.js").ProjectPreferencesStoreView> {
  const { FileStore } = await import("../store/file-store.js");
  return FileStore.openPreferencesStore(projectRoot);
}

/**
 * P5 — `deeppairing philosophy {export|import|publish}`. The Philosophy
 * Ledger at `~/.deeppairing/philosophy/v1.json` compounds across every
 * deepPairing project; export/import make it portable so the "your taste
 * travels with you" claim survives moving machines. `publish on|off` flips
 * THIS project's write opt-in (III8) — the flag init's one-time prompt sets
 * in .deeppairing/preferences.json.
 */
async function philosophyCmd(sub: string | undefined, rest: string[]): Promise<void> {
  if (sub === "publish") {
    // III8 — the runtime copy in `init` has promised "flip this later:
    // `deeppairing philosophy publish on|off`" since the opt-in shipped;
    // this honors it. Per-project (reads cwd), NOT the global ledger:
    // it toggles `globalLedgerPublish` in <project>/.deeppairing/preferences.json.
    const arg = rest.find((a) => !a.startsWith("-"));
    if (arg !== undefined && arg !== "on" && arg !== "off") {
      console.error(`  ${red("✗")} philosophy publish takes "on" or "off" (got "${arg}").`);
      process.exit(1);
    }
    const projectName = path.basename(cwd);
    const seedStore = await openSeedStore(cwd);
    if (arg === undefined) {
      // Bare `philosophy publish` reports the current state.
      const current = seedStore.getGlobalLedgerPublish();
      console.log(`\n  Cross-project ledger publish for ${bold(projectName)}: ${bold(current ? "on" : "off")}`);
      console.log(`  ${dim("Flip it: " + cliInvocation("philosophy publish on|off"))}\n`);
      seedStore.forceFlush();
      return;
    }
    seedStore.setGlobalLedgerPublish(arg === "on");
    seedStore.forceFlush();
    console.log(`\n  ${green("✓")} Cross-project ledger publish for ${bold(projectName)}: ${bold(arg)}`);
    if (arg === "on") {
      console.log(`  ${dim("This project's rejections/approvals now mirror into ~/.deeppairing/philosophy/v1.json,")}`);
      console.log(`  ${dim("where every other deepPairing project on this machine can cite them.")}\n`);
    } else {
      console.log(`  ${dim("New rejections/approvals stay local to this project. Reads from the global")}`);
      console.log(`  ${dim("ledger are unaffected (they are always on).")}\n`);
    }
    return;
  }

  const { GlobalStore } = await import("../store/global-store.js");
  const store = new GlobalStore();

  if (sub === "export") {
    // Print to stdout so callers can redirect: `node packages/mcp-server/dist/cli/init.js philosophy export > stances.json`
    process.stdout.write(JSON.stringify(store.exportLedger(), null, 2) + "\n");
    return;
  }

  if (sub === "import") {
    const file = rest.find((a) => !a.startsWith("-"));
    const merge = rest.includes("--merge");
    if (!file) {
      console.error(`  ${red("✗")} philosophy import requires a file path.`);
      console.error(`  ${dim("   Example: " + cliInvocation("philosophy import stances.json --merge"))}`);
      process.exit(1);
    }
    if (!merge) {
      console.error(`  ${red("✗")} Refusing to import without --merge (prevents accidental replace).`);
      console.error(`  ${dim("   Re-run with --merge to add stances into your existing ledger.")}`);
      process.exit(1);
    }
    if (!fs.existsSync(file!)) {
      console.error(`  ${red("✗")} File not found: ${file}`);
      process.exit(1);
    }
    let raw: unknown;
    try {
      raw = JSON.parse(fs.readFileSync(file!, "utf-8"));
    } catch (err) {
      console.error(`  ${red("✗")} ${file} is not valid JSON: ${errorMessage(err)}`);
      process.exit(1);
    }
    const summary = store.importLedger(raw);
    console.log(bold("\n  deepPairing philosophy import"));
    console.log(`  ${green("✓")} Merged ${file} into ${store.getLedgerPath()}`);
    console.log(`    ${dim("concepts added:")}   ${summary.conceptsAdded}`);
    console.log(`    ${dim("concepts merged:")}  ${summary.conceptsMerged}`);
    console.log(`    ${dim("instances added:")}  ${summary.instancesAdded}`);
    console.log();
    return;
  }

  if (sub === "remove") {
    // First-class stance removal — the ledger's missing exit. The override
    // valve is local-blocks-only; before this the only way to drop a stance
    // from ~/.deeppairing/philosophy/v1.json was hand-editing the JSON.
    // Removes the WHOLE concept entry; the store snapshots the ledger to
    // a fresh `.removed-<ts>` before every removal (reversible —
    // copy it back, or `philosophy import <backup> --merge`).
    const concept = rest.filter((a) => !a.startsWith("-")).join(" ").trim();
    if (!concept) {
      console.error(`  ${red("✗")} philosophy remove requires a concept.`);
      console.error(`  ${dim("   Example: " + cliInvocation('philosophy remove "global mutable state"'))}`);
      process.exit(1);
    }
    let result;
    try {
      result = store.removeConcept(concept);
    } catch (err) {
      console.error(`  ${red("✗")} Could not remove the stance: ${err instanceof Error ? err.message : err}`);
      process.exit(1);
    }
    if (!result) {
      console.error(`  ${red("✗")} No stance recorded for "${concept}" in ${store.getLedgerPath()}.`);
      console.error(`  ${dim("   List your stances: " + cliInvocation("philosophy export") + " | jq '.concepts | keys'")}`);
      process.exit(1);
    }
    console.log(bold("\n  deepPairing philosophy remove"));
    console.log(`  ${green("✓")} Removed "${result!.concept}" — ${result!.instanceCount} instance(s) of taste history deleted`);
    console.log(`    ${dim("from:")}   ${store.getLedgerPath()}`);
    console.log(`    ${dim("backup:")} ${result!.backupPath ?? "(none)"}`);
    console.log(`  ${dim("Changed your mind? Restore the backup over the ledger, or re-merge it:")}`);
    console.log(`  ${dim("  " + cliInvocation(`philosophy import ${result!.backupPath ?? "<backup>"} --merge`))}\n`);
    return;
  }

  console.error(`  ${red("✗")} Unknown philosophy subcommand: ${sub ?? "(none)"}. Try: export | import <file> --merge | publish on|off | remove <concept>`);
  process.exit(1);
}

/**
 * P3 — `deeppairing team init` — scaffold a .deeppairing/team.json for a
 * repo. The file is committable; each preference carries a concept,
 * rationale, and a require/prefer/avoid kind. Surfaced to the agent
 * alongside personal philosophy + structural guardrails (never merged).
 */
function teamInitCmd(force: boolean): void {
  console.log(bold("\n  deepPairing team init"));

  const dpDir = path.join(cwd, ".deeppairing");
  const teamFile = path.join(dpDir, "team.json");

  if (fs.existsSync(teamFile) && !force) {
    console.log(`  ${yellow("!")} ${teamFile} already exists.`);
    console.log(`  ${dim("Edit it directly, or re-run with --force to overwrite.")}`);
    return;
  }

  const template = {
    version: 1,
    preferences: [
      {
        id: "example-prefer-repository-pattern",
        kind: "prefer",
        concept: "repository pattern for data access",
        rationale: "keeps SQL and transaction logic out of route handlers; easier to test in isolation",
        scope: { paths: ["packages/api/**"] },
        addedBy: "your-handle",
        addedAt: new Date().toISOString(),
      },
      {
        id: "example-avoid-global-mutable-state",
        kind: "avoid",
        concept: "global mutable state for config",
        rationale: "broke testability on prior project — prefer dependency injection",
        addedBy: "your-handle",
        addedAt: new Date().toISOString(),
      },
    ],
  };

  fs.mkdirSync(dpDir, { recursive: true });
  const body =
    `// .deeppairing/team.json — team-agreed conventions, committable.\n` +
    `// The agent sees these on first tool call and the pre-flight validator\n` +
    `// uses them to refuse proposals that conflict with 'avoid' rules or\n` +
    `// that touch a domain without the required approach.\n` +
    `//\n` +
    `// Kinds:\n` +
    `//   'require' — phrase as "<thing> for <domain>" (e.g. "argon2id for\n` +
    `//               password hashing"). A proposal mentioning the domain\n` +
    `//               but not the thing is a violation.\n` +
    `//   'avoid'   — match on concept tokens against the proposal.\n` +
    `//   'prefer'  — taste; agent sees it, pre-flight never blocks.\n` +
    `//\n` +
    `// Edit these examples or replace with your team's real stances.\n\n` +
    JSON.stringify(template, null, 2) + "\n";

  fs.writeFileSync(teamFile, body);
  console.log(`  ${green("✓")} Wrote ${teamFile}`);
  console.log();
  console.log(`  ${dim("Next steps:")}`);
  console.log(`    1. Edit the two example preferences to match your team's stances.`);
  console.log(`    2. Commit the file — teammates' deepPairing sessions will pick it up.`);
  console.log(`    3. Restart any active Claude Code sessions so the new prefs load.`);
  console.log();
}

/**
 * `deeppairing demo` — prove the hook in under a minute.
 *
 * Spins up the daemon, creates a demo session, walks it through a
 * rejection → re-proposal → pre-flight block, then opens the companion UI
 * to watch it land. No Claude Code needed. This is the "in 5 minutes, a
 * new user sees the agent being refused by concept" thesis, made concrete.
 */
async function demoCmd(): Promise<void> {
  // #471 — the demo runs in an isolated sandbox (throwaway HOME + synthetic
  // sample project, its own port window, deleted on exit) instead of starting
  // the REAL daemon for the current directory and writing demo sessions into
  // its .deeppairing/. Same runner as the shipped `server/demo.mjs`.
  const { runIsolatedDemo } = await import("./isolated-demo.js");
  const here = path.dirname(fileURLToPath(import.meta.url));
  // dist/cli/init.js → dist/daemon/index.js; a tsx run of src/cli/init.ts →
  // the built dist beside src (the demo always runs a BUILT daemon with plain node).
  const daemonScript = [
    path.join(here, "../daemon/index.js"),
    path.join(here, "../../dist/daemon/index.js"),
    path.join(here, "daemon.js"),
  ].find((p) => fs.existsSync(p));
  if (!daemonScript) {
    console.error(`  ${red("✗")} Could not find the built daemon next to ${here}. Run \`pnpm build\` first, or use the plugin's server/demo.mjs.`);
    process.exit(1);
  }
  process.exit(await runIsolatedDemo({ daemonScript }));
}

/**
 * `deeppairing post-pr-review <pr> --session-id ID [--event EVENT] [--repost]`
 *  — post the explicitly specified pairing session's findings as inline
 *  comments on a GitHub PR. Uses the `gh` CLI.
 */
async function postPrReviewCmd(ref: string, sessionId?: string, event?: string, repost = false) {
  const { FileStore } = await import("../store/file-store.js");
  const { authorizeReviewPost, findingOmissionMessage } = await import("../github/review-authorization.js");
  const { authorizeDurableReview } = await import("../github/authorized-durable-review.js");
  const { executeDurableReviewPost } = await import("../github/durable-review-post.js");
  const { ReviewPostJournal } = await import("../store/review-post-journal.js");
  const {
    postPreparedPrReview,
    preparePrReviewTarget,
    parsePrRef,
    GhMissingError,
    GhNotAuthedError,
  } = await import("../github/post-review.js");

  // #344 M1 — membership check BEFORE any store is constructed. `new
  // FileStore(cwd, id)` creates the session directory, so a typo used to
  // manufacture a session and a fresh unguarded journal on its way to failing;
  // and this happens before `preparePrReviewTarget`, so a bad id never reaches
  // `gh` either. Naming a DIFFERENT existing session stays the operator's
  // explicit choice — this establishes only that the id already exists here.
  const { selectPostingSession, readSessionDirectories } = await import("./session-selection.js");
  const selected = selectPostingSession({
    requested: sessionId,
    readable: FileStore.listSessions(cwd).map((s) => s.id),
    directories: readSessionDirectories(cwd),
  });
  if (!selected.ok) {
    console.error(`  ${red("✗")} ${selected.message}`);
    process.exit(1);
  }
  const chosenSessionId = selected.sessionId;

  // R1 (#279) — a live FileStore, not the static loadSession snapshot: this
  // door must also STAMP the landed review (see below), and the stamp writes
  // its own sidecar file. Nothing else about the session is mutated here, so
  // sharing the directory with a running daemon stays safe.
  let state: any;
  try {
    const initialReader = new FileStore(cwd, chosenSessionId);
    try {
      state = initialReader.getReviewPostState();
    } finally {
      // Read-only snapshots are disposed, never force-flushed: flushing a
      // stale cache here could overwrite a daemon verdict that arrived later.
      initialReader.dispose();
    }
  } catch (err) {
    console.error(`  ${red("✗")} Could not load session "${chosenSessionId}": ${errorMessage(err)}`);
    process.exit(1);
  }

  // Q6 (#232) B1 — the SECOND door out of this machine. It runs the identical
  // authorization gate as the MCP tool (one function, two callers): only
  // findings your pair approved in the companion UI may be posted, and an
  // APPROVE needs their approval on the external changeset. No --force.
  //
  // R1 (#279) — the raw `--event` value goes in UNTOUCHED and the gate
  // normalizes it. Pre-R1 this door cast the flag and defaulted it locally,
  // which is how "bogus", "MERGE" and a lowercase "approve" all reached the
  // gate from here — and "approve" then slipped past its uppercase comparison,
  // skipping the very authorization the APPROVE event exists to require.
  // (A parity test greps this function for that old shape; don't restore it.)
  const auth = authorizeReviewPost(state, { event, pr: ref, repost });
  if (!auth.ok) {
    console.error(`  ${red("✗")} ${auth.reason}`);
    process.exit(1);
  }

  try {
    const prepared = await preparePrReviewTarget({ ref });
    const target = prepared.target;
    // #343 — use a genuinely new disk snapshot after every remote preparation
    // await. The earlier reader may be stale while the daemon records a new
    // verdict, and forceFlush would be actively unsafe here. Dispose this
    // read-only instance before the final authorization gate and network send.
    const authorizeFresh = () => {
      const finalReader = new FileStore(cwd, chosenSessionId);
      try {
        return authorizeDurableReview(finalReader.getReviewPostState(), { event, repost }, prepared);
      } finally {
        finalReader.dispose();
      }
    };
    const { payload, identity, omittedFindings, revisionRequestedFindings } = authorizeFresh();
    const posted = await executeDurableReviewPost({
      store: new ReviewPostJournal(cwd, chosenSessionId), payload, identity, repost,
      reauthorize: () => authorizeFresh().identity,
      send: (canonicalTarget, frozenPayload) => postPreparedPrReview({ target: canonicalTarget, payload: frozenPayload }),
    });
    const { result } = posted;
    console.log(`  ${green("✓")} Posted ${payload.comments.length} inline comment${payload.comments.length === 1 ? "" : "s"} on PR ${ref}`);
    if (result.htmlUrl) console.log(`    ${dim(result.htmlUrl)}`);
    if (omittedFindings > 0) console.log(`    ${dim(findingOmissionMessage(omittedFindings, revisionRequestedFindings).trimStart())}`);
    if (posted.receipt === "unconfirmed") {
      console.error(`  ${red("!")} Review ${posted.operationId} posted, but its durable receipt is unconfirmed. Do not retry or repost; reconcile this operation first.`);
    }
    // R1 (#279) — same stamp the MCP door writes, into the same sidecar, so a
    // duplicate post is refused no matter which door it comes from.
    try {
      const parsed = parsePrRef(target);
      const recorder = new FileStore(cwd, chosenSessionId);
      try {
        recorder.recordPostedReview({
          pr: ref,
          prNumber: parsed.number,
          ...(parsed.owner ? { owner: parsed.owner } : {}),
          ...(parsed.repo ? { repo: parsed.repo } : {}),
          event: payload.event,
          reviewId: result.id,
          url: result.htmlUrl,
          postedAt: new Date().toISOString(),
          commentCount: payload.comments.length,
        });
      } finally {
        recorder.dispose();
      }
      console.log(`    ${dim(posted.receipt === "recorded" ? "Recorded — a second post to this PR needs --repost." : "Legacy history recorded; durable operation still needs reconciliation.")}`);
    } catch (stampErr) {
      console.error(`  ${red("!")} The review posted, but recording it locally failed: ${errorMessage(stampErr)}`);
    }
  } catch (err) {
    if (err instanceof GhMissingError || err instanceof GhNotAuthedError) {
      console.error(`  ${red("✗")} ${err.message}`);
    } else {
      console.error(`  ${red("✗")} post-pr-review failed: ${errorMessage(err)}`);
    }
    process.exit(1);
  }
}

/**
 * U0.6 — `deeppairing sessions {list|prune}` — surface and clean up the
 * orphan sessions a user accumulated under the old non-deterministic
 * sessionId scheme. After the deterministic-id fix in standalone.ts, every
 * fresh wrapper for a project lands on the same session — but old session
 * dirs from before the fix linger and confuse the UI when it auto-selects
 * the most recent one.
 */
async function sessionsCmd(sub: string | undefined, rest: string[]): Promise<void> {
  const { FileStore } = await import("../store/file-store.js");
  const sessions = FileStore.listSessions(cwd);

  if (sub === "list" || sub === undefined) {
    if (sessions.length === 0) {
      console.log(`  ${dim("·")} No sessions found in ${path.join(cwd, ".deeppairing", "sessions")}`);
      return;
    }
    console.log(bold("\n  deepPairing sessions"));
    console.log(`  ${dim("Found")} ${sessions.length} ${dim("session(s) in this project:")}\n`);
    for (const s of sessions) {
      const age = s.lastActivity ? humanAge(s.lastActivity) : "(no activity)";
      console.log(`    ${dim("·")} ${s.id} ${dim(`— ${s.artifactCount} artifacts, last activity ${age}`)}`);
    }
    console.log();
    console.log(`  ${dim("To remove empty/stale sessions:")} ${bold(cliInvocation("sessions prune"))} ${dim("[--yes]")}`);
    console.log();
    return;
  }

  if (sub === "merge") {
    // U0.6 — rescue data from sessions split by the pre-fix non-deterministic
    // sessionId scheme. Common case: the UI wrote comments into one session
    // while the agent's wrapper recorded the artifact in another, both for
    // the same project. Merge collapses them by appending source records
    // into the target's JSON files (no FileStore lifecycle dance).
    const fromId = rest.find((a) => !a.startsWith("-") && rest.indexOf(a) === 0);
    const intoId = rest.filter((a) => !a.startsWith("-"))[1];
    if (!fromId || !intoId) {
      console.error(`  ${red("✗")} Usage: ${cliInvocation("sessions merge <from-id> <into-id>")}`);
      console.error(`  ${dim("   Example: sessions merge session_1777131724008 session_1777131802548_951295")}`);
      process.exit(1);
    }
    if (fromId === intoId) {
      console.error(`  ${red("✗")} from and into must differ.`);
      process.exit(1);
    }
    if (!/^[a-zA-Z0-9_-]+$/.test(fromId) || !/^[a-zA-Z0-9_-]+$/.test(intoId)) {
      console.error(`  ${red("✗")} Session ids may contain only letters, numbers, underscores, and hyphens.`);
      process.exit(1);
    }
    const sessionsDir = path.join(cwd, ".deeppairing", "sessions");
    const resolvedSessionsDir = path.resolve(sessionsDir);
    const fromDir = path.resolve(resolvedSessionsDir, fromId);
    const intoDir = path.resolve(resolvedSessionsDir, intoId);
    if (path.dirname(fromDir) !== resolvedSessionsDir || path.dirname(intoDir) !== resolvedSessionsDir) {
      console.error(`  ${red("✗")} Session path escaped the sessions directory.`);
      process.exit(1);
    }
    if (!fs.existsSync(fromDir)) {
      console.error(`  ${red("✗")} Source session directory not found: ${fromDir}`);
      process.exit(1);
    }
    if (!fs.existsSync(intoDir)) {
      console.error(`  ${red("✗")} Target session directory not found: ${intoDir}`);
      process.exit(1);
    }

    // The merge is shape-aware per file. Each session JSON is an array of
    // records; we concat + dedupe on `id` (target wins on collisions because
    // the user explicitly chose it as the canonical store).
    const filesToMerge = ["artifacts.json", "comments.json", "decisions.json", "plan-reviews.json", "requests.json", "retrospectives.json"];
    const summary: Record<string, { from: number; into: number; merged: number }> = {};
    const { mergedVerdictCount, VERDICT_COUNT_FILE } = await import("../store/merge-verdict-count.js");
    let verdictsIncomplete = false;
    const claimDirs = [fromDir, intoDir].sort((a, b) => a.localeCompare(b));
    withSessionFlushLock(path.join(claimDirs[0]!, ".flush.lock"), () => {
      withSessionFlushLock(path.join(claimDirs[1]!, ".flush.lock"), () => {
        const plans: Array<{ file: string; intoPath: string; merged: any[]; from: number; into: number; added: number }> = [];
        // Validate every managed array before the first replacement. The merge
        // still is not cross-file transactional, but malformed late files can
        // no longer leave earlier files changed before the command refuses.
        for (const file of filesToMerge) {
          const fromPath = path.join(fromDir, file);
          const intoPath = path.join(intoDir, file);
          if (!fs.existsSync(fromPath)) continue;
          const fromArr: unknown = JSON.parse(fs.readFileSync(fromPath, "utf-8"));
          const intoArr: unknown = fs.existsSync(intoPath)
            ? JSON.parse(fs.readFileSync(intoPath, "utf-8"))
            : [];
          if (!Array.isArray(fromArr) || !Array.isArray(intoArr)) {
            throw new Error(`Cannot merge ${file}: source and target must both contain JSON arrays`);
          }
          const seen = new Set(intoArr.map((r) => r?.id ?? r?.decisionId ?? r?.artifactId).filter(Boolean));
          const additions = fromArr.filter((r) => {
            const key = r?.id ?? r?.decisionId ?? r?.artifactId;
            return key && !seen.has(key);
          }).map((record) => {
            const copy = { ...record };
            if (copy.sessionId) copy.sessionId = intoId;
            return copy;
          });
          plans.push({ file, intoPath, merged: [...intoArr, ...additions], from: fromArr.length, into: intoArr.length, added: additions.length });
        }
        // First, so stopping partway leaves posting blocked, never allowed.
        const count = mergedVerdictCount(fromDir, intoDir);
        verdictsIncomplete = typeof count === "object";
        if (count !== undefined) writeJsonAtomic(path.join(intoDir, VERDICT_COUNT_FILE), count);
        for (const plan of plans) {
          writeJsonAtomic(plan.intoPath, plan.merged);
          summary[plan.file] = { from: plan.from, into: plan.into, merged: plan.added };
        }
      });
    });

    console.log(bold("\n  deepPairing sessions merge"));
    console.log(`  ${green("✓")} Merged ${fromId} → ${intoId}`);
    for (const [file, s] of Object.entries(summary)) {
      console.log(`    ${dim("·")} ${file.padEnd(22)} +${s.merged} record(s) ${dim(`(from=${s.from}, into=${s.into})`)}`);
    }
    if (verdictsIncomplete) {
      // The source may hold the only backup of the missing verdict.
      console.log(`  ${red("!")} Some finding verdicts are missing or ambiguous, so ${intoId} can't post reviews to GitHub.`);
      console.log(`  ${dim(`Source kept at ${fromDir}. Your comments were merged.`)}`);
      console.log(`  ${dim("To post, review the findings again in a new session.")}\n`);
      return;
    }
    const yes = rest.includes("--yes") || rest.includes("-y");
    const removeSrc = yes || (process.stdin.isTTY ? await confirmPrompt(`\n  Remove source ${fromId}? [y/N] `) : false);
    if (removeSrc) {
      fs.rmSync(fromDir, { recursive: true, force: true });
      console.log(`  ${green("✓")} Removed ${fromDir}`);
    } else {
      console.log(`  ${dim("Source kept. Re-run with the same args to retry, or `rm -rf` it manually.")}`);
    }
    console.log();
    console.log(`  ${dim("Restart Claude Code so the agent's wrapper picks up the merged session state.")}`);
    console.log();
    return;
  }

  if (sub === "prune") {
    const yes = rest.includes("--yes") || rest.includes("-y");
    // Prune criteria: empty (zero artifacts) AND older than 1h, OR explicitly
    // empty for >24h regardless of activity. We keep recently-empty sessions
    // because the wrapper just registered and the user hasn't done anything
    // yet; deleting it would be confusing.
    const now = Date.now();
    const HOUR = 60 * 60 * 1000;
    const candidates = sessions.filter((s) => {
      if (s.artifactCount > 0) return false;
      const last = s.lastActivity ? new Date(s.lastActivity).getTime() : 0;
      const ageMs = now - last;
      return ageMs > HOUR;
    });

    if (candidates.length === 0) {
      console.log(`  ${green("✓")} Nothing to prune. ${sessions.length} active session(s) remain.`);
      return;
    }

    console.log(bold(`\n  Will remove ${candidates.length} empty/stale session(s):`));
    for (const c of candidates) {
      console.log(`    ${dim("·")} ${c.id}`);
    }
    console.log();
    const confirmed = yes || (process.stdin.isTTY ? await confirmPrompt(`  Proceed? [y/N] `) : false);
    if (!confirmed) {
      console.log(`  ${dim("Cancelled.")}`);
      return;
    }
    let removed = 0;
    for (const c of candidates) {
      const dir = path.join(cwd, ".deeppairing", "sessions", c.id);
      try {
        fs.rmSync(dir, { recursive: true, force: true });
        removed++;
      } catch (err) {
        console.log(`    ${red("✗")} ${c.id}: ${errorMessage(err)}`);
      }
    }
    console.log(`  ${green("✓")} Removed ${removed} session(s).`);
    return;
  }

  console.error(`  ${red("✗")} Unknown sessions subcommand: ${sub}. Try: sessions list | sessions prune [--yes]`);
  process.exit(1);
}

function humanAge(iso: string): string {
  const ms = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(ms) || ms < 0) return "(unknown)";
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  return `${Math.floor(hr / 24)}d ago`;
}

// --- CLI entry point with argument parsing ---
const args = process.argv.slice(2);
const cmd = args[0];

// Cross-platform "open URL". Inline so the CLI doesn't import daemon.ts
// (which runs setup at module load).
function openUrl(url: string): void {
  const bin = process.platform === "darwin" ? "open"
    : process.platform === "win32" ? "cmd"
    : "xdg-open";
  const argv = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  const child = spawn(bin, argv, { stdio: "ignore", detached: true });
  child.on("error", () => {}); // swallow (no GUI / no binary)
  child.unref();
}

/** Print the companion UI URL for THIS project. Reuses resolveDaemonStatus so
 *  subdirectories walk up cleanly and only our project's live daemon wins;
 *  URL → stdout (pipeable: `xdg-open $(deeppairing url)`); notes → stderr. */
async function urlCmd(opts: { open?: boolean } = {}): Promise<void> {
  await runUrlCommand({
    open: opts.open,
    startDir: cwd,
    openUrl,
    writeErr: (line) => console.error(dim(line)),
  });
}

/**
 * #163 — `deeppairing port`: print JUST the port number to stdout so it's
 * scriptable (`open http://localhost:$(deeppairing port)`). When no daemon is
 * running we STILL print the deterministic port to stdout (where it would bind)
 * and send a one-line note to STDERR so stdout stays clean for `$(...)`.
 *
 * Resolves the project root from cwd via the shared resolver's walk-up (robust
 * when `!`-run from a subdirectory) and honors CLAUDE_PROJECT_DIR /
 * DEEPPAIRING_PROJECT_ROOT (resolveProjectRoot, inside resolveDaemonStatus).
 */
async function portCmd(): Promise<void> {
  const status = await resolveDaemonStatus({ startDir: cwd });
  console.log(String(status.port));
  if (!status.alive) {
    console.error(`  ${dim("(no daemon running for this project; would bind here)")}`);
  }
}

/**
 * #163 — `deeppairing status`: the friendly picture — port, companion URL, pid,
 * version, running/alive, projectRoot, projectHash. Human-formatted, matching
 * the doctor/init output style.
 */
async function statusCmd(): Promise<void> {
  console.log(bold("\n  deepPairing status\n"));
  const status = await resolveDaemonStatus({ startDir: cwd });

  const state = status.alive
    ? green("running")
    : status.running
      ? yellow("stale (daemon.json present, not responding)")
      : dim("not running");
  console.log(`  ${status.alive ? green("✓") : status.running ? yellow("!") : dim("·")} ${state}`);
  console.log(`    ${dim("companion URL:")} ${bold(status.companionUrl)}`);
  console.log(`    ${dim("port:")}         ${status.port}${status.alive ? "" : dim("  (deterministic — where it would bind)")}`);
  if (status.pid !== undefined) console.log(`    ${dim("pid:")}          ${status.pid}`);
  if (status.version) console.log(`    ${dim("version:")}      v${status.version}`);
  console.log(`    ${dim("projectRoot:")}  ${status.projectRoot}`);
  console.log(`    ${dim("projectHash:")}  ${status.projectHash}`);
  console.log();
  console.log(`  ${dim("Tip: run")} ${bold("deeppairing url --open")} ${dim("to print/open the URL,")} ${bold("deeppairing port")} ${dim("(or")} ${bold("!deeppairing port")} ${dim("in Claude Code) for the bare port,")}`);
  console.log(`  ${dim("or")} ${bold("deeppairing open")} ${dim("to start a standalone review (in Claude Code, ask Claude for the URL).")}`);
  console.log();
}

/** List every live deepPairing daemon in the deterministic port window —
 *  project ↔ URL, so a multi-project user can see all their open projects at
 *  a glance. */
async function listCmd(): Promise<void> {
  type Probe = { port: number; identity: { projectRoot: string; pid: number; startedAt: string } | null };
  const probes: Array<Promise<Probe>> = [];
  for (let port = BASE_PORT; port < BASE_PORT + PORT_SPAN; port++) {
    probes.push(probeDaemonIdentity(port, 300).then((identity) => ({ port, identity })));
  }
  const results = await Promise.all(probes);
  const live = results.filter(
    (r): r is { port: number; identity: { projectRoot: string; pid: number; startedAt: string } } => r.identity !== null,
  );

  if (live.length === 0) {
    console.log(`  ${dim("No deepPairing daemons currently running.")}`);
    console.error(`  ${dim("(daemons auto-shut after 60s idle; run `deeppairing open` or start Claude Code in a project to spawn one)")}`);
    return;
  }
  console.log(`  ${bold("Live deepPairing daemons:")}`);
  for (const r of live) {
    const segments = r.identity.projectRoot.split(/[\\/]/).filter(Boolean);
    const name = segments[segments.length - 1] ?? "(unknown)";
    console.log(`    ${name.padEnd(28)} http://localhost:${r.port}   ${dim(r.identity.projectRoot)}`);
  }
}

if (cmd === "--help" || cmd === "-h" || (!cmd && args.length === 0)) {
  // With no arguments, default to init (most common use case from npx)
  if (!cmd) {
    main().catch((err) => { console.error(`  ${red("✗")} init failed: ${errorMessage(err)}`); process.exit(1); });
  } else {
    // IV2 — this help block used to lead with 14 lines invoking the CLI
    // through the unpublished npm package name. Pre-1.0 that name isn't on
    // npm, so the fetch 404s and the user's first impression is a command
    // that doesn't work. III9 fixed
    // this in the README; the CLI help was missed. Now: leading `dp`
    // placeholder = whichever invocation the user reached the help
    // through. L1 (#218) — layout-aware: an INSTALLED package leads with the
    // npx form (the source `node packages/.../init.js` path is meaningless
    // there); a source checkout keeps the pnpm-link / by-path pair. The grep
    // guard test (cli/__tests__/no-npx-deeppairing.test.ts) keeps a future PR
    // from reintroducing the unpublished `npx <pkg-name>` dead end — the npx
    // form below names the CLI bin explicitly (`-p … deeppairing`) so it
    // never trips it.
    const helpHeading = isInstalledPackage()
      ? `${bold("This CLI")} ships in the ${bold("@deeppairing/mcp-server")} package. Invoke as either:`
      : `${bold("This CLI:")} pre-1.0, run from a source checkout. Invoke as either:`;
    const helpInvocations = isInstalledPackage()
      ? `    ${dim("•")} ${bold("deeppairing <cmd>")}                                       ${dim("(if the package bin is on your PATH)")}
    ${dim("•")} ${bold(cliInvocation("<cmd>"))}   ${dim("(no global install needed)")}`
      : `    ${dim("•")} ${bold("deeppairing <cmd>")}                                 (after \`cd packages/mcp-server && pnpm link --global\`)
    ${dim("•")} ${bold("node packages/mcp-server/dist/cli/init.js <cmd>")}   (no setup; works after \`pnpm build\`)`;
    console.log(`
  ${bold("deepPairing")} — Human-AI collaborative development

  ${helpHeading}
${helpInvocations}

  ${bold("Commands")} (substitute one of the invocations above for \`dp\`):
    dp                                     Set up deepPairing in current project (interactive; offers demo)
    dp init [--no-demo] [-y] [--dry-run] [--minimal]
                                           Set up deepPairing in current project
                                           --no-demo skips the "see it fire" prompt; -y auto-accepts
                                           --dry-run previews CLAUDE.md + .mcp.json changes without writing
                                           --minimal writes a short stub to CLAUDE.md instead of the full protocol
    dp demo                                Watch the rejection-block fire in the companion UI (no Claude Code needed)
    dp team init [--force]                 Scaffold .deeppairing/team.json with example team conventions
    dp philosophy export                   Print your cross-project Philosophy Ledger as JSON to stdout
    dp philosophy import <f> --merge       Merge an exported ledger into your current one (idempotent)
    dp philosophy publish [on|off]         Flip THIS project's opt-in to publish rejections/approvals
                                           into the cross-project ledger (bare = show current state)
    dp philosophy remove <concept>         Remove a stance (whole concept entry) from the ledger —
                                           backs the ledger up to .removed-<ts> first, prints the path
    dp doctor [--fix] [--yes]              Diagnose — with --fix, heals stale daemon.json, gitignore, Stop hook
    dp sessions [list|prune]               List sessions for this project; prune removes empty stale ones
    dp sessions merge <from> <into> [-y]   Merge two sessions (rescues data split by old non-deterministic ids)
    dp port                                Print JUST this project's daemon port to stdout (scriptable:
                                           open http://localhost:$(deeppairing port)). In a Claude Code
                                           session: !deeppairing port — or just ask Claude for the URL
                                           (it has the companion-URL MCP tool).
    dp status                              Friendly daemon picture: port, URL, pid, version, running/alive
    dp url [--open]                        Print this project's companion UI URL (--open launches it)
    dp open                                Create a standalone review session and print its ID and companion URL as JSON
    dp resume <standalone-session-id>      Print a fresh URL for an existing standalone review session in this project
    dp remote invite <standalone-session-id>  Create a single-use read-only link from a Linux terminal
                                             (requires a configured remote review listener)
    dp remote revoke <standalone-session-id>  Cancel all remote links and browser access for this session
    dp serve --session-id ID               Hold that standalone review's daemon open in the foreground until it is
                                           stopped, the review ends, or you interrupt it. Run it as a background
                                           process when your agent harness kills processes left by a shell call.
                                           Prints the resume JSON (plus "serving": true), then a final JSON line.
    dp stop [--session-id ID]              Shut down this project's shared daemon (safe to repeat; affects other
                                           active reviews). End review in the companion finishes one review cleanly.
    dp present options --session-id ID [--request-id UUID] --file options.json
                                           Present options from a JSON object (UUID auto-generated when omitted).
                                           Reuse the same request ID to retry unchanged input safely; a new call creates a new card.
    dp present page [--session-id ID] [--request-id UUID] (--file page.html | --path page.html) [--title T]
                    [--summary S] [--concept C]
                                           Present an HTML page for review. Omit --session-id with --file to auto-open
                                           a fresh standalone session (--path and --request-id require --session-id).
                                           --title defaults to <title>, first <h1>, or the filename. --file sends any
                                           file inline (not watched); --path names a file inside the project (resolved
                                           from the current directory, sent project-relative), watched while under
                                           review: each save records a new version. Same request-ID rules as options.
    dp read-decision --session-id ID --decision-id ID [--wait-ms MS]
                                           Read a saved choice and linked rejection reasons without consuming feedback.
                                           Optionally wait 1–30000 ms for the choice.
    dp read-page-feedback --session-id ID --artifact-id ID [--wait-ms MS]
                                           Read the verdict and pending human feedback for one exact page version.
                                           JSON includes anchored comments and unanchored notes without acknowledging them.
                                           The verdict comes first within 50 items and 64 KiB. omittedComments and omittedNotes count overflow.
    dp revise-page --session-id ID --artifact-id ID --request-id UUID --file page.html --reason TEXT [--ack-comment-id ID ...]
                                           Replace the HTML on an inline page. Use a new request ID for changed input.
                                           Acknowledge up to 50 ordinary anchored comments on this page or a direct ancestor.
    dp reply-comment --session-id ID --artifact-id ID --comment-id ID --request-id UUID --answer TEXT
                                           Answer one exact human page comment. Reuse the request ID for unchanged reply input.
    dp guide [--json] [--track-latest]     Print the standalone review protocol for any shell-capable agent
    dp setup-agent --agent codex|cursor|copilot|opencode|generic [--dry-run] [--track-latest]
                                           Add a marked block to that agent's instruction file telling it to
                                           run \`dp guide\` (backs up first; --dry-run prints the diff;
                                           npm installs pin the CLI version unless --track-latest is passed)
    dp list                                List every live deepPairing daemon (project ↔ URL)
    dp export <format>                     Print a session as markdown
                                           (format: full | pr-description | pr-comments | adr | replay | learnings)
    dp export html [--redact-code]         Write a self-contained shareable HTML page to .deeppairing/exports/
                                           and print its path (--redact-code drops the code bodies)
    dp post-pr-review <pr> --session-id ID  Post the explicitly reviewed session's findings
                                           on a GitHub PR. Requires \`gh\` CLI installed + authed.
    dp review-posts <session-id>           Inspect durable review-post operations
    dp review-posts <session-id> inspect   Inspect validity and redacted file/claim metadata
    dp review-posts <session-id> cancel-reserved <operation-id>
                                          Cancel only an operation that has not started sending
    dp review-posts <session-id> reconcile <operation-id> <remote-review-id>
                                          Verify a remote review and record it without posting
                                          (All the review-posts verbs also ship as a standalone
                                          operator entry inside the plugin bundle — run
                                          \`node <plugin>/server/review-posts.mjs --help\`; a
                                          marketplace install has no \`dp\` binary.)
    dp stance add <what> -- <why>          Record a stance in THIS project from the terminal (add-only;
                                           the reason is required and quoted back when it fires;
                                           repeatable --also "<other name>" adds aliases, interactive only)
    dp stance list [--json]                List stances in THIS project with IDs (omits team.json rules)
    dp stance retire <id>                  Retire a stance in THIS project by ID (interactive only:
                                           shows the stance and asks for a typed "retire")
    dp stance alias <id> add|remove <alias>
                                           Confirm or remove another name for a stance in THIS project
                                           (interactive only; an alias match asks, it never refuses)
    dp stance seed [<path>...] --dry-run   Preview candidate stances from CLAUDE.md, AGENTS.md, and ADRs
                                           (skips one-word names like "Never use Redis"; plain-prose
                                           passwords without a key/value shape may still show)
    dp stance allow <blockId>              Allow ONE blocked proposal past your stance, once (interactive
                                           only: shows the proposal in your pager, asks for a reason and
                                           a typed "allow"; the stance stays on for everything else)
    dp stance exceptions [revoke <id>]     List this daemon's allowances, or revoke one before it's used
    dp decide [decisionId]                 Inspect open option cards and pick an option or reject a card (interactive only)
                                           repeatable --also "<other name>" adds aliases to a rejected card's stance
    dp --help                              Show this help message
    dp --version                           Show version
`);
  }
} else if (cmd === "--version" || cmd === "-v") {
  // #136 — read the single SERVER_VERSION source of truth, never a hardcoded
  // literal. A user runs `dp --version` precisely to confirm an update took;
  // a stale literal here would mislead them into the exact stale-daemon
  // confusion this change set exists to end.
  console.log(SERVER_VERSION);
} else if (cmd === "init") {
  const offerDemo = !args.includes("--no-demo");
  const yes = args.includes("--yes") || args.includes("-y");
  // II10 — preview-before-write flags. Dry-run prints what would happen
  // without touching the filesystem; --minimal swaps the long embedded
  // protocol for a short stub. Surfaces cautious-developer trust gap
  // around "init silently appends 156 lines to my CLAUDE.md".
  const dryRun = args.includes("--dry-run");
  const minimal = args.includes("--minimal");
  main({ offerDemo, yes, dryRun, minimal }).catch((err) => {
    console.error(`  ${red("✗")} init failed: ${errorMessage(err)}`);
    process.exit(1);
  });
} else if (cmd === "doctor") {
  const fix = args.includes("--fix");
  const yes = args.includes("--yes") || args.includes("-y");
  doctor(cwd, { fix, yes, workspaceDir: resolveProjectRoot().worktree?.workspaceRoot }).catch((err) => {
    console.error(`  ${red("✗")} doctor failed: ${err}`);
    process.exit(1);
  });
} else if (cmd === "export") {
  const format = args[1];
  // Q5 — `--redact-code` is html-only (the other formats never carried code
  // bodies through this path); positional sessionId skips any flag.
  const redactCode = args.includes("--redact-code");
  const sessionId = args.slice(2).find((a) => !a.startsWith("-"));
  if (!format) {
    console.error(`  ${red("✗")} export requires a format. Run '${cliInvocation("--help")}'.`);
    process.exit(1);
  }
  exportCmd(format, sessionId, { redactCode }).catch((err) => {
    console.error(`  ${red("✗")} export failed: ${errorMessage(err)}`);
    process.exit(1);
  });
} else if (cmd === "demo") {
  demoCmd().catch((err) => {
    console.error(`  ${red("✗")} demo failed: ${errorMessage(err)}`);
    process.exit(1);
  });
} else if (cmd === "philosophy") {
  const sub = args[1];
  philosophyCmd(sub, args.slice(2)).catch((err) => {
    console.error(`  ${red("✗")} philosophy ${sub ?? ""} failed: ${errorMessage(err)}`);
    process.exit(1);
  });
} else if (cmd === "team") {
  const sub = args[1];
  const force = args.includes("--force");
  if (sub === "init") {
    try {
      teamInitCmd(force);
    } catch (err) {
      console.error(`  ${red("✗")} team init failed: ${errorMessage(err)}`);
      process.exit(1);
    }
  } else {
    console.error(`  ${red("✗")} Unknown team subcommand: ${sub ?? "(none)"}. Try: team init [--force]`);
    process.exit(1);
  }
} else if (cmd === "sessions") {
  const sub = args[1];
  sessionsCmd(sub, args.slice(2)).catch((err) => {
    console.error(`  ${red("✗")} sessions ${sub ?? ""} failed: ${errorMessage(err)}`);
    process.exit(1);
  });
} else if (cmd && wantsHelp(args.slice(1)) && standaloneCommandHelp(cmd, args.slice(1)) !== undefined) {
  // #819 — `present page --help` and friends print usage instead of failing
  // with "Unknown option '--help'" (seen in the #682 trials).
  console.log(standaloneCommandHelp(cmd, args.slice(1), cliInvocation()));
} else if (cmd === "open" || cmd === "resume") {
  try {
    const { standaloneSession } = await import("./standalone-session.js");
    console.log(JSON.stringify(await standaloneSession(cwd, cmd, args.slice(1))));
  } catch (err) {
    console.error(`deepPairing: ${errorMessage(err)}`);
    process.exitCode = 1;
  }
} else if (cmd === "stop") {
  // #807 — cooperative shutdown of this project's daemon; idempotent.
  try {
    const { standaloneStop } = await import("./standalone-session.js");
    console.log(JSON.stringify(await standaloneStop(cwd, args.slice(1))));
  } catch (err) {
    console.error(`deepPairing: ${errorMessage(err)}`);
    process.exitCode = 1;
  }
} else if (cmd === "serve") {
  // #807 — foreground holder for harnesses that reap a shell call's
  // descendants (see standalone-lifecycle.ts). SIGINT/SIGTERM end the hold.
  const interrupt = new AbortController();
  const onSignal = () => interrupt.abort();
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    const { standaloneServe } = await import("./standalone-session.js");
    await standaloneServe(cwd, args.slice(1), interrupt.signal);
  } catch (err) {
    console.error(`deepPairing: ${errorMessage(err)}`);
    process.exitCode = 1;
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
  }
} else if (cmd === "present" || cmd === "revise-page" || cmd === "reply-comment") {
  try {
    const { standalonePresent, standaloneRevisePage, standaloneReplyComment } = await import("./standalone-session.js");
    const write = cmd === "present" ? standalonePresent : cmd === "revise-page" ? standaloneRevisePage : standaloneReplyComment;
    const result = await write(cwd, args.slice(1));
    console.log(JSON.stringify(result));
    if (result.isError) process.exitCode = 1;
  } catch (err) {
    console.error(`deepPairing: ${errorMessage(err)}`);
    process.exitCode = 1;
  }
} else if (cmd === "read-decision" || cmd === "read-page-feedback") {
  try {
    const { standaloneReadDecision, standaloneReadPageFeedback } = await import("./standalone-session.js");
    const read = cmd === "read-decision" ? standaloneReadDecision : standaloneReadPageFeedback;
    console.log(JSON.stringify(await read(cwd, args.slice(1))));
  } catch (err) {
    console.error(`deepPairing: ${errorMessage(err)}`);
    process.exitCode = err instanceof Error && "code" in err && err.code === ERROR_CODES.standalone_page_wait_interrupted ? 130 : 1;
  }
} else if (cmd === "guide") {
  // #681 / #854 — the standalone protocol, single-sourced in standalone-guide.ts.
  const { renderStandaloneGuide, standaloneGuideJson } = await import("./standalone-guide.js");
  const invocation = cliInvocation("", { pinVersion: !args.includes("--track-latest") });
  console.log(args.includes("--json") ? JSON.stringify(standaloneGuideJson(invocation)) : renderStandaloneGuide(invocation));
} else if (cmd === "setup-agent") {
  try {
    const { runSetupAgentCommand } = await import("./setup-agent.js");
    // #681 review — resolve from the real cwd (git toplevel), never the env-driven project root.
    console.log(
      runSetupAgentCommand(
        process.cwd(),
        args.slice(1),
        ({ trackLatest }) => cliInvocation("guide", { pinVersion: !trackLatest }),
      ),
    );
  } catch (err) {
    console.error(`deepPairing: ${errorMessage(err)}`);
    process.exitCode = 1;
  }
} else if (cmd === "url") {
  const open = args.includes("--open");
  urlCmd({ open }).catch((err) => {
    console.error(`  ${red("✗")} url failed: ${errorMessage(err)}`);
    process.exit(1);
  });
} else if (cmd === "port") {
  portCmd().catch((err) => {
    console.error(`  ${red("✗")} port failed: ${errorMessage(err)}`);
    process.exit(1);
  });
} else if (cmd === "status") {
  statusCmd().catch((err) => {
    console.error(`  ${red("✗")} status failed: ${errorMessage(err)}`);
    process.exit(1);
  });
} else if (cmd === "list") {
  listCmd().catch((err) => {
    console.error(`  ${red("✗")} list failed: ${errorMessage(err)}`);
    process.exit(1);
  });
} else if (cmd === "stance" && args[1] === "seed") {
  // #620 Phase 1 — read-only deterministic stance candidate extraction (--dry-run).
  import("./stance-seed.js").then(async ({ runStanceSeedCommand }) => {
    process.exitCode = await runStanceSeedCommand(args.slice(2), {
      projectRoot: cwd,
      env: process.env,
      write: (t: string) => { process.stdout.write(t); },
      writeErr: (t: string) => { process.stderr.write(t); },
      openStore: openPreferencesStore,
    });
  }).catch(() => {
    // A parser or filesystem error may include private input or host paths.
    console.error(`  ${red("✗")} Cannot safely preview project stances.`);
    process.exitCode = 1;
  });
} else if (cmd === "stance" && (args[1] === "add" || args[1] === "list" || args[1] === "retire" || args[1] === "alias")) {
  // #620 — project-local stance commands; shares store/stance-add.ts with the
  // record_stance MCP tool behind /deeppairing:reject.
  const sub = args[1];
  import("./stance-add.js").then(async ({ runStanceAddCommand, runStanceListCommand, runStanceRetireCommand, runStanceAliasCommand }) => {
    const baseIo = {
      projectRoot: cwd,
      env: process.env,
      stdinIsTTY: !!process.stdin.isTTY,
      write: (t: string) => { process.stdout.write(t); },
      writeErr: (t: string) => { process.stderr.write(t); },
    };
    const interactiveIo = {
      ...baseIo,
      stdoutIsTTY: !!process.stdout.isTTY,
      readLine: async (prompt: string) => {
        const { createInterface } = await import("node:readline/promises");
        const rl = createInterface({ input: process.stdin, output: process.stdout });
        try { return await rl.question(prompt); } catch { return null; } finally { rl.close(); }
      },
      openStore: openPreferencesStore,
    };
    process.exitCode = await (sub === "add"
      ? runStanceAddCommand(args.slice(2), { ...baseIo, stdoutIsTTY: interactiveIo.stdoutIsTTY, readLine: interactiveIo.readLine, openStore: openSeedStore })
      : sub === "list"
        ? runStanceListCommand(args.slice(2), { ...baseIo, openStore: openPreferencesStore })
        : sub === "alias"
          ? runStanceAliasCommand(args.slice(2), interactiveIo)
          : runStanceRetireCommand(args.slice(2), interactiveIo));
  }).catch((err) => {
    console.error(`  ${red("✗")} stance ${sub} failed: ${errorMessage(err)}`);
    process.exitCode = 1;
  });
} else if (cmd === "stance") {
  // #470 — daemon-routed; the daemon's registry decides (A1). Interactive only.
  import("./stance-allow.js").then(async ({ runStanceCommand, processStanceIo }) => {
    process.exitCode = await runStanceCommand(args.slice(1), processStanceIo(cwd));
  }).catch((err) => {
    console.error(`  ${red("✗")} stance failed: ${errorMessage(err)}`);
    process.exitCode = 1;
  });
} else if (cmd === "decide") {
  // #620 — interactive terminal option-card picker & whole-card reject.
  import("./decide.js").then(async ({ runDecideCommand, processDecideIo }) => {
    process.exitCode = await runDecideCommand(args.slice(1), processDecideIo(cwd));
  }).catch((err) => {
    console.error(`  ${red("✗")} decide failed: ${errorMessage(err)}`);
    process.exitCode = 1;
  });
} else if (cmd === "remote") {
  import("./remote-review.js").then(async ({ runRemoteReviewCommand }) => {
    const { processStanceIo } = await import("./stance-allow.js");
    process.exitCode = await runRemoteReviewCommand(args.slice(1), processStanceIo(cwd));
  }).catch(() => {
    console.error("The terminal remote review command could not complete.");
    process.exitCode = 1;
  });
} else if (cmd === "review-posts") {
  const reviewPostsArgs = args.slice(1);
  if (reviewPostsArgs[0] === "help" || wantsHelp(reviewPostsArgs)) {
    import("./review-posts.js").then(({ reviewPostsHelpText }) => {
      console.log(reviewPostsHelpText((suffix) => cliInvocation(`review-posts ${suffix}`), { checksSessionDirectory: false }));
    }).catch(err => {
      console.error(`  ${red("✗")} review-posts failed: ${errorMessage(err)}`);
      process.exitCode = 1;
    });
  } else {
    import("./review-posts.js").then(async ({ reviewPostsCommand, reconcileReviewPostCommand }) => {
      console.log(args[2] === "reconcile"
        ? await reconcileReviewPostCommand(cwd, reviewPostsArgs)
        : reviewPostsCommand(cwd, reviewPostsArgs));
    }).catch(err => {
      console.error(`  ${red("✗")} review-posts failed: ${errorMessage(err)}`);
      process.exitCode = 1;
    });
  }
} else if (cmd === "post-pr-review") {
  const ref = args[1];
  if (!ref) {
    console.error(`  ${red("✗")} post-pr-review requires a PR number or URL.`);
    console.error(`  ${dim("   Example: " + cliInvocation("post-pr-review 42 --session-id <id>"))}`);
    console.error(`  ${dim("   Session ids: " + cliInvocation("list"))}`);
    process.exit(1);
  }
  // Parse optional --session-id, --event and --repost flags
  let sessionId: string | undefined;
  let event: string | undefined;
  let repost = false;
  for (let i = 2; i < args.length; i++) {
    if (args[i] === "--session-id" && args[i + 1]) { sessionId = args[i + 1]; i++; }
    else if (args[i] === "--event" && args[i + 1]) { event = args[i + 1]; i++; }
    // R1 (#279) — re-post to a PR this session already posted to. NOT a
    // --force: every human-verdict check still runs, this only clears the
    // duplicate-post refusal.
    else if (args[i] === "--repost") { repost = true; }
  }
  postPrReviewCmd(ref, sessionId, event, repost).catch((err) => {
    console.error(`  ${red("✗")} post-pr-review failed: ${errorMessage(err)}`);
    process.exit(1);
  });
} else {
  console.log(`  Unknown command: ${cmd}\n  Run ${dim(cliInvocation("--help"))} for usage.`);
  process.exit(1);
}
