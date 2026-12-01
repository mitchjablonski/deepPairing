/**
 * #762 — the webview's write credential, as one verified daemon binding.
 *
 * Pure (no `vscode` import; fs, HTTP and environment are injected) so it is
 * unit-testable.
 *
 * The daemon injects its bearer token only into HTML it serves itself. The
 * VS Code view renders the extension's bundled copy, so writes there 401ed.
 * This module decides whether the extension may hand that view the token, and
 * which one.
 *
 * Boundary (agreed on #762):
 *  - Trusted LOCAL desktop VS Code only. A remote or forwarded workspace, the
 *    web UI, an untrusted workspace and the dev document get no credential and
 *    stay read-only, with a reason the companion can show.
 *  - Workspace folder, daemon identity, loopback destination, project hash and
 *    credential are selected together, from ONE daemon.json:
 *      1. the token comes from that daemon.json, or (III9, non-POSIX project
 *         dirs) the per-user token sidecar, accepted only when it names the
 *         same pid/port/projectRoot (the readDaemonInfo contract);
 *      2. `http://localhost:<port>/api/daemon-info` (the exact destination the
 *         view's requests go to) must report the same pid, startedAt,
 *         projectRoot and project hash;
 *      3. daemon.json is re-read afterwards and must still name that daemon.
 *    Any mismatch (stale file, another daemon on the port, a restart mid-way)
 *    means no credential. One daemon's token is never paired with another
 *    port or daemon.
 *  - The result is delivered only as escaped, non-executable JSON in the
 *    production document's <head> (see webviewAuthTag), never in the CSP,
 *    URLs, logs, storage or bridge messages.
 */
import * as crypto from "crypto";
import * as path from "path";

/** The <head> element carrying the binding. Matches the companion's
 *  lib/webviewAuth.ts. */
export const WEBVIEW_AUTH_ELEMENT_ID = "deeppairing-webview-auth";

/** Why the view gets no credential. */
export type WritesUnavailableReason =
  | "remote" // remote or forwarded workspace, or the web UI
  | "untrusted" // workspace not trusted
  | "dev" // development document
  | "no-daemon" // no daemon.json for the followed daemon
  | "no-credential" // the daemon's token could not be read
  | "credential-rejected" // the verified daemon answered 401 to the token
  | "unverified"; // the daemon at the port is not the one daemon.json names

export interface DaemonDiscovery {
  /** The daemon.json this came from. */
  file: string;
  pid: number;
  port: number;
  startedAt: string;
  projectRoot: string;
  authToken?: string;
  mtimeMs: number;
}

export interface VerifiedBinding {
  origin: string;
  port: number;
  pid: number;
  startedAt: string;
  projectRoot: string;
  projectHash: string;
  token: string;
}

export type BindingResult =
  | { kind: "bound"; binding: VerifiedBinding }
  /** `probeFailed`: /api/daemon-info gave NO response (timeout, refused),
   *  and a fresh read AFTER the probe confirmed daemon.json and the token
   *  still name `identity`. Not evidence of another daemon, so the provider
   *  keeps an existing binding for that exact identity (see keepBinding). An
   *  answered response that fails verification never sets this. */
  | { kind: "unavailable"; reason: WritesUnavailableReason; probeFailed?: BindingIdentity };

/** A daemon identity plus a token fingerprint (never the token). */
export interface BindingIdentity {
  pid: number;
  port: number;
  startedAt: string;
  projectRoot: string;
  tokenFingerprint: string;
}

export interface BindingContext {
  /** `vscode.env.remoteName` (undefined for a local window). */
  remoteName: string | undefined;
  /** `vscode.env.uiKind === UIKind.Web`. */
  webUi: boolean;
  /** `vscode.workspace.isTrusted`. */
  trusted: boolean;
  /** The development document (DEEPPAIRING_DEV). */
  dev: boolean;
}

export interface TokenSidecar {
  authToken?: unknown;
  pid?: unknown;
  port?: unknown;
  projectRoot?: unknown;
}

