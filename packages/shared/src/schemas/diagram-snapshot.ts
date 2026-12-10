import { z } from "zod";

/**
 * #836 — diagram snapshots for the HTML export.
 *
 * When the shareable page is exported from the companion, the browser renders
 * each Mermaid diagram to SVG (in the isolated renderer frame) and sends the
 * SVGs with the request. The daemon matches each one to a diagram it is about
 * to render, sanitizes it with a strict SVG allowlist, and inlines the picture
 * above the diagram's source. Nothing here is trusted: the key only decides
 * WHICH diagram a snapshot claims to be, and the server re-derives the key from
 * its own copy of the session.
 */

/** Largest single snapshot the server will consider (chars of SVG markup). A
 *  larger one is ignored and that diagram keeps the source note. */
export const DIAGRAM_SNAPSHOT_MAX_SVG_CHARS = 512 * 1024;
/** Total snapshot markup the server will consider per export. */
export const DIAGRAM_SNAPSHOT_MAX_TOTAL_CHARS = 3 * 1024 * 1024;
/** Most snapshots considered per export. */
export const DIAGRAM_SNAPSHOT_MAX_COUNT = 64;
/** The wire ceiling for POST /api/export.html, in BYTES of the UTF-8 JSON
 *  body. The browser measures its actual encoded body against this before
 *  sending (dropping the largest snapshots until it fits); the daemon enforces
 *  it on that one authenticated route. Character caps above don't bound bytes:
 *  CJK is 3 bytes a char, an emoji 4 per pair, and JSON escapes grow quotes. */
export const DIAGRAM_SNAPSHOT_MAX_BODY_BYTES = Math.ceil(DIAGRAM_SNAPSHOT_MAX_TOTAL_CHARS * 1.5) + 256 * 1024;
/** Total sanitized snapshot markup one page will inline (bytes). */
export const DIAGRAM_SNAPSHOT_MAX_OUTPUT_BYTES = DIAGRAM_SNAPSHOT_MAX_TOTAL_CHARS;
/** Longest accepted key (the key embeds two ids and a fingerprint). */
export const DIAGRAM_SNAPSHOT_MAX_KEY_CHARS = 1024;

/** FNV-1a over UTF-16 code units, plus the length. A staleness check, not a
 *  security boundary: it stops a snapshot of an older revision of a diagram
 *  from being shown above newer source. Safety comes from the sanitizer. */
export function diagramSourceFingerprint(source: string): string {
  const s = String(source ?? "").trim();
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return `${s.length.toString(36)}-${(h >>> 0).toString(36)}`;
}

/**
 * The stable identity of one diagram in an export: the artifact it belongs to,
 * the visual's stable id, and a fingerprint of the exact source. Both sides
 * compute it the same way; the server looks snapshots up by the key it derives
 * from its own data, so a snapshot under any other key is simply ignored.
 */
export function diagramSnapshotKey(artifactId: string, visualId: string, source: string): string {
  return JSON.stringify([String(artifactId), String(visualId), diagramSourceFingerprint(source)]);
}

/** POST /api/export.html — the companion's "Share as page" request. Every field
 *  is optional: an empty body exports exactly what the GET route does. */
export const ExportHtmlBodySchema = z.object({
  includeCode: z.boolean().optional(),
  /** diagramSnapshotKey → SVG markup the browser rendered. Untrusted. */
  renderedDiagrams: z.record(z.string().max(DIAGRAM_SNAPSHOT_MAX_KEY_CHARS), z.string()).optional(),
});
export type ExportHtmlBody = z.infer<typeof ExportHtmlBodySchema>;
