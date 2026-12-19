import { create } from "zustand";
import { isDemoSessionId } from "@deeppairing/shared";
import type { Artifact, Comment, HtmlAnchor, ArtifactStatus, CommentSuggestion, Request, RequestIntent, RequestScope, RequestSource } from "@deeppairing/shared";
import { apiBase, sessionHeaders, safeFetch, ApiError, isForeignSession } from "../lib/api";
import { useReplayStore } from "./replay";
import { orderedPendingArtifacts } from "../lib/attention";
import { isDraftAwaitingReview } from "../lib/pending";
import { sessionVisits } from "../lib/session-visits";

// Monotonic counter for provisional (optimistic) comment ids until the server
// assigns a real one. Module-scoped so ids stay unique across submits.
let localCommentSeq = 0;

/**
 * #393 review (Sol finding 2) — store-boundary generation.
 *
 * `reset()` means "everything this store held is discarded": a real
 * `switchSession` publishes the new session id and then resets, and a
 * hydration installs a whole authoritative snapshot the same way. An
 * optimistic mutation that was in the air across that boundary belongs to the
 * contents that were thrown away — reconciling it afterwards paints an OLD
 * session's record into the NEW session's list (the executed control: submit
 * in s1, switch to s2, resolve → `req_old_session` appeared in s2's requests).
 *
 * Bumped on every `reset()`; captured before the fetch and compared after, so
 * the completion path can tell "the store I started against is still the store
 * I'm finishing into" without importing the connection store (which lazily
 * imports THIS module — the cycle the codebase deliberately avoids).
 */
let storeGeneration = 0;
/** #457 D6 — read-only view of the generation for App-level syncers that
 *  outlive a reset (MultiAgentSync): a bump means everything merged into the
 *  store was discarded and must be fetched again. */
export function artifactStoreGeneration(): number {
  return storeGeneration;
}

/**
 * #458 review — artifacts merged as a sibling session's HISTORY (MultiAgentSync's
 * first backfill of a session, or its re-merge after a reset). They are not
 * live arrivals: the arrival region must not glow or announce them, and the
 * Next-up bar must not announce `next` moving onto one. A sibling's genuinely
 * NEW artifact (a later re-poll) is not marked and counts as an arrival.
 * Module state, not store state (no Set in Zustand); cleared on reset().
 */
const backfilledIds = new Set<string>();
export function markBackfilled(ids: string[]): void {
  for (const id of ids) backfilledIds.add(id);
}
export function isBackfilled(id: string): boolean {
  return backfilledIds.has(id);
}
// #623 — read-only window view of the backfill set, the same pattern as
// `__dpConnectionStore`. It ships in production builds too (test-consumed, not
// test-gated): `has` only reads the private Set, so replacing or calling it
// can't change backfill, matching or status. The e2e walkthroughs wait on it: MultiAgentSync marks
// a session's first load in its own async poll, after hydration, so a journey
// that starts before it lands races the #458 "history is not news" gate.
if (typeof window !== "undefined") {
  (window as unknown as { __dpBackfill?: { has(id: string): boolean } }).__dpBackfill = { has: isBackfilled };
}
/** #407 — the tab's session binding RIGHT NOW. Captured at a call's start so a
 *  request whose routing falls back to the tab (no owner) still goes to the
 *  session it was started in, even if an await inside lets a switch land. */
const tabSessionAtCall = (): string | undefined =>
  (typeof window !== "undefined" && (window as any).__dpConnectionStore?.getState?.().sessionId) || undefined;

/**
 * #422 — who may still ROLL BACK an optimistic write. Every optimistic action
 * used to snapshot the prior value and restore it unconditionally on failure,
 * so an OLDER request failing after a NEWER one succeeded (or after an
 * authoritative WS update) reverted the newer value in the UI while the server
 * kept it — e.g. a file flagged "needs changes" silently lost its flag.
 *
 * Each optimistic write now claims its slot (`art:<id>:status`,
 * `art:<id>:file:<path>`, `dec:<id>:resolved`, `cmt:<id>:suggestion`, …) with a
 * fresh token right AFTER writing. A newer local write claims over it; an
 * authoritative write (the WS/hydration paths: addArtifact, updateArtifact,
 * replaceArtifact, updateComment, recordResolvedDecision) and reset() drop the
 * claims it supersedes. A failing request restores only while it still holds
 * its token — so it can only undo state it still owns. The error toast is
 * independent of this (a failure stays visible), except after a real session
 * SWITCH, where it belongs to a session this tab has left (#415/#420 rule:
 * session identity, not the store generation).
 */
// #424 review — a slot holds a CHAIN, not one owner. Every write snapshotted
// the on-screen value as its "prior", and for a second click that is the first
// click's OPTIMISTIC value: A ("looks right") then B ("needs changes"), both
// failing, ended at A's value, which the server never stored. The chain keeps
// the last SERVER-CONFIRMED value (`base`) and every still-pending write's own
// value, in order, so any settle order lands on the truth:
//   - the newest write succeeds  → its value is confirmed; the chain ends
//     (older writes still in flight can no longer touch the slot);
//   - an older write succeeds    → it becomes the new base;
//   - the newest write fails     → show the next-newest pending write, or the
//     base if none is left;
//   - an older write fails       → nothing on screen changes.
interface RollbackChain { latest: symbol; base: unknown; pending: Map<symbol, unknown> }
let rollbackChains: Record<string, RollbackChain> = {};
/** Claim `key` for a write of `written` over an on-screen `prior`. */
function claimRollback(key: string, prior: unknown, written: unknown): symbol {
  const token = Symbol(key);
  const chain = rollbackChains[key];
  if (chain) { chain.latest = token; chain.pending.set(token, written); }
  else rollbackChains[key] = { latest: token, base: prior, pending: new Map([[token, written]]) };
  return token;
}
/** A write succeeded. Returns true if it was the newest (its value is on screen).
 *  `confirmed` overrides the written value (e.g. the server's own record). */
function confirmRollback(key: string, token: symbol, confirmed?: { value: unknown }): boolean {
  const chain = rollbackChains[key];
  if (!chain || !chain.pending.has(token)) return false;
  const value = confirmed ? confirmed.value : chain.pending.get(token);
  chain.pending.delete(token);
  if (chain.latest === token) { delete rollbackChains[key]; return true; }
  chain.base = value;
  return false;
}
/** A write failed. Returns what the slot should now show, or null to leave it. */
function failRollback(key: string, token: symbol): { to: unknown } | null {
  const chain = rollbackChains[key];
  if (!chain || !chain.pending.has(token)) return null;
  chain.pending.delete(token);
  if (chain.latest !== token) return null;
  const rest = [...chain.pending.keys()];
  if (rest.length === 0) { delete rollbackChains[key]; return { to: chain.base }; }
  chain.latest = rest[rest.length - 1]!;
  return { to: chain.pending.get(chain.latest) };
}
function supersedeRollbacks(prefix: string): void {
  for (const k of Object.keys(rollbackChains)) if (k.startsWith(prefix)) delete rollbackChains[k];
}
/** #424 review — a failed hydration restores the previous frame wholesale
 *  (connection.ts); its optimistic values need their chains back too. */
export function snapshotRollbacks(): Record<string, RollbackChain> {
  return { ...rollbackChains };
}
export function restoreRollbacks(saved: Record<string, RollbackChain>): void {
  rollbackChains = { ...saved };
}
/** Upsert a comment into its bucket: replace in place if present, else append
 *  (a comment_updated for an unseen comment shouldn't be dropped). */
function upsertComment(comments: Record<string, Comment[]>, comment: Comment): { comments: Record<string, Comment[]> } {
  const key = comment.target.artifactId;
  const existing = comments[key] ?? [];
  const idx = existing.findIndex((c) => c.id === comment.id);
  const next = idx >= 0
    ? existing.map((c) => (c.id === comment.id ? { ...c, ...comment } : c))
    : [...existing, comment];
  return { comments: { ...comments, [key]: next } };
}

/** True when the tab is no longer on the session a request started in. */
const switchedAwayFrom = (sessionAtCall: string | undefined): boolean => tabSessionAtCall() !== sessionAtCall;

/**
 * U3 — surface a mutation failure as a toast. Pulled out of every catch
 * block so the message wording stays consistent and the import isn't
 * top-of-file (toast store is lazy-loaded to avoid Zustand circular-import
 * pain — same pattern as connection.ts).
 */
/**
 * F12 — the store is the ONE choke point every mutating surface funnels
 * through (footer buttons, decision select, composers, rename, palette).
 * Replay loads a HISTORICAL session's artifacts into this store, and F6
 * owner-routing means writes would land in that session's persisted store.
 * Refuse loudly; the footer/decision surfaces also show read-only UI.
 */
function assertNotReplay(action: string): void {
  // SYNCHRONOUS check — an await here delayed the optimistic flip a
  // microtask and broke its "already flipped before the POST" contract
  // (the U3 tests caught it). replay.ts imports nothing from this store,
  // so the static import is cycle-safe; only the toast lazy-loads.
  // THROWS rather than returning (review) — refusal-by-return ran every
  // caller's SUCCESS path: composers wiped their drafts ("clear only on
  // success"), send-back advanced to a false terminal "sent" state, and
  // approve-all toasted once per draft instead of stopping. The store's
  // error contract is toast-then-throw; callers' catch blocks already
  // preserve drafts and roll back.
  if (!useReplayStore.getState().active) return;
  void import("./toast").then(({ useToastStore }) =>
    useToastStore.getState().push({
      kind: "error",
      title: `${action} is disabled during replay`,
      body: "Exit replay (Esc) to make changes.",
    }),
  );
  throw new Error(`${action} is disabled during replay`);
}

/**
 * Bug A — refuse a mutation whose owning session is served by a DIFFERENT
 * daemon than the one this tab is bound to (a stale tab after a port rebind, or
 * a foreign-project artifact that slipped into the store). F6 routes the owning
 * session via the X-Session-Id HEADER only — not the URL/port or creds — so the
 * POST would hit the CURRENT daemon, which has no such session (AA4 getStore →
 * null) → 409 no_active_session / 404, the optimistic patch rolls back, and the
 * approval is SILENTLY LOST while the UI briefly showed it landing.
 *
 * We detect the foreign owner up front and surface an HONEST affordance instead
 * of firing the doomed POST. Consistent with assertNotReplay: toast-then-throw,
 * called BEFORE any optimistic flip so there's no flicker/rollback and callers'
 * catch blocks preserve their drafts. NOT a security regression — we never hold
 * or send the foreign daemon's token; we just decline to act here.
 *
 * The action mirrors the BB10 "reload to re-bind" precedent: when the owning
 * daemon moved ports, a reload re-binds; when it's a genuinely other project,
 * the user switches to it. Transparent cross-daemon routing (a per-session
 * {host,hash,token} resolver) is deliberately DEFERRED — it would mean a tab
 * holding multiple daemons' bearer tokens, a security regression.
 *
 * AUTHORITATIVE confirm (review SHOULD-FIX): the cheap `isForeignSession`
 * check can't tell a genuinely-foreign session from a same-daemon session that
 * just LAGS the 10s `activeSessions` poll — in a global/aggregator tab
 * (sessionId === null) a valid same-daemon session's first artifact arrives via
 * the WS `artifact_created` broadcast immediately, while activeSessions only
 * refreshes every 10s. So on the SUSPECTED-foreign path only (the error path —
 * the common same-daemon path short-circuits below with zero extra cost) do ONE
 * awaited fresh `refreshSessions()` and re-check. Block only if the owner is
 * STILL absent afterwards. If the fresh fetch fails (network), PROCEED — never
 * false-block on a transient blip; the POST 409s only in the rare
 * genuine-foreign + refresh-failure case, no worse than pre-guard.
 */
