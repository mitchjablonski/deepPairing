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

describe("#836 — a companion snapshot is inlined above the source", () => {
  it("inlines the sanitized picture and keeps the labelled source collapsible", () => {
    const html = formatSessionHtml(state(), { ...OPTS, renderedDiagrams: { [KEY]: FLOWCHART_SVG } });
    const b = block(html);
    expect(b).toContain('<div class="visual-snapshot" role="img" aria-label="Token refresh"><svg id="dps1-dpexport1"');
    // Labels are SVG text and survive.
    expect(b.replace(/<style>[\s\S]*?<\/style>/g, "").replace(/<[^>]+>/g, "")).toContain("Auth ok?");
    // The picture comes first, then the same source collapsible (closed now).
    expect(b.indexOf("visual-snapshot")).toBeLessThan(b.indexOf("Diagram source (Mermaid)"));
    expect(b).toContain('<details class="visual-source"><summary>Diagram source (Mermaid)</summary>');
    expect(b).toContain("flowchart TD");
    expect(b).toContain("snapshot of how it was drawn");
    // Still zero requests, still no script: the page's CSP is untouched.
    expect(b).not.toMatch(/(?:src|href)\s*=\s*["']https?:/i);
    expect(b).not.toMatch(/<(?:script|iframe|img|link|object|embed|foreignObject)\b/i);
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
    expect(b).toContain("visual-snapshot");
    expect(b).not.toMatch(/<(?:script|foreignObject|a|use|image|style)\b/i);
    expect(b).not.toMatch(/\son[a-z]+="/i);
    expect(b).not.toMatch(/javascript:|https?:\/\/evil/i);
    expect(b).not.toContain("@import");
    expect(b).toContain(">Client</text>");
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
    expect(withSnapshot).not.toContain("visual-snapshot\"");
  });

  it("two diagrams get distinct id namespaces", () => {
    const second = { ...diagram, id: "v2", title: "Again" };
    const html = formatSessionHtml(state([diagram, second]), {
      ...OPTS,
      renderedDiagrams: { [KEY]: FLOWCHART_SVG, [diagramSnapshotKey("a1", "v2", SOURCE)]: FLOWCHART_SVG },
    });
    expect(html).toContain('<svg id="dps1-dpexport1"');
    expect(html).toContain('<svg id="dps2-dpexport1"');
  });
});
