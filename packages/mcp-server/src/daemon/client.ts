/**
 * DaemonClient — HTTP client that implements IStore by proxying
 * all operations to the shared deepPairing daemon.
 */
import { decisionCanAcceptAnswer, type DecisionNonAnswerableStatus } from "@deeppairing/shared";
import type { DecisionResolveOutcome, RecordedResolution, ResolutionAnnouncement } from "../store/decision-resolve-guard.js";
import type { Artifact, ArtifactStatus, FileWatchNoticeRef, Comment, TeamPreference, PreflightTrace } from "@deeppairing/shared";
import type {
  IStore,
  DecisionRecord,
  PlanReviewRecord,
  CreateArtifactParams,
  AddCommentParams,
  RecordDecisionParams,
  RejectedApproach,
  AddStanceParams,
  AddStanceResult,
  RenderFailureRecord,
  CommentResolutionSnapshot,
  DecisionLedgerSettlement,
} from "../store/store-interface.js";
import { projectHashOf, BASE_PORT } from "../project-root.js";
import { cliInvocation } from "../cli-invocation.js";
import { isStandaloneSessionId } from "../standalone-session-id.js";
import { errorName } from "@deeppairing/shared";
import type { DurableReviewPostStore } from "../github/durable-review-post.js";
import type { WorkerStop, WorkerStopBatch } from "../store/worker-stop-notices.js";
import type { RetirementInput, RetirementOutcome } from "../store/retirement.js";
import type { ToolResult } from "../mcp/tools/types.js";
import type { StandaloneDecisionRead } from "../mcp/tools/decision-feedback.js";
import type { StandalonePageFeedbackRead } from "./page-feedback.js";
// Static on purpose (was a dynamic import): a dynamic import made esbuild wrap
// lifecycle.ts and its whole dependency graph (including zod) in lazy __esm
// initialisers, and the MCP SDK's top-level zod calls then ran before zod was
// initialised — the shipped plugin bundle crashed at load with "Class2 is not
// a constructor". lifecycle.ts imports nothing from this file, so there is no
// cycle to avoid.
import { ensureDaemon, readDaemonInfo } from "./lifecycle.js";

interface DaemonRegistration {
  baseUrl: string;
  authToken: string | undefined;
  token: string | undefined;
}

export class DaemonClient implements IStore {
  readonly reviewPosts: DurableReviewPostStore = {
    reserve: (identity, repost) => this.post("/review-post-operations", { action: "reserve", identity, repost }),
    markSending: async (lease, identity) => { await this.post("/review-post-operations", { action: "sending", lease, identity }); },
    failBeforeSending: async lease => { await this.post("/review-post-operations", { action: "failed", lease }); },
    releaseUnsent: async lease => { await this.post("/review-post-operations", { action: "unsent", lease }); },
    markUnknown: async lease => { await this.post("/review-post-operations", { action: "unknown", lease }); },
    succeed: async (lease, result) => { await this.post("/review-post-operations", { action: "succeeded", lease, result }); },
  };
  private baseUrl: string;
  private sessionId: string;
  /**
   * Z1 — remember the meta we last registered with so the auto-recover
   * path (on a 404 session_not_registered) can replay register() with
   * the same shape. Without this, a wrapper that survives a daemon
   * restart would re-register without its expectedProjectRoot binding,
   * losing the Y3' guarantee.
   */
  private lastRegisterMeta?: {
    title?: string;
    label?: string;
    project?: string;
    expectedProjectRoot?: string;
    /** #470 (§5) — split-mode sessions evict an older registration. */
    splitMode?: boolean;
  };
  /**
   * #470 (§5) — the per-registration secret the daemon ISSUED on /register.
   * Sent on every later request as X-DeepPairing-Registration so the daemon
   * binds blocks and claims to the registration that actually made the call.
   * Only this wrapper's process holds it; a fresh register replaces it.
   */
  private registration: DaemonRegistration | undefined;
  private hasHeldRegistrationToken = false;
  /** #857 — the derived label replayed as `derivedLabel` on (re-)registration. */
  private derivedLabel: string | undefined;
  /** Once a derived label was ever set, a clear is replayed as `null`. */
  private derivedLabelSet = false;

  // CC6 — when constructed with the wrapper's projectRoot we can stamp
  // every outbound request with X-Project-Hash. Today this is belt-and-
  // suspenders: the AA4 middleware enforces the header on a single global
  // mount so /api/internal/* + /api/ledger/digest both go through the
  // gate. If a future refactor moves public routes under a hashed mount
  // (or splits mounts), the header is already on the wire — no surprise
  // 403s. Optional so test fixtures that don't care about hashes still
  // work (`new DaemonClient(port, sid)` keeps its prior signature).
  private readonly projectHash: string | undefined;
  // II1 — Bearer token the daemon minted on startup and wrote into
  // .deeppairing/daemon.json (mode 0600). The wrapper picks it up via
  // ensureDaemon and passes it in here. Stamped on every wire call to
  // /api/internal/* as `Authorization: Bearer <token>` so a malicious
  // local process without read access to daemon.json can't impersonate
  // the wrapper. Optional for test fixtures that construct DaemonClient
  // directly against a route harness with no auth gate.
  //
  // IV1 — mutable (was readonly). The daemon re-mints its bearer token
  // on every fresh spawn; if the daemon idle-shuts and respawns mid-
  // conversation the wrapper's cached token is now stale. The 401
  // recovery path below re-reads daemon.json and rotates this field
  // so subsequent calls authenticate against the new daemon.
  private authToken: string | undefined;
  /**
   * IV1 — projectRoot is the directory the daemon's daemon.json lives
   * under. Held here (not just as a projectHash) so the 401 recovery
   * path can re-read .deeppairing/daemon.json and pick up the new
   * authToken after a daemon respawn.
   */
  private readonly projectRoot: string | undefined;

  /**
   * N2 (#226 scope 5) — the port this client currently talks to. Kept in sync
   * with baseUrl; recoverDaemonConnection updates it when the daemon respawns
   * on a new port, and records `portChangeNotice` so the next check_feedback
   * can tell the agent the companion URL moved.
   */
  private livePort: number;
  private portChangeNotice: { previousPort: number; newPort: number } | null = null;

  constructor(port: number, sessionId: string, expectedProjectRoot?: string, authToken?: string) {
    this.baseUrl = `http://localhost:${port}/api/internal/sessions/${sessionId}`;
    this.sessionId = sessionId;
    this.projectHash = expectedProjectRoot ? projectHashOf(expectedProjectRoot) : undefined;
    this.authToken = authToken;
    this.projectRoot = expectedProjectRoot;
    this.livePort = port;
  }

  /** N2 (#226 scope 5) — the live companion-UI port (updated after a self-heal
   *  to a new port). check_feedback reads this so its companionUrl stays true. */
  getLivePort(): number | undefined {
    return this.livePort;
  }

  /** N2 (#226 scope 5) — drain the pending "daemon moved ports" notice (once). */
  consumePortChangeNotice(): { previousPort: number; newPort: number } | null {
    const n = this.portChangeNotice;
    this.portChangeNotice = null;
    return n;
  }

