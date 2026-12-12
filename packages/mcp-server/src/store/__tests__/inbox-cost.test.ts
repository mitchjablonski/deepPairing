// #848 (Sol/Astra) — what one inbox poll costs with many projects. Prints the
// numbers (cold walk, re-walk after the cache expires, cached read) and pins
// the one property the poll design relies on: a read inside the TTL does no
// disk walk at all.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildContextBank, getContextBank, clearContextBankCache } from "../context-bank.js";
import { upsertProject, setProjectRegistryPathForTests } from "../project-registry.js";
import { buildInbox, INBOX_BANK_TTL_MS } from "../inbox.js";

const PROJECTS = 30;
const SESSIONS = 50;
let tmp: string;

// The suite setup points the registry at a per-test path, so seed per test.
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dp-inbox-cost-"));
  setProjectRegistryPathForTests(path.join(tmp, "home", "projects.json"));
  clearContextBankCache();
  const now = new Date().toISOString();
  for (let p = 0; p < PROJECTS; p++) {
    const root = path.join(tmp, `project-${p}`);
    for (let s = 0; s < SESSIONS; s++) {
      const dir = path.join(root, ".deeppairing", "sessions", `s_${s}`);
      fs.mkdirSync(dir, { recursive: true });
      const artifacts = Array.from({ length: 6 }, (_, a) => ({
        id: `a_${p}_${s}_${a}`, type: a === 0 ? "plan" : "research", version: 1,
        status: a < 2 ? "draft" : "approved", title: `Artifact ${a}`, content: {}, createdAt: now,
      }));
      fs.writeFileSync(path.join(dir, "artifacts.json"), JSON.stringify(artifacts));
      fs.writeFileSync(path.join(dir, "comments.json"), "[]");
    }
    upsertProject(root);
  }
});

afterEach(() => {
  setProjectRegistryPathForTests(null);
  clearContextBankCache();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const ms = (f: () => void): number => {
  const t = performance.now();
  f();
  return performance.now() - t;
};

describe(`inbox cost: ${PROJECTS} projects × ${SESSIONS} sessions`, () => {
  it("measures a cold walk, a re-walk and a cached read", () => {
    const self = { projectRoot: path.join(tmp, "project-0"), projectHash: "", port: 29000, version: "0", sessions: [] };
    const win = { base: 29000, span: 128 };
    const cold = ms(() => buildContextBank());
    const rewalk = ms(() => buildContextBank());
    clearContextBankCache();
    const t0 = Date.now();
    getContextBank({ now: new Date(t0), ttlMs: INBOX_BANK_TTL_MS }); // fills the cache
    let bank = getContextBank({ now: new Date(t0), ttlMs: INBOX_BANK_TTL_MS });
    const cached = ms(() => {
      bank = getContextBank({ now: new Date(t0 + INBOX_BANK_TTL_MS - 1_000), ttlMs: INBOX_BANK_TTL_MS });
    });
    let items = 0;
    const join = ms(() => {
      items = buildInbox({ bank, peers: [], self, portWindow: win }).totals.items;
    });
    // eslint-disable-next-line no-console
    console.log(`[inbox-cost] cold walk ${cold.toFixed(0)}ms · re-walk ${rewalk.toFixed(0)}ms · cached read ${cached.toFixed(2)}ms · join ${join.toFixed(1)}ms · ${items} items`);
    expect(items).toBe(PROJECTS * SESSIONS * 2);
    // Inside the TTL the poll does no disk walk.
    expect(cached).toBeLessThan(5);
  });
});