/** Bug A (review NIT) — cap the confirming refresh so a hung daemon fails open
 *  fast instead of stalling the mutation on the suspected-foreign path. */
const FOREIGN_REFRESH_TIMEOUT_MS = 4000;
type ConnStoreLike = { refreshSessions?: () => Promise<boolean> | void };
function getConnStore(): ConnStoreLike | undefined {
  if (typeof window === "undefined") return undefined;
  try {
    return (window as unknown as { __dpConnectionStore?: { getState?: () => ConnStoreLike } })
      .__dpConnectionStore?.getState?.();
  } catch {
    return undefined;
  }
}

async function guardForeignOwner(action: string, owner: string | undefined): Promise<void> {
  // Common same-daemon path (owner === the tab's session OR owner already in
  // activeSessions): short-circuit with NO extra fetch.
  if (!isForeignSession(owner)) return;
  // Suspected foreign — could just be a poll-lagging same-daemon session in a
  // global tab. Confirm with a fresh, AWAITED sessions fetch before blocking.
  try {
    const conn = getConnStore();
    if (conn?.refreshSessions) {
      // Bound the confirming refresh with a timeout so a HUNG daemon can't
      // stall the user's mutation until the browser's default fetch timeout.
      // On timeout we resolve `false` (fail-open) — identical to the
      // fetch-failed / threw paths below: proceed rather than block on a hang.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const ok = await Promise.race([
        Promise.resolve(conn.refreshSessions()),
        new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), FOREIGN_REFRESH_TIMEOUT_MS);
        }),
      ]);
      if (timer) clearTimeout(timer);
      // Fetch failed / timed out → staleness isn't authoritative → don't
      // false-block. (undefined from a void refresh still re-checks below.)
      if (ok === false) return;
    }
  } catch {
    // Refresh threw (network) → proceed rather than false-block.
    return;
  }
  // Re-check against the freshly-updated activeSessions. If the owner is now
  // present, it was just poll-lag — proceed with the mutation.
  if (!isForeignSession(owner)) return;
  // Still absent after an authoritative refresh → GENUINELY foreign.
  void import("./toast").then(({ useToastStore }) =>
    useToastStore.getState().push({
      kind: "error",
      title: "This artifact lives in another project",
      body: "It belongs to a different project's daemon — your change was NOT saved here. Switch to that project (or reload if its daemon moved ports) to act on it.",
      ttl: 0,
      action: {
        label: "Reload",
        onClick: () => {
          if (typeof window !== "undefined") window.location.reload();
        },
      },
    }),
  );
  throw new Error(`${action} blocked: artifact is owned by a session this daemon doesn't serve`);
}

async function toastApiError(action: string, err: unknown): Promise<void> {
  const { useToastStore } = await import("./toast");
  const apiErr = err instanceof ApiError ? err : null;
  // BB10 — project_hash_mismatch is the AA4 stale-tab guard firing.
  // The user's tab is pinned to daemon-A's hash but the live daemon is
  // daemon-B (after an idle-shutdown / port re-bind). The fix is always
  // a reload to refetch the new hash. Pre-BB10 this came through as a
  // generic "request failed" toast and the user had no idea what to do.
  if (apiErr?.code === "project_hash_mismatch") {
    // #430 PR 2 review — the Next-up bar's STALE DAEMON prefix reads this flag
    // (cleared on the next successful connect). Lazy import: the connection
    // store imports this module.
    void import("./connection").then(({ useConnectionStore }) => useConnectionStore.setState({ staleDaemon: true }));
    // #430 PR 5 — the one shared stale-daemon toast (wording + dedup with the
    // WS path live in lib/daemon-restart).
    const { pushStaleDaemonToast } = await import("../lib/daemon-restart");
    pushStaleDaemonToast();
    return;
  }
  // #182 — a 401/403 auth failure can mean the daemon restarted UNDER this tab:
  // the bearer token minted at page load is stale against the NEW process, so a
  // write 401s even though the WS reconnect made reads look healthy. Confirm the
  // restart with an authoritative /api/daemon-info identity check before blaming
  // the user — a GENUINE permissions error (same daemon identity, or no known
  // baseline) falls through to keep its own message. Runs AFTER the
  // project_hash_mismatch branch above, so the cross-project case never reaches
  // here. Shares the connected-path dedup so the reload toast fires once.
  if (apiErr && (apiErr.status === 401 || apiErr.status === 403)) {
    const { confirmDaemonRestart, pushDaemonRestartToast } = await import("../lib/daemon-restart");
    const liveStartedAt = await confirmDaemonRestart();
    if (liveStartedAt) {
      pushDaemonRestartToast(liveStartedAt);
      return;
    }
  }
  useToastStore.getState().push({
    kind: "error",
    title: `${action} failed`,
    body: apiErr?.message ?? (err instanceof Error ? err.message : "Unknown error"),
    ttl: 7000,
  });
}

/**
 * Optimistically patch ONE field on the matched artifact(s), run `request`,
 * and on failure roll back SURGICALLY — restoring just that field on the
 * matched artifacts against the *current* state, never a stale whole-array
 * snapshot. That invariant matters: a flaky daemon (the failure path) is
 * exactly when WS broadcasts and retries overlap, and a whole-array restore
 * would erase an artifact_created / field update that landed mid-request.
 *
 * Shared by updateArtifactStatus / resolveDecision / renameArtifact so the
 * rollback invariant lives in one tested place instead of three copies. The
 * comment-collection mutations (submitComment's add+reconcile,
 * markQuestionResolved's stamp) have a different shape and stay bespoke.
 *
 * Re-throws after toasting so callers (e.g. ArtifactStatusActions) can re-enable
 * their UI in a finally.
 */
/** #460 — the status a `verdict_already_final` refusal says the artifact is
 *  really at, or null for any other error. */
function staleVerdictStatus(err: unknown): ArtifactStatus | null {
  // #492 — a decision_closed refusal carries the closed status the same way:
  // the stale card flips to it (and renders its closed state) instead of
  // rolling back to an actionable draft.
  if (!(err instanceof ApiError) || (err.code !== "verdict_already_final" && err.code !== "decision_closed")) return null;
  const s = err.details?.currentStatus;
  return typeof s === "string" ? (s as ArtifactStatus) : null;
}

/** #460 — ask MultiAgentSync to re-fetch one session now (an event, so this
 *  store needn't import the component). */
export const REFRESH_SESSION_EVENT = "dp:refresh-session";
function requestSessionRefresh(sessionId: string): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(REFRESH_SESSION_EVENT, { detail: { sessionId } }));
  }
}

async function optimisticArtifactPatch<K extends keyof Artifact>(
  match: (a: Artifact) => boolean,
  field: K,
  value: Artifact[K],
  request: () => Promise<unknown>,
  errorLabel: string,
  // #686 P2d — refusal codes the caller shows in place; no error toast for them.
  inlineCodes: readonly string[] = [],
): Promise<void> {
  const sessionAtCall = tabSessionAtCall();
  const prior = new Map(
    useArtifactStore.getState().artifacts.filter(match).map((a) => [a.id, a[field]] as const),
  );
  useArtifactStore.setState((state) => ({
    artifacts: state.artifacts.map((a) => (match(a) ? ({ ...a, [field]: value } as Artifact) : a)),
  }));
  // #422 — claim each slot we just wrote; a failure moves only slots it still shows.
  const slotOf = (id: string) => `art:${id}:${String(field)}`;
  const claims = new Map([...prior.keys()].map((id) => [id, claimRollback(slotOf(id), prior.get(id), value)] as const));
  try {
    await request();
    for (const [id, t] of claims) confirmRollback(slotOf(id), t);
  } catch (err) {
    const restore = new Map<string, unknown>();
    for (const [id, t] of claims) {
      const r = failRollback(slotOf(id), t);
      if (r) restore.set(id, r.to);
    }
    // #460 — a stale card (a sibling's artifact resolved elsewhere): the daemon
    // refused with the CURRENT status. Show that truth, not the stale draft the
    // rollback would restore, and re-fetch the owning session (its own
    // re-broadcast is session-scoped and never reaches a sibling tab).
    const current = staleVerdictStatus(err);
    if (field === "status" && current) {
      for (const id of prior.keys()) restore.set(id, current);
      const owners = new Set(
        useArtifactStore.getState().artifacts.filter((a) => prior.has(a.id)).map((a) => a.sessionId).filter(Boolean),
      );
      for (const sessionId of owners) requestSessionRefresh(sessionId);
    }
    if (restore.size > 0) {
      useArtifactStore.setState((state) => ({
        artifacts: state.artifacts.map((a) =>
          restore.has(a.id) ? ({ ...a, [field]: restore.get(a.id) } as Artifact) : a,
        ),
      }));
    }
    // #521 — a refused AUTO approval is not an error: the caller (the countdown
    // tick) says so calmly itself, so no second error toast here.
    const autoRefused = err instanceof ApiError &&
      (err.code === "auto_approve_not_permitted" || (err.code !== null && inlineCodes.includes(err.code)));
    if (!autoRefused && !switchedAwayFrom(sessionAtCall)) await toastApiError(errorLabel, err);
    throw err;
  }
}

/**
 * Bug3 — the human's recorded choice on a decision, held LIVE in the store so a
 * resolved decision shows its chosen option after a cold (non-replay) reload.
 * Seeded from `data.state.decisions` on hydrate, updated on optimistic resolve
 * and on the cross-tab `decision_resolved` broadcast.
 */
export interface ResolvedDecisionInfo {
  optionId: string;
  reasoning?: string;
  resolvedAt?: string;
}

