/**
 * #836 — the strict allowlist sanitizer for diagram snapshots in the HTML
 * export.
 *
 * The companion renders each Mermaid diagram to SVG and sends the markup with
 * the export request. That markup is UNTRUSTED: a hostile or buggy client can
 * send anything. This module turns it into inert, self-contained SVG, or
 * refuses it (returns null), in which case the page keeps its source note.
 *
 * WHY NOT DOMPurify. The daemon has no DOM. DOMPurify needs one, and its docs
 * name jsdom as the only supported server DOM (happy-dom, the one DOM library
 * in the tree, is a dev dependency and has a history of DOMPurify bypasses).
 * Bundling jsdom into the daemon for one export feature is heavy. So this is a
 * small parse-and-REBUILD sanitizer instead, and its safety does not depend on
 * parsing exactly the way a browser does:
 *
 *   - The input is tokenized into a tree, then a NEW document is serialized
 *     from it. No byte of input reaches the output except through `esc()`
 *     (text and attribute values) or the CSS sanitizer (which forbids `<` and
 *     `\` outright, so a stylesheet can never close its own <style>).
 *   - Only allowlisted element and attribute names are emitted, spelled from
 *     the allowlist (never from the input). Everything else is dropped with its
 *     subtree; `<a>` is unwrapped (its children kept, the link dropped).
 *   - A misparse can therefore lose content, but cannot produce markup that
 *     was not on the allowlist.
 *
 * What is removed: script, foreignObject, iframe, object, embed, animate/set
 * (they can rewrite href at runtime), every on* attribute, every href except
 * a same-document `#id` (and a raster `data:image/...;base64` on <image>),
 * every url() except `url(#id)`, @import / @font-face / @media and other
 * at-rules except @keyframes, and javascript:/vbscript:/data: anywhere else.
 *
 * Scoping. A <style> inside inline SVG applies to the WHOLE page, so every
 * stylesheet rule must be scoped to the snapshot's own root (`#<root id> ...`,
 * which is how Mermaid writes its theme CSS); unscoped rules and sibling
 * combinators are dropped. Every id is re-namespaced with a per-snapshot
 * prefix (and every `#id` / `url(#id)` reference rewritten to match), so two
 * snapshots can't collide with each other or with the page's own anchors.
 *
 * Labels. Mermaid's HTML labels live in <foreignObject>, which this drops. The
 * companion renders export snapshots with `htmlLabels: false` (labels are SVG
 * <text>), and if a snapshot still carries a foreignObject with text in it, the
 * whole snapshot is refused rather than shipped with its labels silently gone.
 */

/** Element allowlist: lowercase → canonical SVG spelling. */
const ELEMENTS: Record<string, string> = Object.fromEntries(
  [
    "svg", "g", "defs", "title", "desc", "style", "symbol", "use", "marker",
    "path", "rect", "circle", "ellipse", "line", "polyline", "polygon",
    "text", "tspan", "textPath",
    "linearGradient", "radialGradient", "stop", "clipPath", "mask", "pattern", "image",
    "filter", "feBlend", "feColorMatrix", "feComposite", "feDropShadow", "feFlood",
    "feGaussianBlur", "feMerge", "feMergeNode", "feMorphology", "feOffset",
  ].map((n) => [n.toLowerCase(), n]),
);

/** Elements dropped but whose children are kept. */
const UNWRAP = new Set(["a"]);

/** Attribute allowlist: lowercase → canonical spelling. `id`, `href`, `style`,
 *  `aria-*` id lists and `data-*` are handled separately. */
