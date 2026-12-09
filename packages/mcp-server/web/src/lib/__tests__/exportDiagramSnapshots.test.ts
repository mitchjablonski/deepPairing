/**
 * #836 — the companion side of HTML-export diagram snapshots: which diagrams
 * are collected, how they are keyed, and that failures just drop out. Uses a
 * fake renderer (no Mermaid, no frame).
 */
import { describe, it, expect } from "vitest";
import type { Artifact } from "@deeppairing/shared";
import { DIAGRAM_SNAPSHOT_MAX_SVG_CHARS, diagramSnapshotKey } from "@deeppairing/shared";
import { collectExportDiagrams, renderExportSnapshots } from "../exportDiagramSnapshots";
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