export interface ArtifactState {
  artifacts: Artifact[];
  comments: Record<string, Comment[]>;
  selectedArtifactId: string | null;
  /** Transient view keyed by actual project/bound session, never agent labels. */
  agentFilter: string;
  installingSnapshot: boolean;
  pendingOpen: { id: string; epoch: number; binding: string; replay: boolean; cursor: string } | null;
  fulfillPendingOpen: () => void;
  reconcileAgentScope: () => void;
  exactNavigationId: string | null;
  navigationEpoch: number;
  bindingUnknown: boolean;
  filterBinding: { sessionId: string | null; projectRoot: string | null } | null;
  bindAgentFilter: (sessionId: string | null, projectRoot: string | null) => void;
  chooseAgentFilter: (owner: string) => void;
  openArtifact: (id: string | null) => void;
  openArtifactExact: (id: string) => void;
  unreadIds: string[];
  /** C2 — decision ids the AGENT has consumed (check_feedback ack). Drives the
   *  "✓ Claude picked this up" receipt on resolved DecisionCards. Record, not
   *  Set, per the no-Map/Set store convention. */
  acknowledgedDecisions: Record<string, true>;
  markDecisionsAcknowledged: (decisionIds: string[]) => void;
  /** Bug3 — resolved decisions keyed by decisionId. Record, not Map, per the
   *  no-Map/Set store convention. Cleared in reset(). */
  resolvedDecisions: Record<string, ResolvedDecisionInfo>;
  recordResolvedDecision: (decisionId: string, info: ResolvedDecisionInfo) => void;
  /** #569 proposal 1 — true while the store holds the client-side "try the
   *  demo session" fixture (SessionBrowser.loadDemo), whose artifacts carry
   *  no `demo_` session id. Labelling only: nothing gates, counts or routes
   *  on it. It applies ONLY to `sampleSessionIds` (the fixture's own session
   *  ids), and clears on reset(), on any artifact from another session, and
   *  when a real session becomes active (stores/connection.ts). */
  sampleContent: boolean;
  sampleSessionIds: string[];
  setSampleContent: (on: boolean, sessionIds?: string[]) => void;

  addArtifact: (artifact: Artifact, options?: { historical?: boolean }) => void;
  updateArtifact: (id: string, status: ArtifactStatus, version?: number) => void;
  /** D10 — replace an artifact wholesale (content patches, e.g. plan progress). No-op if unknown. */
  replaceArtifact: (artifact: Artifact) => void;
  /** #424 review — the `artifact_renamed` broadcast: authoritative title. */
  applyArtifactRename: (id: string, title: string, updatedAt?: string) => void;
  addComment: (comment: Comment) => void;
  /** Upsert an existing comment by id (e.g. from a comment_updated WS event). */
  updateComment: (comment: Comment) => void;
  selectArtifact: (id: string | null) => void;
  /** #572 slice A — open EXACTLY this artifact id, without the live-successor
   *  walk selectArtifact applies: a brief pin opens the version it pins, even
   *  when that version was superseded. No-op for an id not in the store. */
  selectArtifactExact: (id: string) => void;
  /** Restore a valid persisted choice, including a nonpending artifact. Return
   *  whether restoration succeeded so hydration never replaces that intent. */
  restoreSelection: (options?: { savedId?: string | null; pendingOnly?: boolean }) => boolean;
  /** One-shot hydration fallback: canonical Decide head, else earliest visible
   *  artifact (including the demo's rejected hero). Ordinary calls fill only a
   *  blank pane. The live snapshot installer may supply its known provisional
   *  addArtifact pick, only after restoreSelection reports no valid saved choice.
   *  No persistence: a saved cross-session choice stays intact. */
  selectDefaultOnHydration: (provisionalSelectionId?: string | null) => void;

  submitComment: (
    artifactId: string,
    content: string,
    target?: Record<string, unknown>,
    options?: {
      intent?: "comment" | "question" | "suggestion";
      parentCommentId?: string | null;
      // #172 — a first-class suggested edit posted with the comment.
      suggestion?: CommentSuggestion;
      // #866 round 5 — the server's id for this comment, straight from the
      // POST receipt. Called even when a store reset fences the reconcile
      // (the comment is durable server-side either way). Not sent.
      onPosted?: (commentId: string) => void;
    },
  ) => Promise<void>;

  /**
   * #172 — the human resolves a COUNTERED suggestion. "take_counter" accepts the
   * agent's counter; "insist" makes the human's exact version authoritative.
   * Optimistically flips the local suggestion state, then POSTs.
   */
  resolveSuggestion: (commentId: string, action: "take_counter" | "insist") => Promise<void>;

  /**
   * #176 (Option A) — report a Mermaid diagram that genuinely failed to render
   * so the agent learns via check_feedback. Fire-and-forget: NO optimistic
   * patch, NO toast on failure (a telemetry POST must never disrupt the review
   * surface). Routes to the artifact's OWNING session (F6). Sends only the ids +
   * a short error + the title — never the mermaid source (the daemon also
   * secret-scans it). MermaidDiagram dedupes per mount, so this fires once per
   * genuinely-broken diagram.
   */
  reportRenderFailure: (
    artifactId: string,
    visualId: string,
    error: string,
    title?: string,
  ) => Promise<void>;

  /**
   * G1 (#198b) — human-initiated REQUESTS (the request composer). `requests`
   * hydrates from full state + WS; `submitRequest` posts a composed request
   * (optimistic add); `applyRequestServed` flips a request to served on the WS
   * `request_served` event. A Record isn't needed — requests are session-scoped
   * and few, so a flat array (like the render-failure telemetry) is simplest.
   */
  requests: Request[];
  setRequests: (requests: Request[]) => void;
  /**
   * P2 — `origin` carries the request's PROVENANCE + SCOPE as data (the
   * one-click "Explain this file/hunk" affordances fill it; the free-text
   * composer omits it and the POST body is byte-identical to pre-P2).
   */
  submitRequest: (
    text: string,
    intent: RequestIntent,
    origin?: { source?: RequestSource; scope?: RequestScope },
  ) => Promise<Request>;
  applyRequestServed: (requestId: string, artifactId: string) => void;

  /** F6 — the session that owns an artifact (merged stores carry foreign artifacts). */
  owningSession: (artifactId: string) => string | undefined;
  /** F6 — the decision artifact carrying a decisionId (or the artifact-id fallback). */
  findDecisionArtifact: (decisionId: string) => Artifact | undefined;
  updateArtifactStatus: (
    artifactId: string,
    // "obsolete" = human dismisses a draft as overcome by new information
    // (already used by ArtifactStatusActions' Dismiss; widen the type to match).
    status: "approved" | "revised" | "rejected" | "obsolete",
    feedback?: string,
    // On reject only: the human-named pattern, persisted as the cross-project
    // ledger key (server falls back to the agent's concept / the title).
    concept?: string,
    // #521 — "auto_confidence" marks the confidence countdown's approval so
    // the server can re-check the autonomy level at commit. Omitted = human.
    reason?: "auto_confidence",
    // #686 P2d — the human confirmed approving a skeleton plan with open line
    // comments (the second step after a 409 open_line_comments).
    // `inlineRefusal`: the caller shows stale_review / open_line_comments in
    // place (ApproveRefusalNote), so the store doesn't also toast them.
    // `reviewedRevision`: the plan revision rendered when the human activated
    // approval, preserved across a preceding comment submission or owner guard.
    // #866 slice 2 — `aliases`: on reject only, the other names the human
    // typed at the reject step, saved as confirmed aliases on the stance.
    // `reasonCommentId`: on reject only, the reason comment an earlier attempt
    // of this reject already posted (the route then writes no second copy).
    opts?: { acknowledgeOpenComments?: boolean; inlineRefusal?: boolean; reviewedRevision?: string; aliases?: string[]; reasonCommentId?: string },
  ) => Promise<void>;

  resolveDecision: (
    decisionId: string,
    optionId: string,
    reasoning?: string,
  ) => Promise<void>;

  renameArtifact: (artifactId: string, title: string) => Promise<void>;

  /**
   * #171/#175 — set ONE file's DISPOSITION on a changeset (or clear it with
   * state=null). Review PROGRESS, not a decision — it patches
   * `content.reviewState` (and `content.reviewReasons` for a needs_changes
   * reason) on the artifact. Optimistic: flips the local state immediately (the
   * WS broadcast is session-scoped and may never reach a switched-into project),
   * then POSTs; rolls back the one file's entry on failure.
   */
  setChangesetFileReview: (
    artifactId: string,
    filePath: string,
    state: "reviewed" | "needs_changes" | null,
    reason?: string,
  ) => Promise<void>;

  /**
   * Mark a human's OWN unanswered question resolved. Optimistically stamps
   * humanResolvedAt locally then POSTs. VISIBILITY/waiting-signal only — does
   * NOT touch the comment's `acknowledged` field (the agent's drain queue).
   */
  markQuestionResolved: (commentId: string) => Promise<void>;

  /**
   * #714 — withdraw the human's own resolve (the inverse of
   * markQuestionResolved, which also resolves a plain page comment from the
   * review queue). Optimistically sets humanResolvedAt to null, then POSTs
   * mark-unresolved; on failure restores exactly the stamp it cleared.
   */
  reopenComment: (commentId: string) => Promise<void>;

  /**
   * #727 — move an orphaned page comment to a new spot on the page version
   * under review (POST /api/comments/:id/reanchor). NO optimistic update: the
   * server's returned comment (or the comment_updated broadcast) is applied.
   * Refusals toast and throw the ApiError, so the caller can leave pick mode:
   *  - page_version_stale: "Page is now vN; pick again";
   *  - comment_reanchor_conflict: the response's current comment is applied;
   *  - session_ended / session_closing: the review's End state.
   * `expectedReanchors` is the count the reviewer SAW when they started
   * picking (not the store's count now): a move from another tab that landed
   * mid-pick makes the daemon refuse with a conflict instead of this tab
   * silently moving the comment again.
   */
  reanchorComment: (commentId: string, artifactId: string, htmlAnchor: HtmlAnchor, expectedReanchors: number) => Promise<Comment>;

  reset: () => void;
}

// QOL — remember which artifact you were on so a reload returns you there
// instead of snapping to the first artifact. Guarded for non-browser contexts.
const SELECTION_KEY = "dp-selected-artifact";
function lsGetSelection(): string | null {
  if (typeof window === "undefined" || typeof localStorage === "undefined") return null;
  try { return localStorage.getItem(SELECTION_KEY); } catch { return null; }
}
function lsSetSelection(id: string | null): void {
  if (typeof window === "undefined" || typeof localStorage === "undefined") return;
  try {
    if (id) localStorage.setItem(SELECTION_KEY, id);
    else localStorage.removeItem(SELECTION_KEY);
  } catch { /* private mode / quota — selection persistence is best-effort */ }
}

/** Explicit live selection only; history/demo/sample never overwrite real intent. */
function persistLiveSelection(state: Pick<ArtifactState, "artifacts" | "sampleContent">, id: string | null): void {
  const owner = state.artifacts.find((a) => a.id === id)?.sessionId;
  const accepted = sessionVisits.selectionBinding();
  const proxy = tabSessionAtCall();
  // A scoped but not-yet-accepted generation cannot authorize persistence.
  // Legacy isolated store callers remain compatible when no live binding exists.
  if (accepted === null || (accepted === undefined && proxy)) return;
  const bound = accepted ?? proxy;
  if (owner && bound && owner !== bound) return; // foreground sibling Open is not a bound-session visit
  if (useReplayStore.getState().active || state.sampleContent || isDemoSessionId(owner ?? "") ||
      isDemoSessionId(bound ?? "")) return;
  lsSetSelection(id);
  sessionVisits.select(id, owner);
}

