/**
 * IV7 — single source of truth for the error `code` field returned by
 * deepPairing's HTTP routes and surfaced in docs/troubleshooting.md.
 *
 * Failure mode this closes: the same code string was previously
 * hand-typed at every emission site (`http/routes.ts`, `daemon/routes.ts`,
 * `daemon/index.ts`) AND referenced as an H2 in docs/troubleshooting.md. A typo
 * at any site or in the doc silently drifted the contract — a user
 * who pasted the daemon's "code: session_not_registereed" string into
 * their search bar would not find the troubleshooting entry.
 *
 * Now: every site imports from this module, and a regression test
 * (`error-codes.test.ts`) asserts that every docs/troubleshooting.md H2
 * matches a key here. A typo at any of those four surfaces fails the
 * test before it can ship.
 *
 * The `Code` type is exported so route handlers can be typed against
 * the union and tools that branch on the code (DaemonClient retry
 * logic, future MCP clients reading `_meta.code` from IV10) get
 * compile-time exhaustiveness instead of string-matching.
 */
export const ERROR_CODES = {
  /** /api/internal/* received a missing or invalid Authorization header. */
  daemon_auth_required: "daemon_auth_required",
  /** Wrapper called an internal route for a session the daemon doesn't know about. */
  session_not_registered: "session_not_registered",
  /** Wrapper registered with expectedProjectRoot != daemon's projectRoot. */
  project_mismatch: "project_mismatch",
  /** X-Project-Hash header missing or mismatched on a public route. */
  project_hash_mismatch: "project_hash_mismatch",
  /** /api/evict received the wrong X-DeepPairing-Confirm-Pid. */
  evict_pid_mismatch: "evict_pid_mismatch",
  /** III6 — request body exceeded the 64 KiB cap. */
  body_too_large: "body_too_large",
  /** Browser sent X-Session-Id but the daemon has no active session. */
  no_active_session: "no_active_session",
  /** Zod (or hand-rolled) validation failed on a request body. */
  validation_error: "validation_error",
  /** Q2 — POST /api/preferences carried `globalLedgerPublish` but the bound
   *  store has no project preferences file to write it to (a read-only replay
   *  store; setGlobalLedgerPublish is optional on IStore). Refuse loudly rather
   *  than 200 on a write that didn't land — the same posture as F6's
   *  artifact_not_in_session: a preference this one governs whether the human's
   *  stances leave the project, so a silent no-op would be a privacy lie. */
  publish_toggle_unsupported: "publish_toggle_unsupported",
  /** C-4 — request arrived with a non-loopback Host header (DNS-rebinding guard). */
  forbidden_host: "forbidden_host",
  /** F6 — mutation targeted an artifact the bound session doesn't own (merged cross-session view). */
  artifact_not_in_session: "artifact_not_in_session",
  /** O3 (#231) — a stale tab tried to REVERSE an already-final human verdict
   *  (approved↔rejected↔revised). The route refuses with 409 + the current
   *  status so the stale tab refreshes to truth. See store/verdict-guard.ts. */
  verdict_already_final: "verdict_already_final",
  /** #521 — a confidence AUTO-approval reached the daemon after the autonomy level
   *  (or the artifact) no longer permitted it. 409, no state change. */
  auto_approve_not_permitted: "auto_approve_not_permitted",
  /** #680 slice 3 — a supersede-create lost the race: its parent was already
   *  replaced (the page file watch or another revise recorded a version). 409,
   *  nothing created; the body names the successor. */
  parent_superseded: "parent_superseded",
  /** A review verdict raced a change to the artifact content being reviewed. */
  session_review_conflict: "session_review_conflict",
  /** #686 P2d — a skeleton plan approve carried a reviewed revision that no
   *  longer matches the stored plan: it changed after the tab rendered it. 409. */
  stale_review: "stale_review",
  /** #686 P2d — a skeleton plan approve refused because human line/step
   *  comments on it are still open (no agent reply, not resolved). 409 with
   *  `openCount`; resend with `acknowledgeOpenComments: true` to approve anyway. */
  open_line_comments: "open_line_comments",
  suggestion_reply_unsupported: "suggestion_reply_unsupported",
  session_closing: "session_closing",
  session_ended: "session_ended",
  session_marker_invalid: "session_marker_invalid",
  session_save_pending: "session_save_pending",
  /** #711 — End review named a session that is not a standalone review of
   *  this project (a wrapper or demo session). 409, nothing written. */
  session_not_standalone: "session_not_standalone",
  /** #711 — End review did not complete (writes still settling, the closeout
   *  deadline, or history End cannot reconcile). 503; the review stays open
   *  and End can be retried. */
  session_end_failed: "session_end_failed",
  /** F6 — decision resolve for a decision the bound session doesn't know. */
  decision_not_in_session: "decision_not_in_session",
  /** Context bank — a close-out aimed at a decision owned by ANOTHER project.
   *  This slice writes only into the current project's store (a cross-project
   *  write would mean two daemons owning the same files); the read model still
   *  SHOWS the decision, so the refusal is explicit rather than a silent no-op. */
  cross_project_close_out_unsupported: "cross_project_close_out_unsupported",
  /** Context bank — close-out on a decision the human actually ANSWERED. Closing
   *  it out would overwrite real history with "retired, nobody chose". */
  decision_already_resolved: "decision_already_resolved",
  /** #492 — a resolve on a decision whose backing artifact is closed
   *  (superseded / retracted / obsolete): nothing is written. */
  decision_closed: "decision_closed",
  /** #549 — "Never suggest this" on a decision with no recorded pick: the
   *  control is for an UNCHOSEN option, and nothing is unchosen yet. */
  decision_not_resolved: "decision_not_resolved",
  /** #620 — terminal decision mutation refused because no matching DecisionRecord backed by a decision artifact exists. */
  decision_record_missing: "decision_record_missing",
  /** #620 — retry reused a requestId with different decision input. */
  request_id_conflict: "request_id_conflict",
  /** #620 — decision rejection is durable, but writing the remembered stance failed (retryable via decide). */
  stance_record_failed: "stance_record_failed",
  /** #620 — an already-remembered stance with the same card title has a conflicting concept or reason. */
  stance_collision: "stance_collision",
  /** F6 — mark-resolved for a comment the bound session doesn't own. */
  comment_not_in_session: "comment_not_in_session",
  /** #725 — mark-resolved on a plain comment that answers one of a page's
   *  asks (resolving it would reopen the ask). */
  comment_answers_page_ask: "comment_answers_page_ask",
  /** #727 — re-anchor refused for this comment (`reason`: reply,
   *  agent_comment, not_anchored, rule_out, suggestion, resolved, cap_reached or
   *  page_closed). */
  comment_not_reanchorable: "comment_not_reanchorable",
  /** #727 — re-anchor compare-and-swap lost: the comment's re-anchor count
   *  no longer matches `expectedReanchors` (another tab moved it). The
   *  response carries the current `comment`; nothing was written. */
  comment_reanchor_conflict: "comment_reanchor_conflict",
  /** #727 — the page version named by a re-anchor is no longer the head of
   *  its chain; the response carries the head as `successor`. */
  page_version_stale: "page_version_stale",
  /** #172 — take-counter/insist targeted a suggestion the agent hasn't countered. */
  suggestion_not_countered: "suggestion_not_countered",
  /** #172 — agent tried to counter a suggestion the human INSISTED on (their
   *  version is authoritative — apply verbatim, don't re-argue). */
  suggestion_insisted_authoritative: "suggestion_insisted_authoritative",
  /** #172 — a transition on a suggestion already shipped in a version (counter
   *  after apply, or a second apply stamping a different version). */
  suggestion_already_applied: "suggestion_already_applied",
  /** #172 — answer_question hit a pending/insisted suggestion without a valid
   *  suggestionState (the MUST-respond contract). */
  suggestion_response_required: "suggestion_response_required",
  /** POST /api/philosophy/remove targeted a concept the ledger doesn't hold. */
  stance_not_found: "stance_not_found",
  /** A path-scoped browser write named a standalone review with no session
   *  directory (#711): answered 404 before End admission, nothing created. */
  session_not_found: "session_not_found",
  /** A ledger mutation was refused because the on-disk ledger is corrupt/frozen
   *  (H1-5 write-refusal surfaced as a structured route error). */
  ledger_frozen: "ledger_frozen",
  /** #171 — a changeset-review write targeted an artifact that isn't a
   *  changeset, or a file path that isn't part of it. */
  not_a_changeset_file: "not_a_changeset_file",
  /** #171 — the store can't persist changeset review state (a read-only /
   *  non-FileStore implementation lacks setChangesetFileReview). */
  unsupported: "unsupported",
  /** Durable review-post state needs inspection; do not retry an external POST. */
  review_post_conflict: "review_post_conflict",
  /** A standalone review request ID is already bound to different input. */
  standalone_operation_conflict: "standalone_operation_conflict",
  /** The standalone page feedback wait was cancelled with Ctrl-C. */
  standalone_page_wait_interrupted: "standalone_page_wait_interrupted",
  /** The standalone proposal matched a previously rejected approach. */
  rejected_approach_blocked: "rejected_approach_blocked",
  /** #680 slice 4 — "Rule this out" on a page spot: the anchored text can't
   *  become a stance the gate would enforce sensibly (`reason`: no_text,
   *  too_short, too_generic, or not_on_page — not within one block of it). */
  rule_out_not_gateable: "rule_out_not_gateable",
  /** #680 slice 4 — "Rule this out" on a page version that is no longer under
   *  review (superseded, retracted, rejected or dismissed). */
  rule_out_page_closed: "rule_out_page_closed",
  /** #406/#408 — a cross-process file lock (preferences.json, the philosophy
   *  ledger, a session flush) stayed held past its bounded wait by a LIVE (or
   *  unverifiable) owner. Nothing was committed; retry, or inspect with
   *  `deeppairing doctor` (dead-owner locks are recovered automatically). */
  lock_busy: "lock_busy",
  /** #470 — stance exceptions ("Allow this proposal once"). No block with that
   *  id is held by this daemon (unknown, or from an earlier daemon instance). */
  stance_exception_block_not_found: "stance_exception_block_not_found",
  /** #470 — the block can't be allowed: a team rule, a demo session, a retired
   *  stance, an ended session, or no eligible snapshot. */
  stance_exception_not_eligible: "stance_exception_not_eligible",
  /** #470 — a grant needs a typed reason of 3–280 characters. */
  stance_exception_reason_required: "stance_exception_reason_required",
  /** #470 — a grant must come from the human-facing route, never from a
   *  registered agent wrapper. */
  stance_exception_interactive_required: "stance_exception_interactive_required",
  /** #470 — the claim did not admit this call (used, revoked, ended, expired,
   *  wrong registration, or a stance retired since). */
  stance_exception_claim_refused: "stance_exception_claim_refused",
  /** #470 — something the allowed proposal depended on changed after the grant. */
  stance_exception_dependencies_changed: "stance_exception_dependencies_changed",
  /** #470 — an operation stamp's follow-up targets disagree with the lineage
   *  recorded on the child; a replay refuses rather than act on them. */
  stance_exception_operation_inconsistent: "stance_exception_operation_inconsistent",
} as const;

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];

