# Per-edit checkpoint reminders

The generated PostToolUse hook checks whether an Edit, Write, or MultiEdit was
preceded by a code presentation for that file in the same artifact session.
Each `code_change` creates one receipt; a `changeset` creates one per file.
External PR reviews and demo artifacts do not create receipts.

Receipts live under
`.deeppairing/sessions/<session-id>/code-checkpoints/<path-sha256>.json`.
Each includes the normalized absolute file path, session ID, artifact ID,
presentation timestamp, expiry timestamp, and format version. The hook reads
only the event/environment candidates, rather than scanning artifact histories
or arbitrary session directories. A code-change receipt is valid for 60 seconds;
a changeset receipt is valid for 10 minutes
and is atomically claimed once. A second edit needs a new presentation, even
within that window. Rejection, revision requests, retraction, obsolescence, and
supersession revoke the artifact's unused receipts.

The hook tries the event's `session_id`, then a distinct
`CLAUDE_CODE_SESSION_ID`. A missing, corrupt, or expired first candidate does
not hide a valid second candidate; after the first valid claim, later receipts
remain untouched. Its session derivation matches the MCP wrapper. When both
identities are absent or empty, only the wrapper's legacy per-project session can supply a
receipt; other sessions are never searched. Malformed nonempty identities do
not fall back to that shared session. Relative and absolute file paths resolve
against the selected project root.

The old project-wide `last-code-change.json` timestamp is still written for
older hook installations, but current hooks ignore it. Regenerating the hooks
through normal setup enables the scoped behavior; legacy timestamps cannot
identify a reviewed file. Version-1 receipts without `expiresAt` retain the
legacy 60-second lifetime. Missing, expired, future-dated, invalid-expiry,
corrupt, or already
consumed receipts produce a reminder and exit 0. Lockfiles and generated paths
keep their existing exemptions; config files such as `.gitignore` are included.

## One reminder per file (#788)

The reminder fires once per file until a review covers it. Later unreviewed
edits to the same file record `quiet: already reminded about <file>`. Each
presentation also writes
`.deeppairing/sessions/<session-id>/code-presentations/<path-sha256>.json`
(artifact ID and timestamp). Unlike the receipt, this stamp is never consumed.
The hook stores its reminders outside the sessions tree, at
`.deeppairing/checkpoint-reminders/<first-candidate-id>/<path-sha256>/<fingerprint>.json`.
The fingerprint covers every lineage candidate and its current presentation
stamp. The hook creates the record exclusively (`O_EXCL`), so when several
uncovered edits run at once for the same lineage, file, and presentations, only
the hook that creates the record reminds. A presentation in any candidate
session changes the fingerprint, and that includes the inherited parent's
session. The next unreviewed edit then reminds, even when the receipt expired
unclaimed. A receipt claim never touches reminder state; the exclusive create
is the only reminder decision. If the store cannot write a presentation stamp,
it removes any stale stamp. It also deletes that file's reminder records whose
recorded lineage candidates include the presenting session, so a parent's
presentation still resets a child's record and unrelated owners are left alone.
That cleanup never recurses. It refuses symlinked or junction components,
checks that each target resolves inside `checkpoint-reminders/`, and unlinks
only regular files that parse as reminder records. Deleting is the deliberate
direction: a deleted reminder can only cause one extra reminder, never
silence. Unrelated sessions are never read. If the reminder state cannot be read
or written, the hook reminds.

## Supported hook host contract

Generated project hooks are supported on macOS, Linux, and Windows when Claude
Code launches hook commands through its POSIX-compatible shell contract. The
registered command uses `$CLAUDE_PROJECT_DIR` and quotes it, so hooks remain
anchored to the project even when the current directory differs or the path
contains spaces. On Windows this means the Git Bash environment used by Claude
Code; running the command text directly in PowerShell or `cmd.exe` is not a
supported substitute because those shells use different variable syntax.

The installer marks generated `.mjs` files executable on filesystems with POSIX
mode bits. The command still invokes `node` explicitly, so Windows does not rely
on an executable bit or shebang. CI smoke-tests this installed command and the
native Node runtime on both Ubuntu and Windows.

A receipt tracks presentation, not human approval or equality between the
presented text and the applied edit. The hook remains a non-blocking reminder;
the preflight and artifact-review mechanisms retain their separate roles.
