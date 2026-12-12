import { describe, it, expect } from "vitest";
import {
  actionableCount,
  actionableProjectCount,
  settledKey,
  checkProjectParam,
  groupInbox,
  inboxAge,
  inboxDestination,
  normalizeInbox,
  type Inbox,
  type InboxItem,
} from "../inbox";

const base = (over: Partial<InboxItem> = {}): InboxItem => ({
  artifactId: "a1",
  type: "plan",
  title: "A plan",
  tier: "blocking",
  projectRoot: "/src/billing",
  projectName: "billing",
  projectHash: "abcd1234",
  sessionId: "s1",
  live: true,
  port: 29005,
  version: "0.1.84",
  isSelf: false,
  verified: true,
  createdAt: "2026-12-10T11:00:00.000Z",
  ...over,
});

const inboxOf = (items: InboxItem[], actionable = items.filter((i) => i.live && !i.demo).length): Inbox => ({
  generatedAt: "2026-12-10T12:00:00.000Z",
  items,
  totals: { items: items.length, actionable, waitingOnAgent: 0, projectsChecked: 2, sessionsChecked: 2, liveProjects: 2, offlineProjects: 0 },
});

describe("normalizeInbox — the payload is untrusted", () => {
  it("drops malformed rows and never keeps a port it can't link to", () => {
    const inbox = normalizeInbox({
      generatedAt: "x",
      items: [
        base(),
        { ...base({ artifactId: "" }) },
        { ...base({ artifactId: "bad_port" }), port: "29005" },
        { ...base({ artifactId: "low_port" }), port: 80 },
        { ...base({ artifactId: "hash" }), projectHash: "<script>" },
        "nonsense",
      ],
      totals: { actionable: -3 },
    })!;
    expect(inbox.items.map((i) => i.artifactId)).toEqual(["a1", "bad_port", "low_port", "hash"]);
    expect(inbox.items.find((i) => i.artifactId === "bad_port")).toMatchObject({ live: false });
    expect(inbox.items.find((i) => i.artifactId === "bad_port")).not.toHaveProperty("port");
    expect(inbox.items.find((i) => i.artifactId === "low_port")!.live).toBe(false);
    expect(inbox.items.find((i) => i.artifactId === "hash")!.projectHash).toBe("");
    expect(inbox.totals.actionable).toBe(0);
  });

  it("a counts-only answer keeps the number and no rows", () => {
    const inbox = normalizeInbox({ scope: "counts", generatedAt: "x", totals: { actionable: 4 }, items: [base()] })!;
    expect(inbox.countsOnly).toBe(true);
    expect(inbox.items).toEqual([]);
    expect(actionableCount(inbox)).toBe(4);
  });

  it("null for an unreadable payload", () => {
    expect(normalizeInbox(null)).toBeNull();
    expect(normalizeInbox({ items: "no" })).toBeNull();
  });
});

describe("inboxDestination — links built only from validated parts", () => {
  it("a verified peer opens its focus view, with the project check", () => {
    const d = inboxDestination(base({ sessionId: "s/1&x", artifactId: "a?b" }));
    expect(d).toEqual({
      kind: "peer",
      href: "http://localhost:29005/?session=s%2F1%26x&artifact=a%3Fb&view=focus&project=abcd1234",
    });
  });

  it("an unverified, hashless or malformed-hash peer gets no link", () => {
    expect(inboxDestination(base({ verified: false }))).toEqual({ kind: "unverified" });
    expect(inboxDestination(base({ projectHash: "" }))).toEqual({ kind: "unverified" });
    expect(inboxDestination(base({ projectHash: "ABCD-123" }))).toEqual({ kind: "unverified" });
    // The wire field defaults to unverified.
    const { verified: _v, ...legacy } = base();
    expect(normalizeInbox({ items: [legacy], totals: {} })!.items[0]!.verified).toBe(false);
  });

  it("this project opens in place; an offline one goes nowhere", () => {
    expect(inboxDestination(base({ isSelf: true }))).toEqual({ kind: "here", href: "?session=s1&artifact=a1" });
    expect(inboxDestination(base({ live: false, port: undefined }))).toEqual({ kind: "offline" });
  });

  it("never builds a link from a title or label", () => {
    const d = inboxDestination(base({ title: "javascript:alert(1)", projectName: "http://evil.test" }));
    expect(d.kind === "peer" && d.href.startsWith("http://localhost:29005/?")).toBe(true);
  });
});