export interface BindingDeps {
  /** Re-read and parse a daemon.json (null when gone or invalid). */
  readDiscovery(file: string): DaemonDiscovery | null;
  /** Every candidate token sidecar for a project root, in preference order,
   *  each already checked to be a regular file this user owns. */
  readSidecars(projectRoot: string): TokenSidecar[];
  /** GET http://localhost:<port>/api/daemon-info. Resolves to the answered
   *  status and parsed body (body null when not JSON), or to null (or
   *  rejects) when there was no response at all: timeout, refused. */
  fetchDaemonInfo(port: number): Promise<{ status: number; body: unknown } | null>;
  /** #765 — one authenticated, side-effect-free request with the candidate
   *  token to the verified daemon (`GET /api/files` with no `path`: the
   *  bearer gate answers 401 before the handler, which then answers 400 for
   *  the missing path, reading nothing). Resolves to the answered status, or
   *  null (or rejects) on no response at all. */
  probeToken(port: number, token: string, projectHash: string): Promise<{ status: number } | null>;
  /** #766 review — does the refresh that asked still own the provider's
   *  current selection (generation, chosen daemon.json)? Checked right
   *  before the authenticated request is dispatched. Absent: always true. */
  isCurrent?(): boolean;
}

/** Same derivation as the daemon (project-root.ts `projectHashOf`). */
export function projectHashOf(projectRoot: string): string {
  return crypto.createHash("sha256").update(projectRoot).digest("hex").slice(0, 8);
}

/** Where the daemon may have put its token sidecar (token.ts
 *  `tokenSidecarPath`): `$XDG_RUNTIME_DIR/deeppairing` when that is an
 *  absolute directory, else `<tmpdir>/deeppairing`. The extension host's
 *  environment can differ from the daemon's, so both are candidates; the
 *  pid/port/projectRoot guard and the HTTP identity check reject a stale one. */
export function sidecarCandidates(projectRoot: string, xdgRuntimeDir: string | undefined, tmpdir: string): string[] {
  const name = `${projectHashOf(projectRoot)}.json`;
  const out: string[] = [];
  const xdg = xdgRuntimeDir?.trim();
  if (xdg && path.isAbsolute(xdg)) out.push(path.join(xdg, "deeppairing", name));
  out.push(path.join(tmpdir, "deeppairing", name));
  return out;
}

/** A daemon port, or null. */
function validPort(port: unknown): number | null {
  return typeof port === "number" && Number.isInteger(port) && port > 0 && port <= 65535 ? port : null;
}

/** The daemon mints 32 random bytes as hex; accept a plain bounded token. */
export function validToken(token: unknown): token is string {
  return typeof token === "string" && /^[A-Za-z0-9_-]{32,256}$/.test(token);
}

/** Parse a daemon.json body. Every identity field is required: a file
 *  without them cannot be verified and gets no credential. */
export function parseDiscovery(raw: unknown, file: string, mtimeMs: number): DaemonDiscovery | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const port = validPort(r.port);
  if (port === null) return null;
  if (typeof r.pid !== "number" || !Number.isInteger(r.pid) || r.pid <= 0) return null;
  if (typeof r.startedAt !== "string" || !r.startedAt) return null;
  if (typeof r.projectRoot !== "string" || !r.projectRoot) return null;
  return {
    file, port, pid: r.pid, startedAt: r.startedAt, projectRoot: r.projectRoot, mtimeMs,
    ...(validToken(r.authToken) ? { authToken: r.authToken } : {}),
  };
}

/** Why this VS Code context may not hold a credential at all, or null. */
export function contextGate(ctx: BindingContext): WritesUnavailableReason | null {
  if (ctx.dev) return "dev";
  if (ctx.remoteName !== undefined || ctx.webUi) return "remote";
  if (!ctx.trusted) return "untrusted";
  return null;
}

function sameDaemon(a: DaemonDiscovery, b: DaemonDiscovery): boolean {
  return a.pid === b.pid && a.port === b.port && a.startedAt === b.startedAt && a.projectRoot === b.projectRoot;
}

/** The token for exactly this daemon: daemon.json's own, else the first
 *  sidecar candidate that names the same daemon (a stale file in one
 *  location must not hide the live one in the other). */
export function tokenFor(d: DaemonDiscovery, deps: Pick<BindingDeps, "readSidecars">): string | null {
  if (d.authToken) return d.authToken;
  for (const s of deps.readSidecars(d.projectRoot)) {
    if (!validToken(s.authToken)) continue;
    if (s.pid !== undefined && s.pid !== d.pid) continue;
    if (s.port !== undefined && s.port !== d.port) continue;
    if (s.projectRoot !== undefined && s.projectRoot !== d.projectRoot) continue;
    return s.authToken;
  }
  return null;
}

export function tokenFingerprint(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex").slice(0, 16);
}

