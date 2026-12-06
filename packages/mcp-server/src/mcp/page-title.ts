/**
 * #819 (sts-ex75) — infer a fallback page title from HTML bytes or filename
 * when `--title` / `title` is omitted on `present page` / `present_page`.
 *
 * Priority: `<title>` -> first `<h1>` -> filename.
 *
 * Uses single-pass linear forward scans (`indexOf` with memoized closing
 * markers) without backtracking regexes, and reuses `page-text.ts` /
 * `page-anchor-relocate.ts` helpers so tag/entity handling stays single-sourced.
 */

import { decodeHtmlEntities } from "./page-anchor-relocate.js";
import { BLOCK_TAGS, DROP_ELEMENTS, opensElement, TEXT_ELEMENTS } from "./page-text.js";

/** Maximum length for an inferred title before trimming. */
export const INFERRED_TITLE_MAX_CHARS = 200;

const SKIP_CONTAINERS = ["script", "style", "template", "textarea", "xmp", "svg", "noembed", "noframes"] as const;

function normalizeTitleText(raw: string): string {
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return "";
  return cleaned.length <= INFERRED_TITLE_MAX_CHARS ? cleaned : cleaned.slice(0, INFERRED_TITLE_MAX_CHARS).trim();
}

function asciiLower(s: string): string {
  // ASCII-only lowercasing keeps `lower` index-aligned with `s`.
  return s.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
}

function makeScanners(html: string, lower: string) {
  const lastClose = new Map<string, number>();
  const lastMarker = new Map<string, number>();

  /** Memoized closing `</tag>` boundary search without matching `</h10>`. */
  const findTagClose = (tag: string, from: number): number => {
    const prev = lastClose.get(tag);
    if (prev !== undefined && (prev === -1 || prev >= from)) return prev;
    const needle = `</${tag}`;
    let pos = from;
    let found = -1;
    while (pos < lower.length) {
      const at = lower.indexOf(needle, pos);
      if (at === -1) break;
      const next = lower.charCodeAt(at + needle.length);
      if (Number.isNaN(next) || next === 62 /* > */ || next === 47 /* / */ || next <= 32) {
        found = at;
        break;
      }
      pos = at + needle.length;
    }
    lastClose.set(tag, found);
    return found;
  };

  const findCommentEnd = (from: number): number => {
    const memo = (marker: string): number => {
      const prev = lastMarker.get(marker);
      if (prev !== undefined && (prev === -1 || prev >= from)) return prev;
      const at = html.indexOf(marker, from);
      lastMarker.set(marker, at);
      return at;
    };
    const a = memo("-->");
    const b = memo("--!>");
    return a === -1 ? (b === -1 ? -1 : b + 4) : b === -1 || a < b ? a + 3 : b + 4;
  };

  return { findTagClose, findCommentEnd };
}

/**
 * Extract raw undecoded text inside an `<h1>...</h1>` fragment (stripping tags,
 * comments, and non-text containers like `<svg>`/`<title>`/`<script>`) so
 * callers decode entities once with `decodeHtmlEntities`.
 */
