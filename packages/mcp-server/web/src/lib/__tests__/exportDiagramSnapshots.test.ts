/**
 * #836 — the companion side of HTML-export diagram snapshots: which diagrams
 * are collected, how they are keyed, and that failures just drop out. Uses a
 * fake renderer (no Mermaid, no frame).
 */
import { describe, it, expect } from "vitest";
import type { Artifact } from "@deeppairing/shared";
import { DIAGRAM_SNAPSHOT_MAX_BODY_BYTES, DIAGRAM_SNAPSHOT_MAX_KEY_CHARS, DIAGRAM_SNAPSHOT_MAX_SVG_CHARS, diagramSnapshotKey } from "@deeppairing/shared";
import { buildExportBody, collectExportDiagrams, renderExportSnapshots } from "../exportDiagramSnapshots";
import type { MermaidRenderer } from "../pageMermaid";

const art = (id: string, content: unknown) => ({ id, type: "plan", title: id, content }) as unknown as Artifact;

/** A fake renderer: records calls; `fail` sources reject, `hang` never settles
 *  until aborted. */
function fakeRenderer(behaviour: Record<string, "fail" | "hang" | string> = {}) {
  const calls: Array<{ id: string; source: string; theme: string }> = [];
  const render: MermaidRenderer = (id, source, theme, signal) => {
    calls.push({ id, source, theme });
    const b = behaviour[source];
    if (b === "fail") return Promise.reject(new Error("parse error"));
    if (b === "hang") {
      return new Promise((_res, rej) => signal?.addEventListener("abort", () => rej(new Error("aborted"))));
    }
    return Promise.resolve(b ?? `<svg id="${id}"><text>${source.length}</text></svg>`);
  };
  return { render, calls };
}

describe("collectExportDiagrams", () => {
  it("collects diagram visuals from content and decision options, keyed by artifact + visual + source", () => {
    const got = collectExportDiagrams([
      art("a1", { visuals: [
        { id: "v1", kind: "diagram", source: " flowchart TD\n A-->B " },
        { id: "f1", kind: "file_map", files: [] },
        { id: "v2", kind: "diagram", source: "" },
        { kind: "diagram", source: "graph TD; X" },
      ] }),
      art("d1", { options: [{ id: "o1", visuals: [{ id: "ov", kind: "diagram", source: "graph LR; A-->B" }] }, null] }),
      art("e1", null),
    ]);
    expect(got).toEqual([
      { key: diagramSnapshotKey("a1", "v1", "flowchart TD\n A-->B"), source: "flowchart TD\n A-->B" },
      { key: diagramSnapshotKey("d1", "ov", "graph LR; A-->B"), source: "graph LR; A-->B" },
    ]);
  });
});

describe("renderExportSnapshots", () => {
  it("renders each diagram in the light theme with unique frame ids", async () => {
    const { render, calls } = fakeRenderer();
    const out = await renderExportSnapshots([{ key: "k1", source: "graph A" }, { key: "k2", source: "graph BB" }], { renderer: render });
    expect(Object.keys(out)).toEqual(["k1", "k2"]);
    expect(calls.map((c) => c.theme)).toEqual(["light", "light"]);
    expect(new Set(calls.map((c) => c.id)).size).toBe(2);
    for (const c of calls) expect(c.id).toMatch(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/);
  });

  it("tries the repaired source after a failure, and leaves out what still fails", async () => {
    const { render } = fakeRenderer({ bad: "fail", worse: "fail", "bad-fixed": "<svg id=\"x\"></svg>" });
    const out = await renderExportSnapshots(
      [{ key: "k1", source: "bad" }, { key: "k2", source: "worse" }],
      { renderer: render, repair: (s) => (s === "bad" ? "bad-fixed" : s) },
    );
    expect(out).toEqual({ k1: "<svg id=\"x\"></svg>" });
  });

  it("drops an oversized SVG and a diagram that times out", async () => {
    const { render } = fakeRenderer({ big: `<svg>${"x".repeat(DIAGRAM_SNAPSHOT_MAX_SVG_CHARS)}</svg>`, slow: "hang" });
    const out = await renderExportSnapshots(
      [{ key: "k1", source: "big" }, { key: "k2", source: "slow" }, { key: "k3", source: "ok" }],
      { renderer: render, timeoutMs: 20, totalTimeoutMs: 2000 },
    );
    expect(Object.keys(out)).toEqual(["k3"]);
  });
});

