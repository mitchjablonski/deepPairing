import { randomBytes } from "node:crypto";

/** Ephemeral proof of an applied exact-session browser snapshot. A socket
 * opening (or merely receiving bytes) is never proof of hydration. */
export class CompanionPresence {
  private connections = new Map<string, { sessionId: string; hydrated: boolean; isOpen: () => boolean }>();
  private sessions = new Map<string, { companionSeen: boolean; disconnectedAt?: number }>();
  private listeners = new Map<string, Set<() => void>>();

  constructor(private readonly now: () => number = () => performance.now()) {}

  offer(sessionId: string, isOpen: () => boolean): string {
    const nonce = randomBytes(24).toString("hex");
    this.connections.set(nonce, { sessionId, hydrated: false, isOpen });
    return nonce;
  }

  acknowledge(sessionId: string, nonce: string): boolean {
    const connection = this.connections.get(nonce);
    if (!connection || connection.sessionId !== sessionId || !connection.isOpen()) return false;
    if (connection.hydrated) return true;
    connection.hydrated = true;
    this.sessions.set(sessionId, { companionSeen: true });
    this.notify(sessionId);
    return true;
  }

  close(nonce: string): void {
    const connection = this.connections.get(nonce);
    if (!connection) return;
    this.connections.delete(nonce);
    if (!connection.hydrated) return;
    if (!this.connected(connection.sessionId)) {
      this.sessions.set(connection.sessionId, { companionSeen: true, disconnectedAt: this.now() });
      this.notify(connection.sessionId);
    }
  }

  snapshot(sessionId: string): { companionSeen: boolean; connected: boolean; disconnectedAt?: number } {
    const state = this.sessions.get(sessionId);
    return { companionSeen: state?.companionSeen ?? false, connected: this.connected(sessionId),
      ...(state?.disconnectedAt !== undefined ? { disconnectedAt: state.disconnectedAt } : {}) };
  }

  subscribe(sessionId: string, listener: () => void): () => void {
    let set = this.listeners.get(sessionId);
    if (!set) this.listeners.set(sessionId, set = new Set());
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.listeners.delete(sessionId);
    };
  }

  private connected(sessionId: string): boolean {
    return [...this.connections.values()].some((entry) => entry.sessionId === sessionId && entry.hydrated);
  }

  private notify(sessionId: string): void {
    for (const listener of this.listeners.get(sessionId) ?? []) listener();
  }
}
