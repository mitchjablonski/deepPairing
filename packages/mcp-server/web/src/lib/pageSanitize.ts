/**
 * #680 slice 2 — the BEFORE-RUN sanitiser for a `page` artifact.
 *
 * Before the human clicks Run, the page frame runs with `allow-scripts` so our
 * annotator can work, but the agent's own code must stay inert. So the parent
 * parses the agent HTML with `DOMParser` (which never executes anything),
 * removes every way markup can run script or leave the document, and
 * serialises what is left:
 *  - `<script>` (HTML and SVG), and `<noscript>`/`<template>` (their content
 *    parses differently once scripting is on — a classic mutation-XSS vector);
 *  - `<iframe>`, `<frame>`, `<frameset>`, `<object>`, `<embed>`, `<applet>`,
 *    `<portal>`, `<base>`, `<link>`, and `<meta http-equiv="refresh">`;
 *  - every `on*` attribute;
 *  - `javascript:`, `vbscript:`, `data:text/html` and `data:application/xhtml+xml`
 *    URLs in href / src / action / formaction / xlink:href (and the few other
 *    URL-bearing attributes);
 *  - SVG `<animate>`/`<set>` that would rewrite an href.
 *
 * This is NOT the only layer: the before-Run frame also carries a CSP whose
 * `script-src` is a per-render nonce held only by the annotator's script tag,
 * so anything that survives this pass still cannot execute. And the frame is
 * always an opaque-origin sandbox (never `allow-same-origin`) with no network.
 */
import { PAGE_SANITIZE_DROP_TAGS } from "@deeppairing/shared";

/** Matched by `localName`, lowercased, over every element in every namespace
 *  (HTML, SVG, MathML), so an SVG `<script>` or an odd-case tag can't slip past
 *  a namespace- or case-sensitive selector. */
const DROP_TAGS: ReadonlySet<string> = new Set(PAGE_SANITIZE_DROP_TAGS);

/** True for a URL that would run script or load an HTML document. Control
 *  characters and whitespace are ignored the way browsers ignore them. */
export function isDangerousUrl(value: string): boolean {
  const v = value.replace(/[\x00-\x20\x7f-\x9f]/g, "").toLowerCase();
  return (
    v.startsWith("javascript:") ||
    v.startsWith("vbscript:") ||
    v.startsWith("data:text/html") ||
    v.startsWith("data:application/xhtml")
  );
}

function scrubAttributes(el: Element): boolean {
  let removed = false;
  for (const attr of Array.from(el.attributes)) {
    const name = attr.name.toLowerCase();
    if (name.startsWith("on")) {
      el.removeAttribute(attr.name);
      removed = true;
      continue;
    }
    // A script URL is removed from ANY attribute (href, src, action,
    // formaction, xlink:href, …), not only the usual URL-bearing ones: SVG
    // animation values (`to`, `values`) can write one into an href.
    if (name === "srcdoc" || isDangerousUrl(attr.value)) {
      el.removeAttribute(attr.name);
      removed = true;
    }
  }
  return removed;
}

/** The page's own `<html>`/`<body>` presentation attributes that survive onto
 *  OUR wrapper elements, so class-scoped stylesheets and right-to-left
 *  direction render the same before Run as after. Names are a fixed allowlist;
 *  values are escaped by the wrapper. */
const SAFE_ROOT_ATTRS = ["class", "dir", "lang", "style"] as const;