/**
 * Subset of ERROR_CODES that's documented in docs/troubleshooting.md. The
 * regression test asserts every key here has a matching `## <code>` H2
 * in the doc AND every H2 in the doc that looks like a code appears
 * here. Codes not in this set are internal — they may be returned over
 * the wire but a typical user shouldn't have to debug them directly.
 */
export const USER_FACING_ERROR_CODES: readonly ErrorCode[] = [
  ERROR_CODES.daemon_auth_required,
  ERROR_CODES.project_hash_mismatch,
  ERROR_CODES.session_not_registered,
  ERROR_CODES.session_review_conflict,
  ERROR_CODES.review_post_conflict,
  ERROR_CODES.lock_busy,
];

/**
 * IV10 — MCP tool-level error codes. Distinct from the HTTP wire codes
 * above (which the daemon emits in JSON bodies). These get attached to
 * tool results via `_meta.code` so future MCP clients can branch on
 * retryability without string-matching the prose in content[0].text.
 *
 * `retryable: true` = the agent can fix the call and try again (bad
 * args, missing required field, transient state). `retryable: false` =
 * the call will fail the same way on retry (rejected concept, the
 * user has explicitly refused this kind of proposal, missing
 * dependency like `gh` CLI).
 */
export const TOOL_ERROR_CODES = {
  /** Zod validation failed on tool input — agent should fix the shape and retry. */
  INPUT_VALIDATION_FAILED: "INPUT_VALIDATION_FAILED",
  /** #183 — the agent replayed a validation-error EXAMPLE payload verbatim as
   *  real content (the "Which cache layer?" field bug: a confused agent echoed
   *  the minimal example embedded in an INPUT_VALIDATION_FAILED message back as
   *  a real present_options call, twice, minting junk draft decisions). This is
   *  NOT a schema failure — the shape is valid; the CONTENT is the teaching
   *  sample. Agent should replace every value with real content and retry. */
  EXAMPLE_ECHO_REJECTED: "EXAMPLE_ECHO_REJECTED",
  /** #184 — the ROOT cause that preceded the echo: a tool call truncated in
   *  transit. `context`/`summary` streams before the required array
   *  (`options`/`findings`), the model's turn was cut off mid-call, so the
   *  args arrived with the earlier field present but the required array
   *  absent. A generic Zod "expected array, received undefined" mis-taught the
   *  agent (it invented a "1KB cap" AND echoed the embedded example). This code
   *  names the real failure so the agent retries with a shorter/split call
   *  instead of resubmitting an example. */
  TOOL_CALL_TRUNCATED: "TOOL_CALL_TRUNCATED",
  /** Preflight matched a stance the user has rejected — agent must revise approach, not retry. */
  REJECTED_APPROACH_BLOCKED: "REJECTED_APPROACH_BLOCKED",
  /** H1-6 — the artifact payload exceeded the daemon's body cap (413). Agent
   *  should trim/split the input and retry. */
  PAYLOAD_TOO_LARGE: "PAYLOAD_TOO_LARGE",
  /** H1-6 — a tool handler threw (e.g. daemon down/restarting). Usually
   *  transient; the agent can re-check state and retry. Distinct from a clean
   *  validation refusal — this is an unexpected error mapped to a clean
   *  isError result instead of a raw JSON-RPC protocol error. */
  TOOL_EXECUTION_FAILED: "TOOL_EXECUTION_FAILED",
} as const;

