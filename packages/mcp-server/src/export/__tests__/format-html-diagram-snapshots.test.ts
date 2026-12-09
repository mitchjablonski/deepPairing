/**
 * #836 — the HTML export inlines the companion's diagram snapshots (sanitized)
 * above the diagram's source, and falls back to the honest source note,
 * byte-for-byte, whenever there is no usable snapshot.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Artifact } from "@deeppairing/shared";
import { DIAGRAM_SNAPSHOT_MAX_SVG_CHARS, diagramSnapshotKey } from "@deeppairing/shared";
import { formatSessionHtml, type HtmlSessionState } from "../format-html.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const FLOWCHART_SVG = fs.readFileSync(path.join(here, "fixtures", "mermaid-flowchart.svg"), "utf8");

const OPTS = {
  version: "0.1.83",
  generatedAt: "2026-12-08T12:00:00.000Z",
  projectName: "checkout",
  projectRoot: "/home/tester/checkout",
};

const SOURCE = 'flowchart TD\n  A[Client] -->|refresh| B{Auth ok?}\n  B -->|yes| C[(Token store)]\n  B -->|no| D["Reject & log"]';
const diagram = { id: "v1", kind: "diagram", title: "Token refresh", caption: "How the refresh races.", source: SOURCE };
const KEY = diagramSnapshotKey("a1", "v1", SOURCE);

function state(visuals: unknown[] = [diagram]): HtmlSessionState {
  return {
    sessionId: "session_checkout_ab12cd34",
    artifacts: [
      {
        id: "a1",
        type: "plan",
        title: "Refresh plan",
        content: { steps: [], visuals },
        sessionId: "session_checkout_ab12cd34",
        version: 1,
        parentId: null,
        status: "approved",
        agentReasoning: null,
        createdAt: "2026-12-08T09:00:00.000Z",
        updatedAt: "2026-12-08T09:00:00.000Z",
      } as unknown as Artifact,
    ],
    comments: [],
    decisions: [],
    planReviews: [],
  };
}

/** The diagram's visual block, up to the end of its source collapsible. */
function block(html: string): string {
  const start = html.indexOf('class="visual"');
  const end = html.indexOf("</details>", start);
  return html.slice(start, end + "</details>".length);
}

const HINT = "To include the drawn diagram, export from the companion with Share as page.";
/** No snapshots supplied at all (agent / CLI / GET): the note plus the hint. */
const NOTE_WITH_HINT = formatSessionHtml(state(), OPTS);
/** Snapshots supplied, none usable for this diagram: the plain note. */
const NOTE_ONLY = formatSessionHtml(state(), { ...OPTS, renderedDiagrams: {} });

/** Every snapshot <img> in the markup, with its decoded SVG document. */
function snapshots(html: string): Array<{ tag: string; svg: string }> {
  return [...html.matchAll(/<img class="visual-snapshot-img"[^>]*src="data:image\/svg\+xml;base64,([A-Za-z0-9+/=]+)">/g)].map((m) => ({
    tag: m[0],
    svg: Buffer.from(m[1]!, "base64").toString("utf8"),
  }));
}
const drawnText = (svg: string) => svg.replace(/<style>[\s\S]*?<\/style>/g, "").replace(/<[^>]+>/g, "");

