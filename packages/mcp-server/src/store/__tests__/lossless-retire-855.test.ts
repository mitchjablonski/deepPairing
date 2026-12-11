/**
 * #855 — retiring a stance removes ONLY the targeted row. Every other row in
 * preferences.json is written back exactly as it was read: the read-path
 * normalizer (which drops empty-description rows, migrates legacy strings and
 * strips unknown fields) must never run on the write path of a retire.
 *
 * Real temp dirs and a real FileStore; no mocks.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { FileStore } from "../file-store.js";
import { withGlobalStore, type GlobalStoreFixture } from "../../__tests__/global-store-fixture.js";

let fx: GlobalStoreFixture;
let prefsPath: string;

beforeEach(() => {
  fx = withGlobalStore("dp-lossless-retire-855-");
  prefsPath = path.join(fx.dir, ".deeppairing", "preferences.json");
});

afterEach(() => {
  fx.dispose();
});

const openStore = () => fx.track(new FileStore(fx.dir, "session_855"));

const writePrefs = (value: unknown) => {
  fs.mkdirSync(path.dirname(prefsPath), { recursive: true });
  const bytes = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  fs.writeFileSync(prefsPath, bytes);
  return bytes;
};

// A row written by a newer deepPairing: fields this version doesn't know.
const unrelated = {
  description: "Use Redis for the session cache",
  concept: "redis session cache",
  reason: "ops burden",
  rejectedAt: "2026-11-01T00:00:00.000Z",
  extra: { from: "a newer version", nested: [1, 2, 3] },
  futureFlag: true,
};
// Hidden by the read path (can never match), but it is still the user's data.
const emptyDescription = { description: "", concept: "orphan concept", extra: "keep me" };
const legacyString = "Inline the auth middleware";
const target = {
  description: "Serverless functions for the API",
  concept: "pay-per-request hosting",
  rejectedAt: "2026-11-02T00:00:00.000Z",
  extra: "this row is retired",
};

const seeded = () => ({
  autonomyLevel: "balanced",
  rejectedApproaches: [unrelated, emptyDescription, target, legacyString],
  approvedPatterns: ["argon2id"],
  someFutureTopLevelKey: { a: 1 },
});

describe("#855 lossless stance retire", () => {
  it("companion retire (by concept) removes only the target; other rows survive byte for byte", () => {
    const store = openStore();
    writePrefs(seeded());

    expect(store.overrideRejectedApproach({ concept: "pay-per-request hosting" })).toEqual({ retired: 1 });

    const expected = { ...seeded(), rejectedApproaches: [unrelated, emptyDescription, legacyString] };
    expect(fs.readFileSync(prefsPath, "utf8")).toBe(JSON.stringify(expected, null, 2));
    // The read path still normalizes: the empty row stays hidden, the legacy
    // string reads as an object, the target is gone.
    expect(store.getSessionMemory().rejectedApproaches.map((r) => r.description)).toEqual([
      unrelated.description,
      legacyString,
    ]);
  });

  it("companion retire (by description) and verdict compensation are lossless too", () => {
    const store = openStore();
    writePrefs(seeded());

    expect(store.overrideRejectedApproach({ description: legacyString })).toEqual({ retired: 1 });
    expect(fs.readFileSync(prefsPath, "utf8")).toBe(
      JSON.stringify({ ...seeded(), rejectedApproaches: [unrelated, emptyDescription, target] }, null, 2),
    );

    store.retractRejectedApproach(target.description);
    expect(fs.readFileSync(prefsPath, "utf8")).toBe(
      JSON.stringify({ ...seeded(), rejectedApproaches: [unrelated, emptyDescription] }, null, 2),
    );
  });

  it("an empty-description row is never matched by a retire", () => {
    const store = openStore();
    const bytes = writePrefs(seeded());

    expect(store.overrideRejectedApproach({ description: "" })).toEqual({ retired: 0 });
    store.retractRejectedApproach("");
    expect(fs.readFileSync(prefsPath, "utf8")).toBe(bytes);
  });

  it("a retire that matches nothing writes nothing", () => {
    const store = openStore();
    const bytes = writePrefs(seeded());

    expect(store.overrideRejectedApproach({ concept: "never recorded" })).toEqual({ retired: 0 });
    store.retractRejectedApproach("never recorded");
    expect(fs.readFileSync(prefsPath, "utf8")).toBe(bytes);
  });

  it("a corrupt preferences.json is never rewritten by a retire, and is backed up", () => {
    const store = openStore();
    const bytes = writePrefs(`{"rejectedApproaches": [${JSON.stringify(target)}, `);

    expect(store.overrideRejectedApproach({ concept: target.concept })).toEqual({ retired: 0 });
    store.retractRejectedApproach(target.description);

    expect(fs.readFileSync(prefsPath, "utf8")).toBe(bytes);
    expect(fs.readFileSync(`${prefsPath}.corrupt`, "utf8")).toBe(bytes);
  });

  it("a non-array rejectedApproaches is never rewritten by a retire", () => {
    const store = openStore();
    for (const shape of [{ [target.description]: target }, "not an array", 42, null]) {
      const bytes = writePrefs({ autonomyLevel: "balanced", rejectedApproaches: shape });
      expect(store.overrideRejectedApproach({ description: target.description })).toEqual({ retired: 0 });
      store.retractRejectedApproach(target.description);
      expect(fs.readFileSync(prefsPath, "utf8")).toBe(bytes);
    }
  });

  it("a non-object preferences.json is never rewritten by a retire", () => {
    const store = openStore();
    const bytes = writePrefs([target]);
    expect(store.overrideRejectedApproach({ description: target.description })).toEqual({ retired: 0 });
    expect(fs.readFileSync(prefsPath, "utf8")).toBe(bytes);
  });
});