const ATTRIBUTES: Record<string, string> = Object.fromEntries(
  [
    "class", "role", "aria-roledescription", "aria-label", "aria-hidden",
    "width", "height", "viewBox", "preserveAspectRatio", "x", "y", "x1", "y1", "x2", "y2",
    "cx", "cy", "r", "rx", "ry", "d", "points", "transform", "pathLength",
    "fill", "fill-opacity", "fill-rule", "clip-rule", "stroke", "stroke-width", "stroke-dasharray",
    "stroke-dashoffset", "stroke-linecap", "stroke-linejoin", "stroke-miterlimit", "stroke-opacity",
    "opacity", "color", "visibility", "display", "vector-effect", "shape-rendering",
    "font-family", "font-size", "font-weight", "font-style", "font-variant", "text-anchor",
    "dominant-baseline", "alignment-baseline", "baseline-shift", "letter-spacing", "word-spacing",
    "text-decoration", "writing-mode", "dx", "dy", "rotate", "textLength", "lengthAdjust", "startOffset",
    "marker-start", "marker-mid", "marker-end", "markerWidth", "markerHeight", "markerUnits",
    "refX", "refY", "orient", "offset", "stop-color", "stop-opacity", "gradientUnits",
    "gradientTransform", "spreadMethod", "fx", "fy", "fr", "clip-path", "clipPathUnits", "mask",
    "maskUnits", "maskContentUnits", "patternUnits", "patternContentUnits", "patternTransform",
    "filter", "filterUnits", "primitiveUnits", "in", "in2", "result", "mode", "operator",
    "stdDeviation", "flood-color", "flood-opacity", "values", "type", "k1", "k2", "k3", "k4",
    "radius", "lighting-color", "name",
  ].map((n) => [n.toLowerCase(), n]),
);

const ID_REF_LIST_ATTRS = new Set(["aria-labelledby", "aria-describedby"]);
const IDENT = /^[A-Za-z_][\w.:-]*$/;
const MAX_DEPTH = 200;
const MAX_NODES = 60_000;

const DANGEROUS_VALUE = /javascript:|vbscript:|data:|expression\s*\(|@import/i;
const SAFE_RASTER_DATA = /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/=\s]+$/;

type Node =
  | { type: "el"; name: string; attrs: Array<[string, string]>; children: Node[] }
  | { type: "text"; text: string };

export interface SanitizeSvgOptions {
  /** Per-snapshot id namespace, e.g. "dps3-". Must be an identifier prefix. */
  idPrefix: string;
  /** Refuse input longer than this (chars). */
  maxInputChars?: number;
}

// --- Escaping / entities ----------------------------------------------------

function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);?/gi, (m, body: string) => {
    if (body[0] === "#") {
      const code = body[1] === "x" || body[1] === "X" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return "�";
      return String.fromCodePoint(code);
    }
    const named = NAMED[body.toLowerCase()];
    return named ?? m;
  });
}

// --- Tokenizer → tree -------------------------------------------------------

class TooBig extends Error {}

