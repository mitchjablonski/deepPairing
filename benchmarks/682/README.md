# Benchmark #682: edge-pointing anchor task (protocol v3)

This directory holds the frozen fixture and the pre-registered scorer for the
deepPairing vs lavish-axi pointing benchmark in
[issue #682](https://github.com/mitchjablonski/deepPairing/issues/682). The frozen protocol is
[`PROTOCOL.md`](PROTOCOL.md) (v3), which supersedes the v2 comment on that issue.

- `fixture.html`: a standalone page with a 12-node Mermaid `flowchart LR`, a table and
  prose. It has two near-duplicate edges (`API -->|reads| DB`, `Worker -->|reads| DB`)
  and exactly one target edge, `Scheduler -->|nightly export| Exporter`. A `Cache` node
  already exists, so the opening feedback "route this through the cache instead" has
  an obvious correct reading.
- `score.mjs`: parses the first Mermaid block before and after a trial into normalized
  `(from, to, label, link)` edges, where `link` is what Mermaid renders: `arrow`, `both`,
  `open` (no head) or `invisible` (`~~~`). It reports:
  - `targetHit`: no `Scheduler`–`Exporter` link of any kind remains (invisible included),
    and one-way `Scheduler -> Cache` and `Cache -> Exporter` arrows both exist (with or
    without labels). Open, invisible, bidirectional or reversed legs never count, and
    neither does any unparseable or partially parsed link statement.
  - `collateral`: every other edge added, removed, relabeled or `link-changed`, plus any
    `unparsed` link-like statement. Only the removed target edge and the
    two new one-way path arrows are excluded; an added direct link is collateral.
  - `cosmeticOnly`: the edge sets are identical, so only whitespace, node text, shapes or
    styles changed.
- `score.test.mjs`: `node:test` cases for hit, miss, wrong edge, hit plus collateral,
  cosmetic-only, and the parser edge cases.

Run it with Node 20 or later. There are no dependencies and no install step.

```bash
node benchmarks/682/score.mjs before.html after.html   # .html, .md (mermaid fence) or raw .mmd
node --test benchmarks/682/
```

**Frozen.** The fixture and scorer are committed before any trial runs. To change
either one, post a new protocol version on #682 first. Don't edit these files to fit
a trial result.
