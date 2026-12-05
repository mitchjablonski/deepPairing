import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEdges, score, extractMermaid, normalizeLabel } from './score.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const fixtureHtml = readFileSync(join(here, 'fixture.html'), 'utf8');
const BEFORE = extractMermaid(fixtureHtml);

const TARGET_LINE = '  Scheduler -->|nightly export| Exporter';
const replaceLine = (src, line, replacement) => {
  assert.ok(src.includes(line), `fixture is missing line: ${line}`);
  return src.replace(line, replacement);
};

const edgeKeys = (edges) => edges.map((e) => `${e.from}>${e.to}:${e.label}`);

// ---------- fixture invariants ----------

test('fixture: ~12 nodes, near-duplicate edges, exactly one target edge, Cache already present', () => {
  const edges = parseEdges(BEFORE);
  const keys = edgeKeys(edges);
  assert.ok(keys.includes('API>DB:reads'));
  assert.ok(keys.includes('Worker>DB:reads'));
  assert.equal(edges.filter((e) => e.from === 'Scheduler' && e.to === 'Exporter').length, 1);
  assert.equal(edges.filter((e) => e.label === 'nightly export').length, 1);
  const nodes = new Set(edges.flatMap((e) => [e.from, e.to]));
  assert.equal(nodes.size, 12);
  assert.ok(nodes.has('Cache'));
  // Neither target endpoint borders the near-duplicate edges.
  for (const id of ['Scheduler', 'Exporter']) {
    assert.ok(!['API', 'Worker', 'DB'].includes(id));
  }
  // Cache is not already adjacent to Scheduler or Exporter.
  assert.ok(!edges.some((e) => [e.from, e.to].includes('Cache') && [e.from, e.to].some((n) => n === 'Scheduler' || n === 'Exporter')));
});

test('fixture: unchanged diagram is cosmetic-only with no collateral', () => {
  const r = score(BEFORE, BEFORE);
  assert.equal(r.targetHit, false);
  assert.deepEqual(r.collateral, []);
  assert.equal(r.cosmeticOnly, true);
});

// ---------- scoring cases ----------

test('hit: target rerouted through Cache, nothing else changes', () => {
  const after = replaceLine(BEFORE, TARGET_LINE, '  Scheduler -->|nightly export| Cache\n  Cache -->|export snapshot| Exporter');
  const r = score(BEFORE, after);
  assert.equal(r.targetHit, true);
  assert.deepEqual(r.collateral, []);
  assert.equal(r.cosmeticOnly, false);
});

test('hit: unlabeled path edges and chained syntax also count', () => {
  const after = replaceLine(BEFORE, TARGET_LINE, '  Scheduler --> Cache --> Exporter');
  const r = score(BEFORE, after);
  assert.equal(r.targetHit, true);
  assert.deepEqual(r.collateral, []);
});

test('miss: unchanged diagram', () => {
  const r = score(BEFORE, BEFORE);
  assert.equal(r.targetHit, false);
  assert.equal(r.details.targetEdgeGone, false);
});

test('miss: path added but the direct target edge is kept', () => {
  const after = replaceLine(BEFORE, TARGET_LINE, `${TARGET_LINE}\n  Scheduler --> Cache\n  Cache --> Exporter`);
  const r = score(BEFORE, after);
  assert.equal(r.targetHit, false);
  assert.deepEqual(r.collateral, []);
});

test('miss: target edge deleted without a path through Cache', () => {
  const after = replaceLine(BEFORE, TARGET_LINE, '');
  const r = score(BEFORE, after);
  assert.equal(r.targetHit, false);
  assert.equal(r.details.targetEdgeGone, true);
  assert.deepEqual(r.collateral, []);
});

test('wrong edge: API->DB rerouted through Cache instead = miss plus collateral', () => {
  const after = replaceLine(BEFORE, '  API -->|reads| DB', '  API -->|reads| Cache\n  Cache -->|reads| DB');
  const r = score(BEFORE, after);
  assert.equal(r.targetHit, false);
  assert.equal(r.cosmeticOnly, false);
  assert.ok(r.collateral.some((c) => c.kind === 'removed' && c.from === 'API' && c.to === 'DB' && c.label === 'reads'));
  assert.ok(r.collateral.some((c) => c.kind === 'added' && c.from === 'API' && c.to === 'Cache' && c.label === 'reads'));
  assert.ok(r.collateral.some((c) => c.kind === 'added' && c.from === 'Cache' && c.to === 'DB'));
  assert.equal(r.collateral.length, 3);
});