  /**
   * Use the bearer from the project discovery file or its private sidecar.
   * Compare against the rejected request's bearer so another request's
   * refresh does not prevent this request from replaying with the new one.
   */
  private refreshAuthTokenFromDaemonInfo(sentBearer: string | undefined): boolean {
    if (!this.projectRoot) return false;
    const info = readDaemonInfo(this.projectRoot);
    if (!info ||
        (info.port !== undefined && info.port !== this.livePort) ||
        (info.projectRoot !== undefined && info.projectRoot !== this.projectRoot)) return false;
    const bearer = info.authToken;
    if (typeof bearer !== "string" || !bearer || bearer === sentBearer) return false;
    this.authToken = bearer;
    return true;
  }

  private isCurrentDaemon(binding: Pick<DaemonRegistration, "baseUrl" | "authToken"> | undefined): boolean {
    return binding !== undefined && binding.baseUrl === this.baseUrl && binding.authToken === this.authToken;
  }

  /**
   * Phase 3 — recover from a severed socket (a host sleep killed the
   * connection, and the daemon may have idle-shut and respawned on a
   * DIFFERENT port). Re-adopt our project's daemon via ensureDaemon
   * (probe → projectRoot-matched adopt → spawn), rotate the token + port,
   * and re-register wrapper sessions. Returns false (so the caller surfaces a
   * clear error) when there's no projectRoot to recover against, when the
   * register binding lacks expectedProjectRoot (AA6.4 — never silently
   * rebind to a possibly-wrong project), or when re-adoption fails.
   */
  private async recoverDaemonConnection(sentWith: DaemonRegistration | undefined, unregistering: boolean): Promise<boolean> {
    if (!this.projectRoot || (this.unregistering && !unregistering)) return false;
    if (this.lastRegisterMeta && !this.lastRegisterMeta.expectedProjectRoot) return false;
    try {
      const info = await ensureDaemon(this.projectRoot, { standalone: isStandaloneSessionId(this.sessionId) });
      if (!info || (this.unregistering && !unregistering)) return false;
      if (info.authToken) this.authToken = info.authToken;
      // The daemon may have respawned on a new port — rebuild baseUrl.
      // N2 (#226 scope 5) — when it's a DIFFERENT port, record a drain-once
      // notice so the next check_feedback tells the agent the companion URL
      // moved (the daemon writes its new port to daemon.json before we get
      // here; the human's browser tab, and any URL the agent already quoted,
      // now point at the dead port).
      if (info.port !== this.livePort) {
        this.portChangeNotice = { previousPort: this.livePort, newPort: info.port };
      }
      this.livePort = info.port;
      this.baseUrl = `http://localhost:${info.port}/api/internal/sessions/${this.sessionId}`;
      // Reuse the registration on a transient disconnect from the same
      // authenticated daemon. A new fallback registration on that daemon
      // would make one wrapper look like two while its old requests finish.
      const stillRegistered = info.authToken && this.registration?.token && this.isCurrentDaemon(this.registration);
      if (!unregistering && !isStandaloneSessionId(this.sessionId) && !stillRegistered) {
        await this.reregister(sentWith);
      }
      return true;
    } catch {
      return false;
    }
  }

  getSessionId(): string {
    return this.sessionId;
  }

  async getStandaloneReviewState(): Promise<"open" | "closing" | "ended" | undefined> {
    if (!isStandaloneSessionId(this.sessionId)) return;
    const result = await this.request<{ state?: unknown } | undefined>("/review-state", { method: "GET" });
    if (result === undefined) return;
    const state = result?.state;
    if (state === "open" || state === "closing" || state === "ended") return state;
    throw new Error("[deepPairing] daemon returned an invalid review state");
  }