describe("#836 — a companion snapshot is inlined above the source", () => {
  it("embeds the sanitized picture as an isolated <img> and keeps the labelled source collapsible", () => {
    const html = formatSessionHtml(state(), { ...OPTS, renderedDiagrams: { [KEY]: FLOWCHART_SVG } });
    const b = block(html);
    const [snap, ...rest] = snapshots(b);
    expect(rest).toHaveLength(0);
    expect(snap!.tag).toMatch(/^<img class="visual-snapshot-img" alt="Token refresh" width="330" height="399" src="data:image\/svg\+xml;base64,/);
    expect(snap!.svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg" id="dps1-dpexport1"')).toBe(true);
    // Labels are SVG text and survive.
    expect(drawnText(snap!.svg)).toContain("Auth ok?");
    // The picture comes first, then the same source collapsible (closed now).
    expect(b.indexOf("visual-snapshot")).toBeLessThan(b.indexOf("Diagram source (Mermaid)"));
    expect(b).toContain('<details class="visual-source"><summary>Diagram source (Mermaid)</summary>');
    expect(b).toContain("flowchart TD");
    expect(b).toContain("snapshot of how it was drawn");
    // No inline SVG reaches the page document: the picture is a data: image,
    // which the page CSP (img-src data:) allows and which fetches nothing.
    expect(b).not.toMatch(/<svg\b/i);
    expect(b).not.toMatch(/(?:src|href)\s*=\s*["']https?:/i);
    expect(b).not.toMatch(/<(?:script|iframe|link|object|embed|foreignObject)\b/i);
    expect(html).toContain(`content="default-src 'none'; style-src 'unsafe-inline'; img-src data:;`);
    expect(html).not.toMatch(/<script/i);
  });

  it("a hostile snapshot comes out inert in the page", () => {
    const hostile =
      '<svg id="m" onload="alert(1)"><script>alert(2)</script>' +
      "<style>@import url(https://evil.example/x.css);</style>" +
      '<foreignObject width="1" height="1"></foreignObject>' +
      '<a href="javascript:alert(3)"><text x="1" y="1">Client</text></a>' +
      '<use href="https://evil.example/s.svg#x"/><image href="https://evil.example/t.png"/></svg>';
    const html = formatSessionHtml(state(), { ...OPTS, renderedDiagrams: { [KEY]: hostile } });
    const b = block(html);
    const [snap] = snapshots(b);
    expect(snap).toBeDefined();
    for (const doc of [b, snap!.svg]) {
      expect(doc).not.toMatch(/<(?:script|foreignObject|a|use|image|style)\b/i);
      expect(doc).not.toMatch(/\son[a-z]+="/i);
      expect(doc).not.toMatch(/javascript:|https?:\/\/evil/i);
      expect(doc).not.toContain("@import");
    }
    expect(snap!.svg).toContain(">Client</text>");
  });

  it("a snapshot that can't be made safe without losing labels falls back to the note", () => {
    const htmlLabels = '<svg id="m"><foreignObject width="9" height="9"><div>Client</div></foreignObject></svg>';
    expect(formatSessionHtml(state(), { ...OPTS, renderedDiagrams: { [KEY]: htmlLabels } })).toBe(NOTE_ONLY);
  });

  it("an oversized snapshot falls back to the note, byte-identical", () => {
    const huge = FLOWCHART_SVG.replace("</svg>", `<desc>${"x".repeat(DIAGRAM_SNAPSHOT_MAX_SVG_CHARS)}</desc></svg>`);
    const html = formatSessionHtml(state(), { ...OPTS, renderedDiagrams: { [KEY]: huge } });
    expect(html).toBe(NOTE_ONLY);
    expect(block(html)).toContain("mermaid.live");
    expect(block(html)).toContain('<details class="visual-source" open>');
  });

  it("a snapshot under a key this page doesn't derive is ignored", () => {
    for (const key of [
      diagramSnapshotKey("a2", "v1", SOURCE), // another artifact
      diagramSnapshotKey("a1", "v2", SOURCE), // another visual
      diagramSnapshotKey("a1", "v1", SOURCE + "\n  D --> A"), // a stale revision of the source
      "a1::v1",
    ]) {
      expect(formatSessionHtml(state(), { ...OPTS, renderedDiagrams: { [key]: FLOWCHART_SVG } })).toBe(NOTE_ONLY);
    }
  });

  it("no snapshots supplied (the agent's export_session) keeps the note and adds the hint", () => {
    const b = block(NOTE_WITH_HINT);
    expect(b).toContain(HINT);
    expect(b).toContain("mermaid.live");
    expect(b).toContain('<details class="visual-source" open>');
    // The hint is the ONLY difference from the plain note.
    expect(NOTE_WITH_HINT.replace(` ${HINT}`, "")).toBe(NOTE_ONLY);
  });

  it("snapshots supplied but none usable gets the plain note, no hint", () => {
    expect(NOTE_ONLY).not.toContain(HINT);
    expect(formatSessionHtml(state(), { ...OPTS, renderedDiagrams: { [KEY]: 42 as unknown as string } })).toBe(NOTE_ONLY);
  });

  it("redaction wins: with code excluded, a snapshot is not inlined", () => {
    const redacted = formatSessionHtml(state(), { ...OPTS, includeCode: false });
    const withSnapshot = formatSessionHtml(state(), { ...OPTS, includeCode: false, renderedDiagrams: { [KEY]: FLOWCHART_SVG } });
    expect(withSnapshot).toBe(redacted);
    expect(redacted).not.toContain(HINT);
    expect(snapshots(withSnapshot)).toHaveLength(0);
  });

  it("two diagrams on one page are two separate image documents", () => {
    const second = { ...diagram, id: "v2", title: "Again" };
    const html = formatSessionHtml(state([diagram, second]), {
      ...OPTS,
      renderedDiagrams: { [KEY]: FLOWCHART_SVG, [diagramSnapshotKey("a1", "v2", SOURCE)]: FLOWCHART_SVG },
    });
    const snaps = snapshots(html);
    expect(snaps).toHaveLength(2);
    expect(snaps[0]!.svg).toContain('id="dps1-dpexport1"');
    expect(snaps[1]!.svg).toContain('id="dps2-dpexport1"');
    // Neither snapshot's stylesheet is in the page document.
    expect(html).not.toContain("dpexport1");
  });

  it("a snapshot that draws nothing after filtering falls back to the source note, open", () => {
    for (const svg of [
      '<svg id="m"></svg>',
      '<svg id="m"><defs><marker id="k"><path d="M0 0"/></marker></defs><title>t</title></svg>',
      '<svg id="m"><script>alert(1)</script><use href="https://e/x.svg#a"/><g></g></svg>',
    ]) {
      const html = formatSessionHtml(state(), { ...OPTS, renderedDiagrams: { [KEY]: svg } });
      expect(html).toBe(NOTE_ONLY);
      expect(block(html)).toContain('<details class="visual-source" open>');
    }
  });

  it("a repeated slot is sanitized once and charged against the page budget each time it shows", () => {
    // A decision whose options all carry the same visual: one key, many slots.
    const big = FLOWCHART_SVG.replace("</svg>", `<desc>${"d".repeat(480 * 1024)}</desc></svg>`);
    const options = Array.from({ length: 9 }, (_, i) => ({ id: `o${i}`, title: `Option ${i}`, visuals: [diagram] }));
    const st: HtmlSessionState = {
      ...state(),
      artifacts: [{ ...state().artifacts[0]!, id: "d1", type: "decision", title: "Pick", content: { question: "Which?", options } } as unknown as Artifact],
    };
    const html = formatSessionHtml(st, { ...OPTS, renderedDiagrams: { [diagramSnapshotKey("d1", "v1", SOURCE)]: big } });
    const snaps = snapshots(html);
    // Sanitized once: every copy carries the first namespace.
    expect(snaps.length).toBeGreaterThan(1);
    expect(new Set(snaps.map((x) => x.tag)).size).toBe(1);
    expect(snaps[0]!.svg).toContain('id="dps1-dpexport1"');
    expect(html).not.toContain("dps2-");
    // The output budget stops it short of all nine; the rest keep the source note.
    expect(snaps.length).toBeLessThan(9);
    expect(html.split("mermaid.live").length - 1).toBe(9 - snaps.length);
  });
});
