/**
 * #470 slice 3 (design §3 "The CLI grant (D2), and the Bash prompt") / #620 — the
 * narrow PreToolUse Bash check.
 *
 * `deeppairing stance allow` and `deeppairing stance retire` are the CLI doors
 * to a stance allowance or permanent retirement; #866 slice 2 adds
 * `deeppairing stance alias` (confirming an alias widens what the gate
 * catches, so it is human authority too) and its route
 * (`/api/stances/<id>/aliases`), plus the other doors to an alias:
 * `stance add … --also` and a reject on `/api/artifacts/<id>/status` that
 * names `aliases`. Their TTY, flag and
 * environment checks are one shell line away from the agent (a scripted pty),
 * so the real protection is a channel the agent can't answer: when the
 * AGENT's Bash tool runs a command containing `stance allow` or
 * `stance retire`, Claude Code asks the human first.
 *
 * Deliberately narrow:
 *  - One decision. If any `"command"` string in the hook payload, after a
 *    JSON-aware decode (so `stance\tallow` / `stance\nretire` sent escaped are
 *    the real characters), matches the WORDS
 *    `stance<whitespace>+(allow|retire|alias)` case-insensitively, it prints a
 *    PreToolUse `ask`. Word boundaries keep `instance allowance` and
 *    `instance retired` quiet; the real command's argument is always a word.
 *  - Every other Bash command: no output, exit 0 — Claude Code behaves exactly
 *    as before. No stance or guardrail logic, no logging.
 *  - POSIX `sh` + `awk`, so it doesn't start `node` on every Bash call.
 *
 * Before matching it normalises what a shell would: a backslash-newline and
 * `$IFS` / `${IFS}` count as whitespace, and quotes and backslashes (which only
 * group or escape) are dropped — so `stance 'allow'`, `"stance" allow`,
 * `al""low`, `\allow` and `stance${IFS}allow` all ask. It also asks when a
 * command names the grant route itself (`preflight-blocks/…/exception`, e.g.
 * a `curl`), the cheap common case of going around the CLI.
 *
 * Honest limits (documented in README/SECURITY): it is a pattern check, not a
 * shell parser. A word built at runtime (`s=stance; deeppairing $s allow`), an
 * encoded command, a script written to disk, or a URL assembled at runtime all
 * get past it. It also asks on harmless text that contains the words, such as
 * `grep -rn "stance allow"` or a commit message — narrowing that by command
 * name would reopen `grep x; deeppairing stance allow`. A payload whose
 * command matches asks even if the rest of the payload is malformed (it reads
 * any "command" string it can find); a payload with no recognisable command
 * stays silent. It makes the obvious path a human prompt; it detects nothing.
 *
 * The plugin ships a committed copy at claude-plugin/hooks/stance-allow-ask.sh
 * (pinned equal to this string by a test); `init` writes this same text to
 * .deeppairing/hooks/stance-allow-ask.sh.
 */

const STANCE_ACTION = "grant a stance allowance, retire a stance, or change the aliases of a stance";
const REMOTE_INVITE_ACTION = "create a read-only remote review link";
const DECIDE_ACTION = "answer or reject a decision card";

// These reasons are inserted in a single-quoted awk program.
function askReason(action: string, requested = "it"): string {
  return `The agent is trying to ${action} from the shell. Only allow this if you asked for ${requested}.`;
}

export const STANCE_ALLOW_ASK_REASON = askReason(STANCE_ACTION);
export const REMOTE_INVITE_ASK_REASON = askReason(REMOTE_INVITE_ACTION);
export const DECIDE_ASK_REASON = askReason(DECIDE_ACTION);
export const REMOTE_INVITE_AND_STANCE_ASK_REASON =
  askReason(`${REMOTE_INVITE_ACTION} AND to ${STANCE_ACTION}`, "both");

export const STANCE_ALLOW_ASK_REL_PATH = ".deeppairing/hooks/stance-allow-ask.sh";
export const STANCE_ALLOW_ASK_COMMAND = `sh "$CLAUDE_PROJECT_DIR/${STANCE_ALLOW_ASK_REL_PATH}"`;
export const STANCE_ALLOW_ASK_PLUGIN_COMMAND = 'sh "${CLAUDE_PLUGIN_ROOT}/hooks/stance-allow-ask.sh"';
export const STANCE_ALLOW_ASK_MATCHER = "Bash";

function askJson(reason: string): string {
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "ask",
      permissionDecisionReason: reason,
    },
  });
}

const ASK_JSON = askJson(STANCE_ALLOW_ASK_REASON);
const REMOTE_INVITE_ASK_JSON = askJson(REMOTE_INVITE_ASK_REASON);
const DECIDE_ASK_JSON = askJson(DECIDE_ASK_REASON);
const INVITE_STANCE_ASK_JSON = askJson(REMOTE_INVITE_AND_STANCE_ASK_REASON);
const INVITE_DECIDE_ASK_JSON = askJson(askReason(`${REMOTE_INVITE_ACTION} AND to ${DECIDE_ACTION}`, "both"));
const STANCE_DECIDE_ASK_JSON = askJson(askReason(`${STANCE_ACTION} AND to ${DECIDE_ACTION}`, "both"));
const INVITE_STANCE_DECIDE_ASK_JSON = askJson(
  askReason(`${REMOTE_INVITE_ACTION} AND to ${STANCE_ACTION} AND to ${DECIDE_ACTION}`, "all three"),
);