function identityOf(d: DaemonDiscovery, token: string): BindingIdentity {
  return { pid: d.pid, port: d.port, startedAt: d.startedAt, projectRoot: d.projectRoot, tokenFingerprint: tokenFingerprint(token) };
}

function sameIdentity(a: BindingIdentity, b: BindingIdentity): boolean {
  return a.pid === b.pid && a.port === b.port && a.startedAt === b.startedAt &&
    a.projectRoot === b.projectRoot && a.tokenFingerprint === b.tokenFingerprint;
}

export function boundIdentity(b: VerifiedBinding): BindingIdentity {
  return { pid: b.pid, port: b.port, startedAt: b.startedAt, projectRoot: b.projectRoot, tokenFingerprint: tokenFingerprint(b.token) };
}

/**
 * #764 review — may the current document keep its credential while a
 * refresh for `chosen` is in flight? Only if `chosen` (just discovered)
 * still names the bound daemon with the same token. A known change (new
 * pid/startedAt/root/port, a different or missing token, the file gone)
 * must withdraw BEFORE awaiting any probe. True when nothing is bound.
 */
export function bindingStillCurrent(
  current: BindingResult,
  chosen: DaemonDiscovery | null,
  deps: Pick<BindingDeps, "readSidecars">,
): boolean {
  if (current.kind !== "bound") return true;
  if (!chosen) return false;
  const token = tokenFor(chosen, deps);
  return token !== null && sameIdentity(identityOf(chosen, token), boundIdentity(current.binding));
}

function identityVerified(answer: { status: number; body: unknown }, chosen: DaemonDiscovery, projectHash: string): boolean {
  if (answer.status < 200 || answer.status >= 300 || !answer.body || typeof answer.body !== "object") return false;
  const i = answer.body as Record<string, unknown>;
  return i.pid === chosen.pid && i.startedAt === chosen.startedAt &&
    i.projectRoot === chosen.projectRoot && i.projectHash === projectHash;
}

/** Select and verify the binding for the followed daemon. */
export async function resolveBinding(
  chosen: DaemonDiscovery | null,
  ctx: BindingContext,
  deps: BindingDeps,
  /** #766 review — the identity of the binding the document already holds,
   *  if any. When the discovery and token still match it exactly, the token
   *  was already accepted by this very daemon process (its token never
   *  changes), so the authenticated probe is skipped: a 30 s heartbeat no
   *  longer re-sends the bearer or logs a 401 each time. */
  accepted?: BindingIdentity,
): Promise<BindingResult> {
  const gate = contextGate(ctx);
  if (gate) return { kind: "unavailable", reason: gate };
  if (!chosen) return { kind: "unavailable", reason: "no-daemon" };
  const token = tokenFor(chosen, deps);
  if (!token) return { kind: "unavailable", reason: "no-credential" };
  const projectHash = projectHashOf(chosen.projectRoot);

  let answer: { status: number; body: unknown } | null;
  try {
    answer = await deps.fetchDaemonInfo(chosen.port);
  } catch {
    answer = null;
  }

  // #765 — the identity answered and verified: check that this daemon
  // accepts the token before reporting "bound" (a wrong token used to leave
  // the view claiming it could write while every write 401ed).
  const identityOk = answer !== null && identityVerified(answer, chosen, projectHash);
  let tokenAnswer: { status: number } | null = null;
  if (identityOk && accepted && sameIdentity(accepted, identityOf(chosen, token))) {
    tokenAnswer = { status: 400 }; // already accepted by this daemon process
  } else if (identityOk) {
    // #766 review — the identity request was awaited: before the bearer goes
    // out, make sure this refresh still owns the selection and daemon.json
    // still names this daemon with this token. Otherwise send nothing.
    if (deps.isCurrent && !deps.isCurrent()) return { kind: "unavailable", reason: "unverified" };
    const pre = deps.readDiscovery(chosen.file);
    if (!pre || !sameDaemon(pre, chosen) || tokenFor(pre, deps) !== token) return { kind: "unavailable", reason: "unverified" };
    try {
      tokenAnswer = await deps.probeToken(chosen.port, token, projectHash);
    } catch {
      tokenAnswer = null;
    }
  }

  // #767 — the port may have changed owners after the identity response.
  // A 401 alone cannot distinguish a rejected credential from a replacement
  // daemon. Recheck identity without resending the bearer, only on rejection.
  if (tokenAnswer?.status === 401) {
    if (deps.isCurrent && !deps.isCurrent()) return { kind: "unavailable", reason: "unverified" };
    let rejectionPeer: { status: number; body: unknown } | null;
    try {
      rejectionPeer = await deps.fetchDaemonInfo(chosen.port);
    } catch {
      rejectionPeer = null;
    }
    if (!rejectionPeer || !identityVerified(rejectionPeer, chosen, projectHash) ||
      (deps.isCurrent && !deps.isCurrent())) return { kind: "unavailable", reason: "unverified" };
    // The fresh discovery/token read below must happen after this recheck too.
  }

  // #764 review — after the probes, success or not, re-read daemon.json AND
  // the token: a restart, rotation or removal during the requests must not
  // publish (or retain) the token captured before them.
  const again = deps.readDiscovery(chosen.file);
  const againToken = again ? tokenFor(again, deps) : null;
  if (!again || !sameDaemon(again, chosen) || againToken !== token) return { kind: "unavailable", reason: "unverified" };

  // No response at all: not evidence either way (see keepBinding).
  if (!answer) return { kind: "unavailable", reason: "unverified", probeFailed: identityOf(chosen, token) };
  // An answer that doesn't verify (non-OK, not JSON, another daemon or
  // project) withdraws.
  if (!identityOk) return { kind: "unavailable", reason: "unverified" };
  // The token probe got no response: the same silence rule.
  if (!tokenAnswer) return { kind: "unavailable", reason: "unverified", probeFailed: identityOf(chosen, token) };
  if (tokenAnswer.status === 401) return { kind: "unavailable", reason: "credential-rejected" };
  // Accepted: past the bearer gate, the handler refuses the missing path.
  if (tokenAnswer.status !== 400) return { kind: "unavailable", reason: "unverified" };

  return {
    kind: "bound",
    binding: {
      origin: `http://localhost:${chosen.port}`,
      port: chosen.port, pid: chosen.pid, startedAt: chosen.startedAt,
      projectRoot: chosen.projectRoot, projectHash, token,
    },
  };
}