function extractHeadingRawText(inner: string): string {
  const lower = asciiLower(inner);
  const { findTagClose, findCommentEnd } = makeScanners(inner, lower);
  const dropTags = [...DROP_ELEMENTS, "svg", "noembed", "noframes"] as const;
  let text = "";
  let i = 0;
  const n = inner.length;

  while (i < n) {
    const lt = inner.indexOf("<", i);
    if (lt === -1) {
      text += inner.slice(i);
      break;
    }
    text += inner.slice(i, lt);
    if (lower.startsWith("<!--", lt)) {
      if (lower.startsWith("<!-->", lt)) { i = lt + 5; continue; }
      if (lower.startsWith("<!--->", lt)) { i = lt + 6; continue; }
      const end = findCommentEnd(lt + 4);
      i = end === -1 ? n : end;
      continue;
    }
    const gt = inner.indexOf(">", lt + 1);
    if (gt === -1) {
      text += inner.slice(lt);
      break;
    }
    if (opensElement(lower, lt, "plaintext")) {
      text += " " + inner.slice(gt + 1);
      break;
    }
    const drop = dropTags.find((tag) => opensElement(lower, lt, tag));
    const literal = drop ? undefined : TEXT_ELEMENTS.find((tag) => opensElement(lower, lt, tag));
    const container = drop ?? literal;
    if (container) {
      const close = findTagClose(container, gt + 1);
      if (close === -1) {
        text += " ";
        i = gt + 1;
        continue;
      }
      if (literal) text += " " + inner.slice(gt + 1, close);
      const closeEnd = inner.indexOf(">", close);
      text += " ";
      i = closeEnd === -1 ? n : closeEnd + 1;
      continue;
    }
    const m = /^<\/?\s*([a-z][a-z0-9-]*)/.exec(lower.slice(lt, Math.min(gt + 1, lt + 40)));
    if (m && BLOCK_TAGS.has(m[1]!)) text += " ";
    i = gt + 1;
  }

  return text;
}

function filenameFallback(filenameSource?: string): string | undefined {
  if (!filenameSource) return undefined;
  const parts = filenameSource.split(/[\\/]/).filter(Boolean);
  const base = parts[parts.length - 1];
  if (!base || base === "." || base === "..") return undefined;
  const normalized = normalizeTitleText(base);
  return normalized || undefined;
}

/**
 * Infer a page title from validated HTML and optional filename source:
 * 1. First non-empty `<title>...</title>`
 * 2. First non-empty `<h1>...</h1>` visible text
 * 3. Basename of `filenameSource`
 */
export function inferPageTitle(html: string, filenameSource?: string): string | undefined {
  const lower = asciiLower(html);
  const { findTagClose, findCommentEnd } = makeScanners(html, lower);

  let firstH1: string | undefined;
  let i = 0;
  const n = html.length;

  while (i < n) {
    const lt = html.indexOf("<", i);
    if (lt === -1) break;

    if (lower.startsWith("<!--", lt)) {
      if (lower.startsWith("<!-->", lt)) { i = lt + 5; continue; }
      if (lower.startsWith("<!--->", lt)) { i = lt + 6; continue; }
      const end = findCommentEnd(lt + 4);
      if (end === -1) break;
      i = end;
      continue;
    }

    const gt = html.indexOf(">", lt + 1);
    if (gt === -1) break;

    if (opensElement(lower, lt, "plaintext")) break;

    const skip = SKIP_CONTAINERS.find((tag) => opensElement(lower, lt, tag));
    if (skip) {
      const close = findTagClose(skip, gt + 1);
      if (close === -1) {
        // Unclosed container skips only its opening tag so an unclosed wrapper
        // never hides the rest of the document.
        i = gt + 1;
        continue;
      }
      const closeEnd = html.indexOf(">", close);
      i = closeEnd === -1 ? n : closeEnd + 1;
      continue;
    }

    if (opensElement(lower, lt, "title")) {
      const close = findTagClose("title", gt + 1);
      if (close === -1) {
        i = gt + 1;
        continue;
      }
      const rawTitle = html.slice(gt + 1, close);
      const decoded = decodeHtmlEntities(rawTitle).text;
      const candidate = normalizeTitleText(decoded);
      if (candidate) return candidate;
      const closeEnd = html.indexOf(">", close);
      i = closeEnd === -1 ? n : closeEnd + 1;
      continue;
    }

    if (firstH1 === undefined && opensElement(lower, lt, "h1")) {
      const close = findTagClose("h1", gt + 1);
      if (close === -1) {
        i = gt + 1;
        continue;
      }
      const rawHeading = extractHeadingRawText(html.slice(gt + 1, close));
      const candidate = normalizeTitleText(decodeHtmlEntities(rawHeading).text);
      if (candidate) firstH1 = candidate;
      const closeEnd = html.indexOf(">", close);
      i = closeEnd === -1 ? n : closeEnd + 1;
      continue;
    }

    i = gt + 1;
  }

  return firstH1 ?? filenameFallback(filenameSource);
}
