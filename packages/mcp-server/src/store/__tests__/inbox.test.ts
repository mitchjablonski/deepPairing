// #848 — the cross-project inbox read-model (store/inbox.ts) and its item
// derivation (store/pending-items.ts). Fixtures are raw JSON trees on disk,
// read through the REAL context bank — the inbox is a join over that scan.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Artifact } from "@deeppairing/shared";
import { buildContextBank, clearContextBankCache, withoutInboxDetail } from "../context-bank.js";
import { upsertProject, setProjectRegistryPathForTests } from "../project-registry.js";
import { buildInbox, projectIdentity, INBOX_MAX_ITEMS, type InboxPeer, type InboxSelf } from "../inbox.js";
import { pendingItemOf, pendingItemsOf, INBOX_TITLE_MAX } from "../pending-items.js";
import { PENDING_DRAFT_TYPES } from "../../mcp/tools/types.js";
// The web attention model, pinned: the inbox's tier must equal its Decide tier.
import { computeAttention } from "../../../web/src/lib/attention.js";

const NOW = new Date("2026-12-10T12:00:00.000Z");
const ago = (mins: number) => new Date(NOW.getTime() - mins * 60_000).toISOString();
const WINDOW = { base: 29_000, span: 128 };

let tmp: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dp-inbox-"));
  setProjectRegistryPathForTests(path.join(tmp, "home", "projects.json"));
  clearContextBankCache();
});

afterEach(() => {
  setProjectRegistryPathForTests(null);
  clearContextBankCache();
  fs.rmSync(tmp, { recursive: true, force: true });
});

interface ArtIn {
  id: string;
  type: string;
  title?: string;
  status?: string;
  content?: unknown;
  createdAt?: string;
  presentedBy?: string;
  secretWarnings?: unknown[];
}

function project(name: string): string {
  const root = path.join(tmp, name);
  fs.mkdirSync(path.join(root, ".deeppairing", "sessions"), { recursive: true });
  upsertProject(root, NOW);
  return root;
}

function art(a: ArtIn): Artifact {
  return { version: 1, status: "draft", title: a.id, content: {}, createdAt: ago(10), ...a } as unknown as Artifact;
}

function writeSession(root: string, sessionId: string, artifacts: ArtIn[], comments: unknown[] = []): void {
  const dir = path.join(root, ".deeppairing", "sessions", sessionId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "artifacts.json"), JSON.stringify(artifacts.map(art)));
  if (comments.length) fs.writeFileSync(path.join(dir, "comments.json"), JSON.stringify(comments));
}

const bank = () => buildContextBank({ now: NOW });
// What the /api/projects sweep reports for a peer: its hash is derived from
// the root it reported (create-daemon.ts sweepProjects).
const peerOf = (root: string, port: number, guard = true): InboxPeer => ({
  projectRoot: root, projectHash: projectIdentity(root), port, version: "0.1.86",
  ...(guard ? { deepLinkProjectGuard: true } : {}),
});
const selfOf = (root: string, sessions: InboxSelf["sessions"] = []): InboxSelf => ({
  projectRoot: root, projectHash: projectIdentity(root), port: WINDOW.base, version: "0.1.86", sessions,
});

