import { execFile, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { DaemonClient } from "../src/daemon/client.js";
import { daemonAuthHeaders, evictDaemon, probeDaemonIdentity, readDaemonInfo, waitForPortRelease } from "../src/daemon/lifecycle.js";
import { spawnDiagnosticProcess } from "./daemon-harness.js";
import { expect, test } from "./test.js";

const exec = promisify(execFile);
const packageRoot = fileURLToPath(new URL("../", import.meta.url));
type SessionReceipt = { sessionId: string; companionUrl: string; endedAt?: string };

async function stopProjectDaemon(projectRoot: string): Promise<void> {
  const info = readDaemonInfo(projectRoot);
  if (!info) return;
  const identity = await probeDaemonIdentity(info.port);
  if (identity) {
    expect(identity).toMatchObject({ pid: info.pid, projectRoot });
    expect(await evictDaemon(info.port, info.pid)).toBe("evicted");
  }
  await waitForPortRelease(info.port, info.pid, { expectedProjectRoot: projectRoot });
}

test("standalone CLI resumes the exact session and reads browser feedback without consuming it", async ({ page }) => {
  test.setTimeout(120_000);
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "dp-cli-review-")));
  const home = path.join(root, "home");
  const project = path.join(root, "project");
  const otherProject = path.join(root, "other-project");
  await Promise.all([home, project, otherProject].map((dir) => fs.mkdir(dir)));
  const manifest = JSON.parse(await fs.readFile(path.join(packageRoot, "package.json"), "utf8")) as {
    bin: { deeppairing: string };
  };
  const installed = path.join(root, "installed", "node_modules", "@deeppairing", "mcp-server");
  const entry = path.resolve(process.platform === "win32" ? packageRoot : installed, manifest.bin.deeppairing);
  const env: NodeJS.ProcessEnv = {
    ...process.env, HOME: home, USERPROFILE: home, DEEPPAIRING_NO_OPEN: "1", CLAUDE_CONFIG_DIR: home,
  };
  delete env.NODE_OPTIONS;
  delete env.CLAUDE_PROJECT_DIR;
  delete env.CLAUDE_CODE_SESSION_ID;
  delete env.DEEPPAIRING_PING;
  delete env.DEEPPAIRING_PING_URL;
  delete env.XDG_CONFIG_HOME;
  delete env.XDG_DATA_HOME;
  delete env.XDG_STATE_HOME;
  delete env.XDG_CACHE_HOME;
  const run = (projectRoot: string, ...args: string[]) =>
    exec(process.execPath, [entry, ...args], {
      cwd: projectRoot,
      env: { ...env, DEEPPAIRING_PROJECT_ROOT: projectRoot },
      timeout: 25_000,
    });
  const receipt = async (...args: string[]): Promise<SessionReceipt> =>
    JSON.parse((await run(project, ...args)).stdout);
  const sessionDirs = path.join(project, ".deeppairing", "sessions");

  try {
    if (process.platform !== "win32") {
      // Exercise the actual publication payload with CI's frozen dependencies.
      // Pack locally on the runner, without publishing or fetching anything.
      const { stdout } = await exec("npm", ["pack", "--offline", "--ignore-scripts", "--json", "--pack-destination", root], {
        cwd: packageRoot, env, timeout: 20_000,
      });
      const [{ filename }] = JSON.parse(stdout) as [{ filename: string }];
      await fs.mkdir(installed, { recursive: true });
      await exec("tar", ["-xzf", path.join(root, path.basename(filename)), "--strip-components=1", "-C", installed], {
        timeout: 15_000,
      });
      await fs.symlink(path.join(packageRoot, "node_modules"), path.join(installed, "node_modules"), "dir");
    }
    const opened = await receipt("open");
    const url = new URL(opened.companionUrl);
    expect(url.searchParams.get("session")).toBe(opened.sessionId);
    expect(await fs.readdir(sessionDirs)).toEqual([opened.sessionId]);
    expect(await fs.readdir(project)).not.toContain(".mcp.json");

    await stopProjectDaemon(project);
    const resumed = await receipt("resume", opened.sessionId);
    expect(resumed.sessionId).toBe(opened.sessionId);
    expect(await fs.readdir(sessionDirs)).toEqual([opened.sessionId]);
    const second = await receipt("open");
    expect(second.sessionId).not.toBe(opened.sessionId);
    await expect(run(otherProject, "resume", opened.sessionId)).rejects.toMatchObject({ code: 1, stdout: "" });
    expect(await fs.readdir(otherProject)).toEqual([]);
    await expect(run(project, "resume", "../other")).rejects.toMatchObject({ code: 1, stdout: "" });
    const unknown = opened.sessionId.slice(0, -36) + randomUUID();
    await expect(run(project, "resume", unknown)).rejects.toMatchObject({ code: 1, stdout: "" });
    const legacy = "session_project_legacy";
    await fs.mkdir(path.join(sessionDirs, legacy));
    await expect(run(project, "resume", legacy)).rejects.toMatchObject({ code: 1, stdout: "" });
    expect((await fs.readdir(sessionDirs)).sort()).toEqual([opened.sessionId, second.sessionId, legacy].sort());

    const info = readDaemonInfo(project);
    if (!info?.authToken) throw new Error("Test daemon did not publish its authentication token");
    const wrapperId = `session_${randomUUID()}`;
    const sibling = new DaemonClient(info.port, wrapperId, project, info.authToken);
    const readCatalog = async (companionUrl = resumed.companionUrl) => {
      const response = await fetch(new URL("/api/active-sessions", companionUrl), {
        headers: daemonAuthHeaders(project), signal: AbortSignal.timeout(5_000),
      });
      expect(response.ok).toBe(true);
      return response.json();
    };
    await sibling.register({ expectedProjectRoot: project, project: "Example project" });
    try {
      await sibling.renameSession("Renamed wrapper");
      const concurrent = await Promise.all([receipt("resume", resumed.sessionId), receipt("resume", resumed.sessionId)]);
      expect(concurrent).toEqual([resumed, resumed]);
      expect(await readCatalog()).toMatchObject({
        sessions: expect.arrayContaining([
          expect.objectContaining({ sessionId: resumed.sessionId, live: false, artifactCount: 0 }),
          expect.objectContaining({ sessionId: wrapperId, live: true, title: "Renamed wrapper", project: "Example project", artifactCount: 0 }),
        ]),
      });
    } finally {
      await sibling.unregister();
    }
    expect(await readCatalog()).toMatchObject({
      sessions: expect.arrayContaining([
        expect.objectContaining({ sessionId: resumed.sessionId, live: false }),
        expect.objectContaining({ sessionId: wrapperId, live: false }),
      ]),
    });

    const inputFile = path.join(root, "options.json");
    const input = {
      title: "Choose a replay backend",
      context: "Choose the storage backend for event replay.",
      options: [
        { id: "redis", title: "Redis Streams", description: "Use Redis Streams", concept: { name: "Redis Streams" },
          pros: [], cons: [], effort: "medium", risk: "medium" },
        { id: "local", title: "Local file", description: "Keep a local replay file",
          pros: [], cons: [], effort: "low", risk: "low" },
      ],
    };
    await fs.writeFile(inputFile, JSON.stringify(input));
    const runPresent = (requestId: string) => run(project, "present", "options",
      "--session-id", resumed.sessionId, "--request-id", requestId, "--file", inputFile);
    const readRefusal = async (requestId: string) => {
      const result = await runPresent(requestId).catch((error: { code: number; stdout: string; stderr: string }) => error);
      expect(result).toMatchObject({ code: 1, stderr: "" });
      return JSON.parse(result.stdout);
    };
    const requestId = randomUUID();
    const presented = JSON.parse((await runPresent(requestId)).stdout);
    expect(presented).toMatchObject({
      sessionId: resumed.sessionId, requestId, companionUrl: resumed.companionUrl,
      artifactId: expect.stringMatching(/^art_/), decisionId: expect.stringMatching(/^dec_/),
    });
    expect(JSON.parse((await runPresent(requestId)).stdout)).toEqual({ ...presented, replayed: true });

    const runRead = (sessionId: string, ...flags: string[]) => run(project, "read-decision",
      "--session-id", sessionId, "--decision-id", presented.decisionId, ...flags);
    const readDecision = async (...flags: string[]) => JSON.parse((await runRead(resumed.sessionId, ...flags)).stdout);
    const draft = {
      sessionId: resumed.sessionId,
      decisionId: presented.decisionId,
      artifactId: presented.artifactId,
      context: input.context,
      artifactStatus: "draft",
      recordedRejections: [],
    };
    expect(await readDecision()).toEqual(draft);
    expect(await readDecision("--wait-ms", "25")).toEqual({ ...draft, waitStatus: "timed_out" });
    await expect(runRead(resumed.sessionId, "--wait-ms", "30001")).rejects.toMatchObject({
      code: 1, stdout: "", stderr: expect.stringContaining("--wait-ms must be a whole number from 1 to 30000."),
    });
    await expect(runRead(second.sessionId, "--wait-ms", "10000")).rejects.toMatchObject({
      code: 1, stdout: "", stderr: expect.stringContaining("Decision does not exist in this standalone session."),
    });

    await page.goto(resumed.companionUrl);
    const pane = page.locator(`[data-artifact-id="${presented.artifactId}"]`);
    const [choice] = await Promise.all([
      readDecision("--wait-ms", "10000"),
      pane.getByRole("button", { name: "Select Local file", exact: true }).click(),
    ]);
    expect(choice).toEqual({
      ...draft, artifactStatus: "approved", waitStatus: "resolved", selectedOptionId: "local", selectedTitle: "Local file",
    });
    await expect(pane.getByText("Decision Made", { exact: true })).toBeVisible();
    await pane.getByRole("button", { name: "Never suggest Redis Streams", exact: true }).click();
    const reason = "No operators for this dependency.";
    const rejection = pane.getByRole("group", { name: "Never suggest Redis Streams" });
    await rejection.getByRole("textbox").fill(reason);
    await rejection.getByRole("button", { name: "Remember as rejected", exact: true }).click();
    await expect(rejection).toHaveCount(0);

    const commentId = "cmt_passive_decision_read";
    const review = new DaemonClient(info.port, resumed.sessionId, project, info.authToken);
    await review.addComment({ id: commentId, artifactId: presented.artifactId, author: "human", content: "Please document the replay procedure." });
    const pendingDecisions = await review.getResolvedDecisions();
    const pendingComments = await review.getUnacknowledgedComments();
    const approvedPatterns = (await review.getSessionMemory()).approvedPatterns;
    expect(pendingDecisions.map((d) => d.decisionId)).toEqual([presented.decisionId]);
    expect(pendingComments.map((comment) => comment.id)).toContain(commentId);

    const result = await readDecision();
    expect(result).toEqual({
      sessionId: resumed.sessionId,
      decisionId: presented.decisionId,
      artifactId: presented.artifactId,
      context: input.context,
      artifactStatus: "approved",
      selectedOptionId: "local",
      selectedTitle: "Local file",
      recordedRejections: [{ description: "Choose a replay backend: Redis Streams", reason }],
    });
    await review.forceFlush();
    // Disconnect the browser before restarting so only CLI commands can load the review.
    await page.goto("about:blank");
    await stopProjectDaemon(project);
    // #807: a read after the daemon stopped resumes the exact session once and
    // retries, instead of failing with a "deeppairing resume" hint. The result
    // is the same durable decision, not a fresh or empty one.
    expect(await readDecision()).toEqual(result);
    const restarted = readDaemonInfo(project);
    if (!restarted?.authToken) throw new Error("Restarted test daemon did not publish its authentication token");

    const reopened = await receipt("resume", resumed.sessionId);
    expect(reopened.sessionId).toBe(resumed.sessionId);
    expect(await readDecision()).toEqual(result);
    expect(await readDecision()).toEqual(result);
    const resumedClient = new DaemonClient(restarted.port, resumed.sessionId, project, restarted.authToken);
    expect(await resumedClient.getResolvedDecisions()).toEqual(pendingDecisions);
    expect(await resumedClient.getUnacknowledgedComments()).toEqual(pendingComments);
    expect((await resumedClient.getSessionMemory()).approvedPatterns).toEqual(approvedPatterns);

    const deniedId = randomUUID();
    expect(await readRefusal(deniedId)).toMatchObject({
      sessionId: resumed.sessionId, requestId: deniedId, isError: true, code: "rejected_approach_blocked", reason,
      message: expect.stringContaining("Use a new UUID if you change the input."),
    });
    expect(await readCatalog(reopened.companionUrl)).toMatchObject({
      sessions: expect.arrayContaining([expect.objectContaining({ sessionId: resumed.sessionId, live: false, artifactCount: 1 })]),
    });

    await fs.writeFile(inputFile, JSON.stringify({ ...input, options: [] }));
    const invalidId = randomUUID();
    const invalid = await readRefusal(invalidId);
    expect(invalid).toMatchObject({
      sessionId: resumed.sessionId, requestId: invalidId, isError: true, code: "INPUT_VALIDATION_FAILED",
      message: expect.stringContaining("Use a new UUID if you change the input."),
    });
    expect(invalid).not.toHaveProperty("reason");

    await fs.writeFile(inputFile, JSON.stringify({
      ...input,
      options: [
        { id: "sqlite", title: "SQLite", description: "Use an embedded database", pros: [], cons: [], effort: "low", risk: "low" },
        input.options[1],
      ],
    }));
    expect(await readRefusal(deniedId)).toMatchObject({
      isError: true, code: "standalone_operation_conflict", message: expect.stringContaining("use a new UUID for changed input."),
    });
    const changedId = randomUUID();
    const changed = JSON.parse((await runPresent(changedId)).stdout);
    expect(changed).toMatchObject({ sessionId: resumed.sessionId, requestId: changedId, artifactId: expect.stringMatching(/^art_/) });
    expect(changed.artifactId).not.toBe(presented.artifactId);
    expect(await readCatalog(reopened.companionUrl)).toMatchObject({
      sessions: expect.arrayContaining([expect.objectContaining({ sessionId: resumed.sessionId, live: false, artifactCount: 2 })]),
    });
    expect(await fs.readdir(project)).not.toContain(".mcp.json");

    const companionHydrated = () => page.waitForResponse((response) =>
      new URL(response.url()).pathname === `/api/companion-presence/${resumed.sessionId}/hydrated` &&
      response.request().method() === "POST" && response.ok());
    await Promise.all([companionHydrated(), page.goto(reopened.companionUrl)]);
    await page.locator(`button[data-artifact-item="${changed.artifactId}"]`).click();
    await expect(page.locator(`[data-dp-pane][data-artifact-id="${changed.artifactId}"]:not([inert])`)
      .getByRole("button", { name: "Select SQLite", exact: true })).toBeVisible();

    // #679/#680 — an HTML page from a project file goes through the same
    // daemon route and replays on a retried request ID.
    await fs.mkdir(path.join(project, "review"));
    await fs.writeFile(path.join(project, "review", "page.html"), "<h1>Replay plan</h1><p>Keep a local replay file.</p>");
    const pageId = randomUUID();
    const runPage = () => run(project, "present", "page", "--session-id", resumed.sessionId, "--request-id", pageId,
      "--path", "review/page.html", "--title", "Replay plan page");
    const presentedPage = JSON.parse((await runPage()).stdout);
    expect(presentedPage).toMatchObject({
      sessionId: resumed.sessionId, requestId: pageId, artifactId: expect.stringMatching(/^art_/), sourcePath: "review/page.html",
    });
    expect(JSON.parse((await runPage()).stdout)).toEqual({ ...presentedPage, replayed: true, status: "draft" });

    const runPageRead = (sessionId: string, artifactId: string) => run(project, "read-page-feedback",
      "--session-id", sessionId, "--artifact-id", artifactId);
    const readPage = async (artifactId = presentedPage.artifactId) =>
      JSON.parse((await runPageRead(resumed.sessionId, artifactId)).stdout);
    const waitPage = async (artifactId: string, waitMs: number) => JSON.parse((await run(project, "read-page-feedback",
      "--session-id", resumed.sessionId, "--artifact-id", artifactId, "--wait-ms", String(waitMs))).stdout);
    await receipt("resume", second.sessionId);
    await expect(runPageRead(second.sessionId, presentedPage.artifactId)).rejects.toMatchObject({
      code: 1, stdout: "", stderr: expect.stringContaining("Page does not exist in this standalone session."),
    });
    await page.locator(`button[data-artifact-item="${presentedPage.artifactId}"]`).click();
    const pagePane = page.locator(`[data-dp-pane][data-artifact-id="${presentedPage.artifactId}"]:not([inert])`);
    const frame = pagePane.getByTestId("page-artifact").frameLocator("iframe");
    const composer = pagePane.getByTestId("page-anchor-composer");
    await frame.getByRole("heading", { name: "Replay plan" }).click();
    const question = "Where is the recovery procedure documented?";
    await composer.getByLabel("Comment on the selected spot").fill(question);
    await composer.getByRole("button", { name: "Ask", exact: true }).click();
    // The posted thread message, not the draft textarea that still holds the text while send settles.
    await expect(composer.getByText(question, { exact: true }).and(page.locator(":not(textarea)"))).toBeVisible();

    const rejectedText = "Keep a local replay file.";
    const rejectedReason = "A replay file can unexpectedly fill the disk.";
    await frame.getByText(rejectedText, { exact: true }).click();
    await composer.getByRole("button", { name: "Rule this out", exact: true }).click();
    const ruleOutPanel = composer.getByTestId("page-rule-out-panel");
    await ruleOutPanel.getByRole("textbox").fill(rejectedReason);
    await ruleOutPanel.getByRole("button", { name: "Rule it out", exact: true }).click();
    await expect(composer.getByTestId("page-rule-out-recorded")).toBeVisible();
    let pageFeedback = await readPage();
    expect(pageFeedback).toEqual({
      sessionId: resumed.sessionId,
      artifact: { id: presentedPage.artifactId, version: 1, status: "draft" },
      notes: [], omittedNotes: 0, omittedComments: 0,
      comments: [
        { id: expect.any(String), parentCommentId: null, intent: "comment", content: rejectedReason,
          htmlAnchor: expect.objectContaining({ kind: "element", locator: expect.any(String), quote: rejectedText, version: 1 }),
          ruleOut: { description: rejectedText } },
        { id: expect.any(String), parentCommentId: null, intent: "question", content: question,
          htmlAnchor: expect.objectContaining({ kind: "element", locator: expect.any(String), quote: "Replay plan", version: 1 }) },
      ],
    });
    expect(await readPage()).toEqual(pageFeedback);
    expect(await waitPage(presentedPage.artifactId, 1_000)).toEqual({
      ...pageFeedback, waitStatus: "feedback_available", companionSeen: true,
    });
    expect(await readPage()).toEqual(pageFeedback);

    // The installed CLI answers the exact question the human posted in the
    // browser, without consuming another pending comment on the same page.
    const questionComment = pageFeedback.comments.find((comment: { content: string }) => comment.content === question);
    expect(questionComment).toMatchObject({ id: expect.any(String), intent: "question" });
    const replyRequestId = randomUUID();
    const answer = "The recovery procedure is documented in the synthetic replay runbook.";
    const runReply = () => run(project, "reply-comment", "--session-id", resumed.sessionId,
      "--artifact-id", presentedPage.artifactId, "--comment-id", questionComment.id,
      "--request-id", replyRequestId, "--answer", answer);
    const replied = JSON.parse((await runReply()).stdout);
    expect(replied).toEqual({
      sessionId: resumed.sessionId, requestId: replyRequestId, artifactId: presentedPage.artifactId,
      commentId: questionComment.id, replyCommentId: expect.any(String),
    });
    expect(replied.replyCommentId).not.toBe(questionComment.id);
    expect(JSON.parse((await runReply()).stdout)).toEqual({ ...replied, replayed: true });
    const storedReplies = (await resumedClient.getCommentsForArtifact(presentedPage.artifactId))
      .filter((comment) => comment.id === replied.replyCommentId);
    expect(storedReplies).toEqual([expect.objectContaining({
      author: "agent", parentCommentId: questionComment.id, content: answer,
    })]);
    await frame.getByRole("heading", { name: "Replay plan" }).click();
    await expect(composer.getByText(question, { exact: true }).and(page.locator(":not(textarea)"))).toBeVisible();
    await expect(composer.getByText(answer, { exact: true })).toBeVisible();
    await expect(composer.getByText("Agent", { exact: true })).toBeVisible();
    await expect(composer.getByText(answer, { exact: true })).toHaveCount(1);
    pageFeedback = {
      ...pageFeedback,
      comments: pageFeedback.comments.filter((comment: { id: string }) => comment.id !== questionComment.id),
    };
    expect(pageFeedback.comments).toHaveLength(1);
    expect(pageFeedback.comments[0].content).toBe(rejectedReason);
    expect(await readPage()).toEqual(pageFeedback);
    expect(await readPage()).toEqual(pageFeedback);

    // Saving the file records v2 through the daemon's watch; a retry of the
    // original call still replays v1 but says where the page went.
    await fs.writeFile(path.join(project, "review", "page.html"), "<h1>Replay plan</h1><p>Stream the events from retained archives.</p>");
    let movedReplay: Record<string, unknown> = {};
    for (const end = Date.now() + 20_000; Date.now() < end;) {
      movedReplay = JSON.parse((await runPage()).stdout);
      if (movedReplay.currentArtifactId) break;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    expect(movedReplay).toEqual({
      ...presentedPage, replayed: true, status: "superseded",
      currentArtifactId: expect.stringMatching(/^art_/), currentVersion: 2, currentStatus: "draft",
      note: expect.stringMatching(/^replayed; the page has since moved to v2 \(art_/),
    });
    expect(movedReplay.currentArtifactId).not.toBe(presentedPage.artifactId);
    const successor = { id: movedReplay.currentArtifactId as string, version: 2, status: "draft" };
    expect(await readPage()).toEqual({ ...pageFeedback, artifact: { ...pageFeedback.artifact, status: "superseded" }, successor });
    expect(await readPage(successor.id)).toEqual({
      sessionId: resumed.sessionId, artifact: successor, notes: [], omittedNotes: 0, comments: [], omittedComments: 0,
    });

    await test.step("Answer a follow-up about removed text without acknowledging the original objection", async () => {
      const original = pageFeedback.comments[0];
      await page.locator(`button[data-artifact-item="${successor.id}"]`).click();
      const current = page.locator(`[data-dp-pane][data-artifact-id="${successor.id}"]:not([inert])`);
      await current.getByTestId("page-queue-filter-all").click();
      const row = current.locator(`[data-testid="page-annotation"][data-comment-id="${original.id}"]`);
      await expect(row.getByTestId("page-anchor-missing")).toBeVisible();
      await row.click();
      const stepper = current.getByTestId("page-comment-stepper");
      await expect(stepper).toHaveAttribute("data-comment-id", original.id);
      const followUp = "Does streaming still write anything to disk?";
      await stepper.getByRole("button", { name: "Reply", exact: true }).click();
      await stepper.getByRole("textbox").fill(followUp);
      const [posted] = await Promise.all([
        page.waitForResponse((r) => r.request().method() === "POST" && new URL(r.url()).pathname === "/api/comments"),
        stepper.getByRole("button", { name: "Send reply", exact: true }).click(),
      ]);
      expect(posted.ok()).toBe(true);
      const { comment } = await posted.json();
      const pending = await readPage(successor.id);
      expect(pending).toMatchObject({
        artifact: successor,
        comments: [{ id: comment.id, content: followUp, parentCommentId: original.id, htmlAnchor: original.htmlAnchor }],
      });
      const response = "The proposed stream reads the archive without creating a local copy.";
      const result = JSON.parse((await run(project, "reply-comment", "--session-id", resumed.sessionId,
        "--artifact-id", pending.artifact.id, "--comment-id", pending.comments[0].id,
        "--request-id", randomUUID(), "--answer", response)).stdout);
      expect(result).toMatchObject({ artifactId: successor.id, commentId: comment.id });
      // The thread opens by itself once there are replies.
      await expect(stepper.getByText(response, { exact: true })).toBeVisible();
      await expect(row.getByTestId("page-annotation-ruled-out")).toContainText(rejectedText);
      expect(await readPage(successor.id)).toMatchObject({ artifact: successor, comments: [], notes: [] });
      expect(await readPage()).toEqual({ ...pageFeedback, artifact: { ...pageFeedback.artifact, status: "superseded" }, successor });
    });

    const inlineFile = path.join(root, "inline-page.html");
    await fs.writeFile(inlineFile, "<h1>Inline page</h1><p>Read the archived events.</p>");
    const inline = JSON.parse((await run(project, "present", "page", "--session-id", resumed.sessionId,
      "--request-id", randomUUID(), "--file", inlineFile, "--title", "Inline page")).stdout);
    const anchor = { htmlAnchor: { kind: "element", locator: "p", quote: "Read the archived events.", version: 1 } };
    const acknowledgedId = "cmt_inline_ack";
    const pendingId = "cmt_inline_pending";
    await resumedClient.addComment({
      id: acknowledgedId, artifactId: inline.artifactId, author: "human", content: "Clarify event order.", target: anchor,
    });
    await resumedClient.addComment({
      id: pendingId, artifactId: inline.artifactId, author: "human", content: "Where are the logs?", intent: "question", target: anchor,
    });
    await page.locator(`button[data-artifact-item="${inline.artifactId}"]`).click();
    const inlinePane = page.locator(`[data-dp-pane][data-artifact-id="${inline.artifactId}"]:not([inert])`);
    const collapsed = inlinePane.getByRole("button", { name: /Respond \/ Request changes \/ Reject/ });
    const editor = inlinePane.getByPlaceholder(/Respond to the agent on this artifact/);
    const verdictReason = "Please show the event order.";
    // The panel renders open for a moment, then collapses to the button once it
    // knows the end is off screen. Seeing the editor isn't a settled state, so
    // the fill is part of the retry; text in the box keeps the panel open.
    await expect(async () => {
      if (!(await editor.isVisible())) await collapsed.click({ timeout: 1_000 });
      await editor.fill(verdictReason, { timeout: 1_000 });
    }).toPass({ timeout: 15_000 });
    const [verdictResponse] = await Promise.all([
      page.waitForResponse((response) => response.url().endsWith(`/api/artifacts/${inline.artifactId}/status`) &&
        response.request().method() === "POST"),
      inlinePane.getByRole("button", { name: "Request changes", exact: true }).click(),
    ]);
    expect(verdictResponse.ok()).toBe(true);
    const inlineFeedback = await readPage(inline.artifactId);
    expect(inlineFeedback).toMatchObject({
      artifact: { id: inline.artifactId, status: "revised" },
      verdict: { at: expect.any(String), commentId: expect.any(String), status: "revised", reason: verdictReason },
      notes: [], omittedNotes: 0,
    });
    expect(inlineFeedback.comments.map((comment: { id: string }) => comment.id)).toEqual(expect.arrayContaining([acknowledgedId, pendingId]));
    await fs.writeFile(inlineFile, "<h1>Inline page</h1><p>Read retained event logs in order.</p>");
    const revisionId = randomUUID();
    const revise = (requestId: string) => run(project, "revise-page", "--session-id", resumed.sessionId,
      "--artifact-id", inline.artifactId, "--request-id", requestId, "--file", inlineFile, "--reason", "Clarify order",
      "--ack-comment-id", acknowledgedId);
    const revised = JSON.parse((await revise(revisionId)).stdout);
    expect(revised).toMatchObject({
      sessionId: resumed.sessionId, requestId: revisionId, parentArtifactId: inline.artifactId,
      artifactId: expect.stringMatching(/^art_/), version: 2, status: "draft",
      acknowledgedCommentIds: [acknowledgedId],
    });
    expect(JSON.parse((await revise(revisionId)).stdout)).toEqual({ ...revised, replayed: true });
    expect(await readPage(inline.artifactId)).toMatchObject({
      artifact: { id: inline.artifactId, status: "superseded" },
      successor: { id: revised.artifactId, status: "draft", version: 2 },
      verdict: inlineFeedback.verdict, comments: [{ id: pendingId }],
    });
    const staleRevision = await revise(randomUUID()).catch((err: { code: number; stdout: string; stderr: string }) => err);
    expect(staleRevision).toMatchObject({ code: 1, stderr: "" });
    expect(JSON.parse(staleRevision.stdout)).toMatchObject({
      isError: true, code: "parent_superseded", currentArtifactId: revised.artifactId, currentVersion: 2,
    });

    // #714 gap 11 — a <pre class="mermaid"> block is rendered to SVG by the
    // companion's ISOLATED renderer frame (real Mermaid in a real browser:
    // opaque-origin sandbox + no-network CSP), with Mermaid's node ids kept
    // for the annotator's diagram-node anchor (Mermaid 11 nodes carry no
    // data-id; the annotator reads the `-flowchart-<id>-N` id).
    const mermaidFile = path.join(root, "mermaid-page.html");
    await fs.writeFile(mermaidFile, '<h1>Flow</h1><pre class="mermaid">flowchart LR\n  Start[Start here] --&gt; Done[Done]</pre>');
    const mermaidPage = JSON.parse((await run(project, "present", "page", "--session-id", resumed.sessionId,
      "--request-id", randomUUID(), "--file", mermaidFile, "--title", "Mermaid page")).stdout);
    await page.locator(`button[data-artifact-item="${mermaidPage.artifactId}"]`).click();
    const mermaidFrame = page.locator(`[data-dp-pane][data-artifact-id="${mermaidPage.artifactId}"]:not([inert])`)
      .getByTestId("page-artifact").frameLocator("iframe");
    await expect(mermaidFrame.locator('[data-dp-mermaid="rendered"] svg g.node[id$="-flowchart-Start-0"]')).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('iframe[data-dp-mermaid-renderer][sandbox="allow-scripts"]')).toHaveCount(1);
    await expect(mermaidFrame.locator("pre.mermaid")).toHaveCount(0);
    await expect(mermaidFrame.locator("[data-dp-mermaid-note]")).toHaveCount(0);
    await page.goto("about:blank");
    await stopProjectDaemon(project);
    const beforeEnd = await receipt("resume", resumed.sessionId);
    expect((await readPage(inline.artifactId)).verdict).toEqual(inlineFeedback.verdict);
    expect(await readPage(revised.artifactId)).not.toHaveProperty("verdict");

    expect(await waitPage(mermaidPage.artifactId, 100)).toMatchObject({
      artifact: { id: mermaidPage.artifactId }, waitStatus: "timed_out", companionSeen: false,
    });
    await Promise.all([companionHydrated(), page.goto(beforeEnd.companionUrl)]);
    // #757 — exercise the installed CLI's long wait against actual hydrated
    // tabs. A test-only undici dispatch notification supplies a start barrier
    // without adding a daemon diagnostic API or exposing credentials.
    const preload = path.join(root, "wait-dispatch.mjs");
    await fs.writeFile(preload, `import { channel } from 'node:diagnostics_channel';
import { writeFileSync } from 'node:fs';
channel('undici:request:bodySent').subscribe(({ request }) => {
  if (request.path.split('?')[0].endsWith('/read-page-feedback')) {
    writeFileSync(process.env.DEEPPAIRING_E2E_WAIT_DISPATCH, '');
  }
});
`);
    const children = new Set<ChildProcess>();
    const startInstalledWait = async () => {
      const dispatched = path.join(root, `wait-dispatched-${randomUUID()}`);
      const child = spawnDiagnosticProcess(process.execPath, ["--import", pathToFileURL(preload).href, entry, "read-page-feedback",
        "--session-id", resumed.sessionId, "--artifact-id", mermaidPage.artifactId, "--wait-ms", "15000"], {
        cwd: project, env: { ...env, DEEPPAIRING_PROJECT_ROOT: project, DEEPPAIRING_E2E_WAIT_DISPATCH: dispatched },
      });
      children.add(child);
      let stdout = "";
      let stderr = "";
      child.stdout!.on("data", (bytes) => { stdout += String(bytes); });
      child.stderr!.on("data", (bytes) => { stderr += String(bytes); });
      let settled = false;
      const completed = new Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", (code, signal) => {
          settled = true;
          children.delete(child);
          resolve({ code, signal, stdout, stderr });
        });
      });
      const bound = setTimeout(() => child.kill("SIGKILL"), 20_000);
      void completed.finally(() => clearTimeout(bound)).catch(() => {});
      await expect.poll(() => fs.access(dispatched).then(() => true, () => false), {
        message: "Installed page wait dispatched", timeout: 10_000,
      }).toBe(true);
      // A completed real daemon round-trip follows dispatch while exact tabs
      // remain present; no wall-clock sleep guesses when the waiter starts.
      expect(await waitPage(mermaidPage.artifactId, 100)).toMatchObject({ waitStatus: "timed_out", companionSeen: true });
      return { child, completed, settled: () => settled };
    };
    const exactTab = await page.context().newPage();
    const siblingTab = await page.context().newPage();
    const hydrateTab = (tab: typeof page, target: SessionReceipt) => Promise.all([
      tab.waitForResponse((response) => new URL(response.url()).pathname ===
        `/api/companion-presence/${target.sessionId}/hydrated` && response.request().method() === "POST" && response.ok()),
      tab.goto(target.companionUrl),
    ]);
    try {
      const siblingReceipt = await receipt("resume", second.sessionId);
      await hydrateTab(siblingTab, siblingReceipt);
      await hydrateTab(exactTab, beforeEnd);
      if (process.platform !== "win32") {
        const interrupted = await startInstalledWait();
        expect(interrupted.child.kill("SIGINT")).toBe(true);
        expect(await interrupted.completed).toMatchObject({ code: 130, signal: null, stdout: "",
          stderr: "deepPairing: Page feedback wait interrupted.\n" });
      }

      const disconnected = await startInstalledWait();
      await page.goto("about:blank");
      // One remaining exact tab keeps the wait alive; a sibling cannot take
      // its place once that final exact tab leaves.
      expect(await waitPage(mermaidPage.artifactId, 100)).toMatchObject({ waitStatus: "timed_out", companionSeen: true });
      expect(disconnected.settled()).toBe(false);
      await exactTab.goto("about:blank");
      const lost = await disconnected.completed;
      expect(lost).toMatchObject({ code: 0, signal: null, stderr: "" });
      expect(JSON.parse(lost.stdout)).toMatchObject({ waitStatus: "companion_disconnected", companionSeen: true });

      await hydrateTab(page, beforeEnd);
      const reconnected = await startInstalledWait();
      await page.goto("about:blank");
      // Hydration within the grace interval cancels the old loss timer.
      await hydrateTab(exactTab, beforeEnd);
      // A bounded product wait runs past the old five-second grace. The
      // original waiter must still be pending until real feedback arrives.
      expect(await waitPage(mermaidPage.artifactId, 6_000)).toMatchObject({ waitStatus: "timed_out", companionSeen: true });
      expect(reconnected.settled()).toBe(false);
      const current = readDaemonInfo(project)!;
      await new DaemonClient(current.port, resumed.sessionId, project, current.authToken!).addComment({
        id: `cmt_reconnected_${randomUUID()}`, artifactId: mermaidPage.artifactId, author: "human", content: "Companion returned.",
      });
      const returned = await reconnected.completed;
      expect(returned).toMatchObject({ code: 0, signal: null, stderr: "" });
      expect(JSON.parse(returned.stdout)).toMatchObject({ waitStatus: "feedback_available", companionSeen: true });
      await hydrateTab(page, beforeEnd);
    } finally {
      await Promise.all([...children].map((child) => new Promise<void>((resolve) => {
        child.once("close", () => resolve());
        child.kill("SIGKILL");
      })));
      await Promise.all([exactTab.close(), siblingTab.close()]);
    }
    await page.getByRole("button", { name: "End review…", exact: true }).click();
    const endRequest = page.waitForResponse((response) =>
      new URL(response.url()).pathname === `/api/sessions/${resumed.sessionId}/end-review` && response.request().method() === "POST");
    await page.getByRole("button", { name: "End review", exact: true }).click();
    const endResponse = await endRequest;
    expect(endResponse.ok()).toBe(true);
    const ended = await endResponse.json();
    expect(ended).toMatchObject({ sessionId: resumed.sessionId, endedAt: expect.any(String) });
    expect(await waitPage(inline.artifactId, 1_000)).toMatchObject({
      artifact: { id: inline.artifactId }, waitStatus: "session_ended", comments: [{ id: pendingId }],
    });
    await page.goto("about:blank");
    await stopProjectDaemon(project);
    const history = await receipt("resume", resumed.sessionId);
    expect(history).toMatchObject({ sessionId: resumed.sessionId, endedAt: ended.endedAt });
    const historyUrl = new URL(history.companionUrl);
    expect([...historyUrl.searchParams]).toEqual([["history", resumed.sessionId]]);
    const sockets: string[] = [];
    page.on("websocket", (socket) => sockets.push(socket.url()));
    await page.goto(history.companionUrl);
    await expect(page.getByRole("heading", { name: "Review history" })).toBeVisible();
    const historicalPage = page.locator(`button[data-artifact-item="${mermaidPage.artifactId}"]`);
    await expect(historicalPage).toBeVisible();
    await historicalPage.click();
    await expect(page.locator(`[data-dp-pane][data-artifact-id="${mermaidPage.artifactId}"]:not([inert])`)).toBeVisible();
    await expect(page.getByTitle("Leave a learner note on this event")).toHaveCount(0);
    await expect(page.getByTitle("Exit replay (Esc)")).toHaveCount(0);
    await expect(page.getByTitle("Click to rename")).toHaveCount(0);
    expect(sockets).toEqual([]);
  } finally {
    await page.close();
    await stopProjectDaemon(project);
    await stopProjectDaemon(otherProject);
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("standalone one-shot present page --file stays live for browser commenting after CLI exit (#819)", async ({ page }) => {
  test.setTimeout(60_000);
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "dp-one-shot-review-")));
  const home = path.join(root, "home");
  const project = path.join(root, "project");
  await Promise.all([home, project].map((dir) => fs.mkdir(dir)));
  const manifest = JSON.parse(await fs.readFile(path.join(packageRoot, "package.json"), "utf8")) as {
    bin: { deeppairing: string };
  };
  const entry = path.resolve(packageRoot, manifest.bin.deeppairing);
  const env: NodeJS.ProcessEnv = {
    ...process.env, HOME: home, USERPROFILE: home, DEEPPAIRING_NO_OPEN: "1", CLAUDE_CONFIG_DIR: home,
    DEEPPAIRING_PROJECT_ROOT: project,
  };
  delete env.NODE_OPTIONS;
  delete env.CLAUDE_PROJECT_DIR;
  delete env.CLAUDE_CODE_SESSION_ID;
  delete env.DEEPPAIRING_PING;
  delete env.DEEPPAIRING_PING_URL;
  delete env.XDG_CONFIG_HOME;
  delete env.XDG_DATA_HOME;
  delete env.XDG_STATE_HOME;
  delete env.XDG_CACHE_HOME;

  try {
    const htmlFile = path.join(root, "one-shot.html");
    await fs.writeFile(
      htmlFile,
      "<!doctype html><title>One-Shot Review</title><h1>One-Shot Review</h1><p>Verify browser feedback after CLI exit.</p>",
      "utf8",
    );
    const presentRes = await exec(process.execPath, [entry, "present", "page", "--file", htmlFile], {
      cwd: project, env, timeout: 25_000,
    });
    const presented = JSON.parse(presentRes.stdout) as {
      sessionId: string; requestId: string; artifactId: string; companionUrl: string;
    };
    expect(presented.sessionId).toMatch(/^review_/);
    expect(presented.artifactId).toMatch(/^art_/);
    expect(new URL(presented.companionUrl).searchParams.get("session")).toBe(presented.sessionId);
    expect(await fs.readdir(project)).not.toContain(".claude");
    expect(await fs.readdir(project)).not.toContain(".mcp.json");

    const companionHydrated = () => page.waitForResponse((response) =>
      new URL(response.url()).pathname === `/api/companion-presence/${presented.sessionId}/hydrated` &&
      response.request().method() === "POST" && response.ok());
    await Promise.all([companionHydrated(), page.goto(presented.companionUrl)]);

    const pagePane = page.locator(`[data-dp-pane][data-artifact-id="${presented.artifactId}"]:not([inert])`);
    const frame = pagePane.getByTestId("page-artifact").frameLocator("iframe");
    const composer = pagePane.getByTestId("page-anchor-composer");
    await expect(frame.getByRole("heading", { name: "One-Shot Review" })).toBeVisible({ timeout: 15_000 });
    await frame.getByRole("heading", { name: "One-Shot Review" }).click();
    const question = "Does one-shot stay open for comments after CLI exit?";
    await composer.getByLabel("Comment on the selected spot").fill(question);
    await composer.getByRole("button", { name: "Ask", exact: true }).click();
    await expect(composer.getByText(question, { exact: true }).and(page.locator(":not(textarea)"))).toBeVisible();

    const feedbackRes = await exec(
      process.execPath,
      [entry, "read-page-feedback", "--session-id", presented.sessionId, "--artifact-id", presented.artifactId],
      { cwd: project, env, timeout: 15_000 },
    );
    const feedback = JSON.parse(feedbackRes.stdout) as { comments: Array<{ content: string; intent?: string }> };
    expect(feedback.comments).toContainEqual(expect.objectContaining({ content: question, intent: "question" }));
  } finally {
    await page.close();
    await stopProjectDaemon(project);
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("companion honors ?artifact=<id> from page receipts and explains unknown or closed ids (#838)", async ({ page }) => {
  test.setTimeout(60_000);
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "dp-artifact-deeplink-")));
  const home = path.join(root, "home");
  const project = path.join(root, "project");
  await Promise.all([home, project].map((dir) => fs.mkdir(dir)));
  const manifest = JSON.parse(await fs.readFile(path.join(packageRoot, "package.json"), "utf8")) as {
    bin: { deeppairing: string };
  };
  const entry = path.resolve(packageRoot, manifest.bin.deeppairing);
  const env: NodeJS.ProcessEnv = {
    ...process.env, HOME: home, USERPROFILE: home, DEEPPAIRING_NO_OPEN: "1", CLAUDE_CONFIG_DIR: home,
    DEEPPAIRING_PROJECT_ROOT: project,
  };
  delete env.NODE_OPTIONS;
  delete env.CLAUDE_PROJECT_DIR;
  delete env.CLAUDE_CODE_SESSION_ID;
  delete env.DEEPPAIRING_PING;
  delete env.DEEPPAIRING_PING_URL;
  delete env.XDG_CONFIG_HOME;
  delete env.XDG_DATA_HOME;
  delete env.XDG_STATE_HOME;
  delete env.XDG_CACHE_HOME;

  try {
    const file1 = path.join(root, "page-1.html");
    const file2 = path.join(root, "page-2.html");
    await fs.writeFile(file1, "<!doctype html><title>Page One</title><h1>Page One</h1><p>First review page.</p>", "utf8");
    await fs.writeFile(file2, "<!doctype html><title>Page Two</title><h1>Page Two</h1><p>Targeted deep link page.</p>", "utf8");

    const r1 = JSON.parse((await exec(process.execPath, [entry, "present", "page", "--file", file1], {
      cwd: project, env, timeout: 25_000,
    })).stdout) as { sessionId: string; artifactId: string; companionUrl: string; artifactUrl: string };
    expect(r1.artifactUrl).toBe(`${r1.companionUrl}&artifact=${r1.artifactId}`);

    const r2 = JSON.parse((await exec(process.execPath, [entry, "present", "page", "--session-id", r1.sessionId, "--file", file2], {
      cwd: project, env, timeout: 25_000,
    })).stdout) as { sessionId: string; artifactId: string; companionUrl: string; artifactUrl: string };
    expect(r2.sessionId).toBe(r1.sessionId);
    expect(r2.artifactUrl).toBe(`${r2.companionUrl}&artifact=${r2.artifactId}`);

    const companionHydrated = () => page.waitForResponse((response) =>
      new URL(response.url()).pathname === `/api/companion-presence/${r1.sessionId}/hydrated` &&
      response.request().method() === "POST" && response.ok());

    await Promise.all([companionHydrated(), page.goto(r2.artifactUrl)]);
    const pane2 = page.locator(`[data-dp-pane][data-artifact-id="${r2.artifactId}"]:not([inert])`);
    await expect(pane2).toBeVisible({ timeout: 15_000 });
    await expect(pane2.getByTestId("page-artifact").frameLocator("iframe").getByRole("heading", { name: "Page Two" })).toBeVisible({ timeout: 15_000 });
    await expect(page.locator(`[data-artifact-item="${r2.artifactId}"]`)).toHaveAttribute("aria-current", "true");

    // An unknown artifact falls back to the session view with a notice.
    const unknownUrl = new URL(r2.companionUrl);
    unknownUrl.searchParams.set("artifact", "art_does_not_exist");
    await Promise.all([companionHydrated(), page.goto(unknownUrl.href)]);
    const notice = page.getByTestId("artifact-link-notice");
    await expect(notice.getByRole("status")).toContainText("Artifact not found in this session", { timeout: 15_000 });
    await expect(notice.getByRole("status")).toContainText("Ask for a new link that includes both the session and the artifact.");

    // Approve page 2, then open its artifactUrl cleanly: closed artifacts fall back to session view with toast.
    await Promise.all([companionHydrated(), page.goto(r2.artifactUrl)]);
    await expect(pane2).toBeVisible({ timeout: 15_000 });
    await pane2.getByRole("button", { name: "Approve", exact: true }).click();
    await expect(pane2.getByText("Approved", { exact: true })).toBeVisible({ timeout: 15_000 });

    await page.evaluate(() => window.localStorage.clear());
    await Promise.all([companionHydrated(), page.goto(r2.artifactUrl)]);
    await expect(page.getByText("That artifact is closed")).toBeVisible({ timeout: 15_000 });
    const pane1 = page.locator(`[data-dp-pane][data-artifact-id="${r1.artifactId}"]:not([inert])`);
    await expect(pane1).toBeVisible({ timeout: 15_000 });
  } finally {
    await page.close();
    await stopProjectDaemon(project);
    await fs.rm(root, { recursive: true, force: true });
  }
});