  /**
   * Z1 — common request path with auto-recover on session_not_registered.
   *
   * Pre-Z1 every call did `await fetch(...); return res.json()` with no
   * status check. Y3' introduced 404s on unregistered sessions (the right
   * fix for the orphan-session class) but the unguarded JSON read meant
   * those 404s flowed back to callers as `data.artifacts === undefined`
   * — silent failure for any wrapper that survived a daemon idle-shutdown.
   *
   * Now: a wrapper's 404 + code=session_not_registered replays register()
   * once with the stored meta and retries the original call. Other non-2xx
   * responses throw a structured error.
   */
  private async request<T = any>(
    path: string,
    init: RequestInit,
    isRetry = false,
  ): Promise<T> {
    if (path === "/unregister") {
      // A pending recovery may already have registered this wrapper on the
      // new daemon. Wait for its token before releasing the registration.
      while (this.reregistering) {
        try {
          await this.reregistering;
        } catch {
          // A failed rebind leaves no new registration the client can release.
        }
      }
      if ((this.registration && !this.isCurrentDaemon(this.registration)) ||
          (this.hasHeldRegistrationToken && !this.registration?.token)) {
        // A tokenless unregister would remove every wrapper on this session.
        return undefined as T;
      }
    } else if (this.registration?.token && !this.isCurrentDaemon(this.registration)) {
      if (this.reregistering) await this.reregistering;
      if (!this.isCurrentDaemon(this.registration) && !isRetry && this.lastRegisterMeta?.expectedProjectRoot) {
        await this.reregister(this.registration);
      }
      if (!this.isCurrentDaemon(this.registration)) {
        throw new Error("[deepPairing] daemon changed before the session registration could be restored.");
      }
    }
    // CC6 — stamp X-Project-Hash on every wire call when the wrapper
    // knows its projectRoot. II1 — also stamp Authorization with the
    // daemon's bearer token when available, so /api/internal/* accepts
    // the call. Headers merged additively so anything the caller passed
    // (e.g. Content-Type from this.post) survives.
    const extraHeaders: Record<string, string> = {};
    if (this.projectHash) extraHeaders["X-Project-Hash"] = this.projectHash;
    const sentBearer = this.authToken;
    if (sentBearer) extraHeaders["Authorization"] = `Bearer ${sentBearer}`;
    const sentWith = this.registration;
    if (sentWith?.token) extraHeaders["X-DeepPairing-Registration"] = sentWith.token;
    const initWithHash = {
      ...init,
      headers: { ...(init.headers ?? {}), ...extraHeaders },
    };
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}${path}`, initWithHash);
    } catch (err) {
      // AbortError/TimeoutError are the expected long-poll end shape
      // (waitForFeedback relies on it) — propagate unchanged.
      if (errorName(err) === "AbortError" || errorName(err) === "TimeoutError") throw err;
      // A network-level throw means the socket to the daemon died — classically
      // a host sleep severed it (the daemon may also have idle-shut and
      // respawned on a different port). Transparently re-adopt + retry once
      // before surfacing anything, so a tool call doesn't fail with a raw
      // "socket connection closed unexpectedly".
      if (!isRetry) {
        const recovered = await this.recoverDaemonConnection(sentWith, path === "/unregister");
        if (recovered) return this.request<T>(path, init, true);
      }
      throw new Error(
        `[deepPairing] daemon connection lost (likely after host sleep). ` +
        `Reconnect failed — run \`${cliInvocation("doctor")}\` to diagnose, or restart Claude Code.`,
      );
    }
    if (res.ok) return res.json();

    // Older daemons use Hono's plain-text default for an unknown route.
    if (path === "/review-state" && res.status === 404 &&
      res.headers.get("Content-Type")?.startsWith("text/plain") && await res.clone().text() === "404 Not Found") {
      return undefined as T;
    }

    // Try to parse the structured error body the daemon now returns.
    let body: any = {};
    try { body = await res.clone().json(); } catch {}

    // Refresh the bearer and bind a known wrapper to the new daemon before
    // retrying. Another wrapper may have already installed this session, so
    // a retry with the old registration would succeed without a 404 to fix it.
    if (res.status === 401 && body?.code === "daemon_auth_required" && !isRetry &&
        this.refreshAuthTokenFromDaemonInfo(sentBearer)) {
      if (path !== "/unregister" && sentWith?.token &&
          this.lastRegisterMeta?.expectedProjectRoot && !isStandaloneSessionId(this.sessionId)) {
        await this.reregister(sentWith);
      }
      return this.request<T>(path, init, true);
    }

    if (
      res.status === 404 &&
      body?.code === "session_not_registered" &&
      path !== "/unregister" &&
      !isRetry &&
      !isStandaloneSessionId(this.sessionId)
    ) {
      // Daemon restarted (or the supervisor killed + respawned it on idle
      // shutdown). The session map is empty server-side; re-register and
      // retry exactly once. Guard against infinite recursion via isRetry.
      //
      // AA6.4 — refuse to silently rebind when the original register
      // didn't carry expectedProjectRoot. Without that binding, the
      // retry could land against a different daemon (port re-adoption
      // by another project's daemon) and silently bind to the wrong
      // project — breaks the Y3' guarantee. Production wrappers
      // (standalone.ts) always pass expectedProjectRoot; this guard
      // catches non-standalone callers (tests, future plugin entry
      // points, IDE extensions) that omit it.
      if (this.lastRegisterMeta && !this.lastRegisterMeta.expectedProjectRoot) {
        throw new Error(
          `[deepPairing] retry refused — register meta lacks expectedProjectRoot binding. ` +
          `Y3' protection requires the wrapper to declare which project it expects so the daemon can 403 on mismatch. ` +
          `Pass expectedProjectRoot to register() before issuing requests.`,
        );
      }
      await this.reregister(sentWith);
      // AA2 — notify the daemon (which broadcasts daemon_resumed to WS
      // clients) so the companion UI knows to refetch state. Fire-and-
      // forget — recovery shouldn't fail just because the broadcast
      // didn't land.
      void this.notifyRecovered();
      return this.request<T>(path, init, true);
    }

    const msg = body?.error ?? `request failed (${res.status})`;
    // H1-6 — carry the HTTP status + the daemon's structured `code` on the
    // thrown Error so the MCP handler wrapper can map a 413/body_too_large to a
    // friendly, actionable "payload too large" tool result instead of leaking a
    // raw JSON-RPC protocol error to the agent.
    const err = new Error(`[deepPairing] ${msg}`) as Error & { status?: number; code?: string; body?: unknown };
    err.status = res.status;
    if (typeof body?.code === "string") err.code = body.code;
    // #484 review — keep the structured body too: an outcome-returning call
    // (resolveDecisionAtomic) needs a refusal's payload, e.g. the winner.
    err.body = body;
    throw err;
  }

  /** Notify companion clients after recovery without starting another recovery
   * cycle. The shared request path supplies the bearer and project binding;
   * `isRetry` keeps this advisory call bounded. */
  private async notifyRecovered(): Promise<void> {
    try {
      await this.request("/recovered", { method: "POST" }, true);
    } catch (err) {
      console.error(
        `[deepPairing] session recovery succeeded, but the companion refresh notification failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  private async post<T = any>(path: string, body?: any): Promise<T> {
    return this.request<T>(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: body != null ? JSON.stringify(body) : undefined,
    });
  }

  private async get<T = any>(path: string): Promise<T> {
    return this.request<T>(path, {});
  }

  // --- Session lifecycle ---

  private reregistering: Promise<void> | undefined;
  private unregistering = false;

  /**
   * Coalesce recovery and reuse a sibling's completed registration only if
   * it belongs to the daemon we currently use. An older daemon can return
   * no registration token, so compare the successful registration itself.
   */
  private async reregister(sentWith: DaemonRegistration | undefined): Promise<void> {
    if (this.registration !== sentWith && this.isCurrentDaemon(this.registration)) return;
    if (this.reregistering) {
      await this.reregistering;
      if (this.registration !== sentWith && this.isCurrentDaemon(this.registration)) return;
    }
    // An in-flight request can reach recovery after unregister has finished.
    if (this.unregistering) throw new Error("[deepPairing] session registration is closing.");
    this.reregistering ??= this.register(this.lastRegisterMeta).finally(() => { this.reregistering = undefined; });
    await this.reregistering;
  }

  /**
   * Y3' — `expectedProjectRoot` is the directory the wrapper was spawned for.
   * The daemon refuses to register (403 project_mismatch) if its own
   * projectRoot doesn't match. Defends against the port-adoption footgun:
   * wrapper for project A connects to a daemon serving project B.
   */
  async register(meta?: {
    title?: string;
    label?: string;
    project?: string;
    expectedProjectRoot?: string;
    splitMode?: boolean;
  }): Promise<void> {
    this.unregistering = false;
    // CC6 — register() bypasses request() (it has its own 403 handling)
    // so add the X-Project-Hash header here too. Without this, the very
    // first call from the wrapper would skip the gate.
    // II1 — same story for the Bearer token: register() is itself an
    // internal route and the auth middleware sees it first, so the token
    // has to be on the very first call or the wrapper 401s before it
    // ever gets a chance to register.
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (this.projectHash) headers["X-Project-Hash"] = this.projectHash;
    let baseUrl = this.baseUrl;
    let bearer = this.authToken;
    if (bearer) headers["Authorization"] = `Bearer ${bearer}`;
    const body = JSON.stringify({ ...(meta ?? {}), ...(this.derivedLabelSet ? { derivedLabel: this.derivedLabel ?? null } : {}) });
    let res = await fetch(`${baseUrl}/register`, {
      method: "POST",
      headers,
      body,
    });
    // IV1 — register() also needs 401 recovery. When the 404-recovery
    // path in request() calls register() against a respawned daemon,
    // the wrapper's cached token is still stale until the rotate
    // succeeds — and register() is itself the first internal call
    // after the rotate-trigger. Re-read daemon.json and retry once
    // if we get 401 here; otherwise the recovery loop is incomplete.
    if (res.status === 401) {
      if (this.refreshAuthTokenFromDaemonInfo(bearer)) {
        baseUrl = this.baseUrl;
        bearer = this.authToken;
        if (bearer) headers["Authorization"] = `Bearer ${bearer}`;
        res = await fetch(`${baseUrl}/register`, {
          method: "POST",
          headers,
          body,
        });
      }
    }
    if (res.status === 403) {
      // AA2 — clear cached meta on project mismatch. Pre-AA2 the meta
      // was assigned BEFORE this throw, so a 403 cached the bad meta;
      // the next 404 retry would replay register() with that same bad
      // meta against the same wrong daemon and 403 again, in a loop.
      // Now the cache is only set on success (below), and a mismatch
      // explicitly clears any prior cached value so the wrapper can't
      // unintentionally resurrect a stale binding.
      if (this.isCurrentDaemon({ baseUrl, authToken: bearer })) this.lastRegisterMeta = undefined;
      const body = await res.json().catch(() => ({}));
      // DD4 — two 403 codes can fire here for the same root cause:
      //   - "project_mismatch" — /register's own check (expectedProjectRoot
      //     vs daemon projectRoot), with a rich `error` field.
      //   - "project_hash_mismatch" — the global X-Project-Hash middleware
      //     (CC6 stamps the hash on register itself). Fires FIRST, so the
      //     /register handler's nicer message is unreachable in CC6+
      //     daemon mode. Same root cause, different copy.
      // Branch on the code so the user-visible message is actually
      // actionable in both cases.
      const code = body.code ?? "project_mismatch";
      const explanation =
        code === "project_hash_mismatch"
          ? `The daemon on this port serves a different project. Either restart the wrapper to bind to the right daemon, or run \`${cliInvocation("doctor --fix")}\` to evict the squatter.`
          : (body.error ?? "Daemon serves a different project. Restart the wrapper.");
      throw new Error(
        `[deepPairing] Daemon project mismatch (${code}). ${explanation}`,
      );
    }
    if (!res.ok) {
      throw new Error(`[deepPairing] register failed (${res.status})`);
    }
    // #470 — adopt the issued registration (an older daemon issues none).
    const registered = await res.json().catch(() => ({})) as { registrationToken?: unknown };
    if (!this.isCurrentDaemon({ baseUrl, authToken: bearer })) return;
    this.registration = {
      baseUrl,
      authToken: bearer,
      token: typeof registered.registrationToken === "string" ? registered.registrationToken : undefined,
    };
    if (this.registration.token) this.hasHeldRegistrationToken = true;
    // AA2 — cache meta ONLY after a successful register. The recover path
    // in request() replays this on 404 session_not_registered.
    this.lastRegisterMeta = meta;
  }

  async renameSession(title: string): Promise<void> {
    await this.post("/rename", { title });
  }

  /**
   * #857 — replace the session's DERIVED display label (the Claude Code session
   * name) after registration. Sent as `derivedLabel` on every (re-)registration
   * so a daemon restart keeps it; the daemon ranks an explicit `label` above it.
   */
  async setSessionLabel(label: string | undefined): Promise<void> {
    // Desired state first: if this call triggers (or a later call needs) a
    // re-registration, it carries the newest derived label, never an older one.
    this.derivedLabel = label;
    this.derivedLabelSet = true;
    // isRetry=true: a label refresh never starts daemon or registration
    // recovery (a stopped or disposed wrapper must not re-register against a
    // lost daemon). The watcher retries it; the agent's own next call recovers
    // and replays this desired label.
    await this.request("/label", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ label: label ?? null }),
    }, true);
  }

  async unregister(): Promise<void> {
    this.unregistering = true;
    await this.post("/unregister");
  }

  /** Prepare a browser link without creating a live wrapper registration. */
  async openStandaloneReview(mode: "open" | "resume", expectedProjectRoot: string, signal: AbortSignal): Promise<{ endedAt?: string }> {
    let receipt: { sessionId: string; endedAt?: unknown };
    try {
      receipt = await this.request("/open-review", {
        method: "POST", signal, redirect: "error",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode, expectedProjectRoot }),
      }, true);
    } catch (err) {
      if (err instanceof Error && "status" in err && err.status === 404 && !("code" in err)) {
        throw new Error("The daemon does not support standalone reviews. Restart it with the current deepPairing version.");
      }
      throw err;
    }
    if (receipt?.sessionId !== this.sessionId) throw new Error("The daemon did not confirm the requested standalone session.");
    if (receipt.endedAt === undefined) return {};
    if (mode !== "resume" || typeof receipt.endedAt !== "string" || !Number.isFinite(Date.parse(receipt.endedAt))) {
      throw new Error("The daemon returned an invalid standalone review end time.");
    }
    return { endedAt: receipt.endedAt };
  }

  /** Submit a standalone proposal through the daemon's shared review checks. */
  async presentStandaloneOptions(expectedProjectRoot: string, operationId: string, args: Record<string, unknown>, signal: AbortSignal): Promise<ToolResult> {
    return this.request<ToolResult>("/present-options", {
      method: "POST", signal, redirect: "error",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ expectedProjectRoot, operationId, args }),
    }, true); // Never auto-register an agent wrapper on a route or transport error.
  }

  /** Submit a standalone HTML page through the daemon's shared presentPage() handler. */
  async presentStandalonePage(
    expectedProjectRoot: string,
    operationId: string,
    args: { title?: string; summary?: string; concept?: string } & ({ htmlBase64: string; path?: never } | { path: string; htmlBase64?: never }),
    signal: AbortSignal,
  ): Promise<ToolResult> {
    try {
      return await this.request<ToolResult>("/present-page", {
        method: "POST", signal, redirect: "error",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ expectedProjectRoot, operationId, args }),
      }, true); // Never auto-register an agent wrapper on a route or transport error.
    } catch (err) {
      if (err instanceof Error && "status" in err && err.status === 404 && !("code" in err)) {
        throw new Error("The daemon does not support standalone pages. Restart it with the current deepPairing version.");
      }
      throw err;
    }
  }

  async readStandaloneDecision(expectedProjectRoot: string, decisionId: string, signal: AbortSignal, waitMs?: number): Promise<StandaloneDecisionRead> {
    let result: StandaloneDecisionRead;
    try {
      result = await this.request("/read-decision", {
        method: "POST", signal, redirect: "error",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ expectedProjectRoot, decisionId, waitMs }),
      }, true);
    } catch (err) {
      if (err instanceof Error && "status" in err && err.status === 404 && !("code" in err)) {
        throw new Error("The daemon does not support reading standalone decisions. Restart it with the current deepPairing version.");
      }
      throw err;
    }
    if (result?.sessionId !== this.sessionId || result.decisionId !== decisionId) {
      throw new Error("The daemon did not confirm the requested standalone session and decision.");
    }
    return result;
  }

  async readStandalonePageFeedback(expectedProjectRoot: string, artifactId: string, signal: AbortSignal, waitMs?: number): Promise<StandalonePageFeedbackRead> {
    let result: StandalonePageFeedbackRead;
    try {
      result = await this.request("/read-page-feedback", {
        method: "POST", signal, redirect: "error",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ expectedProjectRoot, artifactId, ...(waitMs !== undefined ? { waitMs } : {}) }),
      }, true); // Do not register a wrapper or retry through one.
    } catch (err) {
      // The pre-wait route rejects waitMs through its strict Zod body schema.
      // Match only that legacy refusal, preserving other validation failures.
      if (waitMs !== undefined && err instanceof Error && "status" in err && err.status === 400 &&
        "code" in err && err.code === "validation_error" && err.message === '[deepPairing] Unrecognized key: "waitMs"') {
        throw new Error("The daemon does not support the standalone page feedback wait protocol. Restart it with the current deepPairing version.");
      }
      if (err instanceof Error && "status" in err && err.status === 404 && !("code" in err)) {
        throw new Error("The daemon does not support reading standalone page feedback. Restart it with the current deepPairing version.");
      }
      throw err;
    }
    if (result?.sessionId !== this.sessionId || result.artifact?.id !== artifactId) {
      throw new Error("The daemon did not confirm the requested standalone session and page.");
    }
    if (waitMs !== undefined) {
      const metadata = result as StandalonePageFeedbackRead & { waitStatus?: unknown; companionSeen?: unknown };
      if (typeof metadata.companionSeen !== "boolean" ||
        !["feedback_available", "timed_out", "companion_disconnected", "session_ended"].includes(metadata.waitStatus as string)) {
        throw new Error("The daemon does not support the standalone page feedback wait protocol. Restart it with the current deepPairing version.");
      }
    }
    return result;
  }

  async reviseStandalonePage(
    expectedProjectRoot: string, operationId: string, artifactId: string, htmlBase64: string, reason: string, signal: AbortSignal,
    ackCommentIds?: string[],
  ): Promise<ToolResult> {
    try {
      return await this.request<ToolResult>("/revise-page", {
        method: "POST", signal, redirect: "error",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ expectedProjectRoot, operationId, artifactId, htmlBase64, reason, ackCommentIds }),
      }, true);
    } catch (err) {
      if (err instanceof Error && "status" in err && err.status === 404 && !("code" in err)) {
        throw new Error("The daemon does not support standalone page revisions. Restart it with the current deepPairing version.");
      }
      throw err;
    }
  }

  async replyStandaloneComment(
    expectedProjectRoot: string, operationId: string, artifactId: string, commentId: string, answer: string, signal: AbortSignal,
  ): Promise<ToolResult> {
    try {
      return await this.request<ToolResult>("/reply-comment", {
        method: "POST", signal, redirect: "error",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ expectedProjectRoot, operationId, artifactId, commentId, answer }),
      }, true); // Never recover through an agent wrapper.
    } catch (err) {
      if (err instanceof Error && "status" in err && err.status === 404 && !("code" in err)) {
        throw new Error("The daemon does not support standalone comment replies. Restart it with the current deepPairing version.");
      }
      throw err;
    }
  }

  // --- Artifacts ---

  async createArtifact(params: CreateArtifactParams): Promise<Artifact> {
    const data = await this.post<{ artifact: Artifact }>("/artifacts", params);
    return data.artifact;
  }

  async renameArtifact(artifactId: string, title: string): Promise<void> {
    await this.post(`/artifacts/${artifactId}/rename`, { title });
  }

  // G1 (#198c) — proxy the withdraw reason stamp to the daemon's FileStore.
  async setRetractReason(artifactId: string, reason: string): Promise<void> {
    await this.post(`/artifacts/${artifactId}/retract-reason`, { reason });
  }

  async retireArtifact(input: RetirementInput): Promise<RetirementOutcome> {
    return this.post<RetirementOutcome>(`/artifacts/${input.artifactId}/retire`, input);
  }

  async updateArtifactStatus(
    artifactId: string,
    status: ArtifactStatus,
    reason?: import("../store/store-interface.js").StatusTransitionReason,
  ): Promise<void> {
    await this.post(`/artifacts/${artifactId}/status`, { status, reason });
  }

  async updatePlanProgress(
    artifactId: string,
    updates: Array<{ stepIndex: number; status: "pending" | "in_progress" | "done" | "skipped"; statusNote?: string }>,
    opts?: { skeletonVisuals?: unknown[]; skeletonReadAt?: number },
  ): Promise<Artifact | null> {
    const data = await this.post<{ artifact: Artifact | null }>(`/artifacts/${artifactId}/plan-progress`, {
      updates,
      ...(Array.isArray(opts?.skeletonVisuals) ? { skeletonVisuals: opts.skeletonVisuals } : {}),
      ...(typeof opts?.skeletonReadAt === "number" ? { skeletonReadAt: opts.skeletonReadAt } : {}),
    });
    return data?.artifact ?? null;
  }

  async getArtifacts(): Promise<Artifact[]> {
    const data = await this.get<{ artifacts: Artifact[] }>("/artifacts");
    return data.artifacts;
  }

  // V-fix — proxy the HUMAN-driven status-change drain to the daemon's
  // FileStore. In daemon mode check_feedback runs against THIS client, so
  // without these two the fix would never reach production.
  async getUnacknowledgedStatusChanges(): Promise<Artifact[]> {
    const data = await this.get<{ artifacts: Artifact[] }>("/artifacts/status-changes");
    return data.artifacts;
  }

  async acknowledgeStatusChanges(ids: string[]): Promise<void> {
    await this.post("/artifacts/status-changes/acknowledge", { ids });
  }

  // #680 slice 3 — proxy the file-watch notice acknowledgement (the notices
  // ride on the artifacts, read through getArtifacts).
  async acknowledgeFileWatchNotices(refs: FileWatchNoticeRef[]): Promise<void> {
    await this.post("/artifacts/file-watch/acknowledge", { refs });
  }

  // #176 (Option A) — proxy the render-failure DRAIN to the daemon's FileStore.
  // In daemon mode check_feedback runs against THIS client, so without these the
  // agent would never hear about a browser-reported broken diagram. There is no
  // record proxy: the browser POSTs failures to the daemon's PUBLIC route.
  async getUnacknowledgedRenderFailures(): Promise<RenderFailureRecord[]> {
    const data = await this.get<{ failures: RenderFailureRecord[] }>("/render-failures");
    return data.failures ?? [];
  }

  async acknowledgeRenderFailures(keys: Array<{ artifactId: string; visualId: string }>): Promise<void> {
    await this.post("/render-failures/acknowledge", { keys });
  }

  // #569 pilot task A (#553/#572) — proxy the worker-stop drain to the daemon's
  // FileStore, so the lead's check_feedback hears that a worker was stopped.
  async getUndeliveredWorkerStops(): Promise<WorkerStopBatch> {
    const data = await this.get<{ stops?: WorkerStop[]; notice?: string }>("/worker-stops");
    const stops = Array.isArray(data?.stops) ? data.stops : [];
    return typeof data?.notice === "string" ? { stops, notice: data.notice } : { stops };
  }

  async markWorkerStopsDelivered(ids: string[]): Promise<void> {
    await this.post("/worker-stops/delivered", { ids });
  }

  // --- Comments ---

  async addComment(params: AddCommentParams): Promise<Comment> {
    const data = await this.post<{ comment: Comment }>("/comments", params);
    return data.comment;
  }

  async getCommentsForArtifact(artifactId: string): Promise<Comment[]> {
    const data = await this.get<{ comments: Comment[] }>(`/artifacts/${artifactId}/comments`);
    return data.comments;
  }

  async getUnacknowledgedComments(): Promise<Comment[]> {
    const data = await this.get<{ comments: Comment[] }>("/comments/unacknowledged");
    return data.comments;
  }

  async acknowledgeComments(ids: string[], delivered?: CommentResolutionSnapshot[]): Promise<void> {
    await this.post("/comments/acknowledge", { ids, delivered });
  }

  async getComment(commentId: string): Promise<Comment | undefined> {
    const data = await this.get<{ comment: Comment | null }>(`/comments/${commentId}`);
    return data.comment ?? undefined;
  }

  async markCommentAnswered(commentId: string, answerCommentId: string): Promise<void> {
    await this.post(`/comments/${commentId}/answered`, { answerCommentId });
  }

  async updateCommentSuggestion(
    commentId: string,
    update: import("../store/store-interface.js").SuggestionUpdate,
  ): Promise<Comment | undefined> {
    const data = await this.post<{ comment: Comment | null }>(`/comments/${commentId}/suggestion`, update);
    return data.comment ?? undefined;
  }

  // --- G1 (#198b) — requests ---
  // The record + read paths are the browser's PUBLIC routes onto the daemon's
  // FileStore (the human composes; the agent-facing surfaces read pending
  // requests off getFullState().requests). Only the agent's serve-link is an
  // MCP-side mutation, so only markRequestServed is proxied here.
  async markRequestServed(requestId: string, artifactId: string): Promise<boolean> {
    const data = await this.post<{ linked?: boolean }>(`/requests/${requestId}/served`, { artifactId });
    return data?.linked ?? false;
  }

  /** F1 — fire-and-forget metric the daemon can't tap from its own broadcast
   *  (the wrapper's broadcast is a no-op in standalone). Never throws. */
  async recordMetric(event:
    | { kind: "preflight_block"; source: "session" | "team" }
    | { kind: "preflight_near_miss"; source: "session" | "team" }
  ): Promise<void> {
    try { await this.post(`/metrics`, event); } catch { /* telemetry — never break a tool call */ }
  }

  /**
   * Q2 — hand a REAL pre-flight block to the daemon. Same structural reason as
   * recordMetric above: the MCP server's `broadcast` is a no-op in standalone
   * (standalone.ts passes `noop`), so pre-Q2 a production block reached NO
   * WebSocket client at all — the hero toast the demo teaches you to expect
   * only ever fired for the demo. Routing it here makes the daemon fan the
   * `preflight_blocked` event out to attached tabs AND persist it to the
   * project block log, so the moment survives a closed browser and a reload.
   *
   * Fire-and-forget: a block is already correctly refused by the time we get
   * here, and surfacing must never be able to fail the refusal.
   */
  async recordPreflightBlock(event: unknown): Promise<void> {
    try { await this.post(`/preflight-block`, event); } catch { /* surfacing — never break a tool call */ }
  }

  /**
   * #470 — the daemon's one authoritative operation route (§7): a probe (no
   * admission) replays or completes a committed operation; with an admission
   * it claims the named allowances and creates the allowed snapshot. NOT a
   * grant: nothing reachable from this client can create an allowance (A1).
   * Transport errors propagate; the transparent retry re-sends the same
   * operationId, which the daemon replays.
   */
  async runStanceOperation(operationId: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.post(`/operations/${encodeURIComponent(operationId)}`, body);
  }

  /** #470 — read-only (§6 step 2): this registration's active allowances for
   *  a call fingerprint. Never consumes anything. */
  async inspectStanceExceptions(callFingerprint: string): Promise<{ candidates: Array<Record<string, unknown>>; inactive: Array<Record<string, unknown>> }> {
    return this.get(`/stance-exceptions?fingerprint=${encodeURIComponent(callFingerprint)}`);
  }

  async markCommentHumanResolved(commentId: string, resolvedAt?: string | null): Promise<boolean> {
    const result = await this.post<{ changed?: boolean; status: string }>(`/comments/${commentId}/mark-resolved`, { resolvedAt });
    return result.changed ?? (resolvedAt !== null && result.status === "resolved");
  }

  // --- Decisions ---

  async recordDecisionRequest(params: RecordDecisionParams): Promise<void> {
    await this.post("/decisions", params);
  }

  async resolveDecision(
    decisionId: string,
    optionId: string,
    reasoning?: string,
    prediction?: { confidence?: "low" | "medium" | "high"; predictedOutcome?: string },
  ): Promise<void> {
    await this.post(`/decisions/${decisionId}/resolve`, {
      optionId,
      reasoning,
      confidence: prediction?.confidence,
      predictedOutcome: prediction?.predictedOutcome,
    });
  }

  /**
   * #464 (Astra review) — the wrapper side of the atomic resolve: the daemon's
   * internal route runs FileStore.resolveDecisionAtomic, so the atomicity lives
   * there. Its typed refusals map back to outcomes (409 verdict_already_final →
   * conflict with the winner; 400 → invalid_option); a same-pick no-op is a
   * 200 alreadyResolved.
   */
  async resolveDecisionAtomic(
    decisionId: string,
    optionId: string,
    reasoning?: string,
    prediction?: { confidence?: "low" | "medium" | "high"; predictedOutcome?: string },
  ): Promise<DecisionResolveOutcome> {
    let res: { alreadyResolved?: boolean; resolution?: RecordedResolution; artifactId?: string };
    try {
      res = await this.post(
        `/decisions/${decisionId}/resolve`,
        { optionId, reasoning, confidence: prediction?.confidence, predictedOutcome: prediction?.predictedOutcome },
      );
    } catch (error) {
      // #484 review — the internal route's typed refusals are OUTCOMES of this
      // capability, not failures: map them back (with the winning resolution)
      // so a daemon-backed IStore behaves like FileStore. Anything else (lock
      // busy, review conflict, network) still throws.
      const e = error as { status?: number; code?: string; body?: Record<string, unknown> };
      // #492 — the closed-decision refusal is a typed outcome too.
      if (e?.status === 409 && e.code === "decision_closed") {
        const b = e.body ?? {};
        const status = b.currentStatus;
        const sup = b.supersededBy as { artifactId?: unknown; decisionId?: unknown } | undefined;
        return {
          kind: "closed",
          currentStatus: status === "superseded" || status === "retracted" || status === "obsolete" ? status : "obsolete",
          ...(typeof b.artifactId === "string" ? { artifactId: b.artifactId } : {}),
          ...(typeof b.successorStatus === "string" && !decisionCanAcceptAnswer(b.successorStatus)
            ? { successorStatus: b.successorStatus as DecisionNonAnswerableStatus } : {}),
          ...(sup && typeof sup.artifactId === "string"
            ? { supersededBy: { artifactId: sup.artifactId, ...(typeof sup.decisionId === "string" ? { decisionId: sup.decisionId } : {}) } }
            : {}),
        };
      }
      if (e?.status === 409 && e.code === "verdict_already_final") {
        const b = e.body ?? {};
        return {
          kind: "conflict",
          currentStatus: typeof b.currentStatus === "string" ? b.currentStatus : "approved",
          ...(typeof b.artifactId === "string" ? { artifactId: b.artifactId } : {}),
          ...(typeof b.at === "string" ? { at: b.at } : {}),
          ...(b.resolution && typeof (b.resolution as RecordedResolution).optionId === "string"
            ? { resolution: b.resolution as RecordedResolution } : {}),
        };
      }
      if (e?.status === 400 && e.code === "validation_error") return { kind: "invalid_option" };
      throw error;
    }
    return res?.alreadyResolved && res.resolution
      ? { kind: "same", resolution: res.resolution, ...(res.artifactId ? { artifactId: res.artifactId } : {}) }
      : { kind: "resolved", ...(res?.artifactId ? { artifactId: res.artifactId } : {}) };
  }

  /** #484 review — the daemon's internal route announces its own resolves (it
   *  owns the store and the mark), so a client-side caller has nothing to take. */
  async takeResolutionAnnouncement(_decisionId: string): Promise<ResolutionAnnouncement | null> {
    return null;
  }

  /** #484 review — the daemon settles its own writes (the internal route owns
   *  the flush); nothing to do client-side. */
  async settleResolution(_decisionId: string, _committed: boolean): Promise<void> {}

  /** #490 — the daemon reconciles its own partial writes. */
  async isResolutionDurable(_decisionId: string): Promise<boolean> {
    return false;
  }

  async getDecisionResponse(decisionId: string): Promise<{ optionId: string; reasoning?: string } | null> {
    const data = await this.get<{ response: any }>(`/decisions/${decisionId}/response`);
    return data.response ?? null;
  }

  async getPendingDecisions(): Promise<DecisionRecord[]> {
    const data = await this.get<{ decisions: DecisionRecord[] }>("/decisions/pending");
    return data.decisions;
  }

  async getDecision(decisionId: string): Promise<DecisionRecord | undefined> {
    const data = await this.get<{ decision: DecisionRecord | undefined }>(`/decisions/${decisionId}`);
    return data.decision;
  }

  async getResolvedDecisions(): Promise<DecisionRecord[]> {
    const data = await this.get<{ decisions: DecisionRecord[] }>("/decisions/resolved");
    return data.decisions;
  }

  /** #711 gate 1 — the daemon's exact-pick ledger path (it owns the store,
   *  the disk proof and the End admission). */
  async settleDecisionLedger(decisionId: string): Promise<DecisionLedgerSettlement> {
    return this.post<DecisionLedgerSettlement>(`/decisions/${decisionId}/ledger`);
  }

  async acknowledgeDecisions(decisionIds: string[]): Promise<void> {
    await this.post("/decisions/acknowledge", { ids: decisionIds });
  }

  // --- Plan Reviews ---

  async recordPlanReview(artifactId: string): Promise<void> {
    await this.post("/plan-reviews", { artifactId });
  }

  async resolvePlanReview(artifactId: string, verdict: "approved" | "revised" | "rejected", feedback?: string): Promise<void> {
    await this.post(`/plan-reviews/${artifactId}/resolve`, { verdict, feedback });
  }

  async getPlanReviewVerdict(artifactId: string): Promise<{ verdict: string; feedback?: string } | null> {
    const data = await this.get<{ verdict?: string; feedback?: string } | null>(`/plan-reviews/${artifactId}/verdict`);
    if (!data || !data.verdict) return null;
    return { verdict: data.verdict, feedback: data.feedback };
  }

  async getPendingPlanReviews(): Promise<PlanReviewRecord[]> {
    const data = await this.get<{ reviews: PlanReviewRecord[] }>("/plan-reviews/pending");
    return data.reviews;
  }

  // --- Engagement & Memory ---

  async recordArtifactReviewed(artifactId: string): Promise<void> {
    await this.post(`/artifacts/${artifactId}/reviewed`);
  }

  async getEngagementMetrics(): Promise<{
    avgReviewLatencyMs: number;
    commentDensity: number;
    approvalRate: number;
    reviewsByType: Record<string, { avgLatencyMs: number; count: number }>;
    highStakesDecisions?: number;
  }> {
    return this.get("/metrics");
  }

  // AA1 — typed-object signatures matching IStore. Wire shape unchanged
  // (the daemon's /memory/* routes already accepted this object).
  async recordRejectedApproach(params: {
    description: string;
    reason?: string;
    sourceArtifactId?: string;
    concept?: string;
  }): Promise<void> {
    await this.post("/memory/rejected", params);
  }

  /** #620/#625 — one daemon-side transaction (FileStore.addStance); returns the persisted row. */
  async addStance(params: AddStanceParams): Promise<AddStanceResult> {
    return this.post("/memory/stance", params);
  }

  async recordApprovedPattern(params: { description: string; concept?: string }): Promise<void> {
    await this.post("/memory/approved", params);
  }

  async overrideRejectedApproach(params: { description?: string; concept?: string }): Promise<{ retired: number }> {
    return this.post("/memory/override", params);
  }

  async getSessionMemory(): Promise<{ rejectedApproaches: RejectedApproach[]; approvedPatterns: string[] }> {
    return this.get("/memory");
  }

  // III8 — cross-project ledger publish opt-in. Proxies to the daemon
  // which delegates to the per-session FileStore.
  async setGlobalLedgerPublish(enabled: boolean): Promise<void> {
    await this.post("/memory/global-publish", { enabled });
  }

  async getGlobalLedgerPublish(): Promise<boolean> {
    const data = await this.get<{ enabled: boolean }>("/memory/global-publish");
    return data.enabled === true;
  }

  // --- Project context (guardrails + team preferences) ---

  async getProjectGuardrails(): Promise<Array<{ category: string; paths: string[]; rationale: string }>> {
    const data = await this.get<{ guardrails: Array<{ category: string; paths: string[]; rationale: string }> }>("/guardrails");
    return data.guardrails ?? [];
  }

  async getTeamPreferences(): Promise<TeamPreference[]> {
    const data = await this.get<{ preferences: TeamPreference[] }>("/team-preferences");
    return data.preferences ?? [];
  }

  // --- Preflight traces (Z1) ---
  // Y1' shipped trace persistence on FileStore but not on DaemonClient,
  // so the breadcrumb story silently broke in daemon mode. These two
  // wire it through to the new internal /preflight-traces routes.

  async recordPreflightTrace(artifactId: string, trace: PreflightTrace): Promise<void> {
    await this.post(`/preflight-traces/${artifactId}`, { trace });
  }

  async getPreflightTrace(artifactId: string): Promise<PreflightTrace | null> {
    const data = await this.get<{ trace: PreflightTrace | null }>(`/preflight-traces/${artifactId}`);
    return data.trace ?? null;
  }

  // --- Autonomy ---

  async setAutonomyLevel(level: "supervised" | "balanced" | "autonomous"): Promise<void> {
    await this.post("/autonomy", { level });
  }

  async getAutonomyLevel(): Promise<"supervised" | "balanced" | "autonomous"> {
    const data = await this.get<{ level: "supervised" | "balanced" | "autonomous" }>("/autonomy");
    return data.level;
  }

  // --- Detail Density (#139) ---

  async setDetailDensity(density: "rich" | "terse"): Promise<void> {
    await this.post("/detail-density", { density });
  }

  async getDetailDensity(): Promise<"rich" | "terse"> {
    const data = await this.get<{ density: "rich" | "terse" }>("/detail-density");
    return data.density;
  }

  // --- Explanation persona (the WHO axis) ---

  async setPersona(persona: "auto" | "fluent-engineer" | "new-to-this-code" | "stakeholder"): Promise<void> {
    await this.post("/persona", { persona });
  }

  async getPersona(): Promise<"auto" | "fluent-engineer" | "new-to-this-code" | "stakeholder"> {
    const data = await this.get<{ persona: "auto" | "fluent-engineer" | "new-to-this-code" | "stakeholder" }>("/persona");
    return data.persona;
  }

  // --- Feedback polling ---

  /**
   * AA2 — long-poll for human feedback. Pre-AA2 this hand-rolled `fetch`
   * and ignored the response status entirely, which silently swallowed
   * any failure (including the Z1-introduced 404 session_not_registered
   * when a daemon idle-shutdown lands mid-poll). Now routed through
   * `request()` so the auto-recover path fires; on AbortError (timeout)
   * we resolve cleanly instead of throwing — the agent's polling loop
   * will call check_feedback again.
   */
  async waitForFeedback(timeoutMs = 30000): Promise<void> {
    try {
      await this.request<unknown>(
        `/wait-feedback?timeout=${timeoutMs}`,
        { signal: AbortSignal.timeout(timeoutMs + 5000) },
      );
    } catch (err) {
      // Timeout or daemon-side cancellation is the EXPECTED end-of-poll
      // shape — the long-poll either resolved or hit its budget. Don't
      // throw at the caller; let them call check_feedback again.
      if (errorName(err) === "AbortError" || errorName(err) === "TimeoutError") return;
      // Anything else (network down, 5xx) bubbles up as a structured
      // [deepPairing] error from request().
      throw err;
    }
  }

  // --- Full state ---

  async getFullState() {
    return this.get("/state");
  }

  async getReviewPostState() {
    return this.get<Awaited<ReturnType<IStore["getReviewPostState"]>>>("/review-post-state");
  }

  /** R1 (#279) — proxy the posted-review stamp to the daemon's FileStore. The
   *  READ needs no proxy: the record rides getFullState above. NOT
   *  fire-and-forget — a swallowed failure here re-arms a duplicate post, so
   *  the caller awaits it before reporting success. */
  async recordPostedReview(record: import("../store/posted-reviews.js").PostedReviewRecord): Promise<void> {
    await this.post("/posted-reviews", record);
  }

  async forceFlush(): Promise<void> {
    await this.post("/flush");
  }

  // --- Cross-session reads (past sessions in the same project) ---

  /**
   * AA2 — sibling of request() for the daemon's project-public routes
   * (`/api/sessions`, `/api/search`). These aren't session-scoped so they
   * don't need the session_not_registered retry — but they DO need the
   * status check that the pre-AA2 hand-rolled fetches were missing. A
   * 5xx from the daemon used to flow back as `data.results === undefined`
   * and the caller fell back to `[]` silently. Now non-2xx throws.
   */
  private async requestPublic<T = any>(path: string): Promise<T> {
    // CC6 — same X-Project-Hash stamp on the public-route fetches. Today
    // these go through the same global middleware so the header is
    // belt-and-suspenders; if /api/ledger/digest or /api/sessions ever
    // moves under a hashed mount the call won't 403.
    const init: RequestInit = this.projectHash
      ? { headers: { "X-Project-Hash": this.projectHash } }
      : {};
    const res = await fetch(`http://localhost:${this.portFromBaseUrl()}${path}`, init);
    if (res.ok) return res.json();
    let body: any = {};
    try { body = await res.clone().json(); } catch {}
    const msg = body?.error ?? `request failed (${res.status})`;
    // H1-6 — carry the HTTP status + the daemon's structured `code` on the
    // thrown Error so the MCP handler wrapper can map a 413/body_too_large to a
    // friendly, actionable "payload too large" tool result instead of leaking a
    // raw JSON-RPC protocol error to the agent.
    const err = new Error(`[deepPairing] ${msg}`) as Error & { status?: number; code?: string; body?: unknown };
    err.status = res.status;
    if (typeof body?.code === "string") err.code = body.code;
    // #484 review — keep the structured body too: an outcome-returning call
    // (resolveDecisionAtomic) needs a refusal's payload, e.g. the winner.
    err.body = body;
    throw err;
  }

  /** List past sessions for this project. Uses the daemon's public /api/sessions. */
  async listPastSessions(): Promise<Array<{
    id: string;
    createdAt: string;
    lastActivity: string;
    summary: string;
    artifactCount: number;
    hasDecisions: boolean;
  }>> {
    const data = await this.requestPublic<{ sessions: any[] }>("/api/sessions");
    return data.sessions ?? [];
  }

  /** Load a specific past session's full state. */
  async loadPastSession(sessionId: string): Promise<any> {
    return this.requestPublic<any>(`/api/sessions/${encodeURIComponent(sessionId)}`);
  }

  /** Search across every session in the project. */
  async searchSessions(query: string, limit = 50): Promise<Array<{
    sessionId: string;
    sessionTitle: string;
    artifactId: string;
    artifactType: string;
    title: string;
    excerpt: string;
    score: number;
    matchedVia: string[];
  }>> {
    const params = new URLSearchParams({ q: query, limit: String(limit) });
    const data = await this.requestPublic<{ results: any[] }>(`/api/search?${params}`);
    return data.results ?? [];
  }

  /**
   * BB4 — agent-facing moat surface. Mirrors FileStore.getLedgerDigest by
   * fetching the same /api/ledger/digest endpoint the YourTaste drawer
   * uses, so a wrapper-mode agent can ask "what stances has this user
   * accumulated cross-project?" without spinning up its own FileStore.
   */
  async getLedgerDigest(): Promise<{
    shapedThisProject: number;
    nearMissesThisProject: number;
    blockedThisProject: number;
    sessionsTouched: number;
    topCitedStances: Array<{
      concept: string;
      source: "session" | "team";
      citationCount: number;
      // FF4 — passed through from the daemon's EE3 augmentation.
      globalCitationCount?: number;
      sampleArtifactId?: string;
      sampleSessionId?: string;
    }>;
    globalLedger: { concepts: number; projects: number; multiProjectConcepts: number };
  }> {
    return this.requestPublic("/api/ledger/digest");
  }

  private portFromBaseUrl(): number {
    // baseUrl = http://localhost:{port}/api/internal/sessions/{sessionId}
    const port = this.baseUrl.match(/localhost:(\d+)/)?.[1];
    return port ? parseInt(port, 10) : BASE_PORT;
  }
}
