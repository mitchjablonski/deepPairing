import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { performance } from "node:perf_hooks";
import { isStandaloneSessionForProject } from "../../standalone-session-id.js";

export const INVITATION_LIFETIME_MS = 10 * 60_000;
export const GRANT_LIFETIME_MS = 2 * 60 * 60_000;
const MAX_RECORDS = 256;
export const INVITATION_TOKEN = /^([a-f0-9]{32})\.([a-f0-9]{64})$/;
const PREVIEW_LIFETIME_MS = 5 * 60_000;
const UNKNOWN_DIGEST = Buffer.alloc(32);

type Binding<T extends object> = { sessionId: string; incarnation: T };
type Record<T extends object> = Binding<T> & { digest: Buffer; expiresAt: number };
type CredentialFailure = { status: "unauthorized" | "gone" };

interface GrantOptions<T extends object> {
  projectRoot: string;
  /** Return the exact, currently open standalone review instance, or nothing. */
  getOpenIncarnation: (sessionId: string) => T | undefined;
  now?: () => number;
}

function digest(secret: string): Buffer {
  return createHash("sha256").update(secret).digest();
}

/** One authority per daemon instance. Credential records live only in memory. */
export class RemoteReviewGrants<T extends object> {
  private readonly invitations = new Map<string, Record<T>>();
  private readonly grants = new Map<string, Record<T>>();
  private readonly previews = new Map<string, Binding<T> & { expiresAt: number }>();
  private readonly now: () => number;

  constructor(private readonly options: GrantOptions<T>) {
    // These deadlines only live in this process and must survive wall-clock adjustments.
    this.now = options.now ?? (() => performance.now());
  }

  issue(sessionId: string):
    | { status: "ok"; invitation: string }
    | { status: "unsupported" | "gone" | "capacity" } {
    if (!isStandaloneSessionForProject(sessionId, this.options.projectRoot)) return { status: "unsupported" };
    const incarnation = this.openIncarnation(sessionId);
    if (!incarnation) return { status: "gone" };

    const now = this.now();
    this.pruneExpired(this.invitations, now);
    this.pruneExpired(this.grants, now);
    if (this.invitations.size + this.grants.size >= MAX_RECORDS) return { status: "capacity" };
    const invitation = this.insert(this.invitations, { sessionId, incarnation }, now + INVITATION_LIFETIME_MS);
    return { status: "ok", invitation };
  }

  preview(sessionId: string): string | undefined {
    if (!isStandaloneSessionForProject(sessionId, this.options.projectRoot)) return;
    const incarnation = this.openIncarnation(sessionId);
    if (!incarnation) return;
    const now = this.now();
    for (const [ticket, record] of this.previews) {
      if (record.expiresAt <= now) this.previews.delete(ticket);
    }
    if (this.previews.size >= MAX_RECORDS) return;
    const ticket = randomBytes(16).toString("hex");
    this.previews.set(ticket, { sessionId, incarnation, expiresAt: now + PREVIEW_LIFETIME_MS });
    return ticket;
  }

  issueConfirmed(sessionId: string, ticket: string): ReturnType<RemoteReviewGrants<T>["issue"]> {
    const preview = this.previews.get(ticket);
    if (!preview || preview.sessionId !== sessionId) return { status: "gone" };
    this.previews.delete(ticket);
    if (preview.expiresAt <= this.now() || !this.isCurrent(preview)) return { status: "gone" };
    return this.issue(sessionId);
  }

  redeem(invitation: unknown):
    | { status: "ok"; grant: string }
    | CredentialFailure {
    const now = this.now();
    const match = this.match(this.invitations, invitation);
    if (!match) return { status: "unauthorized" };
    const { id, record } = match;
    // Consume before any other work. This entire handoff is synchronous.
    this.invitations.delete(id);
    if (record.expiresAt <= now || !this.isCurrent(record)) return { status: "gone" };

    return { status: "ok", grant: this.insert(this.grants, record, now + GRANT_LIFETIME_MS) };
  }

  authorize(grant: unknown): ({ status: "ok" } & Binding<T>) | CredentialFailure {
    const match = this.match(this.grants, grant);
    if (!match) return { status: "unauthorized" };
    const { id, record } = match;
    if (record.expiresAt <= this.now() || !this.isCurrent(record)) {
      this.grants.delete(id);
      return { status: "gone" };
    }
    return { status: "ok", sessionId: record.sessionId, incarnation: record.incarnation };
  }

  /** Unexpired operator access can keep a standalone daemon alive. Polling does not extend it. */
  hasLiveAccess(): boolean {
    const now = this.now();
    let active = false;
    for (const records of [this.previews, this.invitations, this.grants]) {
      for (const [id, record] of records) {
        if (record.expiresAt <= now || !this.isCurrent(record)) records.delete(id);
        else active = true;
      }
    }
    return active;
  }

  /** Drop preview confirmations, unredeemed invitations, and browser grants for a local review. */
  revoke(sessionId: string): void {
    for (const records of [this.previews, this.invitations, this.grants]) {
      for (const [id, record] of records) {
        if (record.sessionId === sessionId) records.delete(id);
      }
    }
  }

  private openIncarnation(sessionId: string): T | undefined {
    try {
      return this.options.getOpenIncarnation(sessionId);
    } catch {
      // An unreadable End marker is not evidence of an open review.
      return undefined;
    }
  }

  private isCurrent(binding: Binding<T>): boolean {
    return this.openIncarnation(binding.sessionId) === binding.incarnation;
  }

  private match(records: Map<string, Record<T>>, token: unknown): { id: string; record: Record<T> } | undefined {
    if (typeof token !== "string" || token.length !== 97) return;
    const parts = INVITATION_TOKEN.exec(token);
    if (!parts) return;
    const id = parts[1]!;
    const record = records.get(id);
    const matches = timingSafeEqual(digest(parts[2]!), record?.digest ?? UNKNOWN_DIGEST);
    if (matches && record) return { id, record };
  }

  private insert(records: Map<string, Record<T>>, binding: Binding<T>, expiresAt: number): string {
    let id: string;
    do { id = randomBytes(16).toString("hex"); } while (records.has(id));
    const secret = randomBytes(32).toString("hex");
    records.set(id, { sessionId: binding.sessionId, incarnation: binding.incarnation, digest: digest(secret), expiresAt });
    return id + "." + secret;
  }

  private pruneExpired(records: Map<string, Record<T>>, now: number): void {
    for (const [id, record] of records) {
      if (record.expiresAt <= now) records.delete(id);
    }
  }
}
