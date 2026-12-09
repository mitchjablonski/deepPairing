/**
 * #836 — diagram snapshots for "Share as page".
 *
 * The daemon can't draw Mermaid, but the companion can. Before downloading the
 * shareable page, the Export menu renders each diagram in the session through
 * the isolated renderer frame (mermaidFrameRenderer: opaque-origin sandbox,
 * no-network CSP, `securityLevel: "strict"`, `htmlLabels: false` so labels are
 * SVG <text> rather than foreignObject HTML) and sends the SVGs with the export
 * request, keyed by diagramSnapshotKey. The daemon sanitizes them with a strict
 * allowlist and inlines the pictures; a diagram with no snapshot keeps the
 * page's source note. Everything here is best-effort: a diagram that fails or
 * times out is simply left out.
 */
import type { Artifact } from "@deeppairing/shared";
import {
  DIAGRAM_SNAPSHOT_MAX_COUNT,
  DIAGRAM_SNAPSHOT_MAX_SVG_CHARS,
  DIAGRAM_SNAPSHOT_MAX_TOTAL_CHARS,
  diagramSnapshotKey,
} from "@deeppairing/shared";
import type { MermaidRenderer } from "./pageMermaid";
import { MERMAID_PROTOCOL_MAX_SOURCE } from "./mermaidRendererProtocol";

export interface ExportDiagram {
  key: string;
  source: string;
}

function diagramsIn(visuals: unknown, artifactId: string, out: Map<string, ExportDiagram>): void {
  if (!Array.isArray(visuals)) return;
  for (const v of visuals) {
    if (!v || typeof v !== "object") continue;
    const { id, kind, source } = v as { id?: unknown; kind?: unknown; source?: unknown };
    if (kind !== "diagram" || typeof id !== "string" || !id || typeof source !== "string") continue;
    const src = source.trim();
    if (!src || src.length > MERMAID_PROTOCOL_MAX_SOURCE) continue;
    const key = diagramSnapshotKey(artifactId, id, src);
    if (!out.has(key)) out.set(key, { key, source: src });
  }
}

/** Every diagram the export page can show: `content.visuals` of any artifact
 *  and the visuals on a decision's options. Deduped, capped at the server's
 *  count limit. */
export function collectExportDiagrams(artifacts: readonly Artifact[]): ExportDiagram[] {
  const out = new Map<string, ExportDiagram>();
  for (const a of artifacts) {
    const content = (a?.content ?? {}) as { visuals?: unknown; options?: unknown };
    diagramsIn(content.visuals, a.id, out);
    if (Array.isArray(content.options)) {
      for (const o of content.options) diagramsIn((o as { visuals?: unknown } | null)?.visuals, a.id, out);
    }
  }
  return [...out.values()].slice(0, DIAGRAM_SNAPSHOT_MAX_COUNT);
}

export interface SnapshotOptions {
  renderer: MermaidRenderer;
  /** Fallback source to try when the raw source fails (the plan card's repair). */
  repair?: (source: string) => string;
  /** Per-diagram deadline once the renderer has started (default 8 s). */
  timeoutMs?: number;
  /** Deadline for the whole pass (default 20 s). */
  totalTimeoutMs?: number;
}

async function renderOne(
  renderer: MermaidRenderer, id: string, source: string, timeoutMs: number, deadline: number,
): Promise<string | null> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) return null;
  const ac = new AbortController();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const arm = (ms: number) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => ac.abort(), Math.max(0, ms));
  };
  // The whole-pass deadline always runs. The per-diagram one starts when a
  // renderer that reports its start has begun (a cold frame load isn't charged
  // to the diagram), or at once for one that doesn't.
  arm(renderer.reportsStart ? remaining : Math.min(timeoutMs, remaining));
  try {
    const svg = await renderer(id, source, "light", ac.signal, () => arm(Math.min(timeoutMs, deadline - Date.now())));
    return typeof svg === "string" ? svg : null;
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Render the diagrams to SVG. Returns `key → svg` for the ones that rendered
 *  within the caps; never throws. */
export async function renderExportSnapshots(
  diagrams: readonly ExportDiagram[],
  opts: SnapshotOptions,
): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const timeoutMs = opts.timeoutMs ?? 8_000;
  const deadline = Date.now() + (opts.totalTimeoutMs ?? 20_000);
  let total = 0;
  let seq = 0;
  for (const d of diagrams) {
    if (Date.now() >= deadline) break;
    let svg = await renderOne(opts.renderer, `dpexport${++seq}`, d.source, timeoutMs, deadline);
    if (svg === null && opts.repair) {
      const repaired = opts.repair(d.source);
      if (repaired !== d.source) svg = await renderOne(opts.renderer, `dpexport${++seq}`, repaired, timeoutMs, deadline);
    }
    if (!svg || svg.length > DIAGRAM_SNAPSHOT_MAX_SVG_CHARS) continue;
    if (total + svg.length > DIAGRAM_SNAPSHOT_MAX_TOTAL_CHARS) continue;
    total += svg.length;
    out[d.key] = svg;
  }
  return out;
}
