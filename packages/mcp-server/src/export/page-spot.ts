import type { CommentTarget } from "@deeppairing/shared";

/** What a page comment points at, in words, so an exported answer reads with its
 *  question. The page itself isn't in the export. Undefined off a page. */
export function pageSpot(target: CommentTarget | undefined): string | undefined {
  const a = target?.htmlAnchor;
  if (!a) return undefined;
  const oneLine = (s: string | undefined) => s?.replace(/\s+/g, " ").trim() || undefined;
  const cell = [oneLine(a.table?.row), oneLine(a.table?.col)].filter(Boolean).join(" / ");
  const text = oneLine(a.quote);
  if (text) return `"${text}"${cell ? ` (${cell})` : ""}`;
  const section = oneLine(a.section?.heading);
  return cell || oneLine(a.nodeId) || oneLine(a.href) || (section && `the "${section}" section`) || undefined;
}