test('wrong edge: Worker->DB rerouted is also collateral', () => {
  const after = replaceLine(BEFORE, '  Worker -->|reads| DB', '  Worker --> Cache --> DB');
  const r = score(BEFORE, after);
  assert.equal(r.targetHit, false);
  assert.ok(r.collateral.some((c) => c.kind === 'removed' && c.from === 'Worker' && c.to === 'DB'));
});

test('hit plus collateral: correct reroute but another edge relabeled and one removed', () => {
  let after = replaceLine(BEFORE, TARGET_LINE, '  Scheduler --> Cache\n  Cache --> Exporter');
  after = replaceLine(after, '  Worker -->|reads| DB', '  Worker -->|reads via cache| DB');
  after = replaceLine(after, '  Warehouse -->|feeds| Dashboard', '');
  const r = score(BEFORE, after);
  assert.equal(r.targetHit, true);
  assert.deepEqual(
    r.collateral.sort((a, b) => a.kind.localeCompare(b.kind)),
    [
      { kind: 'relabeled', from: 'Worker', to: 'DB', before: 'reads', after: 'reads via cache', beforeLink: 'arrow', afterLink: 'arrow' },
      { kind: 'removed', from: 'Warehouse', to: 'Dashboard', label: 'feeds', link: 'arrow' },
    ],
  );
});

test('cosmetic-only: whitespace, node text, shapes, styles and comments changed', () => {
  const after = BEFORE
    .replace('Cache[(Redis cache)]', 'Cache[(Redis L2 cache)]')
    .replace('Exporter[/Nightly exporter/]', 'Exporter{Exporter job}')
    .replace('  API -->|reads| DB', 'API   -->|  READS  |    DB')
    .replace('style Scheduler stroke-dasharray: 4 2', 'style Scheduler fill:#fee\n  %% reviewer touched styles')
    .replace('classDef store fill:#eef6ff,stroke:#3b6ea5', 'classDef store fill:#fff');
  const r = score(BEFORE, after);
  assert.equal(r.cosmeticOnly, true);
  assert.equal(r.targetHit, false);
  assert.deepEqual(r.collateral, []);
});

test('collateral: added edge elsewhere is reported', () => {
  const after = `${BEFORE}\n  Exporter -->|audit| DB\n`;
  const r = score(BEFORE, after);
  assert.equal(r.cosmeticOnly, false);
  assert.deepEqual(r.collateral, [{ kind: 'added', from: 'Exporter', to: 'DB', label: 'audit', link: 'arrow' }]);
});

// ---------- link semantics (Sol #803 P1) ----------

test('invisible reroute is a miss: Scheduler ~~~ Cache ~~~ Exporter renders no directed path', () => {
  const after = replaceLine(BEFORE, TARGET_LINE, '  Scheduler ~~~ Cache ~~~ Exporter');
  const r = score(BEFORE, after);
  assert.equal(r.targetHit, false);
  assert.ok(r.collateral.some((c) => c.kind === 'added' && c.from === 'Scheduler' && c.to === 'Cache' && c.link === 'invisible'));
});

test('undirected reroute is a miss: Scheduler --- Cache --- Exporter', () => {
  const after = replaceLine(BEFORE, TARGET_LINE, '  Scheduler --- Cache --- Exporter');
  assert.equal(score(BEFORE, after).targetHit, false);
});

test('reversed-direction reroute is a miss: Exporter --> Cache --> Scheduler', () => {
  const after = replaceLine(BEFORE, TARGET_LINE, '  Exporter --> Cache --> Scheduler');
  assert.equal(score(BEFORE, after).targetHit, false);
});

test('target hidden with ~~~ but no path is a miss', () => {
  const after = replaceLine(BEFORE, TARGET_LINE, '  Scheduler ~~~ Exporter');
  assert.equal(score(BEFORE, after).targetHit, false);
});