describe("collectExportDiagrams — one session's page", () => {
  it("with a session id, skips other sessions' artifacts (the All view)", () => {
    const mine = { ...art("a1", { visuals: [{ id: "v1", kind: "diagram", source: "graph A" }] }), sessionId: "sA" } as Artifact;
    const theirs = { ...art("b1", { visuals: [{ id: "v1", kind: "diagram", source: "graph B" }] }), sessionId: "sB" } as Artifact;
    expect(collectExportDiagrams([mine, theirs], "sA").map((d) => d.source)).toEqual(["graph A"]);
    expect(collectExportDiagrams([mine, theirs]).map((d) => d.source)).toEqual(["graph A", "graph B"]);
  });
});

describe("buildExportBody — the wire budget is UTF-8 bytes of the real JSON body", () => {
  const CAP = DIAGRAM_SNAPSHOT_MAX_BODY_BYTES;
  const svgOf = (unit: string, chars: number) => `<svg id="x"><text>${unit.repeat(Math.floor(chars / unit.length))}</text></svg>`;

  it("multilingual snapshots that fit by characters but not by bytes are trimmed largest-first to fit", () => {
    // CJK: 3 bytes per char. Emoji: 4 bytes per (2-unit) pair. Each is well
    // under the per-SVG CHARACTER cap; together they are far over the BYTE cap.
    const snaps = {
      cjk1: svgOf("图", 500_000), // ~1.5 MB
      cjk2: svgOf("表", 490_000), // ~1.47 MB
      cjk3: svgOf("의", 400_000), // ~1.2 MB (Hangul, also 3 bytes)
      emoji: svgOf("🙂", 500_000), // 250k emoji ≈ 1.0 MB
      quotes: svgOf('"', 450_000), // JSON-escaped: 2 bytes per char ≈ 0.9 MB
      small: svgOf("a", 1_000),
    };
    const chars = Object.values(snaps).reduce((n, s) => n + s.length, 0);
    expect(chars).toBeLessThan(3 * 1024 * 1024); // the character caps would have accepted all of it
    const { body, kept } = buildExportBody(true, snaps);
    expect(new TextEncoder().encode(body).length).toBeLessThanOrEqual(CAP);
    const sent = JSON.parse(body).renderedDiagrams as Record<string, string>;
    expect(kept).toBe(Object.keys(sent).length);
    // The largest (cjk1) went first, and only it: the rest fit.
    expect(Object.keys(sent).sort()).toEqual(["cjk2", "cjk3", "emoji", "quotes", "small"]);
    expect(sent.small).toBe(snaps.small);
  });

  it("right at the boundary: one byte over drops the snapshot, at the cap keeps it", () => {
    const envelope = JSON.stringify({ includeCode: true, renderedDiagrams: { k: "" } });
    const room = CAP - new TextEncoder().encode(envelope).length;
    // Fill exactly with 4-byte emoji plus ASCII padding.
    const fill = "🙂".repeat(Math.floor(room / 4)) + "a".repeat(room % 4);
    const exact = buildExportBody(true, { k: fill });
    expect(new TextEncoder().encode(exact.body).length).toBe(CAP);
    expect(exact.kept).toBe(1);
    const over = buildExportBody(true, { k: fill + "a" });
    expect(over.kept).toBe(0);
    expect(JSON.parse(over.body)).toEqual({ includeCode: true, renderedDiagrams: {} });
  });

  it("nothing to send is a source-only body", () => {
    expect(buildExportBody(false, {})).toEqual({ body: '{"includeCode":false,"renderedDiagrams":{}}', kept: 0 });
  });
});

describe("collectExportDiagrams — keys the route can't accept", () => {
  it("skips a diagram whose (valid, long) visual id makes the key overlong, keeps the rest", () => {
    const longId = "v".repeat(DIAGRAM_SNAPSHOT_MAX_KEY_CHARS);
    const got = collectExportDiagrams([art("a1", { visuals: [
      { id: longId, kind: "diagram", source: "graph LONG" },
      { id: "v2", kind: "diagram", source: "graph OK" },
    ] })]);
    expect(got.map((d) => d.source)).toEqual(["graph OK"]);
    for (const d of got) expect(d.key.length).toBeLessThanOrEqual(DIAGRAM_SNAPSHOT_MAX_KEY_CHARS);
  });
});
