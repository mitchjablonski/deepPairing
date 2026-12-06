import { describe, expect, it } from "vitest";
import { inferPageTitle, INFERRED_TITLE_MAX_CHARS } from "../page-title.js";

describe("inferPageTitle (#819 sts-ex75)", () => {
  it("ignores quoted tag delimiters in title, heading, and inline attributes", () => {
    expect(inferPageTitle('<title data-note=">">Real title</title>')).toBe("Real title");
    expect(inferPageTitle("<h1 data-note='>'>Real heading</h1>")).toBe("Real heading");
    expect(inferPageTitle('<h1>A <span data-note=">">real</span> heading</h1>')).toBe("A real heading");
    expect(inferPageTitle('<div data-note="<title>Fake</title>"></div><h1>Real heading</h1>')).toBe("Real heading");
  });

  it("does not end a heading at closing-looking attribute, comment, or script text", () => {
    expect(inferPageTitle('<h1>Real <span data-note="</h1>">heading</span> text</h1>')).toBe("Real heading text");
    expect(inferPageTitle('<h1>Real <!-- </h1> -->heading</h1>')).toBe("Real heading");
    expect(inferPageTitle('<h1>Real<script>const s = "</h1>";</script> heading</h1>')).toBe("Real heading");
    expect(inferPageTitle('<p>1 < 2</p><h1>1 < 2 <em>today</em></h1>')).toBe("1 < 2 today");
    expect(inferPageTitle('<h1 data-note="unterminated >Real</h1>', "fallback.html")).toBe("fallback.html");
  });

  it("does not split an astral character at the inferred title cap", () => {
    const prefix = "A".repeat(INFERRED_TITLE_MAX_CHARS - 1);
    expect(inferPageTitle(`<title>${prefix}😀tail</title>`)).toBe(prefix);
    const fits = "A".repeat(INFERRED_TITLE_MAX_CHARS - 2) + "😀";
    expect(inferPageTitle(`<title>${fits}tail</title>`)).toBe(fits);
  });

  it("prefers <title> over <h1> and filename, decoding entities and collapsing whitespace", () => {
    const html = `<!doctype html><html><head>
      <TITLE>  Cache\n\t Architecture &mdash; Caf&eacute; &#8212; v2 </TITLE>
    </head><body><h1>Ignored Heading</h1></body></html>`;
    expect(inferPageTitle(html, "docs/ignored.html")).toBe("Cache Architecture — Café — v2");
  });

  it("falls back to first <h1> when <title> is missing or blank, stripping inline tags without double-decoding", () => {
    const html = `<html><head><title>   \n\t </title></head><body>
      <h1><span>Session</span> <code>&amp;lt;tag&amp;gt;</code><br>&amp;amp; Cache <svg><title>Icon</title></svg></h1>
      <h1>Second Heading</h1>
    </body></html>`;
    expect(inferPageTitle(html, "docs/fallback.html")).toBe("Session &lt;tag&gt; &amp; Cache");
  });

  it("ignores <title> and <h1> inside comments, script, style, template, textarea, xmp, svg, and plaintext", () => {
    const html = `
      <!-- <title>Commented</title> -->
      <!--> <!--->
      <script>const s = "<title>Script Title</title><h1>Script H1</h1>";</script>
      <style>/* <title>Style Title</title> */</style>
      <template><title>Template Title</title><h1>Template H1</h1></template>
      <textarea><title>Textarea Title</title></textarea>
      <xmp><h1>Xmp H1</h1></xmp>
      <svg><title>SVG Tooltip</title></svg>
      <h1>Real Heading</h1>
      <plaintext><title>After Plaintext</title>
    `;
    expect(inferPageTitle(html, "docs/page.html")).toBe("Real Heading");
  });

  it("recovers from unclosed <title> or <h1> instead of swallowing the rest of the page", () => {
    expect(inferPageTitle("<title>Broken<div><h1>Real Heading</h1></div>", "docs/p.html")).toBe("Real Heading");
    expect(inferPageTitle("<h1 class='x'>Broken<p>No close</p>", "docs/p.html")).toBe("p.html");
  });

  it("distinguishes </h10> from </h1>", () => {
    expect(inferPageTitle("<h1>Main </h10> Title</h1>")).toBe("Main Title");
  });

  it("falls back to POSIX or Windows filename basename when neither <title> nor <h1> yields text", () => {
    expect(inferPageTitle("<p>Body only</p>", "docs/review/cache-options.html")).toBe("cache-options.html");
    expect(inferPageTitle("<p>Body only</p>", "C:\\work\\tmp\\cache-options.html")).toBe("cache-options.html");
    expect(inferPageTitle("<p>Body only</p>", "")).toBeUndefined();
    expect(inferPageTitle("<p>Body only</p>", ".")).toBeUndefined();
    expect(inferPageTitle("<p>Body only</p>", "..")).toBeUndefined();
    expect(inferPageTitle("<p>Body only</p>")).toBeUndefined();
  });

  it("caps inferred titles at INFERRED_TITLE_MAX_CHARS and stays linear on many unclosed tags", () => {
    const longTitle = "A".repeat(INFERRED_TITLE_MAX_CHARS + 50);
    expect(inferPageTitle(`<title>${longTitle}</title>`)).toBe("A".repeat(INFERRED_TITLE_MAX_CHARS));

    const noisy = "<script>".repeat(5_000) + "<title>Fast Linear Result</title>";
    expect(inferPageTitle(noisy)).toBe("Fast Linear Result");
  });
});
