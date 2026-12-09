/**
 * #836 — the strict SVG allowlist sanitizer for companion-rendered diagram
 * snapshots. The fixtures under ./fixtures are REAL mermaid@11 output, rendered
 * headless with the companion renderer frame's config (`securityLevel:
 * "strict"`, `htmlLabels: false`), so the label assertions test what the
 * companion actually sends.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sanitizeSnapshotSvg, sanitizeStylesheet } from "../svg-sanitize.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = (name: string) => fs.readFileSync(path.join(here, "fixtures", name), "utf8");
const OPTS = { idPrefix: "dps1-" };

/** The drawn text: every text node outside the stylesheet, concatenated
 *  (mermaid splits a label into one <tspan> per word). */
function labels(svg: string): string {
  return svg.replace(/<style>[\s\S]*?<\/style>/g, "").replace(/<[^>]+>/g, "");
}

/** No live element, handler, script URL or off-document reference survives. */
function expectInert(out: string): void {
  expect(out).not.toMatch(/<(?:script|foreignObject|iframe|object|embed|a|animate|set|img|link|meta|image)\b/i);
  expect(out).not.toMatch(/\son[a-z]+\s*="/i);
  expect(out).not.toMatch(/javascript:|vbscript:/i);
  expect(out).not.toMatch(/@import/i);
  expect(out).not.toMatch(/url\(\s*['"]?(?!#)/i);
  expect(out).not.toMatch(/href="(?!#)/i);
  expect(out).not.toMatch(/https?:/i);
}

describe("#836 sanitizeSnapshotSvg — real mermaid output keeps its picture", () => {
  for (const [name, expected] of [
    ["mermaid-flowchart.svg", ["Client", "refresh", "Auth ok?", "Token store", "Reject &amp; log", "yes", "no"]],
    ["mermaid-sequence.svg", ["Client", "Server", "POST /refresh", "200 new token"]],
    ["mermaid-classd.svg", ["Store", "FileStore", "+read()", "string"]],
  ] as const) {
    it(`${name}: every label survives as SVG text`, () => {
      const out = sanitizeSnapshotSvg(fixture(name), OPTS);
      expect(out).not.toBeNull();
      const text = labels(out!);
      for (const label of expected) expect(text).toContain(label);
      expectInert(out!);
    });
  }

  it("keeps the theme CSS, scoped and re-namespaced to the snapshot", () => {
    const out = sanitizeSnapshotSvg(fixture("mermaid-flowchart.svg"), OPTS)!;
    expect(out.startsWith('<svg id="dps1-dpexport1"')).toBe(true);
    expect(out).toContain("<style>#dps1-dpexport1{");
    expect(out).toContain("#dps1-dpexport1 .node rect");
    expect(out).toContain("fill:#ECECFF");
    // Marker references follow the renamed ids.
    expect(out).toMatch(/marker-end="url\(#dps1-dpexport1_flowchart-v2-pointEnd\)"/);
    expect(out).toContain('id="dps1-dpexport1_flowchart-v2-pointEnd"');
    expect(out).toContain('viewBox="0 0 329.75');
    expect(labels(out)).toContain("Auth ok?");
  });

  it("is idempotent on its own output (sanitizing twice changes nothing but the prefix)", () => {
    const once = sanitizeSnapshotSvg(fixture("mermaid-sequence.svg"), { idPrefix: "a-" })!;
    const twice = sanitizeSnapshotSvg(once, { idPrefix: "b-" })!;
    expect(twice.replace(/b-a-/g, "a-")).toBe(once);
  });
});

describe("#836 sanitizeSnapshotSvg — a hostile snapshot comes out inert", () => {
  const hostile =
    '<svg id="m" xmlns="http://www.w3.org/2000/svg" onload="alert(1)" viewBox="0 0 10 10">' +
    "<script>alert(2)</script>" +
    "<SCRIPT>alert(3)</SCRIPT>" +
    "<style>@import url(https://evil.example/x.css); #m .n{fill:red;background:url(https://evil.example/p.png)} body{display:none}</style>" +
    '<foreignObject width="10" height="10"><div xmlns="http://www.w3.org/1999/xhtml"><script>alert(4)</script></div></foreignObject>' +
    '<a href="javascript:alert(5)"><rect class="n" width="5" height="5" onclick="alert(6)"/></a>' +
    '<a xlink:href="https://evil.example"><text x="1" y="1">kept label</text></a>' +
    '<use href="https://evil.example/sprite.svg#x"/>' +
    '<use xlink:href="data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=#x"/>' +
    '<image href="https://evil.example/track.png" width="1" height="1"/>' +
    '<image href="javascript:alert(7)"/>' +
    '<iframe src="javascript:alert(8)"></iframe><object data="x"></object><embed src="x"/>' +
    '<set attributeName="href" to="javascript:alert(9)"/>' +
    '<animate attributeName="href" values="javascript:alert(10)"/>' +
    '<rect style="fill:url(https://evil.example/f);behavior:url(x.htc)" width="1" height="1"/>' +
    '<rect fill="url(https://evil.example/g)" width="2" height="2"/>' +
    '<path d="M0 0" style="background-image:image-set(&quot;https://evil.example/i.png&quot; 1x)"/>' +
    '<text x="2" y="2" onmouseover="alert(11)">&lt;script&gt;alert(12)&lt;/script&gt;</text>' +
    "</svg>";

  it("strips script, foreignObject, handlers, external hrefs, @import and links", () => {
    // The foreignObject here carries text inside its <script>; that alone
    // would refuse the snapshot (labels-lost rule), so test the strip on a
    // variant without it and the refusal separately below.
    const input = hostile.replace(/<foreignObject[\s\S]*?<\/foreignObject>/, '<foreignObject width="1" height="1"></foreignObject>');
    const out = sanitizeSnapshotSvg(input, OPTS);
    expect(out).not.toBeNull();
    expectInert(out!);
    expect(out).not.toMatch(/alert\((?:[1-9]|1[01])\)/);
    // Content that is safe survives: the unwrapped link's label, the escaped text.
    expect(out).toContain("kept label");
    expect(out).toContain("&lt;script&gt;alert(12)&lt;/script&gt;");
    // A stylesheet that tries @import is refused whole.
    expect(out).not.toContain("<style");
    expect(out).not.toContain("display:none");
  });

  it("keeps a stylesheet's scoped rules but drops its external urls and unscoped rules", () => {
    const out = sanitizeSnapshotSvg(
      '<svg id="m"><style>#m .n{fill:red;background:url(https://evil.example/p.png)} body{display:none}</style>' +
        '<rect class="n" width="1" height="1"/></svg>',
      OPTS,
    )!;
    expect(out).toContain("<style>#dps1-m .n{fill:red}</style>");
    expect(out).not.toContain("body{");
    expect(out).not.toContain("display:none");
    expectInert(out);
  });

  it("refuses a snapshot whose foreignObject carries text (labels would vanish), including a script inside one", () => {
    expect(sanitizeSnapshotSvg(hostile, OPTS)).toBeNull();
    const htmlLabels =
      '<svg id="m"><g class="label"><foreignObject width="40" height="20"><div>Client</div></foreignObject></g></svg>';
    expect(sanitizeSnapshotSvg(htmlLabels, OPTS)).toBeNull();
  });

  it("drops a <use> or <image> whose href leaves the document, keeps internal / raster-data ones", () => {
    const out = sanitizeSnapshotSvg(
      '<svg id="m"><defs><symbol id="s"><rect width="1" height="1"/></symbol></defs>' +
        '<use href="#s"/><use xlink:href="//evil.example/a.svg#s"/>' +
        '<image href="data:image/png;base64,iVBORw0KGgo=" width="1" height="1"/>' +
        '<image href="data:image/svg+xml,&lt;svg onload=alert(1)&gt;" width="1" height="1"/></svg>',
      OPTS,
    )!;
    expect(out).toContain('<use href="#dps1-s"></use>');
    expect(out.match(/<use/g)).toHaveLength(1);
    expect(out).toContain('href="data:image/png;base64,iVBORw0KGgo="');
    expect(out.match(/<image/g)).toHaveLength(1);
    expect(out).not.toContain("svg+xml");
  });

  it("attribute values cannot break out of their quotes; text cannot open a tag", () => {
    const out = sanitizeSnapshotSvg(
      `<svg id="m"><rect class='x" onload="alert(1)' width="1"/><text>a</text><script x="</script><img src=x onerror=alert(2)>"></script></svg>`,
      OPTS,
    )!;
    expect(out).toContain('class="x&quot; onload=&quot;alert(1)"');
    expect(out).not.toMatch(/<img/i);
    // The handler text survives only as an escaped attribute VALUE, never as
    // an attribute of its own.
    expect(out).not.toMatch(/\son\w+="/);
  });

  it("refuses input that is not an SVG, is empty, or is over the cap", () => {
    expect(sanitizeSnapshotSvg("<div>hi</div>", OPTS)).toBeNull();
    expect(sanitizeSnapshotSvg("", OPTS)).toBeNull();
    expect(sanitizeSnapshotSvg(42, OPTS)).toBeNull();
    expect(sanitizeSnapshotSvg('<svg id="m"></svg>', { ...OPTS, maxInputChars: 5 })).toBeNull();
    // Unbounded nesting is refused rather than recursed.
    expect(sanitizeSnapshotSvg(`<svg id="m">${"<g>".repeat(5000)}</svg>`, OPTS)).toBeNull();
  });
});

describe("#836 sanitizeStylesheet", () => {
  it("drops unscoped rules, sibling combinators, @media and non-fragment urls", () => {
    const css =
      "#r .a{fill:red}#r~p{color:red}#r+div{color:red}:root{--x:1}html,#r .b{stroke:blue}" +
      "@media print{#r .a{fill:blue}}#r .c{fill:url(#g);stroke:url(http://e/x)}#r .d{position:fixed;top:0}" +
      "@keyframes dash{to{stroke-dashoffset:0}}";
    expect(sanitizeStylesheet(css, "r", "p-")).toBe(
      "#p-r .a{fill:red}#p-r .b{stroke:blue}#p-r .c{fill:url(#p-g)}#p-r .d{top:0}@keyframes dash{to{stroke-dashoffset:0}}",
    );
  });

  it("refuses a sheet with escapes, a closing tag, @import or an unclosed comment", () => {
    expect(sanitizeStylesheet("#r .a{fill:red}\\3c/style>", "r", "p-")).toBeNull();
    expect(sanitizeStylesheet("#r .a{fill:red}</style><script>", "r", "p-")).toBeNull();
    expect(sanitizeStylesheet("@import 'x';#r{fill:red}", "r", "p-")).toBeNull();
    expect(sanitizeStylesheet("#r{fill:red}/* open", "r", "p-")).toBeNull();
  });
});