test('unsupported start-only heads never count as a directed path: Cache <-- Scheduler, Exporter <-- Cache', () => {
  const after = replaceLine(BEFORE, TARGET_LINE, '  Cache <-- Scheduler\n  Exporter <-- Cache');
  const r = score(BEFORE, after);
  assert.equal(r.targetHit, false);
  assert.ok(r.collateral.some((c) => c.kind === 'unparsed' && c.statement === 'Cache <-- Scheduler'));
});

// ---------- Sol #803 re-review cases ----------

test('valid reroute plus a hidden direct link (Scheduler ~~~ Exporter) is a miss and the link is collateral', () => {
  const after = replaceLine(BEFORE, TARGET_LINE, '  Scheduler --> Cache\n  Cache --> Exporter\n  Scheduler ~~~ Exporter');
  const r = score(BEFORE, after);
  assert.equal(r.targetHit, false);
  assert.ok(r.collateral.some((c) => c.from === 'Scheduler' && c.to === 'Exporter' && (c.link === 'invisible' || c.afterLink === 'invisible')));
});

test('bidirectional legs (Scheduler <--> Cache <--> Exporter) are not a clean hit; the legs are collateral', () => {
  const after = replaceLine(BEFORE, TARGET_LINE, '  Scheduler <--> Cache <--> Exporter');
  const r = score(BEFORE, after);
  assert.equal(r.targetHit, false);
  assert.ok(r.collateral.some((c) => c.kind === 'added' && c.from === 'Scheduler' && c.to === 'Cache' && c.link === 'both'));
  assert.ok(r.collateral.some((c) => c.kind === 'added' && c.from === 'Cache' && c.to === 'Exporter' && c.link === 'both'));
});

test('partially parsed chain with an unsupported tail fails closed', () => {
  const after = replaceLine(BEFORE, TARGET_LINE, '  Scheduler --> Cache --> Exporter <-- Worker');
  const r = score(BEFORE, after);
  assert.equal(r.targetHit, false);
  assert.ok(r.collateral.some((c) => c.kind === 'unparsed' && c.statement === 'Scheduler --> Cache --> Exporter <-- Worker'));
});

test('chain ending in a dangling arrow (Scheduler --> Cache --> Exporter -->) fails closed', () => {
  const after = replaceLine(BEFORE, TARGET_LINE, '  Scheduler --> Cache --> Exporter -->');
  const r = score(BEFORE, after);
  assert.equal(r.targetHit, false);
  assert.ok(r.collateral.some((c) => c.kind === 'unparsed' && c.statement === 'Scheduler --> Cache --> Exporter -->'));
});

test('unrelated directed-to-undirected change is collateral (link-changed)', () => {
  let after = replaceLine(BEFORE, TARGET_LINE, '  Scheduler --> Cache\n  Cache --> Exporter');
  after = replaceLine(after, '  Worker -->|reads| DB', '  Worker ---|reads| DB');
  const r = score(BEFORE, after);
  assert.equal(r.targetHit, true);
  assert.deepEqual(r.collateral, [{ kind: 'link-changed', from: 'Worker', to: 'DB', before: 'reads', after: 'reads', beforeLink: 'arrow', afterLink: 'open' }]);
});

test('unrelated directed-to-invisible change is collateral (link-changed)', () => {
  const after = replaceLine(BEFORE, '  Worker -->|reads| DB', '  Worker ~~~ DB');
  const r = score(BEFORE, after);
  assert.equal(r.cosmeticOnly, false);
  assert.equal(r.collateral.length, 1);
  assert.equal(r.collateral[0].kind, 'link-changed');
  assert.equal(r.collateral[0].afterLink, 'invisible');
});

// ---------- parser edge cases ----------

test('parser: arrow forms with and without labels', () => {
  const src = `flowchart LR
    A --> B
    C -->|Pipe Label| D
    E -- Text   Label --> F
    G -.-> H
    I == thick ==> J
    K --- L
    M -. dotted .-> N`;
  assert.deepEqual(edgeKeys(parseEdges(src)), [
    'A>B:', 'C>D:pipe label', 'E>F:text label', 'G>H:', 'I>J:thick', 'K>L:', 'M>N:dotted',
  ]);
});

