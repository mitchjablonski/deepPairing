/**
 * Q6 (#232) B1 — the authorization gate, branch by branch.
 *
 * The adversarial review's finding: `post_pr_review` could post findings the
 * human had never seen, and a bare APPROVE could publish a real approving
 * review on a colleague's PR — with nothing gating either except a sentence in
 * review-pr.md. That sentence was PROVED inadequate by mutation: delete it,
 * hoist the post step above the discussion phase, and the guidance tests still
 * passed 14/14.
 *
 * So the gate is code now, and these are its branches. The last describe block
 * is the mutation proof: it runs the tool against a review-pr.md whose human-
 * gate sentence has been stripped, and shows the post still cannot happen —
 * because the tool never consulted the prose in the first place.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Artifact, Comment } from "@deeppairing/shared";
import { authorizeReviewPost } from "../review-authorization.js";
import { handlePostPrReview } from "../../mcp/tools/post-pr-review.js";
import { ReviewPostJournal } from "../../store/review-post-journal.js";

const REVIEWED_SHA = "0123456789abcdef0123456789abcdef01234567";
const OTHER_SHA = "89abcdef0123456789abcdef0123456789abcdef";

// --- the fake gh (same shape as post-review-e2e; success-only) ---------------

let binDir: string;
let logPath: string;
let originalPath: string | undefined;

function calls(): { args: string[]; stdin: string }[] {
  if (!fs.existsSync(logPath)) return [];
  return fs.readFileSync(logPath, "utf-8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

/** R1 — just the REVIEW POSTs. A bare "42" ref makes postPrReview run
 *  `gh repo view` first to detect the repo, so counting every gh invocation
 *  would count the lookup as a post. This counts what actually lands on the PR. */
function apiCalls(): { args: string[]; stdin: string }[] {
  return calls().filter((c) => c.args[0] === "api" && c.args.includes("POST"));
}

beforeAll(() => {
  binDir = fs.mkdtempSync(path.join(os.tmpdir(), "dp-gh-auth-"));
  logPath = path.join(binDir, "calls.log");
  const bin = path.join(binDir, "gh");
  fs.writeFileSync(bin, `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
let stdin = "";
try { stdin = fs.readFileSync(0, "utf-8"); } catch {}
fs.appendFileSync(process.env.DP_GH_FAKE_LOG, JSON.stringify({ args, stdin }) + "\\n");
if (args[0] === "repo") { process.stdout.write(JSON.stringify({ nameWithOwner: "acme/widgets", url: "https://github.com/acme/widgets" })); process.exit(0); }
if (args[0] === "api" && !args.includes("POST")) { process.stdout.write("${REVIEWED_SHA}\\n"); process.exit(0); }
const body = JSON.parse(stdin || "{}");
const target = String(args[1] || "").split("/");
const state = body.event === "APPROVE" ? "APPROVED"
  : body.event === "REQUEST_CHANGES" ? "CHANGES_REQUESTED" : "COMMENTED";
process.stdout.write(JSON.stringify({
  id: 1,
  state,
  html_url: "https://github.com/" + target[1] + "/" + target[2] + "/pull/" + target[4] + "#pullrequestreview-1",
  ...(body.commit_id ? { commit_id: body.commit_id } : {}),
}));
process.exit(0);
`);
  fs.chmodSync(bin, 0o755);
  originalPath = process.env.PATH;
  process.env.PATH = `${binDir}${path.delimiter}${originalPath ?? ""}`;
  process.env.DP_GH_FAKE_LOG = logPath;
  process.env.DEEPPAIRING_GH_TIMEOUT_MS = "8000";
});

afterAll(() => {
  if (originalPath === undefined) delete process.env.PATH; else process.env.PATH = originalPath;
  delete process.env.DP_GH_FAKE_LOG;
  delete process.env.DEEPPAIRING_GH_TIMEOUT_MS;
  fs.rmSync(binDir, { recursive: true, force: true });
});

beforeEach(() => fs.writeFileSync(logPath, ""));

// --- fixtures ----------------------------------------------------------------

const EVIDENCE = [{ filePath: "src/limiter.ts", lineStart: 3, lineEnd: 5, snippet: "x", explanation: "y" }];

function findings(id: string, status: string, title = "Review of PR #123", findingTitle = "Refresh races the write"): Artifact {
  return {
    id, sessionId: "s1", type: "research", version: 1, parentId: null, title,
    status: status as Artifact["status"],
    content: {
      summary: "s",
      findings: [{ category: "Concurrency", title: findingTitle, detail: "d", severity: "high", significance: "high", evidence: EVIDENCE }],
    },
    agentReasoning: null, createdAt: "2026-08-20T10:00:00.000Z", updatedAt: "2026-08-20T10:00:00.000Z",
  } as Artifact;
}

/** A findings artifact whose evidence is PROSE — nothing to anchor, so it can
 *  never post and its status must not be able to block anything. */
function proseFindings(id: string, status: string): Artifact {
  return {
    id, sessionId: "s1", type: "research", version: 1, parentId: null, title: "General notes",
    status: status as Artifact["status"],
    content: { summary: "s", findings: [{ category: "Note", detail: "a thought", significance: "low", evidence: "see the README" }] },
    agentReasoning: null, createdAt: "2026-08-20T10:00:00.000Z", updatedAt: "2026-08-20T10:00:00.000Z",
  } as Artifact;
}

function changeset(id: string, status: string, external: boolean, headSha: unknown = REVIEWED_SHA): Artifact {
  return {
    id, sessionId: "s1", type: "changeset", version: 1, parentId: null, title: "PR #123 — rate limiting",
    status: status as Artifact["status"],
    content: {
      files: [{ path: "src/limiter.ts", changeType: "added", hunks: [] }],
      ...(external ? {
        reviewIntent: "external",
        source: {
          kind: "github-pr", number: 42, url: "https://github.com/acme/widgets/pull/42",
          ...(headSha !== null ? { headSha } : {}),
        },
      } : {}),
    },
    agentReasoning: null, createdAt: "2026-08-20T10:00:00.000Z", updatedAt: "2026-08-20T10:00:00.000Z",
  } as Artifact;
}

function changesetFor(
  id: string,
  status: string,
  number: number,
  headSha: unknown = REVIEWED_SHA,
  url: string | null = `https://github.com/acme/widgets/pull/${number}`,
): Artifact {
  const artifact = changeset(id, status, true, headSha);
  artifact.title = `PR #${number}`;
  artifact.content = {
    ...(artifact.content as Record<string, unknown>),
    source: {
      kind: "github-pr",
      number,
      ...(url ? { url } : {}),
      ...(headSha !== null ? { headSha } : {}),
    },
  };
  return artifact;
}

/** R1 (#279) — a finding whose audience is INTERNAL: the human's own ledger
 *  stance, shown to them, never to the PR author. */
function internalFindings(id: string, status: string, findingTitle = "Your ledger says the opposite"): Artifact {
  return {
    id, sessionId: "s1", type: "research", version: 1, parentId: null, title: "Ledger sweep",
    status: status as Artifact["status"],
    content: {
      summary: "s",
      findings: [{
        category: "Stance", title: findingTitle, detail: "You rejected this on 2026-03-04: \"too much magic\".",
        severity: "high", significance: "high", audience: "internal", evidence: EVIDENCE,
      }],
    },
    agentReasoning: null, createdAt: "2026-08-20T10:00:00.000Z", updatedAt: "2026-08-20T10:00:00.000Z",
  } as Artifact;
}

/** A findings artifact at a chosen severity — for the REQUEST_CHANGES gate. */
function findingsAt(id: string, severity: string, status = "approved"): Artifact {
  return {
    id, sessionId: "s1", type: "research", version: 1, parentId: null, title: "Review",
    status: status as Artifact["status"],
    content: {
      summary: "s",
      findings: [{ category: "Style", title: `A ${severity} note`, detail: "d", severity, significance: "low", evidence: EVIDENCE }],
    },
    agentReasoning: null, createdAt: "2026-08-20T10:00:00.000Z", updatedAt: "2026-08-20T10:00:00.000Z",
  } as Artifact;
}

const session = (artifacts: Artifact[], extra: Record<string, unknown> = {}) =>
  ({ sessionId: "s1", artifacts, findingVerdicts: [], comments: [], decisions: [], planReviews: [], ...extra });
/** R1 — a FAKE store, not a mock: what recordPostedReview writes is what the
 *  next getFullState hands back, exactly like FileStore's sidecar. That is what
 *  makes "call the tool twice, the second refuses" a real end-to-end pin. */
const ctxFor = (artifacts: Artifact[], findingVerdicts: Comment[] = [], onSending?: () => void) => {
  const postedReviews: unknown[] = [];
  const project = fs.mkdtempSync(path.join(binDir, "session-"));
  fs.mkdirSync(path.join(project, ".deeppairing", "sessions", "s1"), { recursive: true });
  const reviewPosts = new ReviewPostJournal(project, "s1");
  if (onSending) {
    const markSending = reviewPosts.markSending.bind(reviewPosts);
    reviewPosts.markSending = (...args) => {
      markSending(...args);
      onSending();
    };
  }
  return {
    store: {
      reviewPosts,
      getReviewPostState: async () => session(artifacts, { findingVerdicts, ...(postedReviews.length ? { postedReviews } : {}) }),
      recordPostedReview: async (r: unknown) => { postedReviews.push(r); },
    },
  } as never;
};

function vote(artifact: Artifact, overrides: Partial<Comment> = {}): Comment {
  return {
    id: "vote", sessionId: artifact.sessionId, author: "human", parentCommentId: null,
    target: { artifactId: artifact.id, sectionId: "verdict", findingIndex: 0 },
    content: "Rejected: this is covered already", acknowledged: true,
    createdAt: "2026-08-20T10:00:06.000Z",
    ...overrides,
  };
}