export type ToolErrorCode = (typeof TOOL_ERROR_CODES)[keyof typeof TOOL_ERROR_CODES];

/** Retryability hint per tool error code. Used by `_meta.retryable`.
 *
 * #147 — TOOL_EXECUTION_FAILED's entry here is only the TRANSIENT-case
 * default: formatHandlerError (validate-tool-input.ts) computes the actual
 * `_meta.retryable` per error — daemon-tagged 5xx/408/429 and network-level
 * failures are retryable; other 4xx and untagged deterministic throws
 * (TypeError et al.) are NOT, so the agent doesn't loop-retry a bug. */
export const TOOL_ERROR_RETRYABLE: Record<ToolErrorCode, boolean> = {
  [TOOL_ERROR_CODES.INPUT_VALIDATION_FAILED]: true,
  // #183 — retryable: the agent can fix the call by substituting real content
  // for the echoed example, so its retry reflex should fire (same grain as
  // INPUT_VALIDATION_FAILED).
  [TOOL_ERROR_CODES.EXAMPLE_ECHO_REJECTED]: true,
  // #184 — retryable: a truncated call can succeed on a shorter/split retry.
  [TOOL_ERROR_CODES.TOOL_CALL_TRUNCATED]: true,
  [TOOL_ERROR_CODES.REJECTED_APPROACH_BLOCKED]: false,
  [TOOL_ERROR_CODES.PAYLOAD_TOO_LARGE]: true,
  [TOOL_ERROR_CODES.TOOL_EXECUTION_FAILED]: true,
};