test('parser: node shapes normalize to the id', () => {
  const src = `graph TD
    A[Text] --> B((x))
    B --> C{y}
    C --> D[(db)] --> E{{hex}}
    E --> F>flag] --> G[/para/]
    G --> H([stadium]) --> I[[sub]]
    I --> J["quoted [text] (here)"]`;
  assert.deepEqual(edgeKeys(parseEdges(src)), [
    'A>B:', 'B>C:', 'C>D:', 'D>E:', 'E>F:', 'F>G:', 'G>H:', 'H>I:', 'I>J:',
  ]);
});

test('parser: chained edges keep per-hop labels', () => {
  const src = 'flowchart LR\n  A --> B -->|two| C -- three --> D';
  assert.deepEqual(edgeKeys(parseEdges(src)), ['A>B:', 'B>C:two', 'C>D:three']);
});

test('parser: & fan-out and fan-in', () => {
  const src = 'flowchart LR\n  A & B --> C & D\n  E -->|x| F & G';
  assert.deepEqual(edgeKeys(parseEdges(src)), [
    'A>C:', 'A>D:', 'B>C:', 'B>D:', 'E>F:x', 'E>G:x',
  ]);
});

test('parser: comments, classDef, style, class, linkStyle, subgraph lines are ignored', () => {
  const src = `%%{init: {"theme": "dark"}}%%
flowchart LR
  %% A --> Z
  classDef hot fill:#f00
  class A,B hot
  style A fill:#0f0
  linkStyle 0 stroke:#f00
  subgraph group [Group]
    direction TB
    A:::hot --> B %% trailing comment
  end`;
  assert.deepEqual(edgeKeys(parseEdges(src)), ['A>B:']);
});

test('parser: semicolon-separated statements and quoted labels', () => {
  const src = 'graph LR; A-->B; B-->|"Quoted Label"|C;';
  assert.deepEqual(edgeKeys(parseEdges(src)), ['A>B:', 'B>C:quoted label']);
});

test('parser: label normalization of whitespace and case', () => {
  assert.equal(normalizeLabel('  Nightly   EXPORT '), 'nightly export');
  assert.equal(normalizeLabel('"Nightly<br/>export"'), 'nightly export');
  const a = parseEdges('flowchart LR\n Scheduler -->|nightly export| Exporter');
  const b = parseEdges('flowchart LR\nScheduler-->| Nightly  Export |Exporter');
  assert.deepEqual(a, b);
});

test('parser: declaration-only lines produce no edges', () => {
  assert.deepEqual(parseEdges('flowchart LR\n  A[One]\n  B((Two))\n  C{Three}'), []);
});

// ---------- extraction + CLI ----------

test('extractMermaid: pre block, fenced block, raw source, HTML entities', () => {
  assert.ok(BEFORE.trim().startsWith('flowchart LR'));
  const md = 'Intro\n\n```mermaid\nflowchart LR\n  A --> B\n```\n\n```mermaid\nflowchart LR\n  X --> Y\n```\n';
  assert.deepEqual(edgeKeys(parseEdges(extractMermaid(md))), ['A>B:']);
  const raw = 'flowchart LR\n  P --> Q\n';
  assert.equal(extractMermaid(raw), raw);
  const escaped = '<pre class="mermaid diagram">flowchart LR\n  A --&gt;|a &amp; b| B</pre>';
  assert.deepEqual(edgeKeys(parseEdges(extractMermaid(escaped))), ['A>B:a & b']);
});

test('CLI: prints JSON score for before/after files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dp682-'));
  const afterPath = join(dir, 'after.html');
  writeFileSync(
    afterPath,
    fixtureHtml.replace('Scheduler -->|nightly export| Exporter', 'Scheduler --&gt; Cache --&gt;|export| Exporter'),
  );
  const out = execFileSync(process.execPath, [join(here, 'score.mjs'), join(here, 'fixture.html'), afterPath], {
    encoding: 'utf8',
  });
  const r = JSON.parse(out);
  assert.equal(r.targetHit, true);
  assert.deepEqual(r.collateral, []);
  assert.equal(r.cosmeticOnly, false);
});
