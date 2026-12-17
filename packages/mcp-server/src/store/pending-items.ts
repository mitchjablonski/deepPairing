import type { Artifact } from "@deeppairing/shared";
import { isDraftAwaitingReview } from "../mcp/tools/types.js";

/**
 * #848 — one artifact that is waiting on the human, as the cross-project inbox
 * lists it. Derived (never stored): the SAME predicate as the daemon's
 * pendingCount and the bank's needs-you count (isDraftAwaitingReview), so the
 * inbox, the switcher count and the bank can never disagree about membership.
 *
 * Titles and ids come from another project's files, so they are UNTRUSTED:
 * capped here, rendered as text only by the companion.
 */
export interface BankPendingItem {
  artifactId: string;
  type: string;
  title: string;
  createdAt?: string;
  /** The worker label (`presentedBy`) when the agent set one. */
  presentedBy?: string;
  /** Decisions only. */
  stakes?: "low" | "medium" | "high";
  /** "blocking": an agent stops for it (decision, plan, changeset, code change,
   *  delegate brief). "review": a verdict is owed but nothing waits on it. */
  tier: "blocking" | "review";
  /** The artifact carries a possible-secret warning. A label, never a filter. */
  possibleSecret?: true;
}

export const INBOX_TITLE_MAX = 240;
const ID_MAX = 200;

/** Mirrors web/src/lib/attention.ts BLOCKING_REVIEW plus `decision` (tier 0). */
const BLOCKING_TYPES = new Set(["decision", "plan", "changeset", "code_change"]);

/**
 * The delegate-brief marker: a spec whose `context` has the headed
 * `Review: packet|line-by-line` line. Same regex as web/src/lib/governingBrief.ts
 * parseReviewMode — a brief gates the build, so it is blocking (#594).
 */
const REVIEW_LINE = /^Review:[ \t]*(packet|line-by-line)[ \t]*\r?$/im;

export function isDelegateBrief(a: Pick<Artifact, "type" | "content">): boolean {
  if (a.type !== "spec") return false;
  const context = (a.content as { context?: unknown } | null | undefined)?.context;
  return typeof context === "string" && context.length > 0 && REVIEW_LINE.test(context);
}

/** Someone else's PR: the verdict is an opinion, so no agent stops for it.
 *  Mirrors web/src/lib/attention.ts isExternalChangeset. */
function isExternalChangeset(a: Pick<Artifact, "type" | "content">): boolean {
  return a.type === "changeset" && (a.content as { reviewIntent?: unknown } | null | undefined)?.reviewIntent === "external";
}

function capped(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
}

/** Null when the artifact is not awaiting the human (or has no usable id). */
export function pendingItemOf(a: Artifact): BankPendingItem | null {
  if (!isDraftAwaitingReview(a)) return null;
  const artifactId = typeof a.id === "string" && a.id.length > 0 && a.id.length <= ID_MAX ? a.id : null;
  if (!artifactId) return null;
  const item: BankPendingItem = {
    artifactId,
    type: String(a.type),
    title: capped(a.title, INBOX_TITLE_MAX) ?? "(untitled)",
    tier: (BLOCKING_TYPES.has(String(a.type)) && !isExternalChangeset(a)) || isDelegateBrief(a) ? "blocking" : "review",
  };
  if (typeof a.createdAt === "string") item.createdAt = a.createdAt;
  const worker = capped((a as { presentedBy?: unknown }).presentedBy, 80);
  if (worker) item.presentedBy = worker;
  if (a.type === "decision") {
    const s = (a.content as { stakes?: unknown } | null | undefined)?.stakes;
    if (s === "low" || s === "medium" || s === "high") item.stakes = s;
  }
  if (((a as { secretWarnings?: unknown[] }).secretWarnings?.length ?? 0) > 0) item.possibleSecret = true;
  return item;
}

export function pendingItemsOf(artifacts: readonly Artifact[]): BankPendingItem[] {
  const out: BankPendingItem[] = [];
  for (const a of artifacts) {
    try {
      const item = pendingItemOf(a);
      if (item) out.push(item);
    } catch {
      // One malformed record must not cost the session its other items.
    }
  }
  return out;
}
