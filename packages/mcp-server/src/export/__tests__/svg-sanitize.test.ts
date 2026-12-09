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
      "#p-r .a{fill:red}#p-r .b{stroke:blue}#p-r .c{fill:url(#p-g)}",
    );
  });

  it("keeps only visual properties: animations, keyframes, custom properties and layout escapes are dropped", () => {
    const css =
      "@keyframes dash{to{stroke-dashoffset:0}}" +
      "#r .e{stroke-dasharray:9,5;animation:dash 50s linear infinite;animation-name:dash;transition:all 1s}" +
      "#r .f{--x:red;content:'hi';cursor:pointer;position:fixed;z-index:9;fill:var(--x)}";
    expect(sanitizeStylesheet(css, "r", "p-")).toBe("#p-r .e{stroke-dasharray:9,5}#p-r .f{fill:var(--x)}");
  });

  it("refuses a sheet with escapes, a closing tag, @import or an unclosed comment", () => {
    expect(sanitizeStylesheet("#r .a{fill:red}\\3c/style>", "r", "p-")).toBeNull();
    expect(sanitizeStylesheet("#r .a{fill:red}</style><script>", "r", "p-")).toBeNull();
    expect(sanitizeStylesheet("@import 'x';#r{fill:red}", "r", "p-")).toBeNull();
    expect(sanitizeStylesheet("#r{fill:red}/* open", "r", "p-")).toBeNull();
  });
});

describe("#836 sanitizeSnapshotSvg — allowlists are own-key lookups", () => {
  it("prototype names never match an element, attribute or entity", () => {
    const out = sanitizeSnapshotSvg(
      '<svg id="m"><constructor><rect width="1" height="1"/></constructor><valueOf/><toString/>' +
        '<rect width="2" height="2" constructor="x" __proto__="y" hasOwnProperty="z"/>' +
        "<text>&constructor;&__proto__;&toString;&amp;</text></svg>",
      OPTS,
    )!;
    expect(out).toBe('<svg id="dps1-m"><rect width="2" height="2"></rect><text>&amp;constructor;&amp;__proto__;&amp;toString;&amp;</text></svg>');
    expect(out).not.toMatch(/function|native code/);
  });
});

describe("#836 sanitizeSnapshotSvg — a snapshot must still draw something", () => {
  it("refuses an empty SVG, a defs-only SVG and one whose content was all filtered", () => {
    expect(sanitizeSnapshotSvg('<svg id="m"></svg>', OPTS)).toBeNull();
    expect(sanitizeSnapshotSvg('<svg id="m"><title>t</title><desc>d</desc><text>   </text></svg>', OPTS)).toBeNull();
    expect(sanitizeSnapshotSvg('<svg id="m"><defs><marker id="k"><path d="M0 0"/></marker></defs></svg>', OPTS)).toBeNull();
    expect(
      sanitizeSnapshotSvg(
        '<svg id="m"><script>alert(1)</script><iframe src="x"></iframe><use href="https://e/x.svg#a"/>' +
          '<image href="https://e/p.png"/><foreignObject width="1" height="1"></foreignObject><g><g></g></g></svg>',
        OPTS,
      ),
    ).toBeNull();
    // One visible label is enough.
    expect(sanitizeSnapshotSvg('<svg id="m"><text><tspan>Client</tspan></text></svg>', OPTS)).not.toBeNull();
  });

  it("standalone output carries the SVG namespace (for an <img> data: URL)", () => {
    const out = sanitizeSnapshotSvg('<svg id="m" xmlns="http://evil"><rect width="1" height="1"/></svg>', { ...OPTS, standalone: true })!;
    expect(out).toBe('<svg xmlns="http://www.w3.org/2000/svg" id="dps1-m"><rect width="1" height="1"></rect></svg>');
  });
});

// The adversarial review's bypasses against c21c1de2 (each confirmed in
// headless Chromium; the browser-level regressions are in
// e2e/export-diagram-snapshot.e2e.ts). Here: the sanitizer's own output.
describe("#836 review — sanitizer bypasses stay closed", () => {
  const S = (inner: string) => `<svg id="r" viewBox="0 0 100 100">${inner}<rect width="9" height="9"/></svg>`;
  const styleOf = (out: string | null) => /<style>([\s\S]*?)<\/style>/.exec(out ?? "")?.[1] ?? "";

  it("double-encoded entities in <style> are refused (the browser would decode them again)", () => {
    for (const css of [
      "#r{color:red&amp;#125;body *&amp;#123;visibility:hidden&amp;#125;",
      "#r{&amp;#92;70osition:fixed;inset:0}",
      "#r rect{fill:u&amp;#92;72l(http://e.x/a)}",
      "#r{color:red&amp;#125 #dps1-r&amp;#123 p&amp;#92osition:fixed;inset:0}",
      "#r{color:red}&amp;lt;/style&amp;gt;&amp;lt;img src=x onerror=alert(1)&amp;gt;",
    ]) {
      const out = sanitizeSnapshotSvg(S(`<style>${css}</style>`), OPTS);
      expect(out).not.toBeNull();
      expect(styleOf(out)).toBe("");
      expect(out).not.toMatch(/&amp;#|position|e\.x|onerror/);
    }
  });

  it("an unbalanced quote can't splice selectors into a global rule", () => {
    for (const css of [
      '#r [a="x]{color:red}#r .q"] , html, body *{background:red !important;color:lime}',
      '#r .q"] , body *{visibility:hidden}',
      "#r .a{font-family:'x}body{display:none}",
    ]) {
      const out = sanitizeSnapshotSvg(S(`<style>${css}</style>`), OPTS);
      expect(styleOf(out)).not.toMatch(/html|body|visibility|lime/);
    }
    // A ']' inside a quoted attribute value doesn't desync the bracket count.
    expect(sanitizeStylesheet('#r[x="]"] #a{fill:red}', "r", "p-")).toBe('#p-r[x="]"] #p-a{fill:red}');
    expect(sanitizeStylesheet('#r[x="]"] , body{fill:red}', "r", "p-")).toBe('#p-r[x="]"]{fill:red}');
  });

  it("CSS escapes and fetching functions in presentation attributes drop the attribute", () => {
    const out = sanitizeSnapshotSvg(
      S('<rect width="9" height="9" fill="\\75rl(http://e.x/f)" filter="u\\72 l(http://e.x/g)" mask="\\000075rl(http://e.x/m)" ' +
        'clip-path="u\\rl(http://e.x/c)" marker-end="u\\rl(http://e.x/k)" stroke="image-set(&quot;http://e.x/i&quot; 1x)"/>'),
      OPTS,
    )!;
    expect(out).not.toMatch(/\\|e\.x|image-set/);
    expect(out).toContain('<rect width="9" height="9"></rect>');
    const styled = sanitizeSnapshotSvg(S('<rect style="fill:u&amp;#92rl(http://e.x/s)" width="1"/>'), OPTS)!;
    expect(styled).not.toMatch(/style=|e\.x/);
  });
});
