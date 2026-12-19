import type { Artifact, Comment } from "@deeppairing/shared";

/** Raw read (no coercion): this runs in the entry chunk, which stays Zod-free. */
function requirementIds(a: Artifact | undefined): unknown[] {
  const list = (a?.content as { requirements?: unknown } | null | undefined)?.requirements;
  return Array.isArray(list) ? list.map((r) => (r as { id?: unknown } | null)?.id) : [];
}

/** Is this comment on a requirement (by id, or by position in older data)? */
export function isRequirementComment(c: Comment): boolean {
  const t = c.target;
  return t.requirementId != null || (t.stepIndex != null && (t.sectionId === "requirement" || t.sectionId == null));
}

/**
 * The position on `artifact` of the requirement a comment belongs to, or
 * undefined when this version has no such requirement. The stable id decides. A
 * comment with only a position is resolved through the version it was posted on,
 * so a reordered spec never shows it under a different requirement.
 */
export function requirementIndexFor(artifact: Artifact, artifacts: readonly Artifact[], c: Comment): number | undefined {
  if (!isRequirementComment(c)) return undefined;
  const ids = requirementIds(artifact);
  const { requirementId, stepIndex } = c.target;
  if (requirementId == null && c.target.artifactId === artifact.id) {
    return stepIndex! < ids.length ? stepIndex : undefined;
  }
  const id = requirementId ?? requirementIds(artifacts.find((a) => a.id === c.target.artifactId))[stepIndex!];
  const at = typeof id === "string" && id ? ids.indexOf(id) : -1;
  return at === -1 ? undefined : at;
}
