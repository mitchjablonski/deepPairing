/**
 * #848 — the CROSS-PROJECT INBOX, client side: the wire types of
 * `GET /api/inbox` (server: src/store/inbox.ts) and the pure logic the
 * switcher renders. No DOM, no store — testable in the web-node project.
 *
 * EVERYTHING in the payload is UNTRUSTED. Titles, ids, session labels and
 * project names come from other projects' files; ports and versions come from
 * whatever answered the port sweep. So:
 *   - normalizeInbox drops any row whose fields are not the expected shape;
 *   - links are BUILT here from validated parts (literal `localhost`, an
 *     integer port, encoded ids) — a server-supplied URL is never followed;
 *   - the component renders every string as React text (no innerHTML).
 */

export type InboxTier = "blocking" | "review";

export interface InboxItem {
  artifactId: string;
  type: string;
  title: string;
  createdAt?: string;
  presentedBy?: string;
  stakes?: "low" | "medium" | "high";
  tier: InboxTier;
  possibleSecret?: boolean;
  projectRoot: string;
  projectName: string;
  projectHash: string;
  sessionId: string;
  sessionLabel?: string;
  live: boolean;
  port?: number;
  version?: string;
  isSelf: boolean;
  /** The server matched this row's live daemon by canonical identity, and
   *  that daemon guards deep links by project (see inboxDestination). */
  verified: boolean;
  demo?: boolean;
}

export interface InboxTotals {
  items: number;
  actionable: number;
  waitingOnAgent: number;
  projectsChecked: number;
  sessionsChecked: number;
  liveProjects: number;
  offlineProjects: number;
}

export interface Inbox {
  generatedAt: string;
  /**
   * The daemon served counts only: this page holds no companion credential
   * (the VS Code webview, or anything that isn't the served companion).
   * Rows are companion-only (#848 scope).
   */
  countsOnly?: boolean;
  items: InboxItem[];
  totals: InboxTotals;
  truncated?: number;
  degradedProjects?: string[];
}

const MAX_STR = 400;
const str = (v: unknown, max = MAX_STR): string | undefined =>
  typeof v === "string" && v.length > 0 && v.length <= max ? v : undefined;
const count = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);

/** A loopback port worth building a link to. */
export function isValidPort(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= 1024 && v <= 65535;
}

function normalizeItem(raw: unknown): InboxItem | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const artifactId = str(r.artifactId, 200);
  const sessionId = str(r.sessionId, 200);
  const type = str(r.type, 40);
  const projectRoot = str(r.projectRoot, 1024);
  const projectName = str(r.projectName, 200);
  if (!artifactId || !sessionId || !type || !projectRoot || !projectName) return null;
  const live = r.live === true && isValidPort(r.port);
  const item: InboxItem = {
    artifactId,
    sessionId,
    type,
    title: str(r.title) ?? "(untitled)",
    tier: r.tier === "blocking" ? "blocking" : "review",
    projectRoot,
    projectName,
    projectHash: typeof r.projectHash === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(r.projectHash) ? r.projectHash : "",
    live,
    isSelf: r.isSelf === true,
    verified: r.verified === true,
  };
  if (live) item.port = r.port as number;
  const createdAt = str(r.createdAt, 64);
  if (createdAt) item.createdAt = createdAt;
  const presentedBy = str(r.presentedBy, 80);
  if (presentedBy) item.presentedBy = presentedBy;
  if (r.stakes === "low" || r.stakes === "medium" || r.stakes === "high") item.stakes = r.stakes;
  if (r.possibleSecret === true) item.possibleSecret = true;
  const sessionLabel = str(r.sessionLabel, 300);
  if (sessionLabel) item.sessionLabel = sessionLabel;
  const version = typeof r.version === "string" && /^\d+\.\d+\.\d+/.test(r.version) && r.version.length <= 40 ? r.version : undefined;
  if (version) item.version = version;
  if (r.demo === true) item.demo = true;
  return item;
}

