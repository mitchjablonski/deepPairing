import { coercePlanContent, isLivePlanVersion, isSkeletonApprovedVisualId, type Artifact } from "@deeppairing/shared";
import { checkSkeletonExteriorDrift } from "../mcp/skeleton-snapshot.js";
import { readSkeletonScopeFile } from "../skeleton-scope.js";
import type { SkeletonExteriorDrift } from "../mcp/skeleton-drift.js";

/**
 * #686 P3a — exterior drift for the pr-description export. format-markdown.ts
 * stays pure (no filesystem), so the two export callers (the export_session
 * tool and GET /api/export) compute drift here and pass the result in.
 *
 * `{ unchecked: reason }` means drift could not be computed; the export says
 * "not checked: <reason>" rather than "none".
 */
export type SkeletonExportDrift = SkeletonExteriorDrift | { unchecked: string };

/** A plan whose steps fill SKEL fences. */
export function isSkeletonPlanContent(content: unknown): boolean {
  return coercePlanContent(content).steps.some((s) => typeof s.skelId === "string" && s.skelId.length > 0);
}

/**
 * Drift per APPROVED skeleton plan id. Plans that aren't approved are left out
 * (the export says they aren't approved; there is no approval to drift from).
 * Never throws: any failure becomes `{ unchecked }` for that plan, or an empty
 * map if the artifact list itself is unusable.
 *
 * `projectRoot` locates the plan's scope file (which records the worktree the
 * plan is filled in). The scope file is deleted between steps and after the
 * last one — exactly when a PR body is exported — so the caller's own tree is
 * the fallback, but ONLY when the caller knows it is the agent's real working
 * tree (`workspaceKnown`). The daemon serves every worktree of a project from
 * the main checkout, so it must not guess: diffing a worktree's plan against
 * the main checkout would report false drift, which is worse than "not checked".
 */
export function skeletonDriftForExport(
  artifacts: readonly Artifact[],
  roots: { projectRoot?: string; workspaceRoot?: string; workspaceKnown: boolean },
): Record<string, SkeletonExportDrift> {
  const out: Record<string, SkeletonExportDrift> = {};
  try {
    for (const plan of artifacts) {
      if (!plan || plan.type !== "plan" || plan.status !== "approved") continue;
      try {
        if (!isSkeletonPlanContent(plan.content)) continue;
        if (!isLivePlanVersion(plan, artifacts)) {
          out[plan.id] = { unchecked: "not the live plan version" };
          continue;
        }
        const visuals = (plan.content as { visuals?: unknown } | null)?.visuals;
        const hasSnapshot = Array.isArray(visuals) && visuals.some(
          (v) => !!v && typeof v === "object" && (v as { kind?: unknown }).kind === "annotated_code" &&
            isSkeletonApprovedVisualId((v as { id?: unknown }).id) && !!(v as { skeleton?: unknown }).skeleton,
        );
        if (!hasSnapshot) {
          out[plan.id] = { unchecked: "no approved skeleton snapshot" };
          continue;
        }
        const scope = roots.projectRoot ? readSkeletonScopeFile(roots.projectRoot, plan.id) : null;
        const root = scope?.workspaceRoot || (roots.workspaceKnown ? roots.workspaceRoot || roots.projectRoot : undefined);
        if (!root) {
          out[plan.id] = {
            unchecked: roots.workspaceKnown
              ? "project root unknown"
              : "drift is checked from the agent's working tree (export_session), not from the companion UI",
          };
          continue;
        }
        out[plan.id] = checkSkeletonExteriorDrift(plan.content, { root });
      } catch {
        out[plan.id] = { unchecked: "drift check failed" };
      }
    }
  } catch {
    // An unusable artifact list: no drift info at all ("not computed").
  }
  return out;
}