describe("grouping and THE amber number", () => {
  it("live blocking, then review, then offline; oldest first inside a tier", () => {
    const g = groupInbox(inboxOf([
      base({ artifactId: "review_old", tier: "review", createdAt: "2026-12-01T00:00:00.000Z" }),
      base({ artifactId: "block_new", createdAt: "2026-12-10T00:00:00.000Z" }),
      base({ artifactId: "block_old", createdAt: "2026-12-09T00:00:00.000Z" }),
      base({ artifactId: "offline", live: false, port: undefined }),
    ]));
    expect(g.blocking.map((i) => i.artifactId)).toEqual(["block_old", "block_new"]);
    expect(g.review.map((i) => i.artifactId)).toEqual(["review_old"]);
    expect(g.offline.map((i) => i.artifactId)).toEqual(["offline"]);
  });

  it("counts live, non-demo items; drops this tab's answered ones at once", () => {
    const inbox = inboxOf([
      base({ artifactId: "peer" }),
      base({ artifactId: "here", isSelf: true, projectRoot: "/src/auth" }),
      base({ artifactId: "demo", demo: true }),
      base({ artifactId: "off", live: false, port: undefined }),
    ]);
    expect(actionableCount(inbox)).toBe(2);
    expect(actionableProjectCount(inbox)).toBe(2);
    const settled = new Set([settledKey("s1", "here")]);
    expect(actionableCount(inbox, settled)).toBe(1);
    expect(actionableProjectCount(inbox, settled)).toBe(1);
    // Same age and project: the id breaks the tie.
    expect(groupInbox(inbox, settled).blocking.map((i) => i.artifactId)).toEqual(["demo", "peer"]);
    // A PEER item with the same id as a settled local artifact stays.
    expect(actionableCount(inboxOf([base({ artifactId: "here" })]), settled)).toBe(1);
  });

  it("settled is scoped to (session, artifact): another worker's same short id stays", () => {
    const inbox = inboxOf([
      base({ artifactId: "plan_1", sessionId: "s_worker_a", isSelf: true }),
      base({ artifactId: "plan_1", sessionId: "s_worker_b", isSelf: true }),
    ]);
    const settled = new Set([settledKey("s_worker_a", "plan_1")]);
    expect(actionableCount(inbox, settled)).toBe(1);
    const rows = groupInbox(inbox, settled).blocking;
    expect(rows.map((i) => i.sessionId)).toEqual(["s_worker_b"]);
  });

  it("items past the server's cap still count", () => {
    expect(actionableCount(inboxOf([base()], 7))).toBe(7);
    // ...but the distinct-project count is unknowable from the rows.
    expect(actionableProjectCount(inboxOf([base()], 7))).toBeNull();
  });
});

describe("the destination's project check", () => {
  it("strips the deep link when the port now serves another project", () => {
    expect(checkProjectParam("?session=s1&artifact=a1&view=focus&project=abcd1234", "ffff0000")).toEqual({
      mismatch: true,
      search: "",
    });
  });

  it("keeps the deep link (minus the check param) when it matches", () => {
    expect(checkProjectParam("?session=s1&artifact=a1&view=focus&project=abcd1234", "abcd1234")).toEqual({
      mismatch: false,
      search: "?session=s1&artifact=a1&view=focus",
    });
  });

  it("fails closed when the page can't name its own project", () => {
    expect(checkProjectParam("?session=s1&artifact=a1&view=focus&project=abcd1234", null)).toEqual({
      mismatch: true,
      search: "",
    });
  });

  it("does nothing without the param", () => {
    expect(checkProjectParam("?session=s1", "abcd1234")).toBeNull();
  });
});

describe("small helpers", () => {
  it("inboxAge", () => {
    const now = Date.parse("2026-12-10T12:00:00.000Z");
    expect(inboxAge("2026-12-10T11:59:40.000Z", now)).toBe("now");
    expect(inboxAge("2026-12-10T11:18:00.000Z", now)).toBe("42m");
    expect(inboxAge("2026-12-10T09:00:00.000Z", now)).toBe("3h");
    expect(inboxAge("2026-12-08T12:00:00.000Z", now)).toBe("2d");
    expect(inboxAge("garbage", now)).toBe("");
  });
});