/** Fail-soft: an unreadable payload is null; a bad row is dropped, never fatal. */
export function normalizeInbox(raw: unknown): Inbox | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const countsOnly = r.scope === "counts";
  if (!countsOnly && !Array.isArray(r.items)) return null;
  const items = countsOnly ? [] : (r.items as unknown[]).map(normalizeItem).filter((i): i is InboxItem => i !== null);
  const t = (r.totals && typeof r.totals === "object" ? r.totals : {}) as Record<string, unknown>;
  const inbox: Inbox = {
    generatedAt: str(r.generatedAt, 64) ?? new Date(0).toISOString(),
    items,
    totals: {
      items: count(t.items),
      actionable: count(t.actionable),
      waitingOnAgent: count(t.waitingOnAgent),
      projectsChecked: count(t.projectsChecked),
      sessionsChecked: count(t.sessionsChecked),
      liveProjects: count(t.liveProjects),
      offlineProjects: count(t.offlineProjects),
    },
  };
  if (countsOnly) inbox.countsOnly = true;
  if (count(r.truncated) > 0) inbox.truncated = count(r.truncated);
  if (Array.isArray(r.degradedProjects)) {
    const names = r.degradedProjects.map((n) => str(n, 200)).filter((n): n is string => !!n);
    if (names.length) inbox.degradedProjects = names;
  }
  return inbox;
}

/** Live first, blocking before review, oldest first, then project, then id. */
export function compareInboxItems(a: InboxItem, b: InboxItem): number {
  return (
    Number(b.live) - Number(a.live) ||
    (a.tier === b.tier ? 0 : a.tier === "blocking" ? -1 : 1) ||
    (a.createdAt ?? "").localeCompare(b.createdAt ?? "") ||
    a.projectName.localeCompare(b.projectName) ||
    a.artifactId.localeCompare(b.artifactId)
  );
}

export interface InboxGroups {
  blocking: InboxItem[];
  review: InboxItem[];
  offline: InboxItem[];
}

/**
 * #848 (Sol) — the key for "this tab's live store already knows this item is
 * answered": (sessionId, artifactId), never the artifact id alone. Two workers
 * can hold the same short id, and a settled artifact in one session must not
 * hide another session's pending item.
 */
export function settledKey(sessionId: string, artifactId: string): string {
  return `${sessionId}\u0000${artifactId}`;
}

const isSettled = (i: InboxItem, settledHere: ReadonlySet<string>): boolean =>
  i.isSelf && settledHere.has(settledKey(i.sessionId, i.artifactId));

/**
 * The rows to show, grouped, with this tab's own answered items removed.
 *
 * `settledHere` holds `settledKey(sessionId, artifactId)` for this project's
 * artifacts the tab's LIVE store already knows are no longer drafts: answering
 * in this tab drops the row at once, without waiting for the next poll.
 */
export function groupInbox(inbox: Inbox | null, settledHere: ReadonlySet<string> = new Set()): InboxGroups {
  const groups: InboxGroups = { blocking: [], review: [], offline: [] };
  if (!inbox) return groups;
  const rows = inbox.items.filter((i) => !isSettled(i, settledHere)).sort(compareInboxItems);
  for (const i of rows) {
    if (!i.live) groups.offline.push(i);
    else if (i.tier === "blocking") groups.blocking.push(i);
    else groups.review.push(i);
  }
  return groups;
}

/**
 * THE amber number: what you can act on now. Live projects only, demo and
 * sample sessions excluded (a fresh `deeppairing demo` must not light it), and
 * this tab's settled items removed. Questions you asked never count.
 */
export function actionableCount(inbox: Inbox | null, settledHere: ReadonlySet<string> = new Set()): number {
  if (!inbox) return 0;
  const listed = inbox.items.filter((i) => i.live && !i.demo);
  const settled = listed.filter((i) => isSettled(i, settledHere)).length;
  // Rows past the server's list cap are counted by totals.actionable but not
  // listed; keep them in the number.
  const unlisted = Math.max(0, inbox.totals.actionable - listed.length);
  return listed.length - settled + unlisted;
}

/**
 * Distinct projects with an actionable item — or null when that can't be
 * known from the rows: a counts-only payload, or a capped list whose total
 * includes rows (and so maybe projects) that aren't listed. 60 rows of A plus
 * an unlisted one of B must not read "61 across 1 project" (#848, Sol);
 * callers say "your projects" instead.
 */
