import crypto from "node:crypto";
import fs from "node:fs";
import { isIPv6 } from "node:net";
import path from "node:path";
import {
  findRejectedApproachMatch,
  findStanceAliasMatch,
  meaningfulTokens,
  normalizeConceptKey,
} from "../mcp/preflight-validator.js";
import { scanForSecrets } from "../secret-scan.js";
import type { RejectedApproach } from "./store-interface.js";
import {
  STANCE_CONCEPT_MAX,
  STANCE_CONCEPT_MIN,
  STANCE_REASON_MAX,
  STANCE_REASON_MIN,
  validateStanceInput,
} from "./stance-add.js";

/** Maximum file size scanned for seed candidates (spec #620 Phase 1). */
export const STANCE_SEED_MAX_BYTES = 256 * 1024;

export class SeedFileTooLargeError extends Error {
  constructor(public readonly maxBytes = STANCE_SEED_MAX_BYTES) {
    super("Input too large");
    this.name = "SeedFileTooLargeError";
  }
}

/** Maximum candidates returned/offered per run (spec #620 Phase 1). */
export const STANCE_SEED_MAX_CANDIDATES = 25;

/** Default guidance markdown files under the project root. */
export const DEFAULT_GUIDANCE_FILES: readonly string[] = [
  "CLAUDE.md",
  "CLAUDE.local.md",
  ".claude/CLAUDE.md",
  "AGENTS.md",
];

/** Default ADR directories under the project root. */
export const DEFAULT_ADR_DIRS: readonly string[] = [
  "docs/adr",
  "docs/decisions",
  "doc/adr",
];

export type StanceSeedSourceType = "guidance" | "adr";

export interface StanceSeedCandidate {
  sourceType: StanceSeedSourceType;
  relPath: string;
  line: number;
  excerpt: string;
  what: string;
  why: string;
  reasonWithAttribution: string;
  skipKey: string;
}

export interface StanceSeedDryRunResult {
  candidates: StanceSeedCandidate[];
  filesScanned: Array<{ relPath: string; sourceType: StanceSeedSourceType }>;
  totalExtractedBeforeCap: number;
  skippedExistingCount: number;
  skippedSuppressedCount: number;
  omittedUnsafeCount: number;
  omittedUnsafeAdrCount: number;
  truncatedByCapCount: number;
}

export interface DiscoverStanceSeedOptions {
  explicitPaths?: readonly string[];
  existingStances?: readonly RejectedApproach[];
  additionalNormalizedKeys?: readonly string[];
}

const SKIP_FILE_NAMES = new Set(["readme.md", "template.md", "adr-template.md", "index.md"]);

// Omit assignments by name, regardless of value syntax. Include quoted keys,
// escaped JSON and Markdown decoration. Even an example can contain a real value.
const CREDENTIAL_NAME =
  /(?:(?:api|private|access|secret|signing|encryption|secret[_-]?access)[_-]?key|credentials?|secret|token|password|passwd|passphrase|pwd|bearer|authorization)/;