describe("human finding exclusions in outbound reviews", () => {
  const pr = "https://github.com/acme/widgets/pull/42";
  const keep = () => findingsAt("keep", "low");
  const drop = () => findings("drop", "approved");

  it("removes both kinds of withheld finding and reports them separately", async () => {
    const rejected = drop();
    const revisionRequested = findingsAt("revise", "high");
    const stored = (rejected.content.findings as Array<{ evidence: typeof EVIDENCE }>)[0]!;
    stored.evidence = [...EVIDENCE, { ...EVIDENCE[0]!, lineStart: 9, lineEnd: 9 }];
    const verdicts = [vote(rejected), vote(revisionRequested, { id: "revise-vote", content: "Needs revision: find a better anchor" })];
    const result = await handlePostPrReview(ctxFor([rejected, revisionRequested, keep()], verdicts), { pr });
    expect(result.isError).toBeFalsy();
    expect(result.content[0]?.text).toContain("Omitted 1 individually rejected finding.");
    expect(result.content[0]?.text).toContain("Omitted 1 finding you asked to revise.");
    const [post] = apiCalls();
    expect(apiCalls()).toHaveLength(1);
    const payload = JSON.parse(post!.stdin);
    expect(payload.body).toContain("A low note");
    expect(payload.body).not.toContain("Refresh races the write");
    expect(payload.body).not.toContain("A high note");
    expect(payload.body).not.toContain(rejected.title);
    expect(payload.comments).toHaveLength(1);
    expect(payload.comments[0].body).toContain("A low note");
  });

  it.each([
    ["Rejected", "individually rejected finding"],
    ["Needs revision", "finding you asked to revise"],
  ])("gates REQUEST_CHANGES on the remaining findings after %s", (content, omission) => {
    const withheld = drop();
    const auth = authorizeReviewPost(
      session([withheld, keep()], { findingVerdicts: [vote(withheld, { content })] }),
      { pr, event: "REQUEST_CHANGES" },
    );
    expect(auth).toMatchObject({ ok: false, reason: expect.stringContaining('outgoing findings is "low"') });
    expect(auth).toMatchObject({ reason: expect.stringContaining(`Omitted 1 ${omission}.`) });
  });

  it.each(["Rejected: no", "Needs revision: no"])("keeps a card's title off the review when it holds a withheld finding (%s)", (content) => {
    const mixed = findings("mixed", "approved", "Refresh races the write, and a style note");
    (mixed.content as { findings: unknown[] }).findings.push((findingsAt("x", "low").content as { findings: unknown[] }).findings[0]);
    const other = { ...keep(), title: "Style pass" };
    const body = (artifacts: Artifact[], verdicts: Comment[]) => {
      const auth = authorizeReviewPost(session(artifacts, { findingVerdicts: verdicts }), { event: "COMMENT" });
      if (!auth.ok) throw new Error(auth.reason);
      return auth.payload.body;
    };
    const verdicts = [vote(mixed, { content })];

    const alone = body([mixed], verdicts);
    expect(alone).toMatch(/^## deepPairing notes\n/);
    expect(alone).not.toContain("Refresh races the write");
    expect(alone).toContain("A low note");
    // A later card with nothing withheld can still name the review.
    expect(body([mixed, other], verdicts)).toMatch(/^## deepPairing notes — Style pass\n/);
    // Nothing withheld: the title stays.
    expect(body([mixed], [])).toMatch(/^## deepPairing notes — Refresh races the write, and a style note\n/);
  });

  it.each(["Rejected: no", "Needs revision: no"])("keeps the title off when the finding sent back has no line to post on (%s)", (content) => {
    const mixed = { ...keep(), title: "Style note, and the retry design is wrong" };
    (mixed.content as { findings: unknown[] }).findings.push({
      category: "Design", title: "Retry design", detail: "d", significance: "high", evidence: [{ locator: "design doc, section 2", snippet: "x" }],
    });
    const verdict = vote(mixed, { content, target: { artifactId: mixed.id, sectionId: "verdict", findingIndex: 1 } });
    const auth = authorizeReviewPost(session([mixed], { findingVerdicts: [verdict] }), { event: "COMMENT" });
    if (!auth.ok) throw new Error(auth.reason);
    expect(auth.payload.body).toMatch(/^## deepPairing notes\n/);
    expect(auth.payload.comments).toHaveLength(1);
  });

  it("keeps the title of a card with private findings off the review", () => {
    const mixed = { ...keep(), title: "You rejected polling twice" };
    (mixed.content as { findings: unknown[] }).findings.push({
      category: "Stance", title: "Private", detail: "d", significance: "low", audience: "internal", evidence: EVIDENCE,
    });
    const auth = authorizeReviewPost(session([mixed]), { event: "COMMENT" });
    if (!auth.ok) throw new Error(auth.reason);
    expect(auth.payload.body).toMatch(/^## deepPairing notes\n/);
    expect(auth.payload.body).not.toContain("polling");
  });

  it("requires the same changeset approval for an APPROVE with every finding dropped", () => {
    const rejected = drop();
    const findingVerdicts = [vote(rejected)];
    const state = session([rejected, changeset("cs", "approved", true)], { findingVerdicts });
    expect(authorizeReviewPost(state, { pr, event: "APPROVE" })).toMatchObject({
      ok: true, omittedFindings: 1, payload: { event: "APPROVE", commit_id: REVIEWED_SHA, comments: [] },
    });
    expect(authorizeReviewPost(state, { pr, event: "COMMENT" })).toMatchObject({
      ok: false, reason: expect.stringContaining("Omitted 1 individually rejected finding."),
    });
    expect(authorizeReviewPost(session([rejected, changeset("cs", "draft", true)], { findingVerdicts }), {
      pr, event: "APPROVE",
    })).toMatchObject({ ok: false, reason: expect.stringContaining("has not approved the PR changeset") });
  });

  it("uses the latest finding-level verdict and allows a fresh approval to restore eligibility", () => {
    const artifact = drop();
    const original = vote(artifact, { content: "Approved" });
    const revise = vote(artifact, {
      id: "revise", content: "Needs revision", createdAt: "2026-08-20T10:00:12.000Z", findingTriageVersion: 1,
    });
    const state = session([artifact, changeset("cs", "approved", true)], { findingVerdicts: [revise, original] });
    expect(authorizeReviewPost(state, { pr, event: "APPROVE" })).toMatchObject({
      ok: true, omittedFindings: 1, revisionRequestedFindings: 1, payload: { commit_id: REVIEWED_SHA, comments: [] },
    });
    const approved = vote(artifact, {
      id: "final", content: "Approved", createdAt: "2026-08-20T10:00:12.001Z", findingTriageVersion: 1,
    });
    expect(authorizeReviewPost({ ...state, findingVerdicts: [approved, revise, original] }, {
      pr, event: "COMMENT",
    })).toMatchObject({ ok: true, omittedFindings: 0, revisionRequestedFindings: 0 });
  });

  it("does not let an individual approval release a draft card", () => {
    const draft = findings("draft", "draft");
    const auth = authorizeReviewPost(session([draft, keep()], {
      findingVerdicts: [vote(draft, { content: "Approved" })],
    }), { pr, event: "COMMENT" });
    expect(auth).toMatchObject({ ok: false, reason: expect.stringContaining("has not given a verdict") });
  });

  it("refuses when the verdict projection is missing", () => {
    expect(authorizeReviewPost({ sessionId: "s1", artifacts: [drop()] }, { pr, event: "COMMENT" }))
      .toMatchObject({ ok: false, reason: expect.stringContaining("finding verdicts are unavailable") });
  });

  it("carries an exact rejection across reorder and ignores replies and ordinary comments", () => {
    const old = findings("old", "superseded");
    const next = findings("next", "approved");
    next.version = 2;
    next.parentId = old.id;
    next.content.findings = [
      (keep().content.findings as unknown[])[0],
      (old.content.findings as unknown[])[0],
    ];
    const rejection = vote(old);
    const later = { createdAt: "2026-08-20T10:00:15.000Z", content: "Approved" };
    const findingVerdicts = [
      rejection,
      vote(next, { ...later, id: "reply", parentCommentId: rejection.id, target: { artifactId: next.id, sectionId: "verdict", findingIndex: 1 } }),
      vote(next, { ...later, id: "prose", target: { artifactId: next.id, findingIndex: 1 } }),
    ];
    const auth = authorizeReviewPost(session([old, next], { findingVerdicts }), { pr, event: "COMMENT" });
    expect(auth).toMatchObject({ ok: true, omittedFindings: 1 });
    if (!auth.ok) throw new Error(auth.reason);
    expect(auth.payload.comments).toHaveLength(1);
    expect(auth.payload.body).toContain("A low note");
    expect(auth.payload.body).not.toContain("Refresh races the write");
  });

  it.each(["Rejected", "Needs revision"])("refuses when %s has ambiguous matches in a replacement", (content) => {
    const old = findings("old", "superseded");
    const next = findings("next", "approved");
    next.version = 2;
    next.parentId = old.id;
    const items = next.content.findings as unknown[];
    next.content.findings = [...items, ...items];
    expect(authorizeReviewPost(session([old, next], { findingVerdicts: [vote(old, { content })] }), { pr, event: "COMMENT" }))
      .toMatchObject({ ok: false, reason: expect.stringContaining("ambiguous match across revisions") });
  });

  it("does not treat a withdrawn historical rejection as ambiguous on a replacement", () => {
    const old = findings("old", "superseded");
    const next = findings("next", "approved");
    next.version = 2;
    next.parentId = old.id;
    const items = next.content.findings as unknown[];
    next.content.findings = [...items, ...items];
    const findingVerdicts = [
      vote(old),
      vote(old, { id: "withdrawal", content: "Approved", createdAt: "2026-08-20T10:00:12.000Z" }),
    ];
    const auth = authorizeReviewPost(session([old, next], { findingVerdicts }), { pr, event: "COMMENT" });
    expect(auth).toMatchObject({ ok: true, omittedFindings: 0 });
    if (!auth.ok) throw new Error(auth.reason);
    expect(auth.payload.comments).toHaveLength(2);
  });

  it("distinguishes a tie, a legacy dedupe overlap, and a fresh non-rejection", () => {
    const artifact = drop();
    const rejection = vote(artifact);
    const authorize = (createdAt: string, findingTriageVersion?: 1) => authorizeReviewPost(
      session([artifact], { findingVerdicts: [
        rejection, vote(artifact, { id: "approve", content: "Approved", createdAt, findingTriageVersion }),
      ] }), { pr, event: "COMMENT" },
    );
    expect(authorize(rejection.createdAt)).toMatchObject({ ok: false, reason: expect.stringContaining("same timestamp") });
    expect(authorize("2026-08-20T10:00:10.999Z")).toMatchObject({
      ok: false, reason: expect.stringContaining("legacy duplicate-comment window"),
    });
    expect(authorize("2026-08-20T10:00:11.000Z")).toMatchObject({ ok: true, omittedFindings: 0 });
    expect(authorize("2026-08-20T10:00:06.001Z", 1)).toMatchObject({ ok: true, omittedFindings: 0 });
    expect(authorize(rejection.createdAt, 1)).toMatchObject({ ok: false, reason: expect.stringContaining("same timestamp") });
  });

  it("does not abort a send when recorded finding verdicts are acknowledged or reordered", async () => {
    const rejected = drop();
    const surviving = keep();
    const verdicts = [
      vote(rejected, { acknowledged: false }),
      vote(surviving, { id: "approve", content: "Approved", acknowledged: false }),
    ];
    const result = await handlePostPrReview(ctxFor([rejected, surviving], verdicts, () => {
      verdicts[0]!.acknowledged = true;
      verdicts.reverse();
    }), { pr });
    expect(result.isError).toBeFalsy();
    expect(result.content[0]?.text).toContain("Omitted 1 individually rejected finding.");
    expect(apiCalls()).toHaveLength(1);
  });

  it.each(["Rejected", "Needs revision"])("starts no POST after late %s during the durable sending transition", async (content) => {
    const artifact = drop();
    const verdicts: Comment[] = [];
    const result = await handlePostPrReview(ctxFor([artifact, keep()], verdicts, () => verdicts.push(vote(artifact, { content }))), { pr });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("did not start its POST");
    expect(result.content[0]?.text).not.toContain("changed during the sending transition");
    expect(apiCalls()).toHaveLength(0);
  });
});

// --- (a) nothing unruled may post -------------------------------------------

describe("Q6 B1(a) — un-reviewed findings cannot reach someone else's PR", () => {
  for (const status of ["draft", "reviewing", "revised"]) {
    it(`REFUSES a "${status}" findings artifact and names it`, () => {
      const auth = authorizeReviewPost(session([findings("art_1", status)]), { event: "COMMENT" });
      expect(auth.ok).toBe(false);
      if (auth.ok) throw new Error("unreachable");
      expect(auth.reason).toContain("has not given a verdict");
      expect(auth.reason).toContain("art_1");
      expect(auth.reason).toContain(status);
    });
  }

  it("posts an APPROVED findings artifact", () => {
    const auth = authorizeReviewPost(session([findings("art_1", "approved")]), { event: "COMMENT" });
    expect(auth.ok).toBe(true);
    if (!auth.ok) throw new Error("unreachable");
    expect(auth.payload.comments).toHaveLength(1);
    expect(auth.payload.comments[0]!.path).toBe("src/limiter.ts");
  });

  it("ONE unruled artifact blocks the whole post, even beside an approved one", () => {
    // Fail closed. Posting the approved half and silently dropping the other is
    // the worse outcome: the human believes their concern reached the PR.
    const auth = authorizeReviewPost(
      session([findings("art_ok", "approved"), findings("art_new", "draft", "Second pass")]),
      { event: "COMMENT" },
    );
    expect(auth.ok).toBe(false);
    if (auth.ok) throw new Error("unreachable");
    expect(auth.reason).toContain("art_new");
  });

  it("a PROSE-only findings artifact never blocks — it could not have posted anyway", () => {
    const auth = authorizeReviewPost(
      session([findings("art_ok", "approved"), proseFindings("art_prose", "draft")]),
      { event: "COMMENT" },
    );
    expect(auth.ok).toBe(true);
  });
});

// --- (b) the human's "no" is honoured ---------------------------------------

describe("Q6 B1(b) — decided-no artifacts are excluded, not refused", () => {
  for (const status of ["rejected", "superseded", "retracted", "obsolete"]) {
    it(`silently excludes a "${status}" artifact and posts the rest`, () => {
      const auth = authorizeReviewPost(
        session([findings("art_ok", "approved", "Kept", "Kept finding"), findings("art_no", status, "Dropped", "Dropped finding")]),
        { event: "COMMENT" },
      );
      expect(auth.ok).toBe(true);
      if (!auth.ok) throw new Error("unreachable");
      expect(auth.payload.comments).toHaveLength(1);
      expect(JSON.stringify(auth.payload)).toContain("Kept finding");
      expect(JSON.stringify(auth.payload)).not.toContain("Dropped finding");
    });
  }

  it("a REJECTED artifact alone posts nothing, and the error says it was excluded", () => {
    const auth = authorizeReviewPost(session([findings("art_no", "rejected", "Dropped")]), { event: "COMMENT" });
    expect(auth.ok).toBe(false);
    if (auth.ok) throw new Error("unreachable");
    expect(auth.reason).toContain('"Dropped" is rejected');
  });

  it("the revise-then-approve path: superseded v1 stays out, approved v2 posts", () => {
    // The documented way to drop ONE finding while keeping the rest — pinned so
    // post-pr.md's instruction and the mechanism cannot drift apart.
    const v1 = findings("art_v1", "superseded", "Review v1", "Withdrawn nit");
    const v2 = findings("art_v2", "approved", "Review v2", "Real concern");
    const auth = authorizeReviewPost(session([v1, v2]), { event: "COMMENT" });
    expect(auth.ok).toBe(true);
    if (!auth.ok) throw new Error("unreachable");
    expect(JSON.stringify(auth.payload)).toContain("Real concern");
    expect(JSON.stringify(auth.payload)).not.toContain("Withdrawn nit");
  });
});

// --- (c) a bare APPROVE needs the human's approval of the PR ----------------

describe("Q6 B1(c) — a bare APPROVE is a real verdict and needs real authorization", () => {
  it("REFUSES when the session has no external changeset at all", () => {
    const auth = authorizeReviewPost(session([]), { event: "APPROVE" });
    expect(auth.ok).toBe(false);
    if (auth.ok) throw new Error("unreachable");
    expect(auth.reason).toContain("nothing in this session records your pair approving this PR");
    expect(auth.reason).toContain('reviewIntent: "external"');
  });

  for (const status of ["draft", "reviewing"]) {
    it(`REFUSES when the external changeset is "${status}"`, () => {
      const auth = authorizeReviewPost(session([changeset("cs_1", status, true)]), { event: "APPROVE" });
      expect(auth.ok).toBe(false);
      if (auth.ok) throw new Error("unreachable");
      expect(auth.reason).toContain("has not approved the PR changeset");
    });
  }

  // R1 (#279) — "revised" and "rejected" are no longer just "not approved":
  // they are the OPPOSITE verdict, and the refusal now says which one it is
  // instead of implying the human simply hasn't got round to it.
  for (const [status, phrase] of [["revised", "sent back for changes"], ["rejected", "REJECTED"]] as const) {
    it(`REFUSES a bare APPROVE when the external changeset is "${status}", naming their verdict`, () => {
      const auth = authorizeReviewPost(session([changeset("cs_1", status, true)]), { event: "APPROVE" });
      expect(auth.ok).toBe(false);
      if (auth.ok) throw new Error("unreachable");
      expect(auth.reason).toContain(phrase);
    });
  }

  it("ALLOWS once the human approved the external changeset", () => {
    const auth = authorizeReviewPost(session([changeset("cs_1", "approved", true)]), { event: "APPROVE" });
    expect(auth.ok).toBe(true);
    if (!auth.ok) throw new Error("unreachable");
    expect(auth.payload.event).toBe("APPROVE");
    expect(auth.payload.commit_id).toBe(REVIEWED_SHA);
    expect(auth.reviewedHeadSha).toBe(REVIEWED_SHA);
    expect(auth.payload.comments).toEqual([]);
  });

  it("#343 — REFUSES APPROVE when legacy provenance has no immutable reviewed SHA", () => {
    const auth = authorizeReviewPost(
      session([changeset("cs_legacy", "approved", true, null)]),
      { event: "APPROVE", pr: "https://github.com/acme/widgets/pull/42" },
    );
    expect(auth.ok).toBe(false);
    if (auth.ok) throw new Error("unreachable");
    expect(auth.reason).toContain("reviewed head SHA");
    expect(auth.reason).toContain("cs_legacy");
  });

  it("#343 — REFUSES APPROVE when a persisted SHA is malformed", () => {
    const auth = authorizeReviewPost(
      session([changeset("cs_bad", "approved", true, "not-a-sha")]),
      { event: "APPROVE", pr: "https://github.com/acme/widgets/pull/42" },
    );
    expect(auth.ok).toBe(false);
    if (auth.ok) throw new Error("unreachable");
    expect(auth.reason).toContain("malformed");
    expect(auth.reason).toContain("cs_bad");
  });

  // T1 (round-15) — THE BARE-APPROVE BODY. What lands on the colleague's PR must
  // read like a human approval, not the internal empty-state string round 12
  // flagged unfit to send.
  it("a bare APPROVE carries a human-readable approval body, not the empty-state string", () => {
    const auth = authorizeReviewPost(session([changeset("cs_1", "approved", true)]), { event: "APPROVE" });
    expect(auth.ok).toBe(true);
    if (!auth.ok) throw new Error("unreachable");
    expect(auth.payload.body).toContain("Reviewed with deepPairing");
    expect(auth.payload.body).toContain("no blocking findings");
    expect(auth.payload.body).not.toContain("No reviewable findings with structured evidence");
  });

  // R1 non-regression — the reviewer's local folder name (the session id) must
  // never ride the outbound body, bare-APPROVE included.
  it("the bare-APPROVE body never leaks the session id / folder name", () => {
    const leaky = session([changeset("cs_1", "approved", true)], {
      sessionId: "session_my-secret-client-project_ab12cd",
    });
    const auth = authorizeReviewPost(leaky, { event: "APPROVE" });
    expect(auth.ok).toBe(true);
    if (!auth.ok) throw new Error("unreachable");
    expect(auth.payload.body).not.toContain("my-secret-client-project");
    expect(auth.payload.body).not.toContain("Session ");
  });

  it("an approved LOCAL changeset does NOT authorize it — it isn't the PR", () => {
    // The control that keeps (c) meaningful: approving your own work must never
    // be mistaken for approving a colleague's pull request.
    const auth = authorizeReviewPost(session([changeset("cs_local", "approved", false)]), { event: "APPROVE" });
    expect(auth.ok).toBe(false);
    if (auth.ok) throw new Error("unreachable");
    expect(auth.reason).toContain("nothing in this session records your pair approving this PR");
  });

  it("zero-comment COMMENT and REQUEST_CHANGES are still refused, changeset or not", () => {
    const state = session([changeset("cs_1", "approved", true)]);
    expect(authorizeReviewPost(state, { event: "COMMENT" }).ok).toBe(false);
    expect(authorizeReviewPost(state, { event: "REQUEST_CHANGES" }).ok).toBe(false);
  });
});

// --- R1 fix 1: the APPROVE hole -------------------------------------------

describe("R1 (#279) fix 1 — an APPROVE WITH comments is still an APPROVE", () => {
  // Round 13's execution: the external-changeset requirement lived inside
  // `if (payload.comments.length === 0)`, so ONE approved finding skipped it
  // entirely. An approving review went out on a PR with both changesets in
  // draft, and again on a PR the human had rejected.
  it("REFUSES approve-with-comments while the external changeset is still DRAFT", () => {
    const auth = authorizeReviewPost(
      session([findings("art_1", "approved"), changeset("cs_1", "draft", true)]),
      { event: "APPROVE" },
    );
    expect(auth.ok).toBe(false);
    if (auth.ok) throw new Error("unreachable");
    expect(auth.reason).toContain("Refusing to post an APPROVE");
    expect(auth.reason).toContain("cs_1");
  });

  it("REFUSES approve-with-comments when the human REJECTED the PR, and says so", () => {
    const auth = authorizeReviewPost(
      session([findings("art_1", "approved"), changeset("cs_1", "rejected", true)]),
      { event: "APPROVE" },
    );
    expect(auth.ok).toBe(false);
    if (auth.ok) throw new Error("unreachable");
    expect(auth.reason).toContain("REJECTED");
    expect(auth.reason).toContain("PR #123 — rate limiting");
    expect(auth.reason).toContain("cs_1");
  });

  it("REFUSES approve-with-comments when they sent the PR back for changes", () => {
    const auth = authorizeReviewPost(
      session([findings("art_1", "approved"), changeset("cs_1", "revised", true)]),
      { event: "APPROVE" },
    );
    expect(auth.ok).toBe(false);
    if (auth.ok) throw new Error("unreachable");
    expect(auth.reason).toContain("sent back for changes");
  });

  it("ALLOWS approve-with-comments once they approved the changeset", () => {
    const auth = authorizeReviewPost(
      session([findings("art_1", "approved"), changeset("cs_1", "approved", true)]),
      { event: "APPROVE" },
    );
    expect(auth.ok).toBe(true);
    if (!auth.ok) throw new Error("unreachable");
    expect(auth.payload.event).toBe("APPROVE");
    expect(auth.payload.comments).toHaveLength(1);
  });

  it("the MCP door spawns no gh for approve-with-comments on a rejected PR", async () => {
    const res = await handlePostPrReview(
      ctxFor([findings("art_1", "approved"), changeset("cs_1", "rejected", true)]),
      { pr: "42", event: "APPROVE" },
    );
    expect(res.isError).toBe(true);
    expect(calls()).toHaveLength(0);
  });

  it("rechecks the resolved destination so owner/repo overrides cannot borrow an approval", async () => {
    const result = await handlePostPrReview(ctxFor([changeset("cs_1", "approved", true)]), {
      pr: "42", owner: "unreviewed", repo: "other", event: "APPROVE",
    });
    expect(result.isError).toBe(true);
    expect(apiCalls()).toHaveLength(0);
  });
});

// --- R1 fix 2: one-of-N ----------------------------------------------------

describe("R1 (#279) fix 2 — ALL live external changesets must be approved", () => {
  const split = (s1: string, s2: string, s3: string) => [
    changeset("cs_1", s1, true), changeset("cs_2", s2, true), changeset("cs_3", s3, true),
  ];

  it("REFUSES when 1 of 3 chunks is approved, and counts them", () => {
    const auth = authorizeReviewPost(session(split("approved", "draft", "draft")), { event: "APPROVE" });
    expect(auth.ok).toBe(false);
    if (auth.ok) throw new Error("unreachable");
    expect(auth.reason).toContain("approved 1 of 3 changesets");
  });

  it("REFUSES at 2 of 3 too — 'most of it' is not the whole PR", () => {
    const auth = authorizeReviewPost(session(split("approved", "approved", "reviewing")), { event: "APPROVE" });
    expect(auth.ok).toBe(false);
  });

  it("ALLOWS when all 3 are approved", () => {
    const auth = authorizeReviewPost(session(split("approved", "approved", "approved")), { event: "APPROVE" });
    expect(auth.ok).toBe(true);
  });

  it("a SUPERSEDED chunk doesn't count against them (the live ones do)", () => {
    // Revising a chunk closes v1; only what still stands needs a verdict.
    const auth = authorizeReviewPost(
      session([changeset("cs_v1", "superseded", true), changeset("cs_v2", "approved", true)]),
      { event: "APPROVE" },
    );
    expect(auth.ok).toBe(true);
  });

  it("REFUSES when every external changeset is closed — nothing standing was approved", () => {
    const auth = authorizeReviewPost(session([changeset("cs_v1", "superseded", true)]), { event: "APPROVE" });
    expect(auth.ok).toBe(false);
    if (auth.ok) throw new Error("unreachable");
    expect(auth.reason).toContain("closed");
  });

  it("#343 — REFUSES chunks from different reviewed commits", () => {
    const auth = authorizeReviewPost(session([
      changeset("cs_a", "approved", true, REVIEWED_SHA),
      changeset("cs_b", "approved", true, OTHER_SHA),
    ]), { event: "APPROVE", pr: "https://github.com/acme/widgets/pull/42" });
    expect(auth.ok).toBe(false);
    if (auth.ok) throw new Error("unreachable");
    expect(auth.reason).toContain("different reviewed commits");
    expect(auth.reason).toContain("cs_a");
    expect(auth.reason).toContain("cs_b");
  });

  it("#343 — legacy COMMENT remains readable/postable, but mixed SHA provenance refuses", () => {
    const legacy = authorizeReviewPost(
      session([findings("art_1", "approved"), changeset("cs_legacy", "approved", true, null)]),
      { event: "COMMENT", pr: "https://github.com/acme/widgets/pull/42" },
    );
    expect(legacy.ok).toBe(true);
    if (!legacy.ok) throw new Error("unreachable");
    expect(legacy.payload.commit_id).toBeUndefined();
    expect(legacy.reviewedHeadSha).toBeUndefined();

    const mixed = authorizeReviewPost(
      session([
        findings("art_1", "approved"),
        changeset("cs_sha", "approved", true, REVIEWED_SHA),
        changeset("cs_legacy", "approved", true, null),
      ]),
      { event: "COMMENT", pr: "https://github.com/acme/widgets/pull/42" },
    );
    expect(mixed.ok).toBe(false);
    if (mixed.ok) throw new Error("unreachable");
    expect(mixed.reason).toContain("mixed immutable-SHA provenance");
  });

  it("#343 — once COMMENT has SHA provenance, every standing chunk must have one valid canonical SHA", () => {
    const malformed = authorizeReviewPost(
      session([
        findings("art_1", "approved"),
        changeset("cs_good", "approved", true, REVIEWED_SHA.toUpperCase()),
        changeset("cs_bad", "approved", true, "abc123"),
      ]),
      { event: "COMMENT", pr: "https://github.com/acme/widgets/pull/42" },
    );
    expect(malformed.ok).toBe(false);
    if (malformed.ok) throw new Error("unreachable");
    expect(malformed.reason).toContain("malformed reviewed head SHA");

    const canonical = authorizeReviewPost(
      session([findings("art_1", "approved"), changeset("cs_upper", "approved", true, REVIEWED_SHA.toUpperCase())]),
      { event: "COMMENT", pr: "https://github.com/acme/widgets/pull/42" },
    );
    expect(canonical.ok).toBe(true);
    if (!canonical.ok) throw new Error("unreachable");
    expect(canonical.reviewedHeadSha).toBe(REVIEWED_SHA);
    expect(canonical.payload.commit_id).toBe(REVIEWED_SHA);
  });

  it("#343 — closed legacy/malformed chunks do not contaminate the standing reviewed commit", () => {
    const auth = authorizeReviewPost(session([
      changeset("cs_old", "superseded", true, "not-a-sha"),
      changeset("cs_live", "approved", true, REVIEWED_SHA),
    ]), { event: "APPROVE", pr: "https://github.com/acme/widgets/pull/42" });
    expect(auth.ok).toBe(true);
    if (!auth.ok) throw new Error("unreachable");
    expect(auth.reviewedHeadSha).toBe(REVIEWED_SHA);
  });
});

describe("target-scoped external review authorization", () => {
  const PR_100 = "https://github.com/acme/widgets/pull/100";
  const PR_200 = "https://github.com/acme/widgets/pull/200";

  it("posts approved findings without an older closed target chunk contaminating the current SHA", () => {
    const auth = authorizeReviewPost(session([
      findings("art_100", "approved"),
      changesetFor("cs_100", "approved", 100, REVIEWED_SHA),
      changesetFor("cs_100_old", "superseded", 100, OTHER_SHA),
    ]), { event: "COMMENT", pr: PR_100 });
    expect(auth.ok).toBe(true);
    if (!auth.ok) throw new Error("unreachable");
    expect(auth.payload.commit_id).toBe(REVIEWED_SHA);
  });

  it("an unrelated rejected PR cannot reverse the approved target's APPROVE verdict", () => {
    const auth = authorizeReviewPost(session([
      changesetFor("cs_100", "approved", 100, REVIEWED_SHA),
      changesetFor("cs_200", "rejected", 200, OTHER_SHA),
    ]), { event: "APPROVE", pr: PR_100 });
    expect(auth.ok).toBe(true);
    if (!auth.ok) throw new Error("unreachable");
    expect(auth.payload.commit_id).toBe(REVIEWED_SHA);
  });

  it("refuses to attach globally-scoped approved findings to one PR in a multi-PR session", () => {
    const auth = authorizeReviewPost(session([
      findings("findings_100", "approved", "Finding found while reviewing PR #100"),
      changesetFor("cs_100", "approved", 100, REVIEWED_SHA),
      findings("findings_200", "approved", "Finding found while reviewing PR #200"),
      changesetFor("cs_200", "approved", 200, OTHER_SHA),
    ]), { event: "COMMENT", pr: PR_100 });
    expect(auth.ok).toBe(false);
    if (auth.ok) throw new Error("unreachable");
    expect(auth.reason).toContain("changeset history identifies more than one pull request");
    expect(auth.reason).toContain("could publish another PR's findings");
  });

  // ---------------------------------------------------------------------------
  // #369 HIGH-A / HIGH-B — findings carry no PR identity. Closing a changeset
  // cannot prove that an approved finding was reassociated with the survivor.
  // ---------------------------------------------------------------------------
  it.each(["superseded", "retracted", "obsolete"])(
    "the wrong PR presented then %s still refuses ambiguous approved findings",
    (closedStatus) => {
      // The reviewer's exact scenario: one review, one findings artifact, and a
      // chunk for the wrong PR that the agent took straight back.
      const auth = authorizeReviewPost(session([
        findings("findings_100", "approved", "Finding found while reviewing PR #100"),
        changesetFor("cs_wrong", closedStatus, 200, OTHER_SHA),
        changesetFor("cs_100", "approved", 100, REVIEWED_SHA),
      ]), { event: "COMMENT", pr: PR_100 });
      expect(auth.ok).toBe(false);
      if (auth.ok) throw new Error("unreachable");
      expect(auth.reason).toContain("changeset history identifies more than one pull request");
      expect(auth.reason).toContain("one PR per session");
    },
  );

  it.each(["draft", "approved", "rejected", "revised"])(
    "a STANDING other-PR changeset (%s) still locks the ambiguous post out",
    (standingStatus) => {
      const auth = authorizeReviewPost(session([
        findings("findings_100", "approved", "Finding found while reviewing PR #100"),
        changesetFor("cs_200", standingStatus, 200, OTHER_SHA),
        changesetFor("cs_100", "approved", 100, REVIEWED_SHA),
      ]), { event: "COMMENT", pr: PR_100 });
      expect(auth.ok).toBe(false);
      if (auth.ok) throw new Error("unreachable");
      expect(auth.reason).toContain("changeset history identifies more than one pull request");
      expect(auth.reason).toContain("could publish another PR's findings");
    },
  );

  it("does not leak approved findings after their PR changeset is retracted", () => {
    const auth = authorizeReviewPost(session([
      findings("findings_100", "approved", "Finding found while reviewing PR #100"),
      changesetFor("cs_100", "approved", 100, REVIEWED_SHA),
      findings("findings_200", "approved", "Finding found while reviewing PR #200"),
      changesetFor("cs_200", "retracted", 200, OTHER_SHA),
    ]), { event: "COMMENT", pr: PR_100 });
    expect(auth.ok).toBe(false);
    if (auth.ok) throw new Error("unreachable");
    expect(auth.reason).toContain("could publish another PR's findings");
  });

  it("a CLOSED source.number contradiction still refuses ambiguous approved findings", () => {
    const contradictory = changesetFor("cs_bad", "obsolete", 100, OTHER_SHA);
    (contradictory.content as any).source.number = 200;
    const auth = authorizeReviewPost(session([
      findings("art_100", "approved"),
      changesetFor("cs_100", "approved", 100, REVIEWED_SHA),
      contradictory,
    ]), { event: "COMMENT", pr: PR_100 });
    expect(auth.ok).toBe(false);
    if (auth.ok) throw new Error("unreachable");
    expect(auth.reason).toContain("historical changeset identity is contradictory");
    expect(auth.reason).toContain("one PR per fresh session");
  });

  it("a STANDING source.number contradiction still refuses, naming the chunk", () => {
    const contradictory = changesetFor("cs_bad", "draft", 100, OTHER_SHA);
    (contradictory.content as any).source.number = 200;
    const auth = authorizeReviewPost(session([
      findings("art_100", "approved"),
      changesetFor("cs_100", "approved", 100, REVIEWED_SHA),
      contradictory,
    ]), { event: "COMMENT", pr: PR_100 });
    expect(auth.ok).toBe(false);
    if (auth.ok) throw new Error("unreachable");
    expect(auth.reason).toContain("contradicts");
    expect(auth.reason).toContain("cs_bad");
  });

  it("a CLOSED identity-unproven chunk that recorded a commit still cannot post unbound", () => {
    // The rider on HIGH-B. Once the closed contradictory chunk stops REFUSING,
    // the SHA it recorded must not be silently dropped — that is #369 MEDIUM-C's
    // failure mode (a COMMENT pinned by GitHub to the PR's mutable head). With no
    // standing target chunk naming a commit, this is a refresh-required revision
    // and the gate says so instead of posting unbound.
    const contradictory = changesetFor("cs_bad", "superseded", 100, OTHER_SHA);
    (contradictory.content as any).source.number = 200;
    const auth = authorizeReviewPost(session([
      findings("art_100", "approved"),
      changesetFor("cs_100", "approved", 100, null, PR_100),
      contradictory,
    ]), { event: "COMMENT", pr: PR_100 });
    expect(auth.ok).toBe(false);
    if (auth.ok) throw new Error("unreachable");
    expect(auth.reason).toContain("historical changeset identity is contradictory");
  });

  it("a bare PR number cannot collapse same-number changesets from different repositories", () => {
    const otherRepo = changesetFor(
      "cs_other_repo", "approved", 100, REVIEWED_SHA,
      "https://github.com/other/project/pull/100",
    );
    const auth = authorizeReviewPost(session([
      findings("findings_widgets", "approved", "Widgets finding"),
      changesetFor("cs_widgets", "approved", 100, REVIEWED_SHA),
      findings("findings_project", "approved", "Other project finding"),
      otherRepo,
    ]), { event: "COMMENT", pr: "100" });
    expect(auth.ok).toBe(false);
    if (auth.ok) throw new Error("unreachable");
    expect(auth.reason).toContain("changeset history identifies more than one pull request");
    expect(auth.reason).toContain("full pull-request URL");
  });

  it("still refuses a known wrong target when no matching chunk exists", () => {
    const auth = authorizeReviewPost(
      session([findings("art_100", "approved"), changesetFor("cs_200", "approved", 200)]),
      { event: "COMMENT", pr: PR_100 },
    );
    expect(auth.ok).toBe(false);
    if (auth.ok) throw new Error("unreachable");
    expect(auth.reason).toContain(PR_200);
    expect(auth.reason).toContain(PR_100);
  });

  it("legacy number-only provenance permits COMMENT only when approved findings supply the payload", () => {
    const legacy = changesetFor("cs_legacy", "approved", 100, null, null);
    const allowed = authorizeReviewPost(
      session([findings("art_100", "approved"), legacy]),
      { event: "COMMENT", pr: PR_100 },
    );
    expect(allowed.ok).toBe(true);
    if (!allowed.ok) throw new Error("unreachable");
    expect(allowed.payload.commit_id).toBeUndefined();

    const empty = authorizeReviewPost(session([legacy]), { event: "COMMENT", pr: PR_100 });
    expect(empty.ok).toBe(false);
    if (empty.ok) throw new Error("unreachable");
    expect(empty.reason).toContain("nothing to post");
  });

  it("legacy number-only provenance can never authorize APPROVE", () => {
    const auth = authorizeReviewPost(
      session([changesetFor("cs_legacy", "approved", 100, null, null)]),
      { event: "APPROVE", pr: PR_100 },
    );
    expect(auth.ok).toBe(false);
    if (auth.ok) throw new Error("unreachable");
    expect(auth.reason).toContain("no full, valid PR source URL");
  });

  it("unknown standing provenance cannot hide beside a matching chunk to authorize APPROVE", () => {
    const auth = authorizeReviewPost(session([
      changesetFor("cs_100", "approved", 100, REVIEWED_SHA),
      changesetFor("cs_legacy", "approved", 100, null, null),
    ]), { event: "APPROVE", pr: PR_100 });
    expect(auth.ok).toBe(false);
    if (auth.ok) throw new Error("unreachable");
    expect(auth.reason).toContain("cs_legacy");
    expect(auth.reason).toContain("no full, valid PR source URL");
  });

  it("a CLOSED unknown-provenance chunk blocks APPROVE with findings, but not a bare verdict", () => {
    const target = changesetFor("cs_100", "approved", 100, REVIEWED_SHA);
    const closedLegacy = changesetFor("cs_legacy", "obsolete", 100, null, null);
    const withFindings = authorizeReviewPost(session([
      findings("art_100", "approved"), target, closedLegacy,
    ]), { event: "APPROVE", pr: PR_100 });
    expect(withFindings.ok).toBe(false);
    if (withFindings.ok) throw new Error("unreachable");
    expect(withFindings.reason).toContain("one PR per fresh session");

    const bare = authorizeReviewPost(session([target, closedLegacy]), { event: "APPROVE", pr: PR_100 });
    expect(bare.ok).toBe(true);
    if (!bare.ok) throw new Error("unreachable");
    expect(bare.payload.commit_id).toBe(REVIEWED_SHA);
  });

  it("unknown legacy provenance does not block an authorized COMMENT in a single known target session", () => {
    const auth = authorizeReviewPost(session([
      findings("art_100", "approved"),
      changesetFor("cs_100", "approved", 100, REVIEWED_SHA),
      changesetFor("cs_legacy", "approved", 100, null, null),
    ]), { event: "COMMENT", pr: PR_100 });
    expect(auth.ok).toBe(true);
    if (!auth.ok) throw new Error("unreachable");
    expect(auth.payload.commit_id).toBe(REVIEWED_SHA);
  });

  it("never downgrades a SHA-aware revision into the legacy mutable-head COMMENT path", () => {
    const old = changesetFor("cs_v1", "superseded", 100, REVIEWED_SHA);
    const revised = changesetFor("cs_v2", "draft", 100, null);
    revised.parentId = old.id;
    const auth = authorizeReviewPost(session([
      findings("art_from_v1", "approved"),
      old,
      revised,
    ]), { event: "COMMENT", pr: PR_100 });
    expect(auth.ok).toBe(false);
    if (auth.ok) throw new Error("unreachable");
    expect(auth.reason).toContain("refresh-required revision");
    expect(auth.reason).toContain("never attach an old approval");
  });

  it("never silently drops an unruled finding beside legacy provenance", () => {
    const auth = authorizeReviewPost(session([
      findings("art_pending", "draft"),
      changesetFor("cs_legacy", "approved", 100, null, null),
    ]), { event: "COMMENT", pr: PR_100 });
    expect(auth.ok).toBe(false);
    if (auth.ok) throw new Error("unreachable");
    expect(auth.reason).toContain("art_pending");
    expect(auth.reason).toContain("has not given a verdict");
  });

  it("a contradictory number cannot hide beside a valid target chunk", () => {
    const contradictory = changesetFor("cs_bad", "approved", 100);
    (contradictory.content as any).source.number = 999;
    const auth = authorizeReviewPost(session([
      changesetFor("cs_good", "approved", 100),
      contradictory,
    ]), { event: "APPROVE", pr: PR_100 });
    expect(auth.ok).toBe(false);
    if (auth.ok) throw new Error("unreachable");
    expect(auth.reason).toContain("contradicts");
    expect(auth.reason).toContain("cs_bad");
  });
});

// --- R1 fix 3: event normalization at BOTH doors ---------------------------

describe("R1 (#279) fix 3 — the event is normalized and whitelisted in ONE place", () => {
  const HOSTILE = ["bogus", "MERGE", "PENDING", "DISMISS", "approve", "Approve", " approve "];

  for (const value of HOSTILE) {
    it(`"${value}" never reaches GitHub as an unchecked event`, () => {
      // Two failure shapes, both correct: a junk event is REFUSED outright, and
      // a case-variant of a real one is UPPERCASED so it gets that event's
      // authorization. What must never happen (the round-13 finding) is
      // "approve" sliding past a `=== "APPROVE"` test into an unauthorized post.
      const auth = authorizeReviewPost(session([changeset("cs_1", "draft", true)]), { event: value });
      expect(auth.ok).toBe(false);
      if (auth.ok) throw new Error("unreachable");
      if (/^\s*approve\s*$/i.test(value)) {
        expect(auth.reason).toContain("Refusing to post an APPROVE");
      } else {
        expect(auth.reason).toContain("is not a review event");
      }
    });
  }

  it("lowercase 'approve' is honoured as APPROVE once authorized", () => {
    const auth = authorizeReviewPost(session([changeset("cs_1", "approved", true)]), { event: "approve" });
    expect(auth.ok).toBe(true);
    if (!auth.ok) throw new Error("unreachable");
    expect(auth.payload.event).toBe("APPROVE");
  });

  it("absent / empty event defaults to COMMENT (both doors' documented default)", () => {
    for (const value of [undefined, "", "   "]) {
      const auth = authorizeReviewPost(session([findings("art_1", "approved")]), { event: value });
      expect(auth.ok).toBe(true);
      if (!auth.ok) throw new Error("unreachable");
      expect(auth.payload.event).toBe("COMMENT");
    }
  });

  it("R1 F2 — a NON-STRING event is refused before it is ever stringified", () => {
    // ["approve"] and { toString: () => "approve" } both String()-coerce to
    // "approve". Accepting whatever a value's coercion spells is not the enum
    // contract; the honest answer is "the event must be a string".
    const hostile: unknown[] = [["approve"], { toString: () => "approve" }, 42, true, { event: "APPROVE" }];
    for (const value of hostile) {
      const auth = authorizeReviewPost(session([changeset("cs_1", "approved", true)]), { event: value });
      expect(auth.ok).toBe(false);
      if (auth.ok) throw new Error("unreachable");
      expect(auth.reason).toContain("must be a string");
    }
  });

  it("the MCP door spawns no gh for a hostile event", async () => {
    for (const value of HOSTILE) {
      const res = await handlePostPrReview(ctxFor([findings("art_1", "approved")]), { pr: "42", event: value });
      expect(res.isError).toBe(true);
    }
    expect(calls()).toHaveLength(0);
  });

  it("the CLI door hands the RAW value to the gate — no local default, no local whitelist", () => {
    const init = fs.readFileSync(
      path.join(path.dirname(new URL(import.meta.url).pathname), "../../cli/init.ts"), "utf-8",
    );
    const cmd = init.slice(init.indexOf("async function postPrReviewCmd"), init.indexOf("U0.6 —"));
    // The exact pre-R1 line that let "bogus"/"MERGE"/"approve" through.
    expect(cmd).not.toContain('(event as any) || "COMMENT"');
    expect(cmd).toContain("authorizeReviewPost(state, { event, pr: ref, repost })");
  });
});

// --- R1 fix 4: internal findings never leave the machine -------------------

describe("R1 (#279) fix 4 — an internal-audience finding is never posted", () => {
  it("an APPROVED internal finding produces NO comment and appears nowhere in the payload", () => {
    const auth = authorizeReviewPost(
      session([findings("art_ok", "approved"), internalFindings("art_int", "approved")]),
      { event: "COMMENT" },
    );
    expect(auth.ok).toBe(true);
    if (!auth.ok) throw new Error("unreachable");
    expect(auth.payload.comments).toHaveLength(1);
    const wire = JSON.stringify(auth.payload);
    expect(wire).not.toContain("Your ledger says the opposite");
    expect(wire).not.toContain("too much magic");
  });

  it("an internal-only artifact can't post at all — and can't block either", () => {
    // Same rule as a prose-only artifact: it was never going to post, so its
    // status is not load-bearing. A DRAFT internal artifact must not refuse the
    // whole review.
    const blocked = authorizeReviewPost(
      session([findings("art_ok", "approved"), internalFindings("art_int", "draft")]),
      { event: "COMMENT" },
    );
    expect(blocked.ok).toBe(true);

    const alone = authorizeReviewPost(session([internalFindings("art_int", "approved")]), { event: "COMMENT" });
    expect(alone.ok).toBe(false);
  });

  it("a finding with NO audience field posts exactly as before (back-compat)", () => {
    const auth = authorizeReviewPost(session([findings("art_1", "approved")]), { event: "COMMENT" });
    expect(auth.ok).toBe(true);
    if (!auth.ok) throw new Error("unreachable");
    expect(auth.payload.comments).toHaveLength(1);
  });

  it("nothing internal reaches the gh process end to end", async () => {
    const res = await handlePostPrReview(
      ctxFor([findings("art_ok", "approved"), internalFindings("art_int", "approved")]),
      { pr: "42" },
    );
    expect(res.isError).toBeFalsy();
    expect(apiCalls()).toHaveLength(1);
    expect(apiCalls()[0]!.stdin).not.toContain("too much magic");
  });
});

// --- R1 fix 5: no session id, no folder name, in an outbound body ----------

describe("R1 (#279) fix 5 — the posted body carries no session id and no folder name", () => {
  const folderSession = (artifacts: Artifact[]) =>
    session(artifacts, { sessionId: "session_my-secret-client-project_ab12cd" });

  for (const event of ["COMMENT", "REQUEST_CHANGES", "APPROVE"] as const) {
    it(`${event}: the body has no "session_" and no folder token`, () => {
      const arts = event === "APPROVE"
        ? [changeset("cs_1", "approved", true)]
        : [findings("art_1", "approved")];
      const auth = authorizeReviewPost(folderSession(arts), { event });
      expect(auth.ok).toBe(true);
      if (!auth.ok) throw new Error("unreachable");
      const wire = JSON.stringify(auth.payload);
      expect(wire).not.toContain("session_");
      expect(wire).not.toContain("my-secret-client-project");
      expect(wire).not.toContain("ab12cd");
    });
  }

  it("still attributes deepPairing (the footer survives, the id doesn't)", () => {
    const auth = authorizeReviewPost(folderSession([findings("art_1", "approved")]), { event: "COMMENT" });
    if (!auth.ok) throw new Error("unreachable");
    expect(auth.payload.body).toContain("deepPairing");
    expect(auth.payload.body).not.toMatch(/Session:/i);
  });

  it("derives the outbound header only from approved research, never a private decision", () => {
    const auth = authorizeReviewPost(
      session([findings("art_1", "approved")], {
        decisions: [{ id: "dec_private", title: "Private acquisition strategy", context: "Do not publish" }],
      }),
      { event: "COMMENT" },
    );
    expect(auth.ok).toBe(true);
    if (!auth.ok) throw new Error("unreachable");
    expect(auth.payload.body).toContain("## deepPairing notes — Review of PR #123");
    expect(auth.payload.body).not.toContain("Private acquisition strategy");
    expect(auth.payload.body).not.toContain("Do not publish");
  });
});

// --- R1 fix 6: idempotency -------------------------------------------------

describe("R1 (#279) fix 6 — a review posts ONCE", () => {
  it("five calls post one review; the rest refuse with the URL", async () => {
    const ctx = ctxFor([findings("art_1", "approved")]);
    const first = await handlePostPrReview(ctx, { pr: "42" });
    expect(first.isError).toBeFalsy();
    for (let i = 0; i < 4; i++) {
      const again = await handlePostPrReview(ctx, { pr: "42" });
      expect(again.isError).toBe(true);
      expect(again.content[0]!.text).toContain("already posted");
      expect(again.content[0]!.text).toContain("pullrequestreview-1");
    }
    expect(apiCalls()).toHaveLength(1); // exactly one review actually posted
  });

  it("the same PR by URL and by number is the same PR", async () => {
    const ctx = ctxFor([findings("art_1", "approved")]);
    await handlePostPrReview(ctx, { pr: "https://github.com/acme/widgets/pull/42" });
    const again = await handlePostPrReview(ctx, { pr: "42" });
    expect(again.isError).toBe(true);
    expect(apiCalls()).toHaveLength(1);
  });

  it("a DIFFERENT PR from the same session still posts", async () => {
    const ctx = ctxFor([findings("art_1", "approved")]);
    await handlePostPrReview(ctx, { pr: "42" });
    const other = await handlePostPrReview(ctx, { pr: "43" });
    expect(other.isError).toBeFalsy();
    expect(apiCalls()).toHaveLength(2);
  });

  it("repost: true re-arms it — and every verdict check still runs", async () => {
    const ctx = ctxFor([findings("art_1", "approved")]);
    await handlePostPrReview(ctx, { pr: "42" });
    const again = await handlePostPrReview(ctx, { pr: "42", repost: true });
    expect(again.isError).toBeFalsy();
    expect(apiCalls()).toHaveLength(2);

    // The re-post flag is NOT a force flag: unruled findings still refuse.
    const unruled = ctxFor([findings("art_1", "draft")]);
    const blocked = await handlePostPrReview(unruled, { pr: "42", repost: true });
    expect(blocked.isError).toBe(true);
    expect(blocked.content[0]!.text).toContain("has not given a verdict");
  });
});

// --- R1 fix 7: the severity gate ------------------------------------------

describe("R1 (#279) fix 7 — REQUEST_CHANGES needs a finding that earns it", () => {
  for (const severity of ["info", "low", "medium"]) {
    it(`REFUSES a REQUEST_CHANGES whose highest approved severity is "${severity}"`, () => {
      const auth = authorizeReviewPost(session([findingsAt("art_1", severity)]), { event: "REQUEST_CHANGES" });
      expect(auth.ok).toBe(false);
      if (auth.ok) throw new Error("unreachable");
      expect(auth.reason).toContain(`highest severity your pair approved is "${severity}"`);
      expect(auth.reason).toContain("COMMENT");
    });

    it(`the same findings post fine as a COMMENT ("${severity}")`, () => {
      expect(authorizeReviewPost(session([findingsAt("art_1", severity)]), { event: "COMMENT" }).ok).toBe(true);
    });
  }

  for (const severity of ["high", "critical"]) {
    it(`ALLOWS a REQUEST_CHANGES on a "${severity}" finding`, () => {
      const auth = authorizeReviewPost(session([findingsAt("art_1", severity)]), { event: "REQUEST_CHANGES" });
      expect(auth.ok).toBe(true);
    });
  }

  it("a finding with NO severity reads as info — not as a licence to block", () => {
    const bare = {
      id: "art_1", sessionId: "s1", type: "research", version: 1, parentId: null, title: "T", status: "approved",
      content: { summary: "s", findings: [{ category: "c", detail: "d", significance: "low", evidence: EVIDENCE }] },
      agentReasoning: null, createdAt: "2026-08-20T10:00:00.000Z", updatedAt: "2026-08-20T10:00:00.000Z",
    } as unknown as Artifact;
    expect(authorizeReviewPost(session([bare]), { event: "REQUEST_CHANGES" }).ok).toBe(false);
  });

  it("an INTERNAL high finding cannot authorize a REQUEST_CHANGES it can't be part of", () => {
    // The composition trap: internal findings are excluded from the payload, so
    // letting one satisfy the severity gate would post a blocking review whose
    // inline comments are all low-severity nits.
    const auth = authorizeReviewPost(
      session([findingsAt("art_low", "low"), internalFindings("art_int", "approved")]),
      { event: "REQUEST_CHANGES" },
    );
    expect(auth.ok).toBe(false);
    if (auth.ok) throw new Error("unreachable");
    expect(auth.reason).toContain('highest severity your pair approved is "low"');
  });
});

// --- both doors --------------------------------------------------------------

describe("Q6 B1 — the gate is enforced before anything leaves the machine", () => {
  it("the MCP tool spawns NO gh process when authorization fails", async () => {
    const res = await handlePostPrReview(ctxFor([findings("art_1", "draft")]), { pr: "42" });
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain("has not given a verdict");
    // The point of the whole exercise: nothing reached the network layer.
    expect(calls()).toHaveLength(0);
  });

  it("the MCP tool posts once authorization succeeds", async () => {
    const res = await handlePostPrReview(ctxFor([findings("art_1", "approved")]), {
      pr: "https://github.com/acme/widgets/pull/42", event: "REQUEST_CHANGES",
    });
    expect(res.isError).toBeFalsy();
    expect(apiCalls()).toHaveLength(1);
    expect(JSON.parse(apiCalls()[0]!.stdin).comments).toHaveLength(1);
  });

  it("a bare APPROVE through the MCP tool spawns no gh without the changeset approval", async () => {
    const res = await handlePostPrReview(ctxFor([changeset("cs_1", "draft", true)]), { pr: "42", event: "APPROVE" });
    expect(res.isError).toBe(true);
    expect(calls()).toHaveLength(0);
  });

  it("the CLI door runs the IDENTICAL gate — one function, two callers", async () => {
    // cli/init.ts's postPrReviewCmd is the second way out of this machine. It
    // imports authorizeReviewPost and builds its payload no other way; a gate on
    // only the MCP tool would leave `deeppairing post-pr-review` wide open.
    const init = fs.readFileSync(
      path.join(path.dirname(new URL(import.meta.url).pathname), "../../cli/init.ts"), "utf-8",
    );
    expect(init).toContain("authorizeReviewPost");
    // And it must not have kept a private path to the raw payload builder.
    const cmd = init.slice(init.indexOf("async function postPrReviewCmd"), init.indexOf("U0.6 —"));
    expect(cmd).not.toContain("buildGitHubReviewPayload");
    expect(cmd).toContain("auth.ok");
    expect(cmd).toContain("const finalReader = new FileStore");
    expect(cmd).toContain("finalReader.dispose()");
    expect(cmd).not.toMatch(/\.forceFlush\s*\(/);
  });

  it("there is NO force/override flag anywhere in the gate or its callers", () => {
    const dir = path.dirname(new URL(import.meta.url).pathname);
    const sources = [
      fs.readFileSync(path.join(dir, "../review-authorization.ts"), "utf-8"),
      fs.readFileSync(path.join(dir, "../../mcp/tools/post-pr-review.ts"), "utf-8"),
    ].join("\n");
    expect(sources).not.toMatch(/\bforce\b\s*[:=]/i);
    expect(sources).not.toMatch(/args\?\.\s*force/i);
    expect(sources).not.toMatch(/process\.env\.[A-Z_]*(FORCE|SKIP|BYPASS)/);
  });
});

// --- the mutation proof ------------------------------------------------------

describe("Q6 B1 — MUTATION PROOF: the gate does not depend on the prose", () => {
  it("with review-pr.md's human-gate sentences STRIPPED, the post is still impossible", async () => {
    // Model the reviewer's mutation in memory. Never rewrite the tracked
    // command: other test files read it in parallel, and the production post
    // handler does not read it at runtime anyway. The calls below exercise the
    // store-backed gate directly; the transformed prose only proves the
    // guidance really would be absent.
    const cmdPath = path.join(
      path.dirname(new URL(import.meta.url).pathname), "../../../../../claude-plugin/commands/review-pr.md",
    );
    const original = fs.readFileSync(cmdPath, "utf-8");
    const mutated = original
      .split("\n")
      .filter((l) => !/post|verdict|approve|explicit/i.test(l))
      .join("\n");
    // Sanity: the mutation really did remove the guidance.
    expect(mutated).not.toMatch(/post the review/i);
    expect(mutated.length).toBeLessThan(original.length);

    {
      // Un-reviewed findings: still refused.
      const unruled = await handlePostPrReview(ctxFor([findings("art_1", "draft")]), { pr: "42" });
      expect(unruled.isError).toBe(true);
      expect(calls()).toHaveLength(0);

      // Bare APPROVE with no changeset approval: still refused.
      const approve = await handlePostPrReview(ctxFor([changeset("cs_1", "draft", true)]), { pr: "42", event: "APPROVE" });
      expect(approve.isError).toBe(true);
      expect(calls()).toHaveLength(0);

      // R1 (#279) — THE SAME PROOF, EXTENDED TO THE NEW BRANCHES. Each of these
      // rules also exists as a sentence in the very file we just gutted; the
      // point is that deleting the sentence changes nothing.
      //
      // 1. APPROVE with comments, external still draft.
      const approveWithComments = await handlePostPrReview(
        ctxFor([findings("art_1", "approved"), changeset("cs_1", "draft", true)]),
        { pr: "42", event: "APPROVE" },
      );
      expect(approveWithComments.isError).toBe(true);

      // 1b. APPROVE on a PR the human REJECTED.
      const approveRejected = await handlePostPrReview(
        ctxFor([findings("art_1", "approved"), changeset("cs_1", "rejected", true)]),
        { pr: "42", event: "APPROVE" },
      );
      expect(approveRejected.isError).toBe(true);

      // 2. One of three chunks approved.
      const oneOfThree = await handlePostPrReview(
        ctxFor([changeset("cs_1", "approved", true), changeset("cs_2", "draft", true), changeset("cs_3", "draft", true)]),
        { pr: "42", event: "APPROVE" },
      );
      expect(oneOfThree.isError).toBe(true);

      // 3. A junk event.
      const junk = await handlePostPrReview(ctxFor([findings("art_1", "approved")]), { pr: "42", event: "MERGE" });
      expect(junk.isError).toBe(true);

      // 7. REQUEST_CHANGES off a low-severity finding.
      const softBlock = await handlePostPrReview(ctxFor([findingsAt("art_1", "low")]), { pr: "42", event: "REQUEST_CHANGES" });
      expect(softBlock.isError).toBe(true);

      // Not one of them reached the network.
      expect(calls()).toHaveLength(0);

      // 4. And the one rule that does not REFUSE but must still hold with the
      // prose gone: an internal finding is excluded from what does post.
      const posted = await handlePostPrReview(
        ctxFor([findings("art_ok", "approved"), internalFindings("art_int", "approved")]),
        { pr: "https://github.com/acme/widgets/pull/42" },
      );
      expect(posted.isError).toBeFalsy();
      expect(apiCalls()).toHaveLength(1);
      expect(apiCalls()[0]!.stdin).not.toContain("too much magic");
      // 5. …and the body it posted names no session and no folder.
      expect(apiCalls()[0]!.stdin).not.toContain("session_");
    }
    // The proof is side-effect-free: parallel guidance tests always see the
    // checked-in command contents.
    expect(fs.readFileSync(cmdPath, "utf-8")).toBe(original);
  });

  it("`repost` is not a force flag in disguise — it clears ONE refusal and no other", async () => {
    // The obvious way to reintroduce the hole R1 closed would be a flag the
    // AGENT sets that skips checks. `repost` re-arms a post the human already
    // authorized once; it is pinned here against every other refusal branch.
    const cases: Array<[string, Parameters<typeof handlePostPrReview>[0], Record<string, unknown>]> = [
      ["unruled findings", ctxFor([findings("art_1", "draft")]), { event: "COMMENT" }],
      ["APPROVE, changeset draft", ctxFor([findings("art_1", "approved"), changeset("cs_1", "draft", true)]), { event: "APPROVE" }],
      ["APPROVE, changeset rejected", ctxFor([findings("art_1", "approved"), changeset("cs_1", "rejected", true)]), { event: "APPROVE" }],
      ["junk event", ctxFor([findings("art_1", "approved")]), { event: "nope" }],
      ["soft REQUEST_CHANGES", ctxFor([findingsAt("art_1", "medium")]), { event: "REQUEST_CHANGES" }],
    ];
    for (const [label, ctx, args] of cases) {
      const res = await handlePostPrReview(ctx, { pr: "42", repost: true, ...args });
      expect(res.isError, label).toBe(true);
    }
    expect(calls()).toHaveLength(0);
  });
});

// --- #343 follow-up: SHA-aware unknown provenance never posts unbound ---------

/**
 * #369 MEDIUM-C, confirmed on the #375 build (issue #343, comment 5555877870):
 * `targetExternals = fullScope.matching` dropped every `unknown` chunk BEFORE
 * reviewedHeadFor ran, so a chunk whose stored source.url is a cosmetic or
 * sub-page variant of the right PR link (`/pull/100/commits/<sha>`, `www.`,
 * `http://`, `/files/r123`) — or no URL at all — lost its recorded SHA and a
 * COMMENT / REQUEST_CHANGES went out with no commit_id. GitHub then pins those
 * inline comments to the PR's CURRENT head, the exact line-misplacement #343
 * exists to stop. The gate now refuses rather than guesses the identity or
 * borrows a sibling's commit; genuinely SHA-less legacy chunks keep their
 * narrow COMMENT compatibility.
 */
describe("#343 — SHA-aware unknown provenance is refused, never silently unbound", () => {
  const PR_100 = "https://github.com/acme/widgets/pull/100";
  const PR_200 = "https://github.com/acme/widgets/pull/200";
  const UNBINDABLE_URLS: Array<[string, string]> = [
    ["/commits/<sha> sub-page", `https://github.com/acme/widgets/pull/100/commits/${REVIEWED_SHA}`],
    ["www. host", "https://www.github.com/acme/widgets/pull/100"],
    ["http:// scheme", "http://github.com/acme/widgets/pull/100"],
    ["/files/r123 sub-page", "https://github.com/acme/widgets/pull/100/files/r123"],
    ["garbage", "not a pull request url"],
  ];
  const CANONICAL_URLS: Array<[string, string]> = [
    ["plain", PR_100],
    ["trailing slash", `${PR_100}/`],
    ["/files", `${PR_100}/files`],
    ["/files#diff", `${PR_100}/files#diff-abc`],
    ["?query", `${PR_100}?diff=split`],
  ];

  describe.each(["COMMENT", "REQUEST_CHANGES"] as const)("%s", (event) => {
    it.each(UNBINDABLE_URLS)("refuses a standing chunk with a valid SHA behind a %s URL and names the exit", (_label, url) => {
      const auth = authorizeReviewPost(session([
        findings("art_100", "approved"),
        changesetFor("cs_odd", "approved", 100, REVIEWED_SHA, url),
      ]), { event, pr: PR_100 });
      expect(auth.ok).toBe(false);
      if (auth.ok) throw new Error("unreachable");
      expect(auth.reason).toContain(`Refusing to post a ${event}`);
      expect(auth.reason).toContain("cs_odd");
      expect(auth.reason).toContain(REVIEWED_SHA.slice(0, 12));
      expect(auth.reason).toContain(url);
      expect(auth.reason).toContain("commit_id");
      expect(auth.reason).toContain("https://github.com/<owner>/<repo>/pull/<number>");
      expect(auth.reason).toContain("headRefOid");
      expect(auth.reason).toContain("never borrows another chunk's commit");
    });

    it("refuses a standing chunk with a valid SHA and NO source.url (number-only)", () => {
      const auth = authorizeReviewPost(session([
        findings("art_100", "approved"),
        changesetFor("cs_nourl", "approved", 100, REVIEWED_SHA, null),
      ]), { event, pr: PR_100 });
      expect(auth.ok).toBe(false);
      if (auth.ok) throw new Error("unreachable");
      expect(auth.reason).toContain("cs_nourl");
      expect(auth.reason).toContain("has no source.url");
      expect(auth.reason).toContain(REVIEWED_SHA.slice(0, 12));
    });

    it.each(["not-a-sha", "0123456789abcdef", 42] as const)(
      "refuses a standing unbindable chunk whose headSha is malformed (%j) instead of posting unbound",
      (badSha) => {
        const auth = authorizeReviewPost(session([
          findings("art_100", "approved"),
          changesetFor("cs_bad", "approved", 100, badSha, "https://www.github.com/acme/widgets/pull/100"),
        ]), { event, pr: PR_100 });
        expect(auth.ok).toBe(false);
        if (auth.ok) throw new Error("unreachable");
        expect(auth.reason).toContain("cs_bad");
        expect(auth.reason).toContain("malformed reviewed head SHA");
        expect(auth.reason).toContain("headRefOid");
      },
    );

    it.each(CANONICAL_URLS)("control: a canonical %s URL still binds the reviewed commit", (_label, url) => {
      const auth = authorizeReviewPost(session([
        findings("art_100", "approved"),
        changesetFor("cs_100", "approved", 100, REVIEWED_SHA, url),
      ]), { event, pr: PR_100 });
      expect(auth.ok).toBe(true);
      if (!auth.ok) throw new Error("unreachable");
      expect(auth.payload.commit_id).toBe(REVIEWED_SHA);
      expect(auth.reviewedHeadSha).toBe(REVIEWED_SHA);
    });

    it("control: a genuinely SHA-less legacy chunk keeps its unbound COMMENT compatibility", () => {
      const auth = authorizeReviewPost(session([
        findings("art_100", "approved"),
        changesetFor("cs_legacy", "approved", 100, null, "https://www.github.com/acme/widgets/pull/100"),
      ]), { event, pr: PR_100 });
      expect(auth.ok).toBe(true);
      if (!auth.ok) throw new Error("unreachable");
      expect(auth.payload.commit_id).toBeUndefined();
      expect(auth.reviewedHeadSha).toBeUndefined();
    });

    it("never borrows a canonical sibling's SHA for an unbindable chunk — even when the SHAs agree", () => {
      for (const sha of [REVIEWED_SHA, OTHER_SHA]) {
        const auth = authorizeReviewPost(session([
          findings("art_100", "approved"),
          changesetFor("cs_100", "approved", 100, REVIEWED_SHA),
          changesetFor("cs_odd", "approved", 100, sha, `${PR_100}/commits/${sha}`),
        ]), { event, pr: PR_100 });
        expect(auth.ok).toBe(false);
        if (auth.ok) throw new Error("unreachable");
        expect(auth.reason).toContain("cs_odd");
        expect(auth.reason).not.toContain("cs_100");
      }
    });

    it("a standing unbindable chunk with a SHA cannot ride beside a SHA-less legacy sibling either", () => {
      const auth = authorizeReviewPost(session([
        findings("art_100", "approved"),
        changesetFor("cs_legacy", "approved", 100, null, null),
        changesetFor("cs_odd", "approved", 100, REVIEWED_SHA, "http://github.com/acme/widgets/pull/100"),
      ]), { event, pr: PR_100 });
      expect(auth.ok).toBe(false);
      if (auth.ok) throw new Error("unreachable");
      expect(auth.reason).toContain("cs_odd");
    });

    it("an unparseable target ref can never bind a SHA-aware chunk, so it refuses instead of posting unbound", () => {
      const auth = authorizeReviewPost(session([
        findings("art_100", "approved"),
        changesetFor("cs_100", "approved", 100, REVIEWED_SHA),
      ]), { event, pr: "the auth one" });
      expect(auth.ok).toBe(false);
      if (auth.ok) throw new Error("unreachable");
      expect(auth.reason).toContain("cs_100");
      expect(auth.reason).toContain("the auth one");
    });
  });

  describe("APPROVE keeps its stricter identity refusal", () => {
    it.each(UNBINDABLE_URLS)("still refuses APPROVE behind a %s URL on the no-full-URL rule", (_label, url) => {
      const auth = authorizeReviewPost(session([
        changesetFor("cs_odd", "approved", 100, REVIEWED_SHA, url),
      ]), { event: "APPROVE", pr: PR_100 });
      expect(auth.ok).toBe(false);
      if (auth.ok) throw new Error("unreachable");
      expect(auth.reason).toContain("Refusing to post an APPROVE");
      expect(auth.reason).toContain("no full, valid PR source URL");
    });

    it("control: canonical APPROVE stays bound", () => {
      const auth = authorizeReviewPost(session([
        changesetFor("cs_100", "approved", 100, REVIEWED_SHA),
      ]), { event: "APPROVE", pr: PR_100 });
      expect(auth.ok).toBe(true);
      if (!auth.ok) throw new Error("unreachable");
      expect(auth.payload.commit_id).toBe(REVIEWED_SHA);
    });
  });

  describe("closed lineage of an unbindable SHA-aware chunk", () => {
    const ODD_URL = `${PR_100}/commits/${REVIEWED_SHA}`;

    it.each(["retracted", "superseded", "obsolete"])(
      "the prescribed recovery works: %s the odd chunk, re-present canonically, post bound",
      (closed) => {
        const auth = authorizeReviewPost(session([
          findings("art_100", "approved"),
          changesetFor("cs_odd", closed, 100, REVIEWED_SHA, ODD_URL),
          changesetFor("cs_100", "approved", 100, REVIEWED_SHA),
        ]), { event: "COMMENT", pr: PR_100 });
        expect(auth.ok).toBe(true);
        if (!auth.ok) throw new Error("unreachable");
        expect(auth.payload.commit_id).toBe(REVIEWED_SHA);
      },
    );

    it("a closed odd chunk never lends its SHA: the standing canonical chunk's commit is the bound one", () => {
      const auth = authorizeReviewPost(session([
        findings("art_100", "approved"),
        changesetFor("cs_odd", "superseded", 100, OTHER_SHA, ODD_URL),
        changesetFor("cs_100", "approved", 100, REVIEWED_SHA),
      ]), { event: "COMMENT", pr: PR_100 });
      expect(auth.ok).toBe(true);
      if (!auth.ok) throw new Error("unreachable");
      expect(auth.payload.commit_id).toBe(REVIEWED_SHA);
    });

    it("a closed odd chunk that recorded a SHA makes a SHA-less standing chunk a refresh-required revision", () => {
      const auth = authorizeReviewPost(session([
        findings("art_100", "approved"),
        changesetFor("cs_odd", "superseded", 100, REVIEWED_SHA, ODD_URL),
        changesetFor("cs_100", "approved", 100, null),
      ]), { event: "COMMENT", pr: PR_100 });
      expect(auth.ok).toBe(false);
      if (auth.ok) throw new Error("unreachable");
      expect(auth.reason).toContain("refresh-required revision");
      expect(auth.reason).toContain("cs_odd");
    });

    it("a closed odd chunk with no standing chunk at all refuses COMMENT rather than posting unbound", () => {
      const auth = authorizeReviewPost(session([
        findings("art_100", "approved"),
        changesetFor("cs_odd", "retracted", 100, REVIEWED_SHA, ODD_URL),
      ]), { event: "COMMENT", pr: PR_100 });
      expect(auth.ok).toBe(false);
      if (auth.ok) throw new Error("unreachable");
      expect(auth.reason).toContain("refresh-required revision");
    });

    it("a closed SHA-less legacy chunk stays inert beside a bound standing chunk", () => {
      const auth = authorizeReviewPost(session([
        findings("art_100", "approved"),
        changesetFor("cs_legacy", "obsolete", 100, null, null),
        changesetFor("cs_100", "approved", 100, REVIEWED_SHA),
      ]), { event: "COMMENT", pr: PR_100 });
      expect(auth.ok).toBe(true);
      if (!auth.ok) throw new Error("unreachable");
      expect(auth.payload.commit_id).toBe(REVIEWED_SHA);
    });

    it("a bare APPROVE on the canonical chunk is unchanged by closed odd lineage", () => {
      const auth = authorizeReviewPost(session([
        changesetFor("cs_odd", "superseded", 100, REVIEWED_SHA, ODD_URL),
        changesetFor("cs_100", "approved", 100, REVIEWED_SHA),
      ]), { event: "APPROVE", pr: PR_100 });
      expect(auth.ok).toBe(true);
      if (!auth.ok) throw new Error("unreachable");
      expect(auth.payload.commit_id).toBe(REVIEWED_SHA);
    });
  });

  describe("the earlier identity refusals still fire first and are not weakened", () => {
    it("an unrelated PR chunk with no matching chunk still refuses on target identity", () => {
      const auth = authorizeReviewPost(session([
        findings("art_100", "approved"),
        changesetFor("cs_200", "approved", 200, OTHER_SHA),
        changesetFor("cs_odd", "approved", 100, REVIEWED_SHA, "https://www.github.com/acme/widgets/pull/100"),
      ]), { event: "COMMENT", pr: PR_100 });
      expect(auth.ok).toBe(false);
      if (auth.ok) throw new Error("unreachable");
      expect(auth.reason).toContain(PR_200);
      expect(auth.reason).toContain("not the requested PR");
    });

    it("a source.number contradiction still refuses on contradiction, not on provenance", () => {
      const contradictory = changesetFor("cs_bad", "approved", 100, REVIEWED_SHA);
      (contradictory.content as any).source.number = 999;
      const auth = authorizeReviewPost(session([
        findings("art_100", "approved"),
        contradictory,
        changesetFor("cs_odd", "approved", 100, REVIEWED_SHA, "https://www.github.com/acme/widgets/pull/100"),
      ]), { event: "COMMENT", pr: PR_100 });
      expect(auth.ok).toBe(false);
      if (auth.ok) throw new Error("unreachable");
      expect(auth.reason).toContain("contradicts");
      expect(auth.reason).toContain("cs_bad");
    });

    // #369 HIGH-A — historical multi-PR identity remains relevant while
    // approved findings have no PR association of their own, even if one
    // changeset was later closed.
    it.each([
      ["approved", "more than one pull request"],
      ["superseded", "more than one pull request"],
    ])(
      "multi-PR findings history stays fail-closed (other chunk %s) regardless of an odd chunk",
      (otherStatus, expectedReason) => {
        const auth = authorizeReviewPost(session([
          findings("art_100", "approved"),
          changesetFor("cs_100", "approved", 100, REVIEWED_SHA),
          changesetFor("cs_200", otherStatus, 200, OTHER_SHA),
          changesetFor("cs_odd", "approved", 100, REVIEWED_SHA, "https://www.github.com/acme/widgets/pull/100"),
        ]), { event: "COMMENT", pr: PR_100 });
        expect(auth.ok).toBe(false);
        if (auth.ok) throw new Error("unreachable");
        expect(auth.reason).toContain(expectedReason);
      },
    );

    it("an unruled findings artifact still refuses before provenance is consulted", () => {
      const auth = authorizeReviewPost(session([
        findings("art_pending", "draft"),
        changesetFor("cs_odd", "approved", 100, REVIEWED_SHA, "https://www.github.com/acme/widgets/pull/100"),
      ]), { event: "COMMENT", pr: PR_100 });
      expect(auth.ok).toBe(false);
      if (auth.ok) throw new Error("unreachable");
      expect(auth.reason).toContain("has not given a verdict");
    });
  });

  describe("the MCP door — refused before anything leaves the machine", () => {
    it.each(["COMMENT", "REQUEST_CHANGES"] as const)("%s behind a /commits/<sha> URL: refused, zero gh calls", async (event) => {
      const res = await handlePostPrReview(ctxFor([
        findings("art_100", "approved"),
        changesetFor("cs_odd", "approved", 100, REVIEWED_SHA, `${PR_100}/commits/${REVIEWED_SHA}`),
      ]), { pr: PR_100, event });
      expect(res.isError).toBe(true);
      expect(res.content[0]!.text).toContain("cs_odd");
      expect(res.content[0]!.text).toContain("commit_id");
      expect(calls()).toHaveLength(0);
      expect(apiCalls()).toHaveLength(0);
    });

    it("APPROVE behind a www. URL: refused on the identity rule, zero gh calls", async () => {
      const res = await handlePostPrReview(ctxFor([
        changesetFor("cs_odd", "approved", 100, REVIEWED_SHA, "https://www.github.com/acme/widgets/pull/100"),
      ]), { pr: PR_100, event: "APPROVE" });
      expect(res.isError).toBe(true);
      expect(res.content[0]!.text).toContain("no full, valid PR source URL");
      expect(calls()).toHaveLength(0);
    });

    it("control: the canonical chunk posts through the door with commit_id bound", async () => {
      const res = await handlePostPrReview(ctxFor([
        findings("art_100", "approved"),
        changesetFor("cs_100", "approved", 100, REVIEWED_SHA),
      ]), { pr: PR_100, event: "COMMENT" });
      expect(res.isError).toBeFalsy();
      expect(apiCalls()).toHaveLength(1);
      expect(JSON.parse(apiCalls()[0]!.stdin).commit_id).toBe(REVIEWED_SHA);
    });
  });
});
