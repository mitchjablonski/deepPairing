import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { test, expect } from "./test.js";
import { AttentionDaemon } from "./attention-walkthrough-harness.js";

test("#878–#880 the proposal fits desktop and 390px and carries direction through revision and evidence", async ({ page }, info) => {
  test.setTimeout(120_000);
  const html = await readFile(new URL("../../../docs/design/human-review/proposal.html", import.meta.url), "utf8");
  const walkthrough = await readFile(new URL("../../../docs/design/human-review/README.md", import.meta.url), "utf8");
  const entry = fileURLToPath(new URL("../dist/cli/init.js", import.meta.url));
  const exec = promisify(execFile);
  const daemon = await AttentionDaemon.create(info);

  try {
    // Only use public commands and their receipts to advance the review.
    const cli = async (...args: string[]) => {
      const { stdout } = await exec(process.execPath, [entry, ...args], {
        cwd: daemon.project, timeout: 40_000,
        env: {
          HOME: daemon.home, USERPROFILE: daemon.home, CLAUDE_CONFIG_DIR: daemon.home,
          DEEPPAIRING_PROJECT_ROOT: daemon.project, DEEPPAIRING_NO_OPEN: "1",
          DEEPPAIRING_PORT_BASE: process.env.DEEPPAIRING_PORT_BASE,
          DEEPPAIRING_PORT_SPAN: process.env.DEEPPAIRING_PORT_SPAN,
        },
      });
      return JSON.parse(stdout);
    };
    const present = async (file: string, content: string, sessionId?: string) => {
      await writeFile(path.join(daemon.project, file), content, "utf8");
      const receipt = await cli("present", "page", ...(sessionId ? ["--session-id", sessionId] : []), "--file", file);
      expect(receipt).toMatchObject({
        artifactId: expect.stringMatching(/^art_/), sessionId: sessionId ?? expect.stringMatching(/^review_/),
      });
      const url = new URL(receipt.artifactUrl);
      expect(url.origin).toBe("http://localhost:" + new URL(daemon.baseURL).port);
      expect(url.searchParams.get("session")).toBe(receipt.sessionId);
      expect(url.searchParams.get("artifact")).toBe(receipt.artifactId);
      return receipt as { sessionId: string; artifactId: string; artifactUrl: string };
    };
    const { sessionId: session, artifactId, artifactUrl } = await present("proposal.html", html);
    const read = (id: string, wait = false) => cli("read-page-feedback", "--session-id", session,
      "--artifact-id", id, ...(wait ? ["--wait-ms", "30000"] : []));

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(artifactUrl);

    const pane = page.locator(`[data-dp-pane][data-artifact-id="${artifactId}"]:not([inert])`);
    const artifact = pane.getByTestId("page-artifact");
    const frame = artifact.frameLocator("iframe");
    const options = frame.locator("#sign-out-options");
    await expect(options).toBeVisible({ timeout: 15_000 });

    for (const width of [1440, 390]) {
      await test.step("Read both policies at " + width + "px", async () => {
        await page.setViewportSize({ width, height: 900 });
        await expect.poll(() => options.evaluate(() => matchMedia("(max-width: 480px)").matches)).toBe(width === 390);
        for (const selector of ["#discard dt", "#discard dd", "#retain dt", "#retain dd"]) {
          const part = options.locator(selector);
          await expect(part).toBeVisible();
          await expect(part).toHaveText(/\S/);
        }
        const layout = await options.evaluate((list) => {
          const rect = (element: Element) => {
            const { left, right, top, bottom } = element.getBoundingClientRect();
            return { left, right, top, bottom };
          };
          const policy = (id: string) => {
            const group = list.querySelector(id)!;
            return { term: rect(group.querySelector("dt")!), description: rect(group.querySelector("dd")!) };
          };
          return {
            width: document.documentElement.clientWidth,
            scrollWidth: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth),
            discard: policy("#discard"),
            retain: policy("#retain"),
          };
        });
        expect(layout.scrollWidth).toBeLessThanOrEqual(layout.width);
        for (const { term, description } of [layout.discard, layout.retain]) {
          for (const box of [term, description]) {
            expect(box.left).toBeGreaterThanOrEqual(0);
            expect(box.right).toBeLessThanOrEqual(layout.width);
            expect(box.bottom).toBeGreaterThan(box.top);
          }
          if (width === 390) {
            expect(description.top).toBeGreaterThanOrEqual(term.bottom - 1);
          } else {
            expect(description.left).toBeGreaterThanOrEqual(term.right - 1);
            expect(description.top).toBeLessThan(term.bottom);
          }
        }
        expect(layout.retain.term.top).toBeGreaterThanOrEqual(layout.discard.description.bottom - 1);
        expect(await artifact.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
      });
    }

    const signOut = frame.locator("#sign-out");
    const quote = (await signOut.innerText()).replace(/\s+/g, " ").trim();
    await signOut.scrollIntoViewIfNeeded();
    await signOut.click();
    const composer = artifact.getByTestId("page-anchor-composer");
    await expect(composer).toBeVisible();
    const direction = "Neither option. Ask me whether to discard or keep the draft just before sign-out. If I keep it, allow recovery only after the original account signs in again.";
    await composer.getByLabel("Comment on the selected spot").fill(direction);
    const posted = page.waitForResponse((response) =>
      response.request().method() === "POST" && new URL(response.url()).pathname === "/api/comments");
    await composer.getByRole("button", { name: "Send", exact: true }).click();

    const response = await posted;
    expect(response.status()).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({
      comment: {
        id: expect.any(String), author: "human", content: direction, parentCommentId: null,
        target: { artifactId, htmlAnchor: { kind: "element", locator: "#sign-out", quote, version: 1 } },
      },
    });
    const pending = await read(artifactId, true);
    expect(pending).toMatchObject({
      waitStatus: "feedback_available", artifact: { id: artifactId, version: 1, status: "draft" },
      comments: [{ id: body.comment.id, content: direction, htmlAnchor: body.comment.target.htmlAnchor }],
    });
    expect(pending.verdict).toBeUndefined();
    const { id: commentId, htmlAnchor } = pending.comments[0];
    await expect(artifact.getByTestId("page-annotation").getByText(direction, { exact: true })).toBeVisible();
    expect(await daemon.artifacts(session)).toContainEqual(expect.objectContaining({ id: artifactId, status: "draft" }));

    const counter = "I can keep recovery private to the original account and limit it to this tab. Should we ask before sign-out on a shared device, or always discard there? That choice is open.";
    const revisedPassage = "If you choose Keep before signing out, only your original account could recover the draft in this tab.";
    const openChoice = "Still open: Ask before sign-out on a shared device, or always discard there?";
    const revisedHtml = html
      .replace(/(<p id="sign-out" data-dp-decision>)[^<]*(<\/p>)/, `$1${revisedPassage}$2\n    <p id="sign-out-choice">${openChoice}</p>`)
      .replace(/(<p id="recommendation">)[^<]*(<\/p>)/, "$1Proposed safeguard: clear any retained draft when the tab closes.$2");

    const successorId = await test.step("Reply to the original note and revise the proposal", async () => {
      const reply = await cli("reply-comment", "--session-id", session, "--artifact-id", artifactId,
        "--comment-id", commentId, "--request-id", randomUUID(), "--answer", counter);
      expect(reply).toMatchObject({
        sessionId: session, artifactId, commentId, replyCommentId: expect.any(String),
      });
      const afterReply = await read(artifactId);
      expect(afterReply).toMatchObject({ artifact: { id: artifactId, status: "draft" }, comments: [] });
      expect(afterReply.verdict).toBeUndefined();

      await writeFile(path.join(daemon.project, "proposal-v2.html"), revisedHtml, "utf8");
      const revision = await cli("revise-page", "--session-id", session, "--artifact-id", artifactId,
        "--request-id", randomUUID(), "--file", "proposal-v2.html",
        "--reason", "Keep recovery private to the original account while the reviewer decides when to offer it.");
      expect(revision).toMatchObject({
        sessionId: session, parentArtifactId: artifactId, artifactId: expect.stringMatching(/^art_/), version: 2, status: "draft",
      });
      const revisedId: string = revision.artifactId;
      expect(revisedId).not.toBe(artifactId);
      expect(await daemon.artifacts(session)).toContainEqual(expect.objectContaining({ id: artifactId, status: "superseded" }));
      return revisedId;
    });

    await test.step("Reopen the exact original with its thread, then open v2", async () => {
      const original = new URL(artifactUrl);
      original.searchParams.set("view", "focus");
      await page.goto(original.href);

      const focus = page.getByTestId("focus-view");
      const originalPage = focus.locator(`[data-dp-pane][data-artifact-id="${artifactId}"]`).getByTestId("page-artifact");
      await expect(originalPage.frameLocator("iframe").locator("#sign-out")).toHaveText(quote);
      await originalPage.getByTestId("page-annotation").filter({ hasText: direction }).click();

      const stepper = originalPage.getByTestId("page-comment-stepper");
      await expect(stepper.getByTestId("page-stepper-text")).toHaveText(direction);
      await stepper.getByTestId("page-stepper-thread-toggle").click();
      const thread = stepper.getByTestId("page-stepper-thread");
      await expect(thread.getByText("Agent", { exact: true })).toBeVisible();
      await expect(thread.getByText(counter, { exact: true })).toBeVisible();
      await stepper.getByRole("button", { name: "Close the comment stepper" }).click();

      const openNewer = focus.getByTestId("focus-open-newer");
      await expect(openNewer).toHaveAccessibleName(/Open v2/);
      await openNewer.click();
      const successorPage = focus.locator(`[data-dp-pane][data-artifact-id="${successorId}"]`).getByTestId("page-artifact");
      const successorFrame = successorPage.frameLocator("iframe");
      await expect(successorFrame.locator("#sign-out")).toHaveText(revisedPassage);
      await expect(successorFrame.locator("#sign-out-choice")).toHaveText(openChoice);
      expect(await daemon.artifacts(session)).toContainEqual(expect.objectContaining({ id: successorId, status: "draft" }));
    });

    await test.step("Hold rollout on an untested requirement at 390px", async () => {
      const fixture = walkthrough.match(/(?:^|\r?\n)### Current visible behavior\r?\n\r?\n`{3}html\r?\n([\s\S]+?)\r?\n`{3}/)?.[1];
      if (!fixture) throw new Error("The walkthrough is missing its current-visible-behavior example");
      if (!/^art_[a-z0-9_-]+$/i.test(artifactId) || !/^cmt_[a-z0-9_-]+$/i.test(commentId)) {
        throw new Error("Expected plain artifact and comment IDs in the walkthrough receipts");
      }
      const baselineHtml = fixture.replace("<code>V1</code>", "<code>" + artifactId + "</code>")
        .replace("<code>COMMENT</code>", "<code>" + commentId + "</code>")
        .replace('<p id="concern"', '<p id="open-rule">' + openChoice + '</p>\n<p id="concern"');
      const extraRequirement = "Closing the tab must clear the draft.";
      const stricterHtml = baselineHtml.replace(/(<p id="criterion">[^\r\n]*)(<\/p>)/, "$1 " + extraRequirement + "$2");

      await page.setViewportSize({ width: 390, height: 900 });
      const openEvidence = async (evidenceHtml: string, input: "keyboard" | "pointer") => {
        const { artifactId: id, artifactUrl: link } = await present("evidence.html", evidenceHtml, session);
        await page.goto(link);
        const evidencePane = page.locator(`[data-dp-pane][data-artifact-id="${id}"]:not([inert])`);
        const evidence = evidencePane.getByTestId("page-artifact");
        const evidenceFrame = evidence.frameLocator("iframe");
        const criterion = evidenceFrame.locator("#criterion");
        await expect(criterion).toBeVisible();
        await expect(evidenceFrame.locator("#concern")).toHaveText(
          "Source concern — Artifact " + artifactId + " (v1), comment " + commentId + " at " + htmlAnchor.locator + ".",
        );
        await expect(evidenceFrame.locator("#open-rule")).toHaveText(openChoice);
        const trace = evidenceFrame.locator("#trace");
        const summary = trace.locator("summary");
        await expect(trace).toHaveJSProperty("open", false);
        if (input === "keyboard") {
          await summary.press("Enter");
        } else {
          // Scrolling to the end expands the sticky footer. Let it take up its
          // full height before locating the last control inside the iframe.
          const footer = evidence.locator("[data-dp-sticky-chrome]");
          const scrollToEnd = () => evidencePane.evaluate((pane) => { pane.scrollTop = pane.scrollHeight; });
          await scrollToEnd();
          const reply = footer.getByRole("textbox");
          // Focusing the reply keeps it expanded when the frame scrolls.
          await reply.focus();
          await summary.evaluate((el) => el.scrollIntoView({ block: "end", behavior: "instant" }));
          await scrollToEnd();
          await expect.poll(async () => {
            const [control, bar, pane] = await Promise.all([
              summary.boundingBox(), footer.boundingBox(), evidencePane.boundingBox(),
            ]);
            return !!control && !!bar && !!pane && await reply.isVisible() &&
              control.y >= Math.max(0, pane.y) && control.y + control.height <= Math.min(bar.y, pane.y + pane.height);
          }).toBe(true);
          await summary.click();
          await expect(evidence.getByTestId("page-anchor-composer")).toHaveCount(0);
        }
        await expect(trace).toHaveJSProperty("open", true);
        await expect(trace.locator("li")).toHaveCount(4);
        await expect(trace.locator("li").last()).toBeVisible();
        expect(await criterion.evaluate(() =>
          Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) <= document.documentElement.clientWidth,
        )).toBe(true);
        expect(await evidence.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
        const observations = [];
        for (const selector of ["#result", "#privacy", "#gap", "#trace"]) {
          const observation = evidenceFrame.locator(selector);
          await expect(observation).toBeVisible();
          observations.push(await observation.innerText());
        }
        return { id, evidence, frame: evidenceFrame, criterion: await criterion.innerText(), observations };
      };

      const baseline = await openEvidence(baselineHtml, "keyboard");
      expect(baseline.criterion).not.toContain(extraRequirement);
      const stricter = await openEvidence(stricterHtml, "pointer");
      expect(stricter.id).not.toBe(baseline.id);
      expect(stricter.criterion).toBe(baseline.criterion + " " + extraRequirement);
      expect(stricter.observations).toEqual(baseline.observations);

      const gap = stricter.frame.locator("#gap");
      const gapQuote = (await gap.innerText()).replace(/\s+/g, " ").trim();
      await gap.scrollIntoViewIfNeeded();
      await gap.click();
      const composer = stricter.evidence.getByTestId("page-anchor-composer");
      const objection = "Hold rollout until tab-close clearing is tested.";
      await composer.getByLabel("Comment on the selected spot").fill(objection);
      const [response] = await Promise.all([
        page.waitForResponse((res) => res.request().method() === "POST" && new URL(res.url()).pathname === "/api/comments"),
        composer.getByRole("button", { name: "Send", exact: true }).click(),
      ]);
      expect(response.status()).toBe(200);
      const { comment } = await response.json();
      expect(comment).toMatchObject({
        id: expect.any(String), author: "human", content: objection, parentCommentId: null,
        target: { artifactId: stricter.id, htmlAnchor: { kind: "element", locator: "#gap", quote: gapQuote, version: 1 } },
      });

      await expect(stricter.evidence.getByTestId("page-annotation").getByText(objection, { exact: true })).toBeVisible();
      // Check the expanded controls, not just a collapsed bar or a clipped container.
      const footer = stricter.evidence.locator("[data-dp-sticky-chrome]");
      const expand = footer.getByRole("button", { name: /Respond \/ Request changes \/ Reject/ });
      if (await expand.isVisible()) await expand.click();
      const note = footer.getByRole("textbox");
      await expect(note).toBeVisible();
      for (const text of ["", "Please verify this on the current build."]) {
        await note.fill(text);
        const names = ["Respond", "Ask", text ? "Approve with note" : "Approve", "Request changes", "Reject"];
        for (const name of names) {
          const button = footer.getByRole("button", { name, exact: true });
          await expect(button).toBeVisible();
          await expect(button).toBeInViewport({ ratio: 1 });
        }
        expect(await footer.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
      }
      await note.fill("");
      const feedback = await read(stricter.id, true);
      expect(feedback).toMatchObject({ sessionId: session, waitStatus: "feedback_available" });
      expect(feedback.artifact).toEqual({ id: stricter.id, version: 1, status: "draft" });
      expect(feedback.verdict).toBeUndefined();
      expect(feedback.comments).toEqual([expect.objectContaining({
        id: comment.id, content: objection, parentCommentId: null, htmlAnchor: comment.target.htmlAnchor,
      })]);
      expect(await daemon.artifacts(session)).toContainEqual(expect.objectContaining({ id: successorId, status: "draft" }));

      await page.getByRole("button", { name: "End review…", exact: true }).click();
      const [ended] = await Promise.all([
        page.waitForResponse((res) => res.request().method() === "POST" &&
          new URL(res.url()).pathname === `/api/sessions/${session}/end-review`),
        page.getByRole("button", { name: "End review", exact: true }).click(),
      ]);
      expect(ended.ok()).toBe(true);
      const history = await read(stricter.id, true);
      expect(history).toMatchObject({
        sessionId: session, waitStatus: "session_ended", artifact: feedback.artifact,
        comments: [{ id: comment.id, content: objection, htmlAnchor: comment.target.htmlAnchor }],
      });
      expect(history.verdict).toBeUndefined();
    });
  } finally {
    await daemon.close(info);
  }
});