function findArtifactSuccessor(artifacts: Artifact[], source: Artifact): Artifact | undefined {
  return artifacts.find((artifact) => artifact.parentId === source.id && artifact.sessionId === source.sessionId);
}

/**
 * Follow the supersede chain from `id` to the live (non-superseded) version.
 * Many callers select an artifact by a possibly-stale id — related-artifact
 * rows, the command palette, the `dp:focus-artifact` event —
 * and landing on a superseded/retracted version shows only disabled, read-only
 * actions (a dead end). Resolving here means every caller inherits the guard
 * (addArtifact/updateArtifact already avoid/advance on the hydration + live
 * paths; this closes the explicit-select path).
 */
export function resolveToLiveId(artifacts: Artifact[], id: string): string {
  let current = artifacts.find((a) => a.id === id);
  const seen = new Set<string>();
  while (current && current.status === "superseded" && !seen.has(current.id)) {
    seen.add(current.id);
    const successor = findArtifactSuccessor(artifacts, current);
    if (!successor) break;
    current = successor;
  }
  return current?.id ?? id;
}

/**
 * Walk `parentId` from `id` back to the CHAIN ROOT (the v1 artifact) — the
 * mirror of resolveToLiveId in the opposite direction. Callers that must
 * survive a supersede auto-advance key off the root: the composer-draft key
 * (D9/H5) is per-artifact, but a supersede advances selectedArtifactId to v2's
 * NEW id, orphaning the draft flushed under v1's id. Keying by the STABLE root
 * makes v1's in-progress draft load on v2. Falls back to `id` when the artifact
 * isn't found so it degrades to per-id keying.
 */
export function rootArtifactId(artifacts: Artifact[], id: string): string {
  let current = artifacts.find((a) => a.id === id);
  const seen = new Set<string>();
  while (current?.parentId && !seen.has(current.id)) {
    seen.add(current.id);
    const parent = artifacts.find((a) => a.id === current!.parentId);
    if (!parent) break;
    current = parent;
  }
  return current?.id ?? id;
}

/**
 * The ids in `id`'s version chain, from the displayed artifact back to the
 * root (id, parent, grandparent, … root). Comments are bucketed per-version by
 * `comment.target.artifactId` (a FileStore.targetKey invariant we must not
 * disturb), so after a supersede advances to v2, comments posted on v1 live
 * under v1's id and vanish. Walking the chain lets the READ side re-collect
 * them. Returns `[id]` when the artifact is unknown.
 */
export function chainArtifactIds(artifacts: Artifact[], id: string): string[] {
  const ids: string[] = [];
  let current = artifacts.find((a) => a.id === id);
  if (!current) return [id];
  const seen = new Set<string>();
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    ids.push(current.id);
    if (!current.parentId) break;
    const parent = artifacts.find((a) => a.id === current!.parentId);
    if (!parent) break;
    current = parent;
  }
  return ids;
}

/**
 * READ-side aggregation of a version chain's comments — the shared selector
 * every renderer uses so v1's comments render on v2. We do NOT re-parent
 * comments server-side or mutate `target.artifactId` (that breaks
 * FileStore.targetKey dedupe + thread-depth invariants and the agent's
 * check_feedback drain); we only gather them for display. Sorted by createdAt
 * so the merged thread stays chronological across versions.
 */
export function collectChainComments(
  artifacts: Artifact[],
  comments: Record<string, Comment[]>,
  id: string,
): Comment[] {
  const ids = chainArtifactIds(artifacts, id);
  // Fast path: a v1 (or unknown) artifact — no ancestors, return the bucket
  // as-is so the array identity stays stable for downstream memos.
  if (ids.length <= 1) return comments[id] ?? [];
  const out: Comment[] = [];
  for (const cid of ids) {
    const list = comments[cid];
    if (list) out.push(...list);
  }
  out.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  return out;
}

/**
 * Bug2 — provenance for a chain-aggregated comment: if `comment` was posted on
 * a DIFFERENT artifact than the one currently being viewed (i.e. an earlier
 * version, surfaced via collectChainComments), return that artifact's version
 * number so the UI can tag it "from vN". Returns undefined when the comment
 * belongs to the current artifact (same-version comments are never tagged) or
 * when the source artifact is unknown. Shared by every surface that shows
 * aggregated comments (general thread + inline line chips) so the treatment
 * stays consistent.
 */
export function commentPriorVersion(
  artifacts: Artifact[],
  comment: Comment,
  currentArtifactId: string,
): number | undefined {
  const target = comment.target.artifactId;
  if (!target || target === currentArtifactId) return undefined;
  return artifacts.find((a) => a.id === target)?.version;
}