export function actionableProjectCount(inbox: Inbox | null, settledHere: ReadonlySet<string> = new Set()): number | null {
  if (!inbox) return 0;
  if (inbox.countsOnly) return null;
  const listed = inbox.items.filter((i) => i.live && !i.demo).length;
  if (inbox.totals.actionable > listed || (inbox.truncated ?? 0) > 0) return null;
  const roots = new Set<string>();
  for (const i of inbox.items) {
    // The server's canonical (path.resolve'd) root, compared exactly — never
    // case-folded: case-distinct Linux roots are distinct projects.
    if (i.live && !i.demo && !isSettled(i, settledHere)) roots.add(i.projectRoot);
  }
  return roots.size;
}

export type InboxDestination =
  | { kind: "here"; href: string }
  | { kind: "peer"; href: string }
  | { kind: "unverified" }
  | { kind: "offline" };

const VALID_HASH = /^[0-9a-f]{8}$/;

/**
 * Where a row goes. A link is built ONLY from validated parts, and only to a
 * VERIFIED destination:
 *   - here:  a same-origin relative link (the caller prefers selecting it in
 *            place when the live store already has the artifact);
 *   - peer:  `http://localhost:<int port>/?session=…&artifact=…&view=focus
 *            &project=<hash>` — only when the server verified the live daemon
 *            (canonical identity match + it refuses a deep link for another
 *            project) AND the hash is well formed. The destination re-checks
 *            `project=` before it binds anything (main.tsx);
 *   - unverified: live, but that daemon can't confirm the link (older daemon,
 *            identity not proven, malformed hash) — listed, not linked;
 *   - offline: nothing — only a project's own daemon can take the answer.
 * The inbox never writes to a peer: acting happens on the destination's own
 * review path.
 */
/** One row's identity across reads: project, worker (session), artifact. */
export function inboxRowKey(item: Pick<InboxItem, "projectRoot" | "sessionId" | "artifactId">): string {
  return `${item.projectRoot}::${item.sessionId}::${item.artifactId}`;
}

export function inboxDestination(item: InboxItem): InboxDestination {
  const session = `session=${encodeURIComponent(item.sessionId)}`;
  const artifact = `artifact=${encodeURIComponent(item.artifactId)}`;
  if (item.isSelf) return { kind: "here", href: `?${session}&${artifact}` };
  if (!item.live || !isValidPort(item.port)) return { kind: "offline" };
  if (!item.verified || !VALID_HASH.test(item.projectHash)) return { kind: "unverified" };
  return {
    kind: "peer",
    href: `http://localhost:${item.port}/?${session}&${artifact}&view=focus&project=${item.projectHash}`,
  };
}

/** Variant B's verb labels, borrowed into A (the design review's pick). */
export function askLabel(type: string): string {
  switch (type) {
    case "decision":
      return "Pick an option";
    case "plan":
      return "Approve or revise";
    case "changeset":
    case "code_change":
      return "Review the change";
    case "research":
      return "Review findings";
    default:
      return "Review";
  }
}

export function kindLabel(type: string): string {
  switch (type) {
    case "decision":
      return "Decision";
    case "plan":
      return "Plan";
    case "changeset":
      return "Changeset";
    case "code_change":
      return "Code change";
    case "spec":
      return "Spec";
    case "research":
      return "Findings";
    case "page":
      return "Page";
    default:
      return "Item";
  }
}

/** "now", "7m", "3h", "2d" — the inbox's compact age. */
export function inboxAge(iso: string | undefined, now: number = Date.now()): string {
  if (!iso) return "";
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "";
  const mins = Math.max(0, Math.floor((now - t) / 60_000));
  if (mins < 1) return "now";
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

/**
 * The destination check (#848, Sol): a peer link carries `project=<hash>`. If
 * the daemon that served this page has a DIFFERENT hash, the port was taken
 * over by another project between the sweep and the click — the session and
 * artifact ids would bind into the wrong project. Returns the search string to
 * keep (the deep-link params stripped) or null when nothing needs changing.
 */
export function checkProjectParam(search: string, ownHash: string | undefined | null): { mismatch: boolean; search: string } | null {
  const params = new URLSearchParams(search);
  const wanted = params.get("project");
  if (wanted === null) return null;
  params.delete("project");
  // Fail closed: a page that can't name its own project can't confirm it.
  if (!ownHash || wanted !== ownHash) {
    params.delete("session");
    params.delete("artifact");
    params.delete("view");
    const rest = params.toString();
    return { mismatch: true, search: rest ? `?${rest}` : "" };
  }
  const rest = params.toString();
  return { mismatch: false, search: rest ? `?${rest}` : "" };
}
