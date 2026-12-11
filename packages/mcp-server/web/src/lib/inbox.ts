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
  if (!Array.isArray(r.items)) return null;
  const items = r.items.map(normalizeItem).filter((i): i is InboxItem => i !== null);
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
 * The rows to show, grouped, with this tab's own answered items removed.
 *
 * `settledHere` is the set of this project's artifact ids the tab's LIVE store
 * already knows are no longer drafts: answering in this tab drops the row at
 * once, without waiting for the next poll.
 */
export function groupInbox(inbox: Inbox | null, settledHere: ReadonlySet<string> = new Set()): InboxGroups {
  const groups: InboxGroups = { blocking: [], review: [], offline: [] };
  if (!inbox) return groups;
  const rows = inbox.items.filter((i) => !(i.isSelf && settledHere.has(i.artifactId))).sort(compareInboxItems);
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
  const settled = listed.filter((i) => i.isSelf && settledHere.has(i.artifactId)).length;
  // Rows past the server's list cap are counted by totals.actionable but not
  // listed; keep them in the number.
  const unlisted = Math.max(0, inbox.totals.actionable - listed.length);
  return listed.length - settled + unlisted;
}

/** Distinct projects with an actionable item. */
export function actionableProjectCount(inbox: Inbox | null, settledHere: ReadonlySet<string> = new Set()): number {
  if (!inbox) return 0;
  const roots = new Set<string>();
  for (const i of inbox.items) {
    if (i.live && !i.demo && !(i.isSelf && settledHere.has(i.artifactId))) roots.add(i.projectRoot.toLowerCase());
  }
  return roots.size;
}

/** The first version with the focus view (#838) and `?artifact=` (#841). */
export const FOCUS_VIEW_MIN_VERSION = "0.1.84";

/** Plain MAJOR.MINOR.PATCH compare; prerelease/build suffixes are ignored. */
export function versionAtLeast(version: string | undefined, min: string): boolean {
  if (!version) return false;
  const parse = (v: string) => v.split(/[-+]/)[0]!.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const a = parse(version);
  const b = parse(min);
  for (let i = 0; i < 3; i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return d > 0;
  }
  return true;
}

export type InboxDestination =
  | { kind: "here"; href: string }
  | { kind: "peer"; href: string; focus: boolean }
  | { kind: "offline" };

/**
 * Where a row goes. Built ONLY from validated parts:
 *   - here:  a same-origin relative link (the caller prefers selecting it in
 *            place when the live store already has the artifact);
 *   - peer:  `http://localhost:<int port>/?session=…&artifact=…&view=focus`
 *            plus `project=<hash>` so the destination can refuse a port that
 *            has since been taken by a different project. An older daemon
 *            (no focus view) gets the full companion at the session;
 *   - offline: nothing — only a project's own daemon can take the answer.
 */
export function inboxDestination(item: InboxItem): InboxDestination {
  const session = `session=${encodeURIComponent(item.sessionId)}`;
  const artifact = `artifact=${encodeURIComponent(item.artifactId)}`;
  if (item.isSelf) return { kind: "here", href: `?${session}&${artifact}` };
  if (!item.live || !isValidPort(item.port)) return { kind: "offline" };
  const project = item.projectHash ? `&project=${encodeURIComponent(item.projectHash)}` : "";
  const origin = `http://localhost:${item.port}/`;
  if (versionAtLeast(item.version, FOCUS_VIEW_MIN_VERSION)) {
    return { kind: "peer", focus: true, href: `${origin}?${session}&${artifact}&view=focus${project}` };
  }
  // Pre-#841 daemons ignore ?artifact=; land on the session instead.
  return { kind: "peer", focus: false, href: `${origin}?${session}${project}` };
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
  if (ownHash && wanted !== ownHash) {
    params.delete("session");
    params.delete("artifact");
    params.delete("view");
    const rest = params.toString();
    return { mismatch: true, search: rest ? `?${rest}` : "" };
  }
  const rest = params.toString();
  return { mismatch: false, search: rest ? `?${rest}` : "" };
}