export const useArtifactStore = create<ArtifactState>((set, get) => ({
  artifacts: [],
  comments: {},
  selectedArtifactId: null,
  agentFilter: "all",
  installingSnapshot: false,
  pendingOpen: null,
  reconcileAgentScope: () => {
    const state = get();
    if (state.agentFilter === "all" || state.installingSnapshot || (state.pendingOpen?.epoch === state.navigationEpoch) || state.exactNavigationId) return;
    const visible = scopedVisibleArtifacts(state.artifacts);
    if (visible.some((a) => a.id === state.selectedArtifactId)) return;
    const target = scopedPendingArtifacts(state.artifacts)[0] ?? visible[0];
    if (target) set({ selectedArtifactId: target.id, unreadIds: state.unreadIds.filter((id) => id !== target.id) });
  },
  fulfillPendingOpen: () => {
    const state = get();
    const pending = state.pendingOpen;
    if (state.installingSnapshot || !pending || !state.artifacts.some((a) => a.id === pending.id)) return;
    const replay = useReplayStore.getState();
    if (state.selectedArtifactId !== pending.id || state.navigationEpoch !== pending.epoch || JSON.stringify(state.filterBinding) !== pending.binding ||
        replay.active !== pending.replay || replay.cursor !== pending.cursor) { set({ pendingOpen: null }); return; }
    set({ pendingOpen: null });
    get().openArtifact(pending.id);
  },
  exactNavigationId: null,
  navigationEpoch: 0,
  bindingUnknown: false,
  filterBinding: null,
  bindAgentFilter: (sessionId, projectRoot) => set((state) => {
    const previous = state.filterBinding;
    if (sessionId === null && previous?.sessionId && (!projectRoot || !previous.projectRoot || previous.projectRoot === projectRoot)) return state.bindingUnknown ? state : { bindingUnknown: true, navigationEpoch: state.navigationEpoch + 1 };
    if (!state.bindingUnknown && previous?.sessionId === sessionId && (projectRoot === previous.projectRoot || !projectRoot)) return state;
    const switched = previous && (previous.sessionId !== sessionId ||
      (!!previous.projectRoot && !!projectRoot && previous.projectRoot !== projectRoot));
    return {
      bindingUnknown: false,
      filterBinding: { sessionId, projectRoot: projectRoot ?? (previous?.sessionId === sessionId ? previous.projectRoot : null) },
      ...(switched ? { agentFilter: "all", exactNavigationId: null, navigationEpoch: state.navigationEpoch + 1 } : {}),
    };
  }),
  chooseAgentFilter: (owner) => set((state) => {
    const visible = scopedVisibleArtifacts(state.artifacts, owner);
    const current = visible.find((a) => a.id === state.selectedArtifactId);
    const target = current ?? scopedPendingArtifacts(state.artifacts, owner)[0] ?? visible[0];
    const id = target?.id ?? null;
    // Empty transient scopes clear the pane without erasing bound visit intent.
    if (id !== null) persistLiveSelection(state, id);
    return { agentFilter: owner, pendingOpen: null, exactNavigationId: null, navigationEpoch: state.navigationEpoch + 1,
      selectedArtifactId: id, unreadIds: state.unreadIds.filter((uid) => uid !== id) };
  }),
  openArtifact: (id) => set((state) => {
    const replay = useReplayStore.getState();
    const resolved = id && !replay.active ? resolveToLiveId(state.artifacts, id) : id;
    const target = state.artifacts.find((a) => a.id === resolved);
    if (id && !target) return { selectedArtifactId: id, exactNavigationId: null, navigationEpoch: state.navigationEpoch + 1,
      pendingOpen: { id, epoch: state.navigationEpoch + 1, binding: JSON.stringify(state.filterBinding), replay: replay.active, cursor: replay.cursor } };
    if (target && replay.active && replay.cursor && target.createdAt > replay.cursor) return {};
    persistLiveSelection(state, resolved);
    return { pendingOpen: null, agentFilter: state.agentFilter === "all" ? "all" : target?.sessionId ?? state.agentFilter,
      navigationEpoch: state.navigationEpoch + 1, exactNavigationId: replay.active ? resolved : null, selectedArtifactId: resolved,
      unreadIds: state.unreadIds.filter((uid) => uid !== resolved) };
  }),
  openArtifactExact: (id) => set((state) => {
    const target = state.artifacts.find((a) => a.id === id);
    const replay = useReplayStore.getState();
    if (!target || (replay.active && replay.cursor && target.createdAt > replay.cursor)) return {};
    persistLiveSelection(state, id);
    return { agentFilter: state.agentFilter === "all" ? "all" : target.sessionId,
      navigationEpoch: state.navigationEpoch + 1, exactNavigationId: id, selectedArtifactId: id,
      unreadIds: state.unreadIds.filter((uid) => uid !== id) };
  }),
  unreadIds: [],
  acknowledgedDecisions: {},
  resolvedDecisions: {},
  requests: [],
  sampleContent: false,
  sampleSessionIds: [],
  setSampleContent: (on, sessionIds = []) => set({ sampleContent: on, sampleSessionIds: on ? sessionIds : [] }),

  // U0.1 — upsert by id. Field bug: a single comment posted to an artifact
  // visibly increased its count over time while the user just sat on the
  // page. Root cause: addArtifact / addComment blindly appended to the
  // store on every WS event, so any broadcast loop, replay scrub, or
  // reconnect-driven re-hydration multiplied the local count even though
  // the daemon's store had exactly one record. Idempotent upserts collapse
  // any redelivery (planned or accidental) into a single visible record.
  addArtifact: (artifact, options) =>
    set((state) => {
      supersedeRollbacks(`art:${artifact.id}:`); // #422 — authoritative
      // #569 review — real work arriving ends the sample: its label must
      // never ride onto an artifact from another session.
      const sampleClear = state.sampleContent && !state.sampleSessionIds.includes(artifact.sessionId)
        ? { sampleContent: false, sampleSessionIds: [] as string[] }
        : {};
      const idx = state.artifacts.findIndex((a) => a.id === artifact.id);
      if (idx >= 0) {
        const next = state.artifacts.slice();
        next[idx] = { ...state.artifacts[idx], ...artifact };
        return { artifacts: next, ...sampleClear };
      }
      return {
        ...sampleClear,
        artifacts: [...state.artifacts, artifact],
        // Don't default-select a superseded version — its successor (the
        // revision that replaced it) is what the human should land on, where
        // the "what changed" diff lives. Without this, hydrating a session
        // whose first artifact was later revised opens the dead v1.
        selectedArtifactId:
          state.selectedArtifactId ?? (artifact.status === "superseded" ? null : artifact.id),
        unreadIds: !options?.historical && state.selectedArtifactId && state.selectedArtifactId !== artifact.id
          ? [...state.unreadIds, artifact.id]
          : state.unreadIds,
      };
    }),

  updateArtifact: (id, status, version) =>
    set((state) => {
      supersedeRollbacks(`art:${id}:status`); // #422 — authoritative
      const artifacts = state.artifacts.map((a) =>
        a.id === id ? { ...a, status, ...(version != null ? { version } : {}) } : a,
      );
      // When the artifact you're viewing gets superseded mid-session, follow
      // to the revision that replaced it (parentId === id) so you land on the
      // new version + its "what changed" diff, not a dimmed dead one.
      let selectedArtifactId = state.selectedArtifactId;
      let unreadIds = state.unreadIds;
      // An explicit historical citation stays pinned until the reader navigates.
      if (status === "superseded" && selectedArtifactId === id && state.exactNavigationId !== id) {
        const source = artifacts.find((a) => a.id === id);
        const successor = source && findArtifactSuccessor(artifacts, source);
        if (successor) {
          selectedArtifactId = successor.id;
          unreadIds = unreadIds.filter((u) => u !== successor.id);
          if (!useReplayStore.getState().active && !state.sampleContent && !isDemoSessionId(successor.sessionId)) {
            sessionVisits.select(successor.id, successor.sessionId);
          }
        }
      }
      return { artifacts, selectedArtifactId, unreadIds };
    }),

  applyArtifactRename: (id, title, updatedAt) =>
    set((state) => {
      supersedeRollbacks(`art:${id}:title`); // authoritative
      // #686 P2d — the rename bumped the server's updatedAt (a skeleton plan's
      // approve binding token); carry it so this tab's next approve isn't stale.
      return {
        artifacts: state.artifacts.map((a) =>
          a.id === id ? { ...a, title, ...(typeof updatedAt === "string" && updatedAt ? { updatedAt } : {}) } : a,
        ),
      };
    }),

  replaceArtifact: (artifact) =>
    set((state) => {
      supersedeRollbacks(`art:${artifact.id}:`); // #422 — authoritative
      const idx = state.artifacts.findIndex((a) => a.id === artifact.id);
      if (idx === -1) return state;
      const next = [...state.artifacts];
      next[idx] = artifact;
      return { artifacts: next };
    }),

  addComment: (comment) =>
    set((state) => {
      const key = comment.target.artifactId;
      const existing = state.comments[key] ?? [];
      // U0.1 dedupe: skip if a comment with this id is already in the bucket.
      if (existing.some((c) => c.id === comment.id)) return state;
      // D9 (M10) — the WS echo racing the POST response duplicated the
      // optimistic local_ provisional for a beat (author+content match, ids
      // differ). Replace the provisional in place; the POST-response swap
      // then no-ops via the id check above.
      if (!comment.id.startsWith("local_")) {
        const provisionalIdx = existing.findIndex(
          (c) =>
            c.id.startsWith("local_") &&
            c.author === comment.author &&
            c.content === comment.content,
        );
        if (provisionalIdx !== -1) {
          const next = [...existing];
          next[provisionalIdx] = comment;
          return { comments: { ...state.comments, [key]: next } };
        }
      }
      return {
        comments: { ...state.comments, [key]: [...existing, comment] },
      };
    }),

  updateComment: (comment) =>
    set((state) => {
      supersedeRollbacks(`cmt:${comment.id}:`); // #422 — authoritative
      return upsertComment(state.comments, comment);
    }),

  selectArtifact: (id) => set((state) => {
    // Resolve a stale/dead id to its live successor so no caller lands on a
    // superseded artifact whose actions are all disabled (U8).
    const resolved = id ? resolveToLiveId(state.artifacts, id) : id;
    persistLiveSelection(state, resolved);
    return {
      selectedArtifactId: resolved,
      exactNavigationId: null,
      navigationEpoch: state.navigationEpoch + 1,
      unreadIds: state.unreadIds.filter((uid) => uid !== resolved),
    };
  }),

  selectArtifactExact: (id) => set((state) => {
    if (!state.artifacts.some((a) => a.id === id)) return {};
    persistLiveSelection(state, id);
    return {
      selectedArtifactId: id,
      exactNavigationId: id,
      navigationEpoch: state.navigationEpoch + 1,
      unreadIds: state.unreadIds.filter((uid) => uid !== id),
    };
  }),

  restoreSelection: (options = {}) => {
    const state = get();
    const saved = options.savedId === undefined ? lsGetSelection() : options.savedId;
    // Preserve any valid saved choice; only stale superseded ids follow their
    // existing live-successor resolution. A missing id permits hydration fallback.
    if (saved && state.artifacts.some((a) => a.id === saved)) {
      const resolved = resolveToLiveId(state.artifacts, saved);
      if (options.pendingOnly && !state.artifacts.some((a) => a.id === resolved && isDraftAwaitingReview(a))) return false;
      set({
        selectedArtifactId: resolved,
        unreadIds: state.unreadIds.filter((uid) => uid !== resolved),
      });
      return true;
    }
    return false;
  },

  selectDefaultOnHydration: (provisionalSelectionId) => set((state) => {
    // Only the synchronous live snapshot installer may replace its known
    // implicit pick. Ordinary callers never preempt an established selection.
    if (state.selectedArtifactId !== null && state.selectedArtifactId !== provisionalSelectionId) return {};
    const candidates = state.artifacts
      .filter((a) => a.status !== "superseded")
      .sort((a, b) => (a.createdAt ?? "").localeCompare(b.createdAt ?? ""));
    if (candidates.length === 0) return {};
    // Reuse the same consequence/tier/age/id projection as keyboard and banners.
    // The visible fallback and insertion/unread bookkeeping stay unchanged.
    const target = orderedPendingArtifacts(state.artifacts)[0] ?? candidates[0];
    if (!target) return {};
    return {
      selectedArtifactId: target.id,
      unreadIds: state.unreadIds.filter((uid) => uid !== target.id),
    };
  }),

  // U3 — every mutation goes through safeFetch and toasts on failure.
  // Pre-U3 these dropped the response on the floor: a 4xx or 5xx (or a
  // network blip) was indistinguishable from success. The user clicked
  // approve, the optimistic UI showed APPROVED, but the daemon's store
  // never received the POST — the agent kept polling check_feedback
  // forever. Now every silent failure surfaces as an error toast so the
  // user can react (re-try, run doctor, restart Claude Code, etc).

  // G1 (#198b) — requests.
  setRequests: (requests) => set({ requests }),

  applyRequestServed: (requestId, artifactId) =>
    set((state) => ({
      requests: state.requests.map((r) => (r.id === requestId ? { ...r, servedByArtifactId: artifactId } : r)),
    })),

  submitRequest: async (text, intent, origin) => {
    assertNotReplay("Sending a request");
    // Optimistic: show the request immediately (it also arrives over the
    // request_added WS broadcast; reconcile swaps the provisional for the
    // server-id'd record, and addRequest-by-id dedupe collapses the echo).
    // P2 — spread source/scope only when the caller supplied them, so a plain
    // composer request's optimistic record AND its POST body stay exactly as
    // they were pre-P2 (the server treats both fields as optional too).
    const originFields = {
      ...(origin?.source ? { source: origin.source } : {}),
      ...(origin?.scope && Object.keys(origin.scope).length > 0 ? { scope: origin.scope } : {}),
    };
    const provisional: Request = {
      id: `local_req_${Date.now().toString(36)}`,
      text,
      intent,
      createdAt: new Date().toISOString(),
      ...originFields,
    };
    set((state) => ({ requests: [...state.requests, provisional] }));
    // #393 review (Sol finding 2) — the binding this completion is allowed to
    // write back into. Captured BEFORE the fetch; see `storeGeneration`.
    const generationAtSubmit = storeGeneration;
    try {
      const res = await safeFetch(`${apiBase()}/api/requests`, {
        method: "POST",
        headers: sessionHeaders(),
        body: JSON.stringify({ text, intent, ...originFields }),
      });
      let serverRequest: Request | null = null;
      try { serverRequest = (await res.json())?.request ?? null; } catch { /* keep provisional */ }
      // #393 review (Sol finding 2) — the store was reset while this was in
      // the air (a real session switch, or a snapshot hydration). The
      // provisional is already gone with everything else, and the server
      // record describes the session we LEFT, so inserting it now would be an
      // old completion landing in the new session's UI. The submission itself
      // stays durable — the POST carried the originating X-Session-Id and the
      // server kept it; the caller still gets the record back. We only refuse
      // to repaint it here. (A same-session hydration is the same call: the
      // snapshot it installed is authoritative, and the `request_added`
      // broadcast re-adds the record by id.)
      if (storeGeneration !== generationAtSubmit) {
        return serverRequest ?? provisional;
      }
      set((state) => {
        const withoutProvisional = state.requests.filter((r) => r.id !== provisional.id);
        const next =
          serverRequest && !withoutProvisional.some((r) => r.id === serverRequest!.id)
            ? [...withoutProvisional, serverRequest]
            : withoutProvisional;
        return { requests: next };
      });
      return serverRequest ?? provisional;
    } catch (err) {
      // #393 review (Sol finding 3) — the FAILURE half of the same fence. The
      // store was reset while this was in the air, so there is nothing here to
      // roll back: this provisional went with everything else. Filtering the
      // CURRENT list by its id is worse than a no-op — provisional ids are
      // `Date.now()`-derived only, so a request started in the new session in
      // the same millisecond carries the SAME id and would be deleted by this
      // rejection (Sol's executed repro). And an old session's failure must not
      // announce itself in the new session's context, for the same reason its
      // success doesn't (contract points 3 and 5). So: touch nothing, toast
      // nothing, and rethrow the original error — the caller still learns its
      // own request failed. Stated plainly because it IS a behaviour change: a
      // request whose generation moved before it failed is rolled back nowhere
      // and shows no error toast.
      if (storeGeneration !== generationAtSubmit) throw err;
      // Roll back only the provisional.
      set((state) => ({ requests: state.requests.filter((r) => r.id !== provisional.id) }));
      await toastApiError("Send request", err);
      throw err;
    }
  },

  submitComment: async (artifactId, content, target, options) => {
    assertNotReplay("Commenting");
    // #407 — the same store-boundary fence as submitRequest (#393/#397): the
    // binding this completion may write back into. Captured at the CALL, before
    // the foreign-owner guard's await, so a switch during that await is
    // fenced too. See `storeGeneration`.
    const generationAtSubmit = storeGeneration;
    // Bug A — session-level (__session__) comments keep the tab binding and are
    // never foreign; artifact comments route to the owner, so guard on it.
    // Await only on the suspected-foreign path (keeps the provisional insert
    // synchronous — the U3 optimistic-comment contract).
    // #407 review — the ROUTING is resolved here too, before that await: the
    // guard can wait up to 4s, and re-deriving the owner from the store after
    // it read the NEW session's store (the artifact gone → the tab fallback →
    // X-Session-Id of B), so A's comment was stored in B server-side.
    const owner = artifactId === "__session__" ? undefined : get().owningSession(artifactId);
    const tabSession = tabSessionAtCall();
    const routeTo = owner ?? tabSession;
    if (isForeignSession(owner)) await guardForeignOwner("Commenting", owner);
    // Optimistic: render the comment immediately instead of waiting on the
    // session-scoped `comment_added` WS broadcast. Pre-this, submitComment was
    // the last broadcast-only mutation — the user hit send and nothing appeared
    // until the round-trip, and in the global-client window right after a
    // project switch (before a session is selected) the comment could appear to
    // vanish entirely. Snapshot for rollback, insert a provisional, then
    // reconcile with the server-assigned comment (addComment dedupes by id, so
    // the later WS echo collapses into one record). Rollback is SURGICAL: it
    // removes only this provisional from the *current* state, so a comment or
    // artifact that arrived over the WS while the POST was in flight isn't wiped
    // by restoring a stale whole-collection snapshot.
    // Reply anchors can carry a stale or undefined ID. Use the same bucket for
    // optimistic display, the POST, and reconciliation or rollback.
    const commentTarget = { ...target, artifactId };
    const provisional: Comment = {
      id: `local_${Date.now().toString(36)}_${++localCommentSeq}`,
      sessionId: routeTo ?? "",
      target: commentTarget,
      parentCommentId: options?.parentCommentId ?? null,
      author: "human",
      content,
      acknowledged: false,
      createdAt: new Date().toISOString(),
      ...(options?.intent ? { intent: options.intent } : {}),
      ...(options?.suggestion ? { suggestion: options.suggestion } : {}),
    } as Comment;
    // A reset during the guard's await means this call started in a store that
    // is gone: still send it — to the session it was started in (`routeTo`,
    // resolved before the await) — but paint nothing in the store that replaced it.
    if (storeGeneration === generationAtSubmit) useArtifactStore.getState().addComment(provisional);
    try {
      const res = await safeFetch(`${apiBase()}/api/comments`, {
        method: "POST",
        // F6 — comments on merged artifacts were STORED IN THE WRONG SESSION
        // (looked successful in the UI forever; the owning agent's
        // check_feedback never saw them). Route by the artifact's owner;
        // session-level (__session__) comments keep the tab binding — both as
        // they were when the call STARTED (#407 review, see `routeTo`).
        headers: sessionHeaders(routeTo),
        body: JSON.stringify({
          artifactId,
          content,
          target: commentTarget,
          intent: options?.intent,
          parentCommentId: options?.parentCommentId ?? null,
          suggestion: options?.suggestion,
        }),
      });
      // Reconcile: swap the provisional for the real (server-id'd) comment.
      let serverComment: Comment | null = null;
      try { serverComment = (await res.json())?.comment ?? null; } catch { /* keep provisional */ }
      if (serverComment && typeof serverComment.id === "string") options?.onPosted?.(serverComment.id);
      // #407 — the store was reset while this was in the air (a session switch,
      // or a snapshot hydration). The provisional went with everything else,
      // and the server comment belongs to the session we LEFT: reconciling it
      // now painted A's comment into B's store, where the conversation rail
      // shows every bucket, even one whose artifact B doesn't have. The POST
      // itself stays durable (it carried A's routing header and the server kept
      // it); a same-session hydration re-adds it from its snapshot or the
      // `comment_added` echo, deduped by id.
      if (storeGeneration !== generationAtSubmit) return;
      set((state) => {
        const list = (state.comments[artifactId] ?? []).filter((c) => c.id !== provisional.id);
        const next =
          serverComment && !list.some((c) => c.id === serverComment!.id)
            ? [...list, serverComment]
            : list;
        return { comments: { ...state.comments, [artifactId]: next } };
      });
    } catch (err) {
      // #407 — the FAILURE half of the fence (as submitRequest's): nothing of
      // this call is left to roll back, and the rollback's `[artifactId]: []`
      // would plant an empty stale bucket in the new store; an old session's
      // failure must not toast in the new one either. Rethrow unchanged so the
      // caller (the composer keeps its draft) still learns it failed.
      if (storeGeneration !== generationAtSubmit) throw err;
      // Roll back ONLY the provisional so a failed send doesn't leave a phantom
      // — without discarding comments that arrived over the WS in the meantime.
      set((state) => ({
        comments: {
          ...state.comments,
          [artifactId]: (state.comments[artifactId] ?? []).filter((c) => c.id !== provisional.id),
        },
      }));
      await toastApiError("Send comment", err);
      throw err;
    }
  },

  resolveSuggestion: async (commentId, action) => {
    assertNotReplay("Resolving a suggestion");
    // Locate the comment across the per-artifact buckets so we can optimistically
    // flip its state and roll back on failure.
    let found: Comment | undefined;
    for (const list of Object.values(get().comments)) {
      const hit = list.find((c) => c.id === commentId);
      if (hit) { found = hit; break; }
    }
    if (!found?.suggestion) return;
    // #407 review — the same store-boundary fence as submitComment. Every write
    // below goes through updateComment, which UPSERTS: after a switch, a late
    // success or rollback inserted A's comment into B (and a failure toasted
    // there). Routing is pinned before the guard's await for the same reason.
    const generationAtSubmit = storeGeneration;
    const owner = found.target.artifactId === "__session__" ? undefined : get().owningSession(found.target.artifactId);
    const routeTo = owner ?? tabSessionAtCall();
    if (isForeignSession(owner)) await guardForeignOwner("Resolving a suggestion", owner);

    const optimistic: Comment = {
      ...found,
      acknowledged: false,
      suggestion: { ...found.suggestion, state: action === "insist" ? "insisted" : "applied" },
    };
    // A LOCAL write (not updateComment, which is the authoritative path and
    // would end an older still-pending write's chain).
    if (storeGeneration === generationAtSubmit) set((s) => upsertComment(s.comments, optimistic));
    const slot = `cmt:${commentId}:suggestion`;
    const claim = claimRollback(slot, found, optimistic); // #422
    try {
      const res = await safeFetch(`${apiBase()}/api/comments/${commentId}/suggestion`, {
        method: "POST",
        headers: sessionHeaders(routeTo),
        body: JSON.stringify({ action }),
      });
      let serverComment: Comment | null = null;
      try { serverComment = (await res.json())?.comment ?? null; } catch { /* keep optimistic */ }
      const newest = confirmRollback(slot, claim, serverComment ? { value: serverComment } : undefined);
      if (storeGeneration !== generationAtSubmit) return;
      // A newer click is still pending and on screen: record, don't repaint.
      if (newest && serverComment) get().updateComment(serverComment);
    } catch (err) {
      const r = failRollback(slot, claim);
      if (storeGeneration !== generationAtSubmit) throw err;
      // #422 — only what this write still shows; back to the last confirmed
      // comment (or the next-newest pending click).
      if (r) set((s) => upsertComment(s.comments, r.to as Comment));
      await toastApiError("Resolve suggestion", err);
      throw err;
    }
  },

  /**
   * F6 — mutations must route to the session that OWNS the artifact, not the
   * tab's bound session: MultiAgentSync merges other sessions' artifacts into
   * this store, and routing by the tab silently no-op'd (or mis-stored
   * comments) on every cross-session write. Falls back to the tab binding
   * for artifacts without a sessionId (shouldn't exist, but never break the
   * single-session path).
   */
  /** F6 — one predicate for 'the artifact carrying this decision' (used by
   *  the optimistic match AND the owner lookup — review NIT: they had
   *  drifted-in-duplicate). */
  findDecisionArtifact: (decisionId) =>
    get().artifacts.find(
      (a) => (a.content as { decisionId?: string } | null)?.decisionId === decisionId ||
             (a.type === "decision" && a.id === decisionId),
    ),

  owningSession: (artifactId) => {
    // zustand's own get(): referencing useArtifactStore here would be a
    // circular type reference that collapses every selector to `any`.
    const a = get().artifacts.find((x) => x.id === artifactId);
    return a?.sessionId || undefined;
  },

  reportRenderFailure: async (artifactId, visualId, error, title) => {
    // Fire-and-forget telemetry: a raw fetch (not safeFetch) so a non-2xx —
    // e.g. the artifact isn't in this tab's session (404), or no session yet
    // (409) — is swallowed, never a toast. The human is already looking at the
    // fallback diagram; a failed REPORT must not add noise on top.
    try {
      await fetch(`${apiBase()}/api/render-failures`, {
        method: "POST",
        headers: sessionHeaders(get().owningSession(artifactId)),
        // Trim the error to the schema's 500-char cap; source is NEVER sent.
        body: JSON.stringify({
          artifactId,
          visualId,
          error: (error || "render failed").slice(0, 500),
          ...(title ? { title: title.slice(0, 200) } : {}),
        }),
      });
    } catch {
      /* network blip — the report is best-effort */
    }
  },

  updateArtifactStatus: async (artifactId, status, feedback, concept, reason, opts) => {
    assertNotReplay("Review");
    // Human callers carry their rendered revision across any earlier awaits.
    // Existing callers (including auto approval) bind at this call, before the
    // foreign-owner guard can wait and a live plan refresh can replace it.
    const rendered = status === "approved" ? get().artifacts.find((a) => a.id === artifactId) : undefined;
    const reviewedRevision = status === "approved"
      ? opts?.reviewedRevision ?? (rendered?.type === "plan" ? rendered.updatedAt : undefined)
      : undefined;
    // Bug A — refuse (with an honest toast) before the optimistic flip if this
    // artifact is owned by a session another daemon serves; the POST would 409
    // and silently lose the approval. Gate the AWAIT on the synchronous
    // suspicion check so the common same-daemon path introduces NO microtask
    // before the optimistic flip (the synchronous-flip contract the U3 tests
    // pin — see assertNotReplay's note).
    {
      const owner = get().owningSession(artifactId);
      if (isForeignSession(owner)) await guardForeignOwner("Review", owner);
    }
    // Optimistic: flip the local status immediately so the item leaves the
    // "waiting for you" set (PendingBanner/TurnIndicator/cross-project badge)
    // the instant you act on it — don't wait on the WS `artifact_updated`
    // broadcast. That broadcast is session-scoped; when you're viewing a
    // project you SWITCHED into (a cross-project connection), it may never
    // reach this tab, leaving a just-dismissed draft rendering as "waiting
    // for you" (e.g. an obsolete item that won't clear).
    // #686 P2d — never advance the binding after a preceding await: a changed
    // skeleton plan must produce stale_review instead of approving new content.
    const binding = {
      ...(reviewedRevision ? { reviewedRevision } : {}),
      ...(status === "approved" && opts?.acknowledgeOpenComments ? { acknowledgeOpenComments: true } : {}),
      ...(status === "rejected" && opts?.aliases?.length ? { aliases: opts.aliases } : {}),
      ...(status === "rejected" && opts?.reasonCommentId ? { reasonCommentId: opts.reasonCommentId } : {}),
    };
    try {
      await optimisticArtifactPatch(
        (a) => a.id === artifactId,
        "status",
        status,
        async () => {
          const res = await safeFetch(`${apiBase()}/api/artifacts/${artifactId}/status`, {
            method: "POST",
            headers: sessionHeaders(get().owningSession(artifactId)),
            // `concept` is sent on reject only — the human-named ledger key.
            body: JSON.stringify(reason ? { status, feedback, concept, reason, ...binding } : { status, feedback, concept, ...binding }),
          });
          // #866 slice 2 — the reject landed but a race kept its other names
          // from saving: say so (the names can be added in Ledger > Stances).
          if (binding.aliases) {
            let body: { aliasesNotSaved?: unknown } | null = null;
            try { body = await res.clone().json(); } catch { /* a reply without a body: nothing to report */ }
            const notSaved = body?.aliasesNotSaved;
            if (typeof notSaved === "string") {
              void import("./toast").then(({ useToastStore }) =>
                useToastStore.getState().push({ kind: "error", title: "Other names not saved", body: notSaved }),
              );
            }
          }
          return res;
        },
        status === "approved" ? "Approve" : status === "rejected" ? "Reject" : "Revise",
        opts?.inlineRefusal ? ["stale_review", "open_line_comments"] : [],
      );
    } catch (err) {
      // #686 P2d — the plan changed under this tab: show the current version
      // (the 409 carries it; the session refresh covers a tab the daemon's
      // session-scoped broadcast never reaches).
      if (err instanceof ApiError && err.code === "stale_review") {
        const current = err.details?.artifact as Artifact | undefined;
        if (current && current.id === artifactId) get().replaceArtifact(current);
        const owner = get().owningSession(artifactId);
        if (owner) requestSessionRefresh(owner);
      }
      throw err;
    }
  },

  resolveDecision: async (decisionId, optionId, reasoning) => {
    assertNotReplay("Resolving a decision");
    // Bug A — guard BEFORE recording the local resolution / optimistic flip;
    // await only on the suspected-foreign path (keeps the flip synchronous).
    {
      const owner = get().findDecisionArtifact(decisionId)?.sessionId || undefined;
      if (isForeignSession(owner)) await guardForeignOwner("Resolving a decision", owner);
    }
    // Bug3 — record the resolution LIVE so a cold reload (or a cross-tab open)
    // opens the DecisionCard in its resolved state. Snapshot for rollback if
    // the POST fails (optimisticArtifactPatch reverts the status; keep the
    // resolved-record in lockstep so a failed resolve doesn't strand a card in
    // a false "resolved" on the next remount).
    const priorResolved = get().resolvedDecisions[decisionId];
    const record: ResolvedDecisionInfo = {
      optionId,
      reasoning: reasoning?.trim() || undefined,
      resolvedAt: new Date().toISOString(),
    };
    // A LOCAL write (recordResolvedDecision is the authoritative path and
    // would end an older still-pending resolve's chain).
    set((s) => ({ resolvedDecisions: { ...s.resolvedDecisions, [decisionId]: record } }));
    const resolvedSlot = `dec:${decisionId}:resolved`;
    const resolvedClaim = claimRollback(resolvedSlot, priorResolved, record); // #422
    // Optimistic: flip the decision artifact to "approved" locally so it leaves
    // the "waiting for you" set the instant you choose — don't wait on the
    // session-scoped `decision_resolved` WS broadcast (which never reaches a
    // tab viewing a project it switched into). The server route ALSO marks the
    // artifact approved, so this just closes the local-state gap.
    // ArtifactPanel resolves decisions by content.decisionId, falling back to
    // the artifact id (effectiveDecisionId), so match both.
    try {
    await optimisticArtifactPatch(
      (a) =>
        (a.content as any)?.decisionId === decisionId ||
        (a.type === "decision" && a.id === decisionId),
      "status",
      "approved" as ArtifactStatus,
      () =>
        safeFetch(`${apiBase()}/api/decisions/${decisionId}`, {
          method: "POST",
          headers: sessionHeaders(get().findDecisionArtifact(decisionId)?.sessionId || undefined),
          body: JSON.stringify({
            optionId,
            reasoning,
          }),
        }),
      "Resolve decision",
    );
    confirmRollback(resolvedSlot, resolvedClaim);
    } catch (err) {
      const r = failRollback(resolvedSlot, resolvedClaim);
      if (!r) throw err; // #422 — a newer resolve or the broadcast owns it now
      // Roll the optimistic resolved-record back in lockstep with the status
      // rollback optimisticArtifactPatch already performed.
      const to = r.to as ResolvedDecisionInfo | undefined;
      set((s) => {
        const next = { ...s.resolvedDecisions };
        if (to) next[decisionId] = to;
        else delete next[decisionId];
        return { resolvedDecisions: next };
      });
      // #464 review — answered elsewhere: show the RECORDED answer (the 409
      // carries it), so the card renders resolved with the winning pick and the
      // daemon's "this card now shows the recorded answer" is true.
      const recorded = err instanceof ApiError && err.code === "verdict_already_final"
        ? (err.details?.resolution as ResolvedDecisionInfo | undefined)
        : undefined;
      if (recorded?.optionId) get().recordResolvedDecision(decisionId, recorded);
      throw err;
    }
  },

  renameArtifact: async (artifactId, title) => {
    assertNotReplay("Renaming");
    {
      const owner = get().owningSession(artifactId);
      if (isForeignSession(owner)) await guardForeignOwner("Renaming", owner);
    }
    let renamedAt: unknown;
    await optimisticArtifactPatch(
      (a) => a.id === artifactId,
      "title",
      title,
      async () => {
        const res = await safeFetch(`${apiBase()}/api/artifacts/${artifactId}/rename`, {
          method: "POST",
          headers: sessionHeaders(get().owningSession(artifactId)),
          body: JSON.stringify({ title }),
        });
        // #686 P2d — the daemon returns the renamed artifact's updatedAt.
        try { renamedAt = ((await res.json()) as { updatedAt?: unknown } | null)?.updatedAt; } catch { /* older daemon */ }
      },
      "Rename artifact",
    );
    if (typeof renamedAt === "string" && renamedAt) {
      set((state) => ({
        artifacts: state.artifacts.map((a) => (a.id === artifactId ? { ...a, updatedAt: renamedAt as string } : a)),
      }));
    }
  },

  setChangesetFileReview: async (artifactId, filePath, state, reason) => {
    assertNotReplay("Reviewing a file");
    const sessionAtCall = tabSessionAtCall();
    {
      const owner = get().owningSession(artifactId);
      if (isForeignSession(owner)) await guardForeignOwner("Reviewing a file", owner);
    }
    // Snapshot the file's prior disposition + reason for a surgical rollback,
    // then patch content.reviewState / content.reviewReasons optimistically
    // (mirrors optimisticArtifactPatch but on nested content fields, which that
    // helper doesn't cover).
    const priorArtifact = get().artifacts.find((a) => a.id === artifactId);
    const priorContent = (priorArtifact?.content ?? {}) as { reviewState?: Record<string, unknown>; reviewReasons?: Record<string, unknown> };
    const priorState = (priorContent.reviewState ?? {})[filePath];
    const priorReason = (priorContent.reviewReasons ?? {})[filePath];
    // #175 — a reason belongs only to a needs_changes flag; every other
    // disposition clears a stale reason (matches the server).
    const nextReason = state === "needs_changes" && reason && reason.trim() ? reason.trim() : undefined;
    const patch = (
      content: Record<string, unknown>,
    ): Record<string, unknown> => {
      const rs = { ...((content.reviewState as Record<string, unknown>) ?? {}) };
      const rr = { ...((content.reviewReasons as Record<string, unknown>) ?? {}) };
      if (state === null) { delete rs[filePath]; delete rr[filePath]; }
      else {
        rs[filePath] = state;
        if (nextReason !== undefined) rr[filePath] = nextReason;
        else delete rr[filePath];
      }
      return { ...content, reviewState: rs, reviewReasons: rr };
    };
    set((s) => ({
      artifacts: s.artifacts.map((a) =>
        a.id === artifactId ? { ...a, content: patch(a.content as Record<string, unknown>) } : a,
      ),
    }));
    // #422 — this file's disposition + reason are now OURS until a newer click
    // on the same file or an authoritative update (the review broadcast, a
    // hydration) takes them; only then-still-ours state may be rolled back.
    type FileValue = { state: unknown; reason: unknown };
    const slot = `art:${artifactId}:file:${filePath}`;
    const claim = claimRollback(
      slot,
      { state: priorState, reason: priorReason } satisfies FileValue,
      { state: state ?? undefined, reason: state === null ? undefined : nextReason } satisfies FileValue,
    );
    try {
      await safeFetch(`${apiBase()}/api/artifacts/${artifactId}/changeset-review`, {
        method: "POST",
        headers: sessionHeaders(get().owningSession(artifactId)),
        body: JSON.stringify({ filePath, state, reason: nextReason }),
      });
      confirmRollback(slot, claim);
    } catch (err) {
      const r = failRollback(slot, claim);
      // Move only this file's entries against the CURRENT state so a WS
      // update that landed mid-request isn't wiped — to the last confirmed
      // disposition + reason (or the next-newest pending click's).
      const to = r?.to as FileValue | undefined;
      if (to) set((s) => ({
        artifacts: s.artifacts.map((a) => {
          if (a.id !== artifactId) return a;
          const content = a.content as { reviewState?: Record<string, unknown>; reviewReasons?: Record<string, unknown> };
          const rs = { ...(content.reviewState ?? {}) };
          const rr = { ...(content.reviewReasons ?? {}) };
          if (to.state === undefined) delete rs[filePath]; else rs[filePath] = to.state;
          if (to.reason === undefined) delete rr[filePath]; else rr[filePath] = to.reason;
          return { ...a, content: { ...(a.content as Record<string, unknown>), reviewState: rs, reviewReasons: rr } };
        }),
      }));
      // The failure stays visible even when a newer write kept the UI right —
      // unless the tab has since switched sessions (it isn't this session's).
      if (!switchedAwayFrom(sessionAtCall)) await toastApiError("Mark file reviewed", err);
      throw err;
    }
  },

  markQuestionResolved: async (commentId) => {
    assertNotReplay("Resolving a question");
    // Bug A — guard on the comment's owning session before the optimistic
    // stamp; await only on the suspected-foreign path.
    // #407 review — fence + routing pinned at the call, as in submitComment:
    // after an A→B switch during the guard the owner lookup found nothing in
    // B and fell back to B's binding, and a failure toasted in B.
    const generationAtSubmit = storeGeneration;
    const owner = Object.values(get().comments).flat().find((c) => c.id === commentId)?.sessionId || undefined;
    const routeTo = owner ?? tabSessionAtCall();
    if (isForeignSession(owner)) await guardForeignOwner("Resolving a question", owner);
    const resolvedAt = new Date().toISOString();
    // Optimistic: stamp humanResolvedAt locally so the waiting signal clears
    // immediately. SURGICAL rollback: remember only this comment's prior
    // humanResolvedAt and revert just that field on failure, so comments that
    // arrived over the WS in the meantime aren't discarded.
    const stamp = (c: Comment): Comment => ({ ...c, humanResolvedAt: resolvedAt });
    if (storeGeneration === generationAtSubmit) set((state) => {
      const nextComments: Record<string, Comment[]> = {};
      for (const [key, list] of Object.entries(state.comments)) {
        nextComments[key] = list.map((c) => (c.id === commentId ? stamp(c) : c));
      }
      return { comments: nextComments };
    });
    try {
      await safeFetch(`${apiBase()}/api/comments/${commentId}/mark-resolved`, {
        method: "POST",
        // F6 review — the FIFTH route with the silent-no-op class: a comment
        // on a merged foreign artifact lives in the OWNER's session; routing
        // by the tab resolved nothing and the question resurrected on reload.
        headers: sessionHeaders(routeTo),
        body: JSON.stringify({ resolvedAt }),
      });
    } catch (err) {
      if (storeGeneration !== generationAtSubmit) throw err;
      // Roll back only this comment's resolved stamp (we set it to `resolvedAt`
      // above, so clearing that exact value is the inverse) without discarding
      // concurrent WS updates.
      set((state) => {
        const nextComments: Record<string, Comment[]> = {};
        for (const [key, list] of Object.entries(state.comments)) {
          nextComments[key] = list.map((c) => {
            if (c.id !== commentId || c.humanResolvedAt !== resolvedAt) return c;
            const { humanResolvedAt: _dropped, ...rest } = c;
            return rest as Comment;
          });
        }
        return { comments: nextComments };
      });
      await toastApiError("Mark question resolved", err);
      throw err;
    }
  },

  reopenComment: async (commentId) => {
    assertNotReplay("Reopening a comment");
    // Same owner guard and routing pin as markQuestionResolved.
    const generationAtSubmit = storeGeneration;
    const existing = Object.values(get().comments).flat().find((c) => c.id === commentId);
    const owner = existing?.sessionId || undefined;
    const routeTo = owner ?? tabSessionAtCall();
    if (isForeignSession(owner)) await guardForeignOwner("Reopening a comment", owner);
    if (!existing?.humanResolvedAt) return;
    const key = existing.target.artifactId;
    // null (not a deleted key): the WS comment_updated merge keeps any key
    // the update omits, so only an explicit null clears it everywhere.
    const optimistic: Comment = { ...existing, humanResolvedAt: null, acknowledged: false };
    // An upsert from the socket replaces the comment object, even if it has
    // the same stamp and acknowledgement. Leave that newer update intact.
    const replaceIfCurrent = (current: Comment, next: Comment) => {
      if (storeGeneration !== generationAtSubmit) return;
      set((state) => {
        const list = state.comments[key];
        if (!list?.includes(current)) return state;
        return { comments: { ...state.comments, [key]: list.map((c) => c === current ? next : c) } };
      });
    };
    replaceIfCurrent(existing, optimistic);
    try {
      const res = await safeFetch(`${apiBase()}/api/comments/${commentId}/mark-unresolved`, {
        method: "POST",
        headers: sessionHeaders(routeTo),
        body: JSON.stringify({}),
      });
      const result = await res.json().catch(() => null) as { comment?: Comment } | null;
      const comment = result?.comment;
      if (comment?.id === commentId && comment.sessionId === existing.sessionId && comment.target?.artifactId === key) {
        replaceIfCurrent(optimistic, comment);
      }
    } catch (err) {
      if (storeGeneration !== generationAtSubmit) throw err;
      replaceIfCurrent(optimistic, existing);
      await toastApiError("Reopen comment", err);
      throw err;
    }
  },

  reanchorComment: async (commentId, artifactId, htmlAnchor, expectedReanchors) => {
    assertNotReplay("Moving a comment");
    const generationAtSubmit = storeGeneration;
    const existing = Object.values(get().comments).flat().find((c) => c.id === commentId);
    const owner = existing?.sessionId || undefined;
    const routeTo = owner ?? tabSessionAtCall();
    if (isForeignSession(owner)) await guardForeignOwner("Moving a comment", owner);
    const key = existing?.target.artifactId;
    // Apply a server copy of THIS comment, unless the store already holds one
    // at least as new: more re-anchors, or a broadcast that replaced the
    // comment after this request started with as many re-anchors (the
    // comment_updated for this very move, possibly carrying later fields such
    // as an ack). A slower HTTP reply never overwrites it.
    const apply = (next: unknown): Comment | null => {
      const c = next as Comment | null | undefined;
      if (!existing || !c || c.id !== commentId || c.sessionId !== existing.sessionId || c.target?.artifactId !== key) return null;
      if (storeGeneration !== generationAtSubmit) return null;
      const current = (get().comments[key] ?? []).find((x) => x.id === commentId);
      const currentN = current?.reanchors?.length ?? 0;
      const nextN = c.reanchors?.length ?? 0;
      if (current && (currentN > nextN || (current !== existing && currentN === nextN))) return current;
      set((state) => {
        supersedeRollbacks(`cmt:${commentId}:`);
        return upsertComment(state.comments, c);
      });
      return c;
    };
    try {
      const res = await safeFetch(`${apiBase()}/api/comments/${commentId}/reanchor`, {
        method: "POST",
        headers: sessionHeaders(routeTo),
        body: JSON.stringify({ artifactId, htmlAnchor, expectedReanchors }),
      });
      const result = (await res.json().catch(() => null)) as { comment?: Comment } | null;
      const applied = apply(result?.comment);
      if (!applied) throw new ApiError(res.status, "invalid_response", "The daemon's reply didn't include the moved comment.");
      return applied;
    } catch (err) {
      if (storeGeneration !== generationAtSubmit) throw err;
      const apiErr = err instanceof ApiError ? err : null;
      const { useToastStore } = await import("./toast");
      const push = useToastStore.getState().push;
      if (apiErr?.code === "page_version_stale") {
        const successor = apiErr.details?.successor as { version?: unknown } | undefined;
        const v = typeof successor?.version === "number" ? `v${successor.version}` : "a newer version";
        push({ kind: "info", title: `Page is now ${v}; pick again`, body: "The agent revised the page while you were picking. Open the new version and pick the spot there.", ttl: 7000 });
      } else if (apiErr?.code === "comment_reanchor_conflict") {
        apply(apiErr.details?.comment);
        push({ kind: "info", title: "This comment was moved in another tab", body: "Its current spot is shown. Nothing was changed here.", ttl: 7000 });
      } else if (apiErr?.code === "session_ended" || apiErr?.code === "session_closing") {
        push({
          kind: "error",
          title: apiErr.code === "session_ended" ? "This review has ended" : "This review is closing",
          body: apiErr.code === "session_ended"
            ? "The comment was not moved: the review ended, so it takes no more changes."
            : "The comment was not moved: the review is closing. Try again once it settles.",
          ttl: 7000,
        });
      } else {
        await toastApiError("Move comment", err);
      }
      throw err;
    }
  },

  reset: () => {
    // #393 review (Sol finding 2) — crossing this boundary invalidates any
    // in-flight optimistic reconciliation. See `storeGeneration` above.
    storeGeneration++;
    backfilledIds.clear(); // #458 review — the merged history went with the store
    rollbackChains = {}; // #422 — nothing from before the boundary may roll back into it
    set({ artifacts: [], comments: {}, selectedArtifactId: null, exactNavigationId: null, unreadIds: [], acknowledgedDecisions: {}, resolvedDecisions: {}, requests: [], sampleContent: false, sampleSessionIds: [] });
  },

  markDecisionsAcknowledged: (decisionIds) =>
    set((s) => {
      const next = { ...s.acknowledgedDecisions };
      for (const id of decisionIds) next[id] = true;
      return { acknowledgedDecisions: next };
    }),

  recordResolvedDecision: (decisionId, info) =>
    set((s) => {
      supersedeRollbacks(`dec:${decisionId}:`); // #422 — authoritative (or a newer local write, which re-claims)
      return { resolvedDecisions: { ...s.resolvedDecisions, [decisionId]: info } };
    }),
}));

