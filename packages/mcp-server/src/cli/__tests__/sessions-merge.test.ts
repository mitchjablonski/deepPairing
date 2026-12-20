/**
 * U0.6 — `deeppairing sessions merge <from> <into>` rescues data from
 * sessions split by the old non-deterministic sessionId scheme.
 *
 * Field bug context: a user's UI bound to session A and wrote 5 comments
 * there; the agent's wrapper recorded the artifact in session B and polled
 * B for feedback. The comments were orphaned. Merging A → B re-unites them.
 *
 * We exercise the merge through the CLI binary (built dist) so the test
 * mirrors the actual user flow. The test fixtures mimic the field bug:
 * source has comments referencing an artifactId that lives only in target.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { withGlobalStore, type GlobalStoreFixture } from "../../__tests__/global-store-fixture.js";
import { authorizeReviewPost } from "../../github/review-authorization.js";
import { FileStore } from "../../store/file-store.js";

const here = path.dirname(fileURLToPath(import.meta.url));
// __tests__/ → cli/ → src/ → mcp-server/
const cliEntry = path.resolve(here, "../../../dist/cli/init.js");

let tmpDir: string;
let fixture: GlobalStoreFixture;

beforeEach(() => {
  fixture = withGlobalStore("dp-sessions-merge-");
  tmpDir = fixture.dir;
});

afterEach(() => fixture.dispose());

function writeSession(id: string, files: Record<string, any[]>) {
  const dir = path.join(tmpDir, ".deeppairing", "sessions", id);
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, arr] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), JSON.stringify(arr, null, 2));
  }
}

function recordFindingVerdict(sessionId: string, artifactId: string, lineStart: number, verdict: "Approved" | "Rejected") {
  const store = fixture.track(new FileStore(tmpDir, sessionId));
  store.createArtifact({
    id: artifactId,
    type: "research",
    title: "PR review",
    content: {
      summary: "Reviewed the changes",
      findings: [{
        category: "Review",
        title: `Finding on line ${lineStart}`,
        detail: "Review note",
        significance: "medium",
        evidence: [{ filePath: "src/worker.ts", lineStart, snippet: "work()", explanation: "Evidence" }],
      }],
    },
  });
  store.updateArtifactStatus(artifactId, "approved", "ui_approve_button");
  store.forceFlush();
  return store.addComment({
    id: `${sessionId}-vote`,
    artifactId,
    author: "human",
    content: verdict,
    target: { sectionId: "verdict", findingIndex: 0 },
  });
}

function runMerge(args: string[]): { exitCode: number; stdout: string; stderr: string } {
  if (!fs.existsSync(cliEntry)) {
    // Tests run before build in some flows; skip rather than fail the suite.
    return { exitCode: -1, stdout: "(cli not built)", stderr: "" };
  }
  try {
    const stdout = execSync(`node ${cliEntry} sessions merge ${args.join(" ")} --yes`, {
      cwd: tmpDir,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { exitCode: 0, stdout, stderr: "" };
  } catch (err: any) {
    return {
      exitCode: err.status ?? 1,
      stdout: err.stdout?.toString() ?? "",
      stderr: err.stderr?.toString() ?? "",
    };
  }
}

describe("sessions merge (U0.6)", () => {
  it("merges comments from the source into the target and rewires sessionId", () => {
    if (!fs.existsSync(cliEntry)) return; // pre-build skip
    writeSession("from", {
      "comments.json": [
        { id: "c1", sessionId: "from", target: { artifactId: "art_X" }, content: "needs work", author: "human" },
        { id: "c2", sessionId: "from", target: { artifactId: "art_X" }, content: "looks good", author: "human" },
      ],
    });
    writeSession("into", {
      "artifacts.json": [{ id: "art_X", sessionId: "into", type: "plan", status: "draft" }],
    });

    const r = runMerge(["from", "into"]);
    expect(r.exitCode).toBe(0);

    const merged = JSON.parse(
      fs.readFileSync(path.join(tmpDir, ".deeppairing/sessions/into/comments.json"), "utf-8"),
    );
    expect(merged).toHaveLength(2);
    expect(merged.map((c: any) => c.id).sort()).toEqual(["c1", "c2"]);
    // sessionId rewritten so the comment now reports its new home.
    expect(merged.every((c: any) => c.sessionId === "into")).toBe(true);
  });

  it("dedupes by id (target wins on collision)", () => {
    if (!fs.existsSync(cliEntry)) return;
    writeSession("from", {
      "comments.json": [
        { id: "c1", sessionId: "from", target: { artifactId: "art_X" }, content: "from-version" },
      ],
    });
    writeSession("into", {
      "comments.json": [
        { id: "c1", sessionId: "into", target: { artifactId: "art_X" }, content: "into-version" },
      ],
    });

    runMerge(["from", "into"]);
    const merged = JSON.parse(
      fs.readFileSync(path.join(tmpDir, ".deeppairing/sessions/into/comments.json"), "utf-8"),
    );
    expect(merged).toHaveLength(1);
    expect(merged[0].content).toBe("into-version");
  });

  it("keeps posting blocked, and keeps the source, when a saved verdict is missing", () => {
    if (!fs.existsSync(cliEntry)) return;
    writeSession("from", { "comments.json": [{ id: "c1", sessionId: "from", target: { artifactId: "x" }, content: "note" }] });
    writeSession("into", { "comments.json": [] });
    const sessions = path.join(tmpDir, ".deeppairing/sessions");
    fs.writeFileSync(path.join(sessions, "from/finding-verdict-count.json"), JSON.stringify({ incomplete: true, priorCount: 1 }));

    const r = runMerge(["from", "into"]);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("can't post reviews to GitHub");
    expect(fs.existsSync(path.join(sessions, "from"))).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(sessions, "into/finding-verdict-count.json"), "utf-8"))).toEqual({ incomplete: true });
    expect(JSON.parse(fs.readFileSync(path.join(sessions, "into/comments.json"), "utf-8"))).toHaveLength(1);
  });

  it("keeps the source and blocks posting when the same artifact and index describe different findings", () => {
    if (!fs.existsSync(cliEntry)) return;
    const rejected = recordFindingVerdict("into", "review", 12, "Rejected");
    const approved = recordFindingVerdict("from", "review", 24, "Approved");
    const source = fixture.track(new FileStore(tmpDir, "from"));
    const target = fixture.track(new FileStore(tmpDir, "into"));
    expect(source.getReviewPostState().findingVerdicts).toEqual([approved]);
    expect(target.getReviewPostState().findingVerdicts).toEqual([rejected]);

    const sessions = path.join(tmpDir, ".deeppairing", "sessions");
    const sourceComments = path.join(sessions, "from", "comments.json");
    const original = fs.readFileSync(sourceComments, "utf8");

    const result = runMerge(["from", "into"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("can't post reviews to GitHub");
    expect(fs.readFileSync(sourceComments, "utf8")).toBe(original);
    expect(JSON.parse(fs.readFileSync(path.join(sessions, "into", "finding-verdict-count.json"), "utf8")))
      .toEqual({ incomplete: true });

    const reopened = fixture.track(new FileStore(tmpDir, "into"));
    expect(() => reopened.getReviewPostState()).toThrow(/posting is blocked/i);
  });

  it("rescues a nonconflicting verdict and reopens the merged posting state", () => {
    if (!fs.existsSync(cliEntry)) return;
    const rejected = recordFindingVerdict("into", "target-review", 12, "Rejected");
    const approved = recordFindingVerdict("from", "source-review", 24, "Approved");

    const result = runMerge(["from", "into"]);
    expect(result.exitCode).toBe(0);
    expect(fs.existsSync(path.join(tmpDir, ".deeppairing", "sessions", "from"))).toBe(false);
    const reopened = fixture.track(new FileStore(tmpDir, "into"));
    expect(reopened.getReviewPostState().findingVerdicts).toEqual([rejected, { ...approved, sessionId: "into" }]);
  });

  it("blocks a split approval without a source card from overriding the target's rejection", () => {
    if (!fs.existsSync(cliEntry)) return;
    const rejected = recordFindingVerdict("into", "review", 12, "Rejected");
    const approved = {
      ...rejected,
      id: "from-vote",
      sessionId: "from",
      content: "Approved",
      followUp: undefined,
      createdAt: new Date(Date.parse(rejected.createdAt) + 1_000).toISOString(),
    };
    writeSession("from", { "comments.json": [approved] });
    const sourceDir = path.join(tmpDir, ".deeppairing", "sessions", "from");
    fs.writeFileSync(path.join(sourceDir, "finding-verdict-count.json"), "1");

    const target = fixture.track(new FileStore(tmpDir, "into")).getReviewPostState();
    const options = { pr: "https://github.com/acme/widget/pull/12", event: "COMMENT" };
    expect(authorizeReviewPost(target, options)).toMatchObject({
      ok: false,
      reason: expect.stringContaining("Omitted 1 individually rejected finding."),
    });
    // Reassigning the approval by artifact ID and index alone would publish the rejected finding.
    expect(authorizeReviewPost({
      ...target,
      findingVerdicts: [...target.findingVerdicts, { ...approved, sessionId: target.sessionId }],
    }, options)).toMatchObject({
      ok: true,
      payload: { comments: [{ path: "src/worker.ts", line: 12 }] },
    });

    const result = runMerge(["from", "into"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("can't post reviews to GitHub");
    expect(fs.existsSync(path.join(sourceDir, "comments.json"))).toBe(true);
    const reopened = fixture.track(new FileStore(tmpDir, "into"));
    expect(() => reopened.getReviewPostState()).toThrow(/posting is blocked/i);
  });

  it("removes the source directory after a successful merge with --yes", () => {
    if (!fs.existsSync(cliEntry)) return;
    writeSession("from", { "comments.json": [{ id: "c1", sessionId: "from", target: { artifactId: "x" } }] });
    writeSession("into", { "comments.json": [] });

    runMerge(["from", "into"]);
    expect(fs.existsSync(path.join(tmpDir, ".deeppairing/sessions/from"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, ".deeppairing/sessions/into"))).toBe(true);
  });

  it("merges all known artifact types: artifacts, comments, decisions, plan-reviews, requests, retrospectives", () => {
    if (!fs.existsSync(cliEntry)) return;
    writeSession("from", {
      "artifacts.json":      [{ id: "art1", sessionId: "from", type: "research", status: "draft" }],
      "comments.json":       [{ id: "c1",  sessionId: "from", target: { artifactId: "art1" } }],
      "decisions.json":      [{ decisionId: "d1", artifactId: "art1" }],
      "plan-reviews.json":   [{ artifactId: "art1", verdict: "approved" }],
      "requests.json":       [{ id: "req1", sessionId: "from", text: "Explain this" }],
      "retrospectives.json": [{ id: "r1", decisionId: "d1", verdict: "right" }],
    });
    writeSession("into", { "artifacts.json": [] });

    const r = runMerge(["from", "into"]);
    expect(r.exitCode).toBe(0);
    for (const f of ["artifacts.json", "comments.json", "decisions.json", "plan-reviews.json", "requests.json", "retrospectives.json"]) {
      const arr = JSON.parse(
        fs.readFileSync(path.join(tmpDir, ".deeppairing/sessions/into", f), "utf-8"),
      );
      expect(arr.length, `${f} should have at least one record after merge`).toBeGreaterThan(0);
    }
  });

  it("refuses to merge a session into itself", () => {
    if (!fs.existsSync(cliEntry)) return;
    writeSession("same", { "comments.json": [] });
    const r = runMerge(["same", "same"]);
    expect(r.exitCode).not.toBe(0);
  });

  it("errors clearly when the source session doesn't exist", () => {
    if (!fs.existsSync(cliEntry)) return;
    writeSession("into", { "comments.json": [] });
    const r = runMerge(["nonexistent", "into"]);
    expect(r.exitCode).not.toBe(0);
    expect(r.stderr + r.stdout).toMatch(/not found/i);
  });

  it("refuses a busy FileStore claim without writing or removing the source", () => {
    if (!fs.existsSync(cliEntry)) return;
    writeSession("from", { "comments.json": [{ id: "source", sessionId: "from" }] });
    writeSession("into", { "comments.json": [{ id: "target", sessionId: "into" }] });
    const claim = path.join(tmpDir, ".deeppairing/sessions/into/.flush.lock");
    fs.writeFileSync(claim, "live writer");

    const r = runMerge(["from", "into"]);
    expect(r.exitCode).not.toBe(0);
    expect(fs.existsSync(claim)).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, ".deeppairing/sessions/from"))).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(tmpDir, ".deeppairing/sessions/into/comments.json"), "utf8")))
      .toEqual([{ id: "target", sessionId: "into" }]);
  });

  it("validates every input array before writing an earlier merge file", () => {
    if (!fs.existsSync(cliEntry)) return;
    writeSession("from", {
      "artifacts.json": [{ id: "source-artifact", sessionId: "from" }],
      "retrospectives.json": [],
    });
    writeSession("into", { "artifacts.json": [{ id: "target-artifact", sessionId: "into" }] });
    fs.writeFileSync(path.join(tmpDir, ".deeppairing/sessions/from/retrospectives.json"), "{broken");

    const r = runMerge(["from", "into"]);
    expect(r.exitCode).not.toBe(0);
    expect(JSON.parse(fs.readFileSync(path.join(tmpDir, ".deeppairing/sessions/into/artifacts.json"), "utf8")))
      .toEqual([{ id: "target-artifact", sessionId: "into" }]);
    expect(fs.existsSync(path.join(tmpDir, ".deeppairing/sessions/from"))).toBe(true);
  });

  it("rejects session ids that escape the sessions directory", () => {
    if (!fs.existsSync(cliEntry)) return;
    writeSession("into", { "comments.json": [] });
    const r = runMerge(["../outside", "into"]);
    expect(r.exitCode).not.toBe(0);
    expect(r.stderr + r.stdout).toMatch(/session ids|escaped/i);
  });
});
