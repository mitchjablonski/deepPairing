import { nanoid } from "nanoid";
import { withPresentUrls } from "../../companion-url.js";
import { finalizeCheckNote } from "../skeleton-finalize.js";
import { preflightArtifact } from "../artifact-preflight.js";
import { validatePresentDebriefInput } from "../validate-tool-input.js";
import { maybeEmitTaskHandle } from "../tasks-probe.js";
import { persistPreflightTrace, formatPreflightTraceSummary, notifyResourcesListChanged, revisionNudge, linkServedRequest, hashPresentArgs, buildDedupResponse, formatStyleWarnings } from "../tool-helpers.js";
import type { ToolContext, ToolResult } from "./types.js";
import { hasRawBriefRef, normalizeDebriefBriefRef, type DebriefBriefRefNormalization } from "../brief-ref.js";
import { claimWriteNotes } from "../requirement-claims.js";
import { BRIEF_REF_DIAGNOSTIC_KEY, CLAIMS_ORIGIN_KEY, type Artifact } from "@deeppairing/shared";

/**
 * #190 — present ONE debrief at the end of a feature / autonomous run: what
 * changed and why (the narrative), the calls the agent made WITHOUT the human
 * (the accountability block), what needs the human's eyes (the prioritized
 * review list), what was deferred, and an ask-anything thread. This is the
 * PRIMARY comprehension surface — the thesis's 80% case: "shared understanding
 * after building a feature, with a place to ask questions."
 *
 * Non-blocking, exactly like present_findings/present_changeset: it records the
 * artifact, pushes it over the WebSocket, and returns immediately with the
 * companion URL — the human reads it and asks questions in the companion UI, and
 * the agent polls check_feedback for their comments, questions, and verdict.
 */