const UNSAFE_CREDENTIAL_ASSIGN_RE = new RegExp(
  CREDENTIAL_NAME.source + /[\\'"’”`*_]*\s*[:=]\s*\S/.source,
  "i",
);
const UNSAFE_CREDENTIAL_FLAG_RE = new RegExp(
  /(?:^|[\s'"`(\[])--?(?:[a-z0-9]+-)*/.source + CREDENTIAL_NAME.source + /\s+\S/.source,
  "i",
);
// Preserve prose like "bearer credentials" outside an explicit auth header.
const UNSAFE_AUTH_HEADER_RE = /\bauthorization\s+(?:bearer|basic|token|apikey)\s+\S|\bbearer\s+\S*\d/i;
const UNSAFE_URI_CREDENTIAL_RE = /:\/\/[^/\s:@]+:[^/\s@]+@/;
const UNSAFE_HOST_PATH_RE =
  /(?:^|[^\w])(?:\/Users\/|\/home\/|\/private\/|\/etc\/|[A-Za-z]:[\\/]|~[\\/]|file:\/\/)|(?:^|[\s([{<"'`=:])\/[^\s/]|(?:^|[\s([{<"'`=])[\\/]{2}[^\\/\s]|:\\\\[^\\\s]/i;
const UNSAFE_IPV4_RE = /\b(?:\d{1,3}\.){3}\d{1,3}\b/;
const UNSAFE_HIDDEN_RE =
  /[^\P{Cc}\t\n\r]|\p{Cf}|\p{Cs}|\p{Zl}|\p{Zp}|\p{Default_Ignorable_Code_Point}|\u2800/u;

/** Stable opaque skip hash for `.deeppairing/seed-skips.json` (never stores raw rule text). */
export function seedSkipKey(relPosixPath: string, normalizedWhat: string): string {
  return crypto.createHash("sha256").update(`${relPosixPath}\0${normalizedWhat}`).digest("hex");
}

function toPosixRelPath(realRoot: string, realFile: string): string {
  return path.relative(realRoot, realFile).split(path.sep).join("/");
}

function isContainedInsideRoot(realRoot: string, realTarget: string): boolean {
  const compareRoot = process.platform === "win32" ? realRoot.toLowerCase() : realRoot;
  const compareTarget = process.platform === "win32" ? realTarget.toLowerCase() : realTarget;
  const rel = path.relative(compareRoot, compareTarget);
  return rel.length > 0 && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/** Bound the actual read, including files that grow after discovery. */
export function readSeedFile(projectRoot: string, file: string): string {
  const realRoot = fs.realpathSync(projectRoot);
  const realFile = fs.realpathSync(file);
  if (!isContainedInsideRoot(realRoot, realFile)) throw new Error("Outside project");
  const expected = fs.statSync(realFile);
  if (!expected.isFile()) throw new Error("Invalid input");
  if (expected.size > STANCE_SEED_MAX_BYTES) throw new SeedFileTooLargeError(STANCE_SEED_MAX_BYTES);
  const fd = fs.openSync(realFile, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const actual = fs.fstatSync(fd);
    if (!actual.isFile() || actual.dev !== expected.dev || actual.ino !== expected.ino ||
        fs.realpathSync(realFile) !== realFile) throw new Error("Input changed");
    const buffer = Buffer.alloc(STANCE_SEED_MAX_BYTES + 1);
    let size = 0;
    while (size < buffer.length) {
      const n = fs.readSync(fd, buffer, size, buffer.length - size, size);
      if (!n) return buffer.toString("utf8", 0, size);
      size += n;
    }
    throw new SeedFileTooLargeError(STANCE_SEED_MAX_BYTES);
  } finally {
    fs.closeSync(fd);
  }
}

function resolveContainedMarkdownFile(
  realRoot: string,
  candidatePath: string,
): { realPath: string; relPath: string } | null {
  if (!candidatePath.toLowerCase().endsWith(".md")) return null;
  let realFile: string;
  let realParent: string;
  try {
    const abs = path.isAbsolute(candidatePath) ? candidatePath : path.join(realRoot, candidatePath);
    realParent = fs.realpathSync(path.dirname(abs));
    const baseCheck = process.platform === "win32" ? realParent.toLowerCase() : realParent;
    const rootCheck = process.platform === "win32" ? realRoot.toLowerCase() : realRoot;
    if (baseCheck !== rootCheck && !isContainedInsideRoot(realRoot, realParent)) {
      return null;
    }
    realFile = fs.realpathSync(abs);
    if (!realFile.toLowerCase().endsWith(".md")) return null;
    if (!isContainedInsideRoot(realRoot, realFile)) return null;
    const stat = fs.statSync(realFile);
    if (!stat.isFile() || stat.size > STANCE_SEED_MAX_BYTES) return null;
  } catch {
    return null;
  }
  const relPath = toPosixRelPath(realRoot, realFile);
  // Tabs and line breaks can separate Markdown, but never belong in provenance.
  if (/\p{Cc}/u.test(relPath) || hasUnsafeSeedText(relPath)) return null;
  return { realPath: realFile, relPath };
}

function isAdrRelPath(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  return DEFAULT_ADR_DIRS.some((dir) => lower.startsWith(`${dir}/`));
}

interface DiscoveredFile {
  sourceType: StanceSeedSourceType;
  realPath: string;
  relPath: string;
}

function discoverSeedFiles(projectRoot: string, explicitPaths?: readonly string[]): DiscoveredFile[] {
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(projectRoot);
  } catch {
    return [];
  }

  const out: DiscoveredFile[] = [];
  const seenReal = new Set<string>();

  if (explicitPaths && explicitPaths.length > 0) {
    for (const p of explicitPaths) {
      const resolved = resolveContainedMarkdownFile(realRoot, p);
      if (!resolved) continue;
      const key = process.platform === "win32" ? resolved.realPath.toLowerCase() : resolved.realPath;
      if (seenReal.has(key)) continue;
      seenReal.add(key);
      out.push({
        sourceType: isAdrRelPath(resolved.relPath) ? "adr" : "guidance",
        realPath: resolved.realPath,
        relPath: resolved.relPath,
      });
    }
    return out;
  }

  for (const rel of DEFAULT_GUIDANCE_FILES) {
    const resolved = resolveContainedMarkdownFile(realRoot, rel);
    if (!resolved) continue;
    const key = process.platform === "win32" ? resolved.realPath.toLowerCase() : resolved.realPath;
    if (seenReal.has(key)) continue;
    seenReal.add(key);
    out.push({ sourceType: "guidance", realPath: resolved.realPath, relPath: resolved.relPath });
  }

  for (const dirRel of DEFAULT_ADR_DIRS) {
    const absDir = path.join(realRoot, dirRel);
    let realDir: string;
    let entries: string[];
    try {
      realDir = fs.realpathSync(absDir);
      if (!isContainedInsideRoot(realRoot, realDir)) continue;
      if (!fs.statSync(realDir).isDirectory()) continue;
      entries = fs.readdirSync(realDir).sort((a, b) => a.localeCompare(b));
    } catch {
      continue;
    }
    for (const name of entries) {
      if (!name.toLowerCase().endsWith(".md") || SKIP_FILE_NAMES.has(name.toLowerCase())) continue;
      const resolved = resolveContainedMarkdownFile(realRoot, path.join(realDir, name));
      if (!resolved) continue;
      const key = process.platform === "win32" ? resolved.realPath.toLowerCase() : resolved.realPath;
      if (seenReal.has(key)) continue;
      seenReal.add(key);
      out.push({ sourceType: "adr", realPath: resolved.realPath, relPath: resolved.relPath });
    }
  }

  return out;
}

/** Return true if text carries secrets, host paths, IPs, or control/bidi chars. */
export function hasUnsafeSeedText(text: string): boolean {
  if (!text) return false;
  if (scanForSecrets(text).length > 0) return true;
  if (UNSAFE_CREDENTIAL_ASSIGN_RE.test(text) || UNSAFE_CREDENTIAL_FLAG_RE.test(text)) return true;
  if (UNSAFE_AUTH_HEADER_RE.test(text)) return true;
  if (UNSAFE_URI_CREDENTIAL_RE.test(text)) return true;
  if (UNSAFE_HOST_PATH_RE.test(text)) return true;
  if (UNSAFE_IPV4_RE.test(text)) return true;
  // Match whole tokens. Splitting a qualified name such as std::move at
  // non-hex letters would turn its middle into a spurious IPv6 address.
  if (text.match(/(?<![\w:])[a-f\d:]{2,}(?![\w:])/gi)?.some((part) => isIPv6(part))) return true;
  if (UNSAFE_HIDDEN_RE.test(text)) return true;
  return false;
}

function readSkipHashesReadOnly(projectRoot: string): Set<string> {
  const hashes = new Set<string>();
  try {
    const file = path.join(projectRoot, ".deeppairing", "seed-skips.json");
    const raw = JSON.parse(readSeedFile(projectRoot, file)) as unknown;
    const list = Array.isArray(raw)
      ? raw
      : raw && typeof raw === "object" && Array.isArray((raw as { hashes?: unknown }).hashes)
        ? (raw as { hashes: unknown[] }).hashes
        : raw && typeof raw === "object" && Array.isArray((raw as { skips?: unknown }).skips)
          ? (raw as { skips: unknown[] }).skips
          : [];
    for (const entry of list) {
      if (typeof entry === "string" && /^[a-f0-9]{64}$/i.test(entry)) {
        hashes.add(entry.toLowerCase());
      } else if (entry && typeof entry === "object" && typeof (entry as { hash?: unknown }).hash === "string") {
        const h = (entry as { hash: string }).hash;
        if (/^[a-f0-9]{64}$/i.test(h)) hashes.add(h.toLowerCase());
      }
    }
  } catch {
    // Malformed skip files never fail or trigger a repair write during dry-run.
  }
  return hashes;
}

/** Single-pass linear-time equivalent of `/!\[([^\]]*)\]\([^)]*\)/g` and `/\[([^\]]+)\]\([^)]*\)/g`. */
function stripMarkdownLinks(raw: string, image: boolean): string {
  const needle = image ? "![" : "[";
  const out: string[] = [];
  let cursor = 0;
  let searchPos = 0;

  while (searchPos < raw.length) {
    const open = raw.indexOf(needle, searchPos);
    if (open < 0) break;
    const closeBracket = raw.indexOf("]", open + needle.length);
    if (closeBracket < 0) break;
    if (raw[closeBracket + 1] !== "(") {
      // Every earlier opener hits this same non-"(" closing bracket.
      searchPos = closeBracket + 1;
      continue;
    }
    if (!image && closeBracket === open + 1) {
      // Empty []() does not match /\[([^\]]+)\]\([^)]*\)/.
      searchPos = closeBracket + 1;
      continue;
    }
    const closeParen = raw.indexOf(")", closeBracket + 2);
    if (closeParen < 0) break;
    out.push(raw.slice(cursor, open), raw.slice(open + needle.length, closeBracket));
    cursor = closeParen + 1;
    searchPos = cursor;
  }

  if (cursor === 0) return raw;
  out.push(raw.slice(cursor));
  return out.join("");
}

/** Single-pass linear-time equivalent of `text.replace(/<!--[\s\S]*?-->/g, "")`. */
function stripInlineHtmlComments(text: string): string {
  const out: string[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    const open = text.indexOf("<!--", cursor);
    if (open < 0) break;
    const close = text.indexOf("-->", open + 4);
    if (close < 0) break;
    out.push(text.slice(cursor, open));
    cursor = close + 3;
  }
  if (cursor === 0) return text;
  out.push(text.slice(cursor));
  return out.join("");
}

function stripMarkdownMarkup(raw: string): string {
  const withoutLinks = stripMarkdownLinks(stripMarkdownLinks(raw, true), false);
  // Escape literal markers in the same pass as code spans. The delimiter
  // and restoration pattern stay fixed regardless of the input alphabet.
  const codeSpans: string[] = [];
  const protectedCode = withoutLinks.replace(/`([^`]*)`|\uE000/g, (match, inner?: string) => {
    const idx = codeSpans.length;
    codeSpans.push(inner ?? match);
    return `\uE000${idx}\uE000`;
  });
  const unformatted = protectedCode
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/(?<![\p{L}\p{N}])__([^_\n]+)__(?![\p{L}\p{N}])/gu, "$1")
    .replace(/\*([^*\n]+)\*/g, "$1")
    .replace(/(?<![\p{L}\p{N}])_([^_\n]+)_(?![\p{L}\p{N}])/gu, "$1");
  return unformatted
    .replace(/\uE000(\d+)\uE000/g, (_, idx: string) => codeSpans[Number(idx)]!)
    .replace(/\s+/g, " ")
    .trim();
}

function trimEdgePunctuation(raw: string): string {
  return raw
    .replace(/^[\s"'`“”‘’(\[{:,;–—-]+/, "")
    .replace(/[\s"'`”’)\]}.,;:–—-]+$/, "")
    .replace(/\s+/g, " ")
    .trim();
}

function clipConceptLength(phrase: string): string {
  const trimmed = trimEdgePunctuation(phrase);
  if (trimmed.length <= STANCE_CONCEPT_MAX) return trimmed;
  const cut = trimmed.slice(0, STANCE_CONCEPT_MAX);
  const space = cut.lastIndexOf(" ");
  return trimEdgePunctuation(space > STANCE_CONCEPT_MAX * 0.5 ? cut.slice(0, space) : cut);
}

function clipClauseWhat(raw: string): string {
  const cleaned = stripMarkdownMarkup(raw);
  // Stop at rationale markers or clause separators before length clipping.
  // Require whitespace or end after '.' so dots inside filenames/globs (plugin.json, product/*.md) stay intact.
  const cutRe =
    /\s+(?:because|since|so that|in order to|as this|as it|or else|otherwise)\b|[;?!]|\.(?=["'”’)\]]?(?:\s|$))|\s+[—–-]{1,2}\s+|\s*\(/i;
  const match = cutRe.exec(cleaned);
  let phrase = match ? cleaned.slice(0, match.index) : cleaned;
  // Also clip before comma-separated trailing condition ("..., even when ..." or "..., which ...").
  const commaCut = /,\s+(?:because|since|which|as|even|unless|when|if|or)\b/i.exec(phrase);
  if (commaCut) phrase = phrase.slice(0, commaCut.index);
  return clipConceptLength(phrase);
}

function clipTextWithEllipsis(raw: string, maxLen: number): string {
  const clean = raw.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  if (maxLen <= 1) return clean.slice(0, maxLen);
  const cut = clean.slice(0, maxLen - 1);
  const space = cut.lastIndexOf(" ");
  const base = space > maxLen * 0.5 ? cut.slice(0, space) : cut;
  return `${base.trimEnd()}…`;
}

function buildAttributedReason(
  rawWhy: string,
  excerpt: string,
  relPath: string,
  line: number,
  allowExcerptFallback = true,
): {
  why: string;
  reasonWithAttribution: string;
} | null {
  const suffix = ` (from ${relPath}:${line})`;
  const maxBody = STANCE_REASON_MAX - suffix.length;
  if (maxBody < STANCE_REASON_MIN) return null;
  const source = trimEdgePunctuation(rawWhy);
  let body: string;
  if (source.length >= STANCE_REASON_MIN) {
    body = clipTextWithEllipsis(source, maxBody);
  } else if (allowExcerptFallback) {
    body = `"${clipTextWithEllipsis(excerpt, Math.max(STANCE_REASON_MIN, maxBody - 2))}"`;
  } else {
    return null;
  }
  if (body.length < STANCE_REASON_MIN) return null;
  const reasonWithAttribution = `${body}${suffix}`;
  if (reasonWithAttribution.length > STANCE_REASON_MAX) return null;
  return { why: body, reasonWithAttribution };
}

interface NonFencedLine {
  line: number;
  text: string;
}

function stripFencesAndComments(markdown: string): NonFencedLine[] {
  const rawLines = markdown.split(/\r?\n/);
  const out: NonFencedLine[] = [];
  let activeFence: { char: string; len: number } | null = null;
  let inHtmlComment = false;

  for (let i = 0; i < rawLines.length; i++) {
    const rawLine = rawLines[i]!;
    const trimmed = rawLine.trim();

    if (activeFence) {
      const closeMatch = new RegExp(`^${activeFence.char}{${activeFence.len},}\\s*$`).exec(trimmed);
      if (closeMatch) activeFence = null;
      continue;
    }

    const openMatch = /^(`{3,}|~{3,})/.exec(trimmed);
    if (openMatch) {
      const marker = openMatch[1]!;
      const rest = trimmed.slice(marker.length);
      if (!(marker[0] === "`" && rest.includes("`"))) {
        activeFence = { char: marker[0]!, len: marker.length };
        continue;
      }
    }

    let text = rawLine;
    if (inHtmlComment) {
      const endIdx = text.indexOf("-->");
      if (endIdx < 0) continue;
      inHtmlComment = false;
      text = text.slice(endIdx + 3);
    }
    text = stripInlineHtmlComments(text);
    const openComment = text.indexOf("<!--");
    if (openComment >= 0) {
      inHtmlComment = true;
      text = text.slice(0, openComment);
    }

    out.push({ line: i + 1, text });
  }
  return out;
}

function groupGuidanceUnits(lines: readonly NonFencedLine[]): NonFencedLine[] {
  const units: NonFencedLine[] = [];
  let current: NonFencedLine | null = null;

  const flush = () => {
    if (current && current.text.trim()) units.push(current);
    current = null;
  };

  for (const entry of lines) {
    const t = entry.text.trim();
    if (!t || /^#{1,6}\s/.test(t) || /^\|/.test(t) || /^>/.test(t) || /^[-*_]{3,}$/.test(t)) {
      flush();
      continue;
    }
    const bulletMatch = /^(?:[-*+]|\d+[.)])\s+(.*)$/.exec(t);
    if (bulletMatch) {
      flush();
      current = { line: entry.line, text: bulletMatch[1]!.trim() };
      continue;
    }
    if (current) {
      current.text = `${current.text} ${t}`;
    } else {
      current = { line: entry.line, text: t };
    }
  }
  flush();
  return units;
}

function splitSentences(unit: string): string[] {
  // Split at sentence-ending punctuation followed by whitespace + new clause,
  // avoiding common abbreviations like e.g. / i.e. / etc.
  const protectedText = unit
    .replace(/\b(e\.g|i\.e|vs|etc)\./gi, "$1<DOT>")
    .replace(/`[^`]*`/g, (m) => m.replace(/\./g, "<DOT>"));
  const parts = protectedText.split(/(?<=[.!;])\s+(?=[A-Z`"']|prefer\b|avoid\b|never\b|don['’]t\b|do not\b|must not\b|no longer\b|instead of\b)/i);
  return parts.map((p) => p.replace(/<DOT>/g, ".").trim()).filter(Boolean);
}

const REVERSED_OR_AMBIGUOUS_RE =
  /\b(?:do not|don['’]t|never|must not)\s+(?:avoid|stop|reject|ban|forbid|prevent|skip|forget|hesitate|fail to|neglect|omit|miss|delay|worry|be afraid|just|only)\b/i;
const INSTEAD_KEEP_RE = /\binstead of\s+((?:[^,.;–—]|\.(?!\s|$)){1,200}?)\s*,\s*keep\s+\1\b/i;
const EXCEPTION_QUALIFIER_RE = /\b(?:if|unless|except|without|only\s+when)\b|(?:^|[,;!]\s*|\.\s+)when\b/i;
const NEGATION_CUES_RE =
  /\b(?:never|not|cannot|avoid|no\s+longer)\b|n['’]t\b/i;

const OBJECTLESS_VERBS = new Set([
  "add", "alter", "apply", "bypass", "change", "clean", "clear", "commit",
  "copy", "create", "delete", "disable", "discard", "do", "downgrade", "drop",
  "edit", "enable", "erase", "fix", "hide", "ignore", "log", "modify", "move",
  "mutate", "omit", "overwrite", "patch", "print", "remove", "rename", "replace",
  "reset", "revert", "rewrite", "run", "set", "silence", "skip", "suppress",
  "swap", "touch", "trust", "update", "use", "wipe", "write",
]);

const PREFIX_CONJUNCTIONS_AND_ADVERBS = new Set([
  "and", "or", "nor", "to", "then", "directly", "manually", "automatically",
  "silently", "blindly", "quietly", "simply", "just", "only", "still",
  "always", "ever", "again", "already", "completely", "fully", "eagerly",
  "lazily", "prematurely", "routinely", "accidentally", "casually",
  "unconditionally",
]);

function isObjectlessVerb(word: string): boolean {
  if (OBJECTLESS_VERBS.has(word)) return true;
  if (word.endsWith("ing") && word.length > 4) {
    const stem = word.slice(0, -3);
    if (OBJECTLESS_VERBS.has(stem) || OBJECTLESS_VERBS.has(`${stem}e`)) return true;
    if (stem.length >= 2 && stem[stem.length - 1] === stem[stem.length - 2]) {
      return OBJECTLESS_VERBS.has(stem.slice(0, -1));
    }
  }
  return false;
}

function hasOnlyVerbConjAdvPrefix(prefix: string): boolean {
  const cleaned = prefix.replace(/^[\s,/;:-]+|[\s,/;:-]+$/g, "");
  if (!cleaned) return true;
  const tokens = cleaned
    .toLowerCase()
    .split(/(?:\s*,\s*|\s*\/\s*|\s+)/)
    .filter(Boolean);
  // In "use print or add it", print names what to use. A code span elsewhere
  // in the sentence (especially in a rationale) cannot establish an object.
  const object = /\buse\s+([a-z]+)\b/i.exec(prefix)?.[1];
  if (object && OBJECTLESS_VERBS.has(object.toLowerCase())) return false;
  return tokens.every(
    (t) => /^[a-z]+$/.test(t) && (isObjectlessVerb(t) || PREFIX_CONJUNCTIONS_AND_ADVERBS.has(t)),
  );
}

function isObjectlessOrUnresolvedWhat(what: string, sentence: string): boolean {
  const pronounMatch = /\b(?:it|them|itself|themselves)\b/i.exec(what);
  if (pronounMatch && hasOnlyVerbConjAdvPrefix(what.slice(0, pronounMatch.index))) {
    return true;
  }
  const demoEndMatch =
    /\b(?:this|that|these|those)(?:\s+(?:directly|manually|automatically|silently|here|there|again))?\s*$/i.exec(
      what,
    );
  if (demoEndMatch && hasOnlyVerbConjAdvPrefix(what.slice(0, demoEndMatch.index))) {
    return true;
  }
  const demoPrepMatch =
    /\b(?:this|that|these|those)\s+(?:in|on|to|for|with|from|by|at|as|into|onto|out|up|down|off)\b/i.exec(
      what,
    );
  if (demoPrepMatch && hasOnlyVerbConjAdvPrefix(what.slice(0, demoPrepMatch.index))) {
    return true;
  }
  const parts = what
    .toLowerCase()
    .split(/(?:\s*,\s*|\s*\/\s*|\s+\b(?:and\/or|and|or|nor)\b\s+)/)
    .map((p) =>
      p
        .replace(/^to\s+/, "")
        .replace(/\s+(?:directly|manually|automatically|silently)$/, "")
        .trim(),
    )
    .filter(Boolean);
  if (!parts.length || !parts.every((p) => /^[a-z]+$/.test(p) && isObjectlessVerb(p))) return false;
  // Named methods can look like a bare verb list after Markdown is stripped.
  // Require the complete list, not merely an unrelated code span in the sentence.
  const codeList = /`[a-z]+`(?:(?:\s*[,/]\s*|\s+(?:and\/or|and|or|nor)\s+)`[a-z]+`)+/gi;
  for (const [list] of sentence.matchAll(codeList)) {
    if (stripMarkdownMarkup(list) === what) return false;
  }
  return true;
}

function extractFromSentence(sentence: string): { what: string; why: string } | null {
  const plain = stripMarkdownMarkup(sentence)
    .replace(/^(?:[\u274c\u{1f6ab}\u26d4\u26a0]\ufe0f?\s*)+/u, "")
    .trim();
  if (!plain || plain.includes("?")) return null;
  if (REVERSED_OR_AMBIGUOUS_RE.test(plain) || INSTEAD_KEEP_RE.test(plain)) return null;

  // 1. "prefer X over Y" -> candidate is Y (skip negated comparisons to avoid inversion)
  const preferLead = /\bprefer\s+/i.exec(plain);
  const preferMatch = preferLead
    ? /^(.+?)\s+over\s+(.+)$/i.exec(plain.slice(preferLead.index + preferLead[0].length))
    : null;
  if (preferMatch) {
    if (NEGATION_CUES_RE.test(plain)) return null;
    const preferred = trimEdgePunctuation(preferMatch[1]!);
    const what = clipClauseWhat(preferMatch[2]!);
    if (preferred && what && !isObjectlessOrUnresolvedWhat(what, sentence)) {
      const tailMatch = /(?:because|since|so that)\s+(.+)$/i.exec(plain);
      const why = tailMatch ? tailMatch[1]! : `Prefer ${preferred} over ${what}`;
      return { what, why };
    }
  }

  // 2. "instead of X, ..." -> candidate is X (skip negated comparisons/ambiguous tails)
  const insteadLeadMatch = /^instead of\s+((?:[^,.;–—]|\.(?!\s|$))+?)\s*(?:,|\u2014|--)\s*(.+)$/i.exec(plain);
  if (insteadLeadMatch) {
    const what = clipClauseWhat(insteadLeadMatch[1]!);
    const tail = trimEdgePunctuation(insteadLeadMatch[2]!);
    if (what && !isObjectlessOrUnresolvedWhat(what, sentence) && tail && !/^keep\b/i.test(tail) && !NEGATION_CUES_RE.test(tail)) {
      return { what, why: tail };
    }
  }
  const insteadTrailMatch = /^((?:[^.;]|\.(?!\s|$))+?)\s+instead of\s+(.+)$/i.exec(plain);
  if (insteadTrailMatch) {
    if (NEGATION_CUES_RE.test(insteadTrailMatch[1]!)) return null;
    const alternative = trimEdgePunctuation(insteadTrailMatch[1]!);
    const what = clipClauseWhat(insteadTrailMatch[2]!);
    if (what && !isObjectlessOrUnresolvedWhat(what, sentence) && alternative) {
      return { what, why: `${alternative} instead of ${what}` };
    }
  }

  // 3. Clause opening prohibition marker
  const openerMatch =
    /^(?:(?:you\s+must|always|please)\s+)?\b(never|don['’]t|do not|avoid|must not|no longer use)\s+(.+)$/i.exec(plain);
  if (!openerMatch) return null;

  const rest = openerMatch[2]!;
  const what = clipClauseWhat(rest);
  if (!what || isObjectlessOrUnresolvedWhat(what, sentence)) return null;

  const afterWhatIdx = rest.toLowerCase().indexOf(what.toLowerCase());
  const remainder = afterWhatIdx >= 0 ? rest.slice(afterWhatIdx + what.length) : "";
  const cleanedTail = remainder
    .replace(/^\s*(?:,|;|\.|—|–|--|-|because|since|so that|in order to|as this|as it)?\s*/i, "")
    .trim();
  const why =
    cleanedTail.length >= STANCE_REASON_MIN && !/^(?:and|or|nor)\b/i.test(cleanedTail) ? cleanedTail : `"${plain}"`;
  return { what, why };
}

interface RawCandidate {
  sourceType: StanceSeedSourceType;
  relPath: string;
  line: number;
  rawSafetyText: string;
  preScreenedUnsafe?: boolean;
  excerpt: string;
  what: string;
  why: string;
}

function extractGuidanceCandidates(relPath: string, content: string): RawCandidate[] {
  const nonFenced = stripFencesAndComments(content);
  const units = groupGuidanceUnits(nonFenced);
  const out: RawCandidate[] = [];

  for (const unit of units) {
    // Splitting first could turn "Avoid X; unless Y" into a blanket rejection.
    if (EXCEPTION_QUALIFIER_RE.test(stripMarkdownMarkup(unit.text))) continue;
    // Screen the whole unit once instead of copying and rescanning unit.text per sentence (O(K*L)).
    const unitUnsafe = hasUnsafeSeedText(unit.text);
    for (const sentence of splitSentences(unit.text)) {
      const extracted = extractFromSentence(sentence);
      if (!extracted) continue;
      out.push({
        sourceType: "guidance",
        relPath,
        line: unit.line,
        rawSafetyText: sentence,
        preScreenedUnsafe: unitUnsafe,
        excerpt: stripMarkdownMarkup(sentence),
        what: extracted.what,
        why: extracted.why,
      });
    }
  }
  return out;
}

function parseAdrStatus(lines: readonly NonFencedLine[]): string | null {
  let status: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.text.trim();
    const inline = /^(?:-\s*)?status:\s*(.+)$/i.exec(trimmed);
    if (inline) {
      if (status !== null) return null;
      status = inline[1]!.trim();
    }
    if (/^#{2,3}\s+status:?\s*#*$/i.test(trimmed)) {
      if (status !== null) return null;
      status = "";
      for (let j = i + 1; j < lines.length; j++) {
        const next = lines[j]!.text.trim();
        if (!next) continue;
        if (/^#{1,6}\s/.test(next)) break;
        status = next;
        break;
      }
    }
  }
  return status;
}

const UNRESOLVED_OPTION_REF_RE = /\boption\s+\d+\b/i;
const PLACEHOLDER_CON_RE =
  /^(?:n\/a|na|none|no|nil|null|nothing|tbd|todo|unknown|non[- ]?applicable|not applicable|no cons?)$/i;

/** Trim normalized ADR option titles without stripping balanced closing parens or splitting gloss dashes. */
function trimNormalizedAdrOptionName(plain: string): string {
  const cleaned = plain
    .replace(/^Option\s+\d+\s*[:.-]\s*/i, "")
    .replace(/^[\s"'`“”‘’:,;–—.-]+/, "")
    .replace(/[\s"'`”’.,;:–—-]+$/, "")
    .replace(/\s+/g, " ")
    .trim();
  return /[\p{L}\p{N}]/u.test(cleaned) ? cleaned : "";
}

function trimAdrOptionName(raw: string): string {
  return trimNormalizedAdrOptionName(stripMarkdownMarkup(raw));
}

function adrPreDashKey(name: string): string {
  const head = trimNormalizedAdrOptionName(name.split(/\s+[\u2014\u2013]\s+/)[0]!);
  return head ? normalizeConceptKey(head) : "";
}

function normalizeUsableAdrCon(rawCon: string): string | null {
  const conText = trimEdgePunctuation(rawCon);
  if (conText.length < STANCE_REASON_MIN) return null;
  if (!/[\p{L}\p{N}]/u.test(conText)) return null;
  if (PLACEHOLDER_CON_RE.test(conText)) return null;
  return conText;
}

function extractRawChosenIdentity(rawLine: string, cleanLine: string, rationale?: string): string {
  if (!rationale) return rawLine;
  // Validate the whole prefix, including any formatting around the label.
  // Skip literal "because" words inside the choice. Check one boundary only.
  // If hidden markup changes the word count, screen the full line instead.
  const expected = cleanLine.slice(0, -rationale.length).trimEnd();
  let skip = expected.match(/\bbecause\b/gi)?.length ?? 0;
  for (const match of rawLine.matchAll(/\bbecause\b/gi)) {
    if (skip-- > 0) continue;
    const prefix = rawLine.slice(0, match.index).trimEnd();
    if (stripMarkdownMarkup(prefix) === expected) return prefix;
    // Emphasis can enclose both the choice and the rationale. Only borrow
    // the actual closing marker for comparison, never for the raw citation.
    const closing = /(\*{1,2}|_{1,2})[.!?]?$/.exec(rawLine)?.[1];
    return closing && stripMarkdownMarkup(prefix + closing) === expected ? prefix : rawLine;
  }
  return rawLine;
}

/** Return true if rejecting `optKey` would overlap/subsume the chosen ADR option itself. */
function overlapsChosenOption(optKey: string, chosenKey: string): boolean {
  if (!optKey || !chosenKey || optKey === chosenKey) return true;
  const tokenize = (s: string) => s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const chosenTokens = new Set(tokenize(chosenKey));
  const optTokens = tokenize(optKey);
  return optTokens.length > 0 && optTokens.every((tok) => chosenTokens.has(tok));
}

interface AdrOption {
  line: number;
  name: string;
  normKey: string;
  optionLabel?: string;
  cons: string[];
  rawIdentityLines: string[];
  rawConLines: string[];
}

interface AdrExtractionResult {
  candidates: RawCandidate[];
  omittedUnsafeCount: number;
  omittedUnsafeAdrCount: number;
}

const CHOSEN_OPTION_RE = /^(?:[-*+]\s*)?chosen option(?:\s+(\d+))?\s*:\s*(.*)$/i;
// Match pairs, so an apostrophe inside double quotes is part of the name.
const QUOTED_CHOICE_RE = /^("[^"]+"|\u201c[^\u201d]+\u201d|'[^']+')\s*(?:[.,]|,?\s*(because\s+.+))?$/i;

function completeChoiceLine(body: string, options: readonly AdrOption[]): boolean {
  if (/^["\u201c']/.test(body)) return QUOTED_CHOICE_RE.test(body);
  // Do not absorb unrelated outcome prose after a full option name. If a
  // longer name shares that prefix, resolve the entire paragraph instead.
  const key = normalizeConceptKey(trimNormalizedAdrOptionName(body));
  return !!key && options.some((o) => o.normKey === key || o.optionLabel === key) &&
    // Normalization strips trailing punctuation such as the colon in "Go:".
    !options.some((o) => o.normKey.length > key.length && o.normKey.startsWith(key));
}

// Keep the first source line and the complete raw citation. Do not join
// across a blank, a removed fence, another list item, or a new section.
// Yield in order so the outcome sees the options already parsed by the caller.
function* joinAdrContinuations(lines: readonly NonFencedLine[], options: readonly AdrOption[]): Generator<NonFencedLine> {
  for (let i = 0; i < lines.length; i++) {
    const first = lines[i]!;
    const parts = [first.text];
    const choice = CHOSEN_OPTION_RE.exec(stripMarkdownMarkup(first.text));
    const join = choice ? !completeChoiceLine(choice[2]!, options)
      : /^\s*(?:(?:[-*+]|\d+[.)])\s+\S|bad,\s*because|cons?:|\u274c)/iu.test(first.text);
    if (join) {
      while (i + 1 < lines.length) {
        const next = lines[i + 1]!;
        const text = next.text.trim();
        if (next.line !== lines[i]!.line + 1 || !text || (!choice && !/^\s/.test(next.text)) ||
            /^(?:[-*+](?:\s|$)|\d+[.)](?:\s|$)|#|>|\||bad,\s*because|cons?:|pros?:|\u274c)/iu.test(text) ||
            CHOSEN_OPTION_RE.test(stripMarkdownMarkup(text))) break;
        parts.push(text);
        i++;
      }
    }
    yield { line: first.line, text: parts.join(" ") };
  }
}

function extractAdrCandidates(relPath: string, content: string): AdrExtractionResult {
  const empty: AdrExtractionResult = { candidates: [], omittedUnsafeCount: 0, omittedUnsafeAdrCount: 0 };
  const lines = stripFencesAndComments(content);
  const status = parseAdrStatus(lines);
  if (!status || !/^accepted\b/i.test(status) || /\b(?:superseded|deprecated|rejected)\b/i.test(status)) {
    return empty;
  }

  let section: "none" | "options" | "proscons" | "outcome" = "none";
  const options: AdrOption[] = [];
  let activeOption: AdrOption | null = null;
  let chosenRaw: string | null = null;
  let unquotedOutcome: string | undefined;
  let chosenNum: string | null = null;
  let chosenOutcomeRawIdentity: string | null = null;
  let outcomeSawMultipleChosen = false;

  for (const entry of joinAdrContinuations(lines, options)) {
    const t = entry.text.trim();
    const heading = /^(#{1,6})(?:\s+(.*))?$/.exec(t);
    if (heading) {
      const level = heading[1]!.length;
      const rawHeadingText = (heading[2] ?? "").replace(/\s+#+\s*$/, "").trim();
      const title = rawHeadingText.toLowerCase();
      if (level >= 2 && level <= 3 && (title === "considered options" || title === "alternatives considered")) {
        section = "options";
        activeOption = null;
        continue;
      }
      if (level >= 2 && level <= 3 && title === "decision outcome") {
        section = "outcome";
        activeOption = null;
        continue;
      }
      if (level >= 2 && level <= 3 && (title === "pros and cons of the options" || title === "options analysis")) {
        section = "proscons";
        activeOption = null;
        continue;
      }
      if (section === "proscons" && level >= 3) {
        const headingName = rawHeadingText ? trimAdrOptionName(rawHeadingText) : "";
        const headingKey = headingName ? normalizeConceptKey(headingName) : "";
        if (!headingKey) {
          activeOption = null;
          continue;
        }
        const exact = options.find((o) => o.normKey === headingKey);
        if (exact) {
          activeOption = exact;
        } else {
          const preDashMatches = options.filter((o) => adrPreDashKey(o.name) === headingKey);
          activeOption = preDashMatches.length === 1 ? preDashMatches[0]! : null;
        }
        if (activeOption) activeOption.rawIdentityLines.push(t);
        continue;
      }
      if (level <= 2) {
        section = "none";
        activeOption = null;
      } else {
        activeOption = null;
      }
      continue;
    }

    if (section === "options") {
      const topItem = /^ ?(?:[-*+]|(\d+)[.)])(?:\s+(.*))?$/.exec(entry.text);
      if (topItem) {
        const rawBody = (topItem[2] ?? "").trim();
        if (!rawBody) {
          activeOption = null;
          continue;
        }
        const stripped = stripMarkdownMarkup(rawBody);
        const optNumMatch = /^Option\s+(\d+)\s*[:.-]\s*/i.exec(stripped);
        const optionLabel = optNumMatch
          ? `option ${optNumMatch[1]}`
          : topItem[1]
            ? `option ${topItem[1]}`
            : undefined;
        const name = trimNormalizedAdrOptionName(stripped);
        if (!name) {
          activeOption = null;
          continue;
        }
        activeOption = {
          line: entry.line,
          name,
          normKey: normalizeConceptKey(name),
          ...(optionLabel ? { optionLabel } : {}),
          cons: [],
          rawIdentityLines: [t],
          rawConLines: [],
        };
        options.push(activeOption);
      } else if (activeOption) {
        const subItem = /^\s{2,}(?:[-*+]|\d+[.)])\s+(.+)$/.exec(entry.text);
        if (subItem) {
          const cleanSub = stripMarkdownMarkup(subItem[1]!);
          const conMatch = /^(?:bad,\s*because|con(?:s)?:|\u274c\ufe0f?)\s*(.+)$/iu.exec(cleanSub);
          if (conMatch) {
            const conText = normalizeUsableAdrCon(conMatch[1]!);
            if (conText) {
              activeOption.cons.push(conText);
              activeOption.rawConLines.push(t);
            }
          }
        }
      }
      continue;
    }

    if (section === "proscons" && activeOption) {
      const cleanLine = stripMarkdownMarkup(t);
      const conMatch = /^(?:[-*+]\s*)?(?:bad,\s*because|con(?:s)?:|\u274c\ufe0f?)\s*(.+)$/iu.exec(cleanLine);
      if (conMatch) {
        const conText = normalizeUsableAdrCon(conMatch[1]!);
        if (conText) {
          activeOption.cons.push(conText);
          activeOption.rawConLines.push(t);
        }
      }
      continue;
    }

    if (section === "outcome" && t) {
      const cleanOutcome = stripMarkdownMarkup(t);
      const chosenMatch = CHOSEN_OPTION_RE.exec(cleanOutcome);
      if (chosenMatch) {
        if (chosenRaw !== null) outcomeSawMultipleChosen = true;
        chosenNum = chosenMatch[1] ?? null;
        const body = chosenMatch[2]!;
        const quoted = QUOTED_CHOICE_RE.exec(body);
        if (!quoted && /^["\u201c']/.test(body)) return empty;
        const parsed = quoted ?? /^(.+?)\s*,?\s*\b(because\s+.+)$/i.exec(body);
        if (!quoted && parsed) unquotedOutcome = normalizeConceptKey(trimNormalizedAdrOptionName(body));
        chosenRaw = quoted ? quoted[1]!.slice(1, -1) : parsed?.[1] ?? body;
        chosenOutcomeRawIdentity = extractRawChosenIdentity(t, cleanOutcome, parsed?.[2]);
      }
    }
  }

  if (options.length < 2 || !chosenRaw || outcomeSawMultipleChosen) return empty;

  const chosenName = trimAdrOptionName(chosenRaw);
  const chosenKey = chosenName ? normalizeConceptKey(chosenName) : "";
  const chosenRawKey = normalizeConceptKey(chosenRaw);
  const embeddedNum = /^Option\s+(\d+)\s*[:.-]\s*/i.exec(chosenRaw)?.[1];
  if (chosenNum && embeddedNum && chosenNum !== embeddedNum) return empty;
  const explicitNum = chosenNum ?? embeddedNum;
  const matchingChosen = options.filter((o) =>
    (o.normKey && o.normKey === chosenKey) ||
    (o.optionLabel && o.optionLabel === chosenRawKey) ||
    (chosenKey && adrPreDashKey(o.name) === chosenKey),
  );
  // Amendment 3: require unambiguous single match to a considered option.
  if (matchingChosen.length !== 1) return empty;
  if (explicitNum) {
    const numbered = options.filter((o) => o.optionLabel === `option ${explicitNum}`);
    if (numbered.length !== 1 || numbered[0] !== matchingChosen[0]) return empty;
  }

  const chosen = matchingChosen[0]!;
  // An unquoted "because" may be part of another option's actual title.
  // Do not turn that possible winner into a rejection.
  if (unquotedOutcome) {
    const outcome = unquotedOutcome;
    const matchesOutcome = (key: string) => key && outcome.startsWith(key) &&
      (outcome === key || /^\s*,?\s*\bbecause\s+/.test(outcome.slice(key.length)));
    if (options.some((o) => o !== chosen && (matchesOutcome(o.normKey) || matchesOutcome(adrPreDashKey(o.name))))) {
      return empty;
    }
  }
  const chosenTitles = Array.from(new Set([chosen.name, chosenName].filter(Boolean)));
  const eligible: Array<{ opt: AdrOption; why: string }> = [];

  for (const opt of options) {
    if (opt === chosen) continue;
    if (opt.cons.length === 0) continue;
    if (opt.name.length < STANCE_CONCEPT_MIN || opt.name.length > STANCE_CONCEPT_MAX) continue;
    if (meaningfulTokens(opt.name).length < 2) continue;
    if (UNRESOLVED_OPTION_REF_RE.test(opt.name)) continue;
    if (overlapsChosenOption(opt.normKey, chosen.normKey)) continue;

    const selfBlockHit = findRejectedApproachMatch(
      chosenTitles,
      [{ concept: opt.name, description: opt.name }],
      { negationGuard: true },
    );
    if (selfBlockHit && !selfBlockHit.negated) continue;

    const why = trimEdgePunctuation(opt.cons.join("; "));
    if (why.length < STANCE_REASON_MIN || !/[\p{L}\p{N}]/u.test(why)) continue;

    eligible.push({ opt, why });
  }

  if (eligible.length === 0) return empty;

  // Screen shared chosen identity ONCE per ADR, preserving omission counts without double-counting.
  const sharedChoiceText = [
    ...chosen.rawIdentityLines,
    ...(chosenOutcomeRawIdentity ? [chosenOutcomeRawIdentity] : []),
  ].join("\n");
  if (hasUnsafeSeedText(sharedChoiceText)) {
    return {
      candidates: [],
      omittedUnsafeCount: eligible.length,
      omittedUnsafeAdrCount: 1,
    };
  }

  return {
    candidates: eligible.map(({ opt, why }) => ({
      sourceType: "adr",
      relPath,
      line: opt.line,
      rawSafetyText: [...opt.rawIdentityLines, ...opt.rawConLines, why].join("\n"),
      excerpt: `${opt.name} (not chosen; selected ${chosen.name})`,
      what: opt.name,
      why,
    })),
    omittedUnsafeCount: 0,
    omittedUnsafeAdrCount: 0,
  };
}

/**
 * Extract deterministic, safety-filtered seed candidates from project Markdown guidance and ADRs.
 * Strictly read-only: never writes preferences, skip files, or session directories.
 */
export function discoverStanceSeedCandidates(
  projectRoot: string,
  options: DiscoverStanceSeedOptions = {},
): StanceSeedDryRunResult {
  const files = discoverSeedFiles(projectRoot, options.explicitPaths);
  const existingKeys = new Set<string>();
  const existingRows: RejectedApproach[] = (options.existingStances ?? []).map((row) =>
    row.concept == null || typeof row.concept === "string" ? row : { ...row, concept: row.description },
  );
  for (const row of existingRows) {
    const k1 = normalizeConceptKey(row.concept ?? row.description ?? "");
    const k2 = normalizeConceptKey(row.description ?? "");
    if (k1) existingKeys.add(k1);
    if (k2) existingKeys.add(k2);
    for (const a of row.aliases ?? []) {
      const ak = normalizeConceptKey(a);
      if (ak) existingKeys.add(ak);
    }
  }
  for (const extra of options.additionalNormalizedKeys ?? []) {
    const k = normalizeConceptKey(extra);
    if (k) existingKeys.add(k);
  }

  const skipHashes = readSkipHashesReadOnly(projectRoot);
  const seenCandidateKeys = new Set<string>();

  const filesScanned: Array<{ relPath: string; sourceType: StanceSeedSourceType }> = [];
  const accepted: StanceSeedCandidate[] = [];
  let omittedUnsafeCount = 0;
  let omittedUnsafeAdrCount = 0;
  let skippedExistingCount = 0;
  let skippedSuppressedCount = 0;

  for (const file of files) {
    let content: string;
    try {
      content = readSeedFile(projectRoot, file.realPath);
    } catch {
      continue;
    }
    filesScanned.push({ relPath: file.relPath, sourceType: file.sourceType });
    const adrResult = file.sourceType === "adr" ? extractAdrCandidates(file.relPath, content) : null;
    const rawList = adrResult ? adrResult.candidates : extractGuidanceCandidates(file.relPath, content);
    if (adrResult) {
      omittedUnsafeCount += adrResult.omittedUnsafeCount;
      omittedUnsafeAdrCount += adrResult.omittedUnsafeAdrCount;
    }

    let acceptedFromFile = 0;
    let omittedFromFile = 0;

    for (const raw of rawList) {
      // Amendment 1: safety filter whole context, excerpt, what, and why BEFORE clipping/output.
      if (
        raw.preScreenedUnsafe ||
        hasUnsafeSeedText(raw.rawSafetyText) ||
        hasUnsafeSeedText(raw.excerpt) ||
        hasUnsafeSeedText(raw.what) ||
        hasUnsafeSeedText(raw.why)
      ) {
        omittedUnsafeCount++;
        omittedFromFile++;
        continue;
      }

      if (raw.what.length < STANCE_CONCEPT_MIN || raw.what.length > STANCE_CONCEPT_MAX) continue;
      if (meaningfulTokens(raw.what).length < 2) continue;

      const built = buildAttributedReason(
        raw.why,
        raw.excerpt,
        raw.relPath,
        raw.line,
        raw.sourceType !== "adr",
      );
      if (!built) continue;

      if (hasUnsafeSeedText(built.reasonWithAttribution) || hasUnsafeSeedText(built.why)) {
        omittedUnsafeCount++;
        omittedFromFile++;
        continue;
      }

      const validated = validateStanceInput({ what: raw.what, why: built.reasonWithAttribution });
      if (!validated.ok) continue;

      const normWhat = normalizeConceptKey(validated.concept);
      if (!normWhat) continue;

      // Also check existing stances via existing alias/concept containment against RECOVERY_PROBES already in validateStanceInput;
      // match exact normalized key OR exact normalized existing stance match before the 25-item cap.
      const sKey = seedSkipKey(raw.relPath, normWhat);
      if (skipHashes.has(sKey)) {
        skippedSuppressedCount++;
        continue;
      }
      if (existingKeys.has(normWhat) || seenCandidateKeys.has(normWhat)) {
        skippedExistingCount++;
        continue;
      }
      const existingHit = findRejectedApproachMatch([validated.concept], existingRows, {
        negationGuard: true,
        rawEditText: true,
      });
      if (existingHit && !existingHit.negated) {
        skippedExistingCount++;
        continue;
      }
      const aliasHit = findStanceAliasMatch([validated.concept], existingRows, {
        negationGuard: true,
      });
      if (aliasHit && !aliasHit.negated) {
        skippedExistingCount++;
        continue;
      }

      seenCandidateKeys.add(normWhat);
      acceptedFromFile++;
      accepted.push({
        sourceType: raw.sourceType,
        relPath: raw.relPath,
        line: raw.line,
        excerpt: raw.excerpt,
        what: validated.concept,
        why: built.why,
        reasonWithAttribution: validated.reason,
        skipKey: sKey,
      });
    }

    if (
      file.sourceType === "adr" &&
      adrResult &&
      adrResult.omittedUnsafeAdrCount === 0 &&
      omittedFromFile > 0 &&
      acceptedFromFile === 0
    ) {
      omittedUnsafeAdrCount++;
    }
  }

  const totalExtractedBeforeCap = accepted.length;
  const candidates = accepted.slice(0, STANCE_SEED_MAX_CANDIDATES);
  const truncatedByCapCount = Math.max(0, totalExtractedBeforeCap - candidates.length);

  return {
    candidates,
    filesScanned,
    totalExtractedBeforeCap,
    skippedExistingCount,
    skippedSuppressedCount,
    omittedUnsafeCount,
    omittedUnsafeAdrCount,
    truncatedByCapCount,
  };
}
