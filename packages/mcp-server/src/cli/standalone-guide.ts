/**
 * #681 — the standalone (non-MCP) protocol for any shell-capable agent.
 *
 * THIS MODULE IS THE SINGLE SOURCE OF TRUTH for that protocol. `deeppairing
 * guide` prints it, the skill stub (skills/deeppairing/SKILL.md) and the
 * `setup-agent` instruction block only tell the agent to run `guide`, so the
 * text an agent follows always ships with the CLI it is driving and can't
 * drift from it. Edit the protocol here, nowhere else.
 *
 * Written in second person to the agent. Claude Code-only features appear in
 * one clearly marked note at the end.
 */
import { DECISION_NON_ANSWERABLE_STATUSES, PAGE_HTML_MAX_BYTES, PAGE_QUESTION_ATTR } from "@deeppairing/shared";
import { cliInvocation } from "../cli-invocation.js";
import { MAX_COMMENTS, MAX_RESPONSE_BYTES } from "../daemon/page-feedback.js";
import { SERVER_VERSION } from "../version.js";
import { PAGE_CONSTRAINT_RULES, PAGE_SKELETON_HTML, PAGE_STRUCTURE_RULES, renderPageAuthoringGuide } from "../page-authoring.js";
import { PAGE_WATCH_MIN_INTERVAL_MS, PAGE_WATCH_QUIET_MS } from "../page-watch-timing.js";

/**
 * Every CLI command the guide tells the agent to run. The guide test checks
 * each one against the init.ts dispatch, and checks that the rendered text
 * names no command outside this list.
 */
export const GUIDE_COMMANDS = [
  "guide",
  "open",
  "resume",
  "present options",
  "present page",
  "read-decision",
  "read-page-feedback",
  "reply-comment",
  "revise-page",
  "serve",
  "stop",
] as const;

/** read-page-feedback bounds, from the daemon's own limits. */
export const PAGE_FEEDBACK_MAX_COMMENTS = MAX_COMMENTS;
export const PAGE_FEEDBACK_MAX_KIB = MAX_RESPONSE_BYTES / 1024;

/** The `waitStatus` values `read-decision --wait-ms` returns (decision-feedback.ts). */
export const GUIDE_WAIT_STATUSES = ["resolved", "closed", "timed_out", "session_ended"] as const;

const OPTIONS_EXAMPLE = {
  title: "How should we speed up profile pages?",
  context: "People wait 400ms for profile data. I recommend a shared cache so every server can reuse a recent read. Can we operate another service? If neither approach fits, tell me what to change.",
  stakes: "medium",
  options: [
    {
      id: "redis",
      title: "Redis",
      description: "A shared Redis instance in front of the service.",
      pros: ["shared across instances"],
      cons: ["another service to run"],
      effort: "medium",
      risk: "low",
      recommendation: true,
    },
    {
      id: "lru",
      title: "In-process LRU",
      description: "An LRU map inside each API instance.",
      pros: ["no new infrastructure"],
      cons: ["each instance warms its own copy"],
      effort: "low",
      risk: "medium",
    },
  ],
};

/**
 * Render the protocol. `invocation` is how the agent reaches the CLI in this
 * install (npx form for an installed package, the absolute `node …/init.js`
 * path for a source checkout); every command below is written as
 * `deeppairing <cmd>` against it.
 */