export const STANCE_ALLOW_ASK_SCRIPT = `#!/bin/sh
# deepPairing — narrow Bash check for \`stance allow\` / \`retire\` / \`alias\` (#470, #620, #866). GENERATED, do not
# edit: source is packages/mcp-server/src/hooks/stance-allow-ask.ts.
# If the agent's Bash command contains "stance allow", "stance retire" or "stance alias" (case-insensitive, any
# whitespace between, after decoding JSON escapes), or "stance add" with "--also", ask the human first.
# It also asks before a shell command containing "remote invite" or "deeppairing decide".
# Every other command: no output, exit 0. A substring check, not a parser.
LC_ALL=C awk -v sq="'" '
function hexval(h,   i, c, v) {
  v = 0; h = tolower(h)
  for (i = 1; i <= length(h); i++) {
    c = index("0123456789abcdef", substr(h, i, 1))
    if (c == 0) return -1
    v = v * 16 + c - 1
  }
  return v
}
# Split on backslashes rather than walking characters: macOS awk rescans the
# string on every substr(), so a large command would take seconds.
function decode(s, start,   out, acc, part, n, i, p, c, v, q, literal) {
  out = ""; acc = ""; literal = 1
  n = split(substr(s, start), part, /\\\\/)
  for (i = 1; i <= n; i++) {
    p = part[i]
    if (!literal) {
      if (p == "") {
        if (i < n) acc = acc "\\\\"
        literal = 1
        continue
      }
      c = substr(p, 1, 1); p = substr(p, 2)
      if (c == "n") c = "\\n"
      else if (c == "t") c = "\\t"
      else if (c == "r") c = "\\r"
      else if (c == "b" || c == "f") c = " "
      else if (c == "u") {
        v = hexval(substr(p, 1, 4)); p = substr(p, 5)
        if (v == 9 || v == 10 || v == 11 || v == 12 || v == 13 || v == 32 || v == 133 || v == 160) c = " "
        else if (v > 32 && v < 127) c = sprintf("%c", v)
        else c = "?"
      }
      acc = acc c
    }
    literal = 0
    q = index(p, "\\"")
    if (q) return out acc substr(p, 1, q - 1)
    acc = acc p
    if (length(acc) > 4096) { out = out acc; acc = "" }
  }
  return out acc
}
{ buf = buf $0 "\\n" }
END {
  rest = buf
  while (match(rest, /"command"[ \\t\\r\\n]*:[ \\t\\r\\n]*"/)) {
    cmd = tolower(decode(rest, RSTART + RLENGTH))
    # Normalise what the shell would: a backslash-newline continuation and
    # $IFS / \${IFS} are whitespace; quotes and backslashes only group or
    # escape, so drop them (quoted words, al""low, \\allow).
    gsub(/\\\\\\n/, " ", cmd)
    gsub(/\\$\\{ifs\\}|\\$ifs/, " ", cmd)
    gsub(sq, "", cmd); gsub(/"/, "", cmd); gsub(/\\\\/, "", cmd)
    inv = inv || (cmd ~ /(^|[^a-z0-9_])remote[ \\t\\r\\n\\v\\f]+invite([^a-z0-9_]|$)/)
    st = st || (cmd ~ /(^|[^a-z0-9_])stance[ \\t\\r\\n\\v\\f]+(allow|retire|alias)([^a-z0-9_]|$)/ || cmd ~ /preflight-blocks\\/[^ \\t\\r\\n]*\\/exception/ || cmd ~ /api\\/stances\\/[^ \\t\\r\\n]*\\/aliases/ || (cmd ~ /(^|[^a-z0-9_])stance[ \\t\\r\\n\\v\\f]+add([^a-z0-9_]|$)/ && cmd ~ /--also/) || (cmd ~ /api\\/artifacts\\/[^ \\t\\r\\n]*\\/status/ && cmd ~ /aliases/))
    dec = dec || (cmd ~ /(^|[^a-z0-9_])(deeppairing([a-z0-9_.\\/@-]*)?|@deeppairing\\/mcp-server(@[0-9a-z._-]+)?|init\\.js|standalone\\.js)[ \\t\\r\\n\\v\\f]+decide([^a-z0-9_]|$)/ || cmd ~ /api\\/decisions\\/[^ \\t\\r\\n]*/)
    rest = substr(rest, RSTART + RLENGTH)
  }
  if (inv && st && dec) print ${JSON.stringify(INVITE_STANCE_DECIDE_ASK_JSON)}
  else if (inv && st) print ${JSON.stringify(INVITE_STANCE_ASK_JSON)}
  else if (inv && dec) print ${JSON.stringify(INVITE_DECIDE_ASK_JSON)}
  else if (st && dec) print ${JSON.stringify(STANCE_DECIDE_ASK_JSON)}
  else if (inv) print ${JSON.stringify(REMOTE_INVITE_ASK_JSON)}
  else if (st) print ${JSON.stringify(ASK_JSON)}
  else if (dec) print ${JSON.stringify(DECIDE_ASK_JSON)}
}'
exit 0
`;
