import type { FileWatchNoticeRef } from "@deeppairing/shared";
import type { FileStore } from "../store/file-store.js";
import { hasPageFeedback, readPageFeedbackWithNotices } from "./page-feedback.js";

export const MAX_PAGE_FEEDBACK_WAIT_MS = 30_000;
export const PAGE_FEEDBACK_DISCONNECT_GRACE_MS = 5_000;

export interface PageFeedbackPresence {
  snapshot(sessionId: string): { companionSeen: boolean; connected: boolean; disconnectedAt?: number };
  subscribe(sessionId: string, listener: () => void): () => void;
}

/** The transport supplies an exact-session hydrated companion registry. A
 * historical disconnect is irrelevant to a wait which starts without one. */
export async function waitForPageFeedback({ store, artifactId, deadline, signal, presence, isEnded, onWait, consumeNotice }: {
  store: FileStore;
  artifactId: string;
  deadline: number;
  signal: AbortSignal;
  presence?: PageFeedbackPresence;
  isEnded: () => boolean;
  onWait?: () => void;
  consumeNotice?: (ref: FileWatchNoticeRef) => "ok" | "ended" | "unadmitted";
}) {
  const sessionId = store.getSessionId();
  let companionSeen = presence?.snapshot(sessionId).connected ?? false;
  let disconnectedAt: number | undefined;
  let wake: AbortController | undefined;
  let startedWaiting = false;
  const observePresence = () => {
    const current = presence?.snapshot(sessionId);
    if (current?.connected) {
      companionSeen = true;
      // A late callback cannot undo a cutoff which already expired while
      // the event loop was busy. The earlier deadline still wins on resume.
      if (disconnectedAt === undefined || performance.now() < disconnectedAt + PAGE_FEEDBACK_DISCONNECT_GRACE_MS) {
        disconnectedAt = undefined;
      }
    } else if (companionSeen && disconnectedAt === undefined) {
      disconnectedAt = current?.disconnectedAt ?? performance.now();
    }
    wake?.abort();
  };
  const unsubscribe = presence?.subscribe(sessionId, observePresence);
  const cancel = () => wake?.abort();
  signal.addEventListener("abort", cancel);
  try {
    while (!signal.aborted) {
      // Durable End wins every terminal race and is rendered from disk by
      // the route, never from a possibly stale warm store.
      if (isEnded()) return { kind: "ended" as const, companionSeen };
      const now = performance.now();
      const available = hasPageFeedback(store, artifactId);
      const lossDeadline = disconnectedAt === undefined ? undefined : disconnectedAt + PAGE_FEEDBACK_DISCONNECT_GRACE_MS;
      const waitStatus = available ? "feedback_available" as const
        : now >= deadline && (lossDeadline === undefined || deadline <= lossDeadline) ? "timed_out" as const
        : lossDeadline !== undefined && now >= lossDeadline
          ? "companion_disconnected" as const : undefined;
      // Reserve the largest wait envelope even while waiting. Availability
      // is independent of truncation: omitted unread comments still count.
      const { result, fileWatchRef } = readPageFeedbackWithNotices(store, artifactId, {
        waitStatus: waitStatus ?? "companion_disconnected", companionSeen,
      });
      if (!result || result === "metadata_too_large") return { kind: "read" as const, result };
      if (waitStatus) {
        let consumedEndedResult: typeof result | undefined;
        if (fileWatchRef && consumeNotice) {
          // Capture the ended wording and its independent byte budget before
          // acknowledgement removes the refusal from subsequent reads.
          const endedResult = result.fileWatchRefused ? readPageFeedbackWithNotices(store, artifactId, {
            waitStatus: "session_ended", companionSeen,
          }, { ended: true }).result : undefined;
          // Its initial metadata envelope is smaller than the live wait's;
          // the existing reader fits all remaining fields within the cap.
          const consumed = consumeNotice(fileWatchRef);
          if (consumed === "ended") return { kind: "ended" as const, companionSeen };
          if (consumed === "ok" && endedResult && endedResult !== "metadata_too_large") consumedEndedResult = endedResult;
        }
        // The route must retain this exact bounded response if End commits
        // before its await resumes: the disk snapshot now marks it delivered.
        return { kind: "read" as const, result, consumedEndedResult };
      }
      if (!startedWaiting) {
        onWait?.();
        startedWaiting = true;
      }
      wake = new AbortController();
      // Read and arm synchronously. Presence and request cancellation share
      // this one abortable waiter, so there is no losing race subscription.
      const until = disconnectedAt === undefined ? deadline
        : Math.min(deadline, disconnectedAt + PAGE_FEEDBACK_DISCONNECT_GRACE_MS);
      await store.waitForFeedback(Math.max(1, Math.ceil(until - performance.now())), wake.signal, "review_end");
      wake = undefined;
    }
    return { kind: "aborted" as const };
  } finally {
    wake?.abort();
    unsubscribe?.();
    signal.removeEventListener("abort", cancel);
  }
}