export function renderStandaloneGuide(invocation: string = cliInvocation("", { pinVersion: true })): string {
  const pageCapMiB = PAGE_HTML_MAX_BYTES / (1024 * 1024);
  return `deepPairing standalone protocol (v${SERVER_VERSION})

You present a decision or page for a human to review in the companion.
They can also answer an option card in their own terminal. Read the recorded
result. Never choose or reject an option on their behalf.

QUICK START (self-contained first page review; no --help or pre-read needed)
  In the commands below, \`deeppairing\` means:
    ${invocation}
  Minimal page.html (self-contained HTML, no external scripts/fonts, <= ${pageCapMiB} MiB):
    <!doctype html><html lang="en"><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Recover a draft</title>
    <header id="tldr"><h1>Recover a draft</h1>
    <p>Today a reload after a failed save loses your edits. I propose
    restoring them in the same tab while you stay signed in.</p></header>
    <section id="privacy"><h2>What happens at sign-out?</h2>
    <p>Deleting the draft protects privacy but loses unsaved work.
    Keeping it for your next sign-in leaves private text on this device.</p>
    <p id="sign-out" ${PAGE_QUESTION_ATTR}>Is the device shared?
    Comment here with the rule you want, even if neither option fits.</p>
    </section></html>
  1. deeppairing present page --file page.html
       -> prints {"sessionId","requestId","artifactId","companionUrl","artifactUrl"}
       -> opens a fresh session automatically (--title infers from <title>, <h1>, or
          filename; passing --request-id requires the returned --session-id <sessionId>).
       -> give the human companionUrl (or hand the user artifactUrl for a targeted ask).
       -> optional background hold (ONLY if your harness kills child processes on exit):
          deeppairing serve --session-id <sessionId>
          (if the daemon had to restart, give the human the fresh companionUrl that serve prints; step 1a).
  2. deeppairing read-page-feedback --session-id <sessionId> --artifact-id <artifactId> --wait-ms 30000
       -> repeat while waitStatus is "timed_out" (timeout != approval; step 4).
       -> for revisions run: deeppairing revise-page --help (step 5).
  3. Finish: the human clicks End review (waitStatus "session_ended"). Reuse
     --session-id <sessionId> for more presents until then. Details: step 9.

OUTPUT
  On success, and on a refusal, a command prints one JSON object on stdout.
  A refusal also has "isError": true and exits 1. A usage, connection or
  input error prints plain text ("deepPairing: ...") on stderr, nothing on
  stdout, and exits 1. So: exit 0 means parse stdout; exit 1 with JSON on
  stdout is a refusal (see REFUSALS); exit 1 with empty stdout means read
  stderr and fix the command.

In the commands below, \`deeppairing\` means:
  ${invocation}
From a source checkout the CLI is the built file
packages/mcp-server/dist/cli/init.js (run it with node). dist/standalone.js
next to it is the MCP server, not this CLI: never run it for these commands.

WHEN TO PRESENT
- Present options when there is a real fork the human would want to weigh
  before you build: two or more viable approaches, a data-model or
  architecture choice, anything costly to undo, anything touching migrations,
  CI, secrets, auth or infrastructure.
- Present a page when the human should read or annotate something richer than
  a sentence: a plan, a design, a report, a diagram. Write it as HTML
  that reads without scripts or network (see 3a).
- Otherwise just proceed. Routine work, obvious fixes and choices with one
  sensible answer don't need a review. Don't ask about what you can decide.

1. OPEN A SESSION (once per task)
  deeppairing open
    -> {"sessionId":"...","companionUrl":"http://localhost:PORT/?session=..."}
  Save the sessionId somewhere that outlives this process (a scratch file or
  your notes); every later command needs it. Give the human the companionUrl.
  From a new process, or after a restart, reuse the same session:
  deeppairing resume <sessionId>
    -> the same sessionId with a fresh companionUrl.

1a. KEEP THE COMPANION ALIVE
  open, present and resume start a background daemon that serves the
  companionUrl. It shuts down after about 60s with no browser connected,
  and the read commands start it again and reload the review by themselves.
  Some agent harnesses kill every process a shell command started when that
  command returns. Under such a harness the companionUrl stops answering
  right after open (connection refused). If that happens, or you know your
  harness does this, start this as a background process with your harness's
  own background-process support, and leave it running for the whole task:
  deeppairing serve --session-id <sessionId>
    -> {"sessionId","companionUrl","serving":true,"keepAliveMs"}, then one
       final line {"sessionId","serving":false,"status"} when it exits.
  serve keeps the daemon up while it runs. It exits when the daemon is
  stopped ("daemon_stopped"), the human ends the review ("session_ended"),
  or it is interrupted ("interrupted").
  Use End review in the companion to finish a single review cleanly (step 9). To shut
  down this project's shared daemon explicitly (interrupts other active reviews on it):
  deeppairing stop --session-id <sessionId>
    -> {"sessionId","stopped","status",...}: status "stopped", or
       "not_running" when nothing was running (stop is safe to repeat), or
       "in_use" when another session still uses the daemon, which leaves it
       running and shutting down on its own once idle.

2. PRESENT OPTIONS
  deeppairing present options --session-id <sessionId> [--request-id <uuid>] --file options.json
  --request-id is optional: when omitted, a UUID is generated and echoed as requestId (step 7).
  Lead with who is affected and what they would notice. Give the downside
  of your recommendation and of a real alternative. If a missing fact could
  change the choice, say so. Invite a different constraint. A recommendation
  gives you no permission to proceed.
  options.json is one JSON object:
    context   (required) the background the human needs to choose
    title     (optional) a short question naming the fork, max 80 chars
    stakes    (optional) "low" | "medium" | "high"
    options   (required) 2 to 4 objects, each with:
                id, title, description, pros (string[]), cons (string[]),
                effort and risk ("low" | "medium" | "high"),
                recommendation (optional boolean: the one you'd pick)
  Minimal example:
${indent(JSON.stringify(OPTIONS_EXAMPLE, null, 2), 4)}
    -> {"sessionId","requestId","artifactId","decisionId","companionUrl","artifactUrl"}
  Keep the decisionId to read the human's choice. If they prefer a terminal,
  tell them to use their own interactive terminal in this project and append
  "decide <decisionId>" to the CLI invocation above, using the receipt's ID.
  Only the human may run that command to pick or reject the card.

3. PRESENT A PAGE
  deeppairing present page --file page.html [--title "Title"] [--summary S] [--concept C]
  deeppairing present page --session-id <sessionId> [--request-id <uuid>] --file page.html [--title "Title"] [--summary S] [--concept C]
  deeppairing present page --session-id <sessionId> [--request-id <uuid>] --path page.html [--title "Title"] [--summary S] [--concept C]
  --session-id is optional with --file: omitting it opens a fresh standalone session
  and returns sessionId + companionUrl alongside artifactId and requestId (passing
  --request-id or --path still requires --session-id).
  --title is optional: when omitted, it is inferred from <title>, then the
  first <h1>, then the filename. --request-id is optional (step 7).
  Use exactly one of --path or --file. They start two different flows
  (step 5): --path names a file inside the project and the page is WATCHED;
  --file sends any readable file once, inline, and is not watched. Pages are
  capped at ${pageCapMiB} MiB.
    -> {"sessionId","requestId","artifactId","companionUrl","artifactUrl",...,"warnings"?}
  Keep the artifactId: you read the human's comments with it. A rejection in
  the companion becomes rejection memory and is enforced when you next
  present (see REFUSALS). "warnings" lists authoring problems (step 3a);
  they never refuse the page, and appear on the first present only (a
  same-UUID replay returns the receipt without them).
  The receipt only confirms the page was created. Give the human the
  companionUrl (or hand the user artifactUrl for a targeted ask) and tell them
  the page is ready, then wait for them to review it.
  Don't read an empty read-page-feedback result as "no feedback" (see step 4).

3a. WRITE A REVIEWABLE PAGE
  For a proposal, put the open choice above the details. For a report,
  show the requested behavior beside the result, the build checked, the
  evidence the human can inspect and what remains untested. Name the source
  of each result. If all you have is your own report, say so. A passing retry
  leaves reload untested. A reload on an older build leaves this build untested.
${renderPageAuthoringGuide()}

4. READ PAGE FEEDBACK
  deeppairing read-page-feedback --session-id <sessionId> --artifact-id <artifactId> [--wait-ms MS]
  After presenting a page, this reads the human's verdict and pending
  feedback on that exact page version, newest first. Reading is passive and
  never acknowledges anything. Pending comments and notes remain eligible for
  later reads while they remain unacknowledged. The command returns immediately.
  With --wait-ms (an integer from 1 to 30000), it waits up to that many
  milliseconds for feedback on this exact page version. The single JSON
  result also includes waitStatus: "feedback_available", "timed_out",
  "companion_disconnected", or "session_ended", and companionSeen (boolean).
  A timeout does not mean approval. Share the companionUrl before waiting;
  companionSeen tells you whether the companion was observed for this session
  during the current wait, including when that wait began.
  An older, unmarked approval stays visible in artifact.status. Only a
  recorded human approval completes the wait as an approval verdict.
  Ctrl-C cancels the wait and exits 130. An incompatible daemon fails with
  an error; restart it with the current deepPairing version.
    -> {"sessionId","artifact":{"id","version","status"},"successor"?,
        "verdict"?,"comments":[...],"omittedComments",
        "notes":[...],"omittedNotes"}
  - verdict: present when the human's latest action on this version was
    Request changes (status "revised") or Reject (status "rejected"), with
    "at". Wait results can also report an explicit human Approve (status
    "approved"). "reason" is their explanation, and "commentId" its id, when it can
    be verified. If "reason" is missing, read notes for the human's words.
    "reasonTruncated" means only the start of a very long reason fit. Act on the reason before anything else: change the approach
    after a Reject, and address it before revising after Request changes.
  - comments: anchored comments. Each has id, content (the human's words),
    parentCommentId (set on a reply), htmlAnchor (where it points: kind,
    locator, quote, and when present prefix, suffix, table, nodeId, href,
    version, and section: {heading, id}, the nearest heading's text and the
    nearest id, so you can find the part of the page it is in), and
    optionally intent ("comment" | "question" | "suggestion"), followUp and
    ruleOut.
    - A reply on v2 can quote a passage from v1 even after its removal.
      htmlAnchor.version tells you where the spot was selected. Check the
      current page before assuming the passage remains. Use parentCommentId
      with your earlier feedback or inspect the thread in the companion.
      Answer the reply using its own id and the artifact.id
      returned with it, even when the anchor is older.
    - ruleOut: the human ruled the anchored text out. Take it out of the
      page. The comment content is their reason.
    - reanchoredFrom: present when the human moved the comment to a new
      spot (its pin was no longer found). htmlAnchor is the new spot;
      reanchoredFrom {htmlAnchor, version} is where it was before the move.
      A moved comment is listed under the version it was moved onto, so it
      can appear on a later version than the one it was first written on.
      It is the same comment: if you already handled it, don't redo it.
  - notes: the human's pending notes with no anchor (same fields, no
    htmlAnchor). They apply to the page as a whole.
  - successor: the page has moved to a newer version. Read that version
    with its id (successor.id) as --artifact-id. A verdict belongs to the
    version it was given on, so read the version you revised from too
    before acting.
  If comments and notes are empty, check both omission counts. The human
  may not have reviewed yet, may have approved, or you may have acknowledged
  everything already. Check successor for a later version.
  To confirm human approval of this page, use --wait-ms and require
  verdict.status "approved" on this exact version. An absent verdict leaves
  human approval unconfirmed, even when artifact.status is "approved".
  "feedback_available" can also mean a comment or a refused save. Read the
  fields before acting. On "companion_disconnected", share the link again
  and wait for the reviewer to reconnect. A disconnect grants no approval.
  If a watched save (--path) was refused by the rejection gate or could not be
  read while this version is still open, fileWatchRefused reports it once:
    - cause: "gate" | "unreadable", sourcePath, at, message, summary
      (plus concept on gate refusals, and messageTruncated: true if a very
      long message was clipped). Change the file or ask your pair;
      a clean save still supersedes into successor.id.
  A read returns at most ${PAGE_FEEDBACK_MAX_COMMENTS} items and ${PAGE_FEEDBACK_MAX_KIB} KiB of JSON. The verdict and fileWatchRefused claim space
  first. omittedComments counts anchored comments that didn't fit, and
  omittedNotes counts unanchored notes that didn't fit. Returned comments
  and notes stay whole. Auto-recorded watch notices are not included; follow successor.id instead.

4a. ANSWER A COMMENT
  deeppairing reply-comment --session-id <sessionId> --artifact-id <artifactId> --comment-id <commentId> --request-id <uuid> --answer "Your answer"
  Read the exact page version with read-page-feedback first. Use its artifact
  id and the human comment's id; the reply is threaded under that exact comment,
  as an Agent message in the companion. Do not substitute a sibling comment
  or the id of a newer page version. The answer must be nonempty after trimming
  and at most 4096 characters. This command answers ordinary human comments
  and questions; suggestions use their separate review flow.
    -> {"sessionId","requestId","artifactId","commentId","replyCommentId"}
  Only the targeted human comment is acknowledged. Other pending comments
  and notes remain pending. Read the page again to see what still needs work.
  Reuse the same UUID and identical reply input after an interrupted command:
  it returns the original replyCommentId with "replayed": true, without a
  duplicate message. Changed target or answer needs a new UUID. A completed
  request can replay read-only after End, including after a daemon restart.

5. REVISE A PAGE
  Match feedback by artifact and comment ID, never by wording alone. Beside
  the changed passage, explain what you adopted, countered or deferred and
  why. If you removed a passage, name it. Keep the original feedback on its
  source version unless the human moved it. Show unresolved choices first.
  A reply or acknowledgment does not settle a disagreement.
  How you ship a new version depends on how you presented the page.

  5a. WATCHED PAGE (presented with --path)
  Edit the source file. Don't run revise-page on it. While the page is under
  review the daemon watches the file, and a save records a new version after
  about ${PAGE_WATCH_QUIET_MS / 1000}s of quiet, at most one per ${PAGE_WATCH_MIN_INTERVAL_MS / 1000}s. This is asynchronous and gated:
  a save that leaves the page unchanged records nothing, and a save whose
  text matches a rejected approach is refused and records nothing. To find
  the new version, read the ORIGINAL page:
  deeppairing read-page-feedback --session-id <sessionId> --artifact-id <artifactId>
  and follow successor.id once it appears. No successor yet means the save
  hasn't been recorded (or was unchanged or refused). If a watched save on this
  open version was refused (by the gate or because the file could not be read),
  read-page-feedback reports fileWatchRefused once with the stored message
  and summary (and --wait-ms wakes for it). A watched save can't acknowledge comments by ID.

  5b. INLINE PAGE (presented with --file)
  deeppairing revise-page --session-id <sessionId> --artifact-id <artifactId> --request-id <uuid> --file page.html --reason "What changed" [--ack-comment-id <commentId> ...]
  Supply the replacement HTML for the current inline page. The revision goes
  through the page rejection checks and keeps the page metadata. A successful
  revision returns the saved successor and keeps human feedback pending by default.
    -> {"sessionId","requestId","parentArtifactId","artifactId","version","status",...}
  Optionally repeat --ack-comment-id for up to 50 ordinary anchored human
  comments you read on this page or a direct ancestor. Get each ID with
  read-page-feedback on its exact page version. Pass only ordinary IDs from
  comments to --ack-comment-id. Verdict reasons and unanchored notes stay on
  their original version. Read that exact version again after revising.
  The receipt lists acknowledgedCommentIds once they are saved. If a comment
  moved before an interrupted revision could acknowledge it, deferredCommentIds
  lists the selections that the revision left untouched. Read the current page
  to find feedback that still needs attention.
  Including a comment that is already acknowledged is safe and records no
  additional change. Leave questions and suggestions out of --ack-comment-id.
  You can answer a question in the revised page. Its comment stays pending
  until handled with reply-comment (step 4a), which posts a threaded Agent
  answer and acknowledges that exact human comment.
  Use the separate suggestion review flow for suggestions.
  Acknowledging a Rule this out comment leaves the rule-out status unchanged.
  For a watched page, edit the source file. If the target moved, the refusal
  includes currentArtifactId. Read that version before deciding what to revise.

6. READ THE DECISION
  deeppairing read-decision --session-id <sessionId> --decision-id <decisionId> --wait-ms 30000
  This waits up to 30000 ms (any value from 1 to 30000) for the human's
  choice. Reading consumes nothing, so repeat reads are safe. Branch on
  waitStatus:
  - "resolved":  selectedOptionId and selectedTitle are set, with the human's
                 reasoning when they gave one. This is a saved choice.
                 If you have seen End review, stop. Otherwise follow it.
  - "closed":    the card can no longer be answered. Stop waiting on it.
  - "timed_out": no choice yet. Run the same command again.
  - "session_ended": the review ended while this card still awaited a choice.
                     Stop waiting on it.
  After a review ends, its saved feedback is final. Stop polling the review.
  recordedRejections lists the approaches the human rejected from this card,
  each with their reason. Don't propose those again.
  Without --wait-ms the read answers at once and has no waitStatus: no
  selectedOptionId means no choice yet, and an artifactStatus of
  ${DECISION_NON_ANSWERABLE_STATUSES.join(", ")} means the card can no longer
  be answered.

7. REQUEST IDS
  --request-id is optional on present page and present options: when omitted,
  the CLI generates a UUID for that call and echoes it as requestId in stdout
  JSON (or in the stderr retry hint if a transport error leaves the result
  uncertain). Passing --request-id requires an explicit --session-id. On an
  auto-opened present page --file, recovery depends on where the failure occurred:
  - Ambiguous open (session open timed out or lost connection): stderr reports the
    allocated sessionId so you can check or resume it (deeppairing resume <sessionId>)
    before presenting.
  - Ambiguous publish (present timed out or returned an unconfirmed response after
    open): stderr reports both --session-id <sessionId> and --request-id <uuid>;
    retry unchanged input with both flags to replay without opening a second
    review or duplicate artifact.
  - Total output loss: if all stdout and stderr output was lost, a fresh implicit
    present page --file (without --session-id or --request-id) can create another review.
  Retrying without --request-id creates a new artifact.
  revise-page and reply-comment still require an explicit --request-id <uuid>
  (for example \`node -e "console.log(crypto.randomUUID())"\`).
  - Retrying unchanged input (a timeout, a crash, output you never saw): reuse
    the SAME UUID. You get the original result back with "replayed": true,
    never a duplicate card or reply.
  - Changed anything (a flag, or the bytes of a --file page or revision):
    use a NEW UUID. Reusing a UUID with different input is refused with
    standalone_operation_conflict. For a revision, changing the set of
    comment IDs counts as changed input.
  - A --path present binds the path, not the bytes: editing the watched file
    is not changed input. Replaying that present's UUID after an edit returns
    the original page, with currentArtifactId and currentVersion naming the
    newer version once the watch has recorded one.

8. REFUSALS
  A refused present or revision prints {"isError":true,"code":"...","message":"..."} and
  exits 1.
  - "code":"rejected_approach_blocked" comes with "reason": the human already
    rejected this approach, in their own words. Do NOT retry the same approach,
    reworded or not. Change the approach so it answers the reason, then present
    the changed proposal with a new UUID. If you believe the block is a false
    positive, tell the human why. When the companion offers Allow once, only
    the human can choose it. An inline revision cannot use an allowance.
  - "session_ended" or "session_closing": the human ended the review (see 9).
  - Any other code: fix what the message says. Use a new UUID if you change
    the input.

9. WHEN THE HUMAN ENDS THE REVIEW
  The human can end the review from the companion (End review). Ending
  makes the review read-only. It grants no approval, records no verdict and
  acknowledges no feedback: a card without a choice stays unchosen, and
  pending comments stay readable but are not handled.
  After End:
  - read-decision --wait-ms answers waitStatus "session_ended" for a card
    still awaiting a choice, including a wait already in progress. A choice
    saved before End still reads "resolved".
  - read-page-feedback still returns the saved verdict, comments and notes.
    That feedback is final.
  - A new present or revision is refused with the code session_ended (in a
    JSON refusal, or in the stderr message). New replies are refused too.
    While End is still settling, the code is session_closing. Retry once a
    few seconds later. A same-UUID replay of a request that already completed
    still returns its receipt.
  When you see session_ended, stop: don't present again, don't keep polling,
  and don't resume the session to carry on. Tell the human what you finished
  and what is left. New work needs a fresh implicit present page --file or
  deeppairing open. End review finishes only that review;
  deeppairing stop --session-id <sessionId> shuts down the project-wide daemon
  and interrupts other active reviews on this project (step 1a).

THE LOOP
  When a review is needed, present a page or option card. If your harness kills
  background processes, use serve and share its fresh URL on restart (step 1a).
  Then give the human the companionUrl and wait for their review.
  - For a page, use read-page-feedback with the artifactId and --wait-ms 30000 (step 4).
  - For an option card, use read-decision with the decisionId and --wait-ms 30000 (step 6).
  Repeat the same wait on "timed_out". While the review is open, use the
  recorded choice or respond to comments. Check the page verdict as in step 4.
  If the human rejects an approach, change it before presenting again.
  After End, stop. Don't open another review to continue the same request.
  You do not need deeppairing stop to finish a review. It shuts down this
  project's shared daemon (step 1a).

NOTE, CLAUDE CODE ONLY (skip this unless you are Claude Code)
  The deepPairing Claude Code plugin adds MCP tools for the same loop and a
  PreToolUse prompt that asks the human before a Write or Edit touches a
  guardrail path. Other agents get no such prompt: for you, the enforcement
  point is the refusal at present time.
`;
}

/** Machine-readable form for `deeppairing guide --json`. */
export function standaloneGuideJson(invocation: string = cliInvocation("", { pinVersion: true })) {
  return {
    version: SERVER_VERSION,
    invocation,
    commands: [...GUIDE_COMMANDS],
    waitStatuses: [...GUIDE_WAIT_STATUSES],
    nonAnswerableStatuses: [...DECISION_NON_ANSWERABLE_STATUSES],
    refusalCode: "rejected_approach_blocked",
    optionsExample: OPTIONS_EXAMPLE,
    pageAuthoring: {
      structure: [...PAGE_STRUCTURE_RULES],
      constraints: [...PAGE_CONSTRAINT_RULES],
      skeleton: PAGE_SKELETON_HTML,
    },
    guide: renderStandaloneGuide(invocation),
  };
}

function indent(text: string, spaces: number): string {
  const pad = " ".repeat(spaces);
  return text.split("\n").map((line) => pad + line).join("\n");
}
