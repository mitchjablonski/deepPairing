/**
 * #681 — `deeppairing guide` is the single source of the standalone protocol.
 * These checks hold it to the CLI it ships with: every command and flag it
 * teaches must exist in the real dispatch/parsers, its example must pass the
 * real present_options validator, and the skill stub must defer to it rather
 * than restate it.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  GUIDE_COMMANDS,
  GUIDE_WAIT_STATUSES,
  renderStandaloneGuide,
  standaloneGuideJson,
} from "../standalone-guide.js";
import { PACKAGE_NAME, formatCliInvocation } from "../../cli-invocation.js";
import { SERVER_VERSION } from "../../version.js";
import { extractPageAsks } from "../../mcp/page-asks.js";
import { lintPage } from "../../mcp/page-lint.js";
import { validatePresentOptionsInput } from "../../mcp/validate-tool-input.js";
import { DECISION_NON_ANSWERABLE_STATUSES, HtmlAnchorSchema } from "@deeppairing/shared";
import { spawnSync } from "node:child_process";
import os from "node:os";

const here = path.dirname(fileURLToPath(import.meta.url));
const cliDir = path.resolve(here, "..");
const repoRoot = path.resolve(here, "..", "..", "..", "..", "..");
const initSource = fs.readFileSync(path.join(cliDir, "init.ts"), "utf8");
const standaloneSource = fs.readFileSync(path.join(cliDir, "standalone-session.ts"), "utf8");
const INVOCATION = "node /fake/dist/cli/init.js";
const guide = renderStandaloneGuide(INVOCATION);

const cliEntry = path.join(cliDir, "init.ts");
const tsxBin = path.resolve(cliDir, "..", "..", "node_modules", ".bin", "tsx");

/** Run the real CLI (real argv parsing and dispatch) in an empty temp dir. */
function runCli(args: string[]) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "dp-guide-cli-"));
  try {
    const env: NodeJS.ProcessEnv = { ...process.env, DEEPPAIRING_NO_OPEN: "1", BROWSER: "none" };
    delete env.CLAUDE_PROJECT_DIR;
    delete env.DEEPPAIRING_PROJECT_ROOT;
    return spawnSync(tsxBin, [cliEntry, ...args], { cwd, env, encoding: "utf8", timeout: 30_000 });
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

describe("deeppairing guide (#681)", () => {
  it("names every standalone command, the request-ID rules and the refusal rule", () => {
    for (const command of GUIDE_COMMANDS.filter((c) => c !== "guide")) {
      expect(guide).toContain(`deeppairing ${command}`);
    }
    for (const status of GUIDE_WAIT_STATUSES) expect(guide).toContain(`- "${status}":`);
    expect(guide).toContain(DECISION_NON_ANSWERABLE_STATUSES.join(", "));
    expect(guide).not.toMatch(/withdrawn|every command prints/i);
  });

  it("teaches read-page-feedback: passive verdicts, anchored comments, notes, successors and bounds", () => {
    expect(guide).toContain("deeppairing read-page-feedback --session-id <sessionId> --artifact-id <artifactId>");
    expect(guide).toMatch(/never\s+acknowledges anything/);
    expect(guide).toMatch(/while\s+they\s+remain\s+unacknowledged/);
    expect(guide).not.toMatch(/until\s+you\s+address\s+them/);
    for (const field of [
      "intent", "parentCommentId", "htmlAnchor", "ruleOut", "successor.id", "omittedComments",
      "verdict", '"revised"', '"rejected"', "reason", "reasonTruncated", "messageTruncated", "notes", "omittedNotes",
    ]) {
      expect(guide).toContain(field);
    }
    expect(guide).toContain("htmlAnchor.version");
    expect(guide).toMatch(/Answer the reply using its own id and the artifact\.id\s+returned with it/);
    expect(guide).toMatch(/Take it out of the\s+page/);
    expect(guide).toContain("at most 50 items and 64 KiB");
    expect(guide).toMatch(/The verdict and fileWatchRefused claim space\s+first/);
    expect(guide).toMatch(/omittedComments counts anchored comments that didn't fit, and\s+omittedNotes counts unanchored notes that didn't fit/);
    expect(guide).toMatch(/Returned comments\s+and notes stay whole/);
    expect(guide).toContain('If "reason" is missing, read notes for the human\'s words.');
    expect(guide).toContain("fileWatchRefused reports it once");
    expect(guide).toContain("Auto-recorded watch notices are not included");
    expect(guide).not.toContain("Only anchored human comments are included");
    expect(guide).not.toContain("#679");
    expect(guide).toContain("--wait-ms");
    expect(guide).toContain("rejected_approach_blocked");
    expect(guide).toMatch(/Do NOT retry the same approach/);
    expect(guide).toMatch(/reuse\s+the SAME UUID/);
    expect(guide).toMatch(/use a NEW UUID/);
    expect(guide).toContain("companionUrl");
    expect(guide).toContain(INVOCATION);
  });

  it("lists every htmlAnchor field the schema defines, section included (#714 gap 10)", () => {
    const start = guide.indexOf("htmlAnchor (where it points:");
    expect(start).toBeGreaterThan(-1);
    const list = guide.slice(start, guide.indexOf(")", guide.indexOf("section:", start)) + 1);
    const keys = Object.keys(HtmlAnchorSchema.shape);
    expect(keys).toContain("section");
    for (const key of keys) expect(list, `guide names htmlAnchor.${key}`).toMatch(new RegExp(`\\b${key}\\b`));
    expect(list).toMatch(/section:\s+\{heading, id\}/);
  });

  it("keeps Claude Code-only features inside the one marked note", () => {
    const marker = "NOTE, CLAUDE CODE ONLY";
    expect(guide).toContain(marker);
    const before = guide.slice(0, guide.indexOf(marker));
    expect(before).not.toMatch(/PreToolUse|MCP tool|Claude Code/);
  });

  it("every command it teaches is dispatched by init.ts", () => {
    for (const command of GUIDE_COMMANDS) {
      const [top, sub] = command.split(" ");
      expect(initSource, `init.ts dispatches ${top}`).toContain(`cmd === "${top}"`);
      if (sub) expect(standaloneSource, `present dispatches ${sub}`).toMatch(new RegExp(`args\\[0\\] [!=]== "${sub}"`));
    }
  });

  it("teaches guarded inline page revision and preserves pending feedback", () => {
    expect(guide).toContain("deeppairing revise-page --session-id <sessionId> --artifact-id <artifactId> --request-id <uuid> --file page.html --reason");
    expect(guide).toContain("keeps human feedback pending");
    expect(guide).toContain("--ack-comment-id <commentId> ...");
    expect(guide).toContain("this page or a direct ancestor");
    expect(guide).toContain("acknowledgedCommentIds");
    expect(guide).toMatch(/Pass only ordinary IDs from\s+comments to --ack-comment-id/);
    expect(guide).toMatch(/Verdict reasons and unanchored notes stay on\s+their original version\. Read that exact version again after revising\./);
    expect(guide).toContain("a comment that is already acknowledged is safe");
    expect(guide).toContain("You can answer a question in the revised page.");
    expect(guide).toContain("Use the separate suggestion review flow for suggestions.");
    expect(guide).toContain("leaves the rule-out status unchanged");
    expect(guide).toContain("For a watched page, edit the source file.");
    expect(guide).toContain("includes currentArtifactId.");
  });

  it("splits watched (--path) and inline (--file) page flows (#681 Astra findings)", () => {
    const watched = guide.slice(guide.indexOf("5a. WATCHED PAGE"), guide.indexOf("5b. INLINE PAGE"));
    const inline = guide.slice(guide.indexOf("5b. INLINE PAGE"), guide.indexOf("6. READ THE DECISION"));
    expect(watched).toContain("(presented with --path)");
    expect(watched).toContain("Edit the source file.");
    expect(watched).toMatch(/read the ORIGINAL page/);
    expect(watched).toContain("successor.id");
    expect(watched).toMatch(/asynchronous and gated/);
    expect(watched).toMatch(/leaves the page unchanged records nothing/);
    expect(watched).toMatch(/is refused and records nothing/);
    expect(watched).toMatch(/can't\s+acknowledge comments by ID/);
    expect(watched.replace(/\s+/g, " ")).toContain("read-page-feedback reports fileWatchRefused once with the stored message and summary (and --wait-ms wakes for it)");
    expect(watched).not.toContain("deeppairing revise-page");
    expect(watched).not.toContain("--ack-comment-id");
    expect(inline).toContain("(presented with --file)");
    expect(inline).toContain("deeppairing revise-page");
    expect(inline).toContain("--ack-comment-id");
    // Both presents are shown, including one-shot --file and explicit --session-id forms.
    expect(guide).toContain("deeppairing present page --file page.html [--title \"Title\"]");
    expect(guide).toContain("deeppairing present page --session-id <sessionId> [--request-id <uuid>] --path page.html [--title \"Title\"]");
    expect(guide).toContain("deeppairing present page --session-id <sessionId> [--request-id <uuid>] --file page.html [--title \"Title\"]");
    expect(guide).toContain("Ambiguous open");
    expect(guide).toContain("Ambiguous publish");
    expect(guide).toContain("Total output loss");
    expect(guide).toContain("Retrying without --request-id creates a new artifact.");
    expect(guide).toContain("revise-page and reply-comment still require an explicit --request-id <uuid>");
    expect(guide).toContain("inferred from <title>, then the");
    expect(guide).toContain("first <h1>, then the filename");
    // New-UUID-on-changed-bytes applies to --file input only; --path binds the path.
    expect(guide).toMatch(/the bytes of a --file page or revision/);
    expect(guide).toMatch(/A --path present binds the path, not the bytes/);
    expect(guide).toMatch(/currentArtifactId and currentVersion/);
  });

  it("tells the agent to share the URL and wait for review before trusting an empty read", () => {
    expect(guide).toMatch(/The receipt only confirms the page was created/);
    expect(guide).toMatch(/then wait for them to\s+review it/);
    expect(guide).not.toMatch(/means\s+they haven't reviewed yet/);
    expect(guide).toMatch(/Don't read an empty read-page-feedback result as "no feedback"/);
    const flat = guide.replace(/\s+/g, " ");
    expect(flat).toContain('use --wait-ms and require verdict.status "approved" on this exact version');
    expect(flat).toContain('An absent verdict leaves human approval unconfirmed, even when artifact.status is "approved"');
    expect(flat).toContain('On "companion_disconnected"');
    expect(flat).toContain("A disconnect grants no approval.");
    expect(flat).toContain("If comments and notes are empty, check both omission counts");
    for (const reason of ["may not have reviewed yet", "may have approved", "acknowledged everything already"]) {
      expect(flat).toContain(reason);
    }
    expect(flat).toContain("Check successor for a later version.");
    expect(guide).toMatch(/give the human the companionUrl and wait\s+for their review/);
  });

  it("teaches that the human may end the review and that session_ended means stop (#711)", () => {
    const flat = guide.replace(/\s+/g, " ");
    expect(flat).toContain("The human can end the review from the companion (End review).");
    expect(flat).toContain("It grants no approval, records no verdict and acknowledges no feedback");
    expect(flat).toContain("including a wait already in progress");
    expect(flat).toContain("A new present or revision is refused with the code session_ended");
    expect(flat).toContain("While End is still settling, the code is session_closing");
    expect(flat).toContain("A same-UUID replay of a request that already completed still returns its receipt.");
    expect(flat).toContain("When you see session_ended, stop: don't present again, don't keep polling");
    expect(flat).toMatch(/"session_ended" or "session_closing": the human ended the review \(see 9\)/);
    // The ending step stays inside the numbered protocol, before THE LOOP.
    expect(guide.indexOf("9. WHEN THE HUMAN ENDS THE REVIEW")).toBeGreaterThan(guide.indexOf("8. REFUSALS"));
    expect(guide.indexOf("9. WHEN THE HUMAN ENDS THE REVIEW")).toBeLessThan(guide.indexOf("THE LOOP"));
  });

  it("teaches serve for harnesses that reap child processes, and stop when done (#807)", () => {
    const section = guide.slice(guide.indexOf("1a. KEEP THE COMPANION ALIVE"), guide.indexOf("2. PRESENT OPTIONS"));
    expect(section).toContain("deeppairing serve --session-id <sessionId>");
    expect(section).toMatch(/background process/);
    expect(section).toMatch(/connection refused/);
    for (const status of ['"daemon_stopped"', '"session_ended"', '"interrupted"', '"stopped"', '"not_running"', '"in_use"']) {
      expect(section).toContain(status);
    }
    expect(section).toContain("deeppairing stop --session-id <sessionId>");
    expect(section).toMatch(/safe to repeat/);
    const loop = guide.slice(guide.indexOf("THE LOOP"));
    expect(loop).toContain("deeppairing stop");
    expect(loop).not.toContain("Then run deeppairing stop.");
  });

  it("names the clone CLI entry and never conflates it with the MCP server", () => {
    expect(guide).toContain("packages/mcp-server/dist/cli/init.js");
    expect(guide).toMatch(/dist\/standalone\.js\s+next to it is the MCP server, not this CLI/);
    expect(guide).not.toMatch(/node \S*standalone\.js/);
  });

  it("mentions no command outside the known list", () => {
    const mentioned = new Set<string>();
    for (const match of guide.matchAll(/deeppairing ([a-z-]+)(?: (options|page))?/g)) {
      mentioned.add(match[2] ? `${match[1]} ${match[2]}` : match[1]!);
    }
    // "deeppairing standalone protocol" is the heading, not a command.
    mentioned.delete("standalone");
    expect([...mentioned].filter((c) => !(GUIDE_COMMANDS as readonly string[]).includes(c))).toEqual([]);
  });

  it("every flag it teaches is parsed by the standalone commands", () => {
    const flags = new Set(guide.match(/--[a-z][a-z-]+/g));
    for (const flag of flags) {
      const name = flag.slice(2);
      // #819 — --help is answered by init.ts before dispatch (standalone-command-help.ts).
      if (name === "help") {
        expect(initSource).toContain("wantsHelp(args.slice(1))");
        continue;
      }
      const parsed = standaloneSource.includes(`"${name}": {`) || standaloneSource.includes(` ${name}: {`);
      expect(parsed, `${flag} is parsed in standalone-session.ts`).toBe(true);
    }
  });

  it("gives the human one anchored question in the quick start without prescribing a choice", () => {
    const quick = guide.slice(guide.indexOf("QUICK START"), guide.indexOf("  1. deeppairing present page"));
    const html = quick.slice(quick.indexOf("<!doctype html>")).trim();
    expect(lintPage(html)).toEqual([]);
    expect(extractPageAsks(html)).toMatchObject([
      { id: "sign-out", kind: "question", text: expect.stringMatching(/neither option fits/) },
    ]);
  });

  it("keeps runtime decisions with the reviewer across watched and inline revisions", () => {
    const flat = guide.replace(/\s+/g, " ");
    const common = flat.slice(flat.indexOf("5. REVISE A PAGE"), flat.indexOf("5a. WATCHED PAGE"));
    expect(common).toContain("artifact and comment ID");
    expect(common).toContain("A reply or acknowledgment does not settle a disagreement.");
    expect(flat).toContain("what remains untested");
    expect(flat).toContain("Routine work, obvious fixes and choices with one sensible answer don't need a review.");
    expect(flat).toContain("Never choose or reject an option on their behalf.");
    expect(flat).toContain('their own interactive terminal in this project and append "decide <decisionId>"');
    expect(flat).toContain("Only the human may run that command");
    expect(GUIDE_COMMANDS).not.toContain("decide");
    expect(flat).toContain("If you have seen End review, stop.");
    const loop = flat.slice(flat.indexOf("THE LOOP"));
    expect(loop).toContain("For a page, use read-page-feedback with the artifactId");
    expect(loop).toContain("For an option card, use read-decision with the decisionId");
    expect(loop).toContain("After End, stop. Don't open another review to continue the same request.");
  });

  it("its options example passes the real present_options validator", () => {
    const { optionsExample } = standaloneGuideJson(INVOCATION);
    const result = validatePresentOptionsInput(structuredClone(optionsExample));
    expect(result.ok).toBe(true);
  });

  it("--json carries the same guide text and command list", () => {
    const json = JSON.parse(JSON.stringify(standaloneGuideJson(INVOCATION)));
    expect(json.guide).toBe(guide);
    expect(json.commands).toEqual([...GUIDE_COMMANDS]);
    expect(json.refusalCode).toBe("rejected_approach_blocked");
  });

  it("the skill stub defers to the guide instead of restating the protocol", () => {
    const stub = fs.readFileSync(path.join(repoRoot, "skills", "deeppairing", "SKILL.md"), "utf8");
    expect(stub).toMatch(/^---\nname: deeppairing\ndescription: .+\n---\n/);
    expect(stub).toContain("deeppairing guide");
    expect(stub.split("\n").length).toBeLessThan(25);
    for (const protocolDetail of ["rejected_approach_blocked", "--request-id", "deeppairing read-decision", "deeppairing present"]) {
      expect(stub).not.toContain(protocolDetail);
    }
  });

  it("the real CLI dispatches guide and parses a documented flag", () => {
    const json = runCli(["guide", "--json"]);
    expect(json.status).toBe(0);
    const parsed = JSON.parse(json.stdout);
    expect(parsed.commands).toEqual([...GUIDE_COMMANDS]);
    expect(parsed.guide).toContain("deeppairing read-decision");

    // --wait-ms is validated by the real parser before any session or daemon
    // work, so an out-of-range value proves the flag is wired end to end.
    const bad = runCli(["read-decision", "--session-id", "s", "--decision-id", "d", "--wait-ms", "0"]);
    expect(bad.status).toBe(1);
    expect(bad.stdout).toBe("");
    expect(bad.stderr).toContain("--wait-ms must be a whole number from 1 to 30000");

    const pageUsage = runCli(["read-page-feedback", "--session-id", "s"]);
    expect(pageUsage.status).toBe(1);
    expect(pageUsage.stdout).toBe("");
    expect(pageUsage.stderr).toContain("deeppairing read-page-feedback --session-id ID --artifact-id ID");
  }, 60_000);

  it("embeds the pinned npm invocation when given and preserves --track-latest opt-out (#854)", () => {
    const pinnedInv = formatCliInvocation({ installed: true, cliPath: null, version: SERVER_VERSION });
    const unpinnedInv = formatCliInvocation({ installed: true, cliPath: null, version: null });
    expect(renderStandaloneGuide(pinnedInv)).toContain(`npx -y -p ${PACKAGE_NAME}@${SERVER_VERSION} deeppairing`);
    expect(standaloneGuideJson(pinnedInv).invocation).toBe(pinnedInv);
    expect(renderStandaloneGuide(unpinnedInv)).not.toContain(`${PACKAGE_NAME}@${SERVER_VERSION}`);
    expect(standaloneGuideJson(unpinnedInv).invocation).toBe(unpinnedInv);
  });
});