/** Same membership for sidebar, keyboard and verdict advance; order stays caller-owned. */
function scopedArtifacts(
  artifacts: Artifact[],
  owner = useArtifactStore.getState().agentFilter,
  replay: { active: boolean; cursor: string } = useReplayStore.getState(),
): Artifact[] {
  return artifacts.filter((a) =>
    (owner === "all" || a.sessionId === owner) &&
    (!replay.active || !replay.cursor || a.createdAt <= replay.cursor));
}

export function scopedVisibleArtifacts(...args: Parameters<typeof scopedArtifacts>): Artifact[] {
  return scopedArtifacts(...args).filter((a) => a.status !== "superseded");
}

/** Respect the replay cursor before ranking. Superseded pages supply lineage
 * for an explicitly linked diff but never enter the pending queue themselves. */
export function scopedPendingArtifacts(...args: Parameters<typeof scopedArtifacts>): Artifact[] {
  return orderedPendingArtifacts(scopedArtifacts(...args));
}

export function captureNavigationOwnership() {
  const s = useArtifactStore.getState();
  const r = useReplayStore.getState();
  return { epoch: s.navigationEpoch, binding: s.filterBinding, selected: s.selectedArtifactId,
    replay: r.active, cursor: r.cursor };
}
export function advanceOwnedNavigation(owner: ReturnType<typeof captureNavigationOwnership>, artifactId: string) {
  const s = useArtifactStore.getState();
  const r = useReplayStore.getState();
  if (owner.selected !== artifactId || s.navigationEpoch !== owner.epoch || s.filterBinding?.sessionId !== owner.binding?.sessionId ||
      s.filterBinding?.projectRoot !== owner.binding?.projectRoot || s.selectedArtifactId !== owner.selected ||
      r.active !== owner.replay || r.cursor !== owner.cursor || r.active) return;
  const next = scopedPendingArtifacts(s.artifacts).find((a) => a.id !== artifactId);
  if (next) s.openArtifact(next.id);
}