/**
 * #762 review — should an existing binding survive this result? Only when the
 * probe got NO response and the fresh post-probe read (carried in
 * `probeFailed`) names exactly the bound daemon and token. A restart, a
 * rotated or removed token, a removed file, or an answered response that
 * fails verification withdraws. Without this, one slow heartbeat probe
 * reloaded the document twice.
 */
export function keepBinding(current: BindingResult, next: BindingResult): boolean {
  if (current.kind !== "bound" || next.kind !== "unavailable" || !next.probeFailed) return false;
  return sameIdentity(next.probeFailed, boundIdentity(current.binding));
}

/** A probe failure that means nothing answered: the timeout fired, or the
 *  connection was refused. Anything else (redirect, TLS, protocol error, an
 *  unclassified rejection) is not proof of silence. */
export function isNoResponseError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const name = (err as { name?: unknown }).name;
  if (name === "TimeoutError" || name === "AbortError") return true;
  const code = ((err as { cause?: { code?: unknown } }).cause)?.code;
  return code === "ECONNREFUSED";
}

/** The binding a document naming `port` may carry: a bound result only for
 *  that exact port, never another daemon's. */
export function bindingForDocument(binding: BindingResult, port: number | null): BindingResult {
  if (binding.kind !== "bound") return binding;
  return binding.binding.port === port ? binding : { kind: "unavailable", reason: "unverified" };
}

/** Identity of a result, for "did the document's binding change?". Holds a
 *  token fingerprint, not the token. */
export function bindingKey(r: BindingResult): string {
  if (r.kind === "unavailable") return `unavailable:${r.reason}`;
  const b = r.binding;
  return `bound:${b.origin}:${b.pid}:${b.startedAt}:${b.projectHash}:${tokenFingerprint(b.token)}`;
}

/** JSON safe inside an HTML <script> element (no `</script>`, no comment or
 *  CDATA openers, no line separators that break JS parsers). */
export function escapeJsonForHtml(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

/** The <head> tag for the production document: non-executable JSON (a
 *  `type="application/json"` script is never run, so the CSP's script-src is
 *  unchanged). Only a bound result carries the token; otherwise the reason. */
export function webviewAuthTag(r: BindingResult): string {
  const payload = r.kind === "bound"
    ? { origin: r.binding.origin, projectHash: r.binding.projectHash, token: r.binding.token }
    : { writes: "unavailable", reason: r.reason };
  return `<script type="application/json" id="${WEBVIEW_AUTH_ELEMENT_ID}">${escapeJsonForHtml(payload)}</script>`;
}