/** A `style` value with no way to load or run anything. */
export function isSafeInlineStyle(value: string): boolean {
  return !/url\s*\(|expression\s*\(|@import|javascript:|behavior\s*:|-moz-binding|\\/i.test(value);
}

function safeRootAttrs(el: Element | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!el) return out;
  for (const name of SAFE_ROOT_ATTRS) {
    const v = el.getAttribute(name);
    if (v == null || v === "") continue;
    if (name === "dir" && !/^(ltr|rtl|auto)$/i.test(v.trim())) continue;
    if (name === "style" && !isSafeInlineStyle(v)) continue;
    out[name] = v;
  }
  return out;
}

export interface SanitizedPage {
  /** The cleaned head + body markup. */
  html: string;
  /** Safe attributes from the page's `<html>` element. */
  htmlAttrs: Record<string, string>;
  /** Safe attributes from the page's `<body>` element. */
  bodyAttrs: Record<string, string>;
}

/** Every element under the document root, depth first, in any namespace. */
function allElements(doc: Document): Element[] {
  const out: Element[] = [];
  const stack: Element[] = doc.documentElement ? [doc.documentElement] : [];
  while (stack.length) {
    const el = stack.pop()!;
    out.push(el);
    const kids = el.childNodes;
    for (let i = kids.length - 1; i >= 0; i--) {
      const k = kids[i]!;
      if (k.nodeType === 1) stack.push(k as Element);
    }
  }
  return out;
}

/** Remove everything unsafe from a parsed document. True if anything was. */
function strip(doc: Document): boolean {
  let removed = false;
  const drop = (el: Element) => { el.remove(); removed = true; };
  // Walk the WHOLE parsed document (head and body, every namespace: HTML, SVG,
  // MathML) by plain child traversal and drop by lowercased localName. Plain
  // traversal does not depend on how a DOM implementation answers namespace-
  // or case-sensitive queries (a selector or getElementsByTagNameNS lookup can
  // miss elements in one namespace or the other). Two query passes follow as
  // belt and braces for the tag that matters most.
  for (const el of allElements(doc)) {
    if (DROP_TAGS.has(el.localName.toLowerCase())) drop(el);
  }
  for (const el of Array.from(doc.querySelectorAll("script"))) drop(el);
  for (const el of Array.from(doc.getElementsByTagNameNS("*", "script"))) drop(el);
  // Nothing a <link> points to can load in the frame, and the CSP doesn't
  // cover every kind, so none is kept.
  for (const el of Array.from(doc.querySelectorAll("link"))) drop(el);
  for (const el of Array.from(doc.querySelectorAll("meta"))) {
    if ((el.getAttribute("http-equiv") ?? "").trim().toLowerCase() === "refresh") drop(el);
  }
  for (const el of allElements(doc)) {
    const tag = el.localName.toLowerCase();
    if (tag !== "set" && !tag.startsWith("animate")) continue;
    const target = Array.from(el.attributes).find((a) => a.name.toLowerCase() === "attributename")?.value ?? "";
    if (target.toLowerCase().includes("href")) drop(el);
  }
  for (const el of allElements(doc)) if (scrubAttributes(el)) removed = true;
  return removed;
}

/** The markup inside head and body. Either can be missing: a frameset page has
 *  no body once its frameset is dropped. */
function inner(doc: Document): string {
  return (doc.head?.innerHTML ?? "") + (doc.body?.innerHTML ?? "");
}

/** How many times markup may change under re-parsing before it is refused. */
const MAX_PASSES = 8;
/** Shown in place of a page whose markup never settles. */
export const UNSAFE_MARKUP_NOTE = "<p>This page's markup can't be shown safely. Ask for a simpler version.</p>";

/**
 * Parse, strip, serialise. Never executes the input.
 *
 * Markup can parse differently the second time (text in one reading becomes an
 * element in the next), and the frame parses our output again. So the output is
 * parsed the way the frame will, inside a body, and stripped until a parse
 * finds nothing left to remove. That last parse is what the frame will see.
 */
export function sanitizePageHtml(html: string): SanitizedPage {
  if (typeof DOMParser === "undefined") return { html: "", htmlAttrs: {}, bodyAttrs: {} };
  const doc = new DOMParser().parseFromString(html, "text/html");
  strip(doc);
  const attrs = { htmlAttrs: safeRootAttrs(doc.documentElement), bodyAttrs: safeRootAttrs(doc.body) };
  let out = inner(doc);
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    const again = new DOMParser().parseFromString(`<!doctype html><html><head></head><body>${out}</body></html>`, "text/html");
    if (!strip(again)) return { html: out, ...attrs };
    out = inner(again);
  }
  return { html: UNSAFE_MARKUP_NOTE, htmlAttrs: {}, bodyAttrs: {} };
}