export async function handlePresentDebrief(ctx: ToolContext, args: any): Promise<ToolResult> {
  const validated = validatePresentDebriefInput(args);
  if (!validated.ok) return validated.error;
  const { title, summary, sections, decisionsMade, needsYourEyes, deferred, openQuestions, visuals, requirementClaims } = validated.data;

  // Preflight against rejected approaches. Feed the title, the narrative
  // summary, the section titles, and any named concepts so a debrief re-proposing
  // a rejected approach is caught (concept↔concept lane).
  const pre = (await preflightArtifact(ctx, "present_debrief", "debrief", title, validated.data))!;
  if (!pre.ok) return pre.response;

  // N2 (#226, F5) — short-window de-dup for an identical, still-draft debrief
  // (same begin/commit/abort pattern as the other 7 present_* tools).
  const dedup = await ctx.helpers.beginPresentIdempotency("present_debrief", hashPresentArgs(args));
  if (dedup.duplicate) {
    const dupPort = ctx.store.getLivePort?.() ?? ctx.port;
    return withPresentUrls(
      buildDedupResponse(dedup.duplicate, dupPort),
      dupPort,
      ctx.store.getSessionId?.(),
      dedup.duplicate.artifactId,
    );
  }
  // O3 (#231) — LIVE bound port for the human-facing review URL (getLivePort
  // survives a TIME_WAIT idle-respawn; ctx.port is the stale spawn-time value).
  const reviewPort = ctx.store.getLivePort?.() ?? ctx.port;

  const id = `art_${nanoid(10)}`;
  // #572 B1 — admit the pin ONCE, here, for this write (a call without a
  // `briefRef` key reads nothing extra). A dropped pin leaves a bounded,
  // server-set diagnostic on the saved debrief so the rejection survives a
  // reload; the debrief itself is always presented.
  let sessionArtifacts: Artifact[] | null = null;
  let brief: DebriefBriefRefNormalization = { notes: [] };
  if (hasRawBriefRef(args)) {
    try { sessionArtifacts = await ctx.store.getArtifacts(); } catch { sessionArtifacts = null; }
    brief = normalizeDebriefBriefRef(args.briefRef, sessionArtifacts, ctx.store.getSessionId());
  }
  const content = {
    summary,
    ...(sections && sections.length > 0 ? { sections } : {}),
    ...(decisionsMade && decisionsMade.length > 0 ? { decisionsMade } : {}),
    ...(needsYourEyes && needsYourEyes.length > 0 ? { needsYourEyes } : {}),
    ...(deferred && deferred.length > 0 ? { deferred } : {}),
    ...(openQuestions && openQuestions.length > 0 ? { openQuestions } : {}),
    // R4 P-B (#284) — visuals framing the debrief; thread to the store.
    ...(visuals && visuals.length > 0 ? { visuals } : {}),
    // #572 B1 — the agent's claims (validated whole) plus the server-set
    // origin naming THIS report. An empty list records nothing. Absent →
    // byte-identical to a pre-B1 debrief.
    ...(requirementClaims && requirementClaims.length > 0 ? { requirementClaims, [CLAIMS_ORIGIN_KEY]: id } : {}),
    ...(brief.diagnostic ? { [BRIEF_REF_DIAGNOSTIC_KEY]: brief.diagnostic } : {}),
  };
  // #162 parity — the secret scan runs INSIDE createArtifact; a debrief narrates
  // real code and may inline a snippet, so it's a scan surface like the others.
  let artifact: Awaited<ReturnType<typeof ctx.store.createArtifact>>;
  try {
    artifact = await ctx.store.createArtifact({
      id,
      type: "debrief",
      title,
      content,
      relatedArtifactIds: args?.relatedFindings,
      feature: args?.feature,
      // #533 — the presenting agent's label (check_feedback ownership filter).
      presentedBy: typeof args?.presentedBy === "string" ? args.presentedBy : undefined,
      ...(brief.ref ? { briefRef: brief.ref } : {}),
    });
  } catch (e) {
    dedup.abort?.();
    throw e;
  }
  dedup.commit?.(id);
  const secretMatches = artifact.secretWarnings ?? [];
  // AA6.3 — trace before broadcast so the breadcrumb paints populated.
  await persistPreflightTrace(ctx.store, ctx.broadcast, artifact, "present_debrief", pre.trace);
  ctx.broadcast({ type: "artifact_created", artifact });
  if (secretMatches.length > 0) {
    ctx.broadcast({
      type: "secret_warning",
      artifactId: artifact.id,
      patterns: secretMatches.map((m) => m.pattern),
      labels: secretMatches.map((m) => m.label),
    });
  }
  notifyResourcesListChanged(ctx.server);
  await maybeEmitTaskHandle(ctx.server, artifact, ctx.store);
  await ctx.helpers.autoNameSession(artifact.title);

  const traceSummary = formatPreflightTraceSummary(pre.trace);
  // #369 MEDIUM-D — RENDER THE ADVISORY. `artifactProposal` marks every debrief
  // `advisory: true` (a debrief reports what already happened; a recalled
  // stance must not stop the historical record from naming the rejected path),
  // so `preflightRejectedApproaches` hands the fired match back as
  // `pre.advisory` instead of refusing. Nothing read it. The matcher ran, hit,
  // and its result was dropped on the floor — so a debrief narrating a rejected
  // approach sailed through with the stance never surfaced, where `main` had
  // blocked it loudly. That is a FAIL-OPEN regression on the commonest debrief
  // entry point: the moat went dark in exactly the artifact whose job is to
  // narrate the rejection.
  //
  // The fix is the sibling shape, not a new one — present-changeset.ts renders
  // its advisory the same way, and revise-artifact.ts renders the same field.
  // Advisory stays advisory: the debrief is already recorded and the human
  // already has it on the review surface. What returns is the SIGNAL — the
  // agent is told which recorded stance this narrative touches and is asked to
  // say so to their pair, in the debrief, rather than let it pass unmentioned.
  const advisory = pre.advisory
    ? `\n\n⚠ THIS DEBRIEF NARRATES SOMETHING YOUR PAIR RECORDED A STANCE AGAINST — advisory, not a block ` +
      `(a debrief accounts for work already done, so the record is never refused): ${pre.advisory}\n` +
      `Do not leave that unsaid. Name the stance in the debrief itself — revise_artifact to add a section (or a needsYourEyes item) ` +
      `that quotes it and says plainly whether the work went against it, why, and what you want them to decide now. ` +
      `They recorded it so it would come back; surfacing it here is what makes the debrief honest.`
    : "";
  // Steer re-posts toward revise_artifact when a live debrief with a similar
  // title already exists (a revision that should supersede, not re-post).
  const nudge = await revisionNudge(ctx.store, "debrief", title, id);
  // G1 (#198b) — link a served request if the agent named one.
  const servedNote = await linkServedRequest(ctx.store, args, artifact.id);
  const sectionCount = sections?.length ?? 0;
  const eyesCount = needsYourEyes?.length ?? 0;

  // #225 (N1, item 4) — dangling drill-in refs. A debrief's sections and
  // needsYourEyes items link to underlying artifacts (changesetRef / artifactRefs
  // / artifactRef). Pre-this, an id that resolves to NOTHING (a typo, or a
  // fabricated "art_DOESNOTEXIST") was accepted silently — the human clicks a
  // drill-in link that goes nowhere. WARN, don't reject: a ref to a WITHDRAWN /
  // superseded artifact still resolves to a real record (it exists in the store,
  // just isn't the live head), and pointing at that history can be legitimate —
  // so we only flag ids that match NO artifact at all. The ArtifactRefLink UI
  // already degrades gracefully for these (it renders the raw id, verified — not
  // changed). Report ONCE in the success text so the agent can self-correct.
  const refIds: string[] = [
    ...(sections ?? []).flatMap((s) => [
      ...(typeof s.changesetRef === "string" ? [s.changesetRef] : []),
      ...(Array.isArray(s.artifactRefs) ? s.artifactRefs : []),
    ]),
    ...(needsYourEyes ?? []).flatMap((n) => (typeof n.artifactRef === "string" ? [n.artifactRef] : [])),
  ].filter((r): r is string => typeof r === "string" && r.length > 0);
  const allArtifacts = await ctx.store.getArtifacts();
  const knownIds = new Set(allArtifacts.map((a) => a.id));
  // Skeleton plans, parity PR 4 — the finalize check at close.
  const skeletonFinalize = finalizeCheckNote(allArtifacts);
  // Preserve first-seen order, de-dupe, and drop any that resolve.
  const dangling = [...new Set(refIds)].filter((r) => !knownIds.has(r));
  const danglingNote =
    dangling.length > 0
      ? ` ⚠ ${dangling.length} reference${dangling.length === 1 ? "" : "s"} don't resolve to a live artifact: ${dangling.join(", ")} — the drill-in link${dangling.length === 1 ? "" : "s"} will go nowhere. Fix the id${dangling.length === 1 ? "" : "s"} (or drop the ref) with revise_artifact if that wasn't intentional.`
      : "";

  // #572 B1 — write-time notes for THIS write only: the pin verdict, then the
  // semantic claim diagnostics (unknown / ambiguous id, no usable pin).
  const claimNotes = [
    ...brief.notes,
    ...claimWriteNotes(requirementClaims ?? [], brief.ref, allArtifacts, ctx.store.getSessionId()),
  ];
  const claimNotesText = claimNotes.length > 0 ? `\n\n${claimNotes.join("\n")}` : "";

  return withPresentUrls({
    content: [{
      type: "text",
      text:
        `Debrief "${artifact.title}" presented for review (${id}) — ${sectionCount} section${sectionCount === 1 ? "" : "s"}` +
        `${eyesCount > 0 ? `, ${eyesCount} item${eyesCount === 1 ? "" : "s"} flagged for your eyes` : ""}. ` +
        `This is the primary comprehension surface: the human reads the walk-through and can ask ANYTHING in the thread at localhost:${reviewPort}. ` +
        `Call check_feedback for their questions, comments, and verdict.${claimNotesText}${danglingNote}${skeletonFinalize}${servedNote}${traceSummary}${advisory}${nudge}${formatStyleWarnings(artifact.type, artifact.content)}${await ctx.helpers.getPassiveFeedback()}`,
    }],
  }, reviewPort, ctx.store.getSessionId?.(), id);
}