describe("pending items — the isDraftAwaitingReview rule, itemized", () => {
  it("lists exactly the drafts the daemon's pendingCount counts", () => {
    const arts: Artifact[] = [];
    for (const type of [...PENDING_DRAFT_TYPES, "explainer", "debrief", "reasoning"]) {
      arts.push(art({ id: `d_${type}`, type }));
      arts.push(art({ id: `a_${type}`, type, status: "approved" }));
      arts.push(art({ id: `r_${type}`, type, status: "revised" }));
    }
    const items = pendingItemsOf(arts);
    expect(items.map((i) => i.type).sort()).toEqual([...PENDING_DRAFT_TYPES].sort());
  });

  it("tiers match the companion's Decide tiers, delegate briefs included", () => {
    const arts = [
      art({ id: "dec", type: "decision" }),
      art({ id: "plan", type: "plan" }),
      art({ id: "cs", type: "changeset" }),
      art({ id: "ext", type: "changeset", content: { reviewIntent: "external" } }),
      art({ id: "cc", type: "code_change" }),
      art({ id: "spec", type: "spec", content: { context: "Plain spec" } }),
      art({ id: "brief", type: "spec", content: { context: "Goal: x\nReview: packet\n" } }),
      art({ id: "res", type: "research" }),
      art({ id: "page", type: "page" }),
    ];
    const web = computeAttention({ artifacts: arts }).lanes.decide;
    for (const item of pendingItemsOf(arts)) {
      const kind = web.find((w) => w.artifactId === item.artifactId)!.kind;
      expect(item.tier, item.artifactId).toBe(kind === "review" ? "review" : "blocking");
    }
    expect(pendingItemsOf(arts).find((i) => i.artifactId === "ext")?.tier).toBe("review");
  });

  it("opening the review page first never transfers the diff's blocking status", () => {
    const page = { ...art({ id: "intro", type: "page" }), sessionId: "s1" };
    const diff = { ...art({ id: "diff", type: "changeset", content: { reviewPageId: page.id } }), sessionId: "s1" };
    const pair = [diff, page];
    expect(computeAttention({ artifacts: pair }).next?.id).toBe(page.id);
    expect(pendingItemsOf(pair)).toEqual(expect.arrayContaining([
      expect.objectContaining({ artifactId: "intro", tier: "review" }),
      expect.objectContaining({ artifactId: "diff", tier: "blocking" }),
    ]));
    const after = [diff, { ...page, status: "approved" as const }];
    expect(pendingItemsOf(after)).toMatchObject([{ artifactId: "diff", tier: "blocking" }]);
    expect(computeAttention({ artifacts: after }).next?.id).toBe(diff.id);
  });

  it("carries stakes (decisions only), the worker label and the secret flag; caps titles", () => {
    const long = "x".repeat(INBOX_TITLE_MAX + 50);
    const dec = pendingItemOf(art({ id: "d", type: "decision", content: { stakes: "high" }, presentedBy: "api-agent", title: long }))!;
    expect(dec).toMatchObject({ stakes: "high", presentedBy: "api-agent", tier: "blocking" });
    expect(dec.title.length).toBe(INBOX_TITLE_MAX);
    const plan = pendingItemOf(art({ id: "p", type: "plan", content: { stakes: "high" }, secretWarnings: [{ label: "aws" }] }))!;
    expect(plan.stakes).toBeUndefined();
    expect(plan.possibleSecret).toBe(true);
  });

  it("drops records with no usable id instead of failing the session", () => {
    const items = pendingItemsOf([
      art({ id: "", type: "plan" }),
      art({ id: "ok", type: "plan" }),
      null as unknown as Artifact,
    ]);
    expect(items.map((i) => i.artifactId)).toEqual(["ok"]);
  });
});

describe("the bank carries items, but its own route does not serve them", () => {
  it("pending matches pendingCount per session; withoutInboxDetail strips it without mutating", () => {
    const root = project("alpha");
    writeSession(root, "s1", [{ id: "p1", type: "plan" }, { id: "x1", type: "explainer" }, { id: "d1", type: "decision" }]);
    const b = bank();
    const s = b.projects[0]!.sessions[0]!;
    expect(s.pending?.map((p) => p.artifactId).sort()).toEqual(["d1", "p1"]);
    expect(s.pending?.length).toBe(s.pendingCount);
    const served = withoutInboxDetail(b);
    expect(served.projects[0]!.sessions[0]).not.toHaveProperty("pending");
    expect(b.projects[0]!.sessions[0]!.pending).toHaveLength(2);
  });
});

