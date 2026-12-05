/**
 * #773 — standalone `read-page-feedback` reports refused watched saves
 * (`fileWatch.refused`) once, matching MCP `check_feedback` and closed-artifact
 * semantics, and wakes `--wait-ms` on an open refused version.
 *
 * Fakes, not mocks: real `createDaemon` and Hono routes, real `FileStore` on
 * temp projects, real files, and a fake directory watcher (`pageWatch` seam).
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { PAGE_FILE_WATCH_LIMITS, PAGE_HTML_MAX_BYTES, readFileWatch } from "@deeppairing/shared";
import { withGlobalStore } from "../../__tests__/global-store-fixture.js";
import { projectHashOf } from "../../project-root.js";
import { createStandaloneSessionId } from "../../standalone-session-id.js";
import { FileStore } from "../../store/file-store.js";
import { createDaemon, type Daemon } from "../create-daemon.js";
import { hasPageFeedback, MAX_RESPONSE_BYTES, readPageFeedback } from "../page-feedback.js";

const b64 = (html: string) => Buffer.from(html).toString("base64");

const until = async (cond: () => boolean, ms = 2_000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
};

function fixture() {
  const fx = withGlobalStore("dp-cli-refused-watch-");
  const root = fx.dir;
  const sessionId = createStandaloneSessionId(root);
  const daemons: Daemon[] = [];
  const watchers: Array<{ dir: string; fire: (name: string) => void; closed: boolean }> = [];
  const start = () => {
    const daemon = createDaemon({
      projectRoot: root,
      authToken: "test-token",
      log: () => {},
      exitProcess: () => {},
      releaseListenSocket: () => {},
      env: {},
      pageWatch: {
        watch: (dir, listener) => {
          const w = { dir, closed: false, fire: (name: string) => { if (!w.closed) listener("change", name); } };
          watchers.push(w);
          return { close: () => { w.closed = true; } };
        },
        pollIntervalMs: 0,
        quietMs: 20,
        minIntervalMs: 0,
      },
    });
    daemons.push(daemon);
    return daemon;
  };
  const post = (daemon: Daemon, route: string, body: object) =>
    daemon.app.request(`http://localhost/api/internal/sessions/${sessionId}/${route}`, {
      method: "POST",
      headers: {
        Host: "localhost",
        "Content-Type": "application/json",
        "X-Project-Hash": projectHashOf(root),
        Authorization: "Bearer test-token",
      },
      body: JSON.stringify({ expectedProjectRoot: root, ...body }),
    });
  const open = async (daemon: Daemon) =>
    expect((await post(daemon, "open-review", { mode: "open" })).status).toBe(200);
  const presentPath = async (daemon: Daemon, relPath: string, title = "Hosting") => {
    const res = await post(daemon, "present-page", {
      operationId: randomUUID(),
      args: { title, path: relPath },
    });
    expect(res.status).toBe(200);
    return (await res.json()).structuredContent.artifactId as string;
  };
  const readFeedback = async (daemon: Daemon, artifactId: string, waitMs?: number) => {
    const res = await post(daemon, "read-page-feedback", {
      artifactId,
      ...(waitMs !== undefined ? { waitMs } : {}),
    });
    expect(res.status).toBe(200);
    return await res.json() as Record<string, unknown>;
  };
  return {
    root,
    sessionId,
    watchers,
    start,
    post,
    open,
    presentPath,
    readFeedback,
    dispose: () => {
      for (const daemon of daemons) {
        for (const store of daemon.sessions.values()) store.dispose();
        daemon.dispose();
      }
      fx.dispose();
    },
  };
}

describe("#773 — standalone read-page-feedback reports refused watched saves", () => {
  it.each(["valid", "invalid", "missing"] as const)("retains a consumed wait refusal across End with a %s marker", async (marker) => {
    const f = fixture();
    try {
      const daemon = f.start();
      await f.open(daemon);
      const store = daemon.sessions.get(f.sessionId)!;
      const artifactId = "art_end_race";
      store.createArtifact({ id: artifactId, type: "page", title: "Hosting",
        content: { title: "Hosting", html: "<p>Base</p>" } });
      store.setPageFileWatch(artifactId, "refused", {
        at: "2026-12-04T00:00:00.000Z", sourcePath: `docs/${"p".repeat(30_000)}.html`,
        cause: "gate", message: '🙂"\\'.repeat(PAGE_FILE_WATCH_LIMITS.message / 4), digest: "end-race-digest",
      });
      store.addComment({ id: "cmt_end_race", artifactId, author: "human", content: "x".repeat(MAX_RESPONSE_BYTES) });
      const captured = readPageFeedback(store, artifactId, { waitStatus: "session_ended", companionSeen: false }, { ended: true });
      expect(captured).toMatchObject({ fileWatchRefused: { messageTruncated: true }, omittedNotes: 1 });

      // Fake only the End commit boundary: consumption is real, then a
      // queued microtask commits its marker before the route's await resumes.
      // No sleeps, watcher polling, or timing-dependent closeout work.
      const acknowledge = store.acknowledgeFileWatchNotices.bind(store);
      const state = daemon.standaloneCloseout.state.bind(daemon.standaloneCloseout);
      const markerPath = path.join(f.root, ".deeppairing", "sessions", f.sessionId, "review-ended.json");
      let acknowledgements = 0;
      let committed = false;
      store.acknowledgeFileWatchNotices = (refs) => {
        acknowledgements++;
        const result = acknowledge(refs);
        queueMicrotask(() => {
          store.forceFlush();
          fs.writeFileSync(markerPath, JSON.stringify({ version: 1, sessionId: f.sessionId, endedAt: "2026-12-04T00:00:01.000Z" }));
          committed = true;
        });
        return result;
      };
      // Invalid/disappearing markers are injected after the route observes
      // ended, so its readEnded validation must still take precedence.
      daemon.standaloneCloseout.state = (sessionId) => {
        const result = state(sessionId);
        if (committed && result.state === "ended") {
          if (marker === "invalid") fs.writeFileSync(markerPath, "{}");
          if (marker === "missing") fs.unlinkSync(markerPath);
          committed = false;
        }
        return result;
      };
      const response = await f.post(daemon, "read-page-feedback", { artifactId, waitMs: 30_000 });
      const body = await response.json();
      expect(acknowledgements).toBe(1);
      expect(readFileWatch(store.getArtifacts().find((a) => a.id === artifactId)!.fileWatch).refused?.delivered).toBe(true);
      if (marker !== "valid") {
        expect(response.status).toBe(409);
        expect(body.code).toBe("session_marker_invalid");
        return;
      }
      expect(response.status).toBe(200);
      expect(body).toEqual(captured);
      expect(body.fileWatchRefused.summary).toContain("The saved page stayed at v1.");
      expect(body.fileWatchRefused.summary).not.toContain("Your pair still sees");
      expect(Buffer.byteLength(JSON.stringify(body))).toBeLessThanOrEqual(MAX_RESPONSE_BYTES);
      // A normal ended read remains read-only and omits the delivered notice.
      const reread = await f.readFeedback(daemon, artifactId, 30_000);
      expect(reread.waitStatus).toBe("session_ended");
      expect(reread.fileWatchRefused).toBeUndefined();
      expect(acknowledgements).toBe(1);
    } finally {
      f.dispose();
    }
  });

  it("reports a gate-refused watched save once (with reason, concept, and summary), and omits it thereafter", async () => {
    const f = fixture();
    try {
      fs.mkdirSync(path.join(f.root, "docs"));
      fs.writeFileSync(path.join(f.root, "docs", "page.html"), "<h1>Hosting</h1><p>Keep VM.</p>");
      const daemon = f.start();
      await f.open(daemon);
      const store = daemon.sessions.get(f.sessionId)!;
      store.recordRejectedApproach({ description: "Deploy: Railway", reason: "too expensive for our scale" });

      const v1 = await f.presentPath(daemon, "docs/page.html");
      await until(() => f.watchers.length === 1);

      // Clean initial state has no refusal notice.
      const before = await f.readFeedback(daemon, v1);
      expect(before.fileWatchRefused).toBeUndefined();

      fs.writeFileSync(path.join(f.root, "docs", "page.html"), "<h1>Hosting</h1><p>Move the service to Railway today.</p>");
      f.watchers[0]!.fire("page.html");
      await until(() => !!readFileWatch(store.getArtifacts().find((a) => a.id === v1)!.fileWatch).refused);
      await daemon.pageWatcher.idle();

      const first = await f.readFeedback(daemon, v1);
      expect(first.fileWatchRefused).toMatchObject({
        at: expect.any(String),
        sourcePath: "docs/page.html",
        cause: "gate",
        concept: "Deploy: Railway",
      });
      const refused = first.fileWatchRefused as { message: string; summary: string };
      expect(refused.message).toContain("too expensive for our scale");
      expect(refused.summary).toContain(`was NOT recorded as a new version of ${v1} "Hosting"`);
      expect(refused.summary).toContain("Your pair still sees v1.");
      expect(first.fileWatchRefused).not.toHaveProperty("digest");
      expect(first.fileWatchRefused).not.toHaveProperty("delivered");
      expect(readFileWatch(store.getArtifacts().find((a) => a.id === v1)!.fileWatch).refused?.delivered).toBe(true);

      // Already-delivered notice produces no fileWatchRefused on repeat reads.
      const second = await f.readFeedback(daemon, v1);
      expect(second.fileWatchRefused).toBeUndefined();

      // A new refusal with different bytes creates a fresh notice and delivers once again.
      fs.writeFileSync(path.join(f.root, "docs", "page.html"), "<h1>Hosting</h1><p>Use Railway with autoscaling.</p>");
      f.watchers[0]!.fire("page.html");
      await until(() => readFileWatch(store.getArtifacts().find((a) => a.id === v1)!.fileWatch).refused?.delivered !== true);
      await daemon.pageWatcher.idle();

      const third = await f.readFeedback(daemon, v1);
      expect(third.fileWatchRefused).toMatchObject({ cause: "gate", sourcePath: "docs/page.html" });
      expect((await f.readFeedback(daemon, v1)).fileWatchRefused).toBeUndefined();
    } finally {
      f.dispose();
    }
  });

  it("reports an unreadable watched save once with cause 'unreadable' and stored reason", async () => {
    const f = fixture();
    try {
      fs.mkdirSync(path.join(f.root, "docs"));
      fs.writeFileSync(path.join(f.root, "docs", "page.html"), "<h1>Hosting</h1><p>Inside</p>");
      const daemon = f.start();
      await f.open(daemon);
      const store = daemon.sessions.get(f.sessionId)!;

      const v1 = await f.presentPath(daemon, "docs/page.html");
      await until(() => f.watchers.length === 1);

      fs.writeFileSync(path.join(f.root, "docs", "page.html"), `<p>${"a".repeat(PAGE_HTML_MAX_BYTES)}</p>`);
      f.watchers[0]!.fire("page.html");
      await until(() => !!readFileWatch(store.getArtifacts().find((a) => a.id === v1)!.fileWatch).refused);
      await daemon.pageWatcher.idle();

      const res = await f.readFeedback(daemon, v1);
      expect(res.fileWatchRefused).toMatchObject({
        sourcePath: "docs/page.html",
        cause: "unreadable",
      });
      expect((res.fileWatchRefused as { summary: string }).summary).toContain(`could not be recorded for ${v1} "Hosting"`);
      expect((await f.readFeedback(daemon, v1)).fileWatchRefused).toBeUndefined();
    } finally {
      f.dispose();
    }
  });

  it("omits refusal on a clean save, and suppresses + consumes undelivered refusals on superseded or closed versions", async () => {
    const f = fixture();
    try {
      fs.mkdirSync(path.join(f.root, "docs"));
      fs.writeFileSync(path.join(f.root, "docs", "page.html"), "<h1>Hosting</h1><p>Initial</p>");
      const daemon = f.start();
      await f.open(daemon);
      const store = daemon.sessions.get(f.sessionId)!;
      store.recordRejectedApproach({ description: "Deploy: Railway", reason: "too expensive" });

      const v1 = await f.presentPath(daemon, "docs/page.html");
      await until(() => f.watchers.length === 1);

      fs.writeFileSync(path.join(f.root, "docs", "page.html"), "<h1>Hosting</h1><p>Deploy to Railway.</p>");
      f.watchers[0]!.fire("page.html");
      await until(() => !!readFileWatch(store.getArtifacts().find((a) => a.id === v1)!.fileWatch).refused);
      await daemon.pageWatcher.idle();

      // A subsequent clean save supersedes v1 into v2 and marks v1's refusal delivered.
      fs.writeFileSync(path.join(f.root, "docs", "page.html"), "<h1>Hosting</h1><p>Keep existing host.</p>");
      f.watchers[0]!.fire("page.html");
      await until(() => store.getArtifacts().length === 2);
      await daemon.pageWatcher.idle();
      const v2 = store.getArtifacts().find((a) => a.parentId === v1)!.id;

      expect((await f.readFeedback(daemon, v1)).fileWatchRefused).toBeUndefined();
      expect((await f.readFeedback(daemon, v2)).fileWatchRefused).toBeUndefined();

      // An undelivered refusal seeded on an already-closed version (approved) is consumed silently.
      store.setPageFileWatch(v2, "refused", {
        at: new Date().toISOString(),
        sourcePath: "docs/page.html",
        cause: "gate",
        message: "stale refusal",
        digest: "closed-digest",
      });
      store.updateArtifactStatus(v2, "approved", "ui_approve_button");
      expect(hasPageFeedback(store, v2)).toBe(false);
      expect((await f.readFeedback(daemon, v2)).fileWatchRefused).toBeUndefined();
      expect(readFileWatch(store.getArtifacts().find((a) => a.id === v2)!.fileWatch).refused?.delivered).toBe(true);
    } finally {
      f.dispose();
    }
  });

  it("wakes --wait-ms immediately on a refused watched save and does not wake again after delivery", async () => {
    const f = fixture();
    try {
      fs.mkdirSync(path.join(f.root, "docs"));
      fs.writeFileSync(path.join(f.root, "docs", "page.html"), "<h1>Hosting</h1><p>Initial</p>");
      const daemon = f.start();
      await f.open(daemon);
      const store = daemon.sessions.get(f.sessionId)!;
      store.recordRejectedApproach({ description: "Deploy: Railway", reason: "too expensive" });

      const v1 = await f.presentPath(daemon, "docs/page.html");
      await until(() => f.watchers.length === 1);

      const waiting = f.readFeedback(daemon, v1, 5_000);
      await new Promise((r) => setTimeout(r, 30));

      fs.writeFileSync(path.join(f.root, "docs", "page.html"), "<h1>Hosting</h1><p>Use Railway now.</p>");
      f.watchers[0]!.fire("page.html");

      const first = await waiting;
      expect(first.waitStatus).toBe("feedback_available");
      expect(first.fileWatchRefused).toMatchObject({ cause: "gate", sourcePath: "docs/page.html" });
      expect((first.fileWatchRefused as { summary: string }).summary).toContain("Your pair still sees v1.");

      // Second wait sees no pending feedback and times out instead of returning immediately.
      expect(hasPageFeedback(store, v1)).toBe(false);
      const second = await f.readFeedback(daemon, v1, 25);
      expect(second.waitStatus).toBe("timed_out");
      expect(second.fileWatchRefused).toBeUndefined();
    } finally {
      f.dispose();
    }
  });

  it("delivers an undelivered refusal to only one concurrent reader", async () => {
    const f = fixture();
    try {
      fs.mkdirSync(path.join(f.root, "docs"));
      fs.writeFileSync(path.join(f.root, "docs", "page.html"), "<h1>Hosting</h1><p>Initial</p>");
      const daemon = f.start();
      await f.open(daemon);
      const store = daemon.sessions.get(f.sessionId)!;
      const v1 = await f.presentPath(daemon, "docs/page.html");
      store.setPageFileWatch(v1, "refused", {
        at: new Date().toISOString(),
        sourcePath: "docs/page.html",
        cause: "gate",
        message: "too expensive",
        concept: "Deploy: Railway",
        digest: "race-digest",
      });

      const [a, b] = await Promise.all([f.readFeedback(daemon, v1), f.readFeedback(daemon, v1)]);
      const deliveredCount = [a.fileWatchRefused, b.fileWatchRefused].filter(Boolean).length;
      expect(deliveredCount).toBe(1);
    } finally {
      f.dispose();
    }
  });

  it("enforces MAX_RESPONSE_BYTES when fileWatchRefused coexists with a large verdict and comments", async () => {
    const f = fixture();
    try {
      const daemon = f.start();
      await f.open(daemon);
      const store = daemon.sessions.get(f.sessionId)!;
      store.createArtifact({
        id: "art_cap",
        type: "page",
        title: "Hosting",
        content: { title: "Hosting", html: `<p>Base ${b64("x").slice(0, 4)}</p>`, sourcePath: "docs/page.html" },
      });
      store.updateArtifactStatus("art_cap", "revised", "ui_revise_button", { feedbackCommentId: "cmt_verdict" });
      store.addComment({ id: "cmt_verdict", artifactId: "art_cap", author: "human", content: "r".repeat(MAX_RESPONSE_BYTES), verdictFeedback: true });
      store.addComment({ id: "cmt_note", artifactId: "art_cap", author: "human", content: "Extra note" });
      store.setPageFileWatch("art_cap", "refused", {
        at: new Date().toISOString(),
        sourcePath: "docs/page.html",
        cause: "gate",
        message: "too expensive",
        concept: "Deploy: Railway",
        digest: "cap-digest",
      });

      const res = await f.readFeedback(daemon, "art_cap");
      expect(Buffer.byteLength(JSON.stringify(res))).toBeLessThanOrEqual(MAX_RESPONSE_BYTES);
      expect(res.fileWatchRefused).toMatchObject({ cause: "gate" });
      expect(res.verdict).toMatchObject({ status: "revised", reasonTruncated: true });
      expect(res.omittedNotes).toBe(1);
    } finally {
      f.dispose();
    }
  });

  it("caps oversized fileWatchRefused.message (and summary) within MAX_RESPONSE_BYTES with messageTruncated: true and lets subsequent reads see comments", async () => {
    const f = fixture();
    try {
      const daemon = f.start();
      await f.open(daemon);
      const store = daemon.sessions.get(f.sessionId)!;
      store.createArtifact({
        id: "art_oversized_refusal",
        type: "page",
        title: "Hosting",
        content: { title: "Hosting", html: "<p>Base</p>", sourcePath: "docs/page.html" },
      });
      store.addComment({ id: "cmt_after_refusal", artifactId: "art_oversized_refusal", author: "human", content: "Can still read comments after refusal" });
      // PageFileWatchRefusedSchema caps message at PAGE_FILE_WATCH_LIMITS.message (2000 chars);
      // pair a schema-valid 2000-char escaped/emoji message with a tight envelope so
      // message + summary still exceeds MAX_RESPONSE_BYTES and triggers messageTruncated.
      const longMessage = '🙂"\\'.repeat(PAGE_FILE_WATCH_LIMITS.message / 4);
      const longSourcePath = `docs/${"p".repeat(30_000)}.html`;
      store.setPageFileWatch("art_oversized_refusal", "refused", {
        at: new Date().toISOString(),
        sourcePath: longSourcePath,
        cause: "gate",
        message: longMessage,
        concept: "Deploy: Railway",
        digest: "oversized-refusal-digest",
      });

      const first = await f.readFeedback(daemon, "art_oversized_refusal");
      expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThanOrEqual(MAX_RESPONSE_BYTES);
      expect(first.fileWatchRefused).toMatchObject({
        cause: "gate",
        concept: "Deploy: Railway",
        messageTruncated: true,
      });
      const refused = first.fileWatchRefused as { message: string; summary: string };
      expect(refused.message.length).toBeGreaterThan(0);
      expect(refused.message.length).toBeLessThan(longMessage.length);
      expect(longMessage.startsWith(refused.message)).toBe(true);
      expect(Buffer.from(refused.message, "utf8").toString("utf8")).toBe(refused.message);
      expect(refused.summary).toContain(refused.message);

      // Once consumed, subsequent reads are unblocked and deliver the pending comment.
      const second = await f.readFeedback(daemon, "art_oversized_refusal");
      expect(second.fileWatchRefused).toBeUndefined();
      expect(second.notes).toMatchObject([{ id: "cmt_after_refusal", content: "Can still read comments after refusal" }]);
    } finally {
      f.dispose();
    }
  });

  it("bounds fileWatchRefused.summary when a page has a long title so a valid stored refusal is returned and consumed once", async () => {
    const f = fixture();
    try {
      const daemon = f.start();
      await f.open(daemon);
      const store = daemon.sessions.get(f.sessionId)!;
      const longTitle = '🙂"\\'.repeat(20_000);
      store.createArtifact({
        id: "art_long_title",
        type: "page",
        title: longTitle,
        content: { title: longTitle, html: "<p>Base</p>", sourcePath: "docs/page.html" },
      });
      store.addComment({
        id: "cmt_long_title_note",
        artifactId: "art_long_title",
        author: "human",
        content: "Note stays readable with long title",
      });
      store.setPageFileWatch("art_long_title", "refused", {
        at: new Date().toISOString(),
        sourcePath: "docs/page.html",
        cause: "gate",
        message: "too expensive for our scale",
        concept: "Deploy: Railway",
        digest: "long-title-digest",
      });

      const first = await f.readFeedback(daemon, "art_long_title");
      expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThanOrEqual(MAX_RESPONSE_BYTES);
      expect(first.fileWatchRefused).toMatchObject({
        cause: "gate",
        sourcePath: "docs/page.html",
        concept: "Deploy: Railway",
        message: "too expensive for our scale",
      });
      const refused = first.fileWatchRefused as { messageTruncated?: true; summary: string };
      expect(refused.messageTruncated).toBeUndefined();
      expect(Buffer.from(refused.summary, "utf8").toString("utf8")).toBe(refused.summary);
      expect(refused.summary).toContain("docs/page.html");
      expect(refused.summary).toContain("too expensive for our scale");
      expect(refused.summary).toContain("Your pair still sees v1.");
      expect(refused.summary).toContain("…");
      expect(first.notes).toMatchObject([{ id: "cmt_long_title_note", content: "Note stays readable with long title" }]);
      expect(readFileWatch(store.getArtifacts().find((a) => a.id === "art_long_title")!.fileWatch).refused?.delivered).toBe(true);

      const second = await f.readFeedback(daemon, "art_long_title");
      expect(second.fileWatchRefused).toBeUndefined();
    } finally {
      f.dispose();
    }
  });

  it("reports undelivered refusals read-only with ended wording after standalone closeout (warm & cold identical)", async () => {
    const f = fixture();
    try {
      fs.mkdirSync(path.join(f.root, "docs"));
      fs.writeFileSync(path.join(f.root, "docs", "page.html"), "<h1>Hosting</h1><p>Initial</p>");
      const daemon = f.start();
      await f.open(daemon);
      const store = daemon.sessions.get(f.sessionId)!;
      const v1 = await f.presentPath(daemon, "docs/page.html");
      store.setPageFileWatch(v1, "refused", {
        at: new Date().toISOString(),
        sourcePath: "docs/page.html",
        cause: "gate",
        message: "too expensive",
        concept: "Deploy: Railway",
        digest: "end-digest",
      });
      await daemon.standaloneCloseout.end(f.sessionId);

      const warm1 = await f.readFeedback(daemon, v1);
      const warm2 = await f.readFeedback(daemon, v1);
      expect(warm1.fileWatchRefused).toMatchObject({ cause: "gate", concept: "Deploy: Railway" });
      expect((warm1.fileWatchRefused as { summary: string }).summary).toContain("The saved page stayed at v1.");
      // Ended reads are non-mutating: a cold reader sees the same payload.
      expect(warm2).toEqual(warm1);
      const snapshot = FileStore.openSessionSnapshot(f.root, f.sessionId)!;
      expect(readPageFeedback(snapshot, v1, undefined, { ended: true })).toEqual(warm1);
    } finally {
      f.dispose();
    }
  });

  it("delivers a refused watched save to only one concurrent waiter; the other times out without stale feedback_available", async () => {
    const f = fixture();
    try {
      fs.mkdirSync(path.join(f.root, "docs"));
      fs.writeFileSync(path.join(f.root, "docs", "page.html"), "<h1>Hosting</h1><p>Initial</p>");
      const daemon = f.start();
      await f.open(daemon);
      const store = daemon.sessions.get(f.sessionId)!;
      store.recordRejectedApproach({ description: "Deploy: Railway", reason: "too expensive" });

      const v1 = await f.presentPath(daemon, "docs/page.html");
      await until(() => f.watchers.length === 1);

      const waiting = Promise.all([f.readFeedback(daemon, v1, 250), f.readFeedback(daemon, v1, 250)]);
      await new Promise((r) => setTimeout(r, 30));

      fs.writeFileSync(path.join(f.root, "docs", "page.html"), "<h1>Hosting</h1><p>Deploy to Railway.</p>");
      f.watchers[0]!.fire("page.html");

      const results = await waiting;
      const withRefusal = results.filter((r) => Boolean(r.fileWatchRefused));
      const withoutRefusal = results.filter((r) => !r.fileWatchRefused);
      expect(withRefusal).toHaveLength(1);
      expect(withRefusal[0]).toMatchObject({
        waitStatus: "feedback_available",
        fileWatchRefused: { cause: "gate", sourcePath: "docs/page.html" },
      });
      expect(withoutRefusal).toHaveLength(1);
      expect(withoutRefusal[0]).toMatchObject({
        waitStatus: "timed_out",
        notes: [],
        comments: [],
      });
      expect(withoutRefusal[0]!.fileWatchRefused).toBeUndefined();
    } finally {
      f.dispose();
    }
  });

  it("a concurrent waiter that loses the refusal race keeps waiting and receives subsequent feedback", async () => {
    const f = fixture();
    try {
      fs.mkdirSync(path.join(f.root, "docs"));
      fs.writeFileSync(path.join(f.root, "docs", "page.html"), "<h1>Hosting</h1><p>Initial</p>");
      const daemon = f.start();
      await f.open(daemon);
      const store = daemon.sessions.get(f.sessionId)!;
      store.recordRejectedApproach({ description: "Deploy: Railway", reason: "too expensive" });

      const v1 = await f.presentPath(daemon, "docs/page.html");
      await until(() => f.watchers.length === 1);

      let settled1 = false;
      let settled2 = false;
      const w1 = f.readFeedback(daemon, v1, 5_000).then((r) => { settled1 = true; return r; });
      const w2 = f.readFeedback(daemon, v1, 5_000).then((r) => { settled2 = true; return r; });
      await new Promise((r) => setTimeout(r, 30));

      fs.writeFileSync(path.join(f.root, "docs", "page.html"), "<h1>Hosting</h1><p>Use Railway now.</p>");
      f.watchers[0]!.fire("page.html");

      const winner = await Promise.race([w1, w2]);
      expect(winner).toMatchObject({
        waitStatus: "feedback_available",
        fileWatchRefused: { cause: "gate", sourcePath: "docs/page.html" },
      });

      // The second waiter did not settle with stale feedback_available.
      await new Promise((r) => setTimeout(r, 50));
      expect([settled1, settled2].filter(Boolean)).toHaveLength(1);

      store.addComment({ id: "cmt_follow", artifactId: v1, author: "human", content: "Follow-up after refusal" });
      const [r1, r2] = await Promise.all([w1, w2]);
      const loser = r1 === winner ? r2 : r1;
      expect(loser).toMatchObject({
        waitStatus: "feedback_available",
        notes: [{ id: "cmt_follow", content: "Follow-up after refusal" }],
        comments: [],
      });
      expect(loser.fileWatchRefused).toBeUndefined();
    } finally {
      f.dispose();
    }
  });
});
