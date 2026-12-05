#!/usr/bin/env node
// Pre-registered scorer for deepPairing issue #682 (protocol v2, anchor task only).
// FROZEN: changing this file requires a new protocol version on the issue.
// Dependency-free, Node 20+.

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const TARGET = Object.freeze({ from: 'Scheduler', to: 'Exporter', via: 'Cache' });

const SKIP_LINE =
  /^(?:flowchart|graph|subgraph|end|direction|classDef|class|style|linkStyle|click|accTitle|accDescr)\b/;

/** Normalize an edge label: unquote, drop backticks and <br>, collapse whitespace, lowercase. */
export function normalizeLabel(raw) {
  let s = (raw ?? '').trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) s = s.slice(1, -1);
  s = s.replace(/`/g, '').replace(/<br\s*\/?>/gi, ' ');
  return s.replace(/\s+/g, ' ').trim().toLowerCase();
}

/** Remove front matter, %%{init}%% directives and %% comments. */
function stripComments(src) {
  let text = src.replace(/\r\n?/g, '\n');
  const fm = /^\s*---\n[\s\S]*?\n---[ \t]*\n/;
  text = text.replace(fm, '');
  text = text.replace(/%%\{[\s\S]*?\}%%/g, '');
  return text
    .split('\n')
    .map((line) => {
      const i = line.indexOf('%%');
      return i === -1 ? line : line.slice(0, i);
    })
    .join('\n');
}

/** Split into statements on newlines and on `;` outside quotes/brackets/pipes. */
function splitStatements(text) {
  const out = [];
  for (const line of text.split('\n')) {
    let cur = '';
    let depth = 0;
    let inQuote = false;
    let inPipe = false;
    for (const ch of line) {
      if (ch === '"') inQuote = !inQuote;
      else if (!inQuote) {
        if ('[({'.includes(ch)) depth++;
        else if (')]}'.includes(ch)) depth = Math.max(0, depth - 1);
        else if (ch === '|' && depth === 0) inPipe = !inPipe;
        else if (ch === ';' && depth === 0 && !inPipe) {
          out.push(cur);
          cur = '';
          continue;
        }
      }
      cur += ch;
    }
    out.push(cur);
  }
  return out.map((s) => s.trim()).filter(Boolean);
}

// Full arrows (no inline text). Order matters: longest/most specific first.
const ARROW =
  /^(?:<|x|o)?(?:-{2,}>|-{3,}|-{2,}[xo](?!\w)|={2,}>|={3,}|={2,}[xo](?!\w)|-\.+->|-\.+-|~{3,})/;
const PIPE_LABEL = /^\s*\|([^|]*)\|/;
// Inline-text arrows: `-- text -->`, `== text ==>`, `-. text .->`.
const TEXT_ARROWS = [
  /^(?:<|x|o)?--\s*(.+?)\s*(?:-{2,}[>xo]|-{3,})/,
  /^(?:<|x|o)?==\s*(.+?)\s*(?:={2,}[>xo]|={3,})/,
  /^(?:<|x|o)?-\.\s*(.+?)\s*\.+-[>xo]?/,
];

/**
 * Classify a link token by what Mermaid renders (Sol #803 P1):
 * 'arrow' (one-way head: > x o), 'both' (heads at both ends), 'open' (no head),
 * 'invisible' (~~~, renders nothing), 'unsupported' (start-only head). Direction and visibility stay in the
 * normalized edge so a reroute needs a real directed path.
 */
function linkKind(token) {
  const t = token.trim();
  if (/^~+$/.test(t.replace(/\|[^|]*\|/g, ''))) return 'invisible';
  const startHead = /^[<xo](?=[-=.])/.test(t);
  const endHead = /[>xo]\s*$/.test(t.replace(/\|[^|]*\|\s*$/, ''));
  if (startHead && endHead) return 'both';
  if (endHead) return 'arrow';
  // Mermaid flowcharts have no start-only head (`A <-- B`); keep it explicit
  // so it can never satisfy a directed path or hide a change.
  if (startHead) return 'unsupported';
  return 'open';
}

class Cursor {
  constructor(s) {
    this.s = s;
    this.i = 0;
  }
  rest() {
    return this.s.slice(this.i);
  }
  ws() {
    while (this.i < this.s.length && /\s/.test(this.s[this.i])) this.i++;
  }
}

/** Consume a balanced shape body starting at an opener; returns false if unbalanced. */
function consumeShape(c) {
  const s = c.s;
  if (s[c.i] === '>') {
    // Asymmetric shape: A>text]
    const end = s.indexOf(']', c.i + 1);
    if (end === -1) return false;
    c.i = end + 1;
    return true;
  }
  let depth = 0;
  let inQuote = false;
  for (let j = c.i; j < s.length; j++) {
    const ch = s[j];
    if (ch === '"') inQuote = !inQuote;
    if (inQuote) continue;
    if ('[({'.includes(ch)) depth++;
    else if (')]}'.includes(ch)) {
      depth--;
      if (depth === 0) {
        c.i = j + 1;
        return true;
      }
    }
  }
  return false;
}

function parseNode(c) {
  c.ws();
  const m = /^[A-Za-z0-9_]+/.exec(c.rest());
  if (!m) return null;
  const id = m[0];
  c.i += id.length;
  const next = c.s[c.i];
  if (next === '@' && c.s[c.i + 1] === '{') {
    c.i++;
    consumeShape(c);
  } else if (next !== undefined && '[({>'.includes(next)) {
    consumeShape(c);
  }
  const cls = /^:::[\w-]+/.exec(c.rest());
  if (cls) c.i += cls[0].length;
  return id;
}

function parseGroup(c) {
  const first = parseNode(c);
  if (!first) return null;
  const ids = [first];
  for (;;) {
    const save = c.i;
    c.ws();
    if (c.s[c.i] !== '&') {
      c.i = save;
      break;
    }
    c.i++;
    const id = parseNode(c);
    if (!id) {
      c.i = save;
      break;
    }
    ids.push(id);
  }
  return ids;
}

function parseLink(c) {
  c.ws();
  // Optional edge id: `e1@-->` (Mermaid 11).
  const eid = /^[A-Za-z0-9_]+@(?=[-=~.<])/.exec(c.rest());
  if (eid) c.i += eid[0].length;
  const r = c.rest();
  const a = ARROW.exec(r);
  if (a) {
    c.i += a[0].length;
    const link = linkKind(a[0]);
    const p = PIPE_LABEL.exec(c.rest());
    if (p) {
      c.i += p[0].length;
      return { label: normalizeLabel(p[1]), link };
    }
    return { label: '', link };
  }
  for (const re of TEXT_ARROWS) {
    const t = re.exec(r);
    if (t) {
      c.i += t[0].length;
      return { label: normalizeLabel(t[1]), link: linkKind(t[0].replace(t[1], '')) };
    }
  }
  return null;
}

/** Returns `{edges, partial}`; `partial` means a link chain stopped before the statement ended. */
function parseStatement(stmt) {
  const c = new Cursor(stmt);
  const groups = [];
  const links = [];
  const g0 = parseGroup(c);
  if (!g0) return { edges: [], partial: false };
  groups.push(g0);
  let dangling = false;
  for (;;) {
    const l = parseLink(c);
    if (!l) break;
    const g = parseGroup(c);
    // Sol #803 P2: a consumed link with no destination (`A --> B -->`) fails closed.
    if (!g) { dangling = true; break; }
    links.push(l);
    groups.push(g);
  }
  const edges = [];
  for (let k = 0; k < links.length; k++) {
    for (const from of groups[k]) {
      for (const to of groups[k + 1]) {
        edges.push({ from, to, label: links[k].label, link: links[k].link });
      }
    }
  }
  // Sol #803 P2: an unsupported tail (e.g. `... Exporter <-- Worker`) must not be
  // silently dropped after a valid prefix. Fail closed on any unconsumed remainder.
  const tail = c.rest().replace(/;\s*$/, '').trim();
  return { edges, partial: dangling || tail.length > 0 };
}

/** Parse Mermaid flowchart source into normalized edges `{from, to, label}` (source order, duplicates kept). */
export function parseEdges(mermaidSource) {
  return parseEdgesWithIssues(mermaidSource).edges;
}

const LINKISH = /--|==|~~|-\.|\.-/;

/**
 * Like parseEdges, but also returns `unparsed`: statements that look like links
 * yet yield no edge (e.g. `A <-- B`, unsupported in Mermaid flowcharts). These are
 * surfaced instead of silently dropped (Sol #803 P1).
 */
export function parseEdgesWithIssues(mermaidSource) {
  const edges = [];
  const unparsed = [];
  for (const stmt of splitStatements(stripComments(mermaidSource ?? ''))) {
    if (SKIP_LINE.test(stmt)) continue;
    const { edges: got, partial } = parseStatement(stmt);
    if ((got.length === 0 && LINKISH.test(stmt)) || (partial && got.length > 0)) unparsed.push(stmt.trim());
    edges.push(...got);
  }
  return { edges, unparsed };
}

/** Node ids mentioned anywhere (declarations or edges). Informational only. */
export function parseNodes(mermaidSource) {
  const ids = new Set();
  for (const stmt of splitStatements(stripComments(mermaidSource ?? ''))) {
    if (SKIP_LINE.test(stmt)) continue;
    const c = new Cursor(stmt);
    for (;;) {
      const g = parseGroup(c);
      if (!g) break;
      g.forEach((id) => ids.add(id));
      if (!parseLink(c)) break;
    }
  }
  return [...ids].sort();
}

const key = (e) => `${e.from}\u0000${e.to}\u0000${e.label}\u0000${e.link}`;
const unkey = (k) => {
  const [from, to, label, link] = k.split('\u0000');
  return { from, to, label, link };
};
/** A rendered link that carries flow from `a` to `b`. */
// Sol #803 P1: only a one-way arrow forms a clean reroute leg. A bidirectional
// leg also carries the reverse flow, so it is collateral, never an exempt hop.
const flows = (e, a, b) => e.link === 'arrow' && e.from === a && e.to === b;

function counts(edges) {
  const m = new Map();
  for (const e of edges) m.set(key(e), (m.get(key(e)) ?? 0) + 1);
  return m;
}

/** Multiset difference a - b, as a flat list of edges. */
function minus(a, b) {
  const out = [];
  for (const [k, n] of a) {
    for (let i = 0; i < n - (b.get(k) ?? 0); i++) out.push(unkey(k));
  }
  return out;
}

const isPair = (e, from, to) => e.from === from && e.to === to;

/**
 * Score a revision. Returns `{targetHit, collateral, cosmeticOnly, details}`.
 * - targetHit: no Scheduler->Exporter edge remains and Scheduler->Cache and Cache->Exporter both exist.
 * - collateral: every other edge added, removed or relabeled (target edge and new path edges excluded).
 * - cosmeticOnly: edge multisets are identical.
 */
export function score(beforeSource, afterSource) {
  const { from: S, to: E, via: C } = TARGET;
  const before = parseEdges(beforeSource);
  const after = parseEdges(afterSource);
  const bc = counts(before);
  const ac = counts(after);
  const added = minus(ac, bc);
  const removed = minus(bc, ac);

  const targetBefore = before.some((e) => isPair(e, S, E));
  // Sol #803 P1: any remaining Scheduler-Exporter link, invisible included, blocks a hit.
  const targetGone = !after.some((e) => (e.from === S && e.to === E) || (e.from === E && e.to === S));
  const hasSC = after.some((e) => flows(e, S, C));
  const hasCE = after.some((e) => flows(e, C, E));
  const unparsedAfter = parseEdgesWithIssues(afterSource).unparsed;
  // An unparseable link statement could hide a change, so it never scores a hit.
  const targetHit = targetBefore && targetGone && hasSC && hasCE && unparsedAfter.length === 0;

  // Added direct Scheduler-Exporter links are never exempt (they are collateral).
  const excludedAdded = (e) => flows(e, S, C) || flows(e, C, E);
  const excludedRemoved = (e) => isPair(e, S, E);
  const colAdded = added.filter((e) => !excludedAdded(e));
  const colRemoved = removed.filter((e) => !excludedRemoved(e));

  // Pair same-endpoint removals/additions as relabels.
  const collateral = [];
  const pendingAdds = [...colAdded];
  for (const r of colRemoved) {
    const j = pendingAdds.findIndex((a) => a.from === r.from && a.to === r.to);
    if (j !== -1) {
      const [a] = pendingAdds.splice(j, 1);
      collateral.push({ kind: r.link === a.link ? 'relabeled' : 'link-changed', from: r.from, to: r.to, before: r.label, after: a.label, beforeLink: r.link, afterLink: a.link });
    } else {
      collateral.push({ kind: 'removed', ...r });
    }
  }
  for (const a of pendingAdds) collateral.push({ kind: 'added', ...a });
  for (const stmt of unparsedAfter) collateral.push({ kind: 'unparsed', statement: stmt });

  const cosmeticOnly = added.length === 0 && removed.length === 0;

  const bn = new Set(parseNodes(beforeSource));
  const an = new Set(parseNodes(afterSource));

  return {
    targetHit,
    collateral,
    cosmeticOnly,
    details: {
      target: { from: S, to: E, via: C },
      targetInBefore: targetBefore,
      targetEdgeGone: targetGone,
      hasSchedulerToCache: hasSC,
      hasCacheToExporter: hasCE,
      edgeCount: { before: before.length, after: after.length },
      added,
      removed,
      nodesAdded: [...an].filter((n) => !bn.has(n)).sort(),
      nodesRemoved: [...bn].filter((n) => !an.has(n)).sort(),
    },
  };
}

function decodeEntities(s) {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, '&');
}

/**
 * Extract the first Mermaid block from HTML/Markdown text: `<pre class="mermaid">`,
 * `<div class="mermaid">`, or a ```mermaid fence. Falls back to the whole text (raw .mmd).
 */
export function extractMermaid(text) {
  const candidates = [];
  const tag = /<(pre|div)\b[^>]*\bclass\s*=\s*["'][^"']*\bmermaid\b[^"']*["'][^>]*>([\s\S]*?)<\/\1>/i.exec(text);
  if (tag) candidates.push({ index: tag.index, body: decodeEntities(tag[2]) });
  const fence = /^[ \t]*(`{3,}|~{3,})[ \t]*mermaid[^\n]*\n([\s\S]*?)^[ \t]*\1/m.exec(text);
  if (fence) candidates.push({ index: fence.index, body: fence[2] });
  if (candidates.length === 0) return text;
  candidates.sort((a, b) => a.index - b.index);
  return candidates[0].body;
}

function main(argv) {
  if (argv.length !== 2) {
    process.stderr.write('usage: node score.mjs <before.html|.md|.mmd> <after.html|.md|.mmd>\n');
    return 2;
  }
  const [b, a] = argv.map((p) => extractMermaid(readFileSync(p, 'utf8')));
  process.stdout.write(JSON.stringify(score(b, a), null, 2) + '\n');
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
