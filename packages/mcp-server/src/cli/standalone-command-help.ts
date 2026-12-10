/**
 * #819 — per-command `--help` for the standalone CLI. In the #682 trials an
 * agent ran `present page --help`, got "Unknown option '--help'", and lost a
 * cold CLI start. Each entry is the usage line(s) for one command; the full
 * protocol stays single-sourced in `deeppairing guide`.
 */
const USAGE: ReadonlyMap<string, string> = new Map(Object.entries({
  open: `deeppairing open
  Start a review session. Prints {"sessionId","companionUrl"}. Save the sessionId.`,
  resume: `deeppairing resume <sessionId>
  Reuse a session from a new process. Prints the same sessionId and a fresh companionUrl.`,
  serve: `deeppairing serve --session-id <sessionId>
  Keep the companion daemon alive. Run it as a background process for the whole
  task when your harness kills leftover processes.`,
  stop: `deeppairing stop --session-id <sessionId>
  Shut down this project's shared daemon (safe to repeat; affects other reviews on the project).
  To finish just one review, have the human click End review in the companion.`,
  "present options": `deeppairing present options --session-id <sessionId> [--request-id <uuid>] --file options.json
  Present 2-4 options for the human to choose from. Prints {"sessionId","requestId","artifactId","decisionId","companionUrl","artifactUrl"}.
  Keep the decisionId it returns. Omit --request-id to auto-generate one (echoed as requestId; retrying without it creates a new card).`,
  "present page": `deeppairing present page [--session-id <sessionId>] [--request-id <uuid>] (--file page.html | --path page.html) [--title "Title"] [--summary S] [--concept C]
  Present an HTML page for review. --file sends it once; --path watches a project file.
  Omit --session-id with --file to open a fresh session and print {"sessionId","requestId","artifactId","companionUrl","artifactUrl"}.
  Keep --session-id when using --path or passing an explicit --request-id (retrying safely).
  If --title is omitted, it is inferred from <title>, then <h1>, then the filename.`,
  "revise-page": `deeppairing revise-page --session-id <sessionId> --artifact-id <artifactId> --request-id <uuid> --file page.html --reason "What changed" [--ack-comment-id <commentId> ...]
  Publish a new version of an inline (--file) page.`,
  "reply-comment": `deeppairing reply-comment --session-id <sessionId> --artifact-id <artifactId> --comment-id <commentId> --request-id <uuid> --answer "Your answer"
  Answer a human's comment on a page.`,
  "read-decision": `deeppairing read-decision --session-id <sessionId> --decision-id <decisionId> [--wait-ms MS]
  Read the human's choice on an options card. Repeat while it reports timed_out.`,
  "read-page-feedback": `deeppairing read-page-feedback --session-id <sessionId> --artifact-id <artifactId> [--wait-ms MS]
  Read the verdict and comments on one page version. A timeout is not approval.`,
}));

export function wantsHelp(args: readonly string[]): boolean {
  return args.includes("--help") || args.includes("-h");
}

/**
 * Usage text for `cmd` (and, for `present`, its kind), or undefined when the
 * command has no standalone help entry. `present --help` with no kind lists
 * both kinds.
 */
export function standaloneCommandHelp(cmd: string, rest: readonly string[], invocation = "deeppairing"): string | undefined {
  let body: string | undefined;
  if (cmd === "present") {
    const kind = rest.find((a) => !a.startsWith("-"));
    body = kind === "page" || kind === "options"
      ? USAGE.get(`present ${kind}`)
      : `${USAGE.get("present page")}\n\n${USAGE.get("present options")}`;
  } else {
    // A Map, not an object: an arbitrary cmd such as "constructor" must not
    // resolve an inherited property (Sol, #823).
    body = USAGE.get(cmd);
  }
  if (!body) return undefined;
  const text = invocation === "deeppairing" ? body : body.replaceAll("deeppairing ", `${invocation} `);
  return `${text}\n\nFull protocol: ${invocation} guide`;
}