describe("buildInbox — the join", () => {
  it("joins registry items with the sweep: live peers link, unswept projects are offline", () => {
    const self = project("auth-service");
    const billing = project("billing-api");
    const docs = project("docs-site");
    writeSession(self, "s_auth", [{ id: "plan_ttl", type: "plan", createdAt: ago(18) }]);
    writeSession(billing, "s_bill", [
      { id: "dec_idem", type: "decision", createdAt: ago(42), content: { stakes: "high" }, presentedBy: "api-agent" },
      { id: "res_audit", type: "research", createdAt: ago(25) },
    ]);
    writeSession(docs, "s_docs", [{ id: "dec_docs", type: "decision", createdAt: ago(2880) }]);

    const inbox = buildInbox({
      bank: bank(),
      peers: [peerOf(billing, WINDOW.base + 5)],
      self: selfOf(self),
      portWindow: WINDOW,
      now: NOW,
    });
    // Live first; blocking before review; oldest first.
    expect(inbox.items.map((i) => i.artifactId)).toEqual(["dec_idem", "plan_ttl", "res_audit", "dec_docs"]);
    const byId = Object.fromEntries(inbox.items.map((i) => [i.artifactId, i]));
    expect(byId.dec_idem).toMatchObject({ live: true, verified: true, port: WINDOW.base + 5, isSelf: false, projectName: "billing-api", stakes: "high" });
    expect(byId.plan_ttl).toMatchObject({ live: true, verified: true, isSelf: true, port: WINDOW.base });
    expect(byId.dec_docs).toMatchObject({ live: false, verified: false, isSelf: false });
    expect(byId.dec_docs).not.toHaveProperty("port");
    // A one-liner that is just some artifact's title never labels a row.
    expect(byId.res_audit).not.toHaveProperty("sessionLabel");
    expect(inbox.totals).toMatchObject({ items: 4, actionable: 3, projectsChecked: 3, liveProjects: 2, offlineProjects: 1 });
  });

  it("a live peer that doesn't guard deep links is listed but unverified", () => {
    const self = project("self");
    const old = project("old");
    writeSession(old, "s", [{ id: "p", type: "plan" }]);
    const inbox = buildInbox({ bank: bank(), peers: [peerOf(old, WINDOW.base + 3, false)], self: selfOf(self), portWindow: WINDOW, now: NOW });
    expect(inbox.items[0]).toMatchObject({ artifactId: "p", live: true, verified: false, port: WINDOW.base + 3 });
  });

  it("case-distinct POSIX roots are two projects: no merge, no false self, own daemon each", () => {
    const lower = project("billing");
    const upper = project("Billing");
    // On a case-insensitive filesystem the two dirs are one; nothing to test.
    if (fs.realpathSync(lower) === fs.realpathSync(upper) || fs.statSync(lower).ino === fs.statSync(upper).ino) return;
    writeSession(lower, "s_low", [{ id: "p_low", type: "plan" }]);
    writeSession(upper, "s_up", [{ id: "p_up", type: "plan" }]);
    const inbox = buildInbox({
      bank: bank(),
      peers: [peerOf(upper, WINDOW.base + 7)],
      self: selfOf(lower),
      portWindow: WINDOW,
      now: NOW,
    });
    const byId = Object.fromEntries(inbox.items.map((i) => [i.artifactId, i]));
    expect(byId.p_low).toMatchObject({ isSelf: true, port: WINDOW.base, projectRoot: lower });
    expect(byId.p_up).toMatchObject({ isSelf: false, port: WINDOW.base + 7, projectRoot: upper, verified: true });
    expect(byId.p_up!.projectHash).not.toBe(byId.p_low!.projectHash);
    expect(inbox.totals.projectsChecked).toBe(2);
    // A sweep that only found the lower-case daemon must not attach it to Billing.
    const onlyLower = buildInbox({
      bank: bank(), peers: [peerOf(lower, WINDOW.base + 9)], self: selfOf(path.join(tmp, "elsewhere")), portWindow: WINDOW, now: NOW,
    });
    const up = onlyLower.items.find((i) => i.artifactId === "p_up")!;
    expect(up).toMatchObject({ live: false, verified: false });
  });

  it("a sweep entry whose reported hash doesn't match its root is not trusted", () => {
    const self = project("self");
    const peer = project("peer");
    writeSession(peer, "s", [{ id: "p", type: "plan" }]);
    const forged = { ...peerOf(peer, WINDOW.base + 4), projectHash: "00000000" };
    const inbox = buildInbox({ bank: bank(), peers: [forged], self: selfOf(self), portWindow: WINDOW, now: NOW });
    expect(inbox.items[0]).toMatchObject({ live: false, verified: false });
  });

  it("never trusts the sweep beyond its window or the registry", () => {
    const self = project("self");
    const peer = project("peer");
    writeSession(peer, "s", [{ id: "p", type: "plan" }]);
    const outside = buildInbox({
      bank: bank(), peers: [peerOf(peer, 3900)], self: selfOf(self), portWindow: WINDOW, now: NOW,
    });
    expect(outside.items[0]).toMatchObject({ artifactId: "p", live: false });
    // A swept daemon for a project the registry doesn't know adds nothing.
    const stranger = buildInbox({
      bank: bank(), peers: [peerOf(path.join(tmp, "unregistered"), WINDOW.base + 1)], self: selfOf(self), portWindow: WINDOW, now: NOW,
    });
    expect(stranger.items).toHaveLength(1);
    expect(stranger.totals.liveProjects).toBe(1);
  });

  it("overlays this daemon's in-memory state: an answered item drops before the disk catches up", () => {
    const self = project("self");
    writeSession(self, "s_live", [{ id: "plan_a", type: "plan" }, { id: "plan_b", type: "plan" }]);
    const inbox = buildInbox({
      bank: bank(),
      peers: [],
      self: selfOf(self, [{
        sessionId: "s_live",
        label: "Auth refactor",
        artifacts: [art({ id: "plan_a", type: "plan", status: "approved" }), art({ id: "plan_b", type: "plan" })],
        unansweredQuestionCount: 2,
      }, {
        sessionId: "s_unflushed",
        artifacts: [art({ id: "dec_new", type: "decision" })],
        unansweredQuestionCount: 0,
      }]),
      portWindow: WINDOW,
      now: NOW,
    });
    expect(inbox.items.map((i) => i.artifactId).sort()).toEqual(["dec_new", "plan_b"]);
    expect(inbox.items.find((i) => i.artifactId === "plan_b")!.sessionLabel).toBe("Auth refactor");
    expect(inbox.totals.waitingOnAgent).toBe(2);
  });

  it("an ended standalone review owes nothing", () => {
    const self = project("self");
    writeSession(self, "s_end", [{ id: "plan", type: "plan" }]);
    const inbox = buildInbox({
      bank: bank(), peers: [],
      self: selfOf(self, [{ sessionId: "s_end", artifacts: [art({ id: "plan", type: "plan" })], unansweredQuestionCount: 0, ended: true }]),
      portWindow: WINDOW, now: NOW,
    });
    expect(inbox.items).toEqual([]);
  });

  it("questions you asked are the agent's turn: counted apart, never items", () => {
    const self = project("self");
    const peer = project("peer");
    writeSession(peer, "s_q", [{ id: "cs", type: "changeset", status: "approved" }], [
      { id: "q1", target: { artifactId: "cs" }, content: "why cookies?", author: "human", intent: "question", createdAt: ago(5) },
    ]);
    const inbox = buildInbox({ bank: bank(), peers: [peerOf(peer, WINDOW.base + 2)], self: selfOf(self), portWindow: WINDOW, now: NOW });
    expect(inbox.items).toEqual([]);
    expect(inbox.totals).toMatchObject({ actionable: 0, waitingOnAgent: 1 });
  });

  it("demo sessions are listed and labelled but never counted", () => {
    const self = project("self");
    writeSession(self, "demo_123", [{ id: "demo_plan", type: "plan" }]);
    const inbox = buildInbox({ bank: bank(), peers: [], self: selfOf(self), portWindow: WINDOW, now: NOW });
    expect(inbox.items[0]).toMatchObject({ artifactId: "demo_plan", demo: true });
    expect(inbox.totals.actionable).toBe(0);
  });

  it("includes this project even when the registry doesn't list it", () => {
    const self = path.join(tmp, "unregistered-self");
    const inbox = buildInbox({
      bank: bank(), peers: [],
      self: selfOf(self, [{ sessionId: "s", artifacts: [art({ id: "p", type: "plan" })], unansweredQuestionCount: 0 }]),
      portWindow: WINDOW, now: NOW,
    });
    expect(inbox.items[0]).toMatchObject({ artifactId: "p", isSelf: true, live: true, projectName: "unregistered-self" });
  });

  it("caps the list but keeps the totals honest", () => {
    const self = project("self");
    const many = Array.from({ length: INBOX_MAX_ITEMS + 5 }, (_, n) => ({ id: `p${String(n).padStart(3, "0")}`, type: "plan" }));
    writeSession(self, "s", many);
    const inbox = buildInbox({ bank: bank(), peers: [], self: selfOf(self), portWindow: WINDOW, now: NOW });
    expect(inbox.items).toHaveLength(INBOX_MAX_ITEMS);
    expect(inbox.truncated).toBe(5);
    expect(inbox.totals.actionable).toBe(INBOX_MAX_ITEMS + 5);
  });

  it("names a project it could not read instead of dropping it", () => {
    const self = project("self");
    const broken = project("broken");
    fs.rmSync(path.join(broken, ".deeppairing", "sessions"), { recursive: true });
    fs.writeFileSync(path.join(broken, ".deeppairing", "sessions"), "not a dir");
    const inbox = buildInbox({ bank: bank(), peers: [], self: selfOf(self), portWindow: WINDOW, now: NOW });
    expect(inbox.degradedProjects).toEqual(["broken"]);
  });
});