function parse(input: string): Node[] {
  const root: Node[] = [];
  const stack: Array<{ name: string; children: Node[] }> = [{ name: "#root", children: root }];
  let i = 0;
  let nodes = 0;
  const n = input.length;
  const top = () => stack[stack.length - 1]!.children;
  const count = () => { if (++nodes > MAX_NODES) throw new TooBig(); };

  while (i < n) {
    const lt = input.indexOf("<", i);
    if (lt === -1) {
      top().push({ type: "text", text: decodeEntities(input.slice(i)) });
      count();
      break;
    }
    if (lt > i) {
      top().push({ type: "text", text: decodeEntities(input.slice(i, lt)) });
      count();
    }
    i = lt;
    if (input.startsWith("<!--", i)) {
      const end = input.indexOf("-->", i + 4);
      i = end === -1 ? n : end + 3;
      continue;
    }
    if (input.startsWith("<![CDATA[", i)) {
      const end = input.indexOf("]]>", i + 9);
      top().push({ type: "text", text: input.slice(i + 9, end === -1 ? n : end) });
      count();
      i = end === -1 ? n : end + 3;
      continue;
    }
    if (input[i + 1] === "!" || input[i + 1] === "?") {
      const end = input.indexOf(">", i);
      i = end === -1 ? n : end + 1;
      continue;
    }
    if (input[i + 1] === "/") {
      const end = input.indexOf(">", i);
      const name = input.slice(i + 2, end === -1 ? n : end).trim().toLowerCase();
      i = end === -1 ? n : end + 1;
      for (let s = stack.length - 1; s > 0; s--) {
        if (stack[s]!.name === name) { stack.length = s; break; }
      }
      continue;
    }
    const nameMatch = /^[A-Za-z][\w:.-]*/.exec(input.slice(i + 1, i + 130));
    if (!nameMatch) {
      top().push({ type: "text", text: "<" });
      count();
      i++;
      continue;
    }
    const name = nameMatch[0];
    i += 1 + name.length;
    const attrs: Array<[string, string]> = [];
    let selfClosing = false;
    while (i < n) {
      while (i < n && /\s/.test(input.charAt(i))) i++;
      if (input[i] === ">") { i++; break; }
      if (input.startsWith("/>", i)) { selfClosing = true; i += 2; break; }
      if (input[i] === "/") { i++; continue; }
      const an = /^[^\s"'>/=]+/.exec(input.slice(i, i + 200));
      if (!an) { i++; continue; }
      i += an[0].length;
      while (i < n && /\s/.test(input.charAt(i))) i++;
      let value = "";
      if (input[i] === "=") {
        i++;
        while (i < n && /\s/.test(input.charAt(i))) i++;
        const q = input[i];
        if (q === '"' || q === "'") {
          const end = input.indexOf(q, i + 1);
          value = input.slice(i + 1, end === -1 ? n : end);
          i = end === -1 ? n : end + 1;
        } else {
          const uv = /^[^\s>]*/.exec(input.slice(i))!;
          value = uv[0];
          i += value.length;
        }
      }
      attrs.push([an[0], decodeEntities(value)]);
    }
    const el: Node = { type: "el", name, attrs, children: [] };
    top().push(el);
    count();
    const lower = name.toLowerCase();
    if (selfClosing) continue;
    if (lower === "style" || lower === "script") {
      // Raw-text content up to the matching close tag.
      const close = input.toLowerCase().indexOf(`</${lower}`, i);
      const end = close === -1 ? n : close;
      el.children.push({ type: "text", text: decodeEntities(input.slice(i, end)) });
      const gt = close === -1 ? -1 : input.indexOf(">", close);
      i = gt === -1 ? n : gt + 1;
      continue;
    }
    if (stack.length > MAX_DEPTH) throw new TooBig();
    stack.push({ name: lower, children: el.children });
  }
  return root;
}

// --- CSS --------------------------------------------------------------------

const CSS_BANNED = /[\\<]|@import|@font-face|@namespace|expression\s*\(|javascript:|vbscript:|behavior|-moz-binding/i;
const CSS_FETCHING_FN = /(?:^|[^\w-])(?:-webkit-)?(?:image-set|image|element|cross-fade|src)\s*\(/i;
const DROPPED_PROPS = new Set(["position", "behavior", "-moz-binding"]);

/** Rewrite every url(...) in a value to the namespaced `url(#id)`, or return
 *  null when any url() points anywhere but a same-document fragment. */
function rewriteUrls(value: string, prefix: string): string | null {
  let ok = true;
  const out = value.replace(/url\s*\(\s*(['"]?)([^'")]*)\1\s*\)/gi, (_m, _q, ref: string) => {
    const r = ref.trim();
    if (r[0] !== "#" || !IDENT.test(r.slice(1))) { ok = false; return ""; }
    return `url(#${prefix}${r.slice(1)})`;
  });
  if (!ok) return null;
  // Anything still spelling url( (an unbalanced or odd form) is refused.
  if (/url\s*\(/i.test(out.replace(/url\(#[\w.:-]+\)/g, ""))) return null;
  return out;
}

/** Sanitize a declaration list (`prop: value; ...`). Returns "" when nothing
 *  survives. */
export function sanitizeDeclarations(text: string, prefix: string): string {
  if (CSS_BANNED.test(text)) return "";
  const out: string[] = [];
  for (const decl of text.split(";")) {
    const colon = decl.indexOf(":");
    if (colon === -1) continue;
    const prop = decl.slice(0, colon).trim().toLowerCase();
    let value = decl.slice(colon + 1).trim();
    if (!/^(?:--[a-z0-9_-]+|-?[a-z][a-z0-9-]*)$/.test(prop)) continue;
    if (DROPPED_PROPS.has(prop)) continue;
    if (!value || /[{}<>]/.test(value) || CSS_FETCHING_FN.test(value)) continue;
    if (/data:|javascript:|vbscript:/i.test(value)) continue;
    if (/url\s*\(/i.test(value)) {
      const rewritten = rewriteUrls(value, prefix);
      if (rewritten === null) continue;
      value = rewritten;
    }
    out.push(`${prop}:${value}`);
  }
  return out.join(";");
}

/** Split on commas that are not inside (), [] or quotes. */
function splitTopLevel(s: string, sep: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote = "";
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) { if (c === quote) quote = ""; continue; }
    if (c === '"' || c === "'") quote = c;
    else if (c === "(" || c === "[") depth++;
    else if (c === ")" || c === "]") depth--;
    else if (c === sep && depth === 0) { parts.push(s.slice(start, i)); start = i + 1; }
  }
  parts.push(s.slice(start));
  return parts;
}

/** A selector must be scoped to the snapshot root (`#root`, `#root .x`,
 *  `#root:hover`); ids in it are re-namespaced. Sibling combinators are
 *  refused (they could reach outside the snapshot's wrapper). */
function scopeSelector(sel: string, rootId: string, prefix: string): string | null {
  const s = sel.trim();
  if (!rootId || !s.startsWith(`#${rootId}`)) return null;
  const next = s.charAt(rootId.length + 1);
  if (next && !/[\s.:>[]/.test(next)) return null;
  if (/[~+{};@]/.test(s)) return null;
  let out = "";
  let inBracket = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "[") inBracket++;
    else if (c === "]") inBracket--;
    if (c === "#" && !inBracket) {
      const m = /^[A-Za-z_][\w-]*/.exec(s.slice(i + 1));
      if (!m) return null;
      out += `#${prefix}${m[0]}`;
      i += m[0].length;
      continue;
    }
    out += c;
  }
  return out;
}

const KEYFRAME_SELECTOR = /^(?:from|to|\d{1,3}(?:\.\d+)?%)(?:\s*,\s*(?:from|to|\d{1,3}(?:\.\d+)?%))*$/i;

/** Sanitize a stylesheet. Returns "" when nothing survives, null when the
 *  sheet as a whole is refused. */
export function sanitizeStylesheet(cssIn: string, rootId: string, prefix: string): string | null {
  const css = cssIn.replace(/\/\*[\s\S]*?\*\//g, "");
  if (css.includes("/*")) return null;
  if (CSS_BANNED.test(css)) return null;
  const out: string[] = [];
  let i = 0;
  while (i < css.length) {
    const open = css.indexOf("{", i);
    if (open === -1) break;
    const prelude = css.slice(i, open).trim();
    // Find the matching close brace.
    let depth = 1;
    let j = open + 1;
    for (; j < css.length && depth > 0; j++) {
      if (css[j] === "{") depth++;
      else if (css[j] === "}") depth--;
    }
    if (depth !== 0) return null;
    const body = css.slice(open + 1, j - 1);
    i = j;
    // A stray `;`-terminated at-rule (`@charset "x";`) before the prelude.
    const cleanPrelude = prelude.replace(/^(?:@[^;{]*;\s*)+/, "").trim();
    if (cleanPrelude.startsWith("@")) {
      const kf = /^@(?:-webkit-)?keyframes\s+([A-Za-z_][\w-]*)$/.exec(cleanPrelude);
      if (!kf) continue; // @media, @supports, @layer, … dropped
      const frames: string[] = [];
      for (const m of body.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        const fsel = (m[1] ?? "").trim();
        if (!KEYFRAME_SELECTOR.test(fsel)) continue;
        const decls = sanitizeDeclarations(m[2] ?? "", prefix);
        if (decls) frames.push(`${fsel}{${decls}}`);
      }
      if (frames.length) out.push(`@keyframes ${kf[1]}{${frames.join("")}}`);
      continue;
    }
    if (body.includes("{")) continue; // nested rules outside @keyframes: dropped
    const sels = splitTopLevel(cleanPrelude, ",")
      .map((s) => scopeSelector(s, rootId, prefix))
      .filter((s): s is string => !!s);
    if (!sels.length) continue;
    const decls = sanitizeDeclarations(body, prefix);
    if (decls) out.push(`${sels.join(",")}{${decls}}`);
  }
  return out.join("");
}

// --- Serializer -------------------------------------------------------------

function textOf(nodes: Node[]): string {
  let s = "";
  for (const c of nodes) s += c.type === "text" ? c.text : textOf(c.children);
  return s;
}

interface Ctx { prefix: string; rootId: string; refusedLabels: boolean }

function internalRef(value: string, prefix: string): string | null {
  const v = value.trim();
  if (v[0] !== "#" || !IDENT.test(v.slice(1))) return null;
  return `#${prefix}${v.slice(1)}`;
}

function serializeAttrs(canonicalEl: string, attrs: Array<[string, string]>, ctx: Ctx): string | null {
  const seen = new Set<string>();
  const out: string[] = [];
  const put = (name: string, value: string) => {
    if (seen.has(name)) return;
    seen.add(name);
    out.push(` ${name}="${esc(value)}"`);
  };
  for (const [rawName, value] of attrs) {
    const lower = rawName.toLowerCase();
    if (lower.startsWith("on")) continue;
    if (lower === "href" || lower === "xlink:href") {
      const ref = internalRef(value, ctx.prefix);
      if (ref) { put("href", ref); continue; }
      if (canonicalEl === "image" && SAFE_RASTER_DATA.test(value.trim())) { put("href", value.trim()); continue; }
      // An external / script href on <use> or <image> makes the element unsafe.
      if (canonicalEl === "use" || canonicalEl === "image") return null;
      continue;
    }
    if (lower === "id") {
      const v = value.trim();
      if (IDENT.test(v)) put("id", `${ctx.prefix}${v}`);
      continue;
    }
    if (lower === "style") {
      const decls = sanitizeDeclarations(value, ctx.prefix);
      if (decls) put("style", decls);
      continue;
    }
    if (ID_REF_LIST_ATTRS.has(lower)) {
      const ids = value.trim().split(/\s+/).filter((t) => IDENT.test(t)).map((t) => `${ctx.prefix}${t}`);
      if (ids.length) put(lower, ids.join(" "));
      continue;
    }
    if (/^data-[a-z0-9_.-]+$/.test(lower)) {
      if (!DANGEROUS_VALUE.test(value)) put(lower, value);
      continue;
    }
    const canonical = ATTRIBUTES[lower];
    if (!canonical) continue;
    let v = value;
    if (/url\s*\(/i.test(v)) {
      const rewritten = rewriteUrls(v, ctx.prefix);
      if (rewritten === null) continue;
      v = rewritten;
    }
    if (DANGEROUS_VALUE.test(v)) continue;
    put(canonical, v);
  }
  // <use>/<image> with no usable href draw nothing; drop them.
  if ((canonicalEl === "use" || canonicalEl === "image") && !seen.has("href")) return null;
  return out.join("");
}

function serialize(nodes: Node[], ctx: Ctx): string {
  let s = "";
  for (const node of nodes) {
    if (node.type === "text") { s += esc(node.text); continue; }
    const lower = node.name.toLowerCase();
    if (lower === "foreignobject" && textOf(node.children).trim()) ctx.refusedLabels = true;
    if (UNWRAP.has(lower)) { s += serialize(node.children, ctx); continue; }
    const canonical = ELEMENTS[lower];
    if (!canonical) continue;
    if (canonical === "style") {
      const css = sanitizeStylesheet(textOf(node.children), ctx.rootId, ctx.prefix);
      if (css) s += `<style>${css}</style>`;
      continue;
    }
    const attrs = serializeAttrs(canonical, node.attrs, ctx);
    if (attrs === null) continue;
    s += `<${canonical}${attrs}>${serialize(node.children, ctx)}</${canonical}>`;
  }
  return s;
}

/**
 * Sanitize one snapshot. Returns inert SVG markup (a single root <svg>), or
 * null when the input is refused: too large, unparseable, no root <svg>, or a
 * label-bearing foreignObject that would have been dropped.
 */
export function sanitizeSnapshotSvg(input: unknown, opts: SanitizeSvgOptions): string | null {
  if (typeof input !== "string" || !input.trim()) return null;
  if (opts.maxInputChars !== undefined && input.length > opts.maxInputChars) return null;
  if (!/^[A-Za-z][\w-]*$/.test(opts.idPrefix)) return null;
  let tree: Node[];
  try {
    tree = parse(input);
  } catch {
    return null;
  }
  // The first element must be the root <svg>; anything around it is dropped.
  const root = tree.find((n): n is Extract<Node, { type: "el" }> => n.type === "el");
  if (!root || root.name.toLowerCase() !== "svg") return null;
  const rawId = root.attrs.find(([k]) => k.toLowerCase() === "id")?.[1]?.trim() ?? "";
  const ctx: Ctx = { prefix: opts.idPrefix, rootId: IDENT.test(rawId) ? rawId : "", refusedLabels: false };
  const out = serialize([root], ctx);
  if (ctx.refusedLabels) return null;
  if (!out.startsWith("<svg")) return null;
  return out;
}
